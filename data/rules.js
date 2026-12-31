/* 数值规则表 —— 全局唯一允许改数值的地方
 *
 * 模型永远碰不到这里：模型回复只被当成一段文本显示，
 * 代码里没有任何"解析回复 -> 改数值"的路径。
 *
 * 数值分成两套，互不混用：
 *   playerStats    玩家自己的数值库（只有一份）。以后要加身高体重、穿着、状态、物品……直接在这里加字段，
 *                  存档会自动补默认值，界面「我的档案」会自动多出一行，不用改别的地方。
 *   characterStats 虚拟角色各自的关系数值（每个角色一份，存在 state.charStats[角色id] 里）。
 *                  现在只有「好感」「信任」，以后要加别的也在这里加。
 *
 * 字段定义（两套通用）：
 *   name     中文名
 *   type     "number"（默认，可被事件加减）| "text" | "tags"（字符串数组）| "bool"
 *   default  新开一局的初始值
 *   min/max  仅 number：上下限（没写 min 用 clamp[0]，没写 max 用 clamp[1]）
 *   unit     仅 number：单位（cm、kg……）
 *   group    面板里的分组标题（纯显示用，随便写）
 *   hidden   true = 不在游戏界面展示（调试面板照常显示）
 *   hud      true = 显示在顶栏（只对 number 有效；顶栏空间小，只给最常看的）
 */
window.GameData = window.GameData || {};

window.GameData.rules = {
  // 数值上下限的兜底：某个数值没写自己的 min / max 时用这里的值
  clamp: [0, 100],

  /* ── 玩家数值库 ────────────────────────────────────────── */
  playerStats: {
    name:    { name: "名字", type: "text", default: "", group: "身份" },
    stamina: { name: "体力", type: "number", min: 0, max: 100, default: 80, group: "状态", hud: true },
    stress:  { name: "压力", type: "number", min: 0, max: 100, default: 44, group: "状态", hud: true },

    height:  { name: "身高", type: "number", min: 100, max: 250, default: 172, unit: "cm", group: "身体" },
    weight:  { name: "体重", type: "number", min: 20, max: 300, default: 60, unit: "kg", group: "身体" },
    outfit:  { name: "穿着", type: "text", default: "浅灰卫衣、深色长裤、旧帆布鞋", group: "外观" }
  },

  /* ── 虚拟角色数值库（每个角色各存一份） ────────────────── */
  characterStats: {
    affection: { name: "好感", type: "number", min: 0, max: 100, default: 0 },
    trust:     { name: "信任", type: "number", min: 0, max: 100, default: 0 }
  },

  // 旧事件里还在用的写法：stats.familiarity 自动记到"本场参与者"的好感上。
  // 新写事件请直接用 charStats: { colleague: { affection: +3, trust: +1 } }（"*" 表示本场所有参与者）。
  legacyStatAlias: { familiarity: "affection" },

  // 每个时段的"行动"固定消耗（都是玩家数值）。一次时段只允许一次行动。
  actions: {
    travel: { stamina: -5, stress: +3 }, // 前往某个地点
    stay:   { stamina: -2, stress: +1 }  // 原地过完这个时段
  },

  // 两种回复模式各自的生成上限（token）。实际取「设置里的全局上限」与这里的较小值。
  reply: {
    world: { maxTokens: 700 },
    phone: { maxTokens: 120 }
  }
};
