/* 世界状态系统（WorldState）
 *
 * 职责：
 *   - 数据驱动的字段注册表（data/world-fields.js + 旧 rules.playerStats / characterStats 自动适配）
 *   - 统一读取、条件判断、严格校验的修改、批量事务、修改历史
 *   - 模型上下文安全过滤、穿着/装备结构化接口
 *   - 双池（事件/动作）状态条件与评分参考字段计算
 *
 * 数据所有权（重要）：
 *   - 旧字段仍以原位置为唯一权威：playerStats.*、charStats[id].affection/trust、
 *     state.day、state.slotIndex、state.place；本模块只通过适配器映射，不复制一份。
 *   - 新字段写入 state.worldState.values；角色扩展写入 state.worldState.characters；
 *     剧情全局标记写入 state.worldState.flags；结构化穿着写入 state.worldState.outfit。
 *   - 禁止 eval / new Function；条件只支持白名单操作符。
 */
window.Game = window.Game || {};

Game.WorldState = (function () {
  "use strict";

  var VERSION = 1;
  var MAX_HISTORY = 500;
  var MAX_DEPTH = 8;
  var MAX_NODES = 64;
  var MAX_EFFECTS = 64;
  var MAX_LIST = 100;
  var MAX_CONFIG_DEPTH = 6;
  var SLOT_ORDER = ["morning", "noon", "evening"];
  var DANGEROUS_KEYS = { "__proto__": true, "prototype": true, "constructor": true };

  var TYPES = ["number", "integer", "boolean", "string", "enum", "date", "time", "object", "array"];
  var TYPE_ALIASES = { text: "string", tags: "array", bool: "boolean" };
  var ROLES = ["system", "story", "scheduler", "event", "action", "model"];
  var OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains", "exists"];
  var SCOPES = ["player", "characterRelationship", "character", "world", "story", "custom"];
  var STORAGE_TYPES = ["playerStat", "charStat", "coreDay", "coreSlot", "corePlace", "derived", "worldValue", "worldCharacter", "outfit", "flags"];

  var registry = null;

  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isPlainObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function clone(v) {
    if (v === undefined) return undefined;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  }
  function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b) return false;
    if (a == null || b == null) return a === b;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    if (typeof a === "object") {
      var ka = Object.keys(a), kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (var j = 0; j < ka.length; j++) {
        if (!hasOwn(b, ka[j]) || !deepEqual(a[ka[j]], b[ka[j]])) return false;
      }
      return true;
    }
    return false;
  }
  function finiteNum(v) { return typeof v === "number" && isFinite(v); }
  function isInt(v) { return finiteNum(v) && Math.floor(v) === v; }
  function isPrimitive(v) { return v === null || typeof v === "string" || typeof v === "boolean" || finiteNum(v); }
  function makeErr(code, message, extra) {
    var e = { code: code, message: message };
    if (extra) for (var k in extra) if (hasOwn(extra, k)) e[k] = extra[k];
    return e;
  }
  function fail(code, message, extra) { return { ok: false, error: makeErr(code, message, extra) }; }
  function pad2(n) { return n < 10 ? "0" + n : String(n); }
  function validId(id) { return typeof id === "string" && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(id); }
  function validFlagKey(k) { return typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k) && !DANGEROUS_KEYS[k]; }
  function validCharIdPart(p) { return typeof p === "string" && p.length > 0 && p.length <= 64 && /^[^\[\]\.\s]+$/.test(p) && !DANGEROUS_KEYS[p]; }
  function validItemId(p) { return typeof p === "string" && /^[A-Za-z0-9_:-]{1,64}$/.test(p); }
  function getRules() { return (window.GameData && GameData.rules) || {}; }
  function getSlotClock(slot) {
    var map = (window.GameData && GameData.worldSlotClock) || {};
    return typeof map[slot] === "string" ? map[slot] : "";
  }
  function slotNameOfIndex(idx) { return SLOT_ORDER[idx] || SLOT_ORDER[0]; }

  /* ============================ 字段注册表 ============================ */

  function normalizeType(t) {
    if (t == null || t === "") return "string";
    var v = TYPE_ALIASES[t] || t;
    return TYPES.indexOf(v) >= 0 ? v : null;
  }

  function normalizeDefaultByType(type, rawDefault, options) {
    if (rawDefault !== undefined) return clone(rawDefault);
    if (type === "number" || type === "integer") return 0;
    if (type === "boolean") return false;
    if (type === "string" || type === "date" || type === "time") return "";
    if (type === "enum") return options && options.length ? options[0] : "";
    if (type === "array") return [];
    if (type === "object") return {};
    return "";
  }

  function isLeapYear(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
  function validDateString(v) {
    if (typeof v !== "string") return false;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return false;
    var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1) return false;
    var days = [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= days[mo - 1];
  }
  function validTimeString(v) {
    if (typeof v !== "string") return false;
    var m = /^(\d{2}):(\d{2})$/.exec(v);
    if (!m) return false;
    return Number(m[1]) <= 23 && Number(m[2]) <= 59;
  }

  function validateDepth(v, maxDepth, depth) {
    if (depth > maxDepth) return "嵌套层级超过上限 " + maxDepth;
    if (v == null || typeof v === "string" || typeof v === "boolean" || finiteNum(v)) return null;
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) {
        var e = validateDepth(v[i], maxDepth, depth + 1);
        if (e) return e;
      }
      return null;
    }
    if (typeof v === "object") {
      var ks = Object.keys(v);
      for (var j = 0; j < ks.length; j++) {
        if (DANGEROUS_KEYS[ks[j]]) return "包含非法键名 " + ks[j];
        var err = validateDepth(v[ks[j]], maxDepth, depth + 1);
        if (err) return err;
      }
      return null;
    }
    return "包含不可序列化的值";
  }

  function validateFieldValue(field, value) {
    var t = field.type;
    if (t === "number") {
      if (!finiteNum(value)) return field.name + " 必须是数字";
      if (field.min != null && value < field.min) return field.name + " 不能小于 " + field.min;
      if (field.max != null && value > field.max) return field.name + " 不能大于 " + field.max;
      return null;
    }
    if (t === "integer") {
      if (!isInt(value)) return field.name + " 必须是整数";
      if (field.min != null && value < field.min) return field.name + " 不能小于 " + field.min;
      if (field.max != null && value > field.max) return field.name + " 不能大于 " + field.max;
      return null;
    }
    if (t === "boolean") return typeof value === "boolean" ? null : field.name + " 必须是布尔值";
    if (t === "string") {
      if (typeof value !== "string") return field.name + " 必须是字符串";
      if (field.maxLength != null && value.length > field.maxLength) return field.name + " 长度不能超过 " + field.maxLength;
      return null;
    }
    if (t === "enum") {
      if (field.options.indexOf(value) < 0) return field.name + " 不在可选值：" + field.options.join(" / ");
      return null;
    }
    if (t === "date") return validDateString(value) ? null : field.name + " 必须是 YYYY-MM-DD 合法日期";
    if (t === "time") return validTimeString(value) ? null : field.name + " 必须是 HH:mm 合法时间";
    if (t === "array") {
      if (!Array.isArray(value)) return field.name + " 必须是数组";
      if (field.maxItems != null && value.length > field.maxItems) return field.name + " 最多 " + field.maxItems + " 项";
      if (field.itemType) {
        for (var i = 0; i < value.length; i++) {
          var bad = validateScalarByType(field.itemType, value[i], field.itemOptions);
          if (bad) return field.name + " 第 " + (i + 1) + " 项：" + bad;
        }
      }
      var de = validateDepth(value, MAX_DEPTH, 0);
      return de ? field.name + "：" + de : null;
    }
    if (t === "object") {
      if (!isPlainObj(value)) return field.name + " 必须是对象";
      var e = validateDepth(value, MAX_DEPTH, 0);
      return e ? field.name + "：" + e : null;
    }
    return "不支持的字段类型";
  }

  function validateScalarByType(type, v, options) {
    var t = normalizeType(type);
    if (!t) return "未知类型";
    if (t === "number") return finiteNum(v) ? null : "必须是数字";
    if (t === "integer") return isInt(v) ? null : "必须是整数";
    if (t === "boolean") return typeof v === "boolean" ? null : "必须是布尔值";
    if (t === "string") return typeof v === "string" ? null : "必须是字符串";
    if (t === "enum") return options && options.indexOf(v) >= 0 ? null : "不在可选值内";
    if (t === "date") return validDateString(v) ? null : "日期格式必须为 YYYY-MM-DD";
    if (t === "time") return validTimeString(v) ? null : "时间格式必须为 HH:mm";
    if (t === "array") return Array.isArray(v) ? null : "必须是数组";
    if (t === "object") return isPlainObj(v) ? null : "必须是对象";
    return null;
  }

  function normalizeFieldDef(raw) {
    if (!isPlainObj(raw)) return { ok: false, error: "字段定义必须是对象" };
    var id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!validId(id)) return { ok: false, error: "字段 id 非法：" + String(raw.id) };
    var scope = raw.scope || (id.indexOf("player.") === 0 ? "player" :
      (id.indexOf("relationship.") === 0 ? "characterRelationship" :
        (id.indexOf("character.") === 0 ? "character" :
          (id.indexOf("world.") === 0 ? "world" : (id.indexOf("story.") === 0 ? "story" : "custom")))));
    if (SCOPES.indexOf(scope) < 0) return { ok: false, error: id + " 的 scope 非法：" + scope };
    var type = normalizeType(raw.type);
    if (!type) return { ok: false, error: id + " 的类型非法：" + String(raw.type) };

    var options = null, optionLabels = null;
    if (type === "enum") {
      if (!Array.isArray(raw.options) || !raw.options.length) return { ok: false, error: id + " 是 enum，必须提供非空 options" };
      for (var i = 0; i < raw.options.length; i++) {
        if (!isPrimitive(raw.options[i]) || raw.options[i] === null) return { ok: false, error: id + " 的 options 只能包含字符串/数字/布尔值" };
      }
      options = raw.options.slice();
      optionLabels = isPlainObj(raw.optionLabels) ? clone(raw.optionLabels) : {};
    }

    var min = null, max = null;
    if (type === "number" || type === "integer") {
      if (raw.min != null) {
        if (!finiteNum(raw.min)) return { ok: false, error: id + " 的 min 必须是数字" };
        min = raw.min;
      }
      if (raw.max != null) {
        if (!finiteNum(raw.max)) return { ok: false, error: id + " 的 max 必须是数字" };
        max = raw.max;
      }
      if (min != null && max != null && min > max) return { ok: false, error: id + " 的 min 不能大于 max" };
    }

    var writeRoles;
    if (Array.isArray(raw.writeRoles)) {
      writeRoles = [];
      for (var r = 0; r < raw.writeRoles.length; r++) {
        var role = raw.writeRoles[r];
        if (role === "model") continue; // model 永远不能直接写
        if (ROLES.indexOf(role) < 0) return { ok: false, error: id + " 的 writeRoles 含未知来源：" + String(role) };
        if (writeRoles.indexOf(role) < 0) writeRoles.push(role);
      }
    } else {
      writeRoles = ["system"];
      if (raw.allowStoryModify === true) writeRoles.push("story");
    }
    if (raw.allowStoryModify === true && writeRoles.indexOf("story") < 0) writeRoles.push("story");
    // 阶段 C：专属剧情节点/选项/交互的正式 effects 必须能事务性修改地点/时段/天数；
    // 仅开放这三个核心存储字段给 story 来源，且仍走统一的 validateEffect / applyEffects 事务与回滚。
    var coreStorageType = (isPlainObj(raw.storage) && raw.storage.type) ? raw.storage.type : "";
    if ((coreStorageType === "coreDay" || coreStorageType === "coreSlot" || coreStorageType === "corePlace") && writeRoles.indexOf("story") < 0) {
      writeRoles.push("story");
    }
    if (writeRoles.indexOf("system") < 0) writeRoles.unshift("system");

    var visibility = raw.modelVisibleTo !== undefined ? raw.modelVisibleTo : "*";
    if (visibility !== "*" && visibility !== "self" && !Array.isArray(visibility)) visibility = "*";
    if (Array.isArray(visibility)) visibility = visibility.filter(function (x) { return typeof x === "string"; });

    var aliases = [];
    if (Array.isArray(raw.aliases)) {
      raw.aliases.forEach(function (a) {
        if (typeof a === "string" && a.trim() && a.trim() !== id && !validId(a.trim())) return;
        if (typeof a === "string" && a.trim() && aliases.indexOf(a.trim()) < 0) aliases.push(a.trim());
      });
    }

    var def = {
      id: id,
      name: typeof raw.name === "string" && raw.name ? raw.name : id,
      scope: scope,
      category: typeof raw.category === "string" && raw.category ? raw.category : scope,
      type: type,
      default: normalizeDefaultByType(type, raw.default, options),
      min: min,
      max: max,
      unit: typeof raw.unit === "string" ? raw.unit : "",
      options: options,
      optionLabels: optionLabels,
      itemType: raw.itemType ? normalizeType(raw.itemType) : null,
      itemOptions: Array.isArray(raw.itemOptions) ? raw.itemOptions.slice() : null,
      maxItems: isInt(raw.maxItems) && raw.maxItems > 0 ? raw.maxItems : null,
      maxLength: isInt(raw.maxLength) && raw.maxLength > 0 ? raw.maxLength : null,
      description: typeof raw.description === "string" ? raw.description : "",
      readOnly: raw.readOnly === true,
      protected: raw.protected === true,
      virtual: raw.virtual === true || (isPlainObj(raw.storage) && raw.storage.type === "outfit"),
      openNamespace: raw.openNamespace === true,
      writeRoles: writeRoles,
      allowModelRead: raw.modelReadable === true,
      promptDisplay: raw.promptDisplay === true,
      modelVisibleTo: visibility,
      modelFormat: raw.modelFormat === "natural" || !raw.modelFormat ? "natural" : raw.modelFormat,
      allowModelSuggest: raw.modelSuggestable === true,
      eventScoring: raw.eventScoring === true,
      actionScoring: raw.actionScoring === true,
      aliases: aliases,
      pathTemplate: typeof raw.pathTemplate === "string" && raw.pathTemplate ? raw.pathTemplate : id,
      storage: isPlainObj(raw.storage) ? clone(raw.storage) : { type: "worldValue" }
    };
    if (!def.storage || STORAGE_TYPES.indexOf(def.storage.type) < 0) return { ok: false, error: id + " 的 storage.type 非法" };
    if (def.storage.type === "playerStat" || def.storage.type === "charStat" || def.storage.type === "worldCharacter") {
      if (typeof def.storage.key !== "string" || !def.storage.key) return { ok: false, error: id + " 缺少 storage.key" };
    }
    if (def.storage.type === "derived" && def.storage.key !== "slotClock") {
      return { ok: false, error: id + " 的派生字段 key 仅支持 slotClock" };
    }
    if (def.virtual && def.storage.type !== "outfit") return { ok: false, error: id + " virtual 仅支持穿着对象" };

    var defaultErr = validateFieldValue(def, def.default);
    if (defaultErr) return { ok: false, error: id + " 的默认值非法：" + defaultErr };
    return { ok: true, field: def };
  }

  function legacyRuleDefault(rule) {
    if (!rule || typeof rule !== "object") return "";
    if (rule.type === "tags") return Array.isArray(rule.default) ? rule.default.slice() : [];
    if (rule.type === "bool") return rule.default === true;
    if (rule.type === "number") return finiteNum(rule.default) ? rule.default : 0;
    return typeof rule.default === "string" ? rule.default : "";
  }

  function legacyPlayerField(key, rule, override) {
    var rules = getRules();
    var type = normalizeType(rule.type);
    var clamp = Array.isArray(rules.clamp) ? rules.clamp : null;
    var base = {
      id: "player." + key,
      name: rule.label || rule.name || key,
      scope: "player",
      category: "player",
      type: type || "string",
      default: legacyRuleDefault(rule),
      min: (type === "number" || type === "integer") ? (rule.min != null ? rule.min : (clamp ? clamp[0] : null)) : null,
      max: (type === "number" || type === "integer") ? (rule.max != null ? rule.max : (clamp ? clamp[1] : null)) : null,
      unit: rule.unit || "",
      description: rule.description || "",
      allowStoryModify: key === "name" || type === "string",
      writeRoles: (key === "name" || type === "string") ? ["system", "story", "scheduler"] : ["system", "scheduler", "event", "action"],
      modelReadable: false,
      promptDisplay: false,
      storage: { type: "playerStat", key: key }
    };
    if (rule.options) base.options = rule.options;
    if (override && key !== "outfit") {
      var ov = Object.assign({}, override);
      delete ov.id; delete ov.storage; delete ov.type; delete ov.default;
      base = Object.assign(base, ov);
    }
    return base;
  }

  function legacyCharField(key, rule, override) {
    var rules = getRules();
    var type = normalizeType(rule.type);
    var clamp = Array.isArray(rules.clamp) ? rules.clamp : null;
    var base = {
      id: "relationship." + key,
      name: rule.label || rule.name || key,
      scope: "characterRelationship",
      category: "relationship",
      type: type || "number",
      default: legacyRuleDefault(rule),
      min: (type === "number" || type === "integer") ? (rule.min != null ? rule.min : (clamp ? clamp[0] : null)) : null,
      max: (type === "number" || type === "integer") ? (rule.max != null ? rule.max : (clamp ? clamp[1] : null)) : null,
      unit: rule.unit || "",
      description: rule.description || "",
      allowStoryModify: true,
      writeRoles: ["system", "story", "scheduler", "event", "action"],
      modelReadable: true,
      promptDisplay: true,
      modelVisibleTo: "self",
      pathTemplate: "relationship[{characterId}]." + key,
      storage: { type: "charStat", key: key }
    };
    if (override) {
      var ov = Object.assign({}, override);
      delete ov.id; delete ov.storage; delete ov.type; delete ov.default;
      base = Object.assign(base, ov);
    }
    return base;
  }

  function addFieldToRegistry(raw, source, issues, override) {
    var src = raw;
    if (override) {
      src = Object.assign({}, raw, override);
      src.id = raw.id;
      src.storage = raw.storage;
      src.type = raw.type;
    }
    var res = normalizeFieldDef(src);
    if (!res.ok) {
      issues.push({ source: source, error: res.error });
      return null;
    }
    var f = res.field;
    if (registry.fieldsById[f.id]) {
      issues.push({ source: source, error: "字段 id 重复：" + f.id });
      return null;
    }
    registry.fieldsById[f.id] = f;
    registry.order.push(f.id);
    return f;
  }

  function buildRegistry() {
    var reg = {
      fieldsById: {},
      order: [],
      exactPath: {},
      aliasPath: {},
      outfitSlots: {},
      slotOrder: [],
      slotClock: {},
      issues: []
    };
    registry = reg;
    var GD = window.GameData || {};
    var issues = reg.issues;

    var slots = Array.isArray(GD.outfitSlots) ? GD.outfitSlots : [];
    slots.forEach(function (s) {
      if (!isPlainObj(s) || typeof s.id !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(s.id)) {
        issues.push({ source: "outfitSlots", error: "穿着槽位 id 非法：" + String(s && s.id) });
        return;
      }
      if (reg.outfitSlots[s.id]) {
        issues.push({ source: "outfitSlots", error: "穿着槽位重复：" + s.id });
        return;
      }
      var slotDef = {
        id: s.id,
        name: typeof s.name === "string" && s.name ? s.name : s.id,
        multiple: s.multiple === true,
        accepts: Array.isArray(s.accepts) ? s.accepts.filter(function (x) { return typeof x === "string"; }) : [s.id]
      };
      reg.outfitSlots[s.id] = slotDef;
      reg.slotOrder.push(s.id);
    });
    if (!reg.slotOrder.length) {
      ["top", "bottom", "shoes"].forEach(function (id) { reg.outfitSlots[id] = { id: id, name: id, multiple: false, accepts: [id] }; reg.slotOrder.push(id); });
    }

    var clock = isPlainObj(GD.worldSlotClock) ? GD.worldSlotClock : {};
    SLOT_ORDER.forEach(function (s) { reg.slotClock[s] = typeof clock[s] === "string" ? clock[s] : ""; });

    var fields = Array.isArray(GD.worldFields) ? GD.worldFields : [];
    fields.forEach(function (raw) {
      addFieldToRegistry(raw, "worldFields", issues);
    });

    var rules = getRules();
    var playerRules = isPlainObj(rules.playerStats) ? rules.playerStats : {};
    var overrides = isPlainObj(GD.worldFieldOverrides) ? GD.worldFieldOverrides : {};
    Object.keys(playerRules).forEach(function (key) {
      if (key === "outfit") return; // 由 worldFields 的 player.outfit.legacyText 显式适配
      var raw = legacyPlayerField(key, playerRules[key] || {}, overrides["player." + key]);
      addFieldToRegistry(raw, "rules.playerStats." + key, issues);
    });

    var charRules = isPlainObj(rules.characterStats) ? rules.characterStats : {};
    Object.keys(charRules).forEach(function (key) {
      var raw = legacyCharField(key, charRules[key] || {}, overrides["relationship." + key]);
      addFieldToRegistry(raw, "rules.characterStats." + key, issues);
    });

    reg.order.forEach(function (id) {
      var f = reg.fieldsById[id];
      reg.exactPath[id] = id;
      if (f.pathTemplate && f.pathTemplate.indexOf("{") < 0) reg.exactPath[f.pathTemplate] = id;
      f.aliases.forEach(function (a) {
        if (!reg.aliasPath[a]) reg.aliasPath[a] = id;
        if (!reg.exactPath[a]) reg.exactPath[a] = id;
      });
    });
  }

  function ensureRegistry() {
    if (!registry) buildRegistry();
    return registry;
  }

  function getField(id) {
    var reg = ensureRegistry();
    return reg.fieldsById[id] ? clone(reg.fieldsById[id]) : null;
  }

  function internalField(id) {
    var reg = ensureRegistry();
    return reg.fieldsById[id] || null;
  }

  function listFields(filter) {
    var reg = ensureRegistry();
    var out = [];
    reg.order.forEach(function (id) {
      var f = reg.fieldsById[id];
      if (filter) {
        if (filter.scope && f.scope !== filter.scope) return;
        if (filter.category && f.category !== filter.category) return;
        if (filter.storageType && f.storage.type !== filter.storageType) return;
        if (filter.modelReadable === true && !f.allowModelRead) return;
        if (filter.eventScoring === true && !f.eventScoring) return;
        if (filter.actionScoring === true && !f.actionScoring) return;
      }
      out.push(clone(f));
    });
    return out;
  }

  function hasField(id) {
    var reg = ensureRegistry();
    return !!reg.fieldsById[id];
  }

  function getRegistryIssues() { return clone(ensureRegistry().issues); }

  function registerField(raw) {
    ensureRegistry();
    var res = normalizeFieldDef(raw);
    if (!res.ok) return fail("INVALID_FIELD", res.error);
    var f = res.field;
    if (registry.fieldsById[f.id]) return fail("DUPLICATE_FIELD", "字段 id 已存在：" + f.id);
    var conflict = f.pathTemplate;
    if (registry.exactPath[f.id] || registry.exactPath[conflict] || registry.aliasPath[f.id]) {
      return fail("PATH_CONFLICT", "字段路径与已有字段冲突：" + f.id);
    }
    registry.fieldsById[f.id] = f;
    registry.order.push(f.id);
    registry.exactPath[f.id] = f.id;
    if (f.pathTemplate && f.pathTemplate.indexOf("{") < 0) registry.exactPath[f.pathTemplate] = f.id;
    f.aliases.forEach(function (a) {
      if (!registry.aliasPath[a] && !registry.exactPath[a]) {
        registry.aliasPath[a] = f.id;
        registry.exactPath[a] = f.id;
      }
    });
    var state = (Game.State && Game.State.get) ? Game.State.get() : null;
    if (state) {
      if (f.storage.type === "worldValue") {
        var ws = ensureWorldState(state);
        if (!hasOwn(ws.values, f.id)) ws.values[f.id] = clone(f.default);
      } else if (f.storage.type === "worldCharacter") {
        var ws2 = ensureWorldState(state);
        characterIds(state).forEach(function (cid) {
          if (!isPlainObj(ws2.characters[cid])) ws2.characters[cid] = {};
          if (!hasOwn(ws2.characters[cid], f.storage.key)) ws2.characters[cid][f.storage.key] = clone(f.default);
        });
      }
    }
    return { ok: true, field: clone(f) };
  }

  function registerFields(list) {
    var results = [];
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      var r = registerField(raw);
      results.push({ id: raw && raw.id, ok: r.ok, error: r.error || null, field: r.field || null });
    });
    return { ok: results.every(function (r) { return r.ok; }), results: results };
  }

  /* 兼容旧测试/运行期扩展：rules.playerStats / characterStats 在启动后新增字段时按需注册 */
  function ensureLegacyPlayerField(key) {
    ensureRegistry();
    if (key === "outfit") return !!internalField("player.outfit.legacyText");
    var id = "player." + key;
    if (internalField(id)) return true;
    var rules = getRules();
    var rule = isPlainObj(rules.playerStats) ? rules.playerStats[key] : null;
    if (!rule) return false;
    var GD = window.GameData || {};
    var overrides = isPlainObj(GD.worldFieldOverrides) ? GD.worldFieldOverrides : {};
    var raw = legacyPlayerField(key, rule, overrides[id]);
    return registerField(raw).ok;
  }

  function ensureLegacyCharField(key) {
    ensureRegistry();
    var id = "relationship." + key;
    if (internalField(id)) return true;
    var rules = getRules();
    var rule = isPlainObj(rules.characterStats) ? rules.characterStats[key] : null;
    if (!rule) return false;
    var GD = window.GameData || {};
    var overrides = isPlainObj(GD.worldFieldOverrides) ? GD.worldFieldOverrides : {};
    var raw = legacyCharField(key, rule, overrides[id]);
    return registerField(raw).ok;
  }

  /* ============================ 状态容器 ============================ */

  function ensureWorldState(state) {
    if (!state) return null;
    if (!isPlainObj(state.worldState)) {
      state.worldState = {
        version: VERSION,
        values: {},
        characters: {},
        flags: {},
        outfit: { slots: {}, items: {} },
        history: [],
        historySeq: 0
      };
    }
    var ws = state.worldState;
    if (!isPlainObj(ws.values)) ws.values = {};
    if (!isPlainObj(ws.characters)) ws.characters = {};
    if (!isPlainObj(ws.flags)) ws.flags = {};
    if (!isPlainObj(ws.outfit)) ws.outfit = { slots: {}, items: {} };
    if (!isPlainObj(ws.outfit.slots)) ws.outfit.slots = {};
    if (!isPlainObj(ws.outfit.items)) ws.outfit.items = {};
    if (!Array.isArray(ws.history)) ws.history = [];
    if (!isInt(ws.historySeq) || ws.historySeq < 0) ws.historySeq = 0;
    return ws;
  }

  function characterIds(state) {
    var ids = [], seen = {};
    function add(id) { if (typeof id === "string" && id && !seen[id]) { seen[id] = true; ids.push(id); } }
    if (window.GameData && Array.isArray(GameData.characters)) GameData.characters.forEach(function (c) { if (c && c.id) add(c.id); });
    if (state && isPlainObj(state.charCards)) Object.keys(state.charCards).forEach(add);
    if (state && isPlainObj(state.charStats)) Object.keys(state.charStats).forEach(add);
    return ids;
  }

  function characterExists(state, cid) {
    if (typeof cid !== "string" || !cid) return false;
    if (state && isPlainObj(state.charStats) && hasOwn(state.charStats, cid)) return true;
    if (state && isPlainObj(state.charCards) && hasOwn(state.charCards, cid)) return true;
    if (window.GameData && Array.isArray(GameData.characters)) {
      for (var i = 0; i < GameData.characters.length; i++) {
        if (GameData.characters[i] && GameData.characters[i].id === cid) return true;
      }
    }
    return false;
  }

  function createState() {
    var reg = ensureRegistry();
    var ws = {
      version: VERSION,
      values: {},
      characters: {},
      flags: {},
      outfit: { slots: {}, items: {} },
      history: [],
      historySeq: 0
    };
    reg.order.forEach(function (id) {
      var f = reg.fieldsById[id];
      if (f.storage.type === "worldValue") ws.values[id] = clone(f.default);
    });
    reg.slotOrder.forEach(function (sid) { ws.outfit.slots[sid] = []; });
    return ws;
  }

  function normalizeState(p) {
    var reg = ensureRegistry();
    if (!isPlainObj(p)) return null;
    if (!isPlainObj(p.worldState)) p.worldState = {};
    var ws = ensureWorldState(p);

    // 旧核心字段合法性
    if (!isInt(p.day) || p.day < 1) p.day = 1;
    if (!isInt(p.slotIndex) || p.slotIndex < 0 || p.slotIndex > 2) p.slotIndex = 0;
    if (typeof p.place !== "string" || !p.place) p.place = "home";

    // 旧物理状态容器存在性（不改变已有数值，只补缺失默认值）
    if (!isPlainObj(p.playerStats)) p.playerStats = {};
    if (!isPlainObj(p.charStats)) p.charStats = {};

    var cids = characterIds(p);
    cids.forEach(function (cid) {
      if (!isPlainObj(p.charStats[cid])) p.charStats[cid] = {};
    });

    reg.order.forEach(function (id) {
      var f = reg.fieldsById[id];
      var st = f.storage;
      if (st.type === "playerStat") {
        if (!hasOwn(p.playerStats, st.key)) p.playerStats[st.key] = clone(f.default);
        else {
          // 旧字段保持宽松兼容：不因旧数值越界而重置，只补缺失
        }
      } else if (st.type === "charStat") {
        cids.forEach(function (cid) {
          if (!hasOwn(p.charStats[cid], st.key)) p.charStats[cid][st.key] = clone(f.default);
        });
      } else if (st.type === "worldValue") {
        if (!hasOwn(ws.values, id) || validateFieldValue(f, ws.values[id])) ws.values[id] = clone(f.default);
      } else if (st.type === "worldCharacter") {
        cids.forEach(function (cid) {
          if (!isPlainObj(ws.characters[cid])) ws.characters[cid] = {};
          if (!hasOwn(ws.characters[cid], st.key) || validateFieldValue(f, ws.characters[cid][st.key])) {
            ws.characters[cid][st.key] = clone(f.default);
          }
        });
      }
    });

    // flags：基础类型清洗
    var flagsFixed = {};
    Object.keys(ws.flags).forEach(function (k) {
      if (!validFlagKey(k)) return;
      var v = ws.flags[k];
      if (v === null || typeof v === "boolean" || typeof v === "string" || finiteNum(v)) {
        flagsFixed[k] = v;
      }
    });
    ws.flags = flagsFixed;

    // 穿着槽位与物品目录
    var outfitFixed = { slots: {}, items: {} };
    reg.slotOrder.forEach(function (sid) {
      var arr = ws.outfit.slots[sid];
      var clean = [];
      if (Array.isArray(arr)) arr.forEach(function (id) { if (validItemId(id) && clean.indexOf(id) < 0) clean.push(id); });
      outfitFixed.slots[sid] = clean;
    });
    if (isPlainObj(ws.outfit.items)) {
      Object.keys(ws.outfit.items).forEach(function (iid) {
        if (!validItemId(iid)) return;
        var item = ws.outfit.items[iid];
        if (!isPlainObj(item)) return;
        if (validateDepth(item, MAX_DEPTH, 0)) return;
        var cp = clone(item);
        if (!cp.id) cp.id = iid;
        outfitFixed.items[iid] = cp;
      });
    }
    ws.outfit = outfitFixed;

    if (!Array.isArray(ws.history)) ws.history = [];
    ws.history = ws.history.filter(function (h) { return isPlainObj(h); }).slice(-MAX_HISTORY);
    ws.version = VERSION;
    return ws;
  }

  /* ============================ 路径与读取 ============================ */

  function resolvePathMeta(path, ctx) {
    ensureRegistry();
    ctx = ctx || {};
    if (typeof path !== "string" || !path.trim()) return fail("INVALID_PATH", "状态路径必须是非空字符串");
    var rawPath = path.trim();
    if (rawPath.length > 160 || /[\u0000-\u001f]/.test(rawPath)) return fail("INVALID_PATH", "状态路径非法：" + path);

    // 1. 精确字段 / 别名
    if (registry.exactPath[rawPath]) {
      var fid = registry.exactPath[rawPath];
      var field = registry.fieldsById[fid];
      if (field.scope === "characterRelationship" || field.scope === "character") {
        // 不应发生：路径模板含占位符未进入 exactPath
      }
      return { ok: true, meta: { kind: field.openNamespace ? "flagsBase" : "field", path: fid, field: field, fieldId: field.id } };
    }

    // 2. 穿着槽位 / 物品动态路径
    if (rawPath.indexOf("player.outfit.slots.") === 0) {
      var slot = rawPath.slice("player.outfit.slots.".length);
      if (!registry.outfitSlots[slot]) return fail("UNKNOWN_SLOT", "未知穿着槽位：" + slot);
      var of = internalField("player.outfit");
      return { ok: true, meta: { kind: "outfitSlot", path: "player.outfit.slots." + slot, slot: slot, field: of, fieldId: "player.outfit" } };
    }
    if (rawPath.indexOf("player.outfit.items.") === 0) {
      var rest = rawPath.slice("player.outfit.items.".length);
      var parts = rest.split(".");
      if (parts.length > 2) return fail("INVALID_PATH", "物品路径层级过深：" + path);
      var itemId = parts[0], prop = parts.length === 2 ? parts[1] : null;
      if (!validItemId(itemId) || (prop != null && (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(prop) || DANGEROUS_KEYS[prop]))) {
        return fail("INVALID_PATH", "物品路径非法：" + path);
      }
      var of2 = internalField("player.outfit");
      return { ok: true, meta: { kind: "outfitItem", path: rawPath, itemId: itemId, prop: prop, field: of2, fieldId: "player.outfit" } };
    }

    // 3. story.flags.<key> 开放命名空间
    if (rawPath.indexOf("story.flags.") === 0) {
      var fkey = rawPath.slice("story.flags.".length);
      if (!validFlagKey(fkey)) return fail("INVALID_PATH", "剧情标记名非法（只能字母/数字/下划线/短横，且禁止保留键）：" + fkey);
      var flagsField = internalField("story.flags");
      return { ok: true, meta: { kind: "flag", path: "story.flags." + fkey, key: fkey, field: flagsField, fieldId: "story.flags" } };
    }

    // 4. relationship[...] / relationship.<cid>.<key>
    var m = /^relationship\[([^\]]+)\]\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawPath) ||
      /^relationship\.([A-Za-z0-9_-]+)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawPath);
    if (m) return resolveCharacterPath("relationship", m[1], m[2], rawPath, ctx);

    // 5. character[...] / character.<cid>.<key>
    var cm = /^character\[([^\]]+)\]\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawPath) ||
      /^character\.([A-Za-z0-9_-]+)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawPath);
    if (cm) return resolveCharacterPath("character", cm[1], cm[2], rawPath, ctx);

    return fail("UNKNOWN_FIELD", "未注册的世界状态字段：" + rawPath);
  }

  function resolveCharacterPath(prefix, cidRaw, keyRaw, rawPath, ctx) {
    var cid = cidRaw;
    if (cid === "self" || cid === "focus") {
      if (cid === "self") cid = ctx.characterId || null;
      else cid = ctx.focusCharId || ctx.characterId || null;
      if (!cid) {
        if (ctx.allowPlaceholders) {
          cid = null;
        } else {
          return fail("MISSING_CONTEXT", "路径使用了占位符 " + cidRaw + "，但当前没有可用角色上下文：" + rawPath);
        }
      }
    }
    if (cid !== null && !validCharIdPart(cid)) return fail("INVALID_PATH", "角色路径 id 非法：" + rawPath);
    var key = keyRaw;
    if (prefix === "relationship") {
      if (!internalField("relationship." + key) && key === "affinity" && internalField("relationship.affection")) key = "affection";
      var rules = getRules();
      var aliasMap = isPlainObj(rules.legacyStatAlias) ? rules.legacyStatAlias : {};
      if (!internalField("relationship." + key) && aliasMap[key] && internalField("relationship." + aliasMap[key])) key = aliasMap[key];
    }
    var fid = prefix + "." + key;
    var field = internalField(fid);
    if (!field) return fail("UNKNOWN_FIELD", "未注册的世界状态字段：" + rawPath);
    if (prefix === "relationship" && field.scope !== "characterRelationship") return fail("UNKNOWN_FIELD", "字段不是关系字段：" + rawPath);
    if (prefix === "character" && field.scope !== "character") return fail("UNKNOWN_FIELD", "字段不是角色扩展字段：" + rawPath);

    if (cid !== null && ctx.checkCharacters !== false) {
      var state = ctx.state || (Game.State && Game.State.get ? Game.State.get() : null);
      if (state && !characterExists(state, cid)) {
        return fail("UNKNOWN_CHARACTER", "未知角色：" + cid);
      }
    }
    var canonical = field.pathTemplate && cid ? field.pathTemplate.replace("{characterId}", cid) : rawPath;
    return {
      ok: true,
      meta: {
        kind: "field",
        path: canonical,
        characterId: cid,
        placeholder: cid === null ? cidRaw : null,
        field: field,
        fieldId: field.id
      }
    };
  }

  function readPath(state, meta) {
    var st = meta.field && meta.field.storage ? meta.field.storage : {};
    var t = st.type;
    if (!state) return fail("NO_STATE", "没有可用的游戏状态");
    if (t === "flags" || meta.kind === "flag") {
      var wsF = ensureWorldState(state);
      if (meta.kind === "flag") {
        return { ok: true, exists: hasOwn(wsF.flags, meta.key), value: hasOwn(wsF.flags, meta.key) ? clone(wsF.flags[meta.key]) : undefined };
      }
      return { ok: true, exists: true, value: clone(wsF.flags) };
    }
    if (meta.kind === "outfitSlot") {
      var wsS = ensureWorldState(state);
      var arr = wsS.outfit.slots[meta.slot];
      return { ok: true, exists: true, value: Array.isArray(arr) ? arr.slice() : [] };
    }
    if (meta.kind === "outfitItem") {
      var wsI = ensureWorldState(state);
      if (!hasOwn(wsI.outfit.items, meta.itemId)) return { ok: true, exists: false, value: undefined };
      var item = wsI.outfit.items[meta.itemId];
      if (meta.prop) {
        if (!isPlainObj(item) || !hasOwn(item, meta.prop)) return { ok: true, exists: false, value: undefined };
        return { ok: true, exists: true, value: clone(item[meta.prop]) };
      }
      return { ok: true, exists: true, value: clone(item) };
    }
    if (t === "playerStat") {
      if (!isPlainObj(state.playerStats)) return { ok: true, exists: false, value: undefined };
      if (!hasOwn(state.playerStats, st.key)) return { ok: true, exists: false, value: undefined };
      return { ok: true, exists: true, value: clone(state.playerStats[st.key]) };
    }
    if (t === "charStat") {
      var cid = meta.characterId;
      if (!cid) return fail("MISSING_CONTEXT", "关系字段缺少角色 id：" + meta.path);
      var cs = isPlainObj(state.charStats) ? state.charStats[cid] : null;
      if (!isPlainObj(cs) || !hasOwn(cs, st.key)) return { ok: true, exists: false, value: undefined };
      return { ok: true, exists: true, value: clone(cs[st.key]) };
    }
    if (t === "coreDay") return { ok: true, exists: state.day != null, value: state.day };
    if (t === "coreSlot") return { ok: true, exists: state.slotIndex != null, value: slotNameOfIndex(state.slotIndex) };
    if (t === "corePlace") return { ok: true, exists: state.place != null, value: state.place };
    if (t === "derived" && st.key === "slotClock") return { ok: true, exists: true, value: getSlotClock(slotNameOfIndex(state.slotIndex)) };
    if (t === "outfit") {
      var wsO = ensureWorldState(state);
      return { ok: true, exists: true, value: { slots: clone(wsO.outfit.slots), items: clone(wsO.outfit.items) } };
    }
    if (t === "worldValue") {
      var wsV = ensureWorldState(state);
      if (!hasOwn(wsV.values, meta.fieldId)) return { ok: true, exists: false, value: undefined };
      return { ok: true, exists: true, value: clone(wsV.values[meta.fieldId]) };
    }
    if (t === "worldCharacter") {
      var cid2 = meta.characterId;
      if (!cid2) return fail("MISSING_CONTEXT", "角色字段缺少角色 id：" + meta.path);
      var wsC = ensureWorldState(state);
      var rec = wsC.characters[cid2];
      if (!isPlainObj(rec) || !hasOwn(rec, st.key)) return { ok: true, exists: false, value: undefined };
      return { ok: true, exists: true, value: clone(rec[st.key]) };
    }
    return fail("READ_FAILED", "无法读取字段：" + meta.path);
  }

  function get(path, ctx) {
    ctx = ctx || {};
    var state = ctx.state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return fail("NO_STATE", "没有可用的游戏状态");
    var normalizedCtx = Object.assign({}, ctx, { state: state });
    var rm = resolvePathMeta(path, normalizedCtx);
    if (!rm.ok) return { ok: false, exists: false, error: rm.error };
    var rd = readPath(state, rm.meta);
    if (!rd.ok) return { ok: false, exists: false, error: rd.error };
    return { ok: true, exists: rd.exists, value: rd.value, path: rm.meta.path, fieldId: rm.meta.fieldId };
  }

  function getMany(paths, ctx) {
    var list = Array.isArray(paths) ? paths : [];
    return list.map(function (p) { return get(p, ctx); });
  }

  /* ============================ 权限与修改 ============================ */

  function normalizeContext(ctx) {
    var c = isPlainObj(ctx) ? Object.assign({}, ctx) : {};
    var source = c.source !== undefined ? c.source : (c.role !== undefined ? c.role : "system");
    if (source === "manual" || source === "ui") source = "system";
    c.source = source;
    if (!c.state && Game.State && Game.State.get) {
      try { c.state = Game.State.get(); } catch (e) { c.state = null; }
    }
    return c;
  }

  function validateRole(source) {
    return ROLES.indexOf(source) >= 0 ? null : "未知状态修改来源：" + String(source);
  }

  function checkFieldRole(field, source, opts) {
    if (source === "model") return makeErr("MODEL_WRITE_FORBIDDEN", "模型不能直接修改正式世界状态，请使用 proposeChanges 提出建议");
    if (field.readOnly) return makeErr("READ_ONLY_FIELD", "字段为只读：" + field.name + "（" + field.id + "）");
    if (field.virtual && !(opts && opts.allowVirtual)) {
      return makeErr("READ_ONLY_FIELD", "结构化对象字段请使用专用接口修改：" + field.id);
    }
    if (field.writeRoles.indexOf(source) < 0) {
      return makeErr("FORBIDDEN_ROLE", "来源 " + source + " 无权修改字段 " + field.id + "（允许：" + field.writeRoles.join("/") + "）");
    }
    return null;
  }

  function writeStored(state, meta, value) {
    var st = meta.field.storage;
    var t = st.type;
    if (meta.kind === "flag") {
      var ws = ensureWorldState(state);
      ws.flags[meta.key] = clone(value);
      return null;
    }
    if (t === "flags") {
      var ws2 = ensureWorldState(state);
      ws2.flags = clone(value);
      return null;
    }
    if (meta.kind === "outfitSlot" || meta.kind === "outfitItem") {
      return makeErr("READ_ONLY_FIELD", "穿着字段请使用穿着 API 修改");
    }
    if (t === "playerStat") {
      if (!isPlainObj(state.playerStats)) state.playerStats = {};
      state.playerStats[st.key] = clone(value);
      return null;
    }
    if (t === "charStat") {
      if (!meta.characterId) return makeErr("MISSING_CONTEXT", "关系字段缺少角色 id");
      if (!isPlainObj(state.charStats)) state.charStats = {};
      if (!isPlainObj(state.charStats[meta.characterId])) state.charStats[meta.characterId] = {};
      state.charStats[meta.characterId][st.key] = clone(value);
      return null;
    }
    if (t === "coreDay") { state.day = value; return null; }
    if (t === "coreSlot") {
      var idx = SLOT_ORDER.indexOf(value);
      if (idx < 0) return makeErr("INVALID_VALUE", "未知时段：" + String(value));
      state.slotIndex = idx;
      return null;
    }
    if (t === "corePlace") { state.place = value; return null; }
    if (t === "worldValue") {
      var wsV = ensureWorldState(state);
      wsV.values[meta.fieldId] = clone(value);
      return null;
    }
    if (t === "worldCharacter") {
      if (!meta.characterId) return makeErr("MISSING_CONTEXT", "角色字段缺少角色 id");
      var wsC = ensureWorldState(state);
      if (!isPlainObj(wsC.characters[meta.characterId])) wsC.characters[meta.characterId] = {};
      wsC.characters[meta.characterId][st.key] = clone(value);
      return null;
    }
    return makeErr("WRITE_FAILED", "字段不支持写入：" + meta.path);
  }

  function validateFlagPrimitive(v) {
    return v === null || typeof v === "boolean" || typeof v === "string" || finiteNum(v);
  }

  function validateFlagsObject(v) {
    if (!isPlainObj(v)) return "剧情标记必须是对象";
    var ks = Object.keys(v);
    if (ks.length > 100) return "剧情标记数量过多（最多 100）";
    for (var i = 0; i < ks.length; i++) {
      if (!validFlagKey(ks[i])) return "剧情标记名非法：" + ks[i];
      if (!validateFlagPrimitive(v[ks[i]])) return "剧情标记 " + ks[i] + " 的值只能是字符串/数字/布尔/null";
    }
    return null;
  }

  function effectOp(e) {
    var op = e && (e.operation !== undefined ? e.operation : e.op);
    if (op === "delete") op = "remove";
    return op;
  }

  function applyOne(state, effect, ctx, index) {
    var base = { index: index };
    if (!isPlainObj(effect)) return Object.assign(fail("INVALID_EFFECT", "效果必须是对象"), base);
    var op = effectOp(effect);
    if (["set", "add", "remove"].indexOf(op) < 0) return Object.assign(fail("UNKNOWN_OPERATION", "不支持的效果操作：" + String(op)), base);
    if (typeof effect.path !== "string" || !effect.path.trim()) return Object.assign(fail("INVALID_EFFECT", "效果缺少 path"), base);
    var rm = resolvePathMeta(effect.path, ctx);
    if (!rm.ok) return Object.assign(fail(rm.error.code, rm.error.message), base);
    var meta = rm.meta;
    var field = meta.field;
    if (!field) return Object.assign(fail("UNKNOWN_FIELD", "未注册字段：" + effect.path), base);
    var roleErr = checkFieldRole(field, ctx.source, { allowVirtual: false });
    if (roleErr) return Object.assign({ ok: false, error: roleErr }, base);

    if (meta.kind === "outfitSlot" || meta.kind === "outfitItem") {
      if (roleErr) return Object.assign({ ok: false, error: roleErr }, base);
      return Object.assign(fail("READ_ONLY_FIELD", "穿着槽位/物品请使用穿着 API 修改：" + effect.path), base);
    }

    var beforeRes = readPath(state, meta);
    if (!beforeRes.ok) return Object.assign({ ok: false, error: beforeRes.error }, base);
    var before = beforeRes.value;
    var exists = beforeRes.exists;
    var after, changed = true;
    var isFlagsBase = meta.kind === "flagsBase" || (field.storage && field.storage.type === "flags");

    if (op === "set") {
      if (!hasOwn(effect, "value")) return Object.assign(fail("MISSING_VALUE", "set 操作缺少 value"), base);
      var val = effect.value;
      if (meta.kind === "flag") {
        if (!validateFlagPrimitive(val)) return Object.assign(fail("INVALID_VALUE", "剧情标记值只能是字符串/数字/布尔/null：" + meta.path), base);
      } else if (isFlagsBase) {
        var fe = validateFlagsObject(val);
        if (fe) return Object.assign(fail("INVALID_VALUE", fe), base);
      } else {
        var ve = validateFieldValue(field, val);
        if (ve) {
          var setCode = "INVALID_VALUE";
          if ((field.type === "number" || field.type === "integer") && finiteNum(val) &&
            ((field.min != null && val < field.min) || (field.max != null && val > field.max))) {
            setCode = "OUT_OF_RANGE";
          } else if (field.type === "array" && Array.isArray(val) && field.maxItems != null && val.length > field.maxItems) {
            setCode = "LIMIT_EXCEEDED";
          }
          return Object.assign(fail(setCode, ve), base);
        }
      }
      after = clone(val);
      changed = !exists || !deepEqual(before, after);
    } else if (op === "add") {
      if (meta.kind === "flag" || isFlagsBase) {
        return Object.assign(fail("UNKNOWN_OPERATION", "剧情标记不支持 add/remove 运算，请使用 set/remove"), base);
      }
      if (!hasOwn(effect, "value")) return Object.assign(fail("MISSING_VALUE", "add 操作缺少 value"), base);
      if (!exists) return Object.assign(fail("FIELD_MISSING", "字段当前不存在，无法 add：" + meta.path), base);
      if (field.type === "number" || field.type === "integer") {
        if (!finiteNum(effect.value)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的 add 值必须是数字"), base);
        if (field.type === "integer" && !isInt(effect.value)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的 add 值必须是整数"), base);
        if (!finiteNum(before)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的当前值不是数字"), base);
        after = before + effect.value;
        if (field.type === "integer" && !isInt(after)) after = Math.round(after);
        var ae = validateFieldValue(field, after);
        if (ae) return Object.assign(fail("OUT_OF_RANGE", ae, { path: meta.path }), base);
      } else if (field.type === "array") {
        if (!Array.isArray(before)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的当前值不是数组"), base);
        var addItems = Array.isArray(effect.value) ? effect.value.slice() : [effect.value];
        for (var i = 0; i < addItems.length; i++) {
          if (field.itemType) {
            var ie = validateScalarByType(field.itemType, addItems[i], field.itemOptions);
            if (ie) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的 add 值：" + ie), base);
          }
        }
        after = before.concat(addItems);
        var le = validateFieldValue(field, after);
        if (le) return Object.assign(fail("LIMIT_EXCEEDED", le, { path: meta.path }), base);
      } else {
        return Object.assign(fail("UNKNOWN_OPERATION", field.type + " 类型不支持 add 操作：" + meta.path), base);
      }
      changed = !deepEqual(before, after);
    } else if (op === "remove") {
      if (meta.kind === "flag") {
        changed = exists;
        after = undefined;
      } else if (isFlagsBase) {
        if (typeof effect.value !== "string" || !validFlagKey(effect.value)) {
          return Object.assign(fail("INVALID_VALUE", "删除剧情标记需要提供合法的标记名 value"), base);
        }
        var ws = ensureWorldState(state);
        changed = hasOwn(ws.flags, effect.value);
        after = clone(ws.flags);
        if (changed) delete after[effect.value];
      } else if (field.type === "number" || field.type === "integer") {
        if (!hasOwn(effect, "value")) return Object.assign(fail("MISSING_VALUE", "remove 操作缺少 value"), base);
        if (!exists) return Object.assign(fail("FIELD_MISSING", "字段当前不存在，无法 remove：" + meta.path), base);
        if (!finiteNum(effect.value)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的 remove 值必须是数字"), base);
        if (field.type === "integer" && !isInt(effect.value)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的 remove 值必须是整数"), base);
        if (!finiteNum(before)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的当前值不是数字"), base);
        after = before - effect.value;
        if (field.type === "integer" && !isInt(after)) after = Math.round(after);
        var re = validateFieldValue(field, after);
        if (re) return Object.assign(fail("OUT_OF_RANGE", re, { path: meta.path }), base);
      } else if (field.type === "array") {
        if (!exists) return Object.assign(fail("FIELD_MISSING", "字段当前不存在，无法 remove：" + meta.path), base);
        if (!Array.isArray(before)) return Object.assign(fail("TYPE_MISMATCH", field.name + " 的当前值不是数组"), base);
        var remVals = Array.isArray(effect.value) ? effect.value : [effect.value];
        after = before.filter(function (item) {
          for (var j = 0; j < remVals.length; j++) if (deepEqual(item, remVals[j])) return false;
          return true;
        });
        changed = after.length !== before.length;
      } else {
        return Object.assign(fail("UNKNOWN_OPERATION", field.type + " 类型不支持 remove 操作：" + meta.path), base);
      }
    }

    if (!changed) {
      return { ok: true, changed: false, change: null };
    }
    if (op === "remove" && meta.kind === "flag") {
      var wsD = ensureWorldState(state);
      delete wsD.flags[meta.key];
    } else if (op === "remove" && isFlagsBase) {
      var wsD2 = ensureWorldState(state);
      wsD2.flags = after;
    } else {
      var wErr = writeStored(state, meta, after);
      if (wErr) return Object.assign({ ok: false, error: wErr }, base);
    }

    var change = {
      path: meta.path,
      fieldId: meta.fieldId,
      operation: op,
      before: exists ? clone(before) : undefined,
      after: clone(after),
      characterId: meta.characterId || null,
      reason: typeof effect.reason === "string" && effect.reason ? effect.reason : (ctx.reason || ""),
      index: index
    };
    return { ok: true, changed: true, change: change };
  }

  function snapshotState(state) {
    return {
      playerStats: clone(state.playerStats),
      charStats: clone(state.charStats),
      day: state.day,
      slotIndex: state.slotIndex,
      place: state.place,
      worldState: clone(state.worldState)
    };
  }

  function restoreSnapshot(state, snap) {
    state.playerStats = clone(snap.playerStats);
    state.charStats = clone(snap.charStats);
    state.day = snap.day;
    state.slotIndex = snap.slotIndex;
    state.place = snap.place;
    state.worldState = clone(snap.worldState);
  }

  function pushHistory(state, changes, ctx) {
    var ws = ensureWorldState(state);
    var at = Date.now();
    var day = state.day, slotIndex = state.slotIndex;
    var absSlot = (isInt(day) ? day - 1 : 0) * 3 + (isInt(slotIndex) ? slotIndex : 0);
    changes.forEach(function (c) {
      ws.historySeq = (isInt(ws.historySeq) ? ws.historySeq : 0) + 1;
      var entry = {
        seq: ws.historySeq,
        at: at,
        day: day,
        slotIndex: slotIndex,
        absSlot: absSlot,
        source: ctx.source,
        sourceId: ctx.sourceId || ctx.runId || ctx.eventId || ctx.packId || "",
        reason: c.reason || ctx.reason || "",
        path: c.path,
        fieldId: c.fieldId || null,
        operation: c.operation,
        before: c.before === undefined ? null : c.before,
        beforeExisted: c.before !== undefined,
        after: c.after === undefined ? null : c.after
      };
      if (c.characterId) entry.characterId = c.characterId;
      if (ctx.eventId) entry.eventId = ctx.eventId;
      if (ctx.runId) entry.runId = ctx.runId;
      if (ctx.nodeId) entry.nodeId = ctx.nodeId;
      if (ctx.packId) entry.packId = ctx.packId;
      if (ctx.choiceId) entry.choiceId = ctx.choiceId;
      ws.history.push(entry);
    });
    if (ws.history.length > MAX_HISTORY) ws.history = ws.history.slice(-MAX_HISTORY);
  }

  function scheduleSave(state) {
    try {
      if (window.Game && Game.State && typeof Game.State.save === "function") {
        var p = Game.State.save();
        if (p && typeof p.catch === "function") p.catch(function (e) { try { console.warn("[WorldState] 保存失败", e); } catch (e2) {} });
      }
    } catch (e) {
      try { console.warn("[WorldState] 保存失败", e); } catch (e2) {}
    }
  }

  function applyEffects(effects, context) {
    var ctx = normalizeContext(context);
    var roleErr = validateRole(ctx.source);
    if (roleErr) return fail("UNKNOWN_ROLE", roleErr);
    if (ctx.source === "model") return fail("MODEL_WRITE_FORBIDDEN", "模型不能直接提交正式状态修改，请使用 proposeChanges 接口生成建议");
    if (!Array.isArray(effects)) return fail("INVALID_EFFECTS", "效果列表必须是数组");
    if (effects.length > MAX_EFFECTS) return fail("LIMIT_EXCEEDED", "单次事务最多 " + MAX_EFFECTS + " 条效果");
    var state = ctx.state;
    if (!state) return fail("NO_STATE", "没有可用的游戏状态");

    ensureWorldState(state);
    if (!effects.length) return { ok: true, applied: [], state: state };
    var snapshot = snapshotState(state);
    var changes = [];
    for (var i = 0; i < effects.length; i++) {
      var res = applyOne(state, effects[i], ctx, i);
      if (!res.ok) {
        restoreSnapshot(state, snapshot);
        var err = Object.assign({}, res.error, { index: i });
        return { ok: false, error: err, errors: [err], applied: [] };
      }
      if (res.changed) changes.push(res.change);
    }

    if (ctx.dryRun || ctx.validateOnly) {
      restoreSnapshot(state, snapshot);
      return {
        ok: true,
        dryRun: true,
        applied: changes.map(function (c) {
          return {
            path: c.path, fieldId: c.fieldId, operation: c.operation,
            before: c.before === undefined ? null : c.before,
            after: c.after === undefined ? null : c.after,
            reason: c.reason
          };
        })
      };
    }

    if (changes.length) {
      pushHistory(state, changes, ctx);
      if (ctx.save !== false) scheduleSave(state);
    }
    return {
      ok: true,
      applied: changes.map(function (c) {
        return { path: c.path, fieldId: c.fieldId, operation: c.operation, before: c.before === undefined ? null : c.before, after: c.after === undefined ? null : c.after, reason: c.reason };
      }),
      historyEntries: changes.length
    };
  }

  function shorthandSingle(path, operation, value, context, extra) {
    var ctx = normalizeContext(context);
    if (ctx.source === "model") return fail("MODEL_WRITE_FORBIDDEN", "模型不能直接修改正式世界状态");
    var roleErr = validateRole(ctx.source);
    if (roleErr) return fail("UNKNOWN_ROLE", roleErr);
    if (extra) ctx = Object.assign(ctx, extra);
    var eff = { path: path, operation: operation };
    if (value !== undefined) eff.value = value;
    return applyEffects([eff], ctx);
  }

  function set(path, value, context) { return shorthandSingle(path, "set", value, context); }
  function add(path, value, context) { return shorthandSingle(path, "add", value, context); }
  function remove(path, value, context) {
    if (value && isPlainObj(value) && context === undefined && value.source !== undefined) {
      return shorthandSingle(path, "remove", undefined, value);
    }
    return shorthandSingle(path, "remove", value, context);
  }

  /* ============================ 校验与模型建议 ============================ */

  function validateEffectsStatic(effects, context) {
    var ctx = normalizeContext(context);
    var errors = [];
    if (!Array.isArray(effects)) return { ok: false, errors: ["效果列表必须是数组"] };
    if (effects.length > MAX_EFFECTS) errors.push("单次事务最多 " + MAX_EFFECTS + " 条效果");
    var roleErr = validateRole(ctx.source);
    if (roleErr) errors.push(roleErr);
    if (ctx.source === "model" && !ctx.allowModelProposal) errors.push("模型不能直接写入正式状态，请使用 modelSuggestable 与 proposeChanges");
    effects.forEach(function (e, i) {
      var prefix = "effects[" + i + "]";
      if (!isPlainObj(e)) { errors.push(prefix + " 必须是对象"); return; }
      var op = effectOp(e);
      if (["set", "add", "remove"].indexOf(op) < 0) { errors.push(prefix + " 操作非法：" + String(op)); return; }
      if (typeof e.path !== "string" || !e.path.trim()) { errors.push(prefix + " 缺少 path"); return; }
      var rm = resolvePathMeta(e.path, Object.assign({}, ctx, { allowPlaceholders: true }));
      if (!rm.ok) { errors.push(prefix + " " + e.path + "：" + rm.error.message); return; }
      var meta = rm.meta;
      if (meta.kind === "outfitSlot" || meta.kind === "outfitItem") {
        errors.push(prefix + " " + e.path + "：穿着槽位/物品请使用穿着 API，不在 effects 中直接修改");
        return;
      }
      var field = meta.field;
      if (ctx.source !== "model" && field) {
        var re = checkFieldRole(field, ctx.source, { allowVirtual: false });
        if (re) errors.push(prefix + " " + e.path + "：" + re.message);
      } else if (ctx.source === "model") {
        if (field.readOnly) errors.push(prefix + " " + e.path + "：字段为只读，不能提出修改建议");
        else if (!field.allowModelSuggest) errors.push(prefix + " " + e.path + "：字段不允许模型提出修改建议");
      }
      if (!field) { errors.push(prefix + " " + e.path + " 缺少字段定义"); return; }
      var specialFlag = meta.kind === "flag";
      var specialFlagsBase = meta.kind === "flagsBase" || (field.storage && field.storage.type === "flags");
      if (op === "set") {
        if (!hasOwn(e, "value")) { errors.push(prefix + " set 缺少 value"); return; }
        if (specialFlag) { if (!validateFlagPrimitive(e.value)) errors.push(prefix + " 剧情标记值类型非法"); }
        else if (specialFlagsBase) { var fe = validateFlagsObject(e.value); if (fe) errors.push(prefix + " " + fe); }
        else { var ve = validateFieldValue(field, e.value); if (ve) errors.push(prefix + " " + ve); }
      } else if (op === "add") {
        if (specialFlag || specialFlagsBase) { errors.push(prefix + " 剧情标记不支持 add"); return; }
        if (!hasOwn(e, "value")) { errors.push(prefix + " add 缺少 value"); return; }
        if (field.type === "number" || field.type === "integer") {
          if (!finiteNum(e.value) || (field.type === "integer" && !isInt(e.value))) errors.push(prefix + " add 值类型不匹配（需要" + field.type + "）");
        } else if (field.type === "array") {
          var items = Array.isArray(e.value) ? e.value : [e.value];
          if (field.itemType) {
            items.forEach(function (it) {
              var ie = validateScalarByType(field.itemType, it, field.itemOptions);
              if (ie) errors.push(prefix + " add 元素：" + ie);
            });
          }
        } else errors.push(prefix + " " + field.type + " 类型不支持 add");
      } else if (op === "remove") {
        if (specialFlag) return;
        if (specialFlagsBase) {
          if (typeof e.value !== "string" || !validFlagKey(e.value)) errors.push(prefix + " remove 需要提供合法标记名");
          return;
        }
        if (field.type === "number" || field.type === "integer") {
          if (!hasOwn(e, "value") || !finiteNum(e.value) || (field.type === "integer" && !isInt(e.value))) errors.push(prefix + " remove 值类型不匹配");
        } else if (field.type === "array") {
          if (!hasOwn(e, "value")) errors.push(prefix + " remove 缺少 value");
        } else errors.push(prefix + " " + field.type + " 类型不支持 remove");
      }
    });
    return { ok: errors.length === 0, errors: errors };
  }

  function proposeChanges(effects, context) {
    var ctx = normalizeContext(context);
    if (!Array.isArray(effects)) return fail("INVALID_EFFECTS", "建议列表必须是数组");
    if (effects.length > MAX_EFFECTS) return fail("LIMIT_EXCEEDED", "单次建议最多 " + MAX_EFFECTS + " 条");
    if (!ctx.state) return fail("NO_STATE", "没有可用的游戏状态");
    var structural = validateEffectsStatic(effects, Object.assign({}, ctx, { source: "model", allowModelProposal: true }));
    if (!structural.ok) {
      return { ok: false, applied: false, errors: structural.errors, error: makeErr("INVALID_PROPOSAL", structural.errors[0], { errors: structural.errors }), proposal: clone(effects) };
    }
    // 以 system 权限做一次范围 dry-run（不写历史、不保存）
    var dry = applyEffects(effects, {
      state: ctx.state,
      source: "system",
      reason: ctx.reason || "模型建议校验",
      dryRun: true,
      save: false,
      characterId: ctx.characterId,
      focusCharId: ctx.focusCharId
    });
    if (!dry.ok) return { ok: false, applied: false, errors: [dry.error.message], error: dry.error, proposal: clone(effects) };
    return { ok: true, applied: false, proposal: clone(effects), preview: dry.applied };
  }

  function normalizeOp(op) {
    if (op === "ne") return "neq";
    return op;
  }

  /* ============================ 条件系统 ============================ */

  function validateCondition(cond, context) {
    var ctx = normalizeContext(context);
    var errors = [];
    var nodes = { count: 0 };

    function validateNode(c, depth, prefix) {
      if (depth > MAX_DEPTH) { errors.push(prefix + "条件嵌套超过 " + MAX_DEPTH + " 层"); return; }
      nodes.count += 1;
      if (nodes.count > MAX_NODES) {
        if (nodes.count === MAX_NODES + 1) errors.push("条件节点总数超过 " + MAX_NODES);
        return;
      }
      if (!isPlainObj(c)) { errors.push(prefix + "条件必须是对象"); return; }
      var keys = Object.keys(c);
      if (!keys.length) { errors.push(prefix + "条件不能为空对象"); return; }
      if (hasOwn(c, "all") || hasOwn(c, "any")) {
        var comb = hasOwn(c, "all") ? "all" : "any";
        if (keys.length !== 1) { errors.push(prefix + comb + " 条件不能同时包含其他键"); return; }
        var list = c[comb];
        if (!Array.isArray(list) || !list.length) { errors.push(prefix + comb + " 必须是非空数组"); return; }
        if (list.length > 32) { errors.push(prefix + comb + " 子条件过多（最多 32）"); return; }
        list.forEach(function (sub, i) { validateNode(sub, depth + 1, prefix + comb + "[" + i + "] "); });
        return;
      }
      if (hasOwn(c, "not")) {
        if (keys.length !== 1) { errors.push(prefix + "not 条件不能同时包含其他键"); return; }
        validateNode(c.not, depth + 1, prefix + "not ");
        return;
      }
      if (typeof c.path !== "string" || !c.path.trim()) {
        errors.push(prefix + "世界状态条件必须包含 path（旧局部变量条件请用 var）");
        return;
      }
      var op = normalizeOp(c.op);
      if (OPS.indexOf(op) < 0) { errors.push(prefix + "条件操作符非法：" + String(c.op) + "（允许 " + OPS.join("/") + "）"); return; }
      var allowedKeys = { path: true, op: true, value: true };
      keys.forEach(function (k) { if (!allowedKeys[k]) errors.push(prefix + "条件包含未知键：" + k); });
      if (op === "exists") {
        if (hasOwn(c, "value")) errors.push(prefix + "exists 条件不需要 value");
      } else if (!hasOwn(c, "value")) {
        errors.push(prefix + op + " 条件缺少 value");
      } else {
        if (c.value === undefined || typeof c.value === "function" || typeof c.value === "symbol") errors.push(prefix + "条件 value 类型非法");
        else {
          var vd = validateDepth(c.value, MAX_DEPTH, 0);
          if (vd) errors.push(prefix + "条件 value：" + vd);
        }
        if (op === "in" && (!Array.isArray(c.value) || !c.value.length || c.value.length > MAX_LIST)) {
          errors.push(prefix + "in 条件的 value 必须是 1~" + MAX_LIST + " 项数组");
        }
        if (["gt", "gte", "lt", "lte"].indexOf(op) >= 0) {
          if (!(finiteNum(c.value) || typeof c.value === "string")) errors.push(prefix + op + " 条件的 value 必须是数字或字符串");
        }
      }
      var rm = resolvePathMeta(c.path, Object.assign({}, ctx, { allowPlaceholders: true }));
      if (!rm.ok) errors.push(prefix + c.path + "：" + rm.error.message);
    }

    validateNode(cond, 0, "");
    return { ok: errors.length === 0, errors: errors };
  }

  function compareAtomic(path, op, expected, actual, exists) {
    if (op === "exists") return { ok: true, value: exists };
    if (!exists || actual === undefined) return { ok: true, value: op === "neq" };
    if (op === "eq") return { ok: true, value: deepEqual(actual, expected) };
    if (op === "neq") return { ok: true, value: !deepEqual(actual, expected) };
    if (op === "in") {
      var list = Array.isArray(expected) ? expected : [];
      var hit = Array.isArray(actual) ? actual.some(function (a) { return list.some(function (v) { return deepEqual(a, v); }); })
        : list.some(function (v) { return deepEqual(actual, v); });
      return { ok: true, value: hit };
    }
    if (op === "contains") {
      if (Array.isArray(actual)) return { ok: true, value: actual.some(function (a) { return deepEqual(a, expected); }) };
      if (typeof actual === "string") return { ok: true, value: typeof expected === "string" && actual.indexOf(expected) >= 0 };
      return { ok: true, value: false };
    }
    if (["gt", "gte", "lt", "lte"].indexOf(op) >= 0) {
      var comparable = (finiteNum(actual) && finiteNum(expected)) || (typeof actual === "string" && typeof expected === "string");
      if (!comparable) return { ok: false, error: makeErr("TYPE_MISMATCH", "字段 " + path + " 的值与条件 " + op + " 无法比较") };
      var cmp = actual > expected ? 1 : (actual < expected ? -1 : 0);
      if (op === "gt") return { ok: true, value: cmp > 0 };
      if (op === "gte") return { ok: true, value: cmp >= 0 };
      if (op === "lt") return { ok: true, value: cmp < 0 };
      return { ok: true, value: cmp <= 0 };
    }
    return { ok: false, error: makeErr("UNKNOWN_OPERATION", "不支持的条件操作符：" + op) };
  }

  function evaluateCondition(cond, context) {
    var ctx = normalizeContext(context);
    if (!ctx.state) return { ok: false, value: false, error: makeErr("NO_STATE", "没有可用的游戏状态") };
    var valid = validateCondition(cond, ctx);
    if (!valid.ok) {
      return { ok: false, value: false, errors: valid.errors, error: makeErr("INVALID_CONDITION", valid.errors[0], { errors: valid.errors }) };
    }
    function evalNode(c) {
      if (hasOwn(c, "all")) {
        for (var i = 0; i < c.all.length; i++) {
          var r = evalNode(c.all[i]);
          if (!r.ok) return r;
          if (!r.value) return { ok: true, value: false };
        }
        return { ok: true, value: true };
      }
      if (hasOwn(c, "any")) {
        for (var j = 0; j < c.any.length; j++) {
          var r2 = evalNode(c.any[j]);
          if (!r2.ok) return r2;
          if (r2.value) return { ok: true, value: true };
        }
        return { ok: true, value: false };
      }
      if (hasOwn(c, "not")) {
        var rn = evalNode(c.not);
        if (!rn.ok) return rn;
        return { ok: true, value: !rn.value };
      }
      var rm = resolvePathMeta(c.path, ctx);
      if (!rm.ok) return { ok: false, error: rm.error };
      var rd = readPath(ctx.state, rm.meta);
      if (!rd.ok) return { ok: false, error: rd.error };
      return compareAtomic(rm.meta.path, normalizeOp(c.op), c.value, rd.value, rd.exists);
    }
    var res = evalNode(cond);
    if (!res.ok) return { ok: false, value: false, error: res.error, errors: res.error ? [res.error.message] : [] };
    return { ok: true, value: !!res.value };
  }

  /* ============================ 批量注册辅助 ============================ */

  function checkRequiredFields(list, context) {
    var ctx = normalizeContext(context);
    var missing = [], invalid = [];
    if (list === undefined || list === null) return { ok: true, missing: [], invalid: [] };
    if (!Array.isArray(list)) return { ok: false, missing: [], invalid: ["requiresFields 必须是数组"] };
    list.forEach(function (item) {
      if (typeof item !== "string" || !item.trim()) { invalid.push(String(item)); return; }
      if (internalField(item.trim())) return;
      var rm = resolvePathMeta(item.trim(), Object.assign({}, ctx, { allowPlaceholders: true, checkCharacters: false }));
      if (!rm.ok) missing.push(item.trim());
    });
    return { ok: missing.length === 0 && invalid.length === 0, missing: missing, invalid: invalid };
  }

  function validateScoreFields(fields, context) {
    var ctx = normalizeContext(context);
    var errors = [];
    var kind = ctx.kind === "action" ? "action" : "event";
    if (!Array.isArray(fields)) return { ok: false, errors: ["scoreFields 必须是数组"] };
    if (fields.length > 32) errors.push("scoreFields 最多 32 项");
    var totalW = 0;
    fields.forEach(function (sf, i) {
      var prefix = "scoreFields[" + i + "]";
      if (!isPlainObj(sf)) { errors.push(prefix + " 必须是对象"); return; }
      Object.keys(sf).forEach(function (k) {
        if (["path", "weight", "match", "min", "max"].indexOf(k) < 0) errors.push(prefix + " 含未知键 " + k);
      });
      if (typeof sf.path !== "string" || !sf.path.trim()) { errors.push(prefix + " 缺少 path"); return; }
      if (!finiteNum(sf.weight) || sf.weight <= 0) errors.push(prefix + " 的 weight 必须是正数");
      else totalW += sf.weight;
      if (sf.min != null && !finiteNum(sf.min)) errors.push(prefix + " 的 min 必须是数字");
      if (sf.max != null && !finiteNum(sf.max)) errors.push(prefix + " 的 max 必须是数字");
      if (finiteNum(sf.min) && finiteNum(sf.max) && sf.min > sf.max) errors.push(prefix + " 的 min 不能大于 max");
      var rm = resolvePathMeta(sf.path, Object.assign({}, ctx, { allowPlaceholders: true, checkCharacters: false }));
      if (!rm.ok) { errors.push(prefix + " " + sf.path + "：" + rm.error.message); return; }
      var field = rm.meta.field;
      if (!field) { errors.push(prefix + " " + sf.path + " 不是注册字段"); return; }
      if (rm.meta.kind !== "field") { errors.push(prefix + " " + sf.path + " 只能是注册字段，不能是开放标记/穿着槽位"); return; }
      if (kind === "event" && !field.eventScoring) errors.push(prefix + " " + sf.path + " 未声明 eventScoring 权限，不能用于事件评分");
      if (kind === "action" && !field.actionScoring) errors.push(prefix + " " + sf.path + " 未声明 actionScoring 权限，不能用于动作评分");
    });
    if (fields.length && !(totalW > 0)) errors.push("scoreFields 至少需要一个正权重");
    return { ok: errors.length === 0, errors: errors };
  }

  function computeScoreFields(fields, context) {
    var ctx = normalizeContext(context);
    var state = ctx.state;
    if (!state) return { ok: false, score: 0, details: [], errors: ["没有可用的游戏状态"] };
    var kind = ctx.kind === "action" ? "action" : "event";
    if (!Array.isArray(fields) || !fields.length) return { ok: true, score: 0, details: [], errors: [] };
    var details = [], errors = [], sum = 0, wsum = 0;
    fields.forEach(function (sf, i) {
      if (!isPlainObj(sf) || typeof sf.path !== "string") { errors.push("scoreFields[" + i + "] 非法"); return; }
      var weight = finiteNum(sf.weight) && sf.weight > 0 ? sf.weight : 0;
      if (!weight) { errors.push("scoreFields[" + i + "] weight 非法"); return; }
      var rm = resolvePathMeta(sf.path, ctx);
      if (!rm.ok) { errors.push("scoreFields[" + i + "] " + sf.path + "：" + rm.error.message); return; }
      var field = rm.meta.field;
      if (!field || rm.meta.kind !== "field") { errors.push("scoreFields[" + i + "] " + sf.path + " 不是注册字段"); return; }
      if (kind === "event" && !field.eventScoring) { errors.push("字段 " + sf.path + " 未声明 eventScoring，不能参与事件评分"); return; }
      if (kind === "action" && !field.actionScoring) { errors.push("字段 " + sf.path + " 未声明 actionScoring，不能参与动作评分"); return; }
      var rd = readPath(state, rm.meta);
      if (!rd.ok) { errors.push("读取 " + sf.path + " 失败：" + rd.error.message); return; }
      if (!rd.exists || rd.value === undefined) { errors.push("缺少评分参考字段：" + sf.path); return; }
      var val = rd.value, valueScore;
      if (hasOwn(sf, "match")) {
        valueScore = deepEqual(val, sf.match) ? 1 : 0;
      } else if (field.type === "number" || field.type === "integer") {
        if (!finiteNum(val)) { errors.push("评分参考字段 " + sf.path + " 不是数字"); return; }
        var lo = finiteNum(sf.min) ? sf.min : (field.min != null ? field.min : 0);
        var hi = finiteNum(sf.max) ? sf.max : (field.max != null ? field.max : 100);
        if (hi <= lo) valueScore = val > lo ? 1 : 0;
        else valueScore = Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
      } else if (field.type === "boolean") {
        valueScore = val === true ? 1 : 0;
      } else if (field.type === "array") {
        valueScore = Array.isArray(val) && val.length > 0 ? 1 : 0;
      } else {
        valueScore = 0.5; // 未指定 match 的字符串/枚举/对象按中性处理
      }
      sum += valueScore * weight;
      wsum += weight;
      details.push({ path: rm.meta.path, value: clone(val), valueScore: Math.round(valueScore * 1000) / 1000, weight: weight });
    });
    if (errors.length) return { ok: false, score: 0, details: details, errors: errors };
    return { ok: true, score: wsum > 0 ? sum / wsum : 0, details: details, errors: [] };
  }

  /* ============================ 历史 ============================ */

  function getHistory(arg1, arg2) {
    var filter = {}, state = arg2 || null;
    if (typeof arg1 === "number") filter.limit = arg1;
    else if (isPlainObj(arg1)) filter = arg1;
    if (!state && Game.State && Game.State.get) state = Game.State.get();
    if (!state) return [];
    var ws = ensureWorldState(state);
    var rows = ws.history.slice();
    if (filter.path) rows = rows.filter(function (h) { return h.path === filter.path; });
    if (filter.fieldId) rows = rows.filter(function (h) { return h.fieldId === filter.fieldId; });
    if (filter.source) rows = rows.filter(function (h) { return h.source === filter.source; });
    if (filter.operation) rows = rows.filter(function (h) { return h.operation === filter.operation; });
    if (filter.characterId) rows = rows.filter(function (h) { return h.characterId === filter.characterId; });
    if (filter.sinceSeq != null) rows = rows.filter(function (h) { return h.seq > filter.sinceSeq; });
    if (filter.all === true) return clone(rows);
    var limit = filter.limit == null ? 50 : filter.limit;
    if (!isInt(limit) || limit <= 0) limit = 50;
    return clone(rows.slice(-limit));
  }

  /* ============================ 穿着 / 装备接口 ============================ */

  function outfitContext(state, ctx) {
    var c = normalizeContext(ctx);
    c.state = c.state || state;
    var roleErr = validateRole(c.source);
    if (roleErr) return { ok: false, error: makeErr("UNKNOWN_ROLE", roleErr) };
    var of = internalField("player.outfit");
    var re = checkFieldRole(of, c.source, { allowVirtual: true });
    if (re) return { ok: false, error: re };
    if (!c.state) return { ok: false, error: makeErr("NO_STATE", "没有可用的游戏状态") };
    ensureWorldState(c.state);
    return { ok: true, ctx: c };
  }

  function sanitizeOutfitItem(raw, idOverride) {
    if (!isPlainObj(raw)) return { ok: false, error: "物品定义必须是对象" };
    var id = idOverride || raw.id;
    if (!validItemId(id)) return { ok: false, error: "物品 id 非法（需为 1~64 位字母/数字/_/-/:）：" + String(id) };
    var item = { id: id };
    var allowed = ["name", "slot", "type", "category", "style", "color", "material", "description", "tags", "attrs", "icon"];
    Object.keys(raw).forEach(function (k) {
      if (k === "id" || allowed.indexOf(k) >= 0) return;
      // 保留自定义属性，但必须可序列化且不能危险键
      if (DANGEROUS_KEYS[k]) return;
      item[k] = clone(raw[k]);
    });
    allowed.forEach(function (k) { if (raw[k] !== undefined) item[k] = clone(raw[k]); });
    if (typeof item.name !== "string" || !item.name.trim()) item.name = id;
    if (item.slot != null && !ensureRegistry().outfitSlots[item.slot]) return { ok: false, error: "物品 slot 未注册：" + item.slot };
    if (item.tags != null && !Array.isArray(item.tags)) return { ok: false, error: "物品 tags 必须是数组" };
    if (validateDepth(item, MAX_DEPTH, 0)) return { ok: false, error: "物品定义包含过深或非法值" };
    return { ok: true, item: item };
  }

  function outfitChangeFor(state, slot, before, after) {
    return { path: "player.outfit.slots." + slot, fieldId: "player.outfit", operation: "set", before: before, after: after };
  }

  function defineOutfitItem(itemOrId, context) {
    var ctx = context || {};
    var state = ctx.state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return fail("NO_STATE", "没有可用的游戏状态");
    var oc = outfitContext(state, ctx);
    if (!oc.ok) return { ok: false, error: oc.error };
    var raw = isPlainObj(itemOrId) ? itemOrId : Object.assign({}, ctx.item || {}, { id: itemOrId });
    var si = sanitizeOutfitItem(raw);
    if (!si.ok) return fail("INVALID_OUTFIT_ITEM", si.error);
    var ws = ensureWorldState(state);
    var existed = hasOwn(ws.outfit.items, si.item.id);
    ws.outfit.items[si.item.id] = si.item;
    if (ctx.save !== false) scheduleSave(state);
    return { ok: true, item: clone(si.item), created: !existed };
  }

  function getOutfitItem(itemId, state) {
    state = state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return null;
    var ws = ensureWorldState(state);
    return hasOwn(ws.outfit.items, itemId) ? clone(ws.outfit.items[itemId]) : null;
  }

  function listOutfitItems(state) {
    state = state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return [];
    var ws = ensureWorldState(state);
    return Object.keys(ws.outfit.items).map(function (k) { return clone(ws.outfit.items[k]); });
  }

  function equipItem(itemId, context) {
    var ctx = context || {};
    var state = ctx.state || (Game.State && Game.State.get ? Game.State.get() : null);
    var oc = outfitContext(state, ctx);
    if (!oc.ok) return { ok: false, error: oc.error };
    ctx = oc.ctx;
    var ws = ensureWorldState(state);
    if (!hasOwn(ws.outfit.items, itemId)) return fail("UNKNOWN_OUTFIT_ITEM", "物品不存在：" + itemId);
    var item = ws.outfit.items[itemId];
    var slot = ctx.slot || item.slot;
    if (!slot) return fail("MISSING_SLOT", "物品未定义槽位，请在调用时指定 slot");
    var slotDef = registry.outfitSlots[slot];
    if (!slotDef) return fail("UNKNOWN_SLOT", "未知穿着槽位：" + slot);
    if (slotDef.accepts && slotDef.accepts.length && item.type && slotDef.accepts.indexOf(item.type) < 0) {
      return fail("SLOT_TYPE_MISMATCH", "物品类型 " + item.type + " 不能放入槽位 " + slot);
    }
    var before = (ws.outfit.slots[slot] || []).slice();
    var after;
    if (slotDef.multiple) {
      after = before.indexOf(itemId) < 0 ? before.concat([itemId]) : before.slice();
    } else {
      after = [itemId];
    }
    if (deepEqual(before, after)) return { ok: true, changed: false, slot: slot, items: after.slice(), worn: true };
    ws.outfit.slots[slot] = after;
    var change = outfitChangeFor(state, slot, before, after);
    change.reason = ctx.reason || ("穿上 " + (item.name || itemId));
    pushHistory(state, [change], ctx);
    if (ctx.save !== false) scheduleSave(state);
    return { ok: true, changed: true, slot: slot, items: after.slice(), worn: true, replaced: slotDef.multiple ? [] : before };
  }

  function unequipSlot(slot, context) {
    var ctx = context || {};
    var state = ctx.state || (Game.State && Game.State.get ? Game.State.get() : null);
    var oc = outfitContext(state, ctx);
    if (!oc.ok) return { ok: false, error: oc.error };
    ctx = oc.ctx;
    if (!registry.outfitSlots[slot]) return fail("UNKNOWN_SLOT", "未知穿着槽位：" + slot);
    var ws = ensureWorldState(state);
    var before = (ws.outfit.slots[slot] || []).slice();
    if (!before.length) return { ok: true, changed: false, slot: slot, items: [] };
    ws.outfit.slots[slot] = [];
    var change = outfitChangeFor(state, slot, before, []);
    change.reason = ctx.reason || ("脱下 " + slot);
    pushHistory(state, [change], ctx);
    if (ctx.save !== false) scheduleSave(state);
    return { ok: true, changed: true, slot: slot, items: [], removed: before };
  }

  function getOutfit(state) {
    state = state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return { slots: {}, items: [] };
    var ws = ensureWorldState(state);
    var items = [];
    Object.keys(ws.outfit.slots).forEach(function (slot) {
      (ws.outfit.slots[slot] || []).forEach(function (iid) {
        var it = ws.outfit.items[iid];
        items.push({ slot: slot, itemId: iid, name: it && it.name ? it.name : iid, item: it ? clone(it) : null });
      });
    });
    return { slots: clone(ws.outfit.slots), worn: items, items: Object.keys(ws.outfit.items).map(function (k) { return clone(ws.outfit.items[k]); }) };
  }

  function getOutfitSummary(state) {
    state = state || (Game.State && Game.State.get ? Game.State.get() : null);
    if (!state) return "";
    var ws = ensureWorldState(state);
    var parts = [];
    registry.slotOrder.forEach(function (slot) {
      var arr = ws.outfit.slots[slot] || [];
      arr.forEach(function (iid) {
        var it = ws.outfit.items[iid];
        parts.push(it && it.name ? it.name : iid);
      });
    });
    if (parts.length) return parts.join("、");
    var legacy = state.playerStats && typeof state.playerStats.outfit === "string" ? state.playerStats.outfit : "";
    return legacy;
  }

  /* ============================ 模型上下文 ============================ */

  function formatModelValue(field, value, state) {
    if (field.id === "player.outfit") {
      var s = getOutfitSummary(state);
      return s || null;
    }
    if (field.type === "boolean") return value === true ? "是" : "否";
    if (field.type === "enum") {
      var labels = field.optionLabels || {};
      return hasOwn(labels, String(value)) ? String(labels[String(value)]) : String(value);
    }
    if (field.type === "array") return Array.isArray(value) ? value.join("、") : String(value);
    if (field.type === "object") return JSON.stringify(value);
    if (field.type === "number" || field.type === "integer") {
      return String(value) + (field.unit ? field.unit : "");
    }
    return value == null ? "" : String(value);
  }

  function isVisibleToCharacter(field, characterId) {
    if (!field.allowModelRead) return false;
    var vis = field.modelVisibleTo;
    if (vis === "*") return true;
    if (vis === "self") return field.scope === "characterRelationship" && !!characterId;
    if (Array.isArray(vis)) return !!characterId && vis.indexOf(characterId) >= 0;
    return false;
  }

  function getModelContext(characterId, options) {
    var opts = isPlainObj(options) ? options : {};
    var state = opts.state || (Game.State && Game.State.get ? Game.State.get() : null);
    var out = {
      characterId: characterId || null,
      mode: opts.mode || "character",
      fields: {},
      data: {},
      relationships: [],
      lines: [],
      text: ""
    };
    if (!state) return out;
    ensureWorldState(state);
    var reg = ensureRegistry();
    var cid = characterId || null;

    reg.order.forEach(function (id) {
      var f = reg.fieldsById[id];
      if (f.openNamespace) return;
      if (!isVisibleToCharacter(f, cid)) return;
      if (f.scope === "characterRelationship" || f.scope === "character") {
        if (!cid) return;
      }
      var meta;
      if (f.scope === "characterRelationship" || f.scope === "character") {
        meta = { kind: "field", path: f.pathTemplate.replace("{characterId}", cid), characterId: cid, field: f, fieldId: f.id };
      } else {
        meta = { kind: "field", path: f.id, characterId: null, field: f, fieldId: f.id };
      }
      var rd = readPath(state, meta);
      if (!rd.ok || !rd.exists) return;
      var rawVal = rd.value;
      if (f.virtual && f.storage.type === "outfit") {
        var summary = getOutfitSummary(state);
        if (!summary) return;
        out.fields[f.id] = summary;
        out.data[f.id] = summary;
        if (f.promptDisplay) {
          out.lines.push("当前穿着：" + summary + "。");
        }
        return;
      }
      if (rawVal === undefined || rawVal === null) return;
      if (typeof rawVal === "string" && !rawVal.trim()) return;
      if (Array.isArray(rawVal) && !rawVal.length) return;
      var displayVal = formatModelValue(f, rawVal, state);
      if (displayVal === null || displayVal === "") return;
      out.fields[f.id] = clone(rawVal);
      out.data[f.id] = clone(rawVal);

      if (f.scope === "characterRelationship") {
        out.relationships.push({
          characterId: cid,
          fieldId: f.id,
          path: meta.path,
          name: f.name,
          value: rawVal,
          max: f.max,
          min: f.min,
          unit: f.unit || "",
          display: String(displayVal)
        });
        if (f.promptDisplay) {
          // 关系字段由 Model.relationStateLine 按旧格式输出，这里只保留数据
          out.lines.push(""); // 占位不输出
          out.lines.pop();
        }
        return;
      }

      if (f.promptDisplay) {
        if (f.id === "player.name") {
          out.lines.push("玩家姓名：" + String(rawVal) + "。需要称呼玩家时，可以自然使用这个名字；不要生硬重复，也不要编造玩家没有提供的其他资料。");
        } else {
          out.lines.push(f.name + "：" + String(displayVal) + "。");
        }
      }
    });

    out.text = out.lines.join("\n");
    return out;
  }

  /* ============================ 公共 API ============================ */

  var api = {
    VERSION: VERSION,
    TYPES: TYPES.slice(),
    ROLES: ROLES.slice(),
    OPS: OPS.slice(),
    MAX_DEPTH: MAX_DEPTH,
    MAX_NODES: MAX_NODES,
    MAX_EFFECTS: MAX_EFFECTS,
    SLOT_ORDER: SLOT_ORDER.slice(),
    ensureRegistry: function () { return ensureRegistry(); },
    rebuildRegistry: function () { registry = null; ensureRegistry(); return clone(registry.issues); },
    getRegistryIssues: getRegistryIssues,
    listFields: listFields,
    getField: getField,
    hasField: hasField,
    registerField: registerField,
    registerFields: registerFields,
    ensureLegacyPlayerField: ensureLegacyPlayerField,
    ensureLegacyCharField: ensureLegacyCharField,
    createState: createState,
    normalizeState: normalizeState,
    ensureWorldState: ensureWorldState,
    get: get,
    getMany: getMany,
    set: set,
    add: add,
    remove: remove,
    applyEffects: applyEffects,
    validateEffectsStatic: validateEffectsStatic,
    proposeChanges: proposeChanges,
    validateCondition: validateCondition,
    evaluateCondition: evaluateCondition,
    validatePath: function (path, ctx) {
      var rm = resolvePathMeta(path, Object.assign({}, normalizeContext(ctx), { allowPlaceholders: true }));
      return rm.ok ? { ok: true, path: rm.meta.path, fieldId: rm.meta.fieldId, kind: rm.meta.kind } : { ok: false, error: rm.error };
    },
    checkRequiredFields: checkRequiredFields,
    validateScoreFields: validateScoreFields,
    computeScoreFields: computeScoreFields,
    getHistory: getHistory,
    getModelContext: getModelContext,
    isOutfitSlot: function (slot) { return !!ensureRegistry().outfitSlots[slot]; },
    getOutfit: getOutfit,
    getOutfitSummary: getOutfitSummary,
    defineOutfitItem: defineOutfitItem,
    getOutfitItem: getOutfitItem,
    listOutfitItems: listOutfitItems,
    equipItem: equipItem,
    unequipSlot: unequipSlot
  };

  return api;
})();
