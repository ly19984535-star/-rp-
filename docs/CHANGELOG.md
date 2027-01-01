# CHANGELOG

## 阶段 E0.1：E0 独立审查 P2 缺陷修复（2027-01-01，最新）

- **定位**：只修复 E0 独立代码审查发现的两个 P2 缺陷，不重新开发 E0、不重构已验收模块；不修改 `SAVE_VERSION`、存档整体结构、`PerformanceRunner` 状态机、`StoryDirector`、`Memory`、`Scheduler`、事件池/动作池/WorldState 与用户内容；用户本地 `index.html` 的 `local-boot.js` 未提交改动保持原样。
- **问题 1 与修复（`js/story-engine.js`，提交 `8ebeb264112a1979aaa388209cb3d7292e92799c`）**：原 `normalizePerformanceState()` 对 `initialStart` 只校验 `runId/nodeId/visitSeq`，缺 `batchId` 或 `attemptedAt` 的身份匹配对象会被补成 `batchId:""`、`attemptedAt:0`，随后被 `initialStartMatchesVisit()` 当成已认领而阻止真正初始开演。现要求完整五字段：`runId/nodeId` 非空字符串、`visitSeq` 有效非负整数、`batchId` 非空字符串、`attemptedAt` 为有限数字且 >0；缺字段、空值、null、类型错误、0/负数/NaN/Infinity 一律清空 `initialStart` 并产生 `PERFORMANCE_INVALID` warning；合法但 `runId/nodeId/visitSeq` 与当前访问实例不匹配的标记继续静默清陈旧，不误报结构非法。清理后当前节点仍满足资格时可由 `ensureInitialTurn()` 正常认领并开演。
- **问题 2 与修复（`js/ui.js`，提交 `277b6e981b76ce72df3c1b8a5de36c91d1473bf0`）**：原 `onPerformanceCancel()` 只判 `cancelRes.ok`，当 `PerformanceRunner.cancel()` 返回 `{ok:true,cancelled:true,saved:false}` 时仍 toast 普通成功文案。现新增并导出判定函数 `performanceCancelFeedback(cancelRes)`：`ok===true && saved===false` 返回 `kind:"save_failed"` 与警告「当前页面已取消这次失败批次，但存档写入失败。刷新后可能恢复原失败批次，请先检查存档保存状态。」；`ok===true && saved!==false`（含 `saved` 缺失的旧兼容返回）返回 `kind:"ok"` 与原成功文案；`ok!==true` 返回 `kind:"failed"` 与「取消失败：…」。`onPerformanceCancel()` 改用该函数 toast；不修改 `PerformanceRunner.cancel()` 清理 `pending`、保留日志/剧情/动作/互动历史/`initialStart` 的语义，不自动重试模型，不清空草稿，现有 `State` 保存错误横幅与重试保存继续生效。
- **测试**：Node 新增 T100（完整合法标记保留并可识别、缺 batchId/attemptedAt、batchId 空串/空白/null/非字符串、attemptedAt 0/负数/NaN/Infinity/字符串、visitSeq 非整数均清理并告警且不阻止 `ensureInitialTurn` 真实开演、合法陈旧标记静默清理后正常开演）与 T101（`performanceCancelFeedback` 的 saved=true/false/缺失/ok=false 语义；真实 `cancel()` 保存失败返回 `saved:false`、不调模型、内存 pending 清空且已提交玩家消息/剧情进度/actionState/互动事件历史/initialStart 全部保持；正常保存取消返回 `saved:true`）。浏览器扩展 B24：注入取消时 `Game.Store.write` 保存失败，验证真实 UI 弹出保存失败警告、输入框草稿保留、模型调用次数不变、存档错误横幅可见，恢复写入后可点「重试保存」清除横幅并继续后续流程。**实际结果**：`node tests/run-tests.js` **107 项**全部通过；`node tests/browser-smoke.js` **189 项**全部通过（无未捕获异常）。
- **文档**：同步 `AGENTS.md` 测试计数、E0.1 说明与交付清单；本文件记录两个缺陷原因、修改文件、两个提交 SHA 与测试结果。E0.1 完成后 E0 正式冻结。

## 阶段 E0：闭环缺口修复（2027-01-01）

- **定位**：按《〈拾光〉E0 闭环缺口修复 DeepSeek 开发委托书 v1.0》与五条修订约束，分 E0-A→E0-D 独立提交；A–D.1 已验收模块保持冻结，未改 `SAVE_VERSION`、存档整体结构、用户内容包与本地 `index.html` 改动。
- **E0-A 统一幂等初始开演（`de3c95a`）**：`js/story-engine.js` 的 `freshPerformance()` 增加 `initialStart:null`；`normalizePerformanceState()` 兼容缺失（清 null 不报 warning）、非法结构（清 null + `PERFORMANCE_INVALID`）、按 `runId/nodeId/visitSeq` 清理陈旧标记，保留匹配标记。`js/performance-runner.js` 的 `run()` 对未认领的 `story_enter` 写入 `{runId,nodeId,visitSeq,batchId,attemptedAt}`，与 requesting pending 共用同一次 preSave；preSave 失败精确恢复 `prevInitialStart` 并保持 `SAVE_FAILED` 语义，模型/协议/提交/提交后保存失败保留标记。新增 `ensureInitialTurn(s,opts)`：校验 run running、performance 节点、身份匹配、ready/turnCount=0/pending=null/pendingInteraction=null/closing!==true/未认领及旧存档兜底；持久化标记 + 按 state 对象身份与访问实例隔离的并发锁双保护；`maxHops` 默认 3 含首节点；仅在 `runRes.ok && committed && saved!==false && !saveFailed && result.ok && transitioned===true` 且新访问实例不同时继续衔接，达上限返回 `HOP_LIMIT`。
- **E0-B 启动恢复与 UI 统一入口（`eff6609`）**：`main.js` 启动顺序调整为加载 State/内容/内容包/媒体/剧情库/自动内容 → `PerformanceRunner.recover(s)`（`changed` 才保存，requesting 转 failed `INTERRUPTED_BY_RELOAD`，不调模型）→ `StoryDirector.recoverSuspension(s)`（真实改变才保存）→ `Scheduler.boot(s)` → `StoryDirector.ensureStoryBubble(s)` → `UI.init()` → `StoryUI.init()` → `await ensureInitialStoryPerformance(s)` → `refreshAll()`。`ui.js` 删除旧自动开演判断，新增唯一薄封装 `ensureInitialStoryPerformance(s)` 调 `ensureInitialTurn`，并统一接入 `onStoryStarted/onStoryBubbleResult/onSay` 成功分支与重试成功分支。
- **E0-C 失败批次持久化双操作（`87f2fc2`）**：`ui.js` 新增失败条（`#perf-fail-bar/#perf-fail-text/#btn-perf-retry/#btn-perf-cancel`），错误来自持久化 `pending.error`，显式展示取消语义；失败时输入框可编辑并提示使用按钮；`onSay()` 对 failed `retry` 路由只提示、不清空输入、不自动重试、不改日志/pending/actionState；新增 `onPerformanceRetry()` 调用原 `retry()`（沿用 batchId、不重写玩家消息），新增 `onPerformanceCancel()` 调用原 `cancel()`（只清当前 failed pending），两者均保留草稿；`css/style.css` 增加最小样式。**必要辅助修正**：`PerformanceRunner.preparePlayerPlanBatchId()` 在 `beginStoryPerformanceInput()` / `run()` 前检测新规划 batchId 是否已被日志玩家批次、`initialStart` 或 calls 占用，若占用则分配新 batchId，解决取消失败玩家回合后同 turnCount 重新规划撞上旧 `:player` 批次导致新输入被幂等吞掉的问题；同一 plan 对象用 WeakSet 只处理一次，保留 D.1 的 DUPLICATE_BATCH 幂等语义（T94）。
- **E0-D 剧情期间 UI 锁定（本次提交）**：`ui.js` 依据活动剧情 `run.status === "running"`：`mapSVG()` 非当前地点 hotspot 加 `disabled` 且 title「专属剧情进行中，不能切换地点」；点击地图在剧情中直接拦截不改地点；`#map-note` 显示「专属剧情进行中，不能切换地点」；`sceneInfo` 在剧情中显示剧情提示并屏蔽「可以点地图换个地方 / 点地图去别处 / 点结束本场过掉时段 / 聊完点结束本场结算」等矛盾普通文案（固定场景块的锁提示同步改为固定场景已暂停）；`#btn-end.disabled = busy || storyActive`、title 说明不可结束本场且 onclick 额外拦截；底层 `Scheduler.travel()/endScene()` 安全校验未改；剧情结束后地图、普通 map-note、sceneInfo 与结束按钮恢复。
- **测试与结果**：Node 新增 T96（初始开演幂等/并发/state 隔离/失败取消不复演/新实例/旧存档）、T97（A→B 衔接与未转移/未提交/saved=false/旧节点不衔接/maxHops 含首节点上限）、T98（initialStart 兼容/原子回滚/失败保留/requesting 恢复不调模型）、T99（重试同 batchId 与 attempt 递增/不重写玩家消息、cancel 只清 failed pending 且保留日志/actionState/互动与辅助历史/剧情进度/initialStart、requesting 取消返回 BUSY_CURRENT_TURN、取消后新输入换新 batchId）；`node tests/run-tests.js` **105 项**全部通过。浏览器新增 B23（启动自动开演首帧/请求中禁用/放行落账/刷新幂等）、B26（启动恢复顺序与两种 suspension 存档，旧卡片不重复补发）、B24（真实 UI 失败条/发送拦截/重试沿用 batchId/取消/草稿保留/新 batchId/刷新保留失败条且零模型调用）、B25（A→B 真实自动衔接恰好两次模型调用、剧情中地图/按钮锁定与底层 STORY_ACTIVE 拦截、结束后恢复与地图可切换）；`node tests/browser-smoke.js` **188 项**全部通过（无未捕获控制台异常）。
- **工作区**：仅提交本阶段明确文件；用户本地 `index.html` 的 `local-boot.js` 未提交改动保持原样，未混入提交。

