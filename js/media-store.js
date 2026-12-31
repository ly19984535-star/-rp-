/* 媒体资源库 —— 图片 / 动图 / 视频独立保存，剧情脚本只引用 assetId
 *
 * 存储：
 *   IndexedDB  库 textgame · 表 media（记录含 Blob）
 *   localStorage 回退  键 textgame.media.v1（记录存 dataUrl，容量很小，有单独上限）
 *   内存回退   仅当前会话有效
 *
 * 约定：
 *   - 剧情 JSON 里不嵌入 base64 / 二进制，只写 assetId。
 *   - 资源按内容指纹去重：同一份文件重复导入会复用已有资源，不重复占空间。
 *   - 被剧情包引用的资源默认阻止删除；调用方明确确认后传 force:true 才可删。
 *   - 对象 URL 由本模块登记，界面切换卡片 / 关闭时调用 releaseUrl / releaseAllUrls 释放。
 *   - 为未来 ZIP 完整剧情包预留：exportManifest() / getBytes(id)（见 docs/媒体资源库规范.md）。
 *
 * 版本：MEDIA_SCHEMA_VERSION = 1
 */
window.Game = window.Game || {};

Game.MediaStore = (function () {
  "use strict";

  var MEDIA_SCHEMA_VERSION = 1;
  var MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  var MAX_GIF_BYTES = 12 * 1024 * 1024;
  var MAX_VIDEO_BYTES = 40 * 1024 * 1024;
  var MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  var LS_MAX_FILE_BYTES = 512 * 1024;
  var LS_MAX_TOTAL_BYTES = 1536 * 1024;
  var ASSET_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

  var loaded = false;
  var records = {};      // id -> record（含 Blob / dataUrl / bytes）
  var urls = {};         // url -> { id, acquiredAt }
  var lastError = "";

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function now() { return Date.now(); }
  function lsBackend() { return Game.Store && Game.Store.mode && Game.Store.mode() === "localstorage"; }
  function memBackend() { return !Game.Store || !Game.Store.mode || Game.Store.mode() === "memory"; }

  function errorResult(code, message, extra) {
    var out = { ok: false, code: code, message: message };
    if (extra && typeof extra === "object") Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  function validateAssetId(id) {
    var s = String(id == null ? "" : id).trim();
    if (!s) return { ok: false, reason: "资源 ID 不能为空" };
    if (!ASSET_ID_RE.test(s)) return { ok: false, reason: "资源 ID 只能包含字母、数字、下划线、点和短横线（最多 80 个字符）" };
    return { ok: true, id: s };
  }

  function kindLabel(kind) {
    return kind === "image" ? "图片" : (kind === "gif" ? "动图" : (kind === "video" ? "视频" : "媒体"));
  }
  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(2) + " MB";
  }
  function limitForKind(kind) {
    if (kind === "image") return MAX_IMAGE_BYTES;
    if (kind === "gif") return MAX_GIF_BYTES;
    if (kind === "video") return MAX_VIDEO_BYTES;
    return MAX_IMAGE_BYTES;
  }

  function bytesOf(src) {
    if (!src) return Promise.resolve(null);
    if (src instanceof Uint8Array) return Promise.resolve(src);
    if (typeof ArrayBuffer !== "undefined" && src instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(src));
    if (src && typeof src.arrayBuffer === "function") {
      return src.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }
    return Promise.resolve(null);
  }

  function ascii(bytes, start, end) {
    var s = "";
    for (var i = start; i < end && i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  /* 按文件头识别格式，不信任扩展名：
   *   JPG / PNG / WebP（静态→image，带动画标记→gif 卡片）/ GIF / MP4 / WebM
   * 注意：GIF 与动态 WebP 是浏览器可自动播放的动图，使用 mediaType "gif" 的动图卡片。 */
  function detectFormat(bytes) {
    if (!bytes || bytes.length < 4) return null;
    // PNG
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
        bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) {
      return { kind: "image", mime: "image/png", ext: "png", label: "PNG 图片" };
    }
    // JPEG
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      return { kind: "image", mime: "image/jpeg", ext: "jpg", label: "JPEG 图片" };
    }
    // GIF
    if (bytes.length >= 6) {
      var gifHead = ascii(bytes, 0, 6);
      if (gifHead === "GIF87a" || gifHead === "GIF89a") return { kind: "gif", mime: "image/gif", ext: "gif", label: "GIF 动图" };
    }
    // WebP（RIFF....WEBP）
    if (bytes.length >= 16 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
      // 扩展格式 VP8X：flags 的 0x02 位表示带动画
      var animated = false;
      if (bytes.length >= 21 && ascii(bytes, 12, 16) === "VP8X") animated = !!(bytes[20] & 0x02);
      if (animated) return { kind: "gif", mime: "image/webp", ext: "webp", label: "动态 WebP" };
      return { kind: "image", mime: "image/webp", ext: "webp", label: "WebP 图片" };
    }
    // MP4：第 4–8 字节是 ftyp box
    if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
      return { kind: "video", mime: "video/mp4", ext: "mp4", label: "MP4 视频" };
    }
    // WebM：EBML 头 + 头部 DocType 含 webm
    if (bytes.length >= 4 && bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
      var head = ascii(bytes, 0, Math.min(bytes.length, 96)).toLowerCase();
      if (head.indexOf("webm") >= 0) return { kind: "video", mime: "video/webm", ext: "webm", label: "WebM 视频" };
      return null;
    }
    return null;
  }

  var crcTable = null;
  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    return crcTable;
  }
  function crc32Hex(bytes) {
    var table = getCrcTable();
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16);
  }
  function fingerprintOf(bytes, mime) {
    return "v1:" + mime + ":" + bytes.length + ":" + crc32Hex(bytes);
  }

  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function bytesToBase64(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i];
      var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64_CHARS[b0 >> 2];
      out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : "=";
      out += i + 2 < bytes.length ? B64_CHARS[b2 & 63] : "=";
    }
    return out;
  }
  function base64ToBytes(b64) {
    var clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
    var len = clean.length;
    var bytes = [];
    for (var i = 0; i < len; i += 4) {
      var c0 = B64_CHARS.indexOf(clean[i]);
      var c1 = B64_CHARS.indexOf(clean[i + 1]);
      var c2 = clean[i + 2] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 2]);
      var c3 = clean[i + 3] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 3]);
      if (c0 < 0 || c1 < 0) break;
      bytes.push((c0 << 2) | (c1 >> 4));
      if (c2 >= 0) bytes.push(((c1 & 15) << 4) | (c2 >> 2));
      if (c2 >= 0 && c3 >= 0) bytes.push(((c2 & 3) << 6) | c3);
    }
    return new Uint8Array(bytes);
  }

  function normalizeRecord(id, raw) {
    if (!isObj(raw)) return null;
    var rid = String(raw.id || id || "").trim();
    if (!rid) return null;
    var kind = raw.kind === "image" || raw.kind === "gif" || raw.kind === "video" ? raw.kind : "image";
    var hasData = !!raw.blob || !!raw.dataUrl || !!raw.bytes;
    return {
      schemaVersion: MEDIA_SCHEMA_VERSION,
      id: rid,
      name: typeof raw.name === "string" ? raw.name : "未命名",
      mime: typeof raw.mime === "string" ? raw.mime : "",
      kind: kind,
      size: Number(raw.size) || 0,
      createdAt: Number(raw.createdAt) || 0,
      fingerprint: typeof raw.fingerprint === "string" ? raw.fingerprint : "",
      blob: raw.blob || null,
      dataUrl: typeof raw.dataUrl === "string" ? raw.dataUrl : "",
      bytes: raw.bytes || null,
      missing: !hasData
    };
  }

  function publicMeta(rec) {
    if (!rec) return null;
    return {
      schemaVersion: rec.schemaVersion,
      id: rec.id,
      name: rec.name,
      mime: rec.mime,
      kind: rec.kind,
      kindLabel: kindLabel(rec.kind),
      size: rec.size,
      sizeLabel: formatBytes(rec.size),
      createdAt: rec.createdAt,
      fingerprint: rec.fingerprint,
      hasData: !rec.missing,
      missing: !!rec.missing
    };
  }

  async function load(force) {
    if (loaded && !force) return { ok: true, count: Object.keys(records).length };
    if (Game.Store && Game.Store.open) await Game.Store.open();
    var all = await Game.Store.mediaReadAll();
    records = {};
    Object.keys(all || {}).forEach(function (id) {
      var rec = normalizeRecord(id, all[id]);
      if (rec) records[rec.id] = rec;
    });
    loaded = true;
    return { ok: true, count: Object.keys(records).length };
  }

  async function ensureLoaded() {
    if (!loaded) await load();
  }
  async function reload() {
    loaded = false;
    return load(true);
  }

  function list() {
    return Object.keys(records).map(function (id) { return publicMeta(records[id]); })
      .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }
  function getMeta(id) { return publicMeta(records[String(id)]) || null; }
  function getRecord(id) { return records[String(id)] || null; }
  function has(id) { return !!records[String(id)]; }
  function hasAsset(id) {
    var rec = records[String(id)];
    return !!(rec && !rec.missing && (rec.blob || rec.dataUrl || rec.bytes));
  }

  function idExists(id) {
    return Object.prototype.hasOwnProperty.call(records, String(id));
  }
  function generateId() {
    var base = "media_" + now().toString(36) + "_";
    var id;
    do {
      id = base + Math.floor(Math.random() * 1679616).toString(36);
    } while (idExists(id));
    return id;
  }
  function findByFingerprint(fp) {
    if (!fp) return null;
    var ids = Object.keys(records);
    for (var i = 0; i < ids.length; i++) {
      var rec = records[ids[i]];
      if (rec && rec.fingerprint === fp && !rec.missing) return rec;
    }
    return null;
  }

  function totalBytes() {
    return Object.keys(records).reduce(function (sum, id) { return sum + (Number(records[id].size) || 0); }, 0);
  }

  function mapStoreError(e, actionLabel) {
    var msg = String((e && e.message) || e || "");
    if (/quota|空间不足|满了|exceed|中止|abort/i.test(msg)) {
      return errorResult("QUOTA_EXCEEDED", "浏览器存储空间不足，无法" + actionLabel + "：" + msg);
    }
    if (lsBackend()) return errorResult("STORAGE_FAILED", "本地存储写入失败（容量约 5MB）：" + msg);
    return errorResult("STORAGE_FAILED", "媒体库" + actionLabel + "失败：" + msg);
  }

  async function persist(rec) {
    if (Game.Store && Game.Store.mode && Game.Store.mode() === "indexeddb" && typeof Blob === "undefined" && rec.bytes) {
      // 极端环境没有 Blob：直接存 Uint8Array，读取时再包装
      var copy = {};
      Object.keys(rec).forEach(function (k) { if (k !== "bytes") copy[k] = rec[k]; });
      copy.bytes = rec.bytes;
      await Game.Store.mediaPut(rec.id, copy);
      return;
    }
    await Game.Store.mediaPut(rec.id, rec);
  }

  /* 导入一个本地文件 / Blob。opts: { assetId?, name? }
   * 成功返回 { ok:true, id, asset, duplicate, message }
   * 失败返回 { ok:false, code, message }，不会抛异常给界面。 */
  async function importFile(file, opts) {
    opts = opts || {};
    try {
      await ensureLoaded();
      if (!file) return errorResult("NO_FILE", "请先选择要导入的文件");
      var bytes;
      try { bytes = await bytesOf(file); } catch (e) { return errorResult("READ_FAILED", "读取文件失败：" + ((e && e.message) || e)); }
      if (!bytes || !bytes.length) return errorResult("EMPTY_FILE", "文件是空的，无法导入");
      if (Game.Store.mode && Game.Store.mode() === "localstorage" && bytes.length > LS_MAX_FILE_BYTES) {
        return errorResult("LS_LIMIT", "本地存储回退模式容量有限：单个媒体不能超过 " + formatBytes(LS_MAX_FILE_BYTES) + "。建议使用支持 IndexedDB 的浏览器。");
      }
      if (memBackend() && bytes.length > LS_MAX_FILE_BYTES) {
        return errorResult("MEMORY_LIMIT", "当前浏览器不允许持久化存储，只支持临时导入 " + formatBytes(LS_MAX_FILE_BYTES) + " 以内的媒体");
      }
      var fmt = detectFormat(bytes);
      if (!fmt) {
        return errorResult("UNSUPPORTED_FORMAT", "不支持的文件格式：仅支持 JPG / JPEG / PNG / WebP / GIF / MP4 / WebM（按文件头识别，改扩展名无效）");
      }
      var limit = limitForKind(fmt.kind);
      if (bytes.length > limit) {
        return errorResult("TOO_LARGE", kindLabel(fmt.kind) + "太大了：" + formatBytes(bytes.length) + "，上限 " + formatBytes(limit));
      }

      var requestedId = "";
      if (opts.assetId != null && String(opts.assetId).trim() !== "") {
        var v = validateAssetId(opts.assetId);
        if (!v.ok) return errorResult("BAD_ID", v.reason);
        requestedId = v.id;
      }

      var fp = fingerprintOf(bytes, fmt.mime);
      var dup = findByFingerprint(fp);
      if (dup) {
        if (requestedId && requestedId !== dup.id && idExists(requestedId)) {
          return errorResult("ID_EXISTS", "资源 ID 已存在且内容不同：" + requestedId);
        }
        return {
          ok: true, id: dup.id, asset: publicMeta(dup), duplicate: true,
          message: "相同文件已存在，已复用资源 ID：" + dup.id
        };
      }

      if (requestedId && idExists(requestedId)) {
        return errorResult("ID_EXISTS", "资源 ID 已存在：" + requestedId + "（内容不同）。请换一个 ID，或先删除旧资源。");
      }
      if (totalBytes() + bytes.length > MAX_TOTAL_BYTES) {
        return errorResult("STORAGE_LIMIT", "媒体库总容量已超过上限（" + formatBytes(MAX_TOTAL_BYTES) + "），请先删除不用的资源");
      }
      if (lsBackend() && totalBytes() + bytes.length > LS_MAX_TOTAL_BYTES) {
        return errorResult("LS_LIMIT", "本地存储回退模式的媒体库总容量约 " + formatBytes(LS_MAX_TOTAL_BYTES) + "，请先删除不用的资源或换用支持 IndexedDB 的浏览器");
      }

      var id = requestedId || generateId();
      var rec = {
        schemaVersion: MEDIA_SCHEMA_VERSION,
        id: id,
        name: String(opts.name || (file && file.name) || "未命名").slice(0, 120),
        mime: fmt.mime,
        kind: fmt.kind,
        size: bytes.length,
        createdAt: now(),
        fingerprint: fp
      };
      if (Game.Store && Game.Store.mode && Game.Store.mode() === "indexeddb") {
        if (typeof Blob !== "undefined") rec.blob = new Blob([bytes], { type: fmt.mime });
        else rec.bytes = bytes;
      } else if (Game.Store && Game.Store.mode && Game.Store.mode() === "localstorage") {
        rec.dataUrl = "data:" + fmt.mime + ";base64," + bytesToBase64(bytes);
      } else {
        rec.dataUrl = "data:" + fmt.mime + ";base64," + bytesToBase64(bytes);
      }

      try {
        await persist(rec);
      } catch (e1) {
        return mapStoreError(e1, "保存");
      }
      rec.missing = false;
      records[id] = rec;
      return { ok: true, id: id, asset: publicMeta(rec), duplicate: false, message: "已导入：" + rec.name + "（" + id + "）" };
    } catch (e) {
      return errorResult("IMPORT_FAILED", "导入媒体失败：" + ((e && e.message) || e));
    }
  }

  /* 按 ID 查询是否被剧情包引用（查找逻辑委托 StoryEngine，避免两边各自维护引用关系） */
  function referencingPacks(assetId) {
    try {
      if (Game.StoryEngine && typeof Game.StoryEngine.referencingPacks === "function") {
        return Game.StoryEngine.referencingPacks(assetId) || [];
      }
    } catch (e) { /* 引用检查失败时按未引用处理，删除仍会二次确认 */ }
    return [];
  }

  /* 删除资源。默认阻止删除被剧情包引用的资源，除非 opts.force === true。 */
  async function deleteAsset(id, opts) {
    opts = opts || {};
    try {
      await ensureLoaded();
      var key = String(id || "");
      var rec = records[key];
      if (!rec) return errorResult("NOT_FOUND", "没有这个媒体资源：" + key);
      if (!opts.force) {
        var refs = referencingPacks(key);
        if (refs.length) {
          return errorResult("REFERENCED",
            "资源正被剧情包引用，不能直接删除：" + refs.map(function (p) { return "《" + (p.packName || p.packId) + "》"; }).join("、"),
            { referencedBy: refs });
        }
      }
      try {
        await Game.Store.mediaDelete(key);
      } catch (e1) {
        return mapStoreError(e1, "删除");
      }
      releaseAssetUrls(key);
      delete records[key];
      return { ok: true, id: key, forced: !!opts.force };
    } catch (e) {
      return errorResult("DELETE_FAILED", "删除媒体失败：" + ((e && e.message) || e));
    }
  }

  /* 取得可用于 <img>/<video> 的 URL：
   *   IndexedDB 记录 → 登记一个 Blob 对象 URL，用后由 releaseUrl(s) 释放；
   *   localStorage / 内存回退 → 返回 dataUrl（无需释放）。
   * 返回 { ok:true, url, revocable } 或 { ok:false, code, message }。 */
  async function getURL(id) {
    await ensureLoaded();
    var key = String(id || "");
    var rec = records[key];
    if (!rec) return errorResult("NOT_FOUND", "找不到媒体资源：" + key);
    if (rec.missing) return errorResult("MISSING", "媒体资源文件丢失：" + key);
    if (rec.dataUrl) return { ok: true, url: rec.dataUrl, revocable: false, id: key };
    var blob = rec.blob;
    if (!blob && rec.bytes) {
      try { blob = new Blob([rec.bytes], { type: rec.mime }); } catch (e) { blob = null; }
    }
    if (!blob) return errorResult("NO_DATA", "媒体资源没有可用的二进制内容：" + key);
    var U = (typeof window !== "undefined" && window.URL) || (typeof URL !== "undefined" ? URL : null);
    if (!U || typeof U.createObjectURL !== "function") return errorResult("URL_UNSUPPORTED", "当前环境不支持创建媒体对象 URL");
    try {
      var url = U.createObjectURL(blob);
      urls[url] = { id: key, acquiredAt: now() };
      return { ok: true, url: url, revocable: true, id: key };
    } catch (e2) {
      return errorResult("URL_FAILED", "创建媒体 URL 失败：" + ((e2 && e2.message) || e2));
    }
  }

  function releaseUrl(url) {
    if (!url || !urls[url]) return false;
    var U = (typeof window !== "undefined" && window.URL) || (typeof URL !== "undefined" ? URL : null);
    try { if (U && typeof U.revokeObjectURL === "function") U.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
    delete urls[url];
    return true;
  }
  function releaseAssetUrls(id) {
    var key = String(id || "");
    var hit = Object.keys(urls).filter(function (u) { return urls[u] && urls[u].id === key; });
    hit.forEach(releaseUrl);
    return hit.length;
  }
  function releaseAllUrls() {
    Object.keys(urls).forEach(releaseUrl);
    return true;
  }
  function activeUrlCount() { return Object.keys(urls).length; }

  /* 读取原始字节（为未来导出完整剧情包 / ZIP 预留；第一版不实现 ZIP 打包） */
  async function getBytes(id) {
    await ensureLoaded();
    var rec = records[String(id || "")];
    if (!rec) return null;
    if (rec.bytes) return rec.bytes;
    if (rec.blob && typeof rec.blob.arrayBuffer === "function") return new Uint8Array(await rec.blob.arrayBuffer());
    if (rec.dataUrl) {
      var i = rec.dataUrl.indexOf("base64,");
      if (i >= 0) return base64ToBytes(rec.dataUrl.slice(i + 7));
    }
    return null;
  }

  /* 媒体清单：未来分享完整剧情包时与剧情 JSON 一起打包（不含二进制本体） */
  function exportManifest(ids) {
    var want = Array.isArray(ids) ? ids.map(String) : Object.keys(records);
    return {
      schemaVersion: MEDIA_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      assets: want.map(function (id) { return publicMeta(records[id]); }).filter(Boolean)
    };
  }

  function usage() {
    var byKind = { image: { count: 0, bytes: 0 }, gif: { count: 0, bytes: 0 }, video: { count: 0, bytes: 0 } };
    Object.keys(records).forEach(function (id) {
      var r = records[id];
      if (!byKind[r.kind]) byKind[r.kind] = { count: 0, bytes: 0 };
      byKind[r.kind].count += 1;
      byKind[r.kind].bytes += Number(r.size) || 0;
    });
    var backend = (Game.Store && Game.Store.mode) ? Game.Store.mode() : "memory";
    return {
      schemaVersion: MEDIA_SCHEMA_VERSION,
      count: Object.keys(records).length,
      bytes: totalBytes(),
      limitBytes: MAX_TOTAL_BYTES,
      backend: backend,
      localLimitBytes: backend === "localstorage" ? LS_MAX_TOTAL_BYTES : (backend === "memory" ? LS_MAX_TOTAL_BYTES : 0),
      byKind: byKind,
      activeUrls: activeUrlCount(),
      lastError: lastError
    };
  }

  async function estimate() {
    try {
      var nav = (typeof navigator !== "undefined") ? navigator : (typeof window !== "undefined" ? window.navigator : null);
      if (nav && nav.storage && typeof nav.storage.estimate === "function") {
        var est = await nav.storage.estimate();
        return { supported: true, usage: Number(est.usage) || 0, quota: Number(est.quota) || 0 };
      }
    } catch (e) { /* 忽略，返回不支持 */ }
    return { supported: false, usage: 0, quota: 0 };
  }

  return {
    MEDIA_SCHEMA_VERSION: MEDIA_SCHEMA_VERSION,
    MAX_IMAGE_BYTES: MAX_IMAGE_BYTES,
    MAX_GIF_BYTES: MAX_GIF_BYTES,
    MAX_VIDEO_BYTES: MAX_VIDEO_BYTES,
    MAX_TOTAL_BYTES: MAX_TOTAL_BYTES,
    LS_MAX_FILE_BYTES: LS_MAX_FILE_BYTES,
    ASSET_ID_RE: ASSET_ID_RE,
    load: load,
    reload: reload,
    ensureLoaded: ensureLoaded,
    list: list,
    getMeta: getMeta,
    getRecord: getRecord,
    has: has,
    hasAsset: hasAsset,
    validateAssetId: validateAssetId,
    importFile: importFile,
    deleteAsset: deleteAsset,
    getURL: getURL,
    getBytes: getBytes,
    releaseUrl: releaseUrl,
    releaseAssetUrls: releaseAssetUrls,
    releaseAllUrls: releaseAllUrls,
    activeUrlCount: activeUrlCount,
    exportManifest: exportManifest,
    usage: usage,
    estimate: estimate,
    detectFormat: detectFormat,
    formatBytes: formatBytes,
    kindLabel: kindLabel
  };
})();
