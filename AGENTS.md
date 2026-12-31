# AGENTS.md · 拾光文字游戏开发入口

> 所有接手本项目的 AI / 开发者，先读完本文件，再按需读 `docs/开发说明书.md`。
> 最后核验：2026-12-31，自动测试 41 项、浏览器冒烟测试 89 项全部通过。

## 1. 项目一句话

本地纯前端文字 RP 游戏「拾光 · 第一章」：HTML + CSS + 原生 JS，无构建步骤，双击 `index.html` 用 `file://` 运行；数据在浏览器 IndexedDB（回退 localStorage），模型接口通过 `proxy.py` 本地转发。

## 2. 开始工作前必须做

1. 读本文件；涉及规则、提示词、记忆、角色卡、渲染时，再读 `docs/开发说明书.md` 对应章节。
2. 确认当前基线测试通过（在仓库根目录执行；本地文件夹通常叫 `text-game/`）：
   - `node tests\run-tests.js`（纯 Node，零依赖，当前 41 项）
   - `node tests\browser-smoke.js`（Edge 无头，当前 89 项；默认路径 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，可用 `EDGE_PATH` 覆盖）
3. 只做用户本轮点名的范围；用户说“仅讨论”时**不要改代码**，只做设计分析。
4. 不确定的现有实现先读源码，不要凭本文件猜测细节。

## 3. 当前状态（改代码前先看）

- 存档版本：`SAVE_VERSION = 5`（`js/state.js`）。
- 阶段八已实现：
  - **大世界自然文本回复**：不加任何标记，不要求 `【可见】/【心理】`；提示词为正向自然叙述说明 + 自然示例。
  - 大世界回复整段写入一条 `say` 并保存 `raw`，场景内所有在场者共享整段记忆；不再自动生成 `inner`；旧 `inner` 记录与隔离逻辑仅作历史兼容。
  - **渲染管线空位**：`js/render.js` + `data/render-rules.js`，支持规则注册/解析/安全过滤/动作注册；默认纯文本转义 + 换行；**未实现任何具体正则/高级渲染规则**。
  - **角色卡原生酒馆 Character Card V2**：`data/characters.js` 默认卡即 V2 结构；游戏专属字段在 `data.extensions.shiguang`；支持 PNG/JSON 导入导出、导入预览、导出 PNG 写入 `tEXt chara`。
  - 角色卡字段 `system_prompt`、`post_history_instructions`、`scenario` 已注入提示词；`first_mes`/`alternate_greetings` 默认空且只保存；`character_book` 只保存不触发。
  - 提示词记录带 `mode`（`world`/`phone`）与模式筛选；`data/prompts.js` 现有 8 个默认关闭的空槽位（含 `renderHintsWorld` / `renderHintsPhone`）。
  - 阶段八补丁：
  - **模型配置页**：设置面板含接口地址、模型名（可 GET `/models` 拉取列表）、密钥、采样参数（`temperature/topP/frequencyPenalty/presencePenalty`）、分模式回复上限（`worldMaxTokens/phoneMaxTokens`）与 `reasoningReserve`；全部真实写入请求体，`Model.buildPayload` 是唯一组装入口；越界/留空夹回默认值。
  - **模型思维链「内心戏」流式显示**：请求默认 `stream:true`（设置 `stream` 开关），`Model.call(req, {onDelta})` 通过 SSE 实时回调 reasoning/content；`proxy.py` 对 `text/event-stream` 逐块 flush 转发。角色回复记录的 `thinking` 字段保存完整思维链，只展示给玩家，不进入任何记忆/提示词/摘要；微信多条回复只挂钩第一条。界面为爱心 +「内心戏」折叠块（可折叠、可复制），生成期间爱心脉动并实时显示思考与正文。玩家消息在 `Scheduler.say` / `Phone.chatSay` 落账后立即回调显示，随后才进入角色生成。
  - **推理模型额度**：`max_tokens = 分模式回复上限 + 思考预留 + 重试追加额度`；`reasoningReserve=0` 时模型名带 `reasoner/deepseek-r1/qwq/thinking/o1/o3/o4` 自动预留 3072；旧 `settings.maxTokens > 1200` 自动迁移为 `reasoningReserve`；重试按钮「增加额度重试」关闭思考并追加 3072。
  - **稳定性修复（2026-12-31）**：私聊请求失败重试复用业务层保存的原始 `witnesses`，不再由 UI 用 `presentIds()` 推导，避免其他在场 NPC 被写入知情者；损坏或未知版本存档读取失败时先备份原文到恢复键 `backup:recovery` / `textgame.save.recovery` 并提示，避免被新局静默覆盖；手改存档缺失 `witnesses` 时收紧为空数组；调试面板可导出损坏存档备份。详见 `docs/核心不变量审计报告.md`、`docs/稳定性修复记录.md`、`docs/稳定性测试报告.md`。
  - **「重开 / 重新开始」只回滚游戏内容**：`State.reset()` 保留 `settings`（接口地址、模型、密钥、采样参数、模拟/真实模式）、`charCards`（含世界书 `character_book`）、`charAvatars` 和 `charSeq`；其余如日期/时段/地点、玩家与角色数值、事件进度、流水账/角色记忆、聊天记录、任务、长期记忆压缩、调用记录与草稿全部回到新局。设置页 `#set-reset` 与调试面板 `#dbg-reset` 共用此入口（T27 / B13 覆盖）。
  - **已停用「本场摘要」**：结束本场只结算并推进，不再生成 `summaryDraft`、不再调用摘要模型、不再弹摘要确认框、不再写新的 `summary` 流水账；原话已在 `log` 中并带 `witnesses`，长期记忆由 `Memory.ensureDigest` 按角色自动压缩。旧存档已有的 `kind:"summary"` 记录继续保留并显示为「旧版摘要」；加载时清理残留的 `summaryDraft` 字段（`State.normalize`）。
  - **动作系统（Action System）MVP**：轻量混合 Utility AI，不新增模型调用。`data/actions.js` 定义 20 个动作（日常 6 / 情绪 5 / 关系 4 / 亲密 5）；`js/actions.js` 的 `Game.Actions` 负责硬筛选、六维评分（relationship/context/personality/emotion/playerSignal/freshness）、候选白名单（最多 4 个，低于 0.34 不入选）、元数据校验与 `state.actionState` 持久化（不升 `SAVE_VERSION=5`）。大世界请求在「这一轮的节奏」后注入候选与尾部 `[[SHIGUANG_META]]` 协议；模型只在同一次回复里选候选并上报 `chosenActionId/actionIntent/playerSignals`（10 个固定信号，最多留 8 条/角色，5 回合衰减）。`parseWorldReply` 剥离元数据，流式用 `streamVisibleText` 隐藏标记，记忆与流水账只写剥离后的正文；原始完整回复只在 `calls`。亲密动作（`offer_hand/hug/attempt_kiss/confess_feelings`）记 `pending_response`，下一回合按玩家信号结算为 `accepted/rejected/cancelled`，第一版不改好感/信任/flag/时间/事件；`move_closer` 只记 `initiated`。微信私聊不接动作。调试面板新增「动作系统（大世界动作池 · 调试）」区块。详见 `docs/动作系统设计说明.md`；测试 T28–T35、浏览器 B14。
  - 文档：`docs/开发说明书.md`、`docs/动作系统设计说明.md`、`docs/CHANGELOG.md`、`docs/决策记录.md` 已建立，随改动同步。
