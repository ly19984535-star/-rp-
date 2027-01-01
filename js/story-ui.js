/* 剧情界面 —— 独立卡片层 + 剧情与媒体库管理面板
 *
 * 只负责人机交互与面板编排：
 *   - 剧情卡片层读取 StoryEngine.getCard()，交给 StoryCards 渲染与绑定；
 *   - 所有跳转/写入都调用 StoryEngine，不在这里改剧情状态；
 *   - 管理面板提供剧情包导入/查看/启停/卸载/试玩、媒体资源导入/查看/删除与存储用量。
 *
 * 版本：STORY_UI_VERSION = 1
 */
window.Game = window.Game || {};

Game.StoryUI = (function () {
  "use strict";

  var STORY_UI_VERSION = 1;
  var els = {};
  var lib = {
    msg: "",
    msgKind: "mini",
    busy: false,
    preview: null,       // { raw, result }
    viewPackId: "",
    previewMediaId: "",
    urls: [],            // 管理面板里创建/登记的媒体 URL，切换或关闭时释放
    paintSeq: 0
  };

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    if (Game.StoryCards && Game.StoryCards.escapeHtml) return Game.StoryCards.escapeHtml(v);
    return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function toast(msg) { if (Game.UI && Game.UI.toast) Game.UI.toast(msg); }
  function short(s, n) {
    s = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n) + "…" : s;
  }
  function cardTypeLabel(t) {
    return ({ text: "文本", input: "输入", choice: "选择", image: "图片", gif: "动图", video: "视频", end: "结束" })[t] || t;
  }
  function nodeTypeLabel(n) {
    if (!n) return "";
    if (n.type === "media") return "媒体 · " + ({ image: "图片", gif: "动图", video: "视频" }[n.mediaType] || n.mediaType || "?");
    return ({ text: "文本", input: "输入", choice: "选择", end: "结束" })[n.type] || n.type;
  }
  function backendLabel(b) {
    return b === "indexeddb" ? "IndexedDB（持久化）" : (b === "localstorage" ? "localStorage 回退（约 5MB）" : "仅内存（关页面即丢）");
  }

  function mediaAccess() {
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

  function releaseHostMedia() {
    if (els.host && Game.StoryCards && Game.StoryCards.releaseCardMedia) {
      try { Game.StoryCards.releaseCardMedia(els.host); } catch (e) { /* 忽略 */ }
    }
  }

  function layerVisible() {
    return !!(els.layer && !els.layer.classList.contains("hidden"));
  }

  function syncResumeButton() {
    // 阶段 D：运行中的剧情统一显示在聊天消息流中，不再提供旧遮罩层的“继续剧情”入口。
    if (els.resumeBtn) els.resumeBtn.classList.add("hidden");
  }

  function init() {
    els.layer = $("story-layer");
    els.host = $("story-card-host");
    els.title = $("story-title");
    els.progress = $("story-progress");
    els.minimize = $("story-btn-minimize");
    els.resumeBtn = $("btn-story-resume");
    if (!els.layer || !els.host) return;
    if (els.minimize) els.minimize.onclick = closeLayer;
    if (els.resumeBtn) els.resumeBtn.onclick = openLayer;
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && layerVisible()) closeLayer();
    });
    var overlay = $("overlay");
    if (overlay) {
      overlay.addEventListener("click", function (ev) {
        if (ev.target === overlay) releaseLibraryUrls();
      });
    }
    var sheetClose = $("sheet-close");
    if (sheetClose) sheetClose.addEventListener("click", function () { releaseLibraryUrls(); });
    window.addEventListener("pagehide", function () {
      releaseHostMedia();
      releaseLibraryUrls();
    });
    syncResumeButton();
  }

  /* 阶段 D：resume 保留为兼容导出的 deprecated 入口；reads 仅补发/恢复气泡，不再弹出遮罩层 */
  function resume() {
    var s = Game.State.get();
    if (Game.StoryEngine && Game.StoryEngine.isActive(s)) {
      try {
        if (Game.StoryDirector && Game.StoryDirector.ensureStoryBubble) Game.StoryDirector.ensureStoryBubble(s);
      } catch (e) { /* 忽略 */ }
      if (Game.UI && Game.UI.refreshAll) { try { Game.UI.refreshAll(); } catch (e2) { /* 忽略 */ } }
    }
    syncResumeButton();
  }

  function openLayer() {
    if (!els.layer) return false;
    if (!Game.StoryEngine || !Game.StoryEngine.isActive(Game.State.get())) {
      toast("当前没有进行中的剧情");
      syncResumeButton();
      return false;
    }
    els.layer.classList.remove("hidden");
    renderActive();
    return true;
  }

  function closeLayer() {
    releaseHostMedia();
    if (els.layer) els.layer.classList.add("hidden");
    syncResumeButton();
    if (Game.UI && Game.UI.refreshAll) {
      try { Game.UI.refreshAll(); } catch (e) { /* 忽略 */ }
    }
  }

  function errorCardHtml(message) {
    return '<div class="story-card story-card-error" data-card-type="error">' +
      '<div class="story-kicker">剧情无法继续</div>' +
      '<div class="story-text-body">' + esc(message || "未知的剧情错误") + '</div>' +
      '<div class="story-actions"><button type="button" class="primary story-btn" id="story-error-close">返回聊天</button></div>' +
      '</div>';
  }

  function renderActive() {
    if (!els.host) return;
    var s = Game.State.get();
    var active = Game.StoryEngine.getActive(s);
    // 结束节点（status=ended）仍要渲染一次结束卡给玩家点“返回聊天”；
    // 只有没有进度或异常状态时才直接收起剧情层。
    if (!active || (active.status !== "running" && active.status !== "ended")) {
      releaseHostMedia();
      if (els.layer) els.layer.classList.add("hidden");
      syncResumeButton();
      return;
    }
    els.title.textContent = (active.packName || active.packId || "剧情") + (active.packVersion ? " · v" + active.packVersion : "");
    releaseHostMedia();
    var res = Game.StoryEngine.getCard(s);
    if (!res.ok || !res.card) {
      els.progress.textContent = "";
      els.host.innerHTML = errorCardHtml(res.message || "找不到当前剧情节点");
      var closeBtn = $("story-error-close");
      if (closeBtn) closeBtn.onclick = closeLayer;
      syncResumeButton();
      return;
    }
    var card = res.card;
    els.progress.textContent = "已完成 " + card.progress.completed + " / " + card.progress.total + " 个节点" + (card.nodeType === "end" ? " · 已结束" : "");
    var playerName = (s.playerStats && s.playerStats.name) ? String(s.playerStats.name) : "";
    els.host.innerHTML = Game.StoryCards.renderCard(card, { playerName: playerName });

    function afterTransition(r) {
      if (r && r.ok) {
        renderActive();
        return r;
      }
      if (r && r.code === "STALE") {
        toast(r.message || "这张卡片已经过期，已刷新为当前节点");
        renderActive();
        return { ok: true };
      }
      if (r && r.code === "VALIDATION_FAILED") return r; // 交给输入卡片内联显示
      if (r) toast(r.message || (r.errors && r.errors[0]) || "操作没有成功");
      return r;
    }

    Game.StoryCards.bindCard(els.host, card, {
      onContinue: function (guard) {
        var r = Game.StoryEngine.continueNode(s, guard);
        return afterTransition(r);
      },
      onChoose: function (optionId, guard) {
        var r = Game.StoryEngine.selectOption(s, optionId, guard);
        return afterTransition(r);
      },
      onSubmitInput: function (values, guard) {
        var r = Game.StoryEngine.submitInput(s, values, guard);
        if (r && r.ok && Game.UI && Game.UI.refreshAll) {
          // 输入可能写入正式玩家资料（如姓名），刷新一下背后的界面
          try { Game.UI.refreshAll(); } catch (e) { /* 忽略 */ }
        }
        return afterTransition(r);
      },
      onClose: function () {
        closeLayer();
        return { ok: true };
      }
    });
    if (card.cardType === "image" || card.cardType === "gif" || card.cardType === "video") {
      Game.StoryCards.loadMedia(els.host, card, mediaAccess());
    }
    syncResumeButton();
  }

  /* ======================= 剧情与媒体库面板 ======================= */

  function releaseLibraryUrls() {
    lib.paintSeq += 1;
    var list = lib.urls || [];
    lib.urls = [];
    if (Game.MediaStore && Game.MediaStore.releaseUrl) {
      list.forEach(function (u) { try { Game.MediaStore.releaseUrl(u); } catch (e) { /* 忽略 */ } });
    }
  }

  function setMsg(text, kind) {
    lib.msg = text || "";
    lib.msgKind = kind || "mini";
  }

  function readFileText(file) {
    if (file && typeof file.text === "function") return file.text();
    return new Promise(function (resolve, reject) {
      try {
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || "")); };
        reader.onerror = function () { reject(reader.error || new Error("读取文件失败")); };
        reader.readAsText(file);
      } catch (e) { reject(e); }
    });
  }

  function downloadBlob(text, filename, mime) {
    try {
      var blob = new Blob([text], { type: mime || "application/json" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename || "download.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } }, 1200);
      return true;
    } catch (e) {
      return false;
    }
  }

  function renderWarnings(list) {
    if (!Array.isArray(list) || !list.length) return "";
    return '<div class="lib-warn-list"><div class="mini">提醒（不影响导入）：</div><ul>' +
      list.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join("") + '</ul></div>';
  }
  function renderErrors(list) {
    if (!Array.isArray(list) || !list.length) return "";
    return '<div class="lib-error-list"><div class="mini">校验未通过：</div><ul>' +
      list.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join("") + '</ul></div>';
  }

  function buildPreviewHtml() {
    if (!lib.preview) return "";
    var res = lib.preview.result || {};
    var html = '<div class="lib-preview" data-lib-story-preview>' +
      '<div class="lib-preview-head">剧情包导入预览</div>';
    if (!res.ok) {
      html += renderErrors(res.errors);
      html += renderWarnings(res.warnings);
      html += '<div class="btn-row"><button type="button" data-lib-story-cancel>关闭预览</button></div></div>';
      return html;
    }
    var sm = res.summary || {};
    html += '<div class="lib-summary"><b>' + esc(sm.packName || "") + '</b> <span class="tag">' + esc(sm.packId || "") + '</span> <span class="tag">v' + esc(sm.packVersion || "") + '</span></div>';
    html += '<div class="mini">' + Number(sm.nodeCount) + ' 个节点 · 可达 ' + Number(sm.reachableCount) + ' 个 · 卡片类型：' +
      esc((sm.cardTypes || []).map(cardTypeLabel).join("、") || "无") + '</div>';
    if (Array.isArray(sm.assetRefs) && sm.assetRefs.length) {
      html += '<div class="mini">媒体引用：' + sm.assetRefs.map(function (a) {
        return esc(a.assetId) + '（' + cardTypeLabel(a.mediaType) + '，节点 ' + esc(a.nodeId) + '）';
      }).join("、") + '</div>';
    }
    if (Array.isArray(sm.unreachable) && sm.unreachable.length) {
      html += '<div class="mini">不可达节点：' + esc(sm.unreachable.join("、")) + '</div>';
    }
    html += renderWarnings(res.warnings);
    if (res.existing) {
      html += '<div class="lib-conflict">已存在同一 packId 的剧情包：<b>' + esc(res.existing.packName) + '</b>（v' + esc(res.existing.packVersion) +
        '，' + (res.existing.enabled ? "已启用" : "已停用") + '）。请明确选择：</div>';
      html += '<div class="btn-row"><button type="button" data-lib-story-keep>保留现有包</button>' +
        '<button type="button" class="primary" data-lib-story-replace>替换现有包</button></div>';
    } else {
      html += '<div class="btn-row"><button type="button" class="primary" data-lib-story-confirm>确认导入</button>' +
        '<button type="button" data-lib-story-cancel>取消</button></div>';
    }
    html += '</div>';
    return html;
  }

  function buildPackDetailHtml(packId) {
    var p = Game.StoryEngine.getPack(packId);
    if (!p) return "";
    var vars = Object.keys(p.variables || {});
    var nodesHtml = (p.nodes || []).map(function (n) {
      var title = n.title || n.body || n.assetId || "";
      var targets = [];
      if (n.type === "choice") {
        (n.options || []).forEach(function (o) { targets.push(o.id + "→" + (o.nextNodeId || n.nextNodeId || "?")); });
      } else {
        if (n.nextNodeId) targets.push(n.nextNodeId);
        (n.branches || []).forEach(function (b) { targets.push(b.nextNodeId); });
      }
      return '<div class="lib-node-row"><span class="tag">' + esc(nodeTypeLabel(n)) + '</span> <b>' + esc(n.id) + '</b>' +
        (title ? ' <span class="mini">' + esc(short(title, 48)) + '</span>' : '') +
        (targets.length ? ' <span class="mini">→ ' + esc(targets.join(" / ")) + '</span>' : '') + '</div>';
    }).join("");
    return '<div class="lib-pack-detail">' +
      '<div class="mini">入口节点：' + esc(p.entryNodeId) + (vars.length ? ' · 初始变量：' + esc(vars.join("、")) : ' · 无初始变量') + '</div>' +
      '<div class="mini">说明：' + esc(p.description || "（无）") + '</div>' +
      '<div class="lib-node-list">' + nodesHtml + '</div>' +
      '</div>';
  }

  function buildLibraryHtml() {
    var s = Game.State.get();
    var packs = (Game.StoryEngine && Game.StoryEngine.listPacks) ? Game.StoryEngine.listPacks() : [];
    var active = (Game.StoryEngine && Game.StoryEngine.getActive) ? Game.StoryEngine.getActive(s) : null;
    var usage = (Game.MediaStore && Game.MediaStore.usage) ? Game.MediaStore.usage() : { count: 0, bytes: 0, limitBytes: 0, byKind: {}, backend: "memory" };
    var medias = (Game.MediaStore && Game.MediaStore.list) ? Game.MediaStore.list() : [];
    var fmt = (Game.MediaStore && Game.MediaStore.formatBytes) ? Game.MediaStore.formatBytes : function (n) { return String(n); };

    var html = '';
    if (lib.msg) html += '<div class="lib-msg ' + esc(lib.msgKind) + '" id="lib-msg" data-lib-msg>' + esc(lib.msg) + '</div>';

    // 当前剧情进度
    html += '<div class="sec"><h4>当前剧情进度</h4>';
    if (active) {
      html += '<div class="lib-current"><div><b>' + esc(active.packName || active.packId) + '</b> ' +
        '<span class="tag ' + (active.status === "running" ? "" : "bad") + '">' + (active.status === "running" ? "进行中" : "已结束") + '</span></div>' +
        '<div class="mini">节点：' + esc(active.nodeId) + ' · 已完成 ' + (active.completedNodes || []).length + ' 个节点 · 进度随存档保存</div>';
      if (active.status === "running") html += '<div class="btn-row"><button type="button" id="lib-story-resume" class="primary">继续当前剧情</button></div>';
      else html += '<div class="mini">这段剧情已经结束，点击“开始 / 试玩”可以重新体验。</div>';
      html += '</div>';
    } else {
      html += '<div class="mini">当前没有剧情进度。剧情进度随存档保存；“重新开始（只回滚游戏内容）”会清空进度，但保留剧情包与媒体资源库。</div>';
    }
    html += '</div>';

    // 剧情包
    html += '<div class="sec"><h4>剧情包</h4>' +
      '<div class="hint-box">导入独立的剧情卡片 JSON（不改事件池 / 动作池）。导入前会校验格式与媒体引用；同 packId 必须明确选择是否替换。剧情包独立保存，不随重开或存档导入导出改变。</div>' +
      '<div class="lib-file-row"><label class="mini" for="lib-story-file">选择剧情 JSON 预览导入：</label>' +
      '<input type="file" id="lib-story-file" accept=".json,application/json"' + (lib.busy ? " disabled" : "") + '></div>';
    html += buildPreviewHtml();
    if (!packs.length) {
      html += '<div class="empty">还没有导入剧情包。可以在本目录 examples/story-demo.json 找到最小示例 JSON。</div>';
    } else {
      packs.forEach(function (p) {
        var pid = esc(p.packId);
        html += '<div class="lib-row" data-pack-id="' + pid + '">' +
          '<div class="lib-row-head"><b>' + esc(p.packName) + '</b> <span class="tag">v' + esc(p.packVersion) + '</span> ' +
          '<span class="tag ' + (p.enabled ? "" : "bad") + '">' + (p.enabled ? "已启用" : "已停用") + '</span></div>' +
          '<div class="mini">ID：' + pid + ' · ' + p.nodeCount + ' 个节点 · 卡片：' + esc((p.cardTypes || []).map(cardTypeLabel).join("、")) + '</div>' +
          (p.description ? '<div class="mini">' + esc(p.description) + '</div>' : '') +
          '<div class="btn-row">' +
          '<button type="button" data-lib-story-view="' + pid + '">' + (lib.viewPackId === p.packId ? "收起查看" : "查看") + '</button>' +
          '<button type="button" data-lib-story-toggle="' + pid + '"' + (lib.busy ? " disabled" : "") + '>' + (p.enabled ? "停用" : "启用") + '</button>' +
          '<button type="button" class="primary" data-lib-story-start="' + pid + '"' + (!p.enabled || lib.busy ? " disabled" : "") + '>开始 / 试玩</button>' +
          '<button type="button" data-lib-story-export="' + pid + '">导出 JSON</button>' +
          '<button type="button" class="danger" data-lib-story-remove="' + pid + '"' + (lib.busy ? " disabled" : "") + '>卸载</button>' +
          '</div>' +
          (lib.viewPackId === p.packId ? buildPackDetailHtml(p.packId) : '') +
          '</div>';
      });
    }
    html += '</div>';

    // 媒体资源库
    html += '<div class="sec"><h4>媒体资源库</h4>' +
      '<div class="hint-box">图片 / 动图 / 视频独立保存在浏览器中，剧情 JSON 只写 assetId，不把二进制塞进 JSON。' +
      '单文件上限：图片 8MB、动图（GIF / 动态 WebP）12MB、视频（MP4 / WebM）40MB；媒体库总上限 200MB。' +
      '本地存储回退模式容量很小（单文件 ≤ 512KB、总计约 1.5MB），建议使用支持 IndexedDB 的浏览器。</div>' +
      '<div class="lib-usage" data-lib-usage>已用 ' + fmt(usage.bytes) + '（' + usage.count + ' 个资源）· 上限 ' + fmt(usage.limitBytes) +
      ' · 存储：' + esc(backendLabel(usage.backend)) +
      ' · 图片 ' + fmt(usage.byKind.image ? usage.byKind.image.bytes : 0) + ' / 动图 ' + fmt(usage.byKind.gif ? usage.byKind.gif.bytes : 0) +
      ' / 视频 ' + fmt(usage.byKind.video ? usage.byKind.video.bytes : 0) + '</div>' +
      '<div class="mini" id="lib-media-quota">正在读取浏览器存储配额…</div>' +
      '<div class="lib-media-form"><input id="lib-media-id" class="field" type="text" maxlength="80" placeholder="可选：自定义资源 ID（如 opening_scene_001）">' +
      '<div class="lib-file-row"><label class="mini" for="lib-media-file">选择媒体文件（选择后立即导入）：</label>' +
      '<input type="file" id="lib-media-file" accept=".jpg,.jpeg,.png,.webp,.gif,.mp4,.webm,image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm"' + (lib.busy ? " disabled" : "") + '></div></div>' +
      '<div class="mini">先填资源 ID（可选；不填自动生成），再选择文件。相同文件重复导入会复用已有资源；被剧情包引用的资源默认不能删除。</div>';
    if (!medias.length) {
      html += '<div class="empty">媒体资源库还是空的。</div>';
    } else {
      medias.forEach(function (m) {
        var mid = esc(m.id);
        var refs = (Game.StoryEngine && Game.StoryEngine.referencingPacks) ? Game.StoryEngine.referencingPacks(m.id) : [];
        var refText = refs.map(function (r) { return "《" + r.packName + "》"; }).join("、");
        html += '<div class="lib-media-row" data-media-row="' + mid + '">' +
          '<div class="media-thumb" data-thumb-id="' + mid + '"><span class="mini">' + esc(m.kind === "video" ? "▶ 视频" : m.kindLabel) + '</span></div>' +
          '<div class="lib-media-main">' +
          '<div><b>' + esc(m.name) + '</b> <span class="tag">' + esc(m.kindLabel) + '</span> <span class="mini">' + esc(m.sizeLabel) + '</span>' +
          (m.missing ? ' <span class="tag bad">文件丢失</span>' : '') + '</div>' +
          '<div class="mini">ID：<code>' + mid + '</code> · ' + esc(m.mime) + '</div>' +
          (refText ? '<div class="mini lib-ref-note">被剧情包引用：' + esc(refText) + '</div>' : '') +
          '<div class="btn-row">' +
          '<button type="button" data-lib-media-preview="' + mid + '"' + (!m.hasData ? " disabled" : "") + '>' + (lib.previewMediaId === m.id ? "收起预览" : "查看 / 预览") + '</button>' +
          '<button type="button" class="danger" data-lib-media-delete="' + mid + '"' + (lib.busy ? " disabled" : "") + '>删除</button>' +
          '</div>' +
          (lib.previewMediaId === m.id ? '<div class="lib-media-preview-box" data-media-preview-box="' + mid + '"><span class="mini">正在加载预览…</span></div>' : '') +
          '</div></div>';
      });
    }
    html += '</div>';
    return html;
  }

  function releaseIfStale(seq, url, revocable) {
    if (seq !== lib.paintSeq && revocable && Game.MediaStore && Game.MediaStore.releaseUrl) {
      try { Game.MediaStore.releaseUrl(url); } catch (e) { /* 忽略 */ }
      return true;
    }
    return false;
  }

  function hydrateLibraryMedia() {
    if (!Game.MediaStore) return;
    var seq = lib.paintSeq;
    var medias = Game.MediaStore.list();
    medias.forEach(function (m) {
      if (m.kind !== "image" && m.kind !== "gif") return;
      if (!m.hasData) return;
      var thumb = document.querySelector('[data-thumb-id="' + m.id + '"]');
      if (!thumb) return;
      Game.MediaStore.getURL(m.id).then(function (res) {
        if (releaseIfStale(seq, res && res.url, res && res.revocable)) return;
        if (!thumb.isConnected) {
          if (res && res.ok && res.revocable) Game.MediaStore.releaseUrl(res.url);
          return;
        }
        if (!res || !res.ok) {
          thumb.innerHTML = '<span class="mini">无法预览</span>';
          return;
        }
        if (res.revocable) lib.urls.push(res.url);
        var img = document.createElement("img");
        img.alt = m.name;
        img.src = res.url;
        thumb.innerHTML = "";
        thumb.appendChild(img);
      }).catch(function () { /* 忽略单个缩略图失败 */ });
    });

    if (lib.previewMediaId) {
      var meta = Game.MediaStore.getMeta(lib.previewMediaId);
      var box = document.querySelector('[data-media-preview-box="' + lib.previewMediaId + '"]');
      if (meta && box) {
        Game.MediaStore.getURL(meta.id).then(function (res) {
          if (releaseIfStale(seq, res && res.url, res && res.revocable)) return;
          if (!box.isConnected) {
            if (res && res.ok && res.revocable) Game.MediaStore.releaseUrl(res.url);
            return;
          }
          if (!res || !res.ok) {
            box.innerHTML = '<div class="story-media-placeholder is-error">' + esc((res && res.message) || "媒体加载失败") + '</div>';
            return;
          }
          if (res.revocable) lib.urls.push(res.url);
          box.innerHTML = "";
          if (meta.kind === "video") {
            var v = document.createElement("video");
            v.controls = true;
            v.playsInline = true;
            v.preload = "metadata";
            v.className = "lib-media-preview-el";
            v.src = res.url;
            v.addEventListener("error", function () {
              box.innerHTML = '<div class="story-media-placeholder is-error">视频加载失败：文件损坏或浏览器无法解码</div>';
            });
            box.appendChild(v);
          } else {
            var img = document.createElement("img");
            img.className = "lib-media-preview-el";
            img.alt = meta.name;
            img.src = res.url;
            img.addEventListener("error", function () {
              box.innerHTML = '<div class="story-media-placeholder is-error">' + (meta.kind === "gif" ? "动图加载失败" : "图片加载失败") + '：文件损坏或浏览器无法解码</div>';
            });
            box.appendChild(img);
          }
        }).catch(function () { /* 忽略 */ });
      }
    }
  }

  function loadQuotaEstimate() {
    var el = $("lib-media-quota");
    if (!el || !Game.MediaStore || !Game.MediaStore.estimate) return;
    var seq = lib.paintSeq;
    Game.MediaStore.estimate().then(function (est) {
      if (seq !== lib.paintSeq) return;
      var target = $("lib-media-quota");
      if (!target) return;
      if (est && est.supported && est.quota > 0) {
        target.textContent = "浏览器给出的配额：已用 " + Game.MediaStore.formatBytes(est.usage) + " / 可用约 " + Game.MediaStore.formatBytes(est.quota) + "（仅供参考）";
      } else {
        target.textContent = "当前浏览器没有提供存储配额估算；媒体库仍按自身总上限 200MB 限制。";
      }
    });
  }

  function paintLibrary() {
    if (!Game.UI || !Game.UI.openSheet) return;
    releaseLibraryUrls();
    var oldBody = $("sheet-body");
    var oldScroll = oldBody ? oldBody.scrollTop : 0;
    lib.paintSeq += 1;
    Game.UI.openSheet("剧情与媒体库", buildLibraryHtml());
    bindLibrary();
    hydrateLibraryMedia();
    loadQuotaEstimate();
    var body = $("sheet-body");
    if (body) body.scrollTop = oldScroll;
  }

  async function openLibrary() {
    lib.msg = "";
    lib.msgKind = "mini";
    lib.busy = false;
    lib.preview = null;
    lib.viewPackId = "";
    lib.previewMediaId = "";
    try {
      if (Game.StoryEngine && Game.StoryEngine.ensureLoaded) await Game.StoryEngine.ensureLoaded();
      var info = Game.StoryEngine && Game.StoryEngine.loadInfo ? Game.StoryEngine.loadInfo() : null;
      if (info && info.error) setMsg("读取剧情库失败：" + info.error, "bad");
    } catch (e) { setMsg("读取剧情库失败：" + ((e && e.message) || e), "bad"); }
    try {
      if (Game.MediaStore && Game.MediaStore.ensureLoaded) await Game.MediaStore.ensureLoaded();
    } catch (e) {
      setMsg((lib.msg ? lib.msg + "；" : "") + "读取媒体库失败：" + ((e && e.message) || e), "bad");
    }
    paintLibrary();
  }

  async function previewStoryFile(file) {
    if (!file || lib.busy) return;
    lib.busy = true;
    setMsg("正在读取并校验剧情 JSON…", "mini");
    var raw = null;
    var result;
    try {
      var text = await readFileText(file);
      try {
        raw = JSON.parse(text);
      } catch (e) {
        result = { ok: false, errors: ["JSON 解析失败：" + ((e && e.message) || e)], warnings: [], summary: null };
      }
      if (!result) result = await Game.StoryEngine.previewImport(raw);
      lib.preview = { raw: raw, result: result, filename: file.name || "" };
      lib.msg = "";
    } catch (e2) {
      lib.preview = { raw: null, result: { ok: false, errors: ["读取剧情文件失败：" + ((e2 && e2.message) || e2)], warnings: [], summary: null }, filename: file.name || "" };
      lib.msg = "";
    }
    lib.busy = false;
    paintLibrary();
  }

  async function confirmImportPreview(replaceExisting) {
    if (lib.busy || !lib.preview || !lib.preview.raw) return;
    lib.busy = true;
    var res;
    try {
      res = await Game.StoryEngine.importPack(lib.preview.raw, { replaceExisting: !!replaceExisting });
    } catch (e) {
      res = { ok: false, errors: ["导入失败：" + ((e && e.message) || e)] };
    }
    lib.busy = false;
    if (res && res.ok) {
      lib.preview = null;
      setMsg("剧情包已导入：" + res.pack.packName + " v" + res.pack.packVersion + (res.replaced ? "（已替换现有包）" : ""), "ok");
      toast("剧情包已导入");
    } else {
      setMsg(((res && res.errors) || [(res && res.message) || "导入失败"]).join("；"), "bad");
    }
    paintLibrary();
  }

  async function togglePack(packId) {
    if (lib.busy) return;
    lib.busy = true;
    var p = Game.StoryEngine.listPacks().filter(function (x) { return x.packId === packId; })[0];
    var res = p ? await Game.StoryEngine.setEnabled(packId, !p.enabled) : { ok: false, errors: ["未找到剧情包"] };
    lib.busy = false;
    if (res.ok) { setMsg("剧情包已" + (res.enabled ? "启用" : "停用") + "：" + packId, "ok"); toast("剧情包已" + (res.enabled ? "启用" : "停用")); }
    else setMsg((res.errors || []).join("；"), "bad");
    paintLibrary();
  }

  async function removePack(packId) {
    if (lib.busy) return;
    var p = Game.StoryEngine.listPacks().filter(function (x) { return x.packId === packId; })[0];
    if (!p) return;
    if (!confirm("卸载剧情包《" + p.packName + "》（" + packId + "）？\n卸载后不能再开始它；如果当前剧情是它的快照，仍可继续到结束。此操作不删除媒体资源库。")) return;
    lib.busy = true;
    var res = await Game.StoryEngine.removePack(packId);
    lib.busy = false;
    if (res.ok) {
      if (lib.viewPackId === packId) lib.viewPackId = "";
      setMsg("已卸载剧情包：" + packId, "ok");
      toast("已卸载剧情包");
    } else setMsg((res.errors || []).join("；"), "bad");
    paintLibrary();
  }

  function startStory(packId) {
    if (lib.busy) return;
    var p = Game.StoryEngine.listPacks().filter(function (x) { return x.packId === packId; })[0];
    if (!p) { setMsg("未找到剧情包：" + packId, "bad"); paintLibrary(); return; }
    if (!p.enabled) { toast("剧情包已停用，请先启用"); return; }
    var s = Game.State.get();
    var active = Game.StoryEngine.getActive(s);
    if (active && active.status === "running") {
      if (!confirm("当前有未完成的剧情《" + (active.packName || active.packId) + "》。开始新剧情会覆盖当前进度（旧进度摘要会留在历史记录里）。确定吗？")) return;
    }
    var res = Game.StoryEngine.start(s, packId, { force: true });
    if (res && !res.ok && res.code === "INTERACTION_ACTIVE") {
      // 阶段 D：独立互动事件占用中，先把确认流程还给玩家，确认后才授权结束互动并开始专属剧情。
      if (!confirm("当前有进行中的独立互动事件。开始专属剧情会先结束它，确定继续吗？")) {
        setMsg(res.message || "当前有进行中的独立互动事件，已取消开始剧情", "bad");
        paintLibrary();
        return;
      }
      res = Game.StoryEngine.start(s, packId, { force: true, override: true });
    }
    if (!res || !res.ok) {
      setMsg((res && (res.message || (res.errors && res.errors[0]))) || "开始剧情失败", "bad");
      paintLibrary();
      return;
    }
    lib.preview = null;
    lib.msg = "";
    releaseLibraryUrls();
    if (Game.UI && Game.UI.closeSheet) Game.UI.closeSheet();
    if (Game.UI && typeof Game.UI.onStoryStarted === "function") {
      // 阶段 D：旧节点卡片气泡落库 + 若起始为 performance 节点则由 UI 触发一次初始开演
      Game.UI.onStoryStarted();
    } else {
      if (Game.StoryDirector && Game.StoryDirector.ensureStoryBubble) {
        try { Game.StoryDirector.ensureStoryBubble(Game.State.get()); } catch (e) { /* 忽略 */ }
      }
      if (Game.UI && Game.UI.refreshAll) Game.UI.refreshAll();
    }
    toast("剧情开始：" + p.packName);
  }

  async function importMediaFile(file) {
    if (!file || lib.busy) return;
    lib.busy = true;
    var idInput = $("lib-media-id");
    var wanted = idInput ? idInput.value.trim() : "";
    var res;
    try {
      res = await Game.MediaStore.importFile(file, { assetId: wanted });
    } catch (e) {
      res = { ok: false, code: "IMPORT_FAILED", message: "导入媒体失败：" + ((e && e.message) || e) };
    }
    lib.busy = false;
    if (res && res.ok) {
      if (res.duplicate) {
        setMsg(res.message || ("相同文件已存在，已复用资源 ID：" + res.id), "ok");
        toast("相同文件已存在，已复用已有资源：" + res.id);
      } else {
        setMsg("已导入媒体：" + res.asset.name + "（ID：" + res.id + "，" + res.asset.kindLabel + " " + res.asset.sizeLabel + "）", "ok");
        toast("媒体已导入：" + res.id);
      }
    } else {
      setMsg((res && res.message) || "导入媒体失败", "bad");
      toast((res && res.message) || "导入媒体失败");
    }
    paintLibrary();
  }

  async function removeMedia(id) {
    if (lib.busy) return;
    var meta = Game.MediaStore.getMeta(id);
    if (!meta) return;
    if (!confirm("删除媒体资源「" + meta.name + "」（ID：" + id + "）？删除后无法恢复。")) return;
    lib.busy = true;
    var res = await Game.MediaStore.deleteAsset(id, { force: false });
    if (res && res.code === "REFERENCED") {
      var ok = confirm((res.message || "该资源正被剧情包引用") + "\n\n删除后这些剧情里的媒体卡片将无法显示。确定仍要删除吗？");
      if (ok) res = await Game.MediaStore.deleteAsset(id, { force: true });
      else res = { ok: false, cancelled: true };
    }
    lib.busy = false;
    if (res && res.ok) {
      if (lib.previewMediaId === id) lib.previewMediaId = "";
      setMsg("已删除媒体资源：" + id, "ok");
      toast("已删除媒体资源");
    } else if (!res || !res.cancelled) {
      setMsg((res && res.message) || "删除媒体失败", "bad");
      toast((res && res.message) || "删除媒体失败");
    }
    paintLibrary();
  }

  function bindLibrary() {
    var resumeBtn = $("lib-story-resume");
    if (resumeBtn) resumeBtn.onclick = function () {
      if (Game.UI && Game.UI.closeSheet) Game.UI.closeSheet();
      releaseLibraryUrls();
      openLayer();
    };

    var storyFile = $("lib-story-file");
    if (storyFile) storyFile.onchange = function () {
      var f = storyFile.files && storyFile.files[0];
      if (f) previewStoryFile(f);
    };
    var mediaFile = $("lib-media-file");
    if (mediaFile) mediaFile.onchange = function () {
      var f = mediaFile.files && mediaFile.files[0];
      if (f) importMediaFile(f);
    };

    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-confirm]"), function (b) {
      b.onclick = function () { confirmImportPreview(false); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-replace]"), function (b) {
      b.onclick = function () { confirmImportPreview(true); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-keep], [data-lib-story-cancel]"), function (b) {
      b.onclick = function () { lib.preview = null; paintLibrary(); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-view]"), function (b) {
      b.onclick = function () {
        var id = b.getAttribute("data-lib-story-view");
        lib.viewPackId = lib.viewPackId === id ? "" : id;
        paintLibrary();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-toggle]"), function (b) {
      b.onclick = function () { togglePack(b.getAttribute("data-lib-story-toggle")); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-remove]"), function (b) {
      b.onclick = function () { removePack(b.getAttribute("data-lib-story-remove")); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-start]"), function (b) {
      b.onclick = function () { startStory(b.getAttribute("data-lib-story-start")); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-story-export]"), function (b) {
      b.onclick = function () {
        var id = b.getAttribute("data-lib-story-export");
        var json = Game.StoryEngine.exportPack(id);
        if (!json) { setMsg("导出失败：未找到剧情包 " + id, "bad"); paintLibrary(); return; }
        var ok = downloadBlob(json, id + ".story.json", "application/json");
        setMsg(ok ? "已导出剧情包 JSON：" + id + ".story.json" : "导出失败：浏览器不支持下载", ok ? "ok" : "bad");
        paintLibrary();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-media-preview]"), function (b) {
      b.onclick = function () {
        var id = b.getAttribute("data-lib-media-preview");
        lib.previewMediaId = lib.previewMediaId === id ? "" : id;
        paintLibrary();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-lib-media-delete]"), function (b) {
      b.onclick = function () { removeMedia(b.getAttribute("data-lib-media-delete")); };
    });
  }

  /* 重开 / 导入存档后同步剧情层状态（不自动弹出新剧情） */
  function onStateChanged() {
    var wasVisible = layerVisible();
    releaseHostMedia();
    var active = !!(Game.StoryEngine && Game.StoryEngine.isActive(Game.State.get()));
    if (active && wasVisible) {
      renderActive();
    } else {
      if (els.layer) els.layer.classList.add("hidden");
      syncResumeButton();
    }
  }

  return {
    STORY_UI_VERSION: STORY_UI_VERSION,
    init: init,
    resume: resume,
    openLayer: openLayer,
    closeLayer: closeLayer,
    renderActive: renderActive,
    openLibrary: openLibrary,
    onStateChanged: onStateChanged,
    releaseLibraryUrls: releaseLibraryUrls,
    releaseHostMedia: releaseHostMedia
  };
})();