## 阶段 D.1：演绎玩家输入事务一致性修复（2027-01-01）

- **问题与根因**：`js/ui.js` 的 `story_performance` 输入分支在 `appendStoryPlayerInput()` 写入失败后只 toast，仍继续 `PerformanceRunner.run(plan)`；且 `StoryDirector.routePlayerInput()` 已提前递增 `actionState.turn` 并写入拒绝/暂停/离开等规则信号，失败后会遗留半轮状态。
- **最小修复**：`js/story-director.js` 的 `routePlayerInput()` 成功返回新增输入前动作状态快照与 `rollbackPlayerInputActionState(s, route)`，仅在本次确有修改时精确恢复原 `actionState`（原状态不存在才删除，不重置历史状态）；`js/ui.js` 新增 `beginStoryPerformanceInput()` / `runStoryPerformanceInput()`，把玩家消息成功写入正式日志（含 `DUPLICATE_BATCH` 幂等）作为调用 `PerformanceRunner.run()` 的前置条件。失败时立即中止、不调用模型、回滚本次动作状态变化、失败提示写明原因，并在重绘后把原文恢复到输入框且聚焦；成功后才清空输入框。未修改阶段 C 核心执行机制、`NarrativeProtocol`、`PerformanceRunner`、`Memory`、角色卡/剧情包/事件包/动作包、`index.html` 与存档结构，不新增模型调用。
- **测试**：Node 新增 T93（写入失败阻止模型调用、日志零新增、输入保留、`actionState` 精确回滚且无残留拒绝信号、错误提示）、T94（`DUPLICATE_BATCH` 幂等成功、不重复追加、不回滚、正常调用演绎）、T95（先写日志再清输入再调用 runner 的顺序与正常演绎）；`tests/run-tests.js` 的 `LOAD_FILES` 末尾加入 `js/ui.js`。浏览器冒烟新增 B22：真实入口启动 performance、正常输入落日志并调用模型；故障注入写入失败后验证无模型调用/无日志/状态与信号回滚/输入保留及错误提示、不会自动重试；恢复后原文直接重提成功，只产生一条玩家消息且进入模型上下文，动作轮次只推进一次。**测试结果**：Node **101 项**全部通过；浏览器冒烟 **160 项**全部通过（无未捕获控制台异常）。

## 本地自定义地点与云端仓库隔离系统（2027-01-01，最新）

