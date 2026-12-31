/* 世界状态字段定义（数据驱动）
 *
 * 这里是“新增世界状态属性”的主入口：
 *   - 现有玩家数值（rules.playerStats）与角色关系数值（rules.characterStats）
 *     会由 WorldState 自动适配，不在这里重复抄写；
 *   - 这里只放新增字段、世界时间/地点虚拟字段、剧情标记命名空间与穿着槽位定义。
 *
 * 字段可用类型：number / integer / boolean / string / enum / date / time / object / array
 * 兼容旧别名：text -> string，tags -> array，bool -> boolean
 *
 * 常用配置：
 *   id / name / scope / category / type / default / min / max / unit / options / optionLabels / description
 *   allowStoryModify      是否允许剧情来源修改（等价于 writeRoles 含 "story"）
 *   writeRoles            允许写入的来源：system / story / scheduler / event / action（model 永远禁止直接写）
 *   modelReadable         是否允许进入模型上下文数据
 *   promptDisplay         是否自动展示在角色提示词的【玩家资料】里
 *   modelVisibleTo        "*"（所有角色）| "self"（仅关系所属角色）| ["角色id", ...]
 *   modelFormat           "natural"（中文自然语言描述）
 *   modelSuggestable      是否允许模型提交建议（模型仍不能直接覆盖正式状态）
 *   eventScoring / actionScoring  是否允许作为事件池 / 动作池的评分参考字段
 */
window.GameData = window.GameData || {};

