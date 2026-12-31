/* 渲染管线 —— 原始消息文本 → 规则处理 → 安全过滤 → HTML
 *
 * 默认没有任何规则：只做 HTML 转义 + 换行 <br>，与旧界面等价。
 * 以后接入「正则 + 高级渲染」只需调用 Game.Render.registerRule(...)。
 * 消息记录保留原始文本 raw，规则变化后可直接重渲染历史消息。
 */
window.Game = window.Game || {};

Game.Render = (function () {
  "use strict";

  var rules = [];
  var actions = {};

  function esc(str) {
    return String(str == null ? "" : str).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function escAttr(str) {
    return esc(str).replace(/'/g, "&#39;");
  }

  var ALLOWED_TAGS = {
    span: 1, div: 1, p: 1, br: 1, strong: 1, em: 1, b: 1, i: 1, u: 1, s: 1, mark: 1,
    small: 1, code: 1, pre: 1, blockquote: 1, ul: 1, ol: 1, li: 1, hr: 1,
    section: 1, article: 1, details: 1, summary: 1, button: 1, a: 1,
    h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1
  };
  var VOID_TAGS = { br: 1, hr: 1 };
  var ALLOWED_ATTRS = {
    "class": 1, "title": 1, "data-rule-id": 1, "data-seg-type": 1, "data-action": 1,
    "data-value": 1, "data-arg": 1, "aria-label": 1, "role": 1, "type": 1, "disabled": 1
  };
  var SAFE_HREF = /^(?:https?:\/\/|mailto:|#)/i;

  function sanitizeAttrs(tag, attrText) {
    var out = "";
    var re = /([^\s=<>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    var m;
    while ((m = re.exec(attrText || ""))) {
      var name = m[1].toLowerCase();
      var val = m[2] != null ? m[2] : (m[3] != null ? m[3] : (m[4] != null ? m[4] : ""));
      if (name.indexOf("on") === 0) continue;
      if (name === "href" && tag === "a") {
        var href = val.trim();
        if (!SAFE_HREF.test(href)) continue;
        out += ' href="' + escAttr(href) + '"';
        continue;
      }
      if (!ALLOWED_ATTRS[name]) continue;
      if (name === "disabled") { out += " disabled"; continue; }
      out += " " + name + '="' + escAttr(val) + '"';
    }
    return out;
  }

  /* 白名单过滤安全 HTML：脚本/样式整块去掉；不允许的标签只留文字；事件属性和 javascript: 链接去掉 */
  function sanitizeHtml(html) {
    var s = String(html == null ? "" : html);
    s = s.replace(/<!--[\s\S]*?-->/g, "");
    s = s.replace(/<\s*(script|style|iframe|object|embed|svg|math|template|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
    s = s.replace(/<\s*(script|style|iframe|object|embed|svg|math|template|noscript|link|meta|base|img|input)\b[^>]*\/?>/gi, "");
    s = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g, function (whole, rawTag, attrText) {
      var tag = String(rawTag).toLowerCase();
      if (!ALLOWED_TAGS[tag]) return "";
      if (whole.charAt(1) === "/") return "</" + tag + ">";
      if (VOID_TAGS[tag]) return "<" + tag + ">";
      if (attrText && /\/\s*$/.test(attrText)) attrText = attrText.replace(/\/\s*$/, "");
      return "<" + tag + sanitizeAttrs(tag, attrText) + ">";
    });
    return s;
  }

  function plainHtml(text) {
    return esc(String(text == null ? "" : text).replace(/\r\n?/g, "\n")).replace(/\n/g, "<br>");
  }

  function sortRules() {
    rules.sort(function (a, b) { return (b.priority || 0) - (a.priority || 0); });
  }

  function isRegExp(v) {
    return Object.prototype.toString.call(v) === "[object RegExp]";
  }

  function registerRule(rule) {
    if (!rule || !rule.id) return false;
    if (!isRegExp(rule.pattern) && typeof rule.pattern !== "function") return false;
    if (typeof rule.render !== "function") return false;
    var id = String(rule.id);
    for (var i = 0; i < rules.length; i++) {
      if (rules[i].id === id) { rules.splice(i, 1); break; }
    }
    rules.push({
      id: id,
      pattern: rule.pattern,
      render: rule.render,
      priority: Number(rule.priority) || 0
    });
    sortRules();
    return true;
  }

  function unregisterRule(id) {
    var before = rules.length;
    rules = rules.filter(function (r) { return r.id !== String(id); });
    return rules.length !== before;
  }

  function clearRules() {
    rules = [];
  }

  function registerAction(id, handler) {
    if (!id || typeof handler !== "function") return false;
    actions[String(id)] = handler;
    return true;
  }

  function unregisterAction(id) {
    delete actions[String(id)];
    return true;
  }

  function triggerAction(id, value, ev) {
    var fn = actions[String(id)];
    if (typeof fn !== "function") return false;
    try { fn(value, ev); } catch (e) { console.warn("渲染动作执行失败：", id, e); }
    return true;
  }

  function matchRule(rule, text) {
    var pat = rule.pattern;
    if (typeof pat === "function") {
      try { return pat(text) ? true : null; } catch (e) { return null; }
    }
    pat.lastIndex = 0;
    return pat.test(text) ? true : null;
  }

  function normalizeSegment(seg, parent, ruleId) {
    if (seg == null) return null;
    if (typeof seg === "string") return { type: "html", html: seg, ruleId: ruleId, visibility: parent.visibility || "public" };
    if (typeof seg !== "object") return null;
    var out = {
      type: seg.type === "html" ? "html" : "text",
      ruleId: ruleId || seg.ruleId || null,
      visibility: seg.visibility || parent.visibility || "public"
    };
    if (out.type === "html") out.html = String(seg.html == null ? "" : seg.html);
    else out.text = String(seg.text == null ? "" : seg.text);
    if (seg.className) out.className = String(seg.className);
    return out;
  }

  function applyRule(rule, seg, ctx) {
    if (seg.type !== "text" && seg.type !== "html") return seg;
    var input = seg.type === "html" ? seg.html : seg.text;
    if (matchRule(rule, input) == null) return seg;
    var result;
    try { result = rule.render(input, ctx || {}, seg); }
    catch (e) { console.warn("渲染规则出错，已退回原文：", rule.id, e); return seg; }
    if (result == null) return seg;
    if (Array.isArray(result)) {
      var out = [];
      result.forEach(function (x) {
        var n = normalizeSegment(x, seg, rule.id);
        if (n) out.push(n);
      });
      return out;
    }
    var one = normalizeSegment(result, seg, rule.id);
    return one || seg;
  }

  // 解析成安全分段；默认一个 public 文本段
  function parse(raw, ctx) {
    var text = String(raw == null ? "" : raw).replace(/\r\n?/g, "\n");
    var segs = [{ type: "text", text: text, ruleId: null, visibility: "public" }];
    rules.forEach(function (rule) {
      var next = [];
      segs.forEach(function (seg) {
        var got = applyRule(rule, seg, ctx);
        if (Array.isArray(got)) next = next.concat(got);
        else if (got) next.push(got);
      });
      segs = next;
    });
    return segs;
  }

  function renderSegment(seg) {
    if (seg.type === "html") {
      var html = sanitizeHtml(seg.html);
      if (seg.ruleId) {
        return '<span class="rseg" data-rule-id="' + escAttr(seg.ruleId) + '" data-seg-type="html"' +
          (seg.className ? ' class="' + escAttr(seg.className) + '"' : "") + '>' + html + '</span>';
      }
      return html;
    }
    return plainHtml(seg.text);
  }

  function render(raw, ctx) {
    try {
      return parse(raw, ctx).map(renderSegment).join("");
    } catch (e) {
      console.warn("渲染失败，已退回纯文本：", e);
      return plainHtml(raw);
    }
  }

  function activeRules() {
    return rules.map(function (r) { return { id: r.id, priority: r.priority, pattern: r.pattern }; });
  }

  return {
    escapeHtml: esc,
    plainHtml: plainHtml,
    sanitizeHtml: sanitizeHtml,
    registerRule: registerRule,
    unregisterRule: unregisterRule,
    clearRules: clearRules,
    activeRules: activeRules,
    registerAction: registerAction,
    unregisterAction: unregisterAction,
    triggerAction: triggerAction,
    parse: parse,
    render: render
  };
})();
