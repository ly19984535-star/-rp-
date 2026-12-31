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
  var DB_VERSION = 3;
  var STORE = "saves";
  var STORE_CONTENT = "contentPacks";
  var STORE_STORY = "storyPacks";
  var STORE_MEDIA = "media";
  var KEY_CURRENT = "current";
  var KEY_BACKUP_V1 = "backup:v1";
  var LS_LEGACY = "textgame.save.v1";
  var LS_CURRENT = "textgame.save.v2";
  var LS_CONTENT = "textgame.contentpacks.v1";
  var LS_STORY = "textgame.stories.v1";
  var LS_MEDIA = "textgame.media.v1";
  var KEY_RECOVERY = "backup:recovery";
  var LS_RECOVERY = "textgame.save.recovery";

  var mode = "memory";
  var db = null;
  var mem = null;
  var memRecovery = null;
  var memContent = {};
  var memStory = {};
  var memMedia = {};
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
        // v1 → v2：新增独立内容库表 contentPacks；v2 → v3：新增剧情包表 storyPacks 与媒体资源表 media。
        // 只新增对象仓库，已有 saves / contentPacks 数据原样保留，不清库。
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
        if (!d.objectStoreNames.contains(STORE_CONTENT)) d.createObjectStore(STORE_CONTENT);
        if (!d.objectStoreNames.contains(STORE_STORY)) d.createObjectStore(STORE_STORY);
        if (!d.objectStoreNames.contains(STORE_MEDIA)) d.createObjectStore(STORE_MEDIA);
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

  function idbGetFrom(storeName, key) {
    return new Promise(function (resolve, reject) {
      var r;
      try { r = db.transaction(storeName, "readonly").objectStore(storeName).get(key); }
      catch (e) { reject(e); return; }
      r.onsuccess = function () { resolve(r.result == null ? null : r.result); };
      r.onerror = function () { reject(r.error || new Error("读取内容库失败")); };
    });
  }

  function idbGetAllFrom(storeName) {
    return new Promise(function (resolve, reject) {
      var r;
      try { r = db.transaction(storeName, "readonly").objectStore(storeName).getAll(); }
      catch (e) { reject(e); return; }
      r.onsuccess = function () { resolve(Array.isArray(r.result) ? r.result : []); };
      r.onerror = function () { reject(r.error || new Error("读取内容库失败")); };
    });
  }

  function idbPutIn(storeName, key, val) {
    return new Promise(function (resolve, reject) {
      var t;
      try { t = db.transaction(storeName, "readwrite"); }
      catch (e) { reject(e); return; }
      var settled = false;
      var r = t.objectStore(storeName).put(val, key);
      r.onerror = function () { if (!settled) { settled = true; reject(r.error || new Error("写入内容库失败")); } };
      t.onerror = function () { if (!settled) { settled = true; reject(t.error || new Error("写入内容库失败")); } };
      t.onabort = function () { if (!settled) { settled = true; reject(t.error || new Error("写入内容库被中止（可能是空间不足）")); } };
      t.oncomplete = function () { if (!settled) { settled = true; resolve(true); } };
    });
  }

  function idbDeleteFrom(storeName, key) {
    return new Promise(function (resolve, reject) {
      var t;
      try { t = db.transaction(storeName, "readwrite"); }
      catch (e) { reject(e); return; }
      var settled = false;
      var r = t.objectStore(storeName).delete(key);
      r.onerror = function () { if (!settled) { settled = true; reject(r.error || new Error("删除内容库记录失败")); } };
      t.onerror = function () { if (!settled) { settled = true; reject(t.error || new Error("删除内容库记录失败")); } };
      t.onabort = function () { if (!settled) { settled = true; reject(t.error || new Error("删除内容库记录被中止")); } };
      t.oncomplete = function () { if (!settled) { settled = true; resolve(true); } };
    });
  }

  function cleanContentItems(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    var out = {};
    Object.keys(raw).forEach(function (k) { out[k] = raw[k]; });
    return out;
  }

  function lsReadContentAll() {
    var raw = lsGet(LS_CONTENT);
    if (!raw) return {};
    try {
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("格式不对");
      return cleanContentItems(obj);
    } catch (e) {
      throw new Error("内容库本地存储已损坏：" + describeLsError(e));
    }
  }

  function lsWriteContentAll(items) {
    lsSet(LS_CONTENT, JSON.stringify(items || {}));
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

  /* 独立内容库读写（与 saves 分开：IndexedDB 表 contentPacks / localStorage 键 textgame.contentpacks.v1）
   * 返回扁平对象 { key: value }；写失败会 reject，调用方不得静默吞掉。 */
  async function contentReadAll() {
    if (mode === "indexeddb" && db) {
      var rows = await idbGetAllFrom(STORE_CONTENT);
      var out = {};
      rows.forEach(function (row) {
        if (row && typeof row === "object" && row.key != null) out[String(row.key)] = row.value;
      });
      return out;
    }
    if (mode === "localstorage") return lsReadContentAll();
    var memOut = {};
    Object.keys(memContent).forEach(function (k) { memOut[k] = memContent[k]; });
    return memOut;
  }

  async function contentPut(key, val) {
    var k = String(key);
    if (mode === "indexeddb" && db) {
      await idbPutIn(STORE_CONTENT, k, { key: k, value: val });
      return true;
    }
    if (mode === "localstorage") {
      var items = lsReadContentAll();
      items[k] = val;
      lsWriteContentAll(items);
      return true;
    }
    memContent[k] = val;
    return true;
  }

  async function contentDelete(key) {
    var k = String(key);
    if (mode === "indexeddb" && db) {
      await idbDeleteFrom(STORE_CONTENT, k);
      return true;
    }
    if (mode === "localstorage") {
      var items = lsReadContentAll();
      delete items[k];
      lsWriteContentAll(items);
      return true;
    }
    delete memContent[k];
    return true;
  }

  function lsReadMap(key, label) {
    var raw = lsGet(key);
    if (!raw) return {};
    try {
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("格式不对");
      var out = {};
      Object.keys(obj).forEach(function (k) { out[k] = obj[k]; });
      return out;
    } catch (e) {
      throw new Error(label + "本地存储已损坏：" + describeLsError(e));
    }
  }

  async function collectionReadAll(idbStore, lsKey, memObj, label) {
    if (mode === "indexeddb" && db) {
      var rows = await idbGetAllFrom(idbStore);
      var out = {};
      rows.forEach(function (row) {
        if (row && typeof row === "object" && row.key != null) out[String(row.key)] = row.value;
      });
      return out;
    }
    if (mode === "localstorage") return lsReadMap(lsKey, label);
    var memOut = {};
    Object.keys(memObj).forEach(function (k) { memOut[k] = memObj[k]; });
    return memOut;
  }

  async function collectionPut(idbStore, lsKey, memObj, label, key, val) {
    var k = String(key);
    if (mode === "indexeddb" && db) {
      try {
        await idbPutIn(idbStore, k, { key: k, value: val });
      } catch (e) {
        throw new Error(label + "写入失败：" + ((e && e.message) || e));
      }
      return true;
    }
    if (mode === "localstorage") {
      var items = lsReadMap(lsKey, label);
      items[k] = val;
      lsSet(lsKey, JSON.stringify(items));
      return true;
    }
    memObj[k] = val;
    return true;
  }

  async function collectionDelete(idbStore, lsKey, memObj, label, key) {
    var k = String(key);
    if (mode === "indexeddb" && db) {
      try {
        await idbDeleteFrom(idbStore, k);
      } catch (e) {
        throw new Error(label + "删除失败：" + ((e && e.message) || e));
      }
      return true;
    }
    if (mode === "localstorage") {
      var items = lsReadMap(lsKey, label);
      delete items[k];
      lsSet(lsKey, JSON.stringify(items));
      return true;
    }
    delete memObj[k];
    return true;
  }

  /* 独立剧情包库（IndexedDB 表 storyPacks / localStorage 键 textgame.stories.v1） */
  function storyReadAll() {
    return collectionReadAll(STORE_STORY, LS_STORY, memStory, "剧情库");
  }
  function storyPut(key, val) {
    return collectionPut(STORE_STORY, LS_STORY, memStory, "剧情库", key, val);
  }
  function storyDelete(key) {
    return collectionDelete(STORE_STORY, LS_STORY, memStory, "剧情库", key);
  }

  /* 独立媒体资源库（IndexedDB 表 media / localStorage 键 textgame.media.v1）
   * IndexedDB 下 value 里保存 Blob；localStorage 回退时保存 dataUrl 字符串。 */
  function mediaReadAll() {
    return collectionReadAll(STORE_MEDIA, LS_MEDIA, memMedia, "媒体库");
  }
  function mediaPut(key, val) {
    return collectionPut(STORE_MEDIA, LS_MEDIA, memMedia, "媒体库", key, val);
  }
  function mediaDelete(key) {
    return collectionDelete(STORE_MEDIA, LS_MEDIA, memMedia, "媒体库", key);
  }

  return {
    LS_LEGACY: LS_LEGACY,
    LS_CURRENT: LS_CURRENT,
    LS_CONTENT: LS_CONTENT,
    LS_STORY: LS_STORY,
    LS_MEDIA: LS_MEDIA,
    DB_VERSION: DB_VERSION,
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
    readRecovery: readRecovery,
    contentReadAll: contentReadAll,
    contentPut: contentPut,
    contentDelete: contentDelete,
    storyReadAll: storyReadAll,
    storyPut: storyPut,
    storyDelete: storyDelete,
    mediaReadAll: mediaReadAll,
    mediaPut: mediaPut,
    mediaDelete: mediaDelete
  };
})();
