/* 界面 —— 只负责画出来和收点击，规则一律交给 Scheduler / Phone / Tasks
 *
 * 布局参考（阶段三）：
 *   顶栏：品牌 + 第几天/时段/地点 + 数值 + 模式 + 任务/日志/调试/设置
 *   上半：左边街区地图（点地点前往），右边当前场景图 + 场景信息 / 本场事件 / 结束本场
 *   下半：左边频道列表（大世界 + 每个角色各自的微信私聊），右边对话区
 *     - 大世界：完整 RP（旁白、动作、台词、系统提示都在这里），底部是说话框 + 私下对某人说
 *     - 微信私聊：手机短消息，只有台词（左右气泡），不消耗时段、不改数值
 */
window.Game = window.Game || {};

Game.UI = (function () {
  "use strict";

  var els = {};
  var busy = false;
  var lastReq = null;
  var lastReqWitnesses = null;
  var lastTurn = null;
  var retryNoThink = false;
  var live = null;             // 正在流式生成的回复 { mode:"world"|"phone", charId, reasoning:"", content:"" }
  var collapsedThoughts = {};  // 已折叠的「内心戏」key
  var thoughtTexts = {};       // key -> 原始思维链，复制用
  var currentSheet = null;
  var channel = "world";       // "world" | "p:<角色id>"
  var charEditId = null;       // 「角色卡」面板当前选中的角色
  var pendingImport = null;    // 待确认导入的角色卡 { card, avatar }
  var promptFilter = "all";    // 「提示词记录」面板的筛选
  var contentLibPreview = null; // 内容包导入预览 { raw, preview, fileName, error }
  var contentLibMsg = "";       // 内容库面板顶部提示
  var contentLibMsgKind = "mini";
  var contentLibBusy = false;
  var toastTimer = null;
  var drawerOpen = false;

  function $(id) { return document.getElementById(id); }

  function esc(str) {
    return String(str == null ? "" : str).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function short(str, n) {
    str = String(str || "");
    return str.length > n ? str.slice(0, n) + "…" : str;
  }

  // 多段文本：转义后把换行变成 <br>，保留大世界丰富回复的段落
  function multiText(str) {
    return esc(str).replace(/\r?\n/g, "<br>");
  }

  // 消息正文统一走渲染管线：默认纯文本转义 + 换行；以后注册正则/高级渲染规则即可生效
  function renderBody(r, mode) {
    if (Game.Render && Game.Render.render) {
      var raw = (r && r.raw != null && r.raw !== "") ? r.raw : (r ? r.text : "");
      return Game.Render.render(raw, {
        mode: mode || "world",
        kind: r ? r.kind : "",
        speaker: r ? r.speaker : "",
        chatId: r ? (r.chatId || "scene") : "scene",
        record: r
      });
    }
    return multiText(r ? r.text : "");
  }

  // 爱心图标：内心戏 / 思考中
  function heartSVG() {
    return '<svg class="heart-ic" viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="M12 21.2s-7.2-4.4-9.5-8.8C.8 8.7 2.7 4.8 6.5 4.4c2.2-.25 4.1.9 5.5 2.9 1.4-2 3.3-3.15 5.5-2.9 3.8.4 5.7 4.3 4 8-2.3 4.4-9.5 8.8-9.5 8.8z"/>' +
      '</svg>';
  }

  // 已完成的回复：可折叠的「内心戏」块，带复制按钮；样式参考截图
  function thoughtHTML(text, key) {
    if (!text) return "";
    thoughtTexts[key] = String(text);
    var closed = !!collapsedThoughts[key];
    return '<div class="inner-drama' + (closed ? ' collapsed' : '') + '" data-thought-key="' + esc(key) + '">' +
      '<div class="inner-head"><button type="button" class="inner-toggle" aria-expanded="' + (!closed) + '">' +
      heartSVG() + '<span class="inner-title">内心戏</span><span class="inner-chev">▾</span></button>' +
      '<button type="button" class="inner-copy" title="复制完整思维链">复制</button></div>' +
      '<div class="inner-text">' + multiText(text) + '</div></div>';
  }

  // 流式生成中：爱心跳动 + 实时思维链 + 实时正文
  function liveThoughtHTML(lv) {
    var text = lv.reasoning ? multiText(lv.reasoning) : '<span class="think-wait">正在思考…</span>';
    return '<div class="inner-drama live" id="live-drama" data-thought-key="live">' +
      '<div class="inner-head"><span class="inner-toggle static">' + heartSVG() +
      '<span class="inner-title">内心戏</span><span class="inner-chev">▾</span></span></div>' +
      '<div class="inner-text" id="live-thought">' + text + '</div></div>';
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "readonly");
    ta.style.position = "fixed"; ta.style.left = "-9999px"; ta.style.top = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyText(text, btn) {
    function done() {
      if (!btn) return;
      var old = btn.getAttribute("data-old") || btn.textContent || "复制";
      btn.setAttribute("data-old", old);
      btn.textContent = "已复制";
      setTimeout(function () { if (btn) btn.textContent = old; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { if (fallbackCopy(text)) done(); });
    } else if (fallbackCopy(text)) done();
  }

  // 给当前面板里所有「内心戏」块绑定折叠/复制（每次 innerHTML 重建后调用）
  function bindThoughtBlocks(root) {
    root = root || document;
    Array.prototype.forEach.call(root.querySelectorAll(".inner-drama:not(.live)"), function (box) {
      var key = box.getAttribute("data-thought-key");
      var toggle = box.querySelector(".inner-toggle");
      if (toggle) toggle.onclick = function () {
        var closed = box.classList.toggle("collapsed");
        if (closed) collapsedThoughts[key] = true; else delete collapsedThoughts[key];
        toggle.setAttribute("aria-expanded", String(!closed));
      };
      var cp = box.querySelector(".inner-copy");
      if (cp) cp.onclick = function () { copyText(thoughtTexts[key] || "", cp); };
    });
  }

  // 大世界流式展示：元数据标记及其后的内容不显示给玩家；微信模式保持原样
  function liveVisibleText(lv) {
    if (!lv) return "";
    if (lv.mode === "world" && Game.Model && Game.Model.streamVisibleText) return Game.Model.streamVisibleText(lv.content || "");
    return lv.content || "";
  }

  // 流式增量到达时只更新正在生成的块，不重建整个对话区
  function updateLiveDom() {
    if (!live) return;
    var drama = $("live-drama");
    var th = $("live-thought");
    var ct = $("live-content");
    var vis = liveVisibleText(live);
    if (th) th.innerHTML = live.reasoning ? multiText(live.reasoning) : '<span class="think-wait">正在思考…</span>';
    if (ct) ct.innerHTML = vis ? multiText(vis) : "";
    if (drama) drama.style.display = (vis && !live.reasoning) ? "none" : "";
    if (live.mode === "world") scrollBottom(); else scrollWxBottom();
  }

  function handleLiveDelta(d) {
    if (!live || !d) return;
    var delta = d.delta || "";
    if (!delta) return;
    if (d.type === "reasoning") live.reasoning += delta;
    else if (d.type === "content") live.content += delta;
    updateLiveDom();
  }

  function statName(k) {
    return (Game.State.statLabel && Game.State.statLabel(k)) || k;
  }

  // 角色关系数值的一句话（频道列表 / 微信标题用）：好感 3 · 信任 0
  function bondText(s, charId) {
    var cs = (s.charStats && s.charStats[charId]) || {};
    var defs = (GameData.rules && GameData.rules.characterStats) || {};
    return Object.keys(defs).filter(function (k) { return !defs[k].hidden; }).map(function (k) {
      return (defs[k].name || statName(k)) + " " + (cs[k] == null ? 0 : cs[k]);
    }).join(" · ");
  }

  function slotClock(slot) {
    return slot === "morning" ? "08:10" : (slot === "noon" ? "13:40" : "21:20");
  }

  function slotMood(slot) {
    return slot === "morning" ? "早晨" : (slot === "noon" ? "午后" : "夜里");
  }

  function shortNameOf(char) {
    var p = String(char.name || "").split("·");
    return p[p.length - 1] || char.name || "?";
  }

  function avatarHTML(idOrChar, cls) {
    var name = "?", key = "world";
    if (idOrChar === "player") { name = "你"; key = "player"; }
    else if (idOrChar === "narrator") { name = "旁"; key = "narrator"; }
    else if (idOrChar === "world") { name = "界"; key = "world"; }
    else if (typeof idOrChar === "string") {
      var c0 = Game.State.charById(idOrChar);
      name = c0 ? shortNameOf(c0).slice(0, 1) : idOrChar.slice(0, 1);
      key = idOrChar;
    } else if (idOrChar && idOrChar.id) {
      name = shortNameOf(idOrChar).slice(0, 1);
      key = idOrChar.id;
    }
    var av = "";
    try { if (Game.State.charAvatar && key !== "player" && key !== "world" && key !== "narrator") av = Game.State.charAvatar(key); } catch (e) { av = ""; }
    if (av) {
      return '<span class="avatar avatar-photo av-' + esc(key) + (cls ? " " + cls : "") + '">' +
        '<img src="' + esc(av) + '" alt="' + esc(name) + '"></span>';
    }
    return '<span class="avatar av-' + esc(key) + (cls ? " " + cls : "") + '">' + esc(name) + '</span>';
  }

  function init() {
    els.day = $("hud-day");
    els.slot = $("hud-slot");
    els.place = $("hud-place");
    els.mode = $("hud-mode");
    els.stats = $("hud-stats");
    els.mapBox = $("map-box");
    els.mapNote = $("map-note");
    els.sceneArt = $("scene-art");
    els.sceneInfo = $("scene-info");
    els.channelList = $("channel-list");
    els.chatPanel = $("chat-panel");
    els.errorBar = $("error-bar");
    els.errorText = $("error-text");
    els.retry = $("btn-retry");
    els.toast = $("toast");
    els.overlay = $("overlay");
    els.sheetTitle = $("sheet-title");
    els.sheetBody = $("sheet-body");
    els.saveError = $("save-error");
    els.saveErrorText = $("save-error-text");
    els.appShell = $("app-shell");
    els.appCard = $("app");
    els.drawer = $("chan-drawer");
    els.drawerBackdrop = $("drawer-backdrop");
    els.drawerUnread = $("drawer-unread");
    els.drawerFootName = $("drawer-foot-name");
    els.drawerFootSub = $("drawer-foot-sub");

    $("btn-task").onclick = openTasks;
    $("btn-log").onclick = openLog;
    $("btn-debug").onclick = openDebug;
    $("btn-settings").onclick = openSettings;
    $("btn-retry").onclick = onRetry;
    $("sheet-close").onclick = closeSheet;
    $("btn-drawer").onclick = openDrawer;
    $("drawer-close").onclick = closeDrawer;
    var pf = $("drawer-profile");
    if (pf) pf.onclick = openProfile;
    if ($("btn-characters")) $("btn-characters").onclick = function () { openCharacters(); };
    if ($("btn-prompts")) $("btn-prompts").onclick = function () { openPrompts(); };
    els.drawerBackdrop.onclick = closeDrawer;
    // 抽屉打开时，点主卡片（右移露出来的那一截）也能收起
    els.appCard.addEventListener("click", function (e) {
      if (!drawerOpen) return;
      e.preventDefault();
      e.stopPropagation();
      closeDrawer();
    }, true);
    if (els.saveError) {
      $("save-error-retry").onclick = function () {
        Game.State.retrySave();
        toast("正在重新保存……");
      };
      $("save-error-export").onclick = function () {
        try { Game.Debug.exportSave(); } catch (e) { toast("导出失败：" + (e && e.message || e)); }
      };
    }
    els.overlay.addEventListener("click", function (e) {
      if (e.target === els.overlay) closeSheet();
    });

    // Esc 收起抽屉
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && drawerOpen) closeDrawer();
    });

    // 触摸手势：左边缘向右滑打开抽屉，抽屉打开时向左滑收起
    var touchX = 0, touchY = 0;
    els.appShell.addEventListener("touchstart", function (e) {
      var t = e.touches[0];
      if (!t) return;
      touchX = t.clientX; touchY = t.clientY;
    }, { passive: true });
    els.appShell.addEventListener("touchend", function (e) {
      var t = e.changedTouches[0];
      if (!t) return;
      var dx = t.clientX - touchX, dy = t.clientY - touchY;
      if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;
      if (!drawerOpen && touchX < 30 && dx > 60) openDrawer();
      else if (drawerOpen && dx < -60) closeDrawer();
    }, { passive: true });

    render();
    showSaveError(Game.State.saveError());
  }

  /* 存档失败横幅：msg 为空就收起 */
  function showSaveError(msg) {
    if (!els.saveError) return;
    if (!msg) {
      els.saveError.classList.add("hidden");
      return;
    }
    els.saveErrorText.textContent = "⚠ 存档没保存成功：" + msg + "（已改动的进度还在这一页里，别急着关）";
    els.saveError.classList.remove("hidden");
  }

  /* ---------- 左侧频道抽屉 ---------- */

  function openDrawer() {
    drawerOpen = true;
    if (els.appShell) els.appShell.classList.add("drawer-open");
    if (els.drawer) els.drawer.setAttribute("aria-hidden", "false");
  }

  function closeDrawer() {
    drawerOpen = false;
    if (els.appShell) els.appShell.classList.remove("drawer-open");
    if (els.drawer) els.drawer.setAttribute("aria-hidden", "true");
  }

  /* ---------- 渲染 ---------- */

  function render() {
    var s = Game.State.get();
    els.day.textContent = "第" + s.day + "天";
    els.slot.textContent = slotMood(Game.State.slotName());
    els.place.textContent = Game.State.placeName(s.place);
    var clock = $("tb-clock");
    if (clock) clock.textContent = slotClock(Game.State.slotName());
    els.mode.textContent = s.settings.mock ? "模拟" : "真实";
    els.mode.classList.toggle("real", !s.settings.mock);
    var pending = Game.Tasks.list(s).filter(function (t) { return t.status === "open"; }).length;
    var taskBtn = $("btn-task");
    if (taskBtn) taskBtn.textContent = pending ? "任务（" + pending + "）" : "任务";
    if (els.drawerFootName) els.drawerFootName.textContent = "你 · 第" + s.day + "天 " + slotMood(Game.State.slotName());
    if (els.drawerFootSub) els.drawerFootSub.textContent = Game.State.placeName(s.place) + " · 第一章 拾光";
    if (els.drawerUnread) {
      var unread = Game.Phone.unreadTotal(s) || 0;
      if (unread > 0) {
        els.drawerUnread.textContent = unread > 99 ? "99+" : String(unread);
        els.drawerUnread.classList.remove("hidden");
      } else {
        els.drawerUnread.classList.add("hidden");
      }
    }

    renderStats(s);
    renderStage(s);
    renderChannelList(s);
    renderChatPanel(s);
  }

  // 顶栏只显示玩家数值里标了 hud:true 的（现在就是体力、压力）；角色的好感/信任在频道列表和「我的档案」里看
  function renderStats(s) {
    var defs = (GameData.rules && GameData.rules.playerStats) || {};
    var keys = Object.keys(defs).filter(function (k) {
      var def = defs[k] || {};
      return def.hud && !def.hidden && (def.type || "number") === "number";
    });
    els.stats.innerHTML = keys.map(function (k) {
      var def = defs[k] || {};
      var hi = def.max != null ? def.max : GameData.rules.clamp[1];
      var raw = (s.playerStats && s.playerStats[k]) || 0;
      var pct = hi > 0 ? Math.max(0, Math.min(100, Math.round(raw / hi * 100))) : 0;
      return '<span class="hstat" title="' + esc(statName(k)) + ' ' + raw + '/' + hi + '">' +
        '<span class="hstat-name">' + esc(statName(k)) + '</span>' +
        '<span class="hstat-bar"><i class="' + k + '" style="width:' + pct + '%"></i></span>' +
        '<span class="hstat-num">' + raw + '</span></span>';
    }).join("");
  }

  /* ---------- 场景插画（每个地点一张内联 SVG） ---------- */

  function sceneArtSVG(placeId, slot) {
    var night = slot === "evening";
    var sky = night ? "#10131f" : (slot === "noon" ? "#3a4a63" : "#26344a");
    var warm = night ? "#ffcf8a" : "#ffe3b0";
    var body;
    if (placeId === "home") {
      body = [
        '<rect x="0" y="0" width="640" height="320" fill="#1c1f28"/>',
        '<rect x="0" y="215" width="640" height="105" fill="#15171e"/>',
        '<rect x="330" y="42" width="230" height="150" rx="4" fill="' + sky + '" stroke="#3a3f4b" stroke-width="4"/>',
        '<line x1="445" y1="42" x2="445" y2="192" stroke="#3a3f4b" stroke-width="4"/>',
        '<line x1="330" y1="117" x2="560" y2="117" stroke="#3a3f4b" stroke-width="4"/>',
        '<rect x="352" y="150" width="22" height="26" fill="#2b3550"/><rect x="392" y="138" width="18" height="38" fill="#2b3550"/>',
        '<rect x="470" y="142" width="28" height="34" fill="#2b3550"/><rect x="512" y="158" width="18" height="18" fill="#2b3550"/>',
        '<rect x="60" y="60" width="8" height="160" fill="#2a2d36"/>',
        '<path d="M30 96 L98 96 L114 132 L14 132 Z" fill="' + warm + '" opacity="0.9"/>',
        '<circle cx="64" cy="150" r="7" fill="#ffe9c0" opacity="0.9"/>',
        '<rect x="120" y="196" width="210" height="16" rx="3" fill="#2a2e39"/>',
        '<rect x="140" y="212" width="10" height="52" fill="#23262f"/><rect x="300" y="212" width="10" height="52" fill="#23262f"/>',
        '<rect x="152" y="152" width="40" height="46" rx="4" fill="#3a4a6b"/><rect x="160" y="160" width="24" height="22" fill="#6d8fd0" opacity="0.5"/>',
        '<ellipse cx="252" cy="186" rx="26" ry="10" fill="#2f3440"/><path d="M232 182 q20 -22 40 0" fill="none" stroke="#3d4350" stroke-width="4"/>',
        '<rect x="330" y="196" width="240" height="16" rx="3" fill="#262a34"/>',
        '<path d="M420 196 q40 -36 80 0" fill="#30343f"/>',
        '<text x="38" y="300" fill="#5c6474" font-size="14">冰箱在响，窗外是别人的空调外机。</text>'
      ].join("");
    } else if (placeId === "company") {
      body = [
        '<rect x="0" y="0" width="640" height="320" fill="#171b24"/>',
        '<rect x="0" y="30" width="640" height="140" fill="' + sky + '"/>',
        '<rect x="20" y="86" width="52" height="84" fill="#1d2740"/><rect x="86" y="58" width="44" height="112" fill="#22304d"/>',
        '<rect x="146" y="96" width="60" height="74" fill="#1d2740"/><rect x="230" y="44" width="48" height="126" fill="#22304d"/>',
        '<rect x="300" y="78" width="70" height="92" fill="#1d2740"/><rect x="392" y="54" width="52" height="116" fill="#22304d"/>',
        '<rect x="466" y="92" width="64" height="78" fill="#1d2740"/><rect x="552" y="66" width="48" height="104" fill="#22304d"/>',
        '<line x1="0" y1="170" x2="640" y2="170" stroke="#2b3140" stroke-width="6"/>',
        '<rect x="0" y="176" width="640" height="144" fill="#141821"/>',
        '<rect x="44" y="204" width="220" height="14" rx="3" fill="#2c3342"/><rect x="58" y="218" width="8" height="56" fill="#232936"/><rect x="242" y="218" width="8" height="56" fill="#232936"/>',
        '<rect x="110" y="160" width="92" height="54" rx="4" fill="#10141c" stroke="#374257" stroke-width="3"/><rect x="120" y="170" width="72" height="6" fill="#4d5f80"/><rect x="120" y="182" width="52" height="5" fill="#39475f"/>',
        '<rect x="352" y="210" width="230" height="14" rx="3" fill="#2c3342"/><rect x="368" y="224" width="8" height="50" fill="#232936"/><rect x="558" y="224" width="8" height="50" fill="#232936"/>',
        '<rect x="430" y="166" width="92" height="54" rx="4" fill="#10141c" stroke="#374257" stroke-width="3"/><rect x="440" y="176" width="72" height="6" fill="#4d5f80"/><rect x="440" y="188" width="40" height="5" fill="#39475f"/>',
        '<rect x="288" y="56" width="150" height="82" rx="3" fill="#20283a" stroke="#374257" stroke-width="2"/>',
        '<line x1="306" y1="78" x2="410" y2="78" stroke="#7aa2f7" stroke-width="3" opacity="0.7"/><line x1="306" y1="96" x2="388" y2="96" stroke="#55688f" stroke-width="3"/>',
        '<text x="38" y="300" fill="#5c6474" font-size="14">开放工位，键盘声没停过，白板上还留着上周的字。</text>'
      ].join("");
    } else {
      body = [
        '<rect x="0" y="0" width="640" height="320" fill="#1d1a16"/>',
        '<rect x="0" y="0" width="640" height="150" fill="' + sky + '"/>',
        '<rect x="26" y="40" width="250" height="116" rx="4" fill="#2a231c" stroke="#4a3b2c" stroke-width="4"/>',
        '<rect x="414" y="40" width="210" height="116" rx="4" fill="' + sky + '" stroke="#4a3b2c" stroke-width="4"/>',
        '<line x1="519" y1="40" x2="519" y2="156" stroke="#4a3b2c" stroke-width="4"/>',
        '<rect x="440" y="112" width="24" height="44" fill="#2b3550"/><rect x="540" y="102" width="18" height="54" fill="#2b3550"/>',
        '<rect x="0" y="156" width="640" height="164" fill="#17130f"/>',
        // chalkboard
        '<rect x="50" y="60" width="190" height="76" rx="4" fill="#20312a" stroke="#6b5335" stroke-width="5"/>',
        '<text x="112" y="94" fill="#e9e2cf" font-size="26" font-family="serif" letter-spacing="4">拾光</text>',
        '<text x="76" y="120" fill="#b9c7b6" font-size="12" letter-spacing="2">CAFE · SINCE 2014</text>',
        // hanging lamps
        '<line x1="200" y1="0" x2="200" y2="70" stroke="#3a2f23" stroke-width="3"/><path d="M172 96 L228 96 L214 70 L186 70 Z" fill="' + warm + '"/>',
        '<line x1="520" y1="0" x2="520" y2="62" stroke="#3a2f23" stroke-width="3"/><path d="M494 88 L546 88 L534 62 L506 62 Z" fill="' + warm + '"/>',
        '<circle cx="200" cy="112" r="26" fill="' + warm + '" opacity="0.13"/><circle cx="520" cy="104" r="24" fill="' + warm + '" opacity="0.13"/>',
        // counter
        '<rect x="0" y="212" width="640" height="22" fill="#3a2b1d"/><rect x="0" y="234" width="640" height="86" fill="#2a1f15"/>',
        '<rect x="70" y="170" width="70" height="42" rx="4" fill="#4c5866"/><rect x="84" y="182" width="42" height="8" fill="#8a99ab"/>',
        '<rect x="230" y="180" width="26" height="32" rx="4" fill="#d9d2c3"/><ellipse cx="243" cy="180" rx="13" ry="4" fill="#6b4a2e"/>',
        '<rect x="268" y="186" width="20" height="26" rx="3" fill="#c9c2b3"/><ellipse cx="278" cy="186" rx="10" ry="3" fill="#6b4a2e"/>',
        '<rect x="450" y="150" width="70" height="62" rx="5" fill="#5a4632"/><circle cx="485" cy="176" r="10" fill="#2b2118"/>',
        '<text x="38" y="300" fill="#7a6b58" font-size="14">吧台对着街，下午的光很好，磨豆机偶尔响一下。</text>'
      ].join("");
    }
    return '<svg class="art-svg" viewBox="0 0 640 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">' + body + '</svg>';
  }

  function mapNorm(v) {
    return (typeof v === "number" && isFinite(v) && v >= 0 && v <= 1) ? v : null;
  }

  function mapPixel(nx, ny) {
    return { x: 20 + nx * 260, y: 30 + ny * 120 };
  }

  function mapHash(str) {
    var h = 2166136261;
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
  }

  function mapPoints(s) {
    var used = [];
    var out = {};
    function tooClose(pt) {
      for (var i = 0; i < used.length; i++) {
        if (Math.abs(used[i].x - pt.x) < 26 && Math.abs(used[i].y - pt.y) < 22) return true;
      }
      return false;
    }
    var noCoord = [];
    (GameData.places || []).forEach(function (p) {
      if (!p || !p.id) return;
      var mp = (p.map && typeof p.map === "object") ? p.map : {};
      var nx = mapNorm(mp.x), ny = mapNorm(mp.y);
      if (nx != null && ny != null) {
        var pt = mapPixel(nx, ny);
        out[p.id] = pt;
        used.push(pt);
      } else {
        noCoord.push(p);
      }
    });
    var cols = 5, rows = 3;
    var slots = [];
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        slots.push(mapPixel(0.10 + c * 0.20, 0.16 + r * 0.33));
      }
    }
    noCoord.forEach(function (p) {
      var start = mapHash(p.id) % slots.length;
      var chosen = null;
      for (var k = 0; k < slots.length; k++) {
        var cand = slots[(start + k) % slots.length];
        if (!tooClose(cand)) { chosen = cand; break; }
      }
      if (!chosen) {
        for (var t = 0; t < 200; t++) {
          var nx = (mapHash(p.id + ":x:" + t) % 997) / 996;
          var ny = (mapHash(p.id + ":y:" + t) % 991) / 990;
          var pt2 = mapPixel(0.06 + nx * 0.88, 0.12 + ny * 0.74);
          if (!tooClose(pt2)) { chosen = pt2; break; }
        }
      }
      if (!chosen) chosen = mapPixel(0.5, 0.5);
      out[p.id] = chosen;
      used.push(chosen);
    });
    return out;
  }

  function storyRunning(s) {
    if (!Game.StoryEngine || typeof Game.StoryEngine.getActive !== "function") return false;
    try {
      var run = Game.StoryEngine.getActive(s);
      return !!(run && run.status === "running");
    } catch (e) { return false; }
  }

  function mapSVG(s) {
    var storyActive = storyRunning(s);
    var locked = Game.Scheduler.sceneLocked(s) || !!s.activeInteraction || busy || storyActive;
    var pts = mapPoints(s);
    var html = '<svg class="map-svg" viewBox="0 0 300 190" preserveAspectRatio="xMidYMid meet">';
    html += '<defs><linearGradient id="mg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d2331"/><stop offset="1" stop-color="#141926"/></linearGradient></defs>';
    html += '<rect x="4" y="4" width="292" height="182" rx="12" fill="url(#mg)" stroke="#2b3548"/>';
    // 河 / 街区色块
    html += '<path d="M4 120 C 80 104, 160 150, 296 118 L296 178 Q296 186 288 186 L12 186 Q4 186 4 178 Z" fill="#16202e" opacity="0.9"/>';
    html += '<path d="M20 70 L120 40 L160 76 L60 108 Z" fill="#222b3d" opacity="0.8"/>';
    html += '<path d="M150 60 L280 46 L284 104 L170 120 Z" fill="#222b3d" opacity="0.8"/>';
    html += '<path d="M40 120 L180 128 L150 172 L30 162 Z" fill="#222b3d" opacity="0.7"/>';
    // 路
    html += '<path d="M20 30 C 80 78, 170 88, 282 150" fill="none" stroke="#39465e" stroke-width="2.5" stroke-dasharray="6 5"/>';
    html += '<path d="M78 58 C 92 90, 100 110, 104 142" fill="none" stroke="#39465e" stroke-width="2" stroke-dasharray="5 5"/>';
    html += '<path d="M205 82 C 160 104, 130 122, 104 142" fill="none" stroke="#39465e" stroke-width="2" stroke-dasharray="5 5"/>';
    (GameData.places || []).forEach(function (p) {
      if (!p || !p.id) return;
      var pt = pts[p.id] || mapPixel(0.5, 0.5);
      var here = p.id === s.place;
      var disabled = here || s.actionUsed || locked || busy;
      var cls = "hotspot" + (here ? " here" : "") + (disabled ? " disabled" : "");
      var title = here ? "你就在这里" : (storyActive ? "专属剧情进行中，不能切换地点" : (locked ? "这一场还没结束，不能换地点" : (s.actionUsed ? "本时段已经行动过了" : "前往" + p.name)));
      html += '<g class="' + cls + '" data-go="' + esc(p.id) + '" data-place-x="' + esc(pt.x) + '" data-place-y="' + esc(pt.y) + '">' +
        '<title>' + esc(title) + '</title>' +
        '<circle cx="' + pt.x + '" cy="' + pt.y + '" r="17" class="hs-halo"/>' +
        '<circle cx="' + pt.x + '" cy="' + pt.y + '" r="9" class="hs-dot"/>' +
        '<text x="' + pt.x + '" y="' + (pt.y + 30) + '" text-anchor="middle" class="hs-label">' + esc(p.name || p.id) + '</text>' +
        '</g>';
    });
    html += '<text x="286" y="26" text-anchor="end" class="map-compass">N ↑</text>';
    html += '</svg>';
    return html;
  }

  function renderStage(s) {
    var p = Game.State.placeById(s.place);
    var slot = Game.State.slotName();
    var present = Game.State.presentChars();
    var storyActive = storyRunning(s);

    // 街区地图
    els.mapBox.innerHTML = mapSVG(s);
    Array.prototype.forEach.call(els.mapBox.querySelectorAll(".hotspot"), function (g) {
      g.onclick = function () { if (storyRunning(s)) return; onTravel(g.getAttribute("data-go")); };
    });
    var locked = Game.Scheduler.sceneLocked(s);
    var note;
    if (storyActive) note = "专属剧情进行中，不能切换地点";
    else if (locked) note = "这一场还没结束，不能换地点";
    else if (s.activeInteraction) note = "当前互动还没结束，聊完或点「结束本场」再换地点";
    else if (s.actionUsed) note = "本时段已经行动过了，点「结束本场」把这个时段过掉";
    else note = "点地图上的地点前往（每移动一次算本时段行动）";
    els.mapNote.textContent = note;

    // 场景图
    els.sceneArt.innerHTML = sceneArtSVG(s.place, slot);

    var html = '';
    html += '<div class="sc-head">' +
      '<div><div class="sc-title">' + esc(p ? p.name : s.place) + '</div>' +
      '<div class="sc-tags"><span class="tag">第' + s.day + '天 · ' + slotMood(slot) + ' ' + slotClock(slot) + '</span>' +
      '<span class="tag">' + esc(p ? p.ambient : "") + '</span></div></div>' +
      '<div class="people">' + (present.length
        ? present.map(function (c) { return '<span class="person">' + avatarHTML(c, "sm") + esc(c.name) + '</span>'; }).join("")
        : '<span class="person none">这里只有你</span>') + '</div>' +
      '</div>';

    // 场景中：先把"现在在演什么、后面还排着几场"写清楚
    if (s.active.length) {
      var ev0 = Game.Scheduler.byId(s.active[0].eventId);
      var scTitle = Game.Scheduler.evTitle(ev0) || "本场事件";
      var q = Game.Scheduler.queueInfo(s);
      html += '<div class="scene-live">' +
        '<div class="sl-row"><span class="sl-tag">场景中</span><span class="sl-title">' + esc(scTitle) + '</span></div>' +
        (q.left ? '<div class="sl-queue">本时段还排着 ' + q.left + ' 场' + (q.nextTitle ? '，下一场：' + esc(q.nextTitle) : "") + '</div>' : '') +
        '<div class="sl-lock">' + (storyActive
          ? '专属剧情进行中，固定场景已暂停；剧情结束前不能切换地点，也不能结束本场。'
          : '本场结束前不能换地点，也不能推进时段。聊完点「结束本场」结算' + (q.left ? '，接着演下一场' : '') + '。') + '</div>' +
        '</div>';
    }

    s.active.forEach(function (a) {
      var ev = Game.Scheduler.byId(a.eventId);
      if (ev) html += cardHTML(ev);
    });

    if (storyActive) {
      html += '<div class="hint">专属剧情进行中：请继续上方剧情内容，剧情结束前不能切换地点，也不能结束本场。</div>';
    }

    if (!s.active.length && !storyActive) {
      // 任务系统：有待回应的邀约 / 已经答应的约定
      var allTasks = Game.Tasks.list(s);
      var openT = allTasks.filter(function (t) { return t.status === "open"; });
      if (openT.length) {
        html += '<div class="hint">📨 待回应的邀约：「' + esc(openT[0].title) + '」' +
          (openT.length > 1 ? ' 等 ' + openT.length + ' 条' : '') + ' — 点顶栏「任务」接受或拒绝。</div>';
      }
      var accT = allTasks.filter(function (t) { return t.status === "accepted"; });
      if (accT.length) {
        html += '<div class="hint">已答应：' + accT.map(function (t) {
          var ev = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
          return esc(t.title) + (ev ? '（' + esc(Game.Tasks.placeSlotText(ev)) + '）' : '');
        }).join('；') + '</div>';
      }
      var hint;
      if (s.actionUsed) hint = "本时段已经行动过了。点「结束本场」把这个时段过掉。";
      else if (present.length) hint = "本场没有事件。可以聊两句，也可以点地图换个地方。";
      else hint = "这里没人。点地图去别处，或点「结束本场」直接过掉这个时段。";
      html += '<div class="hint">' + esc(hint) + '</div>';
    }

    var endDisabled = busy || storyActive;
    html += '<div class="sc-actions"><button id="btn-end"' + (locked ? ' class="primary"' : '') + (endDisabled ? ' disabled' : '') + (storyActive ? ' title="专属剧情进行中，不能结束本场"' : '') + '>结束本场</button></div>';
    els.sceneInfo.innerHTML = html;
    $("btn-end").onclick = function () {
      if (storyRunning(Game.State.get())) return;
      return onEnd();
    };
  }

  function endText(ev) {
    var e = ev.endWhen;
    if (!e) return "本场结束即算完成";
    var parts = [];
    if (e.minTurns != null) parts.push("至少说 " + e.minTurns + " 轮");
    if (e.said && e.said.length) parts.push("提到「" + e.said.join("／") + "」");
    if (e.stats) {
      Object.keys(e.stats).forEach(function (k) {
        parts.push(statName(k) + " " + Game.Scheduler.cmpText(e.stats[k]));
      });
    }
    if (e.charStats) {
      Object.keys(e.charStats).forEach(function (cid) {
        var one = e.charStats[cid] || {};
        Object.keys(one).forEach(function (k) {
          parts.push(Game.State.charName(cid) + " " + statName(k) + " " + Game.Scheduler.cmpText(one[k]));
        });
      });
    }
    return "完成条件：" + parts.join("；");
  }

  function cardHTML(ev) {
    var who = (ev.speakers || []).map(function (id) { return Game.State.charName(id); }).join("、");
    var title = Game.Scheduler.evTitle(ev);
    return '<div class="card-ev t-' + ev.type + '">' +
      '<div class="ev-head"><span class="badge t-' + ev.type + '">' + (Game.Scheduler.TYPE_LABEL[ev.type] || ev.type) + '</span>' +
      '<span class="mini">' + esc(ev.id) + '</span></div>' +
      '<div class="ev-goal">' + esc(title) + '</div>' +
      '<div class="ev-meta">' + esc(endText(ev)) + (who ? " · " + esc(who) : "") + '</div>' +
      '</div>';
  }

  /* ---------- 频道列表：大世界 + 每个角色的微信 ---------- */

  function renderChannelList(s) {
    var html = '';
    // 大世界
    var sceneEntries = s.log.filter(function (r) { return (r.chatId || "scene") === "scene"; });
    var lastScene = null;
    for (var i = sceneEntries.length - 1; i >= 0; i--) {
      var r = sceneEntries[i];
      if (r.kind === "say" || r.kind === "narrator" || r.kind === "summary") { lastScene = r; break; }
    }
    var worldPreview = lastScene ? short((lastScene.kind === "say" ? (lastScene.speaker === "player" ? "你：" : Game.State.charName(lastScene.speaker) + "：") : "") + String(lastScene.text || "").replace(/\s+/g, " "), 22) : "当前地点：所有在场的人都听得到";
    html += '<div class="chan' + (channel === "world" ? " active" : "") + '" data-chan="world">' +
      avatarHTML("world", "chan-av") +
      '<div class="chan-main"><div class="chan-top"><span class="chan-name">大世界</span><span class="chan-tag">公共频道</span></div>' +
      '<div class="chan-sub">' + esc(worldPreview) + '</div></div></div>';

    // 每个角色一个微信私聊
    var chans = Game.Phone.channels(s);
    chans.forEach(function (c) {
      var key = "p:" + c.char.id;
      var active = channel === key;
      var preview;
      if (!c.last) preview = "还没聊过 · 点开加微信";
      else preview = (c.last.speaker === "player" ? "你：" : "") + c.last.text;
      var tm = c.last ? ("第" + c.last.day + "天" + Game.State.SLOT_LABEL[c.last.slot]) : "";
      html += '<div class="chan' + (active ? " active" : "") + '" data-chan="' + esc(key) + '">' +
        avatarHTML(c.char, "chan-av") +
        '<div class="chan-main"><div class="chan-top"><span class="chan-name">' + esc(c.char.name) + '</span>' +
        '<span class="chan-time">' + esc(tm) + '</span></div>' +
        '<div class="chan-sub">' + esc(short(preview, 24)) + '</div>' +
        '<div class="chan-bond">' + esc(bondText(s, c.char.id)) + '</div></div>' +
        (c.unread ? '<span class="chan-unread">' + c.unread + '</span>' : '') + '</div>';
    });

    els.channelList.innerHTML = html;
    Array.prototype.forEach.call(els.channelList.querySelectorAll(".chan"), function (el) {
      el.onclick = function () {
        if (busy) return;
        var k = el.getAttribute("data-chan");
        if (k !== channel) {
          channel = k;
          if (k.indexOf("p:") === 0) {
            var cid = k.slice(2);
            var s2 = Game.State.get();
            var chat = Game.Phone.privateChatFor(s2, cid) || Game.Phone.createPrivate(s2, cid).chat;
            Game.Phone.markRead(s2, chat.id);
          }
          hideError();
        }
        closeDrawer();
        render();
      };
    });
  }

  function renderChatPanel(s) {
    if (channel.indexOf("p:") === 0) {
      renderWechatPanel(s, channel.slice(2));
      return;
    }
    renderWorldPanel(s);
  }

  /* ---------- 大世界：完整 RP ---------- */

  function perfFailureBarHTML(s) {
    var run = (Game.StoryEngine && typeof Game.StoryEngine.getActive === "function") ? Game.StoryEngine.getActive(s) : null;
    var perf = run && run.performance && typeof run.performance === "object" ? run.performance : null;
    var pend = perf && perf.pending && typeof perf.pending === "object" ? perf.pending : null;
    if (!pend || pend.status !== "failed") return "";
    var er = pend.error && typeof pend.error === "object" ? pend.error : {};
    var msg = er.message || er.code || "上一段演绎失败";
    var bid = typeof pend.batchId === "string" ? pend.batchId : "";
    var cancelNote = "取消本轮只放弃这次失败的模型演绎批次，不会删除已经写入聊天记录的玩家消息，也不会撤销已提交的剧情进度、动作状态和历史记录。";
    return '<div id="perf-fail-bar" class="perf-fail-bar">' +
      '<div id="perf-fail-text" class="perf-fail-text">' + esc(msg) +
      (bid ? ' <span class="perf-fail-bid">批次：' + esc(bid) + '</span>' : '') + '</div>' +
      '<div class="perf-fail-note">' + esc(cancelNote) + '</div>' +
      '<div class="perf-fail-actions">' +
      '<button id="btn-perf-retry" type="button"' + (busy ? " disabled" : "") + ' title="继续执行原来失败的这一批模型演绎，沿用原批次，不会重复写入玩家消息">重试演绎</button>' +
      '<button id="btn-perf-cancel" type="button"' + (busy ? " disabled" : "") + ' title="' + esc(cancelNote) + '">取消本轮</button>' +
      '</div></div>';
  }

  function renderWorldPanel(s) {
    var p = Game.State.placeById(s.place);
    var present = Game.State.presentChars();
    var head = '<div class="chead">' +
      avatarHTML("world", "chead-av") +
      '<div class="chead-main"><div class="chead-title">大世界 <span class="chead-tag">' + esc(p ? p.name : s.place) + ' · 第' + s.day + '天' + slotMood(Game.State.slotName()) + '</span></div>' +
      '<div class="chead-sub">公共频道 · 这里发生的一切都是当面 RP（旁白 / 动作 / 台词）；在场的人都能听见</div></div>' +
      '</div>';

    var failBar = perfFailureBarHTML(s);
    var html = head +
      '<div id="chat-scroll" class="chat-scroll"><div id="dialog" class="dialog"></div></div>' +
      failBar +
      '<div class="chat-foot">' +
      '<div id="chat-modes" class="chat-modes"></div>' +
      '<div class="composer"><input id="say-input" type="text" autocomplete="off" placeholder="输入对白、动作描写或旁白……">' +
      '<button id="btn-say">发送</button></div>' +
      '</div>';
    // 重建大世界面板前先释放上一帧气泡中登记的媒体对象 URL（旧 #dialog 即将被替换）
    if (Game.StoryCards && Game.StoryCards.releaseCardMedia) {
      try { Game.StoryCards.releaseCardMedia(els.chatPanel); } catch (e) { /* 忽略 */ }
    }
    els.chatPanel.innerHTML = html;

    fillDialog(s);
    fillChatModes(s);
    fillComposer(s);

    $("btn-say").onclick = onSay;
    var btnRetry = $("btn-perf-retry");
    if (btnRetry) btnRetry.onclick = onPerformanceRetry;
    var btnCancel = $("btn-perf-cancel");
    if (btnCancel) btnCancel.onclick = onPerformanceCancel;
    var input = $("say-input");
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        onSay();
      }
    });
    scrollBottom();
  }

  function messageAttrs(input, s) {
    if (!Game.Presentation || !Game.Presentation.messageData) return "";
    try {
      var d = Game.Presentation.messageData(input, { place: s && s.place });
      return ' data-message-id="' + esc(d.id) + '" data-message-type="' + esc(d.messageType) + '"' +
        ' data-speaker-id="' + esc(d.speakerId) + '" data-presentation-variant="' + esc(d.variant) + '"' +
        ' data-theme-id="' + esc(d.themeId) + '" data-resolved-theme-id="' + esc(d.resolvedThemeId || d.themeId) + '"' +
        ' data-background-id="' + esc(d.backgroundId) + '" data-background-source="' + esc(d.backgroundSource || "") + '"' +
        ' data-media-display="' + esc(d.mediaDisplay || "") + '"';
    } catch (e) { return ""; }
  }

  function storyTimeMeta(r) {
    return "第" + r.day + "天" + (Game.State.SLOT_LABEL[r.slot] || "") + " · " + Game.State.placeName(r.place) + " · " + slotClock(r.slot || "morning");
  }

  /* 旧记录（无 segments）沿用原 fillDialog 分支；新记录由 MessageView 统一渲染气泡与片段。 */
  function legacyDialogEntry(r, s) {
    var meta = storyTimeMeta(r);
    if (r.kind === "say") {
      var isPlayer = r.speaker === "player";
      var priv = (r.witnesses || []).length <= 1;
      if (isPlayer) {
        var pAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "dialogue", speakerId: "player", content: r.text, presentation: { variant: "player-dialogue" } }, s);
        return '<div class="msg player"' + pAttrs + '>' +
          '<div class="msg-main"><div class="msg-meta"><span class="m-time">' + esc(meta) + '</span>' +
          (priv ? '<span class="privtag">私下</span>' : '') + '</div>' +
          '<div class="body">' + renderBody(r, "world") + '</div></div>' + avatarHTML("player", "msg-av") + '</div>';
      }
      var cAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "dialogue", speakerId: r.speaker, content: r.text, presentation: { variant: "character-dialogue" } }, s);
      return '<div class="msg char"' + cAttrs + '>' + avatarHTML(r.speaker, "msg-av") +
        '<div class="msg-main"><div class="msg-meta"><span class="who">' + esc(Game.State.charName(r.speaker)) + '</span>' +
        (priv ? '<span class="privtag">私下</span>' : '') +
        '<span class="m-time">' + esc(meta) + '</span></div>' +
        thoughtHTML(r.thinking, "w" + r.seq) +
        '<div class="body">' + renderBody(r, "world") + '</div></div></div>';
    }
    if (r.kind === "inner") {
      var iAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "inner", speakerId: r.speaker, content: r.text, presentation: { variant: "inner" } }, s);
      return '<div class="msg inner"' + iAttrs + '>' + avatarHTML(r.speaker, "msg-av") +
        '<div class="msg-main"><div class="msg-meta"><span class="who">内心 · ' + esc(Game.State.charName(r.speaker)) + '</span>' +
        '<span class="privtag">只有自己知道</span><span class="m-time">' + esc(meta) + '</span></div>' +
        '<div class="body">' + renderBody(r, "world") + '</div></div></div>';
    }
    if (r.kind === "narrator") {
      var nAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "narration", speakerId: "narrator", content: r.text, presentation: { variant: "narrator" } }, s);
      return '<div class="msg narrator"' + nAttrs + '><div class="body">§ ' + renderBody(r, "world") + '</div></div>';
    }
    if (r.kind === "summary") {
      var suAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "summary", speakerId: "narrator", content: r.text, presentation: { variant: "summary" } }, s);
      return '<div class="msg summary"' + suAttrs + '><div class="who">旧版摘要</div><div class="body">' + renderBody(r, "world") + '</div></div>';
    }
    if (r.kind === "scene") {
      var evAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "event", speakerId: "narrator", content: r.text, presentation: { variant: "event" } }, s);
      return '<div class="msg event"' + evAttrs + '><div class="body">' + esc(r.text) + '</div></div>';
    }
    if (r.kind === "phone") {
      var phAttrs = messageAttrs({ id: "w" + (r.seq || ""), type: "system", speakerId: "narrator", content: r.text, presentation: { variant: "system" } }, s);
      return '<div class="msg sys"' + phAttrs + '><div class="body">' + esc(r.text) + '</div></div>';
    }
    return "";
  }

  function appendStoryPlayerInput(s, plan, text) {
    if (!Game.Memory || typeof Game.Memory.appendBatch !== "function") return { ok: false, code: "MEMORY_MISSING" };
    var bid = (plan && plan.batchId ? plan.batchId : "story") + ":player";
    var msg = {
      kind: "say", speakerId: "player", messageType: "dialogue",
      text: text, segments: [{ type: "text", content: text }],
      messageId: bid + ":0", batchId: bid,
      origin: plan && plan.origin ? plan.origin : null,
      witnesses: plan && Array.isArray(plan.witnesses) ? plan.witnesses : [],
      presentation: { variant: "player-dialogue", themeId: "default" }
    };
    return Game.Memory.appendBatch(s, {
      batchId: bid, origin: msg.origin, witnesses: msg.witnesses,
      messages: [msg]
    }, { batchId: bid, origin: msg.origin, witnesses: msg.witnesses });
  }

  /* 阶段 D.1：玩家输入进入正式日志是启动本轮演绎的前置事务。
   * 成功（含 DUPLICATE_BATCH 幂等）才允许 PerformanceRunner.run；
   * 失败则精确回滚 routePlayerInput 造成的动作状态变化，并返回恢复输入所需的信息。 */
  function beginStoryPerformanceInput(s, route, text) {
    var plan = route && route.plan ? route.plan : {};
    if (Game.PerformanceRunner && typeof Game.PerformanceRunner.preparePlayerPlanBatchId === "function") {
      try { Game.PerformanceRunner.preparePlayerPlanBatchId(s, plan); } catch (ePrep) { /* 批次 ID 避让失败不阻断原写入流程 */ }
    }
    var appendRes;
    try {
      appendRes = appendStoryPlayerInput(s, plan, text);
    } catch (e) {
      appendRes = { ok: false, code: "APPEND_ERROR", message: (e && e.message) || String(e) };
    }
    var duplicate = !!(appendRes && (appendRes.ok === true || appendRes.code === "DUPLICATE_BATCH"));
    if (duplicate) {
      return {
        ok: true, phase: "appended",
        duplicate: appendRes.code === "DUPLICATE_BATCH" || appendRes.duplicate === true,
        appendRes: appendRes
      };
    }
    var rolledBack = false;
    try {
      if (Game.StoryDirector && typeof Game.StoryDirector.rollbackPlayerInputActionState === "function") {
        rolledBack = Game.StoryDirector.rollbackPlayerInputActionState(s, route);
      }
    } catch (e2) { rolledBack = false; }
    var reason = (appendRes && (appendRes.message || appendRes.code)) || "未知错误";
    return {
      ok: false, phase: "append", code: (appendRes && appendRes.code) || "APPEND_FAILED",
      message: "玩家输入写入日志失败：" + reason,
      appendRes: appendRes || null, rolledBack: rolledBack, restoreText: text
    };
  }

  async function runStoryPerformanceInput(s, route, text, hooks) {
    hooks = hooks || {};
    var plan = route && route.plan ? route.plan : {};
    var prep = beginStoryPerformanceInput(s, route, text);
    if (!prep.ok) {
      if (typeof hooks.onAppendFailed === "function") hooks.onAppendFailed(prep);
      return prep;
    }
    if (typeof hooks.onAppendSuccess === "function") hooks.onAppendSuccess(prep);
    var runRes;
    try {
      runRes = await Game.PerformanceRunner.run(plan);
    } catch (e) {
      runRes = { ok: false, code: "RUN_FAILED", message: (e && e.message) || String(e) };
    }
    return { ok: !!(runRes && runRes.ok), phase: "run", prep: prep, runRes: runRes };
  }

  function ensureStoryBubbleAfterNode(s) {
    if (!Game.StoryDirector || typeof Game.StoryDirector.ensureStoryBubble !== "function") return null;
    var r = null;
    try { r = Game.StoryDirector.ensureStoryBubble(s); } catch (e) { return null; }
    if (r && r.created && Game.State && typeof Game.State.save === "function") {
      try { Game.State.save(); } catch (e2) { /* 保存错误由 State 横幅提示 */ }
    }
    return r;
  }

  /* 阶段 E0：自动开演的唯一 UI 入口（薄封装）。
   * 是否可开演、幂等/并发锁、连续节点衔接全部由 PerformanceRunner.ensureInitialTurn() 判断；
   * UI 只负责：启动后立即呈现 requesting 状态、错误/保存失败提示、旧节点气泡与刷新。 */
  function ensureInitialStoryPerformance(s) {
    s = s || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!s || !Game.PerformanceRunner || typeof Game.PerformanceRunner.ensureInitialTurn !== "function") {
      return Promise.resolve({ ok: true, skipped: true, reason: "NO_RUNNER" });
    }
    var pending;
    try {
      pending = Game.PerformanceRunner.ensureInitialTurn(s);
    } catch (e) {
      pending = Promise.resolve({ ok: false, code: "RUN_FAILED", message: (e && e.message) || String(e) });
    }
    // ensureInitialTurn 在遇到第一个 await 前已同步写入 requesting/pending 与 initialStart；
    // 这里立刻渲染一次，让输入框/发送按钮在请求期间保持禁用，同时保留已有聊天记录。
    try { render(); scrollBottom(); } catch (eRender) { /* UI 尚未初始化时由调用方稍后刷新 */ }
    return Promise.resolve(pending).then(function (res) {
      if (res && res.ok === false) {
        toast("剧情演绎失败：" + ((res.message || res.code) || "未知错误"));
      } else if (res && res.ok && res.runRes && res.runRes.saved === false) {
        toast("演绎已提交，但写入存档失败；请稍后在存档提示里重试保存");
      }
      ensureStoryBubbleAfterNode(s);
      render();
      scrollBottom();
      return res;
    }, function (e) {
      var out = { ok: false, code: "RUN_FAILED", message: (e && e.message) || String(e) };
      toast("剧情演绎失败：" + out.message);
      ensureStoryBubbleAfterNode(s);
      render();
      scrollBottom();
      return out;
    });
  }

  async function onPerformanceRetry() {
    if (busy) return null;
    var sNow = Game.State.get();
    var run = Game.StoryEngine && Game.StoryEngine.getActive ? Game.StoryEngine.getActive(sNow) : null;
    var perf = run && run.performance && typeof run.performance === "object" ? run.performance : null;
    if (!perf || !perf.pending || perf.pending.status !== "failed") {
      toast("当前没有可重试的失败演绎批次");
      render();
      scrollBottom();
      return null;
    }
    var inputBefore = $("say-input");
    var draft = inputBefore ? inputBefore.value : "";
    busy = true;
    live = null;
    hideError();
    var retryPromise;
    try {
      retryPromise = Promise.resolve(Game.PerformanceRunner.retry(sNow));
    } catch (e) {
      retryPromise = Promise.resolve({ ok: false, code: "RETRY_FAILED", message: (e && e.message) || String(e) });
    }
    render();
    scrollBottom();
    var retryRes = null;
    try {
      retryRes = await retryPromise;
      if (!retryRes || !retryRes.ok) {
        toast("重试失败：" + ((retryRes && (retryRes.message || retryRes.code)) || "未知错误"));
        ensureStoryBubbleAfterNode(sNow);
      } else {
        if (retryRes.saved === false) toast("演绎已提交，但写入存档失败；请稍后在存档提示里重试保存");
        await ensureInitialStoryPerformance(sNow);
      }
    } catch (e2) {
      toast("重试出错：" + ((e2 && e2.message) || e2));
      ensureStoryBubbleAfterNode(sNow);
    }
    busy = false;
    render();
    scrollBottom();
    var inputAfter = $("say-input");
    if (inputAfter) {
      inputAfter.value = draft;
      try { inputAfter.focus(); } catch (eFocus) { /* 忽略 */ }
    }
    return retryRes;
  }

  /* E0.1：取消失败批次的提示语义。saved === false 表示内存已取消但未落盘；
   * saved 缺失按旧兼容语义视为正常成功，不误报保存失败。 */
  function performanceCancelFeedback(cancelRes) {
    if (!cancelRes || cancelRes.ok !== true) {
      return { kind: "failed", message: "取消失败：" + ((cancelRes && (cancelRes.message || cancelRes.code)) || "未知错误") };
    }
    if (cancelRes.saved === false) {
      return {
        kind: "save_failed",
        message: "当前页面已取消这次失败批次，但存档写入失败。刷新后可能恢复原失败批次，请先检查存档保存状态。"
      };
    }
    return {
      kind: "ok",
      message: "已取消这次失败的模型演绎批次；已写入聊天记录的玩家消息、剧情进度和历史记录都保留。"
    };
  }

  async function onPerformanceCancel() {
    if (busy) return null;
    var sNow = Game.State.get();
    var run = Game.StoryEngine && Game.StoryEngine.getActive ? Game.StoryEngine.getActive(sNow) : null;
    var perf = run && run.performance && typeof run.performance === "object" ? run.performance : null;
    if (!perf || !perf.pending || perf.pending.status !== "failed") {
      toast("当前没有可取消的失败演绎批次");
      render();
      scrollBottom();
      return null;
    }
    var inputBefore = $("say-input");
    var draft = inputBefore ? inputBefore.value : "";
    busy = true;
    live = null;
    hideError();
    var cancelPromise;
    try {
      cancelPromise = Promise.resolve(Game.PerformanceRunner.cancel(sNow));
    } catch (e) {
      cancelPromise = Promise.resolve({ ok: false, code: "CANCEL_FAILED", message: (e && e.message) || String(e) });
    }
    render();
    scrollBottom();
    var cancelRes = null;
    try {
      cancelRes = await cancelPromise;
      toast(performanceCancelFeedback(cancelRes).message);
      ensureStoryBubbleAfterNode(sNow);
    } catch (e2) {
      toast("取消出错：" + ((e2 && e2.message) || e2));
      ensureStoryBubbleAfterNode(sNow);
    }
    busy = false;
    render();
    scrollBottom();
    var inputAfter = $("say-input");
    if (inputAfter) {
      inputAfter.value = draft;
      try { inputAfter.focus(); } catch (eFocus2) { /* 忽略 */ }
    }
    return cancelRes;
  }

  function onStoryStarted() {
    var s = Game.State.get();
    channel = "world";
    ensureStoryBubbleAfterNode(s);
    var pending = ensureInitialStoryPerformance(s);
    render();
    scrollBottom();
    if (pending && typeof pending.then === "function") {
      return pending.then(function (res) {
        render();
        scrollBottom();
        return res;
      }, function (e) {
        toast("剧情演绎失败：" + ((e && e.message) || e));
        render();
        scrollBottom();
        return { ok: false, message: (e && e.message) || String(e) };
      });
    }
    return pending;
  }

  function onStoryBubbleResult(res, info) {
    var s = Game.State.get();
    if (!res) return res;
    if (!res.ok) {
      var code = res.code || "";
      if (code === "STALE" || code === "STALE_CARD" || code === "STALE_BATCH" || code === "ALREADY_RESOLVED") {
        toast(res.message || "这张卡片已过期，请以最新消息为准");
        render();
        scrollBottom();
      }
      return res;
    }
    // 旧节点操作/交互提交已同步成功：先刷新界面，使旧气泡只读、新卡片或新演绎消息显示；
    // 随后交给统一入口判断是否需要（继续）自动开演；旧节点气泡补发保持幂等。
    ensureStoryBubbleAfterNode(s);
    render();
    scrollBottom();
    var pending = ensureInitialStoryPerformance(s);
    if (pending && typeof pending.then === "function") {
      return pending.then(function (r) {
        render();
        scrollBottom();
        return r && r.ok === false ? r : res;
      });
    }
    return res;
  }

  function fillDialog(s) {
    var box = $("dialog");
    if (!box) return;
    // 释放上一轮气泡中登记的媒体对象 URL；当前有效媒体会在渲染后重新加载
    if (Game.StoryCards && Game.StoryCards.releaseCardMedia) {
      try { Game.StoryCards.releaseCardMedia(box); } catch (e) { /* 忽略 */ }
    }
    var entries = s.log.filter(function (r) { return (r.chatId || "scene") === "scene"; }).slice(-60);
    var mvCtx = {
      s: s, playerName: (s.playerStats && s.playerStats.name) || "你",
      legacyRender: function (r) { return legacyDialogEntry(r, s); },
      onActionResult: onStoryBubbleResult
    };
    var html = entries.map(function (r) {
      if (Game.MessageView && typeof Game.MessageView.renderMessage === "function") {
        try { return Game.MessageView.renderMessage(r, mvCtx); } catch (e) { console.warn("消息渲染失败，已回退旧分支：", e); return legacyDialogEntry(r, s); }
      }
      return legacyDialogEntry(r, s);
    }).join("");

    // 正在流式生成的回复：玩家消息已显示，角色占位 + 实时思考/正文
    if (live && live.mode === "world") {
      html += '<div class="msg char live-msg">' + avatarHTML(live.charId, "msg-av") +
        '<div class="msg-main"><div class="msg-meta"><span class="who">' + esc(Game.State.charName(live.charId)) + '</span>' +
        '<span class="m-time">正在想…</span></div>' +
        liveThoughtHTML(live) +
        '<div class="body" id="live-content">' + (function () { var v = liveVisibleText(live); return v ? multiText(v) : ''; })() + '</div></div></div>';
    }

    // 上一句还能重新生成：只替换文本，不碰结算
    if (lastTurn) {
      var still = s.log.filter(function (r) { return r.seq === lastTurn.seq; })[0];
      if (still) html += '<div class="regen-row"><button id="btn-regen">↻ 重新生成这句</button></div>';
    }
    box.innerHTML = html;
    bindThoughtBlocks(box);
    if (Game.MessageView && typeof Game.MessageView.bindMessages === "function") {
      try { Game.MessageView.bindMessages(box, s, mvCtx); } catch (e) { console.warn("消息交互绑定失败：", e); }
      try {
        var mediaP = Game.MessageView.loadMedia(box, s, { mediaAccess: Game.MessageView.defaultMediaAccess() });
        if (mediaP && typeof mediaP.catch === "function") mediaP.catch(function () { /* 单条媒体失败已在气泡内显示占位 */ });
      } catch (e2) { /* 忽略 */ }
    }

    var rb = $("btn-regen");
    if (rb) rb.onclick = onRegen;
  }

  function fillChatModes(s) {
    var box = $("chat-modes");
    if (!box) return;
    var present = Game.State.presentChars();
    if (!present.length) { box.innerHTML = ""; return; }

    if (present.length < 2) {
      box.innerHTML = '<span class="mode-note">只有 ' + esc(present[0].name) +
        ' 在场，你说的话只有他听得到</span>';
      return;
    }

    var mode = (s.chat && s.chat.mode) === "private" ? "private" : "group";
    var html = '<button class="chip ' + (mode === "group" ? "active" : "") + '" data-mode="group">对在场所有人说</button>';
    present.forEach(function (c) {
      var on = mode === "private" && s.chat.target === c.id;
      html += '<button class="chip ' + (on ? "active" : "") + '" data-mode="private" data-target="' + c.id + '">私下对 ' + esc(c.name) + ' 说</button>';
    });
    var will = Game.Scheduler.previewSpeakers(s).map(function (c) { return c.name; });
    html += '<span class="mode-note">' + (will.length ? "本轮开口：" + esc(will.join(" → ")) : "本轮没人开口") + '</span>';

    box.innerHTML = html;
    Array.prototype.forEach.call(box.querySelectorAll("button"), function (btn) {
      btn.onclick = function () {
        if (busy) return;
        Game.Scheduler.setChat(s, btn.getAttribute("data-mode"), btn.getAttribute("data-target"));
        render();
      };
    });
  }

  function fillComposer(s) {
    var input = $("say-input"), btn = $("btn-say");
    if (!input || !btn) return;
    var insp = (Game.StoryDirector && Game.StoryDirector.inspect) ? Game.StoryDirector.inspect(s) : null;
    var story = insp && insp.storyActive && insp.story ? insp.story : null;
    var canTalk = Game.State.presentChars().length > 0;
    var disabled = busy;
    var placeholder = "";
    if (!canTalk) placeholder = "这里没人可以说话";
    else if (s.chat && s.chat.mode === "private" && s.chat.target) placeholder = "私下对 " + Game.State.charName(s.chat.target) + " 说…";
    else placeholder = "输入对白、动作描写或旁白……（在场的都听得到）";

    if (story) {
      if (story.nodeType !== "performance") {
        disabled = true;
        placeholder = "剧情进行中：请在上方剧情卡片气泡里继续 / 选择 / 输入";
      } else {
        var perfStatus = story.performanceStatus || "";
        var pendingInteraction = story.pendingInteraction;
        var waitingInteraction = !!(pendingInteraction && pendingInteraction.resolved !== true);
        if (perfStatus === "requesting" || story.pendingStatus === "requesting") {
          disabled = true;
          placeholder = "剧情演绎进行中，请稍候…";
        } else if (perfStatus === "failed" || story.pendingStatus === "failed") {
          disabled = false;
          placeholder = "上一段演绎失败：请点击上方「重试演绎」或「取消本轮」；新输入内容会保留。";
        } else if (waitingInteraction) {
          disabled = true;
          placeholder = "请在上方剧情消息气泡里做出选择或输入";
        } else if (perfStatus === "awaiting_player" || perfStatus === "ready") {
          disabled = false;
          placeholder = "继续剧情：写下你的回应或行动……";
        } else {
          disabled = true;
          placeholder = "请稍候…";
        }
      }
    }
    input.disabled = disabled;
    btn.disabled = disabled;
    input.placeholder = placeholder;
  }

  /* ---------- 微信私聊：手机短消息（只有台词） ---------- */

  function wxTime(r) {
    return "第" + r.day + "天" + (Game.State.SLOT_LABEL[r.slot] || "") + " " + slotClock(r.slot || "morning");
  }

  function renderWechatPanel(s, charId) {
    var char = Game.State.charById(charId);
    if (!char) { channel = "world"; renderWorldPanel(s); return; }

    var chat = Game.Phone.privateChatFor(s, charId);
    if (!chat) chat = Game.Phone.ensurePrivateChat(s, charId);
    if ((chat.readSeq || 0) < s.seq) Game.Phone.markRead(s, chat.id);

    var msgs = Game.Phone.chatMessages(s, chat.id);
    var head = '<div class="chead wx-chead">' +
      avatarHTML(char, "chead-av") +
      '<div class="chead-main"><div class="chead-title">' + esc(char.name) + ' <span class="chead-tag wx-tag">微信私聊 · 手机短消息</span></div>' +
      '<div class="chead-sub">' + esc(bondText(s, charId)) + ' · ' + esc(Game.State.placeName(s.place)) + ' · 只发短消息，不写动作旁白；不消耗时段、不改数值</div></div>' +
      '<button id="ch-menu" class="tb-btn wx-more">⋯</button>' +
      '</div>';

    var body = '<div id="chat-msgs" class="chat-msgs wx-msgs">';
    if (!msgs.length) body += '<div class="empty">还没聊过。发一条微信试试（只有台词，像平时发消息那样）。</div>';
    msgs.forEach(function (r) {
      var me = r.speaker === "player";
      var wxAttrs = messageAttrs({
        id: "p" + (r.seq || ""), type: "phone", speakerId: me ? "player" : r.speaker, content: r.text,
        presentation: { variant: me ? "player-phone" : "character-phone" }
      }, s);
      body += '<div class="chat-msg' + (me ? " me" : "") + '"' + wxAttrs + '>' +
        '<div class="meta">' + esc((me ? "你" : Game.State.charName(r.speaker)) + " · " + wxTime(r)) + '</div>' +
        '<div class="bubble">' + (me ? '' : thoughtHTML(r.thinking, "p" + r.seq)) + renderBody(r, "phone") + '</div></div>';
    });
    if (live && live.mode === "phone" && live.charId === charId) {
      body += '<div class="chat-msg live-chat-msg">' +
        '<div class="meta">' + esc(Game.State.charName(live.charId)) + ' · 正在想…</div>' +
        '<div class="bubble">' + liveThoughtHTML(live) +
        '<div class="live-content" id="live-content">' + (function () { var v = liveVisibleText(live); return v ? multiText(v) : ''; })() + '</div></div></div>';
    }
    body += '</div>';

    var foot = '<div class="chat-foot wx-foot">' +
      '<div class="composer"><input id="chat-input" type="text" autocomplete="off" placeholder="发微信消息……（只写要说的话）"' + (busy ? " disabled" : "") + '>' +
      '<button id="chat-send"' + (busy ? " disabled" : "") + '>发送</button></div>' +
      '<div class="mini wx-note">他在大世界游玩时也记得这里说过的话（不会主动说破）。</div></div>';

    els.chatPanel.innerHTML = head + body + foot;
    bindThoughtBlocks(els.chatPanel);

    $("ch-menu").onclick = function () { openChatMenu(Game.State.get(), chat); };
    var input = $("chat-input");
    $("chat-send").onclick = onChatSend;
    if (input) {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          onChatSend();
        }
      });
    }
    scrollWxBottom();
  }

  function scrollBottom() {
    var box = $("chat-scroll");
    if (box) box.scrollTop = box.scrollHeight;
  }

  function scrollWxBottom() {
    var box = $("chat-msgs");
    if (box) box.scrollTop = box.scrollHeight;
  }

  function openChatMenu(s, chat) {
    currentSheet = "chatmenu";
    var who = Game.State.charName(Game.Phone.charOf(chat));
    var html = '<div class="sec"><h4>和' + esc(who) + '的微信</h4>' +
      '<div class="mini">' + esc(Game.Phone.chatLabel(s, chat)) + ' · 消息 ' + Game.Phone.chatMessages(s, chat.id).length + ' 条</div></div>' +
      '<div class="sec"><h4>删除聊天</h4>' +
      '<div class="btn-row"><button id="ch-del-window">删除窗口（记忆保留）</button>' +
      '<button id="ch-del-memory" class="danger">连记忆一起删</button></div>' +
      '<div class="mini" style="margin-top:4px">删窗口只是把这段聊天从微信里清掉，流水账和角色记忆都还在。' +
      '「连记忆一起删」会把这段对话、由它生成的摘要和压缩记忆一起清掉，不能再恢复。</div></div>';
    openSheet("聊天设置", html);

    $("ch-del-window").onclick = function () {
      if (!confirm("删除和" + who + "的聊天窗口？流水账和角色记忆都会保留。")) return;
      var r = Game.Phone.deleteChat(Game.State.get(), chat.id, { withMemory: false });
      if (!r.ok) { toast(r.reason); return; }
      channel = "world";
      closeSheet();
      toast("窗口已删除（记忆保留）");
      render();
    };
    $("ch-del-memory").onclick = function () {
      if (!confirm("连记忆一起删？这段聊天的全部消息都会从流水账里删掉，由它们生成的摘要和压缩记忆也会清掉。")) return;
      if (!confirm("再确认一次：删掉之后任何角色都再也想不起来，也不能恢复。")) return;
      var r = Game.Phone.deleteChat(Game.State.get(), chat.id, { withMemory: true });
      if (!r.ok) { toast(r.reason); return; }
      channel = "world";
      closeSheet();
      toast("已连记忆一起删掉");
      render();
    };
  }

  /* ---------- 交互 ---------- */

  function onTravel(placeId) {
    if (busy) return;
    var s = Game.State.get();
    if (placeId === s.place) { toast("你已经在这里了"); return; }
    hideError();
    lastReq = null;
    lastTurn = null;
    var res = Game.Scheduler.travel(s, placeId);
    if (!res.ok) { toast(res.reason); return; }
    render();
    scrollBottom();
  }

  async function onEnd() {
    if (busy) return;
    hideError();
    lastReq = null;
    lastTurn = null;

    var s = Game.State.get();
    var res = Game.Scheduler.endScene(s);
    if (!res.ok) { toast(res.reason); return; }

    var notes = [];
    if (res.settled.length) notes.push(settleText(res.settled));
    if (res.next) notes.push("接着演：" + short(res.next.title, 18));
    if (res.advanced) notes.push("时间到了：" + res.advanced.day + "天" + res.advanced.slotLabel);
    if (res.advanced && res.advanced.missed && res.advanced.missed.length) {
      notes.push("注意：跳过的时段里你答应过「" + short(res.advanced.missed[0].title, 12) + "」，会爽约");
    }
    if (notes.length) toast(notes.join("　｜　"));

    // 结算和推进时段已经完成；本场原话直接留在流水账里，由长期记忆按需自动压缩
    render();
    scrollBottom();
  }

  function settleText(list) {
    return list.map(function (x) {
      return (x.status === "done" ? "✔ " : "✘ ") + short(x.title || x.id, 16);
    }).join(" ／ ");
  }

  async function onSay() {
    if (busy) return;
    var input = $("say-input");
    if (!input) return;
    var rawInput = input.value;
    var text = rawInput.trim();
    if (!text) return;

    var sNow = Game.State.get();
    var route = null;
    if (Game.StoryDirector && typeof Game.StoryDirector.routePlayerInput === "function") {
      try { route = Game.StoryDirector.routePlayerInput(sNow, text); } catch (e) { route = { ok: false, code: "ROUTE_ERROR", message: (e && e.message) || String(e) }; }
    }
    if (route && route.ok === false) {
      if (route.code === "WAITING_INTERACTION") {
        toast(route.message || "请先完成上方剧情消息里的选择或输入");
        render();
        scrollBottom();
      } else {
        toast(route.message || "现在不能发送这条消息");
      }
      return;
    }
    if (route) {
      if (route.kind === "story_card") {
        toast("剧情进行中：请点击上方剧情卡片气泡里的继续 / 选项 / 输入");
        render();
        scrollBottom();
        return;
      }
      if (route.kind === "retry") {
        // 失败批次必须通过上方明确的「重试演绎 / 取消本轮」处理；发送按钮绝不自动重试旧批次，
        // 也不修改日志/pending/actionState，新输入内容原样保留。
        toast("上一段演绎失败：请点击上方「重试演绎」或「取消本轮」；新输入内容会保留。");
        render();
        scrollBottom();
        var retryInput = $("say-input");
        if (retryInput) {
          retryInput.value = rawInput;
          try { retryInput.focus(); } catch (eRetryFocus) { /* 忽略 */ }
        }
        return;
      }
      if (route.kind === "story_performance") {
        busy = true;
        live = null;
        hideError();
        var tx = await runStoryPerformanceInput(sNow, route, text, {
          onAppendFailed: function(prep) {
            busy = false;
            render();
            scrollBottom();
            var inputAfter = $("say-input");
            if (inputAfter) {
              inputAfter.value = (prep && prep.restoreText != null) ? prep.restoreText : text;
              try { inputAfter.focus(); } catch (eFocus) { /* 忽略 */ }
            }
            toast((prep && prep.message) || "玩家输入写入日志失败");
          },
          onAppendSuccess: function() {
            render();
            scrollBottom();
            var inputNow = $("say-input");
            if (inputNow) inputNow.value = "";
          }
        });
        if (tx && tx.phase === "append") return;
        var runRes = tx && tx.runRes ? tx.runRes : { ok: false, code: "RUN_FAILED", message: "演绎没有返回结果" };
        if (!runRes || !runRes.ok) {
          toast("剧情演绎失败：" + ((runRes && (runRes.message || runRes.code)) || "未知错误"));
          ensureStoryBubbleAfterNode(sNow);
        } else {
          if (runRes.saved === false) {
            toast("演绎已提交，但写入存档失败；请稍后在存档提示里重试保存");
          }
          await ensureInitialStoryPerformance(sNow);
        }
        busy = false;
        render();
        scrollBottom();
        return;
      }
    }

    busy = true;
    live = null;
    input.value = "";
    hideError();
    render();

    try {
      var res = await Game.Scheduler.say(Game.State.get(), text, function (evt) {
        if (!evt) { render(); scrollBottom(); return; }
        if (evt.type === "player") {
          render(); scrollBottom();
        } else if (evt.type === "start") {
          live = { mode: "world", charId: evt.char.id, reasoning: "", content: "" };
          render(); scrollBottom();
        } else if (evt.type === "delta") {
          handleLiveDelta(evt.delta);
        } else if (evt.type === "char") {
          live = null;
          render(); scrollBottom();
        }
      });
      live = null;
      if (res.ok) {
        lastReq = null;
        lastReqWitnesses = null;
        retryNoThink = false;
        lastTurn = (res.turns && res.turns.length) ? res.turns[res.turns.length - 1] : null;
        if (res.spoke === 0) toast("没有人接话。");
      } else if (res.error) {
        lastReq = res.req || null;
        // 只能复用业务层随请求返回的原始受众；绝不在这里用 presentIds() 重新推导（会扩大私聊可见范围）
        lastReqWitnesses = (Array.isArray(res.witnesses) && res.witnesses.length)
          ? res.witnesses.slice()
          : ((lastReq && Array.isArray(lastReq.witnesses) && lastReq.witnesses.length) ? lastReq.witnesses.slice() : null);
        retryNoThink = (res.errorCode === "REASONING_ATE_TOKENS");
        showError(res.error);
      } else if (res.reason) {
        toast(res.reason);
      }
    } catch (e) {
      live = null;
      showError(e && e.message ? e.message : String(e));
    }

    busy = false;
    render();
    scrollBottom();
  }

  async function onChatSend() {
    if (busy || channel.indexOf("p:") !== 0) return;
    var charId = channel.slice(2);
    var input = $("chat-input");
    if (!input) return;
    var text = input.value.trim();
    if (!text) return;
    var s = Game.State.get();
    var chat = Game.Phone.privateChatFor(s, charId) || Game.Phone.createPrivate(s, charId).chat;
    busy = true;
    live = null;
    input.value = "";
    render();
    try {
      var res = await Game.Phone.chatSay(Game.State.get(), chat.id, text, function (evt) {
        if (!evt) { render(); scrollWxBottom(); return; }
        if (evt.type === "player") {
          render(); scrollWxBottom();
        } else if (evt.type === "start") {
          live = { mode: "phone", charId: evt.char.id, reasoning: "", content: "" };
          render(); scrollWxBottom();
        } else if (evt.type === "delta") {
          handleLiveDelta(evt.delta);
        } else if (evt.type === "char") {
          live = null;
          render(); scrollWxBottom();
        }
      });
      live = null;
      if (!res.ok) {
        if (res.reason) toast(res.reason);
        else if (res.error) toast("发送失败：" + short(String(res.error).split("\n")[0], 60));
      }
    } catch (e) {
      live = null;
      toast("发送出错：" + ((e && e.message) || e));
    }
    busy = false;
    render();
    scrollWxBottom();
  }

  async function onRetry() {
    if (busy || !lastReq) return;
    if (!Array.isArray(lastReqWitnesses) || !lastReqWitnesses.length) {
      showError("无法重试：原始受众信息丢失。为避免扩大可见范围，本次不会写入回复，请重新发送消息。");
      return;
    }
    busy = true;
    hideError();
    live = { mode: "world", charId: lastReq.to, reasoning: "", content: "" };
    render();
    try {
      var opts = retryNoThink
        ? { noThink: true, reasoningBoost: Game.Model.RETRY_REASONING_BOOST }
        : {};
      opts.onDelta = function (d) { handleLiveDelta(d); };
      var retryWitnesses = lastReqWitnesses.slice();
      var res = await Game.Model.call(lastReq, opts);
      live = null;
      if (res.ok) {
        var s = Game.State.get();
        var witnesses = retryWitnesses;
        var added = Game.Memory.appendWorldReply(s, lastReq.to, res.text, {
          witnesses: witnesses, chatId: lastReq.chatId || "scene", eventId: lastReq.eventId || null,
          thinking: (res.entry && res.entry.response) ? res.entry.response.reasoning : ""
        });
        var rec = added.visible || added.inner;
        var metaResult = null;
        var retryTurn = lastReq.actionTurn != null ? lastReq.actionTurn : (Game.Actions ? Game.Actions.getState(s).turn : 0);
        if (Game.Actions) {
          metaResult = Game.Actions.applyMeta(s, lastReq.to, added.parsed ? added.parsed.meta : null, lastReq, {
            replySeq: rec ? rec.seq : null,
            turn: retryTurn,
            sceneTurn: lastReq.turnContext ? lastReq.turnContext.sceneTurn : ((s.scene && s.scene.turns) || 0)
          });
        }
        // 重试成功：用请求里保存的同一轮 decisionId 推进互动事件（幂等；不重抽动作、不重复入账）
        var retryCtx = lastReq.turnContext || {};
        if (Game.InteractionEvents && retryCtx.interactionDecision && retryCtx.interactionDecision.hasInteraction) {
          var retryDecision = retryCtx.interactionDecision;
          // 失败时调度器把事件轮次回滚到了本轮开始前；重试成功要把这同一轮补回来，仍用原 decisionId（不重抽、不重复）
          if (s.activeInteraction && retryDecision.attemptedTurnCount != null) {
            if (s.activeInteraction.turnCount < retryDecision.attemptedTurnCount) {
              s.activeInteraction.turnCount = retryDecision.attemptedTurnCount;
            }
            retryDecision.interactionTurnCount = retryDecision.attemptedTurnCount;
          }
          Game.InteractionEvents.afterTurn(s, retryDecision, { turn: retryTurn });
        }
        lastTurn = {
          req: lastReq, seq: rec ? rec.seq : null,
          visibleSeq: added.visible ? added.visible.seq : null,
          innerSeq: added.inner ? added.inner.seq : null,
          speaker: lastReq.to,
          metaResult: metaResult
        };
        Game.State.save();
        lastReq = null;
        lastReqWitnesses = null;
        retryNoThink = false;
        hideError();
      } else {
        retryNoThink = (res.code === "REASONING_ATE_TOKENS");
        showError(res.error, res.code);
      }
    } catch (e) {
      live = null;
      showError(e && e.message ? e.message : String(e));
    }
    busy = false;
    render();
    scrollBottom();
  }

  // 重新生成上一句：只替换那条记录的文字，不新增记录、不重新结算
  async function onRegen() {
    if (busy || !lastTurn) return;
    busy = true;
    hideError();
    live = { mode: "world", charId: lastTurn.speaker, reasoning: "", content: "" };
    render();
    try {
      var res = await Game.Model.call(lastTurn.req, { onDelta: function (d) { handleLiveDelta(d); } });
      live = null;
      if (res.ok) {
        var s = Game.State.get();
        var seq = lastTurn.visibleSeq != null ? lastTurn.visibleSeq : lastTurn.seq;
        var r2 = Game.Memory.replaceWorldReply(s, seq, lastTurn.speaker, res.text,
          (res.entry && res.entry.response) ? res.entry.response.reasoning : "");
        if (!r2.ok) showError(r2.reason || "替换失败");
        else {
          // 重新生成：按同一 replySeq 替换旧玩家信号；动作复用请求里保存的同一轮已选动作，幂等不重复入账
          if (Game.Actions && lastTurn.req) {
            var regenTurn = lastTurn.req.actionTurn != null ? lastTurn.req.actionTurn : Game.Actions.getState(s).turn;
            var metaResult = Game.Actions.applyMeta(s, lastTurn.speaker, r2.parsed ? r2.parsed.meta : null, lastTurn.req, {
              replySeq: seq,
              replace: true,
              turn: regenTurn,
              sceneTurn: lastTurn.req.turnContext ? lastTurn.req.turnContext.sceneTurn : ((s.scene && s.scene.turns) || 0)
            });
            lastTurn.metaResult = metaResult;
            var regenCtx = lastTurn.req.turnContext || {};
            if (Game.InteractionEvents && regenCtx.interactionDecision && regenCtx.interactionDecision.hasInteraction) {
              Game.InteractionEvents.afterTurn(s, regenCtx.interactionDecision, { turn: regenTurn });
            }
            Game.State.save();
          }
          hideError();
        }
      } else {
        showError(res.error);
      }
    } catch (e) {
      live = null;
      showError(e && e.message ? e.message : String(e));
    }
    busy = false;
    render();
    scrollBottom();
  }

  function showError(msg, code) {
    els.errorText.textContent = msg;
    if (els.retry) els.retry.textContent = (code === "REASONING_ATE_TOKENS" || retryNoThink) ? "增加额度重试" : "重试";
    els.errorBar.classList.remove("hidden");
  }

  function hideError() {
    els.errorBar.classList.add("hidden");
  }

  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    els.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.classList.remove("show");
      setTimeout(function () { els.toast.classList.add("hidden"); }, 200);
    }, 2400);
  }

  /* ---------- 弹出面板 ---------- */

  function openSheet(title, html) {
    closeDrawer();
    els.sheetTitle.textContent = title;
    els.sheetBody.innerHTML = html;
    els.overlay.classList.remove("hidden");
    if (els.appShell) els.appShell.classList.add("sheet-open");
  }

  function closeSheet() {
    els.overlay.classList.add("hidden");
    if (els.appShell) els.appShell.classList.remove("sheet-open");
    currentSheet = null;
  }

  /* ---------- 角色面板：查看 / 编辑角色卡、头像、角色记忆 ---------- */

  function copyPlainText(text, okMsg) {
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return !!ok;
      } catch (e) { return false; }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg || "已复制"); }, function () { toast(fallback() ? (okMsg || "已复制") : "复制失败"); });
    } else {
      toast(fallback() ? (okMsg || "已复制") : "复制失败");
    }
  }

  // 把上传的图片裁成居中正方形并压到 256×256，避免头像把存档撑大
  function readAvatarImage(file, cb) {
    if (!file || !/^image\//i.test(file.type || "")) { toast("请选择图片文件"); return; }
    var fr = new FileReader();
    fr.onerror = function () { toast("图片读取失败"); };
    fr.onload = function () {
      var raw = String(fr.result || "");
      var img = new Image();
      img.onload = function () {
        try {
          var size = 256;
          var cv = document.createElement("canvas");
          cv.width = size; cv.height = size;
          var ctx = cv.getContext("2d");
          var side = Math.min(img.width || size, img.height || size);
          var sx = ((img.width || size) - side) / 2;
          var sy = ((img.height || size) - side) / 2;
          ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
          cb(cv.toDataURL("image/jpeg", 0.86));
        } catch (e) { cb(raw); }
      };
      img.onerror = function () { cb(raw); };
      img.src = raw;
    };
    fr.readAsDataURL(file);
  }

  function memRecHtml(r, label) {
    var lab = r.kind === "inner" ? "内心（只有他自己知道）" : label;
    return '<div class="mem-item" data-mem-item="' + r.seq + '">' +
      '<div class="mem-meta">' + esc(lab) + ' · ' + esc(Game.Memory.at(r)) + ' · ' + esc(Game.Memory.whoOf(r)) + ' · #' + r.seq + '</div>' +
      '<textarea class="field mem-text" data-mem-text="' + r.seq + '" rows="2">' + esc(r.text) + '</textarea>' +
      '<div class="btn-row mem-btns">' +
      '<button data-mem-save="' + r.seq + '">保存这条</button>' +
      '<button data-mem-remove="' + r.seq + '">从此角色记忆移除</button>' +
      '</div></div>';
  }

  function downloadBlob(blob, filename) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { URL.revokeObjectURL(a.href); } catch (e) {}
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 100);
  }

  function safeFileName(name) {
    return String(name || "角色卡").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40) || "角色卡";
  }

  function renderCharactersSheet(id, resetTop) {
    var s = Game.State.get();
    var chars = Game.State.allChars();
    currentSheet = "characters";
    if (id && chars.some(function (c) { return c.id === id; })) charEditId = id;
    if (!charEditId || !chars.some(function (c) { return c.id === charEditId; })) charEditId = chars.length ? chars[0].id : null;
    if (!charEditId) {
      openSheet("角色", '<div class="empty">还没有角色。</div>');
      return;
    }

    var keepTop = resetTop ? 0 : (els.sheetBody ? els.sheetBody.scrollTop : 0);
    var c = Game.State.charById(charEditId);
    var data = c.data || {};
    var ext = (data.extensions && data.extensions.shiguang) || {};
    var base = Game.State.baseChar(charEditId);
    var custom = Game.State.isCustomChar(charEditId);
    var hasOverride = custom || !!(s.charCards && s.charCards[charEditId]);
    var hasAvatar = !!Game.State.charAvatar(charEditId);
    var view = Game.Memory.viewFor(s, charEditId);

    var picker = '<div class="ce-chars">' + chars.map(function (one) {
      return '<button type="button" class="ce-char' + (one.id === charEditId ? " active" : "") + '" data-char-pick="' + esc(one.id) + '">' +
        avatarHTML(one, "sm") + '<span>' + esc(one.name) + '</span></button>';
    }).join("") + '</div>';

    function textField(id, label, val, rows, hint) {
      return '<label class="ce-field"><span class="pf-label">' + esc(label) + '</span>' +
        '<textarea id="' + id + '" class="field ce-area" rows="' + rows + '">' + esc(String(val == null ? "" : val)) + '</textarea>' +
        (hint ? '<span class="mini">' + esc(hint) + '</span>' : '') + '</label>';
    }
    function lineField(id, label, val, maxlen, hint) {
      return '<label class="ce-field"><span class="pf-label">' + esc(label) + '</span>' +
        '<input id="' + id + '" class="field" maxlength="' + (maxlen || 200) + '" value="' + esc(String(val == null ? "" : val)) + '">' +
        (hint ? '<span class="mini">' + esc(hint) + '</span>' : '') + '</label>';
    }

    var places = (GameData && GameData.places) || [];
    function scheduleSelect(slot, label) {
      var cur = (ext.schedule && ext.schedule[slot]) || "";
      var opts = '<option value=""' + (cur ? "" : " selected") + '>（不在固定地点）</option>' + places.map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (cur === p.id ? " selected" : "") + '>' + esc(p.name) + '</option>';
      }).join("");
      return '<label class="ce-field"><span class="pf-label">' + esc(label) + '</span>' +
        '<select id="ce-schedule-' + slot + '" class="field">' + opts + '</select></label>';
    }

    var previewHtml = "";
    if (pendingImport) {
      var pcard = pendingImport.card, pd = pcard.data || {}, pe = (pd.extensions && pd.extensions.shiguang) || {};
      var existing = Game.State.findCharByName(pd.name);
      var unknownExt = Object.keys(pd.extensions || {}).filter(function (k) { return k !== "shiguang"; });
      var bookCount = Array.isArray(pd.character_book && pd.character_book.entries) ? pd.character_book.entries.length : (pd.character_book ? 1 : 0);
      previewHtml = '<div class="sec" id="ce-import-preview"><h4>导入预览（酒馆角色卡）</h4>' +
        '<div class="hint-box">名字：<b>' + esc(pd.name || "（无名字）") + '</b>' +
        (existing ? '（存档里已有同名角色：' + esc(existing.name) + '）' : '') + '<br>' +
        '描述：' + esc(short(pd.description || "", 90)) + '<br>' +
        '标准字段：' + (pd.mes_example ? "有对话示例" : "无对话示例") + ' · ' + (pd.system_prompt ? "有系统提示" : "无系统提示") +
        ' · 场景' + (pd.scenario ? "有" : "空") + ' · 开场白' + (pd.first_mes ? "有" : "空（默认空值）") +
        ' · 备用开场白 ' + (pd.alternate_greetings || []).length + ' 条 · 世界书 ' + bookCount + ' 条（仅保存）<br>' +
        '扩展字段：秘密/关系/语言风格/微信习惯等；未知 extensions：' + (unknownExt.length ? esc(unknownExt.join("、")) : "无（会原样保留）") + '</div>' +
        '<div class="btn-row"><button id="ce-import-overwrite" class="primary">覆盖当前角色「' + esc(Game.State.charName(charEditId)) + '」</button>' +
        '<button id="ce-import-new">新建角色</button>' +
        '<button id="ce-import-cancel">取消导入</button></div></div>';
    }

    var cardHtml = [
      '<div class="sec"><h4>酒馆角色卡（原生 Character Card V2 字段；只影响发给这个角色的提示词）</h4>',
      '<div class="btn-row"><button id="ce-import-btn">导入酒馆角色卡（PNG/JSON）</button>',
      '<button id="ce-export-json">导出角色卡 JSON</button>',
      '<button id="ce-export-png">导出角色卡 PNG</button>',
      '<input id="ce-import-file" type="file" accept=".json,.png,application/json,image/png" style="display:none"></div>',
      '<div class="mini ce-group">酒馆标准字段 · 共用层（大世界与微信都会用到；scenario 只作为场景补充注入）</div>',
      '<label class="ce-field"><span class="pf-label">名字（name）</span>',
      '<input id="ce-name" class="field" maxlength="40" value="' + esc(data.name || "") + '"></label>',
      textField("ce-description", "描述 / 人物小传核心（description）", data.description, 6),
      textField("ce-personality", "性格与行为边界（personality）", data.personality, 4),
      textField("ce-scenario", "场景补充（scenario，可空）", data.scenario, 2, "有内容时放在场景/在场之后、记忆之前；不覆盖当前游戏场景。"),
      textField("ce-system-prompt", "角色专属系统提示（system_prompt，可空）", data.system_prompt, 3, "追加在共用设定之后、模式规则之前。"),
      textField("ce-post-history", "历史后指令（post_history_instructions，可空）", data.post_history_instructions, 3, "放在任务块之后、最终玩家消息之前；不覆盖模式格式规则。"),
      '<div class="mini ce-group">渠道层 · 只注入对应模式</div>',
      textField("ce-worldstyle", "大世界表达补充（extensions.shiguang.worldStyle）", ext.worldStyle, 3, "动作、神态、环境描写的偏好；只进入大世界提示词。"),
      textField("ce-phonestyle", "微信短消息习惯（extensions.shiguang.phoneStyle）", ext.phoneStyle, 3, "句长、语气词、标点习惯；只进入微信提示词。"),
      textField("ce-mes-example", "大世界对话示例（mes_example；多条用 <START> 分隔）", data.mes_example, 5, "支持 {{char}} / {{user}} 宏；只进入大世界提示词。"),
      textField("ce-phone-examples", "微信示例（extensions.shiguang.phoneExamples；每行一条，最多 10 条）", (ext.phoneExamples || []).join("\n"), 3, "只进入微信提示词；支持 {{char}} / {{user}} 宏。"),
      '<div class="mini ce-group">本游戏扩展 · 提示词与面板</div>',
      textField("ce-secrets", "秘密与不主动说破的事（secrets）", ext.secrets, 3),
      textField("ce-relation", "对玩家的基本关系（relation）", ext.relation, 3, "写基础态度和称呼；当前好感 / 信任会另外按数值注入。"),
      textField("ce-voice", "语言风格核心（voice）", ext.voice, 3),
      '<label class="ce-field"><span class="pf-label">开口优先级（越小越先开口，0–100）</span>',
      '<input id="ce-priority" class="field" type="number" min="0" max="100" step="1" value="' + esc(String(ext.speakPriority == null ? 0 : ext.speakPriority)) + '"></label>',
      '<div class="sec"><h4>时段日程（extensions.shiguang.schedule）</h4><div class="ce-grid">' +
      scheduleSelect("morning", "早") + scheduleSelect("noon", "午") + scheduleSelect("evening", "晚") + '</div>' +
      '<div class="mini">新导入的角色默认不在任何地点；在这里安排日程后才会在大世界出现。</div></div>',
      '<div class="mini ce-group">开场与元信息 · 本次只保存，不接入开场流程</div>',
      textField("ce-first-mes", "开场白（first_mes，默认空）", data.first_mes, 3, "只保存，不自动触发开场；保持为空即可。"),
      textField("ce-alt-greetings", "备用开场白（alternate_greetings，每行一条，默认空）", (data.alternate_greetings || []).join("\n"), 2, "只保存，不接入开场选择。"),
      lineField("ce-tags", "标签（tags，用逗号或顿号分隔）", (data.tags || []).join("、"), 300),
      '<div class="ce-grid">' +
      lineField("ce-creator", "作者（creator）", data.creator, 200) +
      lineField("ce-character-version", "角色版本（character_version）", data.character_version, 100) + '</div>',
      textField("ce-creator-notes", "作者备注（creator_notes）", data.creator_notes, 2),
      '<div class="mini">世界书（character_book）：' + (data.character_book ? (Array.isArray(data.character_book.entries) ? data.character_book.entries.length : 1) + " 条，已原样保存（触发引擎后续实现）" : "无") +
      ' · 角色渲染规则：' + ((ext.renderRules || []).length) + ' 条（预留空位）</div>',
      '<div class="btn-row"><button id="ce-save" class="primary">保存角色卡</button>',
      '<button id="ce-reset"' + (!hasOverride || custom ? " disabled" : "") + '>恢复默认角色卡</button></div>',
      '<div class="mini">' + (custom ? '这是导入的角色（没有默认卡可恢复）。' : '默认名字：' + esc(base ? Game.CCard.nameOf(base) : "")) +
      ' 保存后，下一次请求立即用新角色卡；共用字段两边生效，大世界只看世界表达/大世界示例，微信只看短消息习惯/微信示例。</div></div>'
    ].join("");

    var avatarHtml = [
      '<div class="sec"><h4>角色头像</h4>',
      '<div class="ce-avatar-row">' + avatarHTML(c, "ce-av") +
      '<div class="ce-avatar-main"><div class="mini">用在频道列表、对话气泡、档案和角色面板。上传的图片会裁成正方形并压缩到 256×256，只存在这个浏览器存档里。</div>',
      '<div class="btn-row"><button id="ce-avatar-btn">上传头像图片</button>',
      '<button id="ce-avatar-reset"' + (hasAvatar ? "" : " disabled") + '>恢复默认头像</button>',
      '<input id="ce-avatar-file" type="file" accept="image/*" style="display:none"></div></div></div></div>'
    ].join("");

    var digestHtml = view.digest.length
      ? view.digest.map(function (b) {
          var bid = esc(String(b.id));
          return '<div class="mem-block" data-block-item="' + bid + '">' +
            '<div class="mem-meta">压缩摘要 · ' + esc(b.fromAt || ("#" + b.fromSeq)) + ' ～ ' + esc(b.toAt || ("#" + b.toSeq)) + ' · 覆盖 ' + (b.count || 0) + ' 条' + (b.local ? " · 本地压缩" : "") + '</div>' +
            '<textarea class="field mem-text" data-block-text="' + bid + '" rows="3">' + esc(b.text || "") + '</textarea>' +
            '<div class="btn-row mem-btns"><button data-block-save="' + bid + '">保存摘要</button>' +
            '<button data-block-del="' + bid + '">删除摘要（原文会重新出现）</button></div></div>';
        }).join("")
      : '<div class="mini">（还没有压缩摘要）</div>';

    var rawHtml = view.memories.length
      ? view.memories.map(function (r) { return memRecHtml(r, "长期原文"); }).join("")
      : '<div class="mini">（没有未压缩的长期原文）</div>';

    var heardHtml = view.heard.length
      ? view.heard.map(function (r) { return memRecHtml(r, "本场听到"); }).join("")
      : '<div class="mini">（这一场他还没听到什么话）</div>';

    var memoryHtml = [
      '<div class="sec"><h4>角色记忆（他在请求里实际看到的内容）</h4>',
      '<div class="hint-box">记忆来自全局唯一的一份流水账，这里按角色裁出他看得到的那份。压缩摘要 ' + view.digest.length + ' 块 · 长期原文 ' + view.memories.length + ' 条 · 本场听到 ' + view.heard.length + ' 条。' +
      '改原文会同时改动其他知情角色看到的同一条记录；「从此角色记忆移除」只拿走他一个人的知情，其他角色不受影响。保存后下一次请求立即生效。</div>',
      '<div class="mem-add"><textarea id="mem-add-text" class="field mem-text" rows="2" placeholder="给这个角色单独加一条只有他知道的记忆……"></textarea>',
      '<div class="btn-row"><button id="mem-add-btn">加入他的记忆（只有他知道）</button></div></div>',
      '<h4 class="mem-h">压缩摘要（更早的记忆）</h4>' + digestHtml,
      '<h4 class="mem-h">长期原文（最近记得的事）</h4>' + rawHtml,
      '<h4 class="mem-h">本场听到的（当前这一场）</h4>' + heardHtml,
      '</div>'
    ].join("");

    var html = [
      picker,
      previewHtml,
      '<div class="hint-box">当前编辑：<b>' + esc(c.name) + '</b>。角色卡 / 头像 / 记忆的改动都会立刻保存进当前存档。</div>',
      cardHtml,
      avatarHtml,
      memoryHtml
    ].join("");

    openSheet("角色卡 · 头像 · 记忆", html);
    els.sheetBody.scrollTop = keepTop;

    // 切换角色
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-char-pick]"), function (btn) {
      btn.onclick = function () { pendingImport = null; renderCharactersSheet(btn.getAttribute("data-char-pick"), true); };
    });

    // 导入预览
    if (pendingImport) {
      $("ce-import-overwrite").onclick = function () {
        var res = Game.State.importCharCard(pendingImport.card, { targetId: charEditId });
        if (!res.ok) { toast(res.reason || "导入失败"); return; }
        if (pendingImport.avatar) Game.State.setCharAvatar(charEditId, pendingImport.avatar);
        pendingImport = null;
        Game.State.save();
        toast("已覆盖当前角色");
        refreshAll();
      };
      $("ce-import-new").onclick = function () {
        var res = Game.State.importCharCard(pendingImport.card, {});
        if (!res.ok) { toast(res.reason || "导入失败"); return; }
        if (pendingImport.avatar) Game.State.setCharAvatar(res.id, pendingImport.avatar);
        charEditId = res.id;
        pendingImport = null;
        Game.State.save();
        toast("已新建角色");
        refreshAll();
      };
      $("ce-import-cancel").onclick = function () {
        pendingImport = null;
        renderCharactersSheet(charEditId);
      };
    }

    // 角色卡
    $("ce-save").onclick = function () {
      var res = Game.State.saveChar(charEditId, {
        name: $("ce-name").value,
        description: $("ce-description").value,
        personality: $("ce-personality").value,
        scenario: $("ce-scenario").value,
        first_mes: $("ce-first-mes").value,
        alternate_greetings: $("ce-alt-greetings").value.split(/\r?\n/),
        mes_example: $("ce-mes-example").value,
        system_prompt: $("ce-system-prompt").value,
        post_history_instructions: $("ce-post-history").value,
        tags: $("ce-tags").value,
        creator: $("ce-creator").value,
        character_version: $("ce-character-version").value,
        creator_notes: $("ce-creator-notes").value,
        secrets: $("ce-secrets").value,
        relation: $("ce-relation").value,
        voice: $("ce-voice").value,
        worldStyle: $("ce-worldstyle").value,
        phoneStyle: $("ce-phonestyle").value,
        phoneExamples: $("ce-phone-examples").value.split(/\r?\n/),
        speakPriority: $("ce-priority").value,
        schedule: {
          morning: $("ce-schedule-morning").value,
          noon: $("ce-schedule-noon").value,
          evening: $("ce-schedule-evening").value
        }
      });
      if (!res.ok) { toast(res.reason || "保存失败"); return; }
      Game.State.save();
      toast("角色卡已保存");
      refreshAll();
    };
    $("ce-reset").onclick = function () {
      if (!confirm("恢复默认角色卡？你改过的字段、示例、日程和优先级会丢。")) return;
      var r = Game.State.resetChar(charEditId);
      if (!r.ok) { toast(r.reason || "无法恢复"); return; }
      Game.State.save();
      toast("已恢复默认角色卡");
      refreshAll();
    };

    // 导入角色卡
    $("ce-import-btn").onclick = function () { $("ce-import-file").click(); };
    $("ce-import-file").onchange = function () {
      var file = this.files && this.files[0];
      if (!file) return;
      var inputEl = this;
      var fr = new FileReader();
      fr.onerror = function () { toast("文件读取失败"); };
      fr.onload = function () {
        try {
          var bytes = new Uint8Array(fr.result);
          inputEl.value = "";
          if (Game.CCard.isPngBytes(bytes)) {
            var card = Game.CCard.cardFromPng(bytes);
            if (/^image\//i.test(file.type || "")) {
              readAvatarImage(file, function (av) {
                pendingImport = { card: card, avatar: av || "" };
                renderCharactersSheet(charEditId);
              });
            } else {
              pendingImport = { card: card, avatar: "" };
              renderCharactersSheet(charEditId);
            }
            return;
          }
          var text = Game.CCard.bytesUtf8(bytes);
          var c2 = Game.CCard.parseJSON(text);
          pendingImport = { card: c2, avatar: "" };
          renderCharactersSheet(charEditId);
        } catch (e) {
          toast("导入失败：" + ((e && e.message) || e));
        }
      };
      fr.readAsArrayBuffer(file);
    };

    // 导出角色卡 JSON
    $("ce-export-json").onclick = function () {
      try {
        var card = Game.State.exportCharCard(charEditId);
        if (!card) { toast("没有可导出的角色卡"); return; }
        var json = Game.CCard.toJSON(card, true);
        downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), safeFileName(data.name) + ".json");
        toast("角色卡 JSON 已导出");
      } catch (e) { toast("导出失败：" + ((e && e.message) || e)); }
    };

    // 导出角色卡 PNG（有头像用头像，没有就用默认底图）
    $("ce-export-png").onclick = function () {
      var card = Game.State.exportCharCard(charEditId);
      if (!card) { toast("没有可导出的角色卡"); return; }
      function finishPng(pngDataUrl) {
        try {
          var bytes = Game.CCard.dataUrlBytes(pngDataUrl);
          var out = Game.CCard.embedInPng(card, bytes);
          downloadBlob(new Blob([out], { type: "image/png" }), safeFileName(data.name) + ".png");
          toast("角色卡 PNG 已导出");
        } catch (e) { toast("导出失败：" + ((e && e.message) || e)); }
      }
      function placeholderPng() {
        try {
          var cv = document.createElement("canvas");
          cv.width = 512; cv.height = 512;
          var ctx = cv.getContext("2d");
          var g = ctx.createLinearGradient(0, 0, 512, 512);
          g.addColorStop(0, "#243044"); g.addColorStop(1, "#10141d");
          ctx.fillStyle = g; ctx.fillRect(0, 0, 512, 512);
          ctx.fillStyle = "rgba(255,255,255,.9)";
          ctx.font = "bold 150px serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
          ctx.fillText(Game.CCard.nameOf(c || card).slice(0, 1) || "角", 256, 236);
          ctx.font = "24px sans-serif"; ctx.fillStyle = "rgba(255,255,255,.65)";
          ctx.fillText(Game.CCard.nameOf(c || card).slice(0, 18), 256, 386);
          finishPng(cv.toDataURL("image/png"));
        } catch (e) { toast("导出失败：" + ((e && e.message) || e)); }
      }
      var av = Game.State.charAvatar(charEditId);
      if (!av) { placeholderPng(); return; }
      var img = new Image();
      img.onload = function () {
        try {
          var cv = document.createElement("canvas");
          cv.width = 512; cv.height = 512;
          var ctx = cv.getContext("2d");
          ctx.drawImage(img, 0, 0, 512, 512);
          finishPng(cv.toDataURL("image/png"));
        } catch (e) { placeholderPng(); }
      };
      img.onerror = placeholderPng;
      img.src = av;
    };

    // 头像
    $("ce-avatar-btn").onclick = function () { $("ce-avatar-file").click(); };
    $("ce-avatar-file").onchange = function () {
      var file = this.files && this.files[0];
      if (!file) return;
      readAvatarImage(file, function (dataUrl) {
        var res = Game.State.setCharAvatar(charEditId, dataUrl);
        if (!res.ok) { toast(res.reason || "头像设置失败"); return; }
        Game.State.save();
        toast("头像已更新");
        refreshAll();
      });
    };
    $("ce-avatar-reset").onclick = function () {
      Game.State.resetCharAvatar(charEditId);
      Game.State.save();
      toast("已恢复默认头像");
      refreshAll();
    };

    // 记忆：压缩摘要
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-block-save]"), function (btn) {
      btn.onclick = function () {
        var bid = btn.getAttribute("data-block-save");
        var ta = els.sheetBody.querySelector('[data-block-text="' + bid.replace(/"/g, '\\"') + '"]');
        var res = Game.Memory.updateBlock(Game.State.get(), charEditId, bid, ta ? ta.value : "");
        if (!res.ok) { toast(res.reason || "保存失败"); return; }
        Game.State.save();
        toast("摘要已保存");
        refreshAll();
      };
    });
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-block-del]"), function (btn) {
      btn.onclick = function () {
        var bid = btn.getAttribute("data-block-del");
        if (!confirm("删除这块压缩摘要？它覆盖的原始记录会重新出现在长期原文里（必要时下次会重新压缩）。")) return;
        var res = Game.Memory.deleteBlock(Game.State.get(), charEditId, bid);
        if (!res.ok) { toast(res.reason || "删除失败"); return; }
        Game.State.save();
        toast("摘要已删除");
        refreshAll();
      };
    });

    // 记忆：原文（长期 + 本场）
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-mem-save]"), function (btn) {
      btn.onclick = function () {
        var seq = Number(btn.getAttribute("data-mem-save"));
        var ta = els.sheetBody.querySelector('[data-mem-text="' + seq + '"]');
        var res = Game.Memory.updateRecord(Game.State.get(), seq, ta ? ta.value : "");
        if (!res.ok) { toast(res.reason || "保存失败"); return; }
        Game.State.save();
        toast("记忆已保存");
        refreshAll();
      };
    });
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-mem-remove]"), function (btn) {
      btn.onclick = function () {
        var seq = Number(btn.getAttribute("data-mem-remove"));
        if (!confirm("只从「" + Game.State.charName(charEditId) + "」的记忆里移除这条？其他知情角色不受影响。")) return;
        var res = Game.Memory.removeFromChar(Game.State.get(), charEditId, seq);
        if (!res.ok) { toast(res.reason || "移除失败"); return; }
        Game.State.save();
        toast("已从该角色记忆里移除");
        refreshAll();
      };
    });

    $("mem-add-btn").onclick = function () {
      var ta = $("mem-add-text");
      var res = Game.Memory.addMemory(Game.State.get(), charEditId, ta ? ta.value : "");
      if (!res.ok) { toast(res.reason || "添加失败"); return; }
      Game.State.save();
      toast("已加入他的记忆（只有他知道）");
      refreshAll();
    };
  }

  function openCharacters(id) {
    charEditId = id || charEditId;
    renderCharactersSheet(charEditId, true);
  }

  /* ---------- 提示词记录：每次调用发给大模型的完整请求 ---------- */

  function promptKindLabel(kind) {
    return { chat: "角色对话", summary: "旧版摘要", memory: "长期记忆压缩", ping: "连接测试" }[kind] || kind;
  }

  function renderPromptsSheet(resetTop) {
    var s = Game.State.get();
    currentSheet = "prompts";
    var keepTop = resetTop ? 0 : (els.sheetBody ? els.sheetBody.scrollTop : 0);
    var calls = s.calls || [];
    var list = calls.filter(function (r) {
      if (promptFilter === "all") return true;
      if (promptFilter.indexOf("kind:") === 0) return r.kind === promptFilter.slice(5);
      if (promptFilter.indexOf("mode:") === 0) return r.mode === promptFilter.slice(5);
      return (r.audience || []).indexOf(promptFilter) >= 0;
    }).slice().reverse();

    var chips = [{ key: "all", label: "全部", n: calls.length }];
    [["mode:world", "大世界"], ["mode:phone", "微信"]].forEach(function (pair) {
      var mode = pair[0].slice(5);
      chips.push({ key: pair[0], label: pair[1], n: calls.filter(function (r) { return r.mode === mode; }).length });
    });
    Game.State.allChars().forEach(function (c) {
      var n = calls.filter(function (r) { return (r.audience || []).indexOf(c.id) >= 0; }).length;
      chips.push({ key: c.id, label: c.name, n: n });
    });
    [["kind:summary", "旧版摘要"], ["kind:memory", "记忆压缩"], ["kind:ping", "连接测试"]].forEach(function (pair) {
      var kind = pair[0].slice(5);
      chips.push({ key: pair[0], label: pair[1], n: calls.filter(function (r) { return r.kind === kind; }).length });
    });

    var html = [
      '<div class="hint-box">这里能看到每次调用大模型时发出去的<b>完整提示词原文</b>（system + user，一条不改），包括大世界对话、微信私聊、长期记忆压缩和连接测试；旧存档的旧版摘要记录也会保留显示。调用失败也会记下来。每次调用都带完整的请求和回复，最多保留最近 ' + (Game.State.MAX_CALLS || 30) + ' 条，新的在最上面。</div>',
      '<div class="chips-row">' + chips.map(function (c) {
        return '<button type="button" class="chip' + (promptFilter === c.key ? " active" : "") + '" data-prompt-filter="' + esc(c.key) + '">' +
          esc(c.label) + ' ' + c.n + '</button>';
      }).join("") + '</div>'
    ];

    if (!calls.length) {
      html.push('<div class="sec"><div class="empty">还没有调用过模型。去大世界说一句话、或者打开一个微信私聊发条消息，这里就会出现完整提示词。</div></div>');
    } else if (!list.length) {
      html.push('<div class="sec"><div class="empty">这个筛选下没有调用记录。</div></div>');
    } else {
      list.forEach(function (r) {
        var resp = r.response || {};
        var prompt = Game.Model.payloadText(r);
        var modeTag = r.mode === "world" ? ' <span class="mini">〔大世界〕</span>' : (r.mode === "phone" ? ' <span class="mini">〔微信〕</span>' : "");
        var srcTag = (r.chatId && r.chatId !== "scene") ? ' <span class="mini">〔私聊 · ' + esc(r.chatLabel || r.toName || "私聊") + '〕</span>' : "";
        var head = '#' + r.n + ' ' + esc(r.at) + ' · ' + esc(promptKindLabel(r.kind)) + modeTag + ' → ' + esc(r.toName) + srcTag +
          (resp.ok ? "" : ' <span class="bad-mark">失败</span>') +
          (r.eventId ? ' <span class="mini">[' + esc(r.eventId) + ']</span>' : "");
        var meta = '可见角色：' + esc((r.audience || []).map(function (id) { return Game.State.charName(id); }).join("、") || "—") +
          '　｜　' + ((r.request && r.request.messages) ? r.request.messages.length : 0) + ' 条消息' +
          (r.model ? '　｜　模型 ' + esc(r.model) : "") +
          (r.params && r.params.max_tokens ? '　｜　生成上限 ' + esc(String(r.params.max_tokens)) + ' tokens' : "") +
          (r.chatId && r.chatId !== "scene" ? '　｜　聊天 ' + esc(r.chatLabel || r.chatId) : "");
        var reply = resp.ok
          ? '<div class="mini prompt-reply">模型回复：' + esc(resp.text || "（空）") + '</div>'
          : '<div class="mini bad-mark prompt-reply">模型回复失败：' + esc(resp.error || "未知错误") + '</div>';
        html.push('<div class="call prompt-call"><div class="call-head"><span>' + head + '</span>' +
          '<button class="call-copy" data-prompt-copy="' + r.n + '">复制提示词</button></div>' +
          '<div class="req-body"><div class="mini">' + meta + '</div>' +
          '<div class="prompt-label">完整提示词（发给大模型的 messages 原文）</div>' +
          '<pre class="payload prompt-full">' + esc(prompt || "（没有记录到请求内容）") + '</pre>' +
          reply + '</div></div>');
      });
    }

    openSheet("提示词 · 完整请求", html.join(""));
    els.sheetBody.scrollTop = keepTop;

    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-prompt-filter]"), function (btn) {
      btn.onclick = function () {
        promptFilter = btn.getAttribute("data-prompt-filter");
        renderPromptsSheet(true);
      };
    });
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-prompt-copy]"), function (btn) {
      btn.onclick = function () {
        var n = Number(btn.getAttribute("data-prompt-copy"));
        var r = (Game.State.get().calls || []).filter(function (x) { return x.n === n; })[0];
        if (!r) { toast("找不到这条调用记录"); return; }
        copyPlainText(Game.Model.payloadText(r), "完整提示词已复制");
      };
    });
  }

  function openPrompts() {
    promptFilter = "all";
    renderPromptsSheet(true);
  }

  /* ---------- 我的档案：玩家数值库（旧 rules.playerStats 自动适配 + WorldState 新玩家字段）+ 各角色关系数值 ---------- */

  function renderWorldProfileField(f, s) {
    var raw = f.default;
    if (window.Game && Game.WorldState) {
      var g = Game.WorldState.get(f.id, { state: s });
      if (g && g.ok) raw = g.value;
    }
    var label = esc(f.name || f.id);
    var head = '<span class="pf-label">' + label + '</span><span class="pf-edit">';
    var attrs = ' data-wfield="' + esc(f.id) + '" data-wtype="' + esc(f.type) + '" data-wlabel="' + label + '"';
    if (f.type === "number" || f.type === "integer") {
      var rangeTxt = (f.min != null || f.max != null)
        ? '<span class="pf-range">' + (f.min != null ? f.min : "") + "–" + (f.max != null ? f.max : "") + '</span>' : "";
      return '<label class="pf-row">' + head +
        '<input class="field pf-input" type="number"' + attrs +
        (f.min != null ? ' min="' + f.min + '"' : "") + (f.max != null ? ' max="' + f.max + '"' : "") +
        ' step="' + (f.type === "integer" ? "1" : "any") + '" value="' + esc(String(raw == null ? 0 : raw)) + '">' +
        (f.unit ? '<span class="pf-unit">' + esc(f.unit) + '</span>' : "") + rangeTxt + '</span></label>';
    }
    if (f.type === "boolean") {
      return '<label class="pf-row">' + head +
        '<input type="checkbox"' + attrs + (raw === true ? " checked" : "") + '></span></label>';
    }
    if (f.type === "enum") {
      var opts = (f.options || []).map(function (o) {
        var text = (f.optionLabels && f.optionLabels[o]) || String(o);
        return '<option value="' + esc(String(o)) + '"' + (o === raw ? " selected" : "") + '>' + esc(text) + '</option>';
      }).join("");
      return '<label class="pf-row">' + head + '<select class="field pf-input"' + attrs + '>' + opts + '</select></span></label>';
    }
    if (f.type === "date" || f.type === "time") {
      return '<label class="pf-row">' + head + '<input class="field pf-input" type="' + f.type + '"' + attrs +
        ' value="' + esc(String(raw == null ? "" : raw)) + '"></span></label>';
    }
    if (f.type === "array") {
      var arrVal = Array.isArray(raw) ? raw.join("、") : String(raw == null ? "" : raw);
      return '<label class="pf-row">' + head + '<input class="field pf-input pf-text" type="text"' + attrs +
        (f.itemType ? ' data-witemtype="' + esc(f.itemType) + '"' : '') +
        ' value="' + esc(arrVal) + '" placeholder="用顿号或逗号分隔"></span></label>';
    }
    return '<label class="pf-row">' + head + '<input class="field pf-input pf-text" type="text"' + attrs +
      ' value="' + esc(String(raw == null ? "" : raw)) + '"></span></label>';
  }

  function openProfile() {
    var s = Game.State.get();
    currentSheet = "profile";
    var pDefs = (GameData.rules && GameData.rules.playerStats) || {};
    var pKeys = Object.keys(pDefs).filter(function (k) { return !pDefs[k].hidden; });

    // 按 group 分组（没有 group 就归到「其他」），保持 rules 里的声明顺序
    var groups = [], gIndex = {};
    function groupOfName(g) {
      if (!(g in gIndex)) { gIndex[g] = groups.length; groups.push({ name: g, items: [] }); }
      return groups[gIndex[g]];
    }
    pKeys.forEach(function (k) {
      var g = pDefs[k].group || "其他";
      groupOfName(g).items.push({ kind: "legacy", key: k });
    });

    // WorldState 里声明的玩家字段（例如外观/身体），只要能在档案中编辑就自动出现
    var WS = (window.Game && Game.WorldState) ? Game.WorldState : null;
    var wsFields = [];
    if (WS && WS.listFields) {
      var catLabel = { appearance: "外观", body: "身体", player: "玩家", outfit: "外观" };
      var editableTypes = ["number", "integer", "boolean", "enum", "string", "date", "time", "array"];
      wsFields = (WS.listFields({ scope: "player" }) || []).filter(function (f) {
        if (!f.storage || f.storage.type !== "worldValue") return false;
        if (f.readOnly || f.protected || f.virtual) return false;
        if (editableTypes.indexOf(f.type) < 0) return false;
        if (Array.isArray(f.writeRoles) && f.writeRoles.indexOf("system") < 0) return false;
        return true;
      });
      wsFields.forEach(function (f) {
        groupOfName(catLabel[f.category] || f.category || "其他").items.push({ kind: "world", field: f });
      });
    }

    var playerHtml = groups.map(function (g) {
      var rows = g.items.map(function (item) {
        if (item.kind === "world") return renderWorldProfileField(item.field, s);
        var k = item.key;
        var def = pDefs[k];
        var type = def.type || "number";
        var raw = s.playerStats ? s.playerStats[k] : undefined;
        if (type === "number") {
          var rangeTxt = (def.min != null || def.max != null)
            ? '<span class="pf-range">' + (def.min != null ? def.min : "") + "–" + (def.max != null ? def.max : "") + '</span>' : "";
          return '<label class="pf-row"><span class="pf-label">' + esc(def.name || statName(k)) + '</span>' +
            '<span class="pf-edit"><input class="field pf-input" type="number" data-pkey="' + esc(k) + '" data-ptype="number"' +
            (def.min != null ? ' min="' + def.min + '"' : "") + (def.max != null ? ' max="' + def.max + '"' : "") +
            ' step="any" value="' + esc(String(raw == null ? 0 : raw)) + '">' +
            (def.unit ? '<span class="pf-unit">' + esc(def.unit) + '</span>' : "") + rangeTxt + '</span></label>';
        }
        if (type === "bool") {
          return '<label class="pf-row"><span class="pf-label">' + esc(def.name || statName(k)) + '</span>' +
            '<span class="pf-edit"><input type="checkbox" data-pkey="' + esc(k) + '" data-ptype="bool"' + (raw ? " checked" : "") + '></span></label>';
        }
        var val = type === "tags" ? (Array.isArray(raw) ? raw.join("、") : String(raw || "")) : String(raw == null ? "" : raw);
        return '<label class="pf-row"><span class="pf-label">' + esc(def.name || statName(k)) + '</span>' +
          '<span class="pf-edit"><input class="field pf-input pf-text" type="text" data-pkey="' + esc(k) + '" data-ptype="' + esc(type) + '" value="' + esc(val) + '"></span></label>';
      }).join("");
      return '<div class="sec"><h4>' + esc(g.name) + '</h4>' + rows + '</div>';
    }).join("") || '<div class="empty">还没有玩家数值。</div>';

    var cDefs = (GameData.rules && GameData.rules.characterStats) || {};
    var cKeys = Object.keys(cDefs).filter(function (k) { return !cDefs[k].hidden; });
    var charHtml = Game.State.allChars().map(function (c) {
      var cs = (s.charStats && s.charStats[c.id]) || {};
      var rows = cKeys.map(function (k) {
        var def = cDefs[k];
        var hi = def.max != null ? def.max : (GameData.rules.clamp ? GameData.rules.clamp[1] : 100);
        var lo = def.min != null ? def.min : (GameData.rules.clamp ? GameData.rules.clamp[0] : 0);
        var raw = cs[k] == null ? 0 : cs[k];
        var pct = hi > lo ? Math.max(0, Math.min(100, Math.round((raw - lo) / (hi - lo) * 100))) : 0;
        return '<div class="pf-bond-row"><span class="pf-label">' + esc(def.name || statName(k)) + '</span>' +
          '<span class="pf-bar"><i class="bond-' + esc(k) + '" style="width:' + pct + '%"></i></span>' +
          '<span class="pf-bond-num">' + raw + '<span class="pf-bond-max">/' + hi + '</span></span></div>';
      }).join("");
      return '<div class="pf-char">' + avatarHTML(c, "sm") +
        '<div class="pf-char-main"><div class="pf-char-name">' + esc(c.name) + '</div>' + rows + '</div></div>';
    }).join("");

    var html = [
      '<div class="hint-box">玩家数值和角色数值是分开的两套：上面的「你的数值」只有你一份，可以在这里直接改；' +
      '下面每个角色各自有自己的好感 / 信任，由剧情和事件增减，互不影响。' +
      '旧的玩家数值字段写在 rules.js 的 playerStats 里；新增玩家属性（如发型、发色）写在 data/world-fields.js 的 worldFields 里，' +
      '会自动出现在这里并可保存。</div>',
      '<div class="sec"><h4>玩家数值</h4></div>',
      playerHtml,
      '<div class="btn-row"><button id="pf-save" class="primary">保存玩家数值</button></div>',
      '<div class="sec"><h4>角色数值（各自独立）</h4>',
      '<div class="pf-chars">' + (charHtml || '<div class="empty">还没有角色。</div>') + '</div></div>'
    ].join("");

    openSheet("我的档案", html);
    var saveBtn = $("pf-save");
    if (saveBtn) saveBtn.onclick = function () {
      var inputs = els.sheetBody.querySelectorAll("[data-pkey]");
      var pending = [];
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        var key = el.getAttribute("data-pkey");
        var type = el.getAttribute("data-ptype");
        var val = type === "bool" ? !!el.checked : el.value;
        if (type === "number" && !isFinite(Number(val))) {
          toast(statName(key) + " 要填数字");
          return;
        }
        pending.push({ key: key, value: val });
      }
      var wsInputs = els.sheetBody.querySelectorAll("[data-wfield]");
      for (var wi = 0; wi < wsInputs.length; wi++) {
        var wel = wsInputs[wi];
        var fid = wel.getAttribute("data-wfield");
        var wtype = wel.getAttribute("data-wtype");
        var wlabel = wel.getAttribute("data-wlabel") || fid;
        var wval;
        if (wtype === "boolean") wval = !!wel.checked;
        else if (wtype === "number" || wtype === "integer") {
          if (String(wel.value).trim() === "" || !isFinite(Number(wel.value))) { toast(wlabel + " 要填数字"); return; }
          wval = Number(wel.value);
        } else wval = wel.value;
        pending.push({ fieldId: fid, value: wval });
      }
      var result = Game.State.setPlayerStatsBatch(pending, "手动修改");
      if (!result.ok) { toast(result.reason || "保存失败"); return; }
      Game.State.save();
      toast("玩家数值已保存");
      render();
      openProfile();
    };
  }

  /* ---------- 任务（邀约状态机做底座：待回应 / 已接受 / 已结束） ---------- */

  function openTasks() {
    var s = Game.State.get();
    currentSheet = "tasks";
    var tasks = Game.Tasks.list(s);

    function groupOf(t) {
      if (t.status === "open") return "open";
      if (t.status === "accepted") return "accepted";
      return "closed";
    }
    function taskRow(t) {
      var ev = t.eventId ? Game.Scheduler.byId(t.eventId) : null;
      var html = '<div class="ev-row"><span class="name">' + esc(t.title) + '</span> ' +
        '<span class="mini">' + esc(Game.Tasks.STATUS_LABEL[t.status] || t.status) +
        (t.from ? ' · ' + esc(Game.State.charName(t.from)) : '') +
        (ev ? ' · ' + esc(Game.Tasks.placeSlotText(ev)) : '') +
        (t.deadlineAbs != null ? ' · 最晚 ' + esc(Game.Tasks.absText(t.deadlineAbs)) : '') +
        '</span>';
      if (t.desc) html += '<div class="mini">' + esc(t.desc) + '</div>';
      if (t.settle) {
        var d = Object.keys(t.settle.delta || {}).map(function (k) { return statName(k) + " " + t.settle.delta[k]; });
        var cdParts = [];
        var cd = t.settle.charDelta || {};
        Object.keys(cd).forEach(function (cid) {
          Object.keys(cd[cid] || {}).forEach(function (k) {
            cdParts.push(Game.State.charName(cid) + " " + statName(k) + " " + cd[cid][k]);
          });
        });
        var allD = d.concat(cdParts).join("、");
        html += '<div class="mini">结算（' + esc(t.settle.at) + ' · ' + esc(t.settle.reason) + '）：' +
          esc(t.settle.effects || "没写效果") + (allD ? ' → 实际 ' + esc(allD) : '') + '</div>';
      }
      if (t.status === "open") {
        html += '<div class="btn-row" style="margin-top:4px">' +
          '<button class="primary" data-task-act="accept" data-task-id="' + esc(t.id) + '">接受</button>' +
          '<button data-task-act="decline" data-task-id="' + esc(t.id) + '">拒绝</button>' +
          '<button data-task-act="later" data-task-id="' + esc(t.id) + '">先不回</button>' +
          '</div>';
      }
      return html + '</div>';
    }

    var groups = [
      { key: "open", title: "待回应" },
      { key: "accepted", title: "已接受" },
      { key: "closed", title: "已结束" }
    ];
    var html = "";
    var any = false;
    groups.forEach(function (g) {
      var arr = tasks.filter(function (t) { return groupOf(t) === g.key; });
      if (!arr.length) return;
      any = true;
      html += '<div class="sec"><h4>' + g.title + '（' + arr.length + '）</h4>' + arr.map(taskRow).join("") + '</div>';
    });
    if (!any) {
      html = '<div class="sec"><h4>任务</h4><div class="empty">还没有任务。</div>' +
        '<div class="hint-box">剧情条件满足时，角色的邀约会自动出现在这里：点「接受」后要到了约定地点和时段才会开演；' +
        '「拒绝」、过期没回应、答应了没去都会各按事件里写好的后果结算。</div></div>';
    }
    openSheet("任务", html);
    Array.prototype.forEach.call(els.sheetBody.querySelectorAll("[data-task-act]"), function (btn) {
      btn.onclick = function () {
        var act = btn.getAttribute("data-task-act");
        var id = btn.getAttribute("data-task-id");
        var r = Game.Tasks.respond(Game.State.get(), id, act);
        if (!r.ok) { toast(r.reason || "不能这么做"); return; }
        if (r.later) toast("先放着，还没回应（过期会按错过结算）");
        else if (act === "accept") toast("已接受：到约定地点和时段才会开演");
        else toast("已拒绝");
        refreshAll();
      };
    });
  }

  /* ---------- 日志 ---------- */

  function openLog() {
    var s = Game.State.get();
    currentSheet = "log";
    var entries = s.log.slice(-150);
    if (!entries.length) { openSheet("日志", '<div class="empty">还没有记录。</div>'); return; }
    var html = entries.map(function (r) {
      var head = "第" + r.day + "天 " + (Game.State.SLOT_LABEL[r.slot] || "") + " · " + Game.State.placeName(r.place);
      if (r.chatId && r.chatId !== "scene") head += " · " + (r.chatLabel || "微信私聊");
      var body;
      if (r.kind === "say") {
        body = esc(Game.State.charName(r.speaker)) + "：" + esc(r.text);
      } else if (r.kind === "summary") {
        body = '<span class="mini">【旧版摘要】</span>' + esc(r.text);
      } else if (r.kind === "task") {
        body = '<span class="mini">【任务】</span>' + esc(r.text);
      } else {
        body = esc(r.text);
      }
      return '<div class="ev-row"><span class="mini">' + esc(head) + '</span><div>' + body + '</div></div>';
    }).join("");
    openSheet("日志（最近 150 条）", html);
  }

  function openDebug() {
    currentSheet = "debug";
    openSheet("调试", "");
    Game.Debug.renderInto(els.sheetBody);
  }

  /* ---------- 设置 ---------- */

  /* ---------- 事件与动作内容库（内容包管理） ---------- */

  function readFileText(file) {
    if (file && typeof file.text === "function") return file.text();
    return new Promise(function (resolve, reject) {
      try {
        var fr = new FileReader();
        fr.onload = function () { resolve(String(fr.result || "")); };
        fr.onerror = function () { reject(fr.error || new Error("读取文件失败")); };
        fr.readAsText(file);
      } catch (e) { reject(e); }
    });
  }

  function contentLibStorageText() {
    var mode = "";
    try { mode = Game.Store.mode(); } catch (e) { mode = "memory"; }
    if (mode === "indexeddb") return "内容库保存在本机浏览器 IndexedDB 的独立表 contentPacks 中，与存档完全分开：导入/导出/重开存档不会改动内容包，卸载内容包也不会清空存档历史。";
    if (mode === "localstorage") return "当前浏览器回退到本地存储，内容包存放在与存档分开的命名空间（textgame.contentpacks.v1），不会污染存档。";
    return "当前浏览器不允许本地保存：内容包只在本次会话有效，刷新会丢失，请用「导出 JSON」备份。";
  }

  function contentPackCard(p) {
    var typeLabel = p.packType === "interaction-events" ? "事件包" : "动作包";
    var badges = [
      p.builtin ? '<span class="mini">内置</span>' : '<span class="mini">用户包</span>',
      p.enabled ? '<span class="ok-mark">已启用</span>' : '<span class="bad-mark">已停用</span>'
    ].join(" · ");
    var entries = (p.entries || []).map(function (e) {
      return '<div class="ev-row"><span class="name">' + esc(e.name || e.id) + '</span> <span class="mini">' + esc(e.id) + ' · ' + esc(e.category || "") +
        (e.enabled === false ? " · 条目已停用" : "") + '</span></div>';
    }).join("");
    return '<div class="directive" data-pack-card="' + esc(p.packId) + '">' +
      '<div class="dh"><span class="name">' + esc(p.packName) + '</span><span class="mini">' + typeLabel + ' v' + esc(p.packVersion) + ' · ' + p.count + ' 条 · ' + badges + '</span></div>' +
      '<div class="mini">packId：' + esc(p.packId) + (p.description ? '　' + esc(p.description) : '') + '</div>' +
      '<details class="dbg-act-det"><summary class="mini">查看内容（' + p.count + ' 条）</summary>' + (entries || '<div class="mini">（空）</div>') + '</details>' +
      '<div class="btn-row" style="margin-top:6px">' +
        '<button type="button" data-lib-export="' + esc(p.packId) + '">导出 JSON</button>' +
        '<button type="button" data-lib-toggle="' + esc(p.packId) + '" data-on="' + (p.enabled ? "0" : "1") + '">' + (p.enabled ? "停用" : "启用") + '</button>' +
        (p.builtin ? '<span class="mini">内置包不可卸载</span>' : '<button type="button" data-lib-remove="' + esc(p.packId) + '">卸载</button>') +
      '</div></div>';
  }

  function contentPreviewHtml() {
    if (!contentLibPreview) return "";
    if (contentLibPreview.error) {
      return '<div class="sec"><h4>导入预览</h4><div class="bad-mark">读取失败</div><div class="mini">' + esc(contentLibPreview.error) + '</div>' +
        '<div class="btn-row"><button type="button" data-lib-cancel>取消</button></div></div>';
    }
    var pv = contentLibPreview.preview || {};
    var typeLabel = pv.packType === "interaction-events" ? "事件包" : (pv.packType === "actions" ? "动作包" : "未知类型");
    var html = ['<div class="sec"><h4>导入预览：' + esc(pv.packName || "(未命名)") + '</h4>'];
    html.push('<div class="row"><span class="k">包信息</span><span class="v">' + typeLabel + ' · packId ' + esc(pv.packId || "—") + ' · 版本 ' + esc(pv.packVersion || "—") + ' · 文件名 ' + esc(contentLibPreview.fileName || "") + '</span></div>');
    html.push('<div class="row"><span class="k">条目统计</span><span class="v">共 ' + esc(pv.itemCount || 0) + ' 条；其中新增 ' + esc(pv.newCount || 0) + ' 条，现有内容中已有 ' + esc(pv.existingCount || 0) + ' 条' +
      (pv.samePackItemOverlap ? '（与现有同 ID 包重合 ' + esc(pv.samePackItemOverlap) + ' 条）' : '') + '</span></div>');
    html.push('<div class="row"><span class="k">冲突检查</span><span class="v">packId 冲突：' + (pv.packIdConflict ? '<span class="bad-mark">有</span>' : '无') +
      '　内容 ID 冲突：' + ((pv.contentConflicts && pv.contentConflicts.length) ? '<span class="bad-mark">' + esc(pv.contentConflicts.length) + ' 个</span>' : '无') +
      '　校验错误：' + ((pv.errors && pv.errors.length) ? '<span class="bad-mark">' + esc(pv.errors.length) + ' 个</span>' : '0') +
      '　警告：' + ((pv.warnings && pv.warnings.length) ? esc(pv.warnings.length) + ' 个' : '0') + '</span></div>');
    if (pv.description) html.push('<div class="mini">说明：' + esc(pv.description) + '</div>');
    if (pv.packIdConflict && pv.existingPack) {
      html.push('<div class="hint-box">已安装同 packId 的内容包「' + esc(pv.existingPack.packName) + '」v' + esc(pv.existingPack.packVersion) + '（' + esc(pv.existingPack.count) + ' 条）。请明确选择：取消导入 / 保留现有包 / 替换现有包。</div>');
    }
    if (pv.errors && pv.errors.length) {
      html.push('<div class="bad-mark">校验/冲突错误（必须修正后才能导入）</div><div class="mini">' + pv.errors.map(function (e) { return "· " + esc(e); }).join("<br>") + '</div>');
    }
    if (pv.warnings && pv.warnings.length) {
      html.push('<details class="dbg-act-det"><summary class="mini">警告（' + pv.warnings.length + ' 条）</summary><div class="mini">' + pv.warnings.map(function (e) { return "· " + esc(e); }).join("<br>") + '</div></details>');
    }
    html.push('<div class="btn-row">');
    if (pv.canReplace) {
      html.push('<button type="button" data-lib-cancel>取消导入</button>');
      html.push('<button type="button" data-lib-keep>保留现有包</button>');
      html.push('<button type="button" class="primary" data-lib-confirm-replace' + (contentLibBusy ? ' disabled' : '') + '>替换现有包</button>');
    } else if (pv.canImportNew) {
      html.push('<button type="button" data-lib-cancel>取消导入</button>');
      html.push('<button type="button" class="primary" data-lib-confirm' + (contentLibBusy ? ' disabled' : '') + '>确认导入</button>');
    } else {
      html.push('<button type="button" data-lib-cancel>关闭预览</button>');
      html.push('<button type="button" disabled>无法导入</button>');
    }
    html.push('</div></div>');
    return html.join("");
  }

  function renderContentLibrary() {
    var packs = Game.ContentPacks.listPacks();
    var evPacks = packs.filter(function (p) { return p.packType === "interaction-events"; });
    var acPacks = packs.filter(function (p) { return p.packType === "actions"; });
    var li = Game.ContentPacks.loadInfo ? Game.ContentPacks.loadInfo() : { error: "" };
    var R = Game.ContentRules || {};
    var html = [];
    html.push('<div class="sec"><h4>内容库（事件包 / 动作包）</h4>' +
      '<div class="mini">' + esc(contentLibStorageText()) + '</div>' +
      '<div class="mini">全局评分公式、默认权重与上限集中在规则配置里，内容包只提供条目自身的特征与亲和度，不能改写全局公式。停用或卸载内容包不会污染存档：已触发的互动事件按进入时的快照继续跑完，结束后不再抽取已停用的内容。</div>' +
      (li.error ? '<div class="bad-mark">' + esc(li.error) + '</div>' : '') +
      (contentLibMsg ? '<div class="' + contentLibMsgKind + '" id="lib-msg">' + esc(contentLibMsg) + '</div>' : '') +
      '</div>');
    html.push(contentPreviewHtml());

    function importRow(type, inputId, btnLabel) {
      return '<div class="btn-row">' +
        '<button type="button" data-lib-pick="' + inputId + '">' + btnLabel + '</button>' +
        '<input type="file" id="' + inputId + '" accept=".json,application/json" style="display:none">' +
        '</div>';
    }

    html.push('<div class="sec"><h4>事件包（互动事件池）</h4>' +
      '<div class="mini">导入只接受 schemaVersion 1、packType = "interaction-events" 的 JSON 内容包；导入前会先预览，不会静默覆盖。</div>' +
      importRow("interaction-events", "lib-event-file", "导入事件包…") +
      evPacks.map(contentPackCard).join("") + '</div>');

    html.push('<div class="sec"><h4>动作包（动作池）</h4>' +
      '<div class="mini">导入只接受 schemaVersion 1、packType = "actions" 的 JSON 内容包；动作条目只在互动事件的动作轮运行。</div>' +
      importRow("actions", "lib-action-file", "导入动作包…") +
      acPacks.map(contentPackCard).join("") + '</div>');

    html.push('<div class="sec"><h4>全局规则（只读）</h4><div class="mini">' +
      '事件七维默认权重：情境 .28 / 关系 .14 / 情绪 .16 / 玩家信号 .14 / 性格 .09 / 作息 .09 / 新鲜度 .10；基础分 26，候选窗口 ' + esc((R.EVENT_SCORING && R.EVENT_SCORING.maxCandidates) || 5) + '。' +
      '<br>动作六维默认权重：关系 / 情境 / 性格 / 情绪 / 玩家信号 / 新鲜度 各 1/6；基础分 20，候选窗口 ' + esc((R.ACTION_SCORING && R.ACTION_SCORING.maxCandidates) || 5) + '。' +
      '<br>角色行为画像 7 维：主动性 / 社交偏好 / 情绪表达倾向 / 关系推进速度 / 冲突处理方式 / 情感开放度 / 新鲜事物接受度；缺失时全维度中性 0.5，只影响软评分，不改变硬性准入或同意边界。' +
      '</div></div>');
    html.push('<div class="btn-row"><button type="button" id="lib-close-btn">关闭</button></div>');

    if (currentSheet !== "content-library") {
      currentSheet = "content-library";
      openSheet("事件与动作内容库", html.join(""));
    } else {
      els.sheetBody.innerHTML = html.join("");
    }
    bindContentLibraryEvents();
  }

  function setContentLibMsg(msg, kind) {
    contentLibMsg = msg || "";
    contentLibMsgKind = kind === "bad" ? "bad-mark" : (kind === "ok" ? "ok-mark" : "mini");
  }

  async function handleContentFile(input, expectedType) {
    var file = input && input.files && input.files[0];
    if (!file) return;
    contentLibPreview = { raw: null, preview: null, fileName: file.name, error: "" };
    try {
      if (file.size > 1024 * 1024) throw new Error("文件超过 1 MB，内容包上限为 512 KB");
      var text = await readFileText(file);
      var raw;
      try { raw = JSON.parse(text); }
      catch (e) { throw new Error("不是合法的 JSON 文件：" + ((e && e.message) || e)); }
      var pv = await Game.ContentPacks.previewImport(raw);
      if (expectedType && pv.packType && pv.packType !== expectedType) {
        pv.warnings = pv.warnings || [];
        pv.warnings.unshift("该文件的 packType 是 " + pv.packType + "，将导入为对应类型的内容包");
      }
      contentLibPreview = { raw: raw, preview: pv, fileName: file.name, error: "" };
      contentLibMsg = "";
    } catch (e) {
      contentLibPreview = { raw: null, preview: null, fileName: file.name, error: String((e && e.message) || e) };
    }
    input.value = "";
    renderContentLibrary();
  }

  function downloadPackJson(packId) {
    try {
      var text = Game.ContentPacks.exportPack(packId);
      if (!text) { setContentLibMsg("导出失败：未找到内容包 " + packId, "bad"); renderContentLibrary(); return; }
      var blob = new Blob([text], { type: "application/json;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = packId.replace(/[^A-Za-z0-9._-]/g, "_") + ".json";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (e) {} }, 300);
      setContentLibMsg("已导出 " + a.download + "（" + text.length + " 字符）", "ok");
      renderContentLibrary();
    } catch (e) {
      setContentLibMsg("导出失败：" + ((e && e.message) || e), "bad");
      renderContentLibrary();
    }
  }

  function bindContentLibraryEvents() {
    var body = els.sheetBody;
    if (!body) return;
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-pick]"), function (btn) {
      btn.onclick = function () {
        var inp = $(btn.getAttribute("data-lib-pick"));
        if (inp) inp.click();
      };
    });
    ["lib-event-file", "lib-action-file"].forEach(function (id) {
      var inp = $(id);
      if (inp) inp.onchange = function () { handleContentFile(inp, id === "lib-event-file" ? "interaction-events" : "actions"); };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-cancel]"), function (btn) {
      btn.onclick = function () { contentLibPreview = null; setContentLibMsg("已取消导入，未做任何改动", "mini"); renderContentLibrary(); };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-keep]"), function (btn) {
      btn.onclick = function () { contentLibPreview = null; setContentLibMsg("已保留现有内容包，未做任何改动", "ok"); renderContentLibrary(); };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-confirm],[data-lib-confirm-replace]"), function (btn) {
      btn.onclick = async function () {
        if (contentLibBusy || !contentLibPreview || !contentLibPreview.raw) return;
        var replace = btn.hasAttribute("data-lib-confirm-replace");
        contentLibBusy = true;
        btn.disabled = true;
        var raw = contentLibPreview.raw;
        var name = (contentLibPreview.preview && contentLibPreview.preview.packName) || "内容包";
        var res = await Game.ContentPacks.importPack(raw, { replaceExisting: replace });
        contentLibBusy = false;
        if (res && res.ok) {
          contentLibPreview = null;
          setContentLibMsg((replace ? "已替换内容包「" : "已导入内容包「") + name + "」，共 " + ((res.summary && res.summary.itemCount) || 0) + " 条" +
            ((res.warnings && res.warnings.length) ? "（有 " + res.warnings.length + " 条警告）" : ""), "ok");
          renderContentLibrary();
          toast((replace ? "已替换内容包：" : "已导入内容包：") + name);
        } else {
          setContentLibMsg("导入失败：" + ((res && res.errors && res.errors.join("；")) || "未知错误"), "bad");
          if (contentLibPreview && contentLibPreview.preview && res && res.errors && res.errors.length) {
            contentLibPreview.preview.errors = res.errors.slice();
          }
          renderContentLibrary();
        }
      };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-toggle]"), function (btn) {
      btn.onclick = async function () {
        if (contentLibBusy) return;
        var pid = btn.getAttribute("data-lib-toggle");
        var on = btn.getAttribute("data-on") === "1";
        contentLibBusy = true;
        var res = await Game.ContentPacks.setEnabled(pid, on);
        contentLibBusy = false;
        if (res && res.ok) {
          setContentLibMsg((on ? "已启用 " : "已停用 ") + pid + (on ? "" : "；已触发的互动事件会按进入时的快照继续完成"), "ok");
          toast(on ? "内容包已启用" : "内容包已停用（进行中的互动会按快照跑完）");
        } else {
          setContentLibMsg("操作失败：" + ((res && res.errors && res.errors.join("；")) || "未知错误"), "bad");
        }
        renderContentLibrary();
      };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-remove]"), function (btn) {
      btn.onclick = async function () {
        if (contentLibBusy) return;
        var pid = btn.getAttribute("data-lib-remove");
        if (!confirm("确定卸载内容包 " + pid + " 吗？不会删除存档、历史记录或已触发互动的快照。")) return;
        contentLibBusy = true;
        var res = await Game.ContentPacks.removePack(pid);
        contentLibBusy = false;
        if (res && res.ok) {
          setContentLibMsg("已卸载内容包 " + pid, "ok");
          toast("内容包已卸载");
        } else {
          setContentLibMsg("卸载失败：" + ((res && res.errors && res.errors.join("；")) || "未知错误"), "bad");
        }
        renderContentLibrary();
      };
    });
    Array.prototype.forEach.call(body.querySelectorAll("[data-lib-export]"), function (btn) {
      btn.onclick = function () { downloadPackJson(btn.getAttribute("data-lib-export")); };
    });
    var closeBtn = $("lib-close-btn");
    if (closeBtn) closeBtn.onclick = closeSheet;
  }

  async function openContentLibrary() {
    contentLibPreview = null;
    setContentLibMsg("", "mini");
    if (Game.ContentPacks && Game.ContentPacks.ensureLoaded) {
      try { await Game.ContentPacks.ensureLoaded(); } catch (e) { setContentLibMsg("读取内容库失败：" + ((e && e.message) || e), "bad"); }
    }
    renderContentLibrary();
  }

  function openSettings() {
    var s = Game.State.get();
    var cfg = s.settings || {};
    var defs = (GameData.rules && GameData.rules.reply) || {};
    var dw = (defs.world && defs.world.maxTokens) || 700;
    var dp = (defs.phone && defs.phone.maxTokens) || 120;
    currentSheet = "settings";
    var html = [
      '<div class="sec"><h4>重新开始这一局</h4>',
      '<div class="hint-box">只回滚这一局的游戏内容：日期时段、地点、人物状态与数值、事件进度、流水账/角色记忆、微信聊天记录、任务、长期记忆压缩、调用记录和剧情卡片进度都会回到开局。模型配置（接口地址、模型、密钥、采样参数、模拟/真实模式）、角色卡（含世界书）和自定义头像都会保留；剧情包与媒体资源库独立保存，不随重开删除。</div>',
      '<div class="btn-row"><button id="set-reset">重新开始（只回滚游戏内容）</button></div></div>',

      '<div class="sec"><h4>事件与动作内容库</h4>',
      '<div class="hint-box">导入/导出/启用/停用/卸载事件包与动作包。内容包独立保存在浏览器中，不随存档导入导出或重开而改变；导入前会先预览、检查 ID 冲突，不会静默覆盖。</div>',
      '<div class="btn-row"><button id="set-content-library" type="button">打开内容库…</button></div></div>',

      '<div class="sec"><h4>剧情与媒体资源</h4>',
      '<div class="hint-box">导入剧情卡片 JSON、查看/启用/停用/卸载剧情包并试玩；管理图片、GIF、视频媒体资源库。剧情包与媒体独立保存在浏览器中，不随重开删除；剧情进度随存档保存。</div>',
      '<div class="btn-row"><button id="set-story-library" type="button">打开剧情与媒体库…</button></div></div>',

      '<div class="sec"><h4>运行模式</h4><div class="btn-row">',
      '<button id="set-mock"' + (cfg.mock ? ' class="primary"' : '') + '>模拟（不联网）</button>',
      '<button id="set-real"' + (!cfg.mock ? ' class="primary"' : '') + '>真实接口</button>',
      '</div><div class="hint-box">模拟模式不发任何请求，回固定的占位台词，用来测玩法。真实接口才会发请求、花额度。</div></div>',

      '<div class="sec"><h4>接口地址</h4>',
      '<input id="set-endpoint" class="field" placeholder="https://api.deepseek.com/v1" value="' + esc(cfg.endpoint) + '">',
      '<div class="hint-box">填到 /v1 为止就行，程序自己接 /chat/completions 和 /models；只填域名会自动补 https。' +
      '如果接口不允许网页直连（报「Failed to fetch」），用文件夹里的 proxy.py 起本地转发，这里填 http://127.0.0.1:8787/v1。</div></div>',

      '<div class="sec"><h4>模型</h4>',
      '<div class="param-row2"><input id="set-model" class="field" placeholder="deepseek-chat" value="' + esc(cfg.model) + '">' +
      '<button id="set-fetch-models" type="button">拉取模型列表</button></div>',
      '<select id="set-model-list" class="field" style="display:none;margin-top:8px"></select>',
      '<div class="hint-box">「拉取模型列表」会请求 {接口地址}/models，把账号下可用的模型列出来，选一个自动填入。普通 RP 建议用非思考模型（如 deepseek-chat）。</div></div>',

      '<div class="sec"><h4>密钥</h4>',
      '<input id="set-key" class="field" type="password" placeholder="sk-..." value="' + esc(cfg.apiKey) + '">',
      '<div class="hint-box">只存在这台电脑的浏览器里，代码里没有写任何密钥。导出存档时会自动剔除密钥。</div></div>',

      '<div class="sec"><h4>采样参数</h4>',
      '<div class="param-grid">',
      paramItem("set-temperature", "温度 temperature", "0 ~ 2，越高越发散，默认 0.9", cfg.temperature, "0", "2", "0.05"),
      paramItem("set-topp", "top_p", "0 ~ 1，核采样，默认 1", cfg.topP, "0", "1", "0.01"),
      paramItem("set-frequency", "frequency_penalty", "-2 ~ 2，重复词惩罚，默认 0", cfg.frequencyPenalty, "-2", "2", "0.1"),
      paramItem("set-presence", "presence_penalty", "-2 ~ 2，新话题惩罚，默认 0", cfg.presencePenalty, "-2", "2", "0.1"),
      '</div>',
      '<div class="hint-box">这四个值会原样写进 /chat/completions 请求体；越界或留空会自动夹回默认值。不同平台支持程度不同，有的平台会忽略不支持的参数。</div></div>',

      '<div class="sec"><h4>回复长度与思考</h4>',
      '<div class="param-grid">',
      paramItem("set-world-max", "大世界回复上限", "token，默认 " + dw, cfg.worldMaxTokens || dw, "32", "8192", "16"),
      paramItem("set-phone-max", "微信回复上限", "token，默认 " + dp, cfg.phoneMaxTokens || dp, "16", "4096", "8"),
      paramItem("set-reasoning-reserve", "思考预留（推理模型）", "0 = 自动按模型名预留 3072", cfg.reasoningReserve || 0, "0", "16384", "256"),
      '</div>',
      '<div class="hint-box">实际 max_tokens = 回复上限 + 思考预留。思考预留填 0 时：模型名带 reasoner / deepseek-r1 / qwq / thinking 等会自动预留 3072，普通模型不预留。' +
      '用推理模型时建议填 4096；如果还报“正文被思考挤空”，最稳的是换普通对话模型。</div>' +
      '<label class="param-check"><input type="checkbox" id="set-stream"' + (cfg.stream !== false ? ' checked' : '') + '> <span>流式输出（模型一边思考/回复，一边显示；需要 proxy.py 也支持流式转发）</span></label></div>',

      '<div class="btn-row"><button id="set-template" type="button">恢复默认参数</button><button id="set-test" type="button">测试连接</button><button id="set-save" class="primary" type="button">保存</button></div>',
      '<div id="set-result" class="mini" style="margin-top:10px"></div>'
    ].join("");

    openSheet("模型配置", html);
    $("set-content-library").onclick = function () { openContentLibrary(); };
    $("set-story-library").onclick = function () { if (Game.StoryUI && Game.StoryUI.openLibrary) Game.StoryUI.openLibrary(); };
    $("set-reset").onclick = function () {
      if (!confirm("确定重新开始吗？这一局的进度、人物状态、角色记忆、聊天记录和剧情卡片进度会回到开局；模型配置、角色卡（含世界书）、头像和剧情包/媒体资源库保留。")) return;
      applySettings(null);
      Game.State.reset();
      Game.Scheduler.boot(Game.State.get());
      if (Game.StoryUI && Game.StoryUI.onStateChanged) Game.StoryUI.onStateChanged();
      channel = "world";
      closeSheet();
      refreshAll();
      toast("已重新开始：第 1 天早 · 家");
    };
    $("set-mock").onclick = function () { applySettings(true); openSettings(); };
    $("set-real").onclick = function () { applySettings(false); openSettings(); };
    $("set-save").onclick = function () {
      applySettings(null);
      toast("模型配置已保存");
      openSettings();
    };
    $("set-template").onclick = function () {
      setValue("set-temperature", 0.9);
      setValue("set-topp", 1);
      setValue("set-frequency", 0);
      setValue("set-presence", 0);
      setValue("set-world-max", dw);
      setValue("set-phone-max", dp);
      setValue("set-reasoning-reserve", 0);
      var stEl = $("set-stream"); if (stEl) stEl.checked = true;
      applySettings(null);
      toast("采样与长度参数已恢复默认");
      openSettings();
    };
    $("set-fetch-models").onclick = async function () {
      applySettings(null);
      var box = $("set-result");
      var btn = $("set-fetch-models");
      box.textContent = "正在获取模型列表……";
      btn.disabled = true;
      var res = await Game.Model.listModels(Game.State.get().settings);
      btn.disabled = false;
      if (res.ok) {
        var sel = $("set-model-list");
        sel.innerHTML = '<option value="">模型列表（' + res.models.length + ' 个，选一个自动填入）</option>' +
          res.models.map(function (id) { return '<option value="' + esc(id) + '">' + esc(id) + '</option>'; }).join("");
        sel.style.display = "block";
        sel.onchange = function () { if (this.value) { $("set-model").value = this.value; this.selectedIndex = 0; } };
        box.innerHTML = '<span class="ok-mark">✔ 已获取 ' + res.models.length + ' 个模型</span>';
      } else {
        box.innerHTML = '<span class="bad-mark">✘ 获取失败</span>\n' + esc(res.error || "未知错误");
      }
    };
    $("set-test").onclick = async function () {
      applySettings(null);
      var box = $("set-result");
      box.textContent = "测试中……";
      var btn = $("set-test");
      btn.disabled = true;
      var res = await Game.Model.ping();
      btn.disabled = false;
      if (res.ok) {
        box.innerHTML = '<span class="ok-mark">✔ 连接正常</span> 接口回了：' + esc(res.text || "");
      } else {
        box.innerHTML = '<span class="bad-mark">✘ 失败</span>\n' + esc(res.error || "未知错误");
      }
    };
  }

  function setValue(id, v) { var el = $(id); if (el) el.value = String(v); }
  function readValue(id) { var el = $(id); return el ? el.value : ""; }

  function paramItem(id, label, hint, value, min, max, step) {
    return '<label class="param-item" for="' + id + '"><span>' + esc(label) + '</span>' +
      '<input id="' + id + '" class="field" type="number" min="' + min + '" max="' + max + '" step="' + step + '" value="' + esc(String(value == null ? "" : value)) + '">' +
      '<small>' + esc(hint) + '</small></label>';
  }

  // mock=null 表示只读输入框、不改模式
  function applySettings(mock) {
    var s = Game.State.get();
    var defs = (GameData.rules && GameData.rules.reply) || {};
    var dw = (defs.world && defs.world.maxTokens) || 700;
    var dp = (defs.phone && defs.phone.maxTokens) || 120;
    var e = $("set-endpoint"), m = $("set-model"), k = $("set-key");
    if (e) s.settings.endpoint = e.value.trim();
    if (m) s.settings.model = m.value.trim();
    if (k) s.settings.apiKey = k.value.trim();

    var sp = Game.Model.samplingParams({
      temperature: readValue("set-temperature"),
      topP: readValue("set-topp"),
      frequencyPenalty: readValue("set-frequency"),
      presencePenalty: readValue("set-presence")
    });
    s.settings.temperature = sp.temperature;
    s.settings.topP = sp.top_p;
    s.settings.frequencyPenalty = sp.frequency_penalty;
    s.settings.presencePenalty = sp.presence_penalty;

    var wm = parseInt(readValue("set-world-max"), 10);
    var pm = parseInt(readValue("set-phone-max"), 10);
    var rr = parseInt(readValue("set-reasoning-reserve"), 10);
    s.settings.worldMaxTokens = (wm > 0) ? Math.max(32, Math.min(8192, wm)) : dw;
    s.settings.phoneMaxTokens = (pm > 0) ? Math.max(16, Math.min(4096, pm)) : dp;
    s.settings.reasoningReserve = (rr > 0) ? Math.min(16384, rr) : 0;
    var stEl = $("set-stream");
    if (stEl) s.settings.stream = !!stEl.checked;
    // 新页面已经用 worldMaxTokens / phoneMaxTokens / reasoningReserve 显式管理预算，旧字段归位
    s.settings.maxTokens = 1200;

    if (mock !== null && mock !== undefined) s.settings.mock = !!mock;
    Game.State.save();
    render();
  }

  function refreshAll() {
    render();
    if (currentSheet === "debug") Game.Debug.renderInto(els.sheetBody);
    if (currentSheet === "log") openLog();
    if (currentSheet === "settings") openSettings();
    if (currentSheet === "tasks") openTasks();
    if (currentSheet === "characters") renderCharactersSheet(charEditId);
    if (currentSheet === "prompts") renderPromptsSheet();
  }

  return {
    init: init,
    render: render,
    refreshAll: refreshAll,
    onStoryStarted: onStoryStarted,
    ensureInitialStoryPerformance: ensureInitialStoryPerformance,
    beginStoryPerformanceInput: beginStoryPerformanceInput,
    runStoryPerformanceInput: runStoryPerformanceInput,
    performanceCancelFeedback: performanceCancelFeedback,
    toast: toast,
    closeSheet: closeSheet,
    openSheet: openSheet,
    openDrawer: openDrawer,
    closeDrawer: closeDrawer,
    openCharacters: openCharacters,
    openPrompts: openPrompts,
    openContentLibrary: openContentLibrary,
    drawerOpen: function () { return drawerOpen; },
    showSaveError: showSaveError,
    openChannel: function (ch) {
      channel = ch || "world";
      if (channel.indexOf("p:") === 0) {
        var s = Game.State.get();
        var chat = Game.Phone.privateChatFor(s, channel.slice(2)) || Game.Phone.createPrivate(s, channel.slice(2)).chat;
        Game.Phone.markRead(s, chat.id);
      }
      render();
    },
    currentChannel: function () { return channel; }
  };
})();
