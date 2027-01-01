/* 旁白身份 —— narrator.system 的 ID、别名、规则与风格白名单
 *
 * 只定义数据与纯函数：不写 state、不渲染 DOM、不进入角色注册表。
 * 名字/头像/气泡样式分别由 State.charName、Presentation、MessageView 消费。
 */
window.Game = window.Game || {};

Game.Narrator = (function () {
  "use strict";

  var ID = "narrator.system";
  var ALIASES = [ID, "narrator"];
  var STYLE_KEYS = ["profileId", "tone", "focus"];

  var defaultStyle = {
    profileId: "default",
    tone: "克制、具象、留白",
    focus: ["环境", "天气", "光线", "声音", "氛围", "人物可观察动作", "表情", "叙事节奏"],
    maxTextPerMessage: 500
  };

  var can = [
    "描写环境与场景氛围",
    "描写人物可观察到的动作、姿态、表情与反应",
    "控制节奏、悬念、铺垫与转场",
    "在允许范围内参与场景演绎并与 NPC 交替发言"
  ];

  var mustNot = [
    "代替玩家行动或替玩家做决定",
    "凭空创造不符合设定的关键事实",
    "擅自决定 NPC 尚未确定的重大行为和秘密",
    "直接修改正式世界状态",
    "跳过专属剧情关键节点",
    "替角色/玩家输出未授权的对白或选择"
  ];

  function str(v) { return typeof v === "string" ? v.trim() : ""; }

  function resolveSpeaker(id) {
    var s = str(id);
    if (ALIASES.indexOf(s) >= 0) return ID;
    return null;
  }

  function isNarrator(id) {
    return resolveSpeaker(id) === ID;
  }

  function cloneStyle(st) {
    return {
      profileId: st.profileId,
      tone: st.tone,
      focus: st.focus.slice(),
      maxTextPerMessage: st.maxTextPerMessage
    };
  }

  function applyOverride(base, raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
    var profileId = str(raw.profileId);
    if (profileId && profileId.length <= 64 && /^[A-Za-z0-9_.-]+$/.test(profileId)) base.profileId = profileId;
    var tone = str(raw.tone);
    if (tone && tone.length <= 200) base.tone = tone;
    if (Array.isArray(raw.focus)) {
      var seen = {};
      var list = [];
      raw.focus.forEach(function (x) {
        var it = str(x);
        if (!it || it.length > 40 || seen[it]) return;
        seen[it] = true;
        if (list.length < 16) list.push(it);
      });
      if (list.length) base.focus = list;
    }
    return base;
  }

  /* 合并并白名单化风格：默认 < 剧情包 < 节点 < 未来设置 narratorStyle。
   * 参数可以是节点/剧情包对象，也可以是 { node, pack, settings }；
   * can / mustNot 永远不可被覆盖。 */
  function styleFor(nodeOrPack, settings) {
    var node = null;
    var pack = null;
    var st = settings || {};
    var src = nodeOrPack;
    if (src && typeof src === "object" && (src.node || src.pack || src.settings)) {
      node = src.node || null;
      pack = src.pack || null;
      st = src.settings || settings || {};
    } else if (src && typeof src === "object") {
      // 单独传节点或剧情包：把它作为基础覆盖源
      if (src.packSnapshot) {
        pack = src.packSnapshot;
        var nodes = Array.isArray(pack.nodes) ? pack.nodes : [];
        for (var i = 0; i < nodes.length; i++) {
          if (nodes[i] && nodes[i].id === src.nodeId) { node = nodes[i]; break; }
        }
      } else {
        pack = src;
      }
    }
    var out = cloneStyle(defaultStyle);
    if (pack && pack.narratorStyle) applyOverride(out, pack.narratorStyle);
    if (node && node.narratorStyle) applyOverride(out, node.narratorStyle);
    if (st && st.settings && st.settings.narratorStyle) applyOverride(out, st.settings.narratorStyle);
    else if (st && st.narratorStyle) applyOverride(out, st.narratorStyle);
    return out;
  }

  return {
    id: ID,
    aliases: ALIASES.slice(),
    name: "旁白",
    kind: "special",
    removable: false,
    importable: false,
    defaultStyle: cloneStyle(defaultStyle),
    can: can.slice(),
    mustNot: mustNot.slice(),
    STYLE_KEYS: STYLE_KEYS.slice(),
    resolveSpeaker: resolveSpeaker,
    isNarrator: isNarrator,
    styleFor: styleFor
  };
})();