- **定位**：按《〈拾光〉本地自定义地点与云端仓库隔离系统 DeepSeek 开发委托书 v1.0》完成目标 A（本地自定义地点全链路）与目标 B（云端骨架与本地内容隔离）；不重写双池/剧情/世界状态/内容管理，不改 IndexedDB 结构，不改用户角色卡与 `stories/opening.main.json`，不修三个已知旧问题，不要服务器/构建步骤。
- **本地地点**：新增根目录 `places/`（第一层 `.json`，含 `.gitkeep`）。地点 Schema v1 `{schemaVersion:1, id, name, description?, category?, map:{region?,x?,y? 0~1}?, tags?, extensions?}`，兼容内置旧字段 `ambient`（缺 `ambient` 时注册副本用 `description` 兜底显示，不改原文件）。`data/places.js` 内置 `home/company/cafe` 补默认 `map.x/y`，并新增 `GameData.registerPlace(place) / placeById(id) / getValidPlaceIds()`；本地地点注册进同一 `GameData.places`。
- **加载与校验顺序**：`js/content-loader.js` 重写为双清单合并加载：无参读取 `window.SHIGUANG_CONTENT_MANIFEST`（基础空）+ `window.SHIGUANG_CONTENT_MANIFEST_LOCAL`（本地）；带参直接加载传入清单兼容旧测试。新增 `preloadPlaces()` 启动预加载阶段，`main.js` 在 `State.load()` 后先调用它注册本地地点，再 `ContentPacks.load()`（避免已安装的事件/动作包引用自定义地点时在启动校验被误判为地点不存在），之后 `MediaStore.load()` / `StoryEngine.load()`，最后 `ContentLoader.load()` 消费预加载缓存（保留 `loaded.places` 计数、不重复注册）并按 `characters → interactionEvents → actions → stories` 加载其余内容；`Scheduler.validate()` 在全部加载后执行。地点校验/注册独立于其他内容：内置 ID 冲突报 `ID_CONFLICT` 拒绝本地；Manifest 内重复 ID 报 `DUPLICATE_ID`；已有同 ID 同内容跳过、不同内容 `ID_CONFLICT` 保留现有；单个坏地点报 `INVALID_PLACE` 且继续其他地点；空清单/空目录/本地清单缺失正常启动（本地缺失在 warnings 提醒）。T60 额外覆盖「已安装内容包引用本地地点 → 新启动先 preload 再 ContentPacks.load 校验通过」。
- **地点引用动态化**：`js/content-rules.js` 移除静态地点白名单 `PLACES: ["home","cafe","company","park","street"]`，新增 `getValidPlaceIds()` 动态读取 `GameData.places`（保留 `PLACES` 为动态 getter 兼容）；`js/content-packs.js` 事件 `eligible.places`、动作 `context.places` 每次校验读取最新有效地点；`js/scheduler.js` 的 `travel()` 新增未注册地点保护；角色日程仍 `extensions.shiguang.schedule` 三时段，空日程进 `validate().warnings` 并在调试「依赖检查」显示提醒；日程引用不存在地点仍报角色 ID + 时段 + 地点 ID。剧情不改 Schema，通过既有 `world.place` 条件识别自定义地点。
- **地图 UI**：`js/ui.js mapSVG()` 删除写死坐标，完全遍历 `GameData.places`；优先 `map.x/y` 映射到 `0~1` 归一化画布（内置地点默认坐标数据化在 `data/places.js`），无坐标地点使用 ID 哈希稳定网格默认位并避让已用热点（超出网格使用确定性抖动候选），不叠中心、不按地点 ID 写分支；热点结构/视觉风格/禁用逻辑不变。
- **双清单与 Git 隔离**：根目录新增 `.gitignore`，忽略 `/characters/* /places/* /events/* /actions/* /stories/*`（各自保留 `.gitkeep`，含嵌套子目录）与 `/content-manifest.local.js`；云端跟踪的 `content-manifest.js` 改为空基础清单；用户原有完整清单本机原样保留迁移为 `content-manifest.local.js`（不提交、不覆盖）；`tools/build-content-manifest.py` 默认扫描五目录生成 `content-manifest.local.js`，新增 `--base-only` 生成空基础清单；扫描计数含地点、重复地点 ID/非法 schema 等错误不覆盖原有本地清单并保留文件。
- **测试隔离**：`tests/browser-smoke.js` 新增 `prepareIsolatedSite()`：复制通用源码到临时目录，根五个内容目录只重建空目录与 `.gitkeep`，排除 `content-manifest.local.js`，写空基础清单，清理临时目录；`tests/fixtures/` 新增通用测试数据（`fixture_spot` 自定义地点、无坐标地点、内置冲突地点、日程测试角色、事件/动作/剧情包）；新增 T60、B19 四项与 B20 真实本地清单重载检查，B18 适配双清单/缺失本地清单提醒；`examples/auto-content/` 增加 `places/sample_plaza.json` 及样例双清单。
- **测试结果**：`node tests/run-tests.js` **66 项**全部通过（新增 T60）；`node tests/browser-smoke.js` **155 项**全部通过（新增 B19 四项与 B20：临时站点写入真实 `content-manifest.local.js` 后重载，验证 file:// 启动自动合并、地点预注册、已持久化内容幂等跳过与地图 6 热点）；Python 工具在临时目录验证正常生成/坏 JSON 不覆盖/重复地点 ID/空目录/`--base-only` 全部通过；未在真实用户目录执行生成命令，用户 `content-manifest.local.js` 校验和保持原样。
- **文档**：重写 `docs/自动内容发现与加载.md`；同步 `README.md`、`AGENTS.md`、`docs/数据结构说明.md`、`docs/内容包规范.md`、`docs/决策记录.md`（D-026）、本文件。

## 自动内容发现与加载系统（基础版，2027-01-01）

- **定位**：按《〈拾光〉自动内容发现与加载系统 DeepSeek 开发委托书 v1.0》完成方案 A：保留双击 `index.html` 与纯前端架构，不引本地服务、不改现有角色卡/内容包/剧情包 Schema、不改 IndexedDB 结构、不重构双池/剧情/世界状态/内容包管理。
- **目录与生成工具**：新增 `characters/`、`events/`、`actions/`、`stories/`（第一层 `.json`，含 `.gitkeep`）与 `tools/build-content-manifest.py`；扫描四目录、解析并做必要结构检查（角色名/ID、`schemaVersion`、`packType`、`packId`、`packName`、`packVersion`、条目/节点数组、目录内重复 ID、`builtin.` 保留前缀），生成根目录 `content-manifest.js`（`window.SHIGUANG_CONTENT_MANIFEST = {schemaVersion:1, generatedAt, characters:[{file,id,card}], interactionEvents:[{file,pack}], actions:[{file,pack}], stories:[{file,pack}]}`）；有错误打印文件名与原因、返回非零退出码且不覆盖原有有效清单；支持 `--root`（样例使用 `examples/auto-content/`）。根目录初始生成空清单；新增 `examples/auto-content/` 四个可直接复制的样例（`sister.json`、`daily-events.json`、`basic-actions.json`、`opening.json`）与样例清单。
- **启动加载**：新增 `js/content-loader.js`（`Game.ContentLoader.load(manifest?) / status()`），只做统一读取、按类型分发、汇总，不重复校验/执行逻辑。`index.html` 在 data 脚本后加载 `content-manifest.js`、在 `js/content-packs.js` 后加载 `js/content-loader.js`；`js/main.js` 在 `State.load → ContentPacks.load → MediaStore.load → StoryEngine.load` 后、`Scheduler.validate/boot` 与 `UI.init` 前调用；`tests/run-tests.js` 的 `LOAD_FILES` 同步加入。注册入口：角色 `State.importCharCard(card,{targetId:id})`；事件/动作 `ContentPacks.importPack(pack)`；剧情 `StoryEngine.importPack(pack)`。`ContentPacks` / `StoryEngine` 仅新增只读导出 `canonicalizePack`（原 `canonicalPack` / `buildCanonical`）用于同 ID 内容比较。
- **加载规则与冲突**：空/缺清单非致命；版本不支持记错误不抛；单条损坏/校验失败/类型不匹配报错并继续其他有效内容；Manifest 内重复文件跳过并提醒，重复 ID 报 `DUPLICATE_ID`；与已有同 ID 内容相同（忽略 `enabled`）跳过且不改启停状态，不同则报 `ID_CONFLICT` 保留现有数据不覆盖；内置角色/保留身份/`builtin.` 前缀冲突拒绝；四类分别统计；重复调用 `load()` 幂等。自动发现不强制启用，沿用现有启停/卸载规则；删除外部文件后重新生成清单只是不再自动加载，已存进存储的内容仍由现有管理界面启停/卸载。
- **调试与文档**：`js/debug.js` 在原调试面板新增「自动内容清单」区块，显示生成时间/版本、四类发现/成功/跳过/失败数量与失败文件列表；`main.js` 在清单缺失或有问题时 `console.warn` + 延迟 toast。新增 `docs/自动内容发现与加载.md`，同步 `README.md`、`AGENTS.md`、`docs/CHANGELOG.md`、`docs/决策记录.md`（D-025）。
- **测试**：`python tools/build-content-manifest.py` 根目录空目录/样例目录/损坏 JSON 不覆盖/重复 ID/空目录均验证；`node tests/run-tests.js` **65 项**全部通过（新增 T59）；`node tests/browser-smoke.js` **150 项**全部通过（新增 B18 四项）；项目无构建系统，`tools/build.py` 不存在。

## 世界状态系统与可扩展属性架构（2027-01-01）

