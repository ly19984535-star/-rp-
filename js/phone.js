/* 微信私聊 —— 每个角色各自的一个手机微信窗口（阶段三）
 *
 * 本质（和"大世界"公共频道完全不同）：
 *   - 大世界：当前地点、当前时段的完整 RP（旁白、动作、台词都在一起）
 *   - 这里：每个角色各自有一个手机微信，一对一，只发"短消息"——只有台词，不写动作和旁白
 *   - 随时能发，不消耗时段、不改数值、不碰当前场景；但每句话都记进全局流水账（带 chatId 和 witnesses）
 *   - 他在私聊里说过/听到的话，他自己记得（witnesses 里有他）——所以之后在大世界游玩时，他的请求里也带着这些记忆
 *   - 不做自建群聊；多人才有声音的地方只有大世界的"当前在场者"
 *   - 删聊天：默认只删窗口（记忆保留）；withMemory=true 连记忆一起删：
 *       删掉这个聊天的全部流水账 → 丢掉受影响的记忆压缩块（剩下的原文下次自动重压）
 *       → 内容里含被删消息的调用记录也清掉
 */
window.Game = window.Game || {};

Game.Phone = (function () {
  "use strict";

  var PHONE_RECENT = 12;   // 请求里放当前私聊最近几条

  /* ---------- 窗口本身 ---------- */

  function chatById(s, id) {
    var list = s.chats || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function charOf(chat) {
    return (chat && chat.members && chat.members[0]) || null;
  }

  function chatLabel(s, chat) {
    if (!chat) return "";
    return "私聊（和" + Game.State.charName(charOf(chat)) + "）";
  }

  function privateChatFor(s, charId) {
    var list = s.chats || [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.type !== "private") continue;
      if (c.members && c.members.length === 1 && c.members[0] === charId) return c;
    }
    return null;
  }

  // 拿这个角色的私聊；还没有就建一个（点开频道 / 第一次发消息时用）
  function ensurePrivateChat(s, charId) {
    var ex = privateChatFor(s, charId);
    if (ex) return ex;
    if (!Array.isArray(s.chats)) s.chats = [];
    s.chatSeq = (s.chatSeq || 0) + 1;
    var chat = {
      id: "c" + s.chatSeq,
      type: "private",
      name: "",
      members: [charId],
      createdAt: { day: s.day, slotIndex: s.slotIndex },
      readSeq: s.seq || 0
    };
    s.chats.push(chat);
    return chat;
  }

  function createPrivate(s, charId) {
    if (!Game.State.charById(charId)) return { ok: false, reason: "没有这个角色" };
    var ex = privateChatFor(s, charId);
    if (ex) return { ok: true, existed: true, chat: ex };
    var chat = ensurePrivateChat(s, charId);
    Game.State.save();
    return { ok: true, existed: false, chat: chat };
  }

  /* ---------- 侧栏频道：大世界 + 每个角色一个微信私聊 ---------- */

  // 给界面用：每个角色一条频道（还没聊过的 chat 为 null，未读 0）
  function channels(s) {
    return Game.State.allChars().map(function (c) {
      var chat = privateChatFor(s, c.id);
      return {
        char: c,
        chat: chat,
        unread: chat ? unreadOf(s, chat) : 0,
        last: chat ? lastMessage(s, chat) : null
      };
    });
  }

  /* ---------- 未读 / 消息列表 ---------- */

  function unreadOf(s, chat) {
    if (!chat) return 0;
    var last = chat.readSeq || 0;
    var n = 0;
    (s.log || []).forEach(function (r) {
      if (r.chatId !== chat.id) return;
      if (r.seq <= last) return;
      if (r.kind === "say" && r.speaker !== "player") n += 1;
    });
    return n;
  }

  function unreadTotal(s) {
    var n = 0;
    (s.chats || []).forEach(function (c) { n += unreadOf(s, c); });
    return n;
  }

  function markRead(s, chatId) {
    var chat = chatById(s, chatId);
    if (!chat) return;
    if ((chat.readSeq || 0) < s.seq) {
      chat.readSeq = s.seq;
      Game.State.save();
    }
  }

  function chatMessages(s, chatId) {
    return (s.log || []).filter(function (r) {
      if (r.chatId !== chatId) return false;
      return r.kind === "say";
    });
  }

  function lastMessage(s, chat) {
    if (!chat) return null;
    var msgs = chatMessages(s, chat.id);
    return msgs.length ? msgs[msgs.length - 1] : null;
  }

  /* ---------- 发一条微信消息 ---------- */

  async function chatSay(s, chatId, text, onProgress) {
    text = String(text == null ? "" : text).trim();
    if (!text) return { ok: false, reason: "先写点什么" };
    var chat = chatById(s, chatId);
    if (!chat) return { ok: false, reason: "找不到这个微信聊天（可能已经被删了）" };
    var charId = charOf(chat);
    var char = Game.State.charById(charId);
    if (!char) return { ok: false, reason: "这个聊天里没有能回话的人" };

    var label = chatLabel(s, chat);
    var pRec = Game.Memory.append(s, {
      kind: "say",
      speaker: "player",
      text: text,
      witnesses: [charId],
      chatId: chat.id,
      chatLabel: label
    });
    // 自己在这个聊天里发的消息当然算已读
    chat.readSeq = s.seq;
    // 玩家消息一落账就立刻存盘并通知界面刷新，不等模型返回
    Game.State.save();
    if (onProgress) onProgress({ type: "player", char: char, record: pRec });

    // 微信私聊：对方至少回一条（只有台词）；模型可以分行连发多条，最多 3 条
    // 超过 12 条先按这个角色压成摘要（和当面说话共用同一套长期记忆）
    await Game.Memory.ensureDigest(s, charId);
    var req = Game.Model.buildPhoneRequest(s, char, chat, text);
    if (onProgress) onProgress({ type: "start", char: char });
    var res = await Game.Model.call(req, {
      onDelta: function (d) { if (onProgress) onProgress({ type: "delta", char: char, delta: d }); }
    });
    if (!res.ok) {
      Game.State.save();
      return { ok: false, error: res.error, errorCode: res.code || null, req: req, spoke: 0, turns: [], msgSeq: pRec.seq };
    }
    var texts = Game.Model.parsePhoneReply(res.text);
    if (!texts.length) texts = [String(res.text || "").trim() || "……"];
    var thinking = (res.entry && res.entry.response) ? res.entry.response.reasoning : "";
    var recs = [], turns = [];
    texts.forEach(function (msgText, idx) {
      var rec = Game.Memory.append(s, {
        kind: "say",
        speaker: charId,
        text: msgText,
        thinking: idx === 0 ? thinking : undefined,
        witnesses: [charId],
        chatId: chat.id,
        chatLabel: label
      });
      recs.push(rec);
      turns.push({ req: req, seq: rec.seq, speaker: charId });
      if (onProgress) onProgress({ type: "char", char: char, record: rec });
    });
    chat.readSeq = s.seq;

    Game.State.save();
    return {
      ok: true, spoke: recs.length,
      turns: turns,
      msgSeq: pRec.seq,
      speakers: [char.name]
    };
  }

  /* ---------- 删聊天 ---------- */

  function deleteChat(s, chatId, opts) {
    opts = opts || {};
    var chat = chatById(s, chatId);
    if (!chat) return { ok: false, reason: "找不到这个聊天" };

    var removed = [];
    if (opts.withMemory) {
      removed = (s.log || []).filter(function (r) { return r.chatId === chatId; });
    }

    s.chats = (s.chats || []).filter(function (c) { return c.id !== chatId; });

    if (opts.withMemory) {
      var removedSeqs = {};
      var probes = [];
      removed.forEach(function (r) {
        removedSeqs[r.seq] = true;
        var t = String(r.text || "").trim();
        if (t.length >= 4) {
          probes.push(t);
          if (t.length > 12) probes.push(t.slice(0, 12));
        }
      });

      // 1) 删掉这个聊天的全部流水账
      s.log = (s.log || []).filter(function (r) { return r.chatId !== chatId; });

      // 2) 丢掉覆盖到被删记录的压缩块（其余原文下次会自动重新压）
      Object.keys(s.memoryDigest || {}).forEach(function (cid) {
        var d = s.memoryDigest[cid];
        if (!d || !Array.isArray(d.blocks)) return;
        d.blocks = d.blocks.filter(function (b) {
          for (var k in removedSeqs) {
            var n = Number(k);
            if (n >= b.fromSeq && n <= b.toSeq) return false;
          }
          return true;
        });
      });

      // 3) 相关调用记录也清掉（chatId 相同，或请求/回复里出现了被删消息）
      s.calls = (s.calls || []).filter(function (c) {
        if (c.chatId === chatId) return false;
        var txt = "";
        try {
          txt = Game.Model.payloadText(c) + "\n" + ((c.response && c.response.text) || "");
        } catch (e) { txt = ""; }
        for (var i = 0; i < probes.length; i++) {
          if (txt.indexOf(probes[i]) >= 0) return false;
        }
        return true;
      });
    }

    Game.State.save();
    return { ok: true, withMemory: !!opts.withMemory, removedMessages: removed.length };
  }

  return {
    PHONE_RECENT: PHONE_RECENT,
    chatById: chatById,
    charOf: charOf,
    chatLabel: chatLabel,
    privateChatFor: privateChatFor,
    ensurePrivateChat: ensurePrivateChat,
    createPrivate: createPrivate,
    channels: channels,
    unreadOf: unreadOf,
    unreadTotal: unreadTotal,
    markRead: markRead,
    chatMessages: chatMessages,
    lastMessage: lastMessage,
    chatSay: chatSay,
    deleteChat: deleteChat
  };
})();
