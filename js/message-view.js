/* 阶段 D：MessageView —— 统一聊天消息气泡渲染层（纯渲染 + 事件回调）
 *
 * 职责：
 *   - 读取 state.log 中的记录，渲染为聊天区 .msg 气泡；
 *   - 旧记录（无 segments）交给宿主传入的 legacyRender（沿用 ui.js fillDialog 原分支）；
 *   - 新记录（segments / kind:"card"）渲染 text / image / gif / video / choice / input / continue / legacy_end；
 *   - 调用 StoryCards 片段 helper（render*Segment / bindSegment / loadMediaSegments）渲染气泡内卡片片段；
 *   - 交互只转发给 StoryDirector.applyLegacyCardAction 或 StoryEngine.submitPerformanceInteraction，
 *     不在这里写剧情状态、不直接写 state.log；结果显示/刷新由 ctx.onActionResult 协调；
 *   - 媒体只加载当前有效节点的媒体气泡；历史卡片媒体收起为占位，避免旧 URL 长期占用。
 *
 * 版本：MESSAGE_VIEW_VERSION = 1
 */
window.Game = window.Game || {};

Game.MessageView = (function () {
  "use strict";

  var MESSAGE_VIEW_VERSION = 1;

  function esc(v) {
    if (Game.StoryCards && Game.StoryCards.escapeHtml) return Game.StoryCards.escapeHtml(v);
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function str(v) { return v == null ? "" : String(v); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function hasSegments(record) {
    return !!(record && Array.isArray(record.segments) && record.segments.length > 0);
  }
  function isCardRecord(record) {
    return !!(record && (record.kind === "card" || (isObj(record.cardRef) && record.cardRef.nodeId)));
  }
  function isNarrator(id) {
    if (Game.Narrator && typeof Game.Narrator.isNarrator === "function") return Game.Narrator.isNarrator(id);
    return id === "narrator" || id === "narrator.system" || /^narrator(\.|$)/.test(str(id));
  }
  function shortName(name) {
    var parts = String(name || "").split("·");
    return parts[parts.length - 1] || name || "?";
  }
  function avatarHTML(id, cls) {
    var name = "?", key = "world";
    if (id === "player") { name = "你"; key = "player"; }
    else if (id === "narrator" || isNarrator(id)) { name = "旁"; key = "narrator"; }
    else if (id) {
      var c = null;
      try { if (Game.State && Game.State.charById) c = Game.State.charById(id); } catch (e) { c = null; }
      name = c ? shortName(c.name).slice(0, 1) : String(id).slice(0, 1);
      key = id;
    }
    var av = "";
    try { if (Game.State && Game.State.charAvatar) av = Game.State.charAvatar(key); } catch (e2) { av = ""; }
    if (av) {
      return '<span class="avatar avatar-photo av-' + esc(key) + (cls ? " " + esc(cls) : "") + '">' +
        '<img src="' + esc(av) + '" alt="' + esc(name) + '"></span>';
    }
    return '<span class="avatar av-' + esc(key) + (cls ? " " + esc(cls) : "") + '">' + esc(name) + '</span>';
  }
  function timeMeta(r) {
    var day = r && r.day != null ? r.day : 1;
    var slot = r && r.slot ? r.slot : "";
    var slotLabel = (Game.State && Game.State.SLOT_LABEL && Game.State.SLOT_LABEL[slot]) || (slot === "morning" ? "早" : (slot === "noon" ? "午" : (slot === "evening" ? "晚" : "")));
    var place = r && r.place && Game.State && Game.State.placeName ? Game.State.placeName(r.place) : str(r && r.place);
    var clock = slot === "morning" ? "08:10" : (slot === "noon" ? "13:40" : (slot === "evening" ? "21:20" : ""));
    return "第" + day + "天" + slotLabel + (clock ? " " + clock : "") + (place ? " · " + place : "");
  }
  function textBodyHtml(text) {
    var raw = str(text);
    try {
      if (Game.Render && typeof Game.Render.render === "function") return Game.Render.render(raw, { mode: "world" });
    } catch (e) { /* 回退纯文本 */ }
    return esc(raw).replace(/\n/g, "<br>");
  }
  function defaultPresentation(record) {
    var kind = record && record.kind;
    if (kind === "card") return { variant: "story-card", themeId: "default" };
    if (isNarrator(record && record.speaker) || kind === "narrator") return { variant: "narrator", themeId: "default" };
    if (record && record.speaker === "player") return { variant: "player-dialogue", themeId: "default" };
    if (kind === "inner") return { variant: "inner", themeId: "default" };
    if (kind === "summary") return { variant: "summary", themeId: "default" };
    if (kind === "scene") return { variant: "event", themeId: "default" };
    if (kind === "phone") return { variant: "system", themeId: "default" };
    return { variant: "character-dialogue", themeId: "default" };
  }
  function envelopeInput(record, s) {
    var kind = record && record.kind;
    var speakerId = record.speaker || "";
    var type;
    if (kind === "card") type = "card";
    else if (kind === "narrator") type = "narration";
    else if (kind === "inner") type = "inner";
    else if (kind === "summary") type = "summary";
    else if (kind === "scene") type = "event";
    else if (kind === "phone") type = "system";
    else type = (speakerId === "player") ? "dialogue" : "dialogue";
    var pres = record.presentation && isObj(record.presentation) ? record.presentation : {};
    var dp = defaultPresentation(record);
    var presentation = Object.assign({}, dp, pres);
    if (kind === "card" && pres.variant) presentation.variant = pres.variant;
    return {
      id: record.messageId || ("w" + (record.seq != null ? record.seq : "")),
      type: type,
      messageType: type,
      speakerId: type === "narration" || type === "card" || type === "event" || type === "system" || type === "summary" ? "narrator.system" : speakerId,
      content: record.text || "",
      segments: record.segments,
      batchId: record.batchId || "",
      messageId: record.messageId || "",
      origin: record.origin || null,
      cardRef: record.cardRef || null,
      presentation: presentation
    };
  }
  function dataAttrs(record, s, extra) {
    var input = envelopeInput(record, s);
    var d = { id: input.id, messageType: input.type, speakerId: input.speakerId, variant: input.presentation.variant,
      themeId: input.presentation.themeId, resolvedThemeId: input.presentation.themeId,
      backgroundId: input.presentation.backgroundId || "scene", backgroundSource: input.presentation.backgroundSource || "scene",
      mediaDisplay: input.presentation.mediaDisplay || "" };
    try {
      if (Game.Presentation && Game.Presentation.messageData) d = Game.Presentation.messageData(input, { place: s && s.place });
    } catch (e) { /* 使用上面的简化值 */ }
    var parts = [
      'data-message-id="' + esc(d.id) + '"',
      'data-message-type="' + esc(d.messageType) + '"',
      'data-speaker-id="' + esc(d.speakerId) + '"',
      'data-presentation-variant="' + esc(d.variant) + '"',
      'data-theme-id="' + esc(d.themeId) + '"',
      'data-resolved-theme-id="' + esc(d.resolvedThemeId) + '"',
      'data-background-id="' + esc(d.backgroundId) + '"',
      'data-background-source="' + esc(d.backgroundSource) + '"',
      'data-media-display="' + esc(d.mediaDisplay) + '"'
    ];
    if (record.seq != null) parts.push('data-log-seq="' + esc(record.seq) + '"');
    if (record.batchId) parts.push('data-batch-id="' + esc(record.batchId) + '"');
    if (record.kind) parts.push('data-kind="' + esc(record.kind) + '"');
    if (isObj(record.origin)) {
      parts.push('data-origin-run-id="' + esc(record.origin.runId || "") + '"');
      parts.push('data-origin-pack-id="' + esc(record.origin.packId || "") + '"');
      parts.push('data-origin-node-id="' + esc(record.origin.nodeId || "") + '"');
      parts.push('data-origin-visit-seq="' + esc(record.origin.visitSeq != null ? record.origin.visitSeq : "") + '"');
    }
    if (isObj(record.cardRef)) {
      parts.push('data-card-type="' + esc(record.cardRef.cardType || "") + '"');
      parts.push('data-card-node-id="' + esc(record.cardRef.nodeId || "") + '"');
      parts.push('data-card-visit-seq="' + esc(record.cardRef.visitSeq != null ? record.cardRef.visitSeq : "") + '"');
    }
    if (extra) parts.push(extra);
    return parts.join(" ");
  }

  function activeRun(s) { return (s && s.story && isObj(s.story.active)) ? s.story.active : null; }
  function runNode(run, nodeId) {
    if (!run || !run.packSnapshot || !Array.isArray(run.packSnapshot.nodes)) return null;
    for (var i = 0; i < run.packSnapshot.nodes.length; i++) {
      if (run.packSnapshot.nodes[i] && run.packSnapshot.nodes[i].id === nodeId) return run.packSnapshot.nodes[i];
    }
    return null;
  }
  function originMatches(record, s) {
    var run = activeRun(s);
    var o = record && record.origin;
    if (!run || !isObj(o)) return null;
    if (str(o.runId) !== str(run.runId)) return null;
    if (o.packId && str(o.packId) !== str(run.packId)) return null;
    if (str(o.nodeId) !== str(run.nodeId)) return null;
    if (Number(o.visitSeq) !== Number(run.visitSeq)) return null;
    return run;
  }
  function isLegacyNode(node) { return !!(node && node.type && node.type !== "performance"); }
  function legacyCardContext(record, s) {
    var run = originMatches(record, s);
    var cardType = record && record.cardRef ? record.cardRef.cardType : "";
    var node = run ? runNode(run, run.nodeId) : null;
    var matches = !!(run && isLegacyNode(node) && isCardRecord(record));
    var interactive = !!(matches && run.status === "running" && cardType !== "end");
    return { matches: matches, interactive: interactive, run: run, node: node, cardType: cardType };
  }
  function isPerformanceOrigin(record, s) {
    var run = originMatches(record, s);
    if (!run) return null;
    var node = runNode(run, run.nodeId);
    if (!node || node.type !== "performance") return null;
    return run;
  }
  function findInteractionForSegment(record, seg, s) {
    var run = activeRun(s);
    var o = record && record.origin;
    if (!run || !isObj(o)) return null;
    var node = runNode(run, o.nodeId);
    if (!node || node.type !== "performance") return null;
    var list = arr(node.interactions);
    for (var i = 0; i < list.length; i++) {
      if (isObj(list[i]) && list[i].id === seg.interactionId) return { run: run, node: node, def: list[i] };
    }
    return null;
  }
  function performanceSegmentActive(record, seg, s) {
    var run = isPerformanceOrigin(record, s);
    if (!run || run.status !== "running") return false;
    var perf = isObj(run.performance) ? run.performance : null;
    var pi = perf && isObj(perf.pendingInteraction) ? perf.pendingInteraction : null;
    if (!pi || pi.resolved === true) return false;
    if (str(pi.interactionId) !== str(seg.interactionId)) return false;
    if (record.batchId && pi.batchId && str(record.batchId) !== str(pi.batchId)) return false;
    return true;
  }
  function mediaSegmentActive(record, s) {
    if (isCardRecord(record)) return legacyCardContext(record, s).interactive;
    var run = isPerformanceOrigin(record, s);
    if (!run || run.status !== "running") return false;
    if (record.batchId && run.lastPerformanceBatchId && str(record.batchId) !== str(run.lastPerformanceBatchId)) return false;
    return true;
  }

  function interactionCard(seg, def, record) {
    if (seg.type === "choice") {
      return {
        cardType: "choice",
        content: {
          title: seg.title || (def && (def.title || def.prompt)) || "请选择",
          description: seg.description || (def && def.description) || "",
          options: arr(def && def.options).map(function (o) { return { id: o.id, title: o.title || o.label || o.id, description: o.description || "" }; }),
          emptyMessage: ""
        },
        presentation: record.presentation || {}
      };
    }
    var fields = arr(def && def.fields);
    if (!fields.length && def && isObj(def.field)) fields = [def.field];
    return {
      cardType: "input",
      content: {
        title: seg.title || (def && (def.title || def.prompt)) || "请输入",
        description: seg.description || (def && def.description) || "",
        submitLabel: seg.submitLabel || (def && def.submitLabel) || "确认",
        fields: fields
      },
      presentation: record.presentation || {}
    };
  }

  function renderSegment(record, seg, idx, ctx, s) {
    var type = seg && seg.type;
    var segCtx = { record: record, playerName: ctx.playerName || "", guard: record.origin || null };
    if (type === "text") {
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="text">' +
        '<div class="body story-seg-text">' + textBodyHtml(seg.content) + '</div></div>';
    }
    if (type === "image" || type === "gif" || type === "video") {
      var mediaActive = mediaSegmentActive(record, s);
      var readOnlyMedia = !isCardRecord(record) ? false : !legacyCardContext(record, s).interactive;
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="' + esc(type) + '">' +
        Game.StoryCards.renderMediaSegment(seg, {
          record: record, readOnly: readOnlyMedia, mediaInactive: !mediaActive,
          playerName: ctx.playerName || "", noActions: true
        }) + '</div>';
    }
    if (type === "continue") {
      var legacyCtx = legacyCardContext(record, s);
      var disabled = !legacyCtx.interactive;
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="continue">' +
        '<div class="story-actions"><button type="button" class="primary story-btn" data-story-action="continue"' +
        (disabled ? ' disabled aria-disabled="true"' : '') + '>' + esc(seg.label || "继续") + '</button></div></div>';
    }
    if (type === "legacy_end") {
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="legacy_end">' +
        Game.StoryCards.renderEndSegment(seg, { record: record, readOnly: true, allowClose: false }) + '</div>';
    }
    if (type === "legacy_choice" || type === "legacy_input") {
      var cardCtx = legacyCardContext(record, s);
      var ro = !cardCtx.interactive;
      var rr;
      if (type === "legacy_choice") rr = Game.StoryCards.renderChoiceSegment(seg, { record: record, readOnly: ro });
      else rr = Game.StoryCards.renderInputSegment(seg, { record: record, readOnly: ro });
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="' + esc(type) + '">' + rr + '</div>';
    }
    if (type === "choice" || type === "input") {
      if (isCardRecord(record)) {
        // 兼容使用标准 choice/input 类型保存的旧卡片快照
        var lc = legacyCardContext(record, s);
        var ltype = type === "choice" ? "legacy_choice" : "legacy_input";
        var lcCard = type === "choice"
          ? Game.StoryCards.renderChoiceSegment(seg, { record: record, readOnly: !lc.interactive })
          : Game.StoryCards.renderInputSegment(seg, { record: record, readOnly: !lc.interactive });
        return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="' + esc(ltype) + '">' + lcCard + '</div>';
      }
      var found = findInteractionForSegment(record, seg, s);
      var def = found ? found.def : null;
      var active = performanceSegmentActive(record, seg, s);
      var pseudo = interactionCard(seg, def, record);
      var html = type === "choice"
        ? Game.StoryCards.renderChoiceSegment(pseudo, { record: record, readOnly: !active, playerName: ctx.playerName || "" })
        : Game.StoryCards.renderInputSegment(pseudo, { record: record, readOnly: !active, playerName: ctx.playerName || "" });
      return '<div class="story-seg-slot" data-seg-index="' + idx + '" data-seg-kind="' + esc(type) +
        '" data-interaction-active="' + (active ? "true" : "false") + '">' + html + '</div>';
    }
    return "";
  }

  function renderNewMessage(record, ctx, s) {
    var kind = record.kind || (isCardRecord(record) ? "card" : (isNarrator(record.speaker) ? "narrator" : "say"));
    var segs = arr(record.segments);
    var extraAttrs = [];
    if (kind === "card") {
      var lc = legacyCardContext(record, s);
      extraAttrs.push('data-card-active="' + (lc.matches ? "true" : "false") + '"');
      extraAttrs.push('data-card-readonly="' + (lc.interactive ? "false" : "true") + '"');
      for (var mi = 0; mi < segs.length; mi++) {
        var ms = segs[mi];
        if (ms && (ms.type === "image" || ms.type === "gif" || ms.type === "video")) {
          extraAttrs.push('data-asset-id="' + esc(ms.assetId || "") + '"');
          extraAttrs.push('data-media-type="' + esc(ms.type) + '"');
          extraAttrs.push('data-display="' + esc(ms.display || "contain") + '"');
          break;
        }
      }
    }
    if (isObj(record.origin)) {
      var perfActive = !!isPerformanceOrigin(record, s);
      extraAttrs.push('data-performance-active="' + (perfActive ? "true" : "false") + '"');
    }
    var attrs = dataAttrs(record, s, extraAttrs.join(" "));
    var segHtml = segs.map(function (seg, i) { return renderSegment(record, seg, i, ctx, s); }).join("");

    if (kind === "card") {
      var packName = "";
      var run = activeRun(s);
      if (run && record.origin && str(record.origin.runId) === str(run.runId)) packName = run.packName || run.packId || "";
      var cardMeta = '<div class="msg-meta"><span class="who">' + esc(packName ? "剧情 · " + packName : "剧情") + '</span>' +
        '<span class="m-time">' + esc(timeMeta(record)) + '</span></div>';
      return '<div class="msg card" ' + attrs + '><div class="msg-main">' + cardMeta +
        '<div class="card-segments">' + segHtml + '</div>' +
        '<div class="story-error hidden" data-story-error data-card-error role="alert"></div></div></div>';
    }
    if (kind === "summary") {
      return '<div class="msg summary" ' + attrs + '><div class="who">旧版摘要</div><div class="body">' + segHtml + '</div></div>';
    }
    if (kind === "inner") {
      return '<div class="msg inner" ' + attrs + '>' + avatarHTML(record.speaker, "msg-av") +
        '<div class="msg-main"><div class="msg-meta"><span class="who">内心 · ' + esc(Game.State && Game.State.charName ? Game.State.charName(record.speaker) : record.speaker) + '</span>' +
        '<span class="privtag">只有自己知道</span><span class="m-time">' + esc(timeMeta(record)) + '</span></div>' + segHtml +
        '<div class="story-error hidden" data-story-error role="alert"></div></div></div>';
    }
    if (kind === "scene" || kind === "phone") {
      var cls = kind === "phone" ? "msg sys" : "msg event";
      return '<div class="' + cls + '" ' + attrs + '><div class="body">' + segHtml + '</div></div>';
    }
    if (isNarrator(record.speaker) || kind === "narrator") {
      return '<div class="msg narrator" ' + attrs + '><div class="body">§ ' + segHtml + '</div></div>';
    }
    if (record.speaker === "player") {
      return '<div class="msg player" ' + attrs + '><div class="msg-main"><div class="msg-meta">' +
        '<span class="m-time">' + esc(timeMeta(record)) + '</span></div>' + segHtml +
        '<div class="story-error hidden" data-story-error role="alert"></div></div>' + avatarHTML("player", "msg-av") + '</div>';
    }
    var who = "";
    try { who = (Game.State && Game.State.charName) ? Game.State.charName(record.speaker) : record.speaker; } catch (e) { who = record.speaker; }
    return '<div class="msg char" ' + attrs + '>' + avatarHTML(record.speaker, "msg-av") +
      '<div class="msg-main"><div class="msg-meta"><span class="who">' + esc(who || record.speaker) + '</span>' +
      '<span class="m-time">' + esc(timeMeta(record)) + '</span></div>' + segHtml +
      '<div class="story-error hidden" data-story-error role="alert"></div></div></div>';
  }

  function renderLegacyFallback(record, ctx, s) {
    var text = esc(record.text || "");
    var kind = record.kind || "narrator";
    if (kind === "say") {
      var isPlayer = record.speaker === "player";
      var who = isPlayer ? "你" : ((Game.State && Game.State.charName) ? Game.State.charName(record.speaker) : record.speaker);
      return '<div class="msg ' + (isPlayer ? "player" : "char") + '" ' + dataAttrs(record, s) + '>' +
        (isPlayer ? "" : avatarHTML(record.speaker, "msg-av")) +
        '<div class="msg-main"><div class="msg-meta"><span class="who">' + esc(who) + '</span>' +
        '<span class="m-time">' + esc(timeMeta(record)) + '</span></div><div class="body">' + text + '</div></div>' +
        (isPlayer ? avatarHTML("player", "msg-av") : "") + '</div>';
    }
    if (kind === "narrator") return '<div class="msg narrator" ' + dataAttrs(record, s) + '><div class="body">§ ' + text + '</div></div>';
    return '<div class="msg event" ' + dataAttrs(record, s) + '><div class="body">' + text + '</div></div>';
  }

  /* 渲染一条日志记录为 HTML 字符串。
   * ctx: { s?, playerName?, legacyRender?(record), onActionResult?(result, info) } */
  function renderMessage(record, ctx) {
    ctx = ctx || {};
    if (!record || typeof record !== "object") return "";
    var hasSeg = hasSegments(record);
    var card = isCardRecord(record);
    if (!hasSeg && !card) {
      if (typeof ctx.legacyRender === "function") return ctx.legacyRender(record);
      return renderLegacyFallback(record, ctx, ctx.s || (Game.State && Game.State.get ? Game.State.get() : null));
    }
    var s = ctx.s || (Game.State && Game.State.get ? Game.State.get() : null);
    return renderNewMessage(record, ctx, s);
  }

  function defaultOnResult(res, info) {
    if (!res) return res;
    if (res.ok === false && Game.UI && Game.UI.toast) {
      try { Game.UI.toast(res.message || "操作没有成功"); } catch (e) { /* 忽略 */ }
    } else if (res.ok === true && Game.UI && Game.UI.refreshAll) {
      try { Game.UI.refreshAll(); } catch (e2) { /* 忽略 */ }
    }
    return res;
  }

  function showCardError(rootEl, message) {
    if (!rootEl) return;
    var box = rootEl.querySelector ? rootEl.querySelector("[data-card-error]") : null;
    if (!box) box = rootEl.querySelector ? rootEl.querySelector("[data-story-error]") : null;
    if (!box) return;
    box.textContent = String(message || "操作没有成功");
    box.classList.remove("hidden");
  }

  function bindMessage(rootEl, record, ctx) {
    if (!rootEl || !record || !ctx) return;
    var s = ctx.s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s) return;
    var segs = arr(record.segments);
    var hasSeg = hasSegments(record);
    if (!hasSeg) return;
    var slots = rootEl.querySelectorAll("[data-seg-index]");
    Array.prototype.forEach.call(slots, function (slot) {
      var idx = Number(slot.getAttribute("data-seg-index"));
      var seg = segs[idx];
      if (!seg) return;
      var type = seg.type;
      var legacy = isCardRecord(record);
      var guard = record.origin ? {
        runId: record.origin.runId, packId: record.origin.packId,
        nodeId: record.origin.nodeId, visitSeq: record.origin.visitSeq
      } : null;
      if (type === "continue") {
        var btn = slot.querySelector('[data-story-action="continue"]');
        if (!btn || btn.disabled) return;
        var busy = false;
        btn.addEventListener("click", function (ev) {
          ev.preventDefault();
          if (busy || btn.disabled) return;
          busy = true; btn.disabled = true;
          var r;
          try {
            r = (Game.StoryDirector && Game.StoryDirector.applyLegacyCardAction)
              ? Game.StoryDirector.applyLegacyCardAction(s, record, { kind: "continue" })
              : { ok: false, code: "DIRECTOR_MISSING", message: "StoryDirector 不可用" };
          } catch (e) { r = { ok: false, code: "ERROR", message: (e && e.message) || String(e) }; }
          var handled = (ctx.onActionResult || defaultOnResult)(r, { record: record, segment: seg, root: slot, element: rootEl });
          if (handled && typeof handled.then === "function") {
            handled.then(function (rr) {
              if (rr && rr.ok === false) { busy = false; btn.disabled = false; showCardError(rootEl, rr.message || "操作没有成功"); }
            }, function (e2) {
              busy = false; btn.disabled = false; showCardError(rootEl, (e2 && e2.message) || "操作发生错误");
            });
          } else if (r && r.ok === false) {
            busy = false; btn.disabled = false; showCardError(rootEl, r.message || "操作没有成功");
          }
        });
        return;
      }
      if (type !== "legacy_choice" && type !== "legacy_input" && type !== "choice" && type !== "input") return;
      var readOnly = false;
      var interactionId = seg.interactionId || (isObj(record.cardRef) ? record.cardRef.nodeId : "");
      if (legacy) {
        var lc = legacyCardContext(record, s);
        readOnly = !lc.interactive;
      } else {
        readOnly = !performanceSegmentActive(record, seg, s);
      }
      var callHandlers = {
        readOnly: readOnly,
        guard: guard,
        onChoose: function (optionId) {
          var rr;
          try {
            if (legacy) {
              rr = Game.StoryDirector.applyLegacyCardAction(s, record, { kind: "choose", optionId: optionId });
            } else {
              rr = Game.StoryEngine.submitPerformanceInteraction(s, {
                interactionId: interactionId, optionId: optionId, batchId: record.batchId || ""
              }, guard);
            }
          } catch (e) { rr = { ok: false, code: "ERROR", message: (e && e.message) || String(e) }; }
          return (ctx.onActionResult || defaultOnResult)(rr, { record: record, segment: seg, root: slot, element: rootEl, action: "choose", optionId: optionId });
        },
        onSubmitInput: function (values) {
          var rr;
          try {
            if (legacy) {
              rr = Game.StoryDirector.applyLegacyCardAction(s, record, { kind: "submit", values: values });
            } else {
              rr = Game.StoryEngine.submitPerformanceInteraction(s, {
                interactionId: interactionId, values: values, batchId: record.batchId || ""
              }, guard);
            }
          } catch (e) { rr = { ok: false, code: "ERROR", message: (e && e.message) || String(e) }; }
          return (ctx.onActionResult || defaultOnResult)(rr, { record: record, segment: seg, root: slot, element: rootEl, action: "submit", values: values });
        }
      };
      if (type === "legacy_choice") {
        Game.StoryCards.bindSegment(slot, seg, record, callHandlers);
      } else if (type === "legacy_input") {
        Game.StoryCards.bindSegment(slot, seg, record, callHandlers);
      } else if (type === "choice") {
        var foundC = findInteractionForSegment(record, seg, s);
        var pseudoC = interactionCard(seg, foundC ? foundC.def : null, record);
        Game.StoryCards.bindSegment(slot, pseudoC, record, callHandlers);
      } else if (type === "input") {
        var foundI = findInteractionForSegment(record, seg, s);
        var pseudoI = interactionCard(seg, foundI ? foundI.def : null, record);
        Game.StoryCards.bindSegment(slot, pseudoI, record, callHandlers);
      }
    });
  }

  function bindMessages(root, s, ctx) {
    if (!root || !s || !root.querySelectorAll) return;
    var bySeq = {};
    arr(s.log).forEach(function (r) { if (r && r.seq != null) bySeq[String(r.seq)] = r; });
    var els = root.querySelectorAll(".msg[data-log-seq]");
    Array.prototype.forEach.call(els, function (el) {
      var seq = el.getAttribute("data-log-seq");
      var rec = seq != null ? bySeq[String(seq)] : null;
      if (!rec) return;
      bindMessage(el, rec, Object.assign({}, ctx || {}, { s: s }));
    });
  }

  function defaultMediaAccess() {
    return {
      url: function (assetId) {
        if (!Game.MediaStore || !Game.MediaStore.getURL) return Promise.resolve({ ok: false, code: "NO_STORE", message: "媒体资源库不可用" });
        return Game.MediaStore.getURL(assetId);
      },
      release: function (url) {
        if (Game.MediaStore && Game.MediaStore.releaseUrl) Game.MediaStore.releaseUrl(url);
      }
    };
  }

  function loadMedia(root, s, ctx) {
    if (!root) return Promise.resolve([]);
    var mediaAccess = ctx && ctx.mediaAccess ? ctx.mediaAccess : defaultMediaAccess();
    return Game.StoryCards.loadMediaSegments(root, null, mediaAccess);
  }

  return {
    MESSAGE_VIEW_VERSION: MESSAGE_VIEW_VERSION,
    renderMessage: renderMessage,
    bindMessage: bindMessage,
    bindMessages: bindMessages,
    loadMedia: loadMedia,
    defaultMediaAccess: defaultMediaAccess,
    isLegacyCardInteractive: function (record, s) { return legacyCardContext(record, s).interactive; }
  };
})();
