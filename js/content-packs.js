/* 内容包管理层（事件包 / 动作包）
 * - 独立持久化：IndexedDB 表 contentPacks（与 saves 分开）或 localStorage 独立命名空间
 * - 导入前校验 + 预览；同 packId 必须由用户明确选择取消 / 保留现有 / 替换；ID 冲突直接拒绝
 * - 内置包不可卸载、可停用；启用/停用与卸载不得污染存档；已触发的互动用快照继续运行
 * - 全局权重/公式只在 Game.ContentRules，内容包仅提供条目自身特征与亲和度
 */
(function (global) {
  "use strict";
  var Game = global.Game = global.Game || {};
  var R = Game.ContentRules || {};
  var DIMS = R.EVENT_DIMS || [];
  var ADIMS = R.ACTION_DIMS || [];
  var CATS = R.CATEGORIES || [];
  var SIGS = R.SIGNAL_TYPES || [];
  var EMO = R.EMOTION_DIMS || [];
  var TRAITS = R.TRAIT_KEYS || [];
  var BP_DIMS = (R.BEHAVIOR_DIMS || []).map(function (d) { return d.key; });

  var mem = {
    loaded: false,
    packs: {},          // packId -> canonical full pack
    builtinDisabled: {}, // builtin packId -> true
    savedAt: {},        // packId -> timestamp
    loadError: ""
  };

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function str(v) { return v == null ? "" : String(v); }
  function isFiniteNum(v) { return typeof v === "number" && isFinite(v); }
  function inList(list, v) { return list.indexOf(v) >= 0; }
  function byteLen(raw) {
    try { return JSON.stringify(raw).length; } catch (e) { return Infinity; }
  }
  function builtinIdOf(type) {
    return type === "interaction-events" ? R.BUILTIN_PACKS.events.packId : R.BUILTIN_PACKS.actions.packId;
  }
  function typeOfBuiltinId(packId) {
    if (packId === R.BUILTIN_PACKS.events.packId) return "interaction-events";
    if (packId === R.BUILTIN_PACKS.actions.packId) return "actions";
    return null;
  }
  function packEntriesKey(type) { return type === "interaction-events" ? "events" : "actions"; }

  function builtinPack(type) {
    var meta = type === "interaction-events" ? R.BUILTIN_PACKS.events : R.BUILTIN_PACKS.actions;
    var list = type === "interaction-events"
      ? ((global.GameData && Array.isArray(GameData.interactionEvents)) ? GameData.interactionEvents : [])
      : ((global.GameData && Array.isArray(GameData.actions)) ? GameData.actions : []);
    var pack = {
      schemaVersion: R.PACK_SCHEMA_VERSION,
      packType: type,
      packId: meta.packId,
      packName: meta.packName,
      packVersion: meta.packVersion,
      description: meta.description,
      enabled: true
    };
    pack[packEntriesKey(type)] = clone(list);
    return pack;
  }

  /* ---------- 校验 ---------- */

  function checkStr(errors, warns, where, val, opts) {
    opts = opts || {};
    if (val == null) {
      if (opts.required) errors.push(where + " 为必填字符串");
      return;
    }
    if (typeof val !== "string") { errors.push(where + " 必须是字符串"); return; }
    var s = val.trim();
    var max = opts.max || R.MAX_STRINGS.short;
    if (opts.required && !s) errors.push(where + " 不能为空");
    if (s.length > max) errors.push(where + " 超过最大长度 " + max);
    if (opts.pattern && s && !opts.pattern.test(s)) errors.push(where + " 格式不合法");
  }

  function checkStrArray(errors, where, val, opts) {
    opts = opts || {};
    if (val == null) {
      if (opts.required) errors.push(where + " 必须是数组");
      return;
    }
    if (!Array.isArray(val)) { errors.push(where + " 必须是数组"); return; }
    if (val.length > (opts.maxItems || R.MAX_STRINGS.array)) errors.push(where + " 数组过长");
    val.forEach(function (v, i) {
      if (typeof v !== "string") { errors.push(where + "[" + i + "] 必须是字符串"); return; }
      if (v.length > (opts.maxLen || 80)) errors.push(where + "[" + i + "] 超过最大长度");
      if (opts.allowed && !inList(opts.allowed, v)) errors.push(where + "[" + i + "] 取值不合法：" + v);
    });
  }

  function checkUnitMap(errors, where, val, opts) {
    opts = opts || {};
    if (val == null) return;
    if (!isObj(val)) { errors.push(where + " 必须是对象"); return; }
    var keys = Object.keys(val);
    if (keys.length > 40) errors.push(where + " 字段过多");
    keys.forEach(function (k) {
      if (opts.allowed && !inList(opts.allowed, k)) { errors.push(where + " 含未知维度：" + k); return; }
      var v = val[k];
      if (!isFiniteNum(v)) { errors.push(where + "." + k + " 必须是有限数字"); return; }
      if (v < (opts.min != null ? opts.min : 0) || v > (opts.max != null ? opts.max : 1)) {
        errors.push(where + "." + k + " 超出范围 " + (opts.min != null ? opts.min : 0) + "~" + (opts.max != null ? opts.max : 1));
      }
    });
  }

  function checkNumberField(errors, where, val, min, max, integer) {
    if (!isFiniteNum(val)) { errors.push(where + " 必须是有限数字"); return; }
    if (integer && Math.floor(val) !== val) { errors.push(where + " 必须是整数"); return; }
    if (val < min || val > max) errors.push(where + " 超出范围 " + min + "~" + max);
  }

  function validateAffinity(errors, warns, where, val) {
    if (val == null) return;
    if (!isObj(val)) { errors.push(where + " 必须是对象（画像维度 -> {target, weight}）"); return; }
    var keys = Object.keys(val);
    if (keys.length > BP_DIMS.length) errors.push(where + " 声明的维度超过上限");
    keys.forEach(function (k) {
      if (!inList(BP_DIMS, k)) { errors.push(where + " 含未知行为画像维度：" + k); return; }
      var a = val[k];
      if (!isObj(a)) { errors.push(where + "." + k + " 必须是 {target, weight} 对象"); return; }
      if (!isFiniteNum(a.target) || a.target < 0 || a.target > 1) errors.push(where + "." + k + ".target 必须是 0~1 的有限数字");
      if (a.weight != null && (!isFiniteNum(a.weight) || a.weight < 0 || a.weight > 1)) errors.push(where + "." + k + ".weight 必须是 0~1 的有限数字");
      if (a.target == null) errors.push(where + "." + k + " 缺少 target");
    });
    if (!keys.length) warns.push(where + " 是空对象，不会产生亲和度差异");
  }

  function validateWeights(errors, where, val, allowedDims) {
    if (!isObj(val)) { errors.push(where + " 必须是权重对象"); return; }
    var keys = Object.keys(val);
    if (!keys.length) { errors.push(where + " 不能为空"); return; }
    var sum = 0;
    keys.forEach(function (k) {
      if (!inList(allowedDims, k)) { errors.push(where + " 含未知维度：" + k); return; }
      if (!isFiniteNum(val[k]) || val[k] < 0) { errors.push(where + "." + k + " 必须是非负有限数字"); return; }
      sum += val[k];
    });
    if (!(sum > 0)) errors.push(where + " 权重和必须大于 0");
  }

  function validateStateConditions(errors, warns, where, val) {
    if (val == null) return;
    if (!isObj(val)) { errors.push(where + " 必须是对象"); return; }
    var keys = Object.keys(val);
    if (!keys.length) { errors.push(where + " 不能为空"); return; }
    keys.forEach(function (k) { if (k !== "require" && k !== "exclude") warns.push(where + " 未知字段 " + k); });
    var any = false;
    ["require", "exclude"].forEach(function (listKey) {
      if (val[listKey] == null) return;
      any = true;
      if (!Array.isArray(val[listKey])) { errors.push(where + "." + listKey + " 必须是数组"); return; }
      if (val[listKey].length > 20) errors.push(where + "." + listKey + " 条件过多（最多 20）");
      val[listKey].forEach(function (cond, i) {
        if (!window.Game || !Game.WorldState || !Game.WorldState.validateCondition) {
          errors.push("世界状态模块未加载，无法校验 " + where);
          return;
        }
        var vr = Game.WorldState.validateCondition(cond, { allowPlaceholders: true });
        if (!vr.ok) errors.push(where + "." + listKey + "[" + i + "]：" + vr.errors.join("；"));
      });
    });
    if (!any) errors.push(where + " 至少需要 require 或 exclude");
  }

  function validateScoreFields(errors, where, val, kind) {
    if (val == null) return;
    if (!window.Game || !Game.WorldState || !Game.WorldState.validateScoreFields) {
      errors.push("世界状态模块未加载，无法校验 " + where);
      return;
    }
    var vr = Game.WorldState.validateScoreFields(val, { kind: kind, allowPlaceholders: true });
    if (!vr.ok) vr.errors.forEach(function (e) { errors.push(where + "：" + e); });
  }

  function validateRequiresFields(errors, where, val) {
    if (val == null) return;
    if (!Array.isArray(val)) { errors.push(where + " 必须是数组"); return; }
    if (val.length > 40) errors.push(where + " 字段过多（最多 40）");
    val.forEach(function (item, i) {
      if (typeof item !== "string" || !item.trim()) errors.push(where + "[" + i + "] 必须是非空字符串");
    });
    if (!window.Game || !Game.WorldState || !Game.WorldState.checkRequiredFields) {
      errors.push("世界状态模块未加载，无法校验 " + where);
      return;
    }
    var cr = Game.WorldState.checkRequiredFields(val, { allowPlaceholders: true, checkCharacters: false });
    (cr.missing || []).forEach(function (x) { errors.push(where + " 引用了未注册字段：" + x); });
    (cr.invalid || []).forEach(function (x) { errors.push(where + " 含非法字段声明：" + x); });
  }

  function validateEventEntry(errors, warns, entry, idx) {
    var tag = "events[" + idx + "]" + (entry && entry.id ? "(" + entry.id + ")" : "");
    if (!isObj(entry)) { errors.push(tag + " 必须是对象"); return; }
    var idStr = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!idStr) errors.push(tag + " 缺少 id");
    else if (!R.ENTRY_ID_RE.test(idStr)) errors.push(tag + " id 格式不合法");
    checkStr(errors, warns, tag + ".title", entry.title, { required: true, max: R.MAX_STRINGS.title });
    if (typeof entry.category !== "string" || !inList(CATS, entry.category)) errors.push(tag + ".category 必须是 " + CATS.join("/"));
    if (entry.enabled != null && typeof entry.enabled !== "boolean") errors.push(tag + ".enabled 必须是布尔值");
    checkStr(errors, warns, tag + ".background", entry.background, { required: true, max: R.MAX_STRINGS.long });
    ["narrativeIntent", "narrativeGuidance"].forEach(function (k) {
      if (entry[k] != null) checkStr(errors, warns, tag + "." + k, entry[k], { max: R.MAX_STRINGS.long });
    });
    ["theme", "potentialDirections"].forEach(function (k) {
      if (entry[k] != null) checkStrArray(errors, tag + "." + k, entry[k], { maxItems: 30, maxLen: 80 });
    });
    if (entry.eligible != null) {
      if (!isObj(entry.eligible)) errors.push(tag + ".eligible 必须是对象");
      else {
        var el = entry.eligible;
        if (el.places != null) checkStrArray(errors, tag + ".eligible.places", el.places, { allowed: R.getValidPlaceIds ? R.getValidPlaceIds() : R.PLACES, maxItems: 20 });
        if (el.slots != null) checkStrArray(errors, tag + ".eligible.slots", el.slots, { allowed: R.SLOTS, maxItems: R.SLOTS.length });
        if (el.participants != null) checkStrArray(errors, tag + ".eligible.participants", el.participants, { maxItems: 20 });
        if (el.requiredFlags != null) checkStrArray(errors, tag + ".eligible.requiredFlags", el.requiredFlags, { maxItems: 40 });
        if (el.forbiddenFlags != null) checkStrArray(errors, tag + ".eligible.forbiddenFlags", el.forbiddenFlags, { maxItems: 40 });
        if (el.requiresPresent != null && typeof el.requiresPresent !== "boolean") errors.push(tag + ".eligible.requiresPresent 必须是布尔值");
        if (el.minRelationship != null) {
          if (!isObj(el.minRelationship)) errors.push(tag + ".eligible.minRelationship 必须是对象");
          else {
            Object.keys(el.minRelationship).forEach(function (k) {
              if (k !== "affection" && k !== "trust") { warns.push(tag + ".eligible.minRelationship 未知字段 " + k); return; }
              checkNumberField(errors, tag + ".eligible.minRelationship." + k, el.minRelationship[k], 0, 100, false);
            });
          }
        }
        Object.keys(el).forEach(function (k) {
          if (!inList(["places", "slots", "participants", "requiresPresent", "minRelationship", "requiredFlags", "forbiddenFlags"], k)) warns.push(tag + ".eligible 未知字段 " + k);
        });
      }
    }
    var hasScoreFieldsEv = Array.isArray(entry.scoreFields) && entry.scoreFields.length > 0;
    if (entry.scoring != null) {
      if (!isObj(entry.scoring)) errors.push(tag + ".scoring 必须是对象");
      else {
        if (entry.scoring.base != null) checkNumberField(errors, tag + ".scoring.base", entry.scoring.base, 0, 100, false);
        if (entry.scoring.weights != null) validateWeights(errors, tag + ".scoring.weights", entry.scoring.weights, hasScoreFieldsEv ? DIMS.concat(["stateFit"]) : DIMS);
        Object.keys(entry.scoring).forEach(function (k) { if (k !== "base" && k !== "weights") warns.push(tag + ".scoring 未知字段 " + k); });
      }
    }
    validateStateConditions(errors, warns, tag + ".stateConditions", entry.stateConditions);
    validateScoreFields(errors, tag + ".scoreFields", entry.scoreFields, "event");
    validateRequiresFields(errors, tag + ".requiresFields", entry.requiresFields);
    if (entry.duration != null) {
      if (!isObj(entry.duration)) errors.push(tag + ".duration 必须是对象");
      else {
        var du = entry.duration;
        if (du.minTurns != null) checkNumberField(errors, tag + ".duration.minTurns", du.minTurns, 1, 20, true);
        if (du.maxTurns != null) checkNumberField(errors, tag + ".duration.maxTurns", du.maxTurns, 1, 30, true);
        if (du.minTurns != null && du.maxTurns != null && du.maxTurns < du.minTurns) errors.push(tag + ".duration.maxTurns 不能小于 minTurns");
        if (du.preferredActionRate != null) checkNumberField(errors, tag + ".duration.preferredActionRate", du.preferredActionRate, 0, 1, false);
        Object.keys(du).forEach(function (k) { if (!inList(["minTurns", "maxTurns", "preferredActionRate"], k)) warns.push(tag + ".duration 未知字段 " + k); });
      }
    }
    if (entry.actionCategories != null) {
      checkStrArray(errors, tag + ".actionCategories", entry.actionCategories, { allowed: CATS, maxItems: CATS.length });
      if (Array.isArray(entry.actionCategories) && !entry.actionCategories.length) warns.push(tag + ".actionCategories 为空：事件只接话不抽动作");
    } else warns.push(tag + " 未声明 actionCategories，将使用默认 daily/emotion");
    if (entry.endConditions != null) {
      if (!isObj(entry.endConditions)) errors.push(tag + ".endConditions 必须是对象");
      else {
        ["allowNaturalEnd", "endAtMaxTurns", "endOnPlayerLeave"].forEach(function (k) {
          if (entry.endConditions[k] != null && typeof entry.endConditions[k] !== "boolean") errors.push(tag + ".endConditions." + k + " 必须是布尔值");
        });
        if (entry.endConditions.naturalEndChance != null) checkNumberField(errors, tag + ".endConditions.naturalEndChance", entry.endConditions.naturalEndChance, 0, 1, false);
        Object.keys(entry.endConditions).forEach(function (k) { if (!inList(["allowNaturalEnd", "endAtMaxTurns", "endOnPlayerLeave", "naturalEndChance"], k)) warns.push(tag + ".endConditions 未知字段 " + k); });
      }
    }
    if (entry.cooldown != null) {
      if (!isObj(entry.cooldown)) errors.push(tag + ".cooldown 必须是对象");
      else {
        ["sameEventTurns", "sameCategoryTurns"].forEach(function (k) {
          if (entry.cooldown[k] != null) checkNumberField(errors, tag + ".cooldown." + k, entry.cooldown[k], 0, 50, true);
        });
        Object.keys(entry.cooldown).forEach(function (k) { if (!inList(["sameEventTurns", "sameCategoryTurns"], k)) warns.push(tag + ".cooldown 未知字段 " + k); });
      }
    }
    checkUnitMap(errors, tag + ".moodAffinity", entry.moodAffinity, { allowed: EMO });
    checkUnitMap(errors, tag + ".personalityPref", entry.personalityPref, { allowed: TRAITS });
    checkUnitMap(errors, tag + ".signalAffinity", entry.signalAffinity, { allowed: SIGS });
    checkUnitMap(errors, tag + ".signalAvoid", entry.signalAvoid, { allowed: SIGS });
    validateAffinity(errors, warns, tag + ".characterAffinity", entry.characterAffinity);
    var known = ["id", "title", "category", "enabled", "background", "theme", "potentialDirections", "narrativeIntent", "narrativeGuidance", "eligible", "scoring", "stateConditions", "scoreFields", "requiresFields", "duration", "actionCategories", "endConditions", "cooldown", "moodAffinity", "personalityPref", "signalAffinity", "signalAvoid", "characterAffinity"];
    Object.keys(entry).forEach(function (k) { if (!inList(known, k)) warns.push(tag + " 含未识别字段 " + k + "（将保留在导出中，运行时不使用）"); });
  }

  function validateActionEntry(errors, warns, entry, idx) {
    var tag = "actions[" + idx + "]" + (entry && entry.id ? "(" + entry.id + ")" : "");
    if (!isObj(entry)) { errors.push(tag + " 必须是对象"); return; }
    var idStr = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!idStr) errors.push(tag + " 缺少 id");
    else if (!R.ENTRY_ID_RE.test(idStr)) errors.push(tag + " id 格式不合法");
    checkStr(errors, warns, tag + ".name", entry.name, { required: true, max: R.MAX_STRINGS.title });
    if (typeof entry.category !== "string" || !inList(CATS, entry.category)) errors.push(tag + ".category 必须是 " + CATS.join("/"));
    if (entry.enabled != null && typeof entry.enabled !== "boolean") errors.push(tag + ".enabled 必须是布尔值");
    ["description", "intent", "narrativeIntent", "narrativeGuidance"].forEach(function (k) {
      if (entry[k] != null) checkStr(errors, warns, tag + "." + k, entry[k], { max: R.MAX_STRINGS.long });
    });
    var intentOrDesc = (typeof entry.intent === "string" && entry.intent.trim()) || (typeof entry.description === "string" && entry.description.trim());
    if (!intentOrDesc) errors.push(tag + " 至少需要 intent 或 description 之一");
    if (entry.interaction != null && entry.interaction !== "none" && entry.interaction !== "response") errors.push(tag + ".interaction 只能是 none / response");
    if (entry.requirements != null) {
      if (!isObj(entry.requirements)) errors.push(tag + ".requirements 必须是对象");
      else {
        ["minAffection", "minTrust", "maxAffection", "maxTrust"].forEach(function (k) {
          if (entry.requirements[k] != null) checkNumberField(errors, tag + ".requirements." + k, entry.requirements[k], 0, 100, false);
        });
        if (entry.requirements.minAffection != null && entry.requirements.maxAffection != null && entry.requirements.maxAffection < entry.requirements.minAffection) errors.push(tag + ".requirements.maxAffection 不能小于 minAffection");
        if (entry.requirements.minTrust != null && entry.requirements.maxTrust != null && entry.requirements.maxTrust < entry.requirements.minTrust) errors.push(tag + ".requirements.maxTrust 不能小于 minTrust");
        Object.keys(entry.requirements).forEach(function (k) { if (!inList(["minAffection", "minTrust", "maxAffection", "maxTrust"], k)) warns.push(tag + ".requirements 未知字段 " + k); });
      }
    }
    var hasScoreFieldsAct = Array.isArray(entry.scoreFields) && entry.scoreFields.length > 0;
    if (entry.considerations != null) validateWeights(errors, tag + ".considerations", entry.considerations, hasScoreFieldsAct ? ADIMS.concat(["stateFit"]) : ADIMS);
    else warns.push(tag + " 未声明 considerations，将使用默认六维权重");
    validateStateConditions(errors, warns, tag + ".stateConditions", entry.stateConditions);
    validateScoreFields(errors, tag + ".scoreFields", entry.scoreFields, "action");
    validateRequiresFields(errors, tag + ".requiresFields", entry.requiresFields);
    if (entry.context != null) {
      if (!isObj(entry.context)) errors.push(tag + ".context 必须是对象");
      else {
        if (entry.context.base != null) checkNumberField(errors, tag + ".context.base", entry.context.base, 0, 1, false);
        if (entry.context.alone != null) checkNumberField(errors, tag + ".context.alone", entry.context.alone, -0.5, 0.5, false);
        if (entry.context.crowd != null) checkNumberField(errors, tag + ".context.crowd", entry.context.crowd, -0.5, 0.5, false);
        checkUnitMap(errors, tag + ".context.places", entry.context.places, { allowed: R.getValidPlaceIds ? R.getValidPlaceIds() : R.PLACES });
        checkUnitMap(errors, tag + ".context.slots", entry.context.slots, { allowed: R.SLOTS });
        Object.keys(entry.context).forEach(function (k) { if (!inList(["base", "alone", "crowd", "places", "slots"], k)) warns.push(tag + ".context 未知字段 " + k); });
      }
    }
    if (entry.cooldownTurns != null) checkNumberField(errors, tag + ".cooldownTurns", entry.cooldownTurns, 0, 20, true);
    if (entry.repeatPenalty != null) checkNumberField(errors, tag + ".repeatPenalty", entry.repeatPenalty, 0, 1, false);
    checkUnitMap(errors, tag + ".personalityPref", entry.personalityPref, { allowed: TRAITS });
    checkUnitMap(errors, tag + ".emotionFit", entry.emotionFit, { allowed: EMO });
    checkUnitMap(errors, tag + ".signalAffinity", entry.signalAffinity, { allowed: SIGS });
    checkUnitMap(errors, tag + ".signalAvoid", entry.signalAvoid, { allowed: SIGS });
    validateAffinity(errors, warns, tag + ".characterAffinity", entry.characterAffinity);
    if (entry.effects != null) {
      if (!isObj(entry.effects)) errors.push(tag + ".effects 必须是对象");
      else {
        ["onInitiate", "onAccepted", "onRejected"].forEach(function (k) {
          if (entry.effects[k] != null) checkStrArray(errors, tag + ".effects." + k, entry.effects[k], { maxItems: 20, maxLen: 120 });
        });
        Object.keys(entry.effects).forEach(function (k) { if (!inList(["onInitiate", "onAccepted", "onRejected"], k)) warns.push(tag + ".effects 未识别字段 " + k); });
      }
    }
    var known = ["id", "name", "category", "enabled", "description", "intent", "narrativeIntent", "narrativeGuidance", "interaction", "requirements", "stateConditions", "scoreFields", "requiresFields", "considerations", "context", "characterAffinity", "cooldownTurns", "repeatPenalty", "personalityPref", "emotionFit", "signalAffinity", "signalAvoid", "effects"];
    Object.keys(entry).forEach(function (k) { if (!inList(known, k)) warns.push(tag + " 含未识别字段 " + k + "（将保留在导出中，运行时不使用）"); });
  }

  function validatePack(raw) {
    var errors = [], warnings = [];
    if (!isObj(raw)) return { ok: false, errors: ["内容包必须是一个 JSON 对象"], warnings: warnings };
    if (byteLen(raw) > R.MAX_PACK_BYTES) errors.push("内容包过大（上限 " + Math.round(R.MAX_PACK_BYTES / 1024) + " KB）");
    if (raw.schemaVersion !== R.PACK_SCHEMA_VERSION) errors.push("schemaVersion 必须是 " + R.PACK_SCHEMA_VERSION);
    var type = raw.packType;
    if (!inList(R.PACK_TYPES, type)) errors.push("packType 只能是 " + R.PACK_TYPES.join(" / "));
    var pid = typeof raw.packId === "string" ? raw.packId.trim() : "";
    if (!pid) errors.push("缺少 packId");
    else {
      if (!R.PACK_ID_RE.test(pid)) errors.push("packId 格式不合法（3~64 位字母数字 . _ -，且以字母数字开头）");
      if (pid.indexOf(R.RESERVED_PACK_PREFIX) === 0) errors.push("packId 不能以 builtin. 开头（系统保留）");
    }
    checkStr(errors, warnings, "packName", raw.packName, { required: true, max: R.MAX_STRINGS.packName });
    checkStr(errors, warnings, "packVersion", raw.packVersion, { required: true, max: R.MAX_STRINGS.packVersion, pattern: /^[0-9A-Za-z][0-9A-Za-z._+-]*$/ });
    if (raw.description != null) checkStr(errors, warnings, "description", raw.description, { max: R.MAX_STRINGS.description });
    if (raw.enabled != null && typeof raw.enabled !== "boolean") errors.push("enabled 必须是布尔值");
    validateRequiresFields(errors, "requiresFields", raw.requiresFields);
    var key = packEntriesKey(type);
    var entries = key ? raw[key] : null;
    if (!Array.isArray(entries)) errors.push(key + " 必须是数组");
    else if (entries.length < 1) errors.push(key + " 至少需要 1 个条目");
    else if (entries.length > R.MAX_ENTRIES_PER_PACK) errors.push(key + " 条目数超过上限 " + R.MAX_ENTRIES_PER_PACK);
    else {
      var seen = {};
      entries.forEach(function (entry, i) {
        var eid = entry && typeof entry.id === "string" ? entry.id.trim() : "";
        if (eid) {
          if (seen[eid]) errors.push(key + "[" + i + "] id 在包内重复：" + eid);
          else seen[eid] = true;
        }
        if (type === "interaction-events") validateEventEntry(errors, warnings, entry, i);
        else if (type === "actions") validateActionEntry(errors, warnings, entry, i);
      });
    }
    var knownTop = ["schemaVersion", "packType", "packId", "packName", "packVersion", "description", "enabled", "requiresFields", "events", "actions"];
    Object.keys(raw).forEach(function (k) { if (!inList(knownTop, k)) warnings.push("顶层含未识别字段 " + k + "（将保留在导出中，运行时不使用）"); });
    if (errors.length > 30) { errors = errors.slice(0, 30); errors.push("……还有更多错误已省略"); }
    return {
      ok: errors.length === 0,
      packType: type,
      packId: pid,
      packName: typeof raw.packName === "string" ? raw.packName.trim() : "",
      packVersion: typeof raw.packVersion === "string" ? raw.packVersion.trim() : "",
      errors: errors,
      warnings: warnings,
      summary: { itemCount: Array.isArray(entries) ? entries.length : 0 }
    };
  }

  /* ---------- 安装 / 冲突 ---------- */

  function canonicalPack(raw) {
    var out = clone(raw);
    if (typeof out.packId === "string") out.packId = out.packId.trim();
    if (typeof out.packName === "string") out.packName = out.packName.trim();
    if (typeof out.packVersion === "string") out.packVersion = out.packVersion.trim();
    if (out.description != null) out.description = String(out.description);
    if (out.enabled == null) out.enabled = true;
    return out;
  }

  function allContentUsage(excludePackId) {
    // id -> {packId, packName, builtin}
    var use = {};
    ["interaction-events", "actions"].forEach(function (type) {
      var bp = builtinPack(type);
      var key = packEntriesKey(type);
      (bp[key] || []).forEach(function (e) {
        if (e && e.id) use[String(e.id)] = { packId: bp.packId, packName: bp.packName, builtin: true };
      });
    });
    Object.keys(mem.packs).forEach(function (pid) {
      if (pid === excludePackId) return;
      var p = mem.packs[pid];
      var entries = p[packEntriesKey(p.packType)] || [];
      entries.forEach(function (e) {
        if (e && e.id) use[String(e.id)] = { packId: pid, packName: p.packName, builtin: false };
      });
    });
    return use;
  }

  function contentConflictsFor(raw, excludePackId) {
    var use = allContentUsage(excludePackId);
    var key = packEntriesKey(raw.packType);
    var conflicts = [];
    (Array.isArray(raw[key]) ? raw[key] : []).forEach(function (e) {
      var id = e && e.id != null ? String(e.id) : "";
      if (id && use[id]) conflicts.push({ id: id, ownerPackId: use[id].packId, ownerPackName: use[id].packName, builtin: use[id].builtin });
    });
    return conflicts;
  }

  async function ensureLoaded() {
    if (!mem.loaded) await load();
  }

  function packMeta(pack, builtin) {
    var key = packEntriesKey(pack.packType);
    var entries = Array.isArray(pack[key]) ? pack[key] : [];
    return {
      packId: pack.packId,
      packType: pack.packType,
      packName: pack.packName,
      packVersion: pack.packVersion,
      description: pack.description || "",
      enabled: builtin ? !mem.builtinDisabled[pack.packId] : pack.enabled !== false,
      builtin: !!builtin,
      count: entries.length,
      entries: entries.map(function (e) {
        return { id: e && e.id ? String(e.id) : "", name: e && (e.title || e.name) ? String(e.title || e.name) : "", category: e && e.category ? String(e.category) : "", enabled: !e || e.enabled !== false };
      }),
      savedAt: mem.savedAt[pack.packId] || null
    };
  }

  async function load() {
    mem.loadError = "";
    mem.packs = {};
    mem.builtinDisabled = {};
    mem.savedAt = {};
    mem.loaded = true;
    if (!Game.Store || !Game.Store.contentReadAll) return { ok: true, packs: listPacks() };
    try {
      var items = await Game.Store.contentReadAll();
      Object.keys(items || {}).forEach(function (key) {
        var val = items[key];
        if (key === "meta:builtins") {
          if (isObj(val) && isObj(val.builtinDisabled)) {
            Object.keys(val.builtinDisabled).forEach(function (pid) {
              if (typeOfBuiltinId(pid) && val.builtinDisabled[pid]) mem.builtinDisabled[pid] = true;
            });
          }
          return;
        }
        if (key.indexOf("pack:") !== 0) return;
        var raw = isObj(val) ? val.pack : val;
        if (!isObj(raw)) { mem.loadError = "内容库记录格式不对，已跳过：" + key; return; }
        var v = validatePack(raw);
        if (!v.ok) { mem.loadError = "已安装内容包校验失败（" + key + "）：" + v.errors[0]; return; }
        if (typeOfBuiltinId(v.packId)) { mem.loadError = "内容库记录与内置包 ID 冲突，已跳过：" + v.packId; return; }
        mem.packs[v.packId] = canonicalPack(raw);
        mem.savedAt[v.packId] = (isObj(val) && val.savedAt) || null;
      });
    } catch (e) {
      mem.loadError = "读取内容库失败：" + ((e && e.message) || String(e));
    }
    return { ok: !mem.loadError, error: mem.loadError, packs: listPacks() };
  }

  async function previewImport(raw) {
    await ensureLoaded();
    var v = validatePack(raw);
    var out = {
      ok: v.ok,
      schemaVersion: R.PACK_SCHEMA_VERSION,
      packType: v.packType || null,
      packId: v.packId || "",
      packName: v.packName || "",
      packVersion: v.packVersion || "",
      description: isObj(raw) && raw.description != null ? String(raw.description) : "",
      itemCount: v.summary ? v.summary.itemCount : 0,
      newCount: 0,
      existingCount: 0,
      packIdConflict: false,
      builtinReserved: false,
      existingPack: null,
      contentConflicts: [],
      samePackItemOverlap: 0,
      errors: v.errors.slice(),
      warnings: v.warnings.slice(),
      canImportNew: false,
      canReplace: false
    };
    if (!isObj(raw)) return out;
    var reserved = !!(v.packId && v.packId.indexOf(R.RESERVED_PACK_PREFIX) === 0);
    out.builtinReserved = reserved;
    var existing = v.packId ? mem.packs[v.packId] : null;
    out.packIdConflict = !!(existing || reserved);
    if (existing) out.existingPack = packMeta(existing, false);
    var exclude = existing ? v.packId : null;
    out.contentConflicts = v.ok ? contentConflictsFor(raw, exclude) : [];
    var key = packEntriesKey(v.packType);
    var entries = (v.ok && isObj(raw) && Array.isArray(raw[key])) ? raw[key] : [];
    var allUse = {};
    ["interaction-events", "actions"].forEach(function (t) {
      var bp = builtinPack(t), bk = packEntriesKey(t);
      (bp[bk] || []).forEach(function (e) { if (e && e.id) allUse[String(e.id)] = bp.packId; });
    });
    Object.keys(mem.packs).forEach(function (pid) {
      var p = mem.packs[pid], pk = packEntriesKey(p.packType);
      (p[pk] || []).forEach(function (e) { if (e && e.id) allUse[String(e.id)] = pid; });
    });
    var existingSame = {};
    if (existing) (existing[key] || []).forEach(function (e) { if (e && e.id) existingSame[String(e.id)] = true; });
    entries.forEach(function (e) {
      var id = e && e.id ? String(e.id) : "";
      if (!id) return;
      if (allUse[id]) out.existingCount += 1; else out.newCount += 1;
      if (existingSame[id]) out.samePackItemOverlap += 1;
    });
    if (existing && existing.packType !== v.packType) {
      out.errors.push("已存在同 packId 的内容包类型不同（" + existing.packType + "），不能替换");
    }
    if (out.contentConflicts.length) {
      var names = out.contentConflicts.slice(0, 8).map(function (c) { return c.id + "（属于 " + c.ownerPackName + "）"; }).join("、");
      out.errors.push("有 " + out.contentConflicts.length + " 个条目 ID 与现有内容冲突：" + names + (out.contentConflicts.length > 8 ? " 等" : ""));
    }
    out.canImportNew = out.ok && !out.builtinReserved && !existing && !out.contentConflicts.length;
    out.canReplace = out.ok && !out.builtinReserved && !!existing && existing.packType === v.packType && !out.contentConflicts.length;
    out.ok = out.errors.length === 0;
    return out;
  }

  async function importPack(raw, opts) {
    opts = opts || {};
    await ensureLoaded();
    var v = validatePack(raw);
    if (!v.ok) return { ok: false, code: "VALIDATION_FAILED", errors: v.errors.slice(), warnings: v.warnings.slice() };
    if (v.packId.indexOf(R.RESERVED_PACK_PREFIX) === 0) return { ok: false, code: "RESERVED_PACK_ID", errors: ["packId 不能以 builtin. 开头"], warnings: v.warnings.slice() };
    var existing = mem.packs[v.packId] || null;
    if (existing) {
      if (existing.packType !== v.packType) return { ok: false, code: "PACK_TYPE_CONFLICT", errors: ["已安装同 packId 的内容包类型不同，不能替换"] };
      if (!opts.replaceExisting) {
        return {
          ok: false, code: "PACK_ID_CONFLICT",
          errors: ["已安装同 packId 的内容包「" + existing.packName + "」。请明确选择取消、保留现有包或替换现有包。"],
          existingPack: packMeta(existing, false)
        };
      }
    }
    var conflicts = contentConflictsFor(raw, existing ? v.packId : null);
    if (conflicts.length) {
      return {
        ok: false, code: "CONTENT_ID_CONFLICT",
        conflicts: conflicts,
        errors: ["有 " + conflicts.length + " 个条目 ID 与现有内容冲突，不能导入"],
        warnings: v.warnings.slice()
      };
    }
    var canonical = canonicalPack(raw);
    if (opts.enabled === false) canonical.enabled = false;
    var record = { packId: canonical.packId, packType: canonical.packType, savedAt: Date.now(), pack: canonical };
    try {
      await Game.Store.contentPut("pack:" + canonical.packId, record);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["写入内容库失败：" + ((e && e.message) || String(e))], warnings: v.warnings.slice() };
    }
    mem.packs[canonical.packId] = canonical;
    mem.savedAt[canonical.packId] = record.savedAt;
    return { ok: true, replaced: !!existing, pack: packMeta(canonical, false), warnings: v.warnings.slice(), summary: v.summary };
  }

  async function setEnabled(packId, enabled) {
    await ensureLoaded();
    var on = !!enabled;
    var builtinType = typeOfBuiltinId(packId);
    if (builtinType) {
      var disabled = clone(mem.builtinDisabled || {});
      if (on) delete disabled[packId]; else disabled[packId] = true;
      try {
        await Game.Store.contentPut("meta:builtins", { builtinDisabled: disabled });
      } catch (e) {
        return { ok: false, code: "STORAGE_ERROR", errors: ["写入内容库失败：" + ((e && e.message) || String(e))] };
      }
      mem.builtinDisabled = disabled;
      return { ok: true, packId: packId, enabled: on };
    }
    var existing = mem.packs[packId];
    if (!existing) return { ok: false, code: "NOT_FOUND", errors: ["未找到内容包：" + packId] };
    var updated = clone(existing);
    updated.enabled = on;
    var record = { packId: packId, packType: updated.packType, savedAt: mem.savedAt[packId] || Date.now(), pack: updated };
    try {
      await Game.Store.contentPut("pack:" + packId, record);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["写入内容库失败：" + ((e && e.message) || String(e))] };
    }
    mem.packs[packId] = updated;
    return { ok: true, packId: packId, enabled: on };
  }

  async function removePack(packId) {
    await ensureLoaded();
    if (typeOfBuiltinId(packId)) return { ok: false, code: "BUILTIN_NOT_REMOVABLE", errors: ["内置内容包不可卸载，只能停用"] };
    var existing = mem.packs[packId];
    if (!existing) return { ok: false, code: "NOT_FOUND", errors: ["未找到内容包：" + packId] };
    try {
      await Game.Store.contentDelete("pack:" + packId);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["删除内容包失败：" + ((e && e.message) || String(e))] };
    }
    delete mem.packs[packId];
    delete mem.savedAt[packId];
    return { ok: true, packId: packId };
  }

  function listPacks() {
    var out = [];
    ["interaction-events", "actions"].forEach(function (type) {
      var bp = builtinPack(type);
      out.push(packMeta(bp, true));
    });
    Object.keys(mem.packs).map(function (pid) { return mem.packs[pid]; }).sort(function (a, b) {
      return (mem.savedAt[a.packId] || 0) - (mem.savedAt[b.packId] || 0);
    }).forEach(function (p) { out.push(packMeta(p, false)); });
    return out;
  }

  function getPack(packId) {
    var bt = typeOfBuiltinId(packId);
    if (bt) {
      var m = builtinPack(bt);
      m.enabled = !mem.builtinDisabled[packId];
      return m;
    }
    return mem.packs[packId] ? clone(mem.packs[packId]) : null;
  }

  function exportPack(packId) {
    var p = getPack(packId);
    if (!p) return null;
    return JSON.stringify(p, null, 2);
  }

  function activeEntries(type) {
    var key = packEntriesKey(type);
    var out = [];
    var bp = builtinPack(type);
    if (!mem.builtinDisabled[bp.packId]) {
      (bp[key] || []).forEach(function (e) {
        if (!isObj(e)) return;
        var copy = clone(e);
        copy.packId = bp.packId;
        copy.builtin = true;
        copy.source = bp.packName;
        out.push(copy);
      });
    }
    Object.keys(mem.packs).forEach(function (pid) {
      var p = mem.packs[pid];
      if (p.packType !== type || p.enabled === false) return;
      (p[key] || []).forEach(function (e) {
        if (!isObj(e)) return;
        var copy = clone(e);
        copy.packId = pid;
        copy.builtin = false;
        copy.source = p.packName;
        out.push(copy);
      });
    });
    return out;
  }

  /* 供调试面板解释“条目为什么不在当前库里”（停用包等） */
  function disabledLibrary(type) {
    var key = packEntriesKey(type);
    var out = [];
    var bp = builtinPack(type);
    if (mem.builtinDisabled[bp.packId]) {
      (bp[key] || []).forEach(function (e) {
        out.push({ id: e && e.id ? String(e.id) : "", name: e && (e.title || e.name) ? String(e.title || e.name) : "", packId: bp.packId, packName: bp.packName, builtin: true, reason: "内置内容包已停用" });
      });
    }
    Object.keys(mem.packs).forEach(function (pid) {
      var p = mem.packs[pid];
      if (p.packType !== type || p.enabled !== false) return;
      (p[key] || []).forEach(function (e) {
        out.push({ id: e && e.id ? String(e.id) : "", name: e && (e.title || e.name) ? String(e.title || e.name) : "", packId: pid, packName: p.packName, builtin: false, reason: "内容包已停用" });
      });
    });
    return out;
  }

  function loadInfo() { return { loaded: mem.loaded, error: mem.loadError }; }
  function resetMemory() {
    mem.loaded = false; mem.packs = {}; mem.builtinDisabled = {}; mem.savedAt = {}; mem.loadError = "";
  }

  Game.ContentPacks = {
    validatePack: validatePack,
    load: load,
    ensureLoaded: ensureLoaded,
    previewImport: previewImport,
    importPack: importPack,
    canonicalizePack: canonicalPack,
    setEnabled: setEnabled,
    removePack: removePack,
    listPacks: listPacks,
    getPack: getPack,
    exportPack: exportPack,
    activeEvents: function () { return activeEntries("interaction-events"); },
    activeActions: function () { return activeEntries("actions"); },
    disabledLibrary: disabledLibrary,
    loadInfo: loadInfo,
    resetMemory: resetMemory,
    builtinPackId: builtinIdOf
  };
})(typeof window !== "undefined" ? window : globalThis);
