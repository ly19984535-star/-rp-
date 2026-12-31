# CHANGELOG

## 阶段八（2026-12-31）· 自然文本回复 / 渲染管线空位 / 酒馆原生角色卡

### 大世界回复与记忆
- 取消 `【可见】` / `【心理】` 分段契约与行内标记方案；大世界提示词改为正向自然叙述说明 + 自然示例。
- `Model.parseWorldReply` 改为返回 `{ raw, text, segments }`，默认单段公开文本。
- `Memory.appendWorldReply` 整段写入一条 `say` 并保存 `raw`，不再自动生成 `inner`；旧 `inner` 记录与隔离逻辑保留兼容。
- `Memory.replaceWorldReply` 更新 `text`/`raw` 并兼容清理旧关联 `inner`。
- `Memory.updateRecord` 同步更新 `raw`。
- Mock 回复改为自然文本。

### 渲染管线（空位）
- 新增 `js/render.js`、`data/render-rules.js`。
- 支持 `registerRule/unregisterRule/clearRules/parse/render/sanitizeHtml/registerAction/triggerAction`。
- 默认纯文本转义 + 换行；规则输出按白名单过滤脚本、事件属性、危险标签和 `javascript:` 链接；规则异常回退原文。
- UI 大世界/微信/旁白/摘要/旧内心消息正文统一走 `Game.Render.render`。
- `data/prompts.js` 新增 `renderHintsWorld`、`renderHintsPhone` 空槽位；`style.css` 追加渲染钩子占位。

### 酒馆原生角色卡 V2
- 新增 `js/ccard.js`：V2 规范化、V1 扁平读取、V3 基本字段读取与未知字段保留、`{{char}}/{{user}}` 宏、JSON、PNG `tEXt` 读写、纯 JS CRC32/Base64/UTF-8。
- `data/characters.js` 默认两位角色改为 V2 卡；游戏专属字段进 `data.extensions.shiguang`（含日程与开口优先级）。
- `State` 升到 `SAVE_VERSION = 5`：`charCards` 替代 `charOverrides`，v4→v5 自动迁移；新增 `importCharCard/exportCharCard/findCharByName/isCustomChar/allCharIds`。
- 角色面板改为酒馆标准字段 + 扩展字段 + 时段日程 + 元信息；新增导入预览（覆盖当前/新建/取消）、导出 JSON、导出 PNG（写入 `tEXt chara`）。
- `Model` 读取原生字段：`description/personality/scenario/mes_example/system_prompt/post_history_instructions`、`extensions.shiguang.*`；`first_mes/alternate_greetings` 默认空且只保存。
- `system_prompt` 位于共用设定之后、模式模块之前；`scenario` 位于场景/在场之后、记忆之前；`post_history_instructions` 位于任务/节奏之后、最终玩家消息之前。

### 文档与测试
- 新增 `docs/开发说明书.md`、`docs/CHANGELOG.md`、`docs/决策记录.md`。
- 更新 `AGENTS.md`、`README.md`。
- 自动测试 25 项通过；浏览器冒烟 75 项通过。

---

## 阶段七（2026-12-31）
- 大世界/微信双模式提示词与分模式 `max_tokens`。
- 一份结构化角色卡派生两种提示词视图；提示词记录带 `mode` 筛选。
- 记忆行带 `（#序号）`；微信统一时间线；微信多条连发最多 3 条且不自动重试。
- 预留 6 个提示词注入槽位；存档版本 v4。
- 自动测试 22 项、浏览器冒烟 72 项通过。
