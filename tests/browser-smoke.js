#!/usr/bin/env node
/* 浏览器冒烟测试（可选）—— 用本机 Edge（Chromium）无头模式打开真正的 index.html，
 * 在页面里跑阶段一的界面级验收。用法：
 *
 *     node tests/browser-smoke.js
 *
 * 需要本机装了 Edge：C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
 * （或设置环境变量 EDGE_PATH 指到别的 Chromium 内核浏览器）
 *
 * 它检查：
 *   B1 双击打开（file://）能正常启动；存档走 IndexedDB，没有报错
 *   B2 旧的 localStorage v1 存档自动迁移到 IndexedDB，旧原文保留、备份存在
 *   B3 大世界走一遍：晚上咖啡店 私下告诉同事 → 对在场所有人说 → 结束本场 → 不再弹摘要、不写摘要记录
 *      → 原话直接留在流水账里，witnesses 各是各的
 *   B4 调试面板：模型调用有筛选 chips、可筛选、每条有完整请求体
 *   B5 保存失败横幅：写失败时出现、重试成功后消失
 *   B6 页面全程没有未捕获的运行时错误；测试事件默认关闭
 *   B13 重开按钮：只回滚游戏内容，保留模型配置/角色卡（含世界书）/头像
 *   B7 新界面：上半地图热点+场景插画+场景信息；下半频道列表（大世界 + 每个角色一个微信私聊）
 *      → 私聊发消息（只有台词，对方必回）→ 未读红点打开清零 → 删窗口（记忆保留）→ 连记忆一起删
 *      → 调试面板微信私聊 / 任务（骨架）区块；全程不推时段不改数值
 */
"use strict";

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const SOURCE_ROOT = path.join(__dirname, "..");
const EDGE = process.env.EDGE_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9333;
const CONTENT_DIRS = ["characters", "places", "events", "actions", "stories"];
let SITE_ROOT = null;

/* 把通用游戏骨架复制到临时目录，排除用户本地内容与本地清单，再生成空基础清单。
 * 测试只操作临时副本，绝不清理/覆盖真实仓库里的角色卡、剧情、地点和 content-manifest.local.js。 */
