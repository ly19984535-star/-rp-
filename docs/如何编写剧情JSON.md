# 如何编写剧情 JSON

> 完整字段表见 `docs/剧情脚本Schema.md`；节点执行规则见 `docs/剧情节点执行规则.md`；卡片表现见 `docs/卡片类型说明.md`。
> 可直接导入的最小可运行示例在仓库 `examples/story-demo.json`（`demo.first-step`）。

## 1. 最小可运行示例（结构等价，可导入文件见 `examples/story-demo.json`）

> 下面是字段结构与流程等价的示例；`examples/story-demo.json` 是实际随仓库提供、可直接导入验证的最小包（`demo.first-step`，8 个节点，文案略精炼）。

```json
{
  "schemaVersion": 1,
  "packType": "story",
  "packId": "demo.first-step",
  "packName": "拾光示例 · 第一步",
  "packVersion": "1.0.0",
  "description": "最小可运行剧情：文本 → 输入姓名 → 分支选择 → 汇合结束。",
  "entryNodeId": "open",
  "variables": { "met": false, "route": "" },
  "nodes": [
    {
      "id": "open",
      "type": "text",
      "title": "示例文本卡",
      "textType": "narration",
      "speakerId": "narrator",
      "order": 1,
      "body": "傍晚的光落在窗沿上。这是一张剧情文本卡，点击继续进入下一步。",
      "confirmLabel": "继续",
      "nextNodeId": "ask_name"
    },
    {
      "id": "ask_name",
      "type": "input",
      "title": "输入卡：你的名字",
      "description": "名字会写入统一玩家资料，刷新页面后仍然保留。",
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
    },
    {
      "id": "greet",
      "type": "text",
      "title": "问候",
      "textType": "dialogue",
      "speakerId": "narrator",
      "body": "名字已经写入玩家资料。接下来请选择一条路。",
      "confirmLabel": "继续",
      "setVariables": { "met": true },
      "nextNodeId": "choose_route"
    },
    {
      "id": "choose_route",
      "type": "choice",
      "title": "选择卡：傍晚的去处",
      "description": "单选；选择后只走对应分支。",
      "options": [
        {
          "id": "home",
          "title": "先回家",
          "description": "回到熟悉的房间。",
          "setVariables": { "route": "home" },
          "nextNodeId": "home_branch"
        },
        {
          "id": "walk",
          "title": "沿着街走一走",
          "description": "晚风会吹散一天的疲惫。",
          "setVariables": { "route": "walk" },
          "nextNodeId": "walk_branch"
        }
      ]
    },
    {
      "id": "home_branch",
      "type": "text",
      "title": "回家分支",
      "textType": "narration",
      "body": "你推开门，屋里亮着一盏暖灯。",
      "confirmLabel": "继续",
      "nextNodeId": "finish_home"
    },
    {
      "id": "walk_branch",
      "type": "text",
      "title": "散步分支",
      "textType": "narration",
      "body": "你沿着街慢慢走，路灯一盏盏亮起来。",
      "confirmLabel": "继续",
      "nextNodeId": "finish_walk"
    },
    {
      "id": "finish_home",
      "type": "end",
      "title": "示例结束 · 回家",
      "body": "剧情结束，点击下方按钮回到普通聊天。",
      "confirmLabel": "返回聊天"
    },
    {
      "id": "finish_walk",
      "type": "end",
      "title": "示例结束 · 散步",
      "body": "剧情结束，点击下方按钮回到普通聊天。",
      "confirmLabel": "返回聊天"
    }
  ]
}
```

> `examples/story-demo.json` 的节点 id / 跳转关系与本示例一致，可直接导入作为冒烟测试包。导入后可在「设置 → 剧情与媒体资源 → 打开剧情与媒体库 → 开始 / 试玩」体验。

## 2. 编写步骤

