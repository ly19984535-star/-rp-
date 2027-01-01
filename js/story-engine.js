/* 通用剧情引擎 —— 节点执行、条件分支、变量、进度持久化与剧情包管理
 *
 * 严格边界：
 *   - 本模块不碰 DOM、不写 CSS、不拼 HTML；只产出结构化卡片描述（getCard）。
 *   - 模型不能决定剧情跳转：跳转只由脚本的 nextNodeId / branches / option.nextNodeId 与条件系统决定。
 *   - 条件系统只解释声明式 JSON 对象：
 *       · 旧局部变量条件：{ var, op: eq/ne, value } / { var, exists } / all / any / not
 *       · 世界状态条件：{ path, op: eq/neq/gt/gte/lt/lte/in/contains/exists, value }（交给 WorldState 统一求值）
 *     两种条件可互相嵌套，绝不 eval 任意字符串。
 *   - 剧情变量与正式游戏状态分开：variables.* 是剧情局部变量；player.* 通过 WorldState 事务写入统一玩家资料。
 *   - 节点 when / fallbackNodeId、节点 effects、选项 when / effects 统一由 WorldState 校验/执行；
 *     选项 effects 失败时不能选、不写变量；节点效果失败时不进入节点（跨引擎非全局原子事务）。
 *   - 进度保存在 state.story（随存档保存/导出，随“重开”清空）；剧情包与媒体资源独立持久化，不随重开删除。
 *
 * 数据结构版本：
 *   STORY_SCHEMA_VERSION = 1   剧情包 schemaVersion
 *   state.story.version = 1    运行时进度结构
 */
window.Game = window.Game || {};

