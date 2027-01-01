# AGENTS.md · 拾光文字游戏开发入口

> 所有接手本项目的 AI / 开发者，先读完本文件，再按需读 `docs/开发说明书.md`、`docs/世界状态系统.md`、`docs/自动内容发现与加载.md`、`docs/内容包规范.md` 与 `docs/数据结构说明.md`；剧情卡片/媒体/表现层看 `docs/剧情脚本Schema.md`、`docs/媒体资源库规范.md`、`docs/表现层架构说明.md`。
> 最后核验：2027-01-01，自动测试 **107 项**、浏览器冒烟测试 **189 项**全部通过（阶段 E0.1 两个 P2 缺陷修复完成后，E0 正式冻结；此前基线 101/160）。

## 1. 项目一句话

本地纯前端文字 RP 游戏「拾光 · 第一章」：HTML + CSS + 原生 JS，无构建步骤，双击 `index.html` 用 `file://` 运行；存档、内容包、剧情包与媒体资源库在浏览器 IndexedDB（回退 localStorage），模型接口通过 `proxy.py` 本地转发。

## 2. 开始工作前必须做

1. 读本文件；涉及规则、提示词、记忆、角色卡、渲染时，再读 `docs/开发说明书.md` 对应章节；涉及世界状态/自定义属性/剧情效果/双池状态评分时必读 `docs/世界状态系统.md`；涉及事件包/动作包/角色行为画像时再读 `docs/内容包规范.md`；涉及剧情卡片/媒体库/表现层时再读 `docs/剧情脚本Schema.md`、`docs/媒体资源库规范.md`、`docs/表现层架构说明.md`。
2. 确认当前基线测试通过（在仓库根目录执行；本地文件夹通常叫 `text-game/`）：
   - `node tests\run-tests.js`（纯 Node，零依赖，当前 107 项）
   - `node tests\browser-smoke.js`（Edge 无头，当前 189 项（含 E0 启动恢复、失败批次与剧情锁定 B23–B26、E0.1 B24 取消保存失败注入）；自动复制通用源码到临时干净副本，排除根内容目录与本地清单并生成空基础清单，不读取/覆盖真实本地内容；默认路径 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，可用 `EDGE_PATH` 覆盖；Windows 按临时 profile 清理测试无头进程树）
   - 修改本地内容后可跑 `python tools\build-content-manifest.py` 生成本地清单 `content-manifest.local.js`（Git 忽略；`--base-only` 重新生成云端空基础清单 `content-manifest.js`；任何错误不覆盖原清单）。该命令不是构建步骤；**不要为了测试覆盖用户已有本地清单**。
   注：项目没有构建系统，不存在 `tools/build.py`，不要执行/声称执行过 `python tools/build.py --check`。
3. 只做用户本轮点名的范围；用户说“仅讨论”时**不要改代码**，只做设计分析。
4. 不确定的现有实现先读源码，不要凭本文件猜测细节。

## 3. 当前状态（改代码前先看）

