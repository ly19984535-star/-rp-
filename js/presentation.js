/* 界面表现层 —— 只描述“内容应该怎么被看见”，不做剧情判断，也不直接操作 DOM / 写视觉设置
 *
 * 边界：
 *   消息内容层    { id, type, speakerId, content, presentation }
 *   表现配置层    { variant, themeId, backgroundId, mediaDisplay, maxWidth, maxHeight, ... }
 *   剧情执行器    只产出结构化卡片/节点，不读取 CSS，也不关心主题；
 *                 卡片渲染器再通过 Presentation 选择默认样式和未来主题。
 *
 * 本次只建立接口与数据约定，不实现气泡透明度设置、自定义聊天背景、角色背景自动切换等视觉功能。
 * 未来背景规则（已写入 docs/表现层架构说明.md）：
 *   场景背景   由当前地点 / 剧情场景决定
 *   角色背景   由当前发言角色决定
 *   旁白背景   默认使用场景背景
 *   剧情媒体   按剧情节点自己的展示配置处理
 *   用户设置   未来可选固定背景 / 场景背景 / 角色背景
 *
 * 版本：PRESENTATION_VERSION = 1
 */
window.Game = window.Game || {};

Game.Presentation = (function () {
  "use strict";

  var PRESENTATION_VERSION = 1;
  var DEFAULT_THEME = "default";
  var MEDIA_DISPLAY = ["contain", "cover"];
  var BACKGROUND_MODES = ["fixed", "scene", "speaker"];
  var MESSAGE_TYPES = ["dialogue", "narration", "action", "system", "inner", "event", "summary", "phone", "story", "card"];
  var VARIANT_DEFAULT_BY_TYPE = {
    dialogue: "character-dialogue",
    narration: "narrator",
    action: "action",
    system: "system",
    inner: "inner",
    event: "event",
    summary: "summary",
    phone: "phone-message",
    story: "story-text",
    card: "story-card"
  };
  var VARIANT_DEFAULT_BY_NODE = {
    text: "story-text",
    input: "story-input",
    choice: "story-choice",
    end: "story-end"
  };
  var VARIANT_DEFAULT_BY_MEDIA = {
    image: "story-image",
    gif: "story-gif",
    video: "story-video"
  };

  var themes = {};
  themes[DEFAULT_THEME] = { id: DEFAULT_THEME, label: "默认", builtin: true, tokens: {} };

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function str(v) { return typeof v === "string" ? v.trim() : ""; }
  function isNarratorId(id) {
    var s = str(id);
    if (Game.Narrator && Game.Narrator.isNarrator) return Game.Narrator.isNarrator(s);
    return s === "narrator" || s === "narrator.system";
  }
  function normalizeSpeakerId(id, type) {
    var s = str(id);
    if (isNarratorId(s)) return (Game.Narrator && Game.Narrator.id) || "narrator.system";
    if (!s && (type === "narration" || type === "event" || type === "system" || type === "summary")) {
      return (Game.Narrator && Game.Narrator.id) || "narrator.system";
    }
    return s;
  }
  function safeId(v, fallback) {
    var s = str(v);
    if (!s) return fallback || "";
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(s)) return fallback || "";
    return s;
  }
  function clampNum(v, lo, hi) {
    if (v == null || v === "") return null;
    var n = Number(v);
    if (!isFinite(n)) return null;
    return Math.max(lo, Math.min(hi, Math.round(n)));
  }

  /* 规范化一份表现配置：缺省补默认值；不合法值丢弃并回退，不抛错。
   * 未来新增视觉主题只需注册主题 / 扩展这里的字段，不影响剧情执行器。 */
  function normalizePresentation(input, fallback) {
    var base = isObj(fallback) ? fallback : {};
    var src = isObj(input) ? input : {};
    var merged = {};
    ["variant", "themeId", "backgroundId", "backgroundMode", "mediaDisplay", "styleClass"].forEach(function (k) {
      if (base[k] !== undefined) merged[k] = base[k];
    });
    ["maxWidth", "maxHeight", "bubbleOpacity"].forEach(function (k) {
      if (base[k] !== undefined) merged[k] = base[k];
    });
    Object.keys(src).forEach(function (k) { merged[k] = src[k]; });

    var out = {};
    out.version = PRESENTATION_VERSION;
    out.variant = safeId(merged.variant, safeId(base.variant, "default")) || "default";
    out.themeId = safeId(merged.themeId, DEFAULT_THEME) || DEFAULT_THEME;
    out.backgroundMode = BACKGROUND_MODES.indexOf(merged.backgroundMode) >= 0
      ? merged.backgroundMode : (base.backgroundMode || "");
    var bd = merged.backgroundId === undefined || merged.backgroundId === null ? "" : String(merged.backgroundId).trim();
    if (bd && bd !== "auto") {
      // 允许 scene / speaker:xxx / story-media:xxx，以及普通自定义背景 ID
      if (bd === "scene" || /^(speaker|scene|story-media):[A-Za-z0-9_.-]{1,80}$/.test(bd) || /^[A-Za-z0-9_.:-]{1,80}$/.test(bd)) out.backgroundId = bd;
      else out.backgroundId = "";
    } else {
      out.backgroundId = "";
    }
    if (merged.mediaDisplay !== undefined) {
      out.mediaDisplay = MEDIA_DISPLAY.indexOf(merged.mediaDisplay) >= 0 ? merged.mediaDisplay : "contain";
    }
    var mw = clampNum(merged.maxWidth, 40, 1600);
    if (mw != null) out.maxWidth = mw;
    var mh = clampNum(merged.maxHeight, 40, 1600);
    if (mh != null) out.maxHeight = mh;
    if (typeof merged.bubbleOpacity === "number" && isFinite(merged.bubbleOpacity)) {
      out.bubbleOpacity = Math.max(0, Math.min(1, merged.bubbleOpacity));
    }
    if (typeof merged.styleClass === "string" && /^[A-Za-z0-9_ -]{1,80}$/.test(merged.styleClass.trim())) {
      out.styleClass = merged.styleClass.trim();
    }
    return out;
  }

  /* 主题注册表：当前只有默认主题；未来主题注册只影响表现层，不修改剧情脚本与执行器。 */
  function registerTheme(theme) {
    if (!isObj(theme)) return { ok: false, reason: "主题配置必须是对象" };
    var id = safeId(theme.id, "");
    if (!id) return { ok: false, reason: "主题需要合法 id" };
    themes[id] = {
      id: id,
      label: str(theme.label) || id,
      builtin: !!theme.builtin,
      tokens: isObj(theme.tokens) ? JSON.parse(JSON.stringify(theme.tokens)) : {}
    };
    return { ok: true, theme: themes[id] };
  }
  function getTheme(id) {
    var key = safeId(id, DEFAULT_THEME) || DEFAULT_THEME;
    return themes[key] || null;
  }
  function resolveTheme(id) {
    var theme = getTheme(id);
    if (theme) return { themeId: theme.id, resolvedId: theme.id, fallback: false, tokens: theme.tokens || {} };
    return { themeId: safeId(id, DEFAULT_THEME) || DEFAULT_THEME, resolvedId: DEFAULT_THEME, fallback: true, tokens: themes[DEFAULT_THEME].tokens || {} };
  }
  function listThemes() {
    return Object.keys(themes).map(function (k) { return { id: themes[k].id, label: themes[k].label, builtin: !!themes[k].builtin }; });
  }

  /* 消息内容层统一信封：消息数据与视觉样式分开保存。
   * 阶段 D 扩展：同时接受 speakerId / messageType / segments / batchId / messageId / presentation / cardRef 等字段，
   * 返回 { id, type, messageType, speakerId, content, presentation, ... }，不写 DOM。 */
  function messageEnvelope(input) {
    var src = isObj(input) ? input : {};
    var rawType = src.type !== undefined && src.type !== null && src.type !== "" ? src.type : src.messageType;
    var type = MESSAGE_TYPES.indexOf(rawType) >= 0 ? rawType : "dialogue";
    var speakerId = normalizeSpeakerId(str(src.speakerId), type);
    if (!speakerId) {
      if (type === "narration" || type === "event" || type === "system" || type === "summary" || type === "card") speakerId = (Game.Narrator && Game.Narrator.id) || "narrator.system";
      else if (type === "dialogue") speakerId = "player";
    }
    var variant = VARIANT_DEFAULT_BY_TYPE[type] || "default";
    if (type === "dialogue" && speakerId && speakerId !== "player") variant = "character-dialogue";
    if (type === "phone") variant = speakerId && speakerId !== "player" ? "character-phone" : "player-phone";
    var fallback = { variant: variant, themeId: DEFAULT_THEME };
    var p = normalizePresentation(src.presentation, fallback);
    if (!p.variant || p.variant === "default") p.variant = variant;
    var env = {
      id: str(src.id) || str(src.messageId) || "",
      type: type,
      messageType: type,
      speakerId: speakerId || ((Game.Narrator && Game.Narrator.id) || "narrator.system"),
      content: src.content === undefined || src.content === null ? "" : src.content,
      presentation: p
    };
    if (Array.isArray(src.segments)) env.segments = src.segments;
    if (src.batchId !== undefined && src.batchId !== null && src.batchId !== "") env.batchId = str(src.batchId);
    if (src.messageId !== undefined && src.messageId !== null && src.messageId !== "") env.messageId = str(src.messageId);
    if (isObj(src.origin)) env.origin = src.origin;
    if (isObj(src.cardRef)) env.cardRef = src.cardRef;
    return env;
  }

  /* 根据消息所在场景计算“背景应该跟谁”——只返回描述对象，不修改 DOM / 不加载图片。
   * 规则：旁白默认场景背景；角色台词默认发言人背景；用户显式固定 backgroundId 时优先。 */
  function resolveBackground(presentation, context) {
    var p = normalizePresentation(presentation);
    var ctx = isObj(context) ? context : {};
    var scenePlace = str(ctx.scenePlace || ctx.place || "");
    var sceneBackgroundId = scenePlace ? "scene:" + scenePlace : "scene";
    var speakerId = str(ctx.speakerId);
    var assetId = str(ctx.assetId);
    var kind = str(ctx.kind);
    var mode = p.backgroundMode;

    if (p.backgroundId) {
      var explicit = p.backgroundId;
      var source = "fixed";
      if (explicit === "scene" || explicit.indexOf("scene:") === 0) source = "scene";
      else if (explicit.indexOf("speaker:") === 0) source = "speaker";
      else if (explicit.indexOf("story-media:") === 0) source = "story-media";
      return {
        backgroundId: explicit,
        mode: mode || (source === "fixed" ? "fixed" : source),
        source: source,
        assetId: source === "story-media" ? explicit.slice("story-media:".length) : "",
        scenePlace: scenePlace
      };
    }

    if (kind === "story-media" && assetId) {
      return { backgroundId: "story-media:" + assetId, mode: "story-media", source: "story-media", assetId: assetId, scenePlace: scenePlace };
    }

    if (mode === "fixed") return { backgroundId: str(ctx.fixedBackgroundId) || "default", mode: "fixed", source: "fixed", assetId: "", scenePlace: scenePlace };
    if (mode === "speaker" && speakerId && !isNarratorId(speakerId) && speakerId !== "player") {
      return { backgroundId: "speaker:" + speakerId, mode: "speaker", source: "speaker", assetId: "", speakerId: speakerId, scenePlace: scenePlace };
    }
    if (speakerId && !isNarratorId(speakerId) && speakerId !== "player" && kind !== "narration") {
      return { backgroundId: "speaker:" + speakerId, mode: "speaker", source: "speaker", assetId: "", speakerId: speakerId, scenePlace: scenePlace };
    }
    // 旁白 / 玩家 / 无发言人 / 场景模式：默认使用场景背景
    return { backgroundId: sceneBackgroundId, mode: "scene", source: "scene", assetId: "", scenePlace: scenePlace };
  }

  /* 消息信封 → 渲染时可直接挂到元素上的 data-* 描述（内容是纯数据，赋值由渲染器完成） */
  function messageData(envelope, sceneContext) {
    var env = messageEnvelope(envelope);
    var bg = resolveBackground(env.presentation, {
      kind: env.type === "narration" ? "narration" : "message",
      speakerId: env.speakerId,
      place: sceneContext && sceneContext.place
    });
    return {
      id: env.id,
      messageType: env.type,
      speakerId: env.speakerId,
      variant: env.presentation.variant,
      themeId: env.presentation.themeId,
      resolvedThemeId: resolveTheme(env.presentation.themeId).resolvedId,
      backgroundId: bg.backgroundId,
      backgroundSource: bg.source,
      mediaDisplay: env.presentation.mediaDisplay || ""
    };
  }

  /* 剧情节点 → 卡片表现配置（缺省时自动选择 variant / 默认主题 / 背景引用） */
  function storyCardPresentation(node, pack, extras) {
    var n = isObj(node) ? node : {};
    var pk = isObj(pack) ? pack : {};
    var packPres = isObj(pk.presentation) ? pk.presentation : {};
    var nodePres = isObj(n.presentation) ? n.presentation : {};
    extras = isObj(extras) ? extras : {};

    var variant;
    if (n.type === "media") variant = VARIANT_DEFAULT_BY_MEDIA[n.mediaType] || "story-image";
    else variant = VARIANT_DEFAULT_BY_NODE[n.type] || "story-text";

    var defaults = normalizePresentation(packPres, { variant: variant, themeId: DEFAULT_THEME });
    var merged = normalizePresentation(nodePres, defaults);
    // variant 若节点没显式写，使用节点类型对应的默认值（而不是继承 pack 的文本 variant）
    if (!safeId(nodePres.variant, "")) merged.variant = variant;
    if (!safeId(nodePres.themeId, "") && safeId(packPres.themeId, "")) merged.themeId = safeId(packPres.themeId, DEFAULT_THEME);

    // 媒体显示参数可写在节点顶层（assetId/mediaType/display/maxWidth/maxHeight）
    if (n.type === "media") {
      if (!safeId(nodePres.mediaDisplay, "") && MEDIA_DISPLAY.indexOf(n.display) >= 0) merged.mediaDisplay = n.display;
      if (merged.mediaDisplay === undefined) merged.mediaDisplay = MEDIA_DISPLAY.indexOf(n.display) >= 0 ? n.display : "contain";
      if (nodePres.maxWidth === undefined && n.maxWidth != null) {
        var mw = clampNum(n.maxWidth, 40, 1600);
        if (mw != null) merged.maxWidth = mw;
      }
      if (nodePres.maxHeight === undefined && n.maxHeight != null) {
        var mh = clampNum(n.maxHeight, 40, 1600);
        if (mh != null) merged.maxHeight = mh;
      }
      if (merged.mediaDisplay === undefined) merged.mediaDisplay = "contain";
    }
    if (n.type === "text") {
      if (n.speakerId) merged.speakerId = String(n.speakerId);
    }
    var ctx = {
      kind: n.type === "media" ? "story-media" : (n.type === "text" || n.type === "input" || n.type === "choice" || n.type === "end" ? n.type : "story"),
      speakerId: str(n.speakerId),
      assetId: str(n.assetId),
      place: extras.place || ""
    };
    var bg = resolveBackground(merged, ctx);
    merged.backgroundId = bg.backgroundId;
    merged.backgroundSource = bg.source;
    merged.resolvedThemeId = resolveTheme(merged.themeId).resolvedId;
    return merged;
  }

  function version() { return PRESENTATION_VERSION; }

  return {
    PRESENTATION_VERSION: PRESENTATION_VERSION,
    DEFAULT_THEME: DEFAULT_THEME,
    MEDIA_DISPLAY: MEDIA_DISPLAY.slice(),
    BACKGROUND_MODES: BACKGROUND_MODES.slice(),
    normalizePresentation: normalizePresentation,
    registerTheme: registerTheme,
    getTheme: getTheme,
    resolveTheme: resolveTheme,
    listThemes: listThemes,
    isNarratorId: isNarratorId,
    normalizeSpeakerId: normalizeSpeakerId,
    messageEnvelope: messageEnvelope,
    resolveBackground: resolveBackground,
    messageData: messageData,
    storyCardPresentation: storyCardPresentation,
    version: version
  };
})();
