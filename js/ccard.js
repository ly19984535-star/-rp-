/* 角色卡读写 —— 原生酒馆 Character Card V2 结构（V3 基本字段可读可存）
 *
 * 卡结构：
 *   { spec:"chara_card_v2", spec_version:"2.0", data:{ ... } }
 *   data 里是酒馆标准字段；游戏专属字段放在 data.extensions.shiguang。
 * 未知的标准字段 / 未知 extensions 键都原样保留，编辑和导入导出不丢。
 *
 * 不依赖第三方库：JSON / PNG tEXt 解析、CRC32、Base64、UTF-8 都在这里实现。
 */
window.Game = window.Game || {};

Game.CCard = (function () {
  "use strict";

  var STANDARD_TEXT = [
    "name", "description", "personality", "scenario", "first_mes", "mes_example",
    "system_prompt", "post_history_instructions", "creator", "character_version", "creator_notes"
  ];

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj == null ? null : obj));
  }

  function str(v) {
    return v == null ? "" : String(v);
  }

  function arrStr(v) {
    if (!Array.isArray(v)) return [];
    return v.map(function (x) { return str(x).trim(); }).filter(Boolean);
  }

  function normalizeExamplesInput(v) {
    if (Array.isArray(v)) return arrStr(v);
    if (typeof v === "string") return v.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    return [];
  }

  function normalizeSchedule(v) {
    v = (v && typeof v === "object") ? v : {};
    var out = {};
    ["morning", "noon", "evening"].forEach(function (k) {
      out[k] = (v[k] == null || v[k] === "") ? null : str(v[k]);
    });
    return out;
  }

  function normalizeShiguang(v) {
    v = (v && typeof v === "object") ? clone(v) : {};
    ["secrets", "relation", "voice", "worldStyle", "phoneStyle"].forEach(function (k) {
      v[k] = str(v[k]);
    });
    v.phoneExamples = normalizeExamplesInput(v.phoneExamples);
    v.renderRules = Array.isArray(v.renderRules) ? clone(v.renderRules) : [];
    v.schedule = normalizeSchedule(v.schedule);
    var sp = Number(v.speakPriority);
    if (!isFinite(sp)) sp = 0;
    v.speakPriority = Math.max(0, Math.min(100, sp));
    return v;
  }

  /* 把 V2 / V3 / V1 扁平卡统一成 V2 结构；未知字段和未知 extensions 原样保留 */
  function normalize(card) {
    card = (card && typeof card === "object") ? clone(card) : {};
    var data;
    if (card.data && typeof card.data === "object") {
      data = card.data;
      // data 里偶尔会带 spec 冗余，不碍事；优先保留原始字段
    } else {
      // V1 扁平结构
      data = {};
      Object.keys(card).forEach(function (k) {
        if (k === "spec" || k === "spec_version" || k === "id" || k === "data") return;
        data[k] = card[k];
      });
    }
    STANDARD_TEXT.forEach(function (k) { data[k] = str(data[k]); });
    data.alternate_greetings = Array.isArray(data.alternate_greetings) ? arrStr(data.alternate_greetings) : [];
    data.tags = Array.isArray(data.tags) ? arrStr(data.tags) : [];
    if (!("character_book" in data)) data.character_book = null;
    if (!data.extensions || typeof data.extensions !== "object") data.extensions = {};
    data.extensions.shiguang = normalizeShiguang(data.extensions.shiguang);
    return { spec: "chara_card_v2", spec_version: "2.0", data: data };
  }

  function dataOf(card) {
    return (card && card.data && typeof card.data === "object") ? card.data : {};
  }

  function shiguang(card) {
    var d = dataOf(card);
    var ex = (d.extensions && d.extensions.shiguang) || {};
    return ex;
  }

  function nameOf(card) {
    return str(dataOf(card).name).trim();
  }

  /* 给 charById 返回的对象挂只读便捷属性：底层仍然是原生卡，序列化时不会多出这些字段 */
  function attachView(card, id) {
    var out = card;
    if (id != null) out.id = id;
    function def(name, get) {
      try { Object.defineProperty(out, name, { enumerable: false, configurable: true, get: get }); } catch (e) {}
    }
    def("name", function () { return nameOf(out); });
    def("speakPriority", function () { return Number(shiguang(out).speakPriority) || 0; });
    def("schedule", function () { return shiguang(out).schedule || {}; });
    return out;
  }

  /* 导出给外部（酒馆）的纯卡：去掉本项目的 id 等顶层附加字段 */
  function toStandard(card) {
    var n = normalize(card);
    return { spec: "chara_card_v2", spec_version: "2.0", data: n.data };
  }

  /* 文本宏替换：{{char}} / {{user}}；未知宏保持原样 */
  function applyMacros(text, charName) {
    var s = str(text);
    return s.replace(/\{\{\s*char\s*\}\}/gi, charName || "").replace(/\{\{\s*user\s*\}\}/gi, "玩家");
  }

  function displayName(cardOrId) {
    if (typeof cardOrId === "string") {
      if (window.Game && Game.State && Game.State.charById) {
        var c = Game.State.charById(cardOrId);
        return c ? nameOf(c) : cardOrId;
      }
      return cardOrId;
    }
    return nameOf(cardOrId) || "?";
  }

  /* ---------- JSON ---------- */

  function parseJSON(text) {
    var obj;
    try { obj = JSON.parse(String(text || "")); }
    catch (e) { throw new Error("角色卡 JSON 解析失败：" + ((e && e.message) || e)); }
    if (!obj || typeof obj !== "object") throw new Error("角色卡内容不是对象");
    return normalize(obj);
  }

  function toJSON(card, pretty) {
    return JSON.stringify(toStandard(card), null, pretty ? 2 : 0);
  }

  /* ---------- Base64 / UTF-8（纯 JS，Node 沙盒与浏览器都可用） ---------- */

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64REV = {};
  for (var bi = 0; bi < B64.length; bi++) B64REV[B64.charAt(bi)] = bi;

  function bytesToB64(bytes) {
    var out = [], i;
    for (i = 0; i < bytes.length; i += 3) {
      var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out.push(B64.charAt(a >> 2));
      out.push(B64.charAt(((a & 3) << 4) | (b >> 4)));
      out.push(i + 1 < bytes.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : "=");
      out.push(i + 2 < bytes.length ? B64.charAt(c & 63) : "=");
    }
    return out.join("");
  }

  function b64ToBytes(s) {
    s = String(s || "").replace(/[^A-Za-z0-9+/=]/g, "");
    var out = [];
    for (var i = 0; i < s.length; i += 4) {
      var c1 = B64REV[s.charAt(i)], c2 = B64REV[s.charAt(i + 1)];
      if (c1 == null || c2 == null) break;
      var c3 = s.charAt(i + 2) === "=" ? null : B64REV[s.charAt(i + 2)];
      var c4 = s.charAt(i + 3) === "=" ? null : B64REV[s.charAt(i + 3)];
      out.push((c1 << 2) | (c2 >> 4));
      if (c3 != null) out.push(((c2 & 15) << 4) | (c3 >> 2));
      if (c3 != null && c4 != null) out.push(((c3 & 3) << 6) | c4);
    }
    return new Uint8Array(out);
  }

  function utf8Bytes(str) {
    var s = String(str == null ? "" : str), out = [];
    for (var i = 0; i < s.length; i++) {
      var cp = s.charCodeAt(i);
      if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.length) {
        var lo = s.charCodeAt(i + 1);
        if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); i++; }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }

  function bytesUtf8(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length;) {
      var b = bytes[i++];
      if (b < 0x80) out += String.fromCharCode(b);
      else if ((b & 0xE0) === 0xC0) out += String.fromCharCode(((b & 31) << 6) | (bytes[i++] & 63));
      else if ((b & 0xF0) === 0xE0) out += String.fromCharCode(((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
      else {
        var cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        cp -= 0x10000;
        out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 1023));
      }
    }
    return out;
  }

  function textFromLatin1(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  /* ---------- PNG 块 ---------- */

  var CRC_TABLE = null;
  function crcTable() {
    if (CRC_TABLE) return CRC_TABLE;
    CRC_TABLE = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c >>> 0;
    }
    return CRC_TABLE;
  }
  function crc32(bytes) {
    var t = crcTable(), c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function u32be(n) {
    return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  }
  function readU32(bytes, off) {
    return ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
  }
  function asciiBytes(s) { return utf8Bytes(s); }

  function makeChunk(type, data) {
    var typeBytes = asciiBytes(type);
    var body = new Uint8Array(typeBytes.length + data.length);
    body.set(typeBytes, 0); body.set(data, typeBytes.length);
    var crc = crc32(body);
    var out = new Uint8Array(4 + body.length + 4);
    out.set(u32be(data.length), 0);
    out.set(body, 4);
    out.set(u32be(crc), 4 + body.length);
    return out;
  }

  var PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  function isPngBytes(bytes) {
    if (!bytes || bytes.length < 8) return false;
    for (var i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
    return true;
  }

  function parseChunks(bytes) {
    if (!isPngBytes(bytes)) throw new Error("不是有效的 PNG 文件");
    var off = 8, chunks = [];
    while (off + 12 <= bytes.length) {
      var len = readU32(bytes, off);
      if (off + 12 + len > bytes.length) throw new Error("PNG 文件不完整");
      var type = textFromLatin1(bytes.subarray(off + 4, off + 8));
      var data = bytes.subarray(off + 8, off + 8 + len);
      chunks.push({ type: type, data: data });
      off += 12 + len;
    }
    return chunks;
  }

  function chunkText(chunks) {
    var out = {};
    var unsupported = {};
    chunks.forEach(function (ch) {
      if (ch.type === "tEXt") {
        var idx = -1;
        for (var i = 0; i < ch.data.length; i++) if (ch.data[i] === 0) { idx = i; break; }
        if (idx < 0) return;
        var key = textFromLatin1(ch.data.subarray(0, idx));
        var val = textFromLatin1(ch.data.subarray(idx + 1));
        out[key] = val;
      } else if (ch.type === "iTXt") {
        var stop = -1;
        for (var j = 0; j < ch.data.length; j++) if (ch.data[j] === 0) { stop = j; break; }
        if (stop >= 0) {
          var k = textFromLatin1(ch.data.subarray(0, stop));
          if (k === "chara" || k === "ccv3") unsupported[k] = true;
        }
      }
    });
    return { text: out, unsupported: unsupported };
  }

  function cardFromPng(bytes) {
    var chunks = parseChunks(bytes);
    var got = chunkText(chunks);
    var b64 = got.text.chara || got.text.ccv3 || "";
    if (!b64) {
      if (got.unsupported.chara || got.unsupported.ccv3) throw new Error("这张 PNG 的角色卡是压缩 iTXt 块，暂不支持读取");
      throw new Error("这张 PNG 里没有找到角色卡（缺少 chara 或 ccv3 文本块）");
    }
    var jsonText = bytesUtf8(b64ToBytes(b64));
    return parseJSON(jsonText);
  }

  /* 把角色卡写进 PNG：去掉旧的 chara/ccv3 文本块，在 IEND 前写入新的 chara（tEXt） */
  function embedInPng(card, pngBytes) {
    var chunks = parseChunks(pngBytes);
    var standard = toStandard(card);
    var payload = bytesToB64(utf8Bytes(JSON.stringify(standard)));
    var textData = new Uint8Array(5 + 1 + payload.length); // "chara" + 0 + base64
    textData.set(asciiBytes("chara"), 0);
    textData[5] = 0;
    textData.set(asciiBytes(payload), 6);
    var tEXt = makeChunk("tEXt", textData);

    var parts = [PNG_SIG];
    var inserted = false;
    chunks.forEach(function (ch) {
      var drop = false;
      if (ch.type === "tEXt") {
        var idx = -1;
        for (var i = 0; i < ch.data.length; i++) if (ch.data[i] === 0) { idx = i; break; }
        if (idx >= 0) {
          var key = textFromLatin1(ch.data.subarray(0, idx));
          if (key === "chara" || key === "ccv3") drop = true;
        }
      } else if (ch.type === "iTXt") {
        var s = -1;
        for (var j = 0; j < ch.data.length; j++) if (ch.data[j] === 0) { s = j; break; }
        if (s >= 0) {
          var k = textFromLatin1(ch.data.subarray(0, s));
          if (k === "chara" || k === "ccv3") drop = true;
        }
      }
      if (drop) return;
      if (ch.type === "IEND" && !inserted) { parts.push(tEXt); inserted = true; }
      // 重新打包 chunk（保证 CRC 正确）
      parts.push(makeChunk(ch.type, ch.data));
    });
    if (!inserted) throw new Error("PNG 缺少 IEND 块");

    var total = 0;
    parts.forEach(function (p) { total += p.length; });
    var out = new Uint8Array(total), off = 0;
    parts.forEach(function (p) { out.set(p, off); off += p.length; });
    return out;
  }

  // 1×1 透明 PNG，导出角色卡时没有头像就用它当底图
  var BLANK_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==";
  function blankPngBytes() { return b64ToBytes(BLANK_PNG_B64); }

  function dataUrlBytes(dataUrl) {
    var m = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(String(dataUrl || ""));
    if (!m) return null;
    if (m[2]) return b64ToBytes(m[3]);
    return utf8Bytes(decodeURIComponent(m[3]));
  }

  return {
    STANDARD_TEXT: STANDARD_TEXT,
    clone: clone,
    normalize: normalize,
    dataOf: dataOf,
    shiguang: shiguang,
    nameOf: nameOf,
    attachView: attachView,
    toStandard: toStandard,
    applyMacros: applyMacros,
    displayName: displayName,
    parseJSON: parseJSON,
    toJSON: toJSON,
    bytesToB64: bytesToB64,
    b64ToBytes: b64ToBytes,
    utf8Bytes: utf8Bytes,
    bytesUtf8: bytesUtf8,
    isPngBytes: isPngBytes,
    cardFromPng: cardFromPng,
    embedInPng: embedInPng,
    blankPngBytes: blankPngBytes,
    dataUrlBytes: dataUrlBytes
  };
})();