- 存档版本：`SAVE_VERSION = 6`（`js/state.js`）；旧 v5 自动迁移。2027-01-01 起新增增量字段 `state.story`（`version:1`，`active/history`）与 `playerStats.name`，旧档缺失由 `StoryEngine.normalizeState` / `State.normalize` 自动补齐，不升存档版本号；同日新增 `state.worldState`（`version:1`，`values / characters / flags / outfit:{slots,items} / history / historySeq`），旧档缺失由 `WorldState.createState()/normalizeState()` 补齐，旧 `playerStats / charStats / day / slotIndex / place` 仍是唯一权威值，WorldState 只做映射/别名，不复制第二份；`State.reset()` 清空世界进度但保留字段定义。
- IndexedDB 版本：**`DB_VERSION = 3`**（`js/store.js`）；`saves` 保持原结构，依次新增独立对象仓库 `contentPacks`、`storyPacks`、`media`；升级只建缺失仓库，不删库不清档。localStorage 回退：存档键 `textgame.save.v2`，内容库 `textgame.contentpacks.v1`，剧情库 `textgame.stories.v1`，媒体库 `textgame.media.v1`。
- 阶段八已实现：
  - **大世界自然文本回复**：不加任何标记，不要求 `【可见】/【心理】`；提示词为正向自然叙述说明 + 自然示例。
  - 大世界回复整段写入一条 `say` 并保存 `raw`，场景内所有在场者共享整段记忆；不再自动生成 `inner`；旧 `inner` 记录与隔离逻辑仅作历史兼容。
  - **渲染管线空位**：`js/render.js` + `data/render-rules.js`，支持规则注册/解析/安全过滤/动作注册；默认纯文本转义 + 换行；**未实现任何具体正则/高级渲染规则**。
  - **角色卡原生酒馆 Character Card V2**：`data/characters.js` 默认卡即 V2 结构；游戏专属字段在 `data.extensions.shiguang`；支持 PNG/JSON 导入导出、导入预览、导出 PNG 写入 `tEXt chara`。
  - 角色卡字段 `system_prompt`、`post_history_instructions`、`scenario` 已注入提示词；`first_mes`/`alternate_greetings` 默认空且只保存；`character_book` 只保存不触发。
  - 提示词记录带 `mode`（`world`/`phone`）与模式筛选；`data/prompts.js` 现有 8 个默认关闭的空槽位（含 `renderHintsWorld` / `renderHintsPhone`）。
  - **模型配置页**：设置面板含接口地址、模型名（可 GET `/models` 拉取列表）、密钥、采样参数（`temperature/topP/frequencyPenalty/presencePenalty`）、分模式回复上限（`worldMaxTokens/phoneMaxTokens`）与 `reasoningReserve`；全部真实写入请求体，`Model.buildPayload` 是唯一组装入口；越界/留空夹回默认值。
  - **模型思维链「内心戏」流式显示**：请求默认 `stream:true`（设置 `stream` 开关），`Model.call(req, {onDelta})` 通过 SSE 实时回调 reasoning/content；`proxy.py` 对 `text/event-stream` 逐块 flush 转发。角色回复记录的 `thinking` 字段保存完整思维链，只展示给玩家，不进入任何记忆/提示词/摘要；微信多条回复只挂钩第一条。界面为爱心 +「内心戏」折叠块（可折叠、可复制），生成期间爱心脉动并实时显示思考与正文。玩家消息在 `Scheduler.say` / `Phone.chatSay` 落账后立即回调显示，随后才进入角色生成。
  - **推理模型额度**：`max_tokens = 分模式回复上限 + 思考预留 + 重试追加额度`；`reasoningReserve=0` 时模型名带 `reasoner/deepseek-r1/qwq/thinking/o1/o3/o4` 自动预留 3072；旧 `settings.maxTokens > 1200` 自动迁移为 `reasoningReserve`；重试按钮「增加额度重试」关闭思考并追加 3072。
  - **稳定性修复（2026-12-31）**：私聊请求失败重试复用业务层保存的原始 `witnesses`，不再由 UI 用 `presentIds()` 推导；损坏或未知版本存档读取失败时先备份原文到恢复键 `backup:recovery` / `textgame.save.recovery` 并提示；手改存档缺失 `witnesses` 时收紧为空数组；调试面板可导出损坏存档备份。详见 `docs/核心不变量审计报告.md`、`docs/稳定性修复记录.md`、`docs/稳定性测试报告.md`。
  - **「重开 / 重新开始」只回滚游戏内容**：`State.reset()` 保留 `settings`（接口地址、模型、密钥、采样参数、模拟/真实模式）、`charCards`（含世界书 `character_book`）、`charAvatars` 和 `charSeq`；其余如日期/时段/地点、玩家与角色数值、事件进度、流水账/角色记忆、聊天记录、任务、长期记忆压缩、调用记录与草稿全部回到新局。内容包独立存储，不随重开清除。设置页 `#set-reset` 与调试面板 `#dbg-reset` 共用此入口（T27 / B13 覆盖）。
  - **已停用「本场摘要」**：结束本场只结算并推进，不再生成 `summaryDraft`、不再调用摘要模型、不再弹摘要确认框、不再写新的 `summary` 流水账；原话已在 `log` 中并带 `witnesses`，长期记忆由 `Memory.ensureDigest` 按角色自动压缩。旧存档已有的 `kind:"summary"` 记录继续保留并显示为「旧版摘要」；加载时清理残留的 `summaryDraft` 字段（`State.normalize`）。
  - **互动事件池 + 动作池（双机制，2026-12-31）**：不新增模型调用、不改固定剧情/任务/数值/时间。`js/pool-engine.js` 提供通用准入/评分/重复惩罚/高分窗口（默认 5）/加权随机/可复现随机数；`data/interaction-events.js` 定义 6 个中性互动事件（咖啡店 4、公司 2）并带 `characterAffinity`；`js/interaction-events.js`（`Game.InteractionEvents`）负责硬性准入、七维评分、重复惩罚、窗口加权抽取与生命周期。`js/actions.js`（`Game.Actions`）只在互动事件的动作轮运行，硬筛后六维评分、重复惩罚、取前 5 加权随机抽 1 个；模型只在尾部 `[[SHIGUANG_META]]` 上报 `version` 与 `playerSignals`（12 个固定信号，每角色最多 8 条、5 回合过期），旧 `chosenActionId` 仅记为 ignored。大世界提示词依次注入 `【当前互动情境】`、`【本轮行为意图】`、`【末尾信号元数据（不是台词）】`；微信不注入。详见 `docs/动作系统设计说明.md`；测试 T28–T34、浏览器 B14。
  - **内容包管理（2026-12-31 新增）**：`js/content-rules.js`（`Game.ContentRules`）集中默认权重、基础分、候选窗口、上限、合法类别/地点/时段/信号/情绪、旧性格键、七维行为画像与内置包元信息。`js/content-packs.js`（`Game.ContentPacks`）管理内置事件包 `builtin.interaction-events`、内置动作包 `builtin.actions` 与用户导入的 `interaction-events` / `actions` 包：`schemaVersion=1`、`packId` 全局唯一且不能以 `builtin.` 开头、条目 ID 全局不冲突、体积 ≤512KB、1–200 条；`validatePack / previewImport / importPack(raw,{replaceExisting}) / setEnabled / removePack / exportPack / listPacks / activeEvents / activeActions / disabledLibrary`。内置包可停用、不可卸载、不落盘正文；用户包整包替换需明确 `replaceExisting:true`；写入失败不更新内存。内容包独立持久化，不随存档重开清除。设置页 `#set-content-library` 打开管理面板：预览计数与冲突、同 packId 三选一（取消/保留/替换）、查看条目、导出 JSON、启停、卸载、规则只读说明；用户包支持导出→再导入等价。详见 `docs/内容包规范.md`；测试 T36–T38、浏览器 B15。
  - **角色行为画像（2026-12-31 新增）**：`js/character-context.js`（`Game.CharacterContext`）读取角色卡 `data.extensions.shiguang.behaviorProfile`（兼容顶层 `data.behaviorProfile`），七维为 `initiative / physicalIntimacy / emotionalExpression / socialPreference / adventurousness / emotionalOpenness / relationshipPace`，缺失全为 0.5，越界夹取、NaN/非数字回退 0.5 并记 issue；不写回角色卡、不改默认 NPC 画像。`affinityScore` 按条目显式声明的维度做归一化亲和度；`blendAffinity` 混合旧特质与画像亲和度（事件 .65/.35，动作 .60/.40）；`getContext` / `getCharacterContext` 汇总画像、特质、好感信任、情绪、已衰减信号、最近动作与最近选择。事件 `personalityFit` 与动作 `personality` 接入画像亲和度；动作 `relationshipScore` 对 `relationship` / `intimacy` 按 `relationshipPace` 衰减（敏感度 .25 / .35），好感不能抵消低 pace；画像只影响软评分，所有硬性准入与玩家拒绝优先，`physicalIntimacy` 高不绕过同意与门槛；NPC 间画像/信号/历史/最近选择隔离。默认内置事件和动作已补充 `characterAffinity` 建议配置；默认角色未声明时保持中性 0.5，不改变旧行为。详见 `docs/内容包规范.md`；测试 T35、T39。
  - **互动事件运行快照与历史保留（2026-12-31 新增）**：进入互动时把事件定义快照写入 `activeInteraction.snapshot`（标题、类别、背景、主题、方向、`narrativeIntent/narrativeGuidance`、`actionCategories`、结束条件、`packId/source/builtin`）；`beginTurn/afterTurn/promptInfo/end` 使用快照，因此事件包停用或卸载后当前互动仍可完成且不重抽；旧 v6 无快照时尝试从当前库补齐；带 `packId` 的历史动作/未知事件历史保留用于历史与冷却，不参与后续抽取。提示词事件情境块加入「希望呈现的感觉 / 表演提示」，并声明只是氛围与参考，不能覆盖角色设定、系统规则、玩家自主或安全边界；不泄漏 `packId` 或内部评分字段。
  - **通用剧情卡片系统与表现层基础架构（2027-01-01 新增）**：
    - `js/presentation.js`（`Game.Presentation`）：表现信封/主题表/背景解析（`messageData / resolveBackground / storyCardPresentation / registerTheme / resolveTheme / listThemes`）；普通聊天消息与剧情卡片根节点输出 `data-message-id / data-message-type / data-speaker-id / data-presentation-variant / data-theme-id / data-resolved-theme-id / data-background-id / data-background-source` 等属性。只做数据接口，不实现透明气泡、自定义背景、自动切换或毛玻璃等视觉设置。
    - `js/media-store.js`（`Game.MediaStore`）：媒体资源库存 IndexedDB `media`（DB v3）/ localStorage `textgame.media.v1` / 内存回退；按文件头识别 PNG/JPEG/静态与动态 WebP/GIF/MP4/WebM；限制图片 8MB、动图 12MB、视频 40MB、总库 200MB（回退 512KB / 1.5MB）；CRC32 指纹去重、自定义 ID 冲突、配额错误映射；引用保护 `REFERENCED` 默认禁删、`force:true` 才强删；对象 URL 注册/释放；预留 `getBytes / exportManifest` 供未来 ZIP 分享，本次不实现 ZIP。
    - `js/story-engine.js`（`Game.StoryEngine`）：独立 `story` 剧情包（`schemaVersion:1`，节点 `text/input/choice/media/end`，`setVariables`、`branches` 声明式条件 `eq/ne/exists/all/any/not`，无 eval）校验/导入/替换/启停/卸载/导出；`start / continueNode / submitInput / selectOption / getCard`；`guard:{runId,nodeId,visitSeq}` 防重复（`STALE`）；`packSnapshot` 运行快照；`state.story` 持久化（`active/history`，history 上限 20）；输入卡 `writeTo:"player.name"` 写入 `state.playerStats.name`（文本型玩家字段），`writeTo:"variables.*"` 写剧情变量；`modelContext` 默认只向模型提供玩家姓名，剧情变量默认不暴露。模型不决定剧情跳转。
    - `js/story-cards.js`：文本/输入/单选/图片/GIF/视频/结束七类卡片渲染与交互转发；输入校验错误内联；防连点；图片 contain/cover；视频 `controls` 不默认自动播放；媒体加载失败占位与对象 URL 释放；所有文本转义；卡片不读变量、不决定分支、不直接改状态。
    - `js/story-ui.js`：独立 `#story-layer` 全屏剧情层、顶栏「继续剧情」、刷新自动恢复 `running` 剧情、结束卡（`status:"ended"` 仍渲染一次，返回聊天关闭后不再自动弹出）、最小化/关闭释放媒体 URL、设置页「剧情与媒体资源」→「剧情与媒体库」面板（剧情 JSON 预览/同 ID 冲突保留或替换/查看/启停/开始试玩/导出/卸载；媒体导入/用量配额/预览/引用二次确认删除）；`examples/story-demo.json` 最小示例。
    - 重开：`State.reset()` 清空 `state.story.active/history` 与 `playerStats.name`，保留模型配置、角色卡（含世界书）、头像、内容包、剧情包与媒体资源库；导出/导入存档不含剧情包与媒体库。
  - **世界状态系统与可扩展属性架构（2027-01-01 新增）**：
    - `data/world-fields.js` 集中声明 `worldFields / worldFieldOverrides / outfitSlots / worldSlotClock`：世界 `world.day(别名 date) / slot / time(派生只读) / place / weather / season`、`story.flags`（开放命名空间，键正则限制并禁原型污染键）、玩家外观 `player.appearance.hairStyle/hairColor/eyeColor`、身体 `player.body.bust/waist/hips`、`player.outfit`（虚拟结构）与 `player.outfit.legacyText`、旧字段元数据覆写（`player.name`、`stamina/stress/height/weight`、`relationship.affection/trust`）。
    - `js/world-state.js`（`Game.WorldState`）：9 类字段（string/number/integer/boolean/enum/date/time/array/object）注册表与校验；来源 `system/story/scheduler/event/action/model`，`model` 不可直接写；`get/getMany/set/add/remove/applyEffects/validateEffectsStatic/proposeChanges`（模型建议仅 `allowModelSuggest` 且 dry-run 不落盘）；事务快照回滚、全成或全不变、`save:false` 批量只保存一次、`dryRun` 不写历史、历史上限 500、`getHistory` 多条件筛选；`validateCondition/evaluateCondition`（`eq/neq/gt/gte/lt/lte/in/contains/exists` + `all/any/not`，支持 `relationship[self]/[focus]`，缺上下文 `MISSING_CONTEXT`）；`getModelContext` 防泄漏（仅 `modelReadable` + `modelVisibleTo` 匹配，关系只读自己）；穿着 10 槽位（`jewelry/accessory` 多件）`defineOutfitItem/equipItem/unequipSlot/getOutfit/getOutfitSummary`（无结构化穿着回退旧 `playerStats.outfit`）；评分字段 `validateScoreFields/computeScoreFields`。
    - 接入：`js/state.js` 初始化/规范化 worldState，旧 `applyStats/applyCharStats/setPlayerStat/setPlayerStatsBatch` 转发 WorldState 并保留旧夹取与 `statLog`，批量保存支持旧 `key` 与新 `fieldId` 混合；`js/model.js` 的 `relationStateLine/playerContextBlock` 改读 `getModelContext`（姓名空仍不输出【玩家资料】）；`js/scheduler.js` 结算与时段/地点写入带来源；`js/character-context.js` 关系统一读取；`js/ui.js`「我的档案」自动渲染玩家 `worldValue` 可编辑字段并走一次批量事务，越界 toast 拒绝。
    - 剧情引擎：节点 `when/fallbackNodeId/effects`、选项 `when/effects`；`evalStoryCondition` 支持旧变量条件与新 `{path}` 条件混用，错误码 `CONDITION_ERROR / NODE_UNAVAILABLE / CONDITION_LOOP / STATE_EFFECT_FAILED / OPTION_UNAVAILABLE / PLAYER_WRITE_FAILED`；节点/选项效果为事务，失败整批回滚、不写变量/choices/不跳转；`writeTo:"player.*"` 走 story 事务（`outfit` 映射 `player.outfit.legacyText`）；旧示例/旧变量剧情兼容。
    - 双池：事件/动作条目支持 `stateConditions:{require,exclude}`、`scoreFields`、`requiresFields`（顶层与条目级）；评分字段须字段声明 `eventScoring/actionScoring`；声明 `scoreFields` 时权重允许 `stateFit`，未写运行期自动补 `0.15` 再归一；缺字段/未授权/条件不满足写入排除 reasons；旧包完全兼容。
    - 文档：新增 `docs/世界状态系统.md`；同步 `README.md`、`AGENTS.md`、`docs/开发说明书.md`、`docs/数据结构说明.md`、`docs/内容包规范.md`、`docs/动作系统设计说明.md`、`docs/剧情脚本Schema.md`、`docs/剧情节点执行规则.md`、`docs/CHANGELOG.md`、`docs/决策记录.md`（D-023）。
  - **自动内容发现与加载基础版（2027-01-01，已被下一条升级）**：
    - 根目录 `characters/`、`events/`、`actions/`、`stories/` 各放 `.json`（第一层）；`tools/build-content-manifest.py` 扫描校验并生成清单；`examples/auto-content/` 提供样例。旧描述保留在此供追溯，当前双清单、`places/` 与隔离规则见下一条。
  - **本地自定义地点与云端仓库隔离（2027-01-01 最新）**：
    - 云端只跟踪通用骨架：`.gitignore` 忽略 `/characters/* /places/* /events/* /actions/* /stories/*`（各自保留 `.gitkeep`，含嵌套子目录）与 `/content-manifest.local.js`。`content-manifest.js` 是 Git 跟踪的**空基础清单**（`window.SHIGUANG_CONTENT_MANIFEST`，含 `characters/places/interactionEvents/actions/stories` 空数组）；`python tools/build-content-manifest.py` 默认扫描五个目录第一层 `.json` 生成 `content-manifest.local.js`（`window.SHIGUANG_CONTENT_MANIFEST_LOCAL`，本地忽略）；`--base-only` 重新生成空基础清单；有错误打印文件与原因、非零退出、不覆盖原有效清单。
    - 地点 Schema v1：`{schemaVersion:1, id, name, description?, category?, map:{region?,x?,y? 0~1}?, tags?, extensions?}`，兼容旧内置 `ambient`；`data/places.js` 内置 `home/company/cafe` 并新增 `GameData.registerPlace / placeById / getValidPlaceIds`。`js/content-loader.js` 提供 `preloadPlaces() / load(manifest?) / status()`；`main.js` 在 `State.load()` 后先 `await preloadPlaces()` 注册本地地点，再 `ContentPacks.load()`（已安装内容包校验时能识别自定义地点）/`MediaStore.load()`/`StoryEngine.load()`，最后无参 `load()` 消费预加载缓存按 `places → characters → interactionEvents → actions → stories` 分发其余内容：地点走 `GameData.registerPlace`、角色走 `State.importCharCard(card,{targetId})`、事件/动作走 `ContentPacks.importPack(pack)`、剧情走 `StoryEngine.importPack(pack)`；`Scheduler.validate()` 在全部加载后执行。
    - 地点规则：内置 ID 冲突拒绝本地地点并报 `ID_CONFLICT`；Manifest 内本地重复 ID 报 `DUPLICATE_ID`；与已存在本地同 ID 同内容跳过、不同内容报 `ID_CONFLICT` 保留现有数据；单坏地点不阻断其他；内置与本地合并进同一 `GameData.places`。`js/content-rules.js` 删除静态地点白名单，`getValidPlaceIds()` 动态读取注册表（`R.PLACES` 保留为动态 getter），`ContentPacks` 事件 `eligible.places` / 动作 `context.places` 每次校验取最新有效列表；`Scheduler.travel()` 拒绝未注册地点。角色日程仍 `data.extensions.shiguang.schedule` 三时段；空日程进入 `Scheduler.validate().warnings` 并在调试「依赖检查」显示；引用不存在地点报角色/时段/地点 ID。剧情不改 Schema，沿用 `world.place` 条件识别自定义地点。
    - 地图：`ui.js mapSVG()` 完全遍历 `GameData.places`，优先 `map.x/y` 归一化坐标（内置地点默认坐标也放在 `data/places.js`），无坐标按 ID 哈希走稳定网格默认位并避让（不再写死热点坐标/按地点 ID 分支）。
    - 测试隔离：`tests/browser-smoke.js` 复制通用源码到临时目录，根五个内容目录只建空目录 + `.gitkeep`，排除本地清单，写空基础 `content-manifest.js`，在临时目录用 `file://` 启动并清理；`tests/fixtures/` 为通用 fixtures（`fixture_spot` 自定义地点、无坐标地点、内置冲突地点、日程测试角色、事件/动作/剧情包）。当前测试 Node 107（含 E0 T96–T99、E0.1 T100–T101）、浏览器 189（含 E0 B23–B26、E0.1 B24 取消保存失败注入；B22 真实入口写入失败中止/状态回滚/输入保留/原文重提；B18 适配双清单缺失提醒；B19/B20 本地内容与清单）。
  - **E0 闭环缺口修复（2027-01-01 新增，A–D.1 已冻结未回退）**：
    - **E0-A 统一初始开演**：`js/story-engine.js` 的 `freshPerformance()` 新增 `initialStart:null`；`normalizePerformanceState()` 兼容缺失/非法/陈旧标记（不升存档版本，不改变旧进度不重演）。`js/performance-runner.js` 的 `run()` 为 `story_enter` 写入 `{runId,nodeId,visitSeq,batchId,attemptedAt}`，与 requesting pending 同一次 preSave 原子持久化，preSave 失败精确回滚 `initialStart` 并保留 `SAVE_FAILED`；模型/协议/提交失败保留标记防止刷新重复开演。新增 `ensureInitialTurn(s,opts)`：统一入口校验完整资格，持久化标记 + 按 state 对象身份和访问实例隔离的并发锁双保护，`maxHops` 默认 3 且含首节点，仅在 `runRes.ok && committed && saved!==false && result.ok && transitioned===true` 且新节点满足资格时自动衔接。
    - **E0-B 启动恢复与 UI 接入**：`main.js` 顺序为加载 → `PerformanceRunner.recover(s)`（`changed` 才保存，requesting 转 failed/INTERRUPTED_BY_RELOAD，不自动重试）→ `StoryDirector.recoverSuspension(s)`（真实变化才保存）→ `Scheduler.boot(s)` → `ensureStoryBubble(s)` → `UI.init()`/`StoryUI.init()` → `await ensureInitialStoryPerformance(s)` → `refreshAll()`；`js/ui.js` 的 `ensureInitialStoryPerformance()` 是唯一自动开演薄封装，`onStoryStarted/onStoryBubbleResult/onSay/重试成功/启动` 统一接入，不自行复制判断。
    - **E0-C 失败批次双操作**：`ui.js` 渲染持久化失败条（`#perf-fail-bar / #perf-fail-text / #btn-perf-retry / #btn-perf-cancel`，错误来自 `pending.error`，明确说明取消只放弃失败模型演绎批次、不删已写入玩家消息/剧情进度/动作状态/历史记录）；`onPerformanceRetry()` 调原 `PerformanceRunner.retry()` 沿用 batchId 不重写玩家消息；`onPerformanceCancel()` 调原 `cancel()` 只清当前 failed pending；重试/取消/发送拦截均保留输入框草稿；`onSay()` 对 failed `retry` 路由只提示、不自动重试。`PerformanceRunner.preparePlayerPlanBatchId()` 对取消后的新输入避让已占用的 batchId（日志玩家批次/initialStart/calls），避免 Memory 幂等把新输入吞掉；同一 plan 对象重复调用保持原 ID 以保留 D.1 的 DUPLICATE_BATCH 幂等。
    - **E0-D 剧情期间 UI 锁定**：`ui.js` 依据 `StoryEngine.getActive(s).status === "running"`：剧情中地图非当前地点 disabled + title「专属剧情进行中，不能切换地点」、点击不切换；`#map-note` 与 `sceneInfo` 显示剧情提示并屏蔽矛盾固定场景文案；`#btn-end.disabled = busy || storyActive` 且点击拦截；底层 `Scheduler.travel()/endScene()` 业务校验未改；剧情结束后地图、map-note 与结束按钮恢复。测试 Node T96–T99、浏览器 B23–B26 全部通过。
    - **E0.1 独立审查 P2 修复（2027-01-01，E0 正式冻结）**：`js/story-engine.js normalizePerformanceState()` 的 `initialStart` 完整结构校验要求 `runId/nodeId` 非空、`visitSeq` 为有效非负整数、`batchId` 为非空字符串、`attemptedAt` 为有限数字且 >0；缺字段/空值/非法类型清空并记 `PERFORMANCE_INVALID` warning，身份不匹配的合法标记仍静默清陈旧。`js/ui.js` 新增并导出 `performanceCancelFeedback(cancelRes)`：`ok===true && saved===false` 输出「当前页面已取消这次失败批次，但存档写入失败。刷新后可能恢复原失败批次，请先检查存档保存状态。」；`saved` 缺失按旧兼容成功；`ok!==true` 保持「取消失败：…」；`onPerformanceCancel()` 仅改用该提示，不改 `PerformanceRunner.cancel()` 状态机。测试 T100、T101 与 B24 取消保存失败注入；Node 107/107、浏览器 189/189。
    - 文档 `docs/自动内容发现与加载.md`；样例 `examples/auto-content/` 增加 `places/sample_plaza.json` 与样例双清单。禁止把用户具体角色/地点/剧情/本地清单写进通用源码或提交。
  - 文档：`docs/开发说明书.md`、`docs/内容包规范.md`、`docs/动作系统设计说明.md`、`docs/剧情脚本Schema.md`、`docs/卡片类型说明.md`、`docs/剧情节点执行规则.md`、`docs/媒体资源库规范.md`、`docs/表现层架构说明.md`、`docs/如何新增卡片类型.md`、`docs/如何编写剧情JSON.md`、`docs/如何导入和测试剧情包.md`、`docs/数据结构说明.md`、`docs/CHANGELOG.md`、`docs/决策记录.md` 已建立，随改动同步。