Game.StoryEngine = (function () {
  "use strict";

  var STORY_SCHEMA_VERSION = 1;
  var STORY_STATE_VERSION = 1;
  var MAX_PACK_BYTES = 512 * 1024;
  var MAX_NODES = 200;
  var MAX_TEXT_LENGTH = 6000;
  var MAX_INPUT_FIELDS = 6;
  var MAX_OPTIONS = 12;
  var MAX_VARIABLES = 64;
  var MAX_BRANCHES = 16;
  var MAX_HISTORY = 20;
  var PACK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,79}$/;
  var NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
  var VAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
  var NODE_TYPES = ["text", "input", "choice", "media", "end", "performance"];
  var TEXT_TYPES = ["narration", "background", "dialogue", "environment", "hint"];
  var MEDIA_TYPES = ["image", "gif", "video"];
  var PERFORMANCE_MODES = ["model_signal", "player_choice", "player_input"];
  var PERFORMANCE_TIMES = ["morning", "noon", "evening"];
  var PERFORMANCE_STATUSES = ["ready", "requesting", "awaiting_player", "awaiting_interaction", "failed"];
  var INTERACTION_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
  var NARRATOR_STYLE_KEYS = ["profileId", "tone", "focus"];
  var RESERVED_PACK_PREFIX = "builtin.";
  var PACK_STORE_PREFIX = "pack:";

  var loaded = false;
  var loadError = "";
  var packs = {};      // packId -> { pack, enabled, importedAt, updatedAt }

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function isPrimitive(v) {
    return v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && isFinite(v));
  }
  function clone(v) {
    if (v === undefined) return undefined;
    return JSON.parse(JSON.stringify(v));
  }
  function str(v) { return v == null ? "" : String(v); }
  function trimStr(v) { return v == null ? "" : String(v).trim(); }
  function now() { return Date.now(); }
  function uniq(arr) {
    var out = [];
    (arr || []).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); });
    return out;
  }
  function genRunId() {
    return "run_" + now().toString(36) + "_" + Math.floor(Math.random() * 1679616).toString(36);
  }
  function err(code, message, extra) {
    var out = { ok: false, code: code, message: message, errors: [message] };
    if (extra && typeof extra === "object") Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  function narratorId() {
    return (window.Game && Game.Narrator && Game.Narrator.id) || "narrator.system";
  }
  function isNarratorSpeaker(id) {
    var v = trimStr(id);
    if (window.Game && Game.Narrator && Game.Narrator.isNarrator) return Game.Narrator.isNarrator(v);
    return v === "narrator" || v === "narrator.system";
  }
  function canonSpeaker(id) {
    var v = trimStr(id);
    return isNarratorSpeaker(v) ? narratorId() : v;
  }

  function validPlaceId(id) {
    var pid = trimStr(id);
    if (!pid) return false;
    var checked = false;
    try {
      if (window.Game && Game.ContentRules && typeof Game.ContentRules.getValidPlaceIds === "function") {
        var list = Game.ContentRules.getValidPlaceIds();
        if (Array.isArray(list)) { checked = true; if (list.indexOf(pid) >= 0) return true; }
      }
    } catch (e) {}
    try {
      if (window.GameData && typeof GameData.placeById === "function") {
        checked = true;
        if (GameData.placeById(pid)) return true;
      }
    } catch (e2) {}
    try {
      if (window.Game && Game.State && typeof Game.State.placeById === "function") {
        checked = true;
        if (Game.State.placeById(pid)) return true;
      }
    } catch (e3) {}
    return checked ? false : true;
  }

  function validateInputFieldDef(f, fp, errors, warnings, seenIds, dupPrefix) {
    if (!isObj(f)) { errors.push(fp + " 必须是对象"); return; }
    var fid = typeof f.id === "string" ? f.id.trim() : "";
    if (!fid) errors.push(fp + " 缺少 id");
    else if (!NODE_ID_RE.test(fid)) errors.push(fp + ".id 不合法：" + fid);
    else if (seenIds && seenIds[fid]) errors.push((dupPrefix || fp) + " 输入框 id 重复：" + fid);
    else if (seenIds) seenIds[fid] = true;
    if (f.maxLength !== undefined && (!Number.isInteger(f.maxLength) || f.maxLength < 1 || f.maxLength > 500)) errors.push(fp + ".maxLength 必须是 1–500 的整数");
    if (f.minLength !== undefined && (!Number.isInteger(f.minLength) || f.minLength < 0 || f.minLength > 500)) errors.push(fp + ".minLength 必须是 0–500 的整数");
    if (f.maxLength !== undefined && f.minLength !== undefined && f.minLength > f.maxLength) errors.push(fp + " minLength 不能大于 maxLength");
    if (f.defaultValue !== undefined && typeof f.defaultValue !== "string") errors.push(fp + ".defaultValue 必须是字符串");
    if (f.defaultValue !== undefined && typeof f.defaultValue === "string" && f.defaultValue.length > 500) errors.push(fp + ".defaultValue 太长");
    if (f.required !== undefined && typeof f.required !== "boolean") errors.push(fp + ".required 必须是 true / false");
    if (f.trim !== undefined && typeof f.trim !== "boolean") errors.push(fp + ".trim 必须是 true / false");
    var wt = f.writeTo === undefined ? "variables." + fid : f.writeTo;
    var parsed = parseWriteTo(wt);
    if (!parsed || !parsed.key || !VAR_KEY_RE.test(parsed.key)) {
      errors.push(fp + ".writeTo 不合法：" + wt + "（可用 player.字段名 或 variables.变量名）");
    } else if (parsed.scope === "player") {
      var def = (window.Game && Game.State && Game.State.playerDef) ? Game.State.playerDef(parsed.key) : null;
      if (!def) errors.push(fp + ".writeTo 指向不存在的玩家资料字段：" + wt);
      else if ((def.type || "number") !== "text") errors.push(fp + ".writeTo 只能写入文本型玩家资料字段：" + wt);
    }
    if (Object.keys(f).some(function (k) { return ["id", "label", "placeholder", "defaultValue", "required", "maxLength", "minLength", "trim", "writeTo"].indexOf(k) < 0; })) {
      warnings.push(fp + " 含有未使用的字段，会被忽略");
    }
  }

  function validateChoiceOptionDef(o, op, parent, nodeIdSet, errors, requireTarget) {
    if (!isObj(o)) { errors.push(op + " 必须是对象"); return false; }
    var oid = typeof o.id === "string" ? o.id.trim() : "";
    var ok = true;
    if (!oid) { errors.push(op + " 缺少 id"); ok = false; }
    else if (!NODE_ID_RE.test(oid)) { errors.push(op + ".id 不合法：" + oid); ok = false; }
    var title = typeof o.title === "string" ? o.title : (typeof o.label === "string" ? o.label : "");
    if (!title.trim()) { errors.push(op + " 缺少选项标题 title"); ok = false; }
    else if (title.length > 80) { errors.push(op + ".title 太长（最多 80 字）"); ok = false; }
    if (o.description !== undefined && (typeof o.description !== "string" || o.description.length > 300)) errors.push(op + ".description 必须是不超过 300 字的字符串");
    validateSetVariables(o.setVariables, op + ".setVariables", errors);
    if (o.when !== undefined) validateCondition(o.when, op + ".when", errors, 0);
    validateEffectList(o.effects, op + ".effects", errors);
    if (o.nextNodeId && (typeof o.nextNodeId !== "string" || !nodeIdSet[o.nextNodeId])) errors.push(op + ".nextNodeId 指向不存在的节点：" + o.nextNodeId);
    if (requireTarget && !o.nextNodeId && !(parent && parent.nextNodeId)) errors.push(op + " 缺少 nextNodeId（选项自己或节点上必须指定跳转目标）");
    if (o.branches !== undefined) errors.push(op + " 第一版选项不支持 branches，请把条件写进 when 或改用节点 branches");
    return ok;
  }

  function validatePerfTextArray(raw, path, errors, label) {
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { errors.push(path + " 必须是字符串数组"); return; }
    if (raw.length > 20) errors.push(path + " 最多 20 条");
    raw.forEach(function (x, i) {
      if (typeof x !== "string") errors.push(path + "[" + i + "] 必须是字符串");
      else if (x.length > 500) errors.push(path + "[" + i + "] 太长（最多 500 字）");
    });
  }

  function validatePerformanceInteraction(inter, ip, errors, warnings, nodeIdSet, node, ids) {
    if (!isObj(inter)) { errors.push(ip + " 必须是对象"); return null; }
    var iid = typeof inter.id === "string" ? inter.id.trim() : "";
    if (!iid) errors.push(ip + " 缺少 id");
    else if (!INTERACTION_ID_RE.test(iid)) errors.push(ip + ".id 不合法：" + iid + "（字母/数字/下划线/短横线，1–32 位）");
    else if (ids[iid]) errors.push(ip + " 的 id 重复：" + iid);
    else ids[iid] = true;
    var type = inter.type;
    if (type !== "choice" && type !== "input") { errors.push(ip + ".type 只能是 choice 或 input"); return null; }
    if (inter.prompt !== undefined && (typeof inter.prompt !== "string" || inter.prompt.length > 500)) errors.push(ip + ".prompt 必须是不超过 500 字的字符串");
    if (inter.nextNodeId !== undefined && inter.nextNodeId !== null && inter.nextNodeId !== "") {
      if (typeof inter.nextNodeId !== "string" || !nodeIdSet[inter.nextNodeId]) errors.push(ip + ".nextNodeId 指向不存在的节点：" + inter.nextNodeId);
    }
    if (type === "choice") {
      if (inter.options === undefined) errors.push(ip + " 缺少 options");
      else if (!Array.isArray(inter.options) || inter.options.length === 0) errors.push(ip + " options 必须是非空数组");
      else if (inter.options.length > MAX_OPTIONS) errors.push(ip + " 选项最多 " + MAX_OPTIONS + " 个");
      else {
        var optIds = {};
        inter.options.forEach(function (o, oi) {
          var op = ip + ".options[" + oi + "]";
          validateChoiceOptionDef(o, op, inter, nodeIdSet, errors, false);
          if (isObj(o)) {
            var oid = typeof o.id === "string" ? o.id.trim() : "";
            if (oid && optIds[oid]) errors.push(ip + " 选项 id 重复：" + oid);
            else if (oid) optIds[oid] = true;
          }
        });
      }
    } else {
      var fields = inter.fields;
      if ((!Array.isArray(fields) || fields.length === 0) && isObj(inter.field)) fields = [inter.field];
      if (!Array.isArray(fields) || fields.length === 0) errors.push(ip + " 缺少 fields（至少 1 个输入框）");
      else if (fields.length > MAX_INPUT_FIELDS) errors.push(ip + " 输入框最多 " + MAX_INPUT_FIELDS + " 个");
      else {
        var fids = {};
        fields.forEach(function (f, fi) {
          validateInputFieldDef(f, ip + ".fields[" + fi + "]", errors, warnings, fids, ip);
        });
      }
    }
    return type;
  }

  /* ======================= 校验 ======================= */

  function validateSetVariables(raw, path, errors) {
    if (raw === undefined) return;
    if (!isObj(raw) || Array.isArray(raw)) {
      errors.push(path + " 必须是对象，例如 {\"met\": true}");
      return;
    }
    var keys = Object.keys(raw);
    if (keys.length > 32) errors.push(path + " 一次最多修改 32 个变量");
    keys.forEach(function (k) {
      if (!VAR_KEY_RE.test(k)) errors.push(path + " 的变量名不合法：" + k + "（字母/数字/下划线/点/短横线，且不能以数字开头）");
      if (!isPrimitive(raw[k])) errors.push(path + "." + k + " 的值只能是字符串、数字、布尔值或 null");
    });
  }

  function validateCondition(cond, path, errors, depth) {
    depth = depth || 0;
    if (depth > 8) { errors.push(path + " 条件嵌套太深（最多 8 层）"); return; }
    if (!isObj(cond) || Array.isArray(cond)) {
      errors.push(path + " 条件必须是对象（不支持表达式字符串，也禁止 eval）");
      return;
    }
    var keys = Object.keys(cond);
    if (keys.length === 0) { errors.push(path + " 条件不能为空对象"); return; }
    if ("all" in cond || "any" in cond) {
      if ("all" in cond && "any" in cond) { errors.push(path + " 不能同时出现 all 和 any"); return; }
      var listKey = "all" in cond ? "all" : "any";
      var list = cond[listKey];
      if (!Array.isArray(list) || list.length < 1 || list.length > 16) {
        errors.push(path + "." + listKey + " 必须是 1–16 条条件的数组");
        return;
      }
      var extra = keys.filter(function (k) { return k !== listKey; });
      if (extra.length) errors.push(path + " 有多余字段：" + extra.join("、"));
      list.forEach(function (c, i) { validateCondition(c, path + "." + listKey + "[" + i + "]", errors, depth + 1); });
      return;
    }
    if ("not" in cond) {
      var extraNot = keys.filter(function (k) { return k !== "not"; });
      if (extraNot.length) errors.push(path + " 有多余字段：" + extraNot.join("、"));
      validateCondition(cond["not"], path + ".not", errors, depth + 1);
      return;
    }
    if ("path" in cond) {
      if (!window.Game || !Game.WorldState || !Game.WorldState.validateCondition) {
        errors.push(path + " 世界状态模块未加载，无法校验世界状态条件");
        return;
      }
      var wv = Game.WorldState.validateCondition(cond, { allowPlaceholders: true, checkCharacters: false });
      if (!wv.ok) wv.errors.forEach(function (e) { errors.push(path + "：" + e); });
      return;
    }
    if ("var" in cond) {
      if (typeof cond.var !== "string" || !VAR_KEY_RE.test(cond.var)) {
        errors.push(path + ".var 必须是合法变量名");
        return;
      }
      var hasOp = "op" in cond;
      var hasExists = "exists" in cond;
      if (hasOp && hasExists) { errors.push(path + " 不能同时写 op 和 exists"); return; }
      if (hasExists) {
        if (typeof cond.exists !== "boolean") errors.push(path + ".exists 必须是 true 或 false");
        var extraEx = keys.filter(function (k) { return k !== "var" && k !== "exists"; });
        if (extraEx.length) errors.push(path + " 有多余字段：" + extraEx.join("、"));
        return;
      }
      if (!hasOp) { errors.push(path + " 需要 op（eq / ne）或 exists"); return; }
      if (cond.op !== "eq" && cond.op !== "ne") {
        errors.push(path + ".op 只能是 eq 或 ne（第一版条件系统）");
        return;
      }
      if (!("value" in cond)) { errors.push(path + " 使用 op 时必须同时提供 value"); return; }
      if (!isPrimitive(cond.value)) errors.push(path + ".value 只能是字符串、数字、布尔值或 null");
      var extraVar = keys.filter(function (k) { return k !== "var" && k !== "op" && k !== "value"; });
      if (extraVar.length) errors.push(path + " 有多余字段：" + extraVar.join("、"));
      return;
    }
    errors.push(path + " 条件无法识别：需要 {var, op, value} / {var, exists} / {path, op, value} / {path, op:\"exists\"} / {all} / {any} / {not}");
  }

  function validateEffectList(raw, path, errors) {
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { errors.push(path + " 必须是数组，例如 [{path, operation, value}]"); return; }
    if (raw.length > 32) { errors.push(path + " 一次最多 32 条世界状态效果"); return; }
    if (!raw.length) return;
    if (!window.Game || !Game.WorldState || !Game.WorldState.validateEffectsStatic) {
      errors.push("世界状态模块未加载，无法校验 " + path);
      return;
    }
    var vr = Game.WorldState.validateEffectsStatic(raw, { source: "story", allowPlaceholders: true, checkCharacters: false });
    if (!vr.ok) vr.errors.forEach(function (e) { errors.push(path + "：" + e); });
  }

  function validateBranches(raw, path, errors, nodeIdSet) {
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { errors.push(path + " 必须是数组"); return; }
    if (raw.length > MAX_BRANCHES) { errors.push(path + " 最多 " + MAX_BRANCHES + " 条分支"); return; }
    raw.forEach(function (b, i) {
      var p = path + "[" + i + "]";
      if (!isObj(b)) { errors.push(p + " 必须是对象 {when, nextNodeId}"); return; }
      if (!("when" in b)) errors.push(p + " 缺少 when 条件");
      else validateCondition(b.when, p + ".when", errors, 0);
      if (typeof b.nextNodeId !== "string" || !b.nextNodeId) errors.push(p + " 缺少 nextNodeId");
      else if (!nodeIdSet[b.nextNodeId]) errors.push(p + ".nextNodeId 指向不存在的节点：" + b.nextNodeId);
      Object.keys(b).forEach(function (k) {
        if (k !== "when" && k !== "nextNodeId") errors.push(p + " 有多余字段：" + k);
      });
    });
  }

  function validateNextTargets(raw, path, errors, nodeIdSet, allowEmpty) {
    var hasNext = raw.nextNodeId !== undefined && raw.nextNodeId !== null && raw.nextNodeId !== "";
    var hasBranches = Array.isArray(raw.branches) && raw.branches.length > 0;
    if (hasNext) {
      if (typeof raw.nextNodeId !== "string" || !nodeIdSet[raw.nextNodeId]) errors.push(path + ".nextNodeId 指向不存在的节点：" + raw.nextNodeId);
    }
    if (raw.branches !== undefined) validateBranches(raw.branches, path + ".branches", errors, nodeIdSet);
    if (!hasNext && !hasBranches && !allowEmpty) {
      errors.push(path + " 非结束节点必须指定 nextNodeId 或 branches");
    }
  }

  function parseWriteTo(path) {
    var s = str(path);
    if (s.indexOf("player.") === 0) return { scope: "player", key: s.slice(7) };
    if (s.indexOf("variables.") === 0) return { scope: "variables", key: s.slice(10) };
    return null;
  }

  function validatePack(raw, opts) {
    opts = opts || {};
    var errors = [];
    var warnings = [];
    if (!isObj(raw)) {
      return { ok: false, errors: ["剧情包必须是一个 JSON 对象"], warnings: warnings, summary: null };
    }
    var rawText;
    try { rawText = JSON.stringify(raw); } catch (e) { rawText = ""; }
    if (!rawText) return { ok: false, errors: ["剧情包无法序列化为 JSON（可能有循环引用）"], warnings: warnings, summary: null };
    if (rawText.length > MAX_PACK_BYTES) {
      errors.push("剧情包太大了（" + Math.round(rawText.length / 1024) + " KB，上限 " + Math.round(MAX_PACK_BYTES / 1024) + " KB）；图片/视频请放进独立媒体资源库，用 assetId 引用");
    }
    if (raw.schemaVersion === undefined) errors.push("缺少 schemaVersion（第一版必须为 1）");
    else if (raw.schemaVersion !== STORY_SCHEMA_VERSION) errors.push("schemaVersion 不受支持：需要 1（当前剧情引擎 v1）");
    if (raw.packType !== undefined && raw.packType !== "story") errors.push("packType 只能是 story（独立剧情包）");

    var packId = typeof raw.packId === "string" ? raw.packId.trim() : "";
    if (!packId) errors.push("缺少 packId");
    else if (!PACK_ID_RE.test(packId)) errors.push("packId 不合法：需要 3–80 位字母/数字/下划线/点/短横线，且不能以符号开头（" + packId + "）");
    else if (packId.indexOf(RESERVED_PACK_PREFIX) === 0) errors.push("packId 不能以 builtin. 开头（保留前缀）");

    var packName = typeof raw.packName === "string" ? raw.packName.trim() : "";
    if (!packName) errors.push("缺少 packName");
    else if (packName.length > 80) errors.push("packName 太长（最多 80 字）");
    var packVersion = typeof raw.packVersion === "string" ? raw.packVersion.trim() : "";
    if (!packVersion) errors.push("缺少 packVersion（例如 \"1.0.0\"）");
    else if (packVersion.length > 32) errors.push("packVersion 太长（最多 32 字）");
    if (raw.description !== undefined && typeof raw.description !== "string") errors.push("description 必须是字符串");
    else if (typeof raw.description === "string" && raw.description.length > 500) errors.push("description 太长（最多 500 字）");
    if (raw.presentation !== undefined && !isObj(raw.presentation)) errors.push("presentation 必须是对象（表现层配置）");
    if (raw.actionPolicyDefaults !== undefined) {
      if (!isObj(raw.actionPolicyDefaults)) errors.push("actionPolicyDefaults 必须是对象");
      else {
        var apdRaw = raw.actionPolicyDefaults;
        Object.keys(apdRaw).forEach(function (k) {
          if (k !== "preferredActionRate" && k !== "maxActionsPerTurn") errors.push("actionPolicyDefaults 含未知字段：" + k);
        });
        if (apdRaw.preferredActionRate !== undefined) {
          var apdRate = Number(apdRaw.preferredActionRate);
          if (!isFinite(apdRate) || apdRate < 0 || apdRate > 0.45) errors.push("actionPolicyDefaults.preferredActionRate 必须是 0–0.45 的数字");
        }
        if (apdRaw.maxActionsPerTurn !== undefined && (!Number.isInteger(apdRaw.maxActionsPerTurn) || apdRaw.maxActionsPerTurn < 0 || apdRaw.maxActionsPerTurn > 3)) {
          errors.push("actionPolicyDefaults.maxActionsPerTurn 必须是 0–3 的整数");
        }
      }
    }

    // 初始变量
    var vars = raw.variables;
    var varKeys = {};
    if (vars === undefined || vars === null) vars = {};
    if (!isObj(vars) || Array.isArray(vars)) {
      errors.push("variables 必须是对象，例如 {\"met\": false}");
      vars = {};
    } else {
      var vkeys = Object.keys(vars);
      if (vkeys.length > MAX_VARIABLES) errors.push("variables 最多 " + MAX_VARIABLES + " 个初始变量");
      vkeys.forEach(function (k) {
        if (!VAR_KEY_RE.test(k)) errors.push("variables 的变量名不合法：" + k);
        else varKeys[k] = true;
        if (!isPrimitive(vars[k])) errors.push("variables." + k + " 只能是字符串、数字、布尔值或 null");
      });
    }

    // 节点 id 集合
    var nodeIdSet = {};
    var rawNodes = raw.nodes;
    if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
      errors.push("nodes 必须是非空数组");
      rawNodes = [];
    } else if (rawNodes.length > MAX_NODES) {
      errors.push("节点太多了（" + rawNodes.length + " 个，上限 " + MAX_NODES + "）");
    }
    rawNodes.forEach(function (n, i) {
      if (!isObj(n)) return;
      var id = typeof n.id === "string" ? n.id.trim() : "";
      if (!id) return;
      if (!NODE_ID_RE.test(id)) errors.push("nodes[" + i + "].id 不合法：" + id);
      else if (nodeIdSet[id]) errors.push("节点 id 重复：" + id);
      else nodeIdSet[id] = true;
    });

    var entryNodeId = typeof raw.entryNodeId === "string" ? raw.entryNodeId.trim() : "";
    if (!entryNodeId) errors.push("缺少 entryNodeId");
    else if (!nodeIdSet[entryNodeId]) errors.push("entryNodeId 指向不存在的节点：" + entryNodeId);

    var assetRefs = [];
    var nodeTypes = [];
    var reachable = {};

    rawNodes.forEach(function (n, i) {
      var p = "nodes[" + i + "]" + (isObj(n) && n.id ? " (" + n.id + ")" : "");
      if (!isObj(n)) { errors.push(p + " 必须是对象"); return; }
      var id = typeof n.id === "string" ? n.id.trim() : "";
      if (!id) { errors.push(p + " 缺少 id"); return; }
      if (n.type === undefined) { errors.push(p + " 缺少 type"); return; }
      if (NODE_TYPES.indexOf(n.type) < 0) { errors.push(p + " 的 type 不受支持：" + n.type + "（可用：text / input / choice / media / end / performance）"); return; }
      nodeTypes.push(n.type);
      if (n.presentation !== undefined && !isObj(n.presentation)) errors.push(p + ".presentation 必须是对象");
      validateSetVariables(n.setVariables, p + ".setVariables", errors);
      if (n.when !== undefined) validateCondition(n.when, p + ".when", errors, 0);
      if (n.fallbackNodeId !== undefined) {
        if (n.when === undefined) errors.push(p + ".fallbackNodeId 只有在节点声明 when 条件时才有意义");
        if (typeof n.fallbackNodeId !== "string" || !nodeIdSet[n.fallbackNodeId]) errors.push(p + ".fallbackNodeId 指向不存在的节点：" + n.fallbackNodeId);
      }
      validateEffectList(n.effects, p + ".effects", errors);

      if (n.type === "text") {
        var body = n.body !== undefined ? n.body : n.text;
        if (typeof body !== "string" || !body.trim()) errors.push(p + " 缺少正文 body");
        else if (body.length > MAX_TEXT_LENGTH) errors.push(p + " 正文太长（最多 " + MAX_TEXT_LENGTH + " 字）");
        if (n.title !== undefined && typeof n.title !== "string") errors.push(p + ".title 必须是字符串");
        if (n.textType !== undefined && TEXT_TYPES.indexOf(n.textType) < 0) errors.push(p + ".textType 只能是 narration / background / dialogue / environment / hint");
        if (n.speakerId !== undefined && (typeof n.speakerId !== "string" || n.speakerId.length > 64)) errors.push(p + ".speakerId 必须是字符串（最多 64 字）");
        if (n.textType === "dialogue" && !trimStr(n.speakerId)) warnings.push(p + " 是角色台词（dialogue），建议填写 speakerId 以便表现层识别发言人");
        if (n.order !== undefined && (typeof n.order !== "number" || !isFinite(n.order))) errors.push(p + ".order 必须是数字（展示顺序）");
        validateNextTargets(n, p, errors, nodeIdSet, false);
      } else if (n.type === "input") {
        var fields = n.fields;
        if ((!Array.isArray(fields) || fields.length === 0) && isObj(n.field)) fields = [n.field];
        if (!Array.isArray(fields) || fields.length === 0) {
          errors.push(p + " 输入节点缺少 fields（至少 1 个输入框）");
        } else if (fields.length > MAX_INPUT_FIELDS) {
          errors.push(p + " 输入框最多 " + MAX_INPUT_FIELDS + " 个");
        } else {
          var fieldIds = {};
          fields.forEach(function (f, fi) {
            validateInputFieldDef(f, p + ".fields[" + fi + "]", errors, warnings, fieldIds, p);
          });
        }
        validateNextTargets(n, p, errors, nodeIdSet, false);
      } else if (n.type === "choice") {
        if (n.multiSelect === true) errors.push(p + " 第一版选择卡片仅支持单选，不支持 multiSelect");
        if (n.options === undefined) errors.push(p + " 缺少 options");
        else if (!Array.isArray(n.options) || n.options.length === 0) errors.push(p + " options 必须是非空数组");
        else if (n.options.length > MAX_OPTIONS) errors.push(p + " 选项最多 " + MAX_OPTIONS + " 个");
        else {
          var optIds = {};
          var unconditional = 0;
          n.options.forEach(function (o, oi) {
            var op = p + ".options[" + oi + "]";
            validateChoiceOptionDef(o, op, n, nodeIdSet, errors, true);
            if (!isObj(o)) return;
            var oid = typeof o.id === "string" ? o.id.trim() : "";
            if (oid) {
              if (optIds[oid]) errors.push(p + " 选项 id 重复：" + oid);
              else optIds[oid] = true;
            }
            if (o.when !== undefined) { /* validated by helper */ } else unconditional++;
          });
          if (n.options.length > 0 && unconditional === 0) warnings.push(p + " 所有选项都带 when 条件，条件都不满足时玩家会无选项可选");
        }
        if (n.nextNodeId !== undefined && n.nextNodeId !== null && n.nextNodeId !== "" && (typeof n.nextNodeId !== "string" || !nodeIdSet[n.nextNodeId])) {
          errors.push(p + ".nextNodeId 指向不存在的节点：" + n.nextNodeId);
        }
      } else if (n.type === "media") {
        if (MEDIA_TYPES.indexOf(n.mediaType) < 0) errors.push(p + ".mediaType 只能是 image / gif / video");
        var assetId = typeof n.assetId === "string" ? n.assetId.trim() : "";
        if (!assetId) errors.push(p + " 缺少 assetId（媒体资源库里的资源 ID）");
        else if (!/^[A-Za-z0-9_.-]{1,80}$/.test(assetId)) errors.push(p + ".assetId 不合法：" + assetId);
        else {
          assetRefs.push({ nodeId: id, assetId: assetId, mediaType: n.mediaType });
          if (typeof opts.assetExists === "function" && !opts.assetExists(assetId)) {
            errors.push(p + " 引用的媒体资源不存在：" + assetId + "（请先在媒体资源库导入对应文件，填写的资源 ID 要与之一致）");
          } else if (typeof opts.assetKind === "function" && MEDIA_TYPES.indexOf(n.mediaType) >= 0) {
            var actualKind = opts.assetKind(assetId);
            if (actualKind && actualKind !== n.mediaType) {
              errors.push(p + " 媒体类型不匹配：节点 mediaType 是 " + n.mediaType + "，资源 " + assetId + " 实际是 " + actualKind);
            }
          }
        }
        if (n.title !== undefined && (typeof n.title !== "string" || n.title.length > 80)) errors.push(p + ".title 必须是不超过 80 字的字符串");
        var mbody = n.body !== undefined ? n.body : n.caption;
        if (mbody !== undefined && (typeof mbody !== "string" || mbody.length > MAX_TEXT_LENGTH)) errors.push(p + ".body 必须是不超过 " + MAX_TEXT_LENGTH + " 字的字符串");
        if (n.alt !== undefined && (typeof n.alt !== "string" || n.alt.length > 160)) errors.push(p + ".alt 必须是不超过 160 字的字符串");
        if (n.display !== undefined && ["contain", "cover"].indexOf(n.display) < 0) errors.push(p + ".display 只能是 contain 或 cover");
        ["maxWidth", "maxHeight"].forEach(function (d) {
          if (n[d] !== undefined && (!Number.isInteger(n[d]) || n[d] < 40 || n[d] > 1600)) errors.push(p + "." + d + " 必须是 40–1600 的整数（像素）");
        });
        ["autoplay", "muted", "loop"].forEach(function (b) {
          if (n[b] !== undefined && typeof n[b] !== "boolean") errors.push(p + "." + b + " 必须是 true / false");
        });
        if (n.autoplay === true && n.muted !== true) warnings.push(p + " 开了 autoplay 但没有设置 muted:true：浏览器会禁止带声音自动播放，运行时会忽略自动播放；请设置 muted:true 或让玩家手动点播放");
        validateNextTargets(n, p, errors, nodeIdSet, false);
      } else if (n.type === "performance") {
        var perfScene = {};
        if (n.scene !== undefined && !isObj(n.scene)) errors.push(p + ".scene 必须是对象");
        else if (isObj(n.scene)) perfScene = n.scene;
        if (perfScene.location !== undefined) {
          if (typeof perfScene.location !== "string" || !perfScene.location.trim()) errors.push(p + ".scene.location 必须是非空地点 ID");
          else if (!validPlaceId(perfScene.location)) errors.push(p + ".scene.location 不是有效地点：" + perfScene.location);
        }
        if (perfScene.time !== undefined && PERFORMANCE_TIMES.indexOf(perfScene.time) < 0) errors.push(p + ".scene.time 只能是 morning / noon / evening");
        if (perfScene.description !== undefined && (typeof perfScene.description !== "string" || perfScene.description.length > 500)) errors.push(p + ".scene.description 必须是不超过 500 字的字符串");
        if (perfScene.participants !== undefined) {
          if (!Array.isArray(perfScene.participants)) errors.push(p + ".scene.participants 必须是数组");
          else perfScene.participants.forEach(function (pid, pi) {
            var pp = p + ".scene.participants[" + pi + "]";
            if (typeof pid !== "string" || !pid.trim()) errors.push(pp + " 必须是非空角色 ID");
            else if (pid.trim() === "player") errors.push(pp + " 不能是 player");
            else if (!isNarratorSpeaker(pid) && !/^[A-Za-z0-9_.-]{1,64}$/.test(pid.trim())) errors.push(pp + " 角色 ID 格式不合法：" + pid);
          });
        }
        var perfDirection = n.direction;
        if (!isObj(perfDirection)) {
          errors.push(p + " 缺少 direction 对象");
          perfDirection = {};
        } else {
          if (typeof perfDirection.situation !== "string" || !perfDirection.situation.trim()) errors.push(p + ".direction 缺少 situation");
          else if (perfDirection.situation.length > 2000) errors.push(p + ".direction.situation 太长（最多 2000 字）");
          if (typeof perfDirection.dramaticGoal !== "string" || !perfDirection.dramaticGoal.trim()) errors.push(p + ".direction 缺少 dramaticGoal");
          else if (perfDirection.dramaticGoal.length > 1000) errors.push(p + ".direction.dramaticGoal 太长（最多 1000 字）");
          validatePerfTextArray(perfDirection.requiredFacts, p + ".direction.requiredFacts", errors);
          validatePerfTextArray(perfDirection.allowedDevelopments, p + ".direction.allowedDevelopments", errors);
          validatePerfTextArray(perfDirection.forbiddenDevelopments, p + ".direction.forbiddenDevelopments", errors);
        }
        var perfForbidden = [];
        if (n.forbiddenSpeakers !== undefined) {
          if (!Array.isArray(n.forbiddenSpeakers)) errors.push(p + ".forbiddenSpeakers 必须是数组");
          else n.forbiddenSpeakers.forEach(function (sid, si) {
            if (typeof sid !== "string" || !sid.trim()) errors.push(p + ".forbiddenSpeakers[" + si + "] 必须是非空角色 ID");
            else {
              var cf = canonSpeaker(sid);
              if (perfForbidden.indexOf(cf) < 0) perfForbidden.push(cf);
            }
          });
        }
        var perfDeclared = Array.isArray(perfScene.participants) ? uniq(perfScene.participants.map(canonSpeaker)) : null;
        var perfMode = "model_signal";
        var perfCompRaw = n.completion;
        if (perfCompRaw !== undefined && !isObj(perfCompRaw)) errors.push(p + ".completion 必须是对象");
        else {
          var perfComp = isObj(perfCompRaw) ? perfCompRaw : {};
          if (Object.prototype.hasOwnProperty.call(perfComp, "requireSpeakers")) {
            errors.push(p + ".completion.requireSpeakers 已废弃，请改用 completion.requiredSpeakers 数组");
          }
          perfMode = perfComp.mode === undefined ? "model_signal" : perfComp.mode;
          if (PERFORMANCE_MODES.indexOf(perfMode) < 0) errors.push(p + ".completion.mode 只能是 model_signal / player_choice / player_input");
          var minTurns = perfComp.minTurns === undefined ? 1 : perfComp.minTurns;
          var maxTurns = perfComp.maxTurns === undefined ? 3 : perfComp.maxTurns;
          if (!Number.isInteger(minTurns) || minTurns < 1 || minTurns > 10) errors.push(p + ".completion.minTurns 必须是 1–10 的整数");
          if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 10) errors.push(p + ".completion.maxTurns 必须是 1–10 的整数");
          if (Number.isInteger(minTurns) && Number.isInteger(maxTurns) && minTurns > maxTurns) errors.push(p + ".completion.minTurns 不能大于 maxTurns");
          if (perfComp.onMaxTurns !== undefined && perfComp.onMaxTurns !== "wait" && perfComp.onMaxTurns !== "advance") errors.push(p + ".completion.onMaxTurns 只能是 wait 或 advance");
          if (perfComp.critical !== undefined && typeof perfComp.critical !== "boolean") errors.push(p + ".completion.critical 必须是 true / false");
          if (perfComp.requiredSpeakers !== undefined) {
            if (!Array.isArray(perfComp.requiredSpeakers)) errors.push(p + ".completion.requiredSpeakers 必须是字符串数组");
            else {
              var reqSeen = {};
              perfComp.requiredSpeakers.forEach(function (rid, ri) {
                var rp = p + ".completion.requiredSpeakers[" + ri + "]";
                if (typeof rid !== "string" || !rid.trim()) { errors.push(rp + " 必须是非空角色 ID"); return; }
                var cid = canonSpeaker(rid);
                if (reqSeen[cid]) errors.push(rp + " 重复：" + cid);
                reqSeen[cid] = true;
                if (cid === "player") errors.push(rp + " 不能是 player");
                else if (perfForbidden.indexOf(cid) >= 0) errors.push(rp + " 不在 allowedSpeakerIds 内（已被 forbiddenSpeakers 禁止）：" + cid);
                else if (perfDeclared) {
                  var narratorAllowed = perfDeclared.some(isNarratorSpeaker);
                  var allowedList = [];
                  if (narratorAllowed) allowedList.push(narratorId());
                  perfDeclared.forEach(function (x) { if (!isNarratorSpeaker(x)) allowedList.push(x); });
                  allowedList = allowedList.filter(function (x) { return perfForbidden.indexOf(x) < 0; });
                  if (allowedList.indexOf(cid) < 0) errors.push(rp + " 不在 allowedSpeakerIds 内：" + cid);
                } else if (!isNarratorSpeaker(cid) && !/^[A-Za-z0-9_.-]{1,64}$/.test(cid)) {
                  errors.push(rp + " 角色 ID 格式不合法：" + cid);
                }
              });
            }
          }
        }
        var perfHasChoice = false, perfHasInput = false;
        if (n.interactions !== undefined) {
          if (!Array.isArray(n.interactions)) errors.push(p + ".interactions 必须是数组");
          else if (n.interactions.length > 4) errors.push(p + ".interactions 最多 4 个");
          else {
            var interIds = {};
            n.interactions.forEach(function (inter, ii) {
              var itype = validatePerformanceInteraction(inter, p + ".interactions[" + ii + "]", errors, warnings, nodeIdSet, n, interIds);
              if (itype === "choice") perfHasChoice = true;
              if (itype === "input") perfHasInput = true;
            });
          }
        }
        if (perfMode === "player_choice" && !perfHasChoice) errors.push(p + " completion.mode=player_choice 需要至少一个 type:choice 的 interaction");
        if (perfMode === "player_input" && !perfHasInput) errors.push(p + " completion.mode=player_input 需要至少一个 type:input 的 interaction");
        if (n.auxiliary !== undefined) {
          if (!isObj(n.auxiliary)) errors.push(p + ".auxiliary 必须是对象");
          else {
            var aux = n.auxiliary;
            if (aux.allow !== undefined && typeof aux.allow !== "boolean") errors.push(p + ".auxiliary.allow 必须是 true / false");
            ["eventIds", "categories"].forEach(function (k) {
              if (aux[k] !== undefined && (!Array.isArray(aux[k]) || aux[k].some(function (x) { return typeof x !== "string"; }))) errors.push(p + ".auxiliary." + k + " 必须是字符串数组");
            });
            ["maxPerNode", "maxPerTurn"].forEach(function (k) {
              if (aux[k] !== undefined && (!Number.isInteger(aux[k]) || aux[k] < 0 || aux[k] > 10)) errors.push(p + ".auxiliary." + k + " 必须是 0–10 的整数");
            });
            if (aux.allowRepeat !== undefined && typeof aux.allowRepeat !== "boolean") errors.push(p + ".auxiliary.allowRepeat 必须是 true / false");
          }
        }
        if (n.actionPolicy !== undefined) {
          if (!isObj(n.actionPolicy)) errors.push(p + ".actionPolicy 必须是对象");
          else {
            var ap = n.actionPolicy;
            if (ap.allow !== undefined && typeof ap.allow !== "boolean") errors.push(p + ".actionPolicy.allow 必须是 true / false");
            if (ap.characters !== undefined) {
              if (!Array.isArray(ap.characters)) errors.push(p + ".actionPolicy.characters 必须是数组");
              else ap.characters.forEach(function (aid, ai) {
                if (typeof aid !== "string" || !aid.trim()) errors.push(p + ".actionPolicy.characters[" + ai + "] 必须是非空角色 ID");
                else if (aid.trim() === "player" || isNarratorSpeaker(aid)) errors.push(p + ".actionPolicy.characters[" + ai + "] 必须是普通角色 ID");
                else if (!/^[A-Za-z0-9_.-]{1,64}$/.test(aid.trim())) errors.push(p + ".actionPolicy.characters[" + ai + "] 角色 ID 格式不合法：" + aid);
              });
            }
            ["categories", "forbiddenActionIds"].forEach(function (k) {
              if (ap[k] !== undefined && (!Array.isArray(ap[k]) || ap[k].some(function (x) { return typeof x !== "string"; }))) errors.push(p + ".actionPolicy." + k + " 必须是字符串数组");
            });
            if (ap.preferredActionRate !== undefined) {
              var rate = Number(ap.preferredActionRate);
              if (!isFinite(rate) || rate < 0 || rate > 0.45) errors.push(p + ".actionPolicy.preferredActionRate 必须是 0–0.45 的数字");
            }
            if (ap.maxActionsPerTurn !== undefined && (!Number.isInteger(ap.maxActionsPerTurn) || ap.maxActionsPerTurn < 0 || ap.maxActionsPerTurn > 3)) {
              errors.push(p + ".actionPolicy.maxActionsPerTurn 必须是 0–3 的整数");
            }
          }
        }
        if (n.media !== undefined) {
          if (!Array.isArray(n.media)) errors.push(p + ".media 必须是数组");
          else if (n.media.length > 20) errors.push(p + ".media 最多 20 项");
          else n.media.forEach(function (m, mi) {
            var mp = p + ".media[" + mi + "]";
            if (!isObj(m)) { errors.push(mp + " 必须是对象"); return; }
            var mid = typeof m.assetId === "string" ? m.assetId.trim() : "";
            if (!mid) errors.push(mp + " 缺少 assetId");
            else if (!/^[A-Za-z0-9_.-]{1,80}$/.test(mid)) errors.push(mp + ".assetId 不合法：" + mid);
            if (MEDIA_TYPES.indexOf(m.type) < 0) errors.push(mp + ".type 只能是 image / gif / video");
            if (mid && /^[A-Za-z0-9_.-]{1,80}$/.test(mid)) {
              assetRefs.push({ nodeId: id, assetId: mid, mediaType: m.type });
              if (typeof opts.assetExists === "function" && !opts.assetExists(mid)) {
                errors.push(mp + " 引用的媒体资源不存在：" + mid);
              } else if (typeof opts.assetKind === "function" && MEDIA_TYPES.indexOf(m.type) >= 0) {
                var actual = opts.assetKind(mid);
                if (actual && actual !== m.type) errors.push(mp + " 媒体类型不匹配：节点声明 " + m.type + "，资源 " + mid + " 实际是 " + actual);
              }
            }
          });
        }
        if (n.narratorStyle !== undefined) {
          if (!isObj(n.narratorStyle)) errors.push(p + ".narratorStyle 必须是对象");
          else {
            Object.keys(n.narratorStyle).forEach(function (k) {
              if (NARRATOR_STYLE_KEYS.indexOf(k) < 0) errors.push(p + ".narratorStyle 不允许字段：" + k + "（只允许 profileId / tone / focus）");
            });
            if (n.narratorStyle.profileId !== undefined && typeof n.narratorStyle.profileId !== "string") errors.push(p + ".narratorStyle.profileId 必须是字符串");
            if (n.narratorStyle.tone !== undefined && (typeof n.narratorStyle.tone !== "string" || n.narratorStyle.tone.length > 200)) errors.push(p + ".narratorStyle.tone 必须是不超过 200 字的字符串");
            if (n.narratorStyle.focus !== undefined) {
              if (!Array.isArray(n.narratorStyle.focus) || n.narratorStyle.focus.some(function (x) { return typeof x !== "string"; })) errors.push(p + ".narratorStyle.focus 必须是字符串数组");
            }
          }
        }
        if (n.maxMessages !== undefined && (!Number.isInteger(n.maxMessages) || n.maxMessages < 1 || n.maxMessages > 12)) errors.push(p + ".maxMessages 必须是 1–12 的整数");
        if (n.maxTextChars !== undefined && (!Number.isInteger(n.maxTextChars) || n.maxTextChars < 100 || n.maxTextChars > 4000)) errors.push(p + ".maxTextChars 必须是 100–4000 的整数");
        validateNextTargets(n, p, errors, nodeIdSet, false);
      } else if (n.type === "end") {
        if (n.title !== undefined && (typeof n.title !== "string" || n.title.length > 80)) errors.push(p + ".title 必须是不超过 80 字的字符串");
        if (n.body !== undefined && (typeof n.body !== "string" || n.body.length > MAX_TEXT_LENGTH)) errors.push(p + ".body 必须是不超过 " + MAX_TEXT_LENGTH + " 字的字符串");
        if (n.nextNodeId !== undefined || n.branches !== undefined) warnings.push(p + " end 节点后的 nextNodeId / branches 不会被执行");
      }
    });

    // 可达性（从 entryNodeId 沿 next / branches / options 走）
    if (nodeIdSet[entryNodeId]) {
      var byId = {};
      rawNodes.forEach(function (n) { if (isObj(n) && typeof n.id === "string") byId[n.id.trim()] = n; });
      var queue = [entryNodeId];
      reachable[entryNodeId] = true;
      while (queue.length) {
        var curId = queue.shift();
        var cur = byId[curId];
        if (!isObj(cur)) continue;
        var targets = [];
        if (typeof cur.nextNodeId === "string") targets.push(cur.nextNodeId);
        if (typeof cur.fallbackNodeId === "string") targets.push(cur.fallbackNodeId);
        if (Array.isArray(cur.branches)) cur.branches.forEach(function (b) { if (isObj(b) && typeof b.nextNodeId === "string") targets.push(b.nextNodeId); });
        if (cur.type === "choice" && Array.isArray(cur.options)) cur.options.forEach(function (o, oi) {
          if (!isObj(o)) return;
          targets.push(typeof o.nextNodeId === "string" && o.nextNodeId ? o.nextNodeId : cur.nextNodeId);
        });
        if (cur.type === "performance" && Array.isArray(cur.interactions)) cur.interactions.forEach(function (inter) {
          if (!isObj(inter)) return;
          if (typeof inter.nextNodeId === "string" && inter.nextNodeId) targets.push(inter.nextNodeId);
          if (inter.type === "choice" && Array.isArray(inter.options)) inter.options.forEach(function (o) {
            if (isObj(o) && typeof o.nextNodeId === "string" && o.nextNodeId) targets.push(o.nextNodeId);
          });
        });
        targets.forEach(function (t) {
          if (t && nodeIdSet[t] && !reachable[t]) { reachable[t] = true; queue.push(t); }
        });
      }
    }
    var unreachable = Object.keys(nodeIdSet).filter(function (id) { return !reachable[id]; });
    if (unreachable.length) warnings.push("不可达节点（从 entryNodeId 走不到）：" + unreachable.join("、"));

    var cardTypes = [];
    rawNodes.forEach(function (n) {
      if (!isObj(n)) return;
      if (n.type === "media") cardTypes.push(MEDIA_TYPES.indexOf(n.mediaType) >= 0 ? n.mediaType : "media");
      else if (n.type) cardTypes.push(n.type);
    });

    var summary = {
      schemaVersion: STORY_SCHEMA_VERSION,
      packType: "story",
      packId: packId,
      packName: packName,
      packVersion: packVersion,
      entryNodeId: entryNodeId,
      nodeCount: rawNodes.length,
      reachableCount: Object.keys(reachable).length,
      unreachable: unreachable,
      cardTypes: uniq(cardTypes),
      assetRefs: assetRefs,
      variableKeys: Object.keys(varKeys)
    };
    if (errors.length) return { ok: false, errors: errors, warnings: warnings, summary: summary };
    return { ok: true, errors: [], warnings: warnings, summary: summary };
  }

  /* ======================= 规范化 ======================= */

  function canonCondition(c) {
    if ("all" in c) return { all: c.all.map(canonCondition) };
    if ("any" in c) return { any: c.any.map(canonCondition) };
    if ("not" in c) return { not: canonCondition(c["not"]) };
    if ("path" in c) {
      var out = { path: c.path, op: c.op === "ne" ? "neq" : c.op };
      if (Object.prototype.hasOwnProperty.call(c, "value")) out.value = clone(c.value);
      return out;
    }
    if ("exists" in c) return { var: c.var, exists: !!c.exists };
    return { var: c.var, op: c.op, value: c.value };
  }
  function canonBranches(list) {
    if (!Array.isArray(list)) return [];
    return list.map(function (b) { return { when: canonCondition(b.when), nextNodeId: b.nextNodeId }; });
  }
  function canonSetVars(obj) {
    if (!isObj(obj)) return undefined;
    var out = {};
    Object.keys(obj).forEach(function (k) { out[k] = obj[k]; });
    return out;
  }

  function buildCanonical(raw) {
    var vars = isObj(raw.variables) ? clone(raw.variables) : {};
    var pack = {
      schemaVersion: STORY_SCHEMA_VERSION,
      packType: "story",
      packId: trimStr(raw.packId),
      packName: trimStr(raw.packName),
      packVersion: trimStr(raw.packVersion),
      description: typeof raw.description === "string" ? raw.description : "",
      entryNodeId: trimStr(raw.entryNodeId),
      variables: vars,
      nodes: []
    };
    if (isObj(raw.presentation)) pack.presentation = clone(raw.presentation);
    if (isObj(raw.actionPolicyDefaults)) {
      pack.actionPolicyDefaults = {};
      if (raw.actionPolicyDefaults.preferredActionRate !== undefined) pack.actionPolicyDefaults.preferredActionRate = Number(raw.actionPolicyDefaults.preferredActionRate);
      if (raw.actionPolicyDefaults.maxActionsPerTurn !== undefined) pack.actionPolicyDefaults.maxActionsPerTurn = raw.actionPolicyDefaults.maxActionsPerTurn;
    }

    pack.nodes = raw.nodes.map(function (n) {
      var out = { id: trimStr(n.id), type: n.type };
      if (n.presentation !== undefined) out.presentation = clone(n.presentation);
      var sv = canonSetVars(n.setVariables);
      if (sv) out.setVariables = sv;
      if (n.when !== undefined) out.when = canonCondition(n.when);
      if (n.fallbackNodeId !== undefined) out.fallbackNodeId = trimStr(n.fallbackNodeId);
      if (n.effects !== undefined) out.effects = clone(n.effects);

      if (n.type === "text") {
        out.title = typeof n.title === "string" ? n.title : "";
        out.body = n.body !== undefined ? String(n.body) : String(n.text || "");
        out.textType = TEXT_TYPES.indexOf(n.textType) >= 0 ? n.textType : "narration";
        out.speakerId = n.speakerId !== undefined ? String(n.speakerId) : "";
        out.order = (typeof n.order === "number" && isFinite(n.order)) ? n.order : null;
        out.confirmLabel = trimStr(n.confirmLabel) || "继续";
        out.nextNodeId = trimStr(n.nextNodeId);
        out.branches = canonBranches(n.branches);
      } else if (n.type === "input") {
        out.title = trimStr(n.title) || "请填写";
        out.description = typeof n.description === "string" ? n.description : "";
        out.submitLabel = trimStr(n.submitLabel) || "确认";
        var fields = n.fields;
        if ((!Array.isArray(fields) || fields.length === 0) && isObj(n.field)) fields = [n.field];
        out.fields = (fields || []).map(function (f) {
          var fid = trimStr(f.id);
          return {
            id: fid,
            label: trimStr(f.label) || "输入内容",
            placeholder: typeof f.placeholder === "string" ? f.placeholder : "",
            defaultValue: f.defaultValue !== undefined ? String(f.defaultValue) : "",
            required: f.required !== false,
            maxLength: f.maxLength !== undefined ? f.maxLength : 100,
            minLength: f.minLength !== undefined ? f.minLength : 0,
            trim: f.trim !== false,
            writeTo: f.writeTo !== undefined && trimStr(f.writeTo) ? trimStr(f.writeTo) : "variables." + fid
          };
        });
        out.nextNodeId = trimStr(n.nextNodeId);
        out.branches = canonBranches(n.branches);
      } else if (n.type === "choice") {
        out.title = trimStr(n.title) || "请选择";
        out.description = typeof n.description === "string" ? n.description : "";
        out.nextNodeId = trimStr(n.nextNodeId);
        out.options = (n.options || []).map(function (o) {
          var oo = {
            id: trimStr(o.id),
            title: trimStr(o.title),
            description: typeof o.description === "string" ? o.description : "",
            nextNodeId: trimStr(o.nextNodeId) || trimStr(n.nextNodeId)
          };
          var osv = canonSetVars(o.setVariables);
          if (osv) oo.setVariables = osv;
          if (o.when !== undefined) oo.when = canonCondition(o.when);
          if (o.effects !== undefined) oo.effects = clone(o.effects);
          return oo;
        });
      } else if (n.type === "media") {
        out.mediaType = n.mediaType;
        out.assetId = trimStr(n.assetId);
        out.title = typeof n.title === "string" ? n.title : "";
        out.body = n.body !== undefined ? String(n.body) : (n.caption !== undefined ? String(n.caption) : "");
        out.alt = typeof n.alt === "string" ? n.alt : "";
        out.display = n.display === "cover" ? "cover" : "contain";
        out.maxWidth = n.maxWidth !== undefined ? n.maxWidth : null;
        out.maxHeight = n.maxHeight !== undefined ? n.maxHeight : null;
        out.autoplay = n.autoplay === true;
        out.muted = n.muted === true;
        out.loop = n.loop === true;
        out.confirmLabel = trimStr(n.confirmLabel) || "继续";
        out.nextNodeId = trimStr(n.nextNodeId);
        out.branches = canonBranches(n.branches);
      } else if (n.type === "performance") {
        var sc = isObj(n.scene) ? n.scene : {};
        out.scene = {};
        if (sc.location !== undefined) out.scene.location = trimStr(sc.location);
        if (sc.time !== undefined) out.scene.time = sc.time;
        if (sc.description !== undefined) out.scene.description = String(sc.description);
        if (Array.isArray(sc.participants)) out.scene.participants = uniq(sc.participants.map(canonSpeaker));
        var pdir = isObj(n.direction) ? n.direction : {};
        out.direction = {
          situation: typeof pdir.situation === "string" ? pdir.situation.trim() : "",
          dramaticGoal: typeof pdir.dramaticGoal === "string" ? pdir.dramaticGoal.trim() : "",
          requiredFacts: Array.isArray(pdir.requiredFacts) ? pdir.requiredFacts.slice() : [],
          allowedDevelopments: Array.isArray(pdir.allowedDevelopments) ? pdir.allowedDevelopments.slice() : [],
          forbiddenDevelopments: Array.isArray(pdir.forbiddenDevelopments) ? pdir.forbiddenDevelopments.slice() : []
        };
        var pcomp = isObj(n.completion) ? n.completion : {};
        out.completion = {
          mode: PERFORMANCE_MODES.indexOf(pcomp.mode) >= 0 ? pcomp.mode : "model_signal",
          minTurns: pcomp.minTurns !== undefined ? pcomp.minTurns : 1,
          maxTurns: pcomp.maxTurns !== undefined ? pcomp.maxTurns : 3,
          requiredSpeakers: uniq((Array.isArray(pcomp.requiredSpeakers) ? pcomp.requiredSpeakers : []).map(canonSpeaker)),
          onMaxTurns: pcomp.onMaxTurns === "advance" ? "advance" : "wait",
          critical: pcomp.critical === true
        };
        out.interactions = (Array.isArray(n.interactions) ? n.interactions : []).map(function (inter) {
          var io = { id: trimStr(inter.id), type: inter.type };
          io.prompt = trimStr(inter.prompt) || (inter.type === "input" ? "请填写" : "请选择");
          io.nextNodeId = trimStr(inter.nextNodeId);
          if (inter.type === "choice") {
            io.options = (Array.isArray(inter.options) ? inter.options : []).map(function (o) {
              var oo = {
                id: trimStr(o.id),
                title: trimStr(o.title) || trimStr(o.label),
                description: typeof o.description === "string" ? o.description : "",
                nextNodeId: trimStr(o.nextNodeId) || trimStr(inter.nextNodeId)
              };
              var osv = canonSetVars(o.setVariables);
              if (osv) oo.setVariables = osv;
              if (o.when !== undefined) oo.when = canonCondition(o.when);
              if (o.effects !== undefined) oo.effects = clone(o.effects);
              return oo;
            });
          } else {
            var ifields = Array.isArray(inter.fields) ? inter.fields : (isObj(inter.field) ? [inter.field] : []);
            io.fields = ifields.map(function (f) {
              var fid = trimStr(f.id);
              return {
                id: fid,
                label: trimStr(f.label) || "输入内容",
                placeholder: typeof f.placeholder === "string" ? f.placeholder : "",
                defaultValue: f.defaultValue !== undefined ? String(f.defaultValue) : "",
                required: f.required !== false,
                maxLength: f.maxLength !== undefined ? f.maxLength : 100,
                minLength: f.minLength !== undefined ? f.minLength : 0,
                trim: f.trim !== false,
                writeTo: f.writeTo !== undefined && trimStr(f.writeTo) ? trimStr(f.writeTo) : "variables." + fid
              };
            });
          }
          return io;
        });
        if (isObj(n.auxiliary)) {
          out.auxiliary = {
            allow: n.auxiliary.allow === true,
            eventIds: Array.isArray(n.auxiliary.eventIds) ? n.auxiliary.eventIds.slice() : [],
            categories: Array.isArray(n.auxiliary.categories) ? n.auxiliary.categories.slice() : [],
            maxPerNode: n.auxiliary.maxPerNode !== undefined ? n.auxiliary.maxPerNode : 1,
            maxPerTurn: n.auxiliary.maxPerTurn !== undefined ? n.auxiliary.maxPerTurn : 1,
            allowRepeat: n.auxiliary.allowRepeat === true
          };
        }
        if (isObj(n.actionPolicy)) {
          out.actionPolicy = {
            allow: n.actionPolicy.allow === true,
            characters: Array.isArray(n.actionPolicy.characters) ? n.actionPolicy.characters.map(trimStr) : [],
            categories: Array.isArray(n.actionPolicy.categories) ? n.actionPolicy.categories.slice() : [],
            forbiddenActionIds: Array.isArray(n.actionPolicy.forbiddenActionIds) ? n.actionPolicy.forbiddenActionIds.slice() : [],
            maxActionsPerTurn: n.actionPolicy.maxActionsPerTurn !== undefined ? n.actionPolicy.maxActionsPerTurn : 1
          };
          // 只有节点显式声明时才写入；缺省留给 StoryDirector 按 pack.actionPolicyDefaults → 0.2 继承
          if (n.actionPolicy.preferredActionRate !== undefined) out.actionPolicy.preferredActionRate = Number(n.actionPolicy.preferredActionRate);
        }
        if (Array.isArray(n.media)) {
          out.media = n.media.map(function (m) { return { assetId: trimStr(m.assetId), type: m.type }; });
        }
        if (isObj(n.narratorStyle)) {
          out.narratorStyle = {};
          NARRATOR_STYLE_KEYS.forEach(function (k) {
            if (n.narratorStyle[k] !== undefined) out.narratorStyle[k] = clone(n.narratorStyle[k]);
          });
        }
        out.maxMessages = n.maxMessages !== undefined ? n.maxMessages : 8;
        out.maxTextChars = n.maxTextChars !== undefined ? n.maxTextChars : 1200;
        out.nextNodeId = trimStr(n.nextNodeId);
        out.branches = canonBranches(n.branches);
        if (Array.isArray(n.forbiddenSpeakers)) out.forbiddenSpeakers = uniq(n.forbiddenSpeakers.map(canonSpeaker));
      } else if (n.type === "end") {
        out.title = trimStr(n.title) || "剧情结束";
        out.body = typeof n.body === "string" ? n.body : "";
        out.confirmLabel = trimStr(n.confirmLabel) || "返回聊天";
      }
      return out;
    });
    return pack;
  }

  /* ======================= 条件与变量 ======================= */

  function hasVar(vars, key) {
    return !!vars && Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null;
  }
  /* 兼容旧测试/外部调用的局部变量条件求值（保持原语义与原签名） */
  function evalCondition(cond, vars) {
    if (!isObj(cond)) return false;
    if (Array.isArray(cond.all)) {
      for (var i = 0; i < cond.all.length; i++) if (!evalCondition(cond.all[i], vars)) return false;
      return true;
    }
    if (Array.isArray(cond.any)) {
      for (var j = 0; j < cond.any.length; j++) if (evalCondition(cond.any[j], vars)) return true;
      return false;
    }
    if ("not" in cond) return !evalCondition(cond["not"], vars);
    if ("exists" in cond) return hasVar(vars, cond.var) === !!cond.exists;
    if (!hasVar(vars, cond.var)) return false;
    var cur = vars[cond.var];
    if (cond.op === "eq") return cur === cond.value;
    if (cond.op === "ne") return cur !== cond.value;
    return false;
  }

  /* 剧情条件统一求值：兼容旧 {var,...}，支持新 {path,...} 世界状态条件与 all/any/not 混用。
   * 返回 {ok:true, value} 或 {ok:false, error}，字段不存在/未注册会明确报错，不静默当成 0。 */
  function evalStoryCondition(cond, s, vars) {
    if (!isObj(cond)) return { ok: true, value: false };
    if (Array.isArray(cond.all)) {
      for (var i = 0; i < cond.all.length; i++) {
        var r = evalStoryCondition(cond.all[i], s, vars);
        if (!r.ok) return r;
        if (!r.value) return { ok: true, value: false };
      }
      return { ok: true, value: true };
    }
    if (Array.isArray(cond.any)) {
      for (var j = 0; j < cond.any.length; j++) {
        var r2 = evalStoryCondition(cond.any[j], s, vars);
        if (!r2.ok) return r2;
        if (r2.value) return { ok: true, value: true };
      }
      return { ok: true, value: false };
    }
    if ("not" in cond) {
      var rn = evalStoryCondition(cond["not"], s, vars);
      if (!rn.ok) return rn;
      return { ok: true, value: !rn.value };
    }
    if ("path" in cond) {
      if (!window.Game || !Game.WorldState || !Game.WorldState.evaluateCondition) {
        return { ok: false, error: err("STATE_MODULE_MISSING", "世界状态模块未加载，无法判断条件：" + JSON.stringify(cond)) };
      }
      var wr = Game.WorldState.evaluateCondition(cond, { state: s });
      if (!wr.ok) {
        var msg = (wr.error && wr.error.message) || (wr.errors && wr.errors[0]) || "世界状态条件求值失败";
        return { ok: false, error: err("CONDITION_ERROR", msg) };
      }
      return { ok: true, value: !!wr.value };
    }
    return { ok: true, value: evalCondition(cond, vars) };
  }

  function applyStoryEffects(s, run, effects, extraCtx) {
    if (!Array.isArray(effects) || !effects.length) return { ok: true, applied: [] };
    if (!window.Game || !Game.WorldState || !Game.WorldState.applyEffects) {
      return err("STATE_MODULE_MISSING", "世界状态模块未加载，无法执行剧情状态效果");
    }
    var ctx = Object.assign({
      state: s,
      source: "story",
      sourceId: run.runId,
      runId: run.runId,
      packId: run.packId,
      reason: "剧情《" + run.packName + "》"
    }, extraCtx || {});
    ctx.save = false; // 由剧情引擎在跳转/开场完成时统一调用 State.save
    var res = Game.WorldState.applyEffects(effects, ctx);
    if (!res.ok) {
      var msg = (res.error && res.error.message) || "未知错误";
      if (res.error && res.error.index != null) msg = "effects[" + res.error.index + "] " + msg;
      return err("STATE_EFFECT_FAILED", "世界状态效果执行失败：" + msg, {
        errors: (res.errors || []).map(function (x) {
          return (x.index != null ? "effects[" + x.index + "] " : "") + (x.message || String(x));
        }),
        effectError: res.error || null
      });
    }
    return res;
  }
  function applySetVariables(run, setVars) {
    if (!isObj(setVars)) return [];
    var changed = [];
    Object.keys(setVars).forEach(function (k) {
      run.variables[k] = setVars[k];
      changed.push(k);
    });
    return changed;
  }
  function nodeById(pack, id) {
    if (!pack || !Array.isArray(pack.nodes)) return null;
    for (var i = 0; i < pack.nodes.length; i++) {
      if (pack.nodes[i] && pack.nodes[i].id === id) return pack.nodes[i];
    }
    return null;
  }

  /* ======================= 剧情包存储 ======================= */

  function packMeta(pack, enabled, rec) {
    var cardTypes = [];
    (pack.nodes || []).forEach(function (n) {
      if (n.type === "media") cardTypes.push(n.mediaType || "media");
      else cardTypes.push(n.type);
    });
    return {
      schemaVersion: STORY_SCHEMA_VERSION,
      packType: "story",
      packId: pack.packId,
      packName: pack.packName,
      packVersion: pack.packVersion,
      description: pack.description || "",
      entryNodeId: pack.entryNodeId,
      enabled: enabled !== false,
      nodeCount: (pack.nodes || []).length,
      cardTypes: uniq(cardTypes),
      importedAt: (rec && rec.importedAt) || 0,
      updatedAt: (rec && rec.updatedAt) || 0
    };
  }

  async function load(force) {
    if (loaded && !force) return { ok: !loadError, error: loadError, packs: listPacks() };
    try {
      if (Game.Store && Game.Store.open) await Game.Store.open();
      var all = await Game.Store.storyReadAll();
      packs = {};
      Object.keys(all || {}).forEach(function (key) {
        var rec = all[key];
        if (!isObj(rec) || !isObj(rec.pack) || !rec.pack.packId || !Array.isArray(rec.pack.nodes)) return;
        packs[rec.pack.packId] = {
          pack: clone(rec.pack),
          enabled: rec.enabled !== false,
          importedAt: Number(rec.importedAt) || 0,
          updatedAt: Number(rec.updatedAt) || 0
        };
      });
      loadError = "";
    } catch (e) {
      loadError = (e && e.message) || String(e);
      packs = {};
    }
    loaded = true;
    return { ok: !loadError, error: loadError, packs: listPacks() };
  }
  async function ensureLoaded() {
    if (!loaded) await load();
  }
  async function reload() {
    loaded = false;
    return load(true);
  }
  function loadInfo() { return { loaded: loaded, error: loadError }; }

  function mediaLookupOptions() {
    if (!Game.MediaStore) return {};
    return {
      assetExists: function (id) { return Game.MediaStore.hasAsset(id); },
      assetKind: function (id) { var m = Game.MediaStore.getMeta(id); return m ? m.kind : null; }
    };
  }

  async function previewImport(raw) {
    await ensureLoaded();
    if (Game.MediaStore && Game.MediaStore.ensureLoaded) {
      try { await Game.MediaStore.ensureLoaded(); } catch (e) { /* 媒体库读失败时按资源不存在处理 */ }
    }
    var v = validatePack(raw, mediaLookupOptions());
    var existing = (v.summary && v.summary.packId && packs[v.summary.packId]) ? packMeta(packs[v.summary.packId].pack, packs[v.summary.packId].enabled, packs[v.summary.packId]) : null;
    return {
      ok: v.ok,
      errors: v.errors,
      warnings: v.warnings,
      summary: v.summary,
      existing: existing,
      canReplace: !!(v.ok && existing)
    };
  }

  async function importPack(raw, opts) {
    opts = opts || {};
    await ensureLoaded();
    if (Game.MediaStore && Game.MediaStore.ensureLoaded) {
      try { await Game.MediaStore.ensureLoaded(); } catch (e) { /* 让校验报资源不存在 */ }
    }
    var v = validatePack(raw, mediaLookupOptions());
    if (!v.ok) return { ok: false, code: "VALIDATION_FAILED", errors: v.errors.slice(), warnings: v.warnings.slice(), summary: v.summary };
    var packId = v.summary.packId;
    var existing = packs[packId];
    if (existing && opts.replaceExisting !== true) {
      return {
        ok: false, code: "PACK_EXISTS",
        errors: ["已存在同 packId 的剧情包：" + packId + "（" + existing.pack.packName + " " + existing.pack.packVersion + "）"],
        warnings: v.warnings.slice(),
        existing: packMeta(existing.pack, existing.enabled, existing),
        canReplace: true
      };
    }
    var canonical = buildCanonical(raw);
    var rec = {
      pack: canonical,
      enabled: existing ? existing.enabled : (opts.enabled !== false),
      importedAt: existing ? (existing.importedAt || now()) : now(),
      updatedAt: now()
    };
    try {
      await Game.Store.storyPut(PACK_STORE_PREFIX + packId, rec);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["写入剧情库失败：" + ((e && e.message) || String(e))], warnings: v.warnings.slice() };
    }
    packs[packId] = rec;
    return {
      ok: true,
      replaced: !!existing,
      pack: packMeta(canonical, rec.enabled, rec),
      warnings: v.warnings.slice(),
      summary: v.summary
    };
  }

  async function setEnabled(packId, enabled) {
    await ensureLoaded();
    var existing = packs[String(packId)];
    if (!existing) return { ok: false, code: "NOT_FOUND", errors: ["未找到剧情包：" + packId] };
    var on = !!enabled;
    var rec = {
      pack: existing.pack,
      enabled: on,
      importedAt: existing.importedAt,
      updatedAt: now()
    };
    try {
      await Game.Store.storyPut(PACK_STORE_PREFIX + existing.pack.packId, rec);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["写入剧情库失败：" + ((e && e.message) || String(e))] };
    }
    packs[existing.pack.packId] = rec;
    return { ok: true, packId: existing.pack.packId, enabled: on };
  }

  async function removePack(packId) {
    await ensureLoaded();
    var pid = String(packId || "");
    var existing = packs[pid];
    if (!existing) return { ok: false, code: "NOT_FOUND", errors: ["未找到剧情包：" + pid] };
    try {
      await Game.Store.storyDelete(PACK_STORE_PREFIX + pid);
    } catch (e) {
      return { ok: false, code: "STORAGE_ERROR", errors: ["删除剧情包失败：" + ((e && e.message) || String(e))] };
    }
    delete packs[pid];
    return { ok: true, packId: pid };
  }

  function listPacks() {
    return Object.keys(packs).map(function (pid) { return packs[pid]; }).sort(function (a, b) {
      return (a.importedAt || 0) - (b.importedAt || 0);
    }).map(function (rec) { return packMeta(rec.pack, rec.enabled, rec); });
  }

  function getPack(packId) {
    var rec = packs[String(packId || "")];
    if (!rec) return null;
    var p = clone(rec.pack);
    p.enabled = rec.enabled !== false;
    return p;
  }

  function exportPack(packId) {
    var rec = packs[String(packId || "")];
    if (!rec) return null;
    return JSON.stringify(rec.pack, null, 2);
  }

  function referencingPacks(assetId) {
    var aid = String(assetId || "");
    var out = [];
    Object.keys(packs).forEach(function (pid) {
      var p = packs[pid].pack;
      var used = (p.nodes || []).some(function (n) { return n && n.type === "media" && n.assetId === aid; });
      if (used) out.push({ packId: p.packId, packName: p.packName });
    });
    return out;
  }

  function allReferencedAssets() {
    var ids = {};
    Object.keys(packs).forEach(function (pid) {
      (packs[pid].pack.nodes || []).forEach(function (n) {
        if (n && n.type === "media" && n.assetId) ids[n.assetId] = true;
      });
    });
    return Object.keys(ids);
  }

  /* ======================= 运行时进度 ======================= */

  function emptyState() {
    return { version: STORY_STATE_VERSION, active: null, history: [] };
  }

  function stringArray(v) {
    if (!Array.isArray(v)) return [];
    return v.filter(function (x) { return typeof x === "string"; });
  }

  function pushWarn(warnings, code, message, extra) {
    if (!Array.isArray(warnings)) return;
    var w = { code: code, message: message };
    if (extra && typeof extra === "object") Object.keys(extra).forEach(function (k) { w[k] = extra[k]; });
    warnings.push(w);
  }

  function normalizePerformanceState(run, warnings) {
    if (!isObj(run)) return run;
    var runNode = null;
    try { runNode = nodeById(run.packSnapshot, run.nodeId); } catch (e) {}
    if (runNode && runNode.type !== "performance") {
      if (Object.prototype.hasOwnProperty.call(run, "performance")) delete run.performance;
      return run;
    }
    var hasPerfProp = Object.prototype.hasOwnProperty.call(run, "performance");
    if (!runNode && !hasPerfProp) return run;
    if (!isObj(run.performance) || Array.isArray(run.performance)) {
      if (runNode && runNode.type === "performance") {
        run.performance = freshPerformance(run, runNode);
        pushWarn(warnings, "PERFORMANCE_RESET", "performance 状态缺失或损坏，已按当前节点初始化为 ready", { nodeId: run.nodeId });
      } else if (hasPerfProp) {
        delete run.performance;
      }
      return run;
    }
    var p = run.performance;
    if (runNode && runNode.type === "performance") {
      var perfNodeMismatch = (p.nodeId !== undefined && p.nodeId !== null && p.nodeId !== run.nodeId) ||
        (p.visitSeq !== undefined && p.visitSeq !== null && Number(p.visitSeq) !== Number(run.visitSeq));
      if (perfNodeMismatch) {
        run.performance = freshPerformance(run, runNode);
        pushWarn(warnings, "PERFORMANCE_RESET", "performance 状态与当前节点/访问序号不一致，已重置为初始状态", { nodeId: run.nodeId });
        p = run.performance;
      }
    }
    p.nodeId = run.nodeId;
    p.visitSeq = Number(run.visitSeq) || 0;
    if (!Number.isInteger(p.turnCount) || p.turnCount < 0) {
      if (p.turnCount !== undefined) pushWarn(warnings, "PERFORMANCE_INVALID", "performance.turnCount 非法，已修复为 0");
      p.turnCount = 0;
    }
    if (PERFORMANCE_STATUSES.indexOf(p.status) < 0) {
      if (p.status !== undefined) pushWarn(warnings, "PERFORMANCE_INVALID", "performance.status 非法，已修复为 ready");
      p.status = "ready";
    }
    if (typeof p.closing !== "boolean") p.closing = false;
    if (p.closingReason !== null && typeof p.closingReason !== "string") p.closingReason = null;
    if (p.lastBatchId !== null && typeof p.lastBatchId !== "string") p.lastBatchId = null;
    if (!Array.isArray(p.spokenIds)) p.spokenIds = [];
    p.spokenIds = uniq(p.spokenIds.filter(function (x) { return typeof x === "string" && x; }).map(canonSpeaker));
    if (p.lastActionTurn !== null && (!Number.isInteger(p.lastActionTurn) || p.lastActionTurn < 1)) p.lastActionTurn = null;

    // E0：初始开演认领标记，按 runId+nodeId+visitSeq 识别节点访问实例（语义是“已认领/发起过”，不保证成功）
    if (p.initialStart === undefined) {
      p.initialStart = null;
    } else if (p.initialStart !== null) {
      var ist = p.initialStart;
      var istBad = !isObj(ist) || Array.isArray(ist) ||
        typeof ist.runId !== "string" || !ist.runId.trim() ||
        typeof ist.nodeId !== "string" || !ist.nodeId.trim() ||
        !Number.isInteger(ist.visitSeq) || ist.visitSeq < 0 ||
        typeof ist.batchId !== "string" || !ist.batchId.trim() ||
        typeof ist.attemptedAt !== "number" || !isFinite(ist.attemptedAt) || ist.attemptedAt <= 0;
      if (istBad) {
        p.initialStart = null;
        pushWarn(warnings, "PERFORMANCE_INVALID", "performance.initialStart 结构非法，已清空为 null");
      } else if (ist.runId !== run.runId || ist.nodeId !== run.nodeId || Number(ist.visitSeq) !== Number(run.visitSeq)) {
        p.initialStart = null;
      } else {
        p.initialStart = {
          runId: ist.runId,
          nodeId: ist.nodeId,
          visitSeq: Number(ist.visitSeq),
          batchId: ist.batchId,
          attemptedAt: ist.attemptedAt
        };
      }
    }

    if (Array.isArray(p.pending) || (p.pending !== null && p.pending !== undefined && !isObj(p.pending))) {
      p.pending = null;
      pushWarn(warnings, "PERFORMANCE_INVALID", "performance.pending 结构非法，已清空");
    }
    if (p.pending === undefined) p.pending = null;
    if (isObj(p.pending) && p.pending.status === "requesting" && typeof p.pending.batchId === "string" && p.pending.batchId) {
      p.pending.status = "failed";
      if (!isObj(p.pending.error)) p.pending.error = { code: "INTERRUPTED_BY_RELOAD", message: "请求中刷新，批次已中断，可重试" };
      p.status = "failed";
      pushWarn(warnings, "INTERRUPTED_BY_RELOAD", "performance 请求停在 requesting 状态，已标记 failed，刷新后不会自动重发");
    }
    if (p.status === "requesting") {
      p.status = "failed";
      if (isObj(p.pending) && p.pending.status === "requesting") p.pending.status = "failed";
      if (isObj(p.pending) && !isObj(p.pending.error)) p.pending.error = { code: "INTERRUPTED_BY_RELOAD", message: "请求中刷新，批次已中断，可重试" };
      pushWarn(warnings, "INTERRUPTED_BY_RELOAD", "performance 请求停在 requesting 状态，已标记 failed，刷新后不会自动重发");
    }

    if (Array.isArray(p.pendingInteraction)) {
      p.pendingInteraction = null;
      pushWarn(warnings, "INVALID_PENDING_INTERACTION", "pendingInteraction 不能是数组（首版单对象），已清空为 null");
    } else if (p.pendingInteraction !== null && p.pendingInteraction !== undefined && !isObj(p.pendingInteraction)) {
      p.pendingInteraction = null;
      pushWarn(warnings, "INVALID_PENDING_INTERACTION", "pendingInteraction 结构非法，已清空为 null");
    }
    if (p.pendingInteraction === undefined) p.pendingInteraction = null;
    if (isObj(p.pendingInteraction)) {
      var pi = p.pendingInteraction;
      var piid = typeof pi.interactionId === "string" ? pi.interactionId.trim() : "";
      if (!piid) {
        p.pendingInteraction = null;
        pushWarn(warnings, "INVALID_PENDING_INTERACTION", "pendingInteraction 缺少 interactionId，已清空为 null");
      } else {
        p.pendingInteraction = {
          interactionId: piid,
          batchId: typeof pi.batchId === "string" ? pi.batchId : "",
          resolved: pi.resolved === true
        };
      }
    }
    if (p.status === "awaiting_interaction" && !isObj(p.pendingInteraction)) {
      p.status = "awaiting_player";
      pushWarn(warnings, "PERFORMANCE_INVALID", "awaiting_interaction 缺少 pendingInteraction，已退回 awaiting_player");
    }
    if (p.auxiliary !== null && p.auxiliary !== undefined && !isObj(p.auxiliary)) p.auxiliary = null;
    if (p.auxiliary === undefined) p.auxiliary = null;

    if (run.lastPerformanceBatchId !== undefined && typeof run.lastPerformanceBatchId !== "string") delete run.lastPerformanceBatchId;
    return run;
  }

  function normalizeSuspension(state, warnings) {
    var st = state && state.story;
    if (!isObj(st)) return;
    if (!Object.prototype.hasOwnProperty.call(st, "suspension") || st.suspension === null || st.suspension === undefined) return;
    var sus = st.suspension;
    if (!isObj(sus) || Array.isArray(sus)) {
      st.suspension = {
        kind: "fixed_event",
        status: "waiting_resume",
        ownerRunId: "",
        createdAt: 0,
        position: null,
        runtime: null,
        reason: "invalid_snapshot",
        invalid: true,
        errorCode: "SUSPENSION_INVALID"
      };
      pushWarn(warnings, "SUSPENSION_INVALID", "固定事件挂起快照不是对象，已保留损坏标记，不会静默丢弃");
      return;
    }
    var reasons = [];
    if (typeof sus.kind !== "string" || !sus.kind) { sus.kind = "fixed_event"; reasons.push("kind"); }
    if (sus.status !== "paused" && sus.status !== "waiting_resume") { sus.status = "waiting_resume"; reasons.push("status"); }
    if (typeof sus.ownerRunId !== "string") { sus.ownerRunId = ""; reasons.push("ownerRunId"); }
    if (typeof sus.createdAt !== "number" || !isFinite(sus.createdAt)) { sus.createdAt = 0; reasons.push("createdAt"); }
    if (sus.reason === undefined) sus.reason = "";
    else if (typeof sus.reason !== "string") { sus.reason = String(sus.reason); reasons.push("reason"); }
    if (!isObj(sus.position) || Array.isArray(sus.position)) {
      sus.position = null;
      reasons.push("position");
    } else {
      var posBad = false;
      if (!Number.isInteger(sus.position.day) || sus.position.day < 1) posBad = true;
      if (!Number.isInteger(sus.position.slotIndex) || sus.position.slotIndex < 0 || sus.position.slotIndex > 2) posBad = true;
      if (typeof sus.position.place !== "string" || !sus.position.place) posBad = true;
      if (posBad) { sus.position = null; reasons.push("position.fields"); }
    }
    if (!isObj(sus.runtime) || Array.isArray(sus.runtime)) {
      sus.runtime = null;
      reasons.push("runtime");
    } else {
      var rt = sus.runtime;
      if (!("active" in rt)) { rt.active = []; reasons.push("runtime.active.missing"); }
      else if (!Array.isArray(rt.active)) { rt.active = []; reasons.push("runtime.active"); }
      if (!("queue" in rt)) { rt.queue = []; reasons.push("runtime.queue.missing"); }
      else if (!Array.isArray(rt.queue)) { rt.queue = []; reasons.push("runtime.queue"); }
      if (!("queueTrace" in rt)) { rt.queueTrace = null; reasons.push("runtime.queueTrace.missing"); }
      if (!("scene" in rt)) { rt.scene = null; reasons.push("runtime.scene.missing"); }
      else if (rt.scene !== null && !isObj(rt.scene)) { rt.scene = null; reasons.push("runtime.scene"); }
      if (!("actionUsed" in rt)) { rt.actionUsed = false; reasons.push("runtime.actionUsed.missing"); }
      else if (typeof rt.actionUsed !== "boolean") { rt.actionUsed = false; reasons.push("runtime.actionUsed"); }
      if (!("lastSettle" in rt)) { rt.lastSettle = null; reasons.push("runtime.lastSettle.missing"); }
    }
    if (reasons.length) {
      sus.invalid = true;
      sus.errorCode = "SUSPENSION_INVALID";
      pushWarn(warnings, "SUSPENSION_INVALID", "固定事件挂起快照字段异常，已修复并保留待恢复：" + reasons.join("、"), { fields: reasons });
    } else if (sus.invalid === true) {
      pushWarn(warnings, "SUSPENSION_INVALID", "固定事件挂起快照仍标记为损坏，未自动恢复", { fields: [] });
    }
  }

  function normalizeStoryLogFields(p, warnings) {
    if (!isObj(p)) return p;
    if (!Array.isArray(p.log)) {
      if (p.log !== undefined && p.log !== null) pushWarn(warnings, "INVALID_STORY_LOG_FIELDS", "state.log 不是数组，已回退为空数组");
      p.log = [];
      return p;
    }
    var bad = [];
    p.log.forEach(function (r) {
      if (!isObj(r)) return;
      if (Object.prototype.hasOwnProperty.call(r, "segments")) {
        var segs = r.segments;
        var segOk = Array.isArray(segs) && segs.length > 0 && segs.every(function (seg) {
          return isObj(seg) && typeof seg.type === "string" && seg.type.trim().length > 0;
        });
        if (!segOk) {
          delete r.segments;
          bad.push({ seq: r.seq, messageId: r.messageId || null, field: "segments" });
        }
      }
      ["messageId", "batchId"].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(r, k) && (typeof r[k] !== "string" || !r[k])) {
          delete r[k];
          bad.push({ seq: r.seq, messageId: null, field: k });
        }
      });
      ["origin", "cardRef"].forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(r, k) && (!isObj(r[k]) || Array.isArray(r[k]))) {
          delete r[k];
          bad.push({ seq: r.seq, messageId: r.messageId || null, field: k });
        }
      });
    });
    if (bad.length) {
      pushWarn(warnings, "INVALID_STORY_LOG_FIELDS", "日志记录含有非法结构化字段，已丢弃非法字段并保留旧 text/kind/speaker 供旧渲染回退", {
        count: bad.length,
        sample: bad.slice(0, 20)
      });
    }
    return p;
  }

  function normalizeState(p) {
    if (!isObj(p.story)) p.story = emptyState();
    var st = p.story;
    var warnings = [];
    st.version = STORY_STATE_VERSION;
    if (!Array.isArray(st.history)) st.history = [];
    st.history = st.history.filter(isObj).slice(-MAX_HISTORY);
    if (!isObj(st.active)) {
      st.active = null;
    } else {
      var r = st.active;
      if (!isObj(r.packSnapshot) || !Array.isArray(r.packSnapshot.nodes) || !r.packId) {
        st.active = null;
      } else {
        r.runId = typeof r.runId === "string" && r.runId ? r.runId : genRunId();
        r.packId = String(r.packId);
        r.packName = typeof r.packName === "string" ? r.packName : (r.packSnapshot.packName || r.packId);
        r.packVersion = typeof r.packVersion === "string" ? r.packVersion : (r.packSnapshot.packVersion || "");
        r.nodeId = typeof r.nodeId === "string" && r.nodeId ? r.nodeId : (r.packSnapshot.entryNodeId || "");
        r.status = r.status === "ended" ? "ended" : "running";
        r.visitSeq = Number.isFinite(Number(r.visitSeq)) ? Number(r.visitSeq) : 0;
        r.completedNodes = stringArray(r.completedNodes);
        r.enteredNodes = stringArray(r.enteredNodes);
        r.inputs = isObj(r.inputs) ? r.inputs : {};
        r.choices = isObj(r.choices) ? r.choices : {};
        r.variables = isObj(r.variables) ? r.variables : {};
        r.startedAt = Number(r.startedAt) || 0;
        r.updatedAt = Number(r.updatedAt) || 0;
        if (r.endedAt != null) r.endedAt = Number(r.endedAt) || 0;
        if (typeof r.error !== "string") r.error = "";
        if (!nodeById(r.packSnapshot, r.nodeId)) {
          r.error = "找不到剧情节点：" + r.nodeId;
          r.status = "ended";
        }
        normalizePerformanceState(r, warnings);
      }
    }
    normalizeSuspension(p, warnings);
    normalizeStoryLogFields(p, warnings);
    if (warnings.length) st.warnings = warnings.slice(-50);
    else if (Object.prototype.hasOwnProperty.call(st, "warnings")) delete st.warnings;
    return p.story;
  }

  function getActive(s) {
    return (s && s.story && isObj(s.story.active)) ? s.story.active : null;
  }
  function isActive(s) {
    var a = getActive(s);
    return !!(a && a.status === "running");
  }

  function summaryOfRun(run) {
    if (!run) return null;
    return {
      runId: run.runId,
      packId: run.packId,
      packName: run.packName,
      packVersion: run.packVersion,
      status: run.status,
      nodeId: run.nodeId,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      endedAt: run.endedAt || 0,
      completedNodes: (run.completedNodes || []).slice(),
      inputs: clone(run.inputs || {}),
      choices: clone(run.choices || {}),
      variables: clone(run.variables || {})
    };
  }

  function archiveActive(st, run, statusOverride) {
    if (!run) return;
    var item = summaryOfRun(run);
    if (statusOverride) item.status = statusOverride;
    item.archivedAt = now();
    st.history.push(item);
    if (st.history.length > MAX_HISTORY) st.history = st.history.slice(st.history.length - MAX_HISTORY);
  }

  function applyEnterVariables(run, node) {
    if (!run.enteredNodes) run.enteredNodes = [];
    if (run.enteredNodes.indexOf(node.id) >= 0) return [];
    run.enteredNodes.push(node.id);
    return applySetVariables(run, node.setVariables);
  }

  function freshPerformance(run, node) {
    return {
      nodeId: node.id,
      visitSeq: run.visitSeq,
      turnCount: 0,
      status: "ready",
      closing: false,
      closingReason: null,
      lastBatchId: null,
      spokenIds: [],
      lastActionTurn: null,
      initialStart: null,
      pending: null,
      pendingInteraction: null,
      auxiliary: null
    };
  }

  function snapshotState(s) {
    try { return clone(s); } catch (e) { return null; }
  }
  function restoreState(s, snap) {
    if (!isObj(s) || !isObj(snap)) return;
    Object.keys(s).forEach(function (k) { delete s[k]; });
    Object.keys(snap).forEach(function (k) { s[k] = snap[k]; });
  }

  function validatePerformanceEnter(s, run, node) {
    if (window.Game && Game.SceneContext && typeof Game.SceneContext.build === "function" && typeof Game.SceneContext.validate === "function") {
      try {
        var ctx = Game.SceneContext.build(s, { batchId: "enter:" + node.id });
        var vr = Game.SceneContext.validate(ctx, s);
        if (!vr || !vr.ok) {
          return {
            ok: false,
            code: (vr && vr.code) || "SCENE_STATE_MISMATCH",
            message: (vr && vr.message) || "performance 节点场景断言失败",
            details: vr && vr.details
          };
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, code: "SCENE_STATE_MISMATCH", message: "performance 节点场景断言异常：" + ((e && e.message) || e) };
      }
    }
    // 兜底（正常加载时 SceneContext 一定存在）
    var scene = isObj(node.scene) ? node.scene : {};
    if (scene.location && String(scene.location) !== String(s.place)) {
      return { ok: false, code: "SCENE_STATE_MISMATCH", message: "节点声明地点 " + scene.location + "，但正式世界状态是 " + s.place };
    }
    var slotName = (Game.State && Game.State.SLOTS && Game.State.SLOTS[s.slotIndex]) || "";
    if (scene.time && String(scene.time) !== String(slotName)) {
      return { ok: false, code: "SCENE_STATE_MISMATCH", message: "节点声明时段 " + scene.time + "，但正式世界状态是 " + slotName };
    }
    return { ok: true };
  }

  function enterNode(s, run, targetId, opts, depth) {
    opts = opts || {};
    depth = depth || 0;
    if (depth > 16) {
      return err("CONDITION_LOOP", "节点条件回退超过 16 层，可能存在循环：" + targetId, { nodeId: targetId });
    }
    var node = nodeById(run.packSnapshot, targetId);
    if (!node) {
      return err("NODE_NOT_FOUND", "找不到剧情节点：" + targetId, { nodeId: targetId });
    }
    if (node.when !== undefined) {
      var wr = evalStoryCondition(node.when, s, run.variables || {});
      if (!wr.ok) {
        var wmsg = (wr.error && wr.error.message) || "节点条件求值失败";
        return err("CONDITION_ERROR", "节点 " + node.id + " 条件求值失败：" + wmsg, { nodeId: node.id, errors: (wr.error && wr.error.errors) || [wmsg] });
      }
      if (!wr.value) {
        if (typeof node.fallbackNodeId === "string" && node.fallbackNodeId) {
          return enterNode(s, run, node.fallbackNodeId, opts, depth + 1);
        }
        return err("NODE_UNAVAILABLE", "节点条件不满足：" + node.id, { nodeId: node.id });
      }
    }
    var perfSnap = node.type === "performance" ? snapshotState(s) : null;
    // 节点级世界状态效果：只在本次 run 首次进入该节点时执行；失败时不改 run / 不写变量
    var firstEnter = !Array.isArray(run.enteredNodes) || run.enteredNodes.indexOf(node.id) < 0;
    if (firstEnter && Array.isArray(node.effects) && node.effects.length) {
      var er = applyStoryEffects(s, run, node.effects, {
        nodeId: node.id,
        reason: "进入剧情节点：" + (node.title || node.id)
      });
      if (!er.ok) {
        if (perfSnap) restoreState(s, perfSnap);
        return err(er.code || "STATE_EFFECT_FAILED", er.message, {
          nodeId: node.id,
          errors: er.errors || [er.message],
          effectError: er.effectError || null
        });
      }
    }
    run.nodeId = node.id;
    run.visitSeq = (Number(run.visitSeq) || 0) + 1;
    run.updatedAt = now();
    run.error = "";
    if (node.type === "performance") {
      var sr = validatePerformanceEnter(s, run, node);
      if (!sr.ok) {
        restoreState(s, perfSnap);
        return err(sr.code || "SCENE_STATE_MISMATCH", sr.message, { nodeId: node.id, details: sr.details });
      }
      run.performance = freshPerformance(run, node);
      applyEnterVariables(run, node);
      run.status = "running";
    } else {
      if (run.performance !== undefined) delete run.performance;
      applyEnterVariables(run, node);
      if (node.type === "end") {
        if (run.completedNodes.indexOf(node.id) < 0) run.completedNodes.push(node.id);
        run.status = "ended";
        run.endedAt = now();
        // 专属剧情结束：交给 StoryDirector 唯一恢复入口；位置不匹配则挂起等待，不静默丢弃固定事件
        if (window.Game && Game.StoryDirector && typeof Game.StoryDirector.resumeAfterStory === "function") {
          try { Game.StoryDirector.resumeAfterStory(s, run.runId); } catch (e) { /* 恢复失败不影响剧情节点进入 end；保留 suspension 供 recoverSuspension */ }
        }
      } else {
        run.status = "running";
      }
    }
    if (!opts.noSave && Game.State && Game.State.save) Game.State.save();
    return { ok: true, node: node };
  }

  function start(s, packId, opts) {
    opts = opts || {};
    s = s || (Game.State && Game.State.get());
    if (!s) return err("NO_STATE", "没有可用的存档");
    var pid = String(packId || "");
    var rec = packs[pid];
    if (!rec) return err("NOT_FOUND", "未找到剧情包：" + pid);
    if (!rec.enabled) return err("DISABLED", "剧情包已停用：" + rec.pack.packName + "；请先在剧情库启用");
    normalizeState(s);
    var startSnap = snapshotState(s);
    var st = s.story;
    var cur = st.active;
    if (cur && cur.status === "running" && !opts.force) {
      return err("ACTIVE_EXISTS", "当前有未完成的剧情《" + cur.packName + "》，请先继续它，或确认覆盖后再开始新剧情");
    }
    var newRunId = genRunId();
    if (window.Game && Game.StoryDirector && typeof Game.StoryDirector.prepareStoryStart === "function") {
      var canStart = Game.StoryDirector.canStartStory(s);
      if (!canStart.ok && !(opts.force && cur && cur.status === "running" && canStart.code === "ACTIVE_EXISTS") &&
          !(opts.override && canStart.code === "INTERACTION_ACTIVE")) {
        return canStart;
      }
      var prepStart = Game.StoryDirector.prepareStoryStart(s, { override: !!opts.override, force: !!opts.force, runId: newRunId });
      if (!prepStart.ok) return prepStart;
    }
    if (cur) archiveActive(st, cur, cur.status === "ended" ? "ended" : "abandoned");
    var snap = clone(rec.pack);
    var run = {
      runId: newRunId,
      packId: snap.packId,
      packName: snap.packName,
      packVersion: snap.packVersion,
      startedAt: now(),
      updatedAt: now(),
      status: "running",
      nodeId: snap.entryNodeId,
      visitSeq: 0,
      completedNodes: [],
      enteredNodes: [],
      inputs: {},
      choices: {},
      variables: clone(snap.variables || {}),
      packSnapshot: snap,
      error: ""
    };
    st.active = run;
    var entered = enterNode(s, run, snap.entryNodeId, { noSave: true });
    if (!entered.ok) {
      // 暂停/结束互动等准备副作用与旧 active 一起完整回滚到 start 前
      restoreState(s, startSnap);
      return entered;
    }
    run = s.story.active;
    // 阶段 D：起点为旧节点时，由 Director 经 Memory.appendBatch() 幂等落一张卡片气泡（与 start 同一事务结果）。
    if (window.Game && Game.StoryDirector && typeof Game.StoryDirector.ensureStoryBubble === "function") {
      try { Game.StoryDirector.ensureStoryBubble(s); } catch (e) { /* 卡片落账失败不阻断开启；UI/刷新会再次幂等补发 */ }
    }
    if (Game.State && Game.State.save) Game.State.save();
    return {
      ok: true,
      runId: run.runId,
      nodeId: run.nodeId,
      status: run.status,
      ended: run.status === "ended",
      card: getCard(s).card || null
    };
  }

  function makeGuard(run) {
    return { runId: run.runId, packId: run.packId, nodeId: run.nodeId, visitSeq: run.visitSeq };
  }

  function checkRunning(s, guard) {
    s = s || (Game.State && Game.State.get());
    var run = getActive(s);
    if (!run) return { ok: false, result: err("NO_ACTIVE", "当前没有进行中的剧情") };
    if (run.status !== "running") return { ok: false, result: err("ALREADY_ENDED", "当前剧情已经结束") };
    if (run.error) return { ok: false, result: err("NODE_NOT_FOUND", run.error) };
    if (guard && typeof guard === "object") {
      if (guard.runId && guard.runId !== run.runId) return { ok: false, result: err("STALE", "这张卡片已经过期（剧情已切换），请以当前卡片为准") };
      if (guard.nodeId !== undefined && guard.nodeId !== run.nodeId) return { ok: false, result: err("STALE", "这张卡片已经过期（已经进入下一节点），请勿重复操作") };
      if (guard.visitSeq !== undefined && Number(guard.visitSeq) !== Number(run.visitSeq)) return { ok: false, result: err("STALE", "这张卡片已经过期（已经进入下一节点），请勿重复操作") };
    }
    return { ok: true, run: run, s: s };
  }

  function resolveNext(s, node, run, option) {
    if (option) {
      if (typeof option.nextNodeId === "string" && option.nextNodeId) return { ok: true, nodeId: option.nextNodeId };
    }
    if (node && Array.isArray(node.branches)) {
      for (var i = 0; i < node.branches.length; i++) {
        var b = node.branches[i];
        if (!b) continue;
        var br = evalStoryCondition(b.when, s, run.variables || {});
        if (!br.ok) {
          var msg = (br.error && br.error.message) || "分支条件求值失败";
          return {
            ok: false,
            result: err("CONDITION_ERROR", "节点 " + node.id + " 的分支条件求值失败：" + msg, {
              nodeId: node.id, branchIndex: i, errors: (br.error && br.error.errors) || [msg]
            })
          };
        }
        if (br.value) return { ok: true, nodeId: b.nextNodeId };
      }
    }
    if (node && typeof node.nextNodeId === "string" && node.nextNodeId) return { ok: true, nodeId: node.nextNodeId };
    return { ok: true, nodeId: null };
  }

  function markCompleted(run, id) {
    if (run.completedNodes.indexOf(id) < 0) run.completedNodes.push(id);
  }

  function finishTransition(s, run, targetId) {
    if (!targetId) return err("NO_NEXT", "当前节点没有可跳转的下一个节点");
    var entered = enterNode(s, run, targetId, { noSave: true });
    if (!entered.ok) return entered;
    if (Game.State && Game.State.save) Game.State.save();
    var cardRes = getCard(s);
    return {
      ok: true,
      nodeId: run.nodeId,
      visitSeq: run.visitSeq,
      status: run.status,
      ended: run.status === "ended",
      card: cardRes.card || null
    };
  }

  function continueNode(s, guard) {
    var chk = checkRunning(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId);
    if (node.type === "input" || node.type === "choice") {
      return err("WRONG_NODE_TYPE", "当前节点需要先提交" + (node.type === "input" ? "输入" : "选择"));
    }
    if (node.type === "end") return err("ALREADY_ENDED", "当前剧情已经结束");
    if (node.type !== "text" && node.type !== "media") return err("WRONG_NODE_TYPE", "当前节点类型不能直接继续：" + node.type);
    markCompleted(run, node.id);
    run.updatedAt = now();
    var nr = resolveNext(chk.s, node, run, null);
    if (!nr.ok) return nr.result;
    if (!nr.nodeId) return err("NO_NEXT", "节点 " + node.id + " 没有可跳转的下一个节点");
    return finishTransition(chk.s, run, nr.nodeId);
  }

  function validateInputValues(node, values) {
    values = isObj(values) ? values : {};
    var out = {};
    var errors = [];
    for (var i = 0; i < node.fields.length; i++) {
      var f = node.fields[i];
      var raw = Object.prototype.hasOwnProperty.call(values, f.id) ? values[f.id] : "";
      var v = raw == null ? "" : String(raw);
      if (f.trim !== false) v = v.trim();
      if (f.required && !v) errors.push("「" + f.label + "」不能为空");
      else if (v && f.minLength > 0 && v.length < f.minLength) errors.push("「" + f.label + "」至少需要 " + f.minLength + " 个字");
      if (v.length > f.maxLength) errors.push("「" + f.label + "」不能超过 " + f.maxLength + " 个字（当前 " + v.length + " 个字）");
      out[f.id] = v;
    }
    return { ok: errors.length === 0, values: out, errors: errors };
  }

  function prepareInputSubmission(run, fields, values) {
    var valRes = validateInputValues({ fields: fields }, values);
    if (!valRes.ok) return { ok: false, result: { ok: false, code: "VALIDATION_FAILED", message: valRes.errors[0], errors: valRes.errors } };
    var writes = [];
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var parsed = parseWriteTo(f.writeTo);
      if (!parsed) return { ok: false, result: err("BAD_WRITE_TARGET", "输入框写入目标不合法：" + f.writeTo) };
      if (parsed.scope === "player") {
        var def = Game.State.playerDef(parsed.key);
        if (!def || (def.type || "number") !== "text") return { ok: false, result: err("BAD_WRITE_TARGET", "玩家资料字段不存在或不是文本类型：" + f.writeTo) };
      } else if (!VAR_KEY_RE.test(parsed.key)) {
        return { ok: false, result: err("BAD_WRITE_TARGET", "剧情变量名不合法：" + f.writeTo) };
      }
      writes.push({ field: f, target: parsed, value: valRes.values[f.id] });
    }
    return { ok: true, values: valRes.values, writes: writes };
  }

  function applyInputPlayerWrites(s, run, writes, reason, nodeId) {
    var playerEffects = [];
    writes.forEach(function (it) {
      if (it.target.scope !== "player") return;
      if (window.Game && Game.WorldState && Game.WorldState.ensureLegacyPlayerField) Game.WorldState.ensureLegacyPlayerField(it.target.key);
      playerEffects.push({
        path: it.target.key === "outfit" ? "player.outfit.legacyText" : "player." + it.target.key,
        operation: "set",
        value: it.value
      });
    });
    if (!playerEffects.length) return { ok: true, written: [] };
    if (window.Game && Game.WorldState && Game.WorldState.applyEffects) {
      var wr = applyStoryEffects(s, run, playerEffects, { nodeId: nodeId, reason: reason });
      if (!wr.ok) return err("PLAYER_WRITE_FAILED", wr.message, { errors: wr.errors || [wr.message] });
    } else {
      for (var pw = 0; pw < writes.length; pw++) {
        var pit = writes[pw];
        if (pit.target.scope !== "player") continue;
        var pr = Game.State.setPlayerStat(pit.target.key, pit.value, reason);
        if (!pr || !pr.ok) return err("PLAYER_WRITE_FAILED", (pr && pr.reason) || ("写入玩家资料失败：" + pit.target.key));
      }
    }
    return { ok: true };
  }

  function submitInput(s, values, guard) {
    var chk = checkRunning(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId);
    if (node.type !== "input") return err("WRONG_NODE_TYPE", "当前节点不是输入卡片");
    var prep = prepareInputSubmission(run, node.fields, values);
    if (!prep.ok) return prep.result;
    var writes = prep.writes;

    // 玩家资料写入统一作为一次 WorldState 事务（来源 story，失败不改 run / 不写变量）
    var prw = applyInputPlayerWrites(chk.s, run, writes, "剧情输入：" + run.packName, node.id);
    if (!prw.ok) return prw;

    var written = [];
    for (var w = 0; w < writes.length; w++) {
      var it = writes[w];
      if (it.target.scope === "player") {
        written.push("player." + it.target.key);
      } else {
        run.variables[it.target.key] = it.value;
        written.push("variables." + it.target.key);
      }
    }
    run.inputs[node.id] = prep.values;
    markCompleted(run, node.id);
    run.updatedAt = now();
    var nr = resolveNext(chk.s, node, run, null);
    if (!nr.ok) return nr.result;
    if (!nr.nodeId) return err("NO_NEXT", "节点 " + node.id + " 没有可跳转的下一个节点");
    var res = finishTransition(chk.s, run, nr.nodeId);
    if (res.ok) res.written = written;
    return res;
  }

  function selectOption(s, optionId, guard) {
    var chk = checkRunning(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId);
    if (node.type !== "choice") return err("WRONG_NODE_TYPE", "当前节点不是选择卡片");
    var opt = null;
    for (var i = 0; i < node.options.length; i++) {
      if (node.options[i].id === String(optionId)) { opt = node.options[i]; break; }
    }
    if (!opt) return err("OPTION_NOT_FOUND", "没有这个选项：" + optionId);
    if (opt.when !== undefined) {
      var owr = evalStoryCondition(opt.when, chk.s, run.variables || {});
      if (!owr.ok) {
        var omsg = (owr.error && owr.error.message) || "选项条件求值失败";
        return err("CONDITION_ERROR", "选项「" + opt.title + "」条件求值失败：" + omsg, {
          optionsErrors: (owr.error && owr.error.errors) || [omsg], errors: [omsg]
        });
      }
      if (!owr.value) return err("OPTION_UNAVAILABLE", "这个选项当前不可选：" + opt.title);
    }
    var nr = resolveNext(chk.s, node, run, opt);
    if (!nr.ok) return nr.result;
    if (!nr.nodeId) return err("NO_NEXT", "选项没有可跳转的下一个节点");

    // 选项世界状态效果：事务执行，失败时不能选、不写 setVariables / choices / 跳转
    if (Array.isArray(opt.effects) && opt.effects.length) {
      var er = applyStoryEffects(chk.s, run, opt.effects, {
        nodeId: node.id,
        choiceId: opt.id,
        reason: "剧情选项：" + (opt.title || opt.id)
      });
      if (!er.ok) {
        return err(er.code || "STATE_EFFECT_FAILED", er.message, {
          nodeId: node.id, choiceId: opt.id, errors: er.errors || [er.message], effectError: er.effectError || null
        });
      }
    }

    if (opt.setVariables) applySetVariables(run, opt.setVariables);
    run.choices[node.id] = opt.id;
    markCompleted(run, node.id);
    run.updatedAt = now();
    return finishTransition(chk.s, run, nr.nodeId);
  }

  /* ======================= performance 剧情引擎（阶段 B） ======================= */

  function nodeCompletion(node) {
    var c = (node && isObj(node.completion)) ? node.completion : {};
    var minTurns = Number.isInteger(c.minTurns) ? c.minTurns : 1;
    var maxTurns = Number.isInteger(c.maxTurns) ? c.maxTurns : 3;
    if (minTurns < 1) minTurns = 1;
    if (maxTurns < 1) maxTurns = 3;
    if (minTurns > maxTurns) minTurns = maxTurns;
    return {
      mode: PERFORMANCE_MODES.indexOf(c.mode) >= 0 ? c.mode : "model_signal",
      minTurns: minTurns,
      maxTurns: maxTurns,
      requiredSpeakers: uniq((Array.isArray(c.requiredSpeakers) ? c.requiredSpeakers : []).map(canonSpeaker)),
      onMaxTurns: c.onMaxTurns === "advance" ? "advance" : "wait",
      critical: c.critical === true
    };
  }

  function ensurePerformance(run, node) {
    var p = run.performance;
    if (!isObj(p) || p.nodeId !== node.id || Number(p.visitSeq) !== Number(run.visitSeq)) {
      run.performance = freshPerformance(run, node);
      return run.performance;
    }
    if (!Number.isInteger(p.turnCount) || p.turnCount < 0) p.turnCount = 0;
    if (PERFORMANCE_STATUSES.indexOf(p.status) < 0) p.status = "ready";
    if (typeof p.closing !== "boolean") p.closing = false;
    if (p.closingReason !== null && typeof p.closingReason !== "string") p.closingReason = null;
    if (p.lastBatchId !== null && typeof p.lastBatchId !== "string") p.lastBatchId = null;
    if (!Array.isArray(p.spokenIds)) p.spokenIds = [];
    p.spokenIds = uniq(p.spokenIds.filter(function (x) { return typeof x === "string" && x; }).map(canonSpeaker));
    if (p.lastActionTurn !== null && (!Number.isInteger(p.lastActionTurn) || p.lastActionTurn < 1)) p.lastActionTurn = null;
    if (!isObj(p.pending)) p.pending = null;
    if (!isObj(p.pendingInteraction)) p.pendingInteraction = null;
    if (!isObj(p.auxiliary)) p.auxiliary = null;
    return p;
  }

  function checkPerformanceGuard(s, guard) {
    s = s || (Game.State && Game.State.get());
    var run = getActive(s);
    if (!run) return { ok: false, result: err("NO_ACTIVE", "当前没有进行中的剧情") };
    if (run.status !== "running") return { ok: false, result: err("ALREADY_ENDED", "当前剧情已经结束") };
    if (run.error) return { ok: false, result: err("NODE_NOT_FOUND", run.error) };
    if (!isObj(guard) ||
        guard.runId !== run.runId ||
        guard.packId !== run.packId ||
        guard.nodeId !== run.nodeId ||
        Number(guard.visitSeq) !== Number(run.visitSeq)) {
      return { ok: false, result: err("STALE_BATCH", "批次已过期（剧情进度已变化），请重新规划本回合") };
    }
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return { ok: false, result: err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId) };
    if (node.type !== "performance") return { ok: false, result: err("WRONG_NODE_TYPE", "当前节点不是 performance 节点：" + node.id) };
    var perf = ensurePerformance(run, node);
    return { ok: true, run: run, node: node, s: s, perf: perf };
  }

  function performanceResult(perf, extra) {
    var out = {
      ok: true,
      turnCount: perf.turnCount,
      status: perf.status,
      closing: perf.closing,
      closingReason: perf.closingReason,
      spokenIds: perf.spokenIds.slice(),
      lastActionTurn: perf.lastActionTurn,
      pendingInteraction: perf.pendingInteraction ? clone(perf.pendingInteraction) : null
    };
    if (extra && typeof extra === "object") Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  function performanceBatchInfo(result) {
    var batch = (isObj(result) && isObj(result.batch)) ? result.batch : result;
    var messages = (isObj(batch) && Array.isArray(batch.messages)) ? batch.messages : [];
    var plan = isObj(result) && isObj(result.plan) ? result.plan : null;
    var batchId = "";
    if (isObj(result) && typeof result.batchId === "string" && result.batchId) batchId = result.batchId;
    else if (isObj(batch) && typeof batch.batchId === "string" && batch.batchId) batchId = batch.batchId;
    else if (plan && typeof plan.batchId === "string" && plan.batchId) batchId = plan.batchId;
    var segments = [];
    messages.forEach(function (m, mi) {
      if (!isObj(m) || !Array.isArray(m.segments)) return;
      m.segments.forEach(function (seg, si) {
        if (isObj(seg) && (seg.type === "choice" || seg.type === "input")) {
          segments.push({ messageIndex: mi, segmentIndex: si, type: seg.type, interactionId: typeof seg.interactionId === "string" ? seg.interactionId : "" });
        }
      });
    });
    var speakers = [];
    messages.forEach(function (m) {
      if (!isObj(m)) return;
      var sid = canonSpeaker(m.speakerId || m.speaker || "");
      if (sid && speakers.indexOf(sid) < 0) speakers.push(sid);
    });
    var selectedActions = [];
    if (isObj(result) && Array.isArray(result.selectedActions)) selectedActions = result.selectedActions;
    else if (isObj(result) && Array.isArray(result.actions)) selectedActions = result.actions;
    else if (plan && Array.isArray(plan.selectedActions)) selectedActions = plan.selectedActions;
    var hasAction = selectedActions.length > 0 || (isObj(result) && (result.actionSelected === true || result.hasAction === true));
    return {
      batch: batch || {},
      messages: messages,
      turnStatus: isObj(batch) ? batch.turnStatus : undefined,
      batchId: batchId,
      interactionSegments: segments,
      speakers: speakers,
      hasAction: hasAction
    };
  }

  function applyPerformanceTurn(s, guard, result) {
    s = s || (Game.State && Game.State.get());
    if (!s) return err("NO_STATE", "没有可用的存档");
    var run0 = getActive(s);
    var info0 = performanceBatchInfo(result);
    var batchId0 = info0.batchId;
    if (!batchId0 && run0 && isObj(run0.performance) && isObj(run0.performance.pending) && typeof run0.performance.pending.batchId === "string") {
      batchId0 = run0.performance.pending.batchId;
    }
    if (run0 && batchId0 && (run0.lastPerformanceBatchId === batchId0 || (isObj(run0.performance) && run0.performance.lastBatchId === batchId0))) {
      return {
        ok: true,
        duplicate: true,
        code: "DUPLICATE_BATCH",
        message: "该批次已提交，忽略重复调用",
        batchId: batchId0,
        nodeId: run0.nodeId,
        visitSeq: run0.visitSeq,
        status: run0.performance ? run0.performance.status : run0.status,
        turnCount: run0.performance ? run0.performance.turnCount : null,
        transitioned: false
      };
    }
    var chk = checkPerformanceGuard(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = chk.node;
    var perf = chk.perf;
    var info = performanceBatchInfo(result);
    var batchId = info.batchId || batchId0;
    if (!batchId) return err("BATCH_ID_MISSING", "批次缺少 batchId，无法保证幂等提交");
    if (!info.messages.length) return err("INVALID_BATCH", "批次没有可提交的 messages");
    if (info.turnStatus !== "awaiting_player" && info.turnStatus !== "completed") {
      return err("INVALID_TURN_STATUS", "批次 turnStatus 只能是 awaiting_player 或 completed");
    }
    if (perf.pendingInteraction && perf.pendingInteraction.resolved !== true) {
      return err("BUSY_CURRENT_TURN", "当前仍有未完成的玩家交互，需先提交该交互结果");
    }
    var completion = nodeCompletion(node);
    var interSegs = info.interactionSegments;
    if (interSegs.length > 1) {
      return err("MULTIPLE_PENDING_INTERACTIONS", "同一演绎批次最多允许 1 个未完成 choice/input 交互，整批拒绝", {
        interactionCount: interSegs.length
      });
    }
    var interSeg = interSegs.length === 1 ? interSegs[0] : null;
    var interDef = null;
    if (interSeg) {
      var list = Array.isArray(node.interactions) ? node.interactions : [];
      for (var ii = 0; ii < list.length; ii++) {
        if (isObj(list[ii]) && list[ii].id === interSeg.interactionId) { interDef = list[ii]; break; }
      }
      if (!interDef) return err("UNAUTHORIZED_INTERACTION", "交互未在节点 interactions 中授权：" + interSeg.interactionId);
      if (interDef.type !== interSeg.type) return err("UNAUTHORIZED_INTERACTION", "交互类型与节点声明不一致：" + interSeg.interactionId);
    }
    if (info.turnStatus === "completed") {
      if (completion.mode === "player_choice" || completion.mode === "player_input") {
        return err("PREMATURE_COMPLETION", completion.mode + " 节点必须等待玩家提交交互，模型不能声明 completed");
      }
      if (interSeg) return err("PREMATURE_COMPLETION", "本批次包含尚未完成的交互，不能同时声明 completed");
      if (perf.pendingInteraction && perf.pendingInteraction.resolved !== true) {
        return err("PREMATURE_COMPLETION", "仍有未完成的 pendingInteraction，不能声明 completed");
      }
    }
    var newTurnCount = (Number(perf.turnCount) || 0) + 1;
    var newSpoken = uniq((perf.spokenIds || []).concat(info.speakers).map(canonSpeaker));
    var missingSpeakers = completion.requiredSpeakers.filter(function (id) { return newSpoken.indexOf(canonSpeaker(id)) < 0; });

    function applyPerfCore(targetPerf) {
      targetPerf.turnCount = newTurnCount;
      targetPerf.spokenIds = newSpoken;
      targetPerf.lastBatchId = batchId;
      if (info.hasAction) targetPerf.lastActionTurn = newTurnCount;
    }
    function resultFor(targetPerf, extra) {
      var base = { batchId: batchId, nodeId: run.nodeId, visitSeq: run.visitSeq };
      if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
      return performanceResult(targetPerf, base);
    }
    function resolveExit() {
      var nr = resolveNext(s, node, run, null);
      if (!nr.ok) return nr;
      if (!nr.nodeId) return { ok: false, result: err("TRANSITION_NOT_ALLOWED", "节点 " + node.id + " 没有合法脚本出口，无法推进", { nodeId: node.id }) };
      if (!nodeById(run.packSnapshot, nr.nodeId)) {
        return { ok: false, result: err("TRANSITION_NOT_ALLOWED", "下一节点不存在：" + nr.nodeId, { nodeId: nr.nodeId }) };
      }
      return { ok: true, nodeId: nr.nodeId };
    }
    function doAdvance(targetPerf, targetId, extra) {
      var snap = snapshotState(s);
      applyPerfCore(targetPerf);
      targetPerf.status = "completed";
      markCompleted(run, node.id);
      run.updatedAt = now();
      if (extra && extra.debugEvent) run.lastDebugEvent = clone(extra.debugEvent);
      var entered = enterNode(s, run, targetId, { noSave: true });
      if (!entered.ok) {
        restoreState(s, snap);
        return entered;
      }
      var curRun = getActive(s) || run;
      curRun.lastPerformanceBatchId = batchId;
      var outExtra = { transitioned: true, completedNodeId: node.id, nodeId: curRun.nodeId, visitSeq: curRun.visitSeq, status: curRun.performance ? curRun.performance.status : curRun.status, ended: curRun.status === "ended" };
      if (extra) Object.keys(extra).forEach(function (k) { outExtra[k] = extra[k]; });
      outExtra.performance = curRun.performance ? clone(curRun.performance) : null;
      outExtra.turnCount = curRun.performance ? curRun.performance.turnCount : newTurnCount;
      return {
        ok: true,
        batchId: batchId,
        duplicate: false,
        nodeId: curRun.nodeId,
        visitSeq: curRun.visitSeq,
        status: outExtra.status,
        ended: curRun.status === "ended",
        transitioned: true,
        completedNodeId: node.id,
        closing: curRun.performance ? curRun.performance.closing : false,
        closingReason: curRun.performance ? curRun.performance.closingReason : null,
        performance: curRun.performance ? clone(curRun.performance) : null,
        debugEvent: extra && extra.debugEvent ? clone(extra.debugEvent) : null
      };
    }

    /* 1) 模型正常声明 completed */
    if (info.turnStatus === "completed") {
      if (newTurnCount < completion.minTurns) {
        return err("PREMATURE_COMPLETION", "未达到 minTurns（" + newTurnCount + " / " + completion.minTurns + "），不能声明 completed");
      }
      if (missingSpeakers.length) {
        return err("REQUIRED_SPEAKERS_MISSING", "完成条件缺少必说话角色：" + missingSpeakers.join("、"), { missingSpeakers: missingSpeakers });
      }
      var exit = resolveExit();
      if (!exit.ok) return exit.result;
      return doAdvance(perf, exit.nodeId, null);
    }

    /* 2) player_choice / player_input：等待玩家 */
    if (completion.mode === "player_choice" || completion.mode === "player_input") {
      var snapP = snapshotState(s);
      applyPerfCore(perf);
      if (interDef) {
        perf.status = "awaiting_interaction";
        perf.pendingInteraction = { interactionId: interDef.id, batchId: batchId, resolved: false };
      } else {
        perf.status = "awaiting_player";
      }
      if (newTurnCount >= completion.maxTurns) {
        perf.closing = true;
        perf.closingReason = "max_turns_wait_player";
      }
      run.updatedAt = now();
      run.lastPerformanceBatchId = batchId;
      if (!perf) restoreState(s, snapP);
      return resultFor(perf, { duplicate: false, transitioned: false });
    }

    /* 3) model_signal + awaiting_player：若带交互则进入等待交互 */
    var newPending = perf.pendingInteraction;
    if (interDef) newPending = { interactionId: interDef.id, batchId: batchId, resolved: false };
    var willStatus = interDef ? "awaiting_interaction" : "awaiting_player";

    /* 3a) maxTurns 收束：未完成交互/等待玩家先保持等待，不绕过 */
    if (newTurnCount >= completion.maxTurns) {
      if (willStatus === "awaiting_interaction") {
        var snapI = snapshotState(s);
        applyPerfCore(perf);
        perf.status = "awaiting_interaction";
        perf.pendingInteraction = newPending;
        perf.closing = true;
        perf.closingReason = "max_turns_wait_player";
        run.updatedAt = now();
        run.lastPerformanceBatchId = batchId;
        if (!perf) restoreState(s, snapI);
        return resultFor(perf, { duplicate: false, transitioned: false });
      }
      if (completion.critical || completion.onMaxTurns === "wait") {
        var snapW = snapshotState(s);
        applyPerfCore(perf);
        perf.status = "awaiting_player";
        perf.pendingInteraction = newPending;
        perf.closing = true;
        perf.closingReason = "max_turns";
        run.updatedAt = now();
        run.lastPerformanceBatchId = batchId;
        if (!perf) restoreState(s, snapW);
        return resultFor(perf, { duplicate: false, transitioned: false });
      }
      // onMaxTurns === "advance" && !critical：仅在全条件满足且有合法脚本出口时推进一次
      var canAdvance = newTurnCount >= completion.minTurns && missingSpeakers.length === 0 && !perf.pendingInteraction && !interDef;
      if (!canAdvance) {
        var snapW2 = snapshotState(s);
        applyPerfCore(perf);
        perf.status = "awaiting_player";
        perf.pendingInteraction = newPending;
        perf.closing = true;
        perf.closingReason = "max_turns";
        run.updatedAt = now();
        run.lastPerformanceBatchId = batchId;
        if (!perf) restoreState(s, snapW2);
        return resultFor(perf, { duplicate: false, transitioned: false });
      }
      var exitM = resolveExit();
      if (!exitM.ok) return exitM.result;
      var dbg = { code: "MAX_TURNS_SCRIPT_ADVANCE", at: now(), nodeId: node.id, visitSeq: run.visitSeq, turnCount: newTurnCount };
      return doAdvance(perf, exitM.nodeId, { debugEvent: dbg });
    }

    /* 3b) 未到 maxTurns：普通 awaiting 状态 */
    var snapN = snapshotState(s);
    applyPerfCore(perf);
    perf.status = willStatus;
    perf.pendingInteraction = newPending;
    run.updatedAt = now();
    run.lastPerformanceBatchId = batchId;
    if (!perf) restoreState(s, snapN);
    return resultFor(perf, { duplicate: false, transitioned: false });
  }

  function getPerformanceSpec(s) {
    s = s || (Game.State && Game.State.get());
    var run = getActive(s);
    if (!run) return err("NO_ACTIVE", "当前没有进行中的剧情");
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId);
    if (node.type !== "performance") return err("WRONG_NODE_TYPE", "当前节点不是 performance 节点：" + node.id);
    var perf = ensurePerformance(run, node);
    return {
      ok: true,
      runId: run.runId,
      packId: run.packId,
      nodeId: node.id,
      visitSeq: run.visitSeq,
      guard: makeGuard(run),
      node: clone(node),
      performance: clone(perf),
      completion: nodeCompletion(node),
      interactions: clone(Array.isArray(node.interactions) ? node.interactions : []),
      actionPolicy: isObj(node.actionPolicy) ? clone(node.actionPolicy) : { allow: false, preferredActionRate: 0.2, maxActionsPerTurn: 1 },
      auxiliary: isObj(node.auxiliary) ? clone(node.auxiliary) : { allow: false, maxPerNode: 0, maxPerTurn: 0 },
      maxMessages: node.maxMessages !== undefined ? node.maxMessages : 8,
      maxTextChars: node.maxTextChars !== undefined ? node.maxTextChars : 1200
    };
  }

  function submitPerformanceInteraction(s, payload, guard) {
    s = s || (Game.State && Game.State.get());
    if (!s) return err("NO_STATE", "没有可用的存档");
    var chk = checkPerformanceGuard(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = chk.node;
    var perf = chk.perf;
    var pending = perf.pendingInteraction;
    if (!isObj(pending)) return err("STALE_BATCH", "当前没有待处理的交互，交互卡片已过期");
    if (payload && typeof payload === "object") {
      if (payload.interactionId !== undefined && payload.interactionId !== pending.interactionId) {
        return err("STALE_BATCH", "交互卡片已过期（当前等待的是 " + pending.interactionId + "）");
      }
      if (payload.batchId !== undefined && payload.batchId !== pending.batchId) {
        return err("STALE_BATCH", "交互卡片已过期（批次不匹配）");
      }
    }
    if (pending.resolved === true) return err("ALREADY_RESOLVED", "这个交互已经提交过了");
    var list = Array.isArray(node.interactions) ? node.interactions : [];
    var interDef = null;
    for (var i = 0; i < list.length; i++) {
      if (isObj(list[i]) && list[i].id === pending.interactionId) { interDef = list[i]; break; }
    }
    if (!interDef) return err("STALE_BATCH", "找不到待处理交互的定义：" + pending.interactionId);
    payload = isObj(payload) ? payload : {};
    var stateSnap = snapshotState(s);
    var snapRef = stateSnap;
    var written = [];
    var resultPayload = null;

    if (interDef.type === "choice") {
      var opt = null;
      var opts = Array.isArray(interDef.options) ? interDef.options : [];
      for (var oi = 0; oi < opts.length; oi++) {
        if (opts[oi] && opts[oi].id === String(payload.optionId)) { opt = opts[oi]; break; }
      }
      if (!opt) return err("OPTION_NOT_FOUND", "没有这个选项：" + payload.optionId);
      if (opt.when !== undefined) {
        var owr = evalStoryCondition(opt.when, s, run.variables || {});
        if (!owr.ok) {
          var omsg = (owr.error && owr.error.message) || "选项条件求值失败";
          return err("CONDITION_ERROR", "交互选项「" + (opt.title || opt.id) + "」条件求值失败：" + omsg, { errors: [omsg] });
        }
        if (!owr.value) return err("OPTION_UNAVAILABLE", "这个选项当前不可选：" + (opt.title || opt.id));
      }
      // 目标解析：选项 nextNodeId -> 交互 nextNodeId -> 当前节点默认分支/nextNodeId
      var targetId = "";
      if (typeof opt.nextNodeId === "string" && opt.nextNodeId) targetId = opt.nextNodeId;
      else if (typeof interDef.nextNodeId === "string" && interDef.nextNodeId) targetId = interDef.nextNodeId;
      else {
        var nrOpt = resolveNext(s, node, run, null);
        if (!nrOpt.ok) return nrOpt.result;
        targetId = nrOpt.nodeId || "";
      }
      if (targetId && !nodeById(run.packSnapshot, targetId)) {
        return err("TRANSITION_NOT_ALLOWED", "交互跳转节点不存在：" + targetId, { nodeId: targetId });
      }
      if (Array.isArray(opt.effects) && opt.effects.length) {
        var erOpt = applyStoryEffects(s, run, opt.effects, {
          nodeId: node.id, choiceId: opt.id, reason: "剧情交互：" + (opt.title || opt.id)
        });
        if (!erOpt.ok) {
          restoreState(s, snapRef);
          return err(erOpt.code || "STATE_EFFECT_FAILED", erOpt.message, {
            nodeId: node.id, choiceId: opt.id, errors: erOpt.errors || [erOpt.message], effectError: erOpt.effectError || null
          });
        }
      }
      if (opt.setVariables) applySetVariables(run, opt.setVariables);
      run.choices[interDef.id] = opt.id;
      resultPayload = { optionId: opt.id };
      written.push("choices." + interDef.id);
      var choiceTarget = targetId || "";
      if (choiceTarget) {
        pending.resolved = true;
        markCompleted(run, node.id);
        run.updatedAt = now();
        var enteredOpt = enterNode(s, run, choiceTarget, { noSave: true });
        if (!enteredOpt.ok) {
          restoreState(s, snapRef);
          return err(enteredOpt.code === "NODE_NOT_FOUND" ? "TRANSITION_NOT_ALLOWED" : (enteredOpt.code || "TRANSITION_NOT_ALLOWED"), enteredOpt.message, { errors: enteredOpt.errors || [enteredOpt.message] });
        }
      } else {
        pending.resolved = true;
        perf.status = "awaiting_player";
        run.updatedAt = now();
      }
    } else if (interDef.type === "input") {
      var ifields = Array.isArray(interDef.fields) ? interDef.fields : (isObj(interDef.field) ? [interDef.field] : []);
      var prep = prepareInputSubmission(run, ifields, payload.values !== undefined ? payload.values : payload.input);
      if (!prep.ok) return prep.result;
      var prw = applyInputPlayerWrites(s, run, prep.writes, "剧情交互：" + (interDef.prompt || interDef.id), node.id);
      if (!prw.ok) {
        restoreState(s, snapRef);
        return prw;
      }
      var targetIn = "";
      if (typeof interDef.nextNodeId === "string" && interDef.nextNodeId) targetIn = interDef.nextNodeId;
      else {
        var nrIn = resolveNext(s, node, run, null);
        if (!nrIn.ok) { restoreState(s, snapRef); return nrIn.result; }
        targetIn = nrIn.nodeId || "";
      }
      if (targetIn && !nodeById(run.packSnapshot, targetIn)) {
        restoreState(s, snapRef);
        return err("TRANSITION_NOT_ALLOWED", "交互跳转节点不存在：" + targetIn, { nodeId: targetIn });
      }
      for (var wi = 0; wi < prep.writes.length; wi++) {
        var wit = prep.writes[wi];
        if (wit.target.scope === "player") written.push("player." + wit.target.key);
        else { run.variables[wit.target.key] = wit.value; written.push("variables." + wit.target.key); }
      }
      run.inputs[interDef.id] = prep.values;
      resultPayload = { values: clone(prep.values) };
      written.push("inputs." + interDef.id);
      if (targetIn) {
        pending.resolved = true;
        markCompleted(run, node.id);
        run.updatedAt = now();
        var enteredIn = enterNode(s, run, targetIn, { noSave: true });
        if (!enteredIn.ok) {
          restoreState(s, snapRef);
          return err(enteredIn.code === "NODE_NOT_FOUND" ? "TRANSITION_NOT_ALLOWED" : (enteredIn.code || "TRANSITION_NOT_ALLOWED"), enteredIn.message, { errors: enteredIn.errors || [enteredIn.message] });
        }
      } else {
        pending.resolved = true;
        perf.status = "awaiting_player";
        run.updatedAt = now();
      }
    } else {
      return err("STALE_BATCH", "未知交互类型：" + interDef.type);
    }

    if (!guard || !isObj(guard)) { restoreState(s, snapRef); return err("STALE_BATCH", "交互提交缺少有效 guard"); }
    var curRun = getActive(s) || run;
    if (Game.State && Game.State.save) Game.State.save();
    var transitioned = curRun.nodeId !== node.id || Number(curRun.visitSeq) !== Number(guard.visitSeq);
    var curPerf = curRun.performance || null;
    return {
      ok: true,
      batchId: pending.batchId,
      interactionId: interDef.id,
      resolved: true,
      transitioned: transitioned,
      nodeId: curRun.nodeId,
      visitSeq: curRun.visitSeq,
      status: curPerf ? curPerf.status : curRun.status,
      ended: curRun.status === "ended",
      pendingInteraction: curPerf && curPerf.pendingInteraction ? clone(curPerf.pendingInteraction) : null,
      written: written,
      payload: resultPayload,
      card: getCard(s).card || null
    };
  }

  /* 产出当前节点的结构化卡片描述。卡片系统只消费这个结构，不需要了解剧情规则。 */
  function getCard(s) {
    s = s || (Game.State && Game.State.get());
    var run = getActive(s);
    if (!run) return { ok: false, code: "NO_ACTIVE", message: "当前没有进行中的剧情", card: null };
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return { ok: false, code: "NODE_NOT_FOUND", message: run.error || ("找不到剧情节点：" + run.nodeId), card: null };

    var cardType;
    if (node.type === "media") cardType = node.mediaType;
    else cardType = node.type;
    var presentation = (Game.Presentation && Game.Presentation.storyCardPresentation)
      ? Game.Presentation.storyCardPresentation(node, run.packSnapshot, { place: s && s.place })
      : { variant: cardType === "media" ? "story-" + node.mediaType : "story-" + node.type, themeId: "default", backgroundId: "scene" };

    var content;
    if (node.type === "performance") {
      content = {
        nodeId: node.id,
        visitSeq: run.visitSeq,
        status: run.status,
        performance: clone(isObj(run.performance) ? run.performance : freshPerformance(run, node)),
        direction: clone(isObj(node.direction) ? node.direction : {})
      };
    } else if (node.type === "text") {
      content = {
        title: node.title || "",
        body: node.body || "",
        textType: node.textType || "narration",
        speakerId: node.speakerId || "",
        order: node.order == null ? null : node.order,
        confirmLabel: node.confirmLabel || "继续"
      };
    } else if (node.type === "input") {
      content = {
        title: node.title || "请填写",
        description: node.description || "",
        submitLabel: node.submitLabel || "确认",
        fields: (node.fields || []).map(function (f) {
          return {
            id: f.id,
            label: f.label,
            placeholder: f.placeholder || "",
            defaultValue: f.defaultValue || "",
            required: f.required !== false,
            maxLength: f.maxLength,
            minLength: f.minLength || 0
          };
        })
      };
    } else if (node.type === "choice") {
      var visible = [];
      (node.options || []).forEach(function (o) {
        if (o.when !== undefined) {
          var ores = evalStoryCondition(o.when, s, run.variables || {});
          if (!ores.ok || !ores.value) return;
        }
        visible.push({ id: o.id, title: o.title, description: o.description || "" });
      });
      content = {
        title: node.title || "请选择",
        description: node.description || "",
        options: visible,
        emptyMessage: visible.length ? "" : "当前没有满足条件的选项"
      };
    } else if (node.type === "media") {
      content = {
        mediaType: node.mediaType,
        assetId: node.assetId,
        title: node.title || "",
        body: node.body || "",
        alt: node.alt || "",
        display: node.display || "contain",
        maxWidth: node.maxWidth == null ? null : node.maxWidth,
        maxHeight: node.maxHeight == null ? null : node.maxHeight,
        autoplay: node.autoplay === true,
        muted: node.muted === true,
        loop: node.loop === true,
        confirmLabel: node.confirmLabel || "继续"
      };
    } else {
      content = {
        title: node.title || "剧情结束",
        body: node.body || "",
        confirmLabel: node.confirmLabel || "返回聊天"
      };
    }

    var totalNodes = (run.packSnapshot.nodes || []).length;
    return {
      ok: true,
      card: {
        id: node.id,
        nodeId: node.id,
        nodeType: node.type,
        cardType: cardType,
        runId: run.runId,
        visitSeq: run.visitSeq,
        guard: makeGuard(run),
        packId: run.packId,
        packName: run.packName,
        packVersion: run.packVersion,
        status: run.status,
        ended: run.status === "ended",
        content: content,
        presentation: presentation,
        progress: { completed: (run.completedNodes || []).length, total: totalNodes }
      }
    };
  }

  /* 供模型上下文使用的明确接口：默认只给统一玩家资料里的姓名；
   * 剧情内部变量默认不暴露，未来需要时必须显式传 { allowStory:true, exposeVariables:[...] }。 */
  function modelContext(s, opts) {
    s = s || (Game.State && Game.State.get());
    opts = opts || {};
    var name = (s && s.playerStats && typeof s.playerStats.name === "string") ? s.playerStats.name.trim() : "";
    var out = { player: { name: name } };
    if (opts.allowStory === true) {
      var run = getActive(s);
      if (run) {
        var story = { packId: run.packId, packName: run.packName, status: run.status };
        if (Array.isArray(opts.exposeVariables) && opts.exposeVariables.length) {
          story.variables = {};
          opts.exposeVariables.forEach(function (k) {
            if (typeof k === "string" && hasVar(run.variables, k)) story.variables[k] = run.variables[k];
          });
        }
        out.story = story;
      } else {
        out.story = null;
      }
    }
    return out;
  }

  function progress(s) {
    s = s || (Game.State && Game.State.get());
    var run = getActive(s);
    if (!run) return { active: null, historyCount: (s && s.story && s.story.history) ? s.story.history.length : 0 };
    var sum = summaryOfRun(run);
    return { active: sum, historyCount: (s.story.history || []).length };
  }

  return {
    STORY_SCHEMA_VERSION: STORY_SCHEMA_VERSION,
    STORY_STATE_VERSION: STORY_STATE_VERSION,
    MAX_PACK_BYTES: MAX_PACK_BYTES,
    MAX_NODES: MAX_NODES,
    NODE_TYPES: NODE_TYPES.slice(),
    TEXT_TYPES: TEXT_TYPES.slice(),
    MEDIA_TYPES: MEDIA_TYPES.slice(),
    PERFORMANCE_MODES: PERFORMANCE_MODES.slice(),
    PERFORMANCE_STATUSES: PERFORMANCE_STATUSES.slice(),
    validatePack: validatePack,
    load: load,
    ensureLoaded: ensureLoaded,
    reload: reload,
    loadInfo: loadInfo,
    previewImport: previewImport,
    importPack: importPack,
    canonicalizePack: buildCanonical,
    setEnabled: setEnabled,
    removePack: removePack,
    listPacks: listPacks,
    getPack: getPack,
    exportPack: exportPack,
    referencingPacks: referencingPacks,
    allReferencedAssets: allReferencedAssets,
    emptyState: emptyState,
    normalizeState: normalizeState,
    normalizePerformanceState: normalizePerformanceState,
    normalizeSuspension: normalizeSuspension,
    normalizeStoryLogFields: normalizeStoryLogFields,
    getActive: getActive,
    isActive: isActive,
    start: start,
    continueNode: continueNode,
    submitInput: submitInput,
    selectOption: selectOption,
    getCard: getCard,
    applyPerformanceTurn: applyPerformanceTurn,
    submitPerformanceInteraction: submitPerformanceInteraction,
    getPerformanceSpec: getPerformanceSpec,
    evalCondition: evalCondition,
    modelContext: modelContext,
    progress: progress
  };
})();
