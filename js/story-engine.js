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
  var NODE_TYPES = ["text", "input", "choice", "media", "end"];
  var TEXT_TYPES = ["narration", "background", "dialogue", "environment", "hint"];
  var MEDIA_TYPES = ["image", "gif", "video"];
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
      if (NODE_TYPES.indexOf(n.type) < 0) { errors.push(p + " 的 type 不受支持：" + n.type + "（可用：text / input / choice / media / end）"); return; }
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
            var fp = p + ".fields[" + fi + "]";
            if (!isObj(f)) { errors.push(fp + " 必须是对象"); return; }
            var fid = typeof f.id === "string" ? f.id.trim() : "";
            if (!fid) errors.push(fp + " 缺少 id");
            else if (!NODE_ID_RE.test(fid)) errors.push(fp + ".id 不合法：" + fid);
            else if (fieldIds[fid]) errors.push(p + " 输入框 id 重复：" + fid);
            else fieldIds[fid] = true;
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
              var def = (Game.State && Game.State.playerDef) ? Game.State.playerDef(parsed.key) : null;
              if (!def) errors.push(fp + ".writeTo 指向不存在的玩家资料字段：" + wt);
              else if ((def.type || "number") !== "text") errors.push(fp + ".writeTo 只能写入文本型玩家资料字段：" + wt);
            }
            if (!isObj(f) === false && Object.keys(f).some(function (k) { return ["id", "label", "placeholder", "defaultValue", "required", "maxLength", "minLength", "trim", "writeTo"].indexOf(k) < 0; })) {
              warnings.push(fp + " 含有未使用的字段，会被忽略");
            }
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
            if (!isObj(o)) { errors.push(op + " 必须是对象"); return; }
            var oid = typeof o.id === "string" ? o.id.trim() : "";
            if (!oid) errors.push(op + " 缺少 id");
            else if (!NODE_ID_RE.test(oid)) errors.push(op + ".id 不合法：" + oid);
            else if (optIds[oid]) errors.push(p + " 选项 id 重复：" + oid);
            else optIds[oid] = true;
            if (typeof o.title !== "string" || !o.title.trim()) errors.push(op + " 缺少选项标题 title");
            else if (o.title.length > 80) errors.push(op + ".title 太长（最多 80 字）");
            if (o.description !== undefined && (typeof o.description !== "string" || o.description.length > 300)) errors.push(op + ".description 必须是不超过 300 字的字符串");
            validateSetVariables(o.setVariables, op + ".setVariables", errors);
            if (o.when !== undefined) validateCondition(o.when, op + ".when", errors, 0);
            else unconditional++;
            validateEffectList(o.effects, op + ".effects", errors);
            var target = o.nextNodeId !== undefined && o.nextNodeId !== null && o.nextNodeId !== "" ? o.nextNodeId : n.nextNodeId;
            if (!o.nextNodeId && !n.nextNodeId) errors.push(op + " 缺少 nextNodeId（选项自己或节点上必须指定跳转目标）");
            else if (o.nextNodeId && (typeof o.nextNodeId !== "string" || !nodeIdSet[o.nextNodeId])) errors.push(op + ".nextNodeId 指向不存在的节点：" + o.nextNodeId);
            if (o.branches !== undefined) errors.push(op + " 第一版选项不支持 branches，请把条件写进 when 或改用节点 branches");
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

  function normalizeState(p) {
    if (!isObj(p.story)) p.story = emptyState();
    var st = p.story;
    st.version = STORY_STATE_VERSION;
    if (!Array.isArray(st.history)) st.history = [];
    st.history = st.history.filter(isObj).slice(-MAX_HISTORY);
    if (!isObj(st.active)) { st.active = null; return p.story; }
    var r = st.active;
    if (!isObj(r.packSnapshot) || !Array.isArray(r.packSnapshot.nodes) || !r.packId) {
      st.active = null;
      return p.story;
    }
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
    // 节点级世界状态效果：只在本次 run 首次进入该节点时执行；失败时不改 run / 不写变量
    var firstEnter = !Array.isArray(run.enteredNodes) || run.enteredNodes.indexOf(node.id) < 0;
    if (firstEnter && Array.isArray(node.effects) && node.effects.length) {
      var er = applyStoryEffects(s, run, node.effects, {
        nodeId: node.id,
        reason: "进入剧情节点：" + (node.title || node.id)
      });
      if (!er.ok) {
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
    applyEnterVariables(run, node);
    if (node.type === "end") {
      if (run.completedNodes.indexOf(node.id) < 0) run.completedNodes.push(node.id);
      run.status = "ended";
      run.endedAt = now();
    } else {
      run.status = "running";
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
    var st = s.story;
    var cur = st.active;
    if (cur && cur.status === "running" && !opts.force) {
      return err("ACTIVE_EXISTS", "当前有未完成的剧情《" + cur.packName + "》，请先继续它，或确认覆盖后再开始新剧情");
    }
    if (cur) archiveActive(st, cur, cur.status === "ended" ? "ended" : "abandoned");
    var snap = clone(rec.pack);
    var run = {
      runId: genRunId(),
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
      st.active = cur || null;
      return entered;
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
    return { runId: run.runId, nodeId: run.nodeId, visitSeq: run.visitSeq };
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

  function submitInput(s, values, guard) {
    var chk = checkRunning(s, guard);
    if (!chk.ok) return chk.result;
    var run = chk.run;
    var node = nodeById(run.packSnapshot, run.nodeId);
    if (!node) return err("NODE_NOT_FOUND", "找不到剧情节点：" + run.nodeId);
    if (node.type !== "input") return err("WRONG_NODE_TYPE", "当前节点不是输入卡片");
    var valRes = validateInputValues(node, values);
    if (!valRes.ok) return { ok: false, code: "VALIDATION_FAILED", message: valRes.errors[0], errors: valRes.errors };

    // 先预检所有写操作，避免写了一半失败
    var writes = [];
    for (var i = 0; i < node.fields.length; i++) {
      var f = node.fields[i];
      var parsed = parseWriteTo(f.writeTo);
      if (!parsed) return err("BAD_WRITE_TARGET", "输入框写入目标不合法：" + f.writeTo);
      if (parsed.scope === "player") {
        var def = Game.State.playerDef(parsed.key);
        if (!def || (def.type || "number") !== "text") return err("BAD_WRITE_TARGET", "玩家资料字段不存在或不是文本类型：" + f.writeTo);
      } else if (!VAR_KEY_RE.test(parsed.key)) {
        return err("BAD_WRITE_TARGET", "剧情变量名不合法：" + f.writeTo);
      }
      writes.push({ field: f, target: parsed, value: valRes.values[f.id] });
    }

    // 玩家资料写入统一作为一次 WorldState 事务（来源 story，失败不改 run / 不写变量）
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
    if (playerEffects.length) {
      if (window.Game && Game.WorldState && Game.WorldState.applyEffects) {
        var wr = applyStoryEffects(chk.s, run, playerEffects, {
          nodeId: node.id,
          reason: "剧情输入：" + run.packName
        });
        if (!wr.ok) return err("PLAYER_WRITE_FAILED", wr.message, { errors: wr.errors || [wr.message] });
      } else {
        for (var pw = 0; pw < writes.length; pw++) {
          var pit = writes[pw];
          if (pit.target.scope !== "player") continue;
          var pr = Game.State.setPlayerStat(pit.target.key, pit.value, "剧情输入：" + run.packName);
          if (!pr || !pr.ok) return err("PLAYER_WRITE_FAILED", (pr && pr.reason) || ("写入玩家资料失败：" + pit.target.key));
        }
      }
    }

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
    run.inputs[node.id] = valRes.values;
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
    if (node.type === "text") {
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
    getActive: getActive,
    isActive: isActive,
    start: start,
    continueNode: continueNode,
    submitInput: submitInput,
    selectOption: selectOption,
    getCard: getCard,
    evalCondition: evalCondition,
    modelContext: modelContext,
    progress: progress
  };
})();