- **定位**：按《拾光》世界状态系统与可扩展属性架构开发委托书 v1.0 完成全部开发（用户确认不再分阶段）：不重写旧数值/剧情/双池行为，建立统一字段注册、读写、条件、效果事务、历史、模型上下文、结构化穿着与可扩展属性，并向剧情引擎、事件/动作双池、模型提示词、调度器与档案界面接入。
- **新增数据文件**：`data/world-fields.js`：`worldFields`（世界 `day(别名 date) / slot / time(派生只读) / place / weather / season`、`story.flags`、玩家外观 `hairStyle/hairColor/eyeColor`、身体 `bust/waist/hips`、`player.outfit` 虚拟结构与 `outfit.legacyText`）、`worldFieldOverrides`（`player.name`、`stamina/stress`、`height/weight` 别名、`relationship.affection/trust`）、`outfitSlots`（10 槽位，`jewelry/accessory` 多件）、`worldSlotClock`（`08:10 / 13:40 / 21:20`）。
- **新增核心模块**：`js/world-state.js`（`Game.WorldState`）：9 种字段类型（string/number/integer/boolean/enum/date/time/array/object）注册表与静态校验；来源角色 `system/story/scheduler/event/action/model`，`model` 不可直接写（`MODEL_WRITE_FORBIDDEN`）；`get/getMany/set/add/remove/applyEffects`（单次 ≤64 条，快照回滚、全成或全不变，失败不写历史/不保存，`save:false` 批量只保存一次，`dryRun/validateOnly` 只预演）；`validateEffectsStatic/proposeChanges`（字段定义需 `modelSuggestable:true`，归一化为 `allowModelSuggest`，仅此类字段可提建议且 dry-run 不落盘）；变更历史最多 500 条，`getHistory` 支持 `limit/path/fieldId/source/operation/characterId/sinceSeq/all`；`validateCondition/evaluateCondition`（`eq/neq/gt/gte/lt/lte/in/contains/exists` + `all/any/not`，支持 `relationship[self]|focus.*` 占位，缺上下文 `MISSING_CONTEXT`）；`getModelContext` 防泄漏（仅 `modelReadable` + `modelVisibleTo` 匹配字段，关系只读自己）；穿着 API `defineOutfitItem/equipItem/unequipSlot/getOutfit/getOutfitSummary/listOutfitItems`（无结构化穿着回退旧 `playerStats.outfit`）；评分字段 `validateScoreFields/computeScoreFields`。
- **旧字段唯一权威与存档兼容**：旧 `playerStats / charStats / state.day·slotIndex·place` 保持唯一权威，WorldState 仅映射/别名（不复制旧值）；`state.worldState = {version:1, values, characters, flags, outfit:{slots,items}, history, historySeq}`；`SAVE_VERSION` 仍为 6；旧档自动补默认、非法值回退默认、重复规范化幂等；`State.reset()` 清空世界进度但保留字段定义；`State.applyStats/applyCharStats/setPlayerStat/setPlayerStatsBatch` 保留旧夹取与 `statLog`，内部委托 WorldState；批量保存支持旧 `key` 与新 `fieldId` 混合事务。
- **模块接入**：`index.html` 与 `tests/run-tests.js` 加载顺序加入 `data/world-fields.js`（`data/rules.js` 后）与 `js/world-state.js`（`js/presentation.js` 与 `js/state.js` 之间）；`js/model.js` 的 `relationStateLine/playerContextBlock` 改读 `getModelContext`（大世界/微信共用，姓名空仍不输出【玩家资料】）；`js/scheduler.js` 事件/动作结算与 `advanceSlot/travel` 写世界状态并带来源；`js/character-context.js` 关系经 WorldState 读取；`js/ui.js`「我的档案」自动渲染玩家 `worldValue` 可编辑字段（number/integer/boolean/enum/string/date/time/array），一次批量事务保存、越界 toast 拒绝、成功后保存并重绘。
- **剧情引擎**：节点新增 `when / fallbackNodeId / effects`，选项新增 `effects`；`evalStoryCondition` 支持旧 `{var}` 条件与新 `{path}` 条件在 `all/any/not` 中混用；`when` 不满足走 fallback（>16 层 `CONDITION_LOOP`，无 fallback `NODE_UNAVAILABLE`），条件求值错误 `CONDITION_ERROR`；节点 `effects` 首次进入事务执行，失败 `STATE_EFFECT_FAILED` 且整批回滚、不改 `run/enteredNodes/variables`（停留在原节点，不写 `run.error`）；选项先判 `when`（`OPTION_UNAVAILABLE`/`CONDITION_ERROR`）、再解析跳转、再事务执行 `effects`（失败不写 `setVariables/choices/completedNodes` 不跳转）；`submitInput` 的玩家写入合并为一次 story 来源 WorldState 事务（`outfit` 映射 `player.outfit.legacyText`，失败 `PLAYER_WRITE_FAILED`）；导入校验拒绝非法条件/效果/无 `when` 的 `fallbackNodeId`/不存在目标，`buildCanonical` 保留新字段，可达性 BFS 含 fallback 边。
- **双池接入**：`js/content-packs.js` 校验新增 `stateConditions`（`require/exclude`）、`scoreFields`、`requiresFields`（包顶层与条目级）；`js/interaction-events.js`/`js/actions.js` 保留新字段并运行期硬过滤 `stateConditions`、评分 `stateFit`（声明 `scoreFields` 时权重允许 `stateFit`，未写自动补 `0.15` 再归一化；字段须声明 `eventScoring/actionScoring` 否则导入拒绝）；缺字段/类型错误/未授权写入排除 reasons，候选行保留 `stateFitDetails`；`statsOf/statsFor/emotionProfile` 经 WorldState 读取关系与状态（旧回退）；旧内置包/未声明新字段的包行为与维度不变。
- **测试**：`node tests/run-tests.js` **64 项**全部通过（新增 T48–T58：字段类型/范围/默认/别名/旧权威/冲突/边界、权限/模型建议、事务回滚/保存次数/dryRun/历史上限、旧档迁移/幂等/重开、story.flags、结构化穿着、模型上下文防泄漏/动态注册、剧情 when/fallback/effects/选项回滚/静态拒绝/环、双池条件与评分/缺字段/旧包兼容、档案批量事务与模块接入/来源、条件操作符与关系占位符）。`node tests/browser-smoke.js` **146 项**全部通过（新增 B17：真实 `file://` 刷新持久化、档案面板渲染发色/腰围并保存、越界拒绝、页面内导入并运行带 when/effects 的剧情到结束卡；原 139 项保持通过）。
- **文档**：新增 `docs/世界状态系统.md`；同步 `README.md`、`AGENTS.md`、`docs/开发说明书.md`、`docs/数据结构说明.md`、`docs/内容包规范.md`、`docs/动作系统设计说明.md`、`docs/剧情脚本Schema.md`、`docs/剧情节点执行规则.md`、`docs/决策记录.md`（D-023、D-024）。项目无构建系统，`python tools/build.py --check` 无法执行（不存在 `tools/build.py`），以两套测试为验收。
- **已知边界**：剧情效果与跳转不是跨引擎全局原子事务（效果事务失败会回滚，但效果成功后目标 `enterNode` 失败不会回滚此前已成功的父节点 `completedNodes`、选项变量/选择记录及已生效效果）；旧事件运行标记 `state.flags` 与 `story.flags` 并存不迁移；剧情引擎运行期不绑定角色上下文，关系占位条件/效果会明确报 `CONDITION_ERROR`/`STATE_EFFECT_FAILED`；`requiresFields` 目前是导入期依赖声明校验，运行期不因缺值单独排除（`scoreFields` 缺字段会排除）；档案面板不直接编辑 `object` 字段；异步 `State.save()` 失败沿用旧保存错误机制。

## 通用剧情卡片系统与界面表现层基础架构（2027-01-01）

