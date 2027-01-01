/* 内容库与双池的全局规则配置（唯一真源）
 * 内容包只提供条目自身特征/亲和度，不得改写这里的全局公式、默认权重、上限与合法类别。
 */
(function (global) {
  "use strict";
  var Game = global.Game = global.Game || {};

  var R = {
    PACK_SCHEMA_VERSION: 1,
    PACK_TYPES: ["interaction-events", "actions"],
    PACK_ID_RE: /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/,
    ENTRY_ID_RE: /^[A-Za-z0-9][A-Za-z0-9._-]{1,119}$/,
    RESERVED_PACK_PREFIX: "builtin.",
    MAX_PACK_BYTES: 512 * 1024,
    MAX_ENTRIES_PER_PACK: 200,
    MAX_JSON_DEPTH: 12,
    MAX_STRINGS: { packName: 80, packVersion: 32, description: 500, title: 80, id: 120, short: 200, long: 2000, array: 40 },

    CATEGORIES: ["daily", "emotion", "relationship", "intimacy"],
    CATEGORY_LABEL: { daily: "日常", emotion: "情绪", relationship: "关系", intimacy: "亲密" },
    TRAIT_KEYS: ["outgoing", "playful", "warm", "assertive", "expressive", "cautious"],
    SLOTS: ["morning", "noon", "evening"],
    SIGNAL_TYPES: ["warmth", "flirtation", "initiative", "rejection", "distance", "vulnerability", "jealousy", "comfortSeeking", "conflict", "dateInterest", "pause", "leave"],
    EMOTION_DIMS: ["calm", "playful", "tender", "romantic", "tense", "distress"],

    EVENT_DIMS: ["contextFit", "relationshipFit", "moodFit", "playerSignal", "personalityFit", "scheduleFit", "freshness"],
    EVENT_DEFAULT_WEIGHTS: { contextFit: 0.28, relationshipFit: 0.14, moodFit: 0.16, playerSignal: 0.14, personalityFit: 0.09, scheduleFit: 0.09, freshness: 0.10 },
    EVENT_SCORING: {
      base: 26,
      maxCandidates: 5,
      triggerRate: 0.7,
      maxHistory: 40,
      defaultMinTurns: 2,
      defaultMaxTurns: 5,
      defaultPreferredActionRate: 0.2,
      naturalEndChance: 0.3,
      maxActionRate: 0.45,
      repeatCategoryPenalty: 18,
      repeatPenaltyCap: 55,
      minWeight: 0.01
    },

    ACTION_DIMS: ["relationship", "context", "personality", "emotion", "playerSignal", "freshness"],
    ACTION_DEFAULT_WEIGHTS: { relationship: 1 / 6, context: 1 / 6, personality: 1 / 6, emotion: 1 / 6, playerSignal: 1 / 6, freshness: 1 / 6 },
    ACTION_SCORING: {
      base: 20,
      maxCandidates: 5,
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
    },

    /* 角色行为画像（Behavior Profile） */
    BEHAVIOR_DIMS: [
      { key: "initiative", label: "主动性", desc: "0 被动等待，1 主动开启话题或行动" },
      { key: "physicalIntimacy", label: "身体亲密偏好", desc: "0 回避/不适，1 舒适/偏好；仍受玩家许可与硬性准入约束" },
      { key: "emotionalExpression", label: "情绪表达倾向", desc: "0 克制内敛，1 外露直接" },
      { key: "socialPreference", label: "社交偏好", desc: "0 偏好独处/一对一，1 偏好热闹/多人" },
      { key: "adventurousness", label: "新鲜事物接受度", desc: "0 守旧谨慎，1 好奇冒险" },
      { key: "emotionalOpenness", label: "情感开放度", desc: "0 防备隐藏，1 坦率敞开" },
      { key: "relationshipPace", label: "关系推进速度", desc: "0 很慢、保持距离，1 快速拉近" }
    ],
    BEHAVIOR_DEFAULT: 0.5,
    /* 亲和度：有显式 characterAffinity 时，personality 维的混合比例（全局规则，内容包不可改） */
    AFFINITY_BLEND: {
      event: { affinity: 0.65, traits: 0.35 },
      action: { affinity: 0.6, traits: 0.4 }
    },
    /* 关系推进速度对关系/亲密动作的全局节奏约束（好感再高也不能抵消低推进速度） */
    RELATIONSHIP_PACE_SENSITIVITY: { relationship: 0.25, intimacy: 0.35 },

    BUILTIN_PACKS: {
      events: { packId: "builtin.interaction-events", packName: "内置互动事件包", packVersion: "1.0.0", description: "游戏自带的 6 个中性互动事件。不可卸载，可停用。" },
      actions: { packId: "builtin.actions", packName: "内置动作包", packVersion: "1.0.0", description: "游戏自带的 20 个角色动作。不可卸载，可停用。" }
    }
  };

  /* 有效地点以统一注册表 GameData.places 为准（内置 + 已成功注册的本地地点），不再使用静态白名单。
   * 未注册的地点不会因为出现在角色卡或内容包文本里就自动合法。 */
  function getValidPlaceIds() {
    var gd = (typeof window !== "undefined" && window.GameData) ? window.GameData : (typeof GameData !== "undefined" ? GameData : null);
    var list = gd && Array.isArray(gd.places) ? gd.places : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && typeof p.id === "string" && p.id && out.indexOf(p.id) < 0) out.push(p.id);
    }
    return out;
  }
  R.getValidPlaceIds = getValidPlaceIds;
  /* 兼容旧读取位置：R.PLACES 改为动态 getter，始终反映当前已注册地点。 */
  Object.defineProperty(R, "PLACES", {
    enumerable: false,
    configurable: true,
    get: getValidPlaceIds
  });

  if (!Game.ContentRules) Game.ContentRules = R;
  if (typeof module !== "undefined" && module.exports) module.exports = R;
})(typeof window !== "undefined" ? window : globalThis);
