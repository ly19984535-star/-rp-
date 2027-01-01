/* 事件调度 —— 排队、优先级、条件组合、随机/同组抽签、跨时段占位、逐场结算
 *
 * 一个时段里的流程（不再是"一场塞多个事件、一起结算"）：
 *   开场（换地点 / 时间推进）→ 算一次队列 → 一场只演一个事件 → 玩家点「结束本场」
 *   → 结算这一场、写摘要 → 队列里还有就接下一场 → 全部演完才推进时段
 *
 * 规则要点：
 *   priority    从小到大检查，省略 = 100；同优先级当场随机（种子可复现）
 *   once        只演一次；只有"这一场真的开场"时才打标记（同组没抽中的不标记）
 *   happened    这些事件都已演完（outcome === "done"，含当天）
 *   depends     这些事件都在今天之前演完
 *   solo        轮到它检查时队列必须还是空的（它不阻挡后面的事件）
 *   only        通过后不再检查后面的事件（旧字段 exclusive 等价）
 *   when        all / any / not 可嵌套；旧的 day / stats / flags / noFlags 写法照旧
 *   random      0~1 概率，每时段用"存档种子+天+时段+事件 id"摇一次，刷新不变
 *   group       同组里能过条件的事件按 weight 只抽一个；没抽中的不打 once 标记
 *   duration    2 = 当场结算，然后整个下一个时段跳过（不能行动、不抽事件）；
 *               晚上不顺延到第二天
 *
 * 界面只调用：boot / travel / endScene / say / setChat
 *
 * 邀约（type:"invite"）—— 阶段三返工后挂到任务系统上（js/tasks.js）：
 *   时段开场：Tasks.tick 先结算过期/爽约 → issueOffers 给剧情条件满足的邀约事件发一条 open 任务
 *   （不再发进私聊；玩家在顶栏「任务」面板点 接受 / 拒绝 / 先不回）
 *   只有 accepted 的任务到了约定地点 + 时段才进队列开演；
 *   戏做成了 → 任务 done（按 onEnd）；没达成 endWhen → failed（按 onMiss）；
 *   拒绝 → declined（onDecline || onMiss）；过期没回应 → expired（onMiss）；答应了没去 → noshow（onNoShow || onMiss）
 */
window.Game = window.Game || {};