- 已讨论但**尚未实现，不要当成已有功能**：
  - 世界书关键词触发引擎（只有 `worldbook` 空槽位与 `character_book` 数据保存）；
  - 具体 Tavo 风格正则/高级渲染规则、把 `extensions.shiguang.renderRules` 自动加载进渲染管线；
  - 酒馆 V3 图片/资产解析、压缩 `iTXt` PNG 角色卡读取；
  - 将角色渲染规则产生的 `visibility` 反馈给记忆隔离（目前 `visibility` 只是分段元数据）；
  - 事件/动作条目自定义的 `effects` 自动结算（WorldState 事务/条件/`stateFit` 评分已接入，条目 `effects` 仍只是兼容保留字段）；`requiresFields` 目前只做导入期依赖校验、不做运行期缺值排除；真实大模型 API 的元数据输出稳定性尚未实测（当前只用模拟/桩/无头浏览器验证）；
  - 内容包编辑界面（当前只有导入/预览/导出/启停/卸载/查看，不能在 UI 里新增条目或直接改内嵌 JSON）；从网络 URL 拉取内容包（当前只接受本地 JSON 文件）；内容包签名/版本升级迁移（只按 `packId` 整包替换）。
  - 剧情/表现层视觉设置：气泡透明度调节、自定义聊天背景、按发言人自动切换背景、角色专属主题、毛玻璃/渐变/动画效果、完整聊天界面改版（目前只建立 `Presentation` 数据接口与主题/背景解析约定，未实现用户设置或实际切换）。
  - 剧情包完整 ZIP 分享打包（已预留 `MediaStore.getBytes / exportManifest` 与剧情 JSON 导出，未实现打包/解包 UI）；可视化剧情编辑器（剧情 JSON 仅支持文件导入，面板可查看节点/试玩，不能在线编辑节点）；多选 `choice`（`multiSelect:true` 明确拒绝）；真实大模型按剧情脚本自然语言演出的端到端实测未做（目前为模拟/浏览器链路测试）。
