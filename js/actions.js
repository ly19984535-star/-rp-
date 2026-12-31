/* 动作系统核心（Action System）
 *
 * 设计边界：
 *   - JS 负责硬筛选、Utility 评分、候选白名单、元数据校验、状态与信号持久化；
 *   - 模型只在同一次大世界请求内选择候选动作并用尾部元数据报告，不新增模型调用；
 *   - 模型只能给 chosenActionId / actionIntent / playerSignals，不能改数值、flag、witnesses 或时间；
 *   - 动作记录只写入 state.actionState，不进入 log / 不改变 witnesses / 不推进时段。
 */
window.Game = window.Game || {};

Game.Actions = (function () {
  var DIMS = ["relationship", "context", "personality", "emotion", "playerSignal", "freshness"];
  var SIGNAL_TYPES = [
    "warmth", "flirtation", "initiative", "rejection", "distance",
    "vulnerability", "jealousy", "comfortSeeking", "conflict", "dateInterest"
  ];
  var SIGNAL_SET = {};
  SIGNAL_TYPES.forEach(function (t) { SIGNAL_SET[t] = true; });
  var CATEGORIES = ["daily", "emotion", "relationship", "intimacy"];
  var STATUSES = ["initiated", "pending_response", "accepted", "rejected", "cancelled"];
  var TRAITS = ["outgoing", "playful", "warm", "assertive", "expressive", "cautious"];

  var CONFIG = {
    maxCandidates: 4,
    minCandidateScore: 0.34,
    maxRecent: 40,
    maxSignalsPerChar: 8,
    signalTtlTurns: 5,
    signalDecay: 0.6,
    rejectionWindowTurns: 2,
    rejectionSuppressThreshold: 0.35,
    pendingAcceptThreshold: 0.55,
    pendingRejectThreshold: 0.4,
    selectionJitter: 0.05,
    actionIntentMaxLen: 160
  };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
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
    DIMS.forEach(function (d) { o[d] = 1 / n; });
    return o;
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

  function normalizeDef(raw, issues, seen) {
    if (!raw || typeof raw !== "object") {
      issues.push("动作定义不是对象，已跳过");
      return null;
    }
    var id = str(raw.id).trim();
    if (!id) {
      issues.push("动作缺少 id，已跳过");
      return null;
    }
    if (seen[id]) {
      issues.push("动作 id 重复，已跳过后一个：" + id);
      return null;
    }
    seen[id] = true;

    var rawWeights = (raw.considerations && typeof raw.considerations === "object") ? raw.considerations : null;
    var weights = {}, sum = 0, badWeight = false;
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
      intent: str(raw.intent),
      enabled: raw.enabled !== false,
      interaction: interaction,
      requirements: req,
      cooldownTurns: clamp(intNum(raw.cooldownTurns, 2), 0, 20),
      repeatPenalty: clamp(finiteNum(raw.repeatPenalty, 0.24), 0, 1),
      considerations: weights,
      context: cleanContext(raw.context),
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

  /* 返回归一化后的动作库；非法定义不会进入运行库。 */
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

  function library() { return validateLibrary((window.GameData && GameData.actions) || []).actions; }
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
    return { turn: 0, recent: [], playerSignals: {}, lastMeta: {} };
  }

  function ensureState(s) {
    if (!s) return defaultActionState();
    if (!s.actionState || typeof s.actionState !== "object") s.actionState = defaultActionState();
    var as = s.actionState;
    if (!Array.isArray(as.recent)) as.recent = [];
    if (!as.playerSignals || typeof as.playerSignals !== "object" || Array.isArray(as.playerSignals)) as.playerSignals = {};
    if (!as.lastMeta || typeof as.lastMeta !== "object" || Array.isArray(as.lastMeta)) as.lastMeta = {};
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

  /* 旧档补齐、坏字段裁剪；不会依赖全局 state 已初始化。 */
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
      if (!charExistsInState(p, cid) || !lib[aid]) return;
      var st = STATUSES.indexOf(e.status) >= 0 ? e.status : "initiated";
      var entry = {
        charId: cid,
        actionId: aid,
        category: lib[aid].category,
        atAbs: Math.max(0, intNum(e.atAbs, 0)),
        sceneTurn: Math.max(0, intNum(e.sceneTurn, 0)),
        turn: Math.max(0, intNum(e.turn, 0)),
        replySeq: e.replySeq == null ? null : Math.max(0, intNum(e.replySeq, 0)),
        status: st,
        actionIntent: str(e.actionIntent).slice(0, CONFIG.actionIntentMaxLen),
        resolvedTurn: e.resolvedTurn == null ? null : Math.max(0, intNum(e.resolvedTurn, 0)),
        resolvedBy: e.resolvedBy ? str(e.resolvedBy) : null
      };
      if (entry.turn > turn) entry.turn = turn;
      recent.push(entry);
    });
    if (recent.length > CONFIG.maxRecent) recent = recent.slice(recent.length - CONFIG.maxRecent);
    var sigsOut = {};
    var rawSigs = (as.playerSignals && typeof as.playerSignals === "object" && !Array.isArray(as.playerSignals)) ? as.playerSignals : {};
    Object.keys(rawSigs).forEach(function (cid) {
      if (!charExistsInState(p, cid) || !Array.isArray(rawSigs[cid])) return;
      var list = [];
      rawSigs[cid].forEach(function (g) {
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
          replySeq: g.replySeq == null ? null : Math.max(0, intNum(g.replySeq, 0))
        });
      });
      if (list.length > CONFIG.maxSignalsPerChar) list = list.slice(list.length - CONFIG.maxSignalsPerChar);
      if (list.length) sigsOut[cid] = list;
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
        chosenActionId: lm.chosenActionId && lib[lm.chosenActionId] ? lm.chosenActionId : null,
        signalCount: Math.max(0, intNum(lm.signalCount, 0)),
        signals: arr(lm.signals).slice(0, 12).map(function (x) {
          return { type: SIGNAL_SET[x && x.type] ? x.type : "", strength: clamp01(x && x.strength, 0) };
        }).filter(function (x) { return x.type; })
      };
    });
    p.actionState = { turn: turn, recent: recent, playerSignals: sigsOut, lastMeta: lastOut };
  }

  function getState(s) { return ensureState(s); }

  /* ---------- 性格/情绪/信号/关系 ---------- */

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
    var st = (Game.State && Game.State.charStatsOf) ? Game.State.charStatsOf(charId) : {};
    return {
      affection: clamp(finiteNum(st.affection, 0), 0, 100),
      trust: clamp(finiteNum(st.trust, 0), 0, 100)
    };
  }

  function relationshipScore(def, stats) {
    var aff = clamp(stats.affection / 100, 0, 1);
    var trust = clamp(stats.trust / 100, 0, 1);
    var req = def.requirements || {};
    if (def.category === "intimacy") {
      var floorA = clamp((req.minAffection || 0) / 100, 0, 0.95);
      var floorT = clamp((req.minTrust || 0) / 100, 0, 0.95);
      var na = clamp((aff - floorA) / Math.max(0.15, 1 - floorA), 0, 1);
      var nt = clamp((trust - floorT) / Math.max(0.15, 1 - floorT), 0, 1);
      return clamp(0.15 + 0.55 * na + 0.30 * nt, 0, 1);
    }
    if (def.category === "relationship") return clamp(0.2 + 0.45 * aff + 0.35 * trust, 0, 1);
    if (def.category === "emotion") return clamp(0.35 + 0.35 * aff + 0.30 * trust, 0, 1);
    return clamp(0.45 + 0.25 * aff + 0.30 * trust, 0, 1);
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

  function personalityScore(traits, def) {
    var pref = def.personalityPref || {};
    var keys = Object.keys(pref);
    if (!keys.length) return 0.5;
    var sum = 0, wsum = 0;
    keys.forEach(function (k) {
      var w = pref[k];
      if (TRAITS.indexOf(k) < 0 || !isFinite(w) || w <= 0) return;
      var val = traits[k] != null ? traits[k] : 0.5;
      sum += val * w;
      wsum += w;
    });
    return wsum > 0 ? clamp(sum / wsum, 0, 1) : 0.5;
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
        replySeq: g.replySeq == null ? null : g.replySeq
      });
    });
    var agg = {};
    list.forEach(function (g) {
      agg[g.type] = Math.max(agg[g.type] || 0, g.strength);
    });
    return { list: list, agg: agg, byType: agg };
  }

  function emotionProfile(s, charId, decayed) {
    var ps = (s && s.playerStats) || {};
    var stress = clamp(finiteNum(ps.stress, 20) / 100, 0, 1);
    var stamina = clamp(finiteNum(ps.stamina, 70) / 100, 0, 1);
    var agg = decayed.agg || {};
    var g = function (k) { return clamp01(agg[k], 0); };
    var calm = clamp(1 - stress * 0.8 + stamina * 0.2 - Math.max(g("conflict"), g("rejection")) * 0.25, 0, 1);
    var tense = clamp(0.15 + stress * 0.45 + g("conflict") * 0.55 + g("rejection") * 0.45 + g("distance") * 0.25, 0, 1);
    var tender = clamp(0.4 + g("warmth") * 0.35 + g("vulnerability") * 0.25 + g("comfortSeeking") * 0.25 - g("conflict") * 0.2, 0, 1);
    var playful = clamp(0.38 + g("flirtation") * 0.3 + g("warmth") * 0.15 + g("initiative") * 0.1 - g("conflict") * 0.25 - g("rejection") * 0.25, 0, 1);
    var romantic = clamp(0.25 + g("flirtation") * 0.5 + g("dateInterest") * 0.35 + g("warmth") * 0.15 - g("rejection") * 0.5 - g("distance") * 0.4 - g("conflict") * 0.3, 0, 1);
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
    return clamp(score, 0, 1);
  }

  function freshnessInfo(def, charId, turn, recent) {
    var lastSame = null, categoryRecent = 0;
    recent.forEach(function (e) {
      if (!e || e.charId !== charId) return;
      var age = turn - intNum(e.turn, turn);
      if (age < 0 || age > 8) return;
      if (e.actionId === def.id) {
        if (!lastSame || intNum(e.turn, -1) > intNum(lastSame.turn, -1)) lastSame = e;
      } else if (e.category === def.category && age <= 4) {
        categoryRecent += 1;
      }
    });
    var penalty = 0, sameAge = null;
    if (lastSame) {
      sameAge = turn - intNum(lastSame.turn, turn);
      if (sameAge < def.cooldownTurns) penalty = def.repeatPenalty;
      else if (sameAge < def.cooldownTurns + 2) penalty = def.repeatPenalty * 0.5;
    }
    var freshness = clamp(1 - categoryRecent * 0.12 - (lastSame && sameAge != null && sameAge <= 3 ? 0.12 : 0), 0.1, 1);
    return {
      score: freshness,
      penalty: clamp(penalty, 0, 0.85),
      sameActionAge: sameAge,
      sameActionRecent: !!lastSame,
      categoryRecent: categoryRecent
    };
  }

  function recentRejection(s, charId, turn) {
    var dec = decayedSignals(s, charId, turn);
    var hit = null;
    dec.list.forEach(function (g) {
      if ((g.type === "rejection" || g.type === "distance") && g.age <= CONFIG.rejectionWindowTurns && g.rawStrength >= CONFIG.rejectionSuppressThreshold) {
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

  function hardFilter(s, charId, def, presentIds, turn) {
    var reasons = [];
    var stats = statsFor(s, charId);
    if (!Game.State || !Game.State.charById(charId)) reasons.push("角色不存在");
    if (presentIds.indexOf(charId) < 0) reasons.push("角色不在场");
    if (!def.enabled) reasons.push("动作已停用");
    if (s && s.chat && s.chat.channel === "phone") reasons.push("手机私聊不接入动作");
    var req = def.requirements || {};
    if (req.minAffection != null && stats.affection < req.minAffection) reasons.push("好感未达到 " + req.minAffection);
    if (req.minTrust != null && stats.trust < req.minTrust) reasons.push("信任未达到 " + req.minTrust);
    if (req.maxAffection != null && stats.affection > req.maxAffection) reasons.push("好感超过上限 " + req.maxAffection);
    if (req.maxTrust != null && stats.trust > req.maxTrust) reasons.push("信任超过上限 " + req.maxTrust);
    if (def.category === "intimacy") {
      var rej = recentRejection(s, charId, turn);
      if (rej) reasons.push("玩家最近明确拒绝或保持距离（" + rej.type + "）");
      if (hasRejectedAction(s, charId, def.id, turn)) reasons.push("该亲密动作最近被拒绝");
    }
    return { reasons: reasons, stats: stats };
  }

  function resolveTurn(s, opts) {
    var st = getState(s);
    var o = opts || {};
    if (o.actionTurn != null) return Math.max(0, intNum(o.actionTurn, st.turn));
    if (o.turn != null) return Math.max(0, intNum(o.turn, st.turn));
    return st.turn;
  }

  /* 评分与候选选择；trace 包含每个动作的六维分、排除原因、重复惩罚与最终分。 */
  function evaluate(s, charId, opts) {
    opts = opts || {};
    var st = getState(s);
    var turn = resolveTurn(s, opts);
    var mode = (opts.channel === "phone" || (s && s.chat && s.chat.channel === "phone")) ? "phone" : "world";
    var presentIds = (Game.State && Game.State.presentIds) ? Game.State.presentIds(s || undefined) : [];
    var present = presentIds.indexOf(charId) >= 0;
    var lib = library();
    var dec = decayedSignals(s, charId, turn);
    var profile = emotionProfile(s || {}, charId, dec);
    var traits = traitsFor(s, charId);
    var recent = st.recent;
    var rng = typeof opts.rand === "function" ? opts.rand : Math.random;
    var trace = [], eligible = [];

    lib.forEach(function (def) {
      var hf = hardFilter(s || {}, charId, def, presentIds, turn);
      var reasons = hf.reasons.slice();
      if (mode === "phone" && reasons.indexOf("手机私聊不接入动作") < 0) reasons.push("手机私聊不接入动作");
      var breakdown = {
        relationship: relationshipScore(def, hf.stats),
        context: contextScore(s || {}, charId, def, presentIds),
        personality: personalityScore(traits, def),
        emotion: emotionScore(profile, def),
        playerSignal: signalScore(def, dec),
        freshness: 1
      };
      var fr = freshnessInfo(def, charId, turn, recent);
      breakdown.freshness = fr.score;
      var weights = def.considerations || defaultWeights();
      var baseScore = 0;
      DIMS.forEach(function (d) { baseScore += (breakdown[d] || 0) * (weights[d] || 0); });
      var finalScore = clamp(baseScore - fr.penalty, 0, 1);
      var ok = reasons.length === 0;
      var row = {
        id: def.id, name: def.name, category: def.category,
        ok: ok, reasons: reasons,
        breakdown: breakdown,
        weights: weights,
        baseScore: baseScore,
        repeatPenalty: fr.penalty,
        penalty: fr.penalty,
        finalScore: finalScore,
        threshold: CONFIG.minCandidateScore,
        sameActionAge: fr.sameActionAge,
        sameActionRecent: fr.sameActionRecent,
        categoryRecent: fr.categoryRecent,
        selected: false
      };
      trace.push(row);
      if (ok && finalScore >= CONFIG.minCandidateScore) eligible.push({ row: row, def: def });
    });

    eligible.forEach(function (item, idx) {
      var jitter = (clamp01(rng(), 0.5) - 0.5) * CONFIG.selectionJitter;
      item._order = item.row.finalScore + jitter;
      item._idx = idx;
    });
    eligible.sort(function (a, b) {
      if (Math.abs(b._order - a._order) > 1e-9) return b._order - a._order;
      if (Math.abs(b.row.finalScore - a.row.finalScore) > 1e-9) return b.row.finalScore - a.row.finalScore;
      return a._idx - b._idx;
    });
    eligible = eligible.slice(0, CONFIG.maxCandidates);
    var candidates = eligible.map(function (item) {
      item.row.selected = true;
      var def = item.def;
      return {
        id: def.id, name: def.name, category: def.category,
        description: def.description, intent: def.intent,
        score: item.row.finalScore,
        breakdown: item.row.breakdown,
        needsResponse: def.interaction === "response"
      };
    });

    return {
      charId: charId,
      turn: turn,
      mode: mode,
      present: present,
      presentIds: presentIds,
      eligibleCount: candidates.length,
      candidates: candidates,
      trace: trace,
      signals: dec.agg,
      signalList: dec.list,
      traits: traits,
      emotion: profile,
      stats: statsFor(s, charId)
    };
  }

  function candidatesFor(s, charId, opts) {
    return evaluate(s, charId, opts).candidates;
  }

  /* ---------- 元数据校验与持久化 ---------- */

  function candidateIdsOf(req) {
    var list = req && req.actionCandidates ? req.actionCandidates : [];
    var out = [];
    list.forEach(function (c) {
      if (typeof c === "string" && c) out.push(c);
      else if (c && typeof c.id === "string" && c.id) out.push(c.id);
    });
    return out;
  }

  function validateMeta(meta, candidateIds, opts) {
    opts = opts || {};
    var errors = [], dropped = [];
    var result = {
      hasMeta: !!meta,
      valid: false,
      version: null,
      chosenActionId: null,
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

    var ids = Array.isArray(candidateIds) ? candidateIds.slice() : [];
    var rawChosen = meta.chosenActionId;
    if (rawChosen == null || rawChosen === "" || rawChosen === "none") {
      result.chosenActionId = null;
    } else if (typeof rawChosen !== "string" || ids.indexOf(rawChosen) < 0) {
      errors.push("chosenActionId 不在本轮候选白名单，已忽略：" + str(rawChosen).slice(0, 60));
      result.chosenActionId = null;
    } else {
      result.chosenActionId = rawChosen;
    }

    result.actionIntent = (typeof meta.actionIntent === "string" ? meta.actionIntent : "").trim().slice(0, CONFIG.actionIntentMaxLen);

    if (meta.playerSignals != null && !Array.isArray(meta.playerSignals)) {
      errors.push("playerSignals 不是数组，已忽略");
    } else if (Array.isArray(meta.playerSignals)) {
      var byType = {};
      meta.playerSignals.slice(0, 30).forEach(function (g) {
        if (!g || typeof g !== "object" || Array.isArray(g)) {
          dropped.push("信号条目不是对象");
          return;
        }
        if (!SIGNAL_SET[g.type]) {
          dropped.push("未知信号类型：" + str(g.type).slice(0, 30));
          return;
        }
        if (typeof g.strength !== "number" || !isFinite(g.strength)) {
          dropped.push("信号强度不是有限数值：" + g.type);
          return;
        }
        var strength = clamp(g.strength, 0, 1);
        if (!byType[g.type] || strength > byType[g.type].strength) {
          byType[g.type] = { type: g.type, strength: strength };
        }
      });
      result.playerSignals = SIGNAL_TYPES.filter(function (t) { return byType[t]; }).map(function (t) { return byType[t]; });
    }
    dropped.forEach(function (d) { if (errors.indexOf(d) < 0) errors.push(d); });
    return result;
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
    var rejectStrength = signalStrength(signals, ["rejection", "distance"]);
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

  /* 统一入口：Scheduler.say / UI.onRetry / UI.onRegen 成功后都调用这里。
   * 同一 replySeq 的记录与信号会先移除再写入，因此重试/重新生成不会重复结算。
   */
  function applyMeta(s, charId, meta, req, opts) {
    opts = opts || {};
    var st = ensureState(s);
    var turn = opts.turn != null ? intNum(opts.turn, st.turn) : (req && req.actionTurn != null ? intNum(req.actionTurn, st.turn) : st.turn);
    turn = Math.max(0, turn);
    var candidateIds = candidateIdsOf(req);
    var validation = validateMeta(meta, candidateIds, { silentMissing: !!opts.silentMissing });
    var replySeq = opts.replySeq != null ? opts.replySeq : (req && req.replySeq != null ? req.replySeq : null);
    var atAbs = opts.atAbs != null ? opts.atAbs : ((Game.State && Game.State.absSlot) ? Game.State.absSlot(s) : 0);
    var sceneTurn = (s && s.scene && s.scene.turns != null) ? intNum(s.scene.turns, 0) : 0;

    if (replySeq != null) {
      st.recent = st.recent.filter(function (e) { return !(e.charId === charId && e.replySeq === replySeq); });
      var cur = st.playerSignals[charId] || [];
      cur = cur.filter(function (g) { return g.replySeq !== replySeq; });
      if (cur.length) st.playerSignals[charId] = cur; else delete st.playerSignals[charId];
    }

    var resolved = resolvePending(s, charId, validation.playerSignals, turn);

    var signalsAdded = [];
    if (validation.valid && validation.playerSignals.length) {
      var list = st.playerSignals[charId] || [];
      validation.playerSignals.forEach(function (g) {
        list.push({ type: g.type, strength: g.strength, turn: turn, atAbs: atAbs, sceneTurn: sceneTurn, replySeq: replySeq });
        signalsAdded.push({ type: g.type, strength: g.strength });
      });
      list = list.filter(function (g) { return turn - intNum(g.turn, turn) <= CONFIG.signalTtlTurns; });
      if (list.length > CONFIG.maxSignalsPerChar) list = list.slice(list.length - CONFIG.maxSignalsPerChar);
      if (list.length) st.playerSignals[charId] = list; else delete st.playerSignals[charId];
    }

    var applied = null;
    if (validation.valid && validation.chosenActionId) {
      var defs = libraryById();
      var def = defs[validation.chosenActionId];
      if (def) {
        applied = {
          charId: charId, actionId: def.id, category: def.category,
          atAbs: atAbs, sceneTurn: sceneTurn, turn: turn,
          replySeq: replySeq,
          status: def.interaction === "response" ? "pending_response" : "initiated",
          actionIntent: validation.actionIntent,
          resolvedTurn: null,
          resolvedBy: null
        };
        st.recent.push(applied);
        if (st.recent.length > CONFIG.maxRecent) st.recent = st.recent.slice(st.recent.length - CONFIG.maxRecent);
      }
    }

    st.lastMeta[charId] = {
      turn: turn, atAbs: atAbs, hasMeta: validation.hasMeta, valid: validation.valid,
      error: validation.errors.join("；"),
      chosenActionId: validation.chosenActionId,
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
      var ev = evaluate(s, cid, { rand: function () { return 0.5; } });
      return {
        charId: cid,
        name: (Game.State && Game.State.charName) ? Game.State.charName(cid) : cid,
        evaluation: ev,
        recent: recentActions(s, cid, 6).reverse(),
        recentMeta: getState(s).lastMeta[cid] || null,
        allRecent: (opts.allRecent != null ? opts.allRecent : 10)
      };
    });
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
    decayedSignals: decayedSignals,
    evaluate: evaluate,
    candidatesFor: candidatesFor,
    validateMeta: validateMeta,
    applyMeta: applyMeta,
    recentActions: recentActions,
    recentRejection: recentRejection,
    actionLabel: actionLabel,
    categoryLabel: categoryLabel,
    debugSnapshot: debugSnapshot
  };
})();
