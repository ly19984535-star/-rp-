/* 任务系统 —— 邀约状态机做底座（阶段三返工：把原来的邀约机制搬进任务系统）
 *
 * 约定：一条任务 = s.tasks[] 里的一个对象。
 *   id          自动生成（t1、t2…）
 *   title       标题（界面显示）
 *   desc        说明（可空）
 *   from        发布者：角色 id 或 "system"（可空）
 *   eventId     关联的事件 id（邀约型任务有；手动 add() 的普通任务为 null）
 *   status      open 待回应 → accepted 已接受 → done 已完成 / failed 失败
 *               open → declined 已拒绝 / expired 已过期
 *               accepted → noshow 爽约
 *   createdAbs  发出的绝对时段（第几天*3 + 第几个时段）
 *   deadlineAbs 最晚有效时段（null = 不过期）；过了这个时段还没回应/没赴约就结算
 *   closedAbs   什么时候结束的（绝对时段）
 *   settle      最后一次结算改了什么 { at, abs, reason, effects, delta, flags }
 *   data        自由字段（source、expiresIn、place、slot…）
 *
 * 邀约流程（事件 type:"invite"）：
 *   时段开场 Scheduler.startSlot → Tasks.tick（先结算过期/爽约）
 *   → Scheduler.issueOffers（剧情条件满足就发一条 open 任务，不直接开演）
 *   → 玩家在顶栏「任务」面板点 接受 / 拒绝 / 先不回
 *   接受后：到了约定地点 + 时段，调度器才把事件排上场；本场结束做成了 → done，没做成 → failed
 *   拒绝 → declined（按 onDecline，没配就按 onMiss）
 *   截止前没回应 → expired（按 onMiss）
 *   接受了没去 → noshow（按 onNoShow，没配就按 onMiss）
 *
 * 界面、调试、请求的口子：
 *   - Scheduler.startSlot() 每个时段开场调一次 Tasks.tick(s)
 *   - Model.buildRequest() / buildPhoneRequest() 会拼进 Tasks.promptBlock(s, charId)（现在仍返回空，不注入）
 */
window.Game = window.Game || {};

