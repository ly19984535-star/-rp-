/* 阶段 C：PerformanceRunner —— 一次专属剧情表演批次的执行编排器
 *
 * 一次 run(plan) 只做一次模型调用；负责：
 *   1. 校验 plan / guard / 当前节点 / 待处理交互与暂时状态；
 *   2. 持久化 pending(status:"requesting") 并 save+flush 成功后才真正请求模型；
 *   3. 调用 Model.call(buildPerformanceRequest(plan, plan.context))（NarrativeProtocol + SceneContext）；
 *   4. 处理超时/空输出/截断/JSON 校验失败，写 pending.status="failed" + 错误对象，保留同 batchId 供手动 retry；
 *   5. 成功时按事务顺序：Memory.appendBatch（唯一日志入口）→ StoryEngine.applyPerformanceTurn（剧情状态提交）→
 *      记录辅助事件历史/已选动作 → 清 pending → save+flush；
 *   6. 步骤 5 任一失败：完整恢复步骤 5 前快照，pending 记 failed，不留下半批日志/半更新状态。
 *
 * 不直接写 state.log；不自己解析世界状态修改建议（首版无 stateSignals）。
 */
window.Game = window.Game || {};

Game.PerformanceRunner = (function () {
  "use strict";

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function str(v) { return typeof v === "string" ? v : (v == null ? "" : String(v)); }
  function now() { return Date.now(); }
  function fail(code, message, extra) {
    var o = { ok: false, code: code, reason: message || code, message: message || code };
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }
  function restoreInPlace(target, snap) {
    if (!target || !snap) return;
    Object.keys(target).forEach(function (k) { delete target[k]; });
    Object.keys(snap).forEach(function (k) { target[k] = snap[k]; });
  }
  function activeRun(s) { return (s && s.story && isObj(s.story.active)) ? s.story.active : null; }
  function perfOf(run) { return (run && isObj(run.performance)) ? run.performance : null; }

  async function persist(s) {
    try {
      if (Game.State && typeof Game.State.save === "function") Game.State.save();
      if (Game.State && typeof Game.State.flush === "function") {
        var ok = await Game.State.flush();
        if (ok === false) {
          var msg = (Game.State.saveError && Game.State.saveError()) || "写入存档失败";
          return { ok: false, error: msg };
        }
      }
      return { ok: true, error: "" };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  async function bestEffortSave(s) {
    try { if (Game.State && typeof Game.State.save === "function") Game.State.save(); } catch (e) { /* ignore */ }
  }

  function setPendingFailed(s, run, batchId, code, message, details, retryable) {
    var perf = perfOf(run);
    if (!perf || !isObj(perf.pending) || perf.pending.batchId !== batchId) return null;
    perf.pending.status = "failed";
    perf.pending.updatedAt = now();
    perf.pending.error = {
      code: code,
      message: message || code,
      details: details === undefined ? null : clone(details),
      retryable: retryable !== false
    };
    if (perf.status === "requesting") perf.status = "failed";
    return clone(perf.pending);
  }

  function validatePlanForRequest(s, plan) {
    if (!isObj(plan) || plan.kind !== "story_performance") return fail("INVALID_PLAN", "PerformanceRunner.run 需要 StoryDirector.planTurn 生成的 story_performance 计划");
    var run = activeRun(s);
    if (!run || run.status !== "running") return fail("NO_ACTIVE_STORY", "当前没有进行中的专属剧情");
    var perf = perfOf(run);
    if (!perf) return fail("WRONG_NODE_TYPE", "当前节点不是 performance 节点");
    var g = plan.guard;
    if (!isObj(g) || g.runId !== run.runId || g.packId !== run.packId || g.nodeId !== run.nodeId || Number(g.visitSeq) !== Number(run.visitSeq)) {
      return fail("STALE_BATCH", "演绎计划已过期：当前剧情节点已变化，请以最新节点为准重新规划");
    }
    var pi = perf.pendingInteraction && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    if (pi && pi.resolved !== true) return fail("BUSY_CURRENT_TURN", "当前有待完成的玩家交互，完成前不能提交新的演绎批次", { pendingInteraction: clone(pi) });
    var pend = perf.pending && isObj(perf.pending) ? perf.pending : null;
    if (pend) {
      if (pend.status === "requesting") {
        return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中，请等待结果或刷新恢复", { pending: clone(pend) });
      }
      if (pend.status === "failed") {
        if (!(plan.reusePending === true && str(plan.batchId) === str(pend.batchId))) {
          return fail("PENDING_FAILED", "上一演绎批次失败，请先重试或取消", { pending: clone(pend) });
        }
      } else {
        return fail("BUSY_CURRENT_TURN", "上一演绎批次状态未清理：" + str(pend.status), { pending: clone(pend) });
      }
    }
    if (perf.status === "requesting") return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中");
    if (!isObj(plan.context)) return fail("INVALID_PLAN", "演绎计划缺少 SceneContext");
    if (Game.SceneContext && typeof Game.SceneContext.validate === "function") {
      var vr = Game.SceneContext.validate(plan.context, s);
      if (!vr || !vr.ok) return fail((vr && vr.code) || "SCENE_STATE_MISMATCH", (vr && vr.message) || "SceneContext 校验失败", { details: vr && vr.details });
    }
    return { ok: true, run: run, perf: perf };
  }

  function mapCallFailure(res) {
    var err = (res && res.error) || "模型调用失败";
    if (res && res.code === "MODEL_TIMEOUT") return { code: "MODEL_TIMEOUT", message: err, retryable: true };
    if (res && (res.code === "REASONING_ATE_TOKENS" || res.code === "NO_CONTENT")) return { code: "EMPTY_OUTPUT", message: err, retryable: true };
    if (res && res.status) return { code: "MODEL_HTTP_ERROR", message: err, retryable: true };
    return { code: "MODEL_CALL_FAILED", message: err, retryable: true };
  }

  function recordCommittedAuxiliary(s, plan) {
    var aux = isObj(plan.auxiliary) ? plan.auxiliary : null;
    if (!aux || !aux.eventId) return;
    if (!Game.InteractionEvents || typeof Game.InteractionEvents.ensureState !== "function") return;
    var st = Game.InteractionEvents.ensureState(s);
    var exists = st.recent.some(function (e) {
      return e && e.source === "story_auxiliary" && e.eventId === aux.eventId &&
        e.nodeId === aux.nodeId && Number(e.visitSeq) === Number(aux.visitSeq) &&
        Number(e.turnCount) === Number(aux.turnCount) &&
        (!(aux.packId || plan.packId) || str(e.packId) === str(aux.packId || plan.packId));
    });
    if (exists) return;
    var turn = (s.actionState && s.actionState.turn != null) ? Number(s.actionState.turn) : 0;
    st.recent.push({
      eventId: aux.eventId,
      category: aux.category || (aux.snapshot && aux.snapshot.category) || "daily",
      place: str(s.place),
      slot: Number(s.slotIndex) || 0,
      day: Math.max(1, Number(s.day) || 1),
      participants: [],
      startedTurn: Math.max(0, Number(turn) || 0),
      endedTurn: Math.max(0, Number(turn) || 0),
      status: "ended",
      endReason: "story_auxiliary",
      source: "story_auxiliary",
      packId: str(aux.packId || plan.packId),
      nodeId: str(aux.nodeId || plan.nodeId),
      visitSeq: Number(aux.visitSeq != null ? aux.visitSeq : plan.visitSeq) || 0,
      turnCount: Number(aux.turnCount != null ? aux.turnCount : plan.turnCount) || 0
    });
    var maxHist = (Game.InteractionEvents.CONFIG && Game.InteractionEvents.CONFIG.maxHistory) || 80;
    if (st.recent.length > maxHist) st.recent = st.recent.slice(st.recent.length - maxHist);
  }

  /* E0-C：取消失败批次后，同一 turnCount 重新规划会得到相同候选 batchId；但失败轮可能已经
   * 写入玩家消息（batchId + ":player"），而初始开演失败也可能已把 batchId 记入 initialStart。
   * 对“新规划”的计划（非 retry 复用）在写入玩家消息/请求模型前，若候选批次已被占用则换一个
   * 稳定唯一的新批次 ID，避免新输入被 Memory 当作重复批次吞掉。同一 plan 对象重复调用保持不变，
   * 以保留阶段 D.1 的 DUPLICATE_BATCH 幂等路径（T94）。 */
  var preparedPlayerPlans = typeof WeakSet === "function" ? new WeakSet() : null;

  function batchIdUsedInState(s, bid) {
    if (!s || !bid) return false;
    var playerBid = bid + ":player";
    var log = Array.isArray(s.log) ? s.log : [];
    for (var i = 0; i < log.length; i++) {
      var r = log[i];
      if (r && (r.batchId === bid || r.batchId === playerBid)) return true;
    }
    var run = activeRun(s);
    var perf = perfOf(run);
    if (perf) {
      if (perf.lastBatchId === bid) return true;
      if (isObj(perf.initialStart) && perf.initialStart.batchId === bid) return true;
    }
    var calls = Array.isArray(s.calls) ? s.calls : [];
    for (var j = 0; j < calls.length; j++) {
      var c = calls[j];
      if (c && (c.batchId === bid || c.batchId === playerBid)) return true;
    }
    return false;
  }

  function preparePlayerPlanBatchId(s, plan) {
    if (!isObj(plan)) return plan;
    if (preparedPlayerPlans) {
      if (preparedPlayerPlans.has(plan)) return plan;
      preparedPlayerPlans.add(plan);
    }
    if (plan.reusePending === true) return plan;
    var base = str(plan.batchId);
    if (!base || !batchIdUsedInState(s, base)) return plan;
    var n = 1;
    var next = base + ":r" + n;
    while (batchIdUsedInState(s, next)) {
      n += 1;
      next = base + ":r" + n;
    }
    plan.batchId = next;
    if (isObj(plan.context)) plan.context.batchId = next;
    return plan;
  }

  /* 执行一次完整演绎。opts 目前支持：
   *   - 无额外必填项；opts.autoRetry 仅保留接口位（首版不自动重试，手动用 retry） */
  async function run(plan, opts) {
    opts = opts || {};
    var s = Game.State && Game.State.get ? Game.State.get() : null;
    if (!s) return fail("NO_STATE", "没有可用的存档");
    preparePlayerPlanBatchId(s, plan);
    // 幂等短路：同一 batchId 已经成功提交过，不再请求模型、不再写日志、不再推进状态
    var dupBid = isObj(plan) ? str(plan.batchId) : "";
    var runDup = activeRun(s);
    if (dupBid && runDup && (runDup.lastPerformanceBatchId === dupBid ||
        (isObj(runDup.performance) && runDup.performance.lastBatchId === dupBid))) {
      var existing = (Array.isArray(s.log) ? s.log : []).filter(function (r) { return isObj(r) && r.batchId === dupBid; });
      return {
        ok: true, committed: true, saved: true, duplicate: true, code: "DUPLICATE_BATCH",
        batchId: dupBid, records: existing, count: existing.length,
        result: { ok: true, duplicate: true, code: "DUPLICATE_BATCH", batchId: dupBid, nodeId: runDup.nodeId, visitSeq: runDup.visitSeq },
        warnings: []
      };
    }
    var vp = validatePlanForRequest(s, plan);
    if (!vp.ok) return vp;
    var runObj = vp.run;
    var perf = vp.perf;
    var batchId = str(plan.batchId);
    if (!batchId) return fail("BATCH_ID_MISSING", "演绎计划缺少 batchId");
    var prevPending = (perf.pending && isObj(perf.pending)) ? perf.pending : null;
    var reuse = !!(plan.reusePending === true && prevPending && prevPending.batchId === batchId);
    if (!reuse && prevPending) return fail("BUSY_CURRENT_TURN", "存在未清理的上一批次 pending，请先取消或重试", { pending: clone(prevPending) });

    // E0：首次 story_enter 开演认领标记。与 pending(requesting) 同一次 preSave 持久化；
    // preSave 失败则精确恢复原标记，避免留下“已认领但从未成功发起请求”的标记。
    var initialStartTouched = false;
    var prevHadInitialStart = Object.prototype.hasOwnProperty.call(perf, "initialStart");
    var prevInitialStart = perf.initialStart == null ? null : clone(perf.initialStart);
    if (plan.source === "story_enter") {
      var curMark = isObj(perf.initialStart) ? perf.initialStart : null;
      var markMatches = !!(curMark && curMark.runId === runObj.runId && curMark.nodeId === runObj.nodeId && Number(curMark.visitSeq) === Number(runObj.visitSeq));
      if (!markMatches) {
        perf.initialStart = {
          runId: runObj.runId,
          nodeId: runObj.nodeId,
          visitSeq: runObj.visitSeq,
          batchId: batchId,
          attemptedAt: now()
        };
        initialStartTouched = true;
      }
    }

    var pending = reuse ? clone(prevPending) : {
      batchId: batchId,
      createdAt: now(),
      attempt: 0
    };
    pending.runId = runObj.runId;
    pending.packId = runObj.packId;
    pending.nodeId = runObj.nodeId;
    pending.visitSeq = runObj.visitSeq;
    pending.turnCount = plan.turnCount;
    pending.source = plan.source || "player";
    pending.guard = clone(plan.guard);
    pending.playerInput = clone(plan.playerInput || { kind: "none", text: "", interactionId: null, optionId: null, values: null });
    pending.actionAttempts = clone(plan.actionAttempts || []);
    pending.selectedActions = clone(plan.selectedActions || []);
    pending.closing = !!plan.closing;
    pending.auxiliary = plan.auxiliary ? clone(plan.auxiliary) : null;
    pending.auxiliaryDraw = plan.auxiliaryDraw ? clone(plan.auxiliaryDraw) : null;
    pending.attempt = Math.max(0, Number(pending.attempt) || 0) + 1;
    pending.status = "requesting";
    pending.updatedAt = now();
    pending.error = null;

    // 发送前：先持久化 requesting，flush 失败则绝不再发模型请求
    perf.pending = pending;
    perf.status = "requesting";
    var preSave = await persist(s);
    if (!preSave.ok) {
      if (initialStartTouched) {
        var rollbackRun = activeRun(s);
        var rollbackPerf = perfOf(rollbackRun);
        if (rollbackPerf) {
          if (prevHadInitialStart) rollbackPerf.initialStart = prevInitialStart;
          else delete rollbackPerf.initialStart;
        }
      }
      var curRun = activeRun(s);
      setPendingFailed(s, curRun, batchId, "SAVE_FAILED", "发送前保存存档失败，未请求模型：" + preSave.error, null, true);
      await bestEffortSave(s);
      return fail("SAVE_FAILED", "发送前保存存档失败，未请求模型：" + preSave.error, { retryable: true, pending: (perfOf(curRun) && perfOf(curRun).pending) ? clone(perfOf(curRun).pending) : null });
    }

    // 构建请求并调用一次模型（NarrativeProtocol + SceneContext 真正接入运行流程）
    var req;
    try {
      req = Game.Model.buildPerformanceRequest(plan, plan.context, s);
    } catch (e) {
      var curRunReq = activeRun(s);
      setPendingFailed(s, curRunReq, batchId, "REQUEST_BUILD_FAILED", "构建演绎请求失败：" + ((e && e.message) || e), null, true);
      await bestEffortSave(s);
      return fail("REQUEST_BUILD_FAILED", "构建演绎请求失败：" + ((e && e.message) || e), { retryable: true });
    }
    var res;
    try {
      res = await Game.Model.call(req, { stream: false });
    } catch (e) {
      res = { ok: false, error: (e && e.message) || String(e), code: "MODEL_CALL_FAILED" };
    }
    if (!res || !res.ok) {
      var cf = mapCallFailure(res || {});
      var runFailCall = activeRun(s);
      setPendingFailed(s, runFailCall, batchId, cf.code, cf.message, null, cf.retryable);
      await bestEffortSave(s);
      return fail(cf.code, cf.message, { retryable: cf.retryable, batchId: batchId, pending: perfOf(runFailCall) && perfOf(runFailCall).pending ? clone(perfOf(runFailCall).pending) : null, call: res || null });
    }

    var finish = res.entry && res.entry.response ? str(res.entry.response.finish_reason) : "";
    if (finish === "length") {
      var runTrunc = activeRun(s);
      setPendingFailed(s, runTrunc, batchId, "OUTPUT_TRUNCATED", "模型输出被截断（finish_reason=length），已保留失败批次供重试", { finish_reason: finish }, true);
      await bestEffortSave(s);
      return fail("OUTPUT_TRUNCATED", "模型输出被截断（finish_reason=length），已保留失败批次供重试", { retryable: true, batchId: batchId, pending: perfOf(runTrunc) && perfOf(runTrunc).pending ? clone(perfOf(runTrunc).pending) : null });
    }
    var rawText = str(res.text);
    if (!rawText.trim()) {
      var runEmpty = activeRun(s);
      setPendingFailed(s, runEmpty, batchId, "EMPTY_OUTPUT", "模型返回了空内容", null, true);
      await bestEffortSave(s);
      return fail("EMPTY_OUTPUT", "模型返回了空内容", { retryable: true, batchId: batchId });
    }

    // 解析并校验 NarrativeProtocol（失败不改日志/进度）
    var parsed;
    try {
      parsed = Game.NarrativeProtocol.parseAndValidate(rawText, plan, plan.context, s);
    } catch (e) {
      parsed = { ok: false, code: "NARRATIVE_SCHEMA_FAILED", message: "解析模型输出失败：" + ((e && e.message) || e), details: [] };
    }
    if (!parsed || !parsed.ok) {
      var pcode = (parsed && parsed.code) || "NARRATIVE_SCHEMA_FAILED";
      var pmsg = (parsed && parsed.message) || "模型输出未通过协议校验";
      var pdet = parsed && parsed.details;
      var runParse = activeRun(s);
      setPendingFailed(s, runParse, batchId, pcode, pmsg, pdet, parsed ? parsed.retryable !== false : true);
      await bestEffortSave(s);
      return fail(pcode, pmsg, { details: pdet || [], retryable: parsed ? parsed.retryable !== false : true, batchId: batchId, warnings: parsed && parsed.warnings ? clone(parsed.warnings) : [], pending: perfOf(runParse) && perfOf(runParse).pending ? clone(perfOf(runParse).pending) : null });
    }

    // 步骤 5+6：事务提交（先快照，再 appendBatch → applyPerformanceTurn → 记录 → 清 pending）
    var snapshot = clone(s);
    var commitBatch = clone(parsed.batch);
    commitBatch.batchId = batchId;
    var commitPlan = clone({
      batchId: batchId,
      guard: plan.guard,
      context: {
        cast: plan.context && plan.context.cast ? plan.context.cast : null,
        story: plan.context && plan.context.story ? plan.context.story : null
      },
      origin: plan.origin,
      witnesses: plan.witnesses,
      node: plan.node ? { id: plan.node.id, type: plan.node.type, scene: plan.node.scene || null } : null,
      presentation: plan.presentation || null,
      messages: parsed.batch.messages
    });
    var txError = null;
    var appendRes = null;
    var applyRes = null;
    try {
      appendRes = Game.Memory.appendBatch(s, commitBatch, commitPlan);
      if (!appendRes || !appendRes.ok) {
        txError = fail((appendRes && appendRes.code) || "LOG_WRITE_FAILED", (appendRes && appendRes.message) || "写入演绎消息失败", { details: appendRes || null });
      } else {
        applyRes = Game.StoryEngine.applyPerformanceTurn(s, plan.guard, {
          batchId: batchId,
          batch: commitBatch,
          selectedActions: plan.selectedActions || []
        });
        if (!applyRes || !applyRes.ok) {
          txError = fail((applyRes && applyRes.code) || "STORY_TURN_FAILED", (applyRes && applyRes.message) || "提交剧情状态失败", { details: applyRes || null });
        }
      }
      if (!txError) {
        var runAfter = activeRun(s);
        var perfAfter = perfOf(runAfter);
        if (perfAfter && perfAfter.pending && perfAfter.pending.batchId === batchId) perfAfter.pending = null;
        if (perfAfter) {
          if (perfAfter.status === "requesting" || perfAfter.status === "failed") {
            perfAfter.status = (applyRes && applyRes.status) || "awaiting_player";
            perfAfter.closing = !!(applyRes && (applyRes.closing != null ? applyRes.closing : perfAfter.closing));
          }
          if (plan.auxiliary && perfAfter.nodeId === plan.nodeId && Number(perfAfter.visitSeq) === Number(plan.visitSeq)) {
            perfAfter.auxiliary = clone({
              eventId: plan.auxiliary.eventId,
              packId: plan.auxiliary.packId || plan.packId,
              category: plan.auxiliary.category || null,
              nodeId: plan.auxiliary.nodeId || plan.nodeId,
              visitSeq: plan.auxiliary.visitSeq != null ? plan.auxiliary.visitSeq : plan.visitSeq,
              turnCount: plan.auxiliary.turnCount != null ? plan.auxiliary.turnCount : plan.turnCount,
              snapshot: plan.auxiliary.snapshot || null
            });
          }
        }
        recordCommittedAuxiliary(s, plan);
        if (Game.Actions && typeof Game.Actions.recordStorySelection === "function" && Array.isArray(plan.selectedActions)) {
          plan.selectedActions.forEach(function (act) {
            if (act && act.id) {
              try { Game.Actions.recordStorySelection(s, act, { turn: (s.actionState && s.actionState.turn != null) ? s.actionState.turn : 0 }); } catch (e) { /* 动作历史记录失败不影响已提交的演绎 */ }
            }
          });
        }
      }
    } catch (e) {
      txError = fail("TRANSACTION_FAILED", "提交演绎批次时异常：" + ((e && e.message) || e), null);
    }

    if (txError) {
      restoreInPlace(s, snapshot);
      var runRollback = activeRun(s);
      setPendingFailed(s, runRollback, batchId, txError.code, txError.message, txError.details, true);
      await bestEffortSave(s);
      return fail(txError.code, txError.message, { retryable: true, batchId: batchId, details: txError.details, pending: perfOf(runRollback) && perfOf(runRollback).pending ? clone(perfOf(runRollback).pending) : null });
    }

    // 成功：flush 存档；若保存失败，内存/日志已经是一致提交态，只返回 saved:false，等 retrySave 重存，绝不重新调模型
    var afterSave = await persist(s);
    if (!afterSave.ok) {
      return {
        ok: true, committed: true, saved: false, saveFailed: true, code: "SAVE_FAILED_AFTER_COMMIT",
        message: "演绎已提交到内存，但写入存档失败：" + afterSave.error + "；请重试保存，不要重新请求模型",
        batchId: batchId, records: appendRes ? appendRes.records : [], count: appendRes ? appendRes.count : 0,
        result: applyRes, warnings: parsed.warnings || []
      };
    }
    return {
      ok: true, committed: true, saved: true, saveFailed: false,
      duplicate: !!(appendRes && appendRes.duplicate && applyRes && applyRes.duplicate),
      batchId: batchId, records: appendRes ? appendRes.records : [], count: appendRes ? appendRes.count : 0,
      result: applyRes, warnings: parsed.warnings || []
    };
  }

  /* E0：统一、持久化、幂等的初始开演入口。所有 UI/启动路径只能通过这里触发 story_enter。
   * 锁按 state 对象身份 + runId + nodeId + visitSeq 隔离不同存档与节点访问实例。 */
  var initialStartLocks = [];

  function findNodeInRun(run, nodeId) {
    if (!run || !isObj(run.packSnapshot) || !Array.isArray(run.packSnapshot.nodes)) return null;
    for (var i = 0; i < run.packSnapshot.nodes.length; i++) {
      var n = run.packSnapshot.nodes[i];
      if (n && n.id === nodeId) return n;
    }
    return null;
  }

  function initialStartMatchesVisit(run, perf) {
    var m = perf && isObj(perf.initialStart) ? perf.initialStart : null;
    return !!(m && m.runId === run.runId && m.nodeId === run.nodeId && Number(m.visitSeq) === Number(run.visitSeq));
  }

  function initialEligibility(s, run, perf) {
    if (!run || run.status !== "running") return { ok: false, reason: "NOT_ELIGIBLE" };
    var node = findNodeInRun(run, run.nodeId);
    if (!node || node.type !== "performance") return { ok: false, reason: "NOT_ELIGIBLE" };
    if (!perf || perf.nodeId !== run.nodeId || Number(perf.visitSeq) !== Number(run.visitSeq)) return { ok: false, reason: "NOT_ELIGIBLE" };
    var hasMark = perf.initialStart !== null && perf.initialStart !== undefined;
    if (hasMark) {
      if (initialStartMatchesVisit(run, perf)) return { ok: false, reason: "ALREADY_STARTED" };
      return { ok: false, reason: "NOT_ELIGIBLE" }; // 陈旧标记等待 normalize 清理，不自动开演
    }
    if (perf.status !== "ready") return { ok: false, reason: "NOT_ELIGIBLE" };
    if (Number(perf.turnCount) !== 0) return { ok: false, reason: "NOT_ELIGIBLE" };
    if (perf.pending !== null && perf.pending !== undefined) return { ok: false, reason: "NOT_ELIGIBLE" };
    if (perf.pendingInteraction !== null && perf.pendingInteraction !== undefined) return { ok: false, reason: "NOT_ELIGIBLE" };
    if (perf.closing === true) return { ok: false, reason: "NOT_ELIGIBLE" };
    // 旧存档兜底：没有 initialStart 字段时，已有任何进度都不重新自动开演
    if (perf.lastBatchId !== null && perf.lastBatchId !== undefined && perf.lastBatchId !== "") return { ok: false, reason: "NOT_ELIGIBLE" };
    if (Array.isArray(perf.spokenIds) && perf.spokenIds.length > 0) return { ok: false, reason: "NOT_ELIGIBLE" };
    return { ok: true };
  }

  function initialLockIndex(s, run) {
    for (var i = 0; i < initialStartLocks.length; i++) {
      var e = initialStartLocks[i];
      if (e.state === s && e.runId === run.runId && e.nodeId === run.nodeId && Number(e.visitSeq) === Number(run.visitSeq)) return i;
    }
    return -1;
  }

  async function ensureInitialTurn(s, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var maxHops = (Number.isInteger(opts.maxHops) && opts.maxHops > 0) ? Math.min(opts.maxHops, 10) : 3;
    var lockEntry = null;
    var hops = 0;
    var lastPlan = null;
    var lastRunRes = null;
    try {
      while (true) {
        var curRun = activeRun(s);
        var curPerf = perfOf(curRun);
        if (curRun) {
          if (!lockEntry) {
            if (initialLockIndex(s, curRun) >= 0) return { ok: true, skipped: true, reason: "IN_FLIGHT", hops: 0 };
          } else {
            var otherLock = initialLockIndex(s, curRun);
            if (otherLock >= 0 && initialStartLocks[otherLock] !== lockEntry) {
              return { ok: true, started: hops > 0, skipped: true, reason: "IN_FLIGHT", hops: hops };
            }
            lockEntry.runId = curRun.runId;
            lockEntry.nodeId = curRun.nodeId;
            lockEntry.visitSeq = Number(curRun.visitSeq);
          }
        }
        var elig = initialEligibility(s, curRun, curPerf);
        if (!elig.ok) {
          if (hops === 0) return { ok: true, skipped: true, reason: elig.reason, hops: 0 };
          return { ok: true, started: true, hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        if (hops >= maxHops) {
          return { ok: true, started: hops > 0, skipped: true, reason: "HOP_LIMIT", hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        if (!lockEntry) {
          lockEntry = { state: s, runId: curRun.runId, nodeId: curRun.nodeId, visitSeq: Number(curRun.visitSeq) };
          initialStartLocks.push(lockEntry);
        }
        var planned = Game.StoryDirector.planTurn(s, { source: "story_enter" });
        if (!planned || !planned.ok) {
          var planErr = planned || fail("PLAN_FAILED", "无法规划初始开演");
          if (hops === 0) return planErr;
          var withPlanErr = clone(planErr);
          withPlanErr.hops = hops;
          withPlanErr.lastResult = lastRunRes;
          return withPlanErr;
        }
        if (planned.kind !== "story_performance" || !planned.plan) {
          var wrong = fail("WRONG_NODE_TYPE", "当前节点不能通过 PerformanceRunner 执行初始开演");
          if (hops > 0) { wrong.hops = hops; wrong.lastResult = lastRunRes; }
          return wrong;
        }
        var prevVisit = { nodeId: curRun.nodeId, visitSeq: Number(curRun.visitSeq) };
        var rr = await run(planned.plan, opts);
        hops += 1;
        lastPlan = planned.plan;
        lastRunRes = rr;
        if (!rr || !rr.ok) {
          if (rr && isObj(rr)) { rr.hops = hops; rr.plan = lastPlan; }
          return rr || fail("RUN_FAILED", "初始开演执行失败");
        }
        var canChain = rr.committed === true && rr.saved !== false && !rr.saveFailed &&
          rr.result && rr.result.ok === true && rr.result.transitioned === true;
        if (!canChain) {
          return { ok: true, started: true, hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        var nextRun = activeRun(s);
        var nextPerf = perfOf(nextRun);
        if (!nextRun || nextRun.status !== "running" || !nextPerf) {
          return { ok: true, started: true, hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        if (nextRun.nodeId === prevVisit.nodeId && Number(nextRun.visitSeq) === prevVisit.visitSeq) {
          return { ok: true, started: true, hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        var nextNode = findNodeInRun(nextRun, nextRun.nodeId);
        if (!nextNode || nextNode.type !== "performance") {
          return { ok: true, started: true, hops: hops, plan: lastPlan, runRes: lastRunRes };
        }
        // 下一轮循环会再次检查新节点全部资格；若达到 maxHops，会在开演前返回 HOP_LIMIT
      }
    } finally {
      if (lockEntry) {
        var li = initialStartLocks.indexOf(lockEntry);
        if (li >= 0) initialStartLocks.splice(li, 1);
      }
    }
  }

  /* 手动重试：只能重试 pending.status="failed" 的同一 batchId，不重新掷动作/辅助事件，不新建批次 */
  async function retry(s, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var runObj = activeRun(s);
    if (!runObj || runObj.status !== "running") return fail("NO_ACTIVE_STORY", "当前没有进行中的专属剧情");
    var perf = perfOf(runObj);
    if (!perf) return fail("WRONG_NODE_TYPE", "当前节点不是 performance 节点");
    var pend = perf.pending && isObj(perf.pending) ? perf.pending : null;
    if (!pend) return fail("NO_PENDING", "没有可重试的失败批次");
    if (pend.status === "requesting") return fail("BUSY_CURRENT_TURN", "上一演绎批次仍在请求中，不能重试");
    if (pend.status !== "failed") return fail("NOT_FAILED_PENDING", "当前 pending 状态不是 failed：" + str(pend.status));
    var pr = Game.StoryDirector.planTurn(s, { source: "retry", retry: true });
    if (!pr.ok) return pr;
    if (pr.kind !== "story_performance" || !pr.plan) return fail("WRONG_NODE_TYPE", "当前节点不能通过 PerformanceRunner 重试");
    return run(pr.plan, opts);
  }

  /* 取消失败或残留 pending：不改已提交日志/进度，只清 pending（并恢复 status） */
  async function cancel(s) {
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var runObj = activeRun(s);
    if (!runObj || runObj.status !== "running") return fail("NO_ACTIVE_STORY", "当前没有进行中的专属剧情");
    var perf = perfOf(runObj);
    if (!perf) return fail("WRONG_NODE_TYPE", "当前节点不是 performance 节点");
    var pend = perf.pending && isObj(perf.pending) ? perf.pending : null;
    if (!pend) return { ok: true, cancelled: false, reason: "NO_PENDING" };
    if (pend.status === "requesting") return fail("BUSY_CURRENT_TURN", "批次正在请求中，不能取消；请等待返回或刷新后重试");
    var bid = pend.batchId;
    perf.pending = null;
    if (perf.status === "failed" || perf.status === "requesting") {
      perf.status = (perf.pendingInteraction && perf.pendingInteraction.resolved === true) ? "awaiting_player" : (Number(perf.turnCount) > 0 ? "awaiting_player" : "ready");
    }
    if (perf.auxiliary && pend.auxiliary && perf.auxiliary.turnCount === pend.auxiliary.turnCount && perf.auxiliary.eventId === pend.auxiliary.eventId) perf.auxiliary = null;
    var saved = await persist(s);
    return { ok: true, cancelled: true, batchId: bid, saved: saved.ok };
  }

  async function retrySave(s) {
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    try {
      if (Game.State && typeof Game.State.retrySave === "function") Game.State.retrySave();
      else if (Game.State && typeof Game.State.save === "function") Game.State.save();
      var ok = (Game.State && typeof Game.State.flush === "function") ? await Game.State.flush() : true;
      return { ok: ok !== false, saved: ok !== false, error: ok === false ? ((Game.State.saveError && Game.State.saveError()) || "保存失败") : "" };
    } catch (e) {
      return fail("SAVE_FAILED", "重试保存失败：" + ((e && e.message) || e), { saved: false });
    }
  }

  /* 刷新/重进后的恢复入口：调用 Stage B normalizeState（requesting → failed INTERRUPTED_BY_RELOAD），不自动重发 */
  function recover(s) {
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return fail("NO_STATE", "没有可用的存档");
    var before = "";
    try { before = JSON.stringify(s.story || null); } catch (e0) { before = ""; }
    try { Game.StoryEngine.normalizeState(s); } catch (e) { /* keep */ }
    var after = "";
    try { after = JSON.stringify(s.story || null); } catch (e1) { after = ""; }
    var runObj = activeRun(s);
    var perf = perfOf(runObj);
    var pend = perf && perf.pending && isObj(perf.pending) ? clone(perf.pending) : null;
    return {
      ok: true,
      changed: before !== after,
      status: perf ? str(perf.status) : "",
      pending: pend,
      needsRetry: !!(pend && pend.status === "failed"),
      autoRetried: false
    };
  }

  return {
    run: run,
    preparePlayerPlanBatchId: preparePlayerPlanBatchId,
    ensureInitialTurn: ensureInitialTurn,
    retry: retry,
    cancel: cancel,
    retrySave: retrySave,
    recover: recover
  };
})();