- 任务系统 `Tasks.promptBlock` 目前返回空，不实际注入角色提示词。

## 4. 模块地图

```
（仓库根目录；本地文件夹名通常为 text-game/）
├─ index.html            页面结构 + 脚本加载顺序（… data/*.js → content-manifest.js → content-manifest.local.js → js/store.js → … → js/content-packs.js → js/content-loader.js → … → js/ui.js → js/story-ui.js → js/main.js）
├─ .gitignore            忽略五个本地内容目录（保留 .gitkeep，含嵌套子目录）与 content-manifest.local.js
├─ content-manifest.js   云端基础空清单（Git 跟踪，勿手改；python tools/build-content-manifest.py --base-only 生成）
├─ content-manifest.local.js  本地完整清单（python tools/build-content-manifest.py 生成，Git 忽略，不要提交；用户已有文件不要覆盖）
├─ characters/ places/ events/ actions/ stories/  本地内容目录（第一层 .json；仅 .gitkeep 进 Git）
├─ tools/build-content-manifest.py        扫描五目录生成 content-manifest.local.js / --base-only 生成空基础清单
├─ css/style.css         全部样式（末尾含剧情卡片/媒体库 `.story-*` / `.lib-*` 样式）
├─ examples/
│  ├─ story-demo.json    最小可运行剧情包示例（demo.first-step，8 节点，不带媒体）
│  └─ auto-content/      自动内容目录样例（五类 JSON + 样例双清单）
├─ tests/fixtures/       通用测试数据（地点/日程角色/事件/动作/剧情；不含用户真实内容）
├─ docs/
│  ├─ 开发说明书.md      模块地图、数据结构、角色卡、提示词、记忆、渲染、测试、边界
│  ├─ 内容包规范.md      内容包 schema、导入/冲突/存储规范、行为画像字段与评分规则
│  ├─ 动作系统设计说明.md 双池机制、快照、提示词与测试
│  ├─ 剧情脚本Schema.md  剧情包字段/节点/条件/校验规则
│  ├─ 卡片类型说明.md    七类卡片行为与 data-* 属性
│  ├─ 剧情节点执行规则.md 运行时状态、节点推进、guard、错误码
│  ├─ 媒体资源库规范.md  媒体格式/上限/去重/引用保护/URL 释放/预留分享
│  ├─ 表现层架构说明.md  表现信封、主题/背景接口、允许与不允许、未来路径
│  ├─ 如何新增卡片类型.md 新卡片类型改动清单与兼容要求
│  ├─ 如何编写剧情JSON.md
│  ├─ 如何导入和测试剧情包.md
│  ├─ 世界状态系统.md   字段/类型/权限/读写 API/事务/历史/条件/模型上下文/穿着/双池/扩展方式
│  ├─ 数据结构说明.md    存储分层、state.story/worldState、storyPacks/media、表现信封
│  ├─ CHANGELOG.md       阶段七/阶段八/剧情卡片改动记录
│  └─ 决策记录.md        关键设计决策（无标记、渲染空位、原生 V2、五层分离等）
├─ data/
│  ├─ world-fields.js    世界状态字段定义/旧字段元数据覆写/穿着槽位/时段时钟（2027-01-01）
│  ├─ rules.js           玩家数值库（2027-01-01 新增文本字段 `name` 玩家姓名）/ 角色数值库（好感/信任）/ 行动消耗 / 分模式 reply.maxTokens
│  ├─ places.js          内置地点（含默认 map.x/y）+ 统一注册表接口（registerPlace / placeById / getValidPlaceIds）
│  ├─ characters.js      默认角色（原生酒馆 V2 卡）；默认数据不要原地改
│  ├─ actions.js         动作库：20 个动作定义（日常/情绪/关系/亲密），含 characterAffinity（倾向目标配置，不是 NPC 画像）
│  ├─ interaction-events.js 互动事件库：6 个中性互动事件（咖啡店/公司），含 characterAffinity
│  ├─ prompts.js         预留提示词槽位定义（默认全部 enabled:false 且为空）
│  ├─ render-rules.js    全局渲染规则空数组（以后放正则/高级渲染）
│  ├─ events.js          剧情事件
│  ├─ events.test.js     测试事件（默认关闭）
│  └─ tasks.js           手动任务（目前为空数组）
├─ js/
│  ├─ store.js           IndexedDB v3（saves + contentPacks + storyPacks + media）/ localStorage 回退（各库独立键）
│  ├─ ccard.js           酒馆角色卡规范化/宏/JSON/PNG tEXt/CRC32/Base64/UTF-8
│  ├─ presentation.js    表现信封/主题注册/背景解析/卡片表现元数据（不操作 DOM）
│  ├─ world-state.js    WorldState：字段注册表、统一读写、效果事务/回滚/历史、条件、模型上下文、结构化穿着、评分字段（2027-01-01）
│  ├─ state.js           存档 v6（含 state.story 与 state.worldState 增量）、旧档迁移、旧数值接口委托 WorldState、玩家档案批量事务
│  ├─ media-store.js     媒体资源库：格式识别、大小限制、去重、索引/存储、引用保护、URL 释放、预留导出
│  ├─ story-engine.js    剧情包校验/导入/启停/卸载/导出；节点执行、条件、变量、guard、进度持久化、modelContext
│  ├─ story-cards.js     七类剧情卡片渲染/绑定/媒体加载/错误占位/URL 释放
│  ├─ story-ui.js        独立剧情层、继续按钮、刷新恢复、管理面板（剧情与媒体库）
│  ├─ memory.js          流水账 append、appendWorldReply/replaceWorldReply、记忆视角、长期压缩、旧版摘要兼容、时间线
│  ├─ pool-engine.js     双池通用引擎：准入/评分/重复惩罚/高分窗口/加权随机/可复现随机数
│  ├─ content-rules.js   全局规则与默认权重/基础分/候选窗口/上限/合法枚举/七维画像/内置包元信息
│  ├─ character-context.js 角色行为画像读取清洗、亲和度、混合评分、统一角色上下文
│  ├─ interaction-events.js 互动事件池：准入、评分、抽取、activeInteraction 生命周期、快照、提示词信息、调试快照
│  ├─ actions.js         动作池：只动作轮运行；硬筛、六维评分、画像亲和度、关系推进速度、窗口抽取、元数据校验、actionState 持久化
│  ├─ content-packs.js   内容包校验/预览/导入/替换/启停/卸载/导出/活动库/停用诊断/持久化
│  ├─ content-loader.js  自动内容清单读取/分发/汇总（角色/事件动作/剧情交给现有入口）
│  ├─ tasks.js           任务/邀约状态机
│  ├─ phone.js           微信私聊频道、发消息、未读、删除窗口/记忆
│  ├─ prompts.js         提示词槽位解析与动态注册
│  ├─ render.js          渲染管线：规则注册、安全过滤、动作注册、默认纯文本
│  ├─ model.js           提示词组装（世界/微信，含 playerContextBlock 玩家姓名）、原生角色卡取用、回复解析、调用记录、接口请求
│  ├─ scheduler.js       时段/场景/事件/对话推进/结算、互动事件开场抽取/轮次推进（本场摘要已停用）
│  ├─ ui.js              界面渲染、抽屉、角色面板（导入预览/导出/日程）、提示词面板、内容库与剧情库入口、聊天输入
│  ├─ debug.js           调试面板（数值、记忆视角、互动调度双池区块含停用包与行为画像、调用列表、存档等）
│  └─ main.js            启动入口（State → ContentPacks → MediaStore → StoryEngine → ContentLoader → Scheduler/UI/StoryUI）
└─ tests/
   ├─ run-tests.js       自动测试（纯 Node vm 沙盒，107 项）
   └─ browser-smoke.js   Edge 无头浏览器冒烟测试（189 项；临时干净副本隔离用户本地内容）
   └─ fixtures/          通用测试数据（不含用户真实内容）
```