/* 对自动适配的旧字段补充元数据（不重复写类型、默认值、范围） */
window.GameData.worldFieldOverrides = {
  "player.name": {
    description: "玩家姓名，兼容原 playerStats.name",
    allowStoryModify: true,
    writeRoles: ["system", "story"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "*",
    modelFormat: "natural"
  },
  "player.stamina": {
    description: "玩家体力（行动与事件消耗）",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  "player.stress": {
    description: "玩家压力（行动与事件变化）",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  "player.height": {
    description: "玩家身高，等价逻辑路径 player.body.height",
    aliases: ["player.body.height"],
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  "player.weight": {
    description: "玩家体重，等价逻辑路径 player.body.weight",
    aliases: ["player.body.weight"],
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  "relationship.affection": {
    name: "好感",
    description: "角色对玩家的好感（0~100），路径 relationship[角色id].affection，别名 affinity",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "self",
    aliases: ["relationship.affinity"]
  },
  "relationship.trust": {
    name: "信任",
    description: "角色对玩家的信任（0~100），路径 relationship[角色id].trust",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "self"
  }
};

/* 新增字段与世界层虚拟字段 */
window.GameData.worldFields = [
  {
    id: "world.day",
    name: "天数",
    scope: "world",
    category: "time",
    type: "integer",
    default: 1,
    min: 1,
    description: "当前游戏天数（第 N 天）；唯一权威存储在 state.day，只能由系统/调度器修改",
    aliases: ["world.date"],
    protected: true,
    writeRoles: ["system", "scheduler"],
    modelReadable: false,
    promptDisplay: false,
    storage: { type: "coreDay" }
  },
  {
    id: "world.slot",
    name: "时段",
    scope: "world",
    category: "time",
    type: "enum",
    default: "morning",
    options: ["morning", "noon", "evening"],
    optionLabels: { morning: "早上", noon: "中午", evening: "晚上" },
    description: "当前时段；唯一权威存储在 state.slotIndex，只能由系统/调度器修改",
    protected: true,
    writeRoles: ["system", "scheduler"],
    modelReadable: false,
    promptDisplay: false,
    storage: { type: "coreSlot" }
  },
  {
    id: "world.time",
    name: "当前时间",
    scope: "world",
    category: "time",
    type: "string",
    default: "",
    description: "当前时段的界面展示时间（由时段派生，不落盘为第二份时间）",
    readOnly: true,
    protected: true,
    writeRoles: ["system"],
    modelReadable: false,
    promptDisplay: false,
    storage: { type: "derived", key: "slotClock" }
  },
  {
    id: "world.place",
    name: "地点",
    scope: "world",
    category: "place",
    type: "string",
    default: "home",
    description: "当前地点 id；唯一权威存储在 state.place，只能由系统/调度器修改",
    protected: true,
    writeRoles: ["system", "scheduler"],
    modelReadable: false,
    promptDisplay: false,
    storage: { type: "corePlace" }
  },
  {
    id: "world.weather",
    name: "天气",
    scope: "world",
    category: "environment",
    type: "enum",
    default: "unknown",
    options: ["unknown", "sunny", "cloudy", "rainy", "snowy", "windy"],
    optionLabels: { unknown: "未知", sunny: "晴", cloudy: "多云", rainy: "雨", snowy: "雪", windy: "大风" },
    description: "当前天气（可扩展世界环境变量）",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  {
    id: "world.season",
    name: "季节",
    scope: "world",
    category: "environment",
    type: "enum",
    default: "unknown",
    options: ["unknown", "spring", "summer", "autumn", "winter"],
    optionLabels: { unknown: "未知", spring: "春", summer: "夏", autumn: "秋", winter: "冬" },
    description: "当前季节（可扩展世界环境变量）",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  {
    id: "story.flags",
    name: "剧情全局标记",
    scope: "story",
    category: "flags",
    type: "object",
    default: {},
    description: "持久化的全局剧情标记命名空间；用 story.flags.<标记名> 读写，与剧情局部 variables 和事件 state.flags 分开",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false,
    openNamespace: true,
    storage: { type: "flags" }
  },
  {
    id: "player.outfit",
    name: "当前穿着",
    scope: "player",
    category: "outfit",
    type: "object",
    default: {},
    description: "结构化穿着：槽位只存物品 ID，物品名称/款式/颜色/材质在物品目录中分离保存。通过穿着 API 穿上/脱下/查询",
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "*",
    modelFormat: "natural",
    storage: { type: "outfit" }
  },
  {
    id: "player.outfit.legacyText",
    name: "旧版穿着文本",
    scope: "player",
    category: "outfit",
    type: "string",
    default: "浅灰卫衣、深色长裤、旧帆布鞋",
    description: "旧存档兼容的自由文本穿着；结构化穿着为空时作为显示与模型上下文的兜底",
    allowStoryModify: true,
    writeRoles: ["system", "story"],
    modelReadable: false,
    promptDisplay: false,
    storage: { type: "playerStat", key: "outfit" }
  },
  {
    id: "player.appearance.hairStyle",
    name: "发型",
    scope: "player",
    category: "appearance",
    type: "enum",
    default: "long_hair",
    options: ["long_hair", "short_hair", "ponytail", "curly_hair", "bob"],
    optionLabels: { long_hair: "长发", short_hair: "短发", ponytail: "马尾", curly_hair: "卷发", bob: "波波头" },
    description: "玩家当前发型",
    allowStoryModify: true,
    writeRoles: ["system", "story"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "*",
    modelFormat: "natural",
    modelSuggestable: false,
    eventScoring: false,
    actionScoring: false
  },
  {
    id: "player.appearance.hairColor",
    name: "发色",
    scope: "player",
    category: "appearance",
    type: "enum",
    default: "black",
    options: ["black", "brown", "blonde", "red", "silver", "blue"],
    optionLabels: { black: "黑色", brown: "棕色", blonde: "金色", red: "红色", silver: "银色", blue: "蓝色" },
    description: "玩家当前发色",
    allowStoryModify: true,
    writeRoles: ["system", "story"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "*",
    modelFormat: "natural"
  },
  {
    id: "player.appearance.eyeColor",
    name: "瞳色",
    scope: "player",
    category: "appearance",
    type: "enum",
    default: "brown",
    options: ["brown", "black", "blue", "green", "grey", "amber"],
    optionLabels: { brown: "棕色", black: "黑色", blue: "蓝色", green: "绿色", grey: "灰色", amber: "琥珀色" },
    description: "玩家当前瞳色",
    allowStoryModify: true,
    writeRoles: ["system", "story"],
    modelReadable: true,
    promptDisplay: true,
    modelVisibleTo: "*",
    modelFormat: "natural"
  },
  {
    id: "player.body.bust",
    name: "胸围",
    scope: "player",
    category: "body",
    type: "number",
    default: 85,
    min: 0,
    max: 200,
    unit: "cm",
    description: "玩家胸围（身体数值，默认不进入模型提示词）",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false,
    eventScoring: false,
    actionScoring: false
  },
  {
    id: "player.body.waist",
    name: "腰围",
    scope: "player",
    category: "body",
    type: "number",
    default: 65,
    min: 0,
    max: 200,
    unit: "cm",
    description: "玩家腰围",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  },
  {
    id: "player.body.hips",
    name: "臀围",
    scope: "player",
    category: "body",
    type: "number",
    default: 90,
    min: 0,
    max: 200,
    unit: "cm",
    description: "玩家臀围",
    allowStoryModify: true,
    writeRoles: ["system", "story", "event", "action"],
    modelReadable: false,
    promptDisplay: false
  }
];

/* 穿着槽位：未来衣柜可以继续往这里加槽位，核心代码不需要改 */
window.GameData.outfitSlots = [
  { id: "top", name: "上装", multiple: false, accepts: ["top"] },
  { id: "bottom", name: "下装", multiple: false, accepts: ["bottom"] },
  { id: "dress", name: "连衣裙", multiple: false, accepts: ["dress"] },
  { id: "outerwear", name: "外套", multiple: false, accepts: ["outerwear"] },
  { id: "underwear", name: "内衣", multiple: false, accepts: ["underwear"] },
  { id: "shoes", name: "鞋子", multiple: false, accepts: ["shoes"] },
  { id: "socks", name: "袜子", multiple: false, accepts: ["socks"] },
  { id: "jewelry", name: "首饰", multiple: true, accepts: ["jewelry"] },
  { id: "bag", name: "包", multiple: false, accepts: ["bag"] },
  { id: "accessory", name: "配饰", multiple: true, accepts: ["accessory"] }
];

/* 仅用于界面/派生时间显示的时段钟点；不是第二份可写时间 */
window.GameData.worldSlotClock = {
  morning: "08:10",
  noon: "13:40",
  evening: "21:20"
};
