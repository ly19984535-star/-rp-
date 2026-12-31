/* 互动事件池（Interaction Event Pool）—— 中性日常情景容器测试数据
 *
 * 这些不是固定剧情：只提供情境背景、主题、可能的发展方向和结束边界，
 * 具体对话由玩家输入和大模型共同演绎。不要在这里扩写成人内容库。
 * 准入/评分/冷却字段均为数据配置，权重由通用 PoolEngine 读取。
 */
window.GameData = window.GameData || {};

window.GameData.interactionEvents = [
  {
    id: "cafe_rainy_talk",
    title: "雨天共处",
    category: "daily",
    enabled: true,
    eligible: {
      places: ["cafe"],
      slots: [],
      participants: [],
      requiresPresent: true,
      minRelationship: { affection: 0, trust: 0 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 30,
      weights: { contextFit: 0.30, relationshipFit: 0.10, moodFit: 0.15, playerSignal: 0.15, personalityFit: 0.10, scheduleFit: 0.10, freshness: 0.10 }
    },
    duration: { minTurns: 3, maxTurns: 6, preferredActionRate: 0.20 },
    background: "外面下起了雨，两个人暂时留在咖啡馆里，谁也没有急着走。",
    theme: ["陪伴", "闲聊", "生活分享"],
    potentialDirections: ["分享近况", "谈论最近的天气和小事", "安静相处"],
    actionCategories: ["daily", "emotion"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.28 },
    cooldown: { sameEventTurns: 8, sameCategoryTurns: 3 },
    moodAffinity: { calm: 0.4, playful: 0.25, tender: 0.35 },
    personalityPref: { cautious: 0.4, warm: 0.35, expressive: 0.25 },
    signalAffinity: { warmth: 0.5, vulnerability: 0.4, initiative: 0.3 },
    signalAvoid: { rejection: 0.7, distance: 0.6, conflict: 0.5 },
    characterAffinity: { socialPreference: { target: 0, weight: 0.3 }, emotionalOpenness: { target: 1, weight: 0.5 }, emotionalExpression: { target: 1, weight: 0.25 } }
  },
  {
    id: "cafe_daily_smalltalk",
    title: "咖啡馆闲谈",
    category: "daily",
    enabled: true,
    eligible: {
      places: ["cafe"],
      slots: [],
      participants: [],
      requiresPresent: true,
      minRelationship: { affection: 0, trust: 0 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 28,
      weights: { contextFit: 0.28, relationshipFit: 0.12, moodFit: 0.18, playerSignal: 0.12, personalityFit: 0.10, scheduleFit: 0.10, freshness: 0.10 }
    },
    duration: { minTurns: 2, maxTurns: 4, preferredActionRate: 0.15 },
    background: "店里的客人不多，吧台边有一点空闲，适合随口聊几句。",
    theme: ["日常", "寒暄", "观察"],
    potentialDirections: ["聊聊今天的事", "说一句无关紧要的闲话", "只是打个招呼"],
    actionCategories: ["daily", "emotion"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.35 },
    cooldown: { sameEventTurns: 5, sameCategoryTurns: 2 },
    moodAffinity: { calm: 0.5, playful: 0.3, tender: 0.2 },
    personalityPref: { outgoing: 0.35, playful: 0.35, warm: 0.3 },
    signalAffinity: { warmth: 0.4, initiative: 0.4 },
    signalAvoid: { rejection: 0.6, distance: 0.5, conflict: 0.4 },
    characterAffinity: { initiative: { target: 1, weight: 0.5 }, emotionalExpression: { target: 1, weight: 0.4 }, socialPreference: { target: 1, weight: 0.25 } }
  },
  {
    id: "cafe_evening_encounter",
    title: "傍晚咖啡店",
    category: "daily",
    enabled: true,
    eligible: {
      places: ["cafe"],
      slots: ["evening"],
      participants: ["colleague", "shopkeeper"],
      requiresPresent: true,
      minRelationship: { affection: 5, trust: 0 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 26,
      weights: { contextFit: 0.26, relationshipFit: 0.16, moodFit: 0.14, playerSignal: 0.14, personalityFit: 0.10, scheduleFit: 0.10, freshness: 0.10 }
    },
    duration: { minTurns: 3, maxTurns: 5, preferredActionRate: 0.24 },
    background: "傍晚的咖啡馆亮起暖灯，忙了一天的人终于坐下来，说话也比白天慢一点。",
    theme: ["收尾", "放松", "互相留意"],
    potentialDirections: ["聊聊今天过得怎么样", "说说工作之外的小事", "试探对方是否愿意多坐一会儿"],
    actionCategories: ["daily", "emotion", "relationship"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.25 },
    cooldown: { sameEventTurns: 7, sameCategoryTurns: 3 },
    moodAffinity: { calm: 0.35, tender: 0.4, playful: 0.25 },
    personalityPref: { warm: 0.4, cautious: 0.3, expressive: 0.3 },
    signalAffinity: { warmth: 0.5, flirtation: 0.3, initiative: 0.4, dateInterest: 0.25 },
    signalAvoid: { rejection: 0.8, distance: 0.7, conflict: 0.5 },
    characterAffinity: { initiative: { target: 1, weight: 0.4 }, relationshipPace: { target: 1, weight: 0.3 }, emotionalOpenness: { target: 1, weight: 0.3 } }
  },
  {
    id: "company_noon_break",
    title: "公司午休",
    category: "daily",
    enabled: true,
    eligible: {
      places: ["company"],
      slots: ["noon"],
      participants: ["colleague"],
      requiresPresent: true,
      minRelationship: { affection: 0, trust: 0 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 26,
      weights: { contextFit: 0.28, relationshipFit: 0.12, moodFit: 0.18, playerSignal: 0.12, personalityFit: 0.10, scheduleFit: 0.10, freshness: 0.10 }
    },
    duration: { minTurns: 2, maxTurns: 4, preferredActionRate: 0.18 },
    background: "午休时间，办公室安静下来，手头的事情暂时告一段落。",
    theme: ["休息", "同事闲话", "工作日的小空隙"],
    potentialDirections: ["问一句午饭", "聊聊手头的安排", "各自安静待一会儿"],
    actionCategories: ["daily", "emotion"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.35 },
    cooldown: { sameEventTurns: 5, sameCategoryTurns: 2 },
    moodAffinity: { calm: 0.45, playful: 0.3, tender: 0.25 },
    personalityPref: { cautious: 0.35, warm: 0.3, outgoing: 0.35 },
    signalAffinity: { warmth: 0.4, initiative: 0.35 },
    signalAvoid: { rejection: 0.6, distance: 0.5, conflict: 0.5 },
    characterAffinity: { socialPreference: { target: 1, weight: 0.3 }, emotionalExpression: { target: 1, weight: 0.3 }, initiative: { target: 1, weight: 0.2 } }
  },
  {
    id: "company_morning_greeting",
    title: "清晨碰面",
    category: "daily",
    enabled: true,
    eligible: {
      places: ["company"],
      slots: ["morning"],
      participants: ["colleague"],
      requiresPresent: true,
      minRelationship: { affection: 0, trust: 0 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 24,
      weights: { contextFit: 0.30, relationshipFit: 0.10, moodFit: 0.15, playerSignal: 0.15, personalityFit: 0.10, scheduleFit: 0.10, freshness: 0.10 }
    },
    duration: { minTurns: 2, maxTurns: 4, preferredActionRate: 0.12 },
    background: "早上的办公室还没完全热闹起来，两个人前后脚到了。",
    theme: ["开场", "问候", "新一天"],
    potentialDirections: ["打个招呼", "问一句今天的安排", "简短聊两句就各忙各的"],
    actionCategories: ["daily", "emotion"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.4 },
    cooldown: { sameEventTurns: 4, sameCategoryTurns: 2 },
    moodAffinity: { calm: 0.45, playful: 0.25, tender: 0.3 },
    personalityPref: { cautious: 0.35, warm: 0.3, outgoing: 0.35 },
    signalAffinity: { warmth: 0.4, initiative: 0.4 },
    signalAvoid: { rejection: 0.6, distance: 0.5, conflict: 0.5 },
    characterAffinity: { initiative: { target: 1, weight: 0.5 }, emotionalExpression: { target: 1, weight: 0.3 } }
  },
  {
    id: "cafe_heart_talk",
    title: "安静谈心",
    category: "emotion",
    enabled: true,
    eligible: {
      places: ["cafe"],
      slots: ["evening"],
      participants: [],
      requiresPresent: true,
      minRelationship: { affection: 25, trust: 15 },
      requiredFlags: [],
      forbiddenFlags: []
    },
    scoring: {
      base: 24,
      weights: { contextFit: 0.22, relationshipFit: 0.24, moodFit: 0.14, playerSignal: 0.14, personalityFit: 0.08, scheduleFit: 0.08, freshness: 0.10 }
    },
    duration: { minTurns: 3, maxTurns: 6, preferredActionRate: 0.20 },
    background: "咖啡馆的角落安静下来，灯光落在桌面上，有些平时不会开口的话，此刻似乎可以说一点。",
    theme: ["信任", "倾听", "稍微靠近一点"],
    potentialDirections: ["说说最近压在心里的感受", "问问对方真正怎么想", "安静听对方把话说完"],
    actionCategories: ["daily", "emotion", "relationship"],
    endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.22 },
    cooldown: { sameEventTurns: 9, sameCategoryTurns: 4 },
    moodAffinity: { calm: 0.3, tender: 0.45, distress: 0.25 },
    personalityPref: { warm: 0.4, cautious: 0.35, expressive: 0.25 },
    signalAffinity: { warmth: 0.4, vulnerability: 0.5, comfortSeeking: 0.4, initiative: 0.25 },
    signalAvoid: { rejection: 0.9, distance: 0.8, conflict: 0.6 },
    characterAffinity: { emotionalOpenness: { target: 1, weight: 0.7 }, emotionalExpression: { target: 1, weight: 0.4 }, relationshipPace: { target: 1, weight: 0.3 } }
  }
];
