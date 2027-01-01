/* 《拾光》自动内容加载模块（ContentLoader）
 *
 * 只负责：
 *   1. 读取自动生成的清单：
 *        云端基础空清单   content-manifest.js       -> window.SHIGUANG_CONTENT_MANIFEST
 *        本地完整清单     content-manifest.local.js -> window.SHIGUANG_CONTENT_MANIFEST_LOCAL（Git 忽略）
 *      无参调用时合并两份清单；传入 manifest 时直接加载该清单（测试/兼容入口）。
 *   2. 按类型把内容交给现有注册入口：
 *        places            -> GameData.registerPlace(place) 合并进统一注册表 GameData.places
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
  var KEYS = ["characters", "places", "interactionEvents", "actions", "stories"];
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
  var PLACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  var SOURCE_BASE = "content-manifest.js";
  var SOURCE_LOCAL = "content-manifest.local.js";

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
    return { characters: 0, places: 0, interactionEvents: 0, actions: 0, stories: 0, total: 0 };
  }

  function makeReport(found) {
    return {
      manifestFound: !!found,
      localManifestFound: false,
      schemaVersion: null,
      generatedAt: "",
      sources: [],
      ok: true,
      message: "",
      discovered: emptyCounts(),
      loaded: emptyCounts(),
      skipped: emptyCounts(),
      failed: emptyCounts(),
      loadedIds: { characters: [], places: [], interactionEvents: [], actions: [], stories: [] },
      errors: [],
      warnings: []
    };
  }

  var lastReport = makeReport(false);
  lastReport.message = "尚未执行内容清单加载";
  /* 启动时 main.js 会先调用 preloadPlaces() 注册地点，再让现有 ContentPacks.load() 校验已安装的事件/动作包；
   * 完整 load() 随后消费这份缓存，保留地点“发现/成功加载”的真实计数且不重复注册。 */
  var preloadedBoot = null;

  /* 内置地点 id 快照：加载模块执行时 data/places.js 已经加载；之后由清单追加的地点都算本地地点。 */
  var builtinPlaceIds = {};
  (function snapshotBuiltinPlaces() {
    var list = (global.GameData && Array.isArray(global.GameData.places)) ? global.GameData.places : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && typeof list[i].id === "string" && list[i].id) builtinPlaceIds[list[i].id] = true;
    }
  })();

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

  function addWarning(report, type, file, message, code) {
    report.warnings.push({ type: type, file: file || "", code: code || "", message: message || "" });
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

  /* ---------- 地点：轻量校验 + 规范化（完整字段原样保留） ---------- */

  function normalizePlace(raw) {
    var errors = [];
    if (!isObj(raw)) return { ok: false, errors: ["地点必须是 JSON 对象"], id: "", place: null };
    if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须是 1");
    var id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) errors.push("地点缺少 id");
    else if (!PLACE_ID_RE.test(id)) errors.push("地点 id 不合法（需为 1~64 位字母/数字/下划线/短横线）：" + id);
    var name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) errors.push("地点缺少 name");
    ["description", "category", "ambient"].forEach(function (field) {
      if (raw[field] != null && typeof raw[field] !== "string") errors.push(field + " 必须是字符串");
    });
    if (raw.map != null) {
      if (!isObj(raw.map)) errors.push("map 必须是对象");
      else {
        if (raw.map.region != null && typeof raw.map.region !== "string") errors.push("map.region 必须是字符串");
        ["x", "y"].forEach(function (axis) {
          if (raw.map[axis] != null) {
            var val = raw.map[axis];
            if (typeof val !== "number" || !isFinite(val)) errors.push("map." + axis + " 必须是数字");
            else if (val < 0 || val > 1) errors.push("map." + axis + " 必须在 0~1 之间");
          }
        });
      }
    }
    if (raw.tags != null) {
      if (!Array.isArray(raw.tags) || raw.tags.some(function (t) { return typeof t !== "string"; })) errors.push("tags 必须是字符串数组");
    }
    if (raw.extensions != null && !isObj(raw.extensions)) errors.push("extensions 必须是对象");
    if (errors.length) return { ok: false, errors: errors, id: id, place: null };
    var place = clone(raw);
    place.id = id;
    place.name = name;
    if (place.ambient == null && typeof place.description === "string") place.ambient = place.description;
    return { ok: true, errors: [], id: id, place: place };
  }

  function findPlaceIndex(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return i;
    return -1;
  }

  function loadPlaces(entries, report) {
    var Gd = global.GameData;
    if (!Gd || !Array.isArray(Gd.places)) {
      addError(report, "places", SOURCE_BASE, "", "MODULE_MISSING", "GameData.places 注册表未加载");
      return;
    }
    var seenFiles = {};
    var seenIds = {};

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var fallbackFile = "places[" + i + "]";
      var file = isObj(entry) && typeof entry.file === "string" && entry.file ? entry.file : fallbackFile;
      if (!isObj(entry)) {
        addError(report, "places", file, "", "INVALID_ENTRY", "地点条目必须是对象");
        continue;
      }
      if (seenFiles[file]) {
        addWarning(report, "places", file, "Manifest 内重复文件，已跳过", "DUPLICATE_FILE");
        report.skipped.places += 1;
        report.skipped.total += 1;
        continue;
      }
      seenFiles[file] = true;

      var norm = normalizePlace(entry.place);
      var id = norm.id || ((typeof entry.id === "string" && entry.id.trim()) ? entry.id.trim() : "");
      if (!norm.ok) {
        addError(report, "places", file, id, "INVALID_PLACE", norm.errors.join("；"));
        continue;
      }
      id = norm.id;

      if (builtinPlaceIds[id]) {
        addError(report, "places", file, id, "ID_CONFLICT", "地点 id「" + id + "」与内置地点冲突，已忽略");
        continue;
      }
      if (seenIds[id]) {
        addError(report, "places", file, id, "DUPLICATE_ID", "Manifest 内地点 id 重复：「" + id + "」与 " + seenIds[id]);
        continue;
      }
      seenIds[id] = file;

      var existingIdx = findPlaceIndex(Gd.places, id);
      if (existingIdx >= 0) {
        var existingNorm = normalizePlace(Gd.places[existingIdx]);
        if (existingNorm.ok && stableStringify(existingNorm.place) === stableStringify(norm.place)) {
          report.skipped.places += 1;
          report.skipped.total += 1;
          continue;
        }
        addError(report, "places", file, id, "ID_CONFLICT", "已存在同 ID 地点「" + id + "」，保留现有数据，未自动覆盖");
        continue;
      }

      try {
        if (typeof Gd.registerPlace === "function") {
          var reg = Gd.registerPlace(norm.place);
          if (!reg || reg.ok === false) {
            addError(report, "places", file, id, "ID_CONFLICT", (reg && reg.reason) || "地点注册失败");
            continue;
          }
        } else {
          if (findPlaceIndex(Gd.places, id) >= 0) {
            addError(report, "places", file, id, "ID_CONFLICT", "已存在同 ID 地点「" + id + "」，保留现有数据，未自动覆盖");
            continue;
          }
          Gd.places.push(norm.place);
        }
      } catch (e) {
        addError(report, "places", file, id, "IMPORT_FAILED", "注册地点失败：" + formatError(e));
        continue;
      }
      report.loaded.places += 1;
      report.loaded.total += 1;
      report.loadedIds.places.push(id);
    }
  }

  /* ---------- 角色卡 / 内容包（沿用原有注册入口） ---------- */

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
        addWarning(report, "characters", file, "Manifest 内重复文件，已跳过", "DUPLICATE_FILE");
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
      if (id === "player" || id === "narrator" || id === "narrator.system" || (State.isBuiltinChar && State.isBuiltinChar(id))) {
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
        addWarning(report, "characters", SOURCE_LOCAL, "角色卡已加载到内存，但保存存档时出错：" + formatError(e), "SAVE_WARNING");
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
        addWarning(report, typeKey, file, "Manifest 内重复文件，已跳过", "DUPLICATE_FILE");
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

  /* ---------- 清单合并 / 启动入口 ---------- */

  function emptyCombined() {
    return { schemaVersion: 1, generatedAt: "", characters: [], places: [], interactionEvents: [], actions: [], stories: [] };
  }

  function mergeSource(m, sourceName, report, combined) {
    if (!isObj(m)) {
      addError(report, "manifest", sourceName, "", "INVALID_MANIFEST", "清单必须是对象");
      return false;
    }
    report.sources.push(sourceName);
    if (report.schemaVersion == null) report.schemaVersion = m.schemaVersion;
    if (typeof m.generatedAt === "string" && m.generatedAt) report.generatedAt = m.generatedAt;
    if (m.schemaVersion !== 1) {
      addError(report, "manifest", sourceName, "", "UNSUPPORTED_SCHEMA", "不支持的清单版本 schemaVersion=" + String(m.schemaVersion) + "（需要 1）");
      return false;
    }
    for (var i = 0; i < KEYS.length; i++) {
      var key = KEYS[i];
      if (m[key] == null) continue;
      if (!Array.isArray(m[key])) {
        addError(report, key, sourceName, "", "INVALID_SECTION", key + " 必须是数组");
        continue;
      }
      combined[key] = combined[key].concat(m[key]);
    }
    return true;
  }

  function readAutoSources(report, combined) {
    var base = global.SHIGUANG_CONTENT_MANIFEST;
    var local = global.SHIGUANG_CONTENT_MANIFEST_LOCAL;
    var hasBase = isObj(base);
    var hasLocal = isObj(local);
    report.manifestFound = hasBase || hasLocal;
    report.localManifestFound = hasLocal;
    if (!report.manifestFound) {
      report.ok = true;
      report.message = "未找到 content-manifest.js / content-manifest.local.js。可在项目根目录运行 python tools/build-content-manifest.py 生成本地清单后再刷新页面。";
      return false;
    }
    if (hasBase) mergeSource(base, SOURCE_BASE, report, combined);
    else addWarning(report, "manifest", SOURCE_BASE, "未找到云端基础清单 content-manifest.js，已使用本地清单启动", "BASE_MISSING");
    if (hasLocal) mergeSource(local, SOURCE_LOCAL, report, combined);
    else if (global.SHIGUANG_CONTENT_LOCAL_LOAD_ERROR) {
      addWarning(report, "manifest", SOURCE_LOCAL, "本地清单 content-manifest.local.js 未找到或无法解析（首次克隆/未生成时属正常），已仅使用基础清单", "LOCAL_MISSING");
    } else {
      addWarning(report, "manifest", SOURCE_LOCAL, "尚未生成本地清单 content-manifest.local.js，已仅使用基础清单；放入内容后运行 python tools/build-content-manifest.py 即可自动加载", "LOCAL_MISSING");
    }
    return true;
  }

  /* 启动预加载阶段：只合并清单并注册地点（不含角色/内容包），让现有 ContentPacks.load() 在启动时
   * 校验已安装的事件/动作包也能读到完整地点表。不要在 place 校验前调用 ContentPacks.load()。 */
  async function preloadPlaces() {
    if (preloadedBoot) return clone(preloadedBoot.report);
    var report = makeReport(false);
    var combined = emptyCombined();
    if (!readAutoSources(report, combined)) {
      lastReport = report;
      return clone(report);
    }
    report.discovered.places = combined.places.length;
    report.discovered.total += combined.places.length;
    try {
      await loadPlaces(combined.places, report);
    } catch (e) {
      addError(report, "places", SOURCE_BASE, "", "LOAD_FAILED", "加载地点时出错：" + formatError(e));
    }
    report.ok = report.errors.length === 0;
    report.message = "地点预注册完成：新增 " + report.loaded.places + " 个，跳过 " + report.skipped.places + " 个";
    preloadedBoot = { report: report, combined: combined };
    lastReport = report;
    return clone(report);
  }

  async function load(manifest, opts) {
    opts = opts || {};
    var explicit = arguments.length >= 1;
    var report;
    var combined;
    var skipPlaces = false;

    if (!explicit && preloadedBoot) {
      report = clone(preloadedBoot.report);
      combined = preloadedBoot.combined;
      preloadedBoot = null;
      skipPlaces = true;
    } else {
      report = makeReport(false);
      combined = emptyCombined();
      if (explicit) {
        if (!isObj(manifest)) {
          report.ok = true;
          report.manifestFound = false;
          report.message = "未找到 content-manifest.js（或 window.SHIGUANG_CONTENT_MANIFEST）。可在项目根目录运行 python tools/build-content-manifest.py 生成本地清单后再刷新页面。";
          lastReport = report;
          return clone(report);
        }
        report.manifestFound = true;
        mergeSource(manifest, SOURCE_BASE, report, combined);
      } else {
        if (!readAutoSources(report, combined)) {
          lastReport = report;
          return clone(report);
        }
      }
    }

    report.discovered = emptyCounts();
    for (var i = 0; i < KEYS.length; i++) {
      var key = KEYS[i];
      report.discovered[key] = combined[key].length;
      report.discovered.total += combined[key].length;
    }

    /* 关键顺序：地点已在 preloadPlaces() 或这里最先注册完，才注册角色与内容包；
     * main.js 在本函数之后才运行 Scheduler.validate() 校验日程/事件地点引用。 */
    if (!skipPlaces) {
      try {
        await loadPlaces(combined.places, report);
      } catch (e) {
        addError(report, "places", SOURCE_BASE, "", "LOAD_FAILED", "加载地点时出错：" + formatError(e));
      }
    }
    try {
      await loadCharacters(combined.characters, report);
    } catch (e) {
      addError(report, "characters", SOURCE_BASE, "", "LOAD_FAILED", "加载角色卡时出错：" + formatError(e));
    }
    var packKeys = ["interactionEvents", "actions", "stories"];
    for (var j = 0; j < packKeys.length; j++) {
      var k = packKeys[j];
      try {
        await loadPacks(k, combined[k], report);
      } catch (e) {
        addError(report, k, SOURCE_BASE, "", "LOAD_FAILED", "加载" + PACK_LABEL[k] + "时出错：" + formatError(e));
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
    preloadPlaces: preloadPlaces,
    status: status
  };
})(typeof window !== "undefined" ? window : globalThis);
