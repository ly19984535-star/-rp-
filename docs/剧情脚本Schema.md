# 剧情脚本 Schema（schemaVersion 1）

> 对应 `js/story-engine.js` 的 `validatePack / buildCanonical / importPack` 与 `examples/story-demo.json`。
> 剧情包是**独立剧情包**，不等于事件包 / 动作包（后两者走 `js/content-packs.js`，见 `docs/内容包规范.md`）。

## 1. 顶层结构

一个剧情包是一份 UTF-8 JSON 对象（序列化后上限 512 KB，图片/视频不要内嵌）：

```json
{
  "schemaVersion": 1,
  "packType": "story",
  "packId": "demo.first-step",
  "packName": "拾光示例 · 第一步",
  "packVersion": "1.0.0",
  "description": "可选说明",
  "entryNodeId": "open",
  "variables": { "met": false, "route": "" },
  "presentation": {},
  "nodes": []
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `schemaVersion` | 是 | 必须为数字 `1`；其他版本拒绝导入 |
| `packType` | 否 | 可省略；若填写只能是 `"story"` |
| `packId` | 是 | 3–80 位，正则 `/^[A-Za-z0-9][A-Za-z0-9_.-]{2,79}$/`；不能以保留前缀 `builtin.` 开头 |
| `packName` | 是 | 非空字符串，≤80 字 |
| `packVersion` | 是 | 非空字符串，≤32 字（建议语义化版本，如 `1.0.0`） |
| `description` | 否 | 字符串，≤500 字 |
| `entryNodeId` | 是 | 必须是 `nodes[]` 里存在的节点 id |
| `variables` | 否 | 初始剧情变量对象，最多 64 个键；值只能是字符串、有限数字、布尔值或 `null` |
| `presentation` | 否 | 剧情包级表现配置对象（见 `docs/表现层架构说明.md`），不参与剧情跳转 |
| `nodes` | 是 | 非空数组，最多 200 个节点；节点 id 不可重复 |

变量名、节点 id 等正则：

- 节点 / 选项 / 输入框 id：`/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/`
- 变量名：`/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/`
- 媒体 `assetId`：`/^[A-Za-z0-9_.-]{1,80}$/`

## 2. 节点通用字段

所有节点都支持：

| 字段 | 说明 |
|---|---|
| `id` | 节点唯一 id（必填） |
| `type` | `text` / `input` / `choice` / `media` / `end` |
| `presentation` | 可选，节点级表现配置（variant / themeId / backgroundId 等），只影响显示，不影响执行 |
| `setVariables` | 可选，进入该节点时写入的剧情变量（最多 32 个键，值为原始类型）；**同一节点在一次运行里重复进入时不会再次执行**（由 `enteredNodes` 去重） |

非结束节点必须能跳转：写 `nextNodeId`，或写 `branches` 条件分支（至少一项）。
`branches` 是数组，最多 16 条，按顺序匹配第一条满足 `when` 的分支；都不满足时回退到 `nextNodeId`：

```json
{
  "branches": [
    { "when": { "var": "met", "op": "eq", "value": true }, "nextNodeId": "after_met" },
    { "when": { "var": "route", "op": "eq", "value": "walk" }, "nextNodeId": "walk_branch" }
  ],
  "nextNodeId": "default_branch"
}
```

> 条件系统只接受声明式 JSON，**绝不执行 JavaScript 字符串，也不使用 `eval`**。

## 3. 五种节点

### 3.1 `text` 文本节点

```json
{
  "id": "open",
  "type": "text",
  "title": "新的开始",
  "textType": "narration",
  "speakerId": "narrator",
  "order": 1,
  "body": "傍晚的光落在窗沿上。",
  "confirmLabel": "继续",
  "nextNodeId": "ask_name"
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `body` | 是 | 非空字符串，≤6000 字（旧写法 `text` 兼容读取） |
| `title` | 否 | 字符串 |
| `textType` | 否 | `narration`（默认）/ `background` / `dialogue` / `environment` / `hint` |
| `speakerId` | 否 | 字符串 ≤64 字；`textType:"dialogue"` 时建议填写，否则给出警告 |
| `order` | 否 | 数字，展示顺序元数据（当前按节点顺序执行） |
| `confirmLabel` | 否 | 按钮文案，默认「继续」 |
| `nextNodeId` / `branches` | 至少一个 | 跳转目标 |

### 3.2 `input` 输入节点

```json
{
  "id": "ask_name",
  "type": "input",
  "title": "你叫什么？",
  "description": "名字会写入统一玩家资料。",
  "submitLabel": "确认姓名",
  "fields": [
    {
      "id": "player_name",
      "label": "名字",
      "placeholder": "输入你的名字",
      "defaultValue": "",
      "required": true,
      "trim": true,
      "minLength": 1,
      "maxLength": 20,
      "writeTo": "player.name"
    }
  ],
  "nextNodeId": "greet"
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `fields` | 是 | 1–6 个输入框；也兼容单字段旧写法 `field: {...}` |
| `title` / `description` / `submitLabel` | 否 | 标题、说明、提交按钮文案 |
| `nextNodeId` / `branches` | 至少一个 | 提交通过后的跳转目标 |

输入框字段：

| 字段 | 必填 | 规则 |
|---|---|---|
| `id` | 是 | 节点级合法 id，同一节点内唯一 |
| `label` / `placeholder` | 否 | 显示文案 |
| `defaultValue` | 否 | 字符串 ≤500 字 |
| `required` | 否 | 布尔，默认 `true` |
| `trim` | 否 | 布尔，默认 `true` |
| `minLength` / `maxLength` | 否 | 整数；`maxLength` 默认 100，范围 1–500；`minLength` 默认 0，且不能大于 `maxLength` |
| `writeTo` | 否 | 默认 `variables.<字段 id>`；可写 `player.<玩家字段>` 或 `variables.<变量名>` |

`writeTo` 规则：

- `variables.<name>`：写进当前剧情运行的 `run.variables[name]`。
- `player.<name>`：写进统一玩家资料 `state.playerStats[name]`，字段必须存在于 `data/rules.js` 且类型为 `text`（当前已新增 `name`「名字」）；数值型玩家字段（体力、压力等）不允许从输入卡直写。
- 提交前会先校验所有写目标，全部合法才写入，避免写一半失败。
- 提交内容同时记录在 `run.inputs[nodeId]`，刷新后保留输入内容。

### 3.3 `choice` 选择节点

```json
{
  "id": "choose_route",
  "type": "choice",
  "title": "傍晚的去处",
  "description": "单选。",
  "options": [
    {
      "id": "home",
      "title": "先回家",
      "description": "回到熟悉的房间。",
      "when": { "var": "met", "op": "eq", "value": true },
      "setVariables": { "route": "home" },
      "nextNodeId": "home_branch"
    },
    {
      "id": "walk",
      "title": "沿着街走一走",
      "nextNodeId": "walk_branch"
    }
  ]
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `options` | 是 | 1–12 个选项；第一版仅单选（`multiSelect:true` 会被拒绝） |
| `title` / `description` | 否 | 标题 / 说明 |
| `nextNodeId` | 否 | 节点级默认跳转；每个选项没写 `nextNodeId` 时使用它 |
| `options[].id` | 是 | 节点级合法 id，同一节点内唯一 |
| `options[].title` | 是 | 非空，≤80 字 |
| `options[].description` | 否 | ≤300 字 |
| `options[].when` | 否 | 条件；不满足时该选项**不显示**，直接调用引擎也会被拒绝 |
| `options[].setVariables` | 否 | 选中时写入的剧情变量 |
| `options[].nextNodeId` | 条件必填 | 选项自身或节点级 `nextNodeId` 至少要有一个；第一版选项不支持 `branches` |

所有选项都带 `when` 时导入只会给警告（条件都不满足时玩家会无选项可选）；运行时会显示「当前没有满足条件的选项」。

### 3.4 `media` 媒体节点

```json
{
  "id": "ui_img",
  "type": "media",
  "mediaType": "image",
  "assetId": "opening_scene_001",
  "title": "图片卡",
  "body": "图片说明",
  "alt": "示例图片",
  "display": "contain",
  "maxWidth": 640,
  "maxHeight": 480,
  "autoplay": false,
  "muted": false,
  "loop": false,
  "confirmLabel": "继续",
  "nextNodeId": "next_node"
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `mediaType` | 是 | `image`（图片）/ `gif`（GIF、动态 WebP）/ `video`（MP4、WebM） |
| `assetId` | 是 | 媒体资源库里的资源 ID；导入时校验资源存在且 `kind` 与 `mediaType` 一致 |
| `title` | 否 | ≤80 字 |
| `body` | 否 | ≤6000 字（旧写法 `caption` 兼容） |
| `alt` | 否 | ≤160 字 |
| `display` | 否 | `contain`（默认）/ `cover` |
| `maxWidth` / `maxHeight` | 否 | 40–1600 的整数像素 |
| `autoplay` / `muted` / `loop` | 否 | 布尔；`autoplay:true` 且 `muted:true` 时才会自动播放，带声音自动播放会被浏览器拦截并给警告 |
| `confirmLabel` | 否 | 默认「继续」 |
| `nextNodeId` / `branches` | 至少一个 | 跳转目标 |

**剧情 JSON 不内嵌 base64 / 二进制媒体**，只写 `assetId`；媒体文件先在媒体资源库导入（见 `docs/媒体资源库规范.md`）。

### 3.5 `end` 结束节点

```json
{
  "id": "finish_home",
  "type": "end",
  "title": "示例结束 · 回家",
  "body": "剧情结束，点击下方按钮回到普通聊天。",
  "confirmLabel": "返回聊天"
}
```

`title` ≤80 字、`body` ≤6000 字、`confirmLabel` 默认「返回聊天」。`end` 节点后的 `nextNodeId` / `branches` 不会执行，导入时给警告。

## 4. 条件 Schema

支持的形式：

```json
{ "var": "met", "op": "eq", "value": true }
{ "var": "route", "op": "ne", "value": "home" }
{ "var": "met", "exists": true }
{ "all": [ { "var": "met", "exists": true }, { "var": "route", "op": "eq", "value": "walk" } ] }
{ "any": [ { "var": "route", "op": "eq", "value": "home" }, { "var": "route", "op": "eq", "value": "walk" } ] }
{ "not": { "var": "met", "op": "eq", "value": true } }
```

- `all` / `any` 是 1–16 条子条件的数组；`not` 是一条子条件；嵌套最多 8 层。
- `all`/`any` 不能同时出现，也不能和 `var` 等字段混写；多余字段会报错。
- `eq` / `ne` 使用严格相等（`===` / `!==`），`value` 只能是字符串、有限数字、布尔值或 `null`。
- `exists`：`true` 表示变量存在且值不是 `undefined` / `null`，`false` 表示不存在或为 `null`。
- 变量不存在时，`eq` / `ne` 都返回 `false`（先用 `exists` 判断是否定义）。
- 运行时无法识别的畸形条件安全返回 `false`，不抛错。

## 5. 导入校验与警告

`validatePack()` 返回 `{ ok, errors, warnings, summary }`：

- 错误会阻止导入（例如版本不支持、节点指向不存在、媒体资源不存在或类型不匹配、输入框 `writeTo` 指向不存在的玩家字段等）。
- 警告不阻止导入（例如不可达节点、`dialogue` 缺 `speakerId`、`autoplay` 未静音、end 后写跳转、所有选项都带 `when`）。
- 同 `packId` 已存在时，未显式 `replaceExisting:true` 会返回 `PACK_EXISTS`，UI 必须让玩家三选一：取消 / 保留现有包 / 替换现有包；替换是整包替换，不合并。
- 存储写入失败返回 `STORAGE_ERROR`，不修改内存中的现有包。

## 6. 版本与迁移

- `STORY_SCHEMA_VERSION = 1`：当前只接受这个版本。
- 未来新增字段时优先做成可选字段并给默认值；破坏性变更（如移除/改变已有字段语义）才升 `schemaVersion`，并在 `validatePack` / `buildCanonical` 里提供旧版本迁移路径。
- 导入后的规范形式由 `buildCanonical(raw)` 生成并保存；未知字段不会进入规范包（如需长期保留请先更新 Schema 与测试）。
- 当前规范包保存的是完整节点定义（含媒体引用 ID，不含二进制）。
