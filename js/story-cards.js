/* 剧情卡片渲染器 —— 只负责把结构化卡片描述变成可交互界面 / 接收玩家操作
 *
 * 边界：
 *   - 不决定剧情走向：文本卡点“继续”只是调用 onContinue；选择卡只把 optionId 交给 onChoose；
 *     输入卡只把 fieldId -> value 交给 onSubmitInput；跳转与状态修改都由 StoryEngine 完成。
 *   - 不写剧情逻辑、不读取剧情变量；只读 card.content / card.presentation。
 *   - 所有用户文本都先做 HTML 转义；不用 innerHTML 插入未转义内容。
 *   - 媒体 URL 由外部 mediaAccess { url(assetId), release(url) } 提供并登记，切换卡片时释放。
 *
 * 支持的卡片类型：text / input / choice / image / gif / video / end
 * 版本：STORY_CARDS_VERSION = 1
 */
window.Game = window.Game || {};

Game.StoryCards = (function () {
  "use strict";

  var STORY_CARDS_VERSION = 1;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function attr(v) { return esc(v); }
  function safeClass(v) { return String(v == null ? "" : v).replace(/[^A-Za-z0-9_-]/g, ""); }
  function defaultVariant(card) {
    switch (card && card.cardType) {
      case "text": return "story-text";
      case "input": return "story-input";
      case "choice": return "story-choice";
      case "image": return "story-image";
      case "gif": return "story-gif";
      case "video": return "story-video";
      case "end": return "story-end";
      default: return "default";
    }
  }
  function presentationOf(card) {
    var p = (card && card.presentation) || {};
    return {
      variant: p.variant || defaultVariant(card),
      themeId: p.themeId || "default",
      resolvedThemeId: p.resolvedThemeId || "default",
      backgroundId: p.backgroundId || "scene",
      backgroundSource: p.backgroundSource || "scene",
      mediaDisplay: p.mediaDisplay || (card && card.content && card.content.display) || "contain",
      styleClass: p.styleClass || ""
    };
  }

  function dataAttrs(card, extra) {
    var p = presentationOf(card);
    var c = card.content || {};
    var parts = [
      'data-card-id="' + attr(card.id) + '"',
      'data-node-id="' + attr(card.nodeId || card.id) + '"',
      'data-card-type="' + attr(card.cardType) + '"',
      'data-node-type="' + attr(card.nodeType) + '"',
      'data-run-id="' + attr(card.runId) + '"',
      'data-visit-seq="' + attr(card.visitSeq) + '"',
      'data-presentation-variant="' + attr(p.variant) + '"',
      'data-theme-id="' + attr(p.themeId) + '"',
      'data-resolved-theme-id="' + attr(p.resolvedThemeId) + '"',
      'data-background-id="' + attr(p.backgroundId) + '"',
      'data-background-source="' + attr(p.backgroundSource) + '"'
    ];
    if (card.cardType === "text" || card.cardType === "end") {
      parts.push('data-message-type="' + (c.textType === "dialogue" ? "dialogue" : "narration") + '"');
      parts.push('data-speaker-id="' + attr(c.speakerId || (card.cardType === "end" ? "narrator" : "narrator")) + '"');
    } else if (card.cardType === "image" || card.cardType === "gif" || card.cardType === "video") {
      parts.push('data-message-type="media"');
      parts.push('data-media-type="' + attr(c.mediaType || card.cardType) + '"');
      parts.push('data-asset-id="' + attr(c.assetId || "") + '"');
      parts.push('data-display="' + attr(c.display || "contain") + '"');
    } else {
      parts.push('data-message-type="story"');
    }
    if (extra) parts.push(extra);
    return parts.join(" ");
  }

  function speakerLabel(speakerId, card, opts) {
    var id = String(speakerId || "");
    if (!id || id === "narrator") return "旁白";
    if (id === "player") return (opts && opts.playerName) || "你";
    if (opts && opts.speakerName) return opts.speakerName;
    try {
      if (Game.State && Game.State.charById) {
        var ch = Game.State.charById(id);
        if (ch && ch.name) return ch.name;
      }
    } catch (e) { /* 忽略 */ }
    return id;
  }

  function textTypeLabel(t) {
    if (t === "background") return "剧情背景";
    if (t === "dialogue") return "角色台词";
    if (t === "environment") return "环境描写";
    if (t === "hint") return "剧情提示";
    return "旁白";
  }

  function renderTextCard(card, opts) {
    var c = card.content || {};
    var p = presentationOf(card);
    var textType = c.textType || "narration";
    var classes = "story-card story-card-text variant-" + safeClass(p.variant) + " text-" + safeClass(textType) +
      (p.styleClass ? " " + safeClass(p.styleClass) : "");
    var speaker = speakerLabel(c.speakerId, card, opts);
    var meta = textType === "dialogue"
      ? '<div class="story-speaker" data-speaker-id="' + attr(c.speakerId || "") + '">' + esc(speaker) + '</div>'
      : '<div class="story-kicker">' + esc(textTypeLabel(textType)) + '</div>';
    return '<div class="' + classes + '" ' + dataAttrs(card) + '>' +
      meta +
      (c.title ? '<h3 class="story-card-title">' + esc(c.title) + '</h3>' : "") +
      '<div class="story-text-body">' + esc(c.body || "") + '</div>' +
      '<div class="story-actions"><button type="button" class="primary story-btn" data-story-action="continue">' +
        esc(c.confirmLabel || "继续") + '</button></div>' +
      '</div>';
  }

  function renderEndCard(card) {
    var c = card.content || {};
    var p = presentationOf(card);
    return '<div class="story-card story-card-end variant-' + safeClass(p.variant) + (p.styleClass ? " " + safeClass(p.styleClass) : "") + '" ' +
      dataAttrs(card) + '>' +
      '<div class="story-kicker">剧情结束</div>' +
      (c.title ? '<h3 class="story-card-title">' + esc(c.title) + '</h3>' : "") +
      (c.body ? '<div class="story-text-body">' + esc(c.body) + '</div>' : "") +
      '<div class="story-actions"><button type="button" class="primary story-btn" data-story-action="close">' +
        esc(c.confirmLabel || "返回聊天") + '</button></div>' +
      '</div>';
  }

  function renderInputCard(card) {
    var c = card.content || {};
    var p = presentationOf(card);
    var fields = Array.isArray(c.fields) ? c.fields : [];
    var rows = fields.map(function (f) {
      var req = f.required !== false;
      var maxLen = f.maxLength != null ? ' maxlength="' + Number(f.maxLength) + '"' : "";
      var minLen = f.minLength ? ' minlength="' + Number(f.minLength) + '"' : "";
      return '<label class="story-field" data-field-row="' + attr(f.id) + '">' +
        '<span class="story-field-label">' + esc(f.label || f.id) + (req ? ' <span class="story-req">*</span>' : ' <span class="story-opt">（可选）</span>') + '</span>' +
        '<input class="field story-input-field" type="text" autocomplete="off" data-field-id="' + attr(f.id) + '"' +
        ' value="' + attr(f.defaultValue || "") + '"' +
        ' placeholder="' + attr(f.placeholder || "") + '"' +
        (req ? ' required aria-required="true"' : "") +
        minLen + maxLen + '>' +
        (f.maxLength != null ? '<span class="story-field-hint">最多 ' + Number(f.maxLength) + ' 个字</span>' : "") +
        '</label>';
    }).join("");
    return '<form class="story-card story-card-input variant-' + safeClass(p.variant) + (p.styleClass ? " " + safeClass(p.styleClass) : "") + '" ' +
      dataAttrs(card) + ' novalidate>' +
      '<div class="story-kicker">输入</div>' +
      (c.title ? '<h3 class="story-card-title">' + esc(c.title) + '</h3>' : "") +
      (c.description ? '<div class="story-card-desc">' + esc(c.description) + '</div>' : "") +
      '<div class="story-fields">' + rows + '</div>' +
      '<div class="story-error hidden" data-story-error role="alert"></div>' +
      '<div class="story-actions"><button type="submit" class="primary story-btn" data-story-action="submit-input">' +
        esc(c.submitLabel || "确认") + '</button></div>' +
      '</form>';
  }

  function renderChoiceCard(card) {
    var c = card.content || {};
    var p = presentationOf(card);
    var options = Array.isArray(c.options) ? c.options : [];
    var optsHtml = options.length
      ? options.map(function (o) {
          return '<button type="button" class="story-option" data-option-id="' + attr(o.id) + '">' +
            '<span class="story-option-title">' + esc(o.title || o.id) + '</span>' +
            (o.description ? '<span class="story-option-desc">' + esc(o.description) + '</span>' : "") +
            '</button>';
        }).join("")
      : '<div class="story-empty-options">' + esc(c.emptyMessage || "当前没有可选项") + '</div>';
    return '<div class="story-card story-card-choice variant-' + safeClass(p.variant) + (p.styleClass ? " " + safeClass(p.styleClass) : "") + '" ' +
      dataAttrs(card) + '>' +
      '<div class="story-kicker">选择</div>' +
      (c.title ? '<h3 class="story-card-title">' + esc(c.title) + '</h3>' : "") +
      (c.description ? '<div class="story-card-desc">' + esc(c.description) + '</div>' : "") +
      '<div class="story-options" role="group">' + optsHtml + '</div>' +
      '<div class="story-error hidden" data-story-error role="alert"></div>' +
      '</div>';
  }

  function mediaStyle(c) {
    var styles = [];
    if (c.maxWidth) styles.push("max-width:" + Number(c.maxWidth) + "px");
    if (c.maxHeight) styles.push("max-height:" + Number(c.maxHeight) + "px");
    return styles.join(";");
  }

  function renderMediaCard(card) {
    var c = card.content || {};
    var p = presentationOf(card);
    var mediaType = c.mediaType || card.cardType;
    var display = c.display === "cover" ? "cover" : "contain";
    var boxStyle = mediaStyle(c);
    var isVideo = mediaType === "video";
    var elem;
    if (isVideo) {
      var attrs = 'class="story-media-el" controls playsinline preload="metadata" data-media-el="video"';
      if (c.autoplay === true && c.muted === true) attrs += ' autoplay';
      if (c.muted === true) attrs += ' muted';
      if (c.loop === true) attrs += ' loop';
      // 不默认自动播放；带声音的 autoplay 被忽略（上面只有 muted:true 才会加 autoplay 属性）
      elem = '<video ' + attrs + '></video>';
    } else {
      elem = '<img class="story-media-el" data-media-el="' + (mediaType === "gif" ? "gif" : "image") + '" alt="' + attr(c.alt || c.title || "剧情媒体") + '" draggable="false">';
    }
    var autoplayNote = isVideo && c.autoplay === true && c.muted !== true
      ? '<div class="story-media-note">浏览器不允许带声音自动播放，请手动点击播放</div>' : "";
    return '<div class="story-card story-card-media story-card-' + safeClass(mediaType) + ' variant-' + safeClass(p.variant) +
      (p.styleClass ? " " + safeClass(p.styleClass) : "") + '" ' + dataAttrs(card) + '>' +
      '<div class="story-kicker">' + (mediaType === "video" ? "视频" : (mediaType === "gif" ? "动图" : "图片")) + '</div>' +
      (c.title ? '<h3 class="story-card-title">' + esc(c.title) + '</h3>' : "") +
      '<div class="story-media-box is-loading" data-story-media data-media-type="' + safeClass(mediaType) + '" data-display="' + display + '"' +
        (boxStyle ? ' style="' + boxStyle + '"' : "") + '>' +
        '<div class="story-media-placeholder" data-media-placeholder>媒体加载中…</div>' +
        elem +
      '</div>' +
      autoplayNote +
      (c.body ? '<div class="story-text-body story-media-caption">' + esc(c.body) + '</div>' : "") +
      '<div class="story-error hidden" data-story-error role="alert"></div>' +
      '<div class="story-actions"><button type="button" class="primary story-btn" data-story-action="continue">' +
        esc(c.confirmLabel || "继续") + '</button></div>' +
      '</div>';
  }

  function renderCard(card, opts) {
    if (!card || typeof card !== "object") return '<div class="story-card story-card-error">收到无效的剧情卡片</div>';
    switch (card.cardType) {
      case "text": return renderTextCard(card, opts || {});
      case "end": return renderEndCard(card);
      case "input": return renderInputCard(card);
      case "choice": return renderChoiceCard(card);
      case "image":
      case "gif":
      case "video": return renderMediaCard(card);
      default: return '<div class="story-card story-card-error" data-card-type="' + attr(card.cardType || "unknown") + '">不支持的卡片类型：' + esc(card.cardType || "未知") + '</div>';
    }
  }

  /* 卡片内的错误提示（不改变卡片结构） */
  function showError(root, message) {
    if (!root) return;
    var box = root.querySelector ? root.querySelector("[data-story-error]") : null;
    if (!box) return;
    box.textContent = String(message || "操作没有成功");
    box.classList.remove("hidden");
  }
  function clearError(root) {
    if (!root) return;
    var box = root.querySelector ? root.querySelector("[data-story-error]") : null;
    if (!box) return;
    box.textContent = "";
    box.classList.add("hidden");
  }

  function collectInputValues(root, card) {
    var values = {};
    var fields = (card && card.content && card.content.fields) || [];
    fields.forEach(function (f) {
      var el = root.querySelector('[data-field-id="' + String(f.id).replace(/"/g, '\\"') + '"]');
      values[f.id] = el ? el.value : "";
    });
    return values;
  }

  /* 绑定交互：handlers = { onContinue(guard), onChoose(optionId, guard), onSubmitInput(values, guard), onClose() }
   * 处理函数可以同步返回 {ok:false, message/errors}，此时卡片会显示错误并恢复按钮；
   * 成功后由 StoryUI / 调用方负责重新渲染下一张卡片。 */
  function bindCard(root, card, handlers) {
    if (!root || !card) return;
    handlers = handlers || {};
    var busy = false;
    function lockAll(lock) {
      if (!root.querySelectorAll) return;
      Array.prototype.forEach.call(root.querySelectorAll("button"), function (b) { b.disabled = lock; });
    }
    function handleResult(res) {
      if (res && typeof res.then === "function") {
        res.then(function (r) {
          if (r && r.ok === false) {
            busy = false; lockAll(false);
            showError(root, r.message || (r.errors && r.errors[0]) || "操作没有成功");
          }
        }, function (e) {
          busy = false; lockAll(false);
          showError(root, (e && e.message) || "操作发生错误");
        });
        return;
      }
      if (res && res.ok === false) {
        busy = false; lockAll(false);
        showError(root, res.message || (res.errors && res.errors[0]) || "操作没有成功");
      }
    }
    function run(fn) {
      if (busy) return;
      busy = true;
      clearError(root);
      lockAll(true);
      try { handleResult(fn()); } catch (e) {
        busy = false; lockAll(false);
        showError(root, (e && e.message) || "操作发生错误");
      }
    }

    if (card.cardType === "text" || card.cardType === "video" || card.cardType === "image" || card.cardType === "gif") {
      var cont = root.querySelector('[data-story-action="continue"]');
      if (cont) cont.addEventListener("click", function (ev) {
        ev.preventDefault();
        run(function () { return handlers.onContinue ? handlers.onContinue(card.guard) : null; });
      });
    }
    if (card.cardType === "end") {
      var closeBtn = root.querySelector('[data-story-action="close"]');
      if (closeBtn) closeBtn.addEventListener("click", function (ev) {
        ev.preventDefault();
        run(function () { return handlers.onClose ? handlers.onClose() : null; });
      });
    }
    if (card.cardType === "input") {
      var form = root.querySelector("form") || root;
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        if (busy) return;
        var values = collectInputValues(root, card);
        // 第一层同步必填 / 长度提示（最终裁决仍以 StoryEngine.submitInput 为准）
        var fields = (card.content && card.content.fields) || [];
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i];
          var val = String(values[f.id] == null ? "" : values[f.id]).trim();
          if (f.required !== false && !val) { showError(root, "「" + (f.label || f.id) + "」不能为空"); return; }
          if (val.length > f.maxLength) { showError(root, "「" + (f.label || f.id) + "」不能超过 " + f.maxLength + " 个字"); return; }
        }
        run(function () { return handlers.onSubmitInput ? handlers.onSubmitInput(values, card.guard) : null; });
      });
    }
    if (card.cardType === "choice") {
      Array.prototype.forEach.call(root.querySelectorAll("[data-option-id]"), function (btn) {
        btn.addEventListener("click", function (ev) {
          ev.preventDefault();
          var optionId = btn.getAttribute("data-option-id");
          run(function () { return handlers.onChoose ? handlers.onChoose(optionId, card.guard) : null; });
        });
      });
    }
  }

  function mediaErrorText(mediaType, res) {
    var label = mediaType === "video" ? "视频" : (mediaType === "gif" ? "动图" : "图片");
    if (res && res.code === "NOT_FOUND") return label + "无法显示：媒体资源库里没有这个资源（assetId 不存在）";
    if (res && res.code === "MISSING") return label + "无法显示：媒体资源文件已丢失";
    if (res && res.code === "NO_DATA") return label + "无法显示：媒体资源没有可用的二进制内容";
    if (res && res.code === "URL_UNSUPPORTED") return label + "无法显示：当前浏览器不支持创建本地媒体地址";
    return label + "加载失败：" + ((res && (res.message || res.code)) || "未知错误");
  }

  function showMediaError(box, message) {
    if (!box) return;
    box.classList.remove("is-loading", "is-ready");
    box.classList.add("is-error");
    var ph = box.querySelector("[data-media-placeholder]");
    var el = box.querySelector(".story-media-el");
    if (el) { el.classList.add("hidden"); try { el.removeAttribute("src"); } catch (e) {} }
    if (ph) { ph.classList.remove("hidden"); ph.classList.add("is-error"); ph.textContent = message; }
  }

  /* 异步加载并挂载媒体。mediaAccess = { url: function(assetId) => Promise<{ok,url,revocable}>, release: function(url) } */
  function loadMedia(root, card, mediaAccess) {
    if (!root || !card) return Promise.resolve({ ok: false, code: "NO_CARD" });
    var box = root.querySelector ? root.querySelector("[data-story-media]") : null;
    if (!box) return Promise.resolve({ ok: false, code: "NO_MEDIA" });
    var c = card.content || {};
    var mediaType = c.mediaType || card.cardType;
    var el = box.querySelector(".story-media-el");
    var ph = box.querySelector("[data-media-placeholder]");
    if (!mediaAccess || typeof mediaAccess.url !== "function") {
      var msg0 = mediaErrorText(mediaType, { code: "NO_ACCESS", message: "没有可用的媒体访问接口" });
      showMediaError(box, msg0);
      return Promise.resolve({ ok: false, code: "NO_ACCESS", message: msg0 });
    }
    return Promise.resolve().then(function () { return mediaAccess.url(c.assetId); }).then(function (res) {
      if (box.isConnected === false) {
        if (res && res.ok && res.revocable && mediaAccess.release) {
          try { mediaAccess.release(res.url); } catch (e) { /* 忽略 */ }
        }
        return { ok: false, code: "CANCELLED", message: "卡片已切换" };
      }
      if (!res || !res.ok || !res.url) {
        var msg = mediaErrorText(mediaType, res || {});
        showMediaError(box, msg);
        return { ok: false, code: (res && res.code) || "LOAD_FAILED", message: msg };
      }
      box._storyMediaUrl = res.revocable ? res.url : "";
      box._storyMediaRelease = mediaAccess.release || null;
      return new Promise(function (resolve) {
        var done = false;
        function finish(ok) {
          if (done) return;
          done = true;
          if (ok) {
            box.classList.remove("is-loading", "is-error");
            box.classList.add("is-ready");
            if (ph) { ph.classList.add("hidden"); }
            if (el) el.classList.remove("hidden");
            resolve({ ok: true, url: res.url });
          } else {
            var msg2 = mediaErrorText(mediaType, { message: "文件损坏或浏览器无法解码" });
            showMediaError(box, msg2);
            releaseBox(box);
            resolve({ ok: false, code: "DECODE_FAILED", message: msg2 });
          }
        }
        if (!el) { finish(false); return; }
        el.addEventListener("load", function () { finish(true); });
        el.addEventListener("loadeddata", function () { finish(true); });
        el.addEventListener("error", function () { finish(false); });
        try { el.src = res.url; if (el.tagName === "VIDEO" && typeof el.load === "function") el.load(); } catch (e) { finish(false); }
        // 已缓存 / dataUrl 可能同步就绪
        if (el.tagName === "IMG" && el.complete && el.naturalWidth > 0) finish(true);
        if (el.tagName === "VIDEO" && el.readyState >= 2) finish(true);
      });
    }, function (e) {
      var msg3 = mediaErrorText(mediaType, { message: (e && e.message) || "读取失败" });
      showMediaError(box, msg3);
      return { ok: false, code: "LOAD_FAILED", message: msg3 };
    });
  }

  function releaseBox(box) {
    if (!box) return;
    var url = box._storyMediaUrl;
    if (url && typeof box._storyMediaRelease === "function") {
      try { box._storyMediaRelease(url); } catch (e) { /* 忽略 */ }
    }
    box._storyMediaUrl = "";
  }

  /* 释放当前卡片内登记的媒体 URL（切换卡片 / 关闭剧情层时调用，防止内存泄漏） */
  function releaseCardMedia(root) {
    if (!root || !root.querySelectorAll) return 0;
    var freed = 0;
    Array.prototype.forEach.call(root.querySelectorAll("[data-story-media]"), function (box) {
      if (box._storyMediaUrl) freed++;
      releaseBox(box);
    });
    return freed;
  }

  return {
    STORY_CARDS_VERSION: STORY_CARDS_VERSION,
    escapeHtml: esc,
    renderCard: renderCard,
    bindCard: bindCard,
    loadMedia: loadMedia,
    releaseCardMedia: releaseCardMedia,
    showError: showError,
    clearError: clearError,
    collectInputValues: collectInputValues
  };
})();