## 5. 核心不变量（不要破坏）

### 数据与存档
- 默认角色在 `data/characters.js`，结构为 `{ id, spec:"chara_card_v2", spec_version:"2.0", data:{...} }`；玩家修改/导入的卡存 `state.charCards[id]`（不含内部 id 的标准 V2 结构）；`State.charById` 返回合并后的卡并挂只读便捷 getter（`id/name/speakPriority/schedule` 不可枚举），返回的是副本，测试/代码修改应写 `state.charCards` 或使用状态 API。`State.allChars()` 取全部生效角色。
- 角色卡专属字段必须放 `data.extensions.shiguang`；未知 `extensions.*` 键与未知 `data.*` 字段往返不得丢失。`data.extensions.shiguang.behaviorProfile` 遵循 `docs/内容包规范.md`，读取时必须容错且不静默修改原卡。
- `first_mes` / `alternate_greetings` 默认空、只保存不接入开场；`character_book` 只保存不触发。
- 导入同名卡不得静默覆盖：UI 必须显示预览并让用户选覆盖当前 / 新建 / 取消；新导入角色默认日程全空。
- 导出角色卡（`State.exportCharCard`）不得含内部 id、头像、存档、密钥。
- 导出存档（`State.exportObject`）必须清空 `settings.apiKey`；不得把密钥写进导出或日志；导出存档不包含内容包。
- 角色头像只接受 `data:image/`，长度上限 2,500,000。
- 玩家数值 `state.playerStats` 与角色数值 `state.charStats` 分离；`applyStats` 只改玩家数字字段，`applyCharStats` 按角色改。
- 流水账 `state.log` 只追加，不截断；每条记录带 `witnesses` 和 `chatId`；模型回复记录保留 `raw`。

