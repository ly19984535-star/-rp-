/* 互动事件池（Interaction Event Pool）
 *
 * 职责：
 *   1. 只在固定剧情事件/任务队列没有占用场景、且当前没有互动事件时，尝试抽取一个互动事件；
 *   2. 硬性准入 + 动态评分 + 近期重复惩罚 + 高分窗口加权随机；
 *   3. 维护 activeInteraction 的生命周期（轮数、response/action 模式、自然结束/上限/玩家离开）；
 *   4. 事件结束后不自动续抽，进入自由场。
 *
 * 不修改固定剧情事件 data/events.js、任务状态机或数值；事件本身不改好感/信任/flag。
 */
window.Game = window.Game || {};

Game.InteractionEvents = (function () {
  "use strict";

  var PE = window.Game && Game.PoolEngine;

  var FEATURES = ["contextFit", "relationshipFit", "moodFit", "playerSignal", "personalityFit", "scheduleFit", "freshness"];
  var RULES = window.Game && Game.ContentRules || {};
  var DEFAULT_WEIGHTS = {
    contextFit: 0.28,
    relationshipFit: 0.14,
    moodFit: 0.16,
    playerSignal: 0.14,
    personalityFit: 0.09,
    scheduleFit: 0.09,
    freshness: 0.10
  };
  if (RULES.EVENT_DEFAULT_WEIGHTS) {
    Object.keys(DEFAULT_WEIGHTS).forEach(function (k) { if (isFinite(Number(RULES.EVENT_DEFAULT_WEIGHTS[k]))) DEFAULT_WEIGHTS[k] = Number(RULES.EVENT_DEFAULT_WEIGHTS[k]); });
  }
  var DEFAULT_SCORING = { base: 26, weights: DEFAULT_WEIGHTS };
  var VALID_ACTION_CATEGORIES = ["daily", "emotion", "relationship", "intimacy"];
  var END_REASONS = ["player_leave", "player_pause", "max_turns", "natural", "scene_end", "scene_changed"];

  var CONFIG = {
    maxCandidates: 5,        // 高分候选窗口大小（不是固定取前三）
    triggerRate: 0.7,        // 场景开场满足条件时尝试触发事件的概率
    maxHistory: 40,          // interactionState.recent 上限
    defaultMinTurns: 2,
    defaultMaxTurns: 5,
    defaultPreferredActionRate: 0.2,
    naturalEndChance: 0.3,
    maxActionRate: 0.45      // 动作轮是变化，不允许倾向把每轮都变成动作
  };
  if (RULES.EVENT_SCORING) Object.keys(RULES.EVENT_SCORING).forEach(function (k) { CONFIG[k] = RULES.EVENT_SCORING[k]; });

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function clamp01(v, fb) { return PE ? PE.clamp01(v, fb) : clamp(Number(v) || 0, 0, 1); }
  function finiteNum(v, fb) { return PE ? PE.finiteNum(v, fb) : (isFinite(Number(v)) ? Number(v) : fb); }
  function intNum(v, fb) { return PE ? PE.intNum(v, fb) : Math.floor(finiteNum(v, fb)); }
  function str(v) { return v == null ? "" : String(v); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function uniqStr(list) {
    var seen = {}, out = [];
    arr(list).forEach(function (x) {
      var s = str(x).trim();
      if (s && !seen[s]) { seen[s] = true; out.push(s); }
    });
    return out;
  }
  function cleanUnitMap(raw) {
    var out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    Object.keys(raw).forEach(function (k) {
      var n = finiteNum(raw[k], NaN);
      if (isFinite(n) && n > 0) out[k] = clamp01(n, 0);
    });
    return out;
  }

  function cleanAffinity(raw) {
    var out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    var dims = (Game.CharacterContext && Game.CharacterContext.DIMS) || [];
    dims.forEach(function (d) {
      var a = raw[d.key];
      if (!a || typeof a !== "object" || Array.isArray(a)) return;
      var target = finiteNum(a.target, NaN);
      if (!isFinite(target)) return;
      var weight = a.weight == null ? 1 : finiteNum(a.weight, NaN);
      if (!isFinite(weight) || weight <= 0) return;
      out[d.key] = { target: clamp(target, 0, 1), weight: clamp(weight, 0, 1) };
    });
    return out;
  }

  function normalizeDuration(raw, issues, id) {
    var d = (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
    var minT = intNum(d.minTurns, CONFIG.defaultMinTurns);
    if (minT < 1) minT = 1;
    var maxT = intNum(d.maxTurns, Math.max(minT, CONFIG.defaultMaxTurns));
    if (maxT < minT) { maxT = minT; issues.push("互动事件 " + id + " 的 maxTurns 小于 minTurns，已修正"); }
    if (maxT > 99) maxT = 99;
    var pref = finiteNum(d.preferredActionRate, CONFIG.defaultPreferredActionRate);
    if (!isFinite(pref)) { pref = CONFIG.defaultPreferredActionRate; issues.push("互动事件 " + id + " 的 preferredActionRate 非法，已用默认值"); }
    return { minTurns: minT, maxTurns: maxT, preferredActionRate: clamp(pref, 0, CONFIG.maxActionRate) };
  }

  function normalizeStateConditions(raw, issues, id) {
    if (raw == null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      issues.push("互动事件 " + id + " 的 stateConditions 不是对象，已忽略");
      return null;
    }
    var out = {};
    ["require", "exclude"].forEach(function (k) {
      if (raw[k] == null) return;
      if (!Array.isArray(raw[k])) { issues.push("互动事件 " + id + " 的 stateConditions." + k + " 不是数组，已忽略"); return; }
      if (raw[k].length) out[k] = raw[k].map(function (c) { return JSON.parse(JSON.stringify(c)); });
    });
    return (out.require || out.exclude) ? out : null;
  }

  function normalizeScoreFields(raw, issues, id) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) { issues.push("互动事件 " + id + " 的 scoreFields 不是数组，已忽略"); return []; }
    var out = [];
    raw.forEach(function (sf) {
      if (!sf || typeof sf !== "object" || Array.isArray(sf) || typeof sf.path !== "string" || !sf.path.trim()) {
        issues.push("互动事件 " + id + " 的 scoreFields 含非法项，已忽略");
        return;
      }
      var w = finiteNum(sf.weight, NaN);
      if (!isFinite(w) || w <= 0) { issues.push("互动事件 " + id + " 的 scoreFields.weight 非法，已忽略：" + sf.path); return; }
      var item = { path: sf.path.trim(), weight: w };
      if (sf.match !== undefined) item.match = sf.match;
      if (sf.min != null && isFinite(Number(sf.min))) item.min = Number(sf.min);
      if (sf.max != null && isFinite(Number(sf.max))) item.max = Number(sf.max);
      out.push(item);
    });
    return out;
  }

  function normalizeDef(raw, issues, seen) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push("互动事件定义不是对象，已跳过");
      return null;
    }
    var id = str(raw.id).trim();
    if (!id) { issues.push("互动事件缺少 id，已跳过"); return null; }
    if (seen[id]) { issues.push("互动事件 id 重复，已跳过后一个：" + id); return null; }
    seen[id] = true;

    var el = (raw.eligible && typeof raw.eligible === "object" && !Array.isArray(raw.eligible)) ? raw.eligible : {};
    var rel = (el.minRelationship && typeof el.minRelationship === "object") ? el.minRelationship : {};
    var minRel = {};
    ["affection", "trust"].forEach(function (k) {
      if (rel[k] != null) {
        var n = finiteNum(rel[k], NaN);
        if (isFinite(n)) minRel[k] = clamp(n, 0, 100);
        else issues.push("互动事件 " + id + " 的 minRelationship." + k + " 非数字，已忽略");
      }
    });

    var acts;
    if (Array.isArray(raw.actionCategories)) acts = uniqStr(raw.actionCategories).filter(function (c) { return VALID_ACTION_CATEGORIES.indexOf(c) >= 0; });
    else acts = ["daily", "emotion"];

    var ec = (raw.endConditions && typeof raw.endConditions === "object") ? raw.endConditions : {};
    var naturalChance = finiteNum(ec.naturalEndChance, CONFIG.naturalEndChance);
    if (!isFinite(naturalChance)) naturalChance = CONFIG.naturalEndChance;
    naturalChance = clamp01(naturalChance, CONFIG.naturalEndChance);

    var cd = (raw.cooldown && typeof raw.cooldown === "object") ? raw.cooldown : {};
    var stateConditions = normalizeStateConditions(raw.stateConditions, issues, id);
    var scoreFields = normalizeScoreFields(raw.scoreFields, issues, id);
    var rawScoring = raw.scoring;
    if (scoreFields.length) {
      rawScoring = (rawScoring && typeof rawScoring === "object" && !Array.isArray(rawScoring)) ? Object.assign({}, rawScoring) : {};
      rawScoring.weights = (rawScoring.weights && typeof rawScoring.weights === "object" && !Array.isArray(rawScoring.weights))
        ? Object.assign({}, rawScoring.weights) : Object.assign({}, DEFAULT_SCORING.weights);
      if (rawScoring.weights.stateFit == null) rawScoring.weights.stateFit = 0.15;
    }

    return {
      id: id,
      title: str(raw.title).trim() || id,
      category: str(raw.category).trim() || "daily",
      enabled: raw.enabled !== false,
      eligible: {
        places: uniqStr(el.places),
        slots: uniqStr(el.slots),
        participants: uniqStr(el.participants),
        requiresPresent: el.requiresPresent !== false,
        minRelationship: minRel,
        requiredFlags: uniqStr(el.requiredFlags),
        forbiddenFlags: uniqStr(el.forbiddenFlags)
      },
      scoring: PE.normalizeScoreConfig(rawScoring, DEFAULT_SCORING, issues, "互动事件 " + id),
      stateConditions: stateConditions,
      scoreFields: scoreFields,
      duration: normalizeDuration(raw.duration, issues, id),
      background: str(raw.background).trim(),
      theme: uniqStr(raw.theme),
      potentialDirections: uniqStr(raw.potentialDirections),
      narrativeIntent: str(raw.narrativeIntent).trim(),
      narrativeGuidance: str(raw.narrativeGuidance).trim(),
      packId: raw.packId ? str(raw.packId) : null,
      source: raw.source ? str(raw.source) : null,
      builtin: !!raw.builtin,
      actionCategories: acts,
      endConditions: {
        allowNaturalEnd: ec.allowNaturalEnd !== false,
        endAtMaxTurns: ec.endAtMaxTurns !== false,
        endOnPlayerLeave: ec.endOnPlayerLeave !== false,
        naturalEndChance: naturalChance
      },
      cooldown: {
        sameEventTurns: Math.max(0, intNum(cd.sameEventTurns, 8)),
        sameCategoryTurns: Math.max(0, intNum(cd.sameCategoryTurns, 3))
      },
      moodAffinity: cleanUnitMap(raw.moodAffinity),
      personalityPref: cleanUnitMap(raw.personalityPref),
      signalAffinity: cleanUnitMap(raw.signalAffinity),
      signalAvoid: cleanUnitMap(raw.signalAvoid),
      characterAffinity: cleanAffinity(raw.characterAffinity)
    };
  }

  function validateLibrary(list) {
    var issues = [], seen = {}, events = [];
    if (!Array.isArray(list)) {
      issues.push("互动事件库不是数组");
      return { ok: false, issues: issues, events: events };
    }
    list.forEach(function (raw) {
      var d = normalizeDef(raw, issues, seen);
      if (d) events.push(d);
    });
    return { ok: issues.length === 0, issues: issues, events: events };
  }

  function rawLibraryEntries() {
    if (Game.ContentPacks && Game.ContentPacks.activeEvents) {
      try { return Game.ContentPacks.activeEvents(); } catch (e) { /* 回退内置数据 */ }
    }
    return (window.GameData && GameData.interactionEvents) || [];
  }
  function library() { return validateLibrary(rawLibraryEntries()).events; }
  function libraryById() {
    var map = {};
    library().forEach(function (d) { map[d.id] = d; });
    return map;
  }
  function byId(id) { return libraryById()[id] || null; }

  function defaultEndConditions() {
    return { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: CONFIG.naturalEndChance };
  }

  /* 进入互动事件时保存的不可变快照：包停用/卸载/升级后，当前事件仍按快照跑完 */
  function snapshotFromDef(def) {
    if (!def) return null;
    var ec = def.endConditions || {};
    return {
      eventId: str(def.id),
      title: str(def.title) || str(def.id),
      category: str(def.category) || "daily",
      background: str(def.background || def.narrativeIntent || ""),
      theme: uniqStr(def.theme),
      potentialDirections: uniqStr(def.potentialDirections),
      narrativeIntent: str(def.narrativeIntent || ""),
      narrativeGuidance: str(def.narrativeGuidance || ""),
      actionCategories: arr(def.actionCategories).filter(function (c) { return VALID_ACTION_CATEGORIES.indexOf(c) >= 0; }).slice(),
      endConditions: {
        allowNaturalEnd: ec.allowNaturalEnd !== false,
        endAtMaxTurns: ec.endAtMaxTurns !== false,
        endOnPlayerLeave: ec.endOnPlayerLeave !== false,
        naturalEndChance: clamp01(ec.naturalEndChance != null ? ec.naturalEndChance : CONFIG.naturalEndChance, CONFIG.naturalEndChance)
      },
      packId: def.packId || null,
      source: str(def.source || ""),
      builtin: !!def.builtin
    };
  }

  function normalizeSnapshot(raw, fallback, active) {
    var fb = fallback ? snapshotFromDef(fallback) : null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fb;
    var base = fb || {
      eventId: str(active && active.eventId), title: str(raw.title) || str(active && active.eventId),
      category: str(raw.category || (active && active.category)) || "daily", background: str(raw.background || ""),
      theme: [], potentialDirections: [], narrativeIntent: "", narrativeGuidance: "",
      actionCategories: arr(active && active.actionCategories).filter(function (c) { return VALID_ACTION_CATEGORIES.indexOf(c) >= 0; }),
      endConditions: defaultEndConditions(), packId: null, source: "", builtin: false
    };
    var src = raw;
    var ecIn = (src.endConditions && typeof src.endConditions === "object") ? src.endConditions : {};
    return {
      eventId: base.eventId || str(src.eventId || (active && active.eventId)),
      title: str(src.title != null ? src.title : base.title),
      category: str(src.category != null ? src.category : base.category),
      background: str(src.background != null ? src.background : base.background),
      theme: src.theme != null ? uniqStr(src.theme) : base.theme,
      potentialDirections: src.potentialDirections != null ? uniqStr(src.potentialDirections) : base.potentialDirections,
      narrativeIntent: str(src.narrativeIntent != null ? src.narrativeIntent : base.narrativeIntent),
      narrativeGuidance: str(src.narrativeGuidance != null ? src.narrativeGuidance : base.narrativeGuidance),
      actionCategories: src.actionCategories != null ? arr(src.actionCategories).filter(function (c) { return VALID_ACTION_CATEGORIES.indexOf(c) >= 0; }) : base.actionCategories,
      endConditions: {
        allowNaturalEnd: ecIn.allowNaturalEnd != null ? ecIn.allowNaturalEnd !== false : base.endConditions.allowNaturalEnd,
        endAtMaxTurns: ecIn.endAtMaxTurns != null ? ecIn.endAtMaxTurns !== false : base.endConditions.endAtMaxTurns,
        endOnPlayerLeave: ecIn.endOnPlayerLeave != null ? ecIn.endOnPlayerLeave !== false : base.endConditions.endOnPlayerLeave,
        naturalEndChance: ecIn.naturalEndChance != null ? clamp01(ecIn.naturalEndChance, base.endConditions.naturalEndChance) : base.endConditions.naturalEndChance
      },
      packId: src.packId || base.packId || null,
      source: str(src.source != null ? src.source : base.source),
      builtin: src.builtin != null ? !!src.builtin : !!base.builtin
    };
  }

  /* 生命周期只依赖 active.snapshot；旧 v6 存档无快照时才回退当前库 */
  function defForActive(active) {
    if (!active) return null;
    var snap = active.snapshot;
    if (snap && snap.eventId) {
      return {
        id: snap.eventId, title: snap.title, category: snap.category,
        background: snap.background, theme: snap.theme || [],
        potentialDirections: snap.potentialDirections || [],
        narrativeIntent: snap.narrativeIntent || "", narrativeGuidance: snap.narrativeGuidance || "",
        actionCategories: Array.isArray(snap.actionCategories) ? snap.actionCategories.slice() : [],
        endConditions: snap.endConditions || defaultEndConditions(),
        duration: { minTurns: active.minTurns || CONFIG.defaultMinTurns, maxTurns: active.maxTurns || CONFIG.defaultMaxTurns, preferredActionRate: active.preferredActionRate },
        packId: snap.packId || null, source: snap.source || "", builtin: !!snap.builtin
      };
    }
    return byId(active.eventId);
  }

  /* ---------- 状态 ---------- */

  function defaultState() {
    return { recent: [], lastDraw: null, lastEnded: null, lastTurn: null };
  }

  function ensureState(s) {
    if (!s.interactionState || typeof s.interactionState !== "object" || Array.isArray(s.interactionState)) s.interactionState = defaultState();
    var st = s.interactionState;
    if (!Array.isArray(st.recent)) st.recent = [];
    if (!st.lastDraw || typeof st.lastDraw !== "object") st.lastDraw = null;
    if (!st.lastEnded || typeof st.lastEnded !== "object") st.lastEnded = null;
    if (!st.lastTurn || typeof st.lastTurn !== "object") st.lastTurn = null;
    return st;
  }

  function compactTraceRows(rows) {
    return arr(rows).map(function (r) {
      return {
        id: r.id, title: r.title, category: r.category,
        ok: !!r.ok, reasons: arr(r.reasons).slice(0, 6),
        baseScore: Number(r.baseScore) || 0,
        repeatPenalty: Number(r.repeatPenalty) || 0,
        finalScore: Number(r.finalScore) || 0,
        weight: Number(r.weight) || 0,
        focusCharId: r.focusCharId || null,
        focusAffinity: r.focusAffinity || null,
        packId: r.packId || null,
        selected: !!r.selected
      };
    });
  }

  function sanitizeDecision(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var mode = raw.mode === "action" ? "action" : "response";
    return {
      decisionId: str(raw.decisionId),
      eventId: str(raw.eventId),
      eventTitle: str(raw.eventTitle),
      turn: Math.max(0, intNum(raw.turn, 0)),
      sceneTurn: Math.max(0, intNum(raw.sceneTurn, 0)),
      interactionTurnCount: Math.max(0, intNum(raw.interactionTurnCount, 0)),
      mode: mode,
      actionCharId: raw.actionCharId ? str(raw.actionCharId) : null,
      actionId: raw.actionId ? str(raw.actionId) : (raw.action && raw.action.id ? str(raw.action.id) : null),
      rate: clamp01(raw.rate, 0),
      modeRoll: clamp01(raw.modeRoll, 0),
      fallbackReason: raw.fallbackReason ? str(raw.fallbackReason) : null,
      actionSelection: raw.actionSelection && typeof raw.actionSelection === "object" ? {
        key: str(raw.actionSelection.key),
        roll: clamp01(raw.actionSelection.roll, 0),
        totalWeight: Number(raw.actionSelection.totalWeight) || 0,
        candidates: arr(raw.actionSelection.candidates).slice(0, 12),
        trace: arr(raw.actionSelection.trace).slice(0, 30)
      } : null
    };
  }

  function sanitizeHistoryEntry(e, lib) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return null;
    var eid = str(e.eventId);
    if (!eid) return null;
    // 事件包被卸载/停用后仍保留历史（冷却/统计不会因为卸载而丢），类别优先取当前库，否则取历史里保存的
    var cat = (lib[eid] && lib[eid].category) || (VALID_ACTION_CATEGORIES.indexOf(e.category) >= 0 ? e.category : "daily");
    var out = {
      eventId: eid,
      category: cat,
      place: str(e.place),
      slot: intNum(e.slot, 0),
      day: Math.max(1, intNum(e.day, 1)),
      participants: uniqStr(e.participants),
      startedTurn: Math.max(0, intNum(e.startedTurn, 0)),
      endedTurn: e.endedTurn == null ? null : Math.max(0, intNum(e.endedTurn, 0)),
      status: e.status === "active" ? "active" : "ended",
      endReason: e.endReason ? str(e.endReason).slice(0, 40) : null
    };
    // 阶段 C：专属剧情辅助事件的来源/锚点字段只对 story_auxiliary 记录保留，旧记录形状不变
    if (e.source === "story_auxiliary") {
      out.source = "story_auxiliary";
      out.packId = e.packId ? str(e.packId).slice(0, 80) : "";
      out.nodeId = e.nodeId ? str(e.nodeId).slice(0, 80) : "";
      out.visitSeq = Math.max(0, intNum(e.visitSeq, 0));
      out.turnCount = Math.max(0, intNum(e.turnCount, 0));
    }
    return out;
  }

  /* 旧档补默认值 + 坏字段裁剪；不依赖 state 已加载 */
  function normalizeState(p) {
    if (!p || typeof p !== "object") return;
    var lib = libraryById();
    var st = (p.interactionState && typeof p.interactionState === "object" && !Array.isArray(p.interactionState)) ? p.interactionState : defaultState();
    var recent = [];
    arr(st.recent).forEach(function (e) {
      var x = sanitizeHistoryEntry(e, lib);
      if (x) recent.push(x);
    });
    if (recent.length > CONFIG.maxHistory) recent = recent.slice(recent.length - CONFIG.maxHistory);
    st.recent = recent;
    st.lastDraw = st.lastDraw && typeof st.lastDraw === "object" && !Array.isArray(st.lastDraw) ? st.lastDraw : null;
    st.lastEnded = st.lastEnded && typeof st.lastEnded === "object" && !Array.isArray(st.lastEnded) ? st.lastEnded : null;
    st.lastTurn = sanitizeDecision(st.lastTurn);

    var a = p.activeInteraction;
    if (!a || typeof a !== "object" || Array.isArray(a)) {
      p.activeInteraction = null;
    } else {
      var eid = str(a.eventId);
      var def = lib[eid] || null;
      var snap = normalizeSnapshot(a.snapshot, def, a);
      // 无快照且当前库里也没有该事件（例如极旧坏档）才丢弃；有快照的已触发事件不依赖包是否还在
      if (!eid || (!snap && !def)) {
        p.activeInteraction = null;
      } else {
        var minT = Math.max(1, intNum(a.minTurns, def ? def.duration.minTurns : CONFIG.defaultMinTurns));
        var maxT = Math.max(minT, intNum(a.maxTurns, def ? def.duration.maxTurns : CONFIG.defaultMaxTurns));
        var snapActs = (snap && Array.isArray(snap.actionCategories)) ? snap.actionCategories : (def ? def.actionCategories : []);
        var activeCats = (Array.isArray(a.actionCategories) ? a.actionCategories : snapActs).filter(function (c) { return VALID_ACTION_CATEGORIES.indexOf(c) >= 0; });
        var active = {
          eventId: eid,
          category: (snap && snap.category) || (def ? def.category : "daily"),
          startedTurn: Math.max(0, intNum(a.startedTurn, 0)),
          startedAbs: Math.max(0, intNum(a.startedAbs, 0)),
          startedDay: Math.max(1, intNum(a.startedDay, 1)),
          startedSlot: clamp(intNum(a.startedSlot, 0), 0, 2),
          startedPlace: str(a.startedPlace),
          focusCharId: a.focusCharId ? str(a.focusCharId) : null,
          turnCount: Math.max(0, intNum(a.turnCount, 0)),
          minTurns: minT,
          maxTurns: maxT,
          preferredActionRate: clamp01(a.preferredActionRate, def ? def.duration.preferredActionRate : CONFIG.defaultPreferredActionRate),
          actionCategories: activeCats,
          snapshot: snap,
          status: "active",
          lastTurnMode: (a.lastTurnMode === "action" || a.lastTurnMode === "response") ? a.lastTurnMode : null,
          lastActionId: a.lastActionId ? str(a.lastActionId) : null,
          lastDecision: sanitizeDecision(a.lastDecision),
          lastResolvedDecisionId: a.lastResolvedDecisionId ? str(a.lastResolvedDecisionId) : null,
          endReason: null
        };
        if (!active.actionCategories.length && snapActs.length) active.actionCategories = snapActs.slice();
        if (active.turnCount > active.maxTurns) active.turnCount = active.maxTurns;
        // 固定事件/队列在场时不应该同时有互动事件；若旧档/坏档同时存在，以固定剧情优先
        if ((Array.isArray(p.active) && p.active.length) || (Array.isArray(p.queue) && p.queue.length)) {
          p.activeInteraction = null;
        } else {
          p.activeInteraction = active;
          var hasHist = recent.some(function (r) { return r.eventId === active.eventId && r.status === "active"; });
          if (!hasHist) {
            recent.push({
              eventId: active.eventId, category: active.category, place: active.startedPlace, slot: active.startedSlot,
              day: active.startedDay, participants: [], startedTurn: active.startedTurn, endedTurn: null, status: "active", endReason: null
            });
            if (recent.length > CONFIG.maxHistory) recent = recent.slice(recent.length - CONFIG.maxHistory);
          }
        }
      }
    }
    p.interactionState = { recent: recent, lastDraw: st.lastDraw, lastEnded: st.lastEnded, lastTurn: st.lastTurn };
  }

  /* ---------- 硬性准入 / 特征 ---------- */

  function statsOf(s, cid) {
    function rel(key) {
      if (Game.WorldState && Game.WorldState.get) {
        try {
          var res = Game.WorldState.get("relationship[" + cid + "]." + key, { state: s });
          if (res && res.ok) return res.exists ? res.value : 0;
        } catch (e) { /* 回退旧读取 */ }
      }
      var st = (s && s.charStats && s.charStats[cid]) || {};
      return st[key] == null ? 0 : st[key];
    }
    return {
      affection: clamp(finiteNum(rel("affection"), 0), 0, 100),
      trust: clamp(finiteNum(rel("trust"), 0), 0, 100)
    };
  }

  function relMeets(stats, minRel) {
    if (!minRel) return true;
    if (minRel.affection != null && stats.affection < minRel.affection) return false;
    if (minRel.trust != null && stats.trust < minRel.trust) return false;
    return true;
  }

  function focusFor(s, def, presentIds) {
    var allowed = def.eligible.participants.length
      ? presentIds.filter(function (id) { return def.eligible.participants.indexOf(id) >= 0; })
      : presentIds.slice();
    if (!allowed.length) return null;
    var qualified = allowed.filter(function (id) { return relMeets(statsOf(s, id), def.eligible.minRelationship); });
    if (!qualified.length) return null;
    var best = qualified[0], bestScore = -1;
    qualified.forEach(function (id) {
      var st = statsOf(s, id);
      var score = st.affection + st.trust;
      if (score > bestScore) { bestScore = score; best = id; }
    });
    return { cid: best, stats: statsOf(s, best), allowed: allowed, qualified: qualified };
  }

  function sameEventAge(st, eventId, turn) {
    var minAge = null;
    arr(st.recent).forEach(function (e) {
      if (!e || e.eventId !== eventId) return;
      if (e.status === "active") { minAge = 0; return; }
      var endT = e.endedTurn != null ? e.endedTurn : e.startedTurn;
      var age = turn - intNum(endT, turn);
      if (age < 0) age = 0;
      if (minAge == null || age < minAge) minAge = age;
    });
    return minAge;
  }

  function categoryRecentCount(st, category, turn, windowTurns) {
    var count = 0;
    if (!(windowTurns > 0)) return 0;
    arr(st.recent).forEach(function (e) {
      if (!e || e.status !== "ended" || e.category !== category) return;
      var endT = e.endedTurn != null ? e.endedTurn : e.startedTurn;
      var age = turn - intNum(endT, turn);
      if (age >= 0 && age < windowTurns) count += 1;
    });
    return count;
  }

  function contextFeature(s, def, presentIds, focus) {
    var place = str(s.place);
    var slotName = (Game.State && Game.State.slotName) ? Game.State.slotName() : "";
    var placeScore = def.eligible.places.length ? (def.eligible.places.indexOf(place) >= 0 ? 1 : 0.6) : 0.72;
    var slotScore = def.eligible.slots.length ? (def.eligible.slots.indexOf(slotName) >= 0 ? 1 : 0.6) : 0.72;
    var crowdScore = presentIds.length === 1 ? 1 : clamp(1 - 0.12 * (presentIds.length - 1), 0.5, 1);
    return clamp01(0.45 * placeScore + 0.30 * slotScore + 0.25 * crowdScore, 0.5);
  }

  function relationshipFeature(s, def, focus) {
    if (!focus) return 0;
    var st = focus.stats;
    var mr = def.eligible.minRelationship || {};
    var aff = st.affection / 100, trust = st.trust / 100;
    if ((mr.affection || 0) === 0 && (mr.trust || 0) === 0) {
      return clamp01(0.35 + 0.40 * aff + 0.25 * trust, 0.35);
    }
    var minA = (mr.affection || 0) / 100;
    var minT = (mr.trust || 0) / 100;
    var na = clamp((aff - minA) / Math.max(0.15, 1 - minA), 0, 1);
    var nt = clamp((trust - minT) / Math.max(0.15, 1 - minT), 0, 1);
    return clamp01(0.25 + 0.45 * na + 0.30 * nt, 0.25);
  }

  function weightedAvg(values, weights, fallback) {
    var sum = 0, wsum = 0;
    Object.keys(weights || {}).forEach(function (k) {
      var w = finiteNum(weights[k], 0);
      if (w <= 0 || values[k] == null) return;
      sum += clamp01(values[k], 0) * w;
      wsum += w;
    });
    return wsum > 0 ? clamp01(sum / wsum, fallback) : fallback;
  }

  function moodFeature(s, def, focus, turn) {
    if (!focus || !Object.keys(def.moodAffinity).length) return 0.5;
    var profile = { calm: 0.5, playful: 0.5, tender: 0.5, romantic: 0.5, tense: 0.5, distress: 0.5 };
    if (Game.Actions && Game.Actions.decayedSignals && Game.Actions.emotionProfile) {
      try {
        var dec = Game.Actions.decayedSignals(s, focus.cid, turn);
        profile = Game.Actions.emotionProfile(s, focus.cid, dec);
      } catch (e) { /* 保持中性 */ }
    }
    return weightedAvg(profile, def.moodAffinity, 0.5);
  }

  function personalityFeature(s, def, focus) {
    if (!focus) return 0.5;
    var traitScore = 0.5;
    if (Object.keys(def.personalityPref || {}).length && Game.Actions && Game.Actions.traitsFor) {
      traitScore = weightedAvg(Game.Actions.traitsFor(s, focus.cid), def.personalityPref, 0.5);
    }
    var affinityRes = null;
    if (def.characterAffinity && Object.keys(def.characterAffinity).length && Game.CharacterContext && Game.CharacterContext.affinityScore) {
      var ctx = Game.CharacterContext.getContext(s, focus.cid);
      affinityRes = Game.CharacterContext.affinityScore(ctx.profile, def.characterAffinity);
    }
    if (affinityRes && Game.CharacterContext && Game.CharacterContext.blendAffinity) {
      return Game.CharacterContext.blendAffinity("event", traitScore, affinityRes, true);
    }
    return traitScore;
  }

  function playerSignalFeature(s, def, focus, turn) {
    var agg = {};
    if (focus && Game.Actions && Game.Actions.decayedSignals) {
      try { agg = Game.Actions.decayedSignals(s, focus.cid, turn).agg || {}; } catch (e) { agg = {}; }
    }
    var score = 0.5;
    if (Object.keys(def.signalAffinity).length || Object.keys(def.signalAvoid).length) {
      score = 0.42;
      Object.keys(def.signalAffinity).forEach(function (k) {
        if (agg[k] != null) score += 0.5 * def.signalAffinity[k] * clamp01(agg[k], 0);
      });
      Object.keys(def.signalAvoid).forEach(function (k) {
        if (agg[k] != null) score -= 0.7 * def.signalAvoid[k] * clamp01(agg[k], 0);
      });
      var neg = Math.max(agg.rejection || 0, agg.distance || 0, agg.conflict || 0, agg.pause || 0, agg.leave || 0);
      score -= 0.25 * neg;
    } else {
      var pos = Math.max(agg.warmth || 0, agg.initiative || 0, agg.flirtation || 0, agg.dateInterest || 0);
      var neg2 = Math.max(agg.rejection || 0, agg.distance || 0, agg.conflict || 0, agg.pause || 0, agg.leave || 0);
      score = 0.45 + 0.25 * pos - 0.35 * neg2;
    }
    return clamp01(score, 0);
  }

  function scheduleFeature(s, def, focus, presentIds) {
    if (!presentIds.length) return 0;
    if (!focus) return 0;
    return clamp01(0.55 + 0.45 * (focus.allowed.length / presentIds.length), 0);
  }

  function freshnessFeature(st, def, turn) {
    var count = categoryRecentCount(st, def.category, turn, def.cooldown.sameCategoryTurns);
    return clamp01(1 - 0.15 * count, 0.1);
  }

  function repeatPenalty(st, def, turn) {
    var windowT = def.cooldown.sameCategoryTurns;
    if (!(windowT > 0)) return { penalty: 0, recentCategory: 0 };
    var penalty = 0, count = 0;
    arr(st.recent).forEach(function (e) {
      if (!e || e.status !== "ended" || e.category !== def.category) return;
      var endT = e.endedTurn != null ? e.endedTurn : e.startedTurn;
      var age = turn - intNum(endT, turn);
      if (age < 0 || age >= windowT) return;
      count += 1;
      penalty += 18 * (1 - age / windowT);
    });
    return { penalty: clamp(penalty, 0, 55), recentCategory: count };
  }

  function describeStateCond(c) {
    if (!c || typeof c !== "object") return String(c);
    if (Array.isArray(c.all)) return "all(" + c.all.map(describeStateCond).join(" 且 ") + ")";
    if (Array.isArray(c.any)) return "any(" + c.any.map(describeStateCond).join(" 或 ") + ")";
    if (c.not) return "not(" + describeStateCond(c.not) + ")";
    var val = c.value === undefined ? "" : " " + JSON.stringify(c.value);
    return String(c.path || "") + " " + String(c.op || "") + val;
  }

  function addStateConditionReasons(s, def, focus, reasons) {
    var sc = def.stateConditions;
    if (!sc) return;
    if (!Game.WorldState || !Game.WorldState.evaluateCondition) {
      reasons.push("世界状态模块未加载，无法判断状态条件");
      return;
    }
    var ctx = { state: s, characterId: focus ? focus.cid : null, focusCharId: focus ? focus.cid : null };
    (sc.require || []).forEach(function (cond) {
      var r = Game.WorldState.evaluateCondition(cond, ctx);
      if (!r.ok) reasons.push("状态条件出错：" + ((r.error && r.error.message) || (r.errors && r.errors[0]) || "未知错误"));
      else if (!r.value) reasons.push("状态条件不满足：" + describeStateCond(cond));
    });
    (sc.exclude || []).forEach(function (cond) {
      var r = Game.WorldState.evaluateCondition(cond, ctx);
      if (!r.ok) reasons.push("状态条件出错：" + ((r.error && r.error.message) || (r.errors && r.errors[0]) || "未知错误"));
      else if (r.value) reasons.push("命中排除状态条件：" + describeStateCond(cond));
    });
  }

  /* 评估全部事件；trace 含所有事件的准入/评分/重复惩罚/最终权重。 */
  function evaluate(s, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var st = ensureState(s);
    var presentIds = Array.isArray(opts.presentIds) ? opts.presentIds.slice()
      : ((Game.State && Game.State.presentIds) ? Game.State.presentIds(s) : []);
    var turn = Math.max(0, intNum(opts.turn != null ? opts.turn : ((s.actionState && s.actionState.turn) || 0), 0));
    var lib = library();
    var trace = [];
    var eligible = [];

    lib.forEach(function (def) {
      var reasons = [];
      if (!def.enabled) reasons.push("事件已停用");
      if (def.eligible.places.length && def.eligible.places.indexOf(str(s.place)) < 0) reasons.push("地点不匹配");
      var slotName = (Game.State && Game.State.slotName) ? Game.State.slotName() : "";
      if (def.eligible.slots.length && def.eligible.slots.indexOf(slotName) < 0) reasons.push("时段不匹配");
      if (def.eligible.requiresPresent && !presentIds.length) reasons.push("当前没有在场角色");
      var focus = focusFor(s, def, presentIds);
      if (def.eligible.requiresPresent && !focus) reasons.push("没有满足条件的在场参与者");
      arr(def.eligible.requiredFlags).forEach(function (f) { if (!s.flags || !s.flags[f]) reasons.push("缺少标记：" + f); });
      arr(def.eligible.forbiddenFlags).forEach(function (f) { if (s.flags && s.flags[f]) reasons.push("存在禁止标记：" + f); });
      addStateConditionReasons(s, def, focus, reasons);
      if (!opts.auxiliaryStory) {
        if (s.activeInteraction && s.activeInteraction.status === "active" && !opts.ignoreActive) reasons.push("当前已有互动事件，暂不抽取");
        if (s.active && s.active.length) reasons.push("当前有固定剧情事件，暂不抽取互动事件");
        if (s.queue && s.queue.length) reasons.push("本时段还排着固定剧情事件，暂不抽取互动事件");
      } else {
        var auxAuth = isObj(opts.storyAuth) ? opts.storyAuth : {};
        if (Array.isArray(auxAuth.eventIds) && auxAuth.eventIds.length && auxAuth.eventIds.indexOf(def.id) < 0) reasons.push("不在剧情辅助事件白名单内");
        if (Array.isArray(auxAuth.categories) && auxAuth.categories.length && auxAuth.categories.indexOf(def.category) < 0) reasons.push("不在剧情辅助事件允许的类别内");
        if (auxAuth.allowRepeat === false) {
          var auxAnchor = isObj(opts.storyAnchor) ? opts.storyAnchor : {};
          var repeatedAux = arr(st.recent).some(function (e) {
            return e && e.source === "story_auxiliary" && e.eventId === def.id &&
              e.nodeId === auxAnchor.nodeId && Number(e.visitSeq) === Number(auxAnchor.visitSeq) &&
              (!auxAnchor.packId || str(e.packId) === str(auxAnchor.packId));
          });
          if (repeatedAux) reasons.push("本节点已抽中过该辅助事件（allowRepeat=false）");
        }
      }
      var age = sameEventAge(st, def.id, turn);
      if (age != null && age < def.cooldown.sameEventTurns) reasons.push("近期刚出现过（冷却 " + def.cooldown.sameEventTurns + " 轮）");

      var features = {
        contextFit: contextFeature(s, def, presentIds, focus),
        relationshipFit: relationshipFeature(s, def, focus),
        moodFit: moodFeature(s, def, focus, turn),
        playerSignal: playerSignalFeature(s, def, focus, turn),
        personalityFit: personalityFeature(s, def, focus),
        scheduleFit: scheduleFeature(s, def, focus, presentIds),
        freshness: freshnessFeature(st, def, turn)
      };
      var stateFitDetails = null;
      if (def.scoreFields && def.scoreFields.length) {
        if (Game.WorldState && Game.WorldState.computeScoreFields) {
          var sf = Game.WorldState.computeScoreFields(def.scoreFields, {
            state: s, kind: "event", characterId: focus ? focus.cid : null, focusCharId: focus ? focus.cid : null
          });
          if (!sf.ok) {
            sf.errors.forEach(function (msg) { reasons.push("评分参考字段：" + msg); });
            features.stateFit = 0;
          } else {
            features.stateFit = clamp01(sf.score, 0);
            stateFitDetails = sf.details;
          }
        } else {
          reasons.push("世界状态模块未加载，无法计算评分参考字段");
          features.stateFit = 0;
        }
      }
      var focusProfile = null, focusAffinity = null;
      if (focus && Game.CharacterContext && def.characterAffinity && Object.keys(def.characterAffinity).length) {
        try {
          var ctx = Game.CharacterContext.getContext(s, focus.cid);
          focusProfile = ctx.profile;
          var af = Game.CharacterContext.affinityScore(ctx.profile, def.characterAffinity);
          if (af) focusAffinity = { score: af.score, declared: af.declared };
        } catch (e) { /* 画像读取失败不影响主流程 */ }
      }
      var sc = PE.computeScore(def.scoring, features);
      var rp = repeatPenalty(st, def, turn);
      var finalScore = Math.max(0, sc.score - rp.penalty);
      var weight = Math.max(0.01, finalScore); // 合格项目始终是正权重，不因低分被禁用
      var ok = reasons.length === 0;
      var row = {
        id: def.id, title: def.title, category: def.category,
        ok: ok, reasons: reasons,
        features: sc.features,
        weights: def.scoring.weights,
        baseScore: sc.score,
        base: def.scoring.base,
        repeatPenalty: rp.penalty,
        finalScore: finalScore,
        weight: weight,
        focusCharId: focus ? focus.cid : null,
        participantIds: focus ? focus.allowed.slice() : [],
        focusProfile: focusProfile,
        focusAffinity: focusAffinity,
        stateFitDetails: stateFitDetails,
        packId: def.packId || null,
        selected: false
      };
      trace.push(row);
      if (ok) eligible.push(row);
    });

    var top = PE.topN(eligible, CONFIG.maxCandidates);
    return {
      turn: turn,
      presentIds: presentIds,
      trace: trace,
      candidates: top,
      eligibleCount: eligible.length
    };
  }

  /* ---------- 生命周期 ---------- */

  function activeRecord(s, eventId) {
    var st = ensureState(s);
    for (var i = st.recent.length - 1; i >= 0; i--) {
      var e = st.recent[i];
      if (e && e.eventId === eventId && e.status === "active") return e;
    }
    return null;
  }

  function end(s, reason) {
    if (!s || !s.activeInteraction) return null;
    var active = s.activeInteraction;
    var st = ensureState(s);
    var turn = Math.max(0, intNum((s.actionState && s.actionState.turn) || 0, 0));
    var summary = {
      eventId: active.eventId,
      title: (active.snapshot && active.snapshot.title) || (byId(active.eventId) || {}).title || active.eventId,
      category: active.category,
      startedTurn: active.startedTurn,
      endedTurn: turn,
      turnCount: active.turnCount,
      reason: reason || "natural"
    };
    for (var i = st.recent.length - 1; i >= 0; i--) {
      var e = st.recent[i];
      if (e && e.eventId === active.eventId && e.status === "active") {
        e.status = "ended";
        e.endedTurn = turn;
        e.endReason = summary.reason;
        break;
      }
    }
    st.lastEnded = summary;
    s.activeInteraction = null;
    return summary;
  }

  function compactDecisionForSave(dec) {
    if (!dec) return null;
    return sanitizeDecision({
      decisionId: dec.decisionId, eventId: dec.eventId, eventTitle: dec.eventTitle,
      turn: dec.turn, sceneTurn: dec.sceneTurn, interactionTurnCount: dec.interactionTurnCount,
      mode: dec.mode, actionCharId: dec.actionCharId,
      actionId: dec.action ? dec.action.id : null,
      rate: dec.rate, modeRoll: dec.modeRoll, fallbackReason: dec.fallbackReason,
      actionSelection: dec.actionSelection
    });
  }

  function drawForScene(s, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    if (Game.StoryDirector && typeof Game.StoryDirector.inspect === "function") {
      var storyInsp = Game.StoryDirector.inspect(s);
      if (storyInsp && storyInsp.storyActive) {
        return { ok: false, event: null, reason: "story_active", code: "STORY_ACTIVE", evaluation: null };
      }
      if (storyInsp && storyInsp.fixedSuspended) {
        return { ok: false, event: null, reason: "fixed_event_suspended", code: "FIXED_EVENT_SUSPENDED", evaluation: null };
      }
    }
    var st = ensureState(s);
    var turn = Math.max(0, intNum(opts.turn != null ? opts.turn : ((s.actionState && s.actionState.turn) || 0), 0));
    if (s.activeInteraction && s.activeInteraction.status === "active") {
      return { ok: false, event: null, reason: "active", evaluation: null };
    }
    if ((s.active && s.active.length) || (s.queue && s.queue.length)) {
      return { ok: false, event: null, reason: "fixed_event", evaluation: null };
    }
    var ev = evaluate(s, { turn: turn, presentIds: opts.presentIds });
    if (!ev.candidates.length) {
      st.lastDraw = { turn: turn, day: s.day, slot: s.slotIndex, place: s.place, reason: "no_candidate", selectedEventId: null, triggerRoll: null, triggerRate: null, trace: compactTraceRows(ev.trace) };
      return { ok: false, event: null, reason: "no_candidate", evaluation: ev };
    }

    var triggerKey = ["interaction-trigger", s.seed, s.day, s.slotIndex, s.place, (s.scene ? s.scene.startSeq : 0)].join("|");
    var triggerRate = opts.triggerRate != null ? clamp01(opts.triggerRate, CONFIG.triggerRate) : CONFIG.triggerRate;
    var triggerRoll = 0;
    if (!opts.forceTrigger) {
      triggerRoll = opts.triggerRoll != null ? clamp01(opts.triggerRoll, 0) : PE.roll(triggerKey, opts.rand);
      if (triggerRoll > triggerRate) {
        st.lastDraw = { turn: turn, day: s.day, slot: s.slotIndex, place: s.place, reason: "trigger_skip", selectedEventId: null, triggerRoll: triggerRoll, triggerRate: triggerRate, trace: compactTraceRows(ev.trace), candidates: compactTraceRows(ev.candidates) };
        return { ok: false, event: null, reason: "trigger_skip", triggerRoll: triggerRoll, triggerRate: triggerRate, evaluation: ev };
      }
    }

    var pickKey = ["interaction-pick", s.seed, s.day, s.slotIndex, s.place, turn, (s.scene ? s.scene.startSeq : 0)].join("|");
    var pickRand = PE.seededRand(pickKey);
    if (opts.pickRoll != null) pickRand = function () { return clamp01(opts.pickRoll, 0); };
    else if (opts.actionRand) pickRand = opts.actionRand; // 测试可注入
    var pick = PE.pickWeighted(ev.candidates, pickRand);
    if (!pick) {
      st.lastDraw = { turn: turn, day: s.day, slot: s.slotIndex, place: s.place, reason: "no_candidate", selectedEventId: null, triggerRoll: triggerRoll, triggerRate: triggerRate, trace: compactTraceRows(ev.trace) };
      return { ok: false, event: null, reason: "no_candidate", evaluation: ev };
    }
    var row = pick.item;
    var def = byId(row.id);
    if (!def) {
      st.lastDraw = { turn: turn, day: s.day, slot: s.slotIndex, place: s.place, reason: "no_candidate", selectedEventId: null, trace: compactTraceRows(ev.trace) };
      return { ok: false, event: null, reason: "no_candidate", evaluation: ev };
    }
    ev.candidates.forEach(function (r) { r.selected = (r.id === def.id); });
    ev.trace.forEach(function (r) { if (r.id === def.id) r.selected = true; });

    var active = {
      eventId: def.id,
      category: def.category,
      startedTurn: turn,
      startedAbs: (Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0,
      startedDay: s.day,
      startedSlot: s.slotIndex,
      startedPlace: s.place,
      focusCharId: row.focusCharId || null,
      turnCount: 0,
      minTurns: def.duration.minTurns,
      maxTurns: def.duration.maxTurns,
      preferredActionRate: def.duration.preferredActionRate,
      actionCategories: def.actionCategories.slice(),
      snapshot: snapshotFromDef(def),
      status: "active",
      lastTurnMode: null,
      lastActionId: null,
      lastDecision: null,
      lastResolvedDecisionId: null,
      endReason: null
    };
    s.activeInteraction = active;
    st.recent.push({
      eventId: def.id,
      category: def.category,
      place: str(s.place),
      slot: intNum(s.slotIndex, 0),
      day: intNum(s.day, 1),
      participants: (row.participantIds || []).slice(),
      startedTurn: turn,
      endedTurn: null,
      status: "active",
      endReason: null
    });
    if (st.recent.length > CONFIG.maxHistory) st.recent = st.recent.slice(st.recent.length - CONFIG.maxHistory);

    var snapshot = {
      turn: turn, day: s.day, slot: s.slotIndex, place: s.place,
      reason: "selected",
      selectedEventId: def.id,
      selectedTitle: def.title,
      triggerRoll: triggerRoll, triggerRate: triggerRate,
      pickRoll: pick.roll, totalWeight: pick.totalWeight,
      candidates: compactTraceRows(ev.candidates),
      trace: compactTraceRows(ev.trace)
    };
    st.lastDraw = snapshot;
    return { ok: true, event: def, active: active, draw: snapshot, evaluation: ev };
  }

  /* ---------- 阶段 C：专属剧情节点授权的辅助事件（只读抽取，不改 state / recent / activeInteraction） ----------
   * 仅从节点 auxiliary 授权的 eventIds / categories 中按现有 evaluate 硬性准入、评分、重复惩罚、候选窗口、
   * 加权随机抽一个；返回不可变快照。真正提交（写 run.performance.auxiliary / interactionState.recent）
   * 只发生在 PerformanceRunner 批次成功之后。 */
  function drawAuxiliaryForStory(s, auth, anchor, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var run = s && s.story && isObj(s.story.active) ? s.story.active : null;
    if (!run || run.status !== "running") return { ok: false, code: "STORY_INACTIVE", reason: "当前没有进行中的专属剧情" };
    if (!isObj(auth) || auth.allow !== true) return { ok: false, code: "NOT_AUTHORIZED", reason: "当前剧情节点未授权辅助事件" };
    anchor = isObj(anchor) ? anchor : {};
    if (!anchor.nodeId) anchor.nodeId = run.nodeId;
    if (anchor.visitSeq == null) anchor.visitSeq = run.visitSeq;
    if ((anchor.runId && anchor.runId !== run.runId) ||
        anchor.nodeId !== run.nodeId || Number(anchor.visitSeq) !== Number(run.visitSeq)) {
      return { ok: false, code: "ANCHOR_MISMATCH", reason: "辅助事件锚点与当前剧情节点不一致" };
    }
    var perf = isObj(run.performance) ? run.performance : {};
    var curTurnCount = anchor.turnCount != null ? Math.max(0, intNum(anchor.turnCount, 0)) : Math.max(0, intNum(perf.turnCount, 0));
    var nextTurnCount = curTurnCount + 1;
    var recent = (s.interactionState && Array.isArray(s.interactionState.recent)) ? s.interactionState.recent : [];
    var maxPerNode = auth.maxPerNode == null ? 1 : Math.max(0, intNum(auth.maxPerNode, 1));
    var maxPerTurn = auth.maxPerTurn == null ? 1 : Math.max(0, intNum(auth.maxPerTurn, 1));
    var nodeUsed = 0, turnUsed = 0;
    recent.forEach(function (e) {
      if (!e || e.source !== "story_auxiliary") return;
      if (e.nodeId !== run.nodeId || Number(e.visitSeq) !== Number(run.visitSeq)) return;
      if (str(e.packId) !== str(run.packId)) return;
      nodeUsed += 1;
      if (Number(e.turnCount) === nextTurnCount) turnUsed += 1;
    });
    if (nodeUsed >= maxPerNode) return { ok: false, code: "LIMIT_REACHED", reason: "本节点辅助事件次数已达上限", used: nodeUsed, max: maxPerNode };
    if (turnUsed >= maxPerTurn) return { ok: false, code: "LIMIT_REACHED", reason: "本回合辅助事件次数已达上限", used: turnUsed, max: maxPerTurn };

    // 在克隆状态上评估，确保抽取过程绝不修改真实 state（含 ensureState 补默认值）
    var temp;
    try { temp = JSON.parse(JSON.stringify(s)); } catch (e) { temp = s; }
    var ev = evaluate(temp, {
      turn: Math.max(0, intNum((temp.actionState && temp.actionState.turn) || 0, 0)),
      auxiliaryStory: true,
      storyAuth: auth,
      storyAnchor: { runId: run.runId, packId: run.packId, nodeId: run.nodeId, visitSeq: run.visitSeq, turnCount: curTurnCount }
    });
    if (!ev.candidates.length) {
      return { ok: false, code: "NO_CANDIDATE", reason: "没有满足硬性准入的辅助事件候选", evaluation: ev };
    }
    var pickKey = ["story-auxiliary-pick", s.seed == null ? "" : s.seed, run.runId, run.nodeId, run.visitSeq, nextTurnCount].join("|");
    var pickRand = PE.seededRand(pickKey);
    if (opts.pickRoll != null) pickRand = function () { return clamp01(opts.pickRoll, 0); };
    else if (typeof opts.rand === "function") pickRand = opts.rand;
    var pick = PE.pickWeighted(ev.candidates, pickRand);
    if (!pick || !pick.item) return { ok: false, code: "NO_CANDIDATE", reason: "没有满足硬性准入的辅助事件候选", evaluation: ev };
    var row = pick.item;
    var def = byId(row.id);
    if (!def) return { ok: false, code: "NO_CANDIDATE", reason: "没有满足硬性准入的辅助事件候选", evaluation: ev };
    ev.candidates.forEach(function (r) { r.selected = (r.id === def.id); });
    ev.trace.forEach(function (r) { if (r.id === def.id) r.selected = true; });
    return {
      ok: true,
      eventId: def.id,
      packId: def.packId || null,
      category: def.category,
      snapshot: snapshotFromDef(def),
      anchor: { runId: run.runId, packId: run.packId, nodeId: run.nodeId, visitSeq: run.visitSeq, turnCount: curTurnCount, performanceTurnCount: nextTurnCount },
      pickRoll: pick.roll,
      totalWeight: pick.totalWeight,
      pickKey: pickKey,
      candidates: compactTraceRows(ev.candidates),
      evaluation: ev
    };
  }

  function signalStrength(agg, types) {
    var max = 0;
    types.forEach(function (t) { max = Math.max(max, clamp01(agg && agg[t], 0)); });
    return max;
  }

  function beginTurn(s, opts) {
    opts = opts || {};
    var st = ensureState(s);
    var turn = Math.max(0, intNum(opts.turn != null ? opts.turn : ((s.actionState && s.actionState.turn) || 0), 0));
    var sceneTurn = Math.max(0, intNum(opts.sceneTurn, (s.scene && s.scene.turns) || 0));
    var active = s.activeInteraction;
    var empty = {
      hasInteraction: false, active: null, eventId: null, eventTitle: "",
      mode: "response", action: null, actionCharId: null,
      turn: turn, sceneTurn: sceneTurn, interactionTurnCount: 0,
      decisionId: null, rate: 0, modeRoll: 0, fallbackReason: null, actionSelection: null,
      ended: false, endReason: null
    };
    if (!active) return empty;
    var def = defForActive(active);
    if (!def) {
      end(s, "scene_changed");
      return empty;
    }

    active.turnCount = Math.max(0, intNum(active.turnCount, 0)) + 1;
    var inputSignals = arr(opts.playerSignals);
    var leaveStrength = 0, pauseStrength = 0;
    inputSignals.forEach(function (g) {
      if (!g) return;
      if (g.type === "leave") leaveStrength = Math.max(leaveStrength, clamp01(g.strength, 0));
      if (g.type === "pause") pauseStrength = Math.max(pauseStrength, clamp01(g.strength, 0));
    });
    if (def.endConditions.endOnPlayerLeave && leaveStrength >= 0.6) {
      var endedLeave = end(s, "player_leave");
      var r1 = Object.assign({}, empty, { ended: true, endReason: "player_leave", previousEventId: def.id, endedSummary: endedLeave, turn: turn, sceneTurn: sceneTurn });
      st.lastTurn = { eventId: def.id, eventTitle: def.title, turn: turn, sceneTurn: sceneTurn, interactionTurnCount: active.turnCount, mode: "response", actionCharId: null, actionId: null, rate: 0, modeRoll: 0, fallbackReason: "player_leave", ended: true, endReason: "player_leave" };
      return r1;
    }
    if (def.endConditions.endOnPlayerLeave && pauseStrength >= 0.6) {
      var endedPause = end(s, "player_pause");
      var r2 = Object.assign({}, empty, { ended: true, endReason: "player_pause", previousEventId: def.id, endedSummary: endedPause, turn: turn, sceneTurn: sceneTurn });
      st.lastTurn = { eventId: def.id, eventTitle: def.title, turn: turn, sceneTurn: sceneTurn, interactionTurnCount: active.turnCount, mode: "response", actionCharId: null, actionId: null, rate: 0, modeRoll: 0, fallbackReason: "player_pause", ended: true, endReason: "player_pause" };
      return r2;
    }

    var actionCharId = opts.actionCharId || null;
    var agg = {};
    if (actionCharId && Game.Actions && Game.Actions.decayedSignals) {
      try { agg = Game.Actions.decayedSignals(s, actionCharId, turn).agg || {}; } catch (e) { agg = {}; }
    }
    inputSignals.forEach(function (g) { if (g && g.type) agg[g.type] = Math.max(agg[g.type] || 0, clamp01(g.strength, 0)); });
    var neg = Math.max(clamp01(agg.rejection, 0), clamp01(agg.distance, 0), clamp01(agg.conflict, 0), clamp01(agg.pause, 0), clamp01(agg.leave, 0));
    var pos = Math.max(clamp01(agg.warmth, 0), clamp01(agg.flirtation, 0), clamp01(agg.initiative, 0), clamp01(agg.dateInterest, 0));

    var rate = clamp01(active.preferredActionRate, CONFIG.defaultPreferredActionRate);
    if (active.lastTurnMode === "action") rate *= 0.55;         // 连续动作概率降低
    if (active.turnCount <= 1) rate *= 0.8;                     // 刚开场更常先接话
    if (neg >= 0.35) rate = 0;                                  // 明确拒绝/回避/冲突时只接话
    else if (pos >= 0.5) rate = Math.min(CONFIG.maxActionRate, rate + 0.05);
    rate = clamp(rate, 0, CONFIG.maxActionRate);

    var decisionId = def.id + "|" + active.startedTurn + "|" + active.turnCount + "|" + turn;
    var modeKey = ["turn-mode", s.seed, s.day, s.slotIndex, s.place, def.id, active.startedTurn, active.turnCount, turn].join("|");
    var modeRoll = opts.modeRoll != null ? clamp01(opts.modeRoll, 0) : PE.roll(modeKey, opts.rand);
    var mode = (rate > 0 && modeRoll < rate) ? "action" : "response";
    var fallbackReason = null;
    var action = null, actionSelection = null;

    if (mode === "action") {
      if (!actionCharId || !Game.Actions || !Game.Actions.selectForTurn) {
        mode = "response"; fallbackReason = "no_action_actor";
      } else {
        var sel = Game.Actions.selectForTurn(s, actionCharId, {
          turn: turn, sceneTurn: sceneTurn, interaction: active, event: def,
          rand: opts.actionRand, roll: opts.actionPickRoll
        });
        if (!sel || !sel.ok) {
          mode = "response"; fallbackReason = (sel && sel.reason) || "no_action";
          actionSelection = sel ? { key: sel.key || "", roll: sel.roll != null ? sel.roll : 0, totalWeight: sel.totalWeight || 0, candidates: sel.candidates || [], trace: sel.trace || [] } : null;
        } else {
          action = sel.action;
          actionSelection = sel.selection || { key: sel.key, roll: sel.roll, totalWeight: sel.totalWeight, candidates: sel.candidates || [], trace: sel.trace || [] };
        }
      }
    }

    var decision = {
      decisionId: decisionId,
      eventId: def.id,
      eventTitle: def.title,
      turn: turn,
      sceneTurn: sceneTurn,
      interactionTurnCount: active.turnCount,
      mode: mode,
      actionCharId: mode === "action" ? actionCharId : null,
      action: action,
      rate: rate,
      modeRoll: modeRoll,
      fallbackReason: fallbackReason,
      actionSelection: actionSelection
    };
    active.lastTurnMode = mode;
    active.lastActionId = action ? action.id : null;
    active.lastDecision = compactDecisionForSave(decision);
    st.lastTurn = Object.assign({}, active.lastDecision, { ended: false, endReason: null });
    decision.hasInteraction = true;
    decision.active = active;
    decision.ended = false;
    decision.endReason = null;
    return decision;
  }

  function afterTurn(s, decision, opts) {
    opts = opts || {};
    if (!decision || !decision.hasInteraction || !decision.decisionId) return null;
    var active = s.activeInteraction;
    if (!active || active.eventId !== decision.eventId) return null;
    if (active.lastResolvedDecisionId === decision.decisionId) return null;
    if (decision.interactionTurnCount != null && active.turnCount !== decision.interactionTurnCount) return null;
    active.lastResolvedDecisionId = decision.decisionId;
    var def = defForActive(active);
    if (!def) { return end(s, "scene_changed"); }
    var turn = Math.max(0, intNum(opts.turn != null ? opts.turn : ((s.actionState && s.actionState.turn) || 0), 0));
    if (active.turnCount >= active.maxTurns && def.endConditions.endAtMaxTurns !== false) {
      return end(s, "max_turns");
    }
    if (active.turnCount >= active.minTurns && def.endConditions.allowNaturalEnd !== false) {
      var key = ["natural-end", s.seed, def.id, active.startedTurn, active.turnCount, turn].join("|");
      var roll = opts.naturalRoll != null ? clamp01(opts.naturalRoll, 0) : PE.seededRand(key)();
      var chance = clamp01(def.endConditions.naturalEndChance != null ? def.endConditions.naturalEndChance : CONFIG.naturalEndChance, 0);
      if (roll < chance) return end(s, "natural");
    }
    return null;
  }

  function promptInfo(s, active) {
    active = active || (s && s.activeInteraction);
    if (!active || !active.eventId) return null;
    var def = defForActive(active);
    if (!def) return null;
    return {
      eventId: def.id,
      title: def.title,
      category: def.category,
      background: def.background,
      theme: (def.theme || []).slice(),
      potentialDirections: (def.potentialDirections || []).slice(),
      narrativeIntent: def.narrativeIntent || "",
      narrativeGuidance: def.narrativeGuidance || "",
      actionCategories: (active.actionCategories || def.actionCategories || []).slice(),
      turnCount: Math.max(0, intNum(active.turnCount, 0)),
      minTurns: Math.max(1, intNum(active.minTurns, 1)),
      maxTurns: Math.max(1, intNum(active.maxTurns, CONFIG.defaultMaxTurns))
    };
  }

  function debugSnapshot(s, opts) {
    opts = opts || {};
    var st = ensureState(s || {});
    var active = s && s.activeInteraction ? s.activeInteraction : null;
    var ev = evaluate(s || {}, { turn: (s && s.actionState && s.actionState.turn) || 0, presentIds: opts.presentIds });
    var disabled = (Game.ContentPacks && Game.ContentPacks.disabledLibrary) ? Game.ContentPacks.disabledLibrary("interaction-events") : [];
    return {
      active: active,
      activeSnapshot: active && active.snapshot ? active.snapshot : null,
      promptInfo: promptInfo(s || {}, active),
      state: st,
      evaluation: ev,
      disabledLibrary: disabled,
      lastDraw: st.lastDraw,
      lastEnded: st.lastEnded,
      lastTurn: st.lastTurn
    };
  }

  return {
    FEATURES: FEATURES,
    CONFIG: CONFIG,
    validateLibrary: validateLibrary,
    library: library,
    byId: byId,
    defaultState: defaultState,
    ensureState: ensureState,
    normalizeState: normalizeState,
    end: end,
    evaluate: evaluate,
    drawForScene: drawForScene,
    drawAuxiliaryForStory: drawAuxiliaryForStory,
    beginTurn: beginTurn,
    afterTurn: afterTurn,
    promptInfo: promptInfo,
    debugSnapshot: debugSnapshot
  };
})();