Game.Scheduler = (function () {
  "use strict";

  var TYPE_LABEL = { forced: "强制", place: "地点", invite: "邀约" };
  var SLOTS = ["morning", "noon", "evening"];

  function byId(id) {
    var list = GameData.events;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  // 界面/日志上用的名字：title → goal（字符串）→ id
  function evTitle(ev) {
    if (!ev) return "";
    if (ev.title) return ev.title;
    if (typeof ev.goal === "string") return ev.goal;
    return ev.id;
  }

  function prio(ev) { return ev.priority == null ? 100 : ev.priority; }

  // 兼容旧字段：after 等价 happens，exclusive 等价 only
  function happenedOf(ev) { return ev.happened || ev.after || []; }
  function dependsOf(ev) { return ev.depends || []; }
  function isOnly(ev) { return !!ev.only || !!ev.exclusive; }

  /* ---------- 条件判断 ---------- */

  function cmpOk(value, cond) {
    if (cond == null) return true;
    if (typeof cond === "number") return value === cond;
    if (cond.gte != null && !(value >= cond.gte)) return false;
    if (cond.gt != null && !(value > cond.gt)) return false;
    if (cond.lte != null && !(value <= cond.lte)) return false;
    if (cond.lt != null && !(value < cond.lt)) return false;
    if (cond.eq != null && !(value === cond.eq)) return false;
    return true;
  }

  function cmpText(cond) {
    if (cond == null) return "";
    if (typeof cond === "number") return "= " + cond;
    var parts = [];
    if (cond.gte != null) parts.push("≥ " + cond.gte);
    if (cond.gt != null) parts.push("> " + cond.gt);
    if (cond.lte != null) parts.push("≤ " + cond.lte);
    if (cond.lt != null) parts.push("< " + cond.lt);
    if (cond.eq != null) parts.push("= " + cond.eq);
    return parts.join(" 且 ");
  }

  function statName(k) {
    return (Game.State.statLabel && Game.State.statLabel(k)) || k;
  }

  function aliasOf(k) {
    var map = (GameData.rules && GameData.rules.legacyStatAlias) || {};
    return map[k] || null;
  }

  // 旧写法里的 familiarity 条件：任意一个角色满足就算满足
  function anyCharStatOk(s, aliasKey, cond) {
    var targetKey = aliasOf(aliasKey) || aliasKey;
    var chars = Game.State.allChars();
    for (var i = 0; i < chars.length; i++) {
      var cs = (s.charStats && s.charStats[chars[i].id]) || {};
      if (cmpOk(cs[targetKey] || 0, cond)) return true;
    }
    return false;
  }

  function statsOk(s, stats) {
    if (!stats) return true;
    var keys = Object.keys(stats);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (aliasOf(k)) {
        if (!anyCharStatOk(s, k, stats[k])) return false;
      } else if (!cmpOk((s.playerStats && s.playerStats[k]) || 0, stats[k])) {
        return false;
      }
    }
    return true;
  }

  /* 条件：支持 all / any / not 任意嵌套，旧的 day / stats / flags / noFlags 继续可用。
   * 返回"不满足的原因"数组，空数组 = 满足。 */
  function condFail(s, cond) {
    var out = [];
    if (cond == null) return out;
    if (Array.isArray(cond)) {
      cond.forEach(function (c) { out = out.concat(condFail(s, c)); });
      return out;
    }

    if (cond.all) out = out.concat(condFail(s, cond.all));

    if (cond.any) {
      var anyList = Array.isArray(cond.any) ? cond.any : [cond.any];
      var anyReasons = [], anyOk = false;
      anyList.forEach(function (c) {
        var r = condFail(s, c);
        if (!r.length) anyOk = true;
        else anyReasons.push(r.join("、"));
      });
      if (!anyOk) out.push("any：没有一个满足（" + anyReasons.join(" ／ ") + "）");
    }

    if (cond.not && !condFail(s, cond.not).length) out.push("not：不该满足的条件满足了");

    if (cond.day) {
      if (cond.day.gte != null && s.day < cond.day.gte) out.push("第 " + cond.day.gte + " 天之后才出现（现在第 " + s.day + " 天）");
      if (cond.day.lte != null && s.day > cond.day.lte) out.push("只在第 " + cond.day.lte + " 天前出现");
    }

    if (cond.stats) {
      Object.keys(cond.stats).forEach(function (k) {
        if (aliasOf(k)) {
          if (!anyCharStatOk(s, k, cond.stats[k])) {
            out.push(statName(k) + " 需要 " + cmpText(cond.stats[k]) + "（任意角色满足即可）");
          }
          return;
        }
        var now = (s.playerStats && s.playerStats[k]) || 0;
        if (!cmpOk(now, cond.stats[k])) {
          out.push(statName(k) + " 需要 " + cmpText(cond.stats[k]) + "（现在 " + now + "）");
        }
      });
    }

    if (cond.charStats) {
      Object.keys(cond.charStats).forEach(function (cid) {
        var defs = cond.charStats[cid] || {};
        var cs = (s.charStats && s.charStats[cid]) || {};
        Object.keys(defs).forEach(function (k) {
          var now = cs[k] || 0;
          if (!cmpOk(now, defs[k])) {
            out.push(Game.State.charName(cid) + " 的" + statName(k) + " 需要 " + cmpText(defs[k]) + "（现在 " + now + "）");
          }
        });
      });
    }

    if (cond.flags) {
      var missing = cond.flags.filter(function (f) { return !s.flags[f]; });
      if (missing.length) out.push("缺少标记：" + missing.join("、"));
    }

    if (cond.noFlags) {
      var present = cond.noFlags.filter(function (f) { return !!s.flags[f]; });
      if (present.length) out.push("已有标记（不该有）：" + present.join("、"));
    }

    return out;
  }

  // 老名字，内部和调试面板都还在用
  function whenFail(s, when) { return condFail(s, when); }

  /* ---------- 随机：同一存档、同一天、同一时段、同一事件，结果固定 ---------- */

  function hashStr(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function rand01(s, salt, id) {
    var key = (s.seed | 0) + "|" + s.day + "|" + s.slotIndex + "|" + salt + "|" + id;
    return mulberry32(hashStr(key))();
  }

  /* ---------- 单个事件能不能过（不看队列） ---------- */

  /* opts.skipPlaceSlot：发邀约时用（只看剧情条件，不看现在是不是在约定地点/时段）
   * opts.skipInvite：    发邀约时用（"邀约还没发出"这类原因不算） */
  function gate(s, ev, opts) {
    opts = opts || {};
    var reasons = [];
    var slot = Game.State.slotName();

    if (ev.once && s.firedOnce[ev.id]) reasons.push("已经演过（once）");

    happenedOf(ev).forEach(function (id) {
      if (!byId(id)) { reasons.push("happened 里的事件不存在：" + id); return; }
      if (s.outcome[id] === "done") return;
      reasons.push("happened 未满足：" + id + (s.outcome[id] === "miss" ? "（已错过，不算发生）" : "（还没演完）"));
    });

    dependsOf(ev).forEach(function (id) {
      if (!byId(id)) { reasons.push("depends 里的事件不存在：" + id); return; }
      if (s.outcome[id] !== "done") { reasons.push("depends 未满足：" + id + "（还没演完）"); return; }
      var at = s.firedAt[id];
      if (at == null) { reasons.push("depends 未满足：" + id + "（没有记录它是哪天发生的）"); return; }
      if (Math.floor(at / 3) >= s.day) reasons.push("depends 未满足：" + id + " 是今天发生的，得在今天之前");
    });

    // 邀约型事件：先看任务走到哪一步了（发出 → 待回应 → 接受 → 才允许到点开演）
    if (ev.type === "invite" && !s.firedOnce[ev.id] && !opts.skipInvite) {
      var task = Game.Tasks.forEvent(s, ev.id);
      if (!task) {
        if (s.outcome[ev.id] === "miss") reasons.push("邀约已经错过（上次没成）");
        else reasons.push("邀约还没发出（剧情条件满足后会自动进「任务」）");
      } else if (task.status === "open") {
        reasons.push("邀约还没回应（点顶栏「任务」接受或拒绝）");
      } else if (task.status === "declined") {
        reasons.push("已拒绝");
      } else if (task.status === "expired") {
        reasons.push("邀约已经过期");
      } else if (task.status === "noshow") {
        reasons.push("已爽约");
      } else if (task.status === "done") {
        reasons.push("邀约已经赴约过");
      } else if (task.status === "failed") {
        reasons.push("邀约已经用掉了（上次没成）");
      }
      // accepted：继续往下检查地点和时段
    }

    if (!opts.skipPlaceSlot) {
      if (ev.place && ev.place !== s.place) {
        reasons.push("地点不符：需要在「" + Game.State.placeName(ev.place) + "」");
      }
      if (ev.slot && ev.slot !== slot) {
        reasons.push("时段不符：只在「" + Game.State.SLOT_LABEL[ev.slot] + "」");
      }
    }

    if (ev.onCross) {
      if (s.crossed[ev.id]) reasons.push("阈值已经跨过并触发过");
      else if (!s.pendingCross[ev.id]) reasons.push("阈值还没跨过");
    }

    reasons = reasons.concat(condFail(s, ev.when));

    var roll = null;
    if (ev.random != null) {
      roll = rand01(s, "random", ev.id);
      if (!(roll < ev.random)) reasons.push("random 没过：掷出 " + roll.toFixed(2) + "，需要 < " + ev.random);
    }

    return { ok: reasons.length === 0, reasons: reasons, roll: roll };
  }

  /* ---------- 排队：只读状态，不改任何东西（调试面板可以放心干跑） ---------- */

  function sortedEvents(s) {
    return GameData.events.slice().sort(function (a, b) {
      var d = prio(a) - prio(b);
      if (d !== 0) return d;
      var ra = rand01(s, "tie", a.id), rb = rand01(s, "tie", b.id);
      if (ra !== rb) return ra - rb;
      return a.id < b.id ? -1 : 1;
    });
  }

  function evaluateQueue(s) {
    var list = sortedEvents(s);
    var trace = [];
    var seen = {};
    var okList = [];
    var excluded = {};
    var groupPick = {};
    var stop = null;

    function record(ev) {
      var rec = { id: ev.id, title: evTitle(ev), ok: false, pos: null, reasons: [], note: "", roll: null };
      seen[ev.id] = rec;
      trace.push(rec);
      return rec;
    }

    list.forEach(function (ev) {
      if (seen[ev.id]) return;
      var rec = record(ev);

      if (excluded[ev.id]) { rec.reasons.push(excluded[ev.id]); return; }
      if (stop) { rec.reasons.push("本时段已停止检查（" + stop + "）"); return; }

      var g = gate(s, ev);
      rec.roll = g.roll;
      if (!g.ok) { rec.reasons = g.reasons; return; }

      // solo：轮到它时队列必须还空着；它不阻挡后面的事件
      if (ev.solo && okList.length > 0) {
        rec.reasons.push("solo 不满足：轮到它时队列里已经有 " + okList.length + " 个事件");
        return;
      }

      // group：同组里能过条件的事件按权重只抽一个。
      // 第一次遇到这一组时就把签抽掉，这样"谁被抽中"和检查顺序无关。
      if (ev.group) {
        var gid = ev.group;
        if (!groupPick[gid]) {
          var mates = list.filter(function (x) {
            if (x.group !== gid) return false;
            if (x.id === ev.id) return true;
            if (okList.indexOf(x.id) >= 0) return false;   // 已经排上的不再参与
            return gate(s, x).ok;
          });
          var total = 0;
          mates.forEach(function (x) { total += Math.max(0, x.weight == null ? 1 : x.weight); });

          var r = rand01(s, "group", gid) * total, acc = 0, chosen = mates[0];
          for (var i = 0; i < mates.length; i++) {
            acc += Math.max(0, mates[i].weight == null ? 1 : mates[i].weight);
            if (r < acc) { chosen = mates[i]; break; }
          }

          groupPick[gid] = { ids: mates.map(function (x) { return x.id; }), chosen: chosen.id, weight: chosen.weight == null ? 1 : chosen.weight };
          mates.forEach(function (x) {
            if (x.id !== chosen.id) excluded[x.id] = "同组未抽中（抽中了 " + chosen.id + "）";
          });
        }

        if (groupPick[gid].chosen !== ev.id) {
          rec.reasons.push("同组未抽中（抽中了 " + groupPick[gid].chosen + "）");
          return;
        }
        rec.note = "同组按权重抽中（权重 " + groupPick[gid].weight + "）";
      }

      okList.push(ev.id);
      rec.ok = true;
      rec.pos = okList.length;
      if (!rec.note && ev.random != null) rec.note = "random 掷出 " + rec.roll.toFixed(2) + "（< " + ev.random + "）";

      // only：通过后不再检查后面的事件
      if (isOnly(ev)) stop = "only：" + ev.id;

      // duration：占当前 + 下一时段；今天队列里剩下的事件不再执行
      if (ev.duration >= 2) {
        stop = "duration：" + ev.id;
        var extend = s.slotIndex !== 2;
        rec.note = (rec.note ? rec.note + "；" : "") +
          (extend ? "占当前 + 下一时段" : "占当前时段（今天最后一个时段，不顺延到第二天）");
        list.forEach(function (x) {
          if (x.id === ev.id || okList.indexOf(x.id) >= 0) return;
          if (!excluded[x.id]) excluded[x.id] = "被 duration 跳过（本时段余下事件不再执行）";
        });
      }
    });

    return { ok: okList, trace: trace, stop: stop };
  }

  /* ---------- 结算 ---------- */

  function copyCharStats(cs) {
    var out = {};
    Object.keys(cs || {}).forEach(function (cid) {
      out[cid] = Object.assign({}, cs[cid]);
    });
    return out;
  }

  function snap(s) {
    return {
      stats: Object.assign({}, s.playerStats),
      charStats: copyCharStats(s.charStats),
      flags: Object.keys(s.flags).filter(function (f) { return s.flags[f]; })
    };
  }

  function diffStats(before, after) {
    var out = {};
    Object.keys(after || {}).forEach(function (k) {
      if (typeof after[k] !== "number") return;
      var d = (after[k] || 0) - ((before && before[k]) || 0);
      if (d !== 0) out[k] = (d > 0 ? "+" : "") + d;
    });
    return out;
  }

  function diffCharStats(before, after) {
    var out = {};
    Object.keys(after || {}).forEach(function (cid) {
      var b = (before && before[cid]) || {};
      var a = after[cid] || {};
      var one = {};
      Object.keys(a).forEach(function (k) {
        if (typeof a[k] !== "number") return;
        var d = a[k] - (b[k] || 0);
        if (d !== 0) one[k] = (d > 0 ? "+" : "") + d;
      });
      if (Object.keys(one).length) out[cid] = one;
    });
    return out;
  }

  function diffFlags(before, after) {
    var added = after.filter(function (f) { return before.indexOf(f) < 0; });
    var removed = before.filter(function (f) { return after.indexOf(f) < 0; });
    return { added: added, removed: removed };
  }

  function shortCharName(id) {
    if (id === "*") return "本场参与者";
    var c = Game.State.charById(id);
    if (!c) return id;
    var parts = String(c.name || "").split("·");
    return parts[parts.length - 1] || c.name || id;
  }

  function signed(v) { return (v > 0 ? "+" : "") + v; }

  function describeEffect(eff) {
    if (!eff) return "（没配 onEnd / onMiss）";
    var parts = [];
    if (eff.stats) {
      var playerParts = [];
      var legacyParts = {};
      Object.keys(eff.stats).forEach(function (k) {
        var v = eff.stats[k];
        var alias = aliasOf(k);
        if (alias) legacyParts[alias] = (legacyParts[alias] || 0) + Number(v);
        else playerParts.push(statName(k) + " " + signed(v));
      });
      if (playerParts.length) parts.push(playerParts.join("、"));
      var lp = Object.keys(legacyParts).map(function (k) {
        return "本场参与者 " + statName(k) + " " + signed(legacyParts[k]);
      });
      if (lp.length) parts.push(lp.join("、"));
    }
    if (eff.charStats) {
      var cp = [];
      Object.keys(eff.charStats).forEach(function (cid) {
        var one = eff.charStats[cid] || {};
        Object.keys(one).forEach(function (k) {
          cp.push(shortCharName(cid) + " " + statName(k) + " " + signed(one[k]));
        });
      });
      if (cp.length) parts.push(cp.join("、"));
    }
    if (eff.flags && eff.flags.length) parts.push("标记 +" + eff.flags.join("/"));
    if (eff.clearFlags && eff.clearFlags.length) parts.push("标记 -" + eff.clearFlags.join("/"));
    if (eff.log) parts.push("旁白「" + eff.log + "」");
    return parts.length ? parts.join("；") : "（没写效果）";
  }

  // 只结算场上这一个事件；结算完立刻清空，重复点、重新生成都不会二次结算
  function settleActive(s) {
    var out = [];
    s.active.forEach(function (a) {
      if (a.status !== "active") return;
      a.status = "settling";
      var ev = byId(a.eventId);
      if (!ev) { a.status = "miss"; return; }

      var ok = evalEnd(s, ev.endWhen);
      a.status = ok ? "done" : "miss";
      s.outcome[ev.id] = a.status;

      var eff = ok ? ev.onEnd : ev.onMiss;
      var before = snap(s);
      applyEffect(s, eff, ev.id, ev);
      var after = snap(s);

      var item = {
        id: ev.id,
        title: evTitle(ev),
        status: a.status,
        effects: describeEffect(eff),
        delta: diffStats(before.stats, after.stats),
        charDelta: diffCharStats(before.charStats, after.charStats),
        flags: diffFlags(before.flags, after.flags)
      };
      // 邀约型事件：任务跟着落定（做成 → done；没达成 endWhen → failed）
      if (ev.type === "invite") {
        Game.Tasks.finish(s, ev.id, ok, {
          effects: item.effects, delta: item.delta, charDelta: item.charDelta, flags: item.flags
        });
      }
      out.push(item);
    });
    s.active = [];
    return out;
  }

  function evalEnd(s, end) {
    if (!end) return true;
    if (end.minTurns != null && s.scene.turns < end.minTurns) return false;
    if (end.said && end.said.length) {
      var hit = end.said.some(function (k) { return s.scene.said.indexOf(k) >= 0; });
      if (!hit) return false;
    }
    if (end.stats) {
      var keys = Object.keys(end.stats);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (aliasOf(k)) {
          if (!anyCharStatOk(s, k, end.stats[k])) return false;
        } else if (!cmpOk((s.playerStats && s.playerStats[k]) || 0, end.stats[k])) {
          return false;
        }
      }
    }
    if (end.charStats) {
      var cids = Object.keys(end.charStats);
      for (var ci = 0; ci < cids.length; ci++) {
        var cid = cids[ci];
        var want = end.charStats[cid] || {};
        var cs = (s.charStats && s.charStats[cid]) || {};
        var cks = Object.keys(want);
        for (var ck = 0; ck < cks.length; ck++) {
          if (!cmpOk(cs[cks[ck]] || 0, want[cks[ck]])) return false;
        }
      }
    }
    if (end.flags) {
      for (var j = 0; j < end.flags.length; j++) if (!s.flags[end.flags[j]]) return false;
    }
    if (end.noFlags) {
      for (var k = 0; k < end.noFlags.length; k++) if (s.flags[end.noFlags[k]]) return false;
    }
    return true;
  }

  function checkCrossings(s) {
    GameData.events.forEach(function (ev) {
      if (!ev.onCross) return;
      if (s.crossed[ev.id] || s.firedOnce[ev.id]) return;
      if (statsOk(s, ev.when && ev.when.stats)) s.pendingCross[ev.id] = true;
    });
  }

  // 事件效果的归属角色：优先事件写明的 participants，其次 speakers，最后才是此刻在场的人。
  // （不入场就结算的 onDecline / onNoShow 也要能把好感/信任记到该记的人头上）
  function effectTargets(s, ev) {
    if (ev) {
      if (Array.isArray(ev.participants) && ev.participants.length) {
        return ev.participants.filter(function (id) { return !!Game.State.charById(id); });
      }
      if (Array.isArray(ev.speakers) && ev.speakers.length) {
        return ev.speakers.filter(function (id) { return !!Game.State.charById(id); });
      }
    }
    return Game.State.presentIds();
  }

  function applyEffect(s, eff, source, ev) {
    if (!eff) return;
    var legacySource = "事件 " + source;
    var effectOpts = {
      role: "event",
      sourceId: ev && ev.id ? ev.id : String(source || ""),
      eventId: ev && ev.id ? ev.id : null,
      reason: "事件结算：" + (ev && ev.title ? ev.title : source)
    };
    if (eff.stats) {
      var playerDelta = {};
      var legacyDelta = {};
      Object.keys(eff.stats).forEach(function (k) {
        var alias = aliasOf(k);
        if (alias) legacyDelta[alias] = (legacyDelta[alias] || 0) + Number(eff.stats[k]);
        else playerDelta[k] = eff.stats[k];
      });
      if (Object.keys(playerDelta).length) {
        Game.State.applyStats(playerDelta, legacySource, effectOpts);
      }
      if (Object.keys(legacyDelta).length) {
        var ids = effectTargets(s, ev);
        if (ids.length) {
          var byChar = {};
          ids.forEach(function (id) { byChar[id] = Object.assign({}, legacyDelta); });
          Game.State.applyCharStats(byChar, legacySource, effectOpts);
        }
      }
    }
    if (eff.charStats) {
      var targets = effectTargets(s, ev);
      var expanded = {};
      Object.keys(eff.charStats).forEach(function (cid) {
        var ids = cid === "*" ? targets : [cid];
        var one = eff.charStats[cid] || {};
        ids.forEach(function (id) {
          expanded[id] = expanded[id] || {};
          Object.keys(one).forEach(function (k) {
            expanded[id][k] = (expanded[id][k] || 0) + Number(one[k]);
          });
        });
      });
      if (Object.keys(expanded).length) Game.State.applyCharStats(expanded, legacySource, effectOpts);
    }
    if (eff.flags) eff.flags.forEach(function (f) { s.flags[f] = true; });
    if (eff.clearFlags) eff.clearFlags.forEach(function (f) { delete s.flags[f]; });
    if (eff.log) {
      Game.Memory.append(s, {
        kind: "narrator",
        text: eff.log,
        witnesses: Game.State.presentIds()
      });
    }
    checkCrossings(s);
  }

  function applyAction(s, kind) {
    var delta = GameData.rules.actions[kind];
    if (!delta) return;
    var label = kind === "travel" ? "行动：前往" : "行动：原地停留";
    Game.State.applyStats(delta, label, {
      role: "action", sourceId: kind, reason: label
    });
    checkCrossings(s);
  }

  /* 事件真正上场时才：打 once 标记、记下发生在哪个时段（depends 要用） */
  function activate(s, ev) {
    s.active.push({ eventId: ev.id, status: "active" });
    s.firedOnce[ev.id] = true;
    s.firedAt[ev.id] = Game.State.absSlot();
    if (ev.onCross) {
      s.crossed[ev.id] = true;
      delete s.pendingCross[ev.id];
    }
  }

  /* ---------- 场景：一个时段里逐场上演 ---------- */

  function freshScene(s) {
    s.scene = { turns: 0, said: "", startSeq: s.seq };
  }

  function defaultChat(s) {
    var here = Game.State.presentChars();
    s.chat = here.length >= 2
      ? { mode: "group", target: null }
      : { mode: "private", target: here.length ? here[0].id : null };
  }

  // 开下一场：固定队列里有就上场（一个事件一场）；队列空时尝试抽一个互动事件；都不行就是"自由场"
  function nextScene(s) {
    s.active = [];
    freshScene(s);
    defaultChat(s);
    while (s.queue.length) {
      var ev = byId(s.queue.shift());
      if (ev) {
        activate(s, ev);
        return ev;
      }
    }
    if (Game.InteractionEvents && !s.activeInteraction) {
      var draw = Game.InteractionEvents.drawForScene(s, { turn: (s.actionState && s.actionState.turn) || 0 });
      if (draw && draw.ok && draw.event) return draw.event;
    }
    return null;
  }

  function storySuspensionActive(s) {
    return !!(s && s.story && s.story.suspension && typeof s.story.suspension === "object");
  }

  function storyRuns(s) {
    var run = s && s.story && s.story.active;
    return !!(run && run.status === "running");
  }

  /* 阶段 C：开始专属剧情前保存固定事件工作态（不丢 active/queue/queueTrace/scene/actionUsed/lastSettle），清空为新的空场景 */
  function pauseFixedSceneForStory(s, ownerRunId) {
    if (!s) return { ok: false, code: "NO_STATE", reason: "没有可用的存档" };
    if (storySuspensionActive(s)) return { ok: false, code: "SUSPENSION_EXISTS", reason: "已有挂起的固定事件快照" };
    var hasActive = Array.isArray(s.active) && s.active.length > 0;
    var hasQueue = Array.isArray(s.queue) && s.queue.length > 0;
    var hasTrace = s.queueTrace != null;
    if (!hasActive && !hasQueue && !hasTrace) return { ok: true, paused: false };
    function cp(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
    var suspension = {
      kind: "fixed_event",
      status: "paused",
      ownerRunId: ownerRunId ? String(ownerRunId) : "",
      createdAt: Date.now(),
      reason: "exclusive_story",
      position: { day: s.day, slotIndex: s.slotIndex, place: s.place },
      runtime: {
        active: cp(Array.isArray(s.active) ? s.active : []),
        queue: cp(Array.isArray(s.queue) ? s.queue : []),
        queueTrace: s.queueTrace == null ? null : cp(s.queueTrace),
        scene: s.scene == null ? null : cp(s.scene),
        actionUsed: !!s.actionUsed,
        lastSettle: s.lastSettle == null ? null : cp(s.lastSettle)
      }
    };
    s.story = (s.story && typeof s.story === "object") ? s.story : {};
    s.story.suspension = suspension;
    s.active = [];
    s.queue = [];
    s.queueTrace = null;
    s.scene = { turns: 0, said: "", startSeq: (typeof s.seq === "number" ? s.seq : 0) };
    s.actionUsed = false;
    s.lastSettle = null;
    return { ok: true, paused: true, ownerRunId: suspension.ownerRunId };
  }

  /* 仅由 StoryDirector.resumeAfterStory 调用：把挂起快照的工作态写回 state */
  function restoreFixedSceneForStory(s, suspension) {
    if (!s || !suspension || !suspension.runtime || typeof suspension.runtime !== "object") return { ok: false, code: "SUSPENSION_INVALID" };
    var rt = suspension.runtime;
    function cp(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
    s.active = cp(Array.isArray(rt.active) ? rt.active : []);
    s.queue = cp(Array.isArray(rt.queue) ? rt.queue : []);
    s.queueTrace = rt.queueTrace == null ? null : cp(rt.queueTrace);
    s.scene = rt.scene == null ? { turns: 0, said: "", startSeq: (typeof s.seq === "number" ? s.seq : 0) } : cp(rt.scene);
    s.actionUsed = !!rt.actionUsed;
    s.lastSettle = rt.lastSettle == null ? null : cp(rt.lastSettle);
    return { ok: true };
  }

  // 在当前地点开场：算一次队列，然后开第一场
  function startSceneAtPlace(s) {
    if (Game.StoryDirector && typeof Game.StoryDirector.inspect === "function") {
      var insp = Game.StoryDirector.inspect(s);
      if (insp && insp.storyActive) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，不能切换/重开固定事件场景" };
      if (insp && insp.fixedSuspended) {
        var recRes = Game.StoryDirector.recoverSuspension(s);
        if (recRes && recRes.resumed) return { ok: true, resumed: true };
      }
    }
    if (s.activeInteraction && Game.InteractionEvents) Game.InteractionEvents.end(s, "scene_changed");
    s.active = [];
    s.queue = [];
    freshScene(s);
    defaultChat(s);

    var p = Game.State.placeById(s.place);
    Game.Memory.append(s, {
      kind: "scene",
      text: p ? p.ambient : "",
      witnesses: Game.State.presentIds()
    });

    var q = evaluateQueue(s);
    s.queue = q.ok.slice();
    s.queueTrace = { day: s.day, slot: s.slotIndex, place: s.place, trace: q.trace, stop: q.stop };
    nextScene(s);
  }

  // 新时段开场：先给任务系统结算过期/爽约（tick），再给条件满足的邀约发任务（issueOffers），最后开场
  function startSlot(s) {
    if (storyRuns(s)) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，时间不会流逝" };
    if (storySuspensionActive(s) && Game.StoryDirector && typeof Game.StoryDirector.recoverSuspension === "function") {
      var recSlot = Game.StoryDirector.recoverSuspension(s);
      if (recSlot && recSlot.resumed) return { ok: true, resumed: true };
    }
    if (Game.Tasks && Game.Tasks.tick) {
      try { Game.Tasks.tick(s); } catch (e) { console.warn("任务系统 tick 出错：", e); }
    }
    issueOffers(s);
    startSceneAtPlace(s);
  }

  // 剧情条件满足的邀约事件（只看剧情条件，不看地点/时段/回应状态）→ 发成 open 任务
  function issueOffers(s) {
    var issued = [];
    sortedEvents(s).forEach(function (ev) {
      if (ev.type !== "invite") return;
      if (s.firedOnce[ev.id] || s.outcome[ev.id]) return;
      if (Game.Tasks.forEvent(s, ev.id)) return;
      var g = gate(s, ev, { skipPlaceSlot: true, skipInvite: true });
      if (!g.ok) return;
      var t = Game.Tasks.issue(s, ev);
      if (t) issued.push(t.id);
    });
    if (issued.length) Game.State.save();
    return issued;
  }

  function boot(s) {
    if (s.bootstrapped) return;
    startSlot(s);
    s.bootstrapped = true;
    Game.State.save();
  }

  /* ---------- 时间推进 ---------- */

  // duration=2 占掉的下一个时段：记下被跳过的是哪个时段，以及里面有没有你答应过的邀约
  function skipNextSlot(s) {
    var idx = s.slotIndex + 1, day = s.day;
    if (idx > 2) { idx = 0; day += 1; }
    var slot = SLOTS[idx];
    var info = { day: day, slot: slot, slotLabel: Game.State.SLOT_LABEL[slot], missed: [] };
    var abs = day * 3 + idx;
    Game.Tasks.list(s).forEach(function (t) {
      if (t.status !== "accepted" || !t.eventId) return;
      if (t.deadlineAbs != null && abs > t.deadlineAbs) return;
      var ev = byId(t.eventId);
      if (!ev) return;
      if (ev.slot && ev.slot !== slot) return;
      info.missed.push({ id: t.id, title: t.title });
    });
    s.lastSkip = info;
    return info;
  }

  // 一个时段收尾：没行动就补"原地停留"的消耗，然后推进；duration 事件一口气走两格
  function advanceSlot(s, skip) {
    if (storyRuns(s)) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，不能推进时段" };
    if (!s.actionUsed) applyAction(s, "stay");
    s.actionUsed = false;

    var canSkip = !!skip && s.slotIndex !== 2;   // 晚上不顺延到第二天
    var info = canSkip ? skipNextSlot(s) : null;
    var steps = canSkip ? 2 : 1;
    var nextDay = s.day, nextIdx = s.slotIndex;
    for (var i = 0; i < steps; i++) {
      nextIdx += 1;
      if (nextIdx > 2) { nextIdx = 0; nextDay += 1; }
    }
    if (nextDay !== s.day || nextIdx !== s.slotIndex) {
      if (Game.WorldState && Game.WorldState.applyEffects) {
        var effects = [];
        if (nextDay !== s.day) effects.push({ path: "world.day", operation: "set", value: nextDay });
        if (nextIdx !== s.slotIndex) effects.push({ path: "world.slot", operation: "set", value: SLOTS[nextIdx] });
        var res = Game.WorldState.applyEffects(effects, {
          state: s, source: "scheduler", reason: "时段推进",
          sourceId: info ? "skip_duration" : "next_slot", save: false
        });
        if (!res.ok) {
          // 理论上不会失败：回退直接推进，避免卡死时间
          console.warn("时段推进通过 WorldState 失败，已回退旧逻辑：", res.error && res.error.message);
          s.day = nextDay;
          s.slotIndex = nextIdx;
        }
      } else {
        s.day = nextDay;
        s.slotIndex = nextIdx;
      }
    }

    startSlot(s);
    return info;
  }

  /* ---------- 玩家动作 ---------- */

  function travel(s, placeId) {
    if (storyRuns(s)) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，不能前往其他地点" };
    if (s.active.length) return { ok: false, reason: "这一场还没结束，先点「结束本场」" };
    if (s.queue.length) return { ok: false, reason: "本时段还排着 " + s.queue.length + " 场，先演完再走" };
    if (s.activeInteraction) return { ok: false, reason: "互动事件还没结束，先聊完或点「结束本场」" };
    if (s.actionUsed) return { ok: false, reason: "这个时段已经行动过了" };
    if (placeId === s.place) return { ok: false, reason: "你已经在这里了" };
    if (!Game.State.placeById(placeId)) return { ok: false, reason: "地点不存在：" + placeId };

    applyAction(s, "travel");
    if (Game.WorldState && Game.WorldState.set) {
      var moved = Game.WorldState.set("world.place", placeId, {
        state: s, source: "scheduler", reason: "前往地点：" + (Game.State.placeName(placeId) || placeId),
        sourceId: placeId, save: false
      });
      if (!moved.ok) {
        // 回退旧逻辑（极旧环境未加载 WorldState 时；正常情况下不会发生）
        s.place = placeId;
      }
    } else {
      s.place = placeId;
    }
    s.actionUsed = true;
    var started = startSceneAtPlace(s);
    Game.State.save();
    return started && started.resumed ? { ok: true, resumed: true } : { ok: true };
  }

  /* 结束本场：只结算这一场 → 还有下一场就接上，没有就推进时段 */
  function endScene(s) {
    if (storyRuns(s)) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，不能结束当前场景" };
    var now = Date.now();
    if (now - (s.lastEndAt || 0) < 400) return { ok: false, reason: "刚结算过，缓一下再点" };
    s.lastEndAt = now;

    var meta = {
      day: s.day,
      slot: s.slotIndex,
      place: s.place,
      slotName: Game.State.SLOT_LABEL[Game.State.SLOTS[s.slotIndex]],
      placeName: Game.State.placeName(s.place),
      witnesses: Game.State.presentIds(),
      turns: s.scene.turns
    };

    var evNow = primaryEvent(s);
    var statsBefore = Object.assign({}, s.playerStats);
    var charStatsBefore = copyCharStats(s.charStats);
    var settled = settleActive(s);
    var interactionEnded = null;
    if (s.activeInteraction && Game.InteractionEvents) {
      interactionEnded = Game.InteractionEvents.end(s, "scene_end");
    }

    s.lastSettle = {
      at: "第" + meta.day + "天" + meta.slotName + " · " + meta.placeName,
      event: evNow ? evNow.id : null,
      interaction: interactionEnded,
      items: settled,
      stats: diffStats(statsBefore, s.playerStats),
      charStats: diffCharStats(charStatsBefore, s.charStats),
      turns: meta.turns
    };

    // 下一场：队列里还有就接着演；演完就推进时段（duration 会连跳两格）
    // 互动事件结束/手工结束本场后直接进入下一时段；互动事件自然结束后不自动续抽，剩下一轮是自由场。
    var next = null, advanced = null;
    if (s.queue.length) {
      next = nextScene(s);
    } else {
      advanced = advanceSlot(s, !!(evNow && evNow.duration >= 2));
    }

    Game.State.save();
    return {
      ok: true,
      settled: settled,
      interactionEnded: interactionEnded,
      lastSettle: s.lastSettle,
      next: next ? { id: next.id, title: evTitle(next) } : null,
      advanced: advanced
    };
  }

  /* ---------- 谁说话（由代码决定，不由模型决定） ---------- */

  function sortByPriority(list) {
    return list.slice().sort(function (a, b) { return a.speakPriority - b.speakPriority; });
  }

  function decideSpeakers(s, present, ev) {
    if (!present.length) return [];

    if (s.chat && s.chat.mode === "private") {
      var target = present.filter(function (c) { return c.id === s.chat.target; })[0];
      if (target) return [target];
      return sortByPriority(present).slice(0, 1);
    }

    var pool = sortByPriority(present);
    if (ev && Array.isArray(ev.speakers)) {
      if (ev.speakers.length === 0) return [];
      var only = pool.filter(function (c) { return ev.speakers.indexOf(c.id) >= 0; });
      if (only.length) pool = only;
    }
    return pool.slice(0, 2);
  }

  function previewSpeakers(s) {
    return decideSpeakers(s, Game.State.presentChars(), primaryEvent(s));
  }

  function setChat(s, mode, target) {
    s.chat = { mode: mode === "private" ? "private" : "group", target: target || null };
    Game.State.save();
  }

  async function say(s, text, onProgress) {
    if (storyRuns(s)) return { ok: false, code: "STORY_ACTIVE", reason: "专属剧情进行中，请使用统一剧情输入" };
    text = (text || "").trim();
    if (!text) return { ok: false, reason: "先说点什么" };

    var present = Game.State.presentChars();
    if (!present.length) return { ok: false, reason: "这里没有能回话的人" };

    var mode = (s.chat && s.chat.mode === "private") ? "private" : "group";
    var ev = primaryEvent(s);
    var speakers = decideSpeakers(s, present, ev);

    var witnesses = mode === "private"
      ? speakers.map(function (c) { return c.id; })
      : present.map(function (c) { return c.id; });
    if (mode === "private" && !witnesses.length) witnesses = [present[0].id];

    s.scene.turns += 1;
    // 动作/互动事件轮次：每次玩家发言回合 +1（多个 NPC 同一轮只算一轮）
    var actionTurn = 0;
    if (Game.Actions) {
      var as = Game.Actions.getState(s);
      as.turn = Math.max(0, Number(as.turn) || 0) + 1;
      actionTurn = as.turn;
    }
    var sceneTurnNow = s.scene.turns;
    var atAbsNow = (Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0;

    s.scene.said += text + "\n";
    var playerRec = Game.Memory.append(s, {
      kind: "say", speaker: "player", text: text, witnesses: witnesses
    });

    // 玩家原话里的明确拒绝/暂停/离开/少量正向信号：先写规则信号，再决定本轮模式
    var ruleSignals = [];
    if (Game.Actions && Game.Actions.addRuleSignals) {
      ruleSignals = Game.Actions.addRuleSignals(s, witnesses, text, actionTurn, {
        atAbs: atAbsNow, sceneTurn: sceneTurnNow
      });
    }

    // 玩家消息一落账就立刻存盘并通知界面刷新，不等模型返回
    Game.State.save();
    if (onProgress) onProgress({ type: "player", record: playerRec });

    if (!speakers.length) {
      Game.Memory.append(s, {
        kind: "narrator", text: "没有人接话。", witnesses: present.map(function (c) { return c.id; })
      });
      Game.State.save();
      return { ok: true, spoke: 0 };
    }

    // 固定事件优先；只有没有固定 active/queue 且存在互动事件时，本轮才走互动调度
    if (ev && s.activeInteraction && Game.InteractionEvents) {
      Game.InteractionEvents.end(s, "scene_changed");
    }
    var interactionDecision = null;
    var decisionRef = null;
    var turnCtx = {
      turn: actionTurn,
      sceneTurn: sceneTurnNow,
      fixedEventId: ev ? ev.id : null,
      action: null,
      actionCharId: null,
      interactionDecision: null,
      primarySpeakerId: speakers[0] ? speakers[0].id : null
    };
    var beforeInteraction = null;
    var beforeLastTurn = null;
    if (!ev && !s.queue.length && s.activeInteraction && Game.InteractionEvents) {
      var ist = Game.InteractionEvents.ensureState(s);
      beforeInteraction = s.activeInteraction ? JSON.parse(JSON.stringify(s.activeInteraction)) : null;
      beforeLastTurn = ist.lastTurn ? JSON.parse(JSON.stringify(ist.lastTurn)) : null;
      interactionDecision = Game.InteractionEvents.beginTurn(s, {
        turn: actionTurn,
        sceneTurn: sceneTurnNow,
        actionCharId: speakers[0] ? speakers[0].id : null,
        playerSignals: ruleSignals
      });
      if (interactionDecision && interactionDecision.hasInteraction) {
        decisionRef = {
          hasInteraction: true,
          decisionId: interactionDecision.decisionId,
          eventId: interactionDecision.eventId,
          eventTitle: interactionDecision.eventTitle,
          interactionTurnCount: interactionDecision.interactionTurnCount,
          attemptedTurnCount: interactionDecision.interactionTurnCount,
          turn: interactionDecision.turn,
          sceneTurn: interactionDecision.sceneTurn,
          mode: interactionDecision.mode,
          ended: false
        };
        turnCtx.interactionDecision = decisionRef;
        turnCtx.action = interactionDecision.action || null;
        turnCtx.actionCharId = interactionDecision.actionCharId || null;
      }
    }

    var spoke = 0;
    var turns = [];
    for (var i = 0; i < speakers.length; i++) {
      var char = speakers[i];
      var isPrimary = i === 0;
      // 长期记忆超过 12 条时先把旧的压缩成摘要（按这个角色单独压，原始记录不删）
      await Game.Memory.ensureDigest(s, char.id);
      var speakerCtx = {
        turn: turnCtx.turn,
        sceneTurn: turnCtx.sceneTurn,
        fixedEventId: turnCtx.fixedEventId,
        action: (isPrimary && turnCtx.action) ? turnCtx.action : null,
        actionCharId: (isPrimary && turnCtx.action) ? (turnCtx.action.charId || null) : null,
        interactionDecision: decisionRef,
        primarySpeakerId: turnCtx.primarySpeakerId
      };
      var req = Game.Model.buildRequest(s, char, ev, text, speakerCtx);
      req.actionTurn = actionTurn;
      req.turnContext = speakerCtx;
      // 受众（witnesses）由业务层在这里确定并随请求上下文保留；重试/生成都不得重新推导
      req.witnesses = witnesses.slice();
      if (onProgress) onProgress({ type: "start", char: char });
      var res = await Game.Model.call(req, {
        onDelta: function (d) { if (onProgress) onProgress({ type: "delta", char: char, delta: d }); }
      });

      if (!res.ok) {
        // 本轮还没有任何 AI 回复成功落库：把互动事件轮次/最后决策恢复到本轮开始前，
        // 重试同一请求时仍使用同一个 decisionId / action，不重抽也不错误推进事件。
        if (spoke === 0 && beforeInteraction && s.activeInteraction) {
          s.activeInteraction = beforeInteraction;
          if (Game.InteractionEvents && Game.InteractionEvents.ensureState) {
            var stRestore = Game.InteractionEvents.ensureState(s);
            stRestore.lastTurn = beforeLastTurn;
          }
          if (interactionDecision) interactionDecision.interactionTurnCount = beforeInteraction.turnCount;
          if (decisionRef) decisionRef.interactionTurnCount = beforeInteraction.turnCount;
        }
        Game.State.save();
        return { ok: false, error: res.error, errorCode: res.code || null, req: req, witnesses: witnesses.slice(), spoke: spoke, turns: turns };
      }

      var added = Game.Memory.appendWorldReply(s, char.id, res.text, {
        witnesses: witnesses, chatId: "scene", eventId: ev ? ev.id : (s.activeInteraction ? s.activeInteraction.eventId : null),
        thinking: (res.entry && res.entry.response) ? res.entry.response.reasoning : ""
      });
      var rec = added.visible || added.inner;
      // 元数据在正文落库后统一校验/记录；只写玩家信号 + 幂等记录 JS 已选动作，不改 witnesses、文案或时间
      var metaResult = null;
      if (Game.Actions) {
        metaResult = Game.Actions.applyMeta(s, char.id, added.parsed ? added.parsed.meta : null, req, {
          replySeq: rec ? rec.seq : null,
          turn: actionTurn,
          atAbs: atAbsNow,
          sceneTurn: sceneTurnNow
        });
      }
      turns.push({
        req: req,
        seq: rec ? rec.seq : null,
        visibleSeq: added.visible ? added.visible.seq : null,
        innerSeq: added.inner ? added.inner.seq : null,
        speaker: char.id,
        metaResult: metaResult
      });
      spoke += 1;
      if (onProgress) onProgress({ type: "char", char: char, record: rec });
    }

    // 整轮所有发言成功后再推进/结束互动事件；afterTurn 按 decisionId 幂等，同轮只记一次
    var interactionAfter = null;
    if (interactionDecision && interactionDecision.hasInteraction && Game.InteractionEvents) {
      interactionAfter = Game.InteractionEvents.afterTurn(s, interactionDecision, { turn: actionTurn });
      if (interactionAfter && decisionRef) decisionRef.ended = true;
    }

    Game.State.save();
    return {
      ok: true, spoke: spoke, turns: turns,
      speakers: speakers.map(function (c) { return c.name; }),
      interactionDecision: interactionDecision,
      interactionAfter: interactionAfter
    };
  }

  /* ---------- 场景指令（界面、调试、请求共用这一份） ---------- */

  function goalFor(ev, charId) {
    if (!ev || ev.goal == null) return "";
    if (typeof ev.goal === "string") return ev.goal;
    return ev.goal[charId] || "";
  }

  function mustNotFor(ev, charId) {
    if (!ev || !ev.mustNot) return [];
    if (Array.isArray(ev.mustNot)) return ev.mustNot.slice();
    return (ev.mustNot[charId] || []).slice();
  }

  function participantsFor(s, ev) {
    if (!ev) return [];
    var here = Game.State.presentIds();
    if (Array.isArray(ev.participants)) {
      return here.filter(function (id) { return ev.participants.indexOf(id) >= 0; });
    }
    if (Array.isArray(ev.speakers) && ev.speakers.length) {
      return here.filter(function (id) { return ev.speakers.indexOf(id) >= 0; });
    }
    return here;
  }

  function primaryEvent(s) {
    return s.active.length ? byId(s.active[0].eventId) : null;
  }

  function directiveFor(s, charId) {
    var ev = primaryEvent(s);
    var empty = { eventId: null, title: "", participant: false, goal: "", mustNot: [], participants: [] };
    if (!ev) return empty;

    var parts = participantsFor(s, ev);
    var isP = parts.indexOf(charId) >= 0;
    return {
      eventId: ev.id,
      title: evTitle(ev),
      participant: isP,
      goal: isP ? goalFor(ev, charId) : "",
      mustNot: isP ? mustNotFor(ev, charId) : [],
      participants: parts
    };
  }

  // 界面用：本时段还排着几场、下一场叫什么
  function queueInfo(s) {
    var next = s.queue.length ? byId(s.queue[0]) : null;
    return {
      left: s.queue.length,
      nextId: next ? next.id : null,
      nextTitle: next ? evTitle(next) : ""
    };
  }

  function sceneLocked(s) {
    return !!s.active.length || s.queue.length > 0;
  }

  /* ---------- 依赖自检 ---------- */

  function validate() {
    var problems = {
      missing: [], cycles: [], badStat: [], badPlace: [], badChar: [], dupId: [], badSchedule: [],
      badField: [], legacy: [], warnings: []
    };
    var ids = {};

    GameData.events.forEach(function (ev) {
      if (ids[ev.id]) problems.dupId.push(ev.id);
      ids[ev.id] = true;
    });

    var pDefs = GameData.rules.playerStats || {};
    var cDefs = GameData.rules.characterStats || {};
    var aliasMap = GameData.rules.legacyStatAlias || {};

    GameData.events.forEach(function (ev) {
      happenedOf(ev).forEach(function (a) {
        if (!ids[a]) problems.missing.push(ev.id + " 的 happened 里 " + a + " 不存在");
      });
      dependsOf(ev).forEach(function (a) {
        if (!ids[a]) problems.missing.push(ev.id + " 的 depends 里 " + a + " 不存在");
      });
      if (ev.after) problems.legacy.push(ev.id + " 用的是旧字段 after（已按 happened 处理）");
      if (ev.exclusive) problems.legacy.push(ev.id + " 用的是旧字段 exclusive（已按 only 处理）");

      if (ev.place && !Game.State.placeById(ev.place)) {
        problems.badPlace.push(ev.id + " 的地点 " + ev.place + " 不存在");
      }
      [ev.onEnd, ev.onMiss, ev.onDecline, ev.onNoShow].forEach(function (eff) {
        if (!eff) return;
        if (eff.stats) {
          Object.keys(eff.stats).forEach(function (k) {
            var okPlayer = pDefs[k] && (pDefs[k].type || "number") === "number";
            var okAlias = !!aliasMap[k];
            if (!okPlayer && !okAlias) {
              problems.badStat.push(ev.id + " 里的玩家数值 " + k + " 不在 rules.playerStats 里");
            }
          });
        }
        if (eff.charStats) {
          Object.keys(eff.charStats).forEach(function (cid) {
            if (cid !== "*" && !Game.State.charById(cid)) {
              problems.badChar.push(ev.id + " 的 charStats 指定了不存在的角色 " + cid);
              return;
            }
            var one = eff.charStats[cid] || {};
            Object.keys(one).forEach(function (k) {
              if (!cDefs[k] || (cDefs[k].type || "number") !== "number") {
                problems.badStat.push(ev.id + " 里的角色数值 " + k + " 不在 rules.characterStats 里");
              }
            });
          });
        }
      });
      (ev.speakers || []).forEach(function (c) {
        if (!Game.State.charById(c)) problems.badChar.push(ev.id + " 指定的角色 " + c + " 不存在");
      });
      (ev.participants || []).forEach(function (c) {
        if (!Game.State.charById(c)) problems.badChar.push(ev.id + " 的参与者 " + c + " 不存在");
      });
      if (ev.goal && typeof ev.goal === "object") {
        Object.keys(ev.goal).forEach(function (c) {
          if (!Game.State.charById(c)) problems.badChar.push(ev.id + " 的 goal 分了给 " + c + "，但这个角色不存在");
        });
      }
      if (ev.mustNot && !Array.isArray(ev.mustNot)) {
        Object.keys(ev.mustNot).forEach(function (c) {
          if (!Game.State.charById(c)) problems.badChar.push(ev.id + " 的 mustNot 分了给 " + c + "，但这个角色不存在");
        });
      }

      if (ev.priority != null && typeof ev.priority !== "number") problems.badField.push(ev.id + " 的 priority 不是数字");
      if (ev.type === "invite") {
        if (!ev.place) problems.badField.push(ev.id + " 是邀约事件，必须写 place（约定地点）");
        if (ev.expiresIn != null && !(typeof ev.expiresIn === "number" && ev.expiresIn >= 1)) {
          problems.badField.push(ev.id + " 的 expiresIn 要是 ≥1 的数字（有效期几个时段）");
        }
      }
      if (ev.random != null && !(typeof ev.random === "number" && ev.random >= 0 && ev.random <= 1)) {
        problems.badField.push(ev.id + " 的 random 要写 0~1 之间的小数");
      }
      if (ev.duration != null && ev.duration !== 1 && ev.duration !== 2) {
        problems.badField.push(ev.id + " 的 duration 只支持 1 或 2");
      }
      if (ev.group != null && typeof ev.group !== "string") problems.badField.push(ev.id + " 的 group 要写字符串");
      if (ev.weight != null && !(typeof ev.weight === "number" && ev.weight >= 0)) {
        problems.badField.push(ev.id + " 的 weight 要写 0 或正数");
      }
    });

    Game.State.allChars().forEach(function (c) {
      var sch = c.schedule || {};
      var hasAny = false;
      Object.keys(sch).forEach(function (slot) {
        var pid = sch[slot];
        if (pid) hasAny = true;
        if (pid && !Game.State.placeById(pid)) {
          problems.badSchedule.push(c.id + " 的 " + slot + " 排到了不存在的地点 " + pid);
        }
      });
      if (!hasAny) problems.warnings.push(c.id + " 的日程为空，所有时段都不会在任何地点出现");
    });

    // 循环依赖
    var temp = {}, perm = {};
    function visit(id, path) {
      if (perm[id]) return;
      if (temp[id]) {
        problems.cycles.push(path.concat(id).join(" → "));
        return;
      }
      temp[id] = true;
      var ev = byId(id);
      var deps = ev ? happenedOf(ev).concat(dependsOf(ev)) : [];
      deps.forEach(function (a) {
        if (ids[a]) visit(a, path.concat(id));
      });
      temp[id] = false;
      perm[id] = true;
    }
    Object.keys(ids).forEach(function (id) { visit(id, []); });

    problems.total =
      problems.missing.length + problems.cycles.length + problems.badStat.length +
      problems.badPlace.length + problems.badChar.length + problems.dupId.length +
      problems.badSchedule.length + problems.badField.length;

    return problems;
  }

  return {
    TYPE_LABEL: TYPE_LABEL,
    byId: byId,
    evTitle: evTitle,
    prio: prio,
    gate: gate,
    evaluateQueue: evaluateQueue,
    queueInfo: queueInfo,
    sceneLocked: sceneLocked,
    boot: boot,
    startSlot: startSlot,
    issueOffers: issueOffers,
    startSceneAtPlace: startSceneAtPlace,
    travel: travel,
    endScene: endScene,
    say: say,
    setChat: setChat,
    previewSpeakers: previewSpeakers,
    settleActive: settleActive,
    pauseFixedSceneForStory: pauseFixedSceneForStory,
    restoreFixedSceneForStory: restoreFixedSceneForStory,
    // 任务系统（js/tasks.js）结算邀约时共用这一份效果/快照逻辑
    snap: snap,
    diffStats: diffStats,
    diffCharStats: diffCharStats,
    applyEffect: applyEffect,
    effectTargets: effectTargets,
    describeEffect: describeEffect,
    diffFlags: diffFlags,
    directiveFor: directiveFor,
    goalFor: goalFor,
    mustNotFor: mustNotFor,
    participantsFor: participantsFor,
    primaryEvent: primaryEvent,
    validate: validate,
    cmpText: cmpText,
    statName: statName
  };
})();