Game.Tasks = (function () {
  "use strict";

  var STATUS_LABEL = {
    open: "待回应",
    accepted: "已接受",
    declined: "已拒绝",
    expired: "已过期",
    noshow: "爽约",
    done: "已完成",
    failed: "失败"
  };
  var STATUS_KEYS = Object.keys(STATUS_LABEL);
  var ACTIVE = ["open", "accepted"];   // 还没落定的
  var SLOTS = ["morning", "noon", "evening"];

  function list(s) {
    return Array.isArray(s.tasks) ? s.tasks : (s.tasks = []);
  }

  function byId(s, id) {
    var arr = list(s);
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) return arr[i];
    return null;
  }

  // 某个事件关联的任务（约定：一个事件最多一条；从后往前找最新）
  function forEvent(s, eventId) {
    if (!eventId) return null;
    var arr = list(s);
    for (var i = arr.length - 1; i >= 0; i--) if (arr[i].eventId === eventId) return arr[i];
    return null;
  }

  function absText(abs) {
    abs = abs == null ? Game.State.absSlot() : abs;
    var day = Math.floor(abs / 3);
    var slot = abs % 3;
    return "第" + day + "天" + (Game.State.SLOT_LABEL[SLOTS[slot]] || "");
  }

  function normalize(def) {
    def = def || {};
    return {
      id: def.id != null ? String(def.id) : "",
      title: String(def.title || "未命名任务"),
      desc: String(def.desc || ""),
      from: def.from || null,
      eventId: def.eventId || null,
      status: STATUS_KEYS.indexOf(def.status) >= 0 ? def.status : "open",
      createdAbs: def.createdAbs != null ? def.createdAbs : null,
      deadlineAbs: def.deadlineAbs != null ? def.deadlineAbs : null,
      closedAbs: def.closedAbs != null ? def.closedAbs : null,
      settle: def.settle || null,
      data: (def.data && typeof def.data === "object") ? def.data : {}
    };
  }

  function nextId(s) {
    s.taskSeq = (s.taskSeq || 0) + 1;
    return "t" + s.taskSeq;
  }

  // 发布者：优先 participants，其次 speakers
  function inviterOf(ev) {
    if (!ev) return null;
    var ids = (Array.isArray(ev.participants) && ev.participants.length) ? ev.participants : (ev.speakers || []);
    for (var i = 0; i < ids.length; i++) if (Game.State.charById(ids[i])) return ids[i];
    return null;
  }

  function placeSlotText(ev) {
    var place = ev.place ? Game.State.placeName(ev.place) : "不限地点";
    var slot = ev.slot ? (Game.State.SLOT_LABEL[ev.slot] || ev.slot) : "任意时段";
    return "约定：" + place + " · " + slot;
  }

  /* 手动新建一条普通任务（没关联事件；以后的任务玩法也从这里长） */
  function add(s, def) {
    def = normalize(def);
    if (!Game.State.charById(def.from) && def.from !== "system" && def.from != null) {
      return { ok: false, reason: "发布者不存在：" + def.from };
    }
    def.id = nextId(s);
    if (def.createdAbs == null) def.createdAbs = Game.State.absSlot();
    list(s).push(def);
    Game.State.save();
    return { ok: true, task: def };
  }

  /* 发出一条邀约型任务（由 Scheduler.issueOffers 在时段开场调用） */
  function issue(s, ev) {
    var now = Game.State.absSlot();
    var expiresIn = (ev.expiresIn == null || ev.expiresIn < 1) ? 1 : ev.expiresIn;
    var from = inviterOf(ev);
    var task = normalize({
      id: nextId(s),
      title: Game.Scheduler.evTitle(ev),
      desc: placeSlotText(ev) + "。最晚 " + absText(now + expiresIn) + " 前回应。",
      from: from,
      eventId: ev.id,
      status: "open",
      createdAbs: now,
      deadlineAbs: now + expiresIn,
      data: { source: "event", expiresIn: expiresIn, place: ev.place || null, slot: ev.slot || null }
    });
    list(s).push(task);
    Game.Memory.append(s, {
      kind: "task",
      chatId: "scene",
      witnesses: [],
      text: "收到一条邀约「" + task.title + "」：" + placeSlotText(ev) + "。在「任务」里接受或拒绝（" + absText(task.deadlineAbs) + " 前有效）。"
    });
    return task;
  }

  // 记一笔"这条任务结算时改了什么"
  function settleRecord(s, task, ev, eff, reason, outcomeStatus) {
    var now = Game.State.absSlot();
    if (ev) {
      if (outcomeStatus) s.outcome[ev.id] = outcomeStatus;
      var before = Game.Scheduler.snap(s);
      Game.Scheduler.applyEffect(s, eff, ev.id + "（" + reason + "）", ev);
      var after = Game.Scheduler.snap(s);
      task.settle = {
        at: absText(now),
        abs: now,
        reason: reason,
        effects: Game.Scheduler.describeEffect(eff),
        delta: Game.Scheduler.diffStats(before.stats, after.stats),
        charDelta: Game.Scheduler.diffCharStats(before.charStats, after.charStats),
        flags: Game.Scheduler.diffFlags(before.flags, after.flags)
      };
    } else {
      task.settle = { at: absText(now), abs: now, reason: reason, effects: "", delta: {}, charDelta: {}, flags: { added: [], removed: [] } };
    }
    task.closedAbs = now;
  }

  /* 玩家回应：action = "accept" | "decline" | "later"（先不回 = 什么都不改） */
  function respond(s, id, action) {
    var t = byId(s, id);
    if (!t) return { ok: false, reason: "找不到这条任务" };
    if (action === "later") return { ok: true, task: t, later: true };
    if (action !== "accept" && action !== "decline") return { ok: false, reason: "没有这种回应：" + action };
    if (t.status !== "open") {
      return { ok: false, reason: "这条任务现在是「" + (STATUS_LABEL[t.status] || t.status) + "」，不能再回应" };
    }

    if (action === "accept") {
      t.status = "accepted";
      var evA = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
      Game.Memory.append(s, {
        kind: "task",
        chatId: "scene",
        witnesses: [],
        text: "你接受了「" + t.title + "」" + (evA ? "（" + placeSlotText(evA) + "）" : "") + "。"
      });
      Game.State.save();
      return { ok: true, task: t };
    }

    // decline
    t.status = "declined";
    var ev = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
    if (ev) {
      settleRecord(s, t, ev, ev.onDecline || ev.onMiss, "已拒绝", "miss");
      Game.Memory.append(s, {
        kind: "task", chatId: "scene", witnesses: [],
        text: "你拒绝了「" + t.title + "」：" + t.settle.effects
      });
    } else {
      t.closedAbs = Game.State.absSlot();
      t.settle = { at: absText(t.closedAbs), abs: t.closedAbs, reason: "已拒绝", effects: "", delta: {}, flags: { added: [], removed: [] } };
      Game.Memory.append(s, { kind: "task", chatId: "scene", witnesses: [], text: "你放弃了「" + t.title + "」。" });
    }
    Game.State.save();
    return { ok: true, task: t, settled: t.settle };
  }

  /* 时段开场钩子：过了截止时段还没落定的任务在这里结算
   *   open → expired（按 onMiss）
   *   accepted → noshow（按 onNoShow，没配就按 onMiss）
   * 没关联事件的手动任务只标 expired，不结算任何效果。 */
  function tick(s) {
    var now = Game.State.absSlot();
    var changed = [];
    list(s).forEach(function (t) {
      if (t.deadlineAbs == null) return;
      if (ACTIVE.indexOf(t.status) < 0) return;
      if (now <= t.deadlineAbs) return;

      var ev = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
      if (!t.eventId) {
        // 没关联事件的手动任务：只标过期，不结算任何效果
        t.status = "expired";
        settleRecord(s, t, null, null, "过期没完成");
        changed.push(t.id);
        return;
      }
      if (t.status === "open") {
        t.status = "expired";
        if (ev) {
          settleRecord(s, t, ev, ev.onMiss, "过期没回应", "miss");
          Game.Memory.append(s, {
            kind: "task", chatId: "scene", witnesses: [],
            text: "邀约「" + t.title + "」过期了（" + absText(t.deadlineAbs) + " 前没回应）：" + t.settle.effects
          });
        } else {
          settleRecord(s, t, null, null, "过期没完成");
        }
        changed.push(t.id);
      } else if (t.status === "accepted") {
        t.status = "noshow";
        if (ev) {
          settleRecord(s, t, ev, ev.onNoShow || ev.onMiss, "答应了没去（爽约）", "miss");
          Game.Memory.append(s, {
            kind: "task", chatId: "scene", witnesses: [],
            text: "你答应了「" + t.title + "」却没去（爽约）：" + t.settle.effects
          });
        } else {
          settleRecord(s, t, null, null, "答应了没完成");
        }
        changed.push(t.id);
      }
    });
    if (changed.length) Game.State.save();
    return changed;
  }

  /* 邀约事件真的演完了（或没达成 endWhen）：由 Scheduler.settleActive 调用 */
  function finish(s, eventId, ok, info) {
    var t = forEvent(s, eventId);
    if (!t) return null;
    if (t.status !== "accepted" && t.status !== "open") return null;
    var now = Game.State.absSlot();
    t.status = ok ? "done" : "failed";
    t.closedAbs = now;
    t.settle = {
      at: absText(now),
      abs: now,
      reason: ok ? "赴约并完成" : "赴约但没达成完成条件",
      effects: (info && info.effects) || "",
      delta: (info && info.delta) || {},
      charDelta: (info && info.charDelta) || {},
      flags: (info && info.flags) || { added: [], removed: [] }
    };
    Game.Memory.append(s, {
      kind: "task", chatId: "scene", witnesses: [],
      text: "「" + t.title + "」" + (ok ? "完成" : "没达成条件") + "：" + t.settle.effects
    });
    return t;
  }

  function setStatus(s, id, status) {
    var t = byId(s, id);
    if (!t) return { ok: false, reason: "找不到这条任务" };
    if (STATUS_KEYS.indexOf(status) < 0) return { ok: false, reason: "没有这个任务状态：" + status };
    t.status = status;
    Game.State.save();
    return { ok: true, task: t };
  }

  function remove(s, id) {
    var arr = list(s);
    var idx = -1;
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) { idx = i; break; }
    if (idx < 0) return { ok: false, reason: "找不到这条任务" };
    arr.splice(idx, 1);
    Game.State.save();
    return { ok: true };
  }

  /* 给角色请求的提示词口子：仍然留空，不向任何请求注入内容 */
  function promptBlock(s, charId) {
    return "";
  }

  // 调试面板用：有哪些数据问题
  function validate(s) {
    var problems = [];
    var seen = {}, openByEvent = {};
    list(s).forEach(function (t) {
      if (!t.id) problems.push("有一条任务没有 id");
      else if (seen[t.id]) problems.push("任务 id 重复：" + t.id);
      seen[t.id] = true;
      if (STATUS_KEYS.indexOf(t.status) < 0) problems.push(t.id + " 的状态不认识：" + t.status);
      if (t.from && t.from !== "system" && !Game.State.charById(t.from)) {
        problems.push(t.id + " 的发布者不存在：" + t.from);
      }
      if (t.eventId) {
        var ev = Game.Scheduler.byId(t.eventId);
        if (!ev) problems.push(t.id + " 关联的事件不存在：" + t.eventId);
        else if (ev.type !== "invite") problems.push(t.id + " 关联的事件 " + t.eventId + " 不是邀约类型（invite）");
        if (ACTIVE.indexOf(t.status) >= 0) {
          if (openByEvent[t.eventId]) problems.push("事件 " + t.eventId + " 同时有两条没落定的任务：" + openByEvent[t.eventId] + " / " + t.id);
          openByEvent[t.eventId] = t.id;
        }
      }
      if (t.deadlineAbs != null && typeof t.deadlineAbs !== "number") problems.push(t.id + " 的 deadlineAbs 不是数字");
    });
    return problems;
  }

  return {
    STATUS_LABEL: STATUS_LABEL,
    STATUS_KEYS: STATUS_KEYS,
    ACTIVE: ACTIVE,
    list: list,
    byId: byId,
    forEvent: forEvent,
    inviterOf: inviterOf,
    placeSlotText: placeSlotText,
    absText: absText,
    add: add,
    issue: issue,
    respond: respond,
    finish: finish,
    setStatus: setStatus,
    remove: remove,
    tick: tick,
    promptBlock: promptBlock,
    validate: validate
  };
})();