### 内容包与行为画像
- 全局规则集中在 `js/content-rules.js`；内容包不能修改全局权重、基础分、候选窗口、上限与合法枚举。
- 内容包校验失败、保留 ID、内容 ID 冲突、存储失败都必须**不写入内存、不破坏现有包**；同 `packId` 整包替换必须显式 `replaceExisting:true`，不静默覆盖。
- 内置包不落盘正文，只记录停用状态；内置包不可卸载；导出内置包保留原始 `builtin.` 前缀，直接再导入应被保留 ID 规则拒绝。
- 内容库存储独立于存档：IndexedDB `contentPacks` / localStorage `textgame.contentpacks.v1`；内容库损坏时不得静默清空并覆盖，要报错提示。升级 IndexedDB 版本时只新增对象仓库，不得删除已有 `saves` 或清库。
- 事件包停用或卸载后，已触发互动按 `activeInteraction.snapshot` 完成，不得重新抽取或中途丢失；动作包卸载后，已抽动作按 `decision.action` 快照入账；带 `packId` 的历史动作/事件记录在规范化时保留但不参与后续抽取。
- 行为画像只影响软评分（`personalityFit` / `personality` 与关系推进速度衰减），所有硬性准入（地点/时段/在场/关系门槛/近期拒绝/动作类别/固定剧情占用/冷却）优先；`physicalIntimacy` 高不绕过玩家拒绝、许可、好感/信任门槛；默认缺失画像全 0.5，默认 NPC 不预填画像；NPC 间画像、信号、动作历史、最近选择严格隔离。
- 提示词中的事件/动作叙事字段不得带 `packId`、评分字段、候选列表或内部变量名；`narrativeIntent/narrativeGuidance` 必须声明为氛围参考，不能覆盖角色设定、系统规则、玩家自主或安全边界。

