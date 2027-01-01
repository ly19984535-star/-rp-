/* Scene Context —— 一次演绎回合开始时的只读派生快照
 *
 * 不是新的权威存储：只从现有 state / GameData / WorldState / StoryEngine / 互动事件读取。
 * 地点/时间永远来自正式 state.place/day/slotIndex；节点 scene.location/time 只做舞台断言校验。
 */
window.Game = window.Game || {};

Game.SceneContext = (function () {
  "use strict";

  var SCHEMA_VERSION = 1;
  var DEFAULT_RECENT_LIMIT = 40;

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function str(v) { return typeof v === "string" ? v.trim() : ""; }
  function num(v, fallback) { var n = Number(v); return isFinite(n) ? n : (fallback || 0); }
  function clone(v) {
    if (v === undefined || v === null) return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }

  function deepFreeze(o) {
    if (!o || typeof o !== "object" || Object.isFrozen(o)) return o;
    Object.freeze(o);
    Object.keys(o).forEach(function (k) { deepFreeze(o[k]); });
    return o;
  }

  function narratorId() {
    return (Game.Narrator && Game.Narrator.id) || "narrator.system";
  }

  function isNarratorId(id) {
    var s = str(id);
    if (Game.Narrator && Game.Narrator.isNarrator) return Game.Narrator.isNarrator(s);
    return s === "narrator" || s === "narrator.system";
  }

  function canonicalSpeaker(id) {
    var s = str(id);
    if (isNarratorId(s)) return narratorId();
    return s;
  }

  function isPlayableCharId(id) {
    var s = str(id);
    if (!s || s === "player" || isNarratorId(s)) return false;
    return !!(Game.State && Game.State.charById && Game.State.charById(s));
  }

  function uniqStrings(list) {
    var out = [];
    var seen = {};
    (Array.isArray(list) ? list : []).forEach(function (x) {
      var s = str(x);
      if (!s || seen[s]) return;
      seen[s] = true;
      out.push(s);
    });
    return out;
  }

  function findActiveRun(s) {
    var run = s && s.story && isObj(s.story.active) ? s.story.active : null;
    if (!run || run.status === "ended") return null;
    return run;
  }

  function findNode(run, nodeId) {
    if (!run || !run.packSnapshot || !Array.isArray(run.packSnapshot.nodes)) return null;
    var id = str(nodeId) || str(run.nodeId);
    for (var i = 0; i < run.packSnapshot.nodes.length; i++) {
      var n = run.packSnapshot.nodes[i];
      if (n && n.id === id) return n;
    }
    return null;
  }

  function stringList(v) {
    return (Array.isArray(v) ? v : []).map(function (x) { return str(x); }).filter(Boolean);
  }

  function directionTable(node) {
    var d = node && isObj(node.direction) ? node.direction : {};
    return {
      situation: str(d.situation),
      dramaticGoal: str(d.dramaticGoal),
      requiredFacts: stringList(d.requiredFacts),
      allowedDevelopments: stringList(d.allowedDevelopments),
      forbiddenDevelopments: stringList(d.forbiddenDevelopments)
    };
  }

  function locationOf(s) {
    var id = str(s && s.place);
    var p = (Game.State && Game.State.placeById) ? Game.State.placeById(id) : null;
    return {
      id: id,
      name: p && p.name ? String(p.name) : (id || ""),
      description: p ? String(p.description || p.ambient || "") : "",
      category: p ? String(p.category || p.type || "") : ""
    };
  }

  function timeOf(s) {
    var day = Math.max(1, Math.floor(num(s && s.day, 1)));
    var slots = (Game.State && Game.State.SLOTS) || ["morning", "noon", "evening"];
    var labels = (Game.State && Game.State.SLOT_LABEL) || { morning: "早", noon: "午", evening: "晚" };
    var idx = Math.max(0, Math.min(slots.length - 1, Math.floor(num(s && s.slotIndex, 0))));
    var slot = slots[idx];
    return {
      day: day,
      slotIndex: idx,
      slot: slot,
      slotLabel: labels[slot] || "",
      absSlot: day * 3 + idx
    };
  }

  function presentIdsOf(s) {
    if (s && s === (Game.State && Game.State.get && Game.State.get()) && Game.State.presentIds) {
      return uniqStrings(Game.State.presentIds());
    }
    // 非当前 state 时仍按同一套日程规则派生
    var chars = (Game.State && Game.State.allChars) ? Game.State.allChars() : [];
    var slot = timeOf(s).slot;
    var out = [];
    chars.forEach(function (c) {
      var sg = (Game.CCard && Game.CCard.shiguang) ? Game.CCard.shiguang(c) : {};
      if (sg && sg.schedule && sg.schedule[slot] === s.place) out.push(c.id);
    });
    return uniqStrings(out);
  }

  function interactionParticipants(s, active) {
    if (!active) return [];
    var eventId = str(active.eventId);
    var recent = (s && s.interactionState && Array.isArray(s.interactionState.recent)) ? s.interactionState.recent : [];
    var found = null;
    for (var i = recent.length - 1; i >= 0; i--) {
      var x = recent[i];
      if (x && x.eventId === eventId && x.status === "active") { found = x; break; }
    }
    var ids = found && Array.isArray(found.participants) ? found.participants.slice() : [];
    if (!ids.length) ids = presentIdsOf(s);
    if (active.focusCharId) ids.push(active.focusCharId);
    return uniqStrings(ids).filter(function (id) { return id !== "player" && !isNarratorId(id); });
  }

  function defaultPermissions(controller, context, node, activeInteraction) {
    var participants = context.cast.participantIds.slice();
    var ap = node && isObj(node.actionPolicy) ? node.actionPolicy : {};
    var actionAllowed = controller === "story" ? ap.allow === true : (controller === "interaction");
    var preferred = 0;
    if (controller === "story") {
      preferred = ap.preferredActionRate != null && isFinite(Number(ap.preferredActionRate)) ? Number(ap.preferredActionRate) : 0.2;
    } else if (controller === "interaction") {
      preferred = activeInteraction && isFinite(Number(activeInteraction.preferredActionRate)) ? Number(activeInteraction.preferredActionRate) : 0;
    }
    return {
      allowIndependentInteraction: controller === "free",
      allowAuxiliaryEvent: controller === "story" ? !!(node && node.auxiliary && node.auxiliary.allow === true) : false,
      allowActionPool: actionAllowed,
      actionCharacters: Array.isArray(ap.characters) && ap.characters.length ? uniqStrings(ap.characters) : participants,
      actionCategories: uniqStrings(ap.categories),
      forbiddenActionIds: uniqStrings(ap.forbiddenActionIds),
      preferredActionRate: Math.max(0, Math.min(1, preferred)),
      allowTravel: controller === "free" || controller === "fixed_event",
      allowTimeAdvance: controller === "free" || controller === "fixed_event",
      allowEndScene: controller === "free" || controller === "fixed_event"
    };
  }

  /* 纯读取同步构建；返回冻结的 SceneContext 快照。
   * 非法参与者/舞台断言不在这里静默丢弃，由 validate(context, s) 报 UNKNOWN_PARTICIPANT / SCENE_STATE_MISMATCH。 */
  function build(s, planOverrides) {
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var ov = isObj(planOverrides) ? planOverrides : {};

    var run = findActiveRun(s);
    var node = run ? findNode(run, run.nodeId) : null;
    var activeInteraction = (s && isObj(s.activeInteraction)) ? s.activeInteraction : null;
    var controller = "free";
    if (run) controller = "story";
    else if (activeInteraction) controller = "interaction";
    else if ((Array.isArray(s.active) && s.active.length) || (Array.isArray(s.queue) && s.queue.length) || s.queueTrace || (s.story && s.story.suspension)) controller = "fixed_event";

    var presentIds = presentIdsOf(s);
    var scene = node && isObj(node.scene) ? node.scene : {};
    var declaredParticipants = Array.isArray(scene.participants) ? scene.participants : null;
    var narratorAllowed = true;
    var participantIds;
    if (controller === "story" && declaredParticipants) {
      narratorAllowed = declaredParticipants.some(isNarratorId);
      participantIds = uniqStrings(declaredParticipants.filter(function (id) { return !isNarratorId(id); }));
    } else if (controller === "interaction") {
      participantIds = interactionParticipants(s, activeInteraction);
    } else {
      participantIds = presentIds.slice();
    }
    if (Array.isArray(ov.participantIds) && controller !== "story") participantIds = uniqStrings(ov.participantIds);

    var forbidden = uniqStrings((node && Array.isArray(node.forbiddenSpeakers) ? node.forbiddenSpeakers : []).concat(Array.isArray(ov.forbiddenSpeakerIds) ? ov.forbiddenSpeakerIds : []).map(canonicalSpeaker));
    var allowed = [];
    if (narratorAllowed) allowed.push(narratorId());
    allowed = uniqStrings(allowed.concat(participantIds)).filter(function (id) { return forbidden.indexOf(id) < 0; });

    var requiredSource = (node && node.completion && Array.isArray(node.completion.requiredSpeakers))
      ? node.completion.requiredSpeakers
      : ((node && Array.isArray(node.requiredSpeakers)) ? node.requiredSpeakers : (Array.isArray(ov.requiredSpeakerIds) ? ov.requiredSpeakerIds : []));
    var required = uniqStrings(requiredSource.map(canonicalSpeaker));

    var story = null;
    if (run) {
      var perf = isObj(run.performance) ? run.performance : {};
      story = {
        runId: str(run.runId),
        packId: str(run.packId),
        nodeId: str(run.nodeId) || (node && node.id) || "",
        visitSeq: num(run.visitSeq, 0),
        nodeType: node && node.type ? String(node.type) : "",
        turnCount: Math.max(0, Math.floor(num(perf.turnCount, 0))),
        maxTurns: node && node.completion && node.completion.maxTurns != null ? Math.max(0, Math.floor(num(node.completion.maxTurns, 0))) : Math.max(0, Math.floor(num(perf.maxTurns, 0))),
        closing: !!perf.closing,
        table: directionTable(node)
      };
    }

    var interaction = null;
    if (controller === "interaction" && activeInteraction) {
      interaction = {
        eventId: str(activeInteraction.eventId),
        decisionId: activeInteraction.lastDecision && activeInteraction.lastDecision.decisionId ? str(activeInteraction.lastDecision.decisionId) : null,
        snapshot: activeInteraction.snapshot ? clone(activeInteraction.snapshot) : null
      };
    }

    var fixedEvent = null;
    if (controller === "fixed_event") {
      fixedEvent = {
        active: clone(Array.isArray(s.active) ? s.active : []),
        queue: clone(Array.isArray(s.queue) ? s.queue : []),
        queueTrace: clone(s.queueTrace || null),
        suspended: !!(s.story && s.story.suspension)
      };
    }

    var auxSrc = isObj(ov.auxiliary) ? ov.auxiliary : {};
    var auxiliary = {
      allowed: auxSrc.allowed === true,
      eventId: auxSrc.eventId ? String(auxSrc.eventId) : null,
      snapshot: auxSrc.snapshot ? clone(auxSrc.snapshot) : null
    };

    var cast = {
      presentIds: presentIds,
      participantIds: participantIds,
      allowedSpeakerIds: allowed,
      requiredSpeakerIds: required,
      forbiddenSpeakerIds: forbidden
    };

    var sceneDescription = "";
    if (ov.sceneDescription != null) sceneDescription = String(ov.sceneDescription);
    else if (scene.description) sceneDescription = String(scene.description);
    else if (activeInteraction && activeInteraction.snapshot) {
      sceneDescription = String(activeInteraction.snapshot.description || activeInteraction.snapshot.background || "");
    }

    var loc = locationOf(s);
    var time = timeOf(s);
    var baseCtx = { schemaVersion: SCHEMA_VERSION, controller: controller, cast: cast };
    var permissions = defaultPermissions(controller, baseCtx, node, activeInteraction);
    if (isObj(ov.permissions)) {
      Object.keys(ov.permissions).forEach(function (k) { if (k in permissions) permissions[k] = clone(ov.permissions[k]); });
    }

    var pp = isObj(ov.pendingPlayer) ? ov.pendingPlayer : {};
    var pendingText = pp.text != null ? String(pp.text) : (ov.text != null ? String(ov.text) : "");
    var pendingKind = str(pp.kind) || (pendingText ? "text" : (pp.interactionId || ov.interactionId ? "interaction" : "none"));
    var pendingPlayer = {
      kind: pendingKind,
      text: pendingText,
      interactionId: pp.interactionId || ov.interactionId || null,
      optionId: pp.optionId || ov.optionId || null,
      values: pp.values !== undefined ? clone(pp.values) : null
    };

    var styleOpts = { node: node, pack: run ? run.packSnapshot : null, settings: s.settings || {} };
    var narratorStyle = (Game.Narrator && Game.Narrator.styleFor)
      ? Game.Narrator.styleFor(styleOpts, s.settings || {})
      : { profileId: "default", tone: "", focus: [], maxTextPerMessage: 500 };

    var batchId = str(ov.batchId) || str(ov.batch) || "";
    var turnId = str(ov.turnId) || (controller === "story" && run
      ? "story:" + run.runId + ":" + run.nodeId + ":" + run.visitSeq + ":" + (batchId || "plan")
      : controller + ":" + time.day + ":" + time.slotIndex + ":" + (batchId || "plan"));

    var ctx = {
      schemaVersion: SCHEMA_VERSION,
      turnId: turnId,
      controller: controller,
      location: loc,
      time: time,
      sceneDescription: sceneDescription,
      cast: cast,
      story: story,
      interaction: interaction,
      fixedEvent: fixedEvent,
      auxiliary: auxiliary,
      permissions: permissions,
      pendingPlayer: pendingPlayer,
      history: {
        cursorSeq: Math.max(0, Math.floor(num(s.seq, 0))),
        sceneStartSeq: Math.max(0, Math.floor(num(s.scene && s.scene.startSeq, 0))),
        recentLimit: Math.max(1, Math.min(200, Math.floor(num(ov.recentLimit, DEFAULT_RECENT_LIMIT))))
      },
      narrator: {
        id: narratorId(),
        style: narratorStyle
      }
    };
    return deepFreeze(ctx);
  }

  /* 校验派生快照：不修改任何状态。 */
  function validate(context, s) {
    if (!isObj(context) || context.schemaVersion !== SCHEMA_VERSION) {
      return { ok: false, code: "INVALID_SCENE_CONTEXT", message: "SceneContext 结构无效" };
    }
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var cast = isObj(context.cast) ? context.cast : {};
    var parts = Array.isArray(cast.participantIds) ? cast.participantIds : [];
    var bad = parts.filter(function (id) { return !isPlayableCharId(id); });
    if (bad.length) {
      return { ok: false, code: "UNKNOWN_PARTICIPANT", message: "找不到可演出的角色：" + bad.join("、"), details: bad.slice() };
    }
    var allowed = Array.isArray(cast.allowedSpeakerIds) ? cast.allowedSpeakerIds : [];
    var required = Array.isArray(cast.requiredSpeakerIds) ? cast.requiredSpeakerIds : [];
    var missing = required.filter(function (id) { return allowed.indexOf(id) < 0; });
    if (missing.length) {
      return { ok: false, code: "INVALID_REQUIRED_SPEAKER", message: "requiredSpeakers 不在 allowedSpeakerIds 内：" + missing.join("、"), details: missing.slice() };
    }
    var loc = isObj(context.location) ? context.location : {};
    if (!loc.id || !(Game.State && Game.State.placeById && Game.State.placeById(loc.id))) {
      return { ok: false, code: "SCENE_STATE_MISMATCH", message: "正式世界状态里的地点不存在：" + (loc.id || "（空）") };
    }
    var actualLoc = locationOf(s);
    var actualTime = timeOf(s);
    if (String(loc.id) !== String(actualLoc.id)) {
      return { ok: false, code: "SCENE_STATE_MISMATCH", message: "SceneContext 地点与当前正式世界状态不一致：" + loc.id + " / " + actualLoc.id, details: { context: loc.id, actual: actualLoc.id } };
    }
    if (!context.time || String(context.time.slot) !== String(actualTime.slot) || Number(context.time.day) !== Number(actualTime.day)) {
      return { ok: false, code: "SCENE_STATE_MISMATCH", message: "SceneContext 时间与当前正式世界状态不一致", details: { context: context.time, actual: actualTime } };
    }
    var run = findActiveRun(s);
    if (run) {
      var node = findNode(run, run.nodeId);
      var scene = node && isObj(node.scene) ? node.scene : null;
      if (scene) {
        if (scene.location && String(scene.location) !== String(actualLoc.id)) {
          return { ok: false, code: "SCENE_STATE_MISMATCH", message: "节点声明地点 " + scene.location + "，但正式世界状态是 " + actualLoc.id + "；必须先用正式 effects 提交地点变更", details: { declared: scene.location, actual: actualLoc.id } };
        }
        if (scene.time && String(scene.time) !== String(actualTime.slot)) {
          return { ok: false, code: "SCENE_STATE_MISMATCH", message: "节点声明时段 " + scene.time + "，但正式世界状态是 " + actualTime.slot + "；必须先用正式 effects 提交时间变更", details: { declared: scene.time, actual: actualTime.slot } };
        }
      }
    }
    return { ok: true };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    build: build,
    validate: validate,
    isPlayableCharId: isPlayableCharId,
    findNode: findNode
  };
})();
