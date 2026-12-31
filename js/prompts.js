/* 提示词注入槽位解析
 *
 * 统一从 data/prompts.js 的 promptSlots 读定义，允许代码注册动态提供函数。
 * 空内容 / enabled:false 的槽位会被跳过，因此默认不产生任何提示词变化。
 */
window.Game = window.Game || {};

Game.Prompts = (function () {
  "use strict";

  var providers = {};

  function defs() {
    return (window.GameData && GameData.promptSlots) || [];
  }

  function register(id, fn) {
    if (!id || typeof fn !== "function") return false;
    providers[id] = fn;
    return true;
  }

  function unregister(id) {
    delete providers[id];
    return true;
  }

  function scopeOk(def, mode) {
    var scope = def.scope || "all";
    return scope === "all" || scope === mode;
  }

  function resolveText(def, s, char, mode) {
    var fn = providers[def.id];
    var raw;
    if (typeof fn === "function") {
      try { raw = fn(s, char, mode); } catch (e) { console.warn("提示词槽位 " + def.id + " 出错：", e); raw = ""; }
    } else if (def.enabled && def.content) {
      raw = def.content;
    } else {
      raw = "";
    }
    if (Array.isArray(raw)) raw = raw.filter(Boolean).join("\n");
    return String(raw == null ? "" : raw).trim();
  }

  // 返回 { system: [], beforeMemory: [], beforeFinal: [] }，每项是 { id, title, text }
  function collect(s, char, mode) {
    var out = { system: [], beforeMemory: [], beforeFinal: [] };
    defs().forEach(function (def) {
      if (!def || !def.id) return;
      if (!scopeOk(def, mode)) return;
      var text = resolveText(def, s, char, mode);
      if (!text) return;
      var pos = def.position || "beforeMemory";
      if (!out[pos]) pos = "beforeMemory";
      out[pos].push({ id: def.id, title: def.title || def.id, text: text });
    });
    return out;
  }

  function slots() {
    return defs().map(function (d) {
      return { id: d.id, title: d.title, scope: d.scope || "all", position: d.position || "beforeMemory", enabled: !!d.enabled, hasProvider: typeof providers[d.id] === "function" };
    });
  }

  return {
    register: register,
    unregister: unregister,
    collect: collect,
    slots: slots
  };
})();