- 已讨论但**尚未实现，不要当成已有功能**：
  - 世界书关键词触发引擎（只有 `worldbook` 空槽位与 `character_book` 数据保存）；
  - 具体 Tavo 风格正则/高级渲染规则、把 `extensions.shiguang.renderRules` 自动加载进渲染管线；
  - 酒馆 V3 图片/资产解析、压缩 `iTXt` PNG 角色卡读取；
  - 将角色渲染规则产生的 `visibility` 反馈给记忆隔离（目前 `visibility` 只是分段元数据）；
  - 动作系统第一版的 `effects` 数值/剧情结算（接受/拒绝后改好感、flag 等）与 `completed` 状态；真实大模型 API 的 meta 输出稳定性尚未实测。
- 任务系统 `Tasks.promptBlock` 目前返回空，不实际注入角色提示词。

## 4. 模块地图

```
（仓库根目录；本地文件夹名通常为 text-game/）
├─ index.html            页面结构 + 脚本加载顺序（data/prompts.js → data/render-rules.js → … → data/characters.js → data/actions.js → … → js/ccard.js → js/state.js → … → js/memory.js → js/actions.js → js/tasks.js → … → js/prompts.js → js/render.js → js/model.js）
├─ css/style.css         全部样式，阶段八渲染钩子占位在末尾
├─ docs/
│  ├─ 开发说明书.md      模块地图、数据结构、角色卡、提示词、记忆、渲染、测试、边界
│  ├─ CHANGELOG.md       阶段七/阶段八改动记录
│  └─ 决策记录.md        关键设计决策（无标记、渲染空位、原生 V2 等）
├─ data/
│  ├─ rules.js           玩家数值库 / 角色数值库（好感/信任）/ 行动消耗 / 分模式 reply.maxTokens
│  ├─ places.js          地点与各时段氛围
│  ├─ characters.js      默认角色（原生酒馆 V2 卡）；默认数据不要原地改
│  ├─ actions.js         动作库：20 个动作定义（日常/情绪/关系/亲密）
│  ├─ prompts.js         预留提示词槽位定义（默认全部 enabled:false 且为空）
│  ├─ render-rules.js    全局渲染规则空数组（以后放正则/高级渲染）
│  ├─ events.js          剧情事件
│  ├─ events.test.js     测试事件（默认关闭）
│  └─ tasks.js           手动任务（目前为空数组）
├─ js/
│  ├─ store.js           IndexedDB / localStorage 持久化
│  ├─ ccard.js           酒馆角色卡规范化/宏/JSON/PNG tEXt/CRC32/Base64/UTF-8
│  ├─ state.js           存档 v5、charCards、charAvatars、charStats、playerStats、迁移
│  ├─ memory.js          流水账 append、appendWorldReply/replaceWorldReply、记忆视角、长期压缩、旧版摘要兼容、时间线
│  ├─ actions.js         动作系统：硬筛选、六维评分、候选、元数据校验与结算、actionState 持久化
│  ├─ tasks.js           任务/邀约状态机
│  ├─ phone.js           微信私聊频道、发消息、未读、删除窗口/记忆
│  ├─ prompts.js         提示词槽位解析与动态注册
│  ├─ render.js          渲染管线：规则注册、安全过滤、动作注册、默认纯文本
│  ├─ model.js           提示词组装（世界/微信）、原生角色卡取用、回复解析、调用记录、接口请求
│  ├─ scheduler.js       时段/场景/事件/对话推进/结算（本场摘要已停用）
│  ├─ ui.js              界面渲染、抽屉、角色面板（导入预览/导出/日程）、提示词面板、聊天输入
│  ├─ debug.js           调试面板（数值、记忆视角、调用列表、存档等）
│  └─ main.js            启动入口
└─ tests/
   ├─ run-tests.js       自动测试（纯 Node vm 沙盒，41 项）
   └─ browser-smoke.js   Edge 无头浏览器冒烟测试（89 项）
```

