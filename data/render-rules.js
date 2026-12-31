/* 全局渲染规则（空） —— 以后在这里放「正则 + 高级渲染」规则
 *
 * 每条规则形如：
 *   { id: "dialogue", priority: 10, pattern: /「([^」]+)」/g, render: function (text, ctx, seg, match) { ... } }
 * 规则可以返回安全 HTML 字符串，或分段数组 [{ type:"html", html:"...", visibility:"public" }]。
 * 默认数组为空：所有消息按纯文本转义 + 保留换行渲染，不改变现有显示。
 */
window.GameData = window.GameData || {};
window.GameData.renderRules = [];
