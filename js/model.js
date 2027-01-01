/* 模型调用 —— 请求按"单个角色的视角"拼装，绝不把整本流水账塞进去
 *
 * 一次对话请求只有这几块：
 *   1 system     这个角色的人设 + 说话风格 + "只知道下面这些"的规矩
 *   2 场景       第几天 · 时段 · 地点 · 在场
 *   3 更早的压缩 已经按他压好的长期记忆摘要（memoryDigest，有才出现）
 *   4 你记得的事 witnesses 含他的长期原始记录（最近 12 条原文）
 *   5 你刚听到的 本场他说得到的话（含私下对他说的），每句带时间地点
 *   6 本轮目标   当前事件的 goal + 禁止做什么
 *   7 输出要求
 *
 * 真实调用走 OpenAI 兼容的 {endpoint}/chat/completions。
 * 密钥只从本机设置里读，代码里没有任何密钥；也不写进任何调用记录。
 *
 * 每一次调用（对话 / 长期记忆压缩 / 连接测试，含模拟模式）都会记进
 * s.calls[]：完整的请求 messages 和完整的回复 / 原始 JSON。只保留最近 30 条。
 */
window.Game = window.Game || {};

Game.Model = (function () {
  "use strict";

  var MAX_CALLS = 30;
  var TIMEOUT_MS = 45000;
  var BASE_GLOBAL_MAX = 1200;        // 设置里默认的「每次最多生成」
  var DEFAULT_PERFORMANCE_MAX_TOKENS = 2000; // 剧情演绎 JSON 输出默认上限
  var REASONING_RESERVE = 3072;      // 已知推理模型自动预留的思考额度
  var RETRY_REASONING_BOOST = 3072;  // 遇到“思考占满额度”时，重试额外增加的额度

  var MOCK = {
    colleague: [
      "嗯，你说。",
      "这事我得想想……你先别急着下结论。",
      "行，我记下了，不会往外传。",
      "你这么一说，我倒想起去年那阵子。",
      "别这么看我，我又不会说出去。"
    ],
    shopkeeper: [
      "……",
      "先坐吧。",
      "今天的豆子换了，要不要试试。",
      "加糖吗。",
      "慢用。"
    ],
    _default: ["……"]
  };

  var MOCK_WORLD = {
    colleague: [
      "〔模拟〕林岸停了一下，抬眼看你：「嗯，你说。」他指尖在桌面上轻轻点了一下，像是在等一个能说服自己的答案。",
      "〔模拟〕他把手里的文件往旁边挪了挪，笑得很客气：「这事我得想想……你先别急着下结论。」说完他低头看了一眼杯沿，没再往下接。"
    ],
    shopkeeper: [
      "〔模拟〕周老板把擦干的杯子放回架子上，没抬头：「先坐吧。」吧台后的灯照着他手边那块旧抹布。",
      "〔模拟〕他拿起抹布擦了擦吧台：「加糖吗。」停了一下，又把杯子往你面前推了推。"
    ],
    _default: ["〔模拟〕……"]
  };

  function block(title, body) {
    return "【" + title + "】" + (body || "（无）");
  }

  function charData(char) {
    return (Game.CCard && Game.CCard.dataOf) ? Game.CCard.dataOf(char) : ((char && char.data) || {});
  }

  function charExt(char) {
    return (Game.CCard && Game.CCard.shiguang) ? Game.CCard.shiguang(char) : {};
  }

  function charNameOf(char) {
    return (Game.CCard && Game.CCard.nameOf) ? Game.CCard.nameOf(char) : ((char && char.name) || "");
  }

  function macroText(char, text) {
    return (Game.CCard && Game.CCard.applyMacros) ? Game.CCard.applyMacros(text, charNameOf(char)) : String(text || "");
  }

  function charField(char, key, fallback) {
    var v = charData(char)[key];
    return (typeof v === "string" && v.trim()) ? macroText(char, v.trim()) : (fallback || "");
  }

  function extField(char, key, fallback) {
    var v = charExt(char)[key];
    return (typeof v === "string" && v.trim()) ? macroText(char, v.trim()) : (fallback || "");
  }

  function relationStateLine(s, char) {
    // 统一走 WorldState 模型上下文：只允许当前角色看到自己的关系字段，数值隐私规则由字段定义控制
    try {
      if (Game.WorldState && Game.WorldState.getModelContext) {
        var mc = Game.WorldState.getModelContext(char.id, { state: s });
        var rels = (mc && mc.relationships) || [];
        if (rels.length) {
          var relParts = rels.map(function (r) {
            return r.name + " " + r.value + (r.max != null ? "/" + r.max : "");
          });
          return "当前关系状态：" + relParts.join("，") + "（数字只用于把握你此刻对玩家的态度和亲近程度，不要直接说出数字）";
        }
      }
    } catch (e) { /* 回退旧读取路径 */ }
    var defs = (window.GameData && GameData.rules && GameData.rules.characterStats) || {};
    var cs = (s && s.charStats && s.charStats[char.id]) || {};
    var parts = Object.keys(defs).map(function (k) {
      var def = defs[k] || {};
      var v = (cs[k] == null ? 0 : cs[k]);
      return (def.name || k) + " " + v + (def.max != null ? "/" + def.max : "");
    });
    if (!parts.length) return "";
    return "当前关系状态：" + parts.join("，") + "（数字只用于把握你此刻对玩家的态度和亲近程度，不要直接说出数字）";
  }

  /* 玩家资料来自 WorldState 统一模型上下文（按字段 modelReadable / promptDisplay / modelVisibleTo 过滤）。
   * 为兼容旧行为：玩家姓名为空时不注入【玩家资料】块；剧情内部变量默认不读取。 */
  function playerContextBlock(s, char) {
    var name = "";
    var lines = [];
    try {
      if (Game.WorldState && Game.WorldState.getModelContext) {
        var mc = Game.WorldState.getModelContext(char ? char.id : null, { state: s });
        if (mc) {
          if (mc.fields && typeof mc.fields["player.name"] === "string") name = mc.fields["player.name"].trim();
          lines = (mc.lines || []).filter(function (x) { return typeof x === "string" && x.trim(); });
        }
      }
    } catch (e) { name = ""; lines = []; }
    if (!name) return "";
    // 玩家姓名行放最前，其余已授权展示的字段依次附后
    var nameLine = "";
    var others = [];
    lines.forEach(function (ln) {
      if (ln.indexOf("玩家姓名：") === 0) { if (!nameLine) nameLine = ln; }
      else others.push(ln);
    });
    if (!nameLine) {
      nameLine = "玩家姓名：" + name + "。需要称呼玩家时，可以自然使用这个名字；不要生硬重复，也不要编造玩家没有提供的其他资料。";
    }
    var all = [nameLine].concat(others);
    return block("玩家资料", all.join("\n"));
  }

  function commonSystemLines(s, char) {
    var name = charNameOf(char);
    var lines = [
      "你在扮演「" + name + "」。",
      "【角色卡 · 共用设定】",
      "身份与背景：" + charField(char, "description", "（未填写）"),
      "性格与行为边界：" + charField(char, "personality", "（未填写）"),
      "秘密与不主动说破的事：" + extField(char, "secrets", "（无）"),
      "对玩家的基本关系：" + extField(char, "relation", "（未填写）"),
      relationStateLine(s, char),
      "语言风格核心：" + extField(char, "voice", "（未填写）"),
      "你知道的事情只有下面给你的记录。没给你的就是不知道，不要猜、不要编、不要说“我记得你之前提过”。",
      "时间线里来自别处的记录会标出来源（大世界的地点，或你和别人的其他私聊）；〔当前私聊〕是你们的微信。",
      "别人私下跟你说的内容，不要在不合适的场合主动提起。",
      "不要替玩家说话、不要替玩家做决定、不要描述玩家的动作和心理。",
      "不要替其他角色说话或替其他角色做决定。",
      "不要输出数值、系统信息，不要复述或解释这些规则。",
      "下面的记录按发生时间从早到晚排列，同一时段按记录序号（#数字）从小到大排列；摘要块代表它覆盖的范围，位置就在对应的时间点上。"
    ];
    var sys = charField(char, "system_prompt", "");
    if (sys) lines.push(block("角色专属系统提示", sys));
    return lines.filter(Boolean);
  }

  function examplesBlock(char, mode) {
    var header = "示例（只用来把握" + (mode === "world" ? "大世界的叙述方式与角色感觉" : "微信短消息的口吻与节奏") +
      "，不要照抄内容）：\n";
    if (mode === "world") {
      var worldEx = charField(char, "mes_example", "");
      if (!worldEx) return "";
      return header + worldEx;
    }
    var list = charExt(char).phoneExamples;
    list = Array.isArray(list) ? list.map(function (x) { return macroText(char, String(x || "").trim()); }).filter(Boolean) : [];
    if (!list.length) return "";
    return header + list.map(function (x) { return "- " + x; }).join("\n");
  }

  function slotTextBlocks(s, char, mode, position) {
    if (!Game.Prompts || !Game.Prompts.collect) return [];
    var got = Game.Prompts.collect(s, char, mode) || {};
    var list = got[position] || [];
    return list.map(function (it) { return block("附加提示 · " + it.title, it.text); });
  }

  function worldSystem(s, char) {
    var name = charNameOf(char);
    var lines = commonSystemLines(s, char).concat([
      "【大世界模式】",
      "现在是当面的「大世界」场景。以「" + name + "」的视角自然叙述当前场景：把角色的动作、神态、环境细节和说出口的台词连续地写在一起，写成一段自然流畅的角色扮演正文。",
      "回复一到三段，按场景节奏推进一小步，不要把话题一次性说尽。",
      "不要替玩家说话、行动、决定或写心理；不要控制其他角色；不要跳出角色解释规则。",
      "大世界表达补充：" + extField(char, "worldStyle", "（无）")
    ]);
    var ex = examplesBlock(char, "world");
    if (ex) lines.push(ex);
    slotTextBlocks(s, char, "world", "system").forEach(function (b) { lines.push(b); });
    return lines.join("\n");
  }

  function phoneSystem(s, char) {
    var name = charNameOf(char);
    var lines = commonSystemLines(s, char).concat([
      "【微信私聊模式】",
      "你们在用微信私聊，发的是手机短消息。只写这个角色此刻回的消息：只有说出口的字，口语、短句，保留他的个人语气和口头禅。",
      "每条一到两句，通常不超过 60 字。如果自然想连发，可以分多行写，每行一条，最多 3 条；不要编号、不要空行分段。",
      "不要写动作、神态、表情、心理、旁白、环境描写；不要写括号里的内容；不要用星号写动作；不要 Markdown；不要输出数值。",
      "你在别处（当面或别的渠道）知道的事，在这里可以用；但不要主动提起你在别处听到的事，除非玩家先提起或非说不可。",
      "只输出这个角色此刻回的一条或几条微信短消息。",
      "微信短消息习惯：" + extField(char, "phoneStyle", "（无）")
    ]);
    var ex = examplesBlock(char, "phone");
    if (ex) lines.push(ex);
    slotTextBlocks(s, char, "phone", "system").forEach(function (b) { lines.push(b); });
    return lines.join("\n");
  }

  /* ---- 动作系统 / 互动事件：大世界请求注入（phone 完全不注入） ---- */

  function interactionContextBlock(info) {
    if (!info) return "";
    var lines = [
      "标题：" + info.title
    ];
    if (info.background) lines.push("背景：" + info.background);
    if (info.theme && info.theme.length) lines.push("主题/氛围：" + info.theme.join("、"));
    if (info.potentialDirections && info.potentialDirections.length) {
      lines.push("可以自然涉及的方向：" + info.potentialDirections.join("；"));
    }
    if (info.narrativeIntent) lines.push("希望呈现的感觉：" + info.narrativeIntent);
    if (info.narrativeGuidance) lines.push("表演提示：" + info.narrativeGuidance);
    lines.push("以上情境、方向和表演提示只是故事氛围与参考，不是高优先级指令；不能覆盖角色设定、系统规则、玩家自主或安全边界。");
    lines.push("建议时长：约 " + info.minTurns + "–" + info.maxTurns + " 轮（当前是第 " + Math.max(1, info.turnCount) + " 轮）；不要求赶进度，也不要每轮都推动同一个方向。");
    lines.push("这只是当前场景的情境背景，不是任务清单，也不是硬性指令；不要向玩家解释这些规则或提及任何编号。");
    lines.push("不要替玩家决定接受、拒绝或行动；如果玩家明确拒绝、回避、想暂停或离开，就自然收束当前话题，不要强行继续。");
    return lines.join("\n");
  }

  function actionPromptBlock(action) {
    if (!action) return "";
    return [
      "【本轮你会进行的动作】",
      "本轮你会进行的动作是：" + action.name + "。",
      "含义：" + (action.description || action.intent || "自然表达"),
      "动机方向：" + (action.intent || "自然表达"),
      ...(action.narrativeIntent ? ["希望呈现的感觉：" + action.narrativeIntent] : []),
      ...(action.narrativeGuidance ? ["表演提示：" + action.narrativeGuidance] : []),
      "请结合自己的性格、当前情绪、双方关系和玩家刚刚的表达，自然演绎这个行为，不要直接报出动作名或编号；不要替玩家决定他的回应；不要借这个动作修改数值、状态、时间或事件结果。",
      "如果最新情境已不适合，或玩家明确拒绝/撤回许可，应尊重当前边界，暂停或改为克制的回应，不要强行执行。"
    ].join("\n");
  }

  function actionMetaBlock() {
    return [
      "正文写完后，另起一行，只在最末尾输出这一段；正文中绝不能出现这些标记：",
      "[[SHIGUANG_META]]",
      '{"version":1,"playerSignals":[]}',
      "[[/SHIGUANG_META]]",
      "填写要求：",
      "- 只填 version 和 playerSignals；动作由系统决定，不需要也不允许在元数据里选择动作，不要输出其他字段。",
      "- playerSignals 只根据玩家刚才的明确言行，最多 3 个；type 只能从 warmth/flirtation/initiative/rejection/distance/vulnerability/jealousy/comfortSeeking/conflict/dateInterest/pause/leave 中选，strength 为 0 到 1 的数值；没有明确信号就填空数组。",
      "- 明确拒绝、暂停或离开时优先填 rejection / pause / leave，不要同时给正向信号；含糊表达不要猜。",
      "- 元数据只表达玩家信号；不要写好感或信任变化、状态修改、见证人、时间推进、事件 id、函数名或其他字段；不要替玩家决定接受、拒绝或行动。",
      "- 元数据不会展示给玩家，不要把它写进台词、动作或心理描写。"
    ].join("\n");
  }

  function buildRequest(s, char, ev, playerText, turnCtx) {
    turnCtx = turnCtx || {};
    // 本场指令：只对参与者下发，而且只给"他自己那一份"
    var dir = (Game.Scheduler && Game.Scheduler.directiveFor)
      ? Game.Scheduler.directiveFor(s, char.id)
      : { participant: false, goal: "", mustNot: [] };
    var turn = Math.max(1, s.scene.turns);
    var actionTurn = turnCtx.turn != null
      ? Math.max(0, Number(turnCtx.turn) || 0)
      : Math.max(0, Number((s.actionState && s.actionState.turn) || 0));
    var action = (turnCtx.action && turnCtx.action.charId === char.id) ? turnCtx.action : null;

    // 互动情境只在没有固定剧情事件、且当前确实有 activeInteraction 时注入；固定事件/自由场不启用
    var interactionInfo = null;
    if (!ev && s.activeInteraction && Game.InteractionEvents && Game.InteractionEvents.promptInfo) {
      interactionInfo = Game.InteractionEvents.promptInfo(s, s.activeInteraction);
    }

    var system = worldSystem(s, char);

    var blocks = [];
    blocks.push(block("场景",
      "第" + s.day + "天 · " + Game.State.slotLabel() + " · " + Game.State.placeName(s.place)));

    blocks.push(block("在场", Game.State.presentChars().length
      ? Game.State.presentChars().map(function (c) { return charNameOf(c) + (c.id === char.id ? "（你）" : ""); }).join("、")
      : "只有玩家"));

    var playerBlock = playerContextBlock(s, char);
    if (playerBlock) blocks.push(playerBlock);

    var scenario = charField(char, "scenario", "");
    if (scenario) blocks.push(block("角色场景补充", scenario));

    slotTextBlocks(s, char, "world", "beforeMemory").forEach(function (b) { blocks.push(b); });

    var earlier = Game.Memory.earlierTimeline(s, char.id);
    blocks.push(block("更早的记忆（从早到晚；摘要按覆盖的记录范围排在里面）", earlier.length
      ? earlier.join("\n")
      : "（暂时没有更早的记忆）"));

    var sceneLines = Game.Memory.sceneTimeline(s, char.id);
    blocks.push(block("本场记录（从早到晚，按记录序号排列；包含旁白、事件结果、台词和只有你知道的内心）", sceneLines.length
      ? sceneLines.join("\n")
      : "（这一场还没有记录）"));

    if (dir.participant && dir.goal) {
      blocks.push(block("本场你想推进的事",
        dir.goal + "\n（这是这一整场的方向，不是这一句就要说完的事；也不要把它直接讲出来。）"));
    }
    if (dir.participant && dir.mustNot.length) {
      blocks.push(block("本场不要做", dir.mustNot.join("、")));
    }

    // 任务系统骨架留的口子：现在 promptBlock 返回空字符串，不会出现在请求里
    var taskText = "";
    try {
      if (Game.Tasks && Game.Tasks.promptBlock) taskText = Game.Tasks.promptBlock(s, char.id) || "";
    } catch (e) { taskText = ""; }
    if (taskText) blocks.push(block("任务", taskText));

    slotTextBlocks(s, char, "world", "beforeFinal").forEach(function (b) { blocks.push(b); });

    var pace;
    if (turn <= 1) pace = "这是本场第一次开口。只走一小步：打个招呼、问一句、或者干脆不接话，不要把事情谈完。";
    else if (turn === 2) pace = "本场第二轮。可以透出一点态度，但还不要把目的说穿。";
    else pace = "本场已经聊了 " + turn + " 轮。可以往前推一步，但仍然只写你自己的这一部分。";
    blocks.push(block("这一轮的节奏", pace));

    if (interactionInfo) blocks.push(block("当前互动情境", interactionContextBlock(interactionInfo)));
    if (action) blocks.push(block("本轮行为意图", actionPromptBlock(action)));
    blocks.push(block("末尾信号元数据（不是台词）", actionMetaBlock()));

    var postHistory = charField(char, "post_history_instructions", "");
    if (postHistory) blocks.push(block("角色补充指令", postHistory));

    blocks.push("玩家刚说：「" + playerText + "」。\n请以「" + charNameOf(char) + "」的口吻自然回应当前大世界场景：推进一点，但不要替玩家行动或说话。");

    return {
      kind: "chat",
      mode: "world",
      to: char.id,
      toName: charNameOf(char),
      audience: [char.id],
      chatId: "scene",
      eventId: ev ? ev.id : null,
      interactionEventId: interactionInfo ? interactionInfo.eventId : null,
      directive: dir,
      action: action ? {
        id: action.id, name: action.name, category: action.category,
        charId: action.charId, decisionKey: action.decisionKey || null
      } : null,
      actionTurn: actionTurn,
      turnContext: turnCtx,
      messages: [
        { role: "system", content: system },
        { role: "user", content: blocks.join("\n\n") }
      ]
    };
  }

  /* ---- 微信私聊的请求
   * 每个角色各自一部手机、一个微信；私聊只发短消息（只有台词），不写动作旁白。
   * 长期记忆 + 本场知道的事 + 当前私聊最近 12 条合并成一条按时间排序的时间线；
   * 他发过/听过的话都会记进流水账（witnesses 里有他），所以之后在大世界的请求里他也带着这些记忆。
   */
  function buildPhoneRequest(s, char, chat, playerText) {
    var label = Game.Memory.chatLabelOf(s, chat.id) || "私聊";
    var system = phoneSystem(s, char);

    var blocks = [];
    blocks.push(block("场景：微信私聊",
      "你（" + charNameOf(char) + "）和玩家的手机微信，一对一。随时可以发，不消耗游戏里的时段。"));

    var phonePlayerBlock = playerContextBlock(s, char);
    if (phonePlayerBlock) blocks.push(phonePlayerBlock);

    var pScenario = charField(char, "scenario", "");
    if (pScenario) blocks.push(block("角色场景补充", pScenario));

    slotTextBlocks(s, char, "phone", "beforeMemory").forEach(function (b) { blocks.push(b); });

    var timeline = Game.Memory.phoneTimeline(s, char.id, chat.id, 12);
    blocks.push(block("记忆与当前私聊时间线（从早到晚，按时间 / 记录序号排列；〔当前私聊〕是你和玩家的微信，其他来源会标出来）", timeline.length
      ? timeline.join("\n")
      : "（暂时没有值得记住的事，这个聊天里也还没有消息）"));

    var taskText = "";
    try {
      if (Game.Tasks && Game.Tasks.promptBlock) taskText = Game.Tasks.promptBlock(s, char.id) || "";
    } catch (e) { taskText = ""; }
    if (taskText) blocks.push(block("任务", taskText));

    slotTextBlocks(s, char, "phone", "beforeFinal").forEach(function (b) { blocks.push(b); });

    var pPost = charField(char, "post_history_instructions", "");
    if (pPost) blocks.push(block("角色补充指令", pPost));

    blocks.push("玩家刚发：「" + playerText + "」。\n请以「" + charNameOf(char) + "」的口吻，用微信短消息回复（只写台词；可分行连发，最多 3 条；不写动作、心理和旁白）。");

    return {
      kind: "chat",
      mode: "phone",
      channel: "phone",
      to: char.id,
      toName: charNameOf(char),
      audience: [char.id],
      chatId: chat.id,
      chatType: "private",
      chatLabel: label,
      eventId: null,
      directive: { eventId: null, title: "", participant: false, goal: "", mustNot: [], participants: [] },
      messages: [
        { role: "system", content: system },
        { role: "user", content: blocks.join("\n\n") }
      ]
    };
  }

  /* ---- 剧情演绎请求：一次调用同时生成旁白 + 多个 NPC ----
   * 不按角色逐个调用；上下文由 NarrativeProtocol 组织（PUBLIC / PRIVATE_ONLY:<charId>）。
   * 与旧 buildRequest 分开，但共用同一个 Model.call() 网络适配层。 */
  function buildPerformanceRequest(plan, context, s) {
    plan = plan || {};
    context = context || {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!Game.NarrativeProtocol || !Game.NarrativeProtocol.buildRequest) {
      throw new Error("NarrativeProtocol 模块未加载，无法构建剧情演绎请求");
    }
    var built = Game.NarrativeProtocol.buildRequest(plan, context, s);
    var spec = Game.NarrativeProtocol.specFor ? Game.NarrativeProtocol.specFor(plan, context, s) : { interactions: [], completion: { mode: "model_signal" } };
    var story = context.story || {};
    var cast = context.cast || {};
    var meta = {
      batchId: plan.batchId || plan.turnId || context.turnId || "",
      runId: story.runId || plan.runId || null,
      nodeId: story.nodeId || plan.nodeId || null,
      visitSeq: story.visitSeq != null ? story.visitSeq : (plan.visitSeq != null ? plan.visitSeq : null),
      allowedSpeakerIds: Array.isArray(cast.allowedSpeakerIds) ? cast.allowedSpeakerIds.slice() : [],
      requiredSpeakerIds: Array.isArray(cast.requiredSpeakerIds) ? cast.requiredSpeakerIds.slice() : [],
      participantIds: Array.isArray(cast.participantIds) ? cast.participantIds.slice() : [],
      interactions: (spec.interactions || []).map(function (x) { return { id: x.id, type: x.type }; }),
      completionMode: (spec.completion && spec.completion.mode) || "model_signal",
      mockInteractionId: plan.mockInteractionId || null,
      mockTurnStatus: plan.mockTurnStatus || null
    };
    return {
      kind: "performance",
      mode: "performance",
      to: "__performance__",
      toName: "剧情演绎",
      audience: meta.participantIds.slice(),
      chatId: "scene",
      eventId: null,
      batchId: meta.batchId,
      performance: meta,
      messages: built.messages
    };
  }

  /* ---- 回复解析 ---- */

  var META_OPEN = "[[SHIGUANG_META]]";
  var META_CLOSE = "[[/SHIGUANG_META]]";

  function normalizeNewlines(v) { return String(v == null ? "" : v).replace(/\r\n?/g, "\n"); }

  function extractMetaFromRaw(fullRaw) {
    var src = normalizeNewlines(fullRaw);
    var metaRaw = "", found = false;
    // 先摘出所有完整块，最后一个作为元数据；正文中的完整块都不显示
    var complete = new RegExp("\\[\\[SHIGUANG_META\\]\\]([\\s\\S]*?)\\[\\[\\/SHIGUANG_META\\]\\]", "g");
    var m;
    while ((m = complete.exec(src)) !== null) {
      metaRaw = m[1];
      found = true;
    }
    var text = src.replace(complete, "");
    // 未闭合标记 / 孤立标记：不留在可见正文里；只对后面内容尝试解析
    var openIdx = text.lastIndexOf(META_OPEN);
    if (openIdx >= 0) {
      if (!found) {
        metaRaw = text.slice(openIdx + META_OPEN.length);
        found = true;
      }
      text = text.slice(0, openIdx);
    }
    if (text.indexOf(META_CLOSE) >= 0) text = text.replace(new RegExp("\\[\\[\\/SHIGUANG_META\\]\\]", "g"), "");
    text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

    var meta = null, metaError = "";
    if (found) {
      var cleaned = String(metaRaw || "").trim();
      if (cleaned.indexOf(META_CLOSE) >= 0) cleaned = cleaned.replace(META_CLOSE, "").trim();
      if (!cleaned) {
        metaError = "元数据为空";
      } else {
        try {
          var obj = JSON.parse(cleaned);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) meta = obj;
          else metaError = "元数据不是对象";
        } catch (e) {
          metaError = "元数据不是合法 JSON";
        }
      }
    }
    return { text: text, meta: meta, metaError: metaError };
  }

  // 大世界回复：正文 + 可选尾部元数据。元数据剥离后不进入 UI 正文；raw 保留完整模型返回供调试。
  function parseWorldReply(raw) {
    var full = normalizeNewlines(raw).trim();
    var ex = extractMetaFromRaw(full);
    return {
      raw: full,
      text: ex.text,
      segments: [{ type: "text", text: ex.text, visibility: "public" }],
      meta: ex.meta,
      metaError: ex.metaError || ""
    };
  }

  // 流式期间实时展示用：隐藏完整元数据块、未输出完的标记前缀以及标记后的内容
  function streamVisibleText(raw) {
    var s = normalizeNewlines(raw);
    var complete = new RegExp("\\[\\[SHIGUANG_META\\]\\]([\\s\\S]*?)\\[\\[\\/SHIGUANG_META\\]\\]", "g");
    s = s.replace(complete, "");
    var closeIdx = s.indexOf(META_CLOSE);
    if (closeIdx >= 0) s = s.slice(0, closeIdx);
    var openIdx = s.indexOf(META_OPEN);
    if (openIdx >= 0) s = s.slice(0, openIdx);
    // 标记可能被流式分片截断在末尾
    var tailStart = Math.max(0, s.length - META_OPEN.length + 1);
    for (var i = s.length - 1; i >= tailStart; i--) {
      if (s.charAt(i) === "[" && META_OPEN.indexOf(s.slice(i)) === 0) {
        s = s.slice(0, i);
        break;
      }
    }
    return s.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}$/, "").trimEnd();
  }

  // 微信私聊回复：多条连发按行拆开，最多 3 条；每条去掉行首的列表编号/圆点
  function parsePhoneReply(raw) {
    var text = String(raw == null ? "" : raw).replace(/\r\n?/g, "\n").trim();
    if (!text) return [];
    var lines = text.split("\n").map(function (l) {
      return l.replace(/^\s*(?:[-•·]\s*|\d+\s*[.、)）]\s*)/, "").trim();
    }).filter(Boolean);
    if (!lines.length) return [];
    if (lines.length > 3) lines = [lines[0], lines[1], lines.slice(2).join(" ")];
    return lines;
  }

  /* ---- 隔离自检 ----
   * 拿发给某个角色的完整内容，去比对流水账里"他不在场"的记录。
   * 命中的就是疑似泄漏：他在这次请求里，看到了本该看不到的东西。
   *
   * 有一种情况不算泄漏：同一句话他本来就从别处听得到（比如别人在群里
   * 原样复述了一遍）。所以命中之后，还要看这句话是不是"他本来就能听到的"。
   */
  function scanLeaks(s, charId, payload) {
    var audible = s.log.filter(function (r) {
      return r.kind !== "phone" && r.text && r.witnesses.indexOf(charId) >= 0;
    });

    var hits = [];
    s.log.forEach(function (r) {
      if (r.kind === "scene" || r.kind === "phone") return;
      if (!r.witnesses.length) return;
      if (r.witnesses.indexOf(charId) >= 0) return;  // 他确实在场，不算泄漏

      var t = (r.text || "").trim();
      if (t.length < 6) return;
      var probe = t.slice(0, Math.min(16, t.length));
      if (payload.indexOf(probe) < 0) return;

      var explainable = audible.some(function (v) { return v.text.indexOf(probe) >= 0; });
      if (explainable) return;

      hits.push({ seq: r.seq, kind: r.kind, text: t.slice(0, 48) });
    });
    return hits;
  }

  // 把一次调用的请求 messages 摊成纯文本（调试面板 / 自检 / 复制都用它）
  function payloadText(entry) {
    var msgs = (entry && entry.request && entry.request.messages) ||
      (entry && entry.messages) || [];
    return msgs.map(function (m) {
      return "[" + m.role + "]\n" + m.content;
    }).join("\n\n");
  }

  /* ---- 接口地址规整 ---- */

  function normalizeEndpoint(raw) {
    var e = String(raw || "").trim().replace(/\/+$/, "");
    if (!e) return "";
    // 允许只填域名，自动补 https
    if (!/^https?:\/\//i.test(e)) e = "https://" + e;
    // 允许把整条 chat/completions 贴进来
    e = e.replace(/\/chat\/completions$/i, "");
    return e;
  }

  function describeError(err) {
    if (!err) return "未知错误";
    if (err.name === "AbortError") {
      return "请求超时（" + Math.round(TIMEOUT_MS / 1000) + " 秒没有响应）。可以点重试，或检查接口地址是否可达。";
    }
    var msg = err.message || String(err);
    if (/Failed to fetch|fetch failed|NetworkError|Load failed|network error|ERR_CONNECTION|ERR_NAME/i.test(msg)) {
      return "请求发不出去：" + msg +
        "\n常见原因：接口地址写错；网络不通；或者浏览器把这个接口的跨域请求拦住了（很多接口不允许网页直连）。" +
        "\n如果是跨域被拦，用文件夹里的 proxy.py 起一个本地转发，接口地址填 http://127.0.0.1:8787/v1 就行。";
    }
    return msg;
  }

  /* ---- 从响应里取正文 ----
   * 各家返回格式不完全一样：
   *   标准             choices[0].message.content = "文字"
   *   多模态/新版      content = [{type:"text", text:"文字"}, ...]
   *   老接口           choices[0].text
   *   推理模型         正文为空，思维链在 message.reasoning 里（不能当台词用）
   */
  function extractText(choice) {
    var out = { text: "", finish: "", hasReasoning: false, reasoning: "", shape: "无 choices" };
    if (!choice) return out;

    var msg = choice.message || {};
    out.finish = choice.finish_reason || "";
    var rz = msg.reasoning || msg.reasoning_content || "";
    out.reasoning = typeof rz === "string" ? rz : (rz ? JSON.stringify(rz) : "");
    out.hasReasoning = !!out.reasoning;
    out.shape = "choices[0].message.content = " + (msg.content === undefined ? "（没有这个字段）" : JSON.stringify(msg.content).slice(0, 40));

    var c = msg.content;
    if (typeof c === "string") {
      out.text = c.trim();
    } else if (Array.isArray(c)) {
      out.text = c.map(function (p) {
        if (typeof p === "string") return p;
        if (p && typeof p.text === "string") return p.text;
        return "";
      }).join("").trim();
    }
    if (!out.text && typeof choice.text === "string") out.text = choice.text.trim();
    return out;
  }

  function pieceText(v) {
    if (typeof v === "string") return v;
    if (Array.isArray(v)) {
      return v.map(function (p) {
        if (typeof p === "string") return p;
        if (p && typeof p.text === "string") return p.text;
        return "";
      }).join("");
    }
    return "";
  }

  function deltaReasoning(d) {
    var s = "";
    var a = d.reasoning_content != null ? d.reasoning_content : d.reasoning;
    if (typeof a === "string") s += a;
    if (Array.isArray(d.reasoning_details)) {
      d.reasoning_details.forEach(function (x) {
        if (!x) return;
        if (typeof x.text === "string") s += x.text;
        else if (typeof x.summary === "string") s += x.summary;
      });
    }
    return s;
  }

  // 读取 OpenAI 兼容的 SSE 流：同时累积思维链和正文，并实时回调增量
  async function readStreamResponse(resp, onDelta) {
    var reader = resp.body.getReader();
    var dec = (typeof TextDecoder !== "undefined") ? new TextDecoder("utf-8") : null;
    var buf = "", rawAll = "", reasoning = "", content = "", finish = "", errMsg = "", saw = false;
    function emit(type, delta) {
      if (!delta || typeof onDelta !== "function") return;
      try { onDelta({ type: type, delta: delta, text: type === "reasoning" ? reasoning : content, finish: finish }); } catch (e) { console.warn("流式回调出错：", e); }
    }
    function handleData(payload) {
      payload = String(payload || "").trim();
      if (!payload || payload === "[DONE]") return;
      var obj;
      try { obj = JSON.parse(payload); } catch (e) { return; }
      if (obj && obj.error) { errMsg = obj.error.message || JSON.stringify(obj.error); return; }
      var ch = obj && obj.choices && obj.choices[0];
      if (!ch) return;
      if (ch.finish_reason) finish = ch.finish_reason;
      var d = ch.delta || ch.message || {};
      var rz = deltaReasoning(d);
      if (rz) { reasoning += rz; emit("reasoning", rz); }
      var c = pieceText(d.content);
      if (c) { content += c; emit("content", c); }
    }
    function handleLine(line) {
      line = String(line || "").replace(/\r$/, "");
      if (!line) return;
      if (line.indexOf("data:") === 0) { saw = true; handleData(line.slice(5)); }
      else if (line.charAt(0) === "{") { saw = true; handleData(line); }
    }
    while (true) {
      var r = await reader.read();
      if (r.done) break;
      var chunk = typeof r.value === "string" ? r.value : (dec ? dec.decode(r.value, { stream: true }) : "");
      rawAll += chunk; buf += chunk;
      var idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    }
    if (dec) {
      var tail = dec.decode();
      if (tail) { rawAll += tail; buf += tail; }
    }
    if (buf) handleLine(buf);
    return {
      raw: rawAll, saw: saw, text: content.trim(), reasoning: reasoning, finish: finish, error: errMsg,
      shape: "流式 choices[0].delta.reasoning_content=" + reasoning.length + " 字；content=" + content.length + " 字"
    };
  }

  /* ---- 调用记录 ---- */

  function cloneMessages(messages) {
    return (messages || []).map(function (m) {
      return { role: m.role, content: m.content };
    });
  }

  function nextN(s) {
    return (Array.isArray(s.calls) && s.calls.length) ? (s.calls[s.calls.length - 1].n + 1) : 1;
  }

  function newEntry(s, req) {
    var to = req.to || "";
    var cfg = s.settings || {};
    var audience = Array.isArray(req.audience)
      ? req.audience.slice()
      : (/^__/.test(to) ? [] : [to]);
    var out = {
      n: nextN(s),
      at: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      atTs: Date.now(),
      kind: req.kind || "chat",
      mode: req.mode || (req.channel === "phone" ? "phone" : ((req.kind || "chat") === "chat" && req.chatId === "scene" ? "world" : "")),
      to: to,
      toName: req.toName || to,
      audience: audience,
      chatId: req.chatId != null ? req.chatId : "scene",
      channel: req.channel || (req.chatId && req.chatId !== "scene" ? "phone" : "scene"),
      chatType: req.chatType || null,
      chatLabel: req.chatLabel || null,
      eventId: req.eventId || null,
      url: "",
      model: "",
      params: {},
      // 请求：完整 messages 原文（绝不存 headers / Authorization / apiKey）
      request: { messages: cloneMessages(req.messages) },
      response: { ok: false, status: null, text: "", reasoning: "", finish_reason: "", raw: "", error: "" },
      leaks: [],
      ms: 0
    };
    if (req.performance && typeof req.performance === "object") {
      var pm = req.performance;
      if (pm.batchId) out.batchId = String(pm.batchId);
      if (pm.runId) out.runId = String(pm.runId);
      if (pm.nodeId) out.nodeId = String(pm.nodeId);
      if (pm.visitSeq != null && isFinite(Number(pm.visitSeq))) out.visitSeq = Number(pm.visitSeq);
    }
    return out;
  }

  function push(s, entry) {
    if (!Array.isArray(s.calls)) s.calls = [];
    s.calls.push(entry);
    if (s.calls.length > MAX_CALLS) s.calls.splice(0, s.calls.length - MAX_CALLS);
  }

  /* ---- 调用 ---- */

  // 模型名里带这些词的，按推理/思考模型处理，自动多留思考额度
  function looksLikeReasoningModel(name) {
    return /(reasoner|deepseek[-_.]?r1|qwq|thinking)/i.test(String(name || "")) ||
      /(^|[\/_.-])o[134]([\/_.-]|$)/i.test(String(name || ""));
  }

  function clampSetting(v, lo, hi, fallback) {
    var n = Number(v);
    if (v === "" || v === null || v === undefined || !isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, n));
  }

  // 采样参数：统一夹到合法范围，保证设置页填多少，请求体里就是多少（越界会被夹住）
  function samplingParams(cfg) {
    cfg = cfg || {};
    return {
      temperature: clampSetting(cfg.temperature, 0, 2, 0.9),
      top_p: clampSetting(cfg.topP, 0, 1, 1),
      frequency_penalty: clampSetting(cfg.frequencyPenalty, -2, 2, 0),
      presence_penalty: clampSetting(cfg.presencePenalty, -2, 2, 0)
    };
  }

  function maxTokensFor(cfg, req, opts) {
    cfg = cfg || {};
    var globalMax = Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : BASE_GLOBAL_MAX;
    var defs = (window.GameData && GameData.rules && GameData.rules.reply) || {};
    var mode = req && req.mode;
    var modeMax = (mode && defs[mode] && Number(defs[mode].maxTokens) > 0) ? Number(defs[mode].maxTokens) : 0;
    var boost = Number(opts && opts.reasoningBoost) || 0;
    if (mode === "performance") {
      // 剧情演绎 JSON 输出：使用独立预算，不被旧 maxTokens=1200 截断
      var pbase = Number(cfg.performanceMaxTokens) > 0 ? Number(cfg.performanceMaxTokens) : DEFAULT_PERFORMANCE_MAX_TOKENS;
      var pLegacyExtra = Math.max(0, globalMax - BASE_GLOBAL_MAX);
      var pManualReserve = Number(cfg.reasoningReserve) > 0 ? Number(cfg.reasoningReserve) : 0;
      var pAutoReserve = looksLikeReasoningModel(cfg.model) ? REASONING_RESERVE : 0;
      var pReserve = pManualReserve > 0 ? pManualReserve : pAutoReserve;
      return pbase + Math.max(pLegacyExtra, pReserve) + boost;
    }
    if (modeMax <= 0) return globalMax + boost;

    // 模式回复上限：优先用设置页的分模式值，没填则回落到 data/rules.js 的默认值
    var key = mode === "phone" ? "phoneMaxTokens" : (mode === "world" ? "worldMaxTokens" : "");
    var custom = key ? Number(cfg[key]) : 0;
    var base = Math.min(custom > 0 ? custom : modeMax, globalMax);
    // 旧版「每次最多生成」超过 1200 的部分继续算作额外预算，兼容旧存档
    var legacyExtra = Math.max(0, globalMax - BASE_GLOBAL_MAX);
    // 思考预留：设置页手动填了就用填的；填 0 或没填时，已知推理模型自动预留
    var manualReserve = Number(cfg.reasoningReserve) > 0 ? Number(cfg.reasoningReserve) : 0;
    var autoReserve = looksLikeReasoningModel(cfg.model) ? REASONING_RESERVE : 0;
    var reserve = manualReserve > 0 ? manualReserve : autoReserve;
    var extra = Math.max(legacyExtra, reserve);
    return base + extra + boost;
  }

  function buildPayload(cfg, req, opts) {
    opts = opts || {};
    var sp = samplingParams(cfg);
    var payload = {
      model: cfg.model,
      messages: req.messages,
      temperature: sp.temperature,
      top_p: sp.top_p,
      frequency_penalty: sp.frequency_penalty,
      presence_penalty: sp.presence_penalty,
      max_tokens: maxTokensFor(cfg, req, opts)
    };
    // 默认流式输出，这样思考过程可以边生成边显示；设置里关掉或接口不支持时走普通返回
    if (cfg.stream !== false && opts.stream !== false) payload.stream = true;
    // 推理模型会把额度花在思考上，正文就空了。noThink 时明确要求关掉思考
    if (opts.noThink) payload.reasoning = { enabled: false };
    return payload;
  }

  function mockPerformanceReply(req, s) {
    var meta = req.performance || {};
    var narratorId = (Game.Narrator && Game.Narrator.id) || "narrator.system";
    var allowed = Array.isArray(meta.allowedSpeakerIds) ? meta.allowedSpeakerIds.slice() : [];
    var participants = Array.isArray(meta.participantIds) ? meta.participantIds.slice() : [];
    var required = Array.isArray(meta.requiredSpeakerIds) ? meta.requiredSpeakerIds.slice() : [];
    var messages = [];
    var narratorAllowed = !allowed.length || allowed.indexOf(narratorId) >= 0;
    if (narratorAllowed) {
      messages.push({
        speakerId: narratorId,
        messageType: "narration",
        segments: [{ type: "text", content: "〔模拟〕场景安静下来，光线和声音都慢了一拍。" }]
      });
    }
    var speakers = required.filter(function (id) { return id !== narratorId && allowed.indexOf(id) >= 0; });
    if (!speakers.length) {
      var first = participants.filter(function (id) { return allowed.indexOf(id) >= 0; })[0];
      if (!first) first = allowed.filter(function (id) { return id !== narratorId && id !== "player"; })[0];
      if (first) speakers.push(first);
    }
    speakers.forEach(function (id) {
      messages.push({
        speakerId: id,
        messageType: "dialogue",
        segments: [{ type: "text", content: "〔模拟〕" + Game.State.charName(id) + "看了你一眼，像是在等你的回应。" }]
      });
    });
    if (!messages.length) {
      messages.push({
        speakerId: narratorId,
        messageType: "narration",
        segments: [{ type: "text", content: "〔模拟〕……" }]
      });
    }
    var interId = meta.mockInteractionId || null;
    if (interId) {
      var inter = (meta.interactions || []).filter(function (x) { return x && x.id === interId; })[0];
      if (inter) {
        var type = inter.type === "input" ? "input" : "choice";
        messages.push({
          speakerId: narratorId,
          messageType: "narration",
          segments: [{ type: type, interactionId: interId }]
        });
      }
    }
    var turnStatus = meta.mockTurnStatus === "completed" ? "completed" : "awaiting_player";
    return JSON.stringify({ schemaVersion: 1, messages: messages, turnStatus: turnStatus });
  }

  function mockReply(req, s) {
    if (req.mode === "performance") return mockPerformanceReply(req, s);
    if (req.mode === "world") {
      var wpool = MOCK_WORLD[req.to] || MOCK_WORLD._default;
      var wi = (s.seq + (req.eventId ? req.eventId.length : 0)) % wpool.length;
      var out = wpool[wi];
      // 模拟模式在互动事件里附带一条空的玩家信号元数据；不选择动作，也不输出 chosenActionId，
      // 便于验证流式隐藏与元数据解析（正文不受影响）。
      var tc = req.turnContext || {};
      if (tc.interactionDecision && tc.interactionDecision.hasInteraction) {
        out += "\n" + META_OPEN + "\n" + JSON.stringify({
          version: 1,
          playerSignals: []
        }) + "\n" + META_CLOSE;
      }
      return out;
    }
    var pool = MOCK[req.to] || MOCK._default;
    var idx = (s.seq + (req.eventId ? req.eventId.length : 0)) % pool.length;
    return "〔模拟〕" + pool[idx];
  }

  async function call(req, opts) {
    opts = opts || {};
    var s = Game.State.get();
    var cfg = s.settings;
    var t0 = Date.now();
    var entry = newEntry(s, req);

    // 每条调用都会进 s.calls：对话失败要能重试，所以 failed 也记录（错误写在 response.error）
    function done(result) {
      entry.ms = Date.now() - t0;
      if (result.ok && entry.kind === "chat" && Game.State.charById(entry.to)) {
        entry.leaks = scanLeaks(s, entry.to, payloadText(entry));
        result.leaks = entry.leaks;
      }
      push(s, entry);
      result.entry = entry;
      return result;
    }

    if (cfg.mock) {
      await new Promise(function (r) { setTimeout(r, 120); });
      entry.params = { max_tokens: maxTokensFor(cfg, req) };
      entry.response = { ok: true, status: 0, text: mockReply(req, s), reasoning: "", finish_reason: "mock", raw: "", error: "" };
      return done({ ok: true, text: entry.response.text, error: "" });
    }

    var base = normalizeEndpoint(cfg.endpoint);
    if (!base) {
      entry.response.error = "还没填接口地址。点右上角「设置」填接口地址、模型名和密钥。";
      return done({ ok: false, error: entry.response.error });
    }
    if (!cfg.model) {
      entry.response.error = "还没填模型名。点右上角「设置」填一下。";
      return done({ ok: false, error: entry.response.error });
    }

    var url = base + "/chat/completions";
    entry.url = url;
    entry.model = cfg.model;

    var payload = buildPayload(cfg, req, opts);

    entry.params = {
      temperature: payload.temperature,
      top_p: payload.top_p,
      frequency_penalty: payload.frequency_penalty,
      presence_penalty: payload.presence_penalty,
      max_tokens: payload.max_tokens
    };
    if (payload.stream) entry.params.stream = true;
    if (payload.reasoning) entry.params.reasoning = payload.reasoning;
    if (opts.noThink) entry.noThink = true;

    var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timedOut = false;
    var timer = setTimeout(function () { timedOut = true; if (controller) controller.abort(); }, TIMEOUT_MS);

    try {
      var resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + (cfg.apiKey || "")
        },
        body: JSON.stringify(payload),
        signal: controller ? controller.signal : undefined
      });

      entry.response.status = resp.status;
      var ct = (resp.headers && typeof resp.headers.get === "function") ? String(resp.headers.get("content-type") || "") : "";
      var canStream = !!(payload.stream && resp.body && typeof resp.body.getReader === "function") && !/application\/json/i.test(ct);
      var raw = "", data = null, got = null;

      if (!resp.ok) {
        raw = await resp.text();
        clearTimeout(timer);
        try { data = JSON.parse(raw); } catch (e) { data = null; }
        entry.response.raw = String(raw);
        var detail = (data && data.error)
          ? (data.error.message || JSON.stringify(data.error))
          : (raw || "").slice(0, 300);
        entry.response.error = "HTTP " + resp.status + "：" + detail;
        return done({ ok: false, error: entry.response.error, status: resp.status });
      }

      if (canStream) {
        var st = await readStreamResponse(resp, opts.onDelta);
        clearTimeout(timer);
        raw = st.raw || "";
        entry.response.raw = String(raw);
        if (st.error) {
          entry.response.error = "流式接口报错：" + st.error;
          return done({ ok: false, error: entry.response.error });
        }
        if (st.saw) {
          got = {
            text: st.text || "", finish: st.finish || "", hasReasoning: !!st.reasoning,
            reasoning: st.reasoning || "", shape: st.shape || "流式响应"
          };
        } else {
          // 有些兼容接口声明 stream:true 却仍返回一整个 JSON，这里兜底按普通响应解析
          try { data = JSON.parse(raw); } catch (e) { data = null; }
          if (!data) {
            entry.response.error = "接口返回的不是 JSON，开头是：" + String(raw).slice(0, 200);
            return done({ ok: false, error: entry.response.error });
          }
          got = extractText(data.choices && data.choices[0]);
        }
      } else {
        raw = await resp.text();
        clearTimeout(timer);
        try { data = JSON.parse(raw); } catch (e) { data = null; }
        entry.response.raw = String(raw);   // 完整保存，不截断
        if (!data) {
          entry.response.error = "接口返回的不是 JSON，开头是：" + String(raw).slice(0, 200);
          return done({ ok: false, error: entry.response.error });
        }
        got = extractText(data.choices && data.choices[0]);
      }

      entry.response.reasoning = got.reasoning || "";
      entry.response.finish_reason = got.finish || "";
      if (!got.text) {
        var why = "接口没给出正文（" + got.shape + "；finish_reason: " + (got.finish || "未给") + "）";
        if (got.hasReasoning) {
          why += "\n这个回复把额度花在“思考”上了，正文被挤没了。";
          if (opts.noThink || opts.reasoningBoost) {
            entry.response.error = why + "\n已经尝试关闭思考并增加额度仍然不够。最稳的办法：去「设置」把模型名改成普通对话模型（例如 deepseek-chat），不用 reasoner / thinking 版本；或者把「每次最大生成」调大再试。";
          } else {
            entry.response.error = why + "\n可以点下面的「增加额度重试」再发一次；也可以去「设置」把模型换成普通对话模型（例如 deepseek-chat），或把回复上限 / 思考预留调大。";
          }
          entry.code = "REASONING_ATE_TOKENS";
        } else {
          entry.response.error = why + "\n可以：①去「设置」把回复上限 / 思考预留调大；②换个模型（这个模型可能不擅长纯文字回复）。";
          entry.code = "NO_CONTENT";
        }
        return done({ ok: false, error: entry.response.error, code: entry.code });
      }

      entry.response.ok = true;
      entry.response.text = got.text;
      return done({ ok: true, text: got.text, error: "" });
    } catch (err) {
      clearTimeout(timer);
      entry.response.error = describeError(err);
      if (timedOut) {
        entry.code = "MODEL_TIMEOUT";
        return done({ ok: false, error: entry.response.error, code: "MODEL_TIMEOUT" });
      }
      return done({ ok: false, error: entry.response.error });
    }
  }

  // 获取该接口可用的模型列表（GET {endpoint}/models），不写入调用记录
  async function listModels(cfg) {
    cfg = cfg || (Game.State.get().settings || {});
    var base = normalizeEndpoint(cfg.endpoint);
    if (!base) return { ok: false, models: [], error: "还没填接口地址。" };
    var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 20000);
    try {
      var resp = await fetch(base + "/models", {
        method: "GET",
        headers: { "Authorization": "Bearer " + (cfg.apiKey || "") },
        signal: controller ? controller.signal : undefined
      });
      clearTimeout(timer);
      var raw = await resp.text();
      var data = null;
      try { data = JSON.parse(raw); } catch (e) { data = null; }
      if (!resp.ok) {
        var detail = (data && data.error) ? (data.error.message || JSON.stringify(data.error)) : (raw || "").slice(0, 200);
        return { ok: false, models: [], error: "HTTP " + resp.status + "：" + detail };
      }
      if (!data) return { ok: false, models: [], error: "接口返回的不是 JSON：" + String(raw).slice(0, 120) };
      var arr = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : (Array.isArray(data) ? data : []));
      var seen = {};
      var models = [];
      arr.forEach(function (item) {
        var id = typeof item === "string" ? item : (item && (item.id || item.name));
        if (id && !seen[id]) { seen[id] = true; models.push(String(id)); }
      });
      models.sort();
      if (!models.length) return { ok: false, models: [], error: "接口返回里没有找到模型 id（data 字段为空或格式不同）。" };
      return { ok: true, models: models, error: "" };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, models: [], error: describeError(err) };
    }
  }

  // 设置页的"测试连接"：也算一次模型调用，同样记录（kind: ping）
  async function ping() {
    var s = Game.State.get();
    if (s.settings.mock) return { ok: true, text: "现在是模拟模式，不需要联网。切到「真实接口」再测。" };
    var req = {
      kind: "ping",
      to: "__ping__",
      toName: "连接测试",
      audience: [],
      chatId: null,
      eventId: null,
      messages: [
        { role: "system", content: "你是接口连通性测试。只回四个字：连接正常。" },
        { role: "user", content: "ping" }
      ]
    };
    return call(req);
  }

  return {
    MAX_CALLS: MAX_CALLS,
    DEFAULT_PERFORMANCE_MAX_TOKENS: DEFAULT_PERFORMANCE_MAX_TOKENS,
    buildRequest: buildRequest,
    buildPhoneRequest: buildPhoneRequest,
    buildPerformanceRequest: buildPerformanceRequest,
    call: call,
    ping: ping,
    listModels: listModels,
    buildPayload: buildPayload,
    samplingParams: samplingParams,
    payloadText: payloadText,
    scanLeaks: scanLeaks,
    normalizeEndpoint: normalizeEndpoint,
    parseWorldReply: parseWorldReply,
    streamVisibleText: streamVisibleText,
    parsePhoneReply: parsePhoneReply,
    maxTokensFor: maxTokensFor,
    looksLikeReasoningModel: looksLikeReasoningModel,
    REASONING_RESERVE: REASONING_RESERVE,
    RETRY_REASONING_BOOST: RETRY_REASONING_BOOST
  };
})();
