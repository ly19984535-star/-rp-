/* 游戏状态 —— 只负责"存什么"和"怎么存下来"，不含任何剧情逻辑
 *
 * 存档 v3：
 *   - 存档本体放到 IndexedDB（走 Game.Store）；用不了就退回旧的 localStorage
 *   - 旧的 localStorage v1 / v2 存档第一次启动时自动迁移过来，旧原文原样保留不删
 *   - 保存是异步排队的：连续改好几次只写最后一份；失败会通过 onSaveError 通知界面
 * v3 新增 / 改动：
 *   playerStats{}     玩家数值库（字段定义见 data/rules.js 的 playerStats；旧 stats 里的体力/压力/熟悉度迁进来）
 *   charStats{}       虚拟角色各自的关系数值 { 角色id: { affection, trust } }（旧全局 familiarity 分给每个角色当初始好感）
 *   旧 stats{}        已废弃，读取旧档时自动拆成上面两份后删掉
 * 新加的字段：
 *   log[i].chatId     这条流水账发生在哪儿（阶段一固定 "scene" = 地图当面场）
 *   calls[]           每一次模型调用的完整请求和回复（最多留 30 条，不含密钥）
 *   memoryDigest{}    按角色压缩好的长期记忆 [{ id, fromSeq, toSeq, ..., text }]
 *   chats[]           微信私聊窗口（每个角色最多一个，见阶段三）；只存私聊，不存群聊
 *   chatSeq           聊天 id 的递增计数（c1、c2…）
 *   tasks[]           任务（邀约状态机做底座，见 js/tasks.js）；旧档的 invites/inviteOutcome 会迁移进来
 *   taskSeq           任务 id 的递增计数
 * 存档 v6：
 *   activeInteraction 当前互动事件最小运行态（只存事件 id/轮数/模式/最后决策等，不预排 response/action 序列）
 *   interactionState  互动事件历史 recent / 最近一次抽取 lastDraw / 最近结束 lastEnded / 上一轮 lastTurn
 *   actionState 扩展    lastSelection（每个 NPC 最近一次动作池评估/抽取快照，仅调试用）
 */
window.Game = window.Game || {};

