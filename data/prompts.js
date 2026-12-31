/* 提示词注入空位 —— 给以后新增的提示词功能预留位置
 *
 * 目前全部 enabled:false / content 为空：不会出现在请求里，也不影响现有提示词。
 * 以后要加内容，有两种方式：
 *   1) 直接在 data/prompts.js 里把 enabled 改成 true，填 content（固定提示词）；
 *      适合世界书这类由外部整理的静态内容。
 *   2) 在 js 里调用 Game.Prompts.register(id, fn)，由函数根据存档动态生成内容；
 *      适合「玩家穿着」「当前天气」「触发式世界书条目」这类需要读状态的内容。
 *
 * scope:    "all"（两种模式）| "world"（仅大世界）| "phone"（仅微信私聊）
 * position: "system"（拼进 system 人设之后）
 *           "beforeMemory"（放在场景/在场之后、记忆之前）
 *           "beforeFinal"（放在任务之后、最后一条玩家消息之前）
 */
window.GameData = window.GameData || {};

window.GameData.promptSlots = [
  {
    id: "global",
    title: "全局附加提示",
    scope: "all",
    position: "system",
    enabled: false,
    content: "",
    note: "所有模式都生效的额外规则或设定。"
  },
  {
    id: "characterExtra",
    title: "角色专属补充",
    scope: "all",
    position: "system",
    enabled: false,
    content: "",
    note: "以后按角色追加的专属设定（例如可动态读取角色卡之外的状态）。"
  },
  {
    id: "playerAppearance",
    title: "玩家外观",
    scope: "all",
    position: "beforeMemory",
    enabled: false,
    content: "",
    note: "预留给「角色看见玩家穿着」：以后可从 playerStats.outfit 等字段动态生成。"
  },
  {
    id: "worldbook",
    title: "世界书",
    scope: "all",
    position: "beforeMemory",
    enabled: false,
    content: "",
    note: "预留给世界书：以后按关键词/地点/角色触发条目，命中后作为提示词注入。"
  },
  {
    id: "worldSceneExtra",
    title: "大世界额外情境",
    scope: "world",
    position: "beforeFinal",
    enabled: false,
    content: "",
    note: "只在大世界出现的情境补充（例如当前环境、临时事件）。"
  },
  {
    id: "phoneExtra",
    title: "微信额外情境",
    scope: "phone",
    position: "beforeFinal",
    enabled: false,
    content: "",
    note: "只在微信私聊出现的情境补充。"
  },
  {
    id: "renderHintsWorld",
    title: "大世界渲染配合提示",
    scope: "world",
    position: "system",
    enabled: false,
    content: "",
    note: "预留给以后的正则/高级渲染规则：如果某套渲染需要模型配合输出特定格式，把提示词放这里。默认空，不要求任何标记。"
  },
  {
    id: "renderHintsPhone",
    title: "微信渲染配合提示",
    scope: "phone",
    position: "system",
    enabled: false,
    content: "",
    note: "预留给微信的正则/高级渲染规则。默认空。"
  }
];
