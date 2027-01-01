/* 记忆 —— 全局只有一份流水账，但每个角色看到的是从它裁出来的视图
 *
 * 裁法只有一条规则：某条记录出现在某人面前，当且仅当该记录的 witnesses 里
 * 有他。没有第二条路径，所以"不在场就不知道"是由数据结构保证的，
 * 不是靠提示词叮嘱模型别说。
 *
 * 每条记录带：
 *   witnesses  这句话/这件事发生时，在场的人（角色 id）
 *   chatId     发生在哪个会话里："scene" = 大世界（地图当面场）；"c1"/"c2"… = 某个角色的微信私聊
 *   chatLabel  这个会话当时的来源（快照；聊天被删后，记忆里照样有来源可看）
 *   kind       scene 场景描写 / narrator 事件结果 / say 有人说话 / phone 系统提示 / summary 旧版摘要
 *
 * 阶段一把记忆分成三层（都从同一份流水账裁出来）：
 *   1) 本场听到的：当前这一场、他说得到的 say（含私下对他说的），每句带时间地点，不设条数上限
 *   2) 最近原文：更早的 say / narrator / summary 里最近的 RECENT_RAW(12) 条，原样给他看
 *   3) 更早的压缩：超出 12 条的旧记录，按角色调用模型压成摘要块（memoryDigest[角色].blocks）
 *      —— 原始记录一直留在 log 里，不删除；压缩只是给他"一个更省的记法"
 */
window.Game = window.Game || {};