## 5. 核心不变量（不要破坏）

### 数据与存档
- 默认角色在 `data/characters.js`，结构为 `{ id, spec:"chara_card_v2", spec_version:"2.0", data:{...} }`；玩家修改/导入的卡存 `state.charCards[id]`（不含内部 id 的标准 V2 结构）；`State.charById` 返回合并后的卡并挂只读便捷 getter（`id/name/speakPriority/schedule` 不可枚举）；`State.allChars()` 取全部生效角色。
- 角色卡专属字段必须放 `data.extensions.shiguang`；未知 `extensions.*` 键与未知 `data.*` 字段往返不得丢失。
- `first_mes` / `alternate_greetings` 默认空、只保存不接入开场；`character_book` 只保存不触发。
- 导入同名卡不得静默覆盖：UI 必须显示预览并让用户选覆盖当前 / 新建 / 取消；新导入角色默认日程全空。
- 导出角色卡（`State.exportCharCard`）不得含内部 id、头像、存档、密钥。
- 导出存档（`State.exportObject`）必须清空 `settings.apiKey`；不得把密钥写进导出或日志。
- 角色头像只接受 `data:image/`，长度上限 2,500,000。
- 玩家数值 `state.playerStats` 与角色数值 `state.charStats` 分离；`applyStats` 只改玩家数字字段，`applyCharStats` 按角色改。
- 流水账 `state.log` 只追加，不截断；每条记录带 `witnesses` 和 `chatId`；模型回复记录保留 `raw`。

### 记忆与隔离
- 记忆记录类型：`say` / `narrator` / `summary` / `inner`；`inner` 仅为旧记录兼容，新回复不产生。
- 大世界回复统一走 `Memory.appendWorldReply`：整段为一条 `say`，`witnesses` 为在场全部；不再自动拆内心。
- 本场 `say` 等是否进入 `heard` 由 `Memory.splitFor` 决定；手动加的记忆带 `fixed: true`，永远算长期记忆。
- 微信私聊每条消息 `witnesses: [charId]`，只有该角色记得；在大世界请求中带来源出现，但不能泄漏给别的角色。
- 调用记录 `scanLeaks` 用于检测泄漏。

