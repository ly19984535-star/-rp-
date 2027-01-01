/* Narrative Protocol —— 一次剧情演绎请求的提示词组装 + 结构化 JSON 输出校验
 *
 * 只负责协议：不写 state、不推进节点、不调用 State.save、不接收/解析状态变更建议。
 * 隐私边界只是提示词分区与逻辑约束，不是物理隔离；witnesses 仅控制持久化可见性。
 */
window.Game = window.Game || {};

Game.NarrativeProtocol = (function () {
  "use strict";

  var SCHEMA_VERSION = 1;
  var TOP_KEYS = ["schemaVersion", "messages", "turnStatus"];
  var TURN_STATUSES = ["awaiting_player", "completed"];
  var SEGMENT_TYPES = ["text", "image", "gif", "video", "choice", "input"];
  var TURN_MODES = ["model_signal", "player_choice", "player_input"];
  var MAX_MESSAGES = 12;
  var DEFAULT_MAX_MESSAGES = 8;
  var MAX_SEGMENTS_PER_MESSAGE = 12;
  var DEFAULT_MAX_TEXT_CHARS = 1200;
  var MAX_TEXT_PER_SEGMENT = 4000;
  var ASSET_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function str(v) { return typeof v === "string" ? v.trim() : ""; }
  function num(v, fallback) { var n = Number(v); return isFinite(n) ? n : fallback; }
  function clampInt(v, lo, hi, fallback) {
    var n = Math.floor(num(v, fallback));
    return Math.max(lo, Math.min(hi, n));
  }
  function clone(v) { try { return v == null ? v : JSON.parse(JSON.stringify(v)); } catch (e) { return null; } }

  function narratorId() { return (Game.Narrator && Game.Narrator.id) || "narrator.system"; }
  function isNarratorId(id) {
    var s = str(id);
    if (Game.Narrator && Game.Narrator.isNarrator) return Game.Narrator.isNarrator(s);
    return s === "narrator" || s === "narrator.system";
  }
  function canonicalSpeaker(id) {
    var s = str(id);
    if (isNarratorId(s)) return narratorId();
    return s;
  }
  function fail(code, message, details, retryable) {
    return { ok: false, code: code, message: message || code, details: Array.isArray(details) ? details : (details == null ? [] : [details]), retryable: retryable !== false };
  }

  function nodeFor(s, plan, context) {
    if (plan && isObj(plan.node)) return plan.node;
    var run = s && s.story && isObj(s.story.active) ? s.story.active : null;
    if (!run) return null;
    var id = (context && context.story && context.story.nodeId) || run.nodeId;
    var nodes = run.packSnapshot && Array.isArray(run.packSnapshot.nodes) ? run.packSnapshot.nodes : [];
    for (var i = 0; i < nodes.length; i++) if (nodes[i] && nodes[i].id === id) return nodes[i];
    return null;
  }

  function normalizeCompletion(raw) {
    var c = isObj(raw) ? raw : {};
    return {
      mode: TURN_MODES.indexOf(c.mode) >= 0 ? c.mode : "model_signal",
      minTurns: c.minTurns != null ? c.minTurns : 1,
      maxTurns: c.maxTurns != null ? c.maxTurns : 3,
      requiredSpeakers: Array.isArray(c.requiredSpeakers) ? c.requiredSpeakers.map(canonicalSpeaker).filter(Boolean) : [],
      onMaxTurns: c.onMaxTurns === "advance" ? "advance" : "wait",
      critical: c.critical === true
    };
  }

  function specFor(plan, context, s) {
    plan = isObj(plan) ? plan : {};
    var node = nodeFor(s, plan, context);
    var completionRaw = isObj(plan.completion) ? plan.completion : (node && isObj(node.completion) ? node.completion : {});
    var completion = normalizeCompletion(completionRaw);
    var interactions = Array.isArray(plan.interactions) ? plan.interactions : (node && Array.isArray(node.interactions) ? node.interactions : []);
    var media = Array.isArray(plan.media) ? plan.media : (node && Array.isArray(node.media) ? node.media : []);
    var mediaWhitelist = [];
    media.forEach(function (m) {
      var id = isObj(m) ? str(m.assetId) : str(m);
      if (id && mediaWhitelist.indexOf(id) < 0) mediaWhitelist.push(id);
    });
    var directionRaw = isObj(plan.direction) ? plan.direction : (node && isObj(node.direction) ? node.direction : ((context && context.story && context.story.table) || {}));
    var maxMessages = clampInt(plan.maxMessages != null ? plan.maxMessages : (node && node.maxMessages), 1, MAX_MESSAGES, DEFAULT_MAX_MESSAGES);
    var maxTextChars = clampInt(plan.maxTextChars != null ? plan.maxTextChars : (node && node.maxTextChars), 100, 4000, DEFAULT_MAX_TEXT_CHARS);
    return {
      node: node,
      completion: completion,
      interactions: interactions,
      media: media,
      mediaWhitelist: mediaWhitelist,
      direction: {
        situation: str(directionRaw.situation),
        dramaticGoal: str(directionRaw.dramaticGoal),
        requiredFacts: Array.isArray(directionRaw.requiredFacts) ? directionRaw.requiredFacts.slice() : [],
        allowedDevelopments: Array.isArray(directionRaw.allowedDevelopments) ? directionRaw.allowedDevelopments.slice() : [],
        forbiddenDevelopments: Array.isArray(directionRaw.forbiddenDevelopments) ? directionRaw.forbiddenDevelopments.slice() : []
      },
      maxMessages: maxMessages,
      maxTextChars: maxTextChars
    };
  }

  /* ---------- 请求组装 ---------- */

  function charName(id) {
    if (isNarratorId(id)) return (Game.Narrator && Game.Narrator.name) || "旁白";
    if (id === "player") return "玩家";
    return (Game.State && Game.State.charName) ? Game.State.charName(id) : id;
  }

  function applyMacros(char, text) {
    var name = (Game.CCard && Game.CCard.nameOf) ? Game.CCard.nameOf(char) : (char && char.name) || "";
    var s = String(text == null ? "" : text);
    if (Game.CCard && Game.CCard.applyMacros) return Game.CCard.applyMacros(s, name);
    return s;
  }

  function charData(char) {
    return (Game.CCard && Game.CCard.dataOf) ? Game.CCard.dataOf(char) : ((char && char.data) || {});
  }
  function charExt(char) {
    return (Game.CCard && Game.CCard.shiguang) ? Game.CCard.shiguang(char) : ((char && char.extensions && char.extensions.shiguang) || {});
  }

  function isPublicRecord(r, participantIds) {
    if (!r || !Array.isArray(participantIds) || !participantIds.length) return false;
    var w = Array.isArray(r.witnesses) ? r.witnesses : [];
    if (!w.length) return false;
    for (var i = 0; i < participantIds.length; i++) if (w.indexOf(participantIds[i]) < 0) return false;
    return true;
  }

  function publicHistoryLines(s, context, limit) {
    if (!s || !Array.isArray(s.log)) return [];
    var parts = context.cast && Array.isArray(context.cast.participantIds) ? context.cast.participantIds : [];
    var out = [];
    s.log.forEach(function (r) {
      if (!r || (r.chatId || "scene") !== "scene") return;
      if (["say", "narrator", "summary"].indexOf(r.kind) < 0) return;
      if (!isPublicRecord(r, parts)) return;
      var at = (Game.Memory && Game.Memory.at) ? Game.Memory.at(r) : ("第" + r.day + "天");
      var speaker = r.speaker === "player" ? "玩家" : (isNarratorId(r.speaker) || r.kind === "narrator" ? "旁白" : charName(r.speaker));
      out.push(at + "｜" + speaker + "：" + String(r.text || ""));
    });
    return out.length > limit ? out.slice(out.length - limit) : out;
  }

  function privateMemoryLines(s, charId, participantIds) {
    if (!s || !Game.Memory || !Game.Memory.viewFor) return [];
    var v = Game.Memory.viewFor(s, charId);
    var lines = [];
    (v.digest || []).forEach(function (b) {
      if (b && b.text) lines.push(Game.Memory.digestLine ? Game.Memory.digestLine(b) : ("〔摘要〕" + b.text));
    });
    var recs = (v.memories || []).concat(v.heard || []);
    recs.forEach(function (r) {
      if (!r) return;
      if (isPublicRecord(r, participantIds)) return;
      lines.push(Game.Memory.memoryLine ? Game.Memory.memoryLine(r) : String(r.text || ""));
    });
    return lines;
  }

  function worldStateBlock(s, charId) {
    if (!Game.WorldState || !Game.WorldState.getModelContext) return [];
    try {
      var mc = Game.WorldState.getModelContext(charId, { state: s });
      var lines = [];
      if (mc && typeof mc.text === "string" && mc.text.trim()) lines.push(mc.text.trim());
      if (mc && Array.isArray(mc.relationships) && mc.relationships.length) {
        lines.push("当前关系状态：" + mc.relationships.map(function (r) {
          return r.name + " " + r.value + (r.max != null ? "/" + r.max : "");
        }).join("，"));
      }
      return lines;
    } catch (e) { return []; }
  }

  function actionLinesFor(plan, charId) {
    var list = [];
    if (plan && Array.isArray(plan.selectedActions)) list = list.concat(plan.selectedActions);
    if (plan && Array.isArray(plan.actions)) list = list.concat(plan.actions);
    if (plan && isObj(plan.action)) list.push(plan.action);
    var lines = [];
    list.forEach(function (a) {
      if (!a || typeof a !== "object") return;
      var cid = a.charId || a.characterId || a.char_id;
      if (cid !== charId) return;
      lines.push((a.name || a.id || "动作") + "：" + (a.narrativeIntent || a.intent || a.description || "自然表达") +
        (a.narrativeGuidance ? "（表演提示：" + a.narrativeGuidance + "）" : ""));
    });
    return lines;
  }

  function formatMediaList(spec) {
    if (!spec.media || !spec.media.length) return "（无）";
    return spec.media.map(function (m) {
      if (typeof m === "string") return "- " + m;
      return "- " + String(m.assetId || "") + "（" + String(m.type || "image") + "）";
    }).join("\n");
  }

  function formatInteractions(spec) {
    if (!spec.interactions.length) return "（无）";
    return spec.interactions.map(function (x) {
      if (!x || !x.id) return "";
      return "- " + x.id + "（" + (x.type === "input" ? "input" : "choice") + "）" + (x.prompt ? "：" + String(x.prompt) : "");
    }).filter(Boolean).join("\n") || "（无）";
  }

  function buildRequest(plan, context, s) {
    plan = isObj(plan) ? plan : {};
    context = isObj(context) ? context : {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var spec = specFor(plan, context, s);
    var cast = isObj(context.cast) ? context.cast : {};
    var allowed = Array.isArray(cast.allowedSpeakerIds) ? cast.allowedSpeakerIds.slice() : [];
    var required = Array.isArray(cast.requiredSpeakerIds) ? cast.requiredSpeakerIds.slice() : [];
    var forbidden = Array.isArray(cast.forbiddenSpeakerIds) ? cast.forbiddenSpeakerIds.slice() : [];
    var participants = Array.isArray(cast.participantIds) ? cast.participantIds.slice() : [];
    var story = isObj(context.story) ? context.story : null;
    var narratorStyle = (context.narrator && context.narrator.style) || ((Game.Narrator && Game.Narrator.styleFor) ? Game.Narrator.styleFor({ node: spec.node, pack: null, settings: s.settings || {} }, s.settings || {}) : null);
    var narrator = Game.Narrator || {};
    var maxTextPerMessage = (narratorStyle && narratorStyle.maxTextPerMessage) || 500;

    var systemLines = [
      "你是《拾光》的叙事演绎层。根据给定的 Scene Context、节点导演指令与角色卡，一次演绎旁白和当前在场角色的发言。",
      "只输出一个 JSON 对象（可以放在 ```json 围栏中），不要输出 Markdown 正文、HTML、CSS、脚本、选项样式或 presentation。",
      "输出顶层字段只能包含 schemaVersion、messages、turnStatus；不允许 stateSignals、stateChanges、数值修改或任何世界状态建议字段。",
      "schemaVersion 必须为 1；messages 为非空数组，顺序即气泡展示顺序；turnStatus 只能是 awaiting_player 或 completed。",
      "每条消息：{speakerId, messageType, segments:[...]}。messageType 只能是 narration 或 dialogue。",
      "speakerId 只能从本轮 allowedSpeakerIds 中选择：" + (allowed.length ? allowed.join("、") : "（本轮无可用发言人）") + "。",
      "旁白必须使用 speakerId=\"" + narratorId() + "\" 且 messageType=\"narration\"；NPC 使用自己的角色 ID 且 messageType=\"dialogue\"；禁止使用 player 冒充玩家。",
      "segments 只能是 text/image/gif/video/choice/input：text={type,content}；image/gif/video={type,assetId,...}；choice/input={type,interactionId}。",
      "每个演绎批次全部 messages 合计最多只能出现 1 个 choice 或 input 交互；重复或超出的整批无效。",
      "只能引用可用媒体列表里的 assetId，不得内联 base64/data URL，不得引用未授权资产。",
      "旁白只使用 PUBLIC 公共场景区与公开事实，不得引用任何 PRIVATE_ONLY 区块内容，不得推断角色未公开的秘密。",
      "每个 PRIVATE_ONLY:<charId> 区块只属于该角色：只用于该角色自己的行为与台词，不得让旁白、其他角色或玩家无故获知、说出或暗示该区块内容。",
      "不要替玩家说话、行动、决定或写心理；不要控制未授权角色；不要输出调试信息、规则解释或编号。",
      "输出规模：最多 " + spec.maxMessages + " 条消息；整批 text 内容总长不超过 " + spec.maxTextChars + " 字；旁白单条建议不超过 " + maxTextPerMessage + " 字。"
    ];
    var system = systemLines.join("\n");

    var user = [];
    user.push("【当前导演指令】\n" + JSON.stringify({
      controller: context.controller || "",
      story: story ? {
        packId: story.packId, nodeId: story.nodeId, visitSeq: story.visitSeq,
        nodeType: story.nodeType, status: story.closing ? "closing" : "running",
        turnCount: story.turnCount, maxTurns: story.maxTurns, closing: story.closing
      } : null,
      completion: spec.completion
    }, null, 2));

    var d = spec.direction;
    user.push("【节点导演指令】\n" + [
      "situation：" + (d.situation || "（无）"),
      "dramaticGoal：" + (d.dramaticGoal || "（无）"),
      "requiredFacts：" + (d.requiredFacts.length ? d.requiredFacts.join("；") : "（无）"),
      "allowedDevelopments：" + (d.allowedDevelopments.length ? d.allowedDevelopments.join("；") : "（无）"),
      "forbiddenDevelopments：" + (d.forbiddenDevelopments.length ? d.forbiddenDevelopments.join("；") : "（无）")
    ].join("\n"));

    var auxSource = (context.auxiliary && context.auxiliary.allowed && context.auxiliary.snapshot) ? context.auxiliary.snapshot
      : ((plan.auxiliary && plan.auxiliary.snapshot) ? plan.auxiliary.snapshot : null);
    if (auxSource) {
      user.push("【本回合辅助事件（次要背景，不得喧宾夺主）】\n" + JSON.stringify({
        eventId: auxSource.eventId || (context.auxiliary && context.auxiliary.eventId) || (plan.auxiliary && plan.auxiliary.eventId) || "",
        title: auxSource.title || "",
        background: auxSource.background || "",
        narrativeIntent: auxSource.narrativeIntent || "",
        narrativeGuidance: auxSource.narrativeGuidance || ""
      }, null, 2));
    }
    user.push("【可用交互】\n" + formatInteractions(spec) + "\n（只可引用上述 interactionId；模型不得自带选项、分支、effects 或 nextNodeId）");
    user.push("【可用媒体白名单】\n" + formatMediaList(spec));

    var loc = context.location || {};
    var tm = context.time || {};
    user.push("【PUBLIC 公共场景区】\n" + [
      "正式地点：" + (loc.name || loc.id || "") + "（" + (loc.id || "") + "）" + (loc.description ? "；" + loc.description : ""),
      "正式时间：第" + tm.day + "天 · " + (tm.slotLabel || "") + "（slot=" + tm.slot + "，slotIndex=" + tm.slotIndex + "）",
      "场景补充：" + (context.sceneDescription || "（无）"),
      "在场角色 IDs：" + ((cast.presentIds || []).join("、") || "（无）"),
      "本轮参与者 IDs：" + (participants.join("、") || "（无）"),
      "allowedSpeakerIds：" + (allowed.join("、") || "（无）"),
      "requiredSpeakerIds：" + (required.join("、") || "（无）"),
      "forbiddenSpeakerIds：" + (forbidden.join("、") || "（无）"),
      "权限：" + JSON.stringify(context.permissions || {}),
      "待处理玩家输入：" + JSON.stringify(context.pendingPlayer || {}),
      "玩家公开资料：\n" + (worldStateBlock(s, null).join("\n") || "（无）"),
      "公共现场历史（仅 witnesses 覆盖全部参与者的公共条目）：\n" + (publicHistoryLines(s, context, (context.history && context.history.recentLimit) || 40).join("\n") || "（暂无）")
    ].join("\n"));

    user.push("【旁白规则】\n" + [
      "旁白 ID：" + narratorId() + "；风格：" + JSON.stringify(narratorStyle || {}),
      "允许：" + ((narrator.can || []).join("；") || "（无）"),
      "禁止：" + ((narrator.mustNot || []).join("；") || "（无）"),
      "旁白只能使用 PUBLIC 公共场景区与公开事实；不得引用任何 PRIVATE_ONLY 私有区内容，不得推断角色未公开的秘密。"
    ].join("\n"));

    participants.forEach(function (charId) {
      if (isNarratorId(charId)) return;
      var char = (Game.State && Game.State.charById) ? Game.State.charById(charId) : null;
      var lines = [];
      lines.push("仅 " + charName(charId) + "（" + charId + "）可见/可用；不允许旁白或其他角色引用、转述、暗示本区块内容。");
      if (char) {
        var data = charData(char);
        var ext = charExt(char);
        [
          ["姓名", data.name || charName(charId)],
          ["身份与背景", data.description],
          ["性格与行为边界", data.personality],
          ["角色场景", data.scenario],
          ["角色专属系统提示", data.system_prompt],
          ["秘密（仅本角色）", ext.secrets],
          ["对玩家基本关系", ext.relation],
          ["语言风格核心", ext.voice],
          ["大世界表达补充", ext.worldStyle]
        ].forEach(function (kv) {
          var val = str(kv[1]);
          if (val) lines.push(kv[0] + "：" + applyMacros(char, val));
        });
      } else {
        lines.push("（找不到角色卡）");
      }
      var ws = worldStateBlock(s, charId);
      if (ws.length) lines.push("角色自己的世界状态上下文：\n" + ws.join("\n"));
      var mem = privateMemoryLines(s, charId, participants);
      lines.push("仅自己知道的记忆/内心/私聊（按时间顺序）：\n" + (mem.length ? mem.join("\n") : "（无）"));
      var acts = actionLinesFor(plan, charId);
      if (acts.length) lines.push("仅针对本角色的动作意图：\n" + acts.join("\n"));
      user.push("【PRIVATE_ONLY:" + charId + "】\n" + lines.join("\n") + "\n【/PRIVATE_ONLY:" + charId + "】");
    });

    var messages = [
      { role: "system", content: system },
      { role: "user", content: user.join("\n\n") }
    ];
    return { messages: messages, system: system, user: messages[1].content, spec: spec };
  }

  /* ---------- JSON 提取 ---------- */

  function findBalancedObjects(text) {
    var objs = [];
    var depth = 0;
    var start = -1;
    var inStr = false;
    var esc = false;
    var bad = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === "\"") inStr = false;
        continue;
      }
      if (ch === "\"") { inStr = true; continue; }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        if (depth === 0) { bad = true; continue; }
        depth--;
        if (depth === 0 && start >= 0) {
          objs.push({ start: start, end: i + 1, text: text.slice(start, i + 1) });
          start = -1;
        }
      }
    }
    if (depth !== 0) bad = true;
    return { objects: objs, bad: bad };
  }

  function extractJsonObject(raw) {
    if (typeof raw !== "string") return fail("NARRATIVE_PARSE_FAILED", "模型输出不是文本");
    var text = raw.replace(/\r\n?/g, "\n").trim();
    if (!text) return fail("EMPTY_OUTPUT", "模型没有返回正文");
    var scan = text;
    var blocks = [];
    var fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    var m;
    while ((m = fenceRe.exec(text)) !== null) blocks.push(m[1]);
    if (blocks.length) {
      scan = blocks.join("\n");
      // 围栏外若还有 JSON 对象，视为多个顶层对象
      var outside = text.replace(fenceRe, " ");
      if (outside.indexOf("{") >= 0 || outside.indexOf("}") >= 0) {
        var outScan = findBalancedObjects(outside);
        if (outScan.objects.length) return fail("NARRATIVE_PARSE_FAILED", "检测到多个顶层 JSON 对象");
      }
    }
    var found = findBalancedObjects(scan);
    if (found.bad) return fail("NARRATIVE_PARSE_FAILED", "JSON 括号/语法不完整");
    if (found.objects.length === 0) return fail("NARRATIVE_PARSE_FAILED", "没有找到 JSON 对象");
    if (found.objects.length > 1) return fail("NARRATIVE_PARSE_FAILED", "检测到多个顶层 JSON 对象，只允许一个");
    var obj;
    try { obj = JSON.parse(found.objects[0].text); }
    catch (e) { return fail("NARRATIVE_PARSE_FAILED", "JSON 解析失败：" + ((e && e.message) || "语法错误")); }
    if (!isObj(obj)) return fail("NARRATIVE_SCHEMA_FAILED", "输出顶层必须是 JSON 对象");
    return { ok: true, obj: obj };
  }

  /* ---------- 解析与严格校验 ---------- */

  function parseAndValidate(raw, plan, context, s) {
    plan = isObj(plan) ? plan : {};
    context = isObj(context) ? context : {};
    s = s || (Game.State && Game.State.get ? Game.State.get() : {});
    var ex = extractJsonObject(raw);
    if (!ex.ok) return ex;
    var obj = ex.obj;
    var spec = specFor(plan, context, s);
    var cast = isObj(context.cast) ? context.cast : {};
    var allowed = Array.isArray(cast.allowedSpeakerIds) ? cast.allowedSpeakerIds.slice() : [];
    var forbidden = Array.isArray(cast.forbiddenSpeakerIds) ? cast.forbiddenSpeakerIds.slice() : [];
    var warnings = [];

    // 顶层 Schema：仅允许三个字段，其他（含 stateSignals）记录 warning 并丢弃
    Object.keys(obj).forEach(function (k) {
      if (TOP_KEYS.indexOf(k) < 0) warnings.push({ code: "UNSUPPORTED_FIELD", path: k, message: "不支持的顶层字段已忽略：" + k });
    });
    if (obj.schemaVersion !== SCHEMA_VERSION) {
      return fail("NARRATIVE_SCHEMA_FAILED", "schemaVersion 必须为 1", { actual: obj.schemaVersion });
    }
    if (!Array.isArray(obj.messages) || !obj.messages.length) {
      return fail("NARRATIVE_SCHEMA_FAILED", "messages 必须是非空数组");
    }
    if (obj.messages.length > spec.maxMessages) {
      return fail("TOO_MANY_MESSAGES", "消息条数超过上限 " + spec.maxMessages, { count: obj.messages.length, max: spec.maxMessages });
    }
    var turnStatus = str(obj.turnStatus);
    if (TURN_STATUSES.indexOf(turnStatus) < 0) {
      return fail("INVALID_TURN_STATUS", "turnStatus 只能是 awaiting_player 或 completed", { turnStatus: turnStatus });
    }

    // 第一遍：消息结构与 speaker 权限；同时为 choice/input 计数
    var prepared = [];
    var interactionCount = 0;
    for (var i = 0; i < obj.messages.length; i++) {
      var rawMsg = obj.messages[i];
      if (!isObj(rawMsg)) return fail("NARRATIVE_SCHEMA_FAILED", "messages[" + i + "] 必须是对象");
      var rawSpeaker = str(rawMsg.speakerId);
      if (rawSpeaker === "player") return fail("SPEAKER_PLAYER_FORBIDDEN", "模型不能冒充 player 发言");
      var speakerId = canonicalSpeaker(rawSpeaker);
      if (!speakerId) return fail("UNKNOWN_SPEAKER", "messages[" + i + "] 缺少 speakerId");
      if (forbidden.indexOf(speakerId) >= 0 || forbidden.indexOf(rawSpeaker) >= 0) {
        return fail("FORBIDDEN_SPEAKER", "speaker 已被禁止：" + speakerId);
      }
      if (allowed.indexOf(speakerId) < 0) return fail("UNKNOWN_SPEAKER", "speaker 不在 allowedSpeakerIds 内：" + speakerId);
      var messageType = str(rawMsg.messageType);
      if (isNarratorId(speakerId)) {
        if (messageType !== "narration") return fail("INVALID_SEGMENT", "旁白消息的 messageType 必须是 narration");
      } else if (messageType !== "dialogue") {
        return fail("INVALID_SEGMENT", "NPC 消息的 messageType 必须是 dialogue");
      }
      var segs = rawMsg.segments;
      if (!Array.isArray(segs) || !segs.length) return fail("EMPTY_MESSAGE", "messages[" + i + "] 的 segments 必须是非空数组");
      if (segs.length > MAX_SEGMENTS_PER_MESSAGE) return fail("INVALID_SEGMENT", "messages[" + i + "] 的 segments 超过单条上限 " + MAX_SEGMENTS_PER_MESSAGE);
      for (var kj = 0; kj < segs.length; kj++) {
        var sg = segs[kj];
        if (!isObj(sg)) return fail("INVALID_SEGMENT", "messages[" + i + "].segments[" + kj + "] 必须是对象");
        if (sg.type === "choice" || sg.type === "input") interactionCount++;
      }
      prepared.push({ speakerId: speakerId, messageType: messageType, segments: segs });
    }

    // 单批最多一个待处理 choice/input：该检查先于授权/分支细项
    if (interactionCount > 1) {
      return fail("MULTIPLE_PENDING_INTERACTIONS", "同一演绎批次合计只能出现 1 个 choice/input 交互，当前出现 " + interactionCount + " 个，整批拒绝", { count: interactionCount });
    }

    // 第二遍：segments 细校验
    var totalText = 0;
    var messages = [];
    for (var mi = 0; mi < prepared.length; mi++) {
      var msg = prepared[mi];
      var outSegs = [];
      for (var si = 0; si < msg.segments.length; si++) {
        var seg = msg.segments[si];
        var type = str(seg.type);
        if (SEGMENT_TYPES.indexOf(type) < 0) return fail("UNKNOWN_SEGMENT_TYPE", "未知 segment 类型：" + (type || "（空）"));
        if (type === "text") {
          if (typeof seg.content !== "string") return fail("INVALID_SEGMENT", "text.content 必须是字符串");
          var content = seg.content.replace(/\r\n?/g, "\n").trim();
          if (!content) return fail("EMPTY_MESSAGE", "text.content 不能为空");
          if (content.length > MAX_TEXT_PER_SEGMENT) return fail("TEXT_TOO_LONG", "单段文本超过上限 " + MAX_TEXT_PER_SEGMENT, { length: content.length });
          totalText += content.length;
          if (totalText > spec.maxTextChars) return fail("TEXT_TOO_LONG", "整批文本长度超过节点上限 " + spec.maxTextChars, { total: totalText, max: spec.maxTextChars });
          outSegs.push({ type: "text", content: content });
        } else if (type === "image" || type === "gif" || type === "video") {
          var assetId = str(seg.assetId);
          if (!assetId || !ASSET_ID_RE.test(assetId)) return fail("INVALID_ASSET_ID", "assetId 格式不合法：" + (assetId || "（空）"));
          var rec = (Game.MediaStore && Game.MediaStore.getRecord) ? Game.MediaStore.getRecord(assetId) : null;
          if (!rec) return fail("ASSET_NOT_FOUND", "媒体资产不存在：" + assetId);
          if (rec.kind !== type) return fail("ASSET_TYPE_MISMATCH", "资产类型不匹配：" + assetId + " 是 " + rec.kind + "，不是 " + type);
          if (spec.mediaWhitelist.length && spec.mediaWhitelist.indexOf(assetId) < 0) return fail("ASSET_NOT_AUTHORIZED", "资产不在当前节点白名单内：" + assetId);
          var outSeg = { type: type, assetId: assetId };
          if (seg.alt !== undefined) {
            if (typeof seg.alt !== "string") return fail("INVALID_SEGMENT", "alt 必须是字符串");
            if (seg.alt.trim()) outSeg.alt = seg.alt.trim().slice(0, 200);
          }
          if ((type === "image" || type === "gif") && seg.display !== undefined) {
            if (seg.display !== "contain" && seg.display !== "cover") return fail("INVALID_SEGMENT", "display 只能是 contain 或 cover");
            outSeg.display = seg.display;
          }
          ["maxWidth", "maxHeight"].forEach(function (k) {
            if (seg[k] === undefined) return;
            var n = Number(seg[k]);
            if (!isFinite(n) || n < 40 || n > 1600) return;
            outSeg[k] = Math.round(n);
          });
          if (seg.maxWidth !== undefined) { var mw = Number(seg.maxWidth); if (!isFinite(mw) || mw < 40 || mw > 1600) return fail("INVALID_SEGMENT", "maxWidth 超出范围 40~1600"); outSeg.maxWidth = Math.round(mw); }
          if (seg.maxHeight !== undefined) { var mh = Number(seg.maxHeight); if (!isFinite(mh) || mh < 40 || mh > 1600) return fail("INVALID_SEGMENT", "maxHeight 超出范围 40~1600"); outSeg.maxHeight = Math.round(mh); }
          if (type === "video") {
            if (seg.autoplay !== undefined) {
              if (typeof seg.autoplay !== "boolean") return fail("INVALID_SEGMENT", "autoplay 必须是布尔值");
              outSeg.autoplay = seg.autoplay;
            }
            if (seg.muted !== undefined) {
              if (typeof seg.muted !== "boolean") return fail("INVALID_SEGMENT", "muted 必须是布尔值");
              outSeg.muted = seg.muted;
            }
          }
          outSegs.push(outSeg);
        } else if (type === "choice" || type === "input") {
          var interactionId = str(seg.interactionId);
          if (!interactionId) return fail("INVALID_SEGMENT", type + " 缺少 interactionId");
          var inter = null;
          for (var ii = 0; ii < spec.interactions.length; ii++) {
            if (spec.interactions[ii] && spec.interactions[ii].id === interactionId) { inter = spec.interactions[ii]; break; }
          }
          if (!spec.interactions.length) return fail("INVALID_CHOICE_BRANCH", "当前节点没有声明任何 interaction");
          if (!inter) return fail("UNAUTHORIZED_INTERACTION", "interactionId 未授权：" + interactionId);
          if ((inter.type === "input" ? "input" : "choice") !== type) return fail("INVALID_CHOICE_BRANCH", "interactionId 类型不匹配：" + interactionId);
          if (inter.allowModelPlacement === false) return fail("UNAUTHORIZED_INTERACTION", "interactionId 不允许模型放置：" + interactionId);
          Object.keys(seg).forEach(function (k) {
            if (k !== "type" && k !== "interactionId") warnings.push({ code: "UNSUPPORTED_FIELD", path: "messages[" + mi + "].segments[" + si + "]." + k, message: "模型不能自带选项/分支/效果字段，已忽略：" + k });
          });
          outSegs.push({ type: type, interactionId: interactionId });
        }
      }
      messages.push({ speakerId: msg.speakerId, messageType: msg.messageType, segments: outSegs });
    }

    // completion 规则
    var mode = spec.completion.mode;
    if ((mode === "player_choice" || mode === "player_input") && turnStatus === "completed") {
      return fail("PREMATURE_COMPLETION", "当前节点必须等待玩家完成交互，不能由模型标记 completed");
    }
    if (mode === "model_signal" && turnStatus === "completed") {
      var reqSpeakers = Array.isArray(spec.completion.requiredSpeakers) ? spec.completion.requiredSpeakers.map(canonicalSpeaker) : [];
      if (reqSpeakers.length) {
        var prior = [];
        if (Array.isArray(plan.spokenIds)) prior = prior.concat(plan.spokenIds);
        var run = s && s.story && isObj(s.story.active) ? s.story.active : null;
        if (run && run.performance && Array.isArray(run.performance.spokenIds)) prior = prior.concat(run.performance.spokenIds);
        messages.forEach(function (m) { prior.push(m.speakerId); });
        var spoken = {};
        prior.forEach(function (x) { if (x) spoken[canonicalSpeaker(x)] = true; });
        var missing = reqSpeakers.filter(function (id) { return !spoken[id]; });
        if (missing.length) {
          return fail("REQUIRED_SPEAKERS_MISSING", "completion.requiredSpeakers 尚未全部发言：" + missing.join("、"), { missing: missing });
        }
      }
    }

    var batch = {
      schemaVersion: SCHEMA_VERSION,
      messages: messages,
      turnStatus: turnStatus,
      warnings: warnings
    };
    return { ok: true, batch: batch, messages: messages, turnStatus: turnStatus, warnings: warnings };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    TOP_KEYS: TOP_KEYS.slice(),
    SEGMENT_TYPES: SEGMENT_TYPES.slice(),
    MAX_MESSAGES: MAX_MESSAGES,
    MAX_SEGMENTS_PER_MESSAGE: MAX_SEGMENTS_PER_MESSAGE,
    MAX_TEXT_PER_SEGMENT: MAX_TEXT_PER_SEGMENT,
    specFor: specFor,
    buildRequest: buildRequest,
    extractJsonObject: extractJsonObject,
    parseAndValidate: parseAndValidate
  };
})();