Game.State = (function () {
  "use strict";

  var SAVE_KEY_LEGACY = "textgame.save.v1";
  var SAVE_VERSION = 6;
  var CARD_FIELD_LIMITS = {
    description: 8000, personality: 4000, scenario: 4000, first_mes: 4000,
    mes_example: 8000, system_prompt: 4000, post_history_instructions: 4000,
    creator: 200, character_version: 100, creator_notes: 4000
  };
  var EXT_FIELD_LIMITS = { secrets: 4000, relation: 4000, voice: 4000, worldStyle: 4000, phoneStyle: 4000 };
  var EXAMPLE_MAX = 10;
  var EXAMPLE_LEN = 600;
  var MAX_CALLS = 30;
  var SLOTS = ["morning", "noon", "evening"];
  var SLOT_LABEL = { morning: "早", noon: "午", evening: "晚" };

  var state = null;

  function newScene() {
    return { turns: 0, said: "", startSeq: 0 };
  }

  /* ---- 数值定义读取（所有数值都从 rules 里长出来，代码不写死字段名） ---- */

  function rules() { return (window.GameData && GameData.rules) || {}; }
  function playerDefs() { return rules().playerStats || {}; }
  function charDefs() { return rules().characterStats || {}; }
  function playerDef(key) { return playerDefs()[key] || null; }
  function charDef(key) { return charDefs()[key] || null; }

  function playerKeys() { return Object.keys(playerDefs()); }
  function charKeys() { return Object.keys(charDefs()); }

  function defaultValFor(def) {
    def = def || {};
    var type = def.type || "number";
    if (type === "text") return String(def.default == null ? "" : def.default);
    if (type === "tags") return Array.isArray(def.default) ? def.default.slice() : [];
    if (type === "bool") return !!def.default;
    var lo = def.min != null ? def.min : (rules().clamp ? rules().clamp[0] : 0);
    var hi = def.max != null ? def.max : (rules().clamp ? rules().clamp[1] : 100);
    var v = (def.default == null) ? 0 : Number(def.default);
    if (!isFinite(v)) v = 0;
    return Math.max(lo, Math.min(hi, v));
  }

  function defaultPlayerStats() {
    var out = {};
    playerKeys().forEach(function (k) { out[k] = defaultValFor(playerDefs()[k]); });
    return out;
  }

  function defaultCharStats() {
    var out = {};
    ((window.GameData && GameData.characters) || []).forEach(function (c) {
      var one = {};
      charKeys().forEach(function (k) { one[k] = defaultValFor(charDefs()[k]); });
      out[c.id] = one;
    });
    return out;
  }

  function fresh() {
    return {
      version: SAVE_VERSION,
      bootstrapped: false,
      day: 1,
      slotIndex: 0,
      place: "home",
      playerStats: defaultPlayerStats(),
      charStats: defaultCharStats(),
      charCards: {},       // 玩家改过 / 导入的完整 V2 角色卡 { 角色id: { spec, spec_version, data } }
      charSeq: 0,          // 导入新角色时生成 id 的递增计数
      charAvatars: {},     // 角色自定义头像（dataURL 图片）
      flags: {},
      firedOnce: {},   // 事件是否已经开过场
      firedAt: {},     // 事件是哪一天哪个时段开场的（depends 要用）
      outcome: {},     // 事件的结局：done / miss
      crossed: {},     // 阈值事件是否已经跨过并触发
      pendingCross: {},// 已经跨过、但还没轮到出场的阈值事件
      actionUsed: false,
      chat: { mode: "group", target: null }, // 本场说话是"群聊"还是"私下"（对某一个人）
      active: [],      // 当前这一场的事件（一个事件一场）[{eventId, status}]
      queue: [],       // 本时段排在后面、还没上场的事件 id
      queueTrace: null,// 本时段开场时算的排队结果（调试面板用）
      scene: newScene(),
      log: [],         // 唯一的流水账（带 chatId 和 witnesses；不截断、不删除）
      statLog: [],     // 数值变化记录（只在调试面板看）
      chats: [],       // 微信私聊窗口 [{ id, type:"private", members:[角色], createdAt, readSeq }]
      chatSeq: 0,      // 聊天 id 递增计数
      tasks: [],       // 任务（骨架）[{ id, title, desc, from, status, createdAbs, deadlineAbs, data }]
      taskSeq: 0,      // 任务 id 递增计数
      calls: [],       // 每次模型调用的完整记录（最多 MAX_CALLS 条）
      memoryDigest: {},// 按角色压缩的长期记忆 { charId: { blocks: [...] } }
      actionState: { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} }, // 动作系统最小持久化（随重开清空）
      activeInteraction: null, // 当前互动事件最小运行态；固定事件/任务用 active/queue，互不混用
      interactionState: { recent: [], lastDraw: null, lastEnded: null, lastTurn: null }, // 互动事件历史 / 最近抽取 / 上一轮
      seq: 0,
      seed: (Math.floor(Math.random() * 1000000) + 1), // 随机种子：同一个存档不变，新开一局换一个
      settings: {
        mock: true, endpoint: "", model: "", apiKey: "", maxTokens: 1200,
        // 生成参数（真实写入 /chat/completions 请求体）
        temperature: 0.9, topP: 1, frequencyPenalty: 0, presencePenalty: 0,
        // 分模式回复上限；reasoningReserve=0 表示按模型名自动判断是否预留思考额度
        worldMaxTokens: 700, phoneMaxTokens: 120, performanceMaxTokens: 2000, reasoningReserve: 0, stream: true
      },
      lastEndAt: 0,
      lastSettle: null,   // 上一次「结束本场」到底改了什么（调试面板用）
      lastSkip: null,     // 上一次因 duration 跳过时段时记下的信息
      story: { version: 1, active: null, history: [] }, // 通用剧情进度（独立于剧情包/媒体库，随重开回滚）
      // 世界状态新容器（旧字段仍留在原位置作为唯一权威，见 js/world-state.js）
      worldState: (window.Game && Game.WorldState && Game.WorldState.createState) ? Game.WorldState.createState() : null
    };
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---- 旧存档迁移 ---- */

  // v1 的 requests[] 一条 → v2 的 calls[] 一条
  function callFromV1(r) {
    var to = r.to || "";
    var special = /^__/.test(to);
    var kind = to === "__summary__" ? "summary" : (to === "__ping__" ? "ping" : (to === "__memory__" ? "memory" : "chat"));
    return {
      n: r.n || 0,
      at: r.at || "",
      atTs: 0,
      kind: kind,
      to: to,
      toName: r.toName || to,
      audience: special ? [] : [to],
      chatId: "scene",
      eventId: r.eventId || null,
      url: r.url || "",
      model: r.model || "",
      params: {},
      request: { messages: Array.isArray(r.messages) ? r.messages : [] },
      response: {
        ok: !r.error,
        status: r.error ? null : 200,
        text: r.reply || "",
        reasoning: "",
        finish_reason: "",
        raw: r.raw || "",
        error: r.error || ""
      },
      leaks: Array.isArray(r.leaks) ? r.leaks : [],
      ms: 0
    };
  }

  /* 旧档（v1 / v2）的全局 stats -> v3 的 playerStats + charStats：
   *   - 认得出来的玩家数值字段原样搬进 playerStats
   *   - familiarity（旧的全局熟悉度）分给每个角色，作为各自的初始好感
   *   - 搬完删掉旧 stats，旧档原文（备份）不动 */
  function migrateOldStats(p) {
    if (!p.stats || typeof p.stats !== "object") return;
    var old = p.stats;
    if (!p.playerStats || typeof p.playerStats !== "object") p.playerStats = {};
    Object.keys(old).forEach(function (k) {
      if (k === "familiarity") return;
      var def = playerDef(k);
      if (def && (def.type || "number") === "number") {
        var n = Number(old[k]);
        if (isFinite(n)) p.playerStats[k] = n;
      }
    });
    var fam = Number(old.familiarity);
    if (!isFinite(fam)) fam = 0;
    if (!p.charStats || typeof p.charStats !== "object") p.charStats = {};
    ((window.GameData && GameData.characters) || []).forEach(function (c) {
      if (!p.charStats[c.id] || typeof p.charStats[c.id] !== "object") p.charStats[c.id] = {};
      p.charStats[c.id].affection = fam;
    });
    delete p.stats;
  }

  /* 按当前规则表补齐玩家数值 / 角色数值：新增的字段自动获得默认值，旧值保留并夹回合法范围 */
  function normalizeStats(p) {
    if (!p.playerStats || typeof p.playerStats !== "object") p.playerStats = {};
    playerKeys().forEach(function (k) {
      var def = playerDefs()[k] || {};
      var type = def.type || "number";
      var v = p.playerStats[k];
      if (type === "number") {
        var n = Number(v);
        if (v == null || v === "" || !isFinite(n)) n = defaultValFor(def);
        var lo = def.min != null ? def.min : (rules().clamp ? rules().clamp[0] : 0);
        var hi = def.max != null ? def.max : (rules().clamp ? rules().clamp[1] : 100);
        p.playerStats[k] = Math.max(lo, Math.min(hi, n));
      } else if (type === "text") {
        p.playerStats[k] = v == null ? defaultValFor(def) : String(v);
      } else if (type === "tags") {
        if (Array.isArray(v)) p.playerStats[k] = v.map(String);
        else if (typeof v === "string" && v.trim()) p.playerStats[k] = v.split(/[、,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
        else p.playerStats[k] = defaultValFor(def);
      } else if (type === "bool") {
        p.playerStats[k] = !!v;
      }
    });

    if (!p.charStats || typeof p.charStats !== "object") p.charStats = {};
    allIdsForData(p).forEach(function (cid) {
      if (!p.charStats[cid] || typeof p.charStats[cid] !== "object") p.charStats[cid] = {};
      var one = p.charStats[cid];
      charKeys().forEach(function (k) {
        var def = charDefs()[k] || {};
        var n = Number(one[k]);
        if (one[k] == null || one[k] === "" || !isFinite(n)) n = defaultValFor(def);
        var lo = def.min != null ? def.min : (rules().clamp ? rules().clamp[0] : 0);
        var hi = def.max != null ? def.max : (rules().clamp ? rules().clamp[1] : 100);
        one[k] = Math.max(lo, Math.min(hi, n));
      });
    });
  }

  function allIdsForData(p) {
    var ids = ((window.GameData && GameData.characters) || []).map(function (c) { return c.id; });
    var seen = {};
    ids.forEach(function (id) { seen[id] = true; });
    Object.keys((p && p.charCards) || {}).forEach(function (id) {
      if (!seen[id]) { seen[id] = true; ids.push(id); }
    });
    return ids;
  }

  /* v1 → v3：只加字段 + 换名字，不动原来的业务数据 */
  function migrateFromV1(old) {
    var p = old;
    var base = fresh();
    Object.keys(base).forEach(function (k) { if (!(k in p)) p[k] = base[k]; });
    p.version = SAVE_VERSION;
    if (!Array.isArray(p.log)) p.log = [];
    p.log.forEach(function (r) { if (!r.chatId) r.chatId = "scene"; });
    var oldReq = Array.isArray(p.requests) ? p.requests : [];
    p.calls = oldReq.map(callFromV1);
    if (p.calls.length > MAX_CALLS) p.calls = p.calls.slice(p.calls.length - MAX_CALLS);
    delete p.requests;
    if (!p.memoryDigest || typeof p.memoryDigest !== "object") p.memoryDigest = {};
    if (!Array.isArray(p.chats)) p.chats = [];
    p.chats = cleanChats(p);
    if (typeof p.chatSeq !== "number") p.chatSeq = p.chats.length;
    p.tasks = Array.isArray(p.tasks) ? p.tasks : [];
    if (typeof p.taskSeq !== "number") p.taskSeq = p.tasks.length;
    if (!p.tasks || typeof p.tasks !== "object") p.tasks = [];
    migrateLegacyInvites(p);
    if (typeof p.taskSeq !== "number") p.taskSeq = p.tasks.length;
    return p;
  }

  /* 旧档（阶段二）的邀约 → 任务：invites / inviteOutcome 里的记录搬进 tasks[]，不静默丢弃；
   * 搬完再删掉旧字段。认不出 eventId 的脏数据忽略。 */
  function migrateLegacyInvites(p) {
    var hasLegacy = Array.isArray(p.invites) || (p.inviteOutcome && typeof p.inviteOutcome === "object");
    var tasks = Array.isArray(p.tasks) ? p.tasks : (p.tasks = []);
    if (!hasLegacy) return;
    var seq = (typeof p.taskSeq === "number") ? p.taskSeq : 0;
    tasks.forEach(function (t) {
      var n = parseInt(String((t && t.id) || "").replace(/^t/, ""), 10);
      if (n > seq) seq = n;
    });
    var have = {};
    tasks.forEach(function (t) { if (t && t.eventId) have[t.eventId] = true; });
    var events = (window.GameData && GameData.events) || [];
    function evOf(id) { for (var i = 0; i < events.length; i++) if (events[i].id === id) return events[i]; return null; }
    function inviterOf(ev) {
      var ids = (Array.isArray(ev.participants) && ev.participants.length) ? ev.participants : (ev.speakers || []);
      for (var i = 0; i < ids.length; i++) if (Game.State.charById(ids[i])) return ids[i];
      return null;
    }
    function addOne(evId, status, issuedAbs, expiresIn) {
      if (!evId || have[evId]) return;
      var ev = evOf(evId);
      if (!ev || ev.type !== "invite") return;
      have[evId] = true;
      seq += 1;
      var exp = (typeof expiresIn === "number" && expiresIn >= 1) ? expiresIn : (ev.expiresIn || 1);
      var created = (typeof issuedAbs === "number") ? issuedAbs : null;
      tasks.push({
        id: "t" + seq,
        title: ev.title || ev.id,
        desc: "旧存档迁移过来的邀约。",
        from: inviterOf(ev),
        eventId: evId,
        status: status,
        createdAbs: created,
        deadlineAbs: created != null ? created + exp : null,
        closedAbs: null,
        settle: null,
        data: { source: "event", expiresIn: exp, place: ev.place || null, slot: ev.slot || null, migrated: true }
      });
    }
    (Array.isArray(p.invites) ? p.invites : []).forEach(function (inv) {
      if (!inv || !inv.eventId) return;
      addOne(inv.eventId, inv.status === "accepted" ? "accepted" : "open", inv.issuedAbs, inv.expiresIn);
    });
    var OUT = { declined: "declined", expired: "expired", noshow: "noshow", done: "done" };
    var outMap = (p.inviteOutcome && typeof p.inviteOutcome === "object") ? p.inviteOutcome : {};
    Object.keys(outMap).forEach(function (evId) {
      addOne(evId, OUT[outMap[evId]] || "expired", null, null);
    });
    p.taskSeq = seq;
  }

  // 只保留私聊窗口（每个角色一个）；阶段二自建的群聊窗口和旧邀约消息清掉
  function cleanChats(p) {
    var seen = {};
    var out = [];
    (Array.isArray(p.chats) ? p.chats : []).forEach(function (c) {
      if (!c || typeof c !== "object") return;
      if (c.type !== "private") return;
      var m = Array.isArray(c.members) ? c.members : [];
      if (m.length !== 1) return;
      var cid = m[0];
      if (seen[cid]) return;
      if (!(p.charCards && p.charCards[cid]) && !Game.State.charById(cid)) return;
      seen[cid] = true;
      if (c.readSeq == null) c.readSeq = 0;
      c.name = "";
      out.push(c);
    });
    return out;
  }

  function cleanLog(p) {
    if (!Array.isArray(p.log)) p.log = [];
    p.log = p.log.filter(function (r) { return r && r.kind !== "invite"; });
    p.log.forEach(function (r) {
      if (!r.chatId) r.chatId = "scene";
      if (r.chatId === "scene") delete r.chatLabel;
      // 手改/极旧存档可能缺 witnesses：一律收紧为“谁都不知道”，避免读取时抛错或误判为公开
      if (!Array.isArray(r.witnesses)) r.witnesses = [];
    });
  }

  // 给缺字段的存档兜底（手改过 / 半旧版本），并把旧 stats 拆成两套数值
  function normalize(p) {
    var base = fresh();
    Object.keys(base).forEach(function (k) { if (!(k in p)) p[k] = base[k]; });
    if (!p.settings || typeof p.settings !== "object") p.settings = {};
    var hadReserveSetting = typeof p.settings.reasoningReserve === "number";
    var oldMaxTokens = Number(p.settings.maxTokens);
    Object.keys(base.settings).forEach(function (k) {
      if (!(k in p.settings) || p.settings[k] === undefined) p.settings[k] = base.settings[k];
    });
    // 旧版把 maxTokens 调高当作思考预算；迁移到新的「思考预留」字段，避免隐藏生效
    if (!hadReserveSetting && oldMaxTokens > 1200) p.settings.reasoningReserve = oldMaxTokens - 1200;
    p.version = SAVE_VERSION;
    migrateOldStats(p);
    if (!p.charCards || typeof p.charCards !== "object") p.charCards = {};
    if (typeof p.charSeq !== "number" || !isFinite(p.charSeq)) p.charSeq = 0;
    migrateLegacyCharOverrides(p);
    normalizeCharCards(p);
    normalizeStats(p);
    if (!p.charAvatars || typeof p.charAvatars !== "object") p.charAvatars = {};
    if (!p.scene) p.scene = newScene();
    if (!p.chat) p.chat = { mode: "group", target: null };
    if (!Array.isArray(p.active)) p.active = [];
    if (!Array.isArray(p.queue)) p.queue = [];
    if (!p.queueTrace) p.queueTrace = null;
    if (!p.firedAt) p.firedAt = {};
    if (!p.lastSkip) p.lastSkip = null;
    cleanLog(p);
    if (!Array.isArray(p.calls)) p.calls = [];
    if (p.calls.length > MAX_CALLS) p.calls = p.calls.slice(p.calls.length - MAX_CALLS);
    if (!p.memoryDigest || typeof p.memoryDigest !== "object") p.memoryDigest = {};
    p.chats = cleanChats(p);
    if (typeof p.chatSeq !== "number") p.chatSeq = p.chats.length;
    p.tasks = Array.isArray(p.tasks) ? p.tasks : [];
    migrateLegacyInvites(p);
    if (typeof p.taskSeq !== "number") p.taskSeq = p.tasks.length;
    delete p.invites;
    delete p.inviteOutcome;
    delete p.issued;
    if (p.settings) delete p.settings.phoneMaxReplies;
    // 动作系统 / 互动事件状态：旧档补空、坏字段裁剪
    if (window.Game && Game.Actions && Game.Actions.normalizeState) Game.Actions.normalizeState(p);
    if (window.Game && Game.InteractionEvents && Game.InteractionEvents.normalizeState) Game.InteractionEvents.normalizeState(p);
    // 通用剧情进度（旧存档没有 story 字段时补空；version 1 独立于存档 schema 版本）
    if (window.Game && Game.StoryEngine && Game.StoryEngine.normalizeState) Game.StoryEngine.normalizeState(p);
    // 世界状态（扩展开关字段、穿着、历史；旧字段仍留在原物理位置，不复制权威数据）
    if (window.Game && Game.WorldState && Game.WorldState.normalizeState) Game.WorldState.normalizeState(p);
    // 本场摘要已停用：旧存档里可能残留草稿，直接清掉，不再弹窗也不参与剧情
    delete p.summaryDraft;
    return p;
  }

  /* ---- 存盘队列 ---- */

  var saveTimer = null;
  var saving = false;
  var queuedJson = null;
  var failedJson = null;
  var waiters = [];
  var saveErr = "";
  var saveListeners = [];
  var loadInfo = { migratedFromV1: false, source: "", error: "", saveBlocked: false };

  function onSaveError(fn) {
    if (typeof fn === "function") saveListeners.push(fn);
  }

  function saveError() { return saveErr; }

  function emitSaveError() {
    saveListeners.forEach(function (fn) {
      try { fn(saveErr); } catch (e) { console.warn("onSaveError 回调出错：", e); }
    });
  }

  function setSaveErr(msg) {
    msg = msg || "";
    if (saveErr === msg) return;
    saveErr = msg;
    emitSaveError();
  }

  function scheduleDrain() {
    if (saving || saveTimer) return;
    saveTimer = setTimeout(function () { saveTimer = null; drainSave(); }, 0);
  }

  function drainSave() {
    if (saving) return;
    if (queuedJson == null) { settleWaiters(); return; }
    saving = true;
    var json = queuedJson;
    queuedJson = null;
    Promise.resolve()
      .then(function () { return Game.Store.write(json); })
      .then(function () {
        failedJson = null;
        setSaveErr("");
      }, function (err) {
        var msg = (err && err.message) || String(err || "未知错误");
        failedJson = json;   // 留着，点「重试」时原样再写一次
        setSaveErr(msg);
      })
      .then(function () {
        saving = false;
        if (queuedJson != null) {
          scheduleDrain();
        } else {
          settleWaiters();
        }
      });
  }

  function settleWaiters() {
    if (saving || queuedJson != null) return;
    var list = waiters;
    waiters = [];
    list.forEach(function (fn) { fn(saveErr); });
  }

  /* ---- 读写 ---- */

  function get() { return state; }

  function replace(next) { state = next; }

  function saveBlockedMessage() {
    return "损坏的旧存档未能备份，为避免覆盖原档，自动保存已暂停；请先在调试面板点「导出损坏存档备份」，导出后会自动恢复保存";
  }

  function save() {
    if (!state) return;
    if (loadInfo.saveBlocked) { setSaveErr(saveBlockedMessage()); return; }
    var json;
    try {
      json = JSON.stringify(state);
    } catch (e) {
      setSaveErr("存档数据没法转成文本：" + ((e && e.message) || e));
      return;
    }
    queuedJson = json;
    scheduleDrain();
  }

  // 上一次保存失败后手动重试
  function retrySave() {
    if (!state) return;
    if (loadInfo.saveBlocked) { setSaveErr(saveBlockedMessage()); return; }
    if (failedJson != null && queuedJson == null) {
      queuedJson = failedJson;
      failedJson = null;
    } else if (queuedJson == null) {
      try { queuedJson = JSON.stringify(state); } catch (e) { setSaveErr("存档数据没法转成文本：" + ((e && e.message) || e)); return; }
    }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    scheduleDrain();
  }

  // 等排队中的写入都落盘：成功 resolve true，最后一次写入失败 resolve false
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (queuedJson != null && !saving) drainSave();
    return new Promise(function (resolve) {
      waiters.push(function (err) { resolve(!err); });
      if (!saving && queuedJson == null && !saveTimer) settleWaiters();
    });
  }

  // 玩家已在调试面板导出损坏存档备份：解除保护并恢复自动保存
  function allowSaveAfterRecovery() {
    loadInfo.saveBlocked = false;
    setSaveErr("");
    save();
  }

  async function load() {
    var raw = null;
    loadInfo = { migratedFromV1: false, source: "", error: "", saveBlocked: false };
    try {
      await Game.Store.open();
      loadInfo.source = Game.Store.mode();
      raw = await Game.Store.read();
    } catch (e) {
      loadInfo.error = (e && e.message) || String(e);
      raw = null;
    }

    var fromLegacy = false;
    if (raw == null) {
      // 新位置还没有存档：看看旧的 localStorage v1 有没有
      var legacy = null;
      try { legacy = Game.Store.readLegacy(); } catch (e) { legacy = null; }
      if (legacy) { raw = legacy; fromLegacy = true; }
    }
    if (!raw) { state = fresh(); return state; }

    var parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) {
      // 关键：坏的旧存档不能直接被新开的局覆盖掉；先把原文另存一份恢复备份
      var backedCorrupt = false;
      try { backedCorrupt = await Game.Store.writeRecovery(raw); } catch (e2) { backedCorrupt = false; }
      state = fresh();
      loadInfo.saveBlocked = !backedCorrupt;
      loadInfo.error = "旧存档读不出来，已新开一局" +
        (backedCorrupt ? "（原始存档已另存为恢复备份，可在调试面板导出）" : "（原始存档备份失败，自动保存已暂停；请在调试面板导出损坏存档备份）");
      return state;
    }

    var oldVersion = parsed && parsed.version;
    if (oldVersion === 1) {
      parsed = migrateFromV1(parsed);
      loadInfo.migratedFromV1 = true;
    } else if (oldVersion !== SAVE_VERSION && oldVersion !== 2 && oldVersion !== 3 && oldVersion !== 4 && oldVersion !== 5) {
      var backedVer = false;
      try { backedVer = await Game.Store.writeRecovery(raw); } catch (e3) { backedVer = false; }
      state = fresh();
      loadInfo.saveBlocked = !backedVer;
      loadInfo.error = "存档版本（" + (oldVersion == null ? "缺失" : oldVersion) + "）无法识别，已新开一局" +
        (backedVer ? "（原始存档已另存为恢复备份，可在调试面板导出）" : "（原始存档备份失败，自动保存已暂停；请在调试面板导出损坏存档备份）");
      return state;
    }
    var changedVersion = oldVersion !== SAVE_VERSION;
    state = normalize(parsed);

    if (fromLegacy) {
      // 旧 localStorage 原文原样留着不删；备份一份进新存储，再把最新版本写进新位置
      try { await Game.Store.writeBackupV1(raw); } catch (e) {}
      save();
    } else if (loadInfo.migratedFromV1 || changedVersion) {
      save();
    }
    return state;
  }

  function clonePlain(v) {
    return v == null ? v : JSON.parse(JSON.stringify(v));
  }

  /* 重开：只回滚这一局的游戏内容；模型配置、角色卡（含世界书）和头像保留 */
  function reset() {
    var old = state || {};
    var base = fresh();

    // 保留：API/模型配置、玩家改过/导入的角色卡（含 character_book 世界书）、自定义头像、角色 id 计数
    if (old.settings && typeof old.settings === "object") base.settings = clonePlain(old.settings);
    if (old.charCards && typeof old.charCards === "object") base.charCards = clonePlain(old.charCards);
    if (old.charAvatars && typeof old.charAvatars === "object") base.charAvatars = clonePlain(old.charAvatars);
    if (typeof old.charSeq === "number" && isFinite(old.charSeq)) base.charSeq = old.charSeq;

    // 其余全部回到新局：日期/时段/地点、玩家与角色数值、事件进度、流水账/角色记忆、聊天记录、
    // 任务、长期记忆压缩、模型调用记录、草稿、随机种子与剧情进度（story 随重开回滚）；
    // 剧情包、媒体资源库保存在独立的存储里，不随重开删除。
    state = normalize(base);
    save();
    return state;
  }

  /* ---- 数值 ---- */

  // 数值中文名：玩家数值和角色数值里找，找不到原样返回
  function statLabel(key) {
    var p = playerDef(key), c = charDef(key);
    if (p && p.name) return p.name;
    if (c && c.name) return c.name;
    var alias = (rules().legacyStatAlias || {})[key];
    if (alias && charDef(alias) && charDef(alias).name) return charDef(alias).name;
    return key;
  }

  function logChanges(changed, source) {
    if (!changed.length) return;
    state.statLog.push({
      day: state.day, slot: slotLabel(), place: state.place,
      source: source, changed: changed
    });
    if (state.statLog.length > 80) state.statLog.shift();
  }

  function numRange(def) {
    var lo = def.min != null ? def.min : (rules().clamp ? rules().clamp[0] : 0);
    var hi = def.max != null ? def.max : (rules().clamp ? rules().clamp[1] : 100);
    return [lo, hi];
  }

  /* 兼容旧调用方的来源参数：已知角色映射；其余（如“手动修改”“事件：xxx”）按受信任的 system 处理 */
  function legacyRole(source) {
    var s = String(source == null ? "" : source);
    if (["system", "story", "scheduler", "event", "action"].indexOf(s) >= 0) return s;
    return "system";
  }

  /* 唯一改【玩家数值】的入口（兼容包装）：仍按旧规则夹取范围，实际写入转发 WorldState 并记历史。
   * 只接受 rules.playerStats 里声明过、且 type 是 number 的字段；来源不明的键会被拒绝并记录日志。 */
  function applyStats(delta, source, opts) {
    if (!delta) return [];
    if (!state) return [];
    if (!state.playerStats) state.playerStats = defaultPlayerStats();
    var changed = [];
    var effects = [];

    Object.keys(delta).forEach(function (key) {
      var def = playerDef(key);
      if (!def || (def.type || "number") !== "number") {
        console.warn("未知的玩家数值字段被忽略：", key, "来源：", source);
        return;
      }
      var inc = Number(delta[key]);
      if (!isFinite(inc)) return;
      var range = numRange(def);
      var before = Number(state.playerStats[key]) || 0;
      var after = clamp(before + inc, range[0], range[1]);
      if (after === before) return;
      changed.push({ scope: "player", key: key, before: before, after: after, source: source });
      effects.push({ path: "player." + key, operation: "set", value: after });
    });

    if (effects.length && window.Game && Game.WorldState && Game.WorldState.applyEffects) {
      Object.keys(delta).forEach(function (key) { if (playerDefs()[key]) Game.WorldState.ensureLegacyPlayerField(key); });
      var ctx = Object.assign({}, opts || {}, {
        state: state,
        source: (opts && opts.role && legacyRole(opts.role)) || legacyRole(source),
        reason: (opts && opts.reason) || ("数值变化（" + (source || "system") + "）"),
        save: false
      });
      var res = Game.WorldState.applyEffects(effects, ctx);
      if (!res.ok) {
        console.warn("玩家数值更新被世界状态拒绝：", res.error && res.error.message);
        return [];
      }
    } else if (effects.length) {
      effects.forEach(function (e) { state.playerStats[e.path.slice("player.".length)] = e.value; });
    }
    logChanges(changed, source);
    return changed;
  }

  /* 唯一改【角色关系数值】的入口（兼容包装）：deltas 形如 { colleague: { affection: +2, trust: +1 } }。 */
  function applyCharStats(deltas, source, opts) {
    if (!deltas) return [];
    if (!state) return [];
    if (!state.charStats) state.charStats = defaultCharStats();
    var changed = [];
    var effects = [];

    Object.keys(deltas).forEach(function (cid) {
      var char = charById(cid);
      if (!char) {
        console.warn("未知角色，关系数值被忽略：", cid, "来源：", source);
        return;
      }
      var delta = deltas[cid] || {};
      if (!state.charStats[cid]) state.charStats[cid] = {};
      Object.keys(delta).forEach(function (key) {
        var def = charDef(key);
        if (!def || (def.type || "number") !== "number") {
          console.warn("未知的角色数值字段被忽略：", key, "来源：", source);
          return;
        }
        var inc = Number(delta[key]);
        if (!isFinite(inc)) return;
        var range = numRange(def);
        var before = Number(state.charStats[cid][key]) || 0;
        var after = clamp(before + inc, range[0], range[1]);
        if (after === before) return;
        changed.push({ scope: "character", charId: cid, key: key, before: before, after: after, source: source });
        effects.push({ path: "relationship[" + cid + "]." + key, operation: "set", value: after });
      });
    });

    if (effects.length && window.Game && Game.WorldState && Game.WorldState.applyEffects) {
      Object.keys(deltas).forEach(function (cid) {
        Object.keys(deltas[cid] || {}).forEach(function (key) {
          if (charDef(key)) Game.WorldState.ensureLegacyCharField(key);
        });
      });
      var ctx = Object.assign({}, opts || {}, {
        state: state,
        source: (opts && opts.role && legacyRole(opts.role)) || legacyRole(source),
        reason: (opts && opts.reason) || ("关系数值变化（" + (source || "system") + "）"),
        save: false
      });
      var res = Game.WorldState.applyEffects(effects, ctx);
      if (!res.ok) {
        console.warn("角色关系数值更新被世界状态拒绝：", res.error && res.error.message);
        return [];
      }
    } else if (effects.length) {
      effects.forEach(function (e) {
        var mm = /^relationship\[([^\]]+)\]\.(.+)$/.exec(e.path);
        if (mm) {
          if (!state.charStats[mm[1]]) state.charStats[mm[1]] = {};
          state.charStats[mm[1]][mm[2]] = e.value;
        }
      });
    }
    logChanges(changed, source);
    return changed;
  }

  function normalizePlayerStatInput(key, value) {
    var def = playerDef(key);
    if (!def) return { ok: false, reason: "没有这个玩家数值：" + key };
    var type = def.type || "number";
    var after;
    if (type === "number") {
      after = Number(value);
      if (!isFinite(after)) return { ok: false, reason: statLabel(key) + " 要填数字" };
      var range = numRange(def);
      after = clamp(after, range[0], range[1]);
    } else if (type === "text") {
      after = String(value == null ? "" : value).trim();
    } else if (type === "tags") {
      if (Array.isArray(value)) after = value.map(function (x) { return String(x).trim(); }).filter(Boolean);
      else after = String(value == null ? "" : value).split(/[、,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
    } else if (type === "bool") {
      after = value === true || value === "true" || value === 1 || value === "1";
    } else {
      after = value;
    }
    return { ok: true, after: after };
  }

  function normalizeWorldFieldInput(fieldId, value) {
    if (!window.Game || !Game.WorldState || !Game.WorldState.hasField(fieldId)) {
      return { ok: false, reason: "没有这个世界状态字段：" + fieldId };
    }
    var f = Game.WorldState.getField(fieldId);
    var t = f.type, after;
    if (t === "number" || t === "integer") {
      after = Number(value);
      if (!isFinite(after)) return { ok: false, reason: (f.name || fieldId) + " 要填数字" };
      if (t === "integer" && Math.floor(after) !== after) return { ok: false, reason: (f.name || fieldId) + " 要填整数" };
    } else if (t === "boolean") {
      after = value === true || value === "true" || value === 1 || value === "1";
    } else if (t === "enum") {
      after = value;
      if (!f.options || f.options.indexOf(after) < 0) {
        var matched = false;
        for (var i = 0; f.options && i < f.options.length; i++) {
          if (String(f.options[i]) === String(value)) { after = f.options[i]; matched = true; break; }
        }
        if (!matched) return { ok: false, reason: (f.name || fieldId) + " 的取值不在可选范围内" };
      }
    } else if (t === "array") {
      if (Array.isArray(value)) after = value.slice();
      else after = String(value == null ? "" : value).split(/[、,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (f.itemType === "number" || f.itemType === "integer") {
        after = after.map(function (x) { return Number(x); });
        for (var j = 0; j < after.length; j++) {
          if (!isFinite(after[j])) return { ok: false, reason: (f.name || fieldId) + " 只能填数字" };
          if (f.itemType === "integer" && Math.floor(after[j]) !== after[j]) return { ok: false, reason: (f.name || fieldId) + " 只能填整数" };
        }
      }
      if (f.itemOptions) {
        for (var k = 0; k < after.length; k++) {
          if (f.itemOptions.indexOf(after[k]) < 0) return { ok: false, reason: (f.name || fieldId) + " 的取值不在可选范围内" };
        }
      }
    } else if (t === "string" || t === "date" || t === "time") {
      after = String(value == null ? "" : value).trim();
    } else {
      return { ok: false, reason: "该字段类型暂不支持在档案中直接编辑：" + t };
    }
    return { ok: true, field: f, after: after };
  }

  /* 「我的档案」批量保存：先全部校验，再作为一次 WorldState 事务提交（要么全成，要么全不变）。
   * 条目可用 { key, value }（旧 rules.playerStats），也可用 { fieldId, value }（WorldState 玩家字段）。 */
  function setPlayerStatsBatch(updates, source) {
    if (!state) return { ok: false, reason: "没有可用的游戏状态" };
    if (!state.playerStats) state.playerStats = defaultPlayerStats();
    var label = source || "手动修改";
    var list = Array.isArray(updates) ? updates : [];
    var changed = [];
    var effects = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      if (it.fieldId) {
        var wf = normalizeWorldFieldInput(it.fieldId, it.value);
        if (!wf.ok) return { ok: false, reason: wf.reason };
        var wget = window.Game && Game.WorldState ? Game.WorldState.get(it.fieldId, { state: state }) : { ok: false };
        var wb = wget.ok ? wget.value : wf.field.default;
        if (JSON.stringify(wb) === JSON.stringify(wf.after)) continue;
        changed.push({ scope: "worldState", fieldId: it.fieldId, path: it.fieldId, before: wb, after: wf.after, source: label });
        effects.push({ path: it.fieldId, operation: "set", value: wf.after });
        continue;
      }
      var key = it.key;
      var norm = normalizePlayerStatInput(key, it.value);
      if (!norm.ok) return { ok: false, reason: norm.reason };
      var before = state.playerStats[key];
      if (JSON.stringify(before) === JSON.stringify(norm.after)) continue;
      changed.push({ scope: "player", key: key, before: before, after: norm.after, source: label });
      effects.push({
        path: key === "outfit" ? "player.outfit.legacyText" : "player." + key,
        operation: "set", value: norm.after
      });
    }
    if (!changed.length) return { ok: true, changed: [] };
    if (window.Game && Game.WorldState && Game.WorldState.applyEffects) {
      changed.forEach(function (c) {
        if (c.scope === "player" && c.key !== "outfit" && Game.WorldState.ensureLegacyPlayerField) Game.WorldState.ensureLegacyPlayerField(c.key);
      });
      var res = Game.WorldState.applyEffects(effects, {
        state: state, source: legacyRole(source), reason: "手动修改（" + label + "）", save: false
      });
      if (!res.ok) return { ok: false, reason: res.error && res.error.message ? res.error.message : "保存失败" };
    } else {
      changed.forEach(function (c) { if (c.scope === "player") state.playerStats[c.key] = c.after; });
    }
    logChanges(changed, label);
    return { ok: true, changed: changed };
  }

  /* 手动设置单个玩家数值（兼容旧接口；内部走批量事务） */
  function setPlayerStat(key, value, source) {
    var res = setPlayerStatsBatch([{ key: key, value: value }], source);
    if (!res.ok) return { ok: false, reason: res.reason };
    if (!res.changed.length) return { ok: true, changed: false };
    var c = res.changed[0];
    return { ok: true, changed: true, before: c.before, after: c.after };
  }

  /* 一次读出所有角色的关系数值（界面「我的档案」/调试面板用） */
  function charStatsOf(charId) {
    if (!state || !state.charStats) return {};
    return state.charStats[charId] || {};
  }

  /* ---- 时间 / 地点 ---- */

  function slotName() { return SLOTS[state.slotIndex]; }
  function slotLabel() { return SLOT_LABEL[SLOTS[state.slotIndex]]; }
  function absSlot() { return state.day * 3 + state.slotIndex; }

  function placeById(id) {
    var list = GameData.places;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function placeName(id) {
    var p = placeById(id);
    return p ? p.name : id;
  }

  function rawCharById(id) {
    var list = (window.GameData && GameData.characters) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  /* ---- 原生酒馆 Character Card V2：默认卡 + 玩家修改 / 导入卡 ---- */

  function isBuiltinChar(id) { return !!rawCharById(id); }

  function isCustomChar(id) {
    return !isBuiltinChar(id) && !!(state && state.charCards && state.charCards[id]);
  }

  function migrateLegacyCharOverrides(p) {
    if (!p.charOverrides || typeof p.charOverrides !== "object") return;
    Object.keys(p.charOverrides).forEach(function (id) {
      var ov = p.charOverrides[id];
      if (!ov || typeof ov !== "object") return;
      var base = rawCharById(id);
      var card = (p.charCards && p.charCards[id]) ? Game.CCard.normalize(p.charCards[id]) : (base ? Game.CCard.normalize(base) : null);
      if (!card) return;
      var d = card.data, ext = d.extensions.shiguang;
      if (typeof ov.name === "string" && ov.name.trim()) d.name = ov.name.trim();
      if (typeof ov.identity === "string") d.description = ov.identity;
      else if (typeof ov.persona === "string") d.description = ov.persona;
      if (typeof ov.personality === "string") d.personality = ov.personality;
      ["secrets", "relation", "voice", "worldStyle", "phoneStyle"].forEach(function (k) {
        if (typeof ov[k] === "string") ext[k] = ov[k];
      });
      if (ov.examples && typeof ov.examples === "object") {
        if (Array.isArray(ov.examples.world)) d.mes_example = ov.examples.world.map(String).filter(Boolean).join("\n<START>\n");
        if (Array.isArray(ov.examples.phone)) ext.phoneExamples = ov.examples.phone.map(String).filter(Boolean);
      }
      if (typeof ov.speakPriority === "number" && isFinite(ov.speakPriority)) ext.speakPriority = ov.speakPriority;
      p.charCards[id] = Game.CCard.toStandard(card);
    });
    delete p.charOverrides;
  }

  function normalizeCharCards(p) {
    var cards = (p.charCards && typeof p.charCards === "object") ? p.charCards : {};
    var next = {};
    Object.keys(cards).forEach(function (id) {
      if (!id || !cards[id] || typeof cards[id] !== "object") return;
      next[id] = Game.CCard.toStandard(cards[id]);
      if (/^c(\d+)$/.test(id)) {
        var n = parseInt(id.slice(1), 10);
        if (isFinite(n) && n > (p.charSeq || 0)) p.charSeq = n;
      }
    });
    p.charCards = next;
  }

  function isNarratorCharId(id) {
    return id === "narrator" || id === "narrator.system";
  }

  function isReservedCharId(id) {
    return id === "player" || isNarratorCharId(id);
  }

  // 旁白只读虚拟卡：可供 Presentation/UI 取名字/头像占位，但不在角色注册表里，也不能被导入/修改/删除
  function narratorChar() {
    var id = (Game.Narrator && Game.Narrator.id) || "narrator.system";
    var name = (Game.Narrator && Game.Narrator.name) || "旁白";
    var card = Game.CCard.normalize({
      data: {
        name: name,
        description: "叙事旁白（系统内置特殊身份，不可编辑、不可删除、不可导入覆盖）。",
        extensions: { shiguang: { speakPriority: 0 } }
      }
    });
    return Object.freeze(Game.CCard.attachView(card, id));
  }

  // 当前生效的角色卡：玩家 / 导入的卡优先，否则用 data/characters.js 的默认卡
  function charById(id) {
    if (!id) return null;
    if (isNarratorCharId(id)) return narratorChar();
    var stored = state && state.charCards && state.charCards[id];
    var card = stored ? Game.CCard.normalize(stored) : (rawCharById(id) ? Game.CCard.normalize(rawCharById(id)) : null);
    if (!card) return null;
    return Game.CCard.attachView(card, id);
  }

  function allCharIds() {
    var ids = ((window.GameData && GameData.characters) || []).map(function (c) { return c.id; });
    var seen = {};
    ids.forEach(function (id) { seen[id] = true; });
    Object.keys((state && state.charCards) || {}).forEach(function (id) {
      if (isReservedCharId(id)) return;
      if (!seen[id]) { seen[id] = true; ids.push(id); }
    });
    return ids;
  }

  // 所有角色（带玩家修改 / 导入）——界面和提示词拼装统一走这里
  function allChars() {
    return allCharIds().map(function (id) { return charById(id); }).filter(Boolean);
  }

  function charName(id) {
    if (id === "player") return "你";
    if (isNarratorCharId(id)) return (Game.Narrator && Game.Narrator.name) || "旁白";
    var c = charById(id);
    return c ? Game.CCard.nameOf(c) : id;
  }

  function ensureCharStats(p, id) {
    if (!p.charStats || typeof p.charStats !== "object") p.charStats = {};
    if (!p.charStats[id] || typeof p.charStats[id] !== "object") p.charStats[id] = {};
    var one = p.charStats[id];
    charKeys().forEach(function (k) {
      var def = charDefs()[k] || {};
      var n = Number(one[k]);
      if (one[k] == null || one[k] === "" || !isFinite(n)) n = defaultValFor(def);
      var lo = def.min != null ? def.min : (rules().clamp ? rules().clamp[0] : 0);
      var hi = def.max != null ? def.max : (rules().clamp ? rules().clamp[1] : 100);
      one[k] = Math.max(lo, Math.min(hi, n));
    });
  }

  /* 保存角色卡修改：标准字段写进 data.*，游戏扩展字段写进 data.extensions.shiguang.*。
   * data/characters.js 的默认值不被原地改；和默认卡完全一致时删除存档覆盖。 */
  function saveChar(id, patch) {
    if (isNarratorCharId(id)) return { ok: false, reason: "旁白是内置特殊身份，不能修改" };
    var cur = charById(id);
    if (!cur) return { ok: false, reason: "没有这个角色" };
    patch = patch || {};
    var card = Game.CCard.normalize(cur);
    var data = card.data, ext = data.extensions.shiguang;

    if ("name" in patch) {
      var name = String(patch.name == null ? "" : patch.name).trim();
      if (!name) return { ok: false, reason: "角色名字不能为空" };
      if (name.length > 40) return { ok: false, reason: "角色名字太长了（最多 40 字）" };
      data.name = name;
    }

    // 兼容旧调用：identity / persona 当作 description
    if (!("description" in patch) && "identity" in patch) patch.description = patch.identity;
    if (!("description" in patch) && "persona" in patch) patch.description = patch.persona;

    var standardText = ["description", "personality", "scenario", "first_mes", "mes_example", "system_prompt", "post_history_instructions", "creator", "character_version", "creator_notes"];
    var labels = {
      description: "描述（身份与背景）", personality: "性格", scenario: "场景", first_mes: "开场白",
      mes_example: "对话示例", system_prompt: "系统提示", post_history_instructions: "历史后指令",
      creator: "作者", character_version: "角色版本", creator_notes: "作者备注"
    };
    for (var fi = 0; fi < standardText.length; fi++) {
      var k = standardText[fi];
      if (!(k in patch)) continue;
      var val = String(patch[k] == null ? "" : patch[k]).replace(/\r\n?/g, "\n").trim();
      var lim = CARD_FIELD_LIMITS[k] || 4000;
      if (val.length > lim) return { ok: false, reason: (labels[k] || k) + "太长了（最多 " + lim + " 字）" };
      data[k] = val;
    }

    var extText = ["secrets", "relation", "voice", "worldStyle", "phoneStyle"];
    var extLabels = { secrets: "秘密", relation: "对玩家的关系", voice: "语言风格核心", worldStyle: "大世界表达补充", phoneStyle: "微信短消息习惯" };
    for (var ei = 0; ei < extText.length; ei++) {
      var ek = extText[ei];
      if (!(ek in patch)) continue;
      var ev = String(patch[ek] == null ? "" : patch[ek]).replace(/\r\n?/g, "\n").trim();
      var elim = EXT_FIELD_LIMITS[ek] || 4000;
      if (ev.length > elim) return { ok: false, reason: (extLabels[ek] || ek) + "太长了（最多 " + elim + " 字）" };
      ext[ek] = ev;
    }

    // 旧 examples 别名：world -> mes_example（<START> 分段），phone -> phoneExamples
    if (patch.examples && typeof patch.examples === "object") {
      if (!("mes_example" in patch) && "world" in patch.examples) {
        var w = patch.examples.world;
        var warr = Array.isArray(w) ? w : String(w == null ? "" : w).split(/\r?\n/);
        data.mes_example = warr.map(function (x) { return String(x == null ? "" : x).trim(); }).filter(Boolean).join("\n<START>\n");
      }
      if (!("phoneExamples" in patch) && "phone" in patch.examples) patch.phoneExamples = patch.examples.phone;
    }

    if ("phoneExamples" in patch) {
      var pe = patch.phoneExamples;
      var arr = Array.isArray(pe) ? pe : String(pe == null ? "" : pe).split(/\r?\n/);
      arr = arr.map(function (x) { return String(x == null ? "" : x).trim(); }).filter(Boolean);
      if (arr.length > EXAMPLE_MAX) return { ok: false, reason: "微信示例最多 " + EXAMPLE_MAX + " 条" };
      for (var ai = 0; ai < arr.length; ai++) {
        if (arr[ai].length > EXAMPLE_LEN) return { ok: false, reason: "微信示例第 " + (ai + 1) + " 条太长了（最多 " + EXAMPLE_LEN + " 字）" };
      }
      ext.phoneExamples = arr;
    }

    if ("alternate_greetings" in patch) {
      var ag = patch.alternate_greetings;
      var agArr = Array.isArray(ag) ? ag : String(ag == null ? "" : ag).split(/\r?\n/);
      agArr = agArr.map(function (x) { return String(x == null ? "" : x).trim(); }).filter(Boolean);
      if (agArr.length > 20) return { ok: false, reason: "备用开场白最多 20 条" };
      for (var gi = 0; gi < agArr.length; gi++) {
        if (agArr[gi].length > 4000) return { ok: false, reason: "备用开场白第 " + (gi + 1) + " 条太长了（最多 4000 字）" };
      }
      data.alternate_greetings = agArr;
    }

    if ("tags" in patch) {
      var tg = patch.tags;
      var tArr = Array.isArray(tg) ? tg : String(tg == null ? "" : tg).split(/[,，、\n]/);
      tArr = tArr.map(function (x) { return String(x == null ? "" : x).trim(); }).filter(Boolean).slice(0, 50);
      data.tags = tArr;
    }

    if ("speakPriority" in patch) {
      var sp = Number(patch.speakPriority);
      if (!isFinite(sp)) return { ok: false, reason: "开口优先级要填数字" };
      ext.speakPriority = Math.max(0, Math.min(100, sp));
    }

    if ("schedule" in patch) {
      var sch = patch.schedule;
      if (!sch || typeof sch !== "object") return { ok: false, reason: "日程格式不对" };
      var nextSchedule = Object.assign({}, ext.schedule || {});
      var badPlace = "";
      ["morning", "noon", "evening"].forEach(function (slot) {
        if (!(slot in sch)) return;
        var pid = sch[slot] == null ? "" : String(sch[slot]).trim();
        if (pid && !placeById(pid)) badPlace = pid;
        nextSchedule[slot] = pid || null;
      });
      if (badPlace) return { ok: false, reason: "日程地点不存在：" + badPlace };
      ext.schedule = {
        morning: nextSchedule.morning || null,
        noon: nextSchedule.noon || null,
        evening: nextSchedule.evening || null
      };
    }

    if ("renderRules" in patch) {
      ext.renderRules = Array.isArray(patch.renderRules) ? Game.CCard.clone(patch.renderRules) : [];
    }

    var stored = Game.CCard.toStandard(card);
    var def = rawCharById(id);
    var sameAsDefault = def && JSON.stringify(stored) === JSON.stringify(Game.CCard.toStandard(def));
    if (!state.charCards) state.charCards = {};
    if (sameAsDefault) delete state.charCards[id];
    else state.charCards[id] = stored;
    return { ok: true, char: charById(id) };
  }

  function resetChar(id) {
    if (isNarratorCharId(id)) return { ok: false, reason: "旁白是内置特殊身份，不能重置或删除" };
    if (!charById(id)) return { ok: false, reason: "没有这个角色" };
    if (isCustomChar(id)) return { ok: false, reason: "导入的角色没有默认卡可恢复；可以直接编辑，或重新导入覆盖它" };
    if (state.charCards) delete state.charCards[id];
    return { ok: true, char: charById(id) };
  }

  function baseChar(id) {
    var def = rawCharById(id);
    return def ? Game.CCard.attachView(Game.CCard.normalize(def), id) : null;
  }

  function exportCharCard(id) {
    var c = charById(id);
    return c ? Game.CCard.toStandard(c) : null;
  }

  function findCharByName(name) {
    var target = String(name == null ? "" : name).trim();
    if (!target) return null;
    var list = allChars();
    for (var i = 0; i < list.length; i++) {
      if (Game.CCard.nameOf(list[i]) === target) return list[i];
    }
    return null;
  }

  function nextCharId() {
    if (!state.charCards) state.charCards = {};
    if (typeof state.charSeq !== "number" || !isFinite(state.charSeq)) state.charSeq = 0;
    var id;
    do {
      state.charSeq += 1;
      id = "c" + state.charSeq;
    } while (isBuiltinChar(id) || state.charCards[id]);
    return id;
  }

  /* 导入酒馆角色卡：targetId 有值 = 覆盖该角色；否则新建一个角色 */
  function importCharCard(card, opts) {
    opts = opts || {};
    if (opts.targetId && isReservedCharId(String(opts.targetId))) {
      return { ok: false, reason: "不能导入或覆盖内置/保留角色：" + String(opts.targetId) };
    }
    var std;
    try { std = Game.CCard.toStandard(card); }
    catch (e) { return { ok: false, reason: (e && e.message) || "角色卡格式不对" }; }
    if (!std.data.name) return { ok: false, reason: "角色卡缺少名字" };
    var id = opts.targetId ? String(opts.targetId) : nextCharId();
    if (!state.charCards) state.charCards = {};
    state.charCards[id] = std;
    ensureCharStats(state, id);
    return { ok: true, id: id, char: charById(id) };
  }

  function charAvatar(id) {
    return (state && state.charAvatars && state.charAvatars[id]) || "";
  }

  function setCharAvatar(id, dataUrl) {
    if (isNarratorCharId(id)) return { ok: false, reason: "旁白使用内置样式，不能设置头像" };
    if (!charById(id)) return { ok: false, reason: "没有这个角色" };
    var url = String(dataUrl || "");
    if (!/^data:image\//i.test(url)) return { ok: false, reason: "头像需要是图片（data:image/...）" };
    if (url.length > 2500000) return { ok: false, reason: "头像图片太大了（请选小一点的图片）" };
    if (!state.charAvatars) state.charAvatars = {};
    state.charAvatars[id] = url;
    return { ok: true };
  }

  function resetCharAvatar(id) {
    if (isNarratorCharId(id)) return { ok: false, reason: "旁白使用内置样式，不能重置头像" };
    if (state.charAvatars) delete state.charAvatars[id];
    return { ok: true };
  }

  // 此刻在场的人：按角色扩展区里的时段日程算，不是谁说了算
  function presentChars() {
    var slot = slotName();
    return allChars().filter(function (c) {
      var sg = Game.CCard.shiguang(c);
      return sg.schedule && sg.schedule[slot] === state.place;
    });
  }

  function presentIds() {
    return presentChars().map(function (c) { return c.id; });
  }

  /* ---- 导出 / 导入 ---- */

  function exportObject() {
    var copy = JSON.parse(JSON.stringify(state));
    // 密钥永远不进入导出文件
    if (copy.settings) copy.settings.apiKey = "";
    copy.exportedAt = new Date().toISOString();
    return copy;
  }

  function importObject(obj) {
    if (!obj || (obj.version !== 1 && obj.version !== 2 && obj.version !== 3 && obj.version !== 4 && obj.version !== 5 && obj.version !== SAVE_VERSION)) {
      throw new Error("存档格式不对：需要 version 1 / 2 / 3 / 4 / 5 / " + SAVE_VERSION);
    }
    if (obj.version === 1) obj = migrateFromV1(obj);
    obj = normalize(obj);
    var keepKey = state && state.settings ? state.settings.apiKey : "";
    if (obj.settings) {
      obj.settings.apiKey = keepKey; // 保留本机密钥
      var baseSettings = fresh().settings;
      Object.keys(baseSettings).forEach(function (k) { if (!(k in obj.settings)) obj.settings[k] = baseSettings[k]; });
    }
    state = obj;
    save();
    return state;
  }

  return {
    SLOTS: SLOTS,
    SLOT_LABEL: SLOT_LABEL,
    SAVE_KEY: SAVE_KEY_LEGACY,
    SAVE_VERSION: SAVE_VERSION,
    MAX_CALLS: MAX_CALLS,
    get: get,
    fresh: fresh,
    replace: replace,
    load: load,
    save: save,
    retrySave: retrySave,
    allowSaveAfterRecovery: allowSaveAfterRecovery,
    flush: flush,
    saveError: saveError,
    onSaveError: onSaveError,
    loadInfo: function () { return { migratedFromV1: loadInfo.migratedFromV1, source: loadInfo.source, error: loadInfo.error, saveBlocked: loadInfo.saveBlocked }; },
    reset: reset,
    applyStats: applyStats,
    applyCharStats: applyCharStats,
    setPlayerStat: setPlayerStat,
    setPlayerStatsBatch: setPlayerStatsBatch,
    charStatsOf: charStatsOf,
    statLabel: statLabel,
    playerDef: playerDef,
    charDef: charDef,
    playerKeys: playerKeys,
    charKeys: charKeys,
    allChars: allChars,
    allCharIds: allCharIds,
    baseChar: baseChar,
    rawCharById: rawCharById,
    isCustomChar: isCustomChar,
    isBuiltinChar: isBuiltinChar,
    isReservedCharId: isReservedCharId,
    isNarratorCharId: isNarratorCharId,
    saveChar: saveChar,
    resetChar: resetChar,
    exportCharCard: exportCharCard,
    importCharCard: importCharCard,
    findCharByName: findCharByName,
    charAvatar: charAvatar,
    setCharAvatar: setCharAvatar,
    resetCharAvatar: resetCharAvatar,
    slotName: slotName,
    slotLabel: slotLabel,
    absSlot: absSlot,
    placeById: placeById,
    placeName: placeName,
    charById: charById,
    charName: charName,
    presentChars: presentChars,
    presentIds: presentIds,
    exportObject: exportObject,
    importObject: importObject
  };
})();