function prepareIsolatedSite() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "textgame-smoke-site-"));
  function copyTree(src, dst, depth) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const name = ent.name;
      if (name === ".git" || name === "node_modules") continue;
      if (depth === 0 && CONTENT_DIRS.includes(name)) continue; // 根内容目录单独重建，不复制任何用户 JSON/子目录
      if (depth === 0 && (name === "content-manifest.local.js" || name === "content-manifest.local.js.tmp")) continue;
      const s = path.join(src, name);
      const d = path.join(dst, name);
      if (ent.isDirectory()) copyTree(s, d, depth + 1);
      else if (ent.isFile()) fs.copyFileSync(s, d);
    }
  }
  copyTree(SOURCE_ROOT, tmp, 0);
  for (const dir of CONTENT_DIRS) {
    const target = path.join(tmp, dir);
    fs.mkdirSync(target, { recursive: true });
    const keep = path.join(SOURCE_ROOT, dir, ".gitkeep");
    if (fs.existsSync(keep)) fs.copyFileSync(keep, path.join(target, ".gitkeep"));
  }
  const emptyManifest = {
    schemaVersion: 1,
    generatedAt: "2026-01-01T00:00:00Z",
    characters: [],
    places: [],
    interactionEvents: [],
    actions: [],
    stories: []
  };
  fs.writeFileSync(
    path.join(tmp, "content-manifest.js"),
    "/* 浏览器测试临时空基础清单 */\nwindow.SHIGUANG_CONTENT_MANIFEST = " + JSON.stringify(emptyManifest, null, 2) + ";\n",
    "utf8"
  );
  return tmp;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(u) {
  return new Promise((resolve, reject) => {
    http.get(u, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

function killSmokeBrowsers(needle) {
  if (process.platform !== "win32") return;
  const safe = String(needle || "textgame-smoke-").replace(/'/g, "''");
  const ps = "$p = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -like '*" + safe + "*' }; " +
    "$p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  try { spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore" }); } catch (e) {}
}

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error("找不到浏览器：" + EDGE + "（可以用环境变量 EDGE_PATH 指定）");
  // 清掉上次异常退出残留的无头测试浏览器（只匹配本测试专用临时 profile 前缀，不影响用户正常浏览器）
  killSmokeBrowsers("textgame-smoke-");
  SITE_ROOT = prepareIsolatedSite();
  const INDEX = path.join(SITE_ROOT, "index.html");
  const url = "file:///" + INDEX.replace(/\\/g, "/");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "textgame-smoke-"));
  const proc = spawn(EDGE, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--window-size=390,844",
    "--remote-debugging-port=" + PORT,
    "--user-data-dir=" + profile,
    "about:blank"
  ], { stdio: "ignore" });

  let ws = null;
  const cleanup = () => {
    try { if (ws) ws.close(); } catch (e) {}
    try {
      if (process.platform === "win32") {
        // Edge 可能由启动器重新拉起子进程树，按本次唯一 profile 路径清理整个进程树
        killSmokeBrowsers(path.basename(profile));
        spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
      } else proc.kill();
    } catch (e) {}
    try { if (SITE_ROOT) fs.rmSync(SITE_ROOT, { recursive: true, force: true }); } catch (e) {}
  };
  try {
    // 等调试端口
    let wsUrl = null;
    for (let i = 0; i < 80 && !wsUrl; i++) {
      try {
        const list = await getJson("http://127.0.0.1:" + PORT + "/json/list");
        const page = list.filter((t) => t.type === "page")[0];
        if (page && page.webSocketDebuggerUrl) wsUrl = page.webSocketDebuggerUrl;
      } catch (e) { /* 还没起来 */ }
      if (!wsUrl) await sleep(250);
    }
    if (!wsUrl) throw new Error("Edge 调试端口没起来");

    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("WS 连不上")); });

    let seq = 0;
    const pending = new Map();
    const exceptions = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        const base = (d.exception && d.exception.description) || d.text || "未知异常";
        const loc = d.url ? " @ " + d.url + ":" + ((d.lineNumber || 0) + 1) + ":" + ((d.columnNumber || 0) + 1) : "";
        exceptions.push(base + loc);
      }
    };
    const send = (method, params) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
    await send("Runtime.enable");
    await send("Page.enable");

    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error("页面抛错：" + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
      }
      return r.result.value;
    };
    const waitFor = async (expr, timeoutMs, label) => {
      const t0 = Date.now();
      while (Date.now() - t0 < (timeoutMs || 8000)) {
        try { if (await evalJs(expr)) return true; } catch (e) { /* 页面还在加载 */ }
        await sleep(120);
      }
      throw new Error("等待超时：" + (label || expr));
    };
    const navigate = async (u) => {
      await send("Page.navigate", { url: u });
      await sleep(300);
      await waitFor("document.readyState === 'complete' && window.Game && window.Game.UI && !!Game.State.get() && !!document.getElementById('hud-day') && document.getElementById('hud-day').textContent.length > 0", 10000, "页面启动");
    };

    const checks = [];
    const ok = (name, cond, detail) => {
      if (!cond) throw new Error(name + (detail ? "：" + detail : ""));
      checks.push(name);
      console.log("  ✔ " + name);
    };

    /* ---------- B1 启动与存储 ---------- */
    await navigate(url + "?test=0");
    const mode = await evalJs("Game.Store.mode()");
    ok("B1 页面启动成功（file:// 双击路径）", true);
    console.log("      · 存储模式 = " + mode + (await evalJs("Game.Store.fallbackReason()") ? "（原因：" + (await evalJs("Game.Store.fallbackReason()")) + "）" : ""));
    ok("B1 没有未捕获异常（启动）", exceptions.length === 0, exceptions.join(" | "));
    ok("B6 测试事件默认关闭", await evalJs("window.GameDataTest.on() === false && !GameData.events.some(function(e){ return /^t[3478]_/.test(e.id); })"));

    await evalJs("Game.State.get().day = 1; Game.State.save(); Game.State.flush()");
    ok("B1 存档写入成功（saveError 为空）", (await evalJs("Game.State.saveError()")) === "");
    if (mode === "indexeddb") {
      const inIdb = await evalJs(`(function(){
        return new Promise(function(resolve){
          var req = indexedDB.open("textgame", 3);
          req.onsuccess = function(){
            var db = req.result;
            var names = Array.prototype.slice.call(db.objectStoreNames);
            var g = db.transaction("saves","readonly").objectStore("saves").get("current");
            g.onsuccess = function(){
              var okSave = typeof g.result === "string" && JSON.parse(g.result).version === 6;
              var okStores = names.indexOf("contentPacks") >= 0 && names.indexOf("storyPacks") >= 0 && names.indexOf("media") >= 0;
              db.close(); resolve(okSave && okStores ? true : ("save=" + okSave + ", stores=" + names.join(",")));
            };
            g.onerror = function(){ db.close(); resolve("error"); };
          };
          req.onerror = function(){ resolve("open-error"); };
        });
      })()`);
      ok("B1 存档真的进了 IndexedDB（DB v3，含 contentPacks/storyPacks/media，存档 schema version 6）", inIdb === true, String(inIdb));
    }

    /* ---------- B2 旧存档迁移 ---------- */
    const v1 = {
      version: 1, bootstrapped: true, day: 3, slotIndex: 1, place: "cafe",
      stats: { stamina: 50, stress: 60, familiarity: 7 },
      flags: {}, firedOnce: {}, firedAt: {}, outcome: {}, crossed: {}, pendingCross: {}, issued: {},
      actionUsed: true, chat: { mode: "group", target: null },
      active: [], queue: [], queueTrace: null, invites: [],
      scene: { turns: 0, said: "", startSeq: 0 },
      log: [{ seq: 1, day: 1, slot: "morning", place: "home", kind: "say", speaker: "player", text: "旧存档里的话", witnesses: ["colleague"], eventId: null }],
      statLog: [],
      requests: [{ n: 1, at: "10:00:00", to: "colleague", toName: "同事·林岸", eventId: null, messages: [{ role: "system", content: "旧s" }, { role: "user", content: "旧u" }], reply: "旧r", error: "", leaks: [], url: "", model: "" }],
      seq: 1, seed: 42, settings: { mock: true, endpoint: "", model: "", apiKey: "", maxTokens: 1200 },
      lastEndAt: 0, lastSettle: null, lastSkip: null
    };
    const v1raw = JSON.stringify(v1);
    // 清掉新存档 + 放一份旧档，然后刷新页面
    await evalJs(`(function(raw){
      localStorage.clear();
      localStorage.setItem("textgame.save.v1", raw);
      return new Promise(function(resolve, reject){
        var req = indexedDB.open("textgame", 3);
        req.onupgradeneeded = function(){
          var d = req.result;
          ["saves","contentPacks","storyPacks","media"].forEach(function(n){
            if (!d.objectStoreNames.contains(n)) d.createObjectStore(n);
          });
        };
        req.onsuccess = function(){
          var db = req.result;
          var tx = db.transaction("saves","readwrite");
          tx.objectStore("saves").clear();
          tx.oncomplete = function(){
            db.close();
            setTimeout(function(){ location.reload(); resolve(true); }, 50);
          };
          tx.onerror = function(){ db.close(); reject(tx.error); };
        };
        req.onerror = function(){ reject(req.error); };
      });
    })(${JSON.stringify(v1raw)})`);
    await sleep(400);
    await waitFor("document.readyState === 'complete' && window.Game && Game.UI && !!Game.State.get() && document.getElementById('hud-day').textContent.indexOf('3') >= 0", 10000, "刷新后迁移完成");
    const mig = await evalJs("JSON.stringify({ v: Game.State.get().version, day: Game.State.get().day, info: Game.State.loadInfo(), legacySame: localStorage.getItem('textgame.save.v1'), chatId: Game.State.get().log[0].chatId, calls: Game.State.get().calls.length, hasReq: ('requests' in Game.State.get()) })");
    const m = JSON.parse(mig);
    ok("B2 旧存档自动迁移成 v6（第 3 天保留，旧 stats 拆成两套数值）", m.v === 6 && m.day === 3 && m.chatId === "scene" && m.calls === 1 && m.hasReq === false, mig);
    ok("B2 loadInfo 标记迁移过", m.info.migratedFromV1 === true, mig);
    ok("B2 旧 localStorage 原文原样保留", m.legacySame === v1raw);
    if (mode === "indexeddb") {
      const backup = await evalJs(`(function(){
        return new Promise(function(resolve){
          var req = indexedDB.open("textgame", 3);
          req.onsuccess = function(){
            var db = req.result;
            var g = db.transaction("saves","readonly").objectStore("saves").get("backup:v1");
            g.onsuccess = function(){ db.close(); resolve(g.result === ${JSON.stringify(v1raw)}); };
            g.onerror = function(){ db.close(); resolve(false); };
          };
        });
      })()`);
      ok("B2 IndexedDB 里另存了旧档备份 backup:v1", backup === true);
    }
    await evalJs("Game.State.flush()");

    /* ---------- B3 界面走一遍：私下告诉同事 → 群聊 → 结束本场（不再生成/保存摘要） ---------- */
    await evalJs(`(function(){
      var s = Game.State.get();
      s.settings.mock = true;
      s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
      s.log = []; s.seq = 0; s.calls = []; s.active = []; s.queue = [];
      Game.Scheduler.startSceneAtPlace(s);
      Game.UI.refreshAll();
      return true;
    })()`);
    await waitFor("document.querySelector('#chat-modes [data-target=\"colleague\"]')", 4000, "私下同事按钮");
    await evalJs(`document.querySelector('#chat-modes [data-target="colleague"]').click();`);
    await evalJs(`(function(){ var i = document.getElementById('say-input'); i.value = '暗号是「蓝鲸不要回头」，只告诉你一个人。'; document.getElementById('btn-say').click(); return true; })()`);
    await waitFor("document.getElementById('dialog').textContent.indexOf('〔模拟〕') >= 0", 6000, "同事回话");
    await evalJs(`new Promise(function(r){ setTimeout(r, 150); })`);
    await evalJs(`document.querySelector('#chat-modes [data-mode="group"]').click();`);
    await evalJs(`(function(){ var i = document.getElementById('say-input'); i.value = '今晚先到这儿，明天见。'; document.getElementById('btn-say').click(); return true; })()`);
    await waitFor("document.getElementById('btn-say').disabled === false", 8000, "群聊回话结束");
    await sleep(300);

    await evalJs(`document.getElementById('btn-end').click(); true`);
    await sleep(500);
    const afterEnd = JSON.parse(await evalJs(`JSON.stringify({
      overlayHidden: document.getElementById('overlay').classList.contains('hidden'),
      title: document.getElementById('sheet-title').textContent,
      hasDraft: !!Game.State.get().summaryDraft,
      sums: Game.State.get().log.filter(function(r){ return r.kind === 'summary'; }).length,
      secret: Game.State.get().log.filter(function(r){ return r.kind === 'say' && r.text.indexOf('蓝鲸') >= 0; }).map(function(r){ return { w: r.witnesses, t: r.text }; }),
      group: Game.State.get().log.filter(function(r){ return r.kind === 'say' && r.text.indexOf('明天见') >= 0; }).map(function(r){ return { w: r.witnesses, t: r.text }; })
    })`));
    ok("B3 结束本场不再弹出摘要窗口", afterEnd.overlayHidden === true && afterEnd.title !== "本场摘要", JSON.stringify(afterEnd));
    ok("B3 结束本场不再生成草稿或写入摘要记录", afterEnd.hasDraft === false && afterEnd.sums === 0, JSON.stringify(afterEnd));
    ok("B3 暗号原话只记给同事", afterEnd.secret.length === 1 && afterEnd.secret[0].w.length === 1 && afterEnd.secret[0].w[0] === "colleague" && afterEnd.secret[0].t.includes("蓝鲸"), JSON.stringify(afterEnd.secret));
    ok("B3 公开原话记给全体在场且不含暗号", afterEnd.group.length === 1 && afterEnd.group[0].w.length === 2 && !afterEnd.group[0].t.includes("蓝鲸"), JSON.stringify(afterEnd.group));

    /* ---------- B4 调试面板 ---------- */
    await evalJs(`document.getElementById('btn-debug').click(); true`);
    await waitFor("document.querySelectorAll('#sheet-body [data-call-filter]').length >= 4", 4000, "调试面板模型调用筛选");
    const dbg1 = JSON.parse(await evalJs(`JSON.stringify({
      filters: Array.prototype.map.call(document.querySelectorAll('#sheet-body [data-call-filter]'), function(b){ return b.getAttribute('data-call-filter') + ':' + b.textContent; }),
      calls: document.querySelectorAll('#sheet-body .call').length,
      hasPayload: Array.prototype.every.call(document.querySelectorAll('#sheet-body .call pre.payload'), function(p){ return p.textContent.indexOf('[system]') >= 0; }),
      text: document.getElementById('sheet-body').textContent
    })`));
    ok("B4 调试面板有模型调用筛选（全部/角色/旧版摘要/压缩/连接测试）", dbg1.filters.some((f) => f.startsWith("all:")) && dbg1.filters.some((f) => f.startsWith("colleague:")) && dbg1.filters.some((f) => f.startsWith("kind:summary")), JSON.stringify(dbg1.filters));
    ok("B4 每次调用都有完整请求体", dbg1.calls > 0 && dbg1.hasPayload === true, "calls=" + dbg1.calls);
    ok("B4 调试面板能看到记忆视角/模型调用区块", dbg1.text.includes("记忆视角") && dbg1.text.includes("模型调用"));

    // 筛选：点同事
    await evalJs(`document.querySelector('#sheet-body [data-call-filter="colleague"]').click(); true`);
    await sleep(200);
    const filtered = JSON.parse(await evalJs(`JSON.stringify({
      count: document.querySelectorAll('#sheet-body .call').length,
      allToCol: Array.prototype.every.call(document.querySelectorAll('#sheet-body .call .call-head'), function(h){ return h.textContent.indexOf('→ 同事·林岸') >= 0; }),
      filters: document.querySelectorAll('#sheet-body [data-call-filter]').length
    })`));
    ok("B4 按同事筛选后只剩发给同事的调用", filtered.count > 0 && filtered.allToCol === true && filtered.filters >= 4, JSON.stringify(filtered));
    // 复制文本不含密钥（mock 模式，没有密钥；主要验证函数能出文本）
    const copyText = await evalJs(`Game.Debug.callText(Game.State.get().calls[Game.State.get().calls.length - 1])`);
    ok("B4 单条调用可拼出可复制文本（请求+回复）", typeof copyText === "string" && copyText.includes("【请求】") && copyText.includes("【回复】"), copyText.slice(0, 60));
    await evalJs(`document.querySelector('#sheet-body [data-call-filter="all"]').click(); true`);
    await sleep(150);

    /* ---------- B7 新界面：地图+场景图 / 频道列表 / 微信私聊 ---------- */
    await evalJs(`(function(){
      window.confirm = function(){ return true; };
      var s = Game.State.get();
      s.settings.mock = true;
      s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
      s.log = []; s.seq = 0; s.calls = []; s.chats = []; s.chatSeq = 0; s.tasks = []; s.taskSeq = 0;
      s.playerStats = Game.State.fresh().playerStats;
      s.charStats = Game.State.fresh().charStats;
      s.active = []; s.queue = []; s.scene = { turns: 0, said: "", startSeq: 0 };
      Game.UI.closeSheet();
      Game.UI.openChannel("world");
      return true;
    })()`);
    const layout = JSON.parse(await evalJs(`JSON.stringify({
      chans: Array.prototype.map.call(document.querySelectorAll('#channel-list .chan'), function(c){ return { k: c.getAttribute('data-chan'), t: c.textContent }; }),
      hotspots: document.querySelectorAll('#map-box .hotspot').length,
      here: !!document.querySelector('#map-box .hotspot.here[data-go="cafe"]'),
      art: !!document.querySelector('#scene-art svg'),
      sceneText: document.getElementById('scene-info').textContent,
      worldOk: !!document.getElementById('say-input') && !!document.getElementById('dialog')
    })`));
    ok("B7 频道列表 = 大世界 + 每个角色一个微信私聊", layout.chans.length === 3 && layout.chans[0].k === "world" && layout.chans[1].k === "p:colleague" && layout.chans[2].k === "p:shopkeeper", JSON.stringify(layout.chans.map((c) => c.k)));
    ok("B7 上半有街区地图热点（当前地点高亮）和场景插画", layout.hotspots === 3 && layout.here === true && layout.art === true, JSON.stringify({ h: layout.hotspots, here: layout.here, art: layout.art }));
    ok("B7 右上是当前场景信息（含结束本场），默认显示大世界对话区", layout.sceneText.includes("咖啡店") && layout.sceneText.includes("结束本场") && layout.worldOk === true, layout.sceneText.slice(0, 80));

    // B8 真实布局：不能只看元素在不在 DOM，还要看它有没有被挤出屏幕（旧 #stage 竖向布局曾把场景面板挤没、底部输入框挤出屏幕）
    const geo = JSON.parse(await evalJs(`(function(){
      function r(sel){ var e = document.querySelector(sel); if (!e) return null; var b = e.getBoundingClientRect(); var cs = getComputedStyle(e); return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom, vis: cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0 }; }
      return JSON.stringify({ vw: innerWidth, vh: innerHeight, map: r('.map-panel'), scene: r('.scene-panel'), endBtn: r('#btn-end'), foot: r('.chat-foot'), input: r('#say-input'), send: r('#btn-say'), panel: r('#chat-panel'), scroll: r('.chat-scroll') });
    })()`));
    ok("B8 布局：地图与场景图并排、场景面板在视口内可见", !!geo.map && !!geo.scene && geo.map.vis && geo.scene.vis && geo.map.x + geo.map.w <= geo.scene.x + 1 && geo.scene.right <= geo.vw + 1 && geo.scene.w >= 120, JSON.stringify(geo));
    ok("B8 布局：「结束本场」按钮在视口内、可见可点", !!geo.endBtn && geo.endBtn.vis && geo.endBtn.x >= 0 && geo.endBtn.right <= geo.vw + 1 && geo.endBtn.y >= 0 && geo.endBtn.bottom <= geo.vh + 1, JSON.stringify(geo.endBtn));
    ok("B8 布局：对话区底部输入框和发送按钮在视口内、没被裁掉", !!geo.foot && !!geo.input && !!geo.send && geo.foot.bottom <= geo.vh + 1 && geo.input.vis && geo.send.vis && geo.input.right <= geo.vw + 1 && geo.send.right <= geo.vw + 1 && geo.input.y >= 0 && geo.send.y >= 0 && geo.scroll.y + geo.scroll.h <= geo.foot.y + 1, JSON.stringify({ foot: geo.foot, input: geo.input, send: geo.send, scroll: geo.scroll, vh: geo.vh }));
    ok("B8 布局：顶栏抽屉按钮（☰）可见可点", await evalJs(`(function(){ var e = document.getElementById('btn-drawer'); if (!e) return false; var b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.x >= 0 && b.y >= 0 && b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1; })()`));
    // 宽屏（电脑浏览器）下再量一遍 + 验证抽屉式卡片：点 ☰ 抽屉滑出、主卡片右移变小并带圆角、点频道收起
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const wideExpr = `(function(){
      function r(sel){ var e = document.querySelector(sel); if (!e) return null; var b = e.getBoundingClientRect(); var cs = getComputedStyle(e); return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom, vis: cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0 }; }
      var app = document.getElementById('app');
      return JSON.stringify({ vw: innerWidth, vh: innerHeight, map: r('.map-panel'), scene: r('.scene-panel'), endBtn: r('#btn-end'), panel: r('#chat-panel'), input: r('#say-input'), send: r('#btn-say'), stage: r('#stage'), app: r('#app'), drawer: r('#chan-drawer'), chan: r('#channel-list .chan[data-chan="world"]'), radius: getComputedStyle(app).borderTopLeftRadius, cls: document.getElementById('app-shell').className, backdropOp: getComputedStyle(document.getElementById('drawer-backdrop')).opacity });
    })()`;
    const geoWide = JSON.parse(await evalJs(wideExpr));
    ok("B8 宽屏：场景图在地图右边并排可见，「结束本场」在屏幕内", geoWide.map.x + geoWide.map.w <= geoWide.scene.x + 1 && geoWide.scene.w >= 500 && geoWide.scene.right <= geoWide.vw + 1 && geoWide.endBtn.right <= geoWide.vw + 1 && geoWide.endBtn.bottom <= geoWide.stage.y + geoWide.stage.h + 1 && geoWide.stage.h <= 320, JSON.stringify(geoWide));
    ok("B8 宽屏：关闭时对话区占满整宽，输入框和发送按钮在屏幕内", geoWide.panel.w >= 900 && geoWide.panel.right <= geoWide.vw + 1 && geoWide.input.y > 0 && geoWide.input.bottom <= geoWide.vh && geoWide.send.right <= geoWide.vw, JSON.stringify(geoWide));
    await evalJs("document.getElementById('btn-drawer').click(); true");
    await sleep(450);
    const drawerGeo = JSON.parse(await evalJs(wideExpr));
    ok("B8 抽屉：点 ☰ 后频道抽屉滑出、遮罩出现、主卡片缩成圆角卡片且按钮不被裁掉", drawerGeo.cls.indexOf("drawer-open") >= 0 && drawerGeo.drawer.w >= 280 && drawerGeo.drawer.x <= 1 && drawerGeo.drawer.vis && drawerGeo.chan.vis && drawerGeo.chan.x >= 0 && parseFloat(drawerGeo.backdropOp) > 0.3 && drawerGeo.app.w < geoWide.app.w - 20 && drawerGeo.app.right <= drawerGeo.vw + 1 && drawerGeo.radius === "24px", JSON.stringify({ cls: drawerGeo.cls, drawer: drawerGeo.drawer, chan: drawerGeo.chan, app0: geoWide.app, app: drawerGeo.app, radius: drawerGeo.radius, backdropOp: drawerGeo.backdropOp }));
    await evalJs("document.getElementById('drawer-close').click(); true");
    await sleep(450);
    const closedExpr = `(function(){
      var app = document.getElementById('app'); var d = document.getElementById('chan-drawer');
      var top = document.elementFromPoint(60, Math.round(innerHeight / 2));
      return JSON.stringify({ cls: document.getElementById('app-shell').className, appX: app.getBoundingClientRect().x, radius: getComputedStyle(app).borderTopLeftRadius, open: Game.UI.drawerOpen(), drawerZ: getComputedStyle(d).zIndex, appZ: getComputedStyle(app).zIndex, hitInApp: !!(top && app.contains(top)), hitInDrawer: !!(top && d.contains(top)) });
    })()`;
    const closedGeo = JSON.parse(await evalJs(closedExpr));
    ok("B8 抽屉：点右上角 × 后抽屉收起、退回主卡片下面（点页面左侧命中的是主卡片不是抽屉）、主卡片回原位", closedGeo.cls.indexOf("drawer-open") < 0 && closedGeo.open === false && Math.abs(closedGeo.appX - geoWide.app.x) <= 2 && closedGeo.radius === "0px" && closedGeo.hitInApp === true && closedGeo.hitInDrawer === false && Number(closedGeo.drawerZ) < Number(closedGeo.appZ), JSON.stringify({ cls: closedGeo.cls, appX0: geoWide.app.x, appX: closedGeo.appX, radius: closedGeo.radius, drawerZ: closedGeo.drawerZ, appZ: closedGeo.appZ, hitInApp: closedGeo.hitInApp, hitInDrawer: closedGeo.hitInDrawer }));
    await evalJs("document.getElementById('btn-drawer').click(); true");
    await sleep(450);
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="world"]').click(); true`);
    await sleep(450);
    const closedGeo2 = JSON.parse(await evalJs(closedExpr));
    ok("B8 抽屉：点频道后抽屉也会收起、主卡片回到原位", closedGeo2.cls.indexOf("drawer-open") < 0 && closedGeo2.open === false && Math.abs(closedGeo2.appX - geoWide.app.x) <= 2 && closedGeo2.radius === "0px" && closedGeo2.hitInDrawer === false, JSON.stringify(closedGeo2));
    await evalJs("document.getElementById('btn-settings').click(); true");
    await sleep(450);
    const sheetGeo = JSON.parse(await evalJs(`(function(){
      var s = document.querySelector('#overlay .sheet'); var b = s.getBoundingClientRect(); var cs = getComputedStyle(s); var app = document.getElementById('app').getBoundingClientRect();
      return JSON.stringify({ vw: innerWidth, vh: innerHeight, x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, radius: cs.borderTopLeftRadius, shellCls: document.getElementById('app-shell').className, overlayHidden: document.getElementById('overlay').classList.contains('hidden'), appW: app.width, appX: app.x });
    })()`));
    ok("B8 弹层也是右侧抽屉卡片：贴右、上下留边、左侧圆角，主卡片缩成卡片衬在后面", !sheetGeo.overlayHidden && Math.abs(sheetGeo.right - sheetGeo.vw) <= 2 && sheetGeo.h <= sheetGeo.vh - 19 && sheetGeo.h >= sheetGeo.vh - 40 && sheetGeo.x > 200 && sheetGeo.w <= 470 && sheetGeo.radius === "24px" && sheetGeo.shellCls.indexOf("sheet-open") >= 0 && sheetGeo.appW < geoWide.app.w - 20, JSON.stringify(sheetGeo));
    const cfgSheet = JSON.parse(await evalJs(`JSON.stringify({
      title: document.getElementById('sheet-title').textContent,
      ids: ['set-endpoint','set-model','set-fetch-models','set-key','set-temperature','set-topp','set-frequency','set-presence','set-world-max','set-phone-max','set-reasoning-reserve','set-template','set-test','set-save'].map(function(id){ return !!document.getElementById(id); }),
      temp: document.getElementById('set-temperature').value,
      world: document.getElementById('set-world-max').value,
      phone: document.getElementById('set-phone-max').value,
      reserve: document.getElementById('set-reasoning-reserve').value
    })`));
    ok("B8 模型配置页：连接、模型列表、采样参数、分模式上限、思考预留等控件齐全", cfgSheet.title === "模型配置" && cfgSheet.ids.every(Boolean) && cfgSheet.temp === "0.9" && cfgSheet.world === "700" && cfgSheet.phone === "120" && cfgSheet.reserve === "0", JSON.stringify(cfgSheet));
    await evalJs(`(function(){
      document.getElementById('set-temperature').value = '0.4';
      document.getElementById('set-topp').value = '0.9';
      document.getElementById('set-frequency').value = '0.2';
      document.getElementById('set-presence').value = '-0.1';
      document.getElementById('set-world-max').value = '900';
      document.getElementById('set-phone-max').value = '180';
      document.getElementById('set-reasoning-reserve').value = '1024';
      document.getElementById('set-save').click();
      return true;
    })()`);
    await waitFor("Game.State.get().settings.worldMaxTokens === 900 && Game.State.get().settings.reasoningReserve === 1024", 4000, "模型配置保存");
    const cfgSaved = JSON.parse(await evalJs(`JSON.stringify({
      temp: Game.State.get().settings.temperature, topP: Game.State.get().settings.topP,
      freq: Game.State.get().settings.frequencyPenalty, pres: Game.State.get().settings.presencePenalty,
      world: Game.State.get().settings.worldMaxTokens, phone: Game.State.get().settings.phoneMaxTokens,
      reserve: Game.State.get().settings.reasoningReserve, maxLegacy: Game.State.get().settings.maxTokens,
      worldBudget: Game.Model.maxTokensFor(Game.State.get().settings, { mode: 'world' })
    })`));
    ok("B8 模型配置保存：采样参数写入存档，世界/微信上限与思考预留真实参与 max_tokens 计算", cfgSaved.temp === 0.4 && cfgSaved.topP === 0.9 && cfgSaved.freq === 0.2 && cfgSaved.pres === -0.1 && cfgSaved.world === 900 && cfgSaved.phone === 180 && cfgSaved.reserve === 1024 && cfgSaved.maxLegacy === 1200 && cfgSaved.worldBudget === 900 + 1024, JSON.stringify(cfgSaved));
    await evalJs("document.getElementById('set-template').click(); true");
    await waitFor("Game.State.get().settings.worldMaxTokens === 700 && Game.State.get().settings.reasoningReserve === 0", 4000, "恢复默认参数");
    const cfgReset = JSON.parse(await evalJs(`JSON.stringify({temp: Game.State.get().settings.temperature, topP: Game.State.get().settings.topP, world: Game.State.get().settings.worldMaxTokens, phone: Game.State.get().settings.phoneMaxTokens})`));
    ok("B8 模型配置「恢复默认参数」：采样与长度参数回到默认值", cfgReset.temp === 0.9 && cfgReset.topP === 1 && cfgReset.world === 700 && cfgReset.phone === 120, JSON.stringify(cfgReset));
    await evalJs("Game.UI.closeSheet(); true");
    await sleep(200);
    ok("B8 弹层关闭后主卡片恢复原样", (await evalJs("document.getElementById('app-shell').classList.contains('sheet-open')")) === false && (await evalJs("document.getElementById('overlay').classList.contains('hidden')")) === true);
    await send("Emulation.clearDeviceMetricsOverride");
    await sleep(250);
    // 手机窄屏：参考图的层叠卡片效果 —— 抽屉占左侧约 80vw，主卡片右移只露出右边一条并带圆角
    const phoneBefore = JSON.parse(await evalJs(`(function(){ var b = document.getElementById('app').getBoundingClientRect(); return JSON.stringify({ vw: innerWidth, x: b.x, w: b.width }); })()`));
    await evalJs("document.getElementById('btn-drawer').click(); true");
    await sleep(450);
    const phoneDrawer = JSON.parse(await evalJs(`(function(){ var a = document.getElementById('app').getBoundingClientRect(); var d = document.getElementById('chan-drawer').getBoundingClientRect(); var cs = getComputedStyle(document.getElementById('app')); return JSON.stringify({ vw: innerWidth, x: a.x, w: a.width, right: a.right, drawerW: d.width, radius: cs.borderTopLeftRadius, open: Game.UI.drawerOpen() }); })()`));
    ok("B8 窄屏：抽屉打开后主卡片右移露出圆角边（层叠卡片效果）", phoneDrawer.open === true && phoneDrawer.drawerW >= phoneDrawer.vw * 0.6 && phoneDrawer.x >= phoneBefore.x + phoneDrawer.vw * 0.5 && phoneDrawer.right > phoneDrawer.vw && phoneDrawer.radius === "24px", JSON.stringify({ before: phoneBefore, after: phoneDrawer }));
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="world"]').click(); true`);
    await sleep(450);
    ok("B8 窄屏：点频道后抽屉收起、主卡片滑回原位", (await evalJs("Game.UI.drawerOpen() === false")) && (await evalJs(`Math.abs(document.getElementById('app').getBoundingClientRect().x - ${phoneBefore.x}) <= 2`)));

    /* ---------- B9 玩家数值 / 角色数值分开：档案面板、顶栏、频道列表 ---------- */
    const hudStats = await evalJs("document.getElementById('hud-stats').textContent");
    ok("B9 顶栏只显示玩家数值（体力/压力），不再显示熟悉度", hudStats.includes("体力") && hudStats.includes("压力") && !hudStats.includes("熟悉度") && !hudStats.includes("好感"), hudStats);
    const bondList = JSON.parse(await evalJs(`JSON.stringify(Array.prototype.map.call(document.querySelectorAll('#channel-list .chan[data-chan^="p:"] .chan-bond'), function(e){ return e.textContent; }))`));
    ok("B9 频道列表每个角色各自显示好感和信任", bondList.length === 2 && bondList.every((t) => t.includes("好感") && t.includes("信任")), JSON.stringify(bondList));

    await evalJs("document.getElementById('btn-drawer').click(); true");
    await waitFor("!!document.getElementById('drawer-profile')", 4000, "抽屉底部档案按钮");
    await sleep(450);
    await evalJs("document.getElementById('drawer-profile').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '我的档案'", 4000, "我的档案面板");
    const profileInfo = JSON.parse(await evalJs(`JSON.stringify({
      txt: document.getElementById('sheet-body').textContent,
      pkeys: Array.prototype.map.call(document.querySelectorAll('#sheet-body [data-pkey]'), function(e){ return e.getAttribute('data-pkey'); }),
      bonds: document.querySelectorAll('#sheet-body .pf-char').length
    })`));
    ok("B9「我的档案」列出玩家数值（身高/体重/穿着）和每个角色独立的好感/信任", profileInfo.txt.includes("玩家数值") && profileInfo.txt.includes("角色数值") && profileInfo.txt.includes("身高") && profileInfo.txt.includes("体重") && profileInfo.txt.includes("穿着") && profileInfo.pkeys.indexOf("height") >= 0 && profileInfo.pkeys.indexOf("weight") >= 0 && profileInfo.pkeys.indexOf("outfit") >= 0 && profileInfo.bonds === 2 && profileInfo.txt.includes("好感") && profileInfo.txt.includes("信任"), JSON.stringify(profileInfo.pkeys));
    // 改身高体重穿着并保存
    await evalJs(`(function(){
      var h = document.querySelector('[data-pkey="height"]'); h.value = '180';
      var w = document.querySelector('[data-pkey="weight"]'); w.value = '66';
      var o = document.querySelector('[data-pkey="outfit"]'); o.value = '黑色外套、深色长裤';
      document.getElementById('pf-save').click();
      return true;
    })()`);
    await waitFor("Game.State.get().playerStats.height === 180 && Game.State.get().playerStats.weight === 66", 4000, "玩家数值保存");
    const savedProfile = JSON.parse(await evalJs(`JSON.stringify({
      player: Game.State.get().playerStats,
      chars: Game.State.get().charStats,
      heightInput: document.querySelector('#sheet-body [data-pkey="height"]') ? document.querySelector('#sheet-body [data-pkey="height"]').value : '',
      outfitInput: document.querySelector('#sheet-body [data-pkey="outfit"]') ? document.querySelector('#sheet-body [data-pkey="outfit"]').value : ''
    })`));
    ok("B9 修改身高/体重/穿着能保存，且不会动到角色数值", savedProfile.player.height === 180 && savedProfile.player.weight === 66 && savedProfile.player.outfit.includes("黑色外套") && savedProfile.heightInput === "180" && savedProfile.outfitInput.includes("黑色外套") && savedProfile.chars.colleague.affection === 0 && savedProfile.chars.shopkeeper.trust === 0, JSON.stringify({ h: savedProfile.player.height, w: savedProfile.player.weight, outfit: savedProfile.player.outfit, hi: savedProfile.heightInput, oi: savedProfile.outfitInput, chars: savedProfile.chars }));
    await evalJs("Game.UI.closeSheet(); true");
    await sleep(200);

    // 角色数值只加给同事：档案里只有同事变化，店主仍为 0；只改同事好感也不影响玩家的体力/身高
    const bondAfter = JSON.parse(await evalJs(`(function(){
      Game.State.applyCharStats({ colleague: { affection: 4, trust: 2 } }, '冒烟测试');
      Game.State.applyStats({ stamina: -3 }, '冒烟测试');
      Game.UI.refreshAll();
      return JSON.stringify({ chars: Game.State.get().charStats, player: Game.State.get().playerStats, list: Array.prototype.map.call(document.querySelectorAll('#channel-list .chan[data-chan^="p:"] .chan-bond'), function(e){ return e.textContent; }) });
    })()`));
    ok("B9 角色好感/信任各自独立：只给同事加，店主保持 0；频道列表同步显示", bondAfter.chars.colleague.affection === 4 && bondAfter.chars.colleague.trust === 2 && bondAfter.chars.shopkeeper.affection === 0 && bondAfter.chars.shopkeeper.trust === 0 && bondAfter.list[0].includes("好感 4") && bondAfter.list[0].includes("信任 2") && bondAfter.list[1].includes("好感 0") && bondAfter.list[1].includes("信任 0") && bondAfter.player.height === 180 && bondAfter.player.stamina === 77, JSON.stringify({ c: bondAfter.chars, p: { h: bondAfter.player.height, s: bondAfter.player.stamina }, list: bondAfter.list }));

    const beforePhone = JSON.parse(await evalJs(`JSON.stringify({ playerStats: Game.State.get().playerStats, charStats: Game.State.get().charStats, day: Game.State.get().day, slot: Game.State.get().slotIndex, place: Game.State.get().place, actionUsed: Game.State.get().actionUsed, turns: Game.State.get().scene.turns })`));

    // 切到和同事的微信私聊（还没聊过 → 自动建私聊窗口）
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="p:colleague"]').click(); true`);
    await waitFor("!!document.getElementById('chat-input') && !!document.getElementById('chat-msgs')", 4000, "微信私聊面板");
    const wxHead = await evalJs("document.querySelector('#chat-panel .chead').textContent");
    ok("B7 点同事频道进入微信私聊：标题写明微信私聊/手机短消息", wxHead.includes("同事·林岸") && wxHead.includes("微信私聊") && wxHead.includes("手机短消息"), wxHead);
    ok("B7 打开私聊时自动建好这个角色的私聊窗口", (await evalJs("Game.State.get().chats.length")) === 1 && (await evalJs("Game.State.get().chats[0].members[0]")) === "colleague");

    // 发一条微信（模拟模式）：自己一条 + 对方必回一条
    await evalJs(`(function(){ var i = document.getElementById('chat-input'); i.value = '在吗？下班后想去店里坐坐。'; document.getElementById('chat-send').click(); return true; })()`);
    await waitFor("document.querySelectorAll('#chat-msgs .chat-msg').length >= 2 && document.getElementById('chat-send').disabled === false", 8000, "微信对方回复");
    const privMsgs = JSON.parse(await evalJs(`JSON.stringify({
      bubbles: Array.prototype.map.call(document.querySelectorAll('#chat-msgs .chat-msg .bubble'), function(b){ return b.textContent; }),
      metas: Array.prototype.map.call(document.querySelectorAll('#chat-msgs .chat-msg .meta'), function(b){ return b.textContent; }),
      sample: Game.State.get().log.filter(function(r){ return r.kind === 'say' && r.chatId !== 'scene'; }).map(function(r){ return { chatId: r.chatId, w: r.witnesses, kind: r.kind }; })
    })`));
    ok("B7 微信私聊显示两条气泡：自己发的 + 对方回的一条", privMsgs.bubbles.length === 2 && privMsgs.bubbles[0].includes("下班后想去店里坐坐") && privMsgs.bubbles[1].includes("〔模拟〕"), JSON.stringify(privMsgs.bubbles));
    ok("B7 每条气泡都带游戏内时间，流水账里带 chatId 和 witnesses（只有同事）", privMsgs.metas[0].includes("第1天") && privMsgs.metas[0].includes("晚") && privMsgs.metas[1].includes("同事·林岸") && privMsgs.sample.length === 2 && privMsgs.sample.every((x) => x.chatId === "c1" && x.w.length === 1 && x.w[0] === "colleague"), JSON.stringify(privMsgs.metas));

    // 切回大世界：当面场景还在
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="world"]').click(); true`);
    await waitFor("!!document.getElementById('say-input') && !!document.getElementById('dialog')", 4000, "切回大世界");
    ok("B7 切回大世界频道：仍然是当面 RP 的对话区", (await evalJs("document.querySelector('#chat-panel .chead').textContent")).includes("大世界"));

    // 未读红点：同事在私聊里发来一条新消息（玩家不在这个频道）→ 红点出现 → 点进去清零
    await evalJs(`(function(){
      var s = Game.State.get();
      var chat = s.chats.filter(function(c){ return c.id === "c1"; })[0];
      Game.Memory.append(s, { kind: "say", speaker: "colleague", text: "好呀，我等你。", witnesses: ["colleague"], chatId: chat.id, chatLabel: Game.Phone.chatLabel(s, chat) });
      Game.UI.refreshAll();
      return true;
    })()`);
    const badge = JSON.parse(await evalJs(`JSON.stringify({ n: document.querySelector('#channel-list .chan[data-chan="p:colleague"] .chan-unread') ? document.querySelector('#channel-list .chan[data-chan="p:colleague"] .chan-unread').textContent : "", total: Game.Phone.unreadTotal(Game.State.get()) })`));
    ok("B7 不在该频道时来新消息，频道列表出现未读红点", badge.n === "1" && badge.total >= 1, JSON.stringify(badge));
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="p:colleague"]').click(); true`);
    await waitFor("!!document.getElementById('chat-msgs')", 4000, "打开带红点的私聊");
    ok("B7 点进私聊后未读红点消失，并看到新消息", (await evalJs("!document.querySelector('#channel-list .chan[data-chan=\"p:colleague\"] .chan-unread')")) === true && (await evalJs("document.getElementById('chat-msgs').textContent")).includes("我等你"));

    // 聊天设置：删除窗口（记忆保留）
    await evalJs(`document.getElementById('ch-menu').click(); true`);
    await waitFor("!!document.getElementById('ch-del-window') && !!document.getElementById('ch-del-memory')", 4000, "聊天设置面板");
    ok("B7 聊天设置里有「删除窗口（记忆保留）」和「连记忆一起删」", (await evalJs("document.getElementById('sheet-body').textContent")).includes("连记忆一起删"));
    await evalJs(`document.getElementById('ch-del-window').click(); true`);
    await waitFor("!!document.getElementById('say-input') && Game.UI.currentChannel() === 'world'", 4000, "删窗口后回到大世界");
    const afterWinDel = JSON.parse(await evalJs(`JSON.stringify({ chats: Game.State.get().chats.length, hasLog: Game.State.get().log.some(function(r){ return r.chatId === 'c1'; }) })`));
    ok("B7 删除窗口：私聊窗口没了，但流水账和记忆保留", afterWinDel.chats === 0 && afterWinDel.hasLog === true, JSON.stringify(afterWinDel));

    // 换到店主的微信私聊：发一句，然后「连记忆一起删」（两次确认被替身自动点确定）
    await evalJs(`document.querySelector('#channel-list .chan[data-chan="p:shopkeeper"]').click(); true`);
    await waitFor("!!document.getElementById('chat-input') && document.getElementById('chat-msgs').textContent.indexOf('还没聊过') >= 0", 4000, "店主微信频道");
    await evalJs(`(function(){ var i = document.getElementById('chat-input'); i.value = '这句话只能留在店里。'; document.getElementById('chat-send').click(); return true; })()`);
    await waitFor("document.querySelectorAll('#chat-msgs .chat-msg').length >= 2 && document.getElementById('chat-send').disabled === false", 8000, "店主微信回复");
    const shopChatId = await evalJs("Game.State.get().chats.filter(function(c){ return c.members[0] === 'shopkeeper'; })[0].id");
    await evalJs(`document.getElementById('ch-menu').click(); true`);
    await waitFor("!!document.getElementById('ch-del-memory')", 4000, "连记忆删除按钮");
    await evalJs(`document.getElementById('ch-del-memory').click(); true`);
    await waitFor("!!document.getElementById('say-input') && Game.State.get().chats.length === 0", 4000, "连记忆删除完成");
    const afterMemDel = JSON.parse(await evalJs(`JSON.stringify({
      chats: Game.State.get().chats.length,
      leak: Game.State.get().log.some(function(r){ return r.chatId === ${JSON.stringify(shopChatId)} || String(r.text || '').indexOf('这句话只能留在店里') >= 0; }),
      otherKept: Game.State.get().log.some(function(r){ return r.chatId === 'c1' && String(r.text || '').indexOf('下班后想去店里坐坐') >= 0; }),
      chanStill: !!document.querySelector('#channel-list .chan[data-chan="p:shopkeeper"]')
    })`));
    ok("B7 「连记忆一起删」后流水账里也搜不到那段内容，别的聊天记忆与频道仍在", afterMemDel.chats === 0 && afterMemDel.leak === false && afterMemDel.otherKept === true && afterMemDel.chanStill === true, JSON.stringify(afterMemDel));

    const afterPhone = JSON.parse(await evalJs(`JSON.stringify({ playerStats: Game.State.get().playerStats, charStats: Game.State.get().charStats, day: Game.State.get().day, slot: Game.State.get().slotIndex, place: Game.State.get().place, actionUsed: Game.State.get().actionUsed, turns: Game.State.get().scene.turns })`));
    ok("B7 微信私聊全程不推时段、不改地点、不改数值（玩家/角色两套都不动）、不算场景轮数", JSON.stringify(beforePhone) === JSON.stringify(afterPhone), JSON.stringify(afterPhone));

    // 调试面板：微信私聊区块 + 任务（骨架）区块
    await evalJs(`Game.UI.closeSheet(); document.getElementById('btn-debug').click(); true`);
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('微信私聊（') >= 0", 4000, "调试面板微信私聊区块");
    const dbgTxt = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B7 调试面板有「微信私聊」区块（窗口/未读/各角色可见）", dbgTxt.includes("未读合计"));
    ok("B7 调试面板有「任务 / 邀约」区块", dbgTxt.includes("任务 / 邀约（") && dbgTxt.includes("待回应"));
    await evalJs(`Game.UI.closeSheet(); true`);

    // 顶栏「任务」面板：空列表提示 → 塞一条任务 → 出现 接受/拒绝/先不回 → 点接受 → 状态变已接受
    await evalJs(`document.getElementById('btn-task').click(); true`);
    await waitFor("document.getElementById('sheet-title').textContent === '任务'", 4000, "任务面板");
    const emptyBody = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B7 顶栏任务按钮能打开任务面板（空列表有提示）", emptyBody.includes("还没有任务"), emptyBody.slice(0, 120));
    await evalJs(`(function(){
      Game.Tasks.add(Game.State.get(), { title: '界面上试一条任务', desc: 'smoke', from: 'colleague' });
      Game.UI.refreshAll();
      return true;
    })()`);
    const tpanel = JSON.parse(await evalJs(`JSON.stringify({
      btnText: document.getElementById('btn-task').textContent,
      acts: Array.prototype.map.call(document.querySelectorAll('#sheet-body [data-task-act]'), function(b){ return b.getAttribute('data-task-act'); }),
      body: document.getElementById('sheet-body').textContent
    })`));
    ok("B7 有待回应任务时：顶栏按钮显示「任务（1）」，任务面板有 接受 / 拒绝 / 先不回", tpanel.btnText === "任务（1）" && tpanel.acts.join(",") === "accept,decline,later" && tpanel.body.includes("待回应（1）"), JSON.stringify(tpanel.acts) + " / " + tpanel.btnText);
    await evalJs(`document.querySelector('#sheet-body [data-task-act="accept"]').click(); true`);
    await waitFor("Game.Tasks.list(Game.State.get())[0].status === 'accepted' && document.getElementById('sheet-body').textContent.indexOf('已接受（1）') >= 0", 4000, "点接受后任务变为已接受");
    const tAfter = JSON.parse(await evalJs(`JSON.stringify({
      st: Game.Tasks.list(Game.State.get())[0].status,
      btnText: document.getElementById('btn-task').textContent,
      acts: document.querySelectorAll('#sheet-body [data-task-act]').length,
      body: document.getElementById('sheet-body').textContent
    })`));
    ok("B7 点「接受」后任务变已接受、按钮恢复成「任务」（不再待回应），流水账里有接受记录", tAfter.st === "accepted" && tAfter.btnText === "任务" && tAfter.acts === 0 && tAfter.body.includes("已接受（1）") && (await evalJs("Game.State.get().log.some(function(r){ return r.kind === 'task' && r.text.indexOf('你接受了') >= 0; })")) === true, JSON.stringify({ st: tAfter.st, btn: tAfter.btnText, acts: tAfter.acts }));
    await evalJs(`(function(){ var s = Game.State.get(); var t = s.tasks[s.tasks.length - 1]; Game.Tasks.remove(s, t.id); Game.UI.closeSheet(); return true; })()`);

    /* ---------- B10 角色卡 / 头像 / 记忆 与 提示词记录入口 ---------- */
    await evalJs("document.getElementById('btn-drawer').click(); true");
    await sleep(450);
    const toolGeo = JSON.parse(await evalJs(`(function(){
      function r(id){ var e=document.getElementById(id); if(!e) return null; var b=e.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, right:b.right, bottom:b.bottom }; }
      return JSON.stringify({ vw: innerWidth, vh: innerHeight, chars: r('btn-characters'), prompts: r('btn-prompts'), textChars: document.getElementById('btn-characters').textContent, textPrompts: document.getElementById('btn-prompts').textContent });
    })()`));
    ok("B10 频道抽屉里有「角色卡 · 头像 · 记忆」和「提示词记录」两个可见入口", !!toolGeo.chars && !!toolGeo.prompts && toolGeo.chars.w > 40 && toolGeo.prompts.w > 40 && toolGeo.chars.right <= toolGeo.vw + 1 && toolGeo.prompts.right <= toolGeo.vw + 1 && toolGeo.chars.bottom <= toolGeo.vh + 1 && toolGeo.prompts.bottom <= toolGeo.vh + 1, JSON.stringify(toolGeo));

    await evalJs("document.getElementById('btn-characters').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent.indexOf('角色卡') >= 0", 4000, "角色面板");
    const charPanel = JSON.parse(await evalJs(`(function(){
      var b = document.getElementById('sheet-body');
      return JSON.stringify({
        title: document.getElementById('sheet-title').textContent,
        txt: b.textContent,
        picks: b.querySelectorAll('[data-char-pick]').length,
        name: document.getElementById('ce-name') ? document.getElementById('ce-name').value : '',
        hasDescription: !!document.getElementById('ce-description'),
        hasPersonality: !!document.getElementById('ce-personality'),
        hasScenario: !!document.getElementById('ce-scenario'),
        hasSystemPrompt: !!document.getElementById('ce-system-prompt'),
        hasPostHistory: !!document.getElementById('ce-post-history'),
        hasFirstMes: !!document.getElementById('ce-first-mes'),
        hasAltGreetings: !!document.getElementById('ce-alt-greetings'),
        hasRelation: !!document.getElementById('ce-relation'),
        hasVoice: !!document.getElementById('ce-voice'),
        hasWorldStyle: !!document.getElementById('ce-worldstyle'),
        hasPhoneStyle: !!document.getElementById('ce-phonestyle'),
        hasExamples: !!document.getElementById('ce-mes-example') && !!document.getElementById('ce-phone-examples'),
        hasSchedule: !!document.getElementById('ce-schedule-morning') && !!document.getElementById('ce-schedule-noon') && !!document.getElementById('ce-schedule-evening'),
        hasImport: !!document.getElementById('ce-import-btn') && !!document.getElementById('ce-import-file'),
        hasExport: !!document.getElementById('ce-export-json') && !!document.getElementById('ce-export-png'),
        renderApi: typeof Game.Render.render === 'function' && Array.isArray(GameData.renderRules),
        hasAvatarBtn: !!document.getElementById('ce-avatar-btn')
      });
    })()`));
    ok("B10「角色卡 · 头像 · 记忆」面板能打开：有角色切换、酒馆字段、扩展字段、日程、头像、导入导出和记忆区块", charPanel.title.includes("角色卡") && charPanel.picks === 2 && charPanel.name === "同事·林岸" && charPanel.hasDescription && charPanel.hasPersonality && charPanel.hasScenario && charPanel.hasSystemPrompt && charPanel.hasPostHistory && charPanel.hasFirstMes && charPanel.hasAltGreetings && charPanel.hasRelation && charPanel.hasVoice && charPanel.hasWorldStyle && charPanel.hasPhoneStyle && charPanel.hasExamples && charPanel.hasSchedule && charPanel.hasImport && charPanel.hasExport && charPanel.renderApi && charPanel.hasAvatarBtn && charPanel.txt.includes("角色记忆") && charPanel.txt.includes("压缩摘要") && charPanel.txt.includes("长期原文") && charPanel.txt.includes("本场听到"), JSON.stringify({ title: charPanel.title, picks: charPanel.picks, name: charPanel.name }));

    // 改角色卡并保存
    await evalJs(`(function(){
      document.getElementById('ce-name').value = '同事·林岸·改';
      document.getElementById('ce-description').value = '冒烟测试专用人设：嘴硬心软。';
      document.getElementById('ce-worldstyle').value = '大世界专用动作描写。';
      document.getElementById('ce-phonestyle').value = '微信专用短句习惯。';
      document.getElementById('ce-mes-example').value = '世界示例甲';
      document.getElementById('ce-phone-examples').value = '微信示例甲';
      document.getElementById('ce-voice').value = '短句，偶尔叹气。';
      document.getElementById('ce-priority').value = '5';
      document.getElementById('ce-save').click();
      return true;
    })()`);
    await waitFor("Game.State.charName('colleague') === '同事·林岸·改'", 4000, "角色卡保存");
    const cardSaved = JSON.parse(await evalJs(`(function(){
      var eff = Game.State.charById('colleague');
      var ext = eff.data.extensions.shiguang;
      return JSON.stringify({
        eff: { name: eff.data.name, spec: eff.spec, description: eff.data.description, mes_example: eff.data.mes_example,
          worldStyle: ext.worldStyle, phoneStyle: ext.phoneStyle, phoneExamples: ext.phoneExamples, voice: ext.voice, speakPriority: ext.speakPriority },
        baseName: Game.State.baseChar('colleague').name,
        chanText: document.querySelector('#channel-list .chan[data-chan="p:colleague"] .chan-name').textContent,
        sheetTxt: document.getElementById('sheet-body').textContent
      });
    })()`));
    ok("B10 保存角色卡后：酒馆字段与扩展字段生效，频道列表同步改名，默认数据不被覆盖", cardSaved.eff.spec === "chara_card_v2" && cardSaved.eff.name === "同事·林岸·改" && cardSaved.eff.description.includes("冒烟测试专用人设") && cardSaved.eff.worldStyle.includes("大世界专用") && cardSaved.eff.phoneStyle.includes("微信专用") && cardSaved.eff.mes_example === "世界示例甲" && cardSaved.eff.phoneExamples[0] === "微信示例甲" && cardSaved.eff.voice.includes("短句") && cardSaved.eff.speakPriority === 5 && cardSaved.baseName === "同事·林岸" && cardSaved.chanText === "同事·林岸·改" && cardSaved.sheetTxt.includes("当前编辑"), JSON.stringify({ name: cardSaved.eff.name, pri: cardSaved.eff.speakPriority, base: cardSaved.baseName, chan: cardSaved.chanText }));

    // 头像：设置后频道列表/面板都显示自定义头像图片；恢复默认后回到文字头像
    await evalJs(`(function(){
      Game.State.setCharAvatar('colleague', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==');
      Game.UI.refreshAll();
      return true;
    })()`);
    await sleep(200);
    const avSet = JSON.parse(await evalJs(`JSON.stringify({
      chanImg: !!document.querySelector('#channel-list .chan[data-chan="p:colleague"] .avatar img'),
      sheetImg: !!document.querySelector('#sheet-body .ce-av img'),
      shopImg: !!document.querySelector('#channel-list .chan[data-chan="p:shopkeeper"] .avatar img')
    })`));
    ok("B10 角色头像可换成图片，只影响该角色，面板与频道列表同步显示", avSet.chanImg && avSet.sheetImg && !avSet.shopImg, JSON.stringify(avSet));
    await evalJs("document.getElementById('ce-avatar-reset').click(); true");
    await waitFor("!Game.State.charAvatar('colleague')", 4000, "恢复默认头像");
    const avReset = JSON.parse(await evalJs(`JSON.stringify({
      chanImg: !!document.querySelector('#channel-list .chan[data-chan="p:colleague"] .avatar img'),
      sheetImg: !!document.querySelector('#sheet-body .ce-av img')
    })`));
    ok("B10 恢复默认头像后回到文字头像", !avReset.chanImg && !avReset.sheetImg, JSON.stringify(avReset));

    // 角色记忆：加一条只有同事知道的记忆 → 编辑 → 从该角色记忆移除
    await evalJs(`(function(){
      document.getElementById('mem-add-text').value = '只有同事知道的测试记忆';
      document.getElementById('mem-add-btn').click();
      return true;
    })()`);
    await waitFor("Game.State.get().log.some(function(r){ return r.text === '只有同事知道的测试记忆'; })", 4000, "添加角色记忆");
    const memAdded = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var rec = s.log.filter(function(r){ return r.text === '只有同事知道的测试记忆'; })[0];
      var vc = Game.Memory.viewFor(s, 'colleague');
      var vs = Game.Memory.viewFor(s, 'shopkeeper');
      var hasC = vc.memories.concat(vc.heard).some(function(r){ return r.seq === rec.seq; });
      var hasS = vs.memories.concat(vs.heard).some(function(r){ return r.seq === rec.seq; });
      return JSON.stringify({ seq: rec.seq, hasC: hasC, hasS: hasS, w: rec.witnesses, ta: document.querySelector('#sheet-body [data-mem-text="' + rec.seq + '"]') ? document.querySelector('#sheet-body [data-mem-text="' + rec.seq + '"]').value : '' });
    })()`));
    ok("B10 加一条角色记忆：只有该角色能看到，面板里出现可编辑文本框", memAdded.hasC && !memAdded.hasS && memAdded.w.length === 1 && memAdded.w[0] === "colleague" && memAdded.ta === "只有同事知道的测试记忆", JSON.stringify(memAdded));
    await evalJs(`(function(){
      var seq = ${memAdded.seq};
      var ta = document.querySelector('#sheet-body [data-mem-text="' + seq + '"]');
      ta.value = '改过的测试记忆';
      document.querySelector('#sheet-body [data-mem-save="' + seq + '"]').click();
      return true;
    })()`);
    await waitFor("Game.State.get().log.some(function(r){ return r.text === '改过的测试记忆'; })", 4000, "保存角色记忆");
    const memEdited = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var rec = s.log.filter(function(r){ return r.seq === ${memAdded.seq}; })[0];
      var vc = Game.Memory.viewFor(s, 'colleague');
      return JSON.stringify({ text: rec.text, hasC: vc.memories.concat(vc.heard).some(function(r){ return r.seq === rec.seq && r.text === '改过的测试记忆'; }), ta: document.querySelector('#sheet-body [data-mem-text="${memAdded.seq}"]') ? document.querySelector('#sheet-body [data-mem-text="${memAdded.seq}"]').value : '' });
    })()`));
    ok("B10 编辑角色记忆后原文更新，面板显示新内容", memEdited.text === "改过的测试记忆" && memEdited.hasC && memEdited.ta === "改过的测试记忆", JSON.stringify(memEdited));
    await evalJs(`document.querySelector('#sheet-body [data-mem-remove="${memAdded.seq}"]').click(); true`);
    await sleep(300);
    const memRemovedInfo = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var rec = s.log.filter(function(r){ return r.seq === ${memAdded.seq}; })[0] || {};
      var v = Game.Memory.viewFor(s, 'colleague');
      var still = v.memories.concat(v.heard).some(function(r){ return r.seq === ${memAdded.seq}; });
      return JSON.stringify({ still: still, w: rec.witnesses, txt: rec.text, sheetOpen: !document.getElementById('overlay').classList.contains('hidden'), title: document.getElementById('sheet-title').textContent });
    })()`));
    ok("B10「从此角色记忆移除」后该角色看不到这条记忆（流水账原文仍在）", memRemovedInfo.still === false && Array.isArray(memRemovedInfo.w) && memRemovedInfo.w.indexOf("colleague") < 0 && memRemovedInfo.txt === "改过的测试记忆", JSON.stringify(memRemovedInfo));
    await evalJs("document.getElementById('ce-reset').click(); true");
    await waitFor("Game.State.charName('colleague') === '同事·林岸'", 4000, "恢复默认角色卡");
    ok("B10 恢复默认角色卡后名字回到默认值", (await evalJs("document.getElementById('ce-name').value")) === "同事·林岸");

    // 导入预览：选一份 JSON 角色卡，应出现预览与「覆盖当前 / 新建 / 取消」，取消后不污染存档
    await evalJs(`(function(){
      var input = document.getElementById('ce-import-file');
      var card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: '冒烟导入', description: '导入用描述', personality: '', scenario: '', first_mes: '', mes_example: '', system_prompt: '', post_history_instructions: '', alternate_greetings: [], tags: [], extensions: { shiguang: { secrets: '扩展秘密' } } } };
      var dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(card)], 'smoke-card.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));
      return true;
    })()`);
    await waitFor("!!document.getElementById('ce-import-preview')", 4000, "导入预览");
    const previewText = await evalJs("document.getElementById('ce-import-preview').textContent");
    ok("B10 导入酒馆 JSON 角色卡出现预览（名字/字段/覆盖当前或新建/取消）", previewText.includes("冒烟导入") && previewText.includes("覆盖当前角色") && previewText.includes("新建角色") && previewText.includes("取消导入"));
    await evalJs("document.getElementById('ce-import-cancel').click(); true");
    await waitFor("!document.getElementById('ce-import-preview')", 4000, "取消导入");
    ok("B10 取消导入后角色数不变", (await evalJs("Game.State.allChars().length")) === 2);

    // 渲染管线：默认无规则时转义纯文本；注册规则后安全渲染，清理后恢复
    const renderSmoke = await evalJs(`(function(){
      Game.Render.clearRules();
      var plain = Game.Render.render('<b>甲</b>\\n乙', {});
      Game.Render.registerRule({ id: 'smoke', priority: 1, pattern: /「([^」]+)」/g, render: function (text) { return text.replace(/「([^」]+)」/g, '<span class="dg">「$1」</span><script>alert(1)</script>'); } });
      var rich = Game.Render.render('他说：「你好。」', {});
      Game.Render.clearRules();
      return JSON.stringify({ plain: plain, rich: rich, back: Game.Render.render('<b>x</b>', {}) });
    })()`);
    const rs = JSON.parse(renderSmoke);
    ok("B10 渲染管线：默认纯文本转义保留换行，规则输出被安全过滤，清理后恢复默认", rs.plain === "&lt;b&gt;甲&lt;/b&gt;<br>乙" && rs.rich.includes('class="dg"') && rs.rich.includes("「你好。」") && !/script|alert/i.test(rs.rich) && rs.back === "&lt;b&gt;x&lt;/b&gt;", renderSmoke);
    await evalJs("Game.UI.closeSheet(); true");

    // 提示词记录：打开就能看到每次调用发给大模型的完整提示词
    await evalJs("document.getElementById('btn-drawer').click(); true");
    await sleep(450);
    await evalJs("document.getElementById('btn-prompts').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '提示词 · 完整请求'", 4000, "提示词记录面板");
    const promptPanel = JSON.parse(await evalJs(`(function(){
      var b = document.getElementById('sheet-body');
      var fulls = Array.prototype.map.call(b.querySelectorAll('pre.prompt-full'), function(p){ return p.textContent; });
      return JSON.stringify({
        fulls: fulls,
        calls: (Game.State.get().calls || []).length,
        chips: b.querySelectorAll('[data-prompt-filter]').length,
        chipTxt: b.querySelector('.chips-row') ? b.querySelector('.chips-row').textContent : '',
        modeTags: b.querySelectorAll('.mini').length,
        copy: b.querySelectorAll('[data-prompt-copy]').length,
        txt: b.textContent
      });
    })()`));
    ok("B10「提示词记录」入口打开后直接显示完整提示词，并有按大世界/微信/角色/类型筛选", promptPanel.calls > 0 && promptPanel.fulls.length === promptPanel.calls && promptPanel.fulls.some((t) => t.includes("[system]") && t.includes("你在扮演")) && promptPanel.fulls.some((t) => t.includes("[user]")) && promptPanel.chips >= 7 && promptPanel.chipTxt.includes("大世界") && promptPanel.chipTxt.includes("微信") && promptPanel.copy === promptPanel.calls && promptPanel.txt.includes("完整提示词"), JSON.stringify({ calls: promptPanel.calls, fulls: promptPanel.fulls.length, chips: promptPanel.chips, chipTxt: promptPanel.chipTxt, copy: promptPanel.copy }));
    await evalJs(`document.querySelector('#sheet-body [data-prompt-filter="colleague"]').click(); true`);
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('这个筛选下没有调用记录') < 0", 4000, "按角色筛选提示词");
    const promptFiltered = JSON.parse(await evalJs(`(function(){
      var b = document.getElementById('sheet-body');
      return JSON.stringify({ active: b.querySelector('.chip.active') ? b.querySelector('.chip.active').textContent : '', n: b.querySelectorAll('pre.prompt-full').length });
    })()`));
    ok("B10 提示词记录可以按角色/类型筛选", promptFiltered.active.includes("同事·林岸") && promptFiltered.n > 0, JSON.stringify(promptFiltered));
    await evalJs("Game.UI.closeSheet(); true");
    await sleep(200);

    /* ---------- B11 思维链：爱心内心戏、流式实时显示、折叠、复制、微信首条挂载 ---------- */
    await evalJs(`(function(){
      var s = Game.State.get();
      s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
      Game.Scheduler.startSceneAtPlace(s);
      Game.Scheduler.setChat(s, "group");
      Game.UI.openChannel("world");
      window.__origModelCall = Game.Model.call;
      Game.Model.call = async function(req, opts){
        if (opts && typeof opts.onDelta === "function") {
          opts.onDelta({ type: "reasoning", delta: "实时思考第一段" });
          await new Promise(function(r){ setTimeout(r, 90); });
          opts.onDelta({ type: "content", delta: "实时正文" });
          await new Promise(function(r){ setTimeout(r, 90); });
        }
        return { ok: true, text: "实时正文", entry: { response: { reasoning: "实时思考第一段" } } };
      };
      return true;
    })()`);
    await evalJs(`(function(){
      document.getElementById("say-input").value = "流式测试发言";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("!!document.querySelector('#dialog .inner-drama.live') && document.getElementById('dialog').textContent.indexOf('流式测试发言') >= 0", 2500, "大世界流式内心戏占位");
    const liveInfo = await evalJs("(function(){ var d=document.querySelector('#dialog .inner-drama.live'); return { heart: !!d.querySelector('.heart-ic'), text: d.textContent, body: document.getElementById('live-content') ? document.getElementById('live-content').textContent : '' }; })()");
    ok("B11 大世界发送后：玩家消息已显示，同时出现爱心「内心戏」流式占位", liveInfo.heart && liveInfo.text.indexOf("内心戏") >= 0, JSON.stringify(liveInfo));
    await waitFor("!!document.querySelector('#dialog .inner-drama:not(.live)') && !document.querySelector('#dialog .inner-drama.live')", 3000, "大世界思维链落定");
    const thoughtInfo = await evalJs("(function(){ var d=document.querySelector('#dialog .inner-drama:not(.live)'); return { heart: !!d.querySelector('.heart-ic'), text: d.querySelector('.inner-text').textContent, copy: !!d.querySelector('.inner-copy'), title: d.querySelector('.inner-title').textContent }; })()");
    ok("B11 回复完成后保留爱心「内心戏」折叠块，思维链与复制按钮齐全", thoughtInfo.heart && thoughtInfo.title === "内心戏" && thoughtInfo.copy && thoughtInfo.text.indexOf("实时思考第一段") >= 0, JSON.stringify(thoughtInfo));
    await evalJs("document.querySelector('#dialog .inner-drama:not(.live) .inner-toggle').click()");
    const collapsed = await evalJs("(function(){ var d=document.querySelector('#dialog .inner-drama:not(.live)'); return { cls: d.classList.contains('collapsed'), disp: getComputedStyle(d.querySelector('.inner-text')).display }; })()");
    ok("B11 点「内心戏」可折叠/展开", collapsed.cls && collapsed.disp === "none", JSON.stringify(collapsed));
    await evalJs("document.querySelector('#dialog .inner-drama:not(.live) .inner-toggle').click()");

    // 微信私聊：流式期间也显示爱心，回复拆两条时思维链只挂第一条
    await evalJs(`(function(){
      Game.State.get().settings.mock = true;
      Game.UI.openChannel("p:colleague");
      document.getElementById("chat-input").value = "流式微信测试";
      document.getElementById("chat-send").click();
      return true;
    })()`);
    await waitFor("!!document.querySelector('.chat-msg .inner-drama.live') && document.querySelector('#chat-msgs').textContent.indexOf('流式微信测试') >= 0", 2500, "微信流式内心戏占位");
    ok("B11 微信发送后：玩家气泡已显示，并出现流式「内心戏」爱心占位", true);
    await waitFor("!document.querySelector('.chat-msg .inner-drama.live') && !!document.querySelector('.chat-msg:not(.me) .inner-drama:not(.live)')", 3000, "微信思维链落定");
    const wxThought = await evalJs("(function(){ var msgs=document.querySelectorAll('.chat-msg:not(.me)'); var out=[]; Array.prototype.forEach.call(msgs, function(m){ var d=m.querySelector('.inner-drama'); if(d) out.push(d.querySelector('.inner-text').textContent); }); return out; })()");
    ok("B11 微信回复落定后：思维链挂在角色气泡里", wxThought.some(function(t){ return t.indexOf("实时思考第一段") >= 0; }), JSON.stringify(wxThought));
    await evalJs("(function(){ Game.Model.call = window.__origModelCall; Game.UI.openChannel('world'); return true; })()");
    await sleep(200);

    /* ---------- B12 私聊失败重试：UI 必须复用原始受众，不能把其他在场者写进 witnesses ---------- */
    await evalJs(`(function(){
      var s = Game.State.get();
      s.day = 1; s.slotIndex = 2; s.place = "cafe";
      Game.Scheduler.setChat(s, "private", "colleague");
      Game.UI.openChannel("world");
      window.__origModelCall2 = Game.Model.call;
      window.__firstFail = true;
      Game.Model.call = async function(req, opts){
        if (window.__firstFail) {
          window.__firstFail = false;
          return { ok: false, error: "模拟首次请求失败（私聊重试测试）", code: null, entry: { response: { ok: false, error: "fail" } } };
        }
        return { ok: true, text: "私下重试回复", entry: { response: { reasoning: "" } } };
      };
      document.getElementById("say-input").value = "失败重试私聊测试";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("!document.getElementById('error-bar').classList.contains('hidden') && !!document.getElementById('btn-retry')", 3000, "首次失败错误条");
    const preRetry = await evalJs("(function(){ var s=Game.State.get(); return { present: Game.State.presentIds(), says: s.log.filter(function(r){return r.kind==='say' && r.text==='失败重试私聊测试';}).map(function(r){return r.witnesses;}) }; })()");
    ok("B12 私聊首次失败：周老板仍在场，但玩家私聊记录只记给林岸", preRetry.present.indexOf("shopkeeper") >= 0 && preRetry.says.length === 1 && JSON.stringify(preRetry.says[0]) === JSON.stringify(["colleague"]), JSON.stringify(preRetry));
    await evalJs("document.getElementById('btn-retry').click()");
    await waitFor("document.getElementById('error-bar').classList.contains('hidden') && document.getElementById('dialog').textContent.indexOf('私下重试回复') >= 0", 4000, "私聊重试成功");
    const postRetry = await evalJs("(function(){ var s=Game.State.get(); var says=s.log.filter(function(r){return r.kind==='say' && (r.text==='失败重试私聊测试' || r.text==='私下重试回复');}); var shop=Game.Model.buildRequest(s, Game.State.charById('shopkeeper'), null, '你好'); return { recs: says.map(function(r){return {sp:r.speaker,t:r.text,w:r.witnesses};}), leak: JSON.stringify(shop.messages).indexOf('失败重试私聊测试') >= 0 || JSON.stringify(shop.messages).indexOf('私下重试回复') >= 0 }; })()");
    const allPrivate = postRetry.recs.length === 2 && postRetry.recs.every(function(r){ return JSON.stringify(r.w) === JSON.stringify(["colleague"]); });
    ok("B12 私聊重试成功后：玩家发言与角色回复都只记给林岸，周老板请求里没有泄漏", allPrivate && postRetry.leak === false, JSON.stringify(postRetry));
    await evalJs("(function(){ Game.Model.call = window.__origModelCall2; Game.Scheduler.setChat(Game.State.get(), 'group'); return true; })()");
    await sleep(200);

    /* ---------- B14 互动调度（事件池 + 动作池）：流式隐藏元数据、事件/动作提示、状态入账、无水印、调试面板、微信不注入 ---------- */
    await evalJs(`(function(){
      var s = Game.State.get();
      s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
      s.charStats.colleague.affection = 80; s.charStats.colleague.trust = 70;
      s.charStats.shopkeeper.affection = 80; s.charStats.shopkeeper.trust = 70;
      s.active = []; s.queue = []; s.scene = { turns: 0, said: "", startSeq: s.seq };
      s.activeInteraction = null;
      s.interactionState = { recent: [], lastDraw: null, lastEnded: null, lastTurn: null };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.chat = { mode: "private", target: "colleague" };
      window.__origIEConfig = { triggerRate: Game.InteractionEvents.CONFIG.triggerRate, maxActionRate: Game.InteractionEvents.CONFIG.maxActionRate };
      Game.InteractionEvents.CONFIG.triggerRate = 1;
      Game.InteractionEvents.CONFIG.maxActionRate = 1;
      var draw = Game.InteractionEvents.drawForScene(s, { forceTrigger: true, pickRoll: 0 });
      var active = s.activeInteraction;
      active.preferredActionRate = 1;
      active.minTurns = 3;
      active.maxTurns = 6;
      var seed = 1;
      for (; seed < 100000; seed++) {
        var key = ["turn-mode", seed, s.day, s.slotIndex, s.place, active.eventId, active.startedTurn, 1, 1].join("|");
        if (Game.PoolEngine.roll(key) < 0.7) break;
      }
      s.seed = seed;
      window.__drawInfo = { ok: draw.ok, eventId: active.eventId, seed: seed };
      Game.UI.openChannel("world");
      window.__origModelCall3 = Game.Model.call;
      Game.Model.call = async function(req, opts){
        window.__lastActionReq = req;
        var act = req.turnContext && req.turnContext.action;
        window.__lastActionPick = act ? act.id : null;
        window.__lastActionRequiresResponse = act ? !!act.requiresResponse : false;
        var metaJson = JSON.stringify({
          version: 1, chosenActionId: "hug", actionIntent: "浏览器动作测试",
          playerSignals: [{ type: "warmth", strength: 0.7 }]
        });
        var full = "浏览器动作正文第一段。" + "[[SHIGUANG_META]]" + metaJson + "[[/SHIGUANG_META]]";
        if (opts && typeof opts.onDelta === "function") {
          opts.onDelta({ type: "content", delta: "浏览器动作正文第一段。[[SHI" });
          await new Promise(function(r){ setTimeout(r, 700); });
          opts.onDelta({ type: "content", delta: "GUANG_META]]" + metaJson + "[[/SHIGUANG_META]]" });
        }
        return { ok: true, text: full, entry: { response: { reasoning: "" } } };
      };
      document.getElementById("say-input").value = "浏览器动作流式测试";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("!!document.getElementById('live-content') && document.getElementById('live-content').textContent.indexOf('浏览器动作正文第一段') >= 0", 3000, "大世界互动事件流式正文");
    const actMid = JSON.parse(await evalJs(`(function(){
      var live = document.getElementById('live-content');
      var dlg = document.getElementById('dialog');
      return JSON.stringify({ live: live ? live.textContent : "", dialog: dlg ? dlg.textContent : "" });
    })()`));
    ok("B14 信号元数据流式分片不显示在正文（标记前缀被实时隐藏）",
      actMid.live.indexOf("浏览器动作正文第一段") >= 0 && actMid.live.indexOf("SHI") < 0 && actMid.dialog.indexOf("SHIGUANG") < 0,
      JSON.stringify(actMid));
    await waitFor("!document.querySelector('#dialog .inner-drama.live') && !document.getElementById('live-content') && document.getElementById('dialog').textContent.indexOf('浏览器动作正文第一段') >= 0", 4500, "互动事件回复落定");
    const actAfter = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var rec = s.log.filter(function(r){ return r.kind === "say" && r.speaker === "colleague"; }).pop();
      var req = window.__lastActionReq || {};
      var user = req.messages && req.messages[1] ? req.messages[1].content : "";
      return JSON.stringify({
        draw: window.__drawInfo,
        lastPick: window.__lastActionPick,
        lastRequiresResponse: !!window.__lastActionRequiresResponse,
        reqActionId: req.action && req.action.id,
        reqActionChar: req.turnContext && req.turnContext.actionCharId,
        hasContext: user.indexOf("【当前互动情境】") >= 0,
        hasActionBlock: user.indexOf("【本轮你会进行的动作】") >= 0,
        hasMetaBlock: user.indexOf("【末尾信号元数据（不是台词）】") >= 0,
        hasOldCandBlock: user.indexOf("【当前可考虑的行为") >= 0,
        dialogText: document.getElementById("dialog").textContent,
        recText: rec ? rec.text : "", recRaw: rec ? rec.raw : "", recWitnesses: rec ? rec.witnesses : [],
        recent: s.actionState.recent,
        lastMeta: s.actionState.lastMeta.colleague || null,
        signals: s.actionState.playerSignals.colleague || [],
        active: s.activeInteraction ? { eventId: s.activeInteraction.eventId, turnCount: s.activeInteraction.turnCount, lastTurnMode: s.activeInteraction.lastTurnMode, lastActionId: s.activeInteraction.lastActionId } : null,
        actionTurn: s.actionState.turn,
        lastSelection: s.actionState.lastSelection.colleague || null
      });
    })()`));
    const actRecorded = (actAfter.recent || []).filter(function(e){ return e.charId === "colleague"; });
    ok("B14 互动事件动作轮：提示词含互动情境/动作块/信号元数据，JS 选定动作与玩家信号正确入账",
      actAfter.draw && actAfter.draw.ok === true &&
      actAfter.hasContext === true && actAfter.hasActionBlock === true && actAfter.hasMetaBlock === true && actAfter.hasOldCandBlock === false &&
      actAfter.reqActionId && actAfter.reqActionId === actAfter.lastPick && actAfter.reqActionChar === "colleague" &&
      actAfter.dialogText.indexOf("SHIGUANG") < 0 && actAfter.dialogText.indexOf("[[") < 0 &&
      actAfter.recText === "浏览器动作正文第一段。" && actAfter.recRaw === "浏览器动作正文第一段。" &&
      JSON.stringify(actAfter.recWitnesses) === JSON.stringify(["colleague"]) &&
      actRecorded.length === 1 && actRecorded[0].actionId === actAfter.lastPick &&
      actRecorded[0].status === (actAfter.lastRequiresResponse ? "pending_response" : "initiated") &&
      actAfter.lastMeta && actAfter.lastMeta.valid === true && actAfter.lastMeta.chosenActionId === null && actAfter.lastMeta.ignoredActionChoice === "hug" &&
      actAfter.signals.some(function(g){ return g.type === "warmth"; }) &&
      actAfter.active && actAfter.active.eventId === actAfter.draw.eventId && actAfter.active.turnCount === 1 &&
      actAfter.active.lastTurnMode === "action" && actAfter.active.lastActionId === actAfter.lastPick &&
      actAfter.actionTurn === 1 && actAfter.lastSelection && actAfter.lastSelection.actionId === actAfter.lastPick,
      JSON.stringify(actAfter));

    const phoneNoAction = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var chat = Game.Phone.privateChatFor(s, "colleague") || Game.Phone.createPrivate(s, "colleague").chat;
      var req = Game.Model.buildPhoneRequest(s, Game.State.charById("colleague"), chat, "微信里问一句");
      var txt = req.messages[1].content;
      return JSON.stringify({
        hasContext: txt.indexOf("当前互动情境") >= 0,
        hasActionBlock: txt.indexOf("本轮你会进行的动作") >= 0,
        hasMeta: txt.indexOf("SHIGUANG_META") >= 0
      });
    })()`));
    ok("B14 微信私聊请求不注入互动情境、动作块与信号元数据协议",
      phoneNoAction.hasContext === false && phoneNoAction.hasActionBlock === false && phoneNoAction.hasMeta === false,
      JSON.stringify(phoneNoAction));

    await evalJs("Game.UI.closeSheet(); document.getElementById('btn-debug').click(); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('互动调度（事件池与动作池 · 调试）') >= 0", 4000, "调试面板互动调度区块");
    const dbgAct = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B14 调试面板有互动调度区块：当前互动/事件候选/本轮模式/动作六维/最近动作与信号/最近元数据",
      dbgAct.indexOf("互动调度（事件池与动作池 · 调试）") >= 0 &&
      dbgAct.indexOf("当前互动事件") >= 0 && dbgAct.indexOf("最近事件抽取") >= 0 &&
      dbgAct.indexOf("事件候选") >= 0 && dbgAct.indexOf("本轮模式") >= 0 &&
      dbgAct.indexOf("六维：") >= 0 && dbgAct.indexOf("最近动作记录") >= 0 &&
      dbgAct.indexOf("已衰减信号") >= 0 && dbgAct.indexOf("最近玩家信号") >= 0,
      dbgAct.slice(dbgAct.indexOf("互动调度（事件池与动作池 · 调试）"), dbgAct.indexOf("互动调度（事件池与动作池 · 调试）") + 300));
    await evalJs(`(function(){
      Game.UI.closeSheet();
      Game.Model.call = window.__origModelCall3;
      if (Game.InteractionEvents && window.__origIEConfig) {
        Game.InteractionEvents.CONFIG.triggerRate = window.__origIEConfig.triggerRate;
        Game.InteractionEvents.CONFIG.maxActionRate = window.__origIEConfig.maxActionRate;
      }
      Game.Scheduler.setChat(Game.State.get(), "group");
      return true;
    })()`);
    await sleep(150);

    /* ---------- B15 内容库管理界面：预览/替换确认/启停/卸载 + 行为画像调试展示 ---------- */
    const smokeEventWeights = { contextFit: 0.10, relationshipFit: 0.10, moodFit: 0.10, playerSignal: 0.10, personalityFit: 0.45, scheduleFit: 0.05, freshness: 0.10 };
    function smokeEvent(overrides) {
      return Object.assign({
        id: "user.smoke.rain", title: "浏览器事件 v1", category: "emotion", enabled: true,
        eligible: { places: ["cafe"], slots: [], participants: [], requiresPresent: true, minRelationship: { affection: 0, trust: 0 }, requiredFlags: [], forbiddenFlags: [] },
        scoring: { base: 26, weights: smokeEventWeights },
        duration: { minTurns: 2, maxTurns: 3, preferredActionRate: 0.2 },
        background: "浏览器测试背景。", theme: ["陪伴"], potentialDirections: ["聊天"],
        narrativeIntent: "测试界面。", narrativeGuidance: "自然即可。",
        actionCategories: ["emotion", "daily"],
        endConditions: { allowNaturalEnd: true, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0.3 },
        cooldown: { sameEventTurns: 0, sameCategoryTurns: 0 },
        moodAffinity: {}, personalityPref: {}, signalAffinity: {}, signalAvoid: {},
        characterAffinity: { initiative: { target: 1, weight: 1 } }
      }, overrides || {});
    }
    const smokeEventPackV1 = {
      schemaVersion: 1, packType: "interaction-events", packId: "user.smoke-events", packName: "测试浏览器事件包", packVersion: "1.0.0",
      description: "浏览器冒烟测试", enabled: true, events: [smokeEvent({})]
    };
    const smokeEventPackV2 = Object.assign({}, smokeEventPackV1, {
      packVersion: "2.0.0", events: [smokeEvent({ title: "浏览器事件 v2" })]
    });
    const smokeActionPack = {
      schemaVersion: 1, packType: "actions", packId: "user.smoke-actions", packName: "测试浏览器动作包", packVersion: "1.0.0",
      description: "浏览器冒烟测试", enabled: true,
      actions: [{
        id: "user.smoke.act", name: "浏览器测试动作", category: "emotion", enabled: true,
        description: "测试用动作。", intent: "测试动作意图。",
        narrativeIntent: "自然。", narrativeGuidance: "不要刻意。",
        interaction: "none",
        requirements: {},
        considerations: { relationship: 0.1, context: 0.1, personality: 0.5, emotion: 0.1, playerSignal: 0.1, freshness: 0.1 },
        context: { base: 0.5, places: {}, slots: {}, alone: 0, crowd: 0 },
        cooldownTurns: 0, repeatPenalty: 0.24,
        personalityPref: {}, emotionFit: {}, signalAffinity: {}, signalAvoid: {},
        characterAffinity: { emotionalOpenness: { target: 1, weight: 1 } },
        effects: { onInitiate: [], onAccepted: [], onRejected: [] }
      }]
    };

    await evalJs("document.getElementById('btn-settings').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '模型配置'", 4000, "模型配置面板");
    ok("B15 模型配置页有「事件与动作内容库」入口", await evalJs("!!document.getElementById('set-content-library') && document.getElementById('sheet-body').textContent.indexOf('事件与动作内容库') >= 0"));
    await evalJs("document.getElementById('set-content-library').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '事件与动作内容库'", 4000, "内容库面板");
    const libText = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B15 内容库列出内置事件包/动作包（不可卸载）并说明只读规则与行为画像",
      libText.includes("内置互动事件包") && libText.includes("内置动作包") && libText.includes("内置包不可卸载") &&
      libText.includes("只影响软评分") && libText.includes("7 维") && libText.includes("schemaVersion 1"), libText.slice(0, 240));
    await evalJs(`window.__smokeUploadLib = function(id, filename, obj){
      var inp = document.getElementById(id);
      var dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(obj)], filename, { type: 'application/json' }));
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change'));
      return true;
    }; true`);

    // 首次导入：出现预览，确认后入库
    await evalJs("__smokeUploadLib('lib-event-file', 'smoke-event.json', " + JSON.stringify(smokeEventPackV1) + "); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('导入预览：测试浏览器事件包') >= 0", 4000, "事件包导入预览");
    const pv1 = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B15 事件包导入前先预览：条数/冲突检查/确认与取消按钮",
      pv1.includes("共 1 条") && pv1.includes("packId 冲突：无") && pv1.includes("确认导入") && pv1.includes("取消导入"), pv1.slice(0, 200));
    await evalJs("document.querySelector('[data-lib-confirm]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已导入内容包') >= 0", 4000, "事件包确认导入");
    const afterImp = JSON.parse(await evalJs("JSON.stringify({ has: Game.ContentPacks.activeEvents().some(function(e){ return e.id === 'user.smoke.rain' && e.packId === 'user.smoke-events'; }), listed: Game.ContentPacks.listPacks().some(function(p){ return p.packId === 'user.smoke-events' && p.count === 1; }), msg: document.getElementById('lib-msg').textContent })"));
    ok("B15 确认后事件包进入活动库并显示在内容库列表", afterImp.has && afterImp.listed && afterImp.msg.includes("测试浏览器事件包"), JSON.stringify(afterImp));
    const persistedContent = await evalJs("Game.Store.contentReadAll().then(function(all){ var rec = all['pack:user.smoke-events']; return !!(rec && rec.pack && rec.pack.packId === 'user.smoke-events' && rec.pack.events && rec.pack.events.length === 1); })");
    ok("B15 内容包写入独立的持久化存储（IndexedDB contentPacks / localStorage 命名空间）", persistedContent === true, String(persistedContent));

    // 同 packId 冲突：先保留现有包，再明确替换
    await evalJs("__smokeUploadLib('lib-event-file', 'smoke-event-v2.json', " + JSON.stringify(smokeEventPackV2) + "); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('替换现有包') >= 0", 4000, "同 packId 冲突预览");
    const pv2 = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B15 同 packId 导入显示三选一：取消导入 / 保留现有包 / 替换现有包",
      pv2.includes("取消导入") && pv2.includes("保留现有包") && pv2.includes("替换现有包") && pv2.includes("packId 冲突：有"), pv2.slice(0, 200));
    await evalJs("document.querySelector('[data-lib-keep]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已保留现有内容包') >= 0", 4000, "保留现有包");
    const afterKeep = await evalJs("Game.ContentPacks.activeEvents().filter(function(e){ return e.id === 'user.smoke.rain'; })[0].title");
    ok("B15 点保留现有包后原版本不变", afterKeep === "浏览器事件 v1", afterKeep);
    await evalJs("__smokeUploadLib('lib-event-file', 'smoke-event-v2.json', " + JSON.stringify(smokeEventPackV2) + "); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('替换现有包') >= 0", 4000, "再次冲突预览");
    await evalJs("document.querySelector('[data-lib-confirm-replace]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已替换内容包') >= 0", 4000, "替换现有包");
    const afterReplace = await evalJs("Game.ContentPacks.activeEvents().filter(function(e){ return e.id === 'user.smoke.rain'; })[0].title");
    ok("B15 点替换现有包后内容切换为新版本且仍只有一个包", afterReplace === "浏览器事件 v2" && await evalJs("Game.ContentPacks.listPacks().filter(function(p){ return p.packId === 'user.smoke-events'; }).length") === 1, afterReplace);

    // 停用内容包：活动库移除，调试面板说明原因并展示行为画像
    await evalJs("document.querySelector('[data-lib-toggle=\"user.smoke-events\"]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已停用 user.smoke-events') >= 0", 4000, "停用事件包");
    ok("B15 停用事件包后不再进入活动库", await evalJs("!Game.ContentPacks.activeEvents().some(function(e){ return e.packId === 'user.smoke-events'; })"));
    await evalJs("document.getElementById('lib-close-btn').click(); true");
    await waitFor("document.getElementById('overlay').classList.contains('hidden')", 4000, "关闭内容库");
    await evalJs(`(function(){
      var card = Game.CCard.normalize(Game.State.charById("colleague"));
      card.data.extensions = card.data.extensions || {};
      card.data.extensions.shiguang = card.data.extensions.shiguang || {};
      card.data.extensions.shiguang.behaviorProfile = { initiative: 1, physicalIntimacy: 0.4, socialPreference: 0.8, emotionalExpression: 0.6, relationshipPace: 0.2, emotionalOpenness: 0.3, adventurousness: 0.7 };
      Game.State.importCharCard(card, { targetId: "colleague" });
      return true;
    })()`);
    await evalJs("document.getElementById('btn-debug').click(); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('互动调度（事件池与动作池 · 调试）') >= 0", 4000, "调试面板");
    const dbgLib = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B15 调试面板显示停用事件包原因与原因说明", dbgLib.includes("停用的事件包") && dbgLib.includes("测试浏览器事件包") && dbgLib.includes("停用"), dbgLib.slice(dbgLib.indexOf("停用的事件包") - 20, dbgLib.indexOf("停用的事件包") + 200));
    ok("B15 调试面板显示该角色的行为画像（已声明）与七维数值",
      dbgLib.includes("行为画像（角色卡已声明）") && dbgLib.includes("主动性 1.00") && dbgLib.includes("身体亲密偏好 0.40") && dbgLib.includes("关系推进速度 0.20"), dbgLib.slice(dbgLib.indexOf("行为画像（"), dbgLib.indexOf("行为画像（") + 200));
    await evalJs("Game.UI.closeSheet(); true");

    // 卸载事件包（界面确认）与动作包导入/卸载
    await evalJs("window.confirm = function(){ return true; }; document.getElementById('btn-settings').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '模型配置'", 4000, "模型配置面板");
    await evalJs("document.getElementById('set-content-library').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '事件与动作内容库'", 4000, "内容库面板");
    await evalJs("document.querySelector('[data-lib-remove=\"user.smoke-events\"]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已卸载内容包 user.smoke-events') >= 0", 4000, "卸载事件包");
    ok("B15 卸载事件包后内容库中不再存在", await evalJs("Game.ContentPacks.getPack('user.smoke-events') === null"));
    await evalJs("__smokeUploadLib('lib-action-file', 'smoke-action.json', " + JSON.stringify(smokeActionPack) + "); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('导入预览：测试浏览器动作包') >= 0", 4000, "动作包导入预览");
    await evalJs("document.querySelector('[data-lib-confirm]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已导入内容包') >= 0", 4000, "动作包确认导入");
    ok("B15 动作包经同一入口预览并导入成功", await evalJs("Game.ContentPacks.activeActions().some(function(a){ return a.id === 'user.smoke.act' && a.packId === 'user.smoke-actions'; })"));
    await evalJs("document.querySelector('[data-lib-remove=\"user.smoke-actions\"]').click(); true");
    await waitFor("!!document.getElementById('lib-msg') && document.getElementById('lib-msg').textContent.indexOf('已卸载内容包 user.smoke-actions') >= 0", 4000, "卸载动作包");
    await evalJs("document.getElementById('lib-close-btn').click(); Game.State.resetChar('colleague'); true");
    await waitFor("document.getElementById('overlay').classList.contains('hidden')", 4000, "关闭内容库");
    await sleep(120);

    /* ---------- B16 剧情卡片系统 + 媒体资源库 + 表现层基础架构（界面级验收） ---------- */
    await evalJs(`(function(){
      window.__smokeFileFromBase64 = function(b64, name, type){
        var bin = atob(b64); var u = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        return new File([u], name, { type: type || '' });
      };
      window.__smokeFileFromBytes = function(bytes, name, type){
        return new File([new Uint8Array(bytes)], name, { type: type || '' });
      };
      window.__smokeUploadFile = function(inputId, file){
        var inp = document.getElementById(inputId);
        if (!inp) throw new Error('找不到文件输入框：' + inputId);
        var dt = new DataTransfer(); dt.items.add(file); inp.files = dt.files;
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      window.__smokePngB64 = (function(){
        var c = document.createElement('canvas'); c.width = 4; c.height = 4;
        var x = c.getContext('2d'); x.fillStyle = '#3a7'; x.fillRect(0, 0, 4, 4);
        return c.toDataURL('image/png').split(',')[1];
      })();
      window.__smokeTempPngB64 = (function(){
        var c = document.createElement('canvas'); c.width = 4; c.height = 4;
        var x = c.getContext('2d'); x.fillStyle = '#d43'; x.fillRect(0, 0, 4, 4);
        return c.toDataURL('image/png').split(',')[1];
      })();
      // 1×1 透明 GIF（常见有效文件）
      window.__smokeGifB64 = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
      window.__smokeContinue = function(){
        var b = document.querySelector('#dialog .msg.card[data-card-active="true"] [data-story-action="continue"]');
        if (!b || b.disabled) return false; b.click(); return true;
      };
      return true;
    })()`);

    // 用 canvas + MediaRecorder 在浏览器里生成一小段真实 WebM；不支持时退回假 MP4 字节测错误占位
    const videoGenerated = await evalJs(`(async function(){
      try {
        if (typeof MediaRecorder === 'undefined') return 0;
        var c = document.createElement('canvas'); c.width = 64; c.height = 48;
        var ctx = c.getContext('2d');
        function draw(color, x, y){ ctx.fillStyle = '#222'; ctx.fillRect(0, 0, 64, 48); ctx.fillStyle = color; ctx.fillRect(x, y, 22, 22); }
        draw('#3a7', 4, 4);
        var stream = c.captureStream ? c.captureStream(10) : null;
        if (!stream) return 0;
        var mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : (MediaRecorder.isTypeSupported('video/webm') ? 'video/webm' : '');
        if (!mime) return 0;
        var rec = new MediaRecorder(stream, { mimeType: mime });
        var chunks = [];
        rec.ondataavailable = function(e){ if (e.data && e.data.size) chunks.push(e.data); };
        var stopped = new Promise(function(res){ rec.onstop = res; });
        rec.start();
        draw('#e54', 22, 12);
        await new Promise(function(r){ setTimeout(r, 220); });
        draw('#49e', 36, 20);
        await new Promise(function(r){ setTimeout(r, 220); });
        rec.stop(); await stopped;
        try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch (e2) {}
        var blob = new Blob(chunks, { type: (chunks[0] && chunks[0].type) || mime });
        if (!blob.size) return 0;
        var buf = await blob.arrayBuffer();
        window.__smokeVideoBytes = Array.from(new Uint8Array(buf));
        window.__smokeVideoMime = blob.type || mime;
        return blob.size;
      } catch (e) { window.__smokeVideoErr = String((e && e.message) || e); return 0; }
    })()`);
    const videoOk = !!(videoGenerated && videoGenerated > 0);
    if (!videoOk) {
      await evalJs(`(function(){
        // 文件头是合法 MP4（ftyp）但内容损坏，用来验证视频卡错误占位与错误提示
        window.__smokeVideoBytes = [0,0,0,0x18,0x66,0x74,0x79,0x70,0x69,0x73,0x6F,0x6D,1,2,3,4,5,6,7,8];
        window.__smokeVideoMime = 'video/mp4';
        return true;
      })()`);
    }
    console.log("      · B16 视频测试素材：" + (videoOk ? "浏览器 MediaRecorder 生成 WebM（" + videoGenerated + " 字节）" : "MediaRecorder 不可用，改用损坏 MP4 验证错误占位" + (await evalJs("window.__smokeVideoErr || ''") ? "（" + (await evalJs("window.__smokeVideoErr")) + "）" : "")));

    const uiStory = {
      schemaVersion: 1, packType: "story", packId: "ui.card.demo", packName: "界面剧情演示", packVersion: "1.0.0",
      description: "浏览器测试用剧情：文本 → 输入 → 选择分支 → 图片 / 动图 / 视频 → 结束",
      entryNodeId: "intro", variables: { route: "" },
      nodes: [
        { id: "intro", type: "text", title: "开场", textType: "narration", body: "这是开场文本。", confirmLabel: "继续", nextNodeId: "ask_name" },
        { id: "ask_name", type: "input", title: "输入名字", description: "名字会写入统一玩家资料。", submitLabel: "确定",
          fields: [{ id: "player_name", label: "你的名字", placeholder: "请输入名字", required: true, maxLength: 12, writeTo: "player.name" }], nextNodeId: "pick" },
        { id: "pick", type: "choice", title: "选择分支", options: [
          { id: "left", title: "左边：看图片和视频", description: "进入图片 / 动图 / 视频卡链", setVariables: { route: "left" }, nextNodeId: "ui_img" },
          { id: "right", title: "右边：走文本分支", description: "跳到右侧文本再汇合", setVariables: { route: "right" }, nextNodeId: "right_text" }
        ] },
        { id: "right_text", type: "text", title: "右侧分支", textType: "hint", body: "这是右侧分支文本。", nextNodeId: "ui_gif" },
        { id: "ui_img", type: "media", mediaType: "image", assetId: "ui_photo", title: "图片卡", body: "图片说明", alt: "示例图片", display: "cover", maxWidth: 320, maxHeight: 240, confirmLabel: "下一张", nextNodeId: "ui_gif" },
        { id: "ui_gif", type: "media", mediaType: "gif", assetId: "ui_gif", title: "动图卡", body: "动图说明", display: "contain", confirmLabel: "下一段", nextNodeId: "ui_video_node" },
        { id: "ui_video_node", type: "media", mediaType: "video", assetId: "ui_video", title: "视频卡", body: "视频说明", display: "contain", confirmLabel: "看完了", nextNodeId: "finish" },
        { id: "finish", type: "end", title: "演示结束", body: "剧情演示完成，点击返回聊天。", confirmLabel: "返回聊天" }
      ]
    };

    // 设置入口 → 剧情与媒体库
    await evalJs("window.confirm = function(){ return true; }; document.getElementById('btn-settings').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '模型配置'", 4000, "模型配置面板");
    ok("B16 模型配置页有「剧情与媒体资源」入口", await evalJs("!!document.getElementById('set-story-library') && document.getElementById('sheet-body').textContent.indexOf('剧情与媒体资源') >= 0"));
    await evalJs("document.getElementById('set-story-library').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '剧情与媒体库'", 5000, "剧情与媒体库面板");
    ok("B16 剧情与媒体库面板包含当前进度、剧情包导入/列表与媒体资源导入/列表",
      await evalJs("document.getElementById('sheet-body').textContent.indexOf('当前剧情进度') >= 0 && document.getElementById('sheet-body').textContent.indexOf('剧情包') >= 0 && document.getElementById('sheet-body').textContent.indexOf('媒体资源库') >= 0 && !!document.getElementById('lib-story-file') && !!document.getElementById('lib-media-file') && !!document.getElementById('lib-media-id')"));

    // 导入图片到媒体资源库
    await evalJs("document.getElementById('lib-media-id').value = 'ui_photo'; __smokeUploadFile('lib-media-file', __smokeFileFromBase64(__smokePngB64, 'photo.png', 'image/png')); true");
    await waitFor("!!document.querySelector('[data-media-row=\"ui_photo\"]') && document.getElementById('lib-msg').textContent.indexOf('已导入媒体') >= 0", 6000, "导入图片");
    const photoMeta = JSON.parse(await evalJs("JSON.stringify(Game.MediaStore.getMeta('ui_photo'))"));
    ok("B16 媒体导入：图片保存为 image，列表显示缩略图与资源 ID", photoMeta && photoMeta.kind === "image" && photoMeta.hasData === true && (await evalJs("document.querySelector('[data-media-row=\"ui_photo\"]').textContent.indexOf('图片') >= 0")));
    await waitFor("!!document.querySelector('[data-thumb-id=\"ui_photo\"] img') && document.querySelector('[data-thumb-id=\"ui_photo\"] img').naturalWidth > 0", 5000, "图片缩略图");

    // 相同文件重复导入：复用已有资源
    const mediaCountBeforeDup = await evalJs("Game.MediaStore.list().length");
    await evalJs("document.getElementById('lib-media-id').value = 'ui_photo_dup'; __smokeUploadFile('lib-media-file', __smokeFileFromBase64(__smokePngB64, 'photo-copy.png', 'image/png')); true");
    await waitFor("document.getElementById('lib-msg').textContent.indexOf('复用') >= 0", 5000, "重复媒体复用提示");
    ok("B16 相同文件重复导入复用已有资源（不新增记录）",
      await evalJs("Game.MediaStore.list().length === " + mediaCountBeforeDup + " && !Game.MediaStore.has('ui_photo_dup') && Game.MediaStore.has('ui_photo')"));

    // 导入 GIF
    await evalJs("document.getElementById('lib-media-id').value = 'ui_gif'; __smokeUploadFile('lib-media-file', __smokeFileFromBase64(__smokeGifB64, 'anim.gif', 'image/gif')); true");
    await waitFor("!!document.querySelector('[data-media-row=\"ui_gif\"]') && Game.MediaStore.has('ui_gif')", 6000, "导入 GIF");
    ok("B16 媒体导入：GIF 识别为动图（gif）", (await evalJs("Game.MediaStore.getMeta('ui_gif').kind")) === "gif");

    // 导入视频（WebM 或损坏 MP4 占位测试）
    await evalJs("document.getElementById('lib-media-id').value = 'ui_video'; __smokeUploadFile('lib-media-file', __smokeFileFromBytes(window.__smokeVideoBytes, " + JSON.stringify(videoOk ? "clip.webm" : "broken.mp4") + ", window.__smokeVideoMime)); true");
    await waitFor("!!document.querySelector('[data-media-row=\"ui_video\"]') && Game.MediaStore.has('ui_video')", 8000, "导入视频");
    ok("B16 媒体导入：视频识别为 video（" + (videoOk ? "WebM" : "MP4") + "）", (await evalJs("Game.MediaStore.getMeta('ui_video').kind")) === "video");

    // 媒体预览
    await evalJs("document.querySelector('[data-lib-media-preview=\"ui_photo\"]').click(); true");
    await waitFor("!!document.querySelector('[data-media-preview-box=\"ui_photo\"] img') && document.querySelector('[data-media-preview-box=\"ui_photo\"] img').naturalWidth > 0", 5000, "媒体预览图片");
    ok("B16 媒体资源可预览（图片解密后挂载到预览框）", await evalJs("document.querySelector('[data-media-preview-box=\"ui_photo\"] img').src.indexOf('blob:') === 0 || document.querySelector('[data-media-preview-box=\"ui_photo\"] img').src.indexOf('data:image/png') === 0"));

    // 剧情 JSON 预览导入
    const storyJsonStr = JSON.stringify(uiStory);
    await evalJs("__smokeUploadFile('lib-story-file', new File([" + JSON.stringify(storyJsonStr) + "], 'ui-story.json', { type: 'application/json' })); true");
    await waitFor("!!document.querySelector('[data-lib-story-confirm]') && document.getElementById('sheet-body').textContent.indexOf('界面剧情演示') >= 0", 5000, "剧情导入预览");
    const storyPreviewText = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B16 剧情 JSON 导入前先预览：名称/packId/版本/节点数/媒体引用/确认与取消",
      storyPreviewText.includes("界面剧情演示") && storyPreviewText.includes("ui.card.demo") && storyPreviewText.includes("1.0.0") && storyPreviewText.includes("8 个节点") &&
      storyPreviewText.includes("媒体引用") && storyPreviewText.includes("ui_photo") && storyPreviewText.includes("ui_gif") && storyPreviewText.includes("ui_video") &&
      storyPreviewText.includes("确认导入") && storyPreviewText.includes("取消"), storyPreviewText.slice(0, 260));
    await evalJs("document.querySelector('[data-lib-story-confirm]').click(); true");
    await waitFor("!!document.querySelector('[data-pack-id=\"ui.card.demo\"]') && document.getElementById('lib-msg').textContent.indexOf('剧情包已导入') >= 0", 5000, "确认导入剧情包");
    ok("B16 确认后剧情包入独立剧情库并显示在列表（8 节点，7 类卡片）",
      await evalJs("Game.StoryEngine.listPacks().some(function(p){ return p.packId === 'ui.card.demo' && p.enabled === true && p.nodeCount === 8; })") &&
      await evalJs("Game.StoryEngine.listPacks().filter(function(p){ return p.packId === 'ui.card.demo'; })[0].cardTypes.sort().join(',') === ['choice','end','gif','image','input','text','video'].sort().join(',')"));

    // 同 packId 冲突：保留现有包 / 明确替换
    const uiStoryV2 = JSON.parse(JSON.stringify(uiStory));
    uiStoryV2.packVersion = "1.0.1";
    const v2Json = JSON.stringify(uiStoryV2);
    await evalJs("__smokeUploadFile('lib-story-file', new File([" + JSON.stringify(v2Json) + "], 'ui-story-v2.json', { type: 'application/json' })); true");
    await waitFor("!!document.querySelector('[data-lib-story-replace]') && !!document.querySelector('[data-lib-story-keep]')", 5000, "同 packId 冲突预览");
    const conflictText = await evalJs("document.querySelector('[data-lib-story-preview]').textContent");
    ok("B16 同 packId 预览显示冲突并提供「保留现有包 / 替换现有包」", conflictText.includes("已存在同一 packId") && conflictText.includes("保留现有包") && conflictText.includes("替换现有包"), conflictText.slice(0, 220));
    await evalJs("document.querySelector('[data-lib-story-keep]').click(); true");
    await waitFor("!document.querySelector('[data-lib-story-replace]')", 3000, "保留现有包后收起预览");
    ok("B16 点保留现有包后版本不变、仍只有一个同 ID 剧情包",
      await evalJs("Game.StoryEngine.getPack('ui.card.demo').packVersion === '1.0.0' && Game.StoryEngine.listPacks().filter(function(p){ return p.packId === 'ui.card.demo'; }).length === 1"));
    await evalJs("__smokeUploadFile('lib-story-file', new File([" + JSON.stringify(v2Json) + "], 'ui-story-v2.json', { type: 'application/json' })); true");
    await waitFor("!!document.querySelector('[data-lib-story-replace]')", 5000, "再次冲突预览");
    await evalJs("document.querySelector('[data-lib-story-replace]').click(); true");
    await waitFor("document.getElementById('lib-msg').textContent.indexOf('已替换现有包') >= 0", 5000, "替换现有剧情包");
    ok("B16 点替换现有包后切换为 v1.0.1 且仍只有一个同 ID 剧情包",
      await evalJs("Game.StoryEngine.getPack('ui.card.demo').packVersion === '1.0.1' && Game.StoryEngine.listPacks().filter(function(p){ return p.packId === 'ui.card.demo'; }).length === 1"));

    // 启停 / 查看节点
    await evalJs("document.querySelector('[data-lib-story-toggle=\"ui.card.demo\"]').click(); true");
    await waitFor("document.getElementById('lib-msg').textContent.indexOf('已停用') >= 0", 4000, "停用剧情包");
    ok("B16 停用后不能开始（开始按钮禁用 + 引擎拒绝）",
      await evalJs("Game.StoryEngine.listPacks().filter(function(p){ return p.packId === 'ui.card.demo'; })[0].enabled === false && document.querySelector('[data-lib-story-start=\"ui.card.demo\"]').disabled === true"));
    await evalJs("document.querySelector('[data-lib-story-toggle=\"ui.card.demo\"]').click(); true");
    await waitFor("document.getElementById('lib-msg').textContent.indexOf('已启用') >= 0", 4000, "启用剧情包");
    ok("B16 重新启用后可以开始", await evalJs("!document.querySelector('[data-lib-story-start=\"ui.card.demo\"]').disabled"));
    await evalJs("document.querySelector('[data-lib-story-view=\"ui.card.demo\"]').click(); true");
    await waitFor("!!document.querySelector('.lib-pack-detail')", 3000, "查看剧情包节点");
    const detailText = await evalJs("document.querySelector('.lib-pack-detail').textContent");
    ok("B16 查看剧情包能看到入口节点与全部节点跳转", detailText.includes("intro") && detailText.includes("ask_name") && detailText.includes("ui_img") && detailText.includes("right_text") && detailText.includes("ui_video_node"), detailText.slice(0, 220));
    await evalJs("document.querySelector('[data-lib-story-view=\"ui.card.demo\"]').click(); true");

    // 引用中的媒体删除：第一次确认同意、第二次（强制删除）拒绝 → 资源必须还在
    ok("B16 媒体列表标出被剧情包引用的资源", await evalJs("document.querySelector('[data-media-row=\"ui_photo\"]').textContent.indexOf('被剧情包引用') >= 0"));
    await evalJs(`(function(){
      window.__confirmCount = 0;
      window.confirm = function(){ window.__confirmCount += 1; return window.__confirmCount === 1; };
      document.querySelector('[data-lib-media-delete="ui_photo"]').click();
      return true;
    })()`);
    await waitFor("window.__confirmCount >= 2", 5000, "被引用媒体二次确认");
    await sleep(150);
    ok("B16 删除被引用资源需要二次确认；拒绝强制删除后资源仍在",
      await evalJs("window.__confirmCount === 2 && Game.MediaStore.has('ui_photo') && !!document.querySelector('[data-media-row=\"ui_photo\"]')"));
    await evalJs("window.confirm = function(){ return true; }; true");

    // 未被引用的临时媒体可以正常删除
    await evalJs("document.getElementById('lib-media-id').value = 'ui_temp'; __smokeUploadFile('lib-media-file', __smokeFileFromBase64(__smokeTempPngB64, 'temp.png', 'image/png')); true");
    await waitFor("!!document.querySelector('[data-media-row=\"ui_temp\"]') && Game.MediaStore.has('ui_temp')", 5000, "导入临时媒体");
    await evalJs("document.querySelector('[data-lib-media-delete=\"ui_temp\"]').click(); true");
    await waitFor("document.getElementById('lib-msg').textContent.indexOf('已删除媒体资源') >= 0 && !Game.MediaStore.has('ui_temp')", 5000, "删除临时媒体");
    ok("B16 未被引用的媒体可直接删除并从列表移除", await evalJs("!document.querySelector('[data-media-row=\"ui_temp\"]') && !Game.MediaStore.has('ui_temp')"));

    // 开始试玩（阶段 D）：旧卡片节点全部迁移为聊天消息流中的 .msg.card 气泡，不再弹出 #story-layer
    await evalJs("document.querySelector('[data-lib-story-start=\"ui.card.demo\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]')", 5000, "开始剧情进入文本卡气泡");
    ok("B16 从剧情库开始/试玩：文本卡以聊天气泡显示，旧遮罩层不弹出，卡片批次经 Memory.appendBatch 落账",
      await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]'); var s=Game.State.get(); var cardRec=s.log.filter(function(r){ return r.kind==='card'; }); return document.getElementById('story-layer').classList.contains('hidden') && document.getElementById('overlay').classList.contains('hidden') && document.getElementById('btn-story-resume').classList.contains('hidden') && c.textContent.indexOf('界面剧情演示') >= 0 && c.textContent.indexOf('这是开场文本。') >= 0 && cardRec.length === 1 && /^story:/.test(cardRec[0].messageId) && !!cardRec[0].origin && cardRec[0].origin.nodeId === 'intro' && !!cardRec[0].cardRef; })()"));

    await evalJs("__smokeContinue(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"input\"]')", 4000, "进入输入卡气泡");
    ok("B16 输入卡渲染在气泡内：标题/说明/输入框/必填标记/最大长度/确认按钮，表单 id 按 messageId 隔离",
      await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"input\"]'); var el=c.querySelector('[data-field-id=\"player_name\"]'); var old=document.querySelector('#dialog .msg.card[data-card-active=\"false\"][data-card-type=\"text\"]'); return !!el && el.required === true && el.maxLength === 12 && !!el.id && el.id.indexOf('story-field-') === 0 && c.textContent.indexOf('输入名字') >= 0 && c.textContent.indexOf('你的名字') >= 0 && !!c.querySelector('[data-story-action=\"submit-input\"]') && !!old && old.hasAttribute('style') === false && !!old.querySelector('[data-story-action=\"continue\"]').disabled; })()"));
    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"submit-input\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-error]:not(.hidden)')", 3000, "输入必填校验");
    ok("B16 输入卡必填校验：空提交被拦截并在气泡内显示错误，不跳转",
      await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-error]').textContent.indexOf('不能为空') >= 0 && Game.State.get().story.active.nodeId === 'ask_name' && !!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"input\"]')"));
    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-field-id=\"player_name\"]').value = '浏览器阿青'; document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"submit-input\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"choice\"]')", 4000, "进入选择卡气泡");
    ok("B16 输入提交后写入统一玩家资料并进入选择卡气泡",
      await evalJs("Game.State.get().playerStats.name === '浏览器阿青' && Game.State.get().story.active.nodeId === 'pick' && !!document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-option-id=\"left\"]') && !!document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-option-id=\"right\"]')"));

    // 双击同一选项只生效一次
    await evalJs("(function(){ var b=document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-option-id=\"left\"]'); b.click(); b.click(); return true; })()");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"image\"]')", 4000, "进入图片卡气泡");
    ok("B16 选择后跳转 + 防重复点击：连点两次只进入下一节点一次",
      await evalJs("Game.State.get().story.active.nodeId === 'ui_img' && Game.State.get().story.active.choices.pick === 'left' && Game.State.get().story.active.variables.route === 'left' && Game.State.get().story.active.completedNodes.filter(function(x){ return x === 'pick'; }).length === 1"));
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"image\"] .story-media-box.is-ready img.story-media-el') && document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"image\"] .story-media-box.is-ready img.story-media-el').naturalWidth > 0", 6000, "图片卡加载");
    ok("B16 图片卡正常展示：显示模式 cover、assetId/发言人表现属性保留、图片真实解码成功",
      await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"image\"]'); var box=c.querySelector('[data-story-media]'); var img=box.querySelector('img.story-media-el'); return c.getAttribute('data-asset-id') === 'ui_photo' && c.getAttribute('data-presentation-variant') === 'story-image' && box.getAttribute('data-display') === 'cover' && img.naturalWidth > 0 && c.textContent.indexOf('图片说明') >= 0; })()"));
    const activeUrlsAfterImg = await evalJs("Game.MediaStore.activeUrlCount()");
    if (mode === "indexeddb") ok("B16 图片卡 Blob 对象 URL 已登记（IndexedDB 模式）", activeUrlsAfterImg === 1, String(activeUrlsAfterImg));

    await evalJs("__smokeContinue(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"gif\"] .story-media-box.is-ready img.story-media-el') && document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"gif\"] .story-media-box.is-ready img.story-media-el').naturalWidth > 0", 6000, "动图卡加载");
    ok("B16 动图卡正常展示：GIF 图片加载成功，切换卡片时上一张图的对象 URL 已释放（历史媒体收起为占位）",
      await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"gif\"]'); var img=c.querySelector('img.story-media-el'); var oldImg=document.querySelector('#dialog .msg.card[data-card-active=\"false\"][data-card-type=\"image\"] [data-media-inactive=\"true\"]'); return c.getAttribute('data-asset-id') === 'ui_gif' && c.getAttribute('data-presentation-variant') === 'story-gif' && img.getAttribute('data-media-el') === 'gif' && img.naturalWidth > 0 && !!oldImg; })()") &&
      (mode !== "indexeddb" || (await evalJs("Game.MediaStore.activeUrlCount()")) === 1));

    await evalJs("__smokeContinue(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"video\"]')", 4000, "进入视频卡气泡");
    if (videoOk) {
      await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"video\"] .story-media-box.is-ready video.story-media-el')", 8000, "视频卡元数据加载");
      ok("B16 视频卡正常加载：带 controls / 不自动播放 / 真实 WebM 可解码（readyState≥1）",
        await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"video\"]'); var v=c.querySelector('video.story-media-el'); return !!v && v.controls === true && v.autoplay === false && v.readyState >= 1 && c.getAttribute('data-asset-id') === 'ui_video' && c.getAttribute('data-presentation-variant') === 'story-video'; })()"));
    } else {
      await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"video\"] .story-media-box.is-error')", 8000, "损坏视频错误占位");
      ok("B16 视频卡加载失败时显示明确错误占位，同时保留播放器控件（当前环境不支持 MediaRecorder 真实视频）",
        await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"video\"]'); var v=c.querySelector('video.story-media-el'); return !!v && v.controls === true && c.querySelector('[data-media-placeholder]').textContent.indexOf('视频加载失败') >= 0; })()"));
    }
    if (mode === "indexeddb") ok("B16 视频卡阶段只保留当前卡片的对象 URL", (await evalJs("Game.MediaStore.activeUrlCount()")) === 1);

    await evalJs("__smokeContinue(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"end\"]')", 4000, "进入结束卡气泡");
    ok("B16 结束气泡显示标题/正文，不提供继续/关闭按钮，剧情状态标记 ended 且不再运行，媒体 URL 全部释放",
      await evalJs("(function(){ var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"end\"]'); var run=Game.State.get().story.active; return c.textContent.indexOf('演示结束') >= 0 && c.textContent.indexOf('剧情演示完成') >= 0 && !c.querySelector('.story-actions') && !c.querySelector('[data-story-action=\"close\"]') && !c.querySelector('[data-story-action=\"continue\"]') && c.getAttribute('data-card-readonly') === 'true' && run.status === 'ended' && Game.StoryEngine.isActive(Game.State.get()) === false && Game.MediaStore.activeUrlCount() === 0 && document.getElementById('story-layer').classList.contains('hidden') && document.getElementById('overlay').classList.contains('hidden'); })()"));
    ok("B16 普通聊天消息带消息信封属性（data-message-id / speaker-id / presentation-variant / resolved-theme-id / background-source），卡片气泡同样保留",
      await evalJs("(function(){ var ms=document.querySelectorAll('.msg[data-message-id]'); if (!ms.length) return false; return Array.prototype.every.call(ms, function(el){ return !!el.getAttribute('data-speaker-id') && !!el.getAttribute('data-presentation-variant') && !!el.getAttribute('data-theme-id') && !!el.getAttribute('data-resolved-theme-id') && !!el.getAttribute('data-background-source'); }); })()"));

    // 第二轮：刷新恢复进度、不重复执行已完成节点、不重复追加卡片气泡；右边分支；旧气泡只读
    await evalJs("document.getElementById('btn-settings').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '模型配置'", 4000, "再次打开模型配置");
    await evalJs("document.getElementById('set-story-library').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '剧情与媒体库'", 5000, "再次打开剧情与媒体库");
    await evalJs("document.querySelector('[data-lib-story-start=\"ui.card.demo\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]') && document.querySelector('#dialog .msg.card[data-card-active=\"true\"]').textContent.indexOf('这是开场文本。') >= 0", 5000, "第二次开始剧情气泡");
    await evalJs("__smokeContinue(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"input\"]')", 4000, "第二次输入卡气泡");
    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-field-id=\"player_name\"]').value = '刷新阿青'; document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"submit-input\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"choice\"]')", 4000, "第二次选择卡气泡");
    await evalJs("Game.State.flush()");
    const preReloadLogLen = await evalJs("Game.State.get().log.length");

    // 刷新页面：未完成剧情应从 state.log 气泡恢复，不弹旧遮罩，也不再经 appendBatch 补发第二张当前卡片
    await evalJs("setTimeout(function(){ location.reload(); }, 30); true");
    await sleep(450);
    await waitFor("document.readyState === 'complete' && window.Game && Game.StoryUI && document.getElementById('story-layer').classList.contains('hidden') && !!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"choice\"]')", 12000, "刷新后从气泡恢复剧情");
    const resumed = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var run = s.story.active;
      var card = document.querySelector('#dialog .msg.card[data-card-active="true"]');
      return JSON.stringify({
        nodeId: run.nodeId, status: run.status, playerName: s.playerStats.name,
        input: run.inputs.ask_name && run.inputs.ask_name.player_name,
        enteredCount: run.enteredNodes.filter(function(x){ return x === 'ask_name'; }).length,
        completedCount: run.completedNodes.filter(function(x){ return x === 'intro'; }).length,
        cardText: card ? card.textContent : '',
        resumeHidden: document.getElementById('btn-story-resume').classList.contains('hidden'),
        logLen: s.log.length,
        duplicateCardBubbles: s.log.filter(function(r){ return r.kind === 'card' && r.origin && r.origin.runId === run.runId && r.origin.nodeId === 'pick' && r.origin.visitSeq === run.visitSeq; }).length
      });
    })()`));
    ok("B16 刷新后从日志气泡恢复未完成剧情：停在选择卡，已输入内容/玩家姓名保留且已完成节点/卡片没有重复追加",
      resumed.nodeId === "pick" && resumed.status === "running" && resumed.playerName === "刷新阿青" && resumed.input === "刷新阿青" &&
      resumed.enteredCount === 1 && resumed.completedCount === 1 && resumed.cardText.indexOf("界面剧情演示") >= 0 &&
      resumed.cardText.indexOf("选择分支") >= 0 && resumed.resumeHidden === true &&
      resumed.logLen === preReloadLogLen && resumed.duplicateCardBubbles === 1, JSON.stringify(Object.assign({ preReloadLogLen }, resumed)));

    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-option-id=\"right\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]') && document.querySelector('#dialog .msg.card[data-card-active=\"true\"]').textContent.indexOf('这是右侧分支文本。') >= 0", 4000, "右侧分支文本气泡");
    ok("B16 分支跳转：选择右边进入 right_text（跳过图片卡），变量更新且玩家姓名未被重复覆盖；旧卡片气泡只读",
      await evalJs("(function(){ var s=Game.State.get(); var run=s.story.active; var stale=document.querySelector('#dialog .msg.card[data-card-active=\"false\"][data-card-type=\"choice\"]'); return run.nodeId === 'right_text' && run.variables.route === 'right' && s.playerStats.name === '刷新阿青' && run.completedNodes.filter(function(x){ return x === 'pick'; }).length === 1 && !run.completedNodes.includes('ui_img') && !!stale && stale.getAttribute('data-card-readonly') === 'true' && !!stale.querySelector('[data-option-id=\"right\"]').disabled; })()"));
    await evalJs("(function(){ var b=document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"continue\"]'); if (b && !b.disabled) b.click(); return true; })()");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"gif\"] .story-media-box.is-ready img.story-media-el')", 6000, "分支汇合到动图卡气泡");
    ok("B16 剧情卡片常驻聊天消息流：旧遮罩层/继续按钮始终隐藏，已推进的输入与选择气泡禁用，当前动图气泡可交互",
      await evalJs("(function(){ var run=Game.State.get().story.active; var oldInput=document.querySelector('#dialog .msg.card[data-card-active=\"false\"][data-card-type=\"input\"] [data-field-id=\"player_name\"]'); var active=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"gif\"]'); var cont=active && active.querySelector('[data-story-action=\"continue\"]'); return run.nodeId === 'ui_gif' && run.status === 'running' && document.getElementById('story-layer').classList.contains('hidden') && document.getElementById('btn-story-resume').classList.contains('hidden') && !!oldInput && oldInput.disabled === true && !!cont && cont.disabled === false; })()"));
    await evalJs("Game.State.flush(); true");
    await sleep(120);

    /* ---------- B13 重开按钮：只回滚游戏内容，保留模型配置/角色卡（含世界书）/头像 ---------- */
    await evalJs(`(function(){
      window.confirm = function(){ return true; };
      var s = Game.State.get();
      s.settings.mock = false;
      s.settings.endpoint = "http://keep.local/v1";
      s.settings.model = "keep-browser-model";
      s.settings.apiKey = "sk-keep-browser-key";
      s.settings.temperature = 0.33;
      var card = Game.CCard.normalize(Game.State.baseChar("colleague"));
      card.data.name = "林岸·重开保留";
      card.data.character_book = { name: "浏览器世界书", entries: [{ keys: ["雨"], content: "重开后世界书仍在" }] };
      Game.State.importCharCard(card, { targetId: "colleague" });
      Game.State.setCharAvatar("colleague", "data:image/png;base64,AAAA");
      s.day = 5; s.slotIndex = 1; s.place = "company"; s.bootstrapped = true;
      s.playerStats.stamina = 3;
      s.charStats.colleague.affection = 77;
      Game.Memory.append(s, { kind: "say", speaker: "player", text: "旧局记忆-浏览器重开", witnesses: ["colleague"] });
      var chat = Game.Phone.createPrivate(s, "colleague").chat;
      Game.Memory.append(s, { kind: "say", speaker: "player", text: "旧局聊天-浏览器重开", witnesses: ["colleague"], chatId: chat.id });
      s.tasks.push({ id: "b13t", title: "旧任务", desc: "", from: "system", status: "open", createdAbs: 1, deadlineAbs: null, data: {} });
      s.memoryDigest.colleague = { blocks: [{ id: "b13b", fromSeq: 1, toSeq: 1, text: "旧压缩记忆" }] };
      s.calls = [{ n: 1, kind: "chat", request: { messages: [] }, response: { ok: true, text: "旧调用" } }];
      Game.UI.refreshAll();
      return true;
    })()`);
    await evalJs("document.getElementById('btn-settings').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '模型配置'", 4000, "模型配置面板");
    const resetHint = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B13 模型配置页说明重开会保留 API 配置、角色卡（含世界书）和头像", resetHint.includes("只回滚这一局") && resetHint.includes("角色卡（含世界书）") && resetHint.includes("保留"), resetHint.slice(0, 200));
    await evalJs("document.getElementById('set-reset').click(); true");
    await waitFor("document.getElementById('overlay').classList.contains('hidden') && document.getElementById('hud-day').textContent === '第1天'", 5000, "重开后回到开局");
    const afterReset = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      return JSON.stringify({
        endpoint: s.settings.endpoint, model: s.settings.model, key: s.settings.apiKey,
        mock: s.settings.mock, temp: s.settings.temperature,
        cardName: Game.State.charById("colleague").data.name,
        book: Game.State.charById("colleague").data.character_book && Game.State.charById("colleague").data.character_book.entries[0].content,
        avatar: Game.State.charAvatar("colleague"),
        day: s.day, slot: s.slotIndex, place: s.place,
        stamina: s.playerStats.stamina, defaultStamina: Game.State.fresh().playerStats.stamina,
        affection: s.charStats.colleague.affection, defaultAffection: Game.State.fresh().charStats.colleague.affection,
        log: s.log.length, logHasOld: s.log.some(function(r){ return (r.text || '').indexOf('旧局') >= 0; }), chats: s.chats.length, tasks: s.tasks.length,
        digest: Object.keys(s.memoryDigest || {}).length, calls: s.calls.length,
        activeInteraction: s.activeInteraction, interactionState: s.interactionState, actionState: s.actionState,
        storyActive: s.story && s.story.active, storyHistory: s.story && s.story.history ? s.story.history.length : -1,
        storyPacks: Game.StoryEngine.listPacks().map(function(p){ return p.packId; }),
        mediaIds: Game.MediaStore.list().map(function(m){ return m.id; }),
        storyLayerHidden: document.getElementById('story-layer').classList.contains('hidden'),
        resumeHidden: document.getElementById('btn-story-resume').classList.contains('hidden'),
        activeCardCount: document.querySelectorAll('#dialog .msg.card[data-card-active="true"]').length
      });
    })()`));
    ok("B13 重开后保留 API 配置、角色卡（含世界书）和头像", afterReset.endpoint === "http://keep.local/v1" && afterReset.model === "keep-browser-model" && afterReset.key === "sk-keep-browser-key" && afterReset.mock === false && afterReset.temp === 0.33 && afterReset.cardName === "林岸·重开保留" && afterReset.book === "重开后世界书仍在" && afterReset.avatar === "data:image/png;base64,AAAA", JSON.stringify(afterReset));
    ok("B13 重开后日期/地点/人物状态/记忆/聊天/任务/压缩/调用全部回到开局", afterReset.day === 1 && afterReset.slot === 0 && afterReset.place === "home" && afterReset.stamina === afterReset.defaultStamina && afterReset.affection === afterReset.defaultAffection && afterReset.log <= 1 && afterReset.logHasOld === false && afterReset.chats === 0 && afterReset.tasks === 0 && afterReset.digest === 0 && afterReset.calls === 0, JSON.stringify(afterReset));
    ok("B13 重开后互动事件与动作池运行态/历史也清空回到开局", afterReset.activeInteraction === null && afterReset.interactionState && afterReset.interactionState.recent.length === 0 && (afterReset.interactionState.lastDraw === null || afterReset.interactionState.lastDraw.reason === "no_candidate") && afterReset.interactionState.lastEnded === null && afterReset.interactionState.lastTurn === null && afterReset.actionState && afterReset.actionState.turn === 0 && afterReset.actionState.recent.length === 0 && Object.keys(afterReset.actionState.playerSignals).length === 0 && Object.keys(afterReset.actionState.lastMeta).length === 0 && Object.keys(afterReset.actionState.lastSelection).length === 0, JSON.stringify({ activeInteraction: afterReset.activeInteraction, lastDraw: afterReset.interactionState && afterReset.interactionState.lastDraw && afterReset.interactionState.lastDraw.reason, interactionState: afterReset.interactionState && { recent: afterReset.interactionState.recent, lastEnded: afterReset.interactionState.lastEnded, lastTurn: afterReset.interactionState.lastTurn }, actionState: afterReset.actionState }));
    ok("B13 重开同步清空剧情卡片进度并保持旧遮罩/继续按钮隐藏，聊天流里不再有可交互剧情卡片，但保留剧情包与媒体资源库",
      afterReset.storyActive === null && afterReset.storyHistory === 0 && afterReset.storyLayerHidden === true && afterReset.resumeHidden === true && afterReset.activeCardCount === 0 &&
      afterReset.storyPacks.indexOf("ui.card.demo") >= 0 && afterReset.mediaIds.indexOf("ui_photo") >= 0 && afterReset.mediaIds.indexOf("ui_gif") >= 0 && afterReset.mediaIds.indexOf("ui_video") >= 0,
      JSON.stringify({ storyActive: afterReset.storyActive, storyHistory: afterReset.storyHistory, storyPacks: afterReset.storyPacks, mediaIds: afterReset.mediaIds, layerHidden: afterReset.storyLayerHidden, resumeHidden: afterReset.resumeHidden, activeCardCount: afterReset.activeCardCount }));

    /* ---------- B17 世界状态：持久化、档案新字段 UI 保存、剧情条件与效果 ---------- */
    await evalJs(`(function(){
      var WS = Game.WorldState, s = Game.State.get();
      WS.set("world.weather", "rainy", { state: s, source: "story", save: false });
      WS.set("player.appearance.hairColor", "silver", { state: s, source: "system", save: false });
      WS.set("player.body.waist", 66, { state: s, source: "system", save: false });
      WS.set("story.flags.browser_persist", true, { state: s, source: "story", save: false });
      Game.State.save();
      return true;
    })()`);
    await evalJs("Game.State.flush()");
    await evalJs("setTimeout(function(){ location.reload(); }, 30); true");
    await sleep(450);
    await waitFor("document.readyState === 'complete' && window.Game && window.Game.UI && !!Game.State.get() && !!document.getElementById('hud-day') && document.getElementById('hud-day').textContent.length > 0", 12000, "B17 刷新页面");
    const wsPersist = JSON.parse(await evalJs(`(function(){
      var WS = Game.WorldState, s = Game.State.get();
      return JSON.stringify({
        version: s.worldState && s.worldState.version,
        weather: WS.get("world.weather", { state: s }).value,
        hairColor: WS.get("player.appearance.hairColor", { state: s }).value,
        waist: WS.get("player.body.waist", { state: s }).value,
        flag: WS.get("story.flags.browser_persist", { state: s }).value,
        saveVersion: s.version,
        history: WS.getHistory({ all: true }, s).length
      });
    })()`));
    ok("B17 世界状态经真实存档刷新后保留：worldState.version=1、天气/发色/腰围/剧情标记都在，历史也保留",
      wsPersist.version === 1 && wsPersist.weather === "rainy" && wsPersist.hairColor === "silver" && wsPersist.waist === 66 && wsPersist.flag === true && wsPersist.saveVersion === 6 && wsPersist.history >= 4, JSON.stringify(wsPersist));

    await evalJs("document.getElementById('btn-drawer').click(); true");
    await waitFor("!!document.getElementById('drawer-profile')", 4000, "B17 抽屉底部档案按钮");
    await sleep(450);
    await evalJs("document.getElementById('drawer-profile').click(); true");
    await waitFor("document.getElementById('sheet-title').textContent === '我的档案'", 4000, "B17 我的档案面板");
    const wsProfile = JSON.parse(await evalJs(`(function(){
      var color = document.querySelector('#sheet-body [data-wfield="player.appearance.hairColor"]');
      var waist = document.querySelector('#sheet-body [data-wfield="player.body.waist"]');
      return JSON.stringify({
        fields: Array.prototype.map.call(document.querySelectorAll('#sheet-body [data-wfield]'), function(e){ return e.getAttribute('data-wfield'); }),
        colorTag: color ? color.tagName : '',
        colorValue: color ? color.value : '',
        colorHasSilverLabel: color ? color.textContent.indexOf('银色') >= 0 : false,
        waistValue: waist ? waist.value : '',
        txt: document.getElementById('sheet-body').textContent
      });
    })()`));
    ok("B17 档案面板自动渲染 WorldState 玩家新字段：发色用枚举下拉并选中当前银色，腰围数字输入显示 66，无需改 UI 代码",
      wsProfile.fields.indexOf("player.appearance.hairColor") >= 0 && wsProfile.fields.indexOf("player.appearance.hairStyle") >= 0 &&
      wsProfile.fields.indexOf("player.body.waist") >= 0 && wsProfile.colorTag === "SELECT" && wsProfile.colorValue === "silver" &&
      wsProfile.colorHasSilverLabel && wsProfile.waistValue === "66" && wsProfile.txt.indexOf("发色") >= 0 && wsProfile.txt.indexOf("腰围") >= 0,
      JSON.stringify(wsProfile));

    const heightBefore = await evalJs("Game.State.get().playerStats.height");
    await evalJs(`(function(){
      var color = document.querySelector('#sheet-body [data-wfield="player.appearance.hairColor"]');
      var waist = document.querySelector('#sheet-body [data-wfield="player.body.waist"]');
      color.value = 'blue';
      waist.value = '68';
      document.getElementById('pf-save').click();
      return true;
    })()`);
    await waitFor("Game.WorldState.get('player.appearance.hairColor', { state: Game.State.get() }).value === 'blue' && Game.WorldState.get('player.body.waist', { state: Game.State.get() }).value === 68", 4000, "B17 档案新字段保存");
    const wsSaved = JSON.parse(await evalJs(`(function(){
      var WS = Game.WorldState, s = Game.State.get();
      var color = document.querySelector('#sheet-body [data-wfield="player.appearance.hairColor"]');
      var waist = document.querySelector('#sheet-body [data-wfield="player.body.waist"]');
      var hist = WS.getHistory({ source: "system" }, s).slice(-3);
      return JSON.stringify({
        color: WS.get("player.appearance.hairColor", { state: s }).value,
        waist: WS.get("player.body.waist", { state: s }).value,
        height: s.playerStats.height,
        uiColor: color ? color.value : '',
        uiWaist: waist ? waist.value : '',
        histPaths: hist.map(function(h){ return h.path; }),
        histReason: hist.length ? hist[hist.length - 1].reason : ''
      });
    })()`));
    ok("B17 档案保存走统一 WorldState 事务：发色/腰围写入并回显，旧身高字段不被覆盖，历史记录来源与原因",
      wsSaved.color === "blue" && wsSaved.waist === 68 && wsSaved.height === heightBefore && wsSaved.uiColor === "blue" && wsSaved.uiWaist === "68" &&
      wsSaved.histPaths.indexOf("player.appearance.hairColor") >= 0 && wsSaved.histPaths.indexOf("player.body.waist") >= 0 && wsSaved.histReason.indexOf("手动修改") >= 0,
      JSON.stringify(wsSaved));

    await evalJs(`(function(){
      var waist = document.querySelector('#sheet-body [data-wfield="player.body.waist"]');
      waist.value = '999';
      document.getElementById('pf-save').click();
      return true;
    })()`);
    await sleep(350);
    const wsInvalid = JSON.parse(await evalJs(`(function(){
      var WS = Game.WorldState, s = Game.State.get();
      return JSON.stringify({
        waist: WS.get("player.body.waist", { state: s }).value,
        color: WS.get("player.appearance.hairColor", { state: s }).value,
        stillOpen: document.getElementById('sheet-title').textContent === '我的档案'
      });
    })()`));
    ok("B17 档案面板输入越界值（腰围 999）被拒绝，状态保持原值且面板不关闭", wsInvalid.waist === 68 && wsInvalid.color === "blue" && wsInvalid.stillOpen === true, JSON.stringify(wsInvalid));
    await evalJs("Game.UI.closeSheet(); true");
    await sleep(200);

    // 剧情条件 + 节点效果在真实页面中运行
    const storyRun = JSON.parse(await evalJs(`(function(){
      var pack = {
        schemaVersion: 1, packType: "story", packId: "smoke.state.pack", packName: "冒烟状态剧情", packVersion: "1.0.0", entryNodeId: "gate", variables: {},
        nodes: [
          { id: "gate", type: "text", body: "浏览器状态剧情正文", when: { path: "world.weather", op: "eq", value: "rainy" }, fallbackNodeId: "dry",
            effects: [{ path: "story.flags.browser_gate", operation: "set", value: true }], nextNodeId: "end" },
          { id: "dry", type: "text", body: "天气不配合", nextNodeId: "end" },
          { id: "end", type: "end", title: "完" }
        ]
      };
      return Game.StoryEngine.importPack(pack).then(function(imp){
        if (!imp || !imp.ok) return JSON.stringify({ imp: imp });
        var s = Game.State.get();
        Game.StoryEngine.setEnabled("smoke.state.pack", true);
        var st = Game.StoryEngine.start(s, "smoke.state.pack", { force: true });
        Game.StoryDirector.ensureStoryBubble(s);
        Game.UI.refreshAll();
        var card = Game.StoryEngine.getCard(s).card;
        return JSON.stringify({
          impOk: true, startOk: st.ok, nodeId: st.nodeId, flag: Game.WorldState.get("story.flags.browser_gate", { state: s }).value,
          cardType: card && card.cardType, body: card && card.content && card.content.body,
          hist: Game.WorldState.getHistory({ source: "story", path: "story.flags.browser_gate" }, s).length,
          layerHidden: document.getElementById('story-layer').classList.contains('hidden')
        });
      });
    })()`));
    ok("B17 页面内运行剧情：节点 when 命中后执行节点 effects（story.flags.browser_gate=true）并生成带节点/剧情包信息的来源历史",
      storyRun.impOk === true && storyRun.startOk === true && storyRun.nodeId === "gate" && storyRun.flag === true && storyRun.cardType === "text" &&
      String(storyRun.body).indexOf("浏览器状态剧情正文") >= 0 && storyRun.hist >= 1 && storyRun.layerHidden === true, JSON.stringify(storyRun));
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]')", 4000, "B17 剧情卡片渲染");
    ok("B17 剧情卡片在聊天气泡内显示命中条件节点的正文", await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]').textContent.indexOf('浏览器状态剧情正文') >= 0"));
    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"continue\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"end\"]')", 4000, "B17 进入结束气泡");
    ok("B17 继续后进入结束气泡并标记 ended（无继续/关闭按钮）",
      await evalJs("(function(){ var run=Game.State.get().story.active; var c=document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"end\"]'); return run.status === 'ended' && run.nodeId === 'end' && !!c && !c.querySelector('[data-story-action=\"close\"]') && !c.querySelector('[data-story-action=\"continue\"]') && document.getElementById('story-layer').classList.contains('hidden'); })()"));

    /* ---------- B18 自动内容清单：file:// 启动加载 + 四类自动注册 + 调试面板 ---------- */
    const initialLoader = JSON.parse(await evalJs(`(function(){
      return JSON.stringify({
        hasManifest: !!window.SHIGUANG_CONTENT_MANIFEST,
        version: window.SHIGUANG_CONTENT_MANIFEST && window.SHIGUANG_CONTENT_MANIFEST.schemaVersion,
        status: (Game.ContentLoader && Game.ContentLoader.status) ? Game.ContentLoader.status() : null
      });
    })()`));
    ok("B18 启动时已加载基础清单 + 缺失的本地清单正常启动并给出提醒（根清单为空时 loaded=0 / failed=0）",
      initialLoader.hasManifest === true && initialLoader.version === 1 && !!initialLoader.status &&
      initialLoader.status.manifestFound === true && initialLoader.status.localManifestFound === false &&
      initialLoader.status.discovered.places === 0 &&
      initialLoader.status.loaded.total === 0 && initialLoader.status.failed.total === 0 &&
      initialLoader.status.warnings.some((w) => String(w.file || "").indexOf("content-manifest.local.js") >= 0),
      JSON.stringify(initialLoader));
    const sampleContentDir = path.join(SOURCE_ROOT, "examples", "auto-content");
    const sampleManifestForBrowser = {
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00Z",
      characters: [{
        file: "characters/sister.json", id: "sister",
        card: JSON.parse(fs.readFileSync(path.join(sampleContentDir, "characters", "sister.json"), "utf8"))
      }],
      interactionEvents: [{
        file: "events/daily-events.json",
        pack: JSON.parse(fs.readFileSync(path.join(sampleContentDir, "events", "daily-events.json"), "utf8"))
      }],
      actions: [{
        file: "actions/basic-actions.json",
        pack: JSON.parse(fs.readFileSync(path.join(sampleContentDir, "actions", "basic-actions.json"), "utf8"))
      }],
      stories: [{
        file: "stories/opening.json",
        pack: JSON.parse(fs.readFileSync(path.join(sampleContentDir, "stories", "opening.json"), "utf8"))
      }]
    };
    const b18 = JSON.parse(await evalJs(`(async function(){
      var manifest = ${JSON.stringify(sampleManifestForBrowser)};
      window.__b18Manifest = manifest;
      var rep = await Game.ContentLoader.load(manifest);
      return JSON.stringify({
        ok: rep.ok, errors: rep.errors, loaded: rep.loaded,
        hasSister: Game.State.isCustomChar("sister") && Game.State.allChars().some(function(c){ return c.id === "sister"; }),
        hasEvent: Game.ContentPacks.activeEvents().some(function(e){ return e.id === "sample_quiet_evening" && e.packId === "sample.events"; }),
        hasAction: Game.ContentPacks.activeActions().some(function(a){ return a.id === "sample_offer_tea" && a.packId === "sample.actions"; }),
        hasStory: !!Game.StoryEngine.getPack("sample.opening"),
        statusLoaded: Game.ContentLoader.status().loaded.total
      });
    })()`));
    ok("B18 四类样例内容在 file:// 页面内经现有入口自动注册（角色/事件/动作/剧情各 1）",
      b18.ok === true && b18.errors.length === 0 && b18.loaded.total === 4 && b18.loaded.characters === 1 &&
      b18.loaded.interactionEvents === 1 && b18.loaded.actions === 1 && b18.loaded.stories === 1 &&
      b18.hasSister && b18.hasEvent && b18.hasAction && b18.hasStory &&
      b18.statusLoaded === 4, JSON.stringify(b18));
    await evalJs("Game.UI.closeSheet(); document.getElementById('btn-debug').click(); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('自动内容清单') >= 0", 4000, "调试面板自动内容清单区块");
    const dbgLoaderTxt = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B18 调试面板显示自动内容清单汇总（发现/成功加载/事件包/动作包/剧情包/失败数）",
      dbgLoaderTxt.includes("自动内容清单") && dbgLoaderTxt.includes("成功加载 4") &&
      dbgLoaderTxt.includes("角色卡") && dbgLoaderTxt.includes("互动事件包") && dbgLoaderTxt.includes("动作包") && dbgLoaderTxt.includes("剧情包"),
      dbgLoaderTxt.slice(dbgLoaderTxt.indexOf("自动内容清单"), dbgLoaderTxt.indexOf("自动内容清单") + 300));
    await evalJs("Game.UI.closeSheet(); true");
    await sleep(200);
    const b18again = JSON.parse(await evalJs(`(async function(){
      var rep = await Game.ContentLoader.load(window.__b18Manifest);
      return JSON.stringify({ ok: rep.ok, loaded: rep.loaded.total, skipped: rep.skipped.total, errors: rep.errors.length,
        sisterCount: Game.State.allChars().filter(function(c){ return c.id === "sister"; }).length });
    })()`));
    ok("B18 重复加载同清单全部跳过、不重复注册、不报错",
      b18again.ok === true && b18again.loaded === 0 && b18again.skipped === 4 &&
      b18again.errors === 0 && b18again.sisterCount === 1, JSON.stringify(b18again));

    /* ---------- B19 本地自定义地点（tests/fixtures）与地图数据驱动 ---------- */
    const fixturesDir = path.join(SOURCE_ROOT, "tests", "fixtures");
    const fixtureManifest = {
      schemaVersion: 1,
      generatedAt: "2026-02-01T00:00:00Z",
      characters: [{
        file: "characters/schedule_tester.json",
        id: "fixture_schedule_char",
        card: JSON.parse(fs.readFileSync(path.join(fixturesDir, "characters", "schedule_tester.json"), "utf8"))
      }],
      places: [
        { file: "places/sample_spot.json", id: "fixture_spot", place: JSON.parse(fs.readFileSync(path.join(fixturesDir, "places", "sample_spot.json"), "utf8")) },
        { file: "places/spare_a.json", id: "fixture_spare_a", place: JSON.parse(fs.readFileSync(path.join(fixturesDir, "places", "spare_a.json"), "utf8")) },
        { file: "places/spare_b.json", id: "fixture_spare_b", place: JSON.parse(fs.readFileSync(path.join(fixturesDir, "places", "spare_b.json"), "utf8")) }
      ],
      interactionEvents: [{ file: "events/place-event.json", pack: JSON.parse(fs.readFileSync(path.join(fixturesDir, "events", "place-event.json"), "utf8")) }],
      actions: [{ file: "actions/place-actions.json", pack: JSON.parse(fs.readFileSync(path.join(fixturesDir, "actions", "place-actions.json"), "utf8")) }],
      stories: [{ file: "stories/place-story.json", pack: JSON.parse(fs.readFileSync(path.join(fixturesDir, "stories", "place-story.json"), "utf8")) }]
    };
    const b19 = JSON.parse(await evalJs(`(async function(){
      var rep = await Game.ContentLoader.load(${JSON.stringify(fixtureManifest)});
      Game.UI.render();
      var spots = {};
      document.querySelectorAll("#map-box .hotspot").forEach(function(g){
        var dot = g.querySelector(".hs-dot");
        spots[g.getAttribute("data-go")] = { x: Number(dot.getAttribute("cx")), y: Number(dot.getAttribute("cy")) };
      });
      return JSON.stringify({
        ok: rep.ok, errors: rep.errors, loaded: rep.loaded, failed: rep.failed,
        builtinCount: GameData.places.filter(function(p){ return ["home","company","cafe"].indexOf(p.id) >= 0; }).length,
        totalPlaces: GameData.places.length,
        validIds: Game.ContentRules.getValidPlaceIds(),
        hasChar: Game.State.isCustomChar("fixture_schedule_char"),
        hasEvent: Game.ContentPacks.activeEvents().some(function(e){ return e.id === "fixture_spot_event" && e.packId === "fixture.place.events"; }),
        hasAction: Game.ContentPacks.activeActions().some(function(a){ return a.id === "fixture_spot_action" && a.packId === "fixture.place.actions"; }),
        hasStory: !!Game.StoryEngine.getPack("fixture.place.story"),
        mapCount: document.querySelectorAll("#map-box .hotspot").length,
        spots: spots
      });
    })()`));
    ok("B19 本地自定义地点与角色/事件/动作/剧情经清单自动加载并合并到统一注册表",
      b19.ok === true && b19.errors.length === 0 && b19.loaded.places === 3 && b19.loaded.characters === 1 &&
      b19.loaded.interactionEvents === 1 && b19.loaded.actions === 1 && b19.loaded.stories === 1 && b19.loaded.total === 7 &&
      b19.failed.total === 0 && b19.builtinCount === 3 && b19.totalPlaces === 6 &&
      b19.validIds.indexOf("fixture_spot") >= 0 && b19.validIds.indexOf("moon_base") < 0 &&
      b19.hasChar && b19.hasEvent && b19.hasAction && b19.hasStory, JSON.stringify(b19));
    const sp = b19.spots || {};
    const noCoordA = sp.fixture_spare_a, noCoordB = sp.fixture_spare_b;
    ok("B19 地图从 GameData.places 渲染全部地点：自定义坐标生效，无坐标地点使用不重叠的稳定默认位",
      b19.mapCount === 6 && !!sp.fixture_spot && Math.abs(sp.fixture_spot.x - 111) < 0.2 && Math.abs(sp.fixture_spot.y - 104.4) < 0.2 &&
      !!noCoordA && !!noCoordB && (Math.abs(noCoordA.x - noCoordB.x) > 1 || Math.abs(noCoordA.y - noCoordB.y) > 1) &&
      !(noCoordA.x === 150 && noCoordA.y === 100) && !(noCoordB.x === 150 && noCoordB.y === 100),
      JSON.stringify(sp));
    await evalJs("Game.UI.closeSheet(); document.getElementById('btn-debug').click(); true");
    await waitFor("document.getElementById('sheet-body').textContent.indexOf('自动内容清单') >= 0", 4000, "B19 调试面板自动内容清单区块");
    const dbgLoader19 = await evalJs("document.getElementById('sheet-body').textContent");
    ok("B19 调试面板显示地点分类与本次加载数量",
      dbgLoader19.indexOf("自动内容清单") >= 0 && dbgLoader19.indexOf("成功加载 7") >= 0 &&
      dbgLoader19.indexOf("发现 7") >= 0 && dbgLoader19.indexOf("地点") >= 0 &&
      dbgLoader19.indexOf("角色卡") >= 0 && dbgLoader19.indexOf("互动事件包") >= 0 &&
      dbgLoader19.indexOf("动作包") >= 0 && dbgLoader19.indexOf("剧情包") >= 0,
      dbgLoader19.slice(dbgLoader19.indexOf("自动内容清单"), dbgLoader19.indexOf("自动内容清单") + 420));
    await evalJs("Game.UI.closeSheet(); true");
    const conflictPlace = JSON.parse(fs.readFileSync(path.join(fixturesDir, "places", "conflict_home.json"), "utf8"));
    const b19conflict = JSON.parse(await evalJs(`(async function(){
      var rep = await Game.ContentLoader.load({ schemaVersion: 1, places: [{ file: "places/conflict_home.json", place: ${JSON.stringify(conflictPlace)} }] });
      return JSON.stringify({ ok: rep.ok, failed: rep.failed, errors: rep.errors, homeName: Game.State.placeById("home").name, totalPlaces: GameData.places.length, mapCount: document.querySelectorAll("#map-box .hotspot").length });
    })()`));
    ok("B19 本地地点与内置地点 ID 冲突时明确拒绝并保留内置地点与已有地图",
      b19conflict.ok === false && b19conflict.failed.places === 1 && b19conflict.errors.length === 1 &&
      b19conflict.errors[0].id === "home" && b19conflict.errors[0].code === "ID_CONFLICT" &&
      b19conflict.homeName === "家" && b19conflict.totalPlaces === 6 && b19conflict.mapCount === 6, JSON.stringify(b19conflict));

    /* ---------- B5 保存失败横幅 ---------- */
    await evalJs(`(function(){ window.__origWrite = Game.Store.write; Game.Store.write = function(){ return Promise.reject(new Error('模拟写不进去')); }; return true; })()`);
    await evalJs("(function(){ Game.State.get().day = 6; Game.State.save(); return Game.State.flush(); })()");
    await waitFor("!document.getElementById('save-error').classList.contains('hidden')", 4000, "保存失败横幅");
    const errTxt = await evalJs("document.getElementById('save-error-text').textContent");
    ok("B5 保存失败时顶部出现红色横幅并写明原因", errTxt.includes("模拟写不进去"), errTxt);
    await evalJs(`(function(){ Game.Store.write = window.__origWrite; document.getElementById('save-error-retry').click(); return true; })()`);
    await waitFor("document.getElementById('save-error').classList.contains('hidden')", 5000, "重试后横幅收起");
    ok("B5 点重试写成功后横幅自动消失", (await evalJs("Game.State.saveError()")) === "");

    ok("B6 全程没有未捕获的运行时错误", exceptions.length === 0, exceptions.join(" | "));
    await evalJs("Game.State.flush()");

    /* ---------- B20 真实本地清单文件：file:// 下次启动自动合并（不经过测试手动 load） ---------- */
    fs.writeFileSync(
      path.join(SITE_ROOT, "content-manifest.local.js"),
      "/* 浏览器测试临时本地清单 */\nwindow.SHIGUANG_CONTENT_MANIFEST_LOCAL = " + JSON.stringify(fixtureManifest) + ";\n",
      "utf8"
    );
    await navigate(url + "?test=0");
    const b20 = JSON.parse(await evalJs(`(function(){
      var st = Game.ContentLoader.status();
      return JSON.stringify({
        manifestFound: st.manifestFound, localManifestFound: st.localManifestFound, ok: st.ok,
        discovered: st.discovered, loaded: st.loaded, skipped: st.skipped, failed: st.failed, errors: st.errors,
        totalPlaces: GameData.places.length,
        hasSpot: !!Game.State.placeById("fixture_spot"),
        mapCount: document.querySelectorAll("#map-box .hotspot").length
      });
    })()`));
    ok("B20 真实 content-manifest.local.js 在 file:// 启动时被自动读取并与基础清单合并（预加载地点先于已安装内容包校验）",
      b20.manifestFound === true && b20.localManifestFound === true && b20.ok === true && b20.errors.length === 0 &&
      b20.discovered.places === 3 && b20.loaded.places === 3 && b20.totalPlaces === 6 && b20.hasSpot === true &&
      b20.mapCount === 6 && b20.failed.total === 0 && exceptions.length === 0,
      JSON.stringify(b20) + " | exceptions=" + exceptions.join(" | "));

    /* ---------- B21 阶段D 统一演绎系统接入主界面：performance 起演 → 一次模型调用多气泡 → 交互选择 → 旧节点卡片气泡 → 结束 ---------- */
    const perfPackForBrowser = {
      schemaVersion: 1, packType: "story", packId: "browser.perf.demo", packName: "浏览器演绎测试", packVersion: "1.0.0",
      variables: {}, entryNodeId: "perf.main", nodes: [
        {
          id: "perf.main", type: "performance",
          scene: { location: "cafe", time: "evening", description: "咖啡店暖黄灯光。", participants: ["narrator.system", "colleague", "shopkeeper"] },
          direction: {
            situation: "打烊前，三个人还留在咖啡店里。", dramaticGoal: "让玩家感到两人之间有点紧张。",
            requiredFacts: ["咖啡机已经关了"], allowedDevelopments: ["有人先开口"], forbiddenDevelopments: ["直接说出秘密"]
          },
          completion: { mode: "model_signal", minTurns: 1, maxTurns: 2, requiredSpeakers: ["colleague"], onMaxTurns: "wait", critical: false },
          interactions: [{
            id: "choose_tea", type: "choice", prompt: "你点哪一种茶？",
            options: [{ id: "black", title: "红茶", nextNodeId: "after" }, { id: "white", title: "白茶", nextNodeId: "after" }]
          }],
          actionPolicy: { allow: true, preferredActionRate: 0.2, characters: ["colleague"], categories: ["care"], forbiddenActionIds: [], maxActionsPerTurn: 1 },
          maxMessages: 8, maxTextChars: 1200, nextNodeId: "after"
        },
        { id: "after", type: "text", title: "散场", body: "灯光暗下来，你们走出咖啡店。", confirmLabel: "继续", nextNodeId: "end" },
        { id: "end", type: "end", title: "结束", body: "演绎演示结束。" }
      ]
    };
    const b21setup = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
      s.log = []; s.seq = 0; s.story = { active: null, history: [] };
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(perfPackForBrowser)}, { replaceExisting: true });
      window.__perfCalls = 0;
      window.__perfReplies = [{
        schemaVersion: 1,
        messages: [
          { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "雨点敲在玻璃上。" }] },
          { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸把茶杯推过来。" }, { type: "choice", interactionId: "choose_tea" }] },
          { speakerId: "shopkeeper", messageType: "dialogue", segments: [{ type: "text", content: "周看了看你们。" }] }
        ],
        turnStatus: "awaiting_player"
      }];
      Game.Model.call = async function(){
        window.__perfCalls++;
        var reply = window.__perfReplies.shift();
        return { ok: true, text: JSON.stringify(reply), entry: { kind: "performance", response: { finish_reason: "stop", content: JSON.stringify(reply) } } };
      };
      var st = Game.StoryEngine.start(s, "browser.perf.demo", { force: true, override: true });
      if (st.ok) Game.UI.onStoryStarted();
      return JSON.stringify({ impOk: imp.ok, impErrors: imp.errors, startOk: st.ok, node: st.nodeId, cardType: st.card && st.card.cardType, logLen: s.log.length });
    })()`));
    ok("B21 演绎故事从真实入口启动：StoryEngine.start 进入 performance 节点且不写旧卡气泡；UI.onStoryStarted 触发首次自动开演",
      b21setup.impOk === true && b21setup.startOk === true && b21setup.node === "perf.main" && b21setup.cardType === "performance" && b21setup.logLen === 0,
      JSON.stringify(b21setup));
    await waitFor("document.querySelectorAll('#dialog .msg.narrator').length >= 1 && document.querySelectorAll('#dialog .msg.char').length >= 2 && !!document.querySelector('#dialog [data-option-id=\"black\"]')", 6000, "performance 演绎多气泡渲染");
    const b21turn = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var narr = document.querySelector('#dialog .msg.narrator');
      var chars = Array.prototype.slice.call(document.querySelectorAll('#dialog .msg.char'));
      var col = document.querySelector('#dialog .msg.char[data-speaker-id="colleague"]');
      var shop = document.querySelector('#dialog .msg.char[data-speaker-id="shopkeeper"]');
      var opt = col && col.querySelector('[data-option-id="black"]');
      var batches = {};
      s.log.forEach(function(r){ if (r.batchId) batches[r.batchId] = (batches[r.batchId] || 0) + 1; });
      return JSON.stringify({
        calls: window.__perfCalls, logLen: s.log.length, logKinds: s.log.map(function(r){ return r.kind; }),
        speakers: s.log.map(function(r){ return r.speaker; }), batches: batches,
        origins: s.log.map(function(r){ return r.origin && r.origin.nodeId; }),
        narrOk: !!narr && narr.textContent.indexOf("雨点敲在玻璃上。") >= 0,
        colOk: !!col && col.textContent.indexOf("林岸把茶杯推过来。") >= 0,
        shopOk: !!shop && shop.textContent.indexOf("周看了看你们。") >= 0,
        colPerf: col && col.getAttribute('data-performance-active'),
        colBatch: col && col.getAttribute('data-batch-id'),
        optOk: !!opt && !opt.disabled,
        choiceDisabled: s.story.active.performance.pendingInteraction && s.story.active.performance.pendingInteraction.interactionId === 'choose_tea',
        cardCount: document.querySelectorAll('#dialog .msg.card').length,
        layerHidden: document.getElementById('story-layer').classList.contains('hidden')
      });
    })()`));
    ok("B21 一次模型调用落成旁白 + 两个 NPC 的结构化气泡（同一 batchId、同一来源节点），交互卡按节点授权显示选项且不生成旧卡片气泡",
      b21turn.calls === 1 && b21turn.logLen === 3 && JSON.stringify(b21turn.logKinds) === JSON.stringify(["narrator", "say", "say"]) &&
      JSON.stringify(b21turn.speakers) === JSON.stringify(["narrator.system", "colleague", "shopkeeper"]) &&
      Object.keys(b21turn.batches).length === 1 && Object.keys(b21turn.batches).every(function(k){ return b21turn.batches[k] === 3; }) &&
      b21turn.origins.every(function(x){ return x === "perf.main"; }) &&
      b21turn.narrOk && b21turn.colOk && b21turn.shopOk && b21turn.colPerf === "true" && !!b21turn.colBatch &&
      b21turn.optOk && b21turn.choiceDisabled && b21turn.cardCount === 0 && b21turn.layerHidden === true, JSON.stringify(b21turn));

    await evalJs("document.querySelector('#dialog .msg.char[data-performance-active=\"true\"] [data-option-id=\"black\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"text\"]')", 6000, "表演交互选择后进入旧节点文本卡气泡");
    const b21after = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var card = document.querySelector('#dialog .msg.card[data-card-active="true"][data-card-type="text"]');
      var col = document.querySelector('#dialog .msg.char[data-speaker-id="colleague"]');
      var opt = col && col.querySelector('[data-option-id="black"]');
      return JSON.stringify({
        calls: window.__perfCalls, logLen: s.log.length, node: s.story.active.nodeId, cardCount: document.querySelectorAll('#dialog .msg.card').length,
        cardText: card && card.textContent, colPerf: col && col.getAttribute('data-performance-active'),
        optDisabled: !!opt && opt.disabled, optAria: opt && opt.getAttribute('aria-disabled'),
        oldCharCount: document.querySelectorAll('#dialog .msg.char').length
      });
    })()`));
    ok("B21 点击表演气泡内的选项后：原交互被提交并跳到旧节点 after，只补发一张文本卡气泡；旧表演气泡保留但变为只读；不再调用模型",
      b21after.calls === 1 && b21after.logLen === 4 && b21after.node === "after" && b21after.cardCount === 1 &&
      String(b21after.cardText).indexOf("灯光暗下来") >= 0 && b21after.colPerf === "false" && b21after.optDisabled === true && b21after.optAria === "true" && b21after.oldCharCount === 2,
      JSON.stringify(b21after));

    await evalJs("document.querySelector('#dialog .msg.card[data-card-active=\"true\"] [data-story-action=\"continue\"]').click(); true");
    await waitFor("!!document.querySelector('#dialog .msg.card[data-card-active=\"true\"][data-card-type=\"end\"]')", 5000, "B21 继续后进入结束气泡");
    const b21end = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var c = document.querySelector('#dialog .msg.card[data-card-active="true"][data-card-type="end"]');
      return JSON.stringify({
        calls: window.__perfCalls, logLen: s.log.length, status: s.story.active.status, node: s.story.active.nodeId,
        logSummary: s.log.map(function(r){ return (r.kind || "") + ":" + (r.speaker || "") + ":" + String(r.text || "").slice(0, 16); }),
        cardCount: document.querySelectorAll('#dialog .msg.card').length,
        endText: c && c.textContent, hasActions: !!(c && c.querySelector('.story-actions')),
        hasClose: !!(c && c.querySelector('[data-story-action="close"]')),
        layerHidden: document.getElementById('story-layer').classList.contains('hidden'),
        overlayHidden: document.getElementById('overlay').classList.contains('hidden')
      });
    })()`));
    ok("B21 演绎结束后旧节点链继续走气泡卡片到结束卡：不提供继续/关闭按钮，日志为三条表演消息 + 场景结束记录 + 两张旧节点卡，全程只调用一次演绎模型",
      b21end.calls === 1 && b21end.logLen === 6 && b21end.status === "ended" && b21end.node === "end" &&
      b21end.logSummary.length === 6 &&
      b21end.logSummary[0].indexOf("narrator:narrator.system:雨点") === 0 &&
      b21end.logSummary[1].indexOf("say:colleague:林岸") === 0 &&
      b21end.logSummary[2].indexOf("say:shopkeeper:周") === 0 &&
      b21end.logSummary[3].indexOf("card:narrator.system:灯光暗下来") === 0 &&
      b21end.logSummary[4].indexOf("scene:narrator.system:专属剧情结束") === 0 &&
      b21end.logSummary[5].indexOf("card:narrator.system:结束") === 0 &&
      b21end.cardCount === 2 && String(b21end.endText).indexOf("结束") >= 0 && b21end.hasActions === false && b21end.hasClose === false &&
      b21end.layerHidden === true && b21end.overlayHidden === true && exceptions.length === 0, JSON.stringify(b21end) + " | exceptions=" + exceptions.join(" | "));

    /* ---------- B22 阶段D.1 玩家输入事务一致性：写入失败不启动演绎并保留输入/回滚动作状态；重试成功只写一条玩家消息 ---------- */
    const b22setup = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
      s.log = []; s.seq = 0; s.story = { active: null, history: [] };
      s.actionState = { turn: 3, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(perfPackForBrowser)}, { replaceExisting: true });
      window.__d1Calls = 0; window.__d1LastReq = null; window.__d1AppendFailMode = true; window.__d1FailAppendAttempts = 0;
      window.__d1Replies = [
        { schemaVersion: 1, messages: [
          { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "开场第一句。" }] },
          { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸抬眼。" }] }
        ], turnStatus: "awaiting_player" },
        { schemaVersion: 1, messages: [
          { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "你坐下之后，旁白继续。" }] },
          { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸点了点头。" }] }
        ], turnStatus: "awaiting_player" }
      ];
      Game.Model.call = async function(req){
        window.__d1Calls++;
        window.__d1LastReq = req;
        var reply = window.__d1Replies.shift();
        return { ok: true, text: JSON.stringify(reply), entry: { kind: "performance", response: { finish_reason: "stop", content: JSON.stringify(reply) } } };
      };
      var st = Game.StoryEngine.start(s, "browser.perf.demo", { force: true, override: true });
      if (st.ok) Game.UI.onStoryStarted();
      return JSON.stringify({ impOk: imp.ok, impErrors: imp.errors, startOk: st.ok, node: st.nodeId });
    })()`));
    ok("B22 演绎剧情从真实入口启动，首次自动开演完成并等待玩家文本输入",
      b22setup.impOk === true && b22setup.startOk === true && b22setup.node === "perf.main", JSON.stringify(b22setup));
    await waitFor("document.querySelector('#dialog .msg.narrator') && document.querySelector('#dialog .msg.narrator').textContent.indexOf('开场第一句。') >= 0 && !!document.querySelector('#say-input') && !document.querySelector('#say-input').disabled", 6000, "B22 首次演绎完成且输入框可用");

    const b22before = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var input = document.getElementById('say-input');
      window.__d1BeforeFail = { logLen: s.log.length, logText: JSON.stringify(s.log), actionText: JSON.stringify(s.actionState), turn: s.actionState.turn, calls: window.__d1Calls, seq: s.seq };
      window.__d1OrigAppend = Game.Memory.appendBatch;
      Game.Memory.appendBatch = function(){ window.__d1FailAppendAttempts++; return { ok: false, code: 'DISK_FULL', message: '模拟写入失败' }; };
      input.value = '不要碰我';
      document.getElementById('btn-say').click();
      return JSON.stringify({ logLen: s.log.length, calls: window.__d1Calls, seq: s.seq, inputOk: !!input });
    })()`));
    await waitFor("document.getElementById('say-input') && document.getElementById('say-input').value === '不要碰我' && document.getElementById('toast') && document.getElementById('toast').textContent.indexOf('玩家输入写入日志失败') >= 0", 5000, "B22 写入失败提示与输入恢复");
    await sleep(350);
    const b22fail = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var input = document.getElementById('say-input');
      var before = window.__d1BeforeFail;
      return JSON.stringify({
        logLen: s.log.length, logUnchanged: JSON.stringify(s.log) === before.logText,
        playerCount: s.log.filter(function(r){ return r.kind === 'say' && r.speaker === 'player'; }).length,
        calls: window.__d1Calls, seq: s.seq,
        appendAttempts: window.__d1FailAppendAttempts,
        inputValue: input && input.value, inputDisabled: !!(input && input.disabled),
        toast: document.getElementById('toast').textContent,
        actionUnchanged: JSON.stringify(s.actionState) === before.actionText,
        turn: s.actionState && s.actionState.turn, turnBefore: before.turn,
        signals: s.actionState && s.actionState.playerSignals,
        btnDisabled: document.getElementById('btn-say').disabled
      });
    })()`));
    ok("B22 写入失败：立即中止本轮演绎（模型调用次数不变、无玩家日志、无动作状态/信号残留），输入框恢复原文并显示明确错误提示，不会自动重试",
      b22before.logLen === 2 && b22before.calls === 1 &&
      b22fail.logLen === b22before.logLen && b22fail.logUnchanged === true && b22fail.playerCount === 0 && b22fail.calls === 1 && b22fail.seq === b22before.seq &&
      b22fail.appendAttempts === 1 && b22fail.inputValue === "不要碰我" && b22fail.inputDisabled === false && b22fail.btnDisabled === false &&
      b22fail.toast.indexOf("玩家输入写入日志失败") >= 0 && b22fail.actionUnchanged === true &&
      b22fail.turn === b22fail.turnBefore && Object.keys(b22fail.signals || {}).length === 0,
      JSON.stringify({ before: b22before, fail: b22fail }));

    // 恢复真实 Memory.appendBatch，不改输入框内容直接再次提交：验证保留文本可重提、写入成功后正常演绎、不重复写玩家消息
    const b22ready = JSON.parse(await evalJs(`(function(){
      Game.Memory.appendBatch = window.__d1OrigAppend;
      window.__d1AfterFailLog = JSON.stringify(Game.State.get().log);
      var preClickValue = document.getElementById('say-input').value;
      document.getElementById('btn-say').click();
      return JSON.stringify({ preClickInputValue: preClickValue, calls: window.__d1Calls });
    })()`));
    await waitFor("!!document.querySelector('#dialog .msg.player') && document.querySelector('#dialog .msg.player').textContent.indexOf('不要碰我') >= 0 && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent.indexOf('你坐下之后，旁白继续。') >= 0; })", 6000, "B22 重提后玩家消息与演绎气泡");
    await sleep(300);
    const b22ok = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var input = document.getElementById('say-input'); var before = window.__d1BeforeFail;
      var players = s.log.filter(function(r){ return r.kind === 'say' && r.speaker === 'player'; });
      var reqText = JSON.stringify(window.__d1LastReq || {});
      return JSON.stringify({
        calls: window.__d1Calls, logLen: s.log.length,
        playerCount: players.length, playerText: players[0] && players[0].text,
        playerBatch: players[0] && players[0].batchId, playerMessageId: players[0] && players[0].messageId,
        playerSegments: players[0] && players[0].segments,
        playerBubbleCount: document.querySelectorAll('#dialog .msg.player').length,
        narratorText: Array.prototype.map.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent; }).join(' | '),
        inputValue: input && input.value, inputDisabled: !!(input && input.disabled),
        turn: s.actionState && s.actionState.turn, turnBefore: before.turn,
        hasRejection: !!(s.actionState && s.actionState.playerSignals && s.actionState.playerSignals.colleague && s.actionState.playerSignals.colleague.some(function(g){ return g.type === 'rejection' && g.turn === before.turn + 1; })),
        reqHasPlayerText: reqText.indexOf("不要碰我") >= 0,
        beforeFailLog: window.__d1AfterFailLog
      });
    })()`));
    ok("B22 失败后保留的输入可直接重提：玩家消息进入正式日志并作为模型上下文的一部分；只调用一次演绎、只产生一条玩家消息，输入框清空且动作状态只推进一次",
      b22ready.preClickInputValue === "不要碰我" && b22ready.calls === 1 &&
      b22ok.calls === 2 && b22ok.logLen === b22before.logLen + 3 &&
      b22ok.playerCount === 1 && b22ok.playerText === "不要碰我" && b22ok.playerBubbleCount === 1 &&
      /:player$/.test(String(b22ok.playerBatch)) && /:player:0$/.test(String(b22ok.playerMessageId)) &&
      Array.isArray(b22ok.playerSegments) && b22ok.playerSegments.length === 1 && b22ok.playerSegments[0].content === "不要碰我" &&
      String(b22ok.narratorText).indexOf("开场第一句。") >= 0 && String(b22ok.narratorText).indexOf("你坐下之后，旁白继续。") >= 0 &&
      b22ok.inputValue === "" && b22ok.inputDisabled === false &&
      b22ok.turn === b22ok.turnBefore + 1 && b22ok.hasRejection === true && b22ok.reqHasPlayerText === true && exceptions.length === 0,
      JSON.stringify(b22ok) + " | exceptions=" + exceptions.join(" | "));

    /* ---------- E0-B 启动自动开演与恢复顺序（B23 / B26） ---------- */
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `(function(){
      if (location.search.indexOf("e0=1") < 0) return;
      window.__e0Fetch = { calls: 0, lastBody: "", held: false, urls: [] };
      var origFetch = window.fetch ? window.fetch.bind(window) : null;
      window.fetch = function(input, init){
        var url = typeof input === "string" ? input : ((input && input.url) || "");
        if (url.indexOf("/chat/completions") < 0) return origFetch ? origFetch(input, init) : Promise.reject(new Error("no fetch"));
        window.__e0Fetch.calls += 1;
        window.__e0Fetch.lastBody = init && init.body ? String(init.body) : "";
        window.__e0Fetch.urls.push(url);
        var hold = localStorage.getItem("__e0_hold") === "1";
        function respond(){
          var reply = localStorage.getItem("__e0_reply") || "";
          var httpErr = parseInt(localStorage.getItem("__e0_http_error") || "0", 10) || 0;
          if (httpErr) {
            var errRaw = JSON.stringify({ error: { message: "B24 模拟模型失败" } });
            return Promise.resolve({
              ok: false, status: httpErr,
              headers: { get: function(){ return "application/json"; } },
              text: function(){ return Promise.resolve(errRaw); },
              json: function(){ return Promise.resolve(JSON.parse(errRaw)); }
            });
          }
          var raw = JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] });
          return Promise.resolve({
            ok: true, status: 200,
            headers: { get: function(){ return "application/json"; } },
            text: function(){ return Promise.resolve(raw); },
            json: function(){ return Promise.resolve(JSON.parse(raw)); }
          });
        }
        if (hold) {
          window.__e0Fetch.held = true;
          return new Promise(function(resolve){
            window.__e0ReleaseFetch = function(){ window.__e0Fetch.held = false; resolve(respond()); };
          });
        }
        return respond();
      };
      window.__e0Order = [];
      var _game = null;
      function wrapMethod(obj, name, label){
        if (!obj || typeof obj[name] !== "function" || obj[name].__e0Wrapped) return;
        var orig = obj[name];
        var wrapped = function(){ window.__e0Order.push(label); return orig.apply(this, arguments); };
        wrapped.__e0Wrapped = true;
        try { obj[name] = wrapped; } catch (e) {}
      }
      function hookModule(name, mod){
        if (!mod) return;
        if (name === "PerformanceRunner") {
          wrapMethod(mod, "recover", "PerformanceRunner.recover");
          wrapMethod(mod, "run", "PerformanceRunner.run");
          wrapMethod(mod, "ensureInitialTurn", "PerformanceRunner.ensureInitialTurn");
        } else if (name === "StoryDirector") {
          wrapMethod(mod, "recoverSuspension", "StoryDirector.recoverSuspension");
        } else if (name === "Scheduler") {
          wrapMethod(mod, "boot", "Scheduler.boot");
          wrapMethod(mod, "startSlot", "Scheduler.startSlot");
          wrapMethod(mod, "startSceneAtPlace", "Scheduler.startSceneAtPlace");
        } else if (name === "UI") {
          wrapMethod(mod, "init", "UI.init");
          wrapMethod(mod, "ensureInitialStoryPerformance", "UI.ensureInitialStoryPerformance");
        }
      }
      function installGame(g){
        if (!g || g.__e0Hooked) return;
        try { Object.defineProperty(g, "__e0Hooked", { value: true, configurable: true }); } catch (e) {}
        ["PerformanceRunner", "StoryDirector", "Scheduler", "UI"].forEach(function(name){
          var current = g[name];
          try {
            Object.defineProperty(g, name, {
              configurable: true, enumerable: true,
              get: function(){ return current; },
              set: function(v){ current = v; hookModule(name, v); }
            });
          } catch (e) {}
          if (current) hookModule(name, current);
        });
      }
      Object.defineProperty(window, "Game", {
        configurable: true,
        get: function(){ return _game; },
        set: function(v){ _game = v; installGame(v); }
      });
    })();` });

    const e0ReplyObj = (status, text) => JSON.stringify({
      schemaVersion: 1,
      messages: [
        { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: text }] },
        { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸点了点头。" }] }
      ],
      turnStatus: status || "awaiting_player"
    });

    /* ---------- B23 启动自动开演、请求中首帧与刷新幂等 ---------- */
    const b23prep = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
      s.log = [{ seq: 1, day: 2, slot: 2, place: "cafe", kind: "say", speaker: "player", text: "刷新前已有的一句。", witnesses: ["colleague"], at: 1 }];
      s.seq = 1; s.story = { active: null, history: [] };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.activeInteraction = null;
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(perfPackForBrowser)}, { replaceExisting: true });
      var st = Game.StoryEngine.start(s, "browser.perf.demo", { force: true, override: true });
      if (st.ok) {
        var p = s.story.active.performance;
        p.status = "ready"; p.turnCount = 0; p.pending = null; p.pendingInteraction = null;
        p.initialStart = null; p.lastBatchId = null; p.spokenIds = []; p.closing = false; p.lastActionTurn = null; p.auxiliary = null;
      }
      localStorage.setItem("__e0_pre_log", JSON.stringify(s.log));
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({ impOk: imp.ok, impErrors: imp.errors, startOk: st.ok, node: s.story.active && s.story.active.nodeId, status: s.story.active && s.story.active.performance.status, turn: s.story.active && s.story.active.performance.turnCount, initialStart: s.story.active && s.story.active.performance.initialStart, logLen: s.log.length, seq: s.seq, runId: s.story.active && s.story.active.runId, visitSeq: s.story.active && s.story.active.visitSeq });
    })()`));
    ok("B23 准备真实存档：已有聊天记录 + 活动 performance 节点 ready/turnCount=0/initialStart=null",
      b23prep.impOk === true && b23prep.startOk === true && b23prep.node === "perf.main" && b23prep.status === "ready" && b23prep.turn === 0 && b23prep.initialStart === null && b23prep.logLen === 1,
      JSON.stringify(b23prep));

    await evalJs(`(function(){
      localStorage.setItem("__e0_hold", "1");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B23 首次自动开演。"))});
      return true;
    })()`);
    await navigate(url + "?test=0&e0=1");
    await waitFor("!!window.__e0Fetch && window.__e0Fetch.calls === 1 && Game.State.get().story.active && Game.State.get().story.active.performance && Game.State.get().story.active.performance.status === 'requesting'", 9000, "B23 刷新后启动自动开演请求中");
    const b23held = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var input = document.getElementById("say-input"); var btn = document.getElementById("btn-say");
      var dialog = document.getElementById("dialog");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, held: window.__e0Fetch.held,
        status: p.status, pendingStatus: p.pending && p.pending.status,
        marker: p.initialStart, logLen: s.log.length,
        playerLogs: s.log.filter(function(r){ return r.kind === "say" && r.speaker === "player"; }).length,
        oldVisible: !!dialog && dialog.textContent.indexOf("刷新前已有的一句。") >= 0,
        playerBubbles: document.querySelectorAll("#dialog .msg.player").length,
        inputDisabled: !!(input && input.disabled), btnDisabled: !!(btn && btn.disabled)
      });
    })()`));
    ok("B23 启动自动开演请求期间：首帧显示已有聊天记录、输入与发送禁用、不新增玩家消息，initialStart 已随 requesting 持久化",
      b23held.calls === 1 && b23held.held === true && b23held.status === "requesting" && b23held.pendingStatus === "requesting" &&
      !!b23held.marker && b23held.marker.runId === b23prep.runId && b23held.marker.nodeId === "perf.main" && b23held.marker.visitSeq === b23prep.visitSeq &&
      b23held.logLen === b23prep.logLen && b23held.playerLogs === 1 && b23held.oldVisible === true &&
      b23held.playerBubbles === 1 && b23held.inputDisabled === true && b23held.btnDisabled === true,
      JSON.stringify(b23held));

    await evalJs("(function(){ if (window.__e0ReleaseFetch) window.__e0ReleaseFetch(); return true; })()");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var n=document.querySelector('#dialog .msg.narrator'); return !!(p && p.status==='awaiting_player' && p.pending===null && s.log.length===" + (b23prep.logLen + 2) + " && n && n.textContent.indexOf('B23 首次自动开演。')>=0); })()", 9000, "B23 放行后仅生成一批演绎消息");
    await sleep(300);
    const b23done = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance; var input = document.getElementById("say-input");
      var seqs = {}; var mids = {};
      s.log.forEach(function(r){ if (r.seq != null) seqs[r.seq] = (seqs[r.seq] || 0) + 1; if (r.messageId) mids[r.messageId] = (mids[r.messageId] || 0) + 1; });
      return JSON.stringify({
        calls: window.__e0Fetch.calls, logLen: s.log.length, playerLogs: s.log.filter(function(r){ return r.kind === "say" && r.speaker === "player"; }).length,
        marker: p.initialStart, status: p.status, pending: p.pending,
        seqUnique: Object.keys(seqs).length === s.log.length && Object.keys(seqs).every(function(k){ return seqs[k] === 1; }),
        midUnique: Object.keys(mids).every(function(k){ return mids[k] === 1; }),
        domPlayers: document.querySelectorAll("#dialog .msg.player").length,
        narratorOk: Array.prototype.some.call(document.querySelectorAll("#dialog .msg.narrator"), function(el){ return el.textContent.indexOf("B23 首次自动开演。") >= 0; }),
        inputDisabled: !!(input && input.disabled), inputValue: input && input.value,
        logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.kind || "") + ":" + String(r.speaker || ""); }).join("|"),
        logText: JSON.stringify(s.log)
      });
    })()`));
    ok("B23 放行后只生成一批演绎消息并落账：batchId/initialStart 正确，seq 与 messageId 不重复，玩家消息仍只有一条",
      b23done.calls === 1 && b23done.logLen === b23prep.logLen + 2 && b23done.playerLogs === 1 && b23done.status === "awaiting_player" && b23done.pending === null &&
      !!b23done.marker && b23done.marker.runId === b23prep.runId && b23done.marker.nodeId === "perf.main" &&
      b23done.seqUnique === true && b23done.midUnique === true && b23done.domPlayers === 1 && b23done.narratorOk === true &&
      b23done.inputDisabled === false && b23done.inputValue === "",
      JSON.stringify(b23done));

    // 刷新到 awaiting_player：不重复调用模型、不重复写日志
    await evalJs(`(function(){ localStorage.setItem("__e0_hold", "0"); return true; })()`);
    await navigate(url + "?test=0&e0=1");
    await waitFor("!!window.__e0Order && window.__e0Order.indexOf('PerformanceRunner.ensureInitialTurn') >= 0", 7000, "B23 awaiting_player 刷新启动完成");
    await sleep(350);
    const b23reload1 = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      return JSON.stringify({
        calls: window.__e0Fetch.calls, logLen: s.log.length,
        logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.kind || "") + ":" + String(r.speaker || ""); }).join("|"),
        status: p.status, marker: p.initialStart,
        domPlayers: document.querySelectorAll("#dialog .msg.player").length,
        narratorCount: Array.prototype.filter.call(document.querySelectorAll("#dialog .msg.narrator"), function(el){ return el.textContent.indexOf("B23 首次自动开演。") >= 0; }).length
      });
    })()`));
    ok("B23 刷新到 awaiting_player 不重复调用模型、不重复写日志或气泡",
      b23reload1.calls === 0 && b23reload1.logLen === b23done.logLen && b23reload1.logSig === b23done.logSig &&
      b23reload1.status === "awaiting_player" && JSON.stringify(b23reload1.marker) === JSON.stringify(b23done.marker) &&
      b23reload1.domPlayers === 1 && b23reload1.narratorCount === 1,
      JSON.stringify(b23reload1));

    // 新 performance 访问实例（ready + turnCount=0 + initialStart=null）刷新后自动开演一次；再次刷新不重复
    const b23fresh = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      var st = Game.StoryEngine.start(s, "browser.perf.demo", { force: true, override: true });
      var p = s.story.active.performance;
      localStorage.setItem("__e0_hold", "0");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B23 第二次自动开演。"))});
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({ ok: st.ok, status: p.status, turn: p.turnCount, init: p.initialStart, logLen: s.log.length, runId: s.story.active.runId, visitSeq: s.story.active.visitSeq });
    })()`));
    ok("B23 新 performance 节点准备：ready / turnCount=0 / initialStart=null",
      b23fresh.ok === true && b23fresh.status === "ready" && b23fresh.turn === 0 && b23fresh.init === null, JSON.stringify(b23fresh));
    await navigate(url + "?test=0&e0=1");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var n=document.querySelector('#dialog .msg.narrator'); return !!(window.__e0Fetch && window.__e0Fetch.calls===1 && p && p.status==='awaiting_player' && p.pending===null && s.log.length===" + (b23fresh.logLen + 2) + " && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){return el.textContent.indexOf('B23 第二次自动开演。')>=0;})); })()", 9000, "B23 新节点刷新自动开演一次");
    await sleep(300);
    const b23freshDone = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      return JSON.stringify({ calls: window.__e0Fetch.calls, logLen: s.log.length, status: p.status, marker: p.initialStart, runId: s.story.active.runId, visitSeq: s.story.active.visitSeq,
        logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.kind || "") + ":" + String(r.speaker || ""); }).join("|"),
        logText: JSON.stringify(s.log) });
    })()`));
    ok("B23 新 performance 节点刷新后自动开演且只调用一次模型，initialStart 绑定新访问实例",
      b23freshDone.calls === 1 && b23freshDone.logLen === b23fresh.logLen + 2 && b23freshDone.status === "awaiting_player" &&
      !!b23freshDone.marker && b23freshDone.marker.runId === b23fresh.runId && b23freshDone.marker.nodeId === "perf.main" && b23freshDone.marker.visitSeq === b23fresh.visitSeq,
      JSON.stringify(b23freshDone));
    await navigate(url + "?test=0&e0=1");
    await waitFor("!!window.__e0Order && window.__e0Order.indexOf('PerformanceRunner.ensureInitialTurn') >= 0", 7000, "B23 第二次刷新启动完成");
    await sleep(350);
    const b23freshReload = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      return JSON.stringify({ calls: window.__e0Fetch.calls, logLen: s.log.length,
        logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.kind || "") + ":" + String(r.speaker || ""); }).join("|"),
        status: p.status, marker: p.initialStart });
    })()`));
    ok("B23 再次刷新不重复自动开演：模型零调用、日志与 initialStart 不变",
      b23freshReload.calls === 0 && b23freshReload.logLen === b23freshDone.logLen && b23freshReload.logSig === b23freshDone.logSig &&
      b23freshReload.status === "awaiting_player" && JSON.stringify(b23freshReload.marker) === JSON.stringify(b23freshDone.marker),
      JSON.stringify(b23freshReload));

    /* ---------- B26 启动恢复顺序与固定事件 suspension ---------- */
    const b26Pack = JSON.parse(JSON.stringify(perfPackForBrowser));
    b26Pack.packId = "browser.e0.b26";
    b26Pack.packName = "E0 B26 测试";
    b26Pack.entryNodeId = "intro";
    b26Pack.nodes.forEach(function(n){ if (n && n.type === "performance") { n.actionPolicy = { allow: false }; n.interactions = []; } });
    b26Pack.nodes.unshift({ id: "intro", type: "text", title: "序章", body: "B26 序章卡片。", confirmLabel: "继续", nextNodeId: "perf.main" });

    const b26bSetup = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
      s.story = { active: null, history: [] };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.activeInteraction = null;
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(b26Pack)}, { replaceExisting: true });
      var evId = GameData.events[0] && GameData.events[0].id;
      s.active = [{ eventId: evId, turns: 1, said: "固定事件进行中。", startSeq: 0 }];
      s.queue = [];
      s.queueTrace = { day: 2, slot: 2, place: "cafe", trace: [], stop: null };
      s.scene = { turns: 1, said: "固定事件场景", startSeq: 0 };
      s.actionUsed = false; s.lastSettle = { day: 2, slotIndex: 2 };
      var st = Game.StoryEngine.start(s, "browser.e0.b26", { force: true, override: true });
      var run = Game.StoryEngine.getActive(s);
      var cont = Game.StoryEngine.continueNode(s, { runId: run.runId, nodeId: run.nodeId, visitSeq: run.visitSeq });
      var cardCount = s.log.filter(function(r){ return r.kind === "card" || r.messageType === "story-card"; }).length;
      localStorage.setItem("__e0_hold", "1");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B26 自动开演。"))});
      localStorage.setItem("__e0_caseB_cardCount", String(cardCount));
      localStorage.setItem("__e0_caseB_logLen", String(s.log.length));
      localStorage.setItem("__e0_caseB_oldMsgId", (s.log[0] && s.log[0].messageId) || "");
      localStorage.setItem("__e0_caseB_sus", JSON.stringify(s.story.suspension));
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({
        impOk: imp.ok, impErrors: imp.errors, startOk: st.ok, startCard: st.card && st.card.cardType, contOk: cont.ok, contCode: cont.code,
        node: s.story.active && s.story.active.nodeId, runStatus: s.story.active && s.story.active.status,
        perfStatus: s.story.active && s.story.active.performance && s.story.active.performance.status,
        perfTurn: s.story.active && s.story.active.performance && s.story.active.performance.turnCount,
        perfInit: s.story.active && s.story.active.performance && s.story.active.performance.initialStart,
        hasSus: !!(s.story && s.story.suspension), susOwner: s.story && s.story.suspension && s.story.suspension.ownerRunId,
        runId: s.story.active && s.story.active.runId, visitSeq: s.story.active && s.story.active.visitSeq,
        logLen: s.log.length, cardCount: cardCount, oldMsgId: s.log[0] && s.log[0].messageId,
        logKinds: s.log.map(function(r){ return r.kind; })
      });
    })()`));
    ok("B26 存档B 准备：旧序章卡片 + 活动 performance + 所属固定事件 suspension",
      b26bSetup.impOk === true && b26bSetup.startOk === true && b26bSetup.startCard === "text" && b26bSetup.contOk === true &&
      b26bSetup.node === "perf.main" && b26bSetup.runStatus === "running" && b26bSetup.perfStatus === "ready" && b26bSetup.perfTurn === 0 && b26bSetup.perfInit === null &&
      b26bSetup.hasSus === true && b26bSetup.susOwner === b26bSetup.runId && b26bSetup.cardCount === 1 && b26bSetup.logLen === 1,
      JSON.stringify(b26bSetup));

    await navigate(url + "?test=0&e0=1");
    await waitFor("!!window.__e0Fetch && window.__e0Fetch.calls === 1 && Game.State.get().story.active && Game.State.get().story.active.performance && Game.State.get().story.active.performance.status === 'requesting'", 9000, "B26 存档B 启动自动开演请求中");
    const b26bHeld = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var cardLogs = s.log.filter(function(r){ return r.kind === "card" || r.messageType === "story-card"; }).length;
      var oldId = localStorage.getItem("__e0_caseB_oldMsgId");
      var oldIdLogs = s.log.filter(function(r){ return oldId && r.messageId === oldId; }).length;
      return JSON.stringify({
        calls: window.__e0Fetch.calls, held: window.__e0Fetch.held,
        order: (window.__e0Order || []).slice(),
        status: p.status, suspension: s.story.suspension,
        cardLogs: cardLogs, expectedCardLogs: Number(localStorage.getItem("__e0_caseB_cardCount")),
        oldIdLogs: oldIdLogs,
        domCards: document.querySelectorAll("#dialog .msg.card").length,
        inputDisabled: !!(document.getElementById("say-input") && document.getElementById("say-input").disabled)
      });
    })()`));
    const b26bIdx = (label) => b26bHeld.order.indexOf(label);
    ok("B26 存档B 启动调用顺序：recover → recoverSuspension → boot → UI.init → ensureInitialTurn，且自动开演前没有固定事件调度",
      b26bIdx("PerformanceRunner.recover") >= 0 &&
      b26bIdx("StoryDirector.recoverSuspension") > b26bIdx("PerformanceRunner.recover") &&
      b26bIdx("Scheduler.boot") > b26bIdx("StoryDirector.recoverSuspension") &&
      b26bIdx("UI.init") > b26bIdx("Scheduler.boot") &&
      b26bIdx("PerformanceRunner.ensureInitialTurn") > b26bIdx("UI.init") &&
      b26bIdx("Scheduler.startSlot") < 0 && b26bIdx("Scheduler.startSceneAtPlace") < 0,
      JSON.stringify(b26bHeld.order));
    ok("B26 存档B 活动剧情运行中：固定事件 suspension 原样保留，旧序章卡片日志与首帧 DOM 均只有一条",
      JSON.stringify(b26bHeld.suspension) === await evalJs("localStorage.getItem('__e0_caseB_sus')") &&
      b26bHeld.cardLogs === 1 && b26bHeld.expectedCardLogs === 1 && b26bHeld.oldIdLogs === 1 && b26bHeld.domCards === 1 &&
      b26bHeld.status === "requesting" && b26bHeld.inputDisabled === true && b26bHeld.calls === 1,
      JSON.stringify(b26bHeld));

    await evalJs("(function(){ if (window.__e0ReleaseFetch) window.__e0ReleaseFetch(); return true; })()");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(p && p.status==='awaiting_player' && p.pending===null && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent.indexOf('B26 自动开演。')>=0; })); })()", 9000, "B26 存档B 自动开演完成");
    await sleep(350);
    const b26bDone = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var cardLogs = s.log.filter(function(r){ return r.kind === "card" || r.messageType === "story-card"; }).length;
      var oldId = localStorage.getItem("__e0_caseB_oldMsgId");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, logLen: s.log.length,
        status: p.status, marker: p.initialStart,
        suspension: s.story.suspension,
        cardLogs: cardLogs, oldIdLogs: s.log.filter(function(r){ return oldId && r.messageId === oldId; }).length,
        domCards: document.querySelectorAll("#dialog .msg.card").length,
        narratorOk: Array.prototype.some.call(document.querySelectorAll("#dialog .msg.narrator"), function(el){ return el.textContent.indexOf("B26 自动开演。") >= 0; })
      });
    })()`));
    ok("B26 存档B 自动开演完成与最终 refreshAll 后：旧卡片日志数量仍为 1，无重复补发；suspension 保持，模型仅调用一次",
      b26bDone.calls === 1 && b26bDone.status === "awaiting_player" && !!b26bDone.marker && b26bDone.marker.nodeId === "perf.main" &&
      b26bDone.cardLogs === 1 && b26bDone.oldIdLogs === 1 && b26bDone.domCards === 1 && b26bDone.narratorOk === true &&
      JSON.stringify(b26bDone.suspension) === await evalJs("localStorage.getItem('__e0_caseB_sus')") &&
      b26bDone.logLen === b26bSetup.logLen + 2,
      JSON.stringify(b26bDone));

    // 存档A：已结束剧情 + 有效固定事件 suspension
    const b26aSetup = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
      s.story = { active: null, history: [] };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.activeInteraction = null;
      var evId = GameData.events[0] && GameData.events[0].id;
      s.active = [{ eventId: evId, turns: 1, said: "固定事件进行中。", startSeq: 0 }];
      s.queue = [{ eventId: evId }];
      s.queueTrace = { day: 2, slot: 2, place: "cafe", trace: [{ id: evId, ok: true }], stop: null };
      s.scene = { turns: 1, said: "固定事件场景", startSeq: 0 };
      s.actionUsed = false; s.lastSettle = { day: 2, slotIndex: 2 };
      var st = Game.StoryEngine.start(s, "browser.e0.b26", { force: true, override: true });
      var run = Game.StoryEngine.getActive(s);
      run.status = "ended"; run.endedAt = Date.now();
      var cardCount = s.log.filter(function(r){ return r.kind === "card" || r.messageType === "story-card"; }).length;
      localStorage.setItem("__e0_hold", "0");
      localStorage.setItem("__e0_caseA_runtime", JSON.stringify(s.story.suspension.runtime));
      localStorage.setItem("__e0_caseA_cardCount", String(cardCount));
      localStorage.setItem("__e0_caseA_logLen", String(s.log.length));
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({
        impOk: true, startOk: st.ok, runStatus: s.story.active.status, node: s.story.active.nodeId,
        hasSus: !!s.story.suspension, cardCount: cardCount, logLen: s.log.length,
        runtime: s.story.suspension.runtime
      });
    })()`));
    ok("B26 存档A 准备：已结束剧情 + 有效固定事件 suspension + 旧卡片日志",
      b26aSetup.startOk === true && b26aSetup.runStatus === "ended" && b26aSetup.hasSus === true && b26aSetup.cardCount === 1,
      JSON.stringify(b26aSetup));

    await navigate(url + "?test=0&e0=1");
    await waitFor("!!window.__e0Order && window.__e0Order.indexOf('PerformanceRunner.ensureInitialTurn') >= 0", 7000, "B26 存档A 启动完成");
    await sleep(450);
    const b26aDone = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var cardLogs = s.log.filter(function(r){ return r.kind === "card" || r.messageType === "story-card"; }).length;
      var runtime = { active: s.active, queue: s.queue, queueTrace: s.queueTrace, scene: s.scene, actionUsed: !!s.actionUsed, lastSettle: s.lastSettle };
      return JSON.stringify({
        calls: window.__e0Fetch.calls, order: (window.__e0Order || []).slice(),
        hasSus: !!(s.story && s.story.suspension),
        runtime: runtime, expectedRuntime: localStorage.getItem("__e0_caseA_runtime"),
        cardLogs: cardLogs, expectedCardLogs: Number(localStorage.getItem("__e0_caseA_cardCount")),
        logLen: s.log.length, expectedLogLen: Number(localStorage.getItem("__e0_caseA_logLen")),
        domCards: document.querySelectorAll("#dialog .msg.card").length,
        runStatus: s.story.active && s.story.active.status
      });
    })()`));
    const b26aIdx = (label) => b26aDone.order.indexOf(label);
    ok("B26 存档A 无活动剧情：先恢复 suspension 再 boot，不启动新的固定事件、不产生剧情模型请求，工作态与 suspension.runtime 一致",
      b26aDone.calls === 0 && b26aDone.hasSus === false &&
      b26aIdx("PerformanceRunner.recover") >= 0 &&
      b26aIdx("StoryDirector.recoverSuspension") > b26aIdx("PerformanceRunner.recover") &&
      b26aIdx("Scheduler.boot") > b26aIdx("StoryDirector.recoverSuspension") &&
      b26aIdx("UI.init") > b26aIdx("Scheduler.boot") &&
      b26aIdx("PerformanceRunner.ensureInitialTurn") > b26aIdx("UI.init") &&
      b26aIdx("Scheduler.startSlot") < 0 && b26aIdx("Scheduler.startSceneAtPlace") < 0 &&
      JSON.stringify(b26aDone.runtime) === b26aDone.expectedRuntime &&
      b26aDone.cardLogs === b26aDone.expectedCardLogs && b26aDone.domCards === b26aDone.expectedCardLogs &&
      b26aDone.logLen === b26aDone.expectedLogLen + 1 && b26aDone.runStatus === "ended" && exceptions.length === 0,
      JSON.stringify({ done: b26aDone, exceptions: exceptions }));

    /* ---------- B24 失败批次提示、重试、取消与草稿保留 ---------- */
    const b24prep = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
      s.log = []; s.seq = 0; s.story = { active: null, history: [] };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.activeInteraction = null;
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(perfPackForBrowser)}, { replaceExisting: true });
      var st = Game.StoryEngine.start(s, "browser.perf.demo", { force: true, override: true });
      if (st.ok) {
        var p = s.story.active.performance;
        p.status = "ready"; p.turnCount = 0; p.pending = null; p.pendingInteraction = null;
        p.initialStart = null; p.lastBatchId = null; p.spokenIds = []; p.closing = false; p.lastActionTurn = null; p.auxiliary = null;
      }
      localStorage.setItem("__e0_hold", "0");
      localStorage.setItem("__e0_http_error", "500");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B24 初次失败不应出现。"))});
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({
        impOk: imp.ok, impErrors: imp.errors, startOk: st.ok,
        node: s.story.active && s.story.active.nodeId,
        status: s.story.active && s.story.active.performance.status,
        turn: s.story.active && s.story.active.performance.turnCount,
        init: s.story.active && s.story.active.performance.initialStart,
        logLen: s.log.length, actionState: JSON.stringify(s.actionState)
      });
    })()`));
    ok("B24 准备真实存档：活动 performance 初始节点 ready / turnCount=0 / initialStart=null，空日志",
      b24prep.impOk === true && b24prep.startOk === true && b24prep.node === "perf.main" && b24prep.status === "ready" &&
      b24prep.turn === 0 && b24prep.init === null && b24prep.logLen === 0,
      JSON.stringify(b24prep));

    await navigate(url + "?test=0&e0=1");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var bar=document.getElementById('perf-fail-bar'); return !!(window.__e0Fetch && window.__e0Fetch.calls===1 && p && p.status==='failed' && p.pending && p.pending.status==='failed' && bar && document.getElementById('perf-fail-text')); })()", 9000, "B24 自动开演失败后显示持久化失败提示条");
    await sleep(200);
    const b24fail = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var bar = document.getElementById("perf-fail-bar");
      var txt = document.getElementById("perf-fail-text");
      var input = document.getElementById("say-input");
      var btnSay = document.getElementById("btn-say");
      var btnRetry = document.getElementById("btn-perf-retry");
      var btnCancel = document.getElementById("btn-perf-cancel");
      return JSON.stringify({
        calls: window.__e0Fetch.calls,
        status: p.status, pendingStatus: p.pending && p.pending.status, pendingAttempt: p.pending && p.pending.attempt,
        batchId: p.pending && p.pending.batchId, error: p.pending && p.pending.error,
        marker: p.initialStart, logLen: s.log.length, actionState: JSON.stringify(s.actionState),
        barExists: !!bar, barText: bar ? bar.textContent : "", failText: txt ? txt.textContent : "",
        inputDisabled: !!(input && input.disabled), placeholder: input ? input.placeholder : "",
        sayDisabled: !!(btnSay && btnSay.disabled),
        retryDisabled: !!(btnRetry && btnRetry.disabled), cancelDisabled: !!(btnCancel && btnCancel.disabled),
        retryTitle: btnRetry ? btnRetry.title : "", cancelTitle: btnCancel ? btnCancel.title : ""
      });
    })()`));
    ok("B24 模型失败后显示持久化失败条：错误来自 pending.error，输入可编辑且提示重试/取消，取消语义明确",
      b24fail.calls === 1 && b24fail.status === "failed" && b24fail.pendingStatus === "failed" &&
      b24fail.pendingAttempt === 1 && typeof b24fail.batchId === "string" && !!b24fail.batchId &&
      !!b24fail.error && b24fail.error.code === "MODEL_HTTP_ERROR" && String(b24fail.error.message).indexOf("B24 模拟模型失败") >= 0 &&
      b24fail.marker && b24fail.marker.batchId === b24fail.batchId && b24fail.logLen === 0 &&
      b24fail.barExists === true && b24fail.failText.indexOf(String(b24fail.error.message)) >= 0 &&
      b24fail.barText.indexOf("取消本轮只放弃这次失败的模型演绎批次，不会删除已经写入聊天记录的玩家消息，也不会撤销已提交的剧情进度、动作状态和历史记录。") >= 0 &&
      b24fail.cancelTitle.indexOf("不会删除已经写入聊天记录的玩家消息") >= 0 &&
      b24fail.retryTitle.indexOf("沿用原批次") >= 0 &&
      b24fail.inputDisabled === false && b24fail.sayDisabled === false &&
      b24fail.placeholder.indexOf("重试演绎") >= 0 && b24fail.placeholder.indexOf("取消本轮") >= 0 &&
      b24fail.retryDisabled === false && b24fail.cancelDisabled === false,
      JSON.stringify(b24fail));

    // 输入新文本点击发送：不触发旧批次重试，文本不丢失，pending/日志不变
    await evalJs(`(function(){
      var input = document.getElementById("say-input");
      input.value = "B24 新草稿";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await sleep(450);
    const b24blocked = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance; var input = document.getElementById("say-input");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, inputValue: input ? input.value : "",
        pendingStatus: p.pending && p.pending.status, batchId: p.pending && p.pending.batchId,
        attempt: p.pending && p.pending.attempt, error: p.pending && p.pending.error,
        logLen: s.log.length, actionState: JSON.stringify(s.actionState), status: p.status
      });
    })()`));
    ok("B24 失败时输入新文本点击发送：不自动重试旧批次、不丢草稿、不改日志/pending/actionState",
      b24blocked.calls === 1 && b24blocked.inputValue === "B24 新草稿" &&
      b24blocked.pendingStatus === "failed" && b24blocked.batchId === b24fail.batchId && b24blocked.attempt === 1 &&
      JSON.stringify(b24blocked.error) === JSON.stringify(b24fail.error) &&
      b24blocked.logLen === 0 && b24blocked.actionState === b24fail.actionState && b24blocked.status === "failed",
      JSON.stringify(b24blocked));

    // 点击重试演绎：沿用原 batchId、attempt 增加、不重写玩家消息、草稿保留；再次失败仍显示失败条
    await evalJs(`(function(){ var b = document.getElementById("btn-perf-retry"); if (b) b.click(); return !!b; })()`);
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var b=document.getElementById('btn-perf-retry'); return !!(window.__e0Fetch && window.__e0Fetch.calls===2 && p && p.pending && p.pending.status==='failed' && p.pending.attempt===2 && b && !b.disabled); })()", 9000, "B24 点击重试后再次失败并恢复失败条");
    await sleep(200);
    const b24retry = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var input = document.getElementById("say-input"); var bar = document.getElementById("perf-fail-bar");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, inputValue: input ? input.value : "",
        pendingStatus: p.pending && p.pending.status, batchId: p.pending && p.pending.batchId,
        attempt: p.pending && p.pending.attempt, error: p.pending && p.pending.error,
        logLen: s.log.length, barExists: !!bar, marker: p.initialStart,
        actionState: JSON.stringify(s.actionState)
      });
    })()`));
    ok("B24 点击重试演绎：沿用原 batchId、attempt=2、不重复写玩家消息、草稿保留，再次失败仍显示失败条",
      b24retry.calls === 2 && b24retry.inputValue === "B24 新草稿" &&
      b24retry.pendingStatus === "failed" && b24retry.batchId === b24fail.batchId && b24retry.attempt === 2 &&
      !!b24retry.error && b24retry.error.code === "MODEL_HTTP_ERROR" &&
      b24retry.logLen === 0 && b24retry.barExists === true &&
      b24retry.marker && b24retry.marker.batchId === b24fail.batchId &&
      b24retry.actionState === b24fail.actionState,
      JSON.stringify(b24retry));

    // 点击取消本轮（注入保存失败）：内存取消生效，但提示刷新后可能恢复原失败批次，草稿/已提交状态保留、不重调模型、存档错误横幅可见
    await evalJs(`(function(){
      window.__e01OrigWrite = Game.Store.write;
      Game.Store.write = function(){ return Promise.reject(new Error("B24.1 模拟取消写入失败")); };
      var b = document.getElementById("btn-perf-cancel"); if (b) b.click(); return !!b;
    })()`);
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var t=document.getElementById('toast'); var se=document.getElementById('save-error'); return !!(p && p.pending===null && !document.getElementById('perf-fail-bar') && t && t.textContent.indexOf('刷新后可能恢复原失败批次')>=0 && se && !se.classList.contains('hidden')); })()", 9000, "B24 点击取消后内存取消且显示保存失败警告与会话错误横幅");
    await sleep(250);
    const b24cancel = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance; var input = document.getElementById("say-input");
      var t = document.getElementById("toast"); var se = document.getElementById("save-error"); var st = document.getElementById("save-error-text");
      return JSON.stringify({
        pending: p.pending, status: p.status, inputValue: input ? input.value : "",
        inputDisabled: !!(input && input.disabled), logLen: s.log.length,
        actionState: JSON.stringify(s.actionState), marker: p.initialStart,
        barExists: !!document.getElementById("perf-fail-bar"),
        calls: window.__e0Fetch.calls, toast: t ? t.textContent : "",
        saveErrorVisible: !!(se && !se.classList.contains("hidden")), saveErrorText: st ? st.textContent : "",
        runStatus: s.story.active.status
      });
    })()`));
    ok("B24 取消失败批次但保存失败：提示刷新后可能恢复原失败批次、草稿保留、不重调模型、存档错误横幅可见，内存取消生效且状态/日志/initialStart 保留",
      b24cancel.pending === null && b24cancel.status === "ready" &&
      b24cancel.inputValue === "B24 新草稿" && b24cancel.inputDisabled === false &&
      b24cancel.logLen === 0 && b24cancel.actionState === b24fail.actionState &&
      b24cancel.marker && b24cancel.marker.batchId === b24fail.batchId && b24cancel.barExists === false &&
      b24cancel.calls === 2 && b24cancel.toast.indexOf("当前页面已取消这次失败批次，但存档写入失败。刷新后可能恢复原失败批次，请先检查存档保存状态。") >= 0 &&
      b24cancel.saveErrorVisible === true && b24cancel.saveErrorText.indexOf("B24.1 模拟取消写入失败") >= 0 &&
      b24cancel.runStatus === "running",
      JSON.stringify(b24cancel));

    // 恢复存档写入并点击现有保存重试：失败横幅收起，后续可继续正常发送
    await evalJs(`(function(){ Game.Store.write = window.__e01OrigWrite; var r = document.getElementById("save-error-retry"); if (r) r.click(); return true; })()`);
    await waitFor("document.getElementById('save-error').classList.contains('hidden')", 5000, "B24 取消保存失败后重试保存成功");
    await sleep(200);
    const b24saveRetry = JSON.parse(await evalJs(`(function(){ var se = document.getElementById('save-error'); return JSON.stringify({ hidden: !!(se && se.classList.contains('hidden')), saveError: Game.State.saveError() }); })()`));
    ok("B24 取消保存失败后：现有存档错误横幅可重试保存并清除",
      b24saveRetry.hidden === true && b24saveRetry.saveError === "",
      JSON.stringify(b24saveRetry));

    // 用草稿重新发送：生成新 batchId、玩家消息只新增一条、演绎成功
    await evalJs(`(function(){
      localStorage.setItem("__e0_http_error", "0");
      localStorage.setItem("__e0_hold", "0");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B24 新输入成功。"))});
      var input = document.getElementById("say-input");
      input.value = "B24 新草稿";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(window.__e0Fetch && window.__e0Fetch.calls===3 && p && p.status==='awaiting_player' && p.pending===null && s.log.length===3 && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent.indexOf('B24 新输入成功。')>=0; })); })()", 9000, "B24 取消后用草稿重新发送成功");
    await sleep(300);
    const b24resend = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance; var input = document.getElementById("say-input");
      var players = s.log.filter(function(r){ return r.kind === "say" && (r.speaker === "player" || r.speakerId === "player"); });
      var modelRecs = s.log.filter(function(r){ return !(r.kind === "say" && (r.speaker === "player" || r.speakerId === "player")); });
      return JSON.stringify({
        calls: window.__e0Fetch.calls, status: p.status, pending: p.pending, logLen: s.log.length,
        playerCount: players.length, playerText: players[0] && players[0].text,
        playerBatch: players[0] && players[0].batchId,
        lastBatchId: p.lastBatchId, modelBatches: modelRecs.map(function(r){ return r.batchId; }),
        marker: p.initialStart, inputValue: input ? input.value : "",
        actionTurn: s.actionState && s.actionState.turn
      });
    })()`));
    const b24newBid = b24resend.lastBatchId;
    ok("B24 取消后用草稿重新发送：生成新 batchId、玩家消息只新增一条并保留草稿文本、演绎成功且 initialStart 不变",
      b24resend.calls === 3 && b24resend.status === "awaiting_player" && b24resend.pending === null &&
      b24resend.logLen === 3 && b24resend.playerCount === 1 && b24resend.playerText === "B24 新草稿" &&
      !!b24newBid && b24newBid !== b24fail.batchId && b24resend.playerBatch === b24newBid + ":player" &&
      b24resend.modelBatches.length === 2 && b24resend.modelBatches.every(function(x){ return x === b24newBid; }) &&
      b24resend.marker && b24resend.marker.batchId === b24fail.batchId &&
      b24resend.inputValue === "" && b24resend.actionTurn === 1,
      JSON.stringify(b24resend));

    // 再制造一次失败，刷新后失败条仍在、不自动重试模型请求、日志不变
    await evalJs(`(function(){
      localStorage.setItem("__e0_http_error", "500");
      var input = document.getElementById("say-input");
      input.value = "B24 刷新前失败输入";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(window.__e0Fetch && window.__e0Fetch.calls===4 && p && p.status==='failed' && p.pending && p.pending.status==='failed' && p.pending.batchId !== " + JSON.stringify(b24newBid) + " && document.getElementById('perf-fail-bar')); })()", 9000, "B24 刷新前第二回合失败并显示失败条");
    await sleep(250);
    const b24secondFail = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      return JSON.stringify({
        calls: window.__e0Fetch.calls, batchId: p.pending && p.pending.batchId,
        attempt: p.pending && p.pending.attempt, error: p.pending && p.pending.error,
        logLen: s.log.length, logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.batchId || "") + ":" + String(r.kind || ""); }).join("|"),
        marker: p.initialStart
      });
    })()`));
    ok("B24 第二回合失败：新 batchId、写入一条玩家消息后模型失败不再写演绎日志",
      b24secondFail.calls === 4 && typeof b24secondFail.batchId === "string" && b24secondFail.batchId !== b24newBid &&
      b24secondFail.attempt === 1 && b24secondFail.error && b24secondFail.error.code === "MODEL_HTTP_ERROR" &&
      b24secondFail.logLen === 4 && b24secondFail.marker && b24secondFail.marker.batchId === b24fail.batchId,
      JSON.stringify(b24secondFail));

    await evalJs(`(function(){ localStorage.setItem("__e0_http_error", "0"); localStorage.setItem("__e0_hold", "0"); return true; })()`);
    await navigate(url + "?test=0&e0=1");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; var bar=document.getElementById('perf-fail-bar'); return !!(window.__e0Fetch && window.__e0Fetch.calls===0 && p && p.pending && p.pending.status==='failed' && bar && document.getElementById('perf-fail-text')); })()", 9000, "B24 刷新后保留失败条且不自动重试模型");
    await sleep(350);
    const b24reload = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var input = document.getElementById("say-input"); var bar = document.getElementById("perf-fail-bar");
      var txt = document.getElementById("perf-fail-text");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, pendingStatus: p.pending && p.pending.status,
        batchId: p.pending && p.pending.batchId, error: p.pending && p.pending.error,
        barExists: !!bar, failText: txt ? txt.textContent : "",
        logLen: s.log.length,
        logSig: s.log.map(function(r){ return String(r.seq || "") + ":" + String(r.messageId || "") + ":" + String(r.batchId || "") + ":" + String(r.kind || ""); }).join("|"),
        inputDisabled: !!(input && input.disabled), inputValue: input ? input.value : "",
        placeholder: input ? input.placeholder : "", marker: p.initialStart,
        playerCount: s.log.filter(function(r){ return r.kind === "say" && (r.speaker === "player" || r.speakerId === "player"); }).length
      });
    })()`));
    ok("B24 刷新后：失败条仍来自持久化 pending.error，模型零调用、不自动重试、日志/marker 不变",
      b24reload.calls === 0 && b24reload.pendingStatus === "failed" &&
      b24reload.batchId === b24secondFail.batchId &&
      JSON.stringify(b24reload.error) === JSON.stringify(b24secondFail.error) &&
      b24reload.barExists === true && b24reload.failText.indexOf(String(b24secondFail.error.message)) >= 0 &&
      b24reload.logLen === b24secondFail.logLen && b24reload.logSig === b24secondFail.logSig &&
      b24reload.inputDisabled === false && b24reload.inputValue === "" &&
      b24reload.placeholder.indexOf("重试演绎") >= 0 && b24reload.placeholder.indexOf("取消本轮") >= 0 &&
      b24reload.marker && b24reload.marker.batchId === b24fail.batchId && b24reload.playerCount === 2 &&
      exceptions.length === 0,
      JSON.stringify({ done: b24reload, exceptions: exceptions }));

    /* ---------- B25 连续 performance 自动衔接、剧情期间地图/结束按钮锁定与结束后恢复 ---------- */
    const b25BaseNode = JSON.parse(JSON.stringify(perfPackForBrowser.nodes.find(function(n){ return n.id === "perf.main"; })));
    b25BaseNode.interactions = [];
    b25BaseNode.actionPolicy = { allow: false };
    b25BaseNode.completion = { mode: "model_signal", minTurns: 1, maxTurns: 2, requiredSpeakers: ["colleague"], onMaxTurns: "wait", critical: false };
    b25BaseNode.id = "b25.a"; b25BaseNode.nextNodeId = "b25.b";
    const b25BNode = JSON.parse(JSON.stringify(b25BaseNode));
    b25BNode.id = "b25.b"; b25BNode.nextNodeId = "b25.end";
    const b25Pack = {
      schemaVersion: 1, packType: "story", packId: "browser.e0.b25", packName: "E0 B25 测试", packVersion: "1.0.0",
      variables: {}, entryNodeId: "b25.a",
      nodes: [b25BaseNode, b25BNode, { id: "b25.end", type: "end", title: "结束", body: "B25 剧情结束。" }]
    };
    const b25prep = JSON.parse(await evalJs(`(async function(){
      var s = Game.State.get();
      s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
      s.log = []; s.seq = 0; s.story = { active: null, history: [] };
      s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
      s.activeInteraction = null; s.active = []; s.queue = []; s.queueTrace = null; s.scene = null;
      s.actionUsed = false; s.lastSettle = null;
      s.settings = { mock: false, endpoint: "http://fake.local/v1", model: "fake-model", apiKey: "sk-test", maxTokens: 600, stream: false };
      var imp = await Game.StoryEngine.importPack(${JSON.stringify(b25Pack)}, { replaceExisting: true });
      var st = Game.StoryEngine.start(s, "browser.e0.b25", { force: true, override: true });
      if (st.ok) {
        var p = s.story.active.performance;
        p.status = "ready"; p.turnCount = 0; p.pending = null; p.pendingInteraction = null;
        p.initialStart = null; p.lastBatchId = null; p.spokenIds = []; p.closing = false; p.lastActionTurn = null; p.auxiliary = null;
      }
      localStorage.setItem("__e0_hold", "1");
      localStorage.setItem("__e0_http_error", "0");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("completed", "B25 A 完成。"))});
      await Game.State.save(); await Game.State.flush();
      return JSON.stringify({
        impOk: imp.ok, impErrors: imp.errors, startOk: st.ok,
        node: s.story.active && s.story.active.nodeId,
        status: s.story.active && s.story.active.performance.status,
        turn: s.story.active && s.story.active.performance.turnCount,
        init: s.story.active && s.story.active.performance.initialStart,
        place: s.place, day: s.day, slot: s.slotIndex, actionUsed: !!s.actionUsed,
        logLen: s.log.length, storyActive: !!(Game.StoryEngine.getActive(s) && Game.StoryEngine.getActive(s).status === "running")
      });
    })()`));
    ok("B25 准备真实存档：A performance 初始节点 ready/turnCount=0/initialStart=null，固定场景为空",
      b25prep.impOk === true && b25prep.startOk === true && b25prep.node === "b25.a" && b25prep.status === "ready" &&
      b25prep.turn === 0 && b25prep.init === null && b25prep.logLen === 0 && b25prep.place === "cafe" &&
      b25prep.actionUsed === false && b25prep.storyActive === true,
      JSON.stringify(b25prep));

    await navigate(url + "?test=0&e0=1");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(window.__e0Fetch && window.__e0Fetch.calls===1 && window.__e0Fetch.held===true && s.story.active.nodeId==='b25.a' && p && p.status==='requesting' && document.getElementById('btn-end') && document.getElementById('btn-end').disabled && document.getElementById('map-note')); })()", 9000, "B25 A 自动开演请求中");
    const b25aHeld = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var spots = Array.prototype.map.call(document.querySelectorAll(".hotspot"), function(g){
        return { go: g.getAttribute("data-go"), disabled: g.classList.contains("disabled"), title: (g.querySelector("title") && g.querySelector("title").textContent) || "" };
      });
      var btn = document.getElementById("btn-end");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, held: window.__e0Fetch.held, node: s.story.active.nodeId,
        perfStatus: p.status, pendingStatus: p.pending && p.pending.status,
        mapNote: document.getElementById("map-note").textContent,
        spots: spots, btnDisabled: !!(btn && btn.disabled), btnTitle: btn ? btn.title : "",
        sceneInfo: document.getElementById("scene-info").textContent
      });
    })()`));
    ok("B25 A 请求期间即锁定地图与结束本场：非当前地点禁用并提示专属剧情，UI 无矛盾文案",
      b25aHeld.calls === 1 && b25aHeld.held === true && b25aHeld.node === "b25.a" && b25aHeld.perfStatus === "requesting" &&
      b25aHeld.pendingStatus === "requesting" && b25aHeld.mapNote === "专属剧情进行中，不能切换地点" &&
      b25aHeld.spots.filter(function(x){ return x.go !== "cafe"; }).length > 0 &&
      b25aHeld.spots.every(function(x){ return x.disabled === true && (x.go === "cafe" ? x.title === "你就在这里" : x.title === "专属剧情进行中，不能切换地点"); }) &&
      b25aHeld.btnDisabled === true && b25aHeld.btnTitle.indexOf("专属剧情进行中") >= 0 &&
      b25aHeld.sceneInfo.indexOf("可以点地图换个地方") < 0 && b25aHeld.sceneInfo.indexOf("点地图去别处") < 0 && b25aHeld.sceneInfo.indexOf("点「结束本场」把") < 0,
      JSON.stringify(b25aHeld));

    // 放行 A → A completed 自动进入 B 并自动开演（B 的请求保持挂起）
    await evalJs("(function(){ if (window.__e0ReleaseFetch) window.__e0ReleaseFetch(); return true; })()");
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(window.__e0Fetch && window.__e0Fetch.calls===2 && window.__e0Fetch.held===true && s.story.active.nodeId==='b25.b' && p && p.status==='requesting' && p.pending && p.pending.status==='requesting' && p.initialStart && p.initialStart.nodeId==='b25.b'); })()", 9000, "B25 A 完成后自动衔接并开演 B");
    const b25bHeld = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      return JSON.stringify({
        calls: window.__e0Fetch.calls, held: window.__e0Fetch.held, node: s.story.active.nodeId,
        runId: s.story.active.runId, visitSeq: s.story.active.visitSeq,
        perfStatus: p.status, pendingStatus: p.pending && p.pending.status,
        marker: p.initialStart, logLen: s.log.length, callsLog: (s.calls || []).length
      });
    })()`));
    ok("B25 A 完成后自动衔接 B：第二次模型调用启动 B 且 B 的 initialStart 绑定 B 的访问实例",
      b25bHeld.calls === 2 && b25bHeld.held === true && b25bHeld.node === "b25.b" &&
      b25bHeld.perfStatus === "requesting" && b25bHeld.pendingStatus === "requesting" &&
      !!b25bHeld.marker && b25bHeld.marker.runId === b25bHeld.runId && b25bHeld.marker.nodeId === "b25.b" &&
      b25bHeld.marker.visitSeq === b25bHeld.visitSeq && String(b25bHeld.marker.batchId).indexOf(":b25.b:") >= 0 &&
      b25bHeld.logLen === 2,
      JSON.stringify(b25bHeld));

    await evalJs(`(function(){
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("awaiting_player", "B25 B 开场。"))});
      if (window.__e0ReleaseFetch) window.__e0ReleaseFetch();
      return true;
    })()`);
    await waitFor("(function(){ var s=Game.State.get(); var p=s.story.active&&s.story.active.performance; return !!(window.__e0Fetch && window.__e0Fetch.calls===2 && p && p.status==='awaiting_player' && p.pending===null && s.story.active.nodeId==='b25.b' && s.log.length===4 && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent.indexOf('B25 B 开场。')>=0; })); })()", 9000, "B25 B 自动开演完成");
    await sleep(500);
    const b25locked = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance;
      var spots = Array.prototype.map.call(document.querySelectorAll(".hotspot"), function(g){
        return { go: g.getAttribute("data-go"), here: g.classList.contains("here"), disabled: g.classList.contains("disabled"), title: (g.querySelector("title") && g.querySelector("title").textContent) || "" };
      });
      var btn = document.getElementById("btn-end");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, node: s.story.active.nodeId, runStatus: s.story.active.status,
        perfStatus: p.status, pending: p.pending, marker: p.initialStart,
        runId: s.story.active.runId, visitSeq: s.story.active.visitSeq,
        logLen: s.log.length, playerLogs: s.log.filter(function(r){ return r.kind === "say" && (r.speaker === "player" || r.speakerId === "player"); }).length,
        place: s.place, day: s.day, slot: s.slotIndex, actionUsed: !!s.actionUsed,
        mapNote: document.getElementById("map-note").textContent,
        spots: spots, btnDisabled: !!(btn && btn.disabled), btnTitle: btn ? btn.title : "",
        sceneInfo: document.getElementById("scene-info").textContent
      });
    })()`));
    ok("B25 B 自动开演后只调用两次模型、不再发生第三次自动调用；剧情进行中地图与结束按钮正确锁定",
      b25locked.calls === 2 && b25locked.node === "b25.b" && b25locked.runStatus === "running" &&
      b25locked.perfStatus === "awaiting_player" && b25locked.pending === null &&
      !!b25locked.marker && b25locked.marker.nodeId === "b25.b" && b25locked.marker.runId === b25locked.runId && b25locked.marker.visitSeq === b25locked.visitSeq &&
      b25locked.logLen === 4 && b25locked.playerLogs === 0 &&
      b25locked.spots.filter(function(x){ return x.go !== "cafe"; }).length > 0 &&
      b25locked.spots.every(function(x){ return x.disabled === true && (x.go === "cafe" ? x.title === "你就在这里" : x.title === "专属剧情进行中，不能切换地点"); }) &&
      b25locked.mapNote === "专属剧情进行中，不能切换地点" &&
      b25locked.btnDisabled === true && b25locked.btnTitle.indexOf("专属剧情进行中") >= 0 &&
      b25locked.sceneInfo.indexOf("可以点地图换个地方") < 0 && b25locked.sceneInfo.indexOf("点地图去别处") < 0 &&
      b25locked.sceneInfo.indexOf("点「结束本场」把") < 0 && b25locked.sceneInfo.indexOf("聊完点「结束本场」结算") < 0 &&
      b25locked.sceneInfo.indexOf("专属剧情进行中") >= 0,
      JSON.stringify(b25locked));

    // 点击地图不切地点；直接调用底层 Scheduler.travel/endScene 仍被 STORY_ACTIVE 拦截
    const b25guard = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get();
      var before = { place: s.place, day: s.day, slot: s.slotIndex, actionUsed: !!s.actionUsed };
      var target = null;
      Array.prototype.forEach.call(document.querySelectorAll(".hotspot"), function(g){
        if (!target && g.getAttribute("data-go") !== before.place) target = g;
      });
      if (target) target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      var alt = null;
      (GameData.places || []).forEach(function(p){ if (!alt && p.id !== before.place) alt = p.id; });
      var tr = Game.Scheduler.travel(s, alt);
      var er = Game.Scheduler.endScene(s);
      return JSON.stringify({
        clicked: !!target, alt: alt, before: before,
        after: { place: s.place, day: s.day, slot: s.slotIndex, actionUsed: !!s.actionUsed },
        travelRes: tr, endRes: er
      });
    })()`));
    ok("B25 剧情进行中点击地图不换地点，直接调用 Scheduler.travel / endScene 也返回 STORY_ACTIVE 且不改变状态",
      b25guard.clicked === true && b25guard.before.place !== b25guard.alt &&
      b25guard.after.place === b25guard.before.place && b25guard.after.day === b25guard.before.day &&
      b25guard.after.slot === b25guard.before.slot && b25guard.after.actionUsed === b25guard.before.actionUsed &&
      !!b25guard.travelRes && b25guard.travelRes.ok === false && b25guard.travelRes.code === "STORY_ACTIVE" &&
      !!b25guard.endRes && b25guard.endRes.ok === false && b25guard.endRes.code === "STORY_ACTIVE",
      JSON.stringify(b25guard));

    // 通过真实玩家输入完成 B → 进入 end 节点，剧情结束后地图和结束按钮恢复
    await evalJs(`(function(){
      localStorage.setItem("__e0_hold", "0");
      localStorage.setItem("__e0_http_error", "0");
      localStorage.setItem("__e0_reply", ${JSON.stringify(e0ReplyObj("completed", "B25 收束完成。"))});
      var input = document.getElementById("say-input");
      input.value = "把最后的话说完。";
      document.getElementById("btn-say").click();
      return true;
    })()`);
    await waitFor("(function(){ var s=Game.State.get(); var btn=document.getElementById('btn-end'); return !!(window.__e0Fetch && window.__e0Fetch.calls===3 && s.story.active && s.story.active.status==='ended' && s.log.length===8 && btn && !btn.disabled && Array.prototype.some.call(document.querySelectorAll('#dialog .msg.narrator'), function(el){ return el.textContent.indexOf('B25 收束完成。')>=0; })); })()", 9000, "B25 玩家输入完成 B 并结束剧情");
    await sleep(400);
    const b25ended = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var p = s.story.active.performance || null;
      var spots = Array.prototype.map.call(document.querySelectorAll(".hotspot"), function(g){
        return { go: g.getAttribute("data-go"), here: g.classList.contains("here"), disabled: g.classList.contains("disabled"), title: (g.querySelector("title") && g.querySelector("title").textContent) || "" };
      });
      var btn = document.getElementById("btn-end");
      return JSON.stringify({
        calls: window.__e0Fetch.calls, runStatus: s.story.active.status, node: s.story.active.nodeId,
        perfStatus: p ? p.status : "removed", pending: p ? p.pending : null,
        ended: !!(s.story.active.endedAt || (p && p.ended)),
        logLen: s.log.length, place: s.place, day: s.day, slot: s.slotIndex, actionUsed: !!s.actionUsed,
        mapNote: document.getElementById("map-note").textContent,
        spots: spots, btnDisabled: !!(btn && btn.disabled), btnTitle: btn ? btn.title : "",
        sceneInfo: document.getElementById("scene-info").textContent
      });
    })()`));
    ok("B25 剧情结束后：自动调用仍为两次（第三次来自玩家输入），地图恢复可切换、map-note 与结束按钮恢复正常",
      b25ended.calls === 3 && b25ended.runStatus === "ended" && b25ended.node === "b25.end" &&
      b25ended.perfStatus === "removed" && b25ended.pending === null && b25ended.ended === true && b25ended.logLen === 8 &&
      b25ended.mapNote === "点地图上的地点前往（每移动一次算本时段行动）" &&
      b25ended.spots.filter(function(x){ return x.go !== b25ended.place; }).length > 0 &&
      b25ended.spots.every(function(x){ return (x.here ? x.disabled === true && x.title === "你就在这里" : x.disabled === false && x.title.indexOf("前往") === 0); }) &&
      b25ended.btnDisabled === false && b25ended.btnTitle === "" &&
      b25ended.sceneInfo.indexOf("专属剧情进行中") < 0 && b25ended.sceneInfo.indexOf("B25 B 开场。") < 0 &&
      (b25ended.sceneInfo.indexOf("可以点地图换个地方") >= 0 || b25ended.sceneInfo.indexOf("点地图去别处") >= 0),
      JSON.stringify(b25ended));

    const b25travel = JSON.parse(await evalJs(`(function(){
      var s = Game.State.get(); var before = { place: s.place, day: s.day, slot: s.slotIndex };
      var target = null;
      Array.prototype.forEach.call(document.querySelectorAll(".hotspot"), function(g){
        if (!target && g.getAttribute("data-go") !== before.place) target = g;
      });
      var alt = target ? target.getAttribute("data-go") : null;
      if (target) target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return JSON.stringify({
        clicked: !!target, alt: alt, before: before, after: { place: s.place, day: s.day, slot: s.slotIndex },
        btnDisabled: !!(document.getElementById("btn-end") && document.getElementById("btn-end").disabled),
        mapNote: document.getElementById("map-note").textContent
      });
    })()`));
    ok("B25 剧情结束后点击地图可正常切换地点，结束按钮保持可用",
      b25travel.clicked === true && b25travel.alt && b25travel.after.place === b25travel.alt &&
      b25travel.after.place !== b25travel.before.place &&
      b25travel.after.day === b25travel.before.day && b25travel.after.slot === b25travel.before.slot &&
      b25travel.btnDisabled === false &&
      b25travel.mapNote.indexOf("专属剧情进行中") < 0 &&
      exceptions.length === 0,
      JSON.stringify({ done: b25travel, exceptions: exceptions }));

    console.log("\n浏览器冒烟测试全部通过 ✔（" + checks.length + " 项）");
    cleanup();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
    process.exit(0);
  } catch (e) {
    console.error("\n✘ 冒烟测试失败：" + (e && e.message || e));
    cleanup();
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