- **定位**：按《拾光》剧情卡片系统与界面表现层基础架构 DeepSeek 开发委托书 v1.0 实现：剧情内容、节点执行、卡片表现、媒体资源、界面编排分离；不重写现有聊天/事件池/动作池/角色卡，不新增第三方框架或构建步骤。
- **表现层模块**：新增 `js/presentation.js`（`PRESENTATION_VERSION = 1`）：`messageEnvelope / normalizePresentation / messageData / resolveBackground / storyCardPresentation / registerTheme / resolveTheme / listThemes`；普通聊天消息通过 `UI.messageAttrs` 写入 `data-message-id / data-message-type / data-speaker-id / data-presentation-variant / data-theme-id / data-background-id`；剧情卡片输出同一套表现元数据及默认 variant；仅建立主题/背景数据接口与未来规则，不实现透明气泡、自定义背景、自动切换或毛玻璃效果。
- **媒体资源库**：新增 `js/media-store.js`（`MEDIA_SCHEMA_VERSION = 1`）：IndexedDB `media` 仓库（`DB_VERSION = 3`）/ localStorage `textgame.media.v1` / 内存回退；按文件头识别 JPEG/PNG/静态与动态 WebP/GIF/MP4/WebM；限制图片 8MB、动图 12MB、视频 40MB、总库 200MB（LS/内存回退 512KB / 1.5MB）；CRC32 指纹去重、ID 冲突校验、配额错误映射；引用检查 `REFERENCED` 防误删，`force:true` 才可强删；对象 URL 注册、释放与 `activeUrlCount` 检查；预留 `getBytes / exportManifest`（不实现 ZIP）。
- **剧情引擎**：新增 `js/story-engine.js`（`STORY_SCHEMA_VERSION = 1`、`STORY_STATE_VERSION = 1`）：独立剧情包校验/规范/导入/冲突替换/启停/卸载/导出；`start / continueNode / submitInput / selectOption / getCard`；声明式条件 `eq/ne/exists/all/any/not`，不使用 eval；`guard:{runId,nodeId,visitSeq}` 防重复与旧卡片（`STALE`）；节点进入 `setVariables` 仅执行一次；`player.<字段>` 仅允许写入文本型玩家资料，`variables.*` 存剧情变量；运行快照 `packSnapshot` 保证停用/卸载后仍能继续；`state.story` 增量字段带版本，旧档缺失自动补齐；`history` 上限 20；`modelContext` 默认只提供玩家姓名，剧情变量默认不暴露。
- **玩家姓名接入**：`data/rules.js` 玩家资料新增文本字段 `name`（名字）；输入卡 `writeTo:"player.name"` 通过 `State.setPlayerStat` 写入 `state.playerStats.name`；`js/model.js` 的 `playerContextBlock` 在大世界和微信请求附加 `【玩家资料】玩家姓名：…`。
- **卡片渲染**：新增 `js/story-cards.js`（`STORY_CARDS_VERSION = 1`）：文本、输入、单选、图片、GIF、视频、结束七类卡片；统一 `dataAttrs` 输出；默认 variant；必填/长度校验错误内联显示；图片 contain/cover 与尺寸上限；GIF/动态 WebP；视频 `controls` 且不默认自动播放；媒体加载失败占位与对象 URL 释放（含卡片已切走时的异步取消）；所有用户文本转义；未知卡片类型安全占位。
- **剧情 UI 与存储**：`js/store.js` 的 IndexedDB 升到 `DB_VERSION = 3`（保留 `saves`/`contentPacks`，新增 `storyPacks`/`media`）；新增 `js/story-ui.js`：独立 `#story-layer` 全屏剧情层、顶栏「继续剧情」、刷新自动恢复 `running` 剧情、结束卡渲染、最小化/关闭释放媒体 URL；设置页「剧情与媒体资源」→「打开剧情与媒体库…」支持剧情 JSON 预览/确认/同 ID 冲突保留或替换/查看/启停/开始试玩/导出/卸载，媒体导入（自定义 ID）、用量与配额估算、缩略图/预览、删除引用二次确认；`examples/story-demo.json` 最小示例（8 节点，输入姓名写玩家资料 + 两分支）。
- **重开与存档**：`State.reset()` 清空 `story.active/history` 与 `playerStats.name`，保留模型配置、角色卡/世界书/头像、内容包、剧情包和媒体资源库；旧存档自动补 `state.story`，坏 active/缺失节点安全处理；导出/导入存档不包含剧情包与媒体库。
- **测试**：`node tests/run-tests.js` 53 项全部通过（新增 T40 表现层信封/主题回退；T41 剧情包校验/预览/冲突/替换/启停/导出；T42 完整流程/必填/分支/防重复/结束；T43 玩家姓名进入大世界与微信请求、剧情变量默认不暴露；T44 文件头识别/去重/ID 冲突/媒体导入重载/引用保护与强删/配额/URL 释放；T45 七类卡片渲染/转义/默认表现/视频自动播放限制/错误卡；T46 旧档兼容/坏 active/State.reset 保留剧情包与媒体；T47 条件/分支顺序/恢复不重复写变量）。`node tests/browser-smoke.js` 139 项全部通过（B1 断言 DB v3 与 4 个对象仓库；新增 B16 管理面板与媒体/剧情全链路、真实浏览器 canvas 生成 PNG/WebM、GIF、防连点、对象 URL 计数、刷新恢复、最小化与继续、重开保留剧情包/媒体库；Windows 测试清理按临时 profile 杀无头 Edge 进程树，避免残留进程串档）。
- **文档**：新增 `docs/剧情脚本Schema.md`、`docs/卡片类型说明.md`、`docs/剧情节点执行规则.md`、`docs/媒体资源库规范.md`、`docs/表现层架构说明.md`、`docs/如何新增卡片类型.md`、`docs/如何编写剧情JSON.md`、`docs/如何导入和测试剧情包.md`、`docs/数据结构说明.md`；同步 `README.md`、`AGENTS.md`、`docs/开发说明书.md`、`docs/决策记录.md`（D-022）、`docs/内容包规范.md`。真实大模型 API 的剧情输出未做端到端实测。

## 内容包管理与角色行为画像升级（2026-12-31）