### 剧情卡片、媒体库与表现层（2027-01-01）
- 剧情包是独立 `story` 包（`StoryEngine`、`storyPacks` 仓库），不改事件包/动作包 Schema、不混入 `ContentPacks.packType`；剧情节点跳转只能由脚本 `nextNodeId` / `branches` / 选项 `nextNodeId` 与声明式条件决定，**模型不得决定跳转**，不得引入 `eval` 或任意 JS 条件。
- 内容与表现分离：剧情 JSON 不写 CSS/HTML/内联 style；`story-engine.js` 不操作 DOM / 背景；`story-cards.js` 不读剧情变量、不决定分支、不直接改 `state`；不得按剧情包或角色复制弹窗/渲染代码。
- 进度持久化与防重入：所有操作必须校验 `guard:{runId,nodeId,visitSeq}`，旧 guard 返回 `STALE` 且不重复写值/不重复跳转；节点 `setVariables` 只在首次进入执行（`enteredNodes`）；运行使用启动时 `packSnapshot`，停用/卸载剧情包不影响当前运行；`isActive` 仅 `running` 为真，刷新只自动恢复 `running`，`ended` 结束卡仅当场渲染一次。
- 玩家资料写入：`input.writeTo` 仅允许文本型 `player.<字段>`（通过 `State.setPlayerStat`）或 `variables.<变量>`；玩家姓名存 `state.playerStats.name`；剧情变量默认不进入模型上下文，模型只用 `StoryEngine.modelContext`，未显式白名单不得暴露内部变量。
- 媒体资源：二进制不进剧情 JSON/存档导出；格式按文件头识别（扩展名无效）；图片/动图/视频/总库上限不可绕过；被剧情引用资源 `deleteAsset` 未传 `force:true` 必须返回 `REFERENCED` 不删；对象 URL 在卡片切换、关闭层、面板重绘、页面隐藏时释放，异步加载若 DOM 已断开必须立即释放。
- 存储兼容：`DB_VERSION=3` 升级只新增 `storyPacks`、`media` 仓库，保留 `saves`/`contentPacks`；`state.story` 为带版本增量，旧档缺字段自动补齐，坏 active 清理不崩；重开/存档导出不得删除或带走剧情包与媒体资源库。
- 表现层当前只提供数据接口（`Presentation`），**不要**声称已实现透明气泡、自定义聊天背景、角色背景自动切换、毛玻璃或渐变效果；未来视觉改版只改表现层/设置层/CSS，不改剧情脚本与引擎。

### 世界状态系统（2027-01-01）
- 旧字段唯一权威：`playerStats / charStats / state.day·slotIndex·place` 仍存原位置，`WorldState` 只做映射/别名/校验/历史，不得在 `worldState.values` 复制旧值；`world.time` 为只读派生，`player.outfit` 为虚拟结构，禁止直接 set。
- `state.worldState` 始终由 `createState()/normalizeState()` 初始化；旧档自动补默认、非法值回退默认、重复规范化幂等；`State.reset()` 清空世界进度（回默认）但字段定义保留；历史最多 500 条。
- 所有写入必须带合法来源 `system/story/scheduler/event/action`；`model` 永远不可直接写；`proposeChanges` 只允许 `allowModelSuggest` 非只读字段并 dry-run，不落盘不写历史不保存；越界/超限/只读/未知字段明确报错，不能静默夹取或忽略（旧 `applyStats/applyCharStats` 保留旧夹取仅作用于数字玩家/角色旧数值）。
- `applyEffects` 全成或全不变：失败恢复快照、不写历史、不保存；`save:false` 时整批最后只保存一次；`dryRun` 不写历史不保存；损坏/越权效果不得部分生效。
- 模型上下文只输出 `modelReadable` 且 `modelVisibleTo` 匹配的字段（关系仅 `self`，其他角色关系不得泄漏）；`player.stamina/stress/body.*/outfit.legacyText` 不进入模型；姓名空时不注入【玩家资料】。
- 剧情 `when/fallbackNodeId/effects` 与选项 `effects` 必须静态校验；运行期条件/效果错误返回明确错误码且不改 `run`（效果失败不写变量/choices/不跳转）；`fallbackNodeId` 必须伴随 `when` 且目标存在；`when` 链深度上限 16。
- 双池只对显式声明 `scoreFields` 的条目启用 `stateFit`（未写权重补 0.15 再归一）；评分字段必须带对应 `eventScoring/actionScoring`；缺字段在导入/运行期明确报错并排除，不能用 0 代替；旧包无这些字段时行为与维度不变。
- 档案 UI 只自动渲染 `scope:"player"`、`storage.type:"worldValue"`、可编辑、非 object 的字段；保存必须走一次 `State.setPlayerStatsBatch` 事务并 `State.save()`，失败整批不改。

### 记忆与隔离
- 记忆记录类型：`say` / `narrator` / `summary` / `inner`；`inner` 仅为旧记录兼容，新回复不产生。
- 大世界回复统一走 `Memory.appendWorldReply`：整段为一条 `say`，`witnesses` 为在场全部；不再自动拆内心。
- 本场 `say` 等是否进入 `heard` 由 `Memory.splitFor` 决定；手动加的记忆带 `fixed: true`，永远算长期记忆。
- 微信私聊每条消息 `witnesses: [charId]`，只有该角色记得；在大世界请求中带来源出现，但不能泄漏给别的角色。
- 调用记录 `scanLeaks` 用于检测泄漏。