1. **定 packId 与版本**：`packId` 用 `作者.短名` 风格（如 `me.rainy_night`），不要以 `builtin.` 开头；`packVersion` 建议 `1.0.0`。
2. **列节点图**：先在纸上写清 `id`、`type`、去向，确保所有 `nextNodeId` / 选项 `nextNodeId` 都存在、无不可达节点。
3. **选入口**：`entryNodeId` 指向第一个节点。
4. **声明初始变量**：`variables` 放后面要比较/写入的变量；只用字符串/数字/布尔/null。
5. **按卡片类型写字段**：
   - 文本：`text` 节点 + `body` + `nextNodeId`；
   - 输入：`input` 节点 + `fields[]`；写玩家姓名用 `writeTo: "player.name"`；
   - 分支：`choice` 节点，每个选项一条 `nextNodeId`；条件分支也可在文本/媒体节点上用 `branches`；
   - 媒体：先导入媒体资源库拿到资源 ID，再写 `media` 节点引用 `assetId`；
   - 结束：`end` 节点，不需要跳转。
6. **本地 JSON 校验**：先自行检查 JSON 语法（双引号、无尾逗号）；导入时编辑器/界面会给出中文字段级错误。
7. **在游戏里试玩**：按 `docs/如何导入和测试剧情包.md` 导入并完整走一遍，检查刷新恢复与分支。

## 3. 关于媒体卡

媒体二进制**不能**写进 JSON，必须先在游戏「剧情与媒体资源库」导入：

1. 打开「设置 → 剧情与媒体资源 → 打开剧情与媒体库…」。
2. 在「媒体资源库」的输入框先填自定义资源 ID（如 `opening_scene_001`），再选择文件；文件选择后立即导入。
3. 剧情 JSON 里引用同一 ID：

```json
{
  "id": "show_photo",
  "type": "media",
  "mediaType": "image",
  "assetId": "opening_scene_001",
  "title": "窗外",
  "body": "雨停了。",
  "alt": "窗外雨后的街道",
  "display": "contain",
  "maxWidth": 640,
  "maxHeight": 480,
  "confirmLabel": "继续",
  "nextNodeId": "after_photo"
}
```

- 图片 `mediaType: "image"` 支持 JPG/JPEG、PNG、WebP（静态）；
- 动图 `mediaType: "gif"` 支持 GIF、动态 WebP；
- 视频 `mediaType: "video"` 支持 MP4、WebM；`autoplay: true` 时必须同时 `muted: true` 才能自动播放，否则玩家手动点播放；
- 导入时若 `assetId` 不存在或类型不匹配，会报错且不能导入。

## 4. 条件分支示例

```json
{
  "id": "route_check",
  "type": "text",
  "body": "你走到了岔路口。",
  "confirmLabel": "继续",
  "branches": [
    { "when": { "var": "met", "op": "eq", "value": true }, "nextNodeId": "know_you" },
    { "when": { "var": "route", "exists": true }, "nextNodeId": "have_route" }
  ],
  "nextNodeId": "ordinary"
}
```

- `branches` 从上到下匹配第一条满足的；全部不匹配走 `nextNodeId`。
- 条件只支持 `eq` / `ne` / `exists` / `all` / `any` / `not`；不支持脚本表达式。
- 变量不存在时 `eq` / `ne` 都为 false，先用 `exists` 判断存在。

## 5. 玩家资料与模型可见性

- `input` 节点 `writeTo: "player.name"` 会写入 `state.playerStats.name`（统一玩家资料）。之后无论普通聊天还是微信私聊，模型请求里都会带 `【玩家资料】玩家姓名：<名字>`。
- 其他玩家字段（如身高、体重、体力等）只有 `data/rules.js` 中类型为 `text` 的字段允许从剧情输入写入；数值型字段请用别的机制，暂不允许剧情直接写。
- 剧情变量默认对模型隐藏（不进入提示词）；需要未来定向暴露时用 `StoryEngine.modelContext(s, { allowStory:true, exposeVariables:["route"] })` 的白名单接口，第一版未提供界面配置。

## 6. 体积与限制

- 整个剧情 JSON 序列化后 ≤ 512 KB。
- 节点 1–200 个；输入字段每节点 1–6 个；选项每节点 1–12 个；分支每节点最多 16 条；`setVariables` 每处最多 32 个键。
- 文本 ≤6000 字；选项标题 ≤80 字、说明 ≤300 字；输入单值 ≤500 字（`defaultValue`）且 `maxLength` ≤500。
- 只支持单选 `choice`（`multiSelect:true` 会被拒绝）。