- **定位**：按《拾光：内容包管理与角色行为画像升级 DeepSeek 委托书》把事件/动作从写死的两段数据升级为「内置包 + 可导入内容包」并接入角色七维行为画像。不新增模型调用，不改固定剧情/任务/好感信任/时间；行为画像只影响软评分，所有硬性准入与玩家拒绝优先。
- **全局规则集中化**：新增 `js/content-rules.js`（`Game.ContentRules`）：事件/动作默认权重与基础分、候选窗口（5）、历史上限（40）、合法类别/地点/时段/12 个信号/6 个情绪维度、旧六性格键、七维行为画像 `BEHAVIOR_DIMS`（`initiative / physicalIntimacy / emotionalExpression / socialPreference / adventurousness / emotionalOpenness / relationshipPace`，默认 0.5）、亲和度混合比例（事件 .65/.35，动作 .60/.40）、关系推进速度敏感度（relationship .25 / intimacy .35）、内置包元信息。
- **内容包格式与校验**：`js/content-packs.js`（`Game.ContentPacks`）：支持 `schemaVersion=1` 的 `interaction-events` 与 `actions` 包；`packId` 3–64 字符且不能以 `builtin.` 开头；`packName`/`packVersion` 必填；1–200 条、单包 ≤512KB；条目 ID 2–120 字符且全局唯一；条目 `category/places/slots/weights/considerations/requirements/context/cooldown/mood/personality/signal/characterAffinity` 逐项校验；未知字段警告但保留导出；非法包给出具体错误信息。内置包 `builtin.interaction-events`（6 事件）与 `builtin.actions`（20 动作）由数据动态构造，导出保留原始条目并可被校验（改掉保留 `packId` 后），内置包可停用不可卸载。
- **预览/导入/冲突/存储原子性**：`previewImport` 返回总条数、新增/已有、`packId` 冲突、内容 ID 冲突（含所属包）、错误与警告、`canImportNew/canReplace`；同 `packId` 未传 `replaceExisting:true` 返回 `PACK_ID_CONFLICT`，UI 显示「取消导入 / 保留现有包 / 替换现有包」；与内置或其它用户包条目 ID 冲突返回 `CONTENT_ID_CONFLICT`；替换是整包替换不合并；存储写入失败返回 `STORAGE_ERROR` 且不更新内存、不破坏现有内容。`exportPack` 导出用户包后再导入内容等价。
- **独立持久化与迁移**：`js/store.js` 的 IndexedDB 升到 `DB_VERSION = 2`，保留 `saves` 对象仓库并新增 `contentPacks`（`{key,value}`：`pack:<packId>`、`meta:builtins`），升级只建新仓库不清库；localStorage 回退用独立键 `textgame.contentpacks.v1`；内容库 JSON 损坏不静默清空，报错提示且内置包仍可用。内容包不属于存档：`State.reset()` 不删内容包，导出/导入存档不带内容包，内容包内容不进入角色卡、记忆或提示词。
- **事件运行快照与历史保留**：进入互动事件时保存 `activeInteraction.snapshot`（title/category/background/theme/potentialDirections/narrativeIntent/narrativeGuidance/actionCategories/endConditions/packId/source/builtin）；`beginTurn/afterTurn/promptInfo/end` 均用快照，事件包停用或卸载后当前互动仍可完成且不重抽，结束摘要标题来自快照；旧 v6 无快照的 active 加载时尝试从当前库补齐（既无快照又无库定义且无 eventId 才清空）。`interactionState.recent` 不再因事件 id 不在当前库而丢弃历史；动作抽取时把动作定义快照存入 decision，`recordSelected` 在库缺失时用快照兜底；带 `packId` 的历史动作在规范化时保留但不参与后续抽取。
- **角色行为画像**：新增 `js/character-context.js`（`Game.CharacterContext`）读取角色卡 `data.extensions.shiguang.behaviorProfile`（兼容顶层 `data.behaviorProfile`）；缺失/非法值安全处理并记录 issue；`affinityScore` 只对条目显式声明维度做 `1-|value-target|` 权重归一；`blendAffinity` 混合旧 `personalityPref` 与画像亲和度；新增 `getContext(s, charId)` 与 `getCharacterContext(charId[, s])` 统一汇总画像、特质、好感信任、当前情绪画像、已衰减玩家信号、最近动作与最近选择。不写回角色卡、不给默认 NPC 预填画像（默认全 0.5，旧行为不变）。
- **评分接入**：事件 `personalityFit`、动作 `personality` 读取 `characterAffinity`；动作 `relationshipScore` 对 `relationship`/`intimacy` 按 `relationshipPace` 全局衰减（好感不能覆盖）；画像只影响软评分，硬门槛/玩家拒绝/动作类别/固定剧情/冷却不变，`physicalIntimacy` 高不绕过同意/门槛；NPC 之间画像、信号、历史、最近选择隔离。内置 6 个事件与 20 个动作补充 `characterAffinity` 建议配置（目标均为 0 或 1 的可解释倾向）。
- **提示词**：`js/model.js` 的事件情境块加入「希望呈现的感觉 / 表演提示」（`narrativeIntent/narrativeGuidance`），动作块有配置时自然加入；明确它们只是故事氛围与参考，不能覆盖角色设定、系统规则、玩家自主或安全边界；不泄漏 `packId`、候选、评分字段。
- **UI 与调试**：设置页新增「事件与动作内容库」入口（`#set-content-library`）；内容库面板分事件包/动作包列表，含存储与只读规则说明、导入预览（条数/新增/已有/冲突/错误/警告）、同 `packId` 三选一按钮、查看条目、导出 JSON、启用/停用、卸载；导入文件输入 `lib-event-file` / `lib-action-file`。调试面板新增停用内容包及原因、每个角色行为画像（已声明/未声明）与七维数值、事件 `focusAffinity`、动作 `characterAffinity`；保留原区块标题。
- **测试**：`node tests/run-tests.js` 45 项全部通过（新增 T35 画像/统一上下文/NPC 隔离/同意门槛；T36 校验/预览/冲突/替换/导出回环；T37 启停/卸载/持久化/重开隔离/存储失败原子性/内容库损坏；T38 事件快照/卸包续跑/动作历史保留/旧 v6 快照补齐；T39 各 1000 次分布模拟 + 硬禁用 0 次 + 非 100% 必出）。`node tests/browser-smoke.js` 103 项全部通过（B1 改为 DB v2 断言；新增 B15 内容库界面全链路、IndexedDB `contentPacks` 持久化、调试面板行为画像展示）；`proxy.py` 未改。
- **文档**：新增 `docs/内容包规范.md`；同步 `AGENTS.md`、`README.md`、`docs/开发说明书.md`、`docs/动作系统设计说明.md`、`docs/决策记录.md`（新增 D-021）。真实大模型 API 尚未实测。

## 事件池与动作池双机制改造（2026-12-31）

- **定位**：按《拾光：事件池与动作池双机制改造委托书》把原动作系统 MVP 升级为两条独立通用池：互动事件池负责「这一段会不会进入一个短互动事件、处于什么模式、何时结束」，动作池只在互动事件的动作轮运行。保持纯前端、零新增模型调用、不改固定剧情事件/任务状态机/好感信任/时间。
- **新增通用引擎**：`js/pool-engine.js`（`Game.PoolEngine`）：权重归一与校验、基础分+100×Σ(特征×权重)、重复惩罚累乘/夹取、高分候选窗口（默认前 5）后按权重随机抽取（不是固定选前三）、可复现种子随机数、安全数值工具。
- **互动事件库与事件池**：新增 `data/interaction-events.js` 6 个中性事件（咖啡店 4、公司 2）与 `js/interaction-events.js`（`Game.InteractionEvents`）。硬性准入：固定剧情/任务队列占用、已有互动事件、地点/时段/参与者/在场/关系门槛/标记不符、同事件仍在冷却（默认 8 轮）直接排除；七维评分（权重默认：情境 .28 / 关系 .14 / 情绪 .16 / 玩家信号 .14 / 性格 .09 / 作息 .09 / 新鲜度 .10，基础分 26）后扣重复惩罚，取前 5 名按最终分权重加权随机抽 1；场景开场触发概率 0.7，未抽中/无候选则自由场，记录 `lastDraw` 原因与 trace。
- **动作池改造**：`js/actions.js`（`Game.Actions`）只在互动事件的动作轮对当前互动 NPC 运行，硬筛在场、事件允许的动作类别、好感/信任门槛；接话轮、自由场、无动作事件、不在场、phone 模式一律无候选；六维评分（关系/情境/性格/情绪/玩家信号/新鲜度，基础分 20）、重复惩罚、冷却归零、取前 5 加权随机抽 1；近期拒绝/保持距离抑制关系/亲密动作但日常动作仍可用；NPC 间动作历史、信号、焦点完全隔离。
- **事件生命周期**：`activeInteraction` 记录事件 id、轮数、min/max 轮、动作类别、preferredActionRate（默认 0.2，全局上限 0.45）、最近 decisionId。每轮由 JS 判定动作轮/接话轮；动作轮给动作，接话轮只接话；达到 `maxTurns` 结束，从 `minTurns` 起按事件概率自然结束，玩家 `leave/pause` 信号可提前结束；失败/取消不记轮次；结束后不自动连抽下一个事件，回到自由交流场；固定剧情事件优先且不注入互动/动作块。
- **提示词与协议**：`Model.buildRequest` 接收 `turnCtx`（不自动求候选），大世界「这一轮的节奏」后依次注入 `【当前互动情境】`（仅事件期间）、`【本轮行为意图】`（仅动作轮，内含「本轮你会进行的动作是…」）、`【末尾信号元数据（不是台词）】`（大世界始终注入）；提示词只保留自然描述与 `version/playerSignals` 协议，不含事件池/评分/候选/系统校验等内部词；模型不选动作 id，旧 `chosenActionId` 只记入 `ignoredActionChoice`；`playerSignals` 扩为 12 个（增加 pause/leave），每角色最多 8 条、5 回合过期、衰减 0.6；电话/微信不注入任何事件或动作块；解析/流式隐藏/记忆干净逻辑沿用。
- **调度与状态**：`Scheduler.say` 在开场/固定事件后推进互动轮次；双 NPC 同轮只计 1 个事件轮、只抽 1 个动作、只入账 1 次、请求数不增；重试/重新生成复用保存的 `decisionId` 与动作幂等回放（重试成功补回被失败回滚的事件轮）；互动事件进行中禁止 travel（`blockedByInteraction`）；`State` 升到 `SAVE_VERSION = 6`，新增 `activeInteraction`、`interactionState`，扩展 `actionState.lastSelection`；旧 v5 自动迁移；`State.reset()` 清空互动/动作运行态但保留 `settings`、角色卡（含世界书）、头像与 `charSeq`。
- **调试**：`js/debug.js` 区块改为「互动调度（事件池与动作池 · 调试）」，显示当前互动事件/背景、本轮模式、最近事件抽取与候选、动作六维/基础分/重复扣分/最终分/排除原因、最近玩家信号/已衰减信号/最近动作记录/最近元数据校验；快照不含 API key。
- **文档**：重写 `docs/动作系统设计说明.md`、`docs/动作系统实施计划.md`，同步 `AGENTS.md`、`README.md`、`docs/开发说明书.md`、`docs/决策记录.md`（新增 D-019）。
- **测试**：`node tests/run-tests.js` 40 项全部通过（T28–T34 重写为双池测试）；`node tests/browser-smoke.js` 90 项全部通过（B14 重写为双池浏览器链路，B13 增加互动/动作运行态清空断言）。真实大模型 API 尚未实测。

