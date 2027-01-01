/* 《拾光》自动内容加载模块（ContentLoader）
 *
 * 只负责：
 *   1. 读取自动生成的 window.SHIGUANG_CONTENT_MANIFEST
 *   2. 按类型把内容交给现有注册入口：
 *        characters        -> Game.State.importCharCard(card, { targetId })
 *        interactionEvents -> Game.ContentPacks.importPack(pack)
 *        actions           -> Game.ContentPacks.importPack(pack)
 *        stories           -> Game.StoryEngine.importPack(pack)
 *   3. 汇总发现 / 成功 / 跳过 / 失败 / 冲突，供调试面板显示
 *
 * 不实现抽取、校验、剧情执行，也不删除用户已导入的内容。
 * 外部文件删除后重新生成清单，只会让游戏下次不再自动加载它；
 * 已写入 IndexedDB 的内容仍由现有内容包管理界面启停 / 卸载。
 */
(function (global) {
  "use strict";

  var Game = global.Game = global.Game || {};
  var KEYS = ["characters", "interactionEvents", "actions", "stories"];
  var PACK_LABEL = {
    interactionEvents: "互动事件包",
    actions: "动作包",
    stories: "剧情包"
  };
  var PACK_EXPECTED = {
    interactionEvents: "interaction-events",
    actions: "actions",
    stories: "story"
  };
  var CHAR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

  function isObj(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  function clone(x) {
    if (x === undefined) return undefined;
    return JSON.parse(JSON.stringify(x));
  }

  function stableStringify(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
    var keys = Object.keys(v).sort();
    return "{" + keys.map(function (k) {
      return JSON.stringify(k) + ":" + stableStringify(v[k]);
    }).join(",") + "}";
  }

  function comparablePack(p) {
    var c = clone(p);
    if (isObj(c)) delete c.enabled;
    return stableStringify(c);
  }

  function fileStem(file) {
    var s = String(file || "");
    s = s.replace(/\\/g, "/").split("/").pop();
    s = s.replace(/\.json$/i, "");
    return s;
  }

  function emptyCounts() {
    return { characters: 0, interactionEvents: 0, actions: 0, stories: 0, total: 0 };
  }

  function makeReport(found) {
    return {
      manifestFound: !!found,
      schemaVersion: null,
      generatedAt: "",
      ok: true,
      message: "",
      discovered: emptyCounts(),
      loaded: emptyCounts(),
      skipped: emptyCounts(),
      failed: emptyCounts(),
      loadedIds: { characters: [], interactionEvents: [], actions: [], stories: [] },
      errors: [],
      warnings: []
    };
  }

  var lastReport = makeReport(false);
  lastReport.message = "尚未执行内容清单加载";
  var loadingPromise = null;

  function formatError(e) {
    if (!e) return "未知错误";
    if (typeof e === "string") return e;
    return (e && e.message) ? e.message : String(e);
  }

  function addError(report, type, file, id, code, message) {
    report.errors.push({
      type: type,
      file: file || "",
      id: id || "",
      code: code || "ERROR",
      message: message || ""
    });
    if (type in report.failed) report.failed[type] += 1;
    report.failed.total += 1;
    report.ok = false;
  }

  function addWarning(report, type, file, message) {
    report.warnings.push({ type: type, file: file || "", message: message || "" });
  }

  function codeOrMessage(res) {
    if (!res) return "没有返回结果";
    var parts = [];
    if (Array.isArray(res.errors) && res.errors.length) parts = res.errors.map(String);
    else if (res.reason) parts = [String(res.reason)];
    else if (res.message) parts = [String(res.message)];
    if (res.code) return "[" + res.code + "] " + (parts.length ? parts.join("；") : "操作失败");
    return parts.length ? parts.join("；") : "操作失败";
  }

  async function loadCharacters(entries, report) {
    var State = Game.State;
    var seenFiles = {};
    var seenIds = {};
    var dirty = false;

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var fallbackFile = "characters[" + i + "]";
      var file = isObj(entry) && typeof entry.file === "string" && entry.file ? entry.file : fallbackFile;
      if (!isObj(entry)) {
        addError(report, "characters", file, "", "INVALID_ENTRY", "角色条目必须是对象");
        continue;
      }
      if (seenFiles[file]) {
        addWarning(report, "characters", file, "Manifest 内重复文件，已跳过");
        report.skipped.characters += 1;
        report.skipped.total += 1;
        continue;
      }
      seenFiles[file] = true;

      if (!State || typeof State.importCharCard !== "function") {
        addError(report, "characters", file, "", "MODULE_MISSING", "State 模块未加载");
        continue;
      }
      var card = entry.card;
      var rawId = (typeof entry.id === "string" && entry.id.trim()) ? entry.id.trim() : "";
      if (!rawId && isObj(card) && typeof card.id === "string") rawId = card.id.trim();
      if (!rawId) rawId = fileStem(file);
      var id = rawId;
      if (!CHAR_ID_RE.test(id)) {
        addError(report, "characters", file, id, "INVALID_ID", "角色 id 不合法：" + id);
        continue;
      }
      if (id === "player" || id === "narrator" || (State.isBuiltinChar && State.isBuiltinChar(id))) {
        addError(report, "characters", file, id, "ID_CONFLICT", "角色 id「" + id + "」与内置/保留角色冲突，已忽略");
        continue;
      }
      if (seenIds[id]) {
        addError(report, "characters", file, id, "DUPLICATE_ID", "Manifest 内角色 id 重复：「" + id + "」与 " + seenIds[id]);
        continue;
      }
      seenIds[id] = file;

      if (!isObj(card)) {
        addError(report, "characters", file, id, "INVALID_CARD", "缺少角色卡对象（card）");
        continue;
      }
      var std;
      try {
        std = Game.CCard.toStandard(card);
      } catch (e) {
        addError(report, "characters", file, id, "INVALID_CARD", "角色卡格式不对：" + formatError(e));
        continue;
      }
      if (!std || !std.data || !String(std.data.name || "").trim()) {
        addError(report, "characters", file, id, "INVALID_CARD", "角色卡缺少名字（data.name）");
        continue;
      }

      if (State.isCustomChar && State.isCustomChar(id)) {
        var existing = null;
        try { existing = State.exportCharCard(id); } catch (e) { existing = null; }
        if (existing && stableStringify(existing) === stableStringify(std)) {
          report.skipped.characters += 1;
          report.skipped.total += 1;
          continue;
        }
        addError(report, "characters", file, id, "ID_CONFLICT", "已存在同 ID 角色卡「" + id + "」，保留现有数据，未自动覆盖");
        continue;
      }

      try {
        var res = State.importCharCard(card, { targetId: id });
        if (!res || !res.ok) {
          addError(report, "characters", file, id, "IMPORT_FAILED", codeOrMessage(res));
          continue;
        }
      } catch (e) {
        addError(report, "characters", file, id, "IMPORT_FAILED", "导入角色卡失败：" + formatError(e));
        continue;
      }
      report.loaded.characters += 1;
      report.loaded.total += 1;
      report.loadedIds.characters.push(id);
      dirty = true;
    }

    if (dirty) {
      try {
        if (State.save) State.save();
        if (State.flush) await State.flush();
      } catch (e) {
        addWarning(report, "characters", "content-manifest.js", "角色卡已加载到内存，但保存存档时出错：" + formatError(e));
      }
    }
  }

  async function loadPacks(typeKey, entries, report) {
    var api = typeKey === "stories" ? Game.StoryEngine : Game.ContentPacks;
    var expected = PACK_EXPECTED[typeKey];
    var label = PACK_LABEL[typeKey];
    var seenFiles = {};
    var seenIds = {};

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var fallbackFile = typeKey + "[" + i + "]";
      var file = isObj(entry) && typeof entry.file === "string" && entry.file ? entry.file : fallbackFile;
      if (!isObj(entry)) {
        addError(report, typeKey, file, "", "INVALID_ENTRY", label + "条目必须是对象");
        continue;
      }
      if (seenFiles[file]) {
        addWarning(report, typeKey, file, "Manifest 内重复文件，已跳过");
        report.skipped[typeKey] += 1;
        report.skipped.total += 1;
        continue;
      }
      seenFiles[file] = true;

      if (!api || typeof api.previewImport !== "function" || typeof api.importPack !== "function") {
        addError(report, typeKey, file, "", "MODULE_MISSING", (typeKey === "stories" ? "StoryEngine" : "ContentPacks") + " 模块未加载");
        continue;
      }
      var pack = entry.pack;
      if (!isObj(pack)) {
        addError(report, typeKey, file, "", "INVALID_PACK", "缺少内容包对象（pack）");
        continue;
      }
      var packId = typeof pack.packId === "string" ? pack.packId.trim() : "";
      if (packId && seenIds[packId]) {
        addError(report, typeKey, file, packId, "DUPLICATE_ID", "Manifest 内 packId 重复：「" + packId + "」与 " + seenIds[packId]);
        continue;
      }
      if (packId) seenIds[packId] = file;

      if (packId.indexOf("builtin.") === 0) {
        addError(report, typeKey, file, packId, "ID_CONFLICT", "packId 不能以 builtin. 开头（系统保留）");
        continue;
      }

      var pv;
      try {
        pv = await api.previewImport(pack);
      } catch (e) {
        addError(report, typeKey, file, packId, "VALIDATION_ERROR", "校验失败：" + formatError(e));
        continue;
      }
      if (!pv || !pv.ok) {
        var perr = pv ? codeOrMessage(pv) : "校验失败";
        addError(report, typeKey, file, packId, "VALIDATION_FAILED", perr);
        continue;
      }
      if (expected !== "story" && pv.packType && pv.packType !== expected) {
        addError(report, typeKey, file, packId, "TYPE_MISMATCH", "内容类型不匹配：此目录要求 " + expected + "，实际为 " + pv.packType);
        continue;
      }
      packId = pv.packId || packId || "";

      var existing = null;
      try { existing = api.getPack(packId); } catch (e) { existing = null; }
      if (existing) {
        var incomingCanon = null;
        try { incomingCanon = api.canonicalizePack(pack); } catch (e) { incomingCanon = null; }
        if (incomingCanon && comparablePack(incomingCanon) === comparablePack(existing)) {
          report.skipped[typeKey] += 1;
          report.skipped.total += 1;
          continue;
        }
        addError(report, typeKey, file, packId, "ID_CONFLICT", "已存在同 packId 的内容包「" + packId + "」，保留现有数据，未自动覆盖；如确认要更新，请在游戏内容包管理中手动导入替换");
        continue;
      }

      try {
        var res = await api.importPack(pack);
        if (!res || !res.ok) {
          addError(report, typeKey, file, packId, (res && res.code) || "IMPORT_FAILED", codeOrMessage(res));
          continue;
        }
      } catch (e) {
        addError(report, typeKey, file, packId, "IMPORT_FAILED", "导入内容包失败：" + formatError(e));
        continue;
      }
      report.loaded[typeKey] += 1;
      report.loaded.total += 1;
      report.loadedIds[typeKey].push(packId);
    }
  }

  async function load(manifest, opts) {
    opts = opts || {};
    var m = arguments.length >= 1 ? manifest : global.SHIGUANG_CONTENT_MANIFEST;
    var report = makeReport(isObj(m));
    if (!isObj(m)) {
      report.ok = true;
      report.manifestFound = false;
      report.message = "未找到 content-manifest.js（或 window.SHIGUANG_CONTENT_MANIFEST）。可在项目根目录运行 python tools/build-content-manifest.py 生成后再刷新页面。";
      lastReport = report;
      return clone(report);
    }
    report.generatedAt = typeof m.generatedAt === "string" ? m.generatedAt : "";
    report.schemaVersion = m.schemaVersion;
    if (m.schemaVersion !== 1) {
      addError(report, "manifest", "content-manifest.js", "", "UNSUPPORTED_SCHEMA", "不支持的清单版本 schemaVersion=" + String(m.schemaVersion) + "（需要 1）");
      lastReport = report;
      return clone(report);
    }

    for (var i = 0; i < KEYS.length; i++) {
      var key = KEYS[i];
      if (m[key] == null) {
        m[key] = [];
      } else if (!Array.isArray(m[key])) {
        addError(report, key, "content-manifest.js", "", "INVALID_SECTION", key + " 必须是数组");
        m[key] = [];
      }
      report.discovered[key] = m[key].length;
      report.discovered.total += m[key].length;
    }

    try {
      await loadCharacters(m.characters, report);
    } catch (e) {
      addError(report, "characters", "content-manifest.js", "", "LOAD_FAILED", "加载角色卡时出错：" + formatError(e));
    }
    for (var j = 0; j < KEYS.length; j++) {
      var k = KEYS[j];
      if (k === "characters") continue;
      try {
        await loadPacks(k, m[k], report);
      } catch (e) {
        addError(report, k, "content-manifest.js", "", "LOAD_FAILED", "加载" + PACK_LABEL[k] + "时出错：" + formatError(e));
      }
    }
    report.ok = report.errors.length === 0;
    report.message = report.ok
      ? ("自动内容清单加载完成：新增 " + report.loaded.total + " 项，跳过 " + report.skipped.total + " 项")
      : ("自动内容清单加载完成，但有 " + report.errors.length + " 个问题未加载，详情见调试面板");
    lastReport = report;
    return clone(report);
  }

  function status() {
    return clone(lastReport);
  }

  Game.ContentLoader = {
    load: load,
    status: status
  };
})(typeof window !== "undefined" ? window : globalThis);
