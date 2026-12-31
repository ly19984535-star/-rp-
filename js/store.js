/* 存档存储层 —— 首选 IndexedDB；不可用时退回 localStorage；再不行只在内存里撑着
 *
 * 只负责“把一段文本放进去 / 拿出来”，不认识存档里的内容。
 * 位置：
 *   IndexedDB  库 textgame · 表 saves · 键 current（另存一份旧档备份键 backup:v1）
 *   localStorage 回退时用新键 textgame.save.v2
 *   旧档       localStorage 的 textgame.save.v1 —— 只读不删，迁移后原样留着
 *
 * 对外都是异步函数：
 *   open()             选一条能用的路（不会抛错）
 *   mode()             "indexeddb" | "localstorage" | "memory"
 *   read()             读当前存档原文；没有返回 null
 *   write(raw)         写当前存档；失败会 reject（带 message）
 *   readLegacy()       读旧版 localStorage 存档原文
 *   writeBackupV1(raw) 把旧档原文另存一份备份（只在 IndexedDB 下有意义）
 *   fallbackReason()   为什么没用上 IndexedDB
 */
window.Game = window.Game || {};

Game.Store = (function () {
  "use strict";

  var DB_NAME = "textgame";
  var DB_VERSION = 1;
  var STORE = "saves";
  var KEY_CURRENT = "current";
  var KEY_BACKUP_V1 = "backup:v1";
  var LS_LEGACY = "textgame.save.v1";
  var LS_CURRENT = "textgame.save.v2";
  var KEY_RECOVERY = "backup:recovery";
  var LS_RECOVERY = "textgame.save.recovery";

  var mode = "memory";
  var db = null;
  var mem = null;
  var memRecovery = null;
  var whyNotIdb = "";

  function openIdb() {
    return new Promise(function (resolve, reject) {
      var idb = null;
      try { idb = window.indexedDB; } catch (e) { idb = null; }
      if (!idb) { reject(new Error("这个浏览器没有 IndexedDB")); return; }
      var req;
      try { req = idb.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }

      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error("打开 IndexedDB 超时"));
      }, 4000);

      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
      };
      req.onsuccess = function () {
        if (done) { try { req.result.close(); } catch (e) {} return; }
        done = true;
        clearTimeout(timer);
        resolve(req.result);
      };
      req.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(req.error || new Error("打开 IndexedDB 失败"));
      };
      req.onblocked = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error("IndexedDB 被其他标签页占用"));
      };
    });
  }

  function idbGet(key) {
    return new Promise(function (resolve, reject) {
      var r;
      try { r = db.transaction(STORE, "readonly").objectStore(STORE).get(key); }
      catch (e) { reject(e); return; }
      r.onsuccess = function () { resolve(r.result == null ? null : r.result); };
      r.onerror = function () { reject(r.error || new Error("读取存档失败")); };
    });
  }

  function idbPut(key, val) {
    return new Promise(function (resolve, reject) {
      var t;
      try { t = db.transaction(STORE, "readwrite"); }
      catch (e) { reject(e); return; }
      var settled = false;
      var r = t.objectStore(STORE).put(val, key);
      r.onerror = function () { if (!settled) { settled = true; reject(r.error || new Error("写入存档失败")); } };
      t.onerror = function () { if (!settled) { settled = true; reject(t.error || new Error("写入存档失败")); } };
      t.onabort = function () { if (!settled) { settled = true; reject(t.error || new Error("写入存档被中止（可能是空间不足）")); } };
      t.oncomplete = function () { if (!settled) { settled = true; resolve(true); } };
    });
  }

  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function describeLsError(e) {
    var name = (e && e.name) || "";
    var msg = String((e && e.message) || e || "");
    if (/QuotaExceeded/i.test(name) || /quota/i.test(msg)) return "本地存储空间满了（浏览器只给约 5MB）";
    if (/Security/i.test(name)) return "这个浏览器不允许本地存储（可能是隐私模式）";
    return msg || name || "未知错误";
  }

  function lsSet(key, val) {
    try {
      window.localStorage.setItem(key, val);
    } catch (e) {
      throw new Error(describeLsError(e));
    }
  }

  async function open() {
    if (mode === "indexeddb" && db) return mode;
    try {
      db = await openIdb();
      mode = "indexeddb";
      whyNotIdb = "";
      return mode;
    } catch (e) {
      whyNotIdb = (e && e.message) || String(e);
      db = null;
    }
    // IndexedDB 用不了：探一下 localStorage 能不能读写
    try {
      var probe = "__textgame_probe__";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      mode = "localstorage";
    } catch (e2) {
      whyNotIdb = whyNotIdb + "；localStorage 也不可用：" + describeLsError(e2);
      mode = "memory";
    }
    return mode;
  }

  async function read() {
    if (mode === "indexeddb" && db) {
      var v = await idbGet(KEY_CURRENT);
      return (typeof v === "string") ? v : null;
    }
    if (mode === "localstorage") return lsGet(LS_CURRENT);
    return mem;
  }

  async function write(raw) {
    if (mode === "indexeddb" && db) {
      await idbPut(KEY_CURRENT, raw);
      return true;
    }
    if (mode === "localstorage") {
      lsSet(LS_CURRENT, raw);
      return true;
    }
    mem = raw;
    return true;
  }

  // 旧的 localStorage v1 存档：永远只读，不删不改
  function readLegacy() {
    return lsGet(LS_LEGACY);
  }

  async function writeBackupV1(raw) {
    if (mode !== "indexeddb" || !db) return false;
    try { await idbPut(KEY_BACKUP_V1, raw); return true; } catch (e) { return false; }
  }

  // 读档失败/版本不认识时，在覆盖当前存档之前把原始文本另存一份，避免直接丢失
  async function writeRecovery(raw) {
    if (typeof raw !== "string" || !raw) return false;
    memRecovery = raw;   // 即使持久化备份失败，本次会话内仍可导出
    if (mode === "indexeddb" && db) {
      try { await idbPut(KEY_RECOVERY, raw); return true; } catch (e) { return false; }
    }
    if (mode === "localstorage") {
      try { lsSet(LS_RECOVERY, raw); return true; } catch (e) { return false; }
    }
    return mode === "memory";
  }

  async function readRecovery() {
    if (mode === "indexeddb" && db) {
      var v = await idbGet(KEY_RECOVERY);
      return (typeof v === "string") ? v : memRecovery;
    }
    if (mode === "localstorage") return lsGet(LS_RECOVERY) || memRecovery;
    return memRecovery;
  }

  return {
    LS_LEGACY: LS_LEGACY,
    LS_CURRENT: LS_CURRENT,
    KEY_RECOVERY: KEY_RECOVERY,
    LS_RECOVERY: LS_RECOVERY,
    open: open,
    mode: function () { return mode; },
    fallbackReason: function () { return whyNotIdb; },
    read: read,
    write: write,
    readLegacy: readLegacy,
    writeBackupV1: writeBackupV1,
    writeRecovery: writeRecovery,
    readRecovery: readRecovery
  };
})();
