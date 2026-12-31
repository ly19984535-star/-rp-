/* 角色行为画像（Behavior Profile）读取与角色亲和度计算
 * 只读角色卡扩展字段 data.extensions.shiguang.behaviorProfile；缺失时全维度 0.5（中性）。
 * 只影响软评分，不参与硬性准入、不赋予任何同意/权限。
 */
(function (global) {
  "use strict";
  var Game = global.Game = global.Game || {};
  var R = (Game.ContentRules) || {};
  var DIMS = R.BEHAVIOR_DIMS || [];

  function finiteNum(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function clamp01(v, d) { return clamp(finiteNum(v, d == null ? 0.5 : d), 0, 1); }

  function defaultProfile() {
    var out = {};
    DIMS.forEach(function (d) { out[d.key] = R.BEHAVIOR_DEFAULT != null ? R.BEHAVIOR_DEFAULT : 0.5; });
    return out;
  }

  function sanitizeProfile(raw) {
    var base = defaultProfile();
    var out = {};
    var issues = [];
    var explicit = false;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      DIMS.forEach(function (d) {
        var k = d.key;
        if (!Object.prototype.hasOwnProperty.call(raw, k)) { out[k] = base[k]; return; }
        var v = raw[k];
        if (typeof v === "number" && isFinite(v)) {
          explicit = true;
          if (v < 0 || v > 1) {
            issues.push(k + " 超出 0~1，已夹取");
            out[k] = clamp(v, 0, 1);
          } else out[k] = v;
        } else {
          explicit = true;
          issues.push(k + " 不是有效数字，已回退中性 0.5");
          out[k] = base[k];
        }
      });
    } else {
      DIMS.forEach(function (d) { out[d.key] = base[d.key]; });
    }
    return { profile: out, explicit: explicit, issues: issues };
  }

  function charCardFor(s, charId) {
    if (Game.State && Game.State.charById) {
      try { var c = Game.State.charById(charId); if (c && c.data) return c.data; } catch (e) {}
    }
    if (s && s.charCards && s.charCards[charId] && s.charCards[charId].data) return s.charCards[charId].data;
    if (typeof window !== "undefined" && window.GameData && Array.isArray(GameData.characters)) {
      for (var i = 0; i < GameData.characters.length; i++) {
        if (GameData.characters[i] && GameData.characters[i].id === charId && GameData.characters[i].data) return GameData.characters[i].data;
      }
    }
    return null;
  }

  function rawProfileOfChar(charData) {
    if (!charData || typeof charData !== "object") return null;
    var ext = charData.extensions && charData.extensions.shiguang;
    if (ext && ext.behaviorProfile != null) return ext.behaviorProfile;
    if (charData.behaviorProfile != null) return charData.behaviorProfile;
    return null;
  }

  function profileForCharId(s, charId) {
    var data = charCardFor(s, charId);
    var res = sanitizeProfile(rawProfileOfChar(data));
    res.characterId = charId;
    return res;
  }

  /* 角色亲和度：仅使用条目 characterAffinity 中声明的画像维度。
   * 每条 { target: 0~1, weight: 0~1(可选，默认 1) }；对声明维度按 weight 归一加权平均。
   * 没有任何声明 → null（调用方按中性/旧逻辑处理）。 */
  function affinityScore(profile, affinity) {
    if (!affinity || typeof affinity !== "object" || Array.isArray(affinity)) return null;
    var prof = profile || defaultProfile();
    var sum = 0, wsum = 0, count = 0;
    DIMS.forEach(function (d) {
      var a = affinity[d.key];
      if (!a || typeof a !== "object" || Array.isArray(a)) return;
      var target = finiteNum(a.target, NaN);
      if (!isFinite(target)) return;
      target = clamp(target, 0, 1);
      var w = a.weight == null ? 1 : finiteNum(a.weight, 0);
      if (!isFinite(w) || w <= 0) return;
      var p = clamp01(prof[d.key], 0.5);
      var fit = 1 - Math.abs(p - target);
      sum += fit * w;
      wsum += w;
      count += 1;
    });
    if (!count || wsum <= 0) return null;
    return { score: clamp(sum / wsum, 0, 1), declared: count, weightSum: wsum };
  }

  function getContext(s, charId, opts) {
    var p = profileForCharId(s, charId);
    var data = charCardFor(s, charId);
    var traits = null;
    if (Game.Actions && Game.Actions.traitsFor) {
      try { traits = Game.Actions.traitsFor(s, charId); } catch (e) { traits = null; }
    }
    if (!traits) traits = {};
    var stats = (s && s.charStats && s.charStats[charId]) || {};
    function relationValue(key) {
      if (Game.WorldState && Game.WorldState.get) {
        try {
          var res = Game.WorldState.get("relationship[" + charId + "]." + key, { state: s });
          if (res && res.ok && res.exists) return res.value;
          if (res && res.ok) return 0;
        } catch (e) { /* 回退旧读取 */ }
      }
      return stats[key] == null ? 0 : stats[key];
    }
    var turn = (opts && opts.turn != null) ? opts.turn : ((s && s.actionState && s.actionState.turn) || 0);
    var signals = { list: [], agg: {}, byType: {} };
    var emotion = null;
    var recentActions = [];
    var lastSelection = null;
    if (Game.Actions) {
      try {
        if (Game.Actions.decayedSignals) signals = Game.Actions.decayedSignals(s, charId, turn);
      } catch (e) { /* 角色上下文汇总失败不影响评分 */ }
      try {
        if (Game.Actions.emotionProfile) emotion = Game.Actions.emotionProfile(s, charId, signals);
      } catch (e) { emotion = null; }
    }
    try {
      recentActions = ((s && s.actionState && s.actionState.recent) || []).filter(function (e) {
        return e && e.charId === charId;
      }).slice(-12).map(function (e) { return Object.assign({}, e); });
      lastSelection = (s && s.actionState && s.actionState.lastSelection && s.actionState.lastSelection[charId]) || null;
    } catch (e) { recentActions = []; lastSelection = null; }
    return {
      characterId: charId,
      exists: !!data,
      card: data,
      profile: p.profile,
      profileExplicit: p.explicit,
      profileIssues: p.issues,
      traits: traits,
      affection: clamp(finiteNum(relationValue("affection"), 0), 0, 100),
      trust: clamp(finiteNum(relationValue("trust"), 0), 0, 100),
      turn: turn,
      emotion: emotion,
      signals: signals,
      recentActions: recentActions,
      lastSelection: lastSelection
    };
  }

  /* 委托里约定的统一入口：可传 getCharacterContext(characterId[, state]) 或 getCharacterContext(state, characterId)。 */
  function getCharacterContext(charId, s) {
    if (charId && typeof charId === "object") return getContext(charId, s);
    var state = s || (Game.State && Game.State.get ? Game.State.get() : {});
    return getContext(state, charId);
  }

  function blendAffinity(kind, traitScore, affinityRes, hasExplicitAffinity) {
    var t = clamp01(traitScore, 0.5);
    if (!affinityRes) return t;
    var blend = (R.AFFINITY_BLEND && R.AFFINITY_BLEND[kind]) || { affinity: 0.6, traits: 0.4 };
    return clamp01(blend.affinity * affinityRes.score + blend.traits * t, clamp01(traitScore, 0.5));
  }

  Game.CharacterContext = {
    DIMS: DIMS,
    defaultProfile: defaultProfile,
    sanitizeProfile: sanitizeProfile,
    getContext: getContext,
    getCharacterContext: getCharacterContext,
    profileFor: profileForCharId,
    affinityScore: affinityScore,
    blendAffinity: blendAffinity
  };
})(typeof window !== "undefined" ? window : globalThis);