### 提示词
- `Model.buildRequest` 大世界顺序：共用核心（含 `system_prompt`）→ 大世界模式模块（正向自然叙述，**不要求任何标记，不写反向格式暗示**）→ `worldStyle` → `mes_example`（宏已替换）→ system 槽位 → user: 场景 → 在场 → `scenario` → beforeMemory 槽位 → 更早记忆 → 本场记录 → 任务 → beforeFinal 槽位 → 节奏 →（`【当前互动情境】` 仅当互动事件进行中，含背景/主题/方向/希望呈现的感觉/表演提示）→（`【本轮行为意图】` 仅动作轮，内含「本轮你会进行的动作是…」）→ `【末尾信号元数据（不是台词）】` 协议（大世界始终注入，仅要求 `version` 与 `playerSignals`）→ `post_history_instructions` → 最终玩家消息。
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
- Node 测试加载顺序在 `tests/run-tests.js` 的 `LOAD_FILES`，必须和 `index.html` 依赖顺序一致（`data/world-fields.js` 在 `data/rules.js` 之后、`js/world-state.js` 在 `js/presentation.js` 与 `js/state.js` 之间；以及 `js/ccard.js → js/presentation.js → js/world-state.js → js/state.js → js/media-store.js → js/story-engine.js → js/story-cards.js`、`js/content-rules.js → js/character-context.js → js/actions.js → js/interaction-events.js → js/content-packs.js` 顺序）。
- 世界状态测试：T48–T58 覆盖字段/边界/旧权威/权限/模型建议/事务回滚/保存次数/dryRun/历史上限/旧档迁移/重开/story.flags/穿着/模型上下文/剧情 effects 与 fallback/双池条件评分；浏览器 B17 覆盖真实刷新持久化、档案面板渲染/保存/越界拒绝、页面内剧情条件节点效果。
- 自动内容加载测试：T59 覆盖四类自动注册、空/缺清单、损坏隔离、重复 ID/文件、已有 ID 冲突不覆盖、重复加载幂等、现有手动导入仍可用；浏览器 B18 覆盖 `file://` 启动加载 manifest、样例四类注册、调试面板汇总、重复加载跳过。`tools/build-content-manifest.py` 的损坏不覆盖/重复 ID/空目录用命令行验收。
- 测试里 `require` 的是 vm 沙盒里的对象：比较对象用 `J(x)` 转纯 JSON；跨 realm RegExp 用 `Object.prototype.toString.call(v) === "[object RegExp]"` 判断。
- `tests/browser-smoke.js` 中打开 `textgame` IndexedDB 的版本断言需与 `DB_VERSION` 保持一致（当前 3，仓库为 `saves/contentPacks/storyPacks/media`）；Windows 下测试用临时 profile 名（`textgame-smoke-`）清理无头 Edge 进程树，避免残留实例复用端口导致 IndexedDB 串档；不要误杀用户正常浏览器。
- 跑 `tests/run-tests.js` 若旧断言失败，先判断是行为变更还是 bug；行为变更要同步改断言并说明原因。

## 6. 开发规则

- 回复用户用中文；说明“改了什么、验证结果、下一步”。
- 遵循“增量交付”：一次只改用户点名的链路，不顺手扩展任务、不删旧机制。
- 修改行为后必须：
  1. 补/改自动测试（`run-tests.js`）与必要的浏览器冒烟断言；
  2. 跑完两套测试并贴结果；
  3. 更新 `README.md` 与 `docs/开发说明书.md`、`docs/内容包规范.md`（涉及内容包/画像时）、剧情/媒体/表现层文档与 `docs/数据结构说明.md`、`docs/CHANGELOG.md`、`docs/决策记录.md` 中相关条目。
- 不主动改默认角色设定/数值平衡（默认角色不预填 `behaviorProfile`）；不擅自重打包 zip，除非用户要求。
- 修改 `index.html` 脚本时保持加载顺序，并在浏览器里验证无未捕获异常。
- 用户验收提醒固定包括：关掉旧标签页重新双击 `index.html`（避免旧 JS/CSS 缓存）。
- 长期偏好：每次改动完成后同步提交并推送 GitHub `main`（仓库 `https://github.com/ly19984535-star/-rp-.git`）。

## 7. 常见坑

- `file://` 下浏览器可能缓存旧脚本：用户说“没变化”时先让其关旧标签页重开。
- `charById` 返回对象带不可枚举 getter 且是合并副本；测试/代码要改角色卡，请改 `state.charCards[id]`（或通过 UI 导入），不要改 `charById` 返回对象后误以为已写入状态。
- 行为画像定义在 `data.extensions.shiguang.behaviorProfile`，不是 `data.behaviorProfile`（后者仅兼容读取）；七维键名固定为 `initiative / physicalIntimacy / emotionalExpression / socialPreference / adventurousness / emotionalOpenness / relationshipPace`，不要再写成 `conflictStyle`。
- 微信私聊不消耗时段/数值；大世界 `startSceneAtPlace` 会更新 `scene.startSeq`，本场记录依赖它区分“更早/本场”。
- `Memory.ensureDigest` 只压缩 `viewFor().memories`（更早且未被覆盖的原文）；当前场的 `heard` 不参与压缩。
- 浏览器直连接口可能被 CORS 拦；这是环境限制，不是游戏 bug（可用 `proxy.py`）。
- 不要把 `存档备份/`、zip 或个人存档上传到代码仓库。
- 导入 PNG 角色卡只支持未压缩 `tEXt` 的 `chara/ccv3`；遇到 `iTXt` 应明确报错而不是覆盖。
- 内置包的 `packId` 以 `builtin.` 开头，导出 JSON 直接再导入会被校验拒绝；若要做自定义包，复制导出 JSON 后改一个新的 `packId`。
- 剧情/媒体/世界状态改动后要同时核对 `tests/run-tests.js` 的 `LOAD_FILES` 和 `index.html` 脚本顺序；`data/world-fields.js` 在 `data/rules.js` 之后，`world-state.js` 在 `presentation.js` 之后、`state.js` 之前；`media-store.js` 在 `story-engine.js` 之前，`story-ui.js` 在 `ui.js` 之后、`main.js` 之前。
- 世界状态改动后同时跑两套测试；`python tools/build.py --check` 不存在，不能当作验收命令。
- 剧情结束卡渲染依赖 `StoryUI.renderActive()` 允许 `status === "ended"` 的当前运行；`StoryEngine.isActive` 仍然只对 `running` 为真（刷新不自动弹已结束剧情），改这里别把结束卡一起隐藏。
- 浏览器测试的 B16 用 `canvas.captureStream + MediaRecorder` 生成真实 WebM（失败才退回假 MP4）；若测试报 `ui_photo` 已存在或导入被复用，先确认没有上次残留的无头 Edge 占着 9333 端口/旧 profile（脚本已按临时 profile 清理，但手动调试脚本也要清理）。
- 媒体对象 URL 必须成对释放；`tests/browser-smoke.js` 断言 `MediaStore.activeUrlCount()`，修改卡片/面板加载逻辑后要重新验证无泄漏。

## 8. 每次交付清单

- [ ] 测试通过：`node tests\run-tests.js`（107）、`node tests\browser-smoke.js`（189）
- [ ] 新/改行为有对应测试
- [ ] `README.md`、`docs/` 已同步（世界状态改动同步 `docs/世界状态系统.md` 与 `docs/数据结构说明.md`；内容包/画像改动同步 `docs/内容包规范.md`；剧情/媒体/表现层改动同步对应文档与 `docs/CHANGELOG.md`、`docs/决策记录.md`）
- [ ] 没有遗留调试代码、密钥、个人存档
- [ ] 已按要求提交并推送 GitHub `main`（若用户本轮要求；本轮项目长期约定每次改动完成同步推送）
- [ ] 给用户“点哪一步、看什么”的验收路径
