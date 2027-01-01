/* 动作池（Action Pool）
 *
 * 设计边界（2026-12-31 双池改造）：
 *   - 只在大世界「互动事件的动作轮」由 JS 调用；接话轮、自由场、固定剧情、微信都不调用动作池；
 *   - JS 负责硬性准入、按具体 NPC 评分、重复惩罚、高分窗口（默认前 5）+ 加权随机抽取一个动作；
 *   - 模型不选择动作 id、不决定事件/数值/见证人/存档状态；回复末尾只允许上报保守的玩家信号；
 *   - 动作是行为意图，不直接改好感、信任、flag、witnesses、事件状态或时间；
 *   - 动作历史按 NPC 隔离，刷新/重试/重新生成复用同一轮已选动作，不重复入账。
 */
window.Game = window.Game || {};

Game.Actions = (function () {
  "use strict";

  var PE = window.Game && Game.PoolEngine;

  var DIMS = ["relationship", "context", "personality", "emotion", "playerSignal", "freshness"];
  var SIGNAL_TYPES = [
    "warmth", "flirtation", "initiative", "rejection", "distance",
    "vulnerability", "jealousy", "comfortSeeking", "conflict", "dateInterest",
    "pause", "leave"
  ];
  var SIGNAL_SET = {};
  SIGNAL_TYPES.forEach(function (t) { SIGNAL_SET[t] = true; });
  var CATEGORIES = ["daily", "emotion", "relationship", "intimacy"];
  var STATUSES = ["initiated", "pending_response", "accepted", "rejected", "cancelled"];
  var TRAITS = ["outgoing", "playful", "warm", "assertive", "expressive", "cautious"];

  var RULES = Game.ContentRules || {};
  var CONFIG = {
    maxCandidates: 5,            // 高分候选窗口（不是固定取前三）
    defaultBase: 20,             // 动作评分基础分；score = base + 100 × Σ(特征×权重)
    maxRecent: 40,
    maxSignalsPerChar: 8,
    signalTtlTurns: 5,
    signalDecay: 0.6,
    rejectionWindowTurns: 2,
    rejectionSuppressThreshold: 0.35,
    pendingAcceptThreshold: 0.55,
    pendingRejectThreshold: 0.4,
    actionIntentMaxLen: 160,
    repeatPenaltyDefault: 0.24,
    repeatPenaltyCap: 0.85,
    categoryRepeatPenalty: 0.035,
    categoryRepeatCap: 0.12
  };
  if (RULES.ACTION_SCORING) Object.keys(RULES.ACTION_SCORING).forEach(function (k) { CONFIG[k] = RULES.ACTION_SCORING[k]; });
  var ACTION_DIMS_RULE = RULES.ACTION_DIMS || DIMS;
  var CATEGORIES_RULE = RULES.CATEGORIES || CATEGORIES;
  var SIGNAL_TYPES_RULE = RULES.SIGNAL_TYPES || SIGNAL_TYPES;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function max(a, b) { return Math.max(a, b); }
  function finiteNum(v, fallback) {
    var n = Number(v);
    return (typeof v !== "boolean" && v !== "" && v != null && isFinite(n)) ? n : fallback;
  }
  function clamp01(v, fallback) {
    var n = finiteNum(v, fallback);
    if (!isFinite(n)) n = 0.5;
    return clamp(n, 0, 1);
  }
  function intNum(v, fallback) {
    var n = finiteNum(v, fallback);
    return isFinite(n) ? Math.floor(n) : fallback;
  }
  function str(v) { return typeof v === "string" ? v : (v == null ? "" : String(v)); }
  function arr(v) { return Array.isArray(v) ? v : []; }

  function defaultWeights() {
    var o = {}, n = DIMS.length;
    var w = RULES.ACTION_DEFAULT_WEIGHTS;
    if (w) {
      DIMS.forEach(function (d) { o[d] = (typeof w[d] === "number" && isFinite(w[d]) && w[d] > 0) ? w[d] : 0; });
      var sum = 0;
      DIMS.forEach(function (d) { sum += o[d]; });
      if (sum > 0) { DIMS.forEach(function (d) { o[d] = o[d] / sum; }); return o; }
    }
    DIMS.forEach(function (d) { o[d] = 1 / n; });
    return o;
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

  function cleanWeightMap(raw) {
    var out = {};
    if (!raw || typeof raw !== "object") return out;
    Object.keys(raw).forEach(function (k) {
      var n = finiteNum(raw[k], NaN);
      if (isFinite(n) && n > 0) out[k] = clamp(n, 0, 1);
    });
    return out;
  }

  function cleanContext(raw) {
    raw = (raw && typeof raw === "object") ? raw : {};
    var out = { base: clamp01(raw.base, 0.5), places: {}, slots: {}, alone: clamp(finiteNum(raw.alone, 0), -0.5, 0.5), crowd: clamp(finiteNum(raw.crowd, 0), -0.5, 0.5) };
    if (raw.places && typeof raw.places === "object") {
      Object.keys(raw.places).forEach(function (k) {
        var n = finiteNum(raw.places[k], NaN);
        if (isFinite(n)) out.places[k] = clamp(n, 0, 1);
      });
    }
    if (raw.slots && typeof raw.slots === "object") {
      Object.keys(raw.slots).forEach(function (k) {
        var n = finiteNum(raw.slots[k], NaN);
        if (isFinite(n)) out.slots[k] = clamp(n, 0, 1);
      });
    }
    return out;
  }

  function normalizeStateConditions(raw, issues, id) {
    if (raw == null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      issues.push("动作 " + id + " 的 stateConditions 不是对象，已忽略");
      return null;
    }
    var out = {};
    ["require", "exclude"].forEach(function (k) {
      if (raw[k] == null) return;
      if (!Array.isArray(raw[k])) { issues.push("动作 " + id + " 的 stateConditions." + k + " 不是数组，已忽略"); return; }
      if (raw[k].length) out[k] = raw[k].map(function (c) { return JSON.parse(JSON.stringify(c)); });
    });
    return (out.require || out.exclude) ? out : null;
  }

  function normalizeScoreFields(raw, issues, id) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) { issues.push("动作 " + id + " 的 scoreFields 不是数组，已忽略"); return []; }
    var out = [];
    raw.forEach(function (sf) {
      if (!sf || typeof sf !== "object" || Array.isArray(sf) || typeof sf.path !== "string" || !sf.path.trim()) {
        issues.push("动作 " + id + " 的 scoreFields 含非法项，已忽略");
        return;
      }
      var w = finiteNum(sf.weight, NaN);
      if (!isFinite(w) || w <= 0) { issues.push("动作 " + id + " 的 scoreFields.weight 非法，已忽略：" + sf.path); return; }
      var item = { path: sf.path.trim(), weight: w };
      if (sf.match !== undefined) item.match = sf.match;
      if (sf.min != null && isFinite(Number(sf.min))) item.min = Number(sf.min);
      if (sf.max != null && isFinite(Number(sf.max))) item.max = Number(sf.max);
      out.push(item);
    });
    return out;
  }

  function normalizeDef(raw, issues, seen) {
    if (!raw || typeof raw !== "object") {
      issues.push("动作定义不是对象，已跳过");
      return null;
    }
    var id = str(raw.id).trim();
    if (!id) { issues.push("动作缺少 id，已跳过"); return null; }
    if (seen[id]) { issues.push("动作 id 重复，已跳过后一个：" + id); return null; }
    seen[id] = true;

    var stateConditions = normalizeStateConditions(raw.stateConditions, issues, id);
    var scoreFields = normalizeScoreFields(raw.scoreFields, issues, id);
    var rawWeights = (raw.considerations && typeof raw.considerations === "object") ? raw.considerations : null;
    var weights = {}, sum = 0, badWeight = false;
    if (scoreFields.length) {
      if (rawWeights) {
        DIMS.concat(["stateFit"]).forEach(function (d) {
          var v;
          if (d === "stateFit") v = rawWeights.stateFit != null ? finiteNum(rawWeights.stateFit, NaN) : 0.15;
          else v = finiteNum(rawWeights[d], NaN);
          if (!isFinite(v) || v < 0) { badWeight = true; v = 0; }
          weights[d] = v;
          sum += v;
        });
        if (!isFinite(sum) || sum <= 0) {
          badWeight = true;
          weights = defaultWeights();
          weights.stateFit = 0.15;
          sum = 0;
          Object.keys(weights).forEach(function (d) { sum += weights[d]; });
          Object.keys(weights).forEach(function (d) { weights[d] = weights[d] / sum; });
        } else {
          Object.keys(weights).forEach(function (d) { weights[d] = weights[d] / sum; });
        }
      } else {
        badWeight = true;
        weights = defaultWeights();
        weights.stateFit = 0.15;
        sum = 0;
        Object.keys(weights).forEach(function (d) { sum += weights[d]; });
        Object.keys(weights).forEach(function (d) { weights[d] = weights[d] / sum; });
      }
    } else {
      DIMS.forEach(function (d) {
        var v = rawWeights ? finiteNum(rawWeights[d], NaN) : NaN;
        if (!isFinite(v) || v < 0) { badWeight = true; v = 0; }
        weights[d] = v;
        sum += v;
      });
      if (!isFinite(sum) || sum <= 0) {
        badWeight = true;
        weights = defaultWeights();
      } else {
        DIMS.forEach(function (d) { weights[d] = weights[d] / sum; });
      }
    }
    if (badWeight) issues.push("动作六维权重非法或缺失，已安全归一：" + id);

    var reqRaw = (raw.requirements && typeof raw.requirements === "object") ? raw.requirements : {};
    var req = {};
    ["minAffection", "minTrust", "maxAffection", "maxTrust"].forEach(function (k) {
      if (reqRaw[k] != null) {
        var n = finiteNum(reqRaw[k], NaN);
        if (isFinite(n)) req[k] = clamp(n, 0, 100);
      }
    });
    if (req.minAffection != null && req.maxAffection != null && req.maxAffection < req.minAffection) {
      req.maxAffection = req.minAffection;
      issues.push("动作条件上限低于下限，已修正：" + id);
    }
    if (req.minTrust != null && req.maxTrust != null && req.maxTrust < req.minTrust) {
      req.maxTrust = req.minTrust;
      issues.push("动作条件上限低于下限，已修正：" + id);
    }

    var category = CATEGORIES.indexOf(raw.category) >= 0 ? raw.category : "daily";
    var interaction = raw.interaction === "response" ? "response" : "none";
    var eff = (raw.effects && typeof raw.effects === "object") ? raw.effects : {};

    return {
      id: id,
      name: str(raw.name).trim() || id,
      category: category,
      description: str(raw.description),
      intent: str(raw.intent) || str(raw.description),
      narrativeIntent: str(raw.narrativeIntent),
      narrativeGuidance: str(raw.narrativeGuidance),
      packId: raw.packId ? str(raw.packId) : null,
      source: raw.source ? str(raw.source) : null,
      builtin: !!raw.builtin,
      enabled: raw.enabled !== false,
      interaction: interaction,
      requirements: req,
      stateConditions: stateConditions,
      scoreFields: scoreFields,
      cooldownTurns: clamp(intNum(raw.cooldownTurns, 2), 0, 20),
      repeatPenalty: clamp(finiteNum(raw.repeatPenalty, CONFIG.repeatPenaltyDefault), 0, 1),
      considerations: weights,
      context: cleanContext(raw.context),
      characterAffinity: cleanAffinity(raw.characterAffinity),
      personalityPref: cleanWeightMap(raw.personalityPref),
      emotionFit: cleanWeightMap(raw.emotionFit),
      signalAffinity: cleanWeightMap(raw.signalAffinity),
      signalAvoid: cleanWeightMap(raw.signalAvoid),
      effects: {
        onInitiate: arr(eff.onInitiate).slice(),
        onAccepted: arr(eff.onAccepted).slice(),
        onRejected: arr(eff.onRejected).slice()
      }
    };
  }

  function validateLibrary(list) {
    var issues = [], seen = {}, actions = [];
    if (!Array.isArray(list)) {
      issues.push("动作库不是数组");
      return { ok: false, issues: issues, actions: actions };
    }
    list.forEach(function (raw) {
      var def = normalizeDef(raw, issues, seen);
      if (def) actions.push(def);
    });
    return { ok: issues.length === 0, issues: issues, actions: actions };
  }

  function rawLibraryEntries() {
    if (Game.ContentPacks && Game.ContentPacks.activeActions) {
      try { return Game.ContentPacks.activeActions(); } catch (e) { /* 回退内置数据 */ }
    }
    return (window.GameData && GameData.actions) || [];
  }

  function library() { return validateLibrary(rawLibraryEntries()).actions; }
  function libraryById() {
    var map = {};
    library().forEach(function (d) { map[d.id] = d; });
    return map;
  }
  function actionLabel(id) {
    var map = libraryById();
    return map[id] ? map[id].name : id;
  }
  function categoryLabel(cat) {
    return ({ daily: "日常", emotion: "情绪", relationship: "关系", intimacy: "亲密" })[cat] || cat;
  }

  function defaultActionState() {
    return { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
  }

  function ensureState(s) {
    if (!s) return defaultActionState();
    if (!s.actionState || typeof s.actionState !== "object") s.actionState = defaultActionState();
    var as = s.actionState;
    if (!Array.isArray(as.recent)) as.recent = [];
    if (!as.playerSignals || typeof as.playerSignals !== "object" || Array.isArray(as.playerSignals)) as.playerSignals = {};
    if (!as.lastMeta || typeof as.lastMeta !== "object" || Array.isArray(as.lastMeta)) as.lastMeta = {};
    if (!as.lastSelection || typeof as.lastSelection !== "object" || Array.isArray(as.lastSelection)) as.lastSelection = {};
    as.turn = Math.max(0, intNum(as.turn, 0));
    return as;
  }

  function charExistsInState(p, charId) {
    if (!charId) return false;
    if (p && p.charStats && p.charStats[charId]) return true;
    if (p && p.charCards && p.charCards[charId]) return true;
    var list = (window.GameData && GameData.characters) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === charId) return true;
    return false;
  }

  function sanitizeSignalList(raw, charId, p, turn) {
    if (!charExistsInState(p, charId) || !Array.isArray(raw)) return null;
    var list = [];
    raw.forEach(function (g) {
      if (!g || typeof g !== "object" || !SIGNAL_SET[g.type]) return;
      var strength = finiteNum(g.strength, NaN);
      if (!isFinite(strength)) return;
      var gt = Math.max(0, intNum(g.turn, turn));
      if (gt > turn) gt = turn;
      if (turn - gt > CONFIG.signalTtlTurns) return;
      list.push({
        type: g.type,
        strength: clamp(strength, 0, 1),
        turn: gt,
        atAbs: Math.max(0, intNum(g.atAbs, 0)),
        sceneTurn: Math.max(0, intNum(g.sceneTurn, 0)),
        replySeq: g.replySeq == null ? null : Math.max(0, intNum(g.replySeq, 0)),
        source: g.source ? str(g.source).slice(0, 20) : "model"
      });
    });
    if (list.length > CONFIG.maxSignalsPerChar) list = list.slice(list.length - CONFIG.maxSignalsPerChar);
    return list.length ? list : null;
  }

  function sanitizeSelection(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var candidates = arr(raw.candidates).slice(0, 12).map(function (c) {
      if (!c || typeof c !== "object") return null;
      return {
        id: str(c.id), name: str(c.name), category: str(c.category),
        ok: !!c.ok, reasons: arr(c.reasons).map(function (r) { return str(r).slice(0, 80); }).slice(0, 6),
        baseScore: finiteNum(c.baseScore, 0),
        repeatPenalty: finiteNum(c.repeatPenalty, 0),
        finalScore: finiteNum(c.finalScore, 0),
        weight: finiteNum(c.weight, 0),
        selected: !!c.selected
      };
    }).filter(Boolean);
    var trace = arr(raw.trace).slice(0, 30).map(function (c) {
      if (!c || typeof c !== "object") return null;
      return {
        id: str(c.id), name: str(c.name), category: str(c.category),
        ok: !!c.ok, reasons: arr(c.reasons).map(function (r) { return str(r).slice(0, 80); }).slice(0, 6),
        baseScore: finiteNum(c.baseScore, 0),
        repeatPenalty: finiteNum(c.repeatPenalty, 0),
        finalScore: finiteNum(c.finalScore, 0),
        weight: finiteNum(c.weight, 0),
        selected: !!c.selected
      };
    }).filter(Boolean);
    return {
      turn: Math.max(0, intNum(raw.turn, 0)),
      sceneTurn: Math.max(0, intNum(raw.sceneTurn, 0)),
      eventId: raw.eventId ? str(raw.eventId) : null,
      mode: raw.mode === "response" ? "response" : "action",
      reason: raw.reason ? str(raw.reason).slice(0, 60) : null,
      actionId: raw.actionId ? str(raw.actionId) : null,
      actionName: raw.actionName ? str(raw.actionName) : null,
      weight: finiteNum(raw.weight, 0),
      roll: finiteNum(raw.roll, 0),
      totalWeight: finiteNum(raw.totalWeight, 0),
      key: raw.key ? str(raw.key).slice(0, 200) : null,
      candidates: candidates,
      trace: trace
    };
  }

  /* 旧档补齐、坏字段裁剪；不依赖全局 state 已初始化。 */
  function normalizeState(p) {
    if (!p || typeof p !== "object") return;
    if (!p.actionState || typeof p.actionState !== "object" || Array.isArray(p.actionState)) {
      p.actionState = defaultActionState();
      return;
    }
    var as = p.actionState;
    var turn = Math.max(0, intNum(as.turn, 0));
    var lib = libraryById();
    var recent = [];
    arr(as.recent).forEach(function (e) {
      if (!e || typeof e !== "object") return;
      var cid = str(e.charId);
      var aid = str(e.actionId);
      if (!charExistsInState(p, cid)) return;
      var knownDef = lib[aid];
      // 已卸载内容包留下的历史记录：带 packId 且类别合法则保留（只用于历史/冷却），不参与后续抽取
      if (!knownDef && !(e.packId && CATEGORIES.indexOf(e.category) >= 0)) return;
      var st = STATUSES.indexOf(e.status) >= 0 ? e.status : "initiated";
      var entry = {
        charId: cid,
        actionId: aid,
        category: knownDef ? knownDef.category : e.category,
        atAbs: Math.max(0, intNum(e.atAbs, 0)),
        sceneTurn: Math.max(0, intNum(e.sceneTurn, 0)),
        turn: Math.max(0, intNum(e.turn, 0)),
        replySeq: e.replySeq == null ? null : Math.max(0, intNum(e.replySeq, 0)),
        status: st,
        actionIntent: str(e.actionIntent).slice(0, CONFIG.actionIntentMaxLen),
        resolvedTurn: e.resolvedTurn == null ? null : Math.max(0, intNum(e.resolvedTurn, 0)),
        resolvedBy: e.resolvedBy ? str(e.resolvedBy) : null,
        source: e.source ? str(e.source).slice(0, 20) : "pool"
      };
      if (e.decisionKey) entry.decisionKey = str(e.decisionKey).slice(0, 200);
      if (e.eventId) entry.eventId = str(e.eventId);
      if (e.packId) entry.packId = str(e.packId).slice(0, 80);
      if (entry.turn > turn) entry.turn = turn;
      recent.push(entry);
    });
    if (recent.length > CONFIG.maxRecent) recent = recent.slice(recent.length - CONFIG.maxRecent);

    var sigsOut = {};
    var rawSigs = (as.playerSignals && typeof as.playerSignals === "object" && !Array.isArray(as.playerSignals)) ? as.playerSignals : {};
    Object.keys(rawSigs).forEach(function (cid) {
      var cleaned = sanitizeSignalList(rawSigs[cid], cid, p, turn);
      if (cleaned) sigsOut[cid] = cleaned;
    });

    var lastOut = {};
    var rawLast = (as.lastMeta && typeof as.lastMeta === "object" && !Array.isArray(as.lastMeta)) ? as.lastMeta : {};
    Object.keys(rawLast).forEach(function (cid) {
      if (!charExistsInState(p, cid)) return;
      var lm = rawLast[cid];
      if (!lm || typeof lm !== "object") return;
      lastOut[cid] = {
        turn: Math.max(0, intNum(lm.turn, 0)),
        atAbs: Math.max(0, intNum(lm.atAbs, 0)),
        hasMeta: !!lm.hasMeta,
        valid: !!lm.valid,
        error: str(lm.error).slice(0, 300),
        chosenActionId: null, // 模型不再决定动作 id；保留字段以兼容旧调试/旧存档读取
        ignoredActionChoice: lm.chosenActionId ? str(lm.chosenActionId).slice(0, 60) : null,
        signalCount: Math.max(0, intNum(lm.signalCount, 0)),
        signals: arr(lm.signals).slice(0, 12).map(function (x) {
          return { type: SIGNAL_SET[x && x.type] ? x.type : "", strength: clamp01(x && x.strength, 0) };
        }).filter(function (x) { return x.type; })
      };
    });

    var selOut = {};
    var rawSel = (as.lastSelection && typeof as.lastSelection === "object" && !Array.isArray(as.lastSelection)) ? as.lastSelection : {};
    Object.keys(rawSel).forEach(function (cid) {
      if (!charExistsInState(p, cid)) return;
      var s = sanitizeSelection(rawSel[cid]);
      if (s) selOut[cid] = s;
    });

    p.actionState = { turn: turn, recent: recent, playerSignals: sigsOut, lastMeta: lastOut, lastSelection: selOut };
  }

  function getState(s) { return ensureState(s); }

  /* ---------- 性格 / 情绪 / 信号 / 关系 ---------- */

  var TRAIT_WORDS = {
    outgoing: {
      pos: ["外向", "热情", "开朗", "话多", "健谈", "活泼", "爽快", "自来熟", "爱说话", "爱热闹"],
      anti: ["内向", "慢热", "话少", "内敛", "沉默", "腼腆", "不主动", "不会主动", "寡言", "安静", "疏离", "能不说就不说", "不追问"]
    },
    playful: {
      pos: ["调皮", "幽默", "爱开玩笑", "打趣", "毒舌", "活泼", "松弛", "爱逗"],
      anti: ["严肃", "拘谨", "一板一眼", "古板", "正经", "不苟言笑"]
    },
    warm: {
      pos: ["温柔", "体贴", "关心", "照顾", "细腻", "善意", "心软", "温和", "耐心"],
      anti: ["冷淡", "冷漠", "疏离", "刻薄", "不近人情"]
    },
    assertive: {
      pos: ["果断", "强势", "主动", "直接", "掌控", "领导", "先给结论", "干脆", "直白", "有主见", "不绕弯"],
      anti: ["被动", "犹豫", "退让", "优柔", "随和", "不追问", "不主动", "不会主动", "话少", "能不说就不说"]
    },
    expressive: {
      pos: ["善表达", "坦率", "直白", "外露", "直接", "爱开玩笑", "话多", "健谈", "活泼"],
      anti: ["克制", "藏", "不说", "不乱说", "客气", "沉默", "话少", "能不说就不说", "不会主动", "不主动", "不追问", "腼腆"]
    },
    cautious: {
      pos: ["谨慎", "犹豫", "克制", "顾虑", "观察", "小心", "怕被人看穿", "越紧张越客气", "不追问", "慢热", "内敛", "客气", "有分寸", "先想"],
      anti: ["冲动", "鲁莽", "大胆", "直接", "自来熟", "爽快", "想到什么说什么"]
    }
  };

  function parsePersonalityTraits(text) {
    var out = {}, src = str(text);
    TRAITS.forEach(function (t) {
      var score = 0.5;
      var working = src;
      (TRAIT_WORDS[t].anti || []).forEach(function (w) {
        var idx = working.indexOf(w);
        while (idx >= 0) {
          score -= 0.12;
          working = working.slice(0, idx) + " ".repeat(w.length) + working.slice(idx + w.length);
          idx = working.indexOf(w);
        }
      });
      (TRAIT_WORDS[t].pos || []).forEach(function (w) {
        var idx = working.indexOf(w);
        while (idx >= 0) {
          score += 0.10;
          working = working.slice(0, idx) + " ".repeat(w.length) + working.slice(idx + w.length);
          idx = working.indexOf(w);
        }
      });
      out[t] = clamp(score, 0.1, 0.9);
    });
    return out;
  }

  function traitsFor(s, charId) {
    var c = Game.State && Game.State.charById ? Game.State.charById(charId) : null;
    var data = (c && c.data) ? c.data : {};
    var out = parsePersonalityTraits(data.personality || "");
    var explicit = data.extensions && data.extensions.shiguang && data.extensions.shiguang.actionTraits;
    if (explicit && typeof explicit === "object") {
      TRAITS.forEach(function (t) {
        if (explicit[t] != null) {
          var n = finiteNum(explicit[t], NaN);
          if (isFinite(n)) out[t] = clamp(n, 0, 1);
        }
      });
    }
    return out;
  }

  function statsFor(s, charId) {
    var stateArg = s || (Game.State && Game.State.get ? Game.State.get() : null);
    function rel(key) {
      if (Game.WorldState && Game.WorldState.get) {
        try {
          var res = Game.WorldState.get("relationship[" + charId + "]." + key, { state: stateArg });
          if (res && res.ok) return res.exists ? res.value : 0;
        } catch (e) { /* 回退旧读取 */ }
      }
      var st = (stateArg && stateArg.charStats && stateArg.charStats[charId]) || {};
      return st[key] == null ? 0 : st[key];
    }
    return {
      affection: clamp(finiteNum(rel("affection"), 0), 0, 100),
      trust: clamp(finiteNum(rel("trust"), 0), 0, 100)
    };
  }

  function relationshipScore(def, stats, charCtx) {
    var aff = clamp(stats.affection / 100, 0, 1);
    var trust = clamp(stats.trust / 100, 0, 1);
    var req = def.requirements || {};
    var base;
    if (def.category === "intimacy") {
      var floorA = clamp((req.minAffection || 0) / 100, 0, 0.95);
      var floorT = clamp((req.minTrust || 0) / 100, 0, 0.95);
      var na = clamp((aff - floorA) / Math.max(0.15, 1 - floorA), 0, 1);
      var nt = clamp((trust - floorT) / Math.max(0.15, 1 - floorT), 0, 1);
      base = clamp(0.15 + 0.55 * na + 0.30 * nt, 0, 1);
    } else if (def.category === "relationship") base = clamp(0.2 + 0.45 * aff + 0.35 * trust, 0, 1);
    else if (def.category === "emotion") base = clamp(0.35 + 0.35 * aff + 0.30 * trust, 0, 1);
    else base = clamp(0.45 + 0.25 * aff + 0.30 * trust, 0, 1);
    // 关系推进速度（全局规则）：低 pace 的角色不会因为好感高就频繁做快速推进关系的动作；好感不能抵消
    var sens = (RULES.RELATIONSHIP_PACE_SENSITIVITY && RULES.RELATIONSHIP_PACE_SENSITIVITY[def.category]) || 0;
    if (sens > 0 && charCtx && charCtx.profile && isFinite(charCtx.profile.relationshipPace)) {
      var pace = clamp(charCtx.profile.relationshipPace, 0, 1);
      base = clamp(base * (1 - sens * (1 - pace)), 0, 1);
    }
    return base;
  }

  function contextScore(s, charId, def, presentIds) {
    var ctx = def.context || cleanContext(null);
    var places = ctx.places || {}, slots = ctx.slots || {};
    var place = s && s.place != null ? String(s.place) : "";
    var slot = (Game.State && Game.State.slotName) ? Game.State.slotName() : "";
    var pVal = places[place] != null ? places[place] : ctx.base;
    var sVal = slots[slot] != null ? slots[slot] : ctx.base;
    var score = 0.45 * pVal + 0.25 * sVal + 0.30 * ctx.base;
    var others = presentIds.filter(function (id) { return id !== charId; }).length;
    if (others === 0) score += ctx.alone || 0;
    else score += ctx.crowd || 0;
    if (s && s.chat && s.chat.mode === "private" && s.chat.target === charId) score += 0.05;
    return clamp(score, 0, 1);
  }

  function personalityScore(traits, def, affinityRes) {
    var pref = def.personalityPref || {};
    var keys = Object.keys(pref);
    var sum = 0, wsum = 0;
    keys.forEach(function (k) {
      var w = pref[k];
      if (TRAITS.indexOf(k) < 0 || !isFinite(w) || w <= 0) return;
      var val = traits[k] != null ? traits[k] : 0.5;
      sum += val * w;
      wsum += w;
    });
    var traitScore = wsum > 0 ? clamp(sum / wsum, 0, 1) : 0.5;
    if (affinityRes && Game.CharacterContext && Game.CharacterContext.blendAffinity) {
      return Game.CharacterContext.blendAffinity("action", traitScore, affinityRes, true);
    }
    return traitScore;
  }

  function decayedSignals(s, charId, turn) {
    var st = getState(s);
    var now = turn != null ? turn : st.turn;
    var list = [];
    var raw = (st.playerSignals[charId] || []).slice();
    raw.forEach(function (g) {
      if (!g || !SIGNAL_SET[g.type]) return;
      var age = Math.max(0, now - intNum(g.turn, now));
      if (age > CONFIG.signalTtlTurns) return;
      var decay = age <= 1 ? 1 : Math.pow(CONFIG.signalDecay, age - 1);
      var strength = clamp01(g.strength, 0);
      list.push({
        type: g.type,
        strength: clamp(strength * decay, 0, 1),
        rawStrength: strength,
        turn: intNum(g.turn, now),
        age: age,
        decay: decay,
        sceneTurn: intNum(g.sceneTurn, 0),
        replySeq: g.replySeq == null ? null : g.replySeq,
        source: g.source || "model"
      });
    });
    var agg = {};
    list.forEach(function (g) {
      agg[g.type] = Math.max(agg[g.type] || 0, g.strength);
    });
    return { list: list, agg: agg, byType: agg };
  }

  function emotionProfile(s, charId, decayed) {
    function playerVal(key, fb) {
      if (Game.WorldState && Game.WorldState.get) {
        try {
          var r = Game.WorldState.get("player." + key, { state: s });
          if (r && r.ok && r.exists) return r.value;
        } catch (e) { /* 回退旧读取 */ }
      }
      return (s && s.playerStats && s.playerStats[key] != null) ? s.playerStats[key] : fb;
    }
    var stress = clamp(finiteNum(playerVal("stress", 20), 20) / 100, 0, 1);
    var stamina = clamp(finiteNum(playerVal("stamina", 70), 70) / 100, 0, 1);
    var agg = (decayed && decayed.agg) || {};
    var g = function (k) { return clamp01(agg[k], 0); };
    var neg = Math.max(g("rejection"), g("distance"), g("conflict"), g("pause"), g("leave"));
    var calm = clamp(1 - stress * 0.8 + stamina * 0.2 - neg * 0.25, 0, 1);
    var tense = clamp(0.15 + stress * 0.45 + g("conflict") * 0.55 + g("rejection") * 0.45 + g("distance") * 0.25 + neg * 0.15, 0, 1);
    var tender = clamp(0.4 + g("warmth") * 0.35 + g("vulnerability") * 0.25 + g("comfortSeeking") * 0.25 - g("conflict") * 0.2, 0, 1);
    var playful = clamp(0.38 + g("flirtation") * 0.3 + g("warmth") * 0.15 + g("initiative") * 0.1 - g("conflict") * 0.25 - g("rejection") * 0.25, 0, 1);
    var romantic = clamp(0.25 + g("flirtation") * 0.5 + g("dateInterest") * 0.35 + g("warmth") * 0.15 - g("rejection") * 0.5 - g("distance") * 0.4 - g("conflict") * 0.3 - g("pause") * 0.4 - g("leave") * 0.5, 0, 1);
    var distress = clamp(0.2 + (stress - 0.35) * 0.45 + g("vulnerability") * 0.4 + g("comfortSeeking") * 0.35 + g("conflict") * 0.2, 0, 1);
    return { calm: calm, playful: playful, tender: tender, romantic: romantic, tense: tense, distress: distress };
  }

  function emotionScore(profile, def) {
    var fit = def.emotionFit || {};
    var keys = Object.keys(fit);
    if (!keys.length) return 0.5;
    var sum = 0, wsum = 0;
    keys.forEach(function (k) {
      if (profile[k] == null) return;
      var w = fit[k];
      if (!isFinite(w) || w <= 0) return;
      sum += profile[k] * w;
      wsum += w;
    });
    return wsum > 0 ? clamp(sum / wsum, 0, 1) : 0.5;
  }

  function signalScore(def, decayed) {
    var agg = decayed.agg || {};
    var score = 0.42;
    Object.keys(def.signalAffinity || {}).forEach(function (k) {
      if (agg[k] != null) score += 0.5 * def.signalAffinity[k] * agg[k];
    });
    Object.keys(def.signalAvoid || {}).forEach(function (k) {
      if (agg[k] != null) score -= 0.7 * def.signalAvoid[k] * agg[k];
    });
    // 明确拒绝/停止/离开/暂停优先级最高：即使动作数据没写 avoid，也显著压低信号适配分
    var hardNeg = Math.max(clamp01(agg.rejection, 0), clamp01(agg.pause, 0), clamp01(agg.leave, 0));
    if (hardNeg > 0) score -= 0.35 * hardNeg;
    return clamp(score, 0, 1);
  }

  function freshnessInfo(def, charId, turn, recent) {
    var lastSame = null, categoryRecent = 0;
    recent.forEach(function (e) {
      if (!e || e.charId !== charId) return;
      var age = turn - intNum(e.turn, turn);
      if (age < 0 || age > 10) return;
      if (e.actionId === def.id) {
        if (!lastSame || intNum(e.turn, -1) > intNum(lastSame.turn, -1)) lastSame = e;
      } else if (e.category === def.category && age <= 4) {
        categoryRecent += 1;
      }
    });
    var samePen = 0, sameAge = null, sameActionPenalty = 0;
    if (lastSame) {
      sameAge = turn - intNum(lastSame.turn, turn);
      var basePen = def.repeatPenalty;
      if (sameAge === 0) samePen = basePen;
      else if (sameAge < def.cooldownTurns) samePen = basePen * (1 - sameAge / (def.cooldownTurns + 1));
      else if (sameAge < def.cooldownTurns + 2) samePen = basePen * 0.35 * (1 - (sameAge - def.cooldownTurns) / 2);
      sameActionPenalty = clamp(samePen, 0, 0.85);
    }
    var categoryPenalty = clamp(categoryRecent * 0.035, 0, 0.12);
    var penalty = clamp(sameActionPenalty + categoryPenalty, 0, 0.85);
    var freshness = clamp(1 - categoryRecent * 0.12 - (lastSame && sameAge != null && sameAge <= 3 ? 0.12 : 0), 0.1, 1);
    return {
      score: freshness,
      penalty: penalty,
      sameActionPenalty: sameActionPenalty,
      categoryPenalty: categoryPenalty,
      sameActionAge: sameAge,
      sameActionRecent: !!lastSame,
      categoryRecent: categoryRecent
    };
  }

  function recentRejection(s, charId, turn) {
    var dec = decayedSignals(s, charId, turn);
    var hit = null;
    dec.list.forEach(function (g) {
      if ((g.type === "rejection" || g.type === "distance" || g.type === "pause" || g.type === "leave") &&
          g.age <= CONFIG.rejectionWindowTurns && g.rawStrength >= CONFIG.rejectionSuppressThreshold) {
        if (!hit || g.rawStrength > hit.rawStrength) hit = g;
      }
    });
    return hit;
  }

  function hasRejectedAction(s, charId, actionId, turn) {
    var recent = getState(s).recent;
    for (var i = recent.length - 1; i >= 0; i--) {
      var e = recent[i];
      if (e.charId !== charId || e.actionId !== actionId || e.status !== "rejected") continue;
      var age = turn - intNum(e.resolvedTurn != null ? e.resolvedTurn : e.turn, turn);
      if (age >= 0 && age <= CONFIG.rejectionWindowTurns) return true;
    }
    return false;
  }

  function hasPendingAction(s, charId, actionId, turn) {
    var recent = getState(s).recent;
    for (var i = recent.length - 1; i >= 0; i--) {
      var e = recent[i];
      if (e.charId !== charId || e.actionId !== actionId || e.status !== "pending_response") continue;
      if (intNum(e.turn, turn) < turn) return true;
    }
    return false;
  }

  function describeStateCond(c) {
    if (!c || typeof c !== "object") return String(c);
    if (Array.isArray(c.all)) return "all(" + c.all.map(describeStateCond).join(" 且 ") + ")";
    if (Array.isArray(c.any)) return "any(" + c.any.map(describeStateCond).join(" 或 ") + ")";
    if (c.not) return "not(" + describeStateCond(c.not) + ")";
    var val = c.value === undefined ? "" : " " + JSON.stringify(c.value);
    return String(c.path || "") + " " + String(c.op || "") + val;
  }

  function addStateConditionReasons(s, charId, def, reasons) {
    var sc = def.stateConditions;
    if (!sc) return;
    if (!Game.WorldState || !Game.WorldState.evaluateCondition) {
      reasons.push("世界状态模块未加载，无法判断状态条件");
      return;
    }
    var ctx = { state: s, characterId: charId, focusCharId: charId };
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

  function hardFilter(s, charId, def, presentIds, turn, mode, interaction, st, policy) {
    var reasons = [];
    var stats = statsFor(s, charId);
    var isStoryPolicy = !!(policy && policy.source === "story");
    if (!Game.State || !Game.State.charById(charId)) reasons.push("角色不存在");
    if (presentIds.indexOf(charId) < 0) reasons.push("角色不在场");
    if (!def.enabled) reasons.push("动作已停用");
    if (mode === "phone" || (s && s.chat && s.chat.channel === "phone")) reasons.push("手机私聊不接入动作");
    if (mode === "response") reasons.push("当前是接话轮，不抽取动作");
    if (!interaction || !interaction.eventId) reasons.push("当前不在互动事件中");
    else if (Array.isArray(interaction.actionCategories) && !isStoryPolicy && !interaction.storyPolicy) {
      if (!interaction.actionCategories.length) reasons.push("当前互动事件未开放动作类别");
      else if (interaction.actionCategories.indexOf(def.category) < 0) reasons.push("当前互动事件不允许该动作类别");
    }
    if (policy) {
      if (policy.allowed === false) reasons.push("剧情动作策略未开放");
      if (Array.isArray(policy.allowedCharacters) && policy.allowedCharacters.length && policy.allowedCharacters.indexOf(charId) < 0) reasons.push("不在剧情动作策略允许的角色内");
      if (Array.isArray(policy.allowedCategories) && policy.allowedCategories.length && policy.allowedCategories.indexOf(def.category) < 0) reasons.push("剧情动作策略不允许该动作类别");
      if (Array.isArray(policy.forbiddenActionIds) && policy.forbiddenActionIds.indexOf(def.id) >= 0) reasons.push("该动作被剧情动作策略禁止");
      if (isStoryPolicy && policy.forbidIfPlayerRefuses !== false) {
        var storyRej = recentRejection(s, charId, turn);
        if (storyRej) reasons.push("玩家最近明确拒绝/回避/暂停（" + storyRej.type + "）");
      }
    }
    var req = def.requirements || {};
    if (req.minAffection != null && stats.affection < req.minAffection) reasons.push("好感未达到 " + req.minAffection);
    if (req.minTrust != null && stats.trust < req.minTrust) reasons.push("信任未达到 " + req.minTrust);
    if (req.maxAffection != null && stats.affection > req.maxAffection) reasons.push("好感超过上限 " + req.maxAffection);
    if (req.maxTrust != null && stats.trust > req.maxTrust) reasons.push("信任超过上限 " + req.maxTrust);
    addStateConditionReasons(s, charId, def, reasons);
    if (hasPendingAction(s, charId, def.id, turn)) reasons.push("该行为正在等待玩家回应");
    if (def.category === "intimacy" || def.category === "relationship") {
      var rej = recentRejection(s, charId, turn);
      if (rej) reasons.push("玩家最近明确拒绝/回避/暂停（" + rej.type + "）");
    }
    if (hasRejectedAction(s, charId, def.id, turn)) reasons.push("该动作最近被拒绝过");
    return { reasons: reasons, stats: stats };
  }

  function resolveTurn(s, opts) {
    var st = getState(s);
    var o = opts || {};
    if (o.actionTurn != null) return Math.max(0, intNum(o.actionTurn, st.turn));
    if (o.turn != null) return Math.max(0, intNum(o.turn, st.turn));
    return st.turn;
  }

  function compactActionRows(rows) {
    return arr(rows).map(function (r) {
      return {
        id: r.id, name: r.name, category: r.category,
        ok: !!r.ok, reasons: arr(r.reasons).slice(0, 6),
        baseScore: Number(r.baseScore) || 0,
        repeatPenalty: Number(r.repeatPenalty) || 0,
        finalScore: Number(r.finalScore) || 0,
        weight: Number(r.weight) || 0,
        selected: !!r.selected
      };
    });
  }

  /* 只对具体 NPC 评估动作；没有互动事件 / 接话轮 / 微信都会硬性排除。 */
  function evaluate(s, charId, opts) {
    opts = opts || {};
    var st = getState(s);
    var turn = resolveTurn(s, opts);
    var mode = (opts.channel === "phone" || opts.mode === "phone" || (s && s.chat && s.chat.channel === "phone")) ? "phone" : "world";
    if (mode !== "phone" && opts.mode && opts.mode !== "action") mode = "response";
    var interaction = opts.interaction !== undefined ? opts.interaction : ((s && s.activeInteraction && s.activeInteraction.status === "active") ? s.activeInteraction : null);
    var presentIds = Array.isArray(opts.presentIds) ? opts.presentIds.slice()
      : ((Game.State && Game.State.presentIds) ? Game.State.presentIds(s || undefined) : []);
    var present = presentIds.indexOf(charId) >= 0;
    var lib = library();
    var charCtx = (Game.CharacterContext && Game.CharacterContext.getContext) ? Game.CharacterContext.getContext(s || {}, charId, { turn: turn }) : null;
    var dec = (charCtx && charCtx.signals) || decayedSignals(s || {}, charId, turn);
    var profile = (charCtx && charCtx.emotion) || emotionProfile(s || {}, charId, dec);
    var traits = traitsFor(s, charId);
    var recent = st.recent;
    var trace = [], eligible = [];

    lib.forEach(function (def) {
      var hf = hardFilter(s || {}, charId, def, presentIds, turn, mode, interaction, st, opts.policy || null);
      var reasons = hf.reasons.slice();
      var affRes = null;
      if (charCtx && def.characterAffinity && Object.keys(def.characterAffinity).length && Game.CharacterContext && Game.CharacterContext.affinityScore) {
        affRes = Game.CharacterContext.affinityScore(charCtx.profile, def.characterAffinity);
      }
      var breakdown = {
        relationship: relationshipScore(def, hf.stats, charCtx),
        context: contextScore(s || {}, charId, def, presentIds),
        personality: personalityScore(traits, def, affRes),
        emotion: emotionScore(profile, def),
        playerSignal: signalScore(def, dec),
        freshness: 1
      };
      var fr = freshnessInfo(def, charId, turn, recent);
      breakdown.freshness = fr.score;
      var stateFitDetails = null;
      if (def.scoreFields && def.scoreFields.length) {
        if (Game.WorldState && Game.WorldState.computeScoreFields) {
          var sf = Game.WorldState.computeScoreFields(def.scoreFields, {
            state: s || {}, kind: "action", characterId: charId, focusCharId: charId
          });
          if (!sf.ok) {
            sf.errors.forEach(function (msg) { reasons.push("评分参考字段：" + msg); });
            breakdown.stateFit = 0;
          } else {
            breakdown.stateFit = clamp01(sf.score, 0);
            stateFitDetails = sf.details;
          }
        } else {
          reasons.push("世界状态模块未加载，无法计算评分参考字段");
          breakdown.stateFit = 0;
        }
      }
      var scoring = { base: CONFIG.defaultBase, weights: def.considerations || defaultWeights() };
      var sc = PE ? PE.computeScore(scoring, breakdown) : (function () {
        var ssum = 0;
        Object.keys(scoring.weights).forEach(function (d) { ssum += (breakdown[d] || 0) * (scoring.weights[d] || 0); });
        return { score: CONFIG.defaultBase + ssum * 100, features: breakdown };
      })();
      var penaltyPoints = clamp(fr.penalty * 100, 0, 100);
      var finalScore = Math.max(0, sc.score - penaltyPoints);
      var weight = Math.max(0.01, finalScore);
      var ok = reasons.length === 0;
      var row = {
        id: def.id, name: def.name, category: def.category,
        ok: ok, reasons: reasons,
        breakdown: breakdown,
        features: sc.features || breakdown,
        weights: def.considerations || defaultWeights(),
        baseScore: sc.score,
        repeatPenalty: penaltyPoints,
        penalty: fr.penalty,
        finalScore: finalScore,
        weight: weight,
        sameActionAge: fr.sameActionAge,
        sameActionRecent: fr.sameActionRecent,
        sameActionPenalty: fr.sameActionPenalty,
        categoryPenalty: fr.categoryPenalty,
        categoryRecent: fr.categoryRecent,
        stateFitDetails: stateFitDetails,
        characterAffinity: affRes ? { score: affRes.score, declared: affRes.declared } : null,
        packId: def.packId || null,
        selected: false
      };
      trace.push(row);
      if (ok) eligible.push(row);
    });

    var top = PE ? PE.topN(eligible, CONFIG.maxCandidates) : eligible.sort(function (a, b) { return b.finalScore - a.finalScore; }).slice(0, CONFIG.maxCandidates);
    return {
      charId: charId,
      turn: turn,
      mode: mode,
      interactionEventId: interaction ? interaction.eventId : null,
      present: present,
      presentIds: presentIds,
      eligibleCount: eligible.length,
      candidates: top,
      trace: trace,
      signals: dec.agg,
      signalList: dec.list,
      traits: traits,
      characterProfile: charCtx ? cloneProfile(charCtx.profile) : null,
      characterProfileExplicit: charCtx ? !!charCtx.profileExplicit : false,
      emotion: profile,
      stats: statsFor(s, charId)
    };
  }

  function cloneProfile(p) {
    var out = {};
    if (p) Object.keys(p).forEach(function (k) { out[k] = p[k]; });
    return out;
  }

  /* 动作轮的 JS 加权随机抽取；同一轮只调一次，不靠模型决定动作。 */
  function selectForTurn(s, charId, opts) {
    opts = opts || {};
    var st = getState(s);
    var ev = evaluate(s, charId, opts);
    var key = ["action-pick", s.seed, s.day, s.slotIndex, s.place,
      opts.interaction ? opts.interaction.eventId : "", opts.interaction ? opts.interaction.startedTurn : "",
      opts.interaction ? opts.interaction.turnCount : "", ev.turn, charId].join("|");
    if (ev.mode === "phone" || ev.mode === "response") {
      return { ok: false, reason: "not_action_turn", key: key, evaluation: ev, candidates: compactActionRows(ev.candidates), trace: compactActionRows(ev.trace) };
    }
    if (!opts.interaction) {
      return { ok: false, reason: "no_interaction", key: key, evaluation: ev, candidates: compactActionRows(ev.candidates), trace: compactActionRows(ev.trace) };
    }
    if (!ev.candidates.length) {
      return { ok: false, reason: "no_candidate", key: key, roll: 0, totalWeight: 0, evaluation: ev, candidates: [], trace: compactActionRows(ev.trace) };
    }
    var rand = opts.rand;
    if (typeof rand !== "function") {
      if (opts.roll != null) rand = function () { return clamp01(opts.roll, 0); };
      else if (PE) rand = PE.seededRand(key);
      else rand = Math.random;
    }
    var pick = PE ? PE.pickWeighted(ev.candidates, rand) : { item: ev.candidates[0], roll: rand(), totalWeight: 0 };
    if (!pick || !pick.item) {
      return { ok: false, reason: "no_candidate", key: key, roll: pick ? pick.roll : 0, totalWeight: 0, evaluation: ev, candidates: compactActionRows(ev.candidates), trace: compactActionRows(ev.trace) };
    }
    var row = pick.item;
    ev.candidates.forEach(function (r) { r.selected = (r.id === row.id); });
    ev.trace.forEach(function (r) { if (r.id === row.id) r.selected = true; });
    var defs = libraryById();
    var def = defs[row.id];
    if (!def) {
      return { ok: false, reason: "no_candidate", key: key, evaluation: ev, candidates: compactActionRows(ev.candidates), trace: compactActionRows(ev.trace) };
    }
    var candidatesCompact = compactActionRows(ev.candidates);
    var traceCompact = compactActionRows(ev.trace);
    var selection = {
      turn: ev.turn,
      sceneTurn: Math.max(0, intNum(opts.sceneTurn, (s.scene && s.scene.turns) || 0)),
      eventId: opts.interaction.eventId || null,
      mode: "action",
      reason: "selected",
      actionId: def.id,
      actionName: def.name,
      weight: row.weight,
      roll: pick.roll,
      totalWeight: pick.totalWeight,
      key: key,
      candidates: candidatesCompact,
      trace: traceCompact
    };
    if (!(opts.policy && opts.policy.source === "story")) st.lastSelection[charId] = selection;
    var action = {
      id: def.id,
      name: def.name,
      category: def.category,
      intent: def.intent,
      description: def.description,
      narrativeIntent: def.narrativeIntent || "",
      narrativeGuidance: def.narrativeGuidance || "",
      interaction: def.interaction,
      requiresResponse: def.interaction === "response",
      packId: def.packId || null,
      charId: charId,
      eventId: opts.interaction.eventId || null,
      turn: ev.turn,
      decisionKey: key,
      selectionKey: key
    };
    return {
      ok: true,
      action: action,
      row: row,
      key: key,
      roll: pick.roll,
      totalWeight: pick.totalWeight,
      candidates: candidatesCompact,
      trace: traceCompact,
      selection: selection,
      evaluation: ev
    };
  }

  /* ---------- 玩家信号：模型元数据（只采信 playerSignals）+ 显式关键词兜底 ---------- */

  function detectPlayerSignals(text) {
    var raw = str(text);
    var cleaned = raw.replace(/不要担心|别担心|不要紧|不碍事|没关系/g, "");
    var out = [];
    if (/(先走|我走了|走了|离开|回家|结束|到此为止|别跟着|先别跟着|散了吧)/.test(cleaned)) {
      out.push({ type: "leave", strength: 0.95 });
      return out;
    }
    if (/(暂停|停一下|先停|等会儿再说|先别继续|先缓缓)/.test(cleaned)) {
      out.push({ type: "pause", strength: 0.9 });
      return out;
    }
    if (/(不要这样|不要碰|别碰|别这样|别过来|离我远点|放开|松手|住手|停下|停止|拒绝|不愿意|不想继续|不要继续|不要跟着|别烦我)/.test(cleaned) ||
        /(^|[，。！？\s])不要([，。！？\s]|$)/.test(cleaned)) {
      out.push({ type: "rejection", strength: 0.95 });
      return out;
    }
    // 正向只认少量明确短句；负面信号优先，同一句里出现拒绝时不再产生正向信号
    if (/(主动靠近|靠近一点|靠近我|坐近一点)/.test(cleaned)) out.push({ type: "initiative", strength: 0.6 });
    if (/(牵我的手|牵手|抱一下|拥抱|想抱你)/.test(cleaned)) out.push({ type: "initiative", strength: 0.65 });
    if (/(一起去|一起走|想见你|约你|下次见|来我这边|陪我)/.test(cleaned)) out.push({ type: "dateInterest", strength: 0.65 });
    return out;
  }

  function addSignals(st, charId, signals, turn, atAbs, sceneTurn) {
    var list = st.playerSignals[charId] || [];
    var added = [];
    signals.forEach(function (g) {
      if (!g || !SIGNAL_SET[g.type]) return;
      var strength = clamp(finiteNum(g.strength, NaN), 0, 1);
      if (!isFinite(strength)) return;
      var rec = {
        type: g.type, strength: strength, turn: turn, atAbs: atAbs, sceneTurn: sceneTurn,
        replySeq: g.replySeq == null ? null : g.replySeq,
        source: g.source || "model"
      };
      list.push(rec);
      added.push({ type: rec.type, strength: rec.strength });
    });
    list = list.filter(function (g) { return turn - intNum(g.turn, turn) <= CONFIG.signalTtlTurns; });
    if (list.length > CONFIG.maxSignalsPerChar) list = list.slice(list.length - CONFIG.maxSignalsPerChar);
    if (list.length) st.playerSignals[charId] = list; else delete st.playerSignals[charId];
    return added;
  }

  function addRuleSignals(s, charIds, text, turn, opts) {
    opts = opts || {};
    var signals = detectPlayerSignals(text);
    if (!signals.length) return [];
    var st = getState(s);
    var turnN = Math.max(0, intNum(turn, st.turn));
    var atAbs = opts.atAbs != null ? opts.atAbs : ((Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0);
    var sceneTurn = max(0, intNum(opts.sceneTurn, 0));
    var seen = {};
    var allAdded = [];
    arr(charIds).forEach(function (cid) {
      if (!cid || seen[cid] || !charExistsInState(s, cid)) return;
      seen[cid] = true;
      var added = addSignals(st, cid, signals.map(function (g) {
        return { type: g.type, strength: g.strength, replySeq: null, source: "rule" };
      }), turnN, atAbs, sceneTurn);
      allAdded = allAdded.concat(added);
      resolvePending(s, cid, signals, turnN);
    });
    return allAdded;
  }

  function signalStrength(signals, types) {
    var max = 0;
    arr(signals).forEach(function (g) {
      if (types.indexOf(g.type) >= 0) max = Math.max(max, clamp01(g.strength, 0));
    });
    return max;
  }

  function resolvePending(s, charId, signals, turn) {
    var st = getState(s);
    var resolved = [];
    var rejectStrength = signalStrength(signals, ["rejection", "distance", "pause", "leave"]);
    var acceptStrength = signalStrength(signals, ["warmth", "initiative", "flirtation"]);
    st.recent.forEach(function (e) {
      if (!e || e.charId !== charId || e.status !== "pending_response") return;
      if (intNum(e.turn, turn) >= turn) return;
      var next = null, by = null;
      if (rejectStrength >= CONFIG.pendingRejectThreshold) {
        next = "rejected"; by = "player_signal_rejection";
      } else if (acceptStrength >= CONFIG.pendingAcceptThreshold) {
        next = "accepted"; by = "player_signal_acceptance";
      } else {
        next = "cancelled"; by = "no_clear_response";
      }
      e.status = next;
      e.resolvedTurn = turn;
      e.resolvedBy = by;
      resolved.push({ actionId: e.actionId, turn: e.turn, status: next, resolvedBy: by });
    });
    return resolved;
  }

  function validateMeta(meta, opts) {
    opts = opts || {};
    var errors = [], dropped = [];
    var result = {
      hasMeta: !!meta,
      valid: false,
      version: null,
      chosenActionId: null,
      ignoredActionChoice: null,
      actionIntent: "",
      playerSignals: [],
      errors: errors,
      droppedSignals: dropped
    };
    if (meta == null) {
      if (!opts.silentMissing) errors.push("回复没有元数据（按正文正常处理）");
      return result;
    }
    if (typeof meta !== "object" || Array.isArray(meta)) {
      errors.push("元数据不是对象");
      return result;
    }
    result.version = meta.version;
    if (meta.version !== 1) {
      errors.push("不支持的元数据版本：" + str(meta.version));
      return result;
    }
    result.valid = true;
    // 模型不再决定动作/事件 id：旧字段即使出现也只记录并忽略，绝不入账
    if (meta.chosenActionId != null && meta.chosenActionId !== "" && meta.chosenActionId !== "none") {
      result.ignoredActionChoice = str(meta.chosenActionId).slice(0, 60);
    }
    if (meta.actionIntent != null) result.actionIntent = str(meta.actionIntent).slice(0, CONFIG.actionIntentMaxLen);

    if (meta.playerSignals != null && !Array.isArray(meta.playerSignals)) {
      errors.push("playerSignals 不是数组，已忽略");
    } else if (Array.isArray(meta.playerSignals)) {
      var byType = {};
      meta.playerSignals.slice(0, 30).forEach(function (g) {
        if (!g || typeof g !== "object" || Array.isArray(g)) { dropped.push("信号条目不是对象"); return; }
        if (!SIGNAL_SET[g.type]) { dropped.push("未知信号类型：" + str(g.type).slice(0, 30)); return; }
        if (typeof g.strength !== "number" || !isFinite(g.strength)) { dropped.push("信号强度不是有限数值：" + g.type); return; }
        var strength = clamp(g.strength, 0, 1);
        if (!byType[g.type] || strength > byType[g.type].strength) byType[g.type] = { type: g.type, strength: strength };
      });
      result.playerSignals = SIGNAL_TYPES.filter(function (t) { return byType[t]; }).map(function (t) { return byType[t]; });
    }
    dropped.forEach(function (d) { if (errors.indexOf(d) < 0) errors.push(d); });
    return result;
  }

  function recordSelected(s, charId, actionInfo, opts) {
    if (!actionInfo || !actionInfo.id) return null;
    var st = getState(s);
    var lib = libraryById();
    var def = lib[actionInfo.id];
    if (!def && actionInfo.category) {
      // 动作包在动作已抽取后被卸载/停用时，用本轮已保存的动作快照完成入账，不打断当前回合
      def = {
        id: str(actionInfo.id),
        name: str(actionInfo.name) || str(actionInfo.id),
        category: (CATEGORIES.indexOf(actionInfo.category) >= 0) ? actionInfo.category : "daily",
        intent: str(actionInfo.intent),
        description: str(actionInfo.description),
        interaction: actionInfo.interaction === "response" ? "response" : "none"
      };
    }
    if (!def) return null;
    var turn = Math.max(0, intNum(opts.turn != null ? opts.turn : actionInfo.turn, st.turn));
    var replySeq = opts.replySeq == null ? null : Math.max(0, intNum(opts.replySeq, 0));
    var decisionKey = actionInfo.decisionKey ? str(actionInfo.decisionKey).slice(0, 200) : null;
    for (var i = st.recent.length - 1; i >= 0; i--) {
      var e = st.recent[i];
      if (!e || e.charId !== charId || e.actionId !== def.id) continue;
      if (decisionKey && e.decisionKey === decisionKey) {
        if (e.replySeq == null && replySeq != null) e.replySeq = replySeq;
        return e;
      }
      if (!decisionKey && intNum(e.turn, -1) === turn && e.replySeq === replySeq) return e;
    }
    var entry = {
      charId: charId,
      actionId: def.id,
      category: def.category,
      packId: def.packId || actionInfo.packId || null,
      atAbs: opts.atAbs != null ? opts.atAbs : ((Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0),
      sceneTurn: max(0, intNum(opts.sceneTurn, 0)),
      turn: turn,
      replySeq: replySeq,
      status: def.interaction === "response" ? "pending_response" : "initiated",
      actionIntent: str(actionInfo.intent || def.intent || def.description).slice(0, CONFIG.actionIntentMaxLen),
      resolvedTurn: null,
      resolvedBy: null,
      source: opts.source || "pool"
    };
    if (decisionKey) entry.decisionKey = decisionKey;
    if (actionInfo.eventId) entry.eventId = actionInfo.eventId;
    st.recent.push(entry);
    if (st.recent.length > CONFIG.maxRecent) st.recent = st.recent.slice(st.recent.length - CONFIG.maxRecent);
    return entry;
  }

  /* 模型回复落库后统一入口：只处理玩家信号 + 幂等记录 JS 已选动作。 */
  function applyMeta(s, charId, meta, req, opts) {
    opts = opts || {};
    var st = getState(s);
    var turn = opts.turn != null ? intNum(opts.turn, st.turn) : (req && req.actionTurn != null ? intNum(req.actionTurn, st.turn) : st.turn);
    turn = Math.max(0, turn);
    var validation = validateMeta(meta, { silentMissing: !!opts.silentMissing });
    var replySeq = opts.replySeq != null ? opts.replySeq : (req && req.replySeq != null ? req.replySeq : null);
    if (replySeq != null) replySeq = Math.max(0, intNum(replySeq, 0));
    var atAbs = opts.atAbs != null ? opts.atAbs : ((Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0);
    var sceneTurn = max(0, intNum(opts.sceneTurn != null ? opts.sceneTurn : ((s && s.scene && s.scene.turns) || 0), 0));

    if (replySeq != null) {
      // 只替换这条模型回复带来的信号；玩家原话触发的规则信号(replySeq=null)保留
      var cur = (st.playerSignals[charId] || []).filter(function (g) { return g.replySeq !== replySeq; });
      if (cur.length) st.playerSignals[charId] = cur; else delete st.playerSignals[charId];
    }

    var resolved = resolvePending(s, charId, validation.playerSignals, turn);
    var signalsAdded = [];
    if (validation.valid && validation.playerSignals.length) {
      signalsAdded = addSignals(st, charId, validation.playerSignals.map(function (g) {
        return { type: g.type, strength: g.strength, replySeq: replySeq, source: "model" };
      }), turn, atAbs, sceneTurn);
    }

    var applied = null;
    var actionInfo = req && req.turnContext && req.turnContext.action ? req.turnContext.action : null;
    if (actionInfo && actionInfo.charId === charId) {
      applied = recordSelected(s, charId, actionInfo, { turn: turn, replySeq: replySeq, atAbs: atAbs, sceneTurn: sceneTurn });
    }

    st.lastMeta[charId] = {
      turn: turn, atAbs: atAbs, hasMeta: validation.hasMeta, valid: validation.valid,
      error: validation.errors.join("；"),
      chosenActionId: null,
      ignoredActionChoice: validation.ignoredActionChoice || null,
      signalCount: signalsAdded.length,
      signals: validation.playerSignals.map(function (g) { return { type: g.type, strength: g.strength }; })
    };

    return {
      ok: true,
      validation: validation,
      applied: applied,
      action: applied,
      resolved: resolved,
      signalsAdded: signalsAdded,
      actions: st.recent.filter(function (e) { return e.charId === charId; }).slice(-8)
    };
  }

  function recentActions(s, charId, limit) {
    var list = getState(s).recent.filter(function (e) { return e.charId === charId; });
    if (limit != null) list = list.slice(-Math.max(0, limit));
    return list;
  }

  function debugSnapshot(s, opts) {
    opts = opts || {};
    var chars = (Game.State && Game.State.allChars) ? Game.State.allChars() : [];
    return chars.map(function (c) {
      var cid = c.id;
      var ev = evaluate(s, cid, { turn: opts.turn, interaction: opts.interaction });
      return {
        charId: cid,
        name: (Game.State && Game.State.charName) ? Game.State.charName(cid) : cid,
        evaluation: ev,
        recent: recentActions(s, cid, 6).reverse(),
        recentMeta: getState(s).lastMeta[cid] || null,
        lastSelection: getState(s).lastSelection[cid] || null,
        characterProfile: ev.characterProfile || null,
        characterProfileExplicit: !!ev.characterProfileExplicit,
        allRecent: (opts.allRecent != null ? opts.allRecent : 10)
      };
    });
  }

  /* 专属剧情动作成功提交后记录已选动作（仅用于动作池近期去重/重复惩罚；不推进互动回合、不改 activeInteraction） */
  function recordStorySelection(s, actionInfo, opts) {
    if (!actionInfo || !actionInfo.id || !actionInfo.charId) return null;
    opts = opts || {};
    return recordSelected(s, actionInfo.charId, actionInfo, Object.assign({}, opts, { source: "story" }));
  }

  return {
    DIMS: DIMS,
    SIGNAL_TYPES: SIGNAL_TYPES,
    CONFIG: CONFIG,
    defaultState: defaultActionState,
    validateLibrary: validateLibrary,
    normalizeState: normalizeState,
    getState: getState,
    parsePersonalityTraits: parsePersonalityTraits,
    traitsFor: traitsFor,
    statsFor: statsFor,
    decayedSignals: decayedSignals,
    emotionProfile: emotionProfile,
    detectPlayerSignals: detectPlayerSignals,
    addSignals: addSignals,
    addRuleSignals: addRuleSignals,
    evaluate: evaluate,
    selectForTurn: selectForTurn,
    recordStorySelection: recordStorySelection,
    validateMeta: validateMeta,
    applyMeta: applyMeta,
    recentActions: recentActions,
    recentRejection: recentRejection,
    actionLabel: actionLabel,
    categoryLabel: categoryLabel,
    debugSnapshot: debugSnapshot
  };
})();
