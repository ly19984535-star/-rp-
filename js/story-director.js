/* 阶段 C：StoryDirector —— 专属剧情的总导演 / 状态机协调层
 *
 * 职责：
 *   - 唯一控制权判定 inspect()：story / interaction / fixed_event / free；
 *   - 独立互动事件 vs 专属剧情优先级；开始专属剧情前挂起固定事件，结束后恢复或位置不匹配时等待恢复；
 *   - 生成一次演绎的只读计划 planTurn()：SceneContext + 完成/交互/动作策略/辅助事件/玩家输入；
 *   - 动作池在专属剧情中的概率倾向掷骰（preferredActionRate，不是配额）与受限调用 Actions.selectForTurn；
 *   - 玩家输入路由 routePlayerInput()：专属剧情内不落到旧 Scheduler.say / 互动事件流程。
 *
 * 约束：planTurn / inspect / can* / rollActionTrigger / draw 辅助事件均为纯读取，不修改 state。
 * 不写 state.log（演绎日志只由 Memory.appendBatch 写）；不直接调用模型（PerformanceRunner 负责）。
 */
window.Game = window.Game || {};

Game.StoryDirector = (function () {
  "use strict";

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function str(v) { return typeof v === "string" ? v : (v == null ? "" : String(v)); }
  function intNum(v, fb) { var n = Number(v); return (typeof v !== "boolean" && v !== "" && v != null && isFinite(n)) ? Math.floor(n) : fb; }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function uniq(list) { var out = [], seen = {}; (Array.isArray(list) ? list : []).forEach(function (x) { x = str(x); if (x && !seen[x]) { seen[x] = true; out.push(x); } }); return out; }
  function fail(code, message, extra) {
    var o = { ok: false, code: code, reason: message || code, message: message || code };
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }
  function getState(s) { return s || (Game.State && Game.State.get ? Game.State.get() : null); }
  function activeRun(s) { return (s && s.story && isObj(s.story.active)) ? s.story.active : null; }
  function storyRunning(s) { var r = activeRun(s); return !!(r && r.status === "running"); }
  function suspensionOf(s) { return (s && s.story && isObj(s.story.suspension)) ? s.story.suspension : null; }
  function findNode(run, nodeId) {
    if (!run || !run.packSnapshot || !Array.isArray(run.packSnapshot.nodes)) return null;
    var id = str(nodeId) || str(run.nodeId);
    for (var i = 0; i < run.packSnapshot.nodes.length; i++) {
      var n = run.packSnapshot.nodes[i];
      if (n && n.id === id) return n;
    }
    return null;
  }
  function hasFixedFlow(s) {
    return !!((Array.isArray(s.active) && s.active.length) ||
      (Array.isArray(s.queue) && s.queue.length) ||
      s.queueTrace != null);
  }
  function recentRefusal(s, charId, turn) {
    if (!Game.Actions || typeof Game.Actions.recentRejection !== "function") return null;
    try { return Game.Actions.recentRejection(s, charId, turn); } catch (e) { return null; }
  }
  function currentActionTurn(s) {
    var t = (s && s.actionState && s.actionState.turn != null) ? intNum(s.actionState.turn, 0) : 0;
    return Math.max(0, t);
  }
  function storySceneCharIds(s, run) {
    var node = findNode(run, run.nodeId);
    var narrator = (Game.Narrator && typeof Game.Narrator.isNarratorId === "function") ? Game.Narrator.isNarratorId : function (id) { return id === "narrator" || id === "narrator.system" || /^narrator(\.|$)/.test(str(id)); };
    var out = [];
    var declared = (node && isObj(node.scene) && Array.isArray(node.scene.participants)) ? node.scene.participants : [];
    declared.forEach(function (id) {
      id = str(id).trim();
      if (!id || id === "player" || narrator(id)) return;
      if (Game.State && typeof Game.State.charById === "function" && !Game.State.charById(id)) return;
      if (out.indexOf(id) < 0) out.push(id);
    });
    if (!out.length && Game.State && typeof Game.State.presentIds === "function") {
      var present = Game.State.presentIds(s);
      (Array.isArray(present) ? present : []).forEach(function (id) {
        id = str(id).trim();
        if (!id || id === "player" || narrator(id)) return;
        if (out.indexOf(id) < 0) out.push(id);
      });
    }
    return out;
  }

  /* ---------- 控制权与只读状态查询 ---------- */

  function inspect(s) {
    s = getState(s);
    if (!s) {
      return { ok: false, code: "NO_STATE", storyActive: false, story: null, controller: "free", fixedSuspended: false,
        canAcceptWorldInput: false, canAcceptStoryInput: false, canTravel: false, canAdvanceTime: false, canEndScene: false,
        canStartIndependentInteraction: false, actions: null };
    }
    var run = activeRun(s);
    var running = !!(run && run.status === "running");
    var sus = suspensionOf(s);
    var activeInteraction = (s.activeInteraction && s.activeInteraction.status === "active") ? s.activeInteraction : null;
    var controller = running ? "story" : (activeInteraction ? "interaction" : ((hasFixedFlow(s) || sus) ? "fixed_event" : "free"));
    var perf = (running && run.performance && isObj(run.performance)) ? run.performance : null;
    var node = (running && run) ? findNode(run, run.nodeId) : null;
    var pendingInteraction = perf && perf.pendingInteraction && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    var pending = perf && perf.pending && isObj(perf.pending) ? perf.pending : null;
    var canAcceptStoryInput = false;
    if (running && perf) {
      var st = str(perf.status);
      var busyStatus = (st === "requesting" || st === "completed");
      var busyPending = !!(pending && pending.status === "requesting");
      var waitingInteraction = !!(pendingInteraction && pendingInteraction.resolved !== true);
      canAcceptStoryInput = !busyStatus && !busyPending && !waitingInteraction;
    }
    var policy = null;
    if (running && node && node.type === "performance") policy = resolveActionPolicy(s, node, run);
    return {
      ok: true,
      storyActive: running,
      story: running ? {
        runId: str(run.runId), packId: str(run.packId), nodeId: str(run.nodeId), visitSeq: intNum(run.visitSeq, 0),
        nodeType: node ? str(node.type) : "", status: str(run.status),
        performanceStatus: perf ? str(perf.status) : "",
        turnCount: perf ? intNum(perf.turnCount, 0) : 0,
        closing: !!(perf && perf.closing),
        pendingInteraction: pendingInteraction ? clone(pendingInteraction) : null,
        pendingStatus: pending ? str(pending.status) : null
      } : null,
      controller: controller,
      fixedSuspended: !!sus,
      canAcceptWorldInput: !running,
      canAcceptStoryInput: canAcceptStoryInput,
      canTravel: !running,
      canAdvanceTime: !running,
      canEndScene: !running,
      canStartIndependentInteraction: !running && !sus && !activeInteraction && !hasFixedFlow(s),
      actions: policy ? {
        allowed: policy.allowed,
        characters: policy.allowedCharacters.slice(),
        categories: policy.allowedCategories.slice(),
        forbiddenActionIds: policy.forbiddenActionIds.slice(),
        preferredActionRate: policy.preferredActionRate,
        maxActionsPerTurn: policy.maxActionsPerTurn,
        forbidIfPlayerRefuses: true
      } : null
    };
  }

  function canStartStory(s) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var run = activeRun(s);
    if (run && run.status === "running") {
      return fail("ACTIVE_EXISTS", "当前有未完成的专属剧情《" + (run.packName || run.packId || "") + "》", { activeRunId: run.runId });
    }
    if (suspensionOf(s)) {
      return fail("FIXED_EVENT_SUSPENDED", "仍有固定事件挂起快照（可能等待恢复），请先恢复或回到原位置继续固定事件", { suspension: clone(suspensionOf(s)) });
    }
    if (s.activeInteraction && s.activeInteraction.status === "active") {
      return fail("INTERACTION_ACTIVE", "当前有进行中的独立互动事件；开始专属剧情会先结束它，请确认后再开始", { needsConfirm: true, eventId: s.activeInteraction.eventId });
    }
    return { ok: true, willPauseFixed: hasFixedFlow(s) };
  }

  function pauseFixedSceneForStory(s, ownerRunId) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    if (!Game.Scheduler || typeof Game.Scheduler.pauseFixedSceneForStory !== "function") {
      return fail("SCHEDULER_MISSING", "Scheduler 模块未加载，无法挂起固定事件");
    }
    return Game.Scheduler.pauseFixedSceneForStory(s, ownerRunId);
  }

  /* 开始专属剧情前准备：需要时确认结束独立互动事件并记录流水账；需要时挂起固定事件工作态。
   * 调用方（StoryEngine.start）负责在后续进入节点失败时整体回滚。 */
  function prepareStoryStart(s, opts) {
    opts = opts || {};
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var run = activeRun(s);
    if (run && run.status === "running" && !opts.force) {
      return fail("ACTIVE_EXISTS", "当前有未完成的专属剧情");
    }
    if (!opts.force && suspensionOf(s)) {
      return fail("FIXED_EVENT_SUSPENDED", "仍有固定事件挂起快照，请先恢复固定事件");
    }
    var endedInteraction = null;
    if (s.activeInteraction && s.activeInteraction.status === "active") {
      if (!opts.override) {
        return fail("INTERACTION_ACTIVE", "当前有进行中的独立互动事件；开始专属剧情前需要确认先结束它", { needsConfirm: true, eventId: s.activeInteraction.eventId });
      }
      if (Game.InteractionEvents && typeof Game.InteractionEvents.end === "function") {
        endedInteraction = Game.InteractionEvents.end(s, "story_override");
      } else {
        s.activeInteraction = null;
      }
      if (Game.Memory && typeof Game.Memory.append === "function") {
        Game.Memory.append(s, {
          kind: "scene",
          speaker: "narrator.system",
          text: "开始专属剧情，独立互动事件「" + ((endedInteraction && endedInteraction.title) || (endedInteraction && endedInteraction.eventId) || "当前互动") + "」已结束。",
          witnesses: (Game.State && Game.State.presentIds) ? Game.State.presentIds() : []
        });
      }
    }
    var paused = { paused: false };
    if (hasFixedFlow(s)) {
      paused = pauseFixedSceneForStory(s, opts.runId || "");
      if (!paused || !paused.ok) return paused || fail("PAUSE_FAILED", "挂起固定事件失败");
    }
    // 所有可能提前失败的检查与挂起操作都已通过后，才转交快照所有权；
    // 若此前因 INTERACTION_ACTIVE / 未 override / 挂起失败返回，ownerRunId 保持原剧情不变。
    // 后续 enterNode 失败仍由 StoryEngine.start 的 startSnap 整体回滚。
    var transferredSuspension = false;
    if (opts.force && opts.runId) {
      var sus = suspensionOf(s);
      var oldOwner = sus ? str(sus.ownerRunId) : "";
      if (sus && sus.invalid !== true && (!oldOwner || (run && oldOwner === str(run.runId)))) {
        sus.ownerRunId = str(opts.runId);
        transferredSuspension = true;
      }
    }
    return { ok: true, pausedFixed: !!paused.paused, endedInteraction: endedInteraction, ownerRunId: opts.runId || "", transferredSuspension: transferredSuspension };
  }

  /* ---------- 固定事件恢复（唯一恢复入口 resumeAfterStory） ---------- */

  function resumeAfterStory(s, runId) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var run = activeRun(s);
    if (run && run.status === "running") {
      return fail("STORY_ACTIVE", "专属剧情仍在进行中，不能恢复固定事件");
    }
    var sus = suspensionOf(s);
    if (!sus) return { ok: true, resumed: false, reason: "NO_SUSPENSION" };
    if (sus.invalid === true) return fail("SUSPENSION_INVALID", "固定事件挂起快照损坏，已保留原对象等待人工处理", { suspension: clone(sus) });
    var owner = str(sus.ownerRunId);
    var effectiveRunId = runId ? str(runId) : (run ? str(run.runId) : owner);
    if (!effectiveRunId) effectiveRunId = owner;
    if (owner && effectiveRunId && owner !== effectiveRunId) {
      return fail("OWNER_MISMATCH", "挂起快照属于另一次专属剧情，拒绝恢复", { ownerRunId: owner, currentRunId: effectiveRunId });
    }
    if (!sus.runtime || typeof sus.runtime !== "object" || !sus.position || typeof sus.position !== "object") {
      return fail("SUSPENSION_INVALID", "固定事件挂起快照缺少工作态或位置信息");
    }
    var pos = sus.position;
    var samePos = (Number(pos.day) === Number(s.day)) && (Number(pos.slotIndex) === Number(s.slotIndex)) && (str(pos.place) === str(s.place));
    if (!samePos) {
      var wasWaiting = sus.status === "waiting_resume";
      sus.status = "waiting_resume";
      sus.reason = "world_scene_changed";
      sus.deferredAt = Date.now();
      if (!wasWaiting && Game.Memory && typeof Game.Memory.append === "function") {
        Game.Memory.append(s, {
          kind: "scene",
          speaker: "narrator.system",
          text: "专属剧情改变了地点或时间，原固定事件已保留为待恢复；回到原地点与时段（第" + pos.day + "天·" + pos.place + "）后会自动继续。",
          witnesses: (Game.State && Game.State.presentIds) ? Game.State.presentIds() : []
        });
      }
      return {
        ok: true, resumed: false, deferred: true, reason: "world_scene_changed",
        suspension: clone(sus),
        current: { day: s.day, slotIndex: s.slotIndex, place: s.place },
        expected: { day: pos.day, slotIndex: pos.slotIndex, place: pos.place }
      };
    }
    if (!Game.Scheduler || typeof Game.Scheduler.restoreFixedSceneForStory !== "function") {
      return fail("SCHEDULER_MISSING", "Scheduler 模块未加载，无法恢复固定事件");
    }
    var rr = Game.Scheduler.restoreFixedSceneForStory(s, sus);
    if (!rr || !rr.ok) return fail("SUSPENSION_INVALID", "恢复固定事件工作态失败，挂起快照保持不变");
    delete s.story.suspension;
    if (Game.Memory && typeof Game.Memory.append === "function") {
      Game.Memory.append(s, {
        kind: "scene",
        speaker: "narrator.system",
        text: "专属剧情结束，返回之前的场景并继续被暂停的固定事件。",
        witnesses: (Game.State && Game.State.presentIds) ? Game.State.presentIds() : []
      });
    }
    return { ok: true, resumed: true, deferred: false };
  }

  /* 刷新/重进启动场景时调用：无进行中的专属剧情才允许恢复或处理 waiting_resume */
  function recoverSuspension(s) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    if (storyRunning(s)) return fail("STORY_ACTIVE", "专属剧情仍在进行中，挂起快照保持不动");
    var sus = suspensionOf(s);
    if (!sus) return { ok: true, resumed: false, reason: "NO_SUSPENSION" };
    var run = activeRun(s);
    var rid = (run && run.status === "ended") ? run.runId : (sus.ownerRunId || "");
    return resumeAfterStory(s, rid);
  }

  /* ---------- 动作策略与概率倾向 ---------- */

  function resolveActionPolicy(s, node, run) {
    var ap = (node && isObj(node.actionPolicy)) ? node.actionPolicy : {};
    var scene = (node && isObj(node.scene)) ? node.scene : {};
    var declared = Array.isArray(scene.participants) ? scene.participants.map(function (x) { return str(x).trim(); }).filter(Boolean) : [];
    var narrator = (Game.Narrator && typeof Game.Narrator.isNarratorId === "function") ? Game.Narrator.isNarratorId : function (id) { return id === "narrator" || id === "narrator.system" || /^narrator(\.|$)/.test(str(id)); };
    var forbidden = uniq((Array.isArray(node && node.forbiddenSpeakers) ? node.forbiddenSpeakers : []).map(function (id) {
      return (Game.StoryEngine && Game.StoryEngine.canonSpeaker) ? Game.StoryEngine.canonSpeaker(id) : id;
    }));
    var participants = [];
    declared.forEach(function (id) {
      if (id === "player" || narrator(id)) return;
      if (forbidden.indexOf(id) >= 0) return;
      if (!(Game.State && Game.State.charById && Game.State.charById(id))) return;
      if (participants.indexOf(id) < 0) participants.push(id);
    });
    var apChars = Array.isArray(ap.characters) ? ap.characters.map(function (x) { return str(x).trim(); }).filter(Boolean) : [];
    var allowedChars = [];
    if (apChars.length) apChars.forEach(function (id) { if (participants.indexOf(id) >= 0 && allowedChars.indexOf(id) < 0) allowedChars.push(id); });
    else allowedChars = participants.slice();
    var cfg = (Game.InteractionEvents && isObj(Game.InteractionEvents.CONFIG)) ? Game.InteractionEvents.CONFIG : {};
    var maxRate = (typeof cfg.maxActionRate === "number" && isFinite(cfg.maxActionRate)) ? cfg.maxActionRate : 0.45;
    var defRate = (typeof cfg.defaultPreferredActionRate === "number" && isFinite(cfg.defaultPreferredActionRate)) ? cfg.defaultPreferredActionRate : 0.2;
    var packDefaults = (run && run.packSnapshot && isObj(run.packSnapshot.actionPolicyDefaults)) ? run.packSnapshot.actionPolicyDefaults : {};
    var rawRate;
    if (ap.preferredActionRate !== undefined && ap.preferredActionRate !== null) rawRate = Number(ap.preferredActionRate);
    else if (packDefaults.preferredActionRate !== undefined && packDefaults.preferredActionRate !== null) rawRate = Number(packDefaults.preferredActionRate);
    else rawRate = defRate;
    if (!isFinite(rawRate)) rawRate = defRate;
    rawRate = clamp(rawRate, 0, maxRate);
    var rawMax = ap.maxActionsPerTurn !== undefined ? ap.maxActionsPerTurn : (packDefaults.maxActionsPerTurn !== undefined ? packDefaults.maxActionsPerTurn : 1);
    var maxActs = Number.isInteger(rawMax) ? clamp(rawMax, 0, 3) : 1;
    return {
      source: "story",
      allowed: ap.allow === true && !(run && run.performance && run.performance.closing === true),
      configuredAllow: ap.allow === true,
      allowedCharacters: allowedChars,
      allowedCategories: Array.isArray(ap.categories) ? uniq(ap.categories) : [],
      forbiddenActionIds: Array.isArray(ap.forbiddenActionIds) ? uniq(ap.forbiddenActionIds) : [],
      preferredActionRate: rawRate,
      maxActionsPerTurn: maxActs,
      forbidIfPlayerRefuses: true,
      nodeId: str(node && node.id),
      runId: str(run && run.runId)
    };
  }

  function canRunAction(s, charId, opts) {
    opts = opts || {};
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    if (!storyRunning(s)) return fail("NO_ACTIVE_STORY", "当前没有进行中的专属剧情");
    var run = activeRun(s);
    var node = findNode(run, run.nodeId);
    if (!node || node.type !== "performance") return fail("WRONG_NODE_TYPE", "当前剧情节点不是可演绎的 performance 节点");
    var perf = isObj(run.performance) ? run.performance : {};
    var policy = resolveActionPolicy(s, node, run);
    var base = { allowed: false, policy: policy, nodeId: node.id, runId: run.runId };
    if (!policy.configuredAllow) return Object.assign(fail("POLICY_DISABLED", "当前节点 actionPolicy 未开放动作池", base), base);
    if (perf.closing === true) return Object.assign(fail("CLOSING", "当前剧情正在收束，不再抽取新动作", base), base);
    var pi = perf.pendingInteraction && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    if (pi && pi.resolved !== true) return Object.assign(fail("WAITING_PLAYER", "当前有待完成的玩家交互，不抽取新动作", base), base);
    if (perf.status === "awaiting_interaction" && pi !== null && pi.resolved !== true) return Object.assign(fail("WAITING_PLAYER", "当前有待完成的玩家交互，不抽取新动作", base), base);
    if (perf.status === "requesting" || (perf.pending && perf.pending.status === "requesting")) {
      return Object.assign(fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中", base), base);
    }
    var cid = str(charId);
    if (!cid || policy.allowedCharacters.indexOf(cid) < 0) {
      return Object.assign(fail("CHARACTER_NOT_ALLOWED", "该角色不在当前节点动作策略允许范围内", base), base);
    }
    return { ok: true, allowed: true, code: null, reason: "", policy: policy, nodeId: node.id, runId: run.runId };
  }

  function triggerKey(s, run, node, turnCount, charId) {
    return ["story-action-trigger", s && s.seed != null ? s.seed : "", run.runId, node.id, run.visitSeq, turnCount, charId].join("|");
  }

  /* 对单个角色独立掷一次“是否倾向抽取动作”。返回：
   *  - {ok:false, code:"PLAYER_BOUNDARY", reason:"PLAYER_BOUNDARY"}：玩家刚拒绝/回避/暂停/离开，本次不抽；
   *  - {ok:true, hit:false, reason:"RATE_ZERO"}：rate=0 永不触发；
   *  - {ok:true, hit:false, roll, threshold, key}：未命中（概率倾向，不补偿、不保底）；
   *  - {ok:true, hit:true, roll, threshold, key}：命中，调用方再调用 Actions.selectForTurn 尝试抽取。 */
  function rollActionTrigger(s, charId, opts) {
    opts = opts || {};
    s = getState(s);
    var can = canRunAction(s, charId, opts);
    if (!can.ok) return Object.assign({ hit: false }, can);
    var run = activeRun(s);
    var node = findNode(run, run.nodeId);
    var policy = can.policy;
    var turnCount = opts.turnCount != null ? Math.max(1, intNum(opts.turnCount, 1)) : (Math.max(0, intNum(run.performance && run.performance.turnCount, 0)) + 1);
    var actionTurn = opts.actionTurn != null ? Math.max(0, intNum(opts.actionTurn, 0)) : currentActionTurn(s);
    var rej = recentRefusal(s, charId, actionTurn);
    if (rej) {
      return { ok: false, code: "PLAYER_BOUNDARY", reason: "PLAYER_BOUNDARY", hit: false, boundarySignal: rej.type, policy: policy };
    }
    var key = triggerKey(s, run, node, turnCount, charId);
    if (policy.preferredActionRate <= 0) {
      return { ok: true, hit: false, reason: "RATE_ZERO", roll: null, threshold: 0, key: key, turnCount: turnCount, policy: policy };
    }
    var rollVal;
    if (opts.rand != null) {
      if (typeof opts.rand === "function") rollVal = Number(opts.rand());
      else if (typeof opts.rand === "number") rollVal = Number(opts.rand);
    }
    if (!isFinite(rollVal)) {
      rollVal = (Game.PoolEngine && typeof Game.PoolEngine.roll === "function") ? Game.PoolEngine.roll(key) : 0.5;
    }
    rollVal = clamp(rollVal, 0, 1);
    var hit = rollVal <= policy.preferredActionRate;
    return { ok: true, hit: hit, reason: hit ? "HIT" : "MISS", roll: rollVal, threshold: policy.preferredActionRate, key: key, turnCount: turnCount, policy: policy };
  }

  /* ---------- 演绎计划（纯读取） ---------- */

  function normalizePlayerInput(opts) {
    opts = opts || {};
    if (isObj(opts.playerInput)) {
      var p = opts.playerInput;
      return {
        kind: p.kind != null ? str(p.kind) : (p.text ? "text" : "none"),
        text: p.text != null ? String(p.text) : "",
        interactionId: p.interactionId != null ? str(p.interactionId) : null,
        optionId: p.optionId != null ? str(p.optionId) : null,
        values: p.values !== undefined ? clone(p.values) : null
      };
    }
    return {
      kind: opts.text != null && String(opts.text) !== "" ? "text" : "none",
      text: opts.text != null ? String(opts.text) : "",
      interactionId: opts.interactionId != null ? str(opts.interactionId) : null,
      optionId: opts.optionId != null ? str(opts.optionId) : null,
      values: opts.values !== undefined ? clone(opts.values) : null
    };
  }

  function planTurn(s, opts) {
    opts = opts || {};
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var run = activeRun(s);
    if (!run || run.status !== "running") {
      if (run && run.status === "ended") return fail("ALREADY_ENDED", "当前专属剧情已经结束");
      return { ok: true, kind: "legacy_turn", plan: null };
    }
    var node = findNode(run, run.nodeId);
    if (!node) return fail("NODE_NOT_FOUND", "找不到当前剧情节点：" + str(run.nodeId));
    if (node.type !== "performance") {
      return {
        ok: true, kind: "story_card",
        plan: {
          runId: run.runId, packId: run.packId, nodeId: node.id, visitSeq: run.visitSeq, nodeType: node.type,
          guard: { runId: run.runId, packId: run.packId, nodeId: node.id, visitSeq: run.visitSeq }
        }
      };
    }
    var perf = isObj(run.performance) ? run.performance : null;
    if (!perf) return fail("INVALID_PERFORMANCE_STATE", "performance 节点缺少运行态 performance 状态");
    var pi = perf.pendingInteraction && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    if (pi && pi.resolved !== true) {
      return fail("BUSY_CURRENT_TURN", "当前有待完成的玩家交互，完成前不能开始下一次演绎", { pendingInteraction: clone(pi) });
    }
    var pending = perf.pending && isObj(perf.pending) ? perf.pending : null;
    var retryMode = opts.source === "retry" || opts.retry === true;
    if (pending) {
      if (pending.status === "requesting") {
        return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中，请等待结果或刷新恢复", { pending: clone(pending) });
      }
      if (pending.status === "failed") {
        if (!retryMode) {
          return fail("PENDING_FAILED", "上一演绎批次失败，请重试或取消后再继续", { pending: clone(pending) });
        }
      } else if (pending.status !== "failed") {
        return fail("BUSY_CURRENT_TURN", "上一演绎批次状态未清理：" + str(pending.status), { pending: clone(pending) });
      }
    } else if (perf.status === "requesting") {
      return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中");
    }
    if (!pending && perf.status === "failed") {
      // 无 pending 的残留 failed 状态允许重新规划（按 ready/awaiting_player 处理）
    }
    if (!pending && perf.status !== "ready" && perf.status !== "awaiting_player" && perf.status !== "awaiting_interaction" && perf.status !== "failed") {
      return fail("INVALID_PERFORMANCE_STATE", "当前 performance 状态不允许开始演绎：" + str(perf.status));
    }

    var reuse = !!(pending && pending.status === "failed" && retryMode);
    var nextTurnCount = reuse ? Math.max(1, intNum(pending.turnCount, intNum(perf.turnCount, 0) + 1)) : (Math.max(0, intNum(perf.turnCount, 0)) + 1);
    var source = reuse ? (str(pending.source) || "retry") : (str(opts.source) || ((perf.turnCount === 0 && perf.status === "ready") ? "story_enter" : "player"));
    var batchId = reuse ? str(pending.batchId) : ["batch", run.runId, node.id, run.visitSeq, nextTurnCount].join(":");
    if (!batchId) return fail("BATCH_ID_MISSING", "无法生成演绎批次 ID");
    var guard = reuse && isObj(pending.guard) ? clone(pending.guard) : { runId: run.runId, packId: run.packId, nodeId: node.id, visitSeq: run.visitSeq };
    if (guard.runId !== run.runId || guard.packId !== run.packId || guard.nodeId !== run.nodeId || Number(guard.visitSeq) !== Number(run.visitSeq)) {
      return fail("STALE_BATCH", "失败批次的守卫与当前剧情节点不一致，请取消后重新规划", { pending: pending ? clone(pending) : null });
    }
    var playerInput = reuse && isObj(pending.playerInput) ? clone(pending.playerInput) : normalizePlayerInput(opts);
    var closing = reuse ? !!pending.closing : !!perf.closing;
    var policy = resolveActionPolicy(s, node, run);
    if (!node.actionPolicy) policy.allowed = false;
    var actionAttempts = reuse && Array.isArray(pending.actionAttempts) ? clone(pending.actionAttempts) : [];
    var selectedActions = reuse && Array.isArray(pending.selectedActions) ? clone(pending.selectedActions) : [];
    var auxiliary = reuse && pending.auxiliary && isObj(pending.auxiliary) ? clone(pending.auxiliary) : null;
    var auxiliaryDraw = reuse && isObj(pending.auxiliaryDraw) ? clone(pending.auxiliaryDraw) : null;

    if (!reuse) {
      // 动作池：仅当策略开放、未收束、无待处理交互时；每个符合 characters 的角色独立确定性掷骰
      if (policy.allowed && !closing && policy.allowedCharacters.length && policy.preferredActionRate > 0 && policy.maxActionsPerTurn > 0) {
        policy.allowedCharacters.forEach(function (charId) {
          if (selectedActions.length >= policy.maxActionsPerTurn) {
            actionAttempts.push({ charId: charId, outcome: "limit", reason: "MAX_ACTIONS_PER_TURN", threshold: policy.preferredActionRate, roll: null, key: triggerKey(s, run, node, nextTurnCount, charId) });
            return;
          }
          var rr = rollActionTrigger(s, charId, { turnCount: nextTurnCount });
          if (!rr.ok) {
            actionAttempts.push({ charId: charId, outcome: "boundary", reason: rr.code || "PLAYER_BOUNDARY", roll: null, threshold: policy.preferredActionRate, key: triggerKey(s, run, node, nextTurnCount, charId), boundarySignal: rr.boundarySignal || null });
            return;
          }
          if (!rr.hit) {
            actionAttempts.push({ charId: charId, outcome: rr.reason === "RATE_ZERO" ? "zero" : "miss", reason: rr.reason, roll: rr.roll, threshold: rr.threshold, key: rr.key });
            return;
          }
          var temp = clone(s);
          var virtualInteraction = {
            eventId: "story:" + run.runId + ":" + node.id + ":" + run.visitSeq + ":" + nextTurnCount,
            startedTurn: 0,
            turnCount: nextTurnCount,
            actionCategories: policy.allowedCategories.slice(),
            source: "story",
            storyPolicy: true
          };
          var sel;
          try {
            sel = Game.Actions.selectForTurn(temp, charId, {
              interaction: virtualInteraction,
              policy: {
                source: "story",
                allowed: true,
                allowedCharacters: policy.allowedCharacters.slice(),
                allowedCategories: policy.allowedCategories.slice(),
                forbiddenActionIds: policy.forbiddenActionIds.slice(),
                forbidIfPlayerRefuses: true
              },
              turn: currentActionTurn(s),
              presentIds: policy.allowedCharacters.slice(),
              mode: "action"
            });
          } catch (e) {
            sel = { ok: false, reason: "error", error: (e && e.message) || String(e) };
          }
          if (sel && sel.ok && sel.action) {
            var act = clone(sel.action);
            act.charId = charId;
            act.source = "story";
            act.eventId = virtualInteraction.eventId;
            selectedActions.push(act);
            actionAttempts.push({ charId: charId, outcome: "selected", reason: "selected", roll: rr.roll, threshold: rr.threshold, key: rr.key, actionId: act.id, selectionKey: sel.key || null });
          } else {
            actionAttempts.push({ charId: charId, outcome: "no_candidate", reason: (sel && sel.reason) || "no_candidate", roll: rr.roll, threshold: rr.threshold, key: rr.key });
          }
        });
      }
      // 辅助事件：只读抽取，结果保存在计划/pending，不写 state.recent；提交成功后才记账
      if (!closing && node.auxiliary && node.auxiliary.allow === true && Game.InteractionEvents && typeof Game.InteractionEvents.drawAuxiliaryForStory === "function") {
        var anchor = { runId: run.runId, packId: run.packId, nodeId: node.id, visitSeq: run.visitSeq, turnCount: Math.max(0, intNum(perf.turnCount, 0)) };
        var auxRes = Game.InteractionEvents.drawAuxiliaryForStory(s, node.auxiliary, anchor);
        if (auxRes && auxRes.ok) {
          auxiliary = {
            eventId: auxRes.eventId,
            packId: run.packId || null,
            category: auxRes.category || null,
            nodeId: node.id,
            visitSeq: run.visitSeq,
            turnCount: nextTurnCount,
            snapshot: clone(auxRes.snapshot),
            pickKey: auxRes.pickKey || null
          };
          auxiliaryDraw = { ok: true, eventId: auxRes.eventId, pickRoll: auxRes.pickRoll, totalWeight: auxRes.totalWeight, pickKey: auxRes.pickKey || null };
        } else {
          auxiliaryDraw = { ok: false, code: (auxRes && auxRes.code) || "NO_CANDIDATE", reason: (auxRes && auxRes.reason) || "no_candidate" };
        }
      } else if (node.auxiliary && node.auxiliary.allow === true && closing) {
        auxiliaryDraw = { ok: false, code: "CLOSING", reason: "节点正在收束，不抽取辅助事件" };
      }
    }

    var auxCtx = {
      allowed: !!(node.auxiliary && node.auxiliary.allow === true) && !closing,
      eventId: auxiliary ? auxiliary.eventId : null,
      snapshot: auxiliary ? clone(auxiliary.snapshot) : null
    };
    var baseCtx = Game.SceneContext.build(s, { batchId: batchId });
    var permissions = clone(baseCtx.permissions);
    permissions.allowIndependentInteraction = false;
    permissions.allowAuxiliaryEvent = auxCtx.allowed;
    permissions.allowActionPool = !!(policy.allowed && !closing);
    permissions.actionCharacters = policy.allowedCharacters.slice();
    permissions.actionCategories = policy.allowedCategories.slice();
    permissions.forbiddenActionIds = policy.forbiddenActionIds.slice();
    permissions.preferredActionRate = policy.preferredActionRate;
    permissions.allowTravel = false;
    permissions.allowTimeAdvance = false;
    permissions.allowEndScene = false;
    var context = Game.SceneContext.build(s, {
      batchId: batchId,
      turnId: "story:" + run.runId + ":" + node.id + ":" + run.visitSeq + ":" + nextTurnCount,
      pendingPlayer: playerInput,
      auxiliary: auxCtx,
      permissions: permissions
    });
    var vr = Game.SceneContext.validate(context, s);
    if (!vr || !vr.ok) {
      return fail((vr && vr.code) || "SCENE_STATE_MISMATCH", (vr && vr.message) || "SceneContext 校验失败", { details: vr && vr.details });
    }

    var plan = {
      kind: "story_performance",
      source: source,
      batchId: batchId,
      turnId: context.turnId,
      runId: run.runId,
      packId: run.packId,
      nodeId: node.id,
      visitSeq: run.visitSeq,
      guard: guard,
      origin: { type: "story", runId: run.runId, packId: run.packId, nodeId: node.id, visitSeq: run.visitSeq },
      turnCount: nextTurnCount,
      performanceTurnCount: nextTurnCount,
      closing: closing,
      spokenIds: Array.isArray(perf.spokenIds) ? perf.spokenIds.slice() : [],
      playerInput: playerInput,
      pendingPlayer: clone(context.pendingPlayer),
      context: context,
      node: clone(node),
      witnesses: context.cast.participantIds.slice(),
      allowedSpeakerIds: context.cast.allowedSpeakerIds.slice(),
      requiredSpeakers: context.cast.requiredSpeakerIds.slice(),
      completion: clone(node.completion || {}),
      interactions: clone(node.interactions || []),
      actionPolicy: {
        allowed: !!(policy.allowed && !closing),
        characters: policy.allowedCharacters.slice(),
        categories: policy.allowedCategories.slice(),
        forbiddenActionIds: policy.forbiddenActionIds.slice(),
        preferredActionRate: policy.preferredActionRate,
        maxActionsPerTurn: policy.maxActionsPerTurn
      },
      actionAttempts: actionAttempts,
      selectedActions: selectedActions,
      auxiliary: auxiliary,
      auxiliaryDraw: auxiliaryDraw,
      maxMessages: node.maxMessages || 8,
      maxTextChars: node.maxTextChars || 1200,
      presentation: node.presentation ? clone(node.presentation) : null,
      reusePending: reuse
    };
    if (!plan.presentation) delete plan.presentation;
    return { ok: true, kind: "story_performance", plan: plan };
  }

  /* ---------- 玩家输入路由 ---------- */

  function routePlayerInput(s, input, opts) {
    opts = opts || {};
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var insp = inspect(s);
    if (!insp.storyActive) {
      var kind = isObj(input) ? str(input.kind) : "";
      if (kind === "travel") return { ok: true, kind: "legacy_travel", route: "Scheduler.travel", payload: input };
      if (kind === "scene_end") return { ok: true, kind: "legacy_scene_end", route: "Scheduler.endScene", payload: input };
      return { ok: true, kind: "legacy_world", route: "Scheduler.say", text: typeof input === "string" ? input : str(input && input.text) };
    }
    var run = activeRun(s);
    var node = findNode(run, run.nodeId);
    if (node && node.type !== "performance") {
      return { ok: true, kind: "story_card", route: "StoryEngine", nodeId: node.id, nodeType: node.type };
    }
    var perf = isObj(run.performance) ? run.performance : {};
    var pi = perf.pendingInteraction && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    if (pi && pi.resolved !== true) {
      var inpKind = isObj(input) ? str(input.kind) : "";
      if (inpKind === "choice" || inpKind === "input" || (isObj(input) && input.interactionId)) {
        return {
          ok: true, kind: "submit_interaction", route: "StoryEngine.submitPerformanceInteraction",
          interactionId: pi.interactionId, batchId: pi.batchId, payload: clone(input)
        };
      }
      return fail("WAITING_INTERACTION", "请先完成当前交互（" + str(pi.interactionId) + "）", { pendingInteraction: clone(pi) });
    }
    if (perf.pending && perf.pending.status === "requesting") {
      return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中", { pending: clone(perf.pending) });
    }
    if (perf.pending && perf.pending.status === "failed") {
      return { ok: true, kind: "retry", route: "PerformanceRunner.retry", pending: clone(perf.pending), message: "上一演绎批次失败，请重试或取消" };
    }
    if (isObj(input) && input.kind === "scene_end") {
      return fail("STORY_ACTIVE", "专属剧情进行中，请继续演绎或按节点交互收束，不能直接结束固定场景");
    }
    var text = typeof input === "string" ? input : (isObj(input) ? str(input.text) : "");
    var pinput = isObj(input) ? clone(input) : { kind: "text", text: text };
    if (!pinput.kind) pinput.kind = text ? "text" : "none";
    if (pinput.text == null) pinput.text = text;
    // 接受新的剧情玩家文本输入：动作轮次 +1，并用现有 Actions.addRuleSignals 记录明确拒绝/暂停/离开信号，
    // 使随后 planTurn（仍纯读取）抽动作时 PLAYER_BOUNDARY/冷却/衰减能读取到本轮输入。
    // 若 planTurn 拒绝（例如场景状态不一致），回滚本次动作状态变更。
    var hadActionState = !!s.actionState;
    var actionSnap = hadActionState ? clone(s.actionState) : null;
    var actionMutated = false;
    if (Game.Actions && typeof Game.Actions.getState === "function") {
      var actState = Game.Actions.getState(s);
      actState.turn = Math.max(0, intNum(actState.turn, 0)) + 1;
      actionMutated = true;
      if (typeof Game.Actions.addRuleSignals === "function") {
        var sceneTurnNow = (s.scene && typeof s.scene.turns === "number") ? s.scene.turns : 0;
        var atAbsNow = (Game.State && typeof Game.State.absSlot === "function") ? Game.State.absSlot(s) : 0;
        Game.Actions.addRuleSignals(s, storySceneCharIds(s, run), text, actState.turn, { atAbs: atAbsNow, sceneTurn: sceneTurnNow });
      }
    }
    var pr = planTurn(s, { source: "player", text: text, playerInput: pinput });
    if (!pr.ok || pr.kind !== "story_performance") {
      if (actionMutated) {
        if (hadActionState) s.actionState = actionSnap;
        else delete s.actionState;
      }
      if (!pr.ok) return pr;
      return { ok: true, kind: pr.kind, route: "StoryEngine", plan: pr.plan };
    }
    return {
      ok: true, kind: "story_performance", route: "PerformanceRunner.run", plan: pr.plan,
      // 阶段 D.1：供日志写入失败时精确回滚本次输入造成的动作状态变化（含 turn 与规则信号）
      actionStateRollback: actionMutated ? { hadActionState: hadActionState, snapshot: actionSnap } : null
    };
  }

  /* 阶段 D.1：玩家输入没有写入正式日志时，精确恢复 routePlayerInput 之前的 actionState。
   * 只恢复 routePlayerInput 返回的本次快照，不删除/重置此前已有的动作状态、日志或历史信号。 */
  function rollbackPlayerInputActionState(s, route) {
    if (!s || typeof s !== "object") return false;
    if (!route || route.kind !== "story_performance" || !isObj(route.actionStateRollback)) return false;
    var rb = route.actionStateRollback;
    if (rb.hadActionState) s.actionState = clone(rb.snapshot);
    else delete s.actionState;
    return true;
  }

  /* ---------- 阶段 D：旧节点卡片气泡落库与操作协调 ---------- */

  function legacyCardId(run, nodeId, visitSeq) {
    return "story:" + str(run.runId) + ":" + str(nodeId) + ":" + intNum(visitSeq, 0);
  }

  function legacyCardPresentation(card) {
    if (card && isObj(card.presentation)) return clone(card.presentation);
    return { variant: "story-" + str(card && card.cardType), themeId: "default" };
  }

  function buildLegacyCardMessage(s, run, node, card) {
    var c = (card && isObj(card.content)) ? card.content : {};
    var segments = [];
    var text = "";
    if (node.type === "text") {
      text = str(c.title) || str(c.body);
      segments.push({
        type: "text", title: str(c.title), content: str(c.body),
        textType: str(c.textType) || "narration", speakerId: str(c.speakerId)
      });
      segments.push({ type: "continue", label: str(c.confirmLabel) || "继续" });
    } else if (node.type === "media") {
      text = str(c.title) || str(c.body);
      segments.push({
        type: node.mediaType, assetId: str(c.assetId), title: str(c.title), body: str(c.body),
        alt: str(c.alt), display: str(c.display) || "contain",
        maxWidth: c.maxWidth == null ? null : c.maxWidth,
        maxHeight: c.maxHeight == null ? null : c.maxHeight,
        autoplay: c.autoplay === true, muted: c.muted === true, loop: c.loop === true
      });
      segments.push({ type: "continue", label: str(c.confirmLabel) || "继续" });
    } else if (node.type === "choice") {
      text = str(c.title);
      segments.push({
        type: "legacy_choice", interactionId: str(node.id),
        title: str(c.title), description: str(c.description),
        options: Array.isArray(c.options) ? clone(c.options) : [],
        emptyMessage: str(c.emptyMessage)
      });
    } else if (node.type === "input") {
      text = str(c.title);
      segments.push({
        type: "legacy_input", interactionId: str(node.id),
        title: str(c.title), description: str(c.description),
        submitLabel: str(c.submitLabel) || "确认",
        fields: Array.isArray(c.fields) ? clone(c.fields) : []
      });
    } else {
      text = str(c.title) || str(c.body) || "剧情结束";
      segments.push({
        type: "legacy_end", title: str(c.title) || "剧情结束", body: str(c.body),
        confirmLabel: str(c.confirmLabel) || "返回聊天"
      });
    }
    var origin = { type: "story", runId: str(run.runId), packId: str(run.packId), nodeId: str(node.id), visitSeq: intNum(run.visitSeq, 0) };
    var messageId = legacyCardId(run, node.id, run.visitSeq);
    return {
      batchId: "legacy-card:" + messageId,
      messageId: messageId,
      origin: origin,
      cardRef: { nodeId: str(node.id), visitSeq: intNum(run.visitSeq, 0), cardType: str(card.cardType) },
      presentation: legacyCardPresentation(card),
      witnesses: (Game.State && typeof Game.State.presentIds === "function") ? Game.State.presentIds(s) : [],
      message: {
        kind: "card", speakerId: "narrator.system", speaker: "narrator.system",
        text: text, segments: segments, messageId: messageId, origin: origin,
        cardRef: { nodeId: str(node.id), visitSeq: intNum(run.visitSeq, 0), cardType: str(card.cardType) },
        presentation: legacyCardPresentation(card)
      }
    };
  }

  /* 确保当前 active 旧节点（text/media/choice/input/end）在 state.log 中有唯一的卡片气泡记录。
   * 幂等：同一 runId+nodeId+visitSeq 的 messageId 已存在时直接返回，不重复触发 effects。 */
  function ensureStoryBubble(s) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var run = activeRun(s);
    if (!run || !run.packSnapshot) return { ok: true, created: false, duplicate: false, reason: "NO_ACTIVE", record: null };
    var node = findNode(run, run.nodeId);
    if (!node) return fail("NODE_NOT_FOUND", "找不到剧情节点：" + str(run.nodeId));
    if (node.type === "performance") {
      return { ok: true, created: false, duplicate: false, reason: "PERFORMANCE_NODE", record: null, messageId: null };
    }
    var messageId = legacyCardId(run, node.id, run.visitSeq);
    if (!Array.isArray(s.log)) s.log = [];
    for (var i = 0; i < s.log.length; i++) {
      var rec = s.log[i];
      if (rec && rec.messageId === messageId) {
        return { ok: true, created: false, duplicate: true, messageId: messageId, record: rec };
      }
    }
    if (!Game.StoryEngine || typeof Game.StoryEngine.getCard !== "function") {
      return fail("STORY_ENGINE_MISSING", "StoryEngine 未加载，无法生成剧情卡片气泡");
    }
    if (!Game.Memory || typeof Game.Memory.appendBatch !== "function") {
      return fail("MEMORY_MISSING", "Memory 未加载，无法写入剧情卡片气泡");
    }
    var cardRes = Game.StoryEngine.getCard(s);
    if (!cardRes || !cardRes.ok || !cardRes.card) return cardRes || fail("CARD_FAILED", "无法生成剧情卡片");
    var payload = buildLegacyCardMessage(s, run, node, cardRes.card);
    var result = Game.Memory.appendBatch(s, {
      batchId: payload.batchId, kind: "card", messageId: payload.messageId, origin: payload.origin,
      cardRef: payload.cardRef, presentation: payload.presentation, witnesses: payload.witnesses,
      messages: [payload.message]
    }, {
      kind: "card", batchId: payload.batchId, messageId: payload.messageId, origin: payload.origin,
      cardRef: payload.cardRef, presentation: payload.presentation, witnesses: payload.witnesses
    });
    if (!result || !result.ok) return result || fail("CARD_WRITE_FAILED", "写入剧情卡片气泡失败");
    var record = result.records && result.records[0] ? result.records[0] : null;
    return {
      ok: true, created: result.duplicate !== true, duplicate: result.duplicate === true,
      messageId: messageId, batchId: payload.batchId, record: record, cardType: node.type === "media" ? node.mediaType : node.type
    };
  }

  function originOfRecord(record) {
    if (!isObj(record) || !isObj(record.origin)) return null;
    var o = record.origin;
    if (o.type && o.type !== "story") return null;
    if (!str(o.runId) || !str(o.nodeId) || o.visitSeq == null) return null;
    return { runId: str(o.runId), packId: str(o.packId), nodeId: str(o.nodeId), visitSeq: intNum(o.visitSeq, 0) };
  }

  function sameOrigin(o, run) {
    return !!(o && run && o.runId === str(run.runId) && o.nodeId === str(run.nodeId) &&
      o.visitSeq === intNum(run.visitSeq, 0) && (!o.packId || o.packId === str(run.packId)));
  }

  /* 玩家在旧节点卡片气泡上继续/选择/提交输入：
   * 先校验 record.origin 与当前 active 旧节点一致且仍待处理，再直接调用原 StoryEngine 方法；
   * 成功后确保下一节点卡片气泡已写入（同一次同步提交内）并保存。 */
  function applyLegacyCardAction(s, record, action) {
    s = getState(s);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var o = originOfRecord(record);
    if (!o) return fail("STALE_CARD", "这张剧情卡片已过期，请以最新消息为准", { stale: true });
    var run = activeRun(s);
    var node = run ? findNode(run, run.nodeId) : null;
    if (!run || run.status !== "running" || !node || node.type === "performance" || !sameOrigin(o, run)) {
      return fail("STALE_CARD", "这张剧情卡片已过期，请以最新消息为准", { stale: true });
    }
    action = isObj(action) ? action : {};
    var guard = { runId: run.runId, packId: run.packId, nodeId: run.nodeId, visitSeq: run.visitSeq };
    var res;
    if (action.kind === "continue") {
      res = Game.StoryEngine.continueNode(s, guard);
    } else if (action.kind === "choose") {
      if (action.optionId == null || action.optionId === "") return fail("OPTION_NOT_FOUND", "没有选择任何选项");
      res = Game.StoryEngine.selectOption(s, action.optionId, guard);
    } else if (action.kind === "submit" || action.kind === "submit_input") {
      res = Game.StoryEngine.submitInput(s, isObj(action.values) ? action.values : {}, guard);
    } else {
      return fail("INVALID_ACTION", "不支持的卡片操作：" + str(action.kind));
    }
    if (!res || !res.ok) {
      if (res && (res.code === "STALE" || res.code === "ALREADY_ENDED")) {
        return Object.assign({}, res, { code: "STALE_CARD", stale: true, message: res.message || "这张剧情卡片已过期，请以最新消息为准" });
      }
      return res || fail("ACTION_FAILED", "操作没有成功");
    }
    var bubble = ensureStoryBubble(s);
    if (Game.State && typeof Game.State.save === "function") {
      try { Game.State.save(); } catch (e) { /* 保存错误由 State 自己的错误条提示；不吞提交结果 */ }
    }
    var nextRun = activeRun(s);
    var nextNode = nextRun ? findNode(nextRun, nextRun.nodeId) : null;
    var out = {};
    Object.keys(res).forEach(function (k) { out[k] = res[k]; });
    out.cardBubble = bubble && bubble.record ? bubble.record : null;
    out.cardCreated = !!(bubble && bubble.created);
    out.nextNodeType = nextNode ? str(nextNode.type) : "";
    return out;
  }

  return {
    inspect: inspect,
    canStartStory: canStartStory,
    pauseFixedSceneForStory: pauseFixedSceneForStory,
    prepareStoryStart: prepareStoryStart,
    resumeAfterStory: resumeAfterStory,
    recoverSuspension: recoverSuspension,
    ensureStoryBubble: ensureStoryBubble,
    applyLegacyCardAction: applyLegacyCardAction,
    canStartIndependentInteraction: function (s) {
      var insp = inspect(s);
      if (insp.storyActive) return fail("STORY_ACTIVE", "专属剧情进行中，不抽取独立互动事件");
      if (insp.fixedSuspended) return fail("FIXED_EVENT_SUSPENDED", "固定事件已保留为待恢复，暂不抽取独立互动事件");
      if (insp.controller === "interaction") return fail("INTERACTION_ACTIVE", "当前已有进行中的互动事件");
      if (insp.controller === "fixed_event") return fail("FIXED_EVENT_ACTIVE", "当前在固定事件流程中，不抽取独立互动事件");
      return { ok: true };
    },
    canRunAction: canRunAction,
    rollActionTrigger: rollActionTrigger,
    resolveActionPolicy: resolveActionPolicy,
    planTurn: planTurn,
    routePlayerInput: routePlayerInput,
    rollbackPlayerInputActionState: rollbackPlayerInputActionState
  };
})();