## 动作系统（Action System）MVP（2026-12-31）

- **定位**：轻量混合 Utility AI，不推倒现有调度器/事件/记忆/UI；不新增模型调用、不改好感/信任/flag/witnesses/时间/事件，不接微信私聊。JS 负责硬筛选、六维评分、候选白名单、元数据校验与状态持久化；模型只在同一次大世界回复末尾报告选择与玩家信号。
- **动作库**：新增 `data/actions.js`，共 20 个动作：日常 6（`share_memory / ask_personal / listen_closely / tease_gently / change_topic / stay_silent`）、情绪 5（`compliment / show_concern / seek_comfort / apologize / express_displeasure`）、关系 4（`test_feelings / express_care / show_jealousy / suggest_next_date`）、亲密 5（`move_closer / offer_hand / hug / attempt_kiss / confess_feelings`）。每个动作有六维权重（和=1）、关系门槛、冷却/重复惩罚、情境/性格/情绪/信号偏好；`offer_hand/hug/attempt_kiss/confess_feelings` 的 `interaction:"response"`，其余 `none`；`effects` 为空骨架。
- **核心逻辑**：新增 `js/actions.js`（`Game.Actions`）：硬筛选（在场、启用、关系门槛；亲密动作遇近期 `rejection/distance` 或该动作被拒绝直接排除；phone 无候选）、六维评分（`relationship/context/personality/emotion/playerSignal/freshness`）、候选（最多 4，`minCandidateScore=0.34`，`selectionJitter=0.05` 可注入 `rand` 复现）、元数据校验/结算、`normalizeState`、调试快照。信号 10 个固定枚举，每角色独立最多 8 条、5 回合 TTL、衰减系数 0.6。
- **请求与协议**：`Model.buildRequest` 接受第五参 `{candidates,turn}`（缺省自动求候选），大世界「这一轮的节奏」后注入候选区块（仅非空）与 `【末尾行为元数据】` 协议（大世界始终注入），随后仍是 `post_history_instructions` 与最终玩家消息；返回 `actionCandidates/actionTurn`。`buildPhoneRequest` 不注入任何动作内容。`parseWorldReply` 返回 `{raw,text,segments,meta,metaError}`，剥离 `[[SHIGUANG_META]]...[[/SHIGUANG_META]]` 及孤立标记；坏 JSON/未知版本/无元数据不影响正文；`streamVisibleText` 流式隐藏未完成标记；mock 回复周期性附带合法 meta。
- **记忆干净**：`Memory.appendWorldReply / replaceWorldReply` 只把剥离元数据后的正文写入 `text` 和 `raw`，返回 `parsed`；完整原文只保留在 `calls` 调试记录。动作不写流水账、不改 `witnesses`。
- **调度/UI**：`Scheduler.say` 每次玩家发言 `actionState.turn+1`；每个实际回话 NPC 独立算候选并在成功后 `Actions.applyMeta`；`turns[].metaResult`。UI 直播用 `liveVisibleText` 隐藏元数据；重试/重新生成成功后结算，重新生成按新 `replySeq` 替换旧记录不重复结算。
- **状态**：`state.actionState = { turn, recent, playerSignals, lastMeta }`，不升 `SAVE_VERSION=5`；`State.fresh/normalize/reset` 已接入（旧档补齐、坏字段裁剪、`reset` 保留配置/角色卡/世界书/头像）。
- **亲密 pending**：接触类动作发起记 `pending_response` 不自动接受；下一回合同一角色按本轮玩家信号结算：`rejection/distance ≥0.4` → `rejected`；`warmth/initiative/flirtation ≥0.55` → `accepted`；否则 `cancelled`；`resolvedBy` 记录来源；第一版不改数值。
- **调试**：`js/debug.js` 新增「动作系统（大世界动作池 · 调试）」区块：每角色候选、可展开 20 动作六维分/基础分/重复扣分/最终分/排除原因、最近元数据校验、最近动作与信号。
- **文档**：新增 `docs/动作系统设计说明.md`；同步 `AGENTS.md`、`docs/开发说明书.md`、`docs/决策记录.md`、`README.md`、`docs/动作系统实施计划.md` 标注。
- **测试**：`node tests/run-tests.js` 41 项全部通过（新增 T28–T35）；`node tests/browser-smoke.js` 89 项全部通过（新增 B14）；`python -m py_compile proxy.py` 通过。**真实大模型 API 尚未实测**，只用模拟模式/假接口/桩与 Edge 无头验证。

## 重开按钮改为“只回滚游戏内容”（2026-12-31 后续调整）

- **问题**：原 `State.reset()` 直接用 `fresh()` 覆盖整份状态，连 `settings`（接口地址、模型名、密钥、采样参数、模拟/真实模式）、`charCards`（玩家改过/导入的角色卡及 `character_book` 世界书）和头像都一起重置。
- **改法**：`State.reset()` 先建新局，再保留旧的 `settings`、`charCards`、`charAvatars`、`charSeq` 并深拷贝；日期/时段/地点、玩家与角色数值、事件进度、流水账/角色记忆、聊天记录、任务、长期记忆压缩、调用记录、草稿与随机种子回到新局，`normalize` 为导入角色补齐默认数值。
- **文案**：设置页「重新开始」与调试面板「重开」的提示/确认文案同步说明保留范围。
- **测试与文档**：新增单元 T27、浏览器 B13；自动测试 33 项、浏览器冒烟 85 项全部通过；同步更新 `AGENTS.md`、`README.md`、`docs/开发说明书.md` 与三份稳定性报告的后续说明。