### 提示词
- `Model.buildRequest` 大世界顺序：共用核心（含 `system_prompt`）→ 大世界模式模块（正向自然叙述，**不要求任何标记，不写反向格式暗示**）→ `worldStyle` → `mes_example`（宏已替换）→ system 槽位 → user: 场景 → 在场 → `scenario` → beforeMemory 槽位 → 更早记忆 → 本场记录 → 任务 → beforeFinal 槽位 → 节奏 →（动作候选区块仅当候选非空；末尾元数据协议大世界始终注入）→ `post_history_instructions` → 最终玩家消息。
- `Model.buildPhoneRequest` 微信顺序：共用核心 → 微信模式模块 → `phoneStyle` → `phoneExamples` → system 槽位 → user: 场景：微信私聊 → `scenario` → beforeMemory 槽位 → 统一时间线 → 任务 → beforeFinal 槽位 → `post_history_instructions` → 最终玩家消息。
- 共用层字段两种模式都注入；`worldStyle` / `mes_example` 只进大世界；`phoneStyle` / `phoneExamples` 只进微信。
- `{{char}}` → 当前角色名，`{{user}}` → “玩家”；未知宏原样保留。
- 当前好感/信任数值动态注入提示词，不要写死在角色卡里。
- 预留注入槽位：`data/prompts.js` 的 `promptSlots`；`Game.Prompts.register(id, fn)` 动态提供 `fn(s, char, mode)`；默认空槽不能出现在提示词里。
- 分模式生成上限在 `data/rules.js` 的 `reply.world/phone.maxTokens`，实际取全局与模式上限较小值。

### 回复解析与渲染
- `Model.parseWorldReply` 返回 `{ raw, text, segments:[{type:"text",text,visibility:"public"}], meta, metaError }`：只做换行规范化/trim 并剥离尾部 `[[SHIGUANG_META]]` 元数据块；不得重新引入 `【可见】/【心理】` 强制标记。`raw` 保留完整模型原文仅给 `calls`；写入记忆/流水账的 `text/raw` 都是剥离后的正文。`streamVisibleText` 用于流式隐藏未完成元数据；UI 不得把元数据显示给玩家。
- `Model.parsePhoneReply` 按行拆最多 3 条，多出的并入第 3 条；不做自动重试。
- UI 消息正文统一走 `Game.Render.render` / `renderBody`；默认 `plainHtml` 转义并换行；不得绕过安全过滤直接插入规则输出。
- 渲染规则接口见 `docs/开发说明书.md` 第 8 节；规则抛错回退原文，不得白屏。
- 规则返回的 `visibility` 当前只是元数据，不会自动改变记忆隔离，别在文档/回复里声称已隔离。

### 测试
- Node 测试加载顺序在 `tests/run-tests.js` 的 `LOAD_FILES`，必须和 `index.html` 依赖顺序一致（注意 `data/render-rules.js`、`js/ccard.js`、`js/render.js`）。
- 测试里 `require` 的是 vm 沙盒里的对象：比较对象用 `J(x)` 转纯 JSON；跨 realm RegExp 用 `Object.prototype.toString.call(v) === "[object RegExp]"` 判断。
- 跑 `tests/run-tests.js` 若旧断言失败，先判断是行为变更还是 bug；行为变更要同步改断言并说明原因。

## 6. 开发规则

- 回复用户用中文；说明“改了什么、验证结果、下一步”。
- 遵循“增量交付”：一次只改用户点名的链路，不顺手扩展任务、不删旧机制。
- 修改行为后必须：
  1. 补/改自动测试（`run-tests.js`）与必要的浏览器冒烟断言；
  2. 跑完两套测试并贴结果；
  3. 更新 `README.md` 与 `docs/开发说明书.md`、`docs/CHANGELOG.md`、`docs/决策记录.md` 中相关条目。
- 不主动改默认角色设定/数值平衡；不擅自重打包 zip，除非用户要求。
- 修改 `index.html` 脚本时保持加载顺序，并在浏览器里验证无未捕获异常。
- 用户验收提醒固定包括：关掉旧标签页重新双击 `index.html`（避免旧 JS/CSS 缓存）。

## 7. 常见坑

- `file://` 下浏览器可能缓存旧脚本：用户说“没变化”时先让其关旧标签页重开。
- `charById` 返回对象带不可枚举 getter，`JSON.stringify` 只输出 `id/data/spec` 等可枚举字段；测试要读字段就显式取值。
- 微信私聊不消耗时段/数值；大世界 `startSceneAtPlace` 会更新 `scene.startSeq`，本场记录依赖它区分“更早/本场”。
- `Memory.ensureDigest` 只压缩 `viewFor().memories`（更早且未被覆盖的原文）；当前场的 `heard` 不参与压缩。
- 浏览器直连接口可能被 CORS 拦；这是环境限制，不是游戏 bug（可用 `proxy.py`）。
- 不要把 `存档备份/`、zip 或个人存档上传到代码仓库。
- 导入 PNG 角色卡只支持未压缩 `tEXt` 的 `chara/ccv3`；遇到 `iTXt` 应明确报错而不是覆盖。

## 8. 每次交付清单

- [ ] 测试通过：`node tests\run-tests.js`（41）、`node tests\browser-smoke.js`（89）
- [ ] 新/改行为有对应测试
- [ ] `README.md`、`docs/` 已同步
- [ ] 没有遗留调试代码、密钥、个人存档
- [ ] 给用户“点哪一步、看什么”的验收路径