Game.Memory = (function () {
  "use strict";

  var RECENT_RAW = 12;      // 长期记忆里保留原文的最近条数
  var COMPRESS_BATCH = 12;  // 一次压缩最多塞多少条旧记录
  var MAX_COMPRESS_ROUNDS = 3; // 一次 ensureDigest 最多连续压几批（防止一口气发太多请求）
  var api = null;
  var legacyAppendCounter = 0;

  /* 旧公开接口 Memory.append(s, entry) 保留，改为兼容封装：
   * 转换成单条消息批次后交给 appendBatch 写入，自身不再直接操作 state.log。 */
  function append(s, entry) {
    entry = isObjM(entry) ? entry : {};
    var batchId = "";
    do {
      legacyAppendCounter += 1;
      batchId = "legacy:append:" + legacyAppendCounter;
    } while (Array.isArray(s.log) && s.log.some(function (r) { return r && r.batchId === batchId; }));
    var res = api.appendBatch(s, { batchId: batchId, legacyAppend: true, messages: [entry] }, { legacyAppend: true });
    if (!res || !res.ok) {
      var code = res && res.code ? res.code : "UNKNOWN";
      var msg = res && res.message ? res.message : "未知错误";
      throw new Error("Memory.append 兼容封装失败：" + code + " " + msg);
    }
    return res.records[0];
  }

  function isObjM(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function trimM(v) { return typeof v === "string" ? v.trim() : ""; }
  function cloneM(v) {
    if (v === undefined) return undefined;
    return JSON.parse(JSON.stringify(v));
  }
  function narratorIdM() {
    return (Game.Narrator && Game.Narrator.id) || "narrator.system";
  }
  function isNarratorM(id) {
    var v = trimM(id);
    if (Game.Narrator && Game.Narrator.isNarrator) return Game.Narrator.isNarrator(v);
    return v === "narrator" || v === "narrator.system";
  }
  function canonSpeakerM(id) {
    var v = trimM(id);
    return isNarratorM(v) ? narratorIdM() : v;
  }
  function normalizeWitnesses(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (id) {
      if (typeof id !== "string" || !id.trim()) return;
      var cid = canonSpeakerM(id);
      if (!cid || cid === "player" || isNarratorM(cid)) return;
      if (out.indexOf(cid) < 0) out.push(cid);
    });
    return out;
  }
  function batchWitnesses(s, plan, msg) {
    if (isObjM(msg) && Array.isArray(msg.witnesses)) return normalizeWitnesses(msg.witnesses);
    if (Array.isArray(plan.witnesses)) return normalizeWitnesses(plan.witnesses);
    var ctx = isObjM(plan.context) ? plan.context : null;
    if (ctx && isObjM(ctx.cast) && Array.isArray(ctx.cast.participantIds)) return normalizeWitnesses(ctx.cast.participantIds);
    var node = isObjM(plan.node) ? plan.node : null;
    if (!node && s && s.story && isObjM(s.story.active) && isObjM(s.story.active.packSnapshot)) {
      var run = s.story.active;
      var rn = (run.packSnapshot.nodes || []).filter(function (n) { return isObjM(n) && n.id === run.nodeId; })[0];
      if (rn && isObjM(rn.scene) && Array.isArray(rn.scene.participants)) node = rn;
    }
    if (node && isObjM(node.scene) && Array.isArray(node.scene.participants)) {
      return normalizeWitnesses(node.scene.participants);
    }
    if (Game.State && typeof Game.State.presentIds === "function") return normalizeWitnesses(Game.State.presentIds());
    return [];
  }
  function batchOrigin(plan, msg) {
    if (isObjM(msg) && isObjM(msg.origin)) return cloneM(msg.origin);
    if (isObjM(plan.origin)) return cloneM(plan.origin);
    var g = isObjM(plan.guard) ? plan.guard : null;
    if (g) {
      var o = { type: "story", runId: g.runId, packId: g.packId, nodeId: g.nodeId, visitSeq: g.visitSeq };
      if (o.runId || o.nodeId) return o;
    }
    var ctx = isObjM(plan.context) ? plan.context : null;
    if (ctx && isObjM(ctx.story) && (ctx.story.runId || ctx.story.nodeId)) {
      return {
        type: "story",
        runId: ctx.story.runId,
        packId: ctx.story.packId,
        nodeId: ctx.story.nodeId,
        visitSeq: ctx.story.visitSeq
      };
    }
    return null;
  }

  /* Memory.appendBatch —— 演绎批次/旧卡片写入 state.log 的唯一入口。
   * 入参：normalizedBatch { batchId?, messages:[{speakerId,messageType,segments,...}], ... } 或单条卡片记录
   *       plan { batchId?, guard?, context?, origin?, witnesses?, messageId?, kind?, presentation?, cardRef? }
   * 返回：{ok:true, batchId, records, count, duplicate} 或结构化 {ok:false, code, message}
   * 同一 batchId 已写入时幂等返回已存在记录，不重复追加；整批先校验后写入，失败不产生半批。 */
  function appendBatch(s, normalizedBatch, plan) {
    if (!isObjM(s)) return { ok: false, code: "NO_STATE", message: "没有可写入的存档" };
    var nb = isObjM(normalizedBatch) ? normalizedBatch : {};
    plan = isObjM(plan) ? plan : {};
    var rawMessages = null;
    if (Array.isArray(nb.messages)) rawMessages = nb.messages;
    else if (Array.isArray(plan.messages)) rawMessages = plan.messages;
    else if (Array.isArray(nb.segments) || typeof nb.text === "string" || nb.kind === "card" || nb.messageId || nb.speakerId) rawMessages = [nb];
    if (!rawMessages || !rawMessages.length) return { ok: false, code: "EMPTY_BATCH", message: "批次没有可写入 state.log 的消息" };

    var firstMsg = isObjM(rawMessages[0]) ? rawMessages[0] : {};
    var legacyMessageId = trimM(plan.messageId) || trimM(firstMsg.messageId) || trimM(nb.messageId);
    var batchId = trimM(nb.batchId) || trimM(plan.batchId) || trimM(plan.guard && plan.guard.batchId) || "";
    if (!batchId && legacyMessageId) batchId = "legacy:" + legacyMessageId;
    if (!batchId) return { ok: false, code: "BATCH_ID_MISSING", message: "批次缺少 batchId，无法保证幂等写入" };

    var origin = batchOrigin(plan, firstMsg);
    var legacyAppend = nb.legacyAppend === true || plan.legacyAppend === true;
    var computedWitnesses = batchWitnesses(s, plan, null);
    var tsDay = s.day;
    var tsSlot = (Game.State && Game.State.SLOTS) ? Game.State.SLOTS[s.slotIndex] : s.slot;
    var tsPlace = s.place;
    var planned = [];
    var plannedIds = {};

    for (var i = 0; i < rawMessages.length; i++) {
      var msg = rawMessages[i];
      if (!isObjM(msg)) return { ok: false, code: "INVALID_BATCH", message: "第 " + (i + 1) + " 条消息不是对象" };
      if (legacyAppend) {
        var legacyRec = {
          day: tsDay,
          slot: tsSlot,
          place: tsPlace,
          chatId: msg.chatId || "scene",
          kind: msg.kind || "narrator",
          speaker: msg.speaker || "narrator.system",
          text: msg.text || "",
          witnesses: Array.isArray(msg.witnesses) ? msg.witnesses.slice() : [],
          eventId: msg.eventId || null
        };
        if (msg.chatLabel) legacyRec.chatLabel = msg.chatLabel;
        if (msg.status) legacyRec.status = msg.status;
        if (msg.fixed) legacyRec.fixed = true;
        if (msg.raw != null) legacyRec.raw = String(msg.raw);
        if (msg.thinking != null && msg.thinking !== "") legacyRec.thinking = String(msg.thinking);
        planned.push(legacyRec);
        continue;
      }
      var segs = Array.isArray(msg.segments) ? msg.segments : null;
      if (!segs && typeof msg.text === "string" && msg.text) segs = [{ type: "text", content: msg.text }];
      if (!Array.isArray(segs) || !segs.length) {
        return { ok: false, code: "INVALID_SEGMENTS", message: "第 " + (i + 1) + " 条消息缺少有效的 segments 数组" };
      }
      var segsClone = [];
      for (var si = 0; si < segs.length; si++) {
        var seg = segs[si];
        if (!isObjM(seg) || typeof seg.type !== "string" || !seg.type.trim()) {
          return { ok: false, code: "INVALID_SEGMENTS", message: "第 " + (i + 1) + " 条消息的 segments[" + si + "] 缺少 type" };
        }
        if (seg.type === "text" && typeof seg.content !== "string") {
          return { ok: false, code: "INVALID_SEGMENTS", message: "第 " + (i + 1) + " 条消息的文本段缺少 content 字符串" };
        }
        if ((seg.type === "choice" || seg.type === "input") && (typeof seg.interactionId !== "string" || !seg.interactionId.trim())) {
          return { ok: false, code: "INVALID_SEGMENTS", message: "第 " + (i + 1) + " 条消息的 " + seg.type + " 段缺少 interactionId" };
        }
        segsClone.push(cloneM(seg));
      }
      var isCard = msg.kind === "card" || msg.messageType === "card" || plan.kind === "card" || plan.messageType === "card" ||
        nb.kind === "card" || nb.messageType === "card" || (!msg.speakerId && !msg.speaker && (nb.kind === "card" || plan.kind === "card"));
      var rawSpk = msg.speakerId || msg.speaker || (isCard ? narratorIdM() : "");
      var speaker = canonSpeakerM(rawSpk);
      if (!speaker) return { ok: false, code: "INVALID_SPEAKER", message: "第 " + (i + 1) + " 条消息缺少 speakerId" };
      var kind = isCard ? "card" : (isNarratorM(speaker) ? "narrator" : "say");
      var messageType = isCard ? "card" : (kind === "narrator" ? "narration" : "dialogue");

      var textParts = [];
      var mediaLabels = [];
      segsClone.forEach(function (sg) {
        if (sg.type === "text" && typeof sg.content === "string") textParts.push(sg.content);
        else if (sg.type === "image") mediaLabels.push("[图片]");
        else if (sg.type === "gif") mediaLabels.push("[GIF]");
        else if (sg.type === "video") mediaLabels.push("[视频]");
      });
      var text = textParts.join("\n");
      if (!text && isCard && typeof msg.text === "string") text = msg.text;
      if (!text && mediaLabels.length) text = mediaLabels.join(" ");
      if (!text && typeof msg.text === "string" && !segsClone.some(function (sg) { return sg.type === "choice" || sg.type === "input"; })) text = msg.text;

      var messageId = trimM(msg.messageId) || trimM(plan.messageId) || "";
      if (!messageId && isCard && origin && origin.runId && origin.nodeId && origin.visitSeq != null) {
        messageId = "story:" + origin.runId + ":" + origin.nodeId + ":" + origin.visitSeq;
      }
      if (!messageId) messageId = batchId + ":" + i;
      if (plannedIds[messageId]) return { ok: false, code: "MESSAGE_ID_DUPLICATE", message: "同一批次内 messageId 重复：" + messageId };
      plannedIds[messageId] = true;

      var msgOrigin = (isObjM(msg.origin) ? cloneM(msg.origin) : (origin ? cloneM(origin) : null));
      var witnesses = batchWitnesses(s, plan, msg);
      if (!witnesses.length && computedWitnesses.length) witnesses = computedWitnesses.slice();
      var rec = {
        day: tsDay,
        slot: tsSlot,
        place: tsPlace,
        chatId: msg.chatId || plan.chatId || "scene",
        witnesses: witnesses,
        kind: kind,
        speaker: speaker,
        text: text,
        messageId: messageId,
        batchId: batchId,
        messageType: messageType,
        segments: segsClone
      };
      if (msgOrigin) rec.origin = msgOrigin;
      var pres = isObjM(msg.presentation) ? msg.presentation : (isObjM(plan.presentation) ? plan.presentation : null);
      if (pres) rec.presentation = cloneM(pres);
      var cardRef = isObjM(msg.cardRef) ? msg.cardRef : (isObjM(plan.cardRef) ? plan.cardRef : null);
      if (cardRef) rec.cardRef = cloneM(cardRef);
      if (plan.chatLabel && typeof plan.chatLabel === "string") rec.chatLabel = plan.chatLabel;
      if (msg.chatLabel && typeof msg.chatLabel === "string") rec.chatLabel = msg.chatLabel;
      if (msg.status) rec.status = msg.status;
      else if (plan.status) rec.status = plan.status;
      if (msg.fixed === true || plan.fixed === true) rec.fixed = true;
      if (msg.raw != null) rec.raw = String(msg.raw);
      if (msg.thinking != null && msg.thinking !== "") rec.thinking = String(msg.thinking);
      var evId = msg.eventId !== undefined ? msg.eventId : plan.eventId;
      if (evId !== undefined && evId !== null) rec.eventId = evId;
      planned.push(rec);
    }

    if (!Array.isArray(s.log)) s.log = [];
    var existingBatch = s.log.filter(function (r) { return isObjM(r) && r.batchId === batchId; });
    if (existingBatch.length) {
      return { ok: true, duplicate: true, batchId: batchId, records: existingBatch, messages: existingBatch, count: existingBatch.length };
    }
    var byMessageId = {};
    s.log.forEach(function (r) { if (isObjM(r) && typeof r.messageId === "string" && r.messageId) byMessageId[r.messageId] = r; });
    for (var pi = 0; pi < planned.length; pi++) {
      if (byMessageId[planned[pi].messageId]) {
        return { ok: false, code: "MESSAGE_ID_CONFLICT", message: "messageId 已存在且不属于当前批次：" + planned[pi].messageId };
      }
    }
    if (typeof s.seq !== "number" || !isFinite(s.seq)) s.seq = 0;
    var records = [];
    planned.forEach(function (rec) {
      var out = { seq: ++s.seq };
      Object.keys(rec).forEach(function (k) { out[k] = rec[k]; });
      s.log.push(out);
      records.push(out);
    });
    return { ok: true, duplicate: false, batchId: batchId, records: records, messages: records, count: records.length };
  }

  /* 大世界回复落库：自然文本，不要求任何标记；整段作为一条公开记录。
   * 默认在场角色都能看到整段内容；不再自动生成只有本人知道的 inner 记录。
   * 旧存档里已有的 inner 记录仍保留兼容显示与隔离。 */
  function appendWorldReply(s, charId, raw, opts) {
    opts = opts || {};
    var parsed = Game.Model.parseWorldReply(raw);
    var rec = append(s, {
      // 只写入剥离元数据后的正文；raw 也保持干净，元数据原文只留在 calls 调试记录里
      kind: "say", speaker: charId, text: parsed.text || "……", raw: parsed.text || "",
      thinking: opts.thinking,
      witnesses: opts.witnesses || [], chatId: opts.chatId || "scene", eventId: opts.eventId || null
    });
    return { visible: rec, inner: null, parsed: parsed };
  }

  // 重新生成上一句大世界回复：替换可见原文；旧的关联 inner 兼容清理
  function replaceWorldReply(s, visibleSeq, charId, raw, thinking) {
    var parsed = Game.Model.parseWorldReply(raw);
    var rec = null;
    for (var i = 0; i < s.log.length; i++) if (s.log[i].seq === visibleSeq) { rec = s.log[i]; break; }
    if (!rec) return { ok: false, reason: "找不到要替换的回复" };
    if (parsed.text || parsed.raw) {
      rec.text = parsed.text || "……";
      rec.raw = parsed.text || "";
    }
    if (thinking !== undefined) {
      if (thinking) rec.thinking = String(thinking);
      else delete rec.thinking;
    }
    var innerIdx = -1;
    for (var j = 0; j < s.log.length; j++) {
      if (s.log[j].kind === "inner" && s.log[j].replyTo === visibleSeq) { innerIdx = j; break; }
    }
    if (innerIdx >= 0) s.log.splice(innerIdx, 1);
    return { ok: true, record: rec, parsed: parsed };
  }

  // 本场开始之后发生的当面记录（界面上"这一场"的对话区；不算手机聊天）
  function sceneEntries(s) {
    return s.log.filter(function (r) {
      return r.seq > s.scene.startSeq && (r.chatId || "scene") === "scene";
    });
  }

  // "第2天晚·咖啡店" —— 每句记忆都带时间地点
  function at(r) {
    return "第" + r.day + "天" + Game.State.SLOT_LABEL[r.slot] + "·" + Game.State.placeName(r.place);
  }

  function line(r) {
    return at(r) + "：" + r.text;
  }

  function whoOf(r) {
    if (r.speaker === "player") return "玩家";
    if (r.speaker === "narrator" || r.speaker === "narrator.system") return "旁白";
    return Game.State.charName(r.speaker);
  }

  // 算"记忆"的记录类型：事件结果 / 摘要 / 说过的话 / 只有自己知道的内心
  function isMemoryKind(r) {
    return r.kind === "say" || r.kind === "narrator" || r.kind === "summary" || r.kind === "inner";
  }

  /* 拆成：本场记录（当前这一场、他说得到的全部记录，按时间） / 更早的（其余可记记录，按时间正序） */
  function splitFor(s, charId) {
    var heard = [], earlier = [];
    var startSeq = s.scene ? s.scene.startSeq : 0;
    s.log.forEach(function (r) {
      if (!r.witnesses || r.witnesses.indexOf(charId) < 0) return;
      if (!isMemoryKind(r)) return;
      var inScene = !r.fixed && (r.chatId || "scene") === "scene" && r.seq > startSeq;
      if (inScene) heard.push(r);
      else earlier.push(r);
    });
    return { heard: heard, earlier: earlier };
  }

  function blocksOf(s, charId) {
    var d = s.memoryDigest && s.memoryDigest[charId];
    return (d && Array.isArray(d.blocks)) ? d.blocks : [];
  }

  // 某个 chatId 现在的显示名（私聊：和谁）；scene 或找不到返回空
  function chatLabelOf(s, chatId) {
    if (!chatId || chatId === "scene") return "";
    var list = (s && s.chats) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id !== chatId) continue;
      var chat = list[i];
      return "私聊（和" + Game.State.charName((chat.members || [])[0]) + "）";
    }
    return "";
  }

  // 某个角色在某个私聊里看得到哪些消息（只算微信里发过的话）
  function chatRecent(s, charId, chatId, n) {
    var list = s.log.filter(function (r) {
      if (r.chatId !== chatId) return false;
      if (r.kind !== "say") return false;
      return !!(r.witnesses && r.witnesses.indexOf(charId) >= 0);
    });
    return n != null ? list.slice(-n) : list;
  }

  function isCovered(blocks, seq) {
    for (var i = 0; i < blocks.length; i++) {
      if (seq >= blocks[i].fromSeq && seq <= blocks[i].toSeq) return true;
    }
    return false;
  }

  /* 给某个角色裁出他的视角
   *   heard    本场当面听到的话（含私下），按时间正序
   *   digest   已经压缩好的长期记忆块
   *   memories 还没被压缩覆盖的长期原始记录（超过 RECENT_RAW 条时会触发压缩）
   *            —— 判定是"没有被任何一块覆盖"，删记录丢掉受影响的块之后，剩下的会自动重新压
   */
  function viewFor(s, charId) {
    var sp = splitFor(s, charId);
    var blocks = blocksOf(s, charId).slice().sort(function (a, b) {
      return (a.fromSeq || 0) - (b.fromSeq || 0);
    });
    var pending = sp.earlier.filter(function (r) { return !isCovered(blocks, r.seq); })
      .sort(function (a, b) { return a.seq - b.seq; });
    var heard = sp.heard.slice().sort(function (a, b) { return a.seq - b.seq; });
    return { heard: heard, digest: blocks, memories: pending };
  }

  function needsDigest(s, charId) {
    return viewFor(s, charId).memories.length > RECENT_RAW;
  }

  function clip(str, n) {
    str = String(str || "").replace(/\s+/g, " ").trim();
    return str.length > n ? str.slice(0, n) + "…" : str;
  }

  // 某条记录在长期记忆里的写法（发给模型 / 调试面板共用）
  // 每条带记录序号（#数字），同一时段内可以据此判断先后；微信私聊记录会标出来源
  function memoryLine(r) {
    var isChat = !!(r.chatId && r.chatId !== "scene");
    var t = isChat
      ? "第" + r.day + "天" + Game.State.SLOT_LABEL[r.slot] + "〔" + (r.chatLabel || "微信私聊") + "〕"
      : at(r);
    var tag = "（#" + r.seq + "）";
    if (r.kind === "say") {
      var priv = (r.witnesses || []).length === 1;
      return t + tag + (priv ? "（私下，旁边没有别人）" : "") + "｜" + whoOf(r) + "：" + r.text;
    }
    if (r.kind === "inner") return t + tag + "（内心，只有自己知道）｜" + whoOf(r) + "：" + r.text;
    if (r.kind === "summary") return t + tag + "（这一场的摘要）：" + r.text;
    return t + tag + "：" + r.text;
  }

  // 压缩摘要块在提示词里的一行：带覆盖范围和起止时间，按位置插入时间线
  function digestLine(b) {
    return "〔记录#" + b.fromSeq + "～#" + b.toSeq + "｜" + (b.fromAt || "") + " ～ " + (b.toAt || "") + " 的摘要〕" + b.text;
  }

  // 把摘要块和原文记录合并成一个严格按时间/序号排列的列表
  function mergeTimeline(blocks, records, currentChatId) {
    var items = [];
    (blocks || []).forEach(function (b) {
      items.push({ sortSeq: b.fromSeq || 0, tie: 0, text: digestLine(b) });
    });
    var seen = {};
    (records || []).forEach(function (r) {
      if (seen[r.seq]) return;
      seen[r.seq] = true;
      var cur = currentChatId && r.chatId === currentChatId;
      items.push({ sortSeq: r.seq || 0, tie: 1, text: (cur ? "〔当前私聊〕" : "") + memoryLine(r) });
    });
    items.sort(function (a, b) {
      if (a.sortSeq !== b.sortSeq) return a.sortSeq - b.sortSeq;
      return a.tie - b.tie;
    });
    return items.map(function (x) { return x.text; });
  }

  // 更早的记忆 + 本场记录（大世界用）；摘要块按覆盖范围插在对应位置
  function earlierTimeline(s, charId) {
    var v = viewFor(s, charId);
    return mergeTimeline(v.digest, v.memories, null);
  }

  function sceneTimeline(s, charId) {
    var v = viewFor(s, charId);
    return v.heard.map(function (r) { return memoryLine(r); });
  }

  // 微信私聊用：长期摘要 + 长期原文 + 本场知道的事 + 当前私聊最近 N 条，全部按时间合成一条时间线
  function phoneTimeline(s, charId, chatId, recentN) {
    var v = viewFor(s, charId);
    var recent = chatId ? chatRecent(s, charId, chatId, recentN) : [];
    var all = v.memories.concat(v.heard, recent);
    return mergeTimeline(v.digest, all, chatId);
  }

  // 模拟模式 / 模型失败时的兜底压缩：纯本地拼句子，不联网、不产生调用记录
  function localDigest(records) {
    var parts = records.map(function (r) {
      if (r.kind === "say") return whoOf(r) + "说「" + clip(r.text, 18) + "」";
      if (r.kind === "inner") return whoOf(r) + "心里想「" + clip(r.text, 18) + "」";
      if (r.kind === "summary") return clip(r.text, 30);
      return clip(r.text, 30);
    });
    return "更早的时候：" + parts.join("；") + "。";
  }

  function digestPrompt(char, charId, batch) {
    var lines = batch.map(memoryLine).join("\n");
    var from = at(batch[0]), to = at(batch[batch.length - 1]);
    return {
      kind: "memory",
      to: "__memory__",
      toName: "长期记忆压缩 · " + (char ? char.name : charId),
      audience: [charId],
      chatId: "scene",
      eventId: null,
      messages: [
        {
          role: "system",
          content: [
            "你在帮一个角色整理他早先的记忆。",
            "只保留：谁说过什么、发生过什么看得见的事；他自己当时写在「内心」里的想法可以概括保留，但不要写对别人的猜测或评价。",
            "用第三人称「他」指这个角色，不要写成第一人称。",
            "把下面这段记录压缩成三到五句、不超过 120 字的摘要。"
          ].join("\n")
        },
        {
          role: "user",
          content: "角色：" + (char ? char.name : charId) +
            "\n时间范围：" + from + " ～ " + to +
            "\n\n记录（按时间顺序，只有这个角色知道）：\n" + (lines || "（空）") +
            "\n\n请写这段记忆的摘要。"
        }
      ]
    };
  }

  async function compressBatch(s, charId, batch) {
    var char = Game.State.charById(charId);
    var text = "", local = false, error = "";
    if (s.settings && s.settings.mock) {
      text = localDigest(batch);
      local = true;
    } else {
      var res = await Game.Model.call(digestPrompt(char, charId, batch));
      if (res.ok) {
        text = res.text;
      } else {
        text = localDigest(batch);
        local = true;
        error = res.error || "";
      }
    }
    var store = s.memoryDigest = s.memoryDigest || {};
    var d = store[charId] = store[charId] || { blocks: [] };
    if (!Array.isArray(d.blocks)) d.blocks = [];
    var blk = {
      id: "m" + batch[0].seq + "-" + batch[batch.length - 1].seq,
      fromSeq: batch[0].seq,
      toSeq: batch[batch.length - 1].seq,
      fromAt: at(batch[0]),
      toAt: at(batch[batch.length - 1]),
      count: batch.length,
      day: s.day,
      slot: Game.State.SLOTS[s.slotIndex],
      text: text,
      local: local,
      error: error
    };
    d.blocks.push(blk);
    return blk;
  }

  /* 把超出 RECENT_RAW 的旧记录压成摘要；原始记录不动。
   * 在 Scheduler.say() 里、给角色拼请求之前调用（懒触发）。 */
  async function ensureDigest(s, charId) {
    var made = [];
    try {
      for (var round = 0; round < MAX_COMPRESS_ROUNDS; round++) {
        var pending = viewFor(s, charId).memories;
        var overflow = pending.length - RECENT_RAW;
        if (overflow <= 0) break;
        var take = Math.min(overflow, COMPRESS_BATCH);
        var batch = pending.slice(0, take);
        if (!batch.length) break;
        made.push(await compressBatch(s, charId, batch));
      }
    } catch (e) {
      console.warn("长期记忆压缩失败（原始记录还在，下次再试）：", e);
    }
    if (made.length) Game.State.save();
    return made;
  }

  // 统计：他能看到多少条 / 看不到多少条（调试面板用）
  function counts(s, charId) {
    var seen = 0, hidden = 0, hiddenSay = 0;
    s.log.forEach(function (r) {
      if (r.kind === "scene" || r.kind === "phone") return;
      if (!r.witnesses || !r.witnesses.length) return;
      if (r.witnesses.indexOf(charId) >= 0) seen += 1;
      else {
        hidden += 1;
        if (r.kind === "say") hiddenSay += 1;
      }
    });
    return { seen: seen, hidden: hidden, hiddenSay: hiddenSay };
  }

  // 某人本场听到的最近 n 句话
  function recentSay(s, charId, n) {
    var h = splitFor(s, charId).heard;
    return n != null ? h.slice(-n) : h;
  }

  /* ---- 手动编辑记忆（「角色」面板用） ---- */

  // 改一条流水账原文：所有在场知情者看到的内容都会跟着变
  function updateRecord(s, seq, text) {
    var t = String(text == null ? "" : text).trim();
    if (!t) return { ok: false, reason: "记忆内容不能为空" };
    for (var i = 0; i < s.log.length; i++) {
      if (s.log[i].seq === seq) {
        s.log[i].text = t;
        if ("raw" in s.log[i]) s.log[i].raw = t;
        return { ok: true };
      }
    }
    return { ok: false, reason: "找不到这条记忆" };
  }

  // 只从某个角色的记忆里移除（把该角色从 witnesses 里拿掉，别的知情角色不受影响）
  function removeFromChar(s, charId, seq) {
    for (var i = 0; i < s.log.length; i++) {
      var r = s.log[i];
      if (r.seq !== seq) continue;
      var idx = (r.witnesses || []).indexOf(charId);
      if (idx < 0) return { ok: false, reason: "这个角色本来就不记得这条" };
      r.witnesses.splice(idx, 1);
      return { ok: true };
    }
    return { ok: false, reason: "找不到这条记忆" };
  }

  // 给某个角色单独加一条记忆（只有他知道）
  function addMemory(s, charId, text) {
    var t = String(text == null ? "" : text).trim();
    if (!t) return { ok: false, reason: "记忆内容不能为空" };
    var rec = append(s, {
      kind: "narrator",
      text: t,
      witnesses: [charId],
      chatId: "scene",
      fixed: true
    });
    return { ok: true, record: rec };
  }

  // 改 / 删某个角色的压缩记忆块（删掉后原本被它覆盖的原文会重新回到长期原文，必要时再压缩）
  function updateBlock(s, charId, id, text) {
    var t = String(text == null ? "" : text).trim();
    if (!t) return { ok: false, reason: "摘要内容不能为空" };
    var d = s.memoryDigest && s.memoryDigest[charId];
    var blocks = (d && d.blocks) || [];
    for (var i = 0; i < blocks.length; i++) {
      if (String(blocks[i].id) === String(id)) { blocks[i].text = t; return { ok: true }; }
    }
    return { ok: false, reason: "找不到这条压缩摘要" };
  }

  function deleteBlock(s, charId, id) {
    var d = s.memoryDigest && s.memoryDigest[charId];
    var blocks = (d && d.blocks) || [];
    for (var i = 0; i < blocks.length; i++) {
      if (String(blocks[i].id) === String(id)) {
        blocks.splice(i, 1);
        return { ok: true };
      }
    }
    return { ok: false, reason: "找不到这条压缩摘要" };
  }

  api = {
    RECENT_RAW: RECENT_RAW,
    COMPRESS_BATCH: COMPRESS_BATCH,
    append: append,
    appendBatch: appendBatch,
    appendWorldReply: appendWorldReply,
    replaceWorldReply: replaceWorldReply,
    updateRecord: updateRecord,
    removeFromChar: removeFromChar,
    addMemory: addMemory,
    updateBlock: updateBlock,
    deleteBlock: deleteBlock,
    sceneEntries: sceneEntries,
    at: at,
    line: line,
    whoOf: whoOf,
    chatLabelOf: chatLabelOf,
    chatRecent: chatRecent,
    memoryLine: memoryLine,
    digestLine: digestLine,
    mergeTimeline: mergeTimeline,
    earlierTimeline: earlierTimeline,
    sceneTimeline: sceneTimeline,
    phoneTimeline: phoneTimeline,
    splitFor: splitFor,
    viewFor: viewFor,
    needsDigest: needsDigest,
    ensureDigest: ensureDigest,
    localDigest: localDigest,
    counts: counts,
    recentSay: recentSay
  };
  return api;
})();