## 停用「本场摘要」（2026-12-31 后续调整）

- **判断依据**：本场原话已逐条写入 `state.log` 并带 `witnesses`，角色长期记忆由 `Memory.ensureDigest` 自动按角色压缩旧记录；本场摘要再调用一次模型复述同一场并写入 `kind:"summary"`，属于重复记录，且增加一次模型调用、额度消耗和玩家确认弹窗。
- **移除生成与保存链路**：`Scheduler.endScene` 不再生成 `summaryDraft`/`draft`，`draftSummary/saveSummary/discardSummary` 从调度器移除；`UI.onEnd` 不再弹摘要框；`init/closeSheet/refreshAll` 与 `debug.js` 的草稿区块、`state.js` 的 `summaryDraft`/`draftFromV1` 一并清理。`State.normalize` 会删除旧存档残留的 `summaryDraft`。
- **兼容旧存档**：既有 `kind:"summary"` 流水账及 v1 `__summary__` 旧调用记录继续保留，界面/调试筛选/长期记忆压缩照常读取，仅把显示文案标为「旧版摘要」，避免与当前流程混淆。
- **测试与文档**：T1/T4/T6/T7、浏览器 B3 改为验证“结束本场不再产生摘要/不调模型，原话按 witnesses 留档”，B4 文案同步；自动测试 32 项、浏览器冒烟 82 项全部通过；`AGENTS.md`、`README.md`、`docs/开发说明书.md` 与三份稳定性报告已补充本调整说明。

## 稳定性审计与修复（2026-12-31）

- **P1 私聊失败重试记忆泄漏**：`Scheduler.say` 为每个角色请求写入 `req.witnesses`，失败返回体带回原始 `witnesses`；`UI.onSay` 失败分支与 `UI.onRetry` 只复用业务层受众，不再调用 `State.presentIds()` 重新推导；没有有效原始受众时拒绝写入。公开/私聊正常路径不变，记忆过滤规则未改。
- **P1 损坏/未知版本存档不被静默覆盖**：`Store.writeRecovery/readRecovery` 增加恢复备份（IndexedDB `backup:recovery`，localStorage 回退 `textgame.save.recovery`，另在会话内存保留）；`State.load` 在 JSON 解析失败或版本无法识别时先备份原文并设置明确提示；备份失败时暂停自动保存，避免 `Scheduler.boot`/`pagehide` 覆盖原始 current，直到玩家在调试面板导出备份后解除。调试面板新增「导出损坏存档备份」。
- **P2 旧记录缺 witnesses 兜底**：`State.normalize/cleanLog` 把缺失或非法的 `witnesses` 收紧为 `[]`，角色看不到且请求构建不抛错。
- **测试**：新增单元 T24（私聊/公开重试、重新生成、请求上下文）、T25（坏档/未知版本备份、保存保护）、T26（缺字段旧记录）；新增浏览器 B12（私聊失败重试 UI 不泄漏给周老板）。自动测试 32 项、浏览器冒烟 85 项全部通过。
- **文档**：修正 `AGENTS.md`、`README.md`、`docs/开发说明书.md` 中把仓库根目录写成 `text-game/` 的路径漂移，并新增三份审计/修复/测试报告。

## 模型思维链「内心戏」· 流式实时显示（2026-12-31）

- 模型请求默认改为 SSE 流式（`stream:true`，设置页新增「流式输出」开关），`Model.call(req, opts)` 支持 `opts.onDelta({type:"reasoning"|"content", delta, text, finish})` 实时回调。
- 新增 `pieceText / deltaReasoning / readStreamResponse`：兼容 `reasoning_content`、`reasoning`、`reasoning_details` 与字符串/数组 content，支持跨多字节分块的 SSE 解析；无 `body` 或 `application/json` 的兼容接口自动回退普通解析。
- `proxy.py`：POST `/v1/...` 遇到 `text/event-stream` 逐块读取并 flush 转发；GET `/v1/...`（拉取模型列表）也转发给上游。
- 角色回复记录新增 `thinking` 字段保存完整思维链，只展示给玩家，不进入 `text/raw`、记忆、摘要、压缩或后续提示词；微信一次多条时只挂第一条；重新生成会覆盖，旧消息无字段不显示。
- 界面新增爱心 +「内心戏」折叠块（深蓝半透明气泡、爱心脉动、斜体思维链、可折叠、带「复制」按钮）；生成期间显示爱心脉动与实时思维链/正文，结束后落为正式折叠块；大世界与微信都支持。
- 玩家发消息后立即显示玩家消息，随后进入带爱心的「内心戏」占位，再实时显示模型思考与正文。
- 新增自动测试 T23、浏览器 B11（流式占位、内心戏折叠、微信挂载）；自动测试 29 项、浏览器冒烟 83 项通过。

## 玩家消息即时显示（2026-12-31）

- 大世界 `Scheduler.say` 与微信 `Phone.chatSay` 在玩家消息落账后立刻 `State.save()` 并回调界面刷新，不再等模型返回才一起显示。
- 进度回调统一为事件对象：`{type:"player", record}` 在玩家消息落账时触发，`{type:"char", char, record}` 在角色回复追加后触发。
- 失败时玩家消息保留且只记一次；重试只追加角色回复，不重复写入玩家消息。
- 新增自动测试 T22；自动测试 28 项、浏览器冒烟 78 项通过。

## 模型配置页升级（2026-12-31）· 参数真实生效

- 设置面板升级为「模型配置」页，分：运行模式 / 接口地址 / 模型（拉取模型列表）/ 密钥 / 采样参数 / 回复长度与思考 / 测试连接与保存。
- `settings` 新增并自动补全：`temperature`（0.9）、`topP`（1）、`frequencyPenalty`（0）、`presencePenalty`（0）、`worldMaxTokens`（700）、`phoneMaxTokens`（120）、`reasoningReserve`（0=自动）。
- `Model.buildPayload` 统一组装请求体：`temperature`、`top_p`、`frequency_penalty`、`presence_penalty`、`max_tokens` 全部真实写入；越界/留空自动夹回默认值；调用记录 `params` 同步记录这些实际值。
- `max_tokens` 公式：分模式回复上限（可改）+ 思考预留（手动填或模型名自动识别 3072）+ 重试追加额度；旧版 `maxTokens` 超过 1200 的预算自动迁移为 `reasoningReserve`。
- 新增 `Model.listModels` 与设置页「拉取模型列表」按钮（GET `{endpoint}/models`），返回去重排序后的模型 id。
- 新增自动测试 T21 与浏览器断言（模型配置控件、保存生效、恢复默认）；自动测试 27 项、浏览器冒烟 78 项通过。

## 阶段八补丁（2026-12-31）· 修复推理模型正文被思考挤空

- 修复「接口没给出正文（content = null；finish_reason: length）」反复出现：
  - 已知推理模型名（`reasoner` / `deepseek-r1` / `qwq` / `thinking` 等）自动在模式上限外预留 3072 思考额度；
  - `settings.maxTokens` 超过 1200 的部分真正转化为额外思考/输出预算（此前会被模式上限 700/120 截掉，调大无效）；
  - 错误提示明确建议改用普通对话模型（如 `deepseek-chat`）或调到 6000 以上；
  - 「增加额度重试」会在关闭思考的同时再追加 3072 额度，连续失败会提示换模型。
- 新增自动测试 T20；自动测试 26 项、浏览器冒烟 75 项通过。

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
