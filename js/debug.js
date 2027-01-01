/* 调试面板 —— 当前数值、每个事件为什么没触发、依赖检查、每次模型调用的完整内容
 *
 * 新增（阶段一）：
 *   - 模型调用：每次调用的完整请求 + 完整回复（含旧版摘要 / 长期记忆压缩 / 连接测试），
 *     可按角色或类型筛选，可一键复制（不含密钥）
 *   - 本场摘要已停用；旧存档里已有的 summary 记录仍按原样显示
 *   - 记忆视角改成三个阶段一的口径：本场听到 / 长期原文 / 已压缩段数
 */
window.Game = window.Game || {};

Game.Debug = (function () {
  "use strict";

  var KIND_LABEL = { chat: "对话", summary: "旧版摘要", memory: "记忆压缩", ping: "连接测试" };
  var callFilter = "all";   // 模块级：面板重新渲染时记住上次的筛选

  function esc(str) {
    return String(str == null ? "" : str).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function statName(k) {
    return (Game.State.statLabel && Game.State.statLabel(k)) || k;
  }

  function statusOf(s, ev) {
    var active = s.active.filter(function (a) { return a.eventId === ev.id; })[0];
    if (active) return { text: "本场进行中", cls: "ok" };
    if (s.firedOnce[ev.id] && ev.once) return { text: "已经演过（once）", cls: "" };
    if (s.outcome[ev.id] === "done") return { text: "已完成", cls: "ok" };
    if (s.outcome[ev.id] === "miss") return { text: "已错过", cls: "bad" };
    var g = Game.Scheduler.gate(s, ev);
    if (g.ok) return { text: "条件都满足（还要看本时段排队结果）", cls: "ok" };
    return { text: g.reasons.join("；"), cls: "bad" };
  }

  function fmtStatValue(v) {
    if (Array.isArray(v)) return v.join("、");
    if (typeof v === "boolean") return v ? "是" : "否";
    return String(v == null ? "—" : v);
  }

  function sectionOverview(s) {
    var pDefs = (GameData.rules && GameData.rules.playerStats) || {};
    var pRows = Object.keys(pDefs).map(function (k) {
      var def = pDefs[k] || {};
      var val = s.playerStats ? s.playerStats[k] : undefined;
      var suffix = "";
      if ((def.type || "number") === "number") {
        var hi = def.max != null ? def.max : GameData.rules.clamp[1];
        suffix = (def.unit ? " " + def.unit : "") + " / " + hi;
      }
      return '<div class="row"><span class="k">' + esc(def.name || statName(k)) +
        (def.hidden ? ' <span class="mini">（隐藏，游戏界面看不到）</span>' : '') +
        '</span><span class="v">' + esc(fmtStatValue(val) + suffix) + '</span></div>';
    }).join("");

    var cDefs = (GameData.rules && GameData.rules.characterStats) || {};
    var cRows = Game.State.allChars().map(function (c) {
      var cs = (s.charStats && s.charStats[c.id]) || {};
      var one = Object.keys(cDefs).map(function (k) {
        var def = cDefs[k] || {};
        var hi = def.max != null ? def.max : GameData.rules.clamp[1];
        return esc((def.name || statName(k)) + " " + (cs[k] == null ? 0 : cs[k]) + " / " + hi);
      }).join("　");
      return '<div class="row"><span class="k">' + esc(c.name) + '</span><span class="v">' + one + '</span></div>';
    }).join("");

    var flags = Object.keys(s.flags).filter(function (f) { return s.flags[f]; });
    var flagHtml = flags.length
      ? '<div class="tagline">' + flags.map(function (f) { return '<span class="tag">' + esc(f) + '</span>'; }).join("") + '</div>'
      : '<div class="mini">（还没有标记）</div>';

    var active = s.active.length
      ? s.active.map(function (a) { return '<span class="tag">' + esc(a.eventId) + '</span>'; }).join("")
      : '<span class="mini">本场没有进行中的事件</span>';

    var storeMode = "";
    try {
      var m = Game.Store.mode();
      storeMode = m === "indexeddb" ? "IndexedDB（新）" : (m === "localstorage" ? "localStorage（旧，回退）" : "仅内存（不保存）");
    } catch (e) { storeMode = "—"; }

    return [
      '<div class="sec"><h4>当前</h4>',
      '<div class="row"><span class="k">时间</span><span class="v">第' + s.day + '天 · ' + Game.State.slotLabel() + '</span></div>',
      '<div class="row"><span class="k">地点</span><span class="v">' + esc(Game.State.placeName(s.place)) + '</span></div>',
      '<div class="row"><span class="k">本时段已行动</span><span class="v">' + (s.actionUsed ? "是" : "否") + '</span></div>',
      '<div class="row"><span class="k">在场</span><span class="v">' + (Game.State.presentChars().map(function (c) { return esc(c.name); }).join("、") || "无人") + '</span></div>',
      '<div class="row"><span class="k">本场轮数</span><span class="v">' + s.scene.turns + '</span></div>',
      '<div class="row"><span class="k">存档位置</span><span class="v">' + esc(storeMode) + '</span></div>',
      '<div class="row"><span class="k">模型</span><span class="v">' + (s.settings.mock ? "模拟模式（不联网）" : "真实接口") + '</span></div>',
      '<div class="row"><span class="k">接口</span><span class="v">' + esc(s.settings.mock ? "—" : (Game.Model.normalizeEndpoint(s.settings.endpoint) || "（未填）") + " · " + (s.settings.model || "（未填模型名）")) + '</span></div>',
      '</div>',
      '<div class="sec"><h4>玩家数值</h4>' + pRows + '</div>',
      '<div class="sec"><h4>角色数值（各自独立）</h4>' + (cRows || '<div class="mini">（没有角色）</div>') + '</div>',
      '<div class="sec"><h4>标记</h4>' + flagHtml + '</div>',
      '<div class="sec"><h4>本场事件</h4><div class="tagline">' + active + '</div></div>'
    ].join("");
  }

  /* ---------- 任务 / 邀约（状态机 + 每次结算改了什么） ---------- */

  function sectionTasks(s) {
    var tasks = (Game.Tasks && Game.Tasks.list) ? Game.Tasks.list(s) : [];
    var problems = (Game.Tasks && Game.Tasks.validate) ? Game.Tasks.validate(s) : [];
    var counts = {};
    Game.Tasks.STATUS_KEYS.forEach(function (k) { counts[k] = 0; });
    tasks.forEach(function (t) { if (counts[t.status] != null) counts[t.status] += 1; });

    var html = ['<div class="sec"><h4>任务 / 邀约（' + tasks.length + ' 条）</h4>'];
    html.push('<div class="mini">邀约状态机：待回应 → 已接受 → 已完成 / 失败；待回应还能 → 已拒绝 / 已过期；已接受还能 → 爽约。' +
      '拒绝 / 过期 / 爽约 / 做成 各按事件里的 onDecline / onMiss / onNoShow / onEnd 结算。</div>');
    html.push('<div class="mini">' + Game.Tasks.STATUS_KEYS.map(function (k) {
      return esc(Game.Tasks.STATUS_LABEL[k]) + ' ' + counts[k];
    }).join(' · ') + '</div>');
    if (!tasks.length) html.push('<div class="mini">（现在没有任务 / 邀约）</div>');

    tasks.forEach(function (t) {
      var ev = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
      var row = '<div class="ev-row"><span class="name">' + esc(t.id) + ' · ' + esc(t.title) + '</span>' +
        ' <span class="mini">状态：' + esc(Game.Tasks.STATUS_LABEL[t.status] || t.status) +
        ' · 发布者：' + esc(t.from ? Game.State.charName(t.from) : "—") +
        (t.eventId ? ' · 事件：' + esc(t.eventId) : ' · 手动任务') +
        (t.createdAbs != null ? ' · 发出：' + esc(Game.Tasks.absText(t.createdAbs)) : '') +
        (t.deadlineAbs != null ? ' · 截止：' + esc(Game.Tasks.absText(t.deadlineAbs)) : ' · 不过期') +
        (t.closedAbs != null ? ' · 结束于：' + esc(Game.Tasks.absText(t.closedAbs)) : '') + '</span>';
      if (ev) {
        row += '<div class="why mini">' + esc(Game.Tasks.placeSlotText(ev)) + '（有效期 ' +
          esc(String((t.data && t.data.expiresIn) || 1)) + ' 个时段）</div>';
      }
      if (t.settle) {
        var d = Object.keys(t.settle.delta || {}).map(function (k) {
          return statName(k) + ' ' + t.settle.delta[k];
        }).join('、');
        var fl = t.settle.flags || {};
        var added = fl.added || [], removed = fl.removed || [];
        var f = (added.length || removed.length)
          ? '；标记 ' + (added.length ? '+' + added.join('/') : '') + (removed.length ? ' -' + removed.join('/') : '')
          : '';
        var bad = t.status === 'failed' || t.status === 'noshow' || t.status === 'expired' || t.status === 'declined';
        row += '<div class="why ' + (t.status === 'done' ? 'ok-mark' : (bad ? 'bad-mark' : '')) + '">' +
          '结算（' + esc(t.settle.at || '') + ' · ' + esc(t.settle.reason || '') + '）：' +
          esc(t.settle.effects || '（没写效果）') + (d ? '　→ 实际 ' + esc(d) : '') + esc(f) + '</div>';
      }
      row += '</div>';
      html.push(row);
    });

    if (problems.length) html.push('<div class="bad-mark mini">' + esc(problems.join('；')) + '</div>');
    html.push('</div>');
    return html.join('');
  }

  /* ---------- 微信：每个角色的私聊窗口、未读、每个角色能看到多少 ---------- */

  function sectionPhone(s) {
    var chats = s.chats || [];
    var total = Game.Phone.unreadTotal(s);
    var html = ['<div class="sec"><h4>微信私聊（' + chats.length + ' 个窗口 · 未读合计 ' + total + '）</h4>'];
    if (!chats.length) html.push('<div class="mini">（还没有任何私聊窗口）</div>');
    chats.forEach(function (chat) {
      var msgs = Game.Phone.chatMessages(s, chat.id);
      var un = Game.Phone.unreadOf(s, chat);
      html.push('<div class="ev-row"><span class="name">' + esc(Game.Phone.chatLabel(s, chat)) + '</span>' +
        ' <span class="mini">' + esc(chat.id) + ' · 微信私聊 · 对方：' +
        esc(Game.State.charName(Game.Phone.charOf(chat))) +
        ' · 消息 ' + msgs.length + ' 条 · 未读 ' + un + '</span></div>');
    });

    html.push('<h4 style="margin-top:10px">每个角色在私聊里看得到多少条</h4>');
    Game.State.allChars().forEach(function (c) {
      var parts = [];
      var sum = 0;
      chats.forEach(function (chat) {
        var n = 0;
        (s.log || []).forEach(function (r) {
          if (r.chatId !== chat.id) return;
          if (r.kind !== "say") return;
          if ((r.witnesses || []).indexOf(c.id) >= 0) n += 1;
        });
        sum += n;
        parts.push(esc(Game.Phone.chatLabel(s, chat)) + "：" + n + " 条");
      });
      html.push('<div class="ev-row"><span class="name">' + esc(c.name) + '</span>' +
        ' <span class="mini">' + (parts.join("　") || "（没有私聊窗口）") + '　｜共 ' + sum + ' 条</span></div>');
    });

    html.push('<div class="mini" style="margin-top:6px">微信私聊只发短消息（只有台词），不消耗时段、不改数值；' +
      '他在私聊里说过/听到的话会进他自己的记忆，之后在大世界里他仍记得（不会主动说破）。' +
      '可见性只看每条记录的 witnesses：只有这个私聊的对方。' +
      '删窗口不删流水账；「连记忆一起删」会删掉这个私聊的全部记录、丢掉受影响的记忆压缩块（剩下的原文下次自动重压）、' +
      '并清掉请求或回复里含这些消息的调用记录。</div></div>');
    return html.join("");
  }

  /* ---------- 场景：当前事件 / 每个人收到的指令 / 结算改了什么 ---------- */

  function describeEndWhen(ev) {
    if (!ev || !ev.endWhen) return "没设条件 → 结束本场就算完成";
    var e = ev.endWhen;
    var parts = [];
    if (e.minTurns != null) parts.push("至少 " + e.minTurns + " 轮对话");
    if (e.said && e.said.length) parts.push("说过「" + e.said.join("／") + "」");
    if (e.stats) {
      parts.push(Object.keys(e.stats).map(function (k) {
        var c = e.stats[k];
        var op = c.gte != null ? "≥" + c.gte : c.lte != null ? "≤" + c.lte : c.gt != null ? ">" + c.gt : "<" + c.lt;
        return statName(k) + op;
      }).join("、"));
    }
    if (e.charStats) {
      var cp = [];
      Object.keys(e.charStats).forEach(function (cid) {
        var one = e.charStats[cid] || {};
        Object.keys(one).forEach(function (k) {
          var c = one[k];
          var op = c.gte != null ? "≥" + c.gte : c.lte != null ? "≤" + c.lte : c.gt != null ? ">" + c.gt : "<" + c.lt;
          cp.push(Game.State.charName(cid) + " " + statName(k) + op);
        });
      });
      if (cp.length) parts.push(cp.join("、"));
    }
    if (e.flags && e.flags.length) parts.push("标记 " + e.flags.join("/"));
    return parts.join("；") || "（条件为空）";
  }

  function sectionScene(s) {
    var ev = Game.Scheduler.primaryEvent(s);
    var q = Game.Scheduler.queueInfo(s);
    var html = ['<div class="sec"><h4>本场</h4>'];

    if (!ev) {
      html.push('<div class="mini">本场没有进行中的事件（只有地点和在场的人）。</div>');
    } else {
      var parts = Game.Scheduler.participantsFor(s, ev);
      html.push(
        '<div class="row"><span class="k">当前事件</span><span class="v">' + esc(ev.id) + '</span></div>',
        '<div class="row"><span class="k">场景名</span><span class="v">' + esc(Game.Scheduler.evTitle(ev)) + '</span></div>',
        '<div class="row"><span class="k">类型 / 优先</span><span class="v">' + Game.Scheduler.TYPE_LABEL[ev.type] + ' · ' +
          Game.Scheduler.prio(ev) + (ev.priority == null ? '（默认 100）' : '') +
          (ev.duration >= 2 ? ' · 占两个时段' : '') + '</span></div>',
        '<div class="row"><span class="k">参与者</span><span class="v">' + (parts.map(function (id) { return esc(Game.State.charName(id)); }).join("、") || "无人") + '</span></div>',
        '<div class="row"><span class="k">结算条件</span><span class="v">' + esc(describeEndWhen(ev)) + '</span></div>',
        '<div class="row"><span class="k">已聊轮数</span><span class="v">' + s.scene.turns + '</span></div>',
        '<div class="row"><span class="k">后面还排着</span><span class="v">' + q.left + ' 场' +
          (q.nextTitle ? '（下一场：' + esc(q.nextTitle) + '）' : '') + '</span></div>'
      );
    }
    html.push('</div>');

    // 每个在场角色：这里拿到的就是请求里会发出去的那一份
    var rows = Game.State.presentChars().map(function (c) {
      var d = Game.Scheduler.directiveFor(s, c.id);
      if (!d.participant) {
        return '<div class="directive off"><div class="dh"><span class="name">' + esc(c.name) + '</span>' +
          '<span class="mini">不在本场参与名单里 → 收不到任何场景指令，请求里没有这两块</span></div></div>';
      }
      var goalTxt = d.goal || "（这个角色没分到 goal）";
      var mn = d.mustNot.length
        ? d.mustNot.map(function (w) { return '<span class="tag bad">' + esc(w) + '</span>'; }).join("")
        : '<span class="mini">（没设禁区）</span>';
      return '<div class="directive"><div class="dh"><span class="name">' + esc(c.name) + '</span>' +
        '<span class="mini">参与本场</span></div>' +
        '<div class="dl">goal</div><div class="mini">' + esc(goalTxt) + '</div>' +
        '<div class="dl">mustNot</div><div class="tagline">' + mn + '</div></div>';
    }).join("");
    html.push('<div class="sec"><h4>每个人收到的场景指令（就是请求里那一份）</h4>' +
      (rows || '<div class="mini">此刻没有人在场</div>') +
      '<div class="mini" style="margin-top:6px">不在场、或不在 participants 里的角色，这三项一律为空——界面、调试、请求共用同一个 directiveFor()。</div></div>');

    // 上一次结算
    var ls = s.lastSettle;
    if (!ls) {
      html.push('<div class="sec"><h4>上次结算</h4><div class="mini">（还没结算过）</div></div>');
    } else {
      var items = (ls.items || []).length
        ? ls.items.map(function (it) {
          var dParts = Object.keys(it.delta || {}).map(function (k) {
            return statName(k) + " " + it.delta[k];
          });
          var cd = it.charDelta || {};
          Object.keys(cd).forEach(function (cid) {
            Object.keys(cd[cid] || {}).forEach(function (k) {
              dParts.push(Game.State.charName(cid) + " " + statName(k) + " " + cd[cid][k]);
            });
          });
          var d = dParts.join("、");
          var f = (it.flags && (it.flags.added.length || it.flags.removed.length))
            ? "；标记 " + (it.flags.added.length ? "+" + it.flags.added.join("/") : "") +
              (it.flags.removed.length ? " -" + it.flags.removed.join("/") : "")
            : "";
          return '<div class="ev-row"><span class="name">' + esc(it.id) + '</span>' +
            ' <span class="' + (it.status === "done" ? "ok-mark mini" : "bad-mark mini") + '">' +
            (it.status === "done" ? "完成" : "错过") + '</span>' +
            '<div class="why">' + esc(it.effects) + (d ? '　→ 实际 ' + esc(d) : "") + esc(f) + '</div></div>';
        }).join("")
        : '<div class="mini">本场没有事件需要结算</div>';

      var totalParts = Object.keys(ls.stats || {}).map(function (k) { return statName(k) + " " + ls.stats[k]; });
      var lcd = ls.charStats || {};
      Object.keys(lcd).forEach(function (cid) {
        Object.keys(lcd[cid] || {}).forEach(function (k) {
          totalParts.push(Game.State.charName(cid) + " " + statName(k) + " " + lcd[cid][k]);
        });
      });
      var total = totalParts.join("、");
      html.push('<div class="sec"><h4>上次结算</h4>',
        '<div class="row"><span class="k">时间</span><span class="v">' + esc(ls.at) + '</span></div>',
        '<div class="row"><span class="k">本场轮数</span><span class="v">' + ls.turns + '</span></div>',
        items,
        '<div class="row"><span class="k">数值合计</span><span class="v">' + (total || "没变化") + '</span></div>',
        '</div>');
    }

    return html.join("");
  }

  /* ---------- 本时段排队：谁通过、第几位、谁为什么没通过 ---------- */

  function sectionQueue(s) {
    var t = s.queueTrace;
    var html = ['<div class="sec"><h4>本时段排队</h4>'];

    if (!t) {
      html.push('<div class="mini">本时段还没算过队列（换地点或推进时段时才算）。</div></div>');
      return html.join("");
    }

    var q = Game.Scheduler.queueInfo(s);
    html.push(
      '<div class="row"><span class="k">算队列的时候</span><span class="v">第' + t.day + '天 · ' +
        (Game.State.SLOT_LABEL[Game.State.SLOTS[t.slot]] || "") + ' · ' + esc(Game.State.placeName(t.place)) + '</span></div>',
      '<div class="row"><span class="k">结果</span><span class="v">' + (t.trace.filter(function (r) { return r.ok; }).length) +
        ' 个通过，本时段还排着 ' + q.left + ' 场</span></div>'
    );

    if (t.stop) html.push('<div class="row"><span class="k">在这里停止检查</span><span class="v">' + esc(t.stop) + '</span></div>');

    var rows = t.trace.map(function (r) {
      var ev = Game.Scheduler.byId(r.id);
      var badges = [];
      if (ev && ev.solo) badges.push("solo");
      if (ev && (ev.only || ev.exclusive)) badges.push("only");
      if (ev && ev.duration >= 2) badges.push("占两段");
      if (ev && ev.group) badges.push("组 " + ev.group + " / 权重 " + (ev.weight == null ? 1 : ev.weight));
      if (ev && ev.random != null) badges.push("随机 " + ev.random);
      if (ev && ev.once) badges.push("一次");

      var head = '<span class="name">' + esc(r.title) + '</span>' +
        ' <span class="mini">[' + esc(r.id) + '] 优先 ' + (ev ? Game.Scheduler.prio(ev) : "?") +
        (badges.length ? ' · ' + esc(badges.join(" · ")) : '') + '</span>';

      var st = r.ok
        ? '<span class="ok-mark mini">通过 · 第 ' + r.pos + ' 位</span>'
        : '<span class="bad-mark mini">没过</span>';

      var why = r.ok
        ? (r.note ? '<div class="why mini">' + esc(r.note) + '</div>' : '')
        : '<div class="why bad-mark">' + esc((r.reasons || []).join("；") || "（没有记录原因）") + '</div>';

      return '<div class="ev-row">' + head + '<div>' + st + '</div>' + why + '</div>';
    }).join("");

    html.push(rows || '<div class="mini">（这次一个事件都没被检查）</div>');
    html.push('<div class="mini" style="margin-top:6px">check 顺序 = 优先级从小到大；同优先级当场随机。' +
      'solo 只在"轮到它时队列还空着"才通过，它不挡后面的事件；only 通过后本时段不再检查后面的。</div></div>');
    return html.join("");
  }

  /* ---------- 记忆视角（阶段一：本场听到 / 长期原文 / 已压缩） ---------- */

  function sectionMemory(s) {
    var rows = Game.State.allChars().map(function (c) {
      var v = Game.Memory.viewFor(s, c.id);
      var cnt = Game.Memory.counts(s, c.id);
      var blocks = v.digest || [];
      var rawCount = v.memories.length;
      return '<div class="ev-row"><span class="name">' + esc(c.name) + '</span>' +
        '<div class="why">本场听到 ' + v.heard.length + ' 句（只含这一场、他听得到的）' +
        '｜长期原文 ' + rawCount + ' 条（上限 ' + Game.Memory.RECENT_RAW + '，超出会压缩）' +
        '｜已压缩 ' + blocks.length + ' 段' +
        '｜看不到 ' + cnt.hidden + ' 条（含别人的私下对话 ' + cnt.hiddenSay + ' 句）</div>' +
        (blocks.length
          ? '<div class="mini">' + blocks.map(function (b) {
              return '〔' + esc(b.fromAt || "") + '～' + esc(b.toAt || "") + '〕' + esc(b.text);
            }).join("<br>") + '</div>'
          : '') +
        '</div>';
    }).join("");
    return '<div class="sec"><h4>记忆视角</h4>' + rows +
      '<div class="mini" style="margin-top:6px">每次对话只给他：人设 + 已压缩的长期记忆 + 最近 ' + Game.Memory.RECENT_RAW +
      ' 条原文 + 本场他听得到的话（每句带时间地点）。原始流水账不删。</div></div>';
  }

  function sectionEvents(s) {
    var rows = GameData.events.map(function (ev) {
      var st = statusOf(s, ev);
      var flags = [];
      if (ev.solo) flags.push("solo");
      if (ev.only || ev.exclusive) flags.push("only");
      if (ev.group) flags.push("组 " + ev.group + "/" + (ev.weight == null ? 1 : ev.weight));
      if (ev.duration >= 2) flags.push("占两段");
      if (ev.random != null) flags.push("随机 " + ev.random);
      return '<div class="ev-row"><span class="name">' + esc(ev.id) + '</span>' +
        ' <span class="mini">' + Game.Scheduler.TYPE_LABEL[ev.type] + ' · 优先 ' + Game.Scheduler.prio(ev) +
        (ev.once ? " · 一次" : " · 可重复") +
        (flags.length ? " · " + esc(flags.join(" · ")) : "") + '</span>' +
        '<div class="why ' + st.cls + '">' + esc(st.text) + '</div></div>';
    }).join("");
    return '<div class="sec"><h4>每个事件的状态（不看队列，只看条件）</h4>' + rows + '</div>';
  }

  function sectionValidate() {
    var p = Game.Scheduler.validate();
    var legacy = p.legacy && p.legacy.length
      ? '<div class="mini" style="margin-top:6px">旧字段提示（不算错）：' + p.legacy.map(esc).join("；") + '</div>'
      : "";
    var warns = p.warnings && p.warnings.length
      ? '<div class="warn-mark mini">日程提醒：' + p.warnings.map(esc).join("；") + '</div>'
      : "";

    if (!p.total) {
      return '<div class="sec"><h4>依赖检查</h4><div class="ok-mark">✔ 没有缺失，没有循环依赖</div>' + warns + legacy + '</div>';
    }
    var lines = [];
    if (p.missing.length) lines.push('<div class="bad-mark">前置缺失：' + p.missing.map(esc).join("；") + '</div>');
    if (p.cycles.length) lines.push('<div class="bad-mark">循环依赖：' + p.cycles.map(esc).join("；") + '</div>');
    if (p.dupId.length) lines.push('<div class="bad-mark">重复 id：' + p.dupId.map(esc).join("；") + '</div>');
    if (p.badStat.length) lines.push('<div class="bad-mark">数值字段不在规则表里：' + p.badStat.map(esc).join("；") + '</div>');
    if (p.badPlace.length) lines.push('<div class="bad-mark">地点不存在：' + p.badPlace.map(esc).join("；") + '</div>');
    if (p.badChar.length) lines.push('<div class="bad-mark">角色不存在：' + p.badChar.map(esc).join("；") + '</div>');
    if (p.badSchedule.length) lines.push('<div class="bad-mark">日程地点不存在：' + p.badSchedule.map(esc).join("；") + '</div>');
    if (p.badField && p.badField.length) lines.push('<div class="bad-mark">字段写法不对：' + p.badField.map(esc).join("；") + '</div>');
    return '<div class="sec"><h4>依赖检查</h4>' + lines.join("") + warns + legacy + '</div>';
  }

  function sectionStatLog(s) {
    var items = s.statLog.slice(-8).reverse().map(function (rec) {
      var txt = rec.changed.map(function (c) {
        var who = c.scope === "character" ? (Game.State.charName(c.charId) + "·") : "";
        return who + statName(c.key) + " " + fmtStatValue(c.before) + "→" + fmtStatValue(c.after);
      }).join("，");
      return '<div class="ev-row"><span class="mini">第' + rec.day + '天' +
        (Game.State.SLOT_LABEL[rec.slot] ? " " + Game.State.SLOT_LABEL[rec.slot] : "") +
        '</span><div>' + esc(rec.source) + '：' + esc(txt) + '</div></div>';
    }).join("");
    return '<div class="sec"><h4>数值变化（最近 8 次）</h4>' + (items || '<div class="mini">（暂无）</div>') + '</div>';
  }

  /* ---------- 模型调用：完整请求 + 完整回复，可按角色筛选、复制 ---------- */

  function callAudienceText(r) {
    var names = (r.audience || []).map(function (id) { return Game.State.charName(id); });
    return names.length ? names.join("、") : "—";
  }

  function filteredCalls(s) {
    var calls = s.calls || [];
    return calls.filter(function (r) {
      if (callFilter === "all") return true;
      if (callFilter.indexOf("kind:") === 0) return r.kind === callFilter.slice(5);
      return (r.audience || []).indexOf(callFilter) >= 0;
    });
  }

  // 一条调用的"可复制文本"：请求 + 回复（不含密钥，因为记录里本来就没有）
  function callText(r) {
    var out = [];
    out.push("===== 调用 #" + r.n + " · " + (KIND_LABEL[r.kind] || r.kind) + " → " + r.toName + " · " + r.at + " =====");
    if (r.url) out.push("接口：" + r.url + (r.model ? "　模型：" + r.model : ""));
    out.push("可见角色：" + callAudienceText(r) + (r.eventId ? "　事件：" + r.eventId : ""));
    out.push("");
    out.push("【请求】");
    out.push(Game.Model.payloadText(r));
    out.push("");
    out.push("【回复】");
    var resp = r.response || {};
    if (resp.ok) {
      out.push(resp.text || "");
      if (resp.reasoning) { out.push(""); out.push("【推理模型的思考过程】"); out.push(resp.reasoning); }
    } else {
      out.push("（失败）" + (resp.error || "未知错误"));
    }
    return out.join("\n");
  }

  function copyText(text, btn) {
    function feedback(ok) {
      if (!btn) return;
      var old = btn.getAttribute("data-old-text") || btn.textContent;
      btn.setAttribute("data-old-text", old);
      btn.textContent = ok ? "已复制" : "复制失败";
      setTimeout(function () {
        var el = btn;
        if (el) el.textContent = el.getAttribute("data-old-text") || old;
      }, 1500);
    }
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return !!ok;
      } catch (e) { return false; }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { feedback(true); }, function () { feedback(fallback()); });
    } else {
      feedback(fallback());
    }
  }

  function sectionCalls(s) {
    var calls = s.calls || [];
    var html = ['<div class="sec"><h4>模型调用（最近 ' + calls.length + ' 条，上限 ' + (Game.State.MAX_CALLS || 30) + '，新→旧）</h4>'];
    if (!calls.length) {
      html.push('<div class="mini">（还没有调用过模型）</div></div>');
      return html.join("");
    }

    var chips = [{ key: "all", label: "全部", n: calls.length }];
    Game.State.allChars().forEach(function (c) {
      var n = calls.filter(function (r) { return (r.audience || []).indexOf(c.id) >= 0; }).length;
      chips.push({ key: c.id, label: c.name, n: n });
    });
    [["kind:summary", "旧版摘要"], ["kind:memory", "记忆压缩"], ["kind:ping", "连接测试"]].forEach(function (kv) {
      var kind = kv[0].slice(5);
      var n = calls.filter(function (r) { return r.kind === kind; }).length;
      chips.push({ key: kv[0], label: kv[1], n: n });
    });
    html.push('<div class="chips-row">' + chips.map(function (c) {
      return '<button class="chip' + (callFilter === c.key ? " active" : "") + '" data-call-filter="' + esc(c.key) + '">' +
        esc(c.label) + ' ' + c.n + '</button>';
    }).join("") + '</div>');
    html.push('<div class="mini">每条都存了完整请求和回复（不含密钥）。按角色筛：这条调用的“可见角色”里有他就会出现——对话、给他的摘要、他的记忆压缩都算。</div>');

    var list = filteredCalls(s).slice().reverse();
    if (!list.length) html.push('<div class="mini">（这个筛选下没有调用）</div>');

    list.forEach(function (r) {
      var resp = r.response || {};
      var srcTag = "";
      if (r.chatId && r.chatId !== "scene") {
        srcTag = ' <span class="mini">〔微信 · ' + esc(r.chatLabel || "私聊") + '〕</span>';
      }
      var head = '#' + r.n + ' ' + esc(r.at) + ' · ' + (KIND_LABEL[r.kind] || r.kind) + ' → ' + esc(r.toName) + srcTag +
        (resp.ok ? '' : ' <span class="bad-mark">失败</span>') +
        (r.eventId ? ' <span class="mini">[' + esc(r.eventId) + ']</span>' : '');
      var body = resp.ok
        ? '<div class="mini">' + esc(resp.text || "") + '</div>'
        : '<div class="bad-mark mini">' + esc(resp.error || "未知错误") + '</div>';
      var leak = "";
      if (r.kind === "chat") {
        leak = (r.leaks && r.leaks.length)
          ? '<div class="bad-mark mini">⚠ 隔离自检：命中 ' + r.leaks.length + ' 条他不在场的记录 → ' +
            esc(r.leaks.map(function (x) { return x.text; }).join(" / ")) + '</div>'
          : '<div class="ok-mark mini">✔ 隔离自检：发的这段里没有他不在场的记录</div>';
      }
      var meta = '<div class="mini">可见角色：' + esc(callAudienceText(r)) +
        '　｜　' + ((r.request && r.request.messages) ? r.request.messages.length : 0) + ' 条消息' +
        (r.ms ? '　｜　' + r.ms + ' ms' : '') +
        (r.model ? '　｜　' + esc(r.model) : '') +
        (resp.finish_reason ? '　｜　finish: ' + esc(resp.finish_reason) : '') + '</div>';
      var reasoning = resp.reasoning
        ? '<details><summary class="mini">推理模型的思考过程（不算台词）</summary><pre class="payload">' + esc(resp.reasoning) + '</pre></details>'
        : '';
      var reqD = '<details><summary class="mini">完整请求体（发给模型的原文）</summary><pre class="payload">' +
        esc(Game.Model.payloadText(r)) + '</pre></details>';
      var raw = resp.raw
        ? '<details><summary class="mini">完整回复（接口原始 JSON）</summary><pre class="payload">' + esc(resp.raw) + '</pre></details>'
        : '';
      html.push('<div class="call"><div class="call-head"><span>' + head + '</span>' +
        '<button class="call-copy" data-call-copy="' + r.n + '">复制</button></div>' +
        '<div class="req-body">' + body + meta + leak + reasoning + reqD + raw + '</div></div>');
    });
    html.push('</div>');
    return html.join("");
  }

  function sectionSave(s) {
    var testOn = false;
    try { testOn = window.GameDataTest ? window.GameDataTest.on() : false; } catch (e) { testOn = false; }

    return [
      '<div class="sec"><h4>存档 / 重开（想从头玩就点「重开」）</h4>',
      '<div class="mini">重开只回滚这一局的游戏内容（进度、人物状态、角色记忆、聊天记录、任务、压缩记忆与调用记录）；模型配置、角色卡（含世界书）和头像都会保留。</div>',
      '<div class="btn-row">',
      '<button id="dbg-export">导出存档</button>',
      '<button id="dbg-export-recovery">导出损坏存档备份</button>',
      '<button id="dbg-import">导入存档</button>',
      '<button id="dbg-reset" class="primary">重开</button>',
      '</div></div>',

      '<div class="sec"><h4>测试事件</h4>',
      '<div class="mini">关着的时候，测试事件根本不加载，正式事件和存档一点不受影响。</div>',
      '<div class="row"><span class="k">现在</span><span class="v">' + (testOn ? "开着（" +
        (window.GameDataTestEvents || []).length + " 条测试事件已加入）" : "关着") + '</span></div>',
      '<div class="btn-row"><button id="dbg-test">' + (testOn ? "关掉测试事件（会刷新页面）" : "打开测试事件（会刷新页面）") + '</button></div>',
      '<div class="mini">也可以直接在地址栏后面加 <b>?test=1</b> 打开、<b>?test=0</b> 关掉。</div>',
      '</div>'
    ].join("");
  }

  /* 导出存档（调试面板按钮和“存档失败”横幅的导出按钮共用） */
  function downloadText(data, filename) {
    var blob = new Blob([data], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function exportSave() {
    var data = JSON.stringify(Game.State.exportObject(), null, 2);
    downloadText(data, "文字游戏存档-" + new Date().toISOString().slice(0, 10) + ".json");
  }
  function exportRecovery() {
    Game.Store.readRecovery().then(function (raw) {
      if (!raw) { Game.UI.toast("没有损坏存档的恢复备份"); return; }
      downloadText(raw, "文字游戏损坏存档备份-" + new Date().toISOString().slice(0, 10) + ".json");
      if (Game.State.loadInfo().saveBlocked) {
        Game.State.allowSaveAfterRecovery();
        Game.UI.toast("已导出损坏存档备份，自动保存已恢复");
      }
    }, function () { Game.UI.toast("读取恢复备份失败"); });
  }

  /* ---------- 互动调度：事件池 / 动作池的准入、评分、重复惩罚、最终权重与抽中结果 ---------- */

  function score2(v) { return (Math.round((Number(v) || 0) * 100) / 100).toFixed(2); }
  function arr(v) { return Array.isArray(v) ? v : []; }

  function debugRowLine(row, selectedId) {
    var tag = row.selected || row.id === selectedId ? "已抽中" : (row.ok ? "通过" : "排除");
    var cls = (row.selected || row.id === selectedId) ? "ok-mark" : (row.ok ? "mini" : "bad-mark");
    return '<div class="ev-row"><span class="name">' + esc(row.id) + ' · ' + esc(row.title || row.name || "") + '</span>' +
      ' <span class="' + cls + '">' + tag + '</span>' +
      '<div class="why">基础 ' + score2(row.baseScore) +
      '　重复 −' + score2(row.repeatPenalty) +
      '　最终分 ' + score2(row.finalScore) +
      '　权重 ' + score2(row.weight != null ? row.weight : row.finalScore) +
      (row.focusAffinity ? '　角色亲和度 ' + score2(row.focusAffinity.score) + (row.focusCharId ? '（' + esc(row.focusCharId) + '）' : '') : '') +
      (arr(row.reasons).length ? '　原因：' + esc(arr(row.reasons).join("；")) : '') + '</div></div>';
  }

  function sectionActions(s) {
    if (!Game.InteractionEvents || !Game.Actions) return "";
    var html = ['<div class="sec"><h4>互动调度（事件池与动作池 · 调试）</h4>'];
    var active = s.activeInteraction;
    var ist = Game.InteractionEvents.debugSnapshot(s);
    var lastTurn = (s.interactionState && s.interactionState.lastTurn) || null;
    html.push('<div class="mini">事件与动作由 JS 在合格候选里按权重随机抽取；模型只上报玩家信号，不选事件/动作 id、不改数值。' +
      '动作池只在互动事件的动作轮（response/action）运行，其他时候不注入动作块。当前动作回合：' +
      esc((s.actionState && s.actionState.turn) || 0) + '。</div>');

    if (active && ist.promptInfo) {
      var info = ist.promptInfo;
      html.push('<div class="row"><span class="k">当前互动事件</span><span class="v">' +
        '<b>' + esc(info.title) + '</b>（' + esc(info.eventId) + '） · 已进行 ' + esc(active.turnCount) + ' 轮' +
        ' · 建议轮数 ' + esc(active.minTurns) + '–' + esc(active.maxTurns) +
        ' · 类别 ' + esc(info.category) +
        ' · 上一轮模式 ' + esc(lastTurn && lastTurn.mode ? lastTurn.mode : (active.lastTurnMode || "尚未开始")) +
        '</span></div>');
      html.push('<div class="row"><span class="k">事件背景</span><span class="v">' + esc(info.background || "（无）") +
        (info.theme.length ? '<br>主题：' + esc(info.theme.join("、")) : "") +
        (info.potentialDirections.length ? '<br>可能方向：' + esc(info.potentialDirections.join("；")) : "") + '</span></div>');
    } else {
      html.push('<div class="row"><span class="k">当前互动事件</span><span class="v">无（自由场 / 固定剧情事件 / 本场未抽中互动事件）</span></div>');
    }

    var ld = ist.lastDraw;
    html.push('<div class="row"><span class="k">最近事件抽取</span><span class="v">' + (ld
      ? (ld.reason === "selected"
        ? '抽中：<b>' + esc(ld.selectedTitle || ld.selectedEventId) + '</b>（' + esc(ld.selectedEventId) + '）' +
          ' · 触发掷点 ' + score2(ld.triggerRoll) + ' / ' + score2(ld.triggerRate) +
          ' · 权重掷点 ' + score2(ld.pickRoll) + ' / ' + score2(ld.totalWeight)
        : (ld.reason === "trigger_skip" ? '未触发（触发掷点 ' + score2(ld.triggerRoll) + ' / ' + score2(ld.triggerRate) + '）' : '无合格候选，进入自由场'))
      : "（还没有抽取记录）") + '</span></div>');

    var evRows = (ld && arr(ld.trace).length) ? ld.trace : arr(ist.evaluation && ist.evaluation.trace);
    var evCandRows = (ld && arr(ld.candidates).length) ? ld.candidates : arr(ist.evaluation && ist.evaluation.candidates);
    html.push('<div class="row"><span class="k">事件候选</span><span class="v">' + (evCandRows.length
      ? "合格候选 " + evCandRows.length + " 个（高分窗口前 " + esc(Game.InteractionEvents.CONFIG.maxCandidates) + "）"
      : "无合格候选，进入自由场") + '</span></div>');
    if (arr(ist.disabledLibrary).length) {
      html.push('<div class="row"><span class="k">停用的事件包</span><span class="v">' + ist.disabledLibrary.map(function (d) {
        return esc(d.name || d.id) + '（' + esc(d.packName) + '：' + esc(d.reason) + '）';
      }).join('；') + '</span></div>');
    }
    if (evRows.length) {
      html.push('<details class="dbg-act-det"><summary class="mini">展开全部 ' + evRows.length + ' 个互动事件的准入、基础分、重复惩罚、最终权重</summary>');
      var selectedEventId = ld && ld.selectedEventId ? ld.selectedEventId : null;
      evRows.slice().sort(function (a, b) { return (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || b.finalScore - a.finalScore; }).forEach(function (row) {
        html.push(debugRowLine(row, selectedEventId));
      });
      html.push('</details>');
    }

    var actionSnap = Game.Actions.debugSnapshot(s);
    var modeNow = active ? (lastTurn && lastTurn.mode ? lastTurn.mode : (active.lastTurnMode || "response")) : "response";
    html.push('<div class="row"><span class="k">本轮模式</span><span class="v">' + esc(modeNow) +
      (active ? '（action = 动作轮，response = 接话轮）' : '（非互动事件，不启用动作池）') + '</span></div>');
    if (modeNow !== "action") {
      html.push('<div class="mini">本轮为接话轮/非互动事件：动作池未运行，不向提示词注入动作块；以下仅列出当前状态下若进入动作轮的评估结果。</div>');
    }
    if (!actionSnap.length) {
      html.push('<div class="mini">（没有角色）</div></div>');
      return html.join("");
    }
    actionSnap.forEach(function (item) {
      var ev = item.evaluation;
      var sel = item.lastSelection;
      var cands = arr(ev.candidates).length
        ? arr(ev.candidates).map(function (c) { return c.id + "(" + score2(c.finalScore) + ")"; }).join("、")
        : "无合格候选，进入接话轮";
      html.push('<div class="directive"><div class="dh"><span class="name">' + esc(item.name) + '</span>' +
        '<span class="mini">' + (ev.present ? "在场" : "不在场") + ' · 合格候选：' + esc(cands) +
        (sel && sel.actionId ? ' · 最近抽中：' + esc(sel.actionId) + '（' + esc(sel.actionName || "") + '）' : '') + '</span></div>');
      if (item.characterProfile) {
        var profLabels = (Game.CharacterContext && Game.CharacterContext.DIMS) || [];
        html.push('<div class="mini">行为画像（' + (item.characterProfileExplicit ? '角色卡已声明' : '未声明，全维度中性 0.5') + '）：' +
          profLabels.map(function (d) { return esc(d.label || d.key) + ' ' + score2(item.characterProfile[d.key]); }).join(' / ') + '</div>');
      }

      html.push('<details class="dbg-act-det"><summary class="mini">展开全部 ' + arr(ev.trace).length + ' 个动作的准入、基础分、重复惩罚、最终权重</summary>');
      html.push('<div class="mini">动作六维：关系 / 情境 / 性格 / 情绪 / 玩家信号 / 新鲜度；最终分 = 基础分 + 100 × 加权特征 − 重复惩罚；前 ' +
        esc(Game.Actions.CONFIG.maxCandidates) + ' 名进入加权随机窗口。</div>');
      var selectedActionId = sel && sel.actionId ? sel.actionId : null;
      arr(ev.trace).slice().sort(function (a, b) { return (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || b.finalScore - a.finalScore; }).forEach(function (row) {
        var tag = row.selected || row.id === selectedActionId ? "已抽中" : (row.ok ? "通过" : "排除");
        var cls = (row.selected || row.id === selectedActionId) ? "ok-mark" : (row.ok ? "mini" : "bad-mark");
        var dims = Game.Actions.DIMS.map(function (d) { return score2(row.breakdown[d]); }).join(" / ");
        html.push('<div class="ev-row"><span class="name">' + esc(row.id) + ' · ' + esc(row.name) + '</span>' +
          ' <span class="' + cls + '">' + tag + '</span>' +
          '<div class="why">六维：' + esc(dims) + '　基础 ' + score2(row.baseScore) +
          '　重复 −' + score2(row.repeatPenalty) + '　最终 ' + score2(row.finalScore) +
          '　权重 ' + score2(row.weight) +
          (row.characterAffinity ? '　角色亲和度 ' + score2(row.characterAffinity.score) : '') +
          (arr(row.reasons).length ? '　原因：' + esc(row.reasons.join('；')) : '') +
          '</div></div>');
      });
      html.push('</details>');

      var lm = item.recentMeta;
      html.push('<div class="row"><span class="k">最近玩家信号</span><span class="v">' +
        (lm ? (lm.hasMeta ? "有元数据" : "无元数据") + " · " + (lm.valid ? "格式通过" : "格式未通过") +
          " · 信号 " + esc(lm.signalCount || 0) +
          (lm.ignoredActionChoice ? " · 已忽略模型动作字段 " + esc(lm.ignoredActionChoice) : "") +
          (lm.error ? " · " + esc(lm.error) : "") : "（本轮之前还没有）") + '</span></div>');

      var rec = item.recent || [];
      html.push('<div class="row"><span class="k">最近动作记录</span><span class="v">' + (rec.length
        ? rec.map(function (e) {
          return esc(e.actionId) + "[" + esc(e.status) + (e.turn != null ? "·T" + esc(e.turn) : "") +
            (e.resolvedBy ? "·" + esc(e.resolvedBy) : "") + "]";
        }).join("；")
        : "（还没有）") + '</span></div>');

      var sigs = ev.signalList || [];
      html.push('<div class="row"><span class="k">已衰减信号</span><span class="v">' + (sigs.length
        ? sigs.map(function (g) {
          return esc(g.type) + "(" + score2(g.strength) + (g.age ? "·" + g.age + "回合前" : "") + ")";
        }).join("、")
        : "（无）") + '</span></div>');
      html.push('</div>');
    });

    var disabledActs = (Game.ContentPacks && Game.ContentPacks.disabledLibrary) ? Game.ContentPacks.disabledLibrary("actions") : [];
    if (disabledActs.length) {
      html.push('<div class="row"><span class="k">停用的动作包</span><span class="v">' + disabledActs.map(function (d) {
        return esc(d.name || d.id) + '（' + esc(d.packName) + '：' + esc(d.reason) + '）';
      }).join('；') + '</span></div>');
    }
    html.push('<div class="mini" style="margin-top:6px">互动事件结束或玩家离开/暂停后不自动连抽下一个事件；动作轮无合格动作时回退为接话轮。动作只记录意图与 pending_response 状态，不自动改好感或信任。</div></div>');
    return html.join("");
  }

  function sectionContentLoader() {
    var r = (Game.ContentLoader && Game.ContentLoader.status) ? Game.ContentLoader.status() : null;
    var html = '<div class="dbg-sec"><h3>自动内容清单</h3>';
    if (!r) {
      html += '<div class="mini">尚未执行自动内容加载。</div></div>';
      return html;
    }
    if (!r.manifestFound) {
      html += '<div class="row"><span class="k">状态</span><span class="v">未找到 content-manifest.js / content-manifest.local.js</span></div>' +
        '<div class="mini">' + esc(r.message || "可在项目根目录运行 python tools/build-content-manifest.py 生成本地清单。") + '</div></div>';
      return html;
    }
    html += '<div class="row"><span class="k">清单生成时间</span><span class="v">' + esc(r.generatedAt || "（无）") + ' · schema v' + esc(r.schemaVersion) + '</span></div>';
    html += '<div class="row"><span class="k">清单来源</span><span class="v">基础 content-manifest.js' +
      (r.localManifestFound ? ' + 本地 content-manifest.local.js' : '（未找到 content-manifest.local.js，仅基础清单）') + '</span></div>';
    html += '<div class="row"><span class="k">汇总</span><span class="v">发现 ' + esc(r.discovered.total) +
      ' · 成功加载 ' + esc(r.loaded.total) + ' · 跳过 ' + esc(r.skipped.total) +
      ' · 加载失败 ' + esc(r.failed.total) + '</span></div>';
    var names = [
      ["characters", "角色卡"],
      ["places", "地点"],
      ["interactionEvents", "互动事件包"],
      ["actions", "动作包"],
      ["stories", "剧情包"]
    ];
    names.forEach(function (pair) {
      var k = pair[0];
      html += '<div class="row"><span class="k">' + esc(pair[1]) + '</span><span class="v">发现 ' + esc(r.discovered[k]) +
        ' · 成功 ' + esc(r.loaded[k]) + ' · 跳过 ' + esc(r.skipped[k]) + ' · 失败 ' + esc(r.failed[k]) + '</span></div>';
    });
    if (r.errors && r.errors.length) {
      html += '<div class="row"><span class="k">失败 / 冲突文件</span><span class="v">' + r.errors.slice(0, 15).map(function (e) {
        return esc(e.file || "content-manifest.js") + (e.id ? "（" + esc(e.id) + "）" : "") + "：" + esc(e.message || e.code || "");
      }).join("<br>") + (r.errors.length > 15 ? "<br>… 共 " + esc(r.errors.length) + " 条" : "") + '</span></div>';
    }
    if (r.warnings && r.warnings.length) {
      html += '<div class="row"><span class="k">提醒</span><span class="v">' + r.warnings.slice(0, 8).map(function (w) {
        return esc(w.file || "") + "：" + esc(w.message || "");
      }).join("；") + '</span></div>';
    }
    html += '<div class="mini" style="margin-top:6px">自动发现的内容只在首次加载时注册；与已有同 ID 内容冲突时保留现有数据，不静默覆盖。事件包 / 动作包 / 剧情包仍可在各自管理界面启停或卸载。</div></div>';
    return html;
  }

  function renderInto(el) {
    var s = Game.State.get();
    el.innerHTML = [
      sectionSave(s),
      sectionOverview(s),
      sectionContentLoader(),
      sectionQueue(s),
      sectionScene(s),
      sectionTasks(s),
      sectionPhone(s),
      sectionMemory(s),
      sectionActions(s),
      sectionEvents(s),
      sectionValidate(),
      sectionStatLog(s),
      sectionCalls(s)
    ].join("");

    var testBtn = el.querySelector("#dbg-test");
    if (testBtn) testBtn.onclick = function () {
      if (!window.GameDataTest) { Game.UI.toast("没有找到测试事件文件 data/events.test.js"); return; }
      window.GameDataTest.toggle();
      location.reload();
    };

    var exportBtn = el.querySelector("#dbg-export");
    if (exportBtn) exportBtn.onclick = exportSave;
    var exportRecoveryBtn = el.querySelector("#dbg-export-recovery");
    if (exportRecoveryBtn) exportRecoveryBtn.onclick = exportRecovery;

    var importBtn = el.querySelector("#dbg-import");
    if (importBtn) importBtn.onclick = function () {
      var input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.onchange = function () {
        var file = input.files && input.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            Game.State.importObject(JSON.parse(reader.result));
            if (Game.StoryUI && Game.StoryUI.onStateChanged) Game.StoryUI.onStateChanged();
            Game.UI.refreshAll();
            Game.UI.toast("存档已导入");
          } catch (e) {
            Game.UI.toast("导入失败：" + e.message);
          }
        };
        reader.readAsText(file);
      };
      input.click();
    };

    var resetBtn = el.querySelector("#dbg-reset");
    if (resetBtn) resetBtn.onclick = function () {
      if (!window.confirm("确定重开吗？这一局的进度、人物状态、角色记忆、聊天记录和剧情卡片进度会回到开局；模型配置、角色卡（含世界书）、头像和剧情包/媒体资源库保留（可以先导出存档）。")) return;
      Game.State.reset();
      Game.Scheduler.boot(Game.State.get());
      if (Game.StoryUI && Game.StoryUI.onStateChanged) Game.StoryUI.onStateChanged();
      Game.UI.refreshAll();
      Game.UI.closeSheet();
      Game.UI.toast("已重开");
    };

    // 模型调用筛选
    Array.prototype.forEach.call(el.querySelectorAll("[data-call-filter]"), function (btn) {
      btn.onclick = function () {
        callFilter = btn.getAttribute("data-call-filter");
        renderInto(el);
      };
    });

    // 复制单条调用
    Array.prototype.forEach.call(el.querySelectorAll("[data-call-copy]"), function (btn) {
      btn.onclick = function () {
        var n = Number(btn.getAttribute("data-call-copy"));
        var rec = (Game.State.get().calls || []).filter(function (r) { return r.n === n; })[0];
        if (rec) copyText(callText(rec), btn);
      };
    });
  }

  return { renderInto: renderInto, statusOf: statusOf, exportSave: exportSave, callText: callText };
})();
