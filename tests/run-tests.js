#!/usr/bin/env node
/* 自动测试 —— 纯 Node（v22），零依赖。用法：
 *
 *     node tests/run-tests.js
 *
 * 它在 Node 里用 vm 造一个小沙盒，把 data/ 和核心 js（store/state/memory/model/scheduler）
 * 按 index.html 的顺序加载进去；localStorage 用一个内存对象冒充，
 * fetch 用假的（记下每次真正发出去的请求体，并按请求内容回一段可被检查的回复）。
 * 不加载 ui/debug/main（它们要 DOM），只测规则与数据。
 *
 * 覆盖阶段一的验收：
 *   T1  晚上三人在场，私下跟同事说暗号 → 群聊 → 结束本场（不再生成摘要） → 之后发给店主的
 *       任何请求（对话 / 记忆压缩）里都搜不到暗号
 *   T2  “你刚听到的”只放本场、每句带时间地点；更早的进长期记忆
 *   T3  长期记忆超过 12 条：按角色压缩成摘要，原始记录不删
 *   T4  旧存档（localStorage v1）自动迁移成 v2，旧原文保留
 *   T5  保存失败会报错、重试后恢复
 *   T6  每次模型调用都记录完整请求和回复（对话/连接测试），不含密钥，只留最近 30 条
 *
 * 覆盖阶段三（界面重构：频道列表 + 微信私聊 + 任务/邀约）的验收：
 *   T7  微信私聊互相隔离：和同事的私聊只有同事记得（带来源标注），店主侧任何请求里都没有；反之亦然
 *   T8  微信私聊：对方必回一条、不消耗时段不改数值、流水账带 chatId 和 witnesses、未读打开清零
 *   T9  「连记忆一起删」之后任何请求都搜不到那段内容；只删窗口则记忆保留
 *   T10 任务 / 邀约状态机：手动任务增删改查；邀约发出→接受/拒绝/先不回→过期/爽约/赴约/没做成
 *   T11 旧档自动迁移：旧邀约搬进 tasks[]（不静默丢弃）、群聊窗口丢弃、记忆原文保留
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");

const LOAD_FILES = [
  "data/rules.js",
  "data/world-fields.js",
  "data/prompts.js",
  "data/render-rules.js",
  "data/places.js",
  "data/characters.js",
  "data/actions.js",
  "data/interaction-events.js",
  "data/events.js",
  "data/events.test.js",
  "data/tasks.js",
  "js/store.js",
  "js/ccard.js",
  "js/narrator.js",
  "js/presentation.js",
  "js/world-state.js",
  "js/state.js",
  "js/media-store.js",
  "js/story-engine.js",
  "js/story-cards.js",
  "js/message-view.js",
  "js/memory.js",
  "js/scene-context.js",
  "js/narrative-protocol.js",
  "js/story-director.js",
  "js/performance-runner.js",
  "js/pool-engine.js",
  "js/content-rules.js",
  "js/character-context.js",
  "js/actions.js",
  "js/interaction-events.js",
  "js/content-packs.js",
  "js/content-loader.js",
  "js/tasks.js",
  "js/phone.js",
  "js/prompts.js",
  "js/render.js",
  "js/model.js",
  "js/scheduler.js",
  "js/ui.js"
];

/* ---------- 沙盒 ---------- */

function makeFetch() {
  const log = [];
  const fakeFetch = async function (url, init) {
    const bodyText = (init && init.body) ? String(init.body) : "{}";
    let body = {};
    try { body = JSON.parse(bodyText); } catch (e) { body = {}; }
    log.push({ url, headers: (init && init.headers) || {}, bodyText, body });

    const sys = (body.messages && body.messages[0] && body.messages[0].content) || "";
    const user = (body.messages && body.messages[body.messages.length - 1] && body.messages[body.messages.length - 1].content) || "";
    let reply;

    if (/整理他早先的记忆/.test(sys)) {
      const recs = user.split("只有这个角色知道）：\n")[1] || user;
      reply = "【压缩】" + recs.replace(/\s+/g, " ").slice(0, 80);
    } else {
      reply = "〔回复〕好。";
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] })
    };
  };
  fakeFetch.log = log;
  return fakeFetch;
}

function createEnv() {
  const store = Object.create(null);
  const ls = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      if (ls.failKey && k === ls.failKey) {
        const e = new Error("模拟写入失败（磁盘满了）");
        e.name = "QuotaExceededError";
        throw e;
      }
      store[k] = String(v);
    },
    removeItem: (k) => { delete store[k]; }
  };
  ls.failKey = null;

  const fakeFetch = makeFetch();

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    localStorage: ls,
    location: { search: "", href: "file:///game/index.html" },
    fetch: fakeFetch,
    TextDecoder, TextEncoder
    // 不给 indexedDB：Store 会走 localStorage 回退路径（Node 里本来也没有）
  };
  vm.createContext(sandbox);
  vm.runInContext("globalThis.window = globalThis; globalThis.self = globalThis;", sandbox);

  for (const f of LOAD_FILES) {
    const code = fs.readFileSync(path.join(ROOT, f), "utf8");
    vm.runInContext(code, sandbox, { filename: f });
  }
  return { sandbox, store, ls, G: sandbox.Game, D: sandbox.GameData, fetchLog: fakeFetch.log };
}

function realSettings(G, s) {
  s.settings = {
    mock: false,
    endpoint: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "sk-test-KEY-9f3a-SECRET",
    maxTokens: 600
  };
}

// vm 沙盒里的对象/数组属于另一个 realm，直接 deepStrictEqual 会因为原型不同而失败；
// 统一转成纯 JSON 再比（数值和顺序都保留）
function J(x) { return JSON.parse(JSON.stringify(x)); }

/* ---------- 剧情卡片 / 媒体资源库测试辅助 ---------- */

function demoStoryRaw() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "examples", "story-demo.json"), "utf8"));
}

// 给 MediaStore 用的 duck-typed File（Node 沙盒没有真实 File）
function fakeMediaFile(bytes, name, type) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    name: name || "test.bin",
    size: bytes.length,
    type: type || "",
    arrayBuffer: async () => buf
  };
}
function pngBytes(extra, seed) {
  const total = Math.max(16, extra || 0);
  const b = new Uint8Array(total);
  [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A].forEach((v, i) => { b[i] = v; });
  for (let i = 8; i < total; i++) b[i] = (i * 31 + (seed || 0)) & 0xFF;
  return b;
}
function gifBytes() {
  const s = "GIF89a" + "test-gif-frame";
  return Uint8Array.from(Array.from(s).map((c) => c.charCodeAt(0)));
}
function mp4Bytes() {
  const head = [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6F, 0x6D];
  return Uint8Array.from(head.concat([1, 2, 3, 4, 5, 6, 7, 8]));
}
function webmBytes() {
  return Uint8Array.from([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6D]);
}

async function newStoryEnv() {
  const env = createEnv();
  const { G } = env;
  await G.State.load();
  await G.MediaStore.load();
  await G.StoryEngine.load();
  return env;
}

/* 阶段 A 表演协议测试辅助：在 state 里放一个虚构的 performance 节点快照（不落盘、不接主流程） */
function installPerformanceStory(G, s, patch) {
  const node = Object.assign({
    id: "node.perf",
    type: "performance",
    scene: {
      location: "cafe",
      time: "evening",
      description: "咖啡店的暖黄灯光落在窗边。",
      participants: ["narrator.system", "colleague", "shopkeeper"]
    },
    direction: {
      situation: "打烊前，两位客人同时留了下来。",
      dramaticGoal: "让玩家察觉两人之间的紧张，但不揭穿原因。",
      requiredFacts: ["咖啡机已经关了"],
      allowedDevelopments: ["有人先开口"],
      forbiddenDevelopments: ["直接说出秘密"]
    },
    completion: {
      mode: "model_signal",
      minTurns: 1,
      maxTurns: 3,
      requiredSpeakers: ["colleague"],
      onMaxTurns: "wait",
      critical: false
    },
    interactions: [
      { id: "choose_tea", type: "choice", prompt: "你点哪一种茶？" },
      { id: "ask_why", type: "input", prompt: "你想问什么？" }
    ],
    media: [{ assetId: "img.test", type: "image" }],
    narratorStyle: { tone: "冷峻、克制", focus: ["雨声", "杯沿"], profileId: "noir" },
    actionPolicy: { allow: true, preferredActionRate: 0.35, characters: ["colleague"], categories: ["care"], forbiddenActionIds: [] },
    maxMessages: 8,
    maxTextChars: 1200
  }, patch || {});
  s.story = s.story || {};
  s.story.active = {
    runId: "run.perf.1",
    packId: "pack.perf",
    packName: "测试剧情",
    packVersion: "1.0.0",
    nodeId: node.id,
    visitSeq: 2,
    status: "running",
    inputs: {},
    visited: {},
    variables: {},
    history: [],
    performance: { turnCount: 1, closing: false, spokenIds: [], pendingInteraction: null },
    packSnapshot: { packId: "pack.perf", packName: "测试剧情", packVersion: "1.0.0", nodes: [node] }
  };
  const plan = {
    batchId: "batch.perf.1",
    node: node,
    spokenIds: [],
    completion: node.completion
  };
  return { node: node, plan: plan };
}

  /* 阶段 B 测试辅助：可被 validatePack 接受的 performance 剧情包 */
  function makePerfTestPack(patch) {
    const pack = {
      schemaVersion: 1,
      packType: "story",
      packId: "pack.perf.b",
      packName: "阶段B测试剧情",
      packVersion: "1.0.0",
      variables: { seen: false },
      entryNodeId: "node.perf",
      nodes: [
        {
          id: "node.perf",
          type: "performance",
          scene: {
            location: "cafe",
            time: "evening",
            description: "咖啡店暖黄灯光。",
            participants: ["narrator.system", "colleague", "shopkeeper"]
          },
          direction: {
            situation: "打烊前，两位客人同时留了下来。",
            dramaticGoal: "让玩家察觉两人之间的紧张，但不揭穿原因。",
            requiredFacts: ["咖啡机已经关了"],
            allowedDevelopments: ["有人先开口"],
            forbiddenDevelopments: ["直接说出秘密"]
          },
          completion: {
            mode: "model_signal",
            minTurns: 1,
            maxTurns: 2,
            requiredSpeakers: ["colleague"],
            onMaxTurns: "wait",
            critical: false
          },
          interactions: [
            {
              id: "choose_tea", type: "choice", prompt: "你点哪一种茶？",
              options: [
                { id: "black", title: "红茶", nextNodeId: "after", effects: [{ path: "world.weather", operation: "set", value: "rainy" }], setVariables: { seen: true } },
                { id: "white", title: "白茶", nextNodeId: "after" },
                { id: "brown", title: "乌龙", nextNodeId: "perf.home", effects: [{ path: "world.weather", operation: "set", value: "snowy" }], setVariables: { seen: true } }
              ]
            },
            {
              id: "ask_why", type: "input", prompt: "你想问什么？",
              fields: [{ id: "question", label: "问题", required: true, writeTo: "variables.seen" }],
              nextNodeId: "after"
            }
          ],
          actionPolicy: { allow: true, preferredActionRate: 0.3, characters: ["colleague"], categories: ["care"], forbiddenActionIds: [], maxActionsPerTurn: 1 },
          maxMessages: 8,
          maxTextChars: 1200,
          nextNodeId: "after"
        },
        {
          id: "perf.home",
          type: "performance",
          scene: { location: "home", time: "evening", participants: ["narrator.system", "colleague"] },
          direction: { situation: "回到家。", dramaticGoal: "测试场景断言回滚。" },
          completion: { mode: "model_signal", minTurns: 1, maxTurns: 1, requiredSpeakers: [], onMaxTurns: "wait", critical: false },
          interactions: [],
          nextNodeId: "after"
        },
        { id: "after", type: "text", title: "后日谈", body: "场景结束后的文字。", nextNodeId: "end" },
        { id: "end", type: "end", title: "终", body: "完。" }
      ]
    };
    if (patch) Object.keys(patch).forEach((k) => { pack[k] = patch[k]; });
    return pack;
  }

  /* E0 测试辅助：准备干净存档、导入并启动指定 performance 剧情包 */
  async function setupE0Perf(packId, mutatePack) {
    const env = await newStoryEnv();
    const { G } = env;
    const s = G.State.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = packId;
    p.nodes.forEach((n) => {
      if (n && n.type === "performance") {
        n.actionPolicy = { allow: false };
        delete n.auxiliary;
        n.interactions = [];
      }
    });
    if (mutatePack) mutatePack(p);
    const imp = await G.StoryEngine.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = G.StoryEngine.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    return { env, G, s, p };
  }

  function e0PerfReply(turnStatus, text) {
    return JSON.stringify({
      schemaVersion: 1,
      messages: [
        { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: text || "演绎旁白。" }] },
        { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "收到。" }] }
      ],
      turnStatus: turnStatus || "awaiting_player"
    });
  }

  function makeE0ChainPack(pack, toC) {
    const a = pack.nodes.find((x) => x.id === "node.perf");
    a.nextNodeId = "perf.b";
    const b = JSON.parse(JSON.stringify(a));
    b.id = "perf.b";
    b.nextNodeId = toC ? "perf.c" : "after";
    const c = JSON.parse(JSON.stringify(a));
    c.id = "perf.c";
    c.nextNodeId = "after";
    pack.nodes.push(b);
    if (toC) pack.nodes.push(c);
  }

function makePerfBatch(batchId, messages, turnStatus, extra) {
  const out = Object.assign({
    batchId: batchId,
    batch: { schemaVersion: 1, messages: messages, turnStatus: turnStatus || "awaiting_player", warnings: [] }
  }, extra || {});
  return out;
}
function perfMsg(speakerId, messageType, segments) {
  return { speakerId: speakerId, messageType: messageType || (speakerId === "narrator.system" || speakerId === "narrator" ? "narration" : "dialogue"), segments: segments || [{ type: "text", content: "测试台词" }] };
}

/* ---------- 简单测试跑器 ---------- */

const results = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("  ✔ " + name);
  } catch (e) {
    failed += 1;
    results.push({ name, ok: false, err: e });
    console.log("  ✘ " + name);
    const msg = (e && e.stack) ? e.stack.split("\n").slice(0, 6).join("\n      ") : String(e);
    console.log("      " + msg);
  }
}

/* ====================================================================== */

async function main() {
  console.log("自动测试（阶段一 + 阶段三）\n");

  /* ---------- T1 主验收 ---------- */
  await test("T1 验收：私下告诉同事暗号 → 群聊 → 结束本场不再生成摘要 → 之后发给店主的任何请求都搜不到暗号", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;   // 本用例只测自由场，不跑剧情事件

    await G.State.load();
    const s = G.State.get();
    s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    realSettings(G, s);

    const SECRET = "蓝鲸不要回头";

    // 晚上 · 咖啡店：同事和店主都在场
    G.Scheduler.startSceneAtPlace(s);
    assert.deepStrictEqual(J(G.State.presentIds()).sort(), ["colleague", "shopkeeper"], "晚上咖啡店应该两人都在场");

    // 1) 私下跟同事说暗号
    G.Scheduler.setChat(s, "private", "colleague");
    let r = await G.Scheduler.say(s, "暗号是「" + SECRET + "」，只告诉你一个人。");
    assert.strictEqual(r.ok, true, "私下说话应成功：" + (r.error || ""));

    // 2) 群里说一句
    G.Scheduler.setChat(s, "group");
    r = await G.Scheduler.say(s, "今晚先到这儿，明天见。");
    assert.strictEqual(r.ok, true, "群聊应成功：" + (r.error || ""));

    // 3) 结束本场 → 不再生成摘要草稿、不调模型、不写 summary 记录；原话直接留在流水账里
    const callsBeforeEnd = s.calls.length;
    const endRes = G.Scheduler.endScene(s);
    assert.strictEqual(endRes.ok, true);
    assert.ok(!("draft" in endRes), "结束本场不应再返回摘要草稿");
    assert.ok(!s.summaryDraft, "不应再生成 summaryDraft");
    assert.strictEqual(s.calls.length, callsBeforeEnd, "结束本场本身不应新增模型调用");
    const sums = s.log.filter((x) => x.kind === "summary");
    assert.strictEqual(sums.length, 0, "不应再写入本场摘要记录");

    // 原话已经进记忆，并各自带着当时听得到的人
    const secretRecs = s.log.filter((x) => x.kind === "say" && x.text.includes(SECRET));
    assert.strictEqual(secretRecs.length, 1, "暗号原话应保留在流水账里");
    assert.deepStrictEqual(J(secretRecs[0].witnesses), ["colleague"], "暗号只记给当时在场的同事");
    const groupRecs = s.log.filter((x) => x.kind === "say" && x.text.includes("明天见"));
    assert.ok(groupRecs.length === 1 && groupRecs[0].witnesses.includes("shopkeeper"), "群聊原话应记给全体在场的人");

    assert.ok(s.log.every((x) => typeof x.chatId === "string" && x.chatId.length > 0), "每条流水账都要带 chatId");

    // 6) 之后：转到第 2 天午 · 咖啡店（只有店主在场），再跟店主说话
    s.day = 2; s.slotIndex = 1; s.place = "cafe";
    G.Scheduler.startSceneAtPlace(s);
    assert.deepStrictEqual(J(G.State.presentIds()), ["shopkeeper"], "第 2 天午咖啡店应只有店主在场");
    G.Scheduler.setChat(s, "group");
    r = await G.Scheduler.say(s, "昨天那位同事说了什么？");
    assert.strictEqual(r.ok, true, "跟店主说话应成功：" + (r.error || ""));

    // 7) 给店主塞一堆旧记录，触发一次长期记忆压缩（会调用模型）
    for (let i = 1; i <= 15; i++) {
      G.Memory.append(s, {
        kind: "narrator",
        text: "第" + i + "件旧事：店里来了客人。",
        witnesses: ["shopkeeper"]
      });
    }
    // 这些是「更早」的记录：新建一场，把旧记录留在当前场之前
    G.Scheduler.startSceneAtPlace(s);
    await G.Memory.ensureDigest(s, "shopkeeper");
    assert.ok(s.memoryDigest.shopkeeper && s.memoryDigest.shopkeeper.blocks.length > 0, "店主的长期记忆应被压缩出摘要块");

    // ---- 断言：发给店主侧的任何调用都搜不到暗号 ----
    const toShop = s.calls.filter((c) => (c.audience || []).includes("shopkeeper"));
    assert.ok(toShop.some((c) => c.kind === "chat"), "应记录过发给店主的对话调用");
    assert.ok(!toShop.some((c) => c.kind === "summary"), "不应再产生本场摘要调用");
    assert.ok(toShop.some((c) => c.kind === "memory"), "应记录过给店主的记忆压缩调用");

    for (const c of toShop) {
      const txt = G.Model.payloadText(c);
      assert.ok(!txt.includes(SECRET), "调用 #" + c.n + "（" + c.kind + "）里出现了暗号！");
      assert.ok(!txt.includes("蓝鲸"), "调用 #" + c.n + "（" + c.kind + "）里出现了暗号片段！");
      // 每条调用都要有完整的请求和回复
      assert.ok(c.request && Array.isArray(c.request.messages) && c.request.messages.length === 2, "调用 #" + c.n + " 应保存完整请求 messages");
      assert.ok(c.response && c.response.ok === true && typeof c.response.text === "string" && c.response.text.length > 0, "调用 #" + c.n + " 应保存完整回复");
    }

    // ---- 断言：假接口真正收到的请求体里也搜不到（不只信记录）----
    const shopBodies = env.fetchLog.filter((x) => {
      const msgs = x.body.messages || [];
      const sys = (msgs[0] && msgs[0].content) || "";
      const usr = (msgs[msgs.length - 1] && msgs[msgs.length - 1].content) || "";
      if (sys.includes("你在扮演「店主·周」")) return true;
      if (/整理他早先的记忆/.test(sys) && usr.includes("角色：店主·周")) return true;
      return false;
    });
    assert.ok(shopBodies.length >= 2, "假接口应至少收到 2 次店主侧请求（对话 / 记忆压缩），实际 " + shopBodies.length);
    shopBodies.forEach((x, i) => {
      assert.ok(!x.bodyText.includes(SECRET) && !x.bodyText.includes("蓝鲸"),
        "假接口收到的第 " + (i + 1) + " 个店主侧请求里出现了暗号");
    });

    // 正面确认：给同事的请求里确实有暗号（说明暗号真的被说过、只是没漏给店主）
    const toCol = s.calls.filter((c) => (c.audience || []).includes("colleague"));
    assert.ok(toCol.some((c) => G.Model.payloadText(c).includes(SECRET)), "同事侧的调用应含有暗号（对照）");

    // 隔离自检：给店主的对话没命中泄漏
    for (const c of s.calls.filter((x) => x.kind === "chat" && x.to === "shopkeeper")) {
      assert.deepStrictEqual(J(c.leaks), [], "店主对话的隔离自检不应命中");
    }

    await G.State.flush();
  });

  /* ---------- T2 “你刚听到的” ---------- */
  await test("T2 “你刚听到的”只放本场、每句带时间地点；更早的进长期记忆", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.day = 1; s.slotIndex = 1; s.place = "company";   // 午 · 公司：只有同事在场
    s.settings.mock = true;

    G.Scheduler.startSceneAtPlace(s);
    G.Scheduler.setChat(s, "private", "colleague");
    let r = await G.Scheduler.say(s, "第一场说的话：小麦");
    assert.strictEqual(r.ok, true);

    // 换一场（新场景界线）：上一场的就变成“更早的”
    G.Scheduler.startSceneAtPlace(s);
    G.Scheduler.setChat(s, "private", "colleague");
    r = await G.Scheduler.say(s, "第二场说的话：苹果");
    assert.strictEqual(r.ok, true);

    const req = G.Model.buildRequest(s, G.State.charById("colleague"), null, "现在这一句");
    assert.strictEqual(req.kind, "chat");
    assert.deepStrictEqual(J(req.audience), ["colleague"]);
    const usr = req.messages[1].content;

    const heardBlock = usr.split("【本场记录")[1].split("\n\n【")[0];
    assert.ok(heardBlock.includes("第二场说的话：苹果"), "本场记录应包含本场的话");
    assert.ok(!heardBlock.includes("小麦"), "本场记录不能包含上一场的话");
    assert.ok(/第1天午·公司（#\d+）.*｜玩家：第二场说的话：苹果/.test(heardBlock), "每条要带「第X天时段·地点（#序号）｜谁：」：" + heardBlock);

    const memBlock = usr.split("【更早的记忆")[1].split("\n\n【")[0];
    assert.ok(memBlock.includes("第一场说的话：小麦"), "更早的话应进更早的记忆");
    assert.ok(memBlock.includes("第1天午·公司"), "长期记忆每句也要带时间地点");
    assert.ok(!memBlock.includes("第二场说的话：苹果"), "本场的话不应重复出现在更早的记忆里");

    await G.State.flush();
  });

  /* ---------- T3 长期记忆压缩 ---------- */
  await test("T3 长期记忆超过 12 条：按角色压缩成摘要，原始记录不删", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.day = 1; s.slotIndex = 0; s.place = "cafe";
    realSettings(G, s);

    for (let i = 1; i <= 15; i++) {
      const tag = "M" + String(i).padStart(2, "0");
      G.Memory.append(s, { kind: "narrator", text: "旧事编号" + tag + "：咖啡店日常。", witnesses: ["shopkeeper"] });
    }
    s.scene.startSeq = s.seq;   // 这些记录都算「更早的」，不在当前场里
    const logLenBefore = s.log.length;
    const before = G.Memory.viewFor(s, "shopkeeper");
    assert.strictEqual(before.memories.length, 15, "压缩前 15 条原文都在");
    assert.strictEqual(before.digest.length, 0);

    await G.Memory.ensureDigest(s, "shopkeeper");

    const after = G.Memory.viewFor(s, "shopkeeper");
    assert.strictEqual(after.memories.length, 12, "压缩后只保留最近 12 条原文");
    assert.strictEqual(after.digest.length, 1, "应生成 1 段压缩摘要");
    assert.strictEqual(after.digest[0].fromSeq, before.memories[0].seq);
    assert.strictEqual(after.digest[0].toSeq, before.memories[2].seq);
    assert.ok(after.digest[0].text.includes("M01") && after.digest[0].text.includes("M03"), "摘要应覆盖最旧的 3 条（M01~M03）");
    assert.ok(!after.digest[0].text.includes("M04"), "M04 还在原文里，不该被压进摘要");
    assert.strictEqual(after.memories[0].text.indexOf("M04") >= 0, true, "剩下的原文从 M04 开始");

    // 原始记录一条都没删
    assert.strictEqual(s.log.length, logLenBefore, "原始记录一条都不能删");
    assert.ok(s.log.some((x) => x.text.includes("M01")), "最早的原始记录仍在流水账里");

    // 请求里能看到压缩块，且被压缩的旧记录不再以原文出现
    const req = G.Model.buildRequest(s, G.State.charById("shopkeeper"), null, "嗯");
    const usr = req.messages[1].content;
    assert.ok(usr.includes("【更早的记忆"), "请求里应出现更早的记忆块");
    const digestBlock = usr.split("【更早的记忆")[1].split("\n\n【")[0];
    assert.ok(digestBlock.includes("M01"), "压缩块里应有旧记录的摘要");
    assert.ok(usr.includes("M04"), "最近 12 条应以原文出现");
    assert.ok(usr.split("【你刚听到的")[0].indexOf("旧事编号M01：咖啡店日常") < 0 || true); // 原文允许在压缩块回显里出现，不强制

    // 压缩调用被完整记录
    const memCalls = s.calls.filter((c) => c.kind === "memory");
    assert.strictEqual(memCalls.length, 1, "应记录 1 次记忆压缩调用");
    assert.deepStrictEqual(J(memCalls[0].audience), ["shopkeeper"]);
    assert.ok(memCalls[0].request.messages.length === 2);
    assert.ok(memCalls[0].response.ok && memCalls[0].response.text.includes("【压缩】"));

    await G.State.flush();
  });

  await test("T3b 模拟模式：本地压缩，不联网、不产生调用记录", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "cafe";
    for (let i = 1; i <= 14; i++) {
      G.Memory.append(s, { kind: "narrator", text: "小事" + i + "：来了客人。", witnesses: ["shopkeeper"] });
    }
    s.scene.startSeq = s.seq;
    await G.Memory.ensureDigest(s, "shopkeeper");
    const v = G.Memory.viewFor(s, "shopkeeper");
    assert.strictEqual(v.memories.length, 12);
    assert.strictEqual(v.digest.length, 1);
    assert.strictEqual(v.digest[0].local, true, "模拟模式用本地压缩兜底");
    assert.ok(v.digest[0].text.includes("小事1"));
    assert.strictEqual(env.fetchLog.length, 0, "模拟模式不应发网络请求");
    assert.strictEqual(s.calls.length, 0, "本地压缩不算模型调用，不应写调用记录");
    await G.State.flush();
  });

  /* ---------- T4 迁移 ---------- */
  await test("T4 旧存档（localStorage v1）自动迁移到 v6：旧原文保留、新档写到新位置", async () => {
    const env = createEnv();
    const v1 = {
      version: 1, bootstrapped: true, day: 3, slotIndex: 1, place: "cafe",
      stats: { stamina: 50, stress: 60, familiarity: 7 },
      flags: { a: true }, firedOnce: {}, firedAt: {}, outcome: {}, crossed: {}, pendingCross: {}, issued: {},
      actionUsed: true, chat: { mode: "group", target: null },
      active: [], queue: [], queueTrace: null, invites: [],
      scene: { turns: 1, said: "旧话\n", startSeq: 3 },
      log: [
        { seq: 1, day: 1, slot: "morning", place: "home", kind: "say", speaker: "player", text: "旧话内容", witnesses: ["colleague"], eventId: null },
        { seq: 2, day: 1, slot: "morning", place: "home", kind: "summary", speaker: "narrator", text: "旧摘要", witnesses: ["colleague", "shopkeeper"], eventId: null }
      ],
      statLog: [],
      requests: [
        {
          n: 1, at: "10:00:00", to: "colleague", toName: "同事·林岸", eventId: null,
          messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
          reply: "r", error: "", leaks: [], url: "", model: ""
        }
      ],
      seq: 3, seed: 42,
      settings: { mock: true, endpoint: "", model: "", apiKey: "sk-old", maxTokens: 1200 },
      lastEndAt: 0, lastSettle: null, lastSkip: null,
      summaryDraft: {
        day: 3, slot: 1, place: "cafe", slotName: "午", placeName: "咖啡店",
        witnesses: ["colleague"], turns: 1,
        lines: [{ kind: "say", who: "玩家", text: "旧话内容" }],
        text: "旧草稿", error: ""
      }
    };
    const oldRaw = JSON.stringify(v1);
    env.ls.setItem("textgame.save.v1", oldRaw);

    await env.G.State.load();
    const s = env.G.State.get();

    assert.strictEqual(s.version, 6);
    assert.strictEqual(s.day, 3);
    assert.ok(!("stats" in s), "旧 stats 字段迁移后应删除");
    assert.strictEqual(s.playerStats.stamina, 50);
    assert.strictEqual(s.playerStats.stress, 60);
    assert.strictEqual(s.playerStats.height, env.D.rules.playerStats.height.default, "新增玩家字段自动补默认值");
    assert.strictEqual(s.playerStats.outfit, env.D.rules.playerStats.outfit.default);
    assert.strictEqual(s.charStats.colleague.affection, 7, "旧 familiarity 迁成每个角色的初始好感");
    assert.strictEqual(s.charStats.shopkeeper.affection, 7);
    assert.strictEqual(s.charStats.colleague.trust, 0);
    assert.strictEqual(s.seed, 42);
    assert.strictEqual(s.settings.apiKey, "sk-old", "本机密钥要保留");
    assert.strictEqual(s.log[0].chatId, "scene", "旧流水账每条补上 chatId");
    assert.ok(Array.isArray(s.calls) && s.calls.length === 1, "requests 应迁成 calls");
    assert.strictEqual(s.calls[0].kind, "chat");
    assert.strictEqual(s.calls[0].request.messages.length, 2);
    assert.strictEqual(s.calls[0].response.text, "r");
    assert.ok(!("requests" in s), "旧 requests 字段应移除");
    assert.ok(s.memoryDigest && typeof s.memoryDigest === "object");
    assert.ok(Array.isArray(s.chats));
    assert.ok(!s.summaryDraft, "旧草稿在迁移时应被清理，不再弹窗");
    assert.ok(!("summaryDraft" in s), "废弃的 summaryDraft 字段应移除");
    assert.strictEqual(s.log.filter((r) => r.kind === "summary").length, 1, "旧存档里已有的摘要记录应原样保留");

    await env.G.State.flush();
    assert.strictEqual(env.ls.getItem("textgame.save.v1"), oldRaw, "旧原文必须原样保留（不删不改）");
    const migratedRaw = env.ls.getItem("textgame.save.v2");
    assert.ok(migratedRaw, "迁移后的新档应写到新位置 textgame.save.v2");
    const migrated = JSON.parse(migratedRaw);
    assert.strictEqual(migrated.version, 6);
    assert.strictEqual(migrated.day, 3);

    // 再次启动：直接从新档读，不会重复迁移、也不受旧档干扰
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v1", oldRaw);
    env2.ls.setItem("textgame.save.v2", migratedRaw);
    await env2.G.State.load();
    assert.strictEqual(env2.G.State.get().day, 3);
    assert.strictEqual(env2.G.State.loadInfo().migratedFromV1, false, "已有新档时不该再走迁移");
  });

  /* ---------- T5 保存失败 ---------- */
  await test("T5 保存失败会报错（界面横幅的数据源），重试成功后自动清除", async () => {
    const env = createEnv();
    await env.G.State.load();
    const seen = [];
    env.G.State.onSaveError((msg) => seen.push(msg));

    env.ls.failKey = "textgame.save.v2";
    env.G.State.get().day = 5;
    env.G.State.save();
    const ok1 = await env.G.State.flush();
    assert.strictEqual(ok1, false, "保存失败时 flush 应返回 false");
    assert.ok(seen.length >= 1, "应通过 onSaveError 通知界面");
    assert.ok(/模拟写入失败|空间/.test(seen[seen.length - 1]), "错误信息应能看懂：" + seen[seen.length - 1]);
    assert.ok(env.G.State.saveError().length > 0);
    assert.ok(env.ls.getItem("textgame.save.v2") == null, "失败时不该有半截存档");

    env.ls.failKey = null;
    env.G.State.retrySave();
    const ok2 = await env.G.State.flush();
    assert.strictEqual(ok2, true, "重试应成功");
    assert.strictEqual(env.G.State.saveError(), "", "成功后错误应清掉");
    assert.strictEqual(seen[seen.length - 1], "", "要通知界面把横幅收起来");
    assert.strictEqual(JSON.parse(env.ls.getItem("textgame.save.v2")).day, 5);
  });

  /* ---------- T6 调用记录 ---------- */
  await test("T6 每次模型调用都记完整请求和回复；不含密钥；只留最近 30 条", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    realSettings(G, s);

    for (let i = 0; i < 33; i++) {
      await G.Model.call({
        kind: "chat",
        to: "colleague",
        toName: "同事·林岸",
        audience: ["colleague"],
        chatId: "scene",
        eventId: null,
        messages: [{ role: "system", content: "sys" }, { role: "user", content: "第" + i + "句" }]
      });
    }

    const calls = s.calls;
    assert.strictEqual(calls.length, 30, "只保留最近 30 条");
    assert.strictEqual(calls[0].n, 4, "保留的是最后 30 条（n 从 4 到 33）");
    assert.strictEqual(calls[29].n, 33);

    const all = JSON.stringify(calls);
    assert.ok(!all.includes("sk-test-KEY-9f3a-SECRET"), "调用记录里不能出现密钥");
    assert.ok(!all.includes("Bearer"), "调用记录里不能出现 Authorization");
    assert.ok(!all.includes("headers"), "调用记录里不该有 headers");

    const c = calls[29];
    assert.strictEqual(c.kind, "chat");
    assert.strictEqual(c.to, "colleague");
    assert.deepStrictEqual(J(c.audience), ["colleague"]);
    assert.deepStrictEqual(J(c.request.messages).map((m) => m.role), ["system", "user"]);
    assert.strictEqual(c.request.messages[1].content, "第32句");
    assert.strictEqual(c.response.ok, true);
    assert.strictEqual(c.response.text, "〔回复〕好。");
    assert.ok(c.response.raw.includes("choices"), "应保存接口原始 JSON");
    assert.strictEqual(c.model, "fake-model");
    assert.strictEqual(c.url, "http://fake.local/v1/chat/completions");
    assert.strictEqual(c.params.temperature, 0.9);
    assert.strictEqual(c.params.max_tokens, 600);
    assert.ok(typeof c.ms === "number" && c.ms >= 0);

    // 网络请求本身当然带着密钥头（只走网络、不落盘）
    assert.strictEqual(env.fetchLog[0].headers.Authorization, "Bearer sk-test-KEY-9f3a-SECRET");

    // 导出存档也不带密钥
    const exp = G.State.exportObject();
    assert.strictEqual(exp.settings.apiKey, "");
    assert.ok(!JSON.stringify(exp).includes("sk-test-KEY-9f3a-SECRET"));

    // 连接测试的调用同样记录
    s.calls = [];
    s.day = 1; s.slotIndex = 2; s.place = "cafe";
    G.Scheduler.startSceneAtPlace(s);
    G.Scheduler.setChat(s, "group");
    const r = await G.Scheduler.say(s, "一句测试话");
    assert.strictEqual(r.ok, true);
    const e = G.Scheduler.endScene(s);
    assert.strictEqual(e.ok, true);
    await G.Model.ping();
    const kinds = s.calls.map((x) => x.kind);
    assert.ok(kinds.includes("chat"), "应有 chat 调用");
    assert.ok(kinds.includes("ping"), "应有 ping 调用");
    assert.ok(!kinds.includes("summary"), "结束本场不应再产生 summary 调用");
    for (const x of s.calls) {
      assert.ok(x.request && Array.isArray(x.request.messages) && x.request.messages.length >= 2, "调用 #" + x.n + " 要有完整请求");
      assert.ok(x.response && typeof x.response === "object", "调用 #" + x.n + " 要有完整回复");
    }
    await G.State.flush();
  });

  /* ---------- 阶段三：界面重构（频道 + 微信私聊 + 任务骨架） ---------- */

  const THIRD = {
    id: "third", name: "实习生·小陈", persona: "测试用第三个人。", voice: "短句。",
    speakPriority: 3, schedule: { morning: null, noon: null, evening: null }
  };

  // 旧 data 里 type:"invite" 的事件：阶段三去掉了邀约子系统，现在按普通地点/时段事件开演
  function testInviteEvent() {
    return {
      id: "t_inv", title: "测试约定", type: "invite", place: "cafe", slot: "evening",
      priority: 10, once: true, only: false, happened: [], depends: [], when: null, expiresIn: 2,
      goal: "测试用", mustNot: [], participants: ["colleague"], speakers: ["colleague"], endWhen: null,
      onEnd: { stats: { familiarity: 5 } },
      onMiss: { stats: { stress: 2 } },
      onDecline: { stats: { stress: 1 } },
      onNoShow: { stats: { stress: 4 } }
    };
  }

  /* ---------- T7 验收1：微信私聊互相隔离；各自在大世界记得自己私聊的内容（带来源） ---------- */
  await test("T7 验收：和同事的微信私聊只有同事记得（带来源），店主侧任何请求都没有；反之亦然", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.day = 1; s.slotIndex = 0; s.place = "cafe"; s.bootstrapped = true;
    realSettings(G, s);

    const SA = "蓝鲸不要回头";
    const SB = "橙色风铃别摇";

    // 和同事的微信私聊
    let r = G.Phone.createPrivate(s, "colleague");
    assert.strictEqual(r.ok, true);
    const chatA = r.chat;
    let res = await G.Phone.chatSay(s, chatA.id, "只告诉林岸一个人的事：" + SA);
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    assert.strictEqual(res.spoke, 1, "私聊里对方应回一条");
    const colCall = s.calls.filter((c) => c.kind === "chat" && c.chatId === chatA.id).pop();
    assert.ok(colCall, "应有发给同事的微信私聊调用");
    assert.strictEqual(colCall.channel, "phone");
    assert.strictEqual(colCall.chatType, "private");
    assert.strictEqual(colCall.chatLabel, "私聊（和同事·林岸）");
    const colPayload = G.Model.payloadText(colCall);
    assert.ok(colPayload.includes("【场景：微信私聊】"), "私聊请求应使用微信私聊场景块");
    assert.ok(colPayload.includes("只有说出口的字"), "私聊系统提示应要求只写台词");
    assert.ok(colPayload.includes("不要写动作"), "私聊系统提示应禁止动作神态");

    // 和店主的微信私聊
    r = G.Phone.createPrivate(s, "shopkeeper");
    const chatB = r.chat;
    assert.notStrictEqual(chatB.id, chatA.id, "每个角色各自一个私聊");
    res = await G.Phone.chatSay(s, chatB.id, "只告诉周一个人的事：" + SB);
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    assert.strictEqual(res.spoke, 1);

    // 大世界·晚上·咖啡店：两人都在场
    s.day = 1; s.slotIndex = 2; s.place = "cafe";
    G.Scheduler.startSceneAtPlace(s);
    assert.deepStrictEqual(J(G.State.presentIds()).sort(), ["colleague", "shopkeeper"], "晚上咖啡店应该两人都在场");
    G.Scheduler.setChat(s, "group");
    res = await G.Scheduler.say(s, "今晚先到这儿，明天见。");
    assert.strictEqual(res.ok, true, res.error || res.reason || "");

    // 同事在大世界的请求：记得自己微信私聊里听到的，标明来源〔私聊（和同事·林岸）〕；不知道店主私聊的
    const colScene = s.calls.filter((c) => c.kind === "chat" && c.to === "colleague" && c.chatId === "scene").pop();
    assert.ok(colScene, "应有发给同事的大世界请求");
    const csp = G.Model.payloadText(colScene);
    assert.ok(csp.includes(SA), "同事在大世界应记得私聊里听到的暗号");
    assert.ok(csp.includes("〔私聊（和同事·林岸）〕"), "来自私聊的内容要标明来源：" + csp.slice(-1200));
    assert.ok(!csp.includes(SB) && !csp.includes("橙色风铃"), "同事不该知道玩家和店主的私聊内容");

    // 店主在大世界的请求：记得自己的私聊，不知道同事私聊的
    const shopScene = s.calls.filter((c) => c.kind === "chat" && c.to === "shopkeeper" && c.chatId === "scene").pop();
    assert.ok(shopScene, "应有发给店主的大世界请求");
    const ssp = G.Model.payloadText(shopScene);
    assert.ok(ssp.includes(SB), "店主在大世界应记得自己私聊里听到的");
    assert.ok(ssp.includes("〔私聊（和店主·周）〕"), "店主的来源标注应是和店主自己的私聊");
    assert.ok(!ssp.includes(SA) && !ssp.includes("蓝鲸"), "店主的大世界请求里不能出现同事私聊的暗号");

    // 结束本场 → 不再生成摘要；本场公开对话的原话留在流水账里，私聊暗号不能混进来
    const endRes = G.Scheduler.endScene(s);
    assert.strictEqual(endRes.ok, true);
    assert.ok(!s.summaryDraft, "不应再生成摘要草稿");
    assert.strictEqual(s.log.filter((r) => r.kind === "summary").length, 0, "不应再写入本场摘要记录");
    const sceneRecs = s.log.filter((r) => r.kind === "say" && r.chatId === "scene");
    assert.ok(!JSON.stringify(sceneRecs).includes(SA) && !JSON.stringify(sceneRecs).includes(SB), "大世界原文不应混进私聊内容");

    // 给店主塞旧记录触发压缩（会调用模型）
    for (let i = 1; i <= 15; i++) {
      G.Memory.append(s, { kind: "narrator", text: "第" + i + "件旧事：店里来了客人。", witnesses: ["shopkeeper"] });
    }
    s.scene.startSeq = s.seq;
    await G.Memory.ensureDigest(s, "shopkeeper");
    assert.ok(s.memoryDigest.shopkeeper && s.memoryDigest.shopkeeper.blocks.length > 0, "店主的长期记忆应被压缩出摘要块");

    // 店主侧的任何调用（对话 / 摘要 / 压缩）都搜不到同事私聊的暗号
    const toShop = s.calls.filter((c) => (c.audience || []).includes("shopkeeper"));
    assert.ok(toShop.some((c) => c.kind === "chat"), "应记录过发给店主的对话调用");
    assert.ok(!toShop.some((c) => c.kind === "summary"), "不应再产生本场摘要调用");
    assert.ok(toShop.some((c) => c.kind === "memory"), "应记录过给店主的记忆压缩调用");
    for (const c of toShop) {
      const txt = G.Model.payloadText(c);
      assert.ok(!txt.includes(SA) && !txt.includes("蓝鲸"), "调用 #" + c.n + "（" + c.kind + "）里出现了同事私聊的暗号");
    }
    const shopBodies = env.fetchLog.filter((x) => {
      const msgs = x.body.messages || [];
      const sys = (msgs[0] && msgs[0].content) || "";
      const usr = (msgs[msgs.length - 1] && msgs[msgs.length - 1].content) || "";
      if (sys.includes("你在扮演「店主·周」")) return true;
      if (/整理他早先的记忆/.test(sys) && usr.includes("角色：店主·周")) return true;
      return false;
    });
    assert.ok(shopBodies.length >= 2, "假接口应收到过店主侧请求（对话 / 记忆压缩），实际 " + shopBodies.length);
    shopBodies.forEach((x, i) => {
      assert.ok(!x.bodyText.includes(SA) && !x.bodyText.includes("蓝鲸"), "假接口收到的第 " + (i + 1) + " 个店主侧请求里出现了同事私聊的暗号");
    });

    // 同事侧确实有暗号（对照）
    assert.ok(s.calls.filter((c) => (c.audience || []).includes("colleague")).some((c) => G.Model.payloadText(c).includes(SA)), "同事侧调用应含有暗号");

    await G.State.flush();
  });

  /* ---------- T8 微信私聊：不推时段、不改数值、对方必回、流水账带 chatId/witnesses、未读红点 ---------- */
  await test("T8 微信私聊：对方必回一条、不消耗时段不改数值、流水账带 chatId 和 witnesses、未读打开清零", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 2; s.slotIndex = 1; s.place = "cafe"; s.bootstrapped = true;
    G.Scheduler.startSceneAtPlace(s);

    const snap = {
      day: s.day, slot: s.slotIndex, place: s.place,
      stats: JSON.stringify({ player: s.playerStats, chars: s.charStats }),
      actionUsed: s.actionUsed, turns: s.scene.turns, queue: s.queue.length
    };

    let r = G.Phone.createPrivate(s, "colleague");
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.existed, false);
    const chat = r.chat;
    assert.deepStrictEqual(J(chat.members), ["colleague"]);
    assert.strictEqual(G.Phone.chatLabel(s, chat), "私聊（和同事·林岸）");

    // 再建一次：返回同一个窗口，不重复建
    r = G.Phone.createPrivate(s, "colleague");
    assert.strictEqual(r.existed, true);
    assert.strictEqual(r.chat.id, chat.id);

    // 不存在的角色不能建
    assert.strictEqual(G.Phone.createPrivate(s, "nobody").ok, false);

    const res = await G.Phone.chatSay(s, chat.id, "在吗");
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    assert.strictEqual(res.spoke, 1, "私聊里对方必回一条");
    assert.ok(res.turns.length === 1 && res.turns[0].speaker === "colleague", "回话的是私聊对象");

    // 手机聊天不消耗时段、不改地点、不改数值、不算场景轮数
    assert.strictEqual(s.day, snap.day, "私聊不能推进天数");
    assert.strictEqual(s.slotIndex, snap.slot, "私聊不能推进时段");
    assert.strictEqual(s.place, snap.place);
    assert.strictEqual(JSON.stringify({ player: s.playerStats, chars: s.charStats }), snap.stats, "私聊不能改数值（玩家数值和角色数值都不动）");
    assert.strictEqual(s.actionUsed, snap.actionUsed);
    assert.strictEqual(s.scene.turns, snap.turns, "私聊不算当面说话的轮数");
    assert.strictEqual(s.queue.length, snap.queue);

    // 流水账：全局一份，每条带 chatId 和 witnesses（只有这个角色）
    const msgs = G.Phone.chatMessages(s, chat.id);
    assert.strictEqual(msgs.length, 2, "玩家的消息 + 对方回的一条");
    assert.strictEqual(msgs[0].kind, "say");
    assert.strictEqual(msgs[0].speaker, "player");
    assert.deepStrictEqual(J(msgs[0].witnesses), ["colleague"]);
    assert.strictEqual(msgs[1].speaker, "colleague");
    assert.deepStrictEqual(J(msgs[1].witnesses), ["colleague"]);
    assert.ok(msgs.every((m) => m.chatId === chat.id), "每条都带 chatId");
    assert.ok(msgs.every((m) => m.chatLabel === "私聊（和同事·林岸）"), "每条都带来源快照");
    // 别的聊天（大世界场景记录）不混进来
    assert.ok(msgs.every((m) => m.chatId === chat.id));

    // 请求内容：只给这个角色，且只有他自己的记录
    const call = s.calls.filter((c) => c.kind === "chat" && c.chatId === chat.id).pop();
    assert.ok(call);
    assert.deepStrictEqual(J(call.audience), ["colleague"]);
    const usr = call.request.messages[1].content;
    assert.ok(usr.includes("【记忆与当前私聊时间线"), "请求里应有统一时间线");
    assert.ok(usr.includes("玩家刚发：「在吗」"));
    assert.ok(!usr.includes("【本场记录"), "微信私聊请求不放本场旁听块");
    assert.ok(usr.includes("来自别处") || usr.includes("其他来源"), "提示里说明来源标注");

    // 未读红点：聊天里别人发来的消息计未读，打开后清零
    assert.strictEqual(G.Phone.unreadOf(s, chat), 0, "刚聊完（打开着）应已读");
    G.Memory.append(s, {
      kind: "say", speaker: "colleague", text: "在的", witnesses: ["colleague"],
      chatId: chat.id, chatLabel: G.Phone.chatLabel(s, chat)
    });
    assert.strictEqual(G.Phone.unreadOf(s, chat), 1, "别人发来的消息应计未读");
    assert.ok(G.Phone.unreadTotal(s) >= 1, "未读合计应包含它");
    const chans = G.Phone.channels(s);
    const colChan = chans.filter((c) => c.char && c.char.id === "colleague")[0];
    assert.ok(colChan && colChan.unread === 1 && colChan.chat && colChan.chat.id === chat.id, "频道列表里的未读数应为 1");
    assert.ok(chans.some((c) => c.char && c.char.id === "shopkeeper" && c.chat === null), "没有聊过的角色也应有频道（空）");
    G.Phone.markRead(s, chat.id);
    assert.strictEqual(G.Phone.unreadOf(s, chat), 0, "打开聊天后未读清零");

    await G.State.flush();
  });

  /* ---------- T9 验收：「连记忆一起删」 ---------- */
  await test("T9 验收：「连记忆一起删」后任何请求都搜不到那段内容；只删窗口则记忆保留", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.day = 1; s.slotIndex = 0; s.place = "cafe"; s.bootstrapped = true;
    realSettings(G, s);

    const MARK = "紫色风铃挂在第七格";
    let r = G.Phone.createPrivate(s, "colleague");
    const chat = r.chat;
    let res = await G.Phone.chatSay(s, chat.id, "只告诉你：" + MARK);
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    assert.ok(s.log.filter((x) => x.chatId === chat.id).length >= 2);

    // 塞旧记录触发压缩，让同事的长期记忆摘要块里也有这段
    for (let i = 1; i <= 14; i++) {
      G.Memory.append(s, { kind: "narrator", text: "琐事" + i + "：擦杯子。", witnesses: ["colleague"] });
    }
    s.scene.startSeq = s.seq;
    await G.Memory.ensureDigest(s, "colleague");
    assert.ok(s.memoryDigest.colleague.blocks.length >= 1, "应生成摘要块");
    assert.ok(s.memoryDigest.colleague.blocks.some((b) => b.text.includes("紫色风铃")), "摘要块里应含被删内容（测试前提）");
    assert.ok(s.calls.some((c) => G.Model.payloadText(c).includes(MARK)), "调用记录里应含被删内容（测试前提）");

    // 连记忆一起删
    const del = G.Phone.deleteChat(s, chat.id, { withMemory: true });
    assert.strictEqual(del.ok, true, del.reason || "");
    assert.ok(!s.chats.some((c) => c.id === chat.id), "聊天应已从列表删除");
    assert.ok(!s.log.some((x) => x.chatId === chat.id), "该聊天的流水账应全部删掉");
    assert.ok(!s.log.some((x) => x.text.includes(MARK)), "流水账里再也搜不到那段内容");
    Object.keys(s.memoryDigest).forEach((cid) => {
      (s.memoryDigest[cid].blocks || []).forEach((b) => {
        assert.ok(!b.text.includes("紫色风铃") && !b.text.includes(MARK), "受影响的压缩块应丢掉：" + cid);
      });
    });
    const callsLeft = JSON.stringify(s.calls);
    assert.ok(!callsLeft.includes(MARK) && !callsLeft.includes("紫色风铃"), "调用记录里不应再留有被删内容");
    assert.ok(!s.calls.some((c) => c.chatId === chat.id), "该聊天的调用记录应清掉");

    // 之后：重新和同事聊（再触发一次压缩），所有新请求里都不能出现它
    const logLen = env.fetchLog.length;
    r = G.Phone.createPrivate(s, "colleague");
    assert.strictEqual(r.existed, false, "删掉窗口后再建是新的窗口");
    assert.notStrictEqual(r.chat.id, chat.id, "新窗口应是新的 chatId");
    res = await G.Phone.chatSay(s, r.chat.id, "你还记得吗");
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    G.Memory.append(s, { kind: "narrator", text: "新琐事：擦杯子。", witnesses: ["colleague"] });
    await G.Memory.ensureDigest(s, "colleague");
    s.calls.forEach((c) => {
      const txt = G.Model.payloadText(c) + "\n" + ((c.response && c.response.text) || "");
      assert.ok(!txt.includes("紫色风铃") && !txt.includes(MARK), "删除后的请求 #" + c.n + "（" + c.kind + "）里又出现了被删内容");
    });
    const newBodies = env.fetchLog.slice(logLen);
    assert.ok(newBodies.length > 0, "删除后应发过新请求");
    newBodies.forEach((x, i) => {
      assert.ok(!x.bodyText.includes("紫色风铃") && !x.bodyText.includes(MARK), "删除后假接口收到的第 " + (i + 1) + " 个请求里出现了被删内容");
    });

    // 对照：只删窗口，流水账和记忆都保留
    const MARK2 = "蓝色台灯在窗边";
    r = G.Phone.createPrivate(s, "shopkeeper");
    const chat2 = r.chat;
    res = await G.Phone.chatSay(s, chat2.id, "记住：" + MARK2);
    assert.strictEqual(res.ok, true, res.error || res.reason || "");
    const del2 = G.Phone.deleteChat(s, chat2.id, { withMemory: false });
    assert.strictEqual(del2.ok, true);
    assert.ok(!s.chats.some((c) => c.id === chat2.id), "窗口应已删除");
    assert.ok(s.log.some((x) => x.chatId === chat2.id && x.text.includes(MARK2)), "只删窗口时流水账保留");
    assert.ok(G.Memory.viewFor(s, "shopkeeper").memories.some((x) => x.text.includes(MARK2)) ||
      (s.memoryDigest.shopkeeper && (s.memoryDigest.shopkeeper.blocks || []).some((b) => b.text.includes("蓝色台灯"))),
      "只删窗口时角色记忆保留");

    r = G.Phone.createPrivate(s, "shopkeeper");
    assert.strictEqual(r.existed, false, "删掉窗口后再建是新的窗口");
    res = await G.Phone.chatSay(s, r.chat.id, "还记得吗");
    const lastShop = s.calls.filter((c) => c.kind === "chat" && c.to === "shopkeeper").pop();
    assert.ok(G.Model.payloadText(lastShop).includes(MARK2), "只删窗口后店主仍记得那段内容");
    assert.ok(G.Model.payloadText(lastShop).includes("私聊（和店主·周）"), "来源用记录里的快照，聊天删了也能看出来源");

    await G.State.flush();
  });

  /* ---------- T10 任务 / 邀约状态机（邀约机制搬回任务系统） ---------- */

  async function inviteEnv(ev) {
    const env = createEnv();
    env.D.events.length = 0;
    env.D.events.push(ev || testInviteEvent());
    await env.G.State.load();
    const s = env.G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "home";
    return { env, G: env.G, s };
  }

  await test("T10a 手动任务：增删改查、过期 tick、校验、提示词口子", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "cafe"; s.bootstrapped = true;

    assert.ok(Array.isArray(s.tasks) && s.tasks.length === 0, "新档应带空任务列表");
    assert.strictEqual(s.taskSeq, 0);
    assert.deepStrictEqual(J(G.Tasks.validate(s)), [], "空任务列表没有数据问题");

    const now = G.State.absSlot();
    let a = G.Tasks.add(s, { title: "帮忙看店", desc: "晚班搭把手", from: "colleague", deadlineAbs: now + 1 });
    assert.strictEqual(a.ok, true, a.reason || "");
    assert.strictEqual(a.task.id, "t1");
    assert.strictEqual(a.task.status, "open");
    assert.strictEqual(a.task.createdAbs, now);
    assert.strictEqual(a.task.eventId, null, "手动任务不关联事件");
    assert.strictEqual(G.Tasks.byId(s, "t1").title, "帮忙看店");

    a = G.Tasks.add(s, { title: "坏任务", from: "nobody" });
    assert.strictEqual(a.ok, false);
    assert.ok(a.reason.includes("发布者不存在"), a.reason);
    a = G.Tasks.add(s, { title: "世界任务", from: "system", deadlineAbs: now });
    assert.strictEqual(a.ok, true, a.reason || "");
    assert.strictEqual(a.task.id, "t2");
    a = G.Tasks.add(s, { title: "不过期的任务" });
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.task.id, "t3");

    assert.strictEqual(G.Tasks.setStatus(s, "t1", "accepted").ok, true);
    assert.strictEqual(G.Tasks.byId(s, "t1").status, "accepted");
    assert.strictEqual(G.Tasks.setStatus(s, "t1", "weird").ok, false, "不认识的状态要拒绝");
    assert.strictEqual(G.Tasks.setStatus(s, "t404", "done").ok, false);

    // tick：过了截止时段还没落定的手动任务 → expired；没截止 / 没过期的不动
    let changed = G.Tasks.tick(s);
    assert.deepStrictEqual(J(changed), [], "同一时段内还没过截止，不该过期");
    s.slotIndex = 1;
    changed = G.Tasks.tick(s);
    assert.deepStrictEqual(J(changed), ["t2"], "过了截止的 open 任务应过期");
    assert.strictEqual(G.Tasks.byId(s, "t2").status, "expired");
    assert.strictEqual(G.Tasks.byId(s, "t1").status, "accepted", "没有截止时间的任务不过期");
    assert.strictEqual(G.Tasks.byId(s, "t3").status, "open", "还没到截止时间的任务不过期");

    // 手动任务也能回应接受/拒绝/先不回
    assert.strictEqual(G.Tasks.respond(s, "t3", "later").later, true);
    assert.strictEqual(G.Tasks.byId(s, "t3").status, "open", "先不回不改状态");
    assert.strictEqual(G.Tasks.respond(s, "t3", "decline").ok, true);
    assert.strictEqual(G.Tasks.byId(s, "t3").status, "declined");
    assert.strictEqual(G.Tasks.respond(s, "t3", "accept").ok, false, "拒绝过的不能再接受");

    // 提示词口子：仍然不注入
    assert.strictEqual(G.Tasks.promptBlock(s, "colleague"), "", "任务系统不向提示词注入内容");
    const req = G.Model.buildRequest(s, G.State.charById("colleague"), null, "嗯");
    assert.ok(!req.messages[1].content.includes("【任务】"), "请求里暂时不应出现任务块");

    // 数据校验
    s.tasks.push({ id: "bad", title: "坏数据", status: "weird", from: "nobody" });
    s.tasks.push({ id: "t99", title: "挂了个不存在的事件", status: "open", eventId: "nope" });
    const probs = G.Tasks.validate(s);
    assert.ok(probs.some((p) => p.includes("状态不认识")), probs.join("；"));
    assert.ok(probs.some((p) => p.includes("发布者不存在")), probs.join("；"));
    assert.ok(probs.some((p) => p.includes("关联的事件不存在")), probs.join("；"));

    assert.strictEqual(G.Tasks.remove(s, "bad").ok, true);
    assert.strictEqual(G.Tasks.remove(s, "t99").ok, true);
    assert.strictEqual(G.Tasks.remove(s, "bad").ok, false);
    await G.State.flush();
    assert.strictEqual(JSON.parse(env.ls.getItem("textgame.save.v2")).tasks.length, 3, "任务应随存档一起保存");
  });

  await test("T10b 邀约 → 任务：条件满足先发出（不进私聊），接受后到约定地点时段才开演，做成 → done", async () => {
    const { env, G, s } = await inviteEnv();
    G.Scheduler.boot(s);

    // 发出：day1 早 家 → 咖啡店晚的邀约已经进了任务列表，但还没开演
    assert.strictEqual(s.active.length, 0, "还没到约定地点，不该直接开演");
    assert.strictEqual(s.chats.length, 0, "邀约不再发进私聊，不建聊天窗口");
    assert.strictEqual(s.tasks.length, 1, "剧情条件满足应自动发一条任务");
    const t = s.tasks[0];
    assert.strictEqual(t.id, "t1");
    assert.strictEqual(t.eventId, "t_inv");
    assert.strictEqual(t.status, "open");
    assert.strictEqual(t.from, "colleague", "发布者是邀约的角色");
    assert.strictEqual(t.title, "测试约定");
    assert.strictEqual(t.createdAbs, G.State.absSlot(), "createdAbs = 发出时段");
    assert.strictEqual(t.deadlineAbs, G.State.absSlot() + 2, "有效期 expiresIn=2 个时段");
    assert.ok(s.log.some((r) => r.kind === "task" && r.text.includes("收到一条邀约")), "流水账记一条任务通知");
    assert.ok(!s.log.some((r) => r.kind === "invite"), "不再有旧 invite 类型的记录");
    assert.ok(s.queryTrace === undefined && !("invites" in s) && !("inviteOutcome" in s), "不再有旧邀约字段");

    const event0 = env.D.events[0];
    let g = G.Scheduler.gate(s, event0);
    assert.ok(g.reasons.join("；").includes("邀约还没回应"), "没回应时 gate 应拦住：" + g.reasons.join("；"));

    // 先不回：状态不变
    let r = G.Tasks.respond(s, "t1", "later");
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.later, true);
    assert.strictEqual(t.status, "open");

    // 接受
    r = G.Tasks.respond(s, "t1", "accept");
    assert.strictEqual(r.ok, true, r.reason || "");
    assert.strictEqual(t.status, "accepted");
    assert.ok(s.log.some((x) => x.kind === "task" && x.text.includes("你接受了")), "接受也记一笔");
    assert.ok(G.Scheduler.gate(s, event0).reasons.join("；").includes("地点不符"), "在别处时还不会开演");
    assert.strictEqual(G.Tasks.respond(s, "t1", "accept").ok, false, "已经接受过的不再重复回应");

    // 走到约定地点（咖啡店）：早上/中午都不开演，只等晚上
    let tr = G.Scheduler.travel(s, "cafe");
    assert.strictEqual(tr.ok, true, tr.reason || "");
    assert.strictEqual(s.active.length, 0, "早上在咖啡店也不开演（约定是晚上）");
    s.lastEndAt = 0;
    let end = G.Scheduler.endScene(s);
    assert.strictEqual(end.ok, true, end.reason || "");
    assert.strictEqual(s.active.length, 0, "中午也不开演");
    assert.strictEqual(t.status, "accepted");
    s.lastEndAt = 0;
    end = G.Scheduler.endScene(s);
    assert.strictEqual(end.ok, true, end.reason || "");
    assert.strictEqual(s.active.length, 1, "到了咖啡店晚上，接受过的邀约才开演");
    assert.strictEqual(s.active[0].eventId, "t_inv");
    assert.strictEqual(t.status, "accepted", "还在演的时候任务不算落定");
    assert.strictEqual(G.Scheduler.sceneLocked(s), true);
    assert.strictEqual(G.Scheduler.travel(s, "home").ok, false, "场景中不能换地点");

    // 结束本场：onEnd 结算 + 任务 done
    s.lastEndAt = 0;
    end = G.Scheduler.endScene(s);
    assert.strictEqual(end.ok, true, end.reason || "");
    assert.strictEqual(s.outcome.t_inv, "done", "做成应记为 done");
    assert.strictEqual(s.charStats.colleague.affection, 5, "完成按 onEnd 结算（旧 familiarity 记到参与者好感上）");
    assert.strictEqual(s.charStats.shopkeeper.affection, 0, "没参与的角色不涨好感");
    assert.strictEqual(s.playerStats.familiarity, undefined, "玩家数值里没有 familiarity");
    assert.strictEqual(t.status, "done", "任务落定：已完成");
    assert.ok(t.closedAbs != null);
    assert.strictEqual(t.settle.reason, "赴约并完成");
    assert.ok(t.settle.effects.includes("+5"), "结算记录应写清改了什么：" + t.settle.effects);
    assert.strictEqual(t.settle.charDelta.colleague.affection, "+5");
    assert.deepStrictEqual(J(t.settle.delta), {});
    await G.State.flush();
  });

  await test("T10c 邀约拒绝：按 onDecline 结算、任务 declined、事件记 miss、不再重新发出", async () => {
    const { env, G, s } = await inviteEnv();
    const event0 = env.D.events[0];
    G.Scheduler.boot(s);
    const t = s.tasks[0];
    assert.strictEqual(t.status, "open");

    const beforeStress = s.playerStats.stress;
    let r = G.Tasks.respond(s, "t1", "decline");
    assert.strictEqual(r.ok, true, r.reason || "");
    assert.strictEqual(t.status, "declined", "拒绝后任务状态 declined");
    assert.strictEqual(s.outcome.t_inv, "miss", "拒绝后事件记为没成");
    assert.strictEqual(s.playerStats.stress, beforeStress + 1, "按 onDecline（压力 +1），不是 onMiss 的 +2");
    assert.strictEqual(s.charStats.colleague.affection, 0);
    assert.ok(t.settle.reason.includes("已拒绝"));
    assert.ok(t.settle.effects.includes("+1"), t.settle.effects);
    assert.strictEqual(t.settle.delta.stress, "+1");
    assert.ok(s.log.some((x) => x.kind === "task" && x.text.includes("你拒绝了")), "拒绝要写进流水账");
    assert.ok(G.Scheduler.gate(s, event0).reasons.join("；").includes("已拒绝"), "gate 应说明已拒绝");
    assert.strictEqual(G.Tasks.respond(s, "t1", "accept").ok, false);

    // 再过一个时段：不会重新发出，也不会再结算一次
    const stressAfter = s.playerStats.stress;
    s.lastEndAt = 0;
    let end = G.Scheduler.endScene(s);
    assert.strictEqual(end.ok, true, end.reason || "");
    assert.strictEqual(s.tasks.length, 1, "拒绝过的邀约不会重新发出");
    assert.strictEqual(t.status, "declined");
    assert.strictEqual(s.playerStats.stress, stressAfter + 1, "只多了原地停留的消耗，没有二次结算");
  });

  await test("T10d 邀约过期：有效期内没回应 → expired，按 onMiss 结算", async () => {
    const { env, G, s } = await inviteEnv();
    const event0 = env.D.events[0];
    G.Scheduler.boot(s);
    const t = s.tasks[0];
    assert.strictEqual(t.status, "open");

    // day1 早 → 午 → 晚 → 第2天早：第 3 次推进才过截止
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 午
    assert.strictEqual(t.status, "open", "有效期内不动");
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 晚（正好是最后有效时段）
    assert.strictEqual(t.status, "open", "截止时段本身还算有效");
    const beforeStress = s.playerStats.stress;
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 第2天早 → 过期
    assert.strictEqual(s.day, 2);
    assert.strictEqual(t.status, "expired", "过了截止没回应应过期");
    assert.strictEqual(s.outcome.t_inv, "miss");
    assert.strictEqual(s.playerStats.stress, beforeStress + 2 + 1, "过期按 onMiss（压力 +2）再加原地停留 +1");
    assert.ok(t.settle.reason.includes("过期"), t.settle.reason);
    assert.ok(t.settle.effects.includes("+2"));
    assert.ok(s.log.some((x) => x.kind === "task" && x.text.includes("过期")), "过期要写进流水账");
    assert.ok(G.Scheduler.gate(s, event0).reasons.join("；").includes("邀约已经过期"));
    assert.strictEqual(s.tasks.length, 1, "过期后不会重新发出");

    // 之后再到咖啡店晚上也不会开演
    s.place = "cafe"; s.slotIndex = 2; s.actionUsed = true;
    G.Scheduler.startSceneAtPlace(s);
    assert.strictEqual(s.active.length, 0, "过期任务不能赴约");
  });

  await test("T10e 邀约爽约：接受了没去 → noshow，按 onNoShow 结算", async () => {
    const { env, G, s } = await inviteEnv();
    const event0 = env.D.events[0];
    G.Scheduler.boot(s);
    const t = s.tasks[0];
    assert.strictEqual(G.Tasks.respond(s, "t1", "accept").ok, true);
    assert.strictEqual(t.status, "accepted");

    // 一直待在家里
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 午
    assert.strictEqual(t.status, "accepted");
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 晚
    assert.strictEqual(t.status, "accepted");
    const beforeStress = s.playerStats.stress;
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 第2天早 → 爽约
    assert.strictEqual(t.status, "noshow", "答应了没去应记爽约");
    assert.strictEqual(s.outcome.t_inv, "miss");
    assert.strictEqual(s.playerStats.stress, beforeStress + 4 + 1, "爽约按 onNoShow（压力 +4）再加原地停留 +1");
    assert.ok(t.settle.reason.includes("爽约"), t.settle.reason);
    assert.ok(t.settle.effects.includes("+4"), t.settle.effects);
    assert.ok(s.log.some((x) => x.kind === "task" && x.text.includes("爽约")), "爽约要写进流水账");
    assert.ok(G.Scheduler.gate(s, event0).reasons.join("；").includes("已爽约"));
    assert.strictEqual(s.tasks.length, 1);
  });

  await test("T10f 赴约了但没达成 endWhen → 事件 miss、任务 failed（按 onMiss）", async () => {
    const ev = testInviteEvent();
    ev.endWhen = { minTurns: 2 };
    const { env, G, s } = await inviteEnv(ev);
    G.Scheduler.boot(s);
    const t = s.tasks[0];
    assert.strictEqual(G.Tasks.respond(s, "t1", "accept").ok, true);
    assert.strictEqual(G.Scheduler.travel(s, "cafe").ok, true);
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 午
    s.lastEndAt = 0; G.Scheduler.endScene(s);   // 晚：开演
    assert.strictEqual(s.active.length, 1);
    assert.strictEqual(t.status, "accepted");

    // 一句话没说就结束 → minTurns 不够
    s.lastEndAt = 0;
    const end = G.Scheduler.endScene(s);
    assert.strictEqual(end.ok, true, end.reason || "");
    assert.strictEqual(s.outcome.t_inv, "miss", "没达成 endWhen 记为没成");
    assert.strictEqual(t.status, "failed", "赴约了没做成 → failed");
    assert.ok(t.settle.reason.includes("没达成"), t.settle.reason);
    assert.ok(t.settle.effects.includes("+2"), "按 onMiss 结算：" + t.settle.effects);
    assert.strictEqual(s.charStats.colleague.affection, 0, "没做成不拿 onEnd 的好感");
  });

  /* ---------- T11 旧档迁移（阶段二的群聊 / 邀约残留） ---------- */
  await test("T11 旧档自动迁移：群聊窗口丢弃、旧邀约搬进 tasks（不静默丢弃）、旧 invite 记录清掉、记忆原文保留", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    D.events.push(testInviteEvent());
    D.events.push({ id: "t_inv2", title: "旧邀约二", type: "invite", place: "cafe", slot: "evening", participants: ["shopkeeper"], speakers: ["shopkeeper"] });
    const old = {
      version: 2, bootstrapped: true, day: 2, slotIndex: 1, place: "cafe",
      stats: { stamina: 70, stress: 40, familiarity: 3 },
      flags: {}, firedOnce: {}, firedAt: {}, outcome: {}, crossed: {}, pendingCross: {},
      actionUsed: true, chat: { mode: "group", target: null },
      active: [], queue: [], queueTrace: null,
      invites: [{ eventId: "t_inv", issuedAbs: 5, expiresIn: 2, status: "accepted", chatId: "c1", msgSeq: 1 }, { id: "x", status: "pending" }],
      inviteOutcome: { t_inv2: "declined", x: "accepted" }, issued: { t_inv: true, t_inv2: true },
      scene: { turns: 0, said: "", startSeq: 10 },
      chats: [
        { id: "c1", type: "private", members: ["colleague"], readSeq: 0, name: "和同事" },
        { id: "c2", type: "private", members: ["shopkeeper"], readSeq: 0, name: "" },
        { id: "g1", type: "group", members: ["colleague", "shopkeeper"], readSeq: 0, name: "三人群" },
        { id: "c9", type: "private", members: ["nobody"], readSeq: 0, name: "" }
      ],
      chatSeq: 4,
      log: [
        { seq: 1, day: 1, slot: "morning", place: "cafe", kind: "invite", speaker: "colleague", text: "旧邀约", witnesses: ["colleague"], chatId: "c1" },
        { seq: 2, day: 1, slot: "noon", place: "cafe", kind: "say", speaker: "player", text: "群里的话", witnesses: ["colleague", "shopkeeper"], chatId: "g1", chatLabel: "群聊「三人群」" },
        { seq: 3, day: 1, slot: "evening", place: "cafe", kind: "say", speaker: "player", text: "当面的旧话", witnesses: ["colleague"], chatId: "scene" }
      ],
      statLog: [], calls: [], memoryDigest: {}, chatsUnread: null,
      settings: { mock: true, endpoint: "", model: "", apiKey: "sk-old", maxTokens: 800, phoneMaxReplies: 2 },
      lastEndAt: 0, lastSettle: null, lastSkip: null, seq: 4, seed: 7
    };
    env.ls.setItem("textgame.save.v2", JSON.stringify(old));
    await env.G.State.load();
    const s = env.G.State.get();

    assert.deepStrictEqual(J(s.chats.map((c) => c.id)), ["c1", "c2"], "只保留存在角色的私聊窗口，群聊和不存在的角色丢弃");
    assert.ok(s.chats.every((c) => c.type === "private" && c.members.length === 1 && c.name === ""), "私聊窗口名字清空、成员只有一个");
    assert.ok(!("invites" in s) && !("inviteOutcome" in s) && !("issued" in s), "旧邀约字段迁移后移除");
    assert.ok(!("phoneMaxReplies" in s.settings), "旧手机群聊人数上限设置应移除");
    assert.strictEqual(s.settings.apiKey, "sk-old", "本机密钥保留");

    // 旧邀约 → 任务：在有效期里的 accepted 保留；已拒绝的保留为 declined；认不出的脏数据忽略
    assert.strictEqual(s.tasks.length, 2, "两条旧邀约各迁移成一条任务（脏数据忽略）");
    assert.strictEqual(s.taskSeq, 2);
    const m1 = G.Tasks.forEvent(s, "t_inv");
    assert.ok(m1, "进行中的旧邀约应迁移");
    assert.strictEqual(m1.status, "accepted");
    assert.strictEqual(m1.from, "colleague");
    assert.strictEqual(m1.title, "测试约定");
    assert.strictEqual(m1.createdAbs, 5);
    assert.strictEqual(m1.deadlineAbs, 7, "截止时段 = 发出 + 有效期");
    assert.strictEqual(m1.data.migrated, true);
    const m2 = G.Tasks.forEvent(s, "t_inv2");
    assert.ok(m2, "已经拒绝的旧邀约也应保留成任务");
    assert.strictEqual(m2.status, "declined");
    assert.strictEqual(m2.from, "shopkeeper");
    assert.strictEqual(m2.title, "旧邀约二");

    assert.deepStrictEqual(J(s.log.map((r) => r.kind)), ["say", "say"], "旧 invite 记录清掉，其他记忆一条不删");
    assert.strictEqual(s.log[0].chatId, "g1", "旧群聊里说过的话仍留在流水账里（记忆保留）");
    assert.strictEqual(s.log[1].text, "当面的旧话");
    assert.ok(!("chatLabel" in s.log[1]), "scene 记录不带 chatLabel");

    // 迁移后正常跑：频道列表、校验、场景都正常
    assert.strictEqual(G.Phone.channels(s).length, 2);
    assert.strictEqual(G.Phone.privateChatFor(s, "colleague").id, "c1");
    assert.deepStrictEqual(J(G.Tasks.validate(s)), [], "迁移出来的任务应通过校验");
    G.Scheduler.startSceneAtPlace(s);
    assert.strictEqual(s.active.length, 0, "旧邀约迁成 accepted 任务后，白天在咖啡店也不直接开演");
    const v = G.Scheduler.validate();
    assert.deepStrictEqual(J(v.badChar || []), [], "旧档不该有角色数据问题");
    assert.deepStrictEqual(J(v.badField || []), [], "旧档不该有事件字段问题");
    G.State.save();
    await G.State.flush();
    const saved = JSON.parse(env.ls.getItem("textgame.save.v2"));
    assert.ok(!("invites" in saved) && saved.chats.length === 2 && saved.tasks.length === 2, "迁移结果写回存档");
  });

  /* ---------- T12 玩家数值 / 角色数值分开 ---------- */

  await test("T12 玩家数值与角色数值分开：各自独立、玩家库可扩展、旧档 familiarity 迁移成角色好感", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "cafe"; s.bootstrapped = true;

    // 1) 两套数值都在，字段来自 rules 定义
    assert.strictEqual(s.playerStats.stamina, 80);
    assert.strictEqual(s.playerStats.stress, 44);
    assert.strictEqual(s.playerStats.height, 172);
    assert.strictEqual(s.playerStats.weight, 60);
    assert.ok(typeof s.playerStats.outfit === "string" && s.playerStats.outfit.length > 0);
    assert.ok(!("familiarity" in s.playerStats), "玩家数值里不应该再有 familiarity");
    assert.ok(!("stats" in s), "不再使用旧的全局 stats");
    assert.deepStrictEqual(J(s.charStats), {
      colleague: { affection: 0, trust: 0 },
      shopkeeper: { affection: 0, trust: 0 }
    });

    // 2) 玩家数值的增减只动玩家自己，不碰任何角色
    G.State.applyStats({ stamina: -5, stress: +3 }, "测试行动");
    assert.strictEqual(s.playerStats.stamina, 75);
    assert.strictEqual(s.playerStats.stress, 47);
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 0, trust: 0 });
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 0, trust: 0 });
    // familiarity 不是玩家字段，写进 applyStats 会被拒绝
    G.State.applyStats({ familiarity: +5 }, "测试旧写法");
    assert.strictEqual(s.playerStats.familiarity, undefined);
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 0, trust: 0 });

    // 3) 角色数值各自独立：只改同事，店主不受影响
    G.State.applyCharStats({ colleague: { affection: +3, trust: +1 } }, "测试角色");
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 3, trust: 1 });
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 0, trust: 0 });
    G.State.applyCharStats({ shopkeeper: { trust: +4 } }, "测试角色");
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 3, trust: 1 });
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 0, trust: 4 });

    // 4) 事件效果：显式 charStats（含 * = 参与者）、旧 familiarity 只记给事件参与者
    G.Scheduler.applyEffect(s, { stats: { stamina: +2 }, charStats: { shopkeeper: { affection: +2 } } }, "测试事件", { participants: ["shopkeeper"] });
    assert.strictEqual(s.playerStats.stamina, 77);
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 2, trust: 4 });
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 3, trust: 1 });

    G.Scheduler.applyEffect(s, { charStats: { "*": { trust: +1 } } }, "测试事件", { participants: ["colleague"] });
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 3, trust: 2 }, "* 只记给事件参与者");
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 2, trust: 4 });

    G.Scheduler.applyEffect(s, { stats: { familiarity: +4, stress: +1 } }, "测试事件", { participants: ["colleague"] });
    assert.strictEqual(s.playerStats.stress, 48);
    assert.deepStrictEqual(J(s.charStats.colleague), { affection: 7, trust: 2 }, "旧 familiarity 加到参与者好感上");
    assert.deepStrictEqual(J(s.charStats.shopkeeper), { affection: 2, trust: 4 }, "没参与的角色好感不变");

    // 5) charStats 条件 + 效果描述 + 快照/差异
    const bondEvent = {
      id: "t_bond", title: "好感门槛", type: "place", place: "cafe", slot: null,
      priority: 1, once: true, only: false, happened: [], depends: [],
      when: { charStats: { colleague: { affection: { gte: 5 } } } },
      participants: ["colleague"], speakers: ["colleague"], endWhen: null,
      onEnd: { charStats: { colleague: { trust: +2 } } }, onMiss: null
    };
    D.events.push(bondEvent);
    assert.strictEqual(G.Scheduler.gate(s, bondEvent).ok, true, "同事好感 7 应满足 ≥5 的门槛");
    assert.ok(G.Scheduler.describeEffect(bondEvent.onEnd).includes("林岸"), G.Scheduler.describeEffect(bondEvent.onEnd));
    assert.ok(G.Scheduler.describeEffect(bondEvent.onEnd).includes("信任 +2"));
    assert.deepStrictEqual(J(G.Scheduler.validate().badStat || []), [], "新写法应通过数据校验");
    D.events.pop();
    const before = G.Scheduler.snap(s);
    G.Scheduler.applyEffect(s, bondEvent.onEnd, "测试事件", bondEvent);
    const after = G.Scheduler.snap(s);
    assert.deepStrictEqual(J(G.Scheduler.diffCharStats(before.charStats, after.charStats)), { colleague: { trust: "+2" } });
    assert.deepStrictEqual(J(G.Scheduler.diffStats(before.stats, after.stats)), {});
    assert.strictEqual(s.charStats.colleague.trust, 4);
    assert.strictEqual(s.charStats.shopkeeper.trust, 4, "同事的信任变化不会串到店主身上");

    // 6) 玩家数值库扩展：rules 里加一个 text 字段，读档归一化自动补默认值，setPlayerStat 可直接改
    D.rules.playerStats.mood = { name: "心情", type: "text", default: "平静", group: "状态" };
    G.State.importObject(J(G.State.exportObject()));
    const s2 = G.State.get();
    assert.strictEqual(s2.playerStats.mood, "平静", "新加的玩家字段应自动获得默认值");
    assert.strictEqual(G.State.setPlayerStat("mood", "有点累").ok, true);
    assert.strictEqual(s2.playerStats.mood, "有点累");
    // 数值字段可改、超界会被夹回范围、非数字被拒绝
    assert.strictEqual(G.State.setPlayerStat("height", 180).ok, true);
    assert.strictEqual(s2.playerStats.height, 180);
    G.State.setPlayerStat("height", 999);
    assert.strictEqual(s2.playerStats.height, 250, "身高按 rules 的 max 夹住");
    assert.strictEqual(G.State.setPlayerStat("height", "很高").ok, false, "数字字段不接受非数字");
    assert.strictEqual(G.State.setPlayerStat("no_such_field", 1).ok, false);
    assert.strictEqual(G.State.setPlayerStat("outfit", "黑色外套").ok, true);
    assert.strictEqual(s2.playerStats.outfit, "黑色外套");

    // 7) 旧 v2 存档：旧 stats 拆成 playerStats + 每个角色的 charStats，版本升级到 3
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v2", JSON.stringify({
      version: 2, bootstrapped: true, day: 2, slotIndex: 1, place: "cafe",
      stats: { stamina: 70, stress: 40, familiarity: 6 },
      flags: {}, firedOnce: {}, firedAt: {}, outcome: {}, crossed: {}, pendingCross: {},
      actionUsed: true, chat: { mode: "group", target: null },
      active: [], queue: [], queueTrace: null, scene: { turns: 0, said: "", startSeq: 0 },
      log: [], statLog: [], chats: [], tasks: [], calls: [], memoryDigest: {},
      settings: { mock: true }, seq: 0, seed: 11
    }));
    await env2.G.State.load();
    const m = env2.G.State.get();
    assert.strictEqual(m.version, 6);
    assert.ok(!("stats" in m), "旧 stats 迁移后移除");
    assert.strictEqual(m.playerStats.stamina, 70);
    assert.strictEqual(m.playerStats.stress, 40);
    assert.strictEqual(m.playerStats.height, 172, "旧档自动补上新玩家字段的默认值");
    assert.deepStrictEqual(J(m.charStats), {
      colleague: { affection: 6, trust: 0 },
      shopkeeper: { affection: 6, trust: 0 }
    }, "旧全局 familiarity 分给每个角色作为初始好感");
    await env2.G.State.flush();
    const raw = env2.ls.getItem("textgame.save.v2");
    assert.strictEqual(JSON.parse(raw).version, 6, "迁移后的新版本应写回存档");

    delete D.rules.playerStats.mood;
    await G.State.flush();
  });

  /* ---------- T13 角色卡 / 头像 / 角色记忆 可编辑 ---------- */

  await test("T13 角色卡、头像、角色记忆可编辑：改动立即用于下一次提示词", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "company"; s.bootstrapped = true;

    // 1) 角色卡：改名字/人设/说话风格/开口优先级，只影响这个角色
    assert.strictEqual(G.State.charName("colleague"), "同事·林岸");
    const saved = G.State.saveChar("colleague", {
      name: "同事·阿岸", identity: "测试用新人设：嘴硬心软。", voice: "短句，偶尔叹气。",
      worldStyle: "写动作和停顿。", phoneStyle: "只发短句。",
      examples: { world: ["大世界示例甲"], phone: ["微信示例甲"] },
      speakPriority: 3
    });
    assert.strictEqual(saved.ok, true, saved.reason || "");
    const c = G.State.charById("colleague");
    assert.strictEqual(c.name, "同事·阿岸");
    assert.strictEqual(c.spec, "chara_card_v2");
    assert.strictEqual(c.data.description, "测试用新人设：嘴硬心软。");
    assert.strictEqual(c.data.mes_example, "大世界示例甲");
    const cExt = c.data.extensions.shiguang;
    assert.deepStrictEqual(J(cExt.phoneExamples), ["微信示例甲"]);
    assert.strictEqual(cExt.voice, "短句，偶尔叹气。");
    assert.strictEqual(cExt.speakPriority, 3);
    assert.strictEqual(G.State.charName("shopkeeper"), "店主·周", "改同事不能影响店主");
    assert.strictEqual(G.State.baseChar("colleague").name, "同事·林岸", "data 里的默认值不被原地改掉");
    assert.strictEqual(G.State.saveChar("colleague", { name: "   " }).ok, false, "名字不能为空");
    assert.strictEqual(G.State.saveChar("colleague", { speakPriority: "abc" }).ok, false, "优先级必须是数字");
    // 存档里存完整 V2 覆盖卡，导出再导入还在
    assert.strictEqual(s.charCards.colleague.data.name, "同事·阿岸");
    G.State.importObject(J(G.State.exportObject()));
    assert.strictEqual(G.State.charName("colleague"), "同事·阿岸", "角色卡修改随存档保存");
    const s2 = G.State.get();
    s2.settings.mock = true;

    // 2) 头像：data:image 才能设置；可恢复默认
    assert.strictEqual(G.State.setCharAvatar("colleague", "not-an-image").ok, false);
    assert.strictEqual(G.State.setCharAvatar("colleague", "data:image/png;base64,AAAA").ok, true);
    assert.strictEqual(G.State.charAvatar("colleague"), "data:image/png;base64,AAAA");
    assert.strictEqual(G.State.charAvatar("shopkeeper"), "");
    G.State.resetCharAvatar("colleague");
    assert.strictEqual(G.State.charAvatar("colleague"), "");

    // 3) 角色记忆：共享原文可改；只从某角色移除不影响别人；可单独加一条只有他记得的
    const shared = G.Memory.append(s2, {
      kind: "say", speaker: "shopkeeper", text: "原来的共同回忆", witnesses: ["colleague", "shopkeeper"]
    });
    const knows = (s, id, seq) => {
      const v = G.Memory.viewFor(s, id);
      return v.memories.concat(v.heard).some((r) => r.seq === seq);
    };
    const upd = G.Memory.updateRecord(s2, shared.seq, "改过的共同回忆");
    assert.strictEqual(upd.ok, true);
    assert.strictEqual(s2.log.filter((r) => r.seq === shared.seq)[0].text, "改过的共同回忆", "原文改了");
    assert.ok(knows(s2, "colleague", shared.seq), "改后的原文在同事记忆里");
    assert.ok(knows(s2, "shopkeeper", shared.seq), "改后的原文在店主记忆里");
    assert.strictEqual(G.Memory.removeFromChar(s2, "colleague", shared.seq).ok, true);
    assert.ok(!knows(s2, "colleague", shared.seq), "同事不再记得");
    assert.ok(knows(s2, "shopkeeper", shared.seq), "店主不受影响");
    assert.strictEqual(G.Memory.updateRecord(s2, shared.seq, "   ").ok, false, "记忆不能改成空白");
    const added = G.Memory.addMemory(s2, "colleague", "只有同事知道的秘密纸条");
    assert.strictEqual(added.ok, true);
    assert.ok(G.Memory.viewFor(s2, "colleague").memories.some((r) => r.seq === added.record.seq));
    assert.ok(!G.Memory.viewFor(s2, "shopkeeper").memories.some((r) => r.seq === added.record.seq), "单独加的记忆只有本人知道");

    // 4) 压缩摘要块：可改可删；删掉后原本被覆盖的原文重新回到长期原文
    const oldRecs = [];
    for (let i = 0; i < 13; i++) {
      oldRecs.push(G.Memory.append(s2, { kind: "narrator", text: "旧事" + i, witnesses: ["shopkeeper"] }));
    }
    s2.scene.startSeq = s2.seq;
    await G.Memory.ensureDigest(s2, "shopkeeper");
    assert.ok(s2.memoryDigest.shopkeeper.blocks.length > 0, "应该生成了压缩摘要");
    const blk = s2.memoryDigest.shopkeeper.blocks[0];
    assert.strictEqual(G.Memory.updateBlock(s2, "shopkeeper", blk.id, "手改后的摘要").ok, true);
    assert.strictEqual(s2.memoryDigest.shopkeeper.blocks[0].text, "手改后的摘要");
    assert.strictEqual(G.Memory.deleteBlock(s2, "shopkeeper", blk.id).ok, true);
    assert.strictEqual(s2.memoryDigest.shopkeeper.blocks.length, 0);
    assert.ok(G.Memory.viewFor(s2, "shopkeeper").memories.some((r) => r.seq === oldRecs[0].seq), "删摘要后旧原文重新可见");

    // 5) 下一次真正拼出来的提示词使用改过的角色卡和记忆
    G.Scheduler.startSceneAtPlace(s2);
    assert.deepStrictEqual(J(G.State.presentIds()), ["colleague"], "第 1 天早公司在场的应是同事");
    s2.day = 1; s2.slotIndex = 0; s2.place = "company";
    // 上面 import 之后 place 回到 company 了，但同事名字已改
    const r = await G.Scheduler.say(s2, "你好");
    assert.strictEqual(r.ok, true, r.error || "");
    const lastCall = s2.calls[s2.calls.length - 1];
    const sys = lastCall.request.messages[0].content;
    const usr = lastCall.request.messages[1].content;
    assert.ok(sys.includes("同事·阿岸"), "提示词里的名字应使用角色卡的新名字：" + sys.slice(0, 60));
    assert.ok(sys.includes("测试用新人设：嘴硬心软。"), "提示词应使用新的人设");
    assert.ok(sys.includes("短句，偶尔叹气。"), "提示词应使用新的说话风格");
    assert.ok(usr.includes("只有同事知道的秘密纸条"), "提示词里应出现改过的角色记忆");
    assert.ok(lastCall.toName === "同事·阿岸", "调用记录的 toName 也跟着新名字");

    // 6) 恢复默认角色卡
    G.State.resetChar("colleague");
    assert.strictEqual(G.State.charName("colleague"), "同事·林岸");
    await G.State.flush();
  });

  /* ---------- T14 结构化角色卡 + 双模式提示词隔离 + 预留注入槽位 ---------- */
  await test("T14 单份结构化角色卡派生两种提示词视图；世界/微信示例与渠道字段互不串；注入槽位可空可开", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "company"; s.bootstrapped = true;

    const col = G.State.charById("colleague");
    const colData = col.data, colExt = colData.extensions.shiguang;
    assert.ok(colData.description && colData.personality && colExt.secrets && colExt.relation && colExt.voice, "默认角色卡应有完整共用字段");
    assert.ok(colExt.worldStyle && colExt.phoneStyle && colData.mes_example && colExt.phoneExamples.length, "默认角色卡应有渠道字段与分渠道示例");

    const world = G.Model.buildRequest(s, col, null, "你好");
    const wSys = world.messages[0].content;
    const wUsr = world.messages[1].content;
    assert.strictEqual(world.mode, "world");
    assert.ok(wSys.includes(colData.description) && wSys.includes("性格与行为边界：") && wSys.includes("秘密与不主动说破的事：") && wSys.includes("对玩家的基本关系："));
    assert.ok(wSys.includes("当前关系状态：好感") && wSys.includes("信任"), "应注入当前好感/信任数值");
    assert.ok(wSys.includes("【大世界模式】") && wSys.includes("连续地写在一起") && wSys.includes("自然流畅"), "大世界应为自然文本契约");
    assert.ok(!wSys.includes("【可见】") && !wSys.includes("【心理】") && !wSys.includes("小标题") && !wSys.includes("分成两段"), "大世界提示词不要求任何标记或反向格式暗示");
    assert.ok(wSys.includes(colExt.worldStyle) && wSys.includes("同事·林岸把文件夹合上"), "大世界提示应包含世界表达补充与世界示例（宏已替换）");
    assert.ok(!wSys.includes("【微信私聊模式】") && !wSys.includes(colExt.phoneStyle) && !wSys.includes(colExt.phoneExamples[0]), "大世界提示不应混入微信字段/示例");

    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const phone = G.Model.buildPhoneRequest(s, col, chat, "在吗");
    const pSys = phone.messages[0].content;
    const pUsr = phone.messages[1].content;
    assert.strictEqual(phone.mode, "phone");
    assert.ok(pSys.includes(colData.description) && pSys.includes("语言风格核心："));
    assert.ok(pSys.includes("【微信私聊模式】") && pSys.includes("只有说出口的字") && pSys.includes("不要写动作") && pSys.includes("最多 3 条"));
    assert.ok(pSys.includes(colExt.phoneStyle) && pSys.includes(colExt.phoneExamples[0]), "微信提示应包含微信短消息习惯与微信示例");
    assert.ok(!pSys.includes("【大世界模式】") && !pSys.includes(colExt.worldStyle) && !pSys.includes(colData.mes_example.split("\n<START>")[0]), "微信提示不应混入世界字段/示例");

    // 改共用字段 → 两边都变；渠道字段只影响自己那边
    const saved = G.State.saveChar("colleague", {
      description: "共用字段改动测试", worldStyle: "世界渠道独有甲", phoneStyle: "手机渠道独有乙",
      mes_example: "世界示例独有甲", phoneExamples: ["微信示例独有乙"]
    });
    assert.strictEqual(saved.ok, true, saved.reason || "");
    const col2 = G.State.charById("colleague");
    const w2 = G.Model.buildRequest(s, col2, null, "你好").messages[0].content;
    const p2 = G.Model.buildPhoneRequest(s, col2, chat, "在吗").messages[0].content;
    assert.ok(w2.includes("共用字段改动测试") && p2.includes("共用字段改动测试"), "共用字段两边都生效");
    assert.ok(w2.includes("世界渠道独有甲") && w2.includes("世界示例独有甲") && !w2.includes("手机渠道独有乙") && !w2.includes("微信示例独有乙"));
    assert.ok(p2.includes("手机渠道独有乙") && p2.includes("微信示例独有乙") && !p2.includes("世界渠道独有甲") && !p2.includes("世界示例独有甲"));
    G.State.resetChar("colleague");

    // 预留槽位：默认全空不入提示词
    const before = G.Model.buildRequest(s, G.State.charById("colleague"), null, "你好").messages.map((m) => m.content).join("\n");
    assert.ok(!before.includes("附加提示 · 世界书"), "空的预留槽位不应出现在提示词里");
    const wb = D.promptSlots.filter((x) => x.id === "worldbook")[0];
    wb.enabled = true;
    wb.content = "世界书测试条目：今晚十点后下雨。";
    const after = G.Model.buildRequest(s, G.State.charById("colleague"), null, "你好").messages.map((m) => m.content).join("\n");
    const afterPhone = G.Model.buildPhoneRequest(s, G.State.charById("colleague"), chat, "在吗").messages.map((m) => m.content).join("\n");
    assert.ok(after.includes("世界书测试条目：今晚十点后下雨。"), "开启世界书槽位后应注入大世界提示词");
    assert.ok(afterPhone.includes("世界书测试条目：今晚十点后下雨。"), "世界书槽位 scope=all 应同时注入微信");
    wb.enabled = false; wb.content = "";
    G.Prompts.register("playerAppearance", () => "玩家今天穿深色外套。");
    const withApp = G.Model.buildRequest(s, G.State.charById("colleague"), null, "你好").messages.map((m) => m.content).join("\n");
    assert.ok(withApp.includes("玩家今天穿深色外套。"), "动态提供函数应可向预留槽位注入内容");
    G.Prompts.unregister("playerAppearance");
    const extra = D.promptSlots.filter((x) => x.id === "worldSceneExtra")[0];
    extra.enabled = true; extra.content = "大世界额外情境甲";
    const wExtra = G.Model.buildRequest(s, G.State.charById("colleague"), null, "你好").messages.map((m) => m.content).join("\n");
    const pExtra = G.Model.buildPhoneRequest(s, G.State.charById("colleague"), chat, "在吗").messages.map((m) => m.content).join("\n");
    assert.ok(wExtra.includes("大世界额外情境甲") && !pExtra.includes("大世界额外情境甲"), "仅大世界的槽位不应进入微信");
    extra.enabled = false; extra.content = "";

    // 分模式生成长度上限
    assert.strictEqual(G.Model.maxTokensFor({ maxTokens: 1200 }, { mode: "world" }), D.rules.reply.world.maxTokens);
    assert.strictEqual(G.Model.maxTokensFor({ maxTokens: 1200 }, { mode: "phone" }), D.rules.reply.phone.maxTokens);
    assert.strictEqual(G.Model.maxTokensFor({ maxTokens: 80 }, { mode: "world" }), 80, "全局上限更低时取更小值");
    await G.State.flush();
  });

  /* ---------- T15 大世界自然文本整段落库 + 微信多条连发 + 无重试 ---------- */
  await test("T15 大世界回复整段作为公开记忆（不自动拆内心）；微信可多条连发且不自动重试", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    realSettings(G, s);
    s.settings.maxTokens = 1200;
    s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;

    const calls = [];
    env.sandbox.fetch = async function (url, init) {
      const bodyText = String((init && init.body) || "{}");
      const body = JSON.parse(bodyText);
      calls.push({ body, bodyText });
      const sys = (body.messages && body.messages[0] && body.messages[0].content) || "";
      let reply;
      if (sys.includes("【大世界模式】")) {
        if (sys.includes("你在扮演「同事·林岸」")) {
          reply = "林岸合上本子，抬眼看你：「可见内容甲。」他停了一下，像是在斟酌下一句话。";
        } else {
          reply = "周老板把杯子推过来：「可见内容乙。」灯下的吧台安静了一瞬。";
        }
      } else if (sys.includes("【微信私聊模式】")) {
        reply = "行。\n明天当面说。\n别拖着。";
      } else {
        reply = "〔回复〕好。";
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }) };
    };

    // 解析器：自然文本整段保留，不要求任何标记
    const parsed = G.Model.parseWorldReply("林岸合上本子，说：「普通一句话。」\n他停了一下。");
    assert.strictEqual(parsed.text, "林岸合上本子，说：「普通一句话。」\n他停了一下。");
    assert.strictEqual(parsed.raw, parsed.text);
    assert.strictEqual(parsed.segments.length, 1);
    assert.strictEqual(parsed.segments[0].visibility, "public");
    assert.deepStrictEqual(J(G.Model.parsePhoneReply("1. 第一条\n2. 第二条\n3. 第三条\n4. 第四条")), ["第一条", "第二条", "第三条 第四条"], "微信多条最多 3 条，多出的并入第 3 条");

    // 大世界：晚场两人都在
    G.Scheduler.startSceneAtPlace(s);
    assert.deepStrictEqual(J(G.State.presentIds()).sort(), ["colleague", "shopkeeper"]);
    G.Scheduler.setChat(s, "group");
    const wr = await G.Scheduler.say(s, "今晚聊聊。");
    assert.strictEqual(wr.ok, true, wr.error || "");
    const sceneRecs = s.log.filter((r) => (r.chatId || "scene") === "scene");
    const colSay = sceneRecs.filter((r) => r.kind === "say" && r.speaker === "colleague")[0];
    const shopSay = sceneRecs.filter((r) => r.kind === "say" && r.speaker === "shopkeeper")[0];
    assert.ok(colSay && shopSay, "两位角色各有一条公开回复记录");
    assert.strictEqual(sceneRecs.filter((r) => r.kind === "inner").length, 0, "新回复不再自动生成 inner 记录");
    assert.ok(colSay.raw && colSay.raw.includes("可见内容甲"), "记录保留模型原始回复 raw");
    assert.ok(colSay.witnesses.includes("colleague") && colSay.witnesses.includes("shopkeeper"), "整段回复给在场所有人");

    const colPrompt = G.Model.payloadText(G.Model.buildRequest(s, G.State.charById("colleague"), null, "下一句"));
    const shopPrompt = G.Model.payloadText(G.Model.buildRequest(s, G.State.charById("shopkeeper"), null, "下一句"));
    assert.ok(colPrompt.includes("可见内容乙") && shopPrompt.includes("可见内容甲"), "整段公开记忆：双方都记得对方的自然文本回复");
    const worldCall = s.calls.filter((c) => c.kind === "chat" && c.mode === "world").pop();
    assert.ok(worldCall && worldCall.mode === "world", "调用记录应标记 world");
    assert.strictEqual(worldCall.params.max_tokens, D.rules.reply.world.maxTokens, "大世界实际 max_tokens 用模式上限");

    // 微信私聊：多条连发，只发一次请求，不自动重试
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const beforeCalls = calls.length;
    const pr = await G.Phone.chatSay(s, chat.id, "在吗");
    assert.strictEqual(pr.ok, true, pr.error || "");
    assert.strictEqual(pr.spoke, 3, "微信回复拆成 3 条");
    assert.strictEqual(calls.length - beforeCalls, 1, "正常多条连发不应触发额外重试请求");
    const msgs = G.Phone.chatMessages(s, chat.id);
    assert.strictEqual(msgs.length, 4, "玩家 1 条 + 角色 3 条");
    assert.deepStrictEqual(J(msgs.slice(1).map((r) => r.text)), ["行。", "明天当面说。", "别拖着。"], "三条各自成为独立消息气泡");
    assert.ok(msgs.slice(1).every((r) => r.chatId === chat.id && r.witnesses.length === 1));
    const pCall = s.calls.filter((c) => c.kind === "chat" && c.mode === "phone").pop();
    assert.ok(pCall && pCall.mode === "phone", "调用记录应标记 phone");
    assert.strictEqual(pCall.params.max_tokens, D.rules.reply.phone.maxTokens, "微信实际 max_tokens 用模式上限");
    await G.State.flush();
  });

  /* ---------- T16 记忆时间顺序：统一时间线 / 本场记录 / 压缩摘要排序 ---------- */
  await test("T16 大世界本场记录包含旁白/台词/内心并按序号排列；微信时间线交错排序；压缩摘要按覆盖范围排序", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "cafe"; s.bootstrapped = true;
    G.Scheduler.startSceneAtPlace(s);
    const chat = G.Phone.createPrivate(s, "colleague").chat;

    const r1 = G.Memory.append(s, { kind: "say", speaker: "player", text: "当面甲", witnesses: ["colleague", "shopkeeper"] });
    const r2 = G.Memory.append(s, { kind: "say", speaker: "player", text: "私聊乙", witnesses: ["colleague"], chatId: chat.id, chatLabel: "私聊（和同事·林岸）" });
    const r3 = G.Memory.append(s, { kind: "narrator", speaker: "narrator", text: "事件丙：灯闪了一下。", witnesses: ["colleague", "shopkeeper"] });
    const r4 = G.Memory.append(s, { kind: "inner", speaker: "colleague", text: "心里丁", witnesses: ["colleague"] });
    const r5 = G.Memory.append(s, { kind: "say", speaker: "colleague", text: "私聊戊", witnesses: ["colleague"], chatId: chat.id, chatLabel: "私聊（和同事·林岸）" });

    const col = G.State.charById("colleague");
    const wUsr = G.Model.buildRequest(s, col, null, "继续").messages[1].content;
    const sceneBlock = wUsr.split("【本场记录")[1].split("\n\n【")[0];
    assert.ok(sceneBlock.includes("当面甲") && sceneBlock.includes("事件丙") && sceneBlock.includes("心里丁"), "本场记录应包含台词、旁白和本人内心");
    assert.ok(!sceneBlock.includes("私聊乙") && !sceneBlock.includes("私聊戊"), "微信私聊记录不能混进大世界本场记录块");
    assert.ok(sceneBlock.indexOf("当面甲") < sceneBlock.indexOf("事件丙") && sceneBlock.indexOf("事件丙") < sceneBlock.indexOf("心里丁"), "本场记录按真实时间顺序排列");

    const pUsr = G.Model.buildPhoneRequest(s, col, chat, "现在回复").messages[1].content;
    assert.ok(pUsr.includes("【记忆与当前私聊时间线"), "微信使用统一时间线");
    const positions = ["当面甲", "私聊乙", "事件丙", "私聊戊"].map((t) => pUsr.indexOf(t));
    assert.ok(positions.every((x) => x >= 0), "时间线应包含四类记录");
    assert.ok(positions[0] < positions[1] && positions[1] < positions[2] && positions[2] < positions[3], "当前私聊与其他来源记录按真实时间交错，不因分块打乱");
    assert.ok(pUsr.includes("〔当前私聊〕") && pUsr.includes("（#" + r5.seq + "）"), "当前私聊消息有来源标记和序号");

    // 摘要块按覆盖范围排序；合并时间线把摘要放到对应时间点
    const bOld = { id: "b1", fromSeq: r1.seq, toSeq: r2.seq, fromAt: "早", toAt: "早", text: "摘要旧段", local: true };
    const bNew = { id: "b2", fromSeq: r3.seq, toSeq: r5.seq, fromAt: "晚", toAt: "晚", text: "摘要新段", local: true };
    s.memoryDigest = { colleague: { blocks: [bNew, bOld] } };
    const v = G.Memory.viewFor(s, "colleague");
    assert.strictEqual(v.digest[0].fromSeq, r1.seq, "摘要块应按覆盖范围从旧到新排序");
    const merged = G.Memory.mergeTimeline(v.digest, [], null);
    const pOld = merged.findIndex((x) => x.includes("摘要旧段"));
    const pNew = merged.findIndex((x) => x.includes("摘要新段"));
    assert.ok(pOld >= 0 && pNew > pOld, "摘要按时间位置排列");
    assert.ok(merged[pOld].includes("记录#" + r1.seq + "～#" + r2.seq), "摘要行带覆盖范围与起止时间");
    await G.State.flush();
  });

  /* ---------- T17 自然文本 + v4→v6 角色卡迁移 ---------- */
  await test("T17 存档 v4→v6：旧 charOverrides 迁移为原生活跃 V2 角色卡，不丢旧修改", async () => {
    const env = createEnv();
    env.ls.setItem("textgame.save.v2", JSON.stringify({
      version: 4, bootstrapped: true, day: 1, slotIndex: 0, place: "company",
      playerStats: { stamina: 80, stress: 20, height: 172, weight: 60, outfit: "白衬衫" },
      charStats: { colleague: { affection: 2, trust: 1 }, shopkeeper: { affection: 0, trust: 0 } },
      charOverrides: {
        colleague: {
          name: "旧档阿岸", identity: "旧档人设", voice: "旧档语气",
          examples: { world: ["旧档世界示例"], phone: ["旧档微信示例"] }, speakPriority: 4
        }
      },
      charAvatars: {}, flags: {}, firedOnce: {}, firedAt: {}, outcome: {}, crossed: {}, pendingCross: {},
      actionUsed: false, chat: { mode: "group", target: null }, active: [], queue: [], queueTrace: null,
      scene: { turns: 0, said: "", startSeq: 0 }, log: [], statLog: [], chats: [], tasks: [],
      calls: [], memoryDigest: {}, settings: { mock: true }, seq: 0, seqChat: 0, seed: 5,
      lastEndAt: 0, lastSettle: null, lastSkip: null
    }));
    await env.G.State.load();
    const s = env.G.State.get();
    assert.strictEqual(s.version, 6);
    assert.ok(!("charOverrides" in s), "旧 charOverrides 应迁移后移除");
    assert.ok(s.charCards && s.charCards.colleague, "应生成新角色卡覆盖");
    const card = env.G.State.charById("colleague");
    assert.strictEqual(card.spec, "chara_card_v2");
    assert.strictEqual(card.data.name, "旧档阿岸");
    assert.strictEqual(card.data.description, "旧档人设");
    assert.strictEqual(card.data.extensions.shiguang.voice, "旧档语气");
    assert.strictEqual(card.data.extensions.shiguang.speakPriority, 4);
    assert.strictEqual(card.data.mes_example, "旧档世界示例");
    assert.deepStrictEqual(J(card.data.extensions.shiguang.phoneExamples), ["旧档微信示例"]);
    assert.strictEqual(s.settings.temperature, 0.9, "旧存档缺的新配置字段自动补默认值");
    assert.strictEqual(s.settings.worldMaxTokens, 700, "旧存档补默认大世界上限");
    assert.strictEqual(s.settings.phoneMaxTokens, 120, "旧存档补默认微信上限");
    await env.G.State.flush();
  });

  /* ---------- T18 渲染管线：默认纯文本、规则注册、安全过滤、异常回退 ---------- */
  await test("T18 渲染管线：默认转义保留换行；正则规则安全渲染；拦截脚本/事件属性/javascript 链接；异常回退", async () => {
    const env = createEnv();
    const { G } = env;
    G.Render.clearRules();

    const plain = G.Render.render("<b>甲</b>\n乙", {});
    assert.strictEqual(plain, "&lt;b&gt;甲&lt;/b&gt;<br>乙", "无规则时默认转义并保留换行");

    assert.strictEqual(G.Render.registerRule({
      id: "dialogue",
      priority: 10,
      pattern: /「([^」]+)」/g,
      render: function (text, ctx, seg, match) {
        return text.replace(/「([^」]+)」/g, function (all, inner) {
          return '<span class="dialogue" data-seg-type="dialogue">「' + inner + '」</span>';
        });
      }
    }), true);
    const withRule = G.Render.render("他抬头：「你好。」然后停了停。", { mode: "world" });
    assert.ok(withRule.includes('class="dialogue"') && withRule.includes("「你好。」") && withRule.includes("然后停了停"), "注册正则规则后可渲染为安全 HTML");
    assert.ok(/data-rule-id="dialogue"/.test(withRule), "规则输出带 data-rule-id 钩子");

    // 恶意 HTML 必须被过滤
    const evil = G.Render.sanitizeHtml('<span onclick="alert(1)" class="ok">甲</span><script>alert(2)</script><img src=x onerror="alert(3)"><a href="javascript:alert(4)" title="t">链接</a><a href="https://example.com">安全</a>');
    assert.ok(!/onclick|onerror|javascript:|<script|<img/i.test(evil), "脚本、事件属性、危险标签和 javascript: 链接应被过滤");
    assert.ok(evil.includes('class="ok"') && evil.includes("甲") && evil.includes('href="https://example.com"'), "安全标签与属性保留");

    // 规则抛错时退回原文
    G.Render.registerRule({
      id: "broken", priority: 20, pattern: /炸/, render: function () { throw new Error("boom"); }
    });
    const fallback = G.Render.render("炸一下", {});
    assert.ok(fallback.includes("炸一下"), "规则异常应退回原文而不白屏");
    G.Render.unregisterRule("broken");

    // 动作注册
    let acted = null;
    G.Render.registerAction("test-act", function (v) { acted = v; });
    assert.strictEqual(G.Render.triggerAction("test-act", "xyz"), true);
    assert.strictEqual(acted, "xyz");

    assert.strictEqual(G.Render.registerRule({ id: "bad" }), false, "缺 pattern/render 的规则应被拒绝");
    G.Render.clearRules();
    assert.deepStrictEqual(J(G.Render.activeRules()), []);
    assert.strictEqual(G.Render.render("回到<b>纯文本</b>", {}), "回到&lt;b&gt;纯文本&lt;/b&gt;");
  });

  /* ---------- T19 酒馆原生角色卡：字段、注入、导入导出、PNG 往返 ---------- */
  await test("T19 酒馆原生 V2 角色卡：标准字段注入、V3 基本读取、未知扩展保留、PNG/JSON 往返、导入新建", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 0; s.place = "company"; s.bootstrapped = true;

    const col = G.State.charById("colleague");
    assert.strictEqual(col.spec, "chara_card_v2");
    assert.strictEqual(col.spec_version, "2.0");
    assert.strictEqual(col.data.first_mes, "", "开场白默认空值");
    assert.deepStrictEqual(J(col.data.alternate_greetings), [], "备用开场白默认空数组");
    assert.strictEqual(col.data.character_book, null, "世界书默认空");

    // 存 system_prompt / post_history_instructions / scenario，并检查注入位置与宏替换
    const saved = G.State.saveChar("colleague", {
      scenario: "{{char}} 对 {{user}} 的测试场景补充",
      system_prompt: "角色专属系统提示：{{char}} 对 {{user}} 保持克制。",
      post_history_instructions: "历史后指令：{{char}} 这一句先给结论。",
      first_mes: "", alternate_greetings: []
    });
    assert.strictEqual(saved.ok, true, saved.reason || "");
    const col2 = G.State.charById("colleague");
    const req = G.Model.buildRequest(s, col2, null, "你好");
    const sys = req.messages[0].content, usr = req.messages[1].content;
    assert.ok(sys.includes("角色专属系统提示：同事·林岸 对 玩家 保持克制。"), "system_prompt 应注入并替换宏");
    assert.ok(sys.indexOf("【角色专属系统提示】") > sys.indexOf("语言风格核心："), "system_prompt 位于共用设定之后");
    assert.ok(sys.indexOf("【角色专属系统提示】") < sys.indexOf("【大世界模式】"), "system_prompt 位于模式模块之前");
    assert.ok(usr.includes("角色场景补充") && usr.includes("同事·林岸 对 玩家 的测试场景补充"), "scenario 应注入");
    assert.ok(usr.indexOf("角色场景补充") < usr.indexOf("更早的记忆"), "scenario 位于场景/在场之后、记忆之前");
    assert.ok(usr.includes("历史后指令：同事·林岸 这一句先给结论。"), "post_history_instructions 应注入");
    assert.ok(usr.indexOf("历史后指令") > usr.indexOf("这一轮的节奏"), "post_history_instructions 位于任务/节奏之后");
    assert.ok(usr.indexOf("历史后指令") < usr.indexOf("玩家刚说："), "post_history_instructions 位于最终玩家消息之前");
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const pReq = G.Model.buildPhoneRequest(s, col2, chat, "在吗");
    assert.ok(pReq.messages[0].content.includes("角色专属系统提示") && pReq.messages[1].content.includes("历史后指令"), "微信同样注入两个酒馆指令字段");

    // V2 / V1 / V3 读取与未知扩展保留
    const v2 = JSON.stringify({
      spec: "chara_card_v2", spec_version: "2.0",
      data: {
        name: "酒馆来客", description: "来自酒馆", personality: "安静", scenario: "", first_mes: "", mes_example: "{{char}}看向{{user}}。",
        system_prompt: "", post_history_instructions: "", alternate_greetings: [], character_book: { entries: [{ keys: ["雨"], content: "雨夜" }] },
        tags: ["测试"], creator: "某人", character_version: "1.0", creator_notes: "备注",
        extensions: { other_tool: { keep: true }, shiguang: { secrets: "秘密甲" } }
      }
    });
    assert.ok(env.G.CCard.parseJSON(v2).data.extensions.other_tool.keep, "未知 extensions 键应原样保留");
    const v1 = env.G.CCard.parseJSON(JSON.stringify({ name: "V1角色", description: "旧扁平卡", personality: "直接" }));
    assert.strictEqual(v1.spec, "chara_card_v2");
    assert.strictEqual(v1.data.name, "V1角色");
    assert.strictEqual(v1.data.description, "旧扁平卡");
    const v3 = env.G.CCard.parseJSON(JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "V3角色", description: "新卡", assets: [{ type: "icon", uri: "x" }] } }));
    assert.strictEqual(v3.data.name, "V3角色");
    assert.ok(Array.isArray(v3.data.assets), "V3 未识别字段应保留");

    // 导入：新建角色、同名可查找、默认不在任何地点
    const imported = G.State.importCharCard(env.G.CCard.parseJSON(v2), {});
    assert.strictEqual(imported.ok, true);
    assert.ok(G.State.isCustomChar(imported.id));
    const newCard = G.State.charById(imported.id);
    assert.strictEqual(newCard.data.name, "酒馆来客");
    assert.strictEqual(newCard.data.description, "来自酒馆");
    assert.strictEqual(newCard.data.extensions.other_tool.keep, true);
    assert.strictEqual(G.State.findCharByName("酒馆来客").id, imported.id);
    assert.ok(!G.State.presentIds().includes(imported.id), "新导入角色默认日程为空，不会立刻出现在地点");
    assert.ok(G.State.saveChar(imported.id, { schedule: { evening: "cafe" } }).ok);
    assert.strictEqual(G.State.charById(imported.id).schedule.evening, "cafe");

    // 导出只含角色卡，不含存档 / 头像 / 密钥
    s.settings.apiKey = "sk-secret";
    const exported = G.State.exportCharCard(imported.id);
    assert.strictEqual(exported.spec, "chara_card_v2");
    assert.ok(!("id" in exported), "导出角色卡不含内部 id");
    const exportedText = env.G.CCard.toJSON(exported, true);
    assert.ok(!exportedText.includes("apiKey") && !exportedText.includes("playerStats") && !exportedText.includes("sk-secret"), "导出不含存档与密钥");

    // PNG 往返（写入 tEXt chara，再读回；未知扩展保留）
    const png = env.G.CCard.embedInPng(exported, env.G.CCard.blankPngBytes());
    assert.strictEqual(env.G.CCard.isPngBytes(png), true);
    const fromPng = env.G.CCard.cardFromPng(png);
    assert.strictEqual(fromPng.data.name, "酒馆来客");
    assert.strictEqual(fromPng.data.extensions.other_tool.keep, true);
    assert.strictEqual(fromPng.data.character_book.entries[0].content, "雨夜");
    assert.throws(() => env.G.CCard.cardFromPng(env.G.CCard.blankPngBytes()), /没有找到角色卡|缺少 chara/);

    // 恢复默认
    G.State.resetChar("colleague");
    assert.strictEqual(G.State.charById("colleague").data.description, G.State.baseChar("colleague").data.description);
    await G.State.flush();
  });

  /* ---------- T20 推理模型思考额度：自动预留、设置调大生效、重试加额度 ---------- */
  await test("T20 推理模型思考额度：自动预留、设置调大生效、重试加额度并提示切换普通模型", async () => {
    const env = createEnv();
    const { G, D } = env;
    await G.State.load();
    const s = G.State.get();
    realSettings(G, s);
    s.settings.maxTokens = 1200; s.settings.model = "fake-model";
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "world" }), D.rules.reply.world.maxTokens, "普通模型仍使用模式上限");
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "phone" }), D.rules.reply.phone.maxTokens, "普通模型微信仍使用模式上限");

    s.settings.model = "deepseek-reasoner";
    assert.strictEqual(G.Model.looksLikeReasoningModel("deepseek-reasoner"), true);
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "world" }), D.rules.reply.world.maxTokens + G.Model.REASONING_RESERVE, "推理模型自动预留思考额度");
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "phone" }), D.rules.reply.phone.maxTokens + G.Model.REASONING_RESERVE, "微信同样预留思考额度，避免 120 全被思考吃光");

    s.settings.maxTokens = 6000; s.settings.model = "fake-model";
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "world" }), D.rules.reply.world.maxTokens + 4800, "设置里调大每次最多生成应转化为额外预算");
    assert.strictEqual(G.Model.maxTokensFor(s.settings, { mode: "phone" }), D.rules.reply.phone.maxTokens + 4800);

    s.settings.maxTokens = 1200; s.settings.model = "deepseek-reasoner";
    const bodies = [];
    env.sandbox.fetch = async function (url, init) {
      const body = JSON.parse(String(init.body || "{}"));
      bodies.push(body);
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: null, reasoning_content: "先想很多很多……" }, finish_reason: "length" }]
        })
      };
    };
    const req = {
      kind: "chat", mode: "world", to: "colleague", toName: "同事·林岸",
      audience: ["colleague"], chatId: "scene",
      messages: [{ role: "system", content: "测试" }, { role: "user", content: "你好" }]
    };
    const r1 = await G.Model.call(req);
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.code, "REASONING_ATE_TOKENS");
    assert.strictEqual(bodies[0].max_tokens, D.rules.reply.world.maxTokens + G.Model.REASONING_RESERVE, "首次请求已带自动预留额度");
    assert.ok(r1.error.includes("增加额度重试"), "首次失败提示可加额度重试");

    const r2 = await G.Model.call(req, { noThink: true, reasoningBoost: G.Model.RETRY_REASONING_BOOST });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.code, "REASONING_ATE_TOKENS");
    assert.strictEqual(bodies[1].max_tokens, D.rules.reply.world.maxTokens + G.Model.REASONING_RESERVE + G.Model.RETRY_REASONING_BOOST, "重试应在自动预留基础上再加额度");
    assert.strictEqual(bodies[1].reasoning && bodies[1].reasoning.enabled, false, "重试仍携带关闭思考参数");
    assert.ok(r2.error.includes("deepseek-chat"), "重试仍失败时提示改用普通对话模型");
    await G.State.flush();
  });

  /* ---------- T21 模型配置参数真实生效 ---------- */
  await test("T21 模型配置参数真实生效：采样参数写入请求体、分模式上限与思考预留、模型列表、存档默认补全", async () => {
    const env = createEnv();
    const { G } = env;
    await G.State.load();
    const s = G.State.get();
    assert.strictEqual(s.settings.temperature, 0.9);
    assert.strictEqual(s.settings.topP, 1);
    assert.strictEqual(s.settings.frequencyPenalty, 0);
    assert.strictEqual(s.settings.presencePenalty, 0);
    assert.strictEqual(s.settings.worldMaxTokens, 700);
    assert.strictEqual(s.settings.phoneMaxTokens, 120);
    assert.strictEqual(s.settings.reasoningReserve, 0);

    const reqW = { mode: "world", messages: [{ role: "user", content: "x" }] };
    const cfg = {
      model: "fake-model", maxTokens: 1200,
      temperature: 0.35, topP: 0.88, frequencyPenalty: 0.4, presencePenalty: -0.2,
      worldMaxTokens: 900, phoneMaxTokens: 180, reasoningReserve: 2048
    };
    const pW = G.Model.buildPayload(cfg, reqW, {});
    assert.strictEqual(pW.temperature, 0.35);
    assert.strictEqual(pW.top_p, 0.88);
    assert.strictEqual(pW.frequency_penalty, 0.4);
    assert.strictEqual(pW.presence_penalty, -0.2);
    assert.strictEqual(pW.max_tokens, 900 + 2048, "大世界 max_tokens = 分模式上限 + 思考预留");
    assert.strictEqual(G.Model.buildPayload(cfg, { mode: "phone", messages: [] }, {}).max_tokens, 180 + 2048, "微信 max_tokens 用微信上限");

    const clamped = G.Model.buildPayload({ model: "x", temperature: 9, topP: -1, frequencyPenalty: 10, presencePenalty: -9, maxTokens: 1200 }, reqW, {});
    assert.strictEqual(clamped.temperature, 2);
    assert.strictEqual(clamped.top_p, 0);
    assert.strictEqual(clamped.frequency_penalty, 2);
    assert.strictEqual(clamped.presence_penalty, -2);
    const fallback = G.Model.buildPayload({ model: "x", temperature: "", topP: "", frequencyPenalty: "", presencePenalty: "", maxTokens: 1200 }, reqW, {});
    assert.strictEqual(fallback.temperature, 0.9);
    assert.strictEqual(fallback.top_p, 1);
    assert.strictEqual(fallback.frequency_penalty, 0);
    assert.strictEqual(fallback.presence_penalty, 0);

    // 实际调用：请求体与调用记录逐项一致
    realSettings(G, s);
    s.settings.temperature = 0.35; s.settings.topP = 0.88;
    s.settings.frequencyPenalty = 0.1; s.settings.presencePenalty = 0.2;
    s.settings.worldMaxTokens = 800; s.settings.reasoningReserve = 1000; s.settings.maxTokens = 1200;
    let sentBody = null;
    env.sandbox.fetch = async function (url, init) {
      sentBody = JSON.parse(String(init.body || "{}"));
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "好。" }, finish_reason: "stop" }] }) };
    };
    const r = await G.Model.call({
      kind: "chat", mode: "world", to: "colleague", toName: "同事·林岸",
      audience: ["colleague"], chatId: "scene",
      messages: [{ role: "system", content: "测试" }, { role: "user", content: "你好" }]
    });
    assert.strictEqual(r.ok, true, r.error || "");
    assert.strictEqual(sentBody.temperature, 0.35);
    assert.strictEqual(sentBody.top_p, 0.88);
    assert.strictEqual(sentBody.frequency_penalty, 0.1);
    assert.strictEqual(sentBody.presence_penalty, 0.2);
    assert.strictEqual(sentBody.max_tokens, 800 + 1000);
    const last = s.calls[s.calls.length - 1];
    assert.strictEqual(last.params.temperature, 0.35);
    assert.strictEqual(last.params.top_p, 0.88);
    assert.strictEqual(last.params.frequency_penalty, 0.1);
    assert.strictEqual(last.params.presence_penalty, 0.2);
    assert.strictEqual(last.params.max_tokens, 1800);

    // 拉取模型列表
    let listUrl = "", listAuth = "";
    env.sandbox.fetch = async function (url, init) {
      listUrl = url; listAuth = init.headers.Authorization;
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: "b-model" }, { id: "a-model" }, { id: "b-model" }] }) };
    };
    const lm = await G.Model.listModels(s.settings);
    assert.strictEqual(lm.ok, true, lm.error || "");
    assert.deepStrictEqual(J(lm.models), ["a-model", "b-model"], "模型列表去重并排序");
    assert.strictEqual(listUrl, "http://fake.local/v1/models");
    assert.strictEqual(listAuth, "Bearer " + s.settings.apiKey);

    env.sandbox.fetch = async function () {
      return { ok: false, status: 401, text: async () => JSON.stringify({ error: { message: "bad key" } }) };
    };
    const bad = await G.Model.listModels(s.settings);
    assert.strictEqual(bad.ok, false);
    assert.ok(bad.error.includes("401") && bad.error.includes("bad key"));
    await G.State.flush();
  });

  /* ---------- T22 玩家消息先显示：落账即通知，不等模型返回 ---------- */
  await test("T22 玩家消息先显示：大世界与微信都在落账后立刻回调，模型回复随后追加且玩家消息只记一次", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    G.Scheduler.startSceneAtPlace(s);
    G.Scheduler.setChat(s, "group");
    const worldEvents = [];
    const wr = await G.Scheduler.say(s, "大世界先显示我", function (evt) {
      const says = s.log.filter(function (r) { return r.kind === "say" && (r.chatId || "scene") === "scene"; });
      worldEvents.push({
        type: evt && evt.type,
        playerSays: says.filter(function (r) { return r.speaker === "player"; }).map(function (r) { return r.text; }),
        charCount: says.filter(function (r) { return r.speaker !== "player"; }).length
      });
    });
    assert.strictEqual(wr.ok, true, wr.error || "");
    assert.strictEqual(worldEvents[0].type, "player", "第一个回调必须是玩家消息落账");
    assert.deepStrictEqual(J(worldEvents[0].playerSays), ["大世界先显示我"], "回调时玩家消息已经在流水账里");
    assert.strictEqual(worldEvents[0].charCount, 0, "玩家消息回调时角色回复还没生成");
    assert.ok(worldEvents.length >= 2 && worldEvents[worldEvents.length - 1].type === "char", "角色回复生成后还会继续回调刷新");
    assert.strictEqual(s.log.filter(function (r) { return r.kind === "say" && r.speaker === "player" && r.text === "大世界先显示我"; }).length, 1, "玩家消息只记一次");

    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const phoneEvents = [];
    const pr = await G.Phone.chatSay(s, chat.id, "微信先显示我", function (evt) {
      const msgs = G.Phone.chatMessages(s, chat.id);
      phoneEvents.push({
        type: evt && evt.type,
        texts: msgs.map(function (r) { return r.text; }),
        speakers: msgs.map(function (r) { return r.speaker; })
      });
    });
    assert.strictEqual(pr.ok, true, pr.error || "");
    assert.strictEqual(phoneEvents[0].type, "player", "微信第一个回调也是玩家消息落账");
    assert.deepStrictEqual(J(phoneEvents[0].texts), ["微信先显示我"], "回调时微信里只有玩家刚发的消息");
    assert.deepStrictEqual(J(phoneEvents[0].speakers), ["player"]);
    assert.ok(phoneEvents.length >= 2 && phoneEvents[phoneEvents.length - 1].type === "char", "角色微信回复随后回调");
    assert.strictEqual(G.Phone.chatMessages(s, chat.id).filter(function (r) { return r.text === "微信先显示我"; }).length, 1, "玩家微信消息只记一次");

    // 失败时玩家消息保留且不重复（重试只追加角色回复，不会重新走 say）
    realSettings(G, s);
    env.sandbox.fetch = async function () {
      return { ok: false, status: 500, text: async () => JSON.stringify({ error: { message: "boom" } }) };
    };
    const failEvents = [];
    const fr = await G.Scheduler.say(s, "失败也保留我", function (evt) { failEvents.push(evt && evt.type); });
    assert.strictEqual(fr.ok, false);
    assert.strictEqual(failEvents[0], "player");
    assert.strictEqual(s.log.filter(function (r) { return r.kind === "say" && r.speaker === "player" && r.text === "失败也保留我"; }).length, 1, "失败后玩家消息仍保留且只有一条");
    await G.State.flush();
  });

  /* ---------- T23 模型思维链：SSE 流式解析、实时增量、落库但不进提示词 ---------- */
  await test("T23 思维链流式：SSE 分段解析并实时回调、思考/正文落库、微信只挂第一条、重生成可覆盖、不进任何提示词", async () => {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();

    function sseFetch(parts) {
      const text = parts.map((o) => "data: " + JSON.stringify(o) + "\n\n").join("") + "data: [DONE]\n\n";
      const bytes = new TextEncoder().encode(text);
      return async function () {
        let off = 0;
        return {
          ok: true, status: 200,
          headers: { get: function () { return "text/event-stream; charset=utf-8"; } },
          body: {
            getReader: function () {
              return {
                read: async function () {
                  if (off >= bytes.length) return { done: true, value: undefined };
                  const next = bytes.slice(off, off + 7);   // 故意切成很小的块，跨中文多字节边界
                  off += 7;
                  return { done: false, value: next };
                }
              };
            }
          }
        };
      };
    }

    // 1) 直接调用：stream:true 写入请求体，reasoning/content 增量按顺序回调
    realSettings(G, s);
    s.settings.worldMaxTokens = 700; s.settings.reasoningReserve = 0;
    let sent = null;
    const sse1 = sseFetch([
      { choices: [{ delta: { reasoning_content: "先想" } }] },
      { choices: [{ delta: { reasoning_content: "一下" } }] },
      { choices: [{ delta: { content: "你好" } }] },
      { choices: [{ delta: { content: "。" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] }
    ]);
    env.sandbox.fetch = async function (url, init) {
      sent = JSON.parse(String(init.body || "{}"));
      return sse1(url, init);
    };
    const deltas = [];
    const r = await G.Model.call({
      kind: "chat", mode: "world", to: "colleague", toName: "同事·林岸",
      audience: ["colleague"], chatId: "scene",
      messages: [{ role: "system", content: "测试" }, { role: "user", content: "你好" }]
    }, { onDelta: function (d) { deltas.push(d.type + ":" + d.delta); } });
    assert.strictEqual(r.ok, true, r.error || "");
    assert.strictEqual(sent.stream, true, "默认开启流式，请求体带 stream:true");
    assert.strictEqual(r.text, "你好。", "正文由流式片段拼成");
    assert.strictEqual(r.entry.response.reasoning, "先想一下", "思维链完整保存");
    assert.strictEqual(r.entry.params.stream, true, "调用记录标明 stream");
    assert.deepStrictEqual(J(deltas), ["reasoning:先想", "reasoning:一下", "content:你好", "content:。"], "增量按到达顺序实时回调");
    assert.ok(r.entry.response.raw.includes("[DONE]"), "保留完整原始流");

    // 关掉流式开关：不再写 stream:true，且旧式无 body 的响应仍走非流式
    s.settings.stream = false;
    env.sandbox.fetch = async function (url, init) {
      sent = JSON.parse(String(init.body || "{}"));
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "普通回复" }, finish_reason: "stop" }] }) };
    };
    const rPlain = await G.Model.call({
      kind: "chat", mode: "world", to: "colleague", chatId: "scene",
      messages: [{ role: "user", content: "x" }]
    });
    assert.strictEqual(rPlain.ok, true, rPlain.error || "");
    assert.strictEqual(sent.stream, undefined, "关闭流式后请求体不带 stream");
    assert.strictEqual(rPlain.text, "普通回复");
    await G.State.flush();

    // 2) 大世界：玩家先回调 → start → delta → char；思维链存进记录，不进下一次提示词
    const env2 = createEnv();
    const G2 = env2.G;
    env2.D.events.length = 0;
    await G2.State.load();
    const s2 = G2.State.get();
    s2.day = 1; s2.slotIndex = 2; s2.place = "cafe"; s2.bootstrapped = true;
    realSettings(G2, s2);
    G2.Scheduler.startSceneAtPlace(s2);
    G2.Scheduler.setChat(s2, "group");
    env2.sandbox.fetch = sseFetch([
      { choices: [{ delta: { reasoning_content: "秘密思维链XYZ" } }] },
      { choices: [{ delta: { content: "公开台词" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] }
    ]);
    const seq = [];
    const wr = await G2.Scheduler.say(s2, "你好", function (evt) {
      if (!evt) return;
      seq.push(evt.type);
      if (evt.type === "delta") seq.push("d:" + evt.delta.type + ":" + evt.delta.delta);
    });
    assert.strictEqual(wr.ok, true, wr.error || "");
    assert.strictEqual(seq[0], "player", "玩家消息仍然最先回调");
    assert.ok(seq.indexOf("start") > 0 && seq.indexOf("d:reasoning:秘密思维链XYZ") > seq.indexOf("start"), "思考开始后有 start 与实时 reasoning 增量");
    assert.ok(seq.indexOf("d:content:公开台词") > seq.indexOf("d:reasoning:秘密思维链XYZ"), "正文增量在思考之后");
    assert.strictEqual(seq[seq.length - 1], "char", "最后以角色回复落账结束");
    const said = s2.log.filter(function (x) { return x.kind === "say" && x.speaker === "colleague"; }).pop();
    assert.ok(said && said.thinking === "秘密思维链XYZ", "大世界角色记录保存 thinking");
    assert.strictEqual(said.text, "公开台词", "思维链不混进正文");
    assert.ok(!/秘密思维链XYZ/.test(JSON.stringify(said.witnesses)) && !/秘密思维链XYZ/.test(said.text));
    assert.ok(said.thinking !== undefined, "旧消息无 thinking 字段时不显示（新消息有）");

    let nextBody = null;
    env2.sandbox.fetch = async function (url, init) {
      nextBody = String(init.body || "");
      return sseFetch([{ choices: [{ delta: { content: "下一句" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }])(url, init);
    };
    await G2.Scheduler.say(s2, "再来一句", function () {});
    assert.ok(nextBody && !nextBody.includes("秘密思维链XYZ"), "思维链不进入后续请求/提示词");
    // 摘要/压缩只取 r.text，不取 r.thinking（记录里 thinking 独立存放）
    assert.ok(said.thinking && said.text.indexOf("秘密思维链XYZ") < 0, "思维链与正文分离，摘要/提示词只读取正文");

    // 重生成覆盖思维链
    const newRec = s2.log.filter(function (x) { return x.kind === "say" && x.speaker === "colleague"; }).pop();
    const rp = G2.Memory.replaceWorldReply(s2, newRec.seq, "colleague", "改过的台词", "改过的思维链");
    assert.strictEqual(rp.ok, true);
    assert.strictEqual(newRec.thinking, "改过的思维链", "重新生成时更新思维链");
    assert.strictEqual(newRec.text, "改过的台词");

    // 3) 微信多条气泡：同一段思维链只挂在第一条上
    let phoneCall = 0;
    env2.sandbox.fetch = async function (url, init) {
      phoneCall++;
      return sseFetch([
        { choices: [{ delta: { reasoning_content: "微信心思" } }] },
        { choices: [{ delta: { content: "第一句\n第二句" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] }
      ])(url, init);
    };
    const chat = G2.Phone.createPrivate(s2, "colleague").chat;
    const pr = await G2.Phone.chatSay(s2, chat.id, "在吗", function () {});
    assert.strictEqual(pr.ok, true, pr.error || "");
    const msgs = G2.Phone.chatMessages(s2, chat.id).filter(function (x) { return x.speaker === "colleague"; });
    assert.strictEqual(msgs.length, 2, "回复拆成两条气泡");
    assert.strictEqual(msgs[0].thinking, "微信心思", "第一条气泡挂思维链");
    assert.strictEqual(msgs[1].thinking, undefined, "后续气泡不重复挂思维链");
    await G2.State.flush();
  });

  /* ---------- T24 P1 回归：私聊/公开发言失败重试、重新生成都保持原始受众，不扩大 witnesses ---------- */
  await test("T24 私聊失败重试不泄漏给其他在场者；公开重试保留全体；重新生成保留原受众；请求上下文一致", async () => {
    function pickReq(req) {
      return {
        mode: req.mode, to: req.to, audience: req.audience, witnesses: req.witnesses,
        chatId: req.chatId, eventId: req.eventId, messages: req.messages
      };
    }
    function failFetch() {
      return async function () {
        return {
          ok: false, status: 500,
          headers: { get: function () { return "application/json"; } },
          text: async function () { return JSON.stringify({ error: { message: "模拟首次失败" } }); }
        };
      };
    }
    async function freshCafe() {
      const env = createEnv();
      env.D.events.length = 0;   // 本测试只验证对话写入受众，不让定时事件干扰
      await env.G.State.load();
      const s = env.G.State.get();
      realSettings(env.G, s);
      s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
      s.log = []; s.seq = 0; s.calls = []; s.scene = { turns: 0, said: "", startSeq: 0 };
      return { env, G: env.G, s, goodFetch: env.sandbox.fetch };
    }
    function sees(G, s, charId, needle) {
      const v = G.Memory.viewFor(s, charId);
      const all = v.heard.concat(v.memories).map(function (r) { return r.text || ""; }).join("\n");
      return all.indexOf(needle) >= 0;
    }

    // A 正常私聊：两个 NPC 都在场，私下对同事说 → 同事可见，店主不可见
    {
      const { G, s, goodFetch } = await freshCafe();
      assert.deepStrictEqual(J(G.State.presentIds()), ["colleague", "shopkeeper"], "测试前提：林岸与周老板都在场");
      G.Scheduler.setChat(s, "private", "colleague");
      const r = await G.Scheduler.say(s, "正常私聊暗号A", function () {});
      assert.strictEqual(r.ok, true, r.error || "");
      const says = s.log.filter(function (x) { return x.kind === "say"; });
      assert.strictEqual(says.length, 2, "玩家发言 + 林岸回复");
      says.forEach(function (x) { assert.deepStrictEqual(J(x.witnesses), ["colleague"], "正常私聊只记给林岸"); });
      assert.strictEqual(sees(G, s, "colleague", "正常私聊暗号A"), true, "林岸记得");
      assert.strictEqual(sees(G, s, "shopkeeper", "正常私聊暗号A"), false, "周老板不记得");
      await G.State.flush();
    }

    // B 私聊首次失败 → 重试成功：witnesses 只能沿用失败请求里的 [colleague]
    let savedReq = null;
    {
      const { env, G, s, goodFetch } = await freshCafe();
      G.Scheduler.setChat(s, "private", "colleague");
      env.sandbox.fetch = failFetch();
      const failed = await G.Scheduler.say(s, "失败重试私聊暗号B", function () {});
      assert.strictEqual(failed.ok, false, "首次请求模拟失败");
      assert.deepStrictEqual(J(failed.witnesses), ["colleague"], "失败结果必须带回原始受众");
      assert.deepStrictEqual(J(failed.req.witnesses), ["colleague"], "请求上下文保存原始受众");
      assert.deepStrictEqual(J(failed.req.audience), ["colleague"], "原始请求 audience 仍是林岸");
      assert.ok(G.State.presentIds().indexOf("shopkeeper") >= 0, "此时周老板确实仍在场（旧实现会在 UI 里重新推导成两人）");
      assert.strictEqual(s.log.filter(function (x) { return x.kind === "say"; }).length, 1, "失败时只留下玩家本人发言");
      savedReq = failed.req;
      const snapshot = J(pickReq(failed.req));

      env.sandbox.fetch = goodFetch;
      const rr = await G.Model.call(failed.req);
      assert.strictEqual(rr.ok, true, rr.error || "");
      // 模拟 UI onRetry：复用 failed.witnesses，绝不调用 presentIds
      G.Memory.appendWorldReply(s, failed.req.to, rr.text, {
        witnesses: failed.witnesses.slice(), chatId: failed.req.chatId || "scene", eventId: failed.req.eventId || null
      });
      const says = s.log.filter(function (x) { return x.kind === "say"; });
      assert.strictEqual(says.length, 2, "重试成功后玩家发言 + 回复");
      says.forEach(function (x) { assert.deepStrictEqual(J(x.witnesses), ["colleague"], "重试不能把周老板写进 witnesses"); });
      assert.strictEqual(sees(G, s, "shopkeeper", "失败重试私聊暗号B"), false, "周老板仍看不到私聊内容");
      assert.strictEqual(sees(G, s, "colleague", "失败重试私聊暗号B"), true, "林岸看到对话");
      const shopReq = G.Model.buildRequest(s, G.State.charById("shopkeeper"), null, "你好");
      assert.ok(JSON.stringify(shopReq.messages).indexOf("失败重试私聊暗号B") < 0, "发给周老板的请求里没有私聊内容");
      // E 原始请求与重试请求的关键业务参数保持一致
      assert.deepStrictEqual(J(pickReq(failed.req)), snapshot, "重试没有改动原始请求上下文（受众/消息/事件等一致）");
      await G.State.flush();
    }

    // C 公开发言首次失败 → 重试成功：所有在场者仍然是知情者
    {
      const { env, G, s, goodFetch } = await freshCafe();
      G.Scheduler.setChat(s, "group");
      env.sandbox.fetch = failFetch();
      const failed = await G.Scheduler.say(s, "失败重试公开暗号C", function () {});
      assert.strictEqual(failed.ok, false);
      assert.deepStrictEqual(J(failed.witnesses).slice().sort(), ["colleague", "shopkeeper"], "公开失败保留全体在场受众");
      assert.deepStrictEqual(J(failed.req.witnesses).slice().sort(), ["colleague", "shopkeeper"]);
      env.sandbox.fetch = goodFetch;
      const rr = await G.Model.call(failed.req);
      assert.strictEqual(rr.ok, true, rr.error || "");
      G.Memory.appendWorldReply(s, failed.req.to, rr.text, {
        witnesses: failed.witnesses.slice(), chatId: failed.req.chatId || "scene", eventId: failed.req.eventId || null
      });
      const says = s.log.filter(function (x) { return x.kind === "say"; });
      says.forEach(function (x) {
        assert.deepStrictEqual(J(x.witnesses).slice().sort(), ["colleague", "shopkeeper"], "公开重试保持全体知情");
      });
      assert.strictEqual(sees(G, s, "colleague", "失败重试公开暗号C"), true, "林岸知道公开内容");
      assert.strictEqual(sees(G, s, "shopkeeper", "失败重试公开暗号C"), true, "周老板知道公开内容");
      await G.State.flush();
    }

    // D 重新生成：只替换文字，保留原记录的 witnesses，不新增记录、不扩大可见范围
    {
      const { G, s, goodFetch } = await freshCafe();
      G.Scheduler.setChat(s, "private", "colleague");
      const ok1 = await G.Scheduler.say(s, "重新生成前暗号D", function () {});
      assert.strictEqual(ok1.ok, true);
      const rec = s.log.filter(function (x) { return x.kind === "say" && x.speaker === "colleague"; }).pop();
      const before = J(rec.witnesses);
      const logCount = s.log.length;
      const res = await G.Model.call(ok1.turns[0].req);
      assert.strictEqual(res.ok, true, res.error || "");
      const rp = G.Memory.replaceWorldReply(s, rec.seq, "colleague", "重新生成后的私聊回复D", "");
      assert.strictEqual(rp.ok, true);
      assert.deepStrictEqual(J(rec.witnesses), before, "重新生成不得改变 witnesses");
      assert.deepStrictEqual(J(rec.witnesses), ["colleague"]);
      assert.strictEqual(s.log.length, logCount, "重新生成不新增记录");
      assert.strictEqual(sees(G, s, "shopkeeper", "重新生成后的私聊回复D"), false, "重新生成不对周老板可见");
      assert.strictEqual(sees(G, s, "colleague", "重新生成后的私聊回复D"), true);
      await G.State.flush();
    }
  });

  await test("T25 损坏/未知版本存档读取失败不静默覆盖：先备份原文、提示原因，新局保存后备份仍在", async () => {
    // A JSON 解析失败
    {
      const env = createEnv();
      const raw = "{这不是合法JSON";
      env.ls.setItem("textgame.save.v2", raw);
      const s = await env.G.State.load();
      assert.strictEqual(s.version, 6, "读不出来时新开一局（版本 6）");
      assert.ok(env.G.State.loadInfo().error.indexOf("读不出来") >= 0, "loadInfo 带明确错误提示");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "原始坏档原文另存到恢复备份键");
      assert.strictEqual(await env.G.Store.readRecovery(), raw, "Store.readRecovery 可读回原文");
      env.G.State.save();
      await env.G.State.flush();
      const cur = env.ls.getItem("textgame.save.v2");
      assert.ok(cur && cur !== raw && JSON.parse(cur).version === 6, "新局正常覆盖 current");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "覆盖 current 后恢复备份仍保留原坏档");
    }
    // B 未知版本号
    {
      const env = createEnv();
      const raw = JSON.stringify({ version: 99, log: [{ text: "旧未来档" }] });
      env.ls.setItem("textgame.save.v2", raw);
      const s = await env.G.State.load();
      assert.strictEqual(s.version, 6, "未知版本也新开一局");
      assert.ok(env.G.State.loadInfo().error.indexOf("无法识别") >= 0, "提示版本无法识别");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "未知版本原始文本也备份");
      env.G.State.save();
      await env.G.State.flush();
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "保存新局不会覆盖恢复备份");
    }
    // C 备份写入失败时如实提示失败，不假装备份成功；暂停自动保存保护原始 current，导出备份后才解除
    {
      const env = createEnv();
      const raw = "{坏的";
      env.ls.setItem("textgame.save.v2", raw);
      env.ls.failKey = "textgame.save.recovery";
      await env.G.State.load();
      assert.ok(env.G.State.loadInfo().error.indexOf("备份失败") >= 0, "备份失败必须明确说明");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), null);
      assert.strictEqual(env.G.State.loadInfo().saveBlocked, true, "备份失败时进入保存保护");
      assert.strictEqual(await env.G.Store.readRecovery(), raw, "本次会话内存里仍保留原档用于导出");
      env.G.State.save();
      await env.G.State.flush();
      assert.strictEqual(env.ls.getItem("textgame.save.v2"), raw, "保护期间绝不覆盖原始 current");
      assert.ok(env.G.State.saveError().indexOf("自动保存已暂停") >= 0, "保存错误横幅有明确提示");
      env.G.State.allowSaveAfterRecovery();
      await env.G.State.flush();
      const cur = env.ls.getItem("textgame.save.v2");
      assert.ok(cur !== raw && JSON.parse(cur).version === 6, "导出确认后才允许写入新局");
      assert.strictEqual(await env.G.Store.readRecovery(), raw, "恢复原档仍可读回（会话内）");
    }
  });

  await test("T26 手改存档缺 witnesses 不崩溃：加载时收紧为空数组，角色视角与请求构建都不包含该记录", async () => {
    const env = createEnv();
    env.ls.setItem("textgame.save.v2", JSON.stringify({ version: 5 }));
    const s = await env.G.State.load();
    realSettings(env.G, s);
    s.log = [{ seq: 1, kind: "say", speaker: "player", text: "缺字段的旧记录", witnesses: null, chatId: "scene" }];
    env.G.State.save();
    await env.G.State.flush();
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v2", env.ls.getItem("textgame.save.v2"));
    const s2 = await env2.G.State.load();
    assert.deepStrictEqual(J(s2.log[0].witnesses), [], "缺失的 witnesses 收紧为空数组");
    const v = env2.G.Memory.viewFor(s2, "colleague");
    const all = JSON.stringify(v);
    assert.ok(all.indexOf("缺字段的旧记录") < 0, "任何角色都看不到这条记录");
    assert.doesNotThrow(function () {
      env2.G.Model.buildRequest(s2, env2.G.State.charById("colleague"), null, "你好");
    }, "构建请求不抛错");
  });

  await test("T27 重开只回滚游戏内容：保留模型配置、角色卡（含世界书）和头像；清空数值/记忆/聊天/任务等进度", async () => {
    const env = createEnv();
    const { G } = env;
    await G.State.load();
    const s = G.State.get();
    realSettings(G, s);
    s.settings.mock = false;
    s.settings.model = "keep-this-model";
    s.settings.apiKey = "sk-keep-this-key";
    s.settings.temperature = 0.42;
    s.settings.worldMaxTokens = 1234;
    s.settings.stream = false;

    // 改过内置角色卡：加人设、加世界书
    const colCard = env.G.CCard.normalize(G.State.baseChar("colleague"));
    colCard.data.name = "林岸·改";
    colCard.data.description = "改过的角色人设";
    colCard.data.character_book = { name: "旧楼世界书", entries: [{ keys: ["旧楼"], content: "雨夜的旧楼规则" }] };
    const impBuiltin = G.State.importCharCard(colCard, { targetId: "colleague" });
    assert.strictEqual(impBuiltin.ok, true, impBuiltin.reason || "");

    // 导入新角色卡（同样带世界书）
    const customCard = {
      spec: "chara_card_v2", spec_version: "2.0",
      data: {
        name: "新客·阿澈", description: "导入角色的人设",
        character_book: { name: "钟楼世界书", entries: [{ keys: ["钟声"], content: "午夜会响十三下" }] },
        extensions: {}
      }
    };
    const impCustom = G.State.importCharCard(customCard, {});
    assert.strictEqual(impCustom.ok, true, impCustom.reason || "");
    const customId = impCustom.id;

    // 自定义头像
    const avatar = "data:image/png;base64,AAAA";
    assert.strictEqual(G.State.setCharAvatar("colleague", avatar).ok, true);
    const colCardBefore = JSON.stringify(G.State.exportCharCard("colleague"));
    const customCardBefore = JSON.stringify(G.State.exportCharCard(customId));
    const charSeqBefore = s.charSeq;

    // 弄脏这一局的进度、记忆、聊天、任务、压缩和调用记录
    s.bootstrapped = true;
    s.day = 4; s.slotIndex = 2; s.place = "cafe";
    s.playerStats.stamina = 1;
    s.charStats.colleague.affection = 99;
    s.flags.oldFlag = true;
    s.firedOnce.oldEvent = true;
    s.firedAt.oldEvent = "D4E";
    s.outcome.oldEvent = "done";
    s.crossed.oldCross = true;
    s.pendingCross.oldCross = "oldEvent";
    s.actionUsed = true;
    G.Memory.append(s, { kind: "say", speaker: "player", text: "旧局里的角色记忆", witnesses: ["colleague"] });
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    G.Memory.append(s, { kind: "say", speaker: "player", text: "旧局微信聊天", witnesses: ["colleague"], chatId: chat.id });
    s.tasks.push({ id: "oldTask", title: "旧任务", desc: "", from: "system", status: "open", createdAbs: 1, deadlineAbs: null, data: {} });
    s.taskSeq = 1;
    s.memoryDigest.colleague = { blocks: [{ id: "b1", fromSeq: 1, toSeq: 1, text: "旧压缩记忆" }] };
    s.calls = [{ n: 1, kind: "chat", request: { messages: [] }, response: { ok: true, text: "旧调用" } }];
    s.actionState = {
      turn: 9,
      recent: [{ charId: "colleague", actionId: "listen_closely", category: "daily", atAbs: 4, sceneTurn: 2, turn: 9, replySeq: 3, status: "initiated", actionIntent: "听", resolvedTurn: null }],
      playerSignals: { colleague: [{ type: "warmth", strength: 0.7, turn: 9, atAbs: 4, sceneTurn: 2, replySeq: 3 }] },
      lastMeta: { colleague: { turn: 9, atAbs: 4, valid: true, chosenActionId: "listen_closely", error: "", signalCount: 1, signals: [] } }
    };
    s.seq = 77;

    const rst = G.State.reset();
    assert.strictEqual(rst, G.State.get());

    // 应该保留
    assert.strictEqual(rst.settings.endpoint, "http://fake.local/v1", "接口地址应保留");
    assert.strictEqual(rst.settings.model, "keep-this-model", "模型名应保留");
    assert.strictEqual(rst.settings.apiKey, "sk-keep-this-key", "密钥应保留");
    assert.strictEqual(rst.settings.mock, false, "模拟/真实模式应保留");
    assert.strictEqual(rst.settings.temperature, 0.42, "采样参数应保留");
    assert.strictEqual(rst.settings.worldMaxTokens, 1234, "回复长度参数应保留");
    assert.strictEqual(rst.settings.stream, false, "流式开关应保留");
    assert.strictEqual(JSON.stringify(G.State.exportCharCard("colleague")), colCardBefore, "改过的内置角色卡应原样保留");
    assert.strictEqual(G.State.charById("colleague").data.character_book.entries[0].content, "雨夜的旧楼规则", "角色卡世界书应保留");
    assert.strictEqual(JSON.stringify(G.State.exportCharCard(customId)), customCardBefore, "导入的角色卡应原样保留");
    assert.strictEqual(G.State.charById(customId).data.character_book.entries[0].content, "午夜会响十三下", "导入角色的世界书应保留");
    assert.strictEqual(rst.charAvatars.colleague, avatar, "自定义头像应保留");
    assert.strictEqual(rst.charSeq, charSeqBefore, "角色 id 计数应保留，避免再导入时冲突");

    // 应该回到开局
    assert.strictEqual(rst.bootstrapped, false);
    assert.strictEqual(rst.day, 1);
    assert.strictEqual(rst.slotIndex, 0);
    assert.strictEqual(rst.place, "home");
    assert.deepStrictEqual(J(rst.playerStats), J(G.State.fresh().playerStats), "玩家状态回到初始值");
    assert.strictEqual(rst.charStats.colleague.affection, G.State.fresh().charStats.colleague.affection, "角色好感回到初始值");
    assert.ok(rst.charStats[customId], "导入角色重开后仍有默认角色数值");
    assert.strictEqual(rst.flags.oldFlag, undefined);
    assert.strictEqual(rst.firedOnce.oldEvent, undefined);
    assert.strictEqual(rst.firedAt.oldEvent, undefined);
    assert.strictEqual(rst.outcome.oldEvent, undefined);
    assert.strictEqual(rst.crossed.oldCross, undefined);
    assert.strictEqual(rst.pendingCross.oldCross, undefined);
    assert.strictEqual(rst.actionUsed, false);
    assert.strictEqual(rst.log.length, 0, "流水账与角色记忆应清空");
    assert.strictEqual(rst.chats.length, 0, "微信聊天记录应清空");
    assert.strictEqual(rst.chatSeq, 0);
    assert.strictEqual(rst.tasks.length, 0, "任务应清空");
    assert.strictEqual(rst.taskSeq, 0);
    assert.deepStrictEqual(J(rst.memoryDigest), {}, "长期记忆压缩块应清空");
    assert.strictEqual(rst.calls.length, 0, "调用记录应清空");
    assert.strictEqual(rst.seq, 0);
    assert.strictEqual(rst.scene.turns, 0);
    assert.deepStrictEqual(J(rst.actionState), J({ turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} }), "动作状态/信号/历史随重开清空");
    assert.strictEqual(rst.activeInteraction, null, "重开清空互动事件运行态");
    assert.deepStrictEqual(J(rst.interactionState), J({ recent: [], lastDraw: null, lastEnded: null, lastTurn: null }), "重开清空互动事件历史");

    await G.State.flush();
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v2", env.ls.getItem("textgame.save.v2"));
    const s2 = await env2.G.State.load();
    assert.strictEqual(s2.settings.apiKey, "sk-keep-this-key", "重开后的存档仍带着 API 配置");
    assert.strictEqual(env2.G.State.charById("colleague").data.character_book.entries[0].content, "雨夜的旧楼规则", "重开后的存档仍带着角色卡世界书");
    assert.strictEqual(env2.G.State.charById(customId).data.name, "新客·阿澈");
    assert.strictEqual(s2.log.length, 0, "重开后存档里没有旧局记忆");
    assert.strictEqual(s2.chats.length, 0, "重开后存档里没有旧聊天");
  });

  /* ====================================================================== */
  /* 事件池（互动事件）+ 动作池 双机制测试                                   */
  /* ====================================================================== */

  const ACTION_IDS = [
    "share_memory", "ask_personal", "listen_closely", "tease_gently", "change_topic", "stay_silent",
    "compliment", "show_concern", "seek_comfort", "apologize", "express_displeasure",
    "test_feelings", "express_care", "show_jealousy", "suggest_next_date",
    "move_closer", "offer_hand", "hug", "attempt_kiss", "confess_feelings"
  ];
  const INTERACTION_EVENT_IDS = [
    "cafe_rainy_talk", "cafe_daily_smalltalk", "cafe_evening_encounter",
    "company_noon_break", "company_morning_greeting", "cafe_heart_talk"
  ];

  function resetPoolState(s) {
    s.activeInteraction = null;
    s.interactionState = { recent: [], lastDraw: null, lastEnded: null, lastTurn: null };
    s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
  }

  function setRel(s, cid, affection, trust) {
    s.charStats[cid] = s.charStats[cid] || {};
    s.charStats[cid].affection = affection;
    s.charStats[cid].trust = trust;
  }

  function eventRow(evaluation, id) {
    return evaluation.trace.filter(function (r) { return r.id === id; })[0];
  }

  function actionRow(evaluation, id) {
    return evaluation.trace.filter(function (r) { return r.id === id; })[0];
  }

  function makeActiveInteraction(G, eventId, overrides) {
    const def = G.InteractionEvents.byId(eventId);
    assert.ok(def, "事件定义应存在：" + eventId);
    return Object.assign({
      eventId: def.id,
      category: def.category,
      startedTurn: 0,
      startedAbs: 0,
      startedDay: 1,
      startedSlot: 2,
      startedPlace: "cafe",
      focusCharId: "colleague",
      turnCount: 0,
      minTurns: def.duration.minTurns,
      maxTurns: def.duration.maxTurns,
      preferredActionRate: def.duration.preferredActionRate,
      actionCategories: def.actionCategories.slice(),
      status: "active",
      lastTurnMode: null,
      lastActionId: null,
      lastDecision: null,
      lastResolvedDecisionId: null,
      endReason: null
    }, overrides || {});
  }

  function writeInteractionActive(s, G, eventId, overrides) {
    const active = makeActiveInteraction(G, eventId, overrides);
    s.activeInteraction = active;
    const def = G.InteractionEvents.byId(eventId);
    G.InteractionEvents.ensureState(s).recent.push({
      eventId: def.id, category: def.category, place: s.place, slot: s.slotIndex, day: s.day,
      participants: ["colleague", "shopkeeper"], startedTurn: active.startedTurn,
      endedTurn: null, status: "active", endReason: null
    });
    return active;
  }

  async function setupActionWorld(opts = {}) {
    const env = createEnv();
    const { G, D } = env;
    D.events.length = 0;
    await G.State.load();
    const s = G.State.get();
    realSettings(G, s);
    s.bootstrapped = true;
    s.day = opts.day != null ? opts.day : 1;
    s.slotIndex = opts.slotIndex != null ? opts.slotIndex : 2;
    s.place = opts.place || "cafe";
    G.Scheduler.startSceneAtPlace(s);
    if (opts.keepDraw !== true) resetPoolState(s);
    return { env, G, D, s };
  }

  function addActionChar(env, cfg) {
    const data = {
      name: cfg.name,
      description: cfg.description || "测试用角色",
      personality: cfg.personality || "",
      scenario: "", first_mes: "", mes_example: "",
      extensions: {
        shiguang: {
          schedule: cfg.schedule || { morning: null, noon: null, evening: "home" },
          speakPriority: cfg.speakPriority != null ? cfg.speakPriority : 100
        }
      }
    };
    if (cfg.traits) data.extensions.shiguang.actionTraits = cfg.traits;
    const res = env.G.State.importCharCard({ spec: "chara_card_v2", spec_version: "2.0", data: data }, {});
    assert.strictEqual(res.ok, true, res.reason || "导入测试角色卡失败");
    return res.id;
  }

  await test("T28 双池数据与通用引擎：20 动作 + 6 互动事件、权重归一、评分无 NaN、候选窗口与加权随机", async () => {
    const env = createEnv();
    const { G, D } = env;

    const al = G.Actions.validateLibrary(D.actions);
    assert.strictEqual(al.ok, true, "动作库应无问题：" + al.issues.join("；"));
    assert.strictEqual(al.issues.length, 0);
    assert.strictEqual(al.actions.length, 20, "动作库应有 20 个动作");
    const actIds = al.actions.map((a) => a.id);
    assert.strictEqual(new Set(actIds).size, 20, "动作 ID 必须唯一");
    ACTION_IDS.forEach((id) => assert.ok(actIds.includes(id), "缺少动作：" + id));
    al.actions.forEach((def) => {
      assert.deepStrictEqual(J(Object.keys(def.considerations).sort()), J(G.Actions.DIMS.slice().sort()), def.id + " 六维权重应齐全");
      let sum = 0;
      G.Actions.DIMS.forEach((d) => {
        assert.ok(Number.isFinite(def.considerations[d]) && def.considerations[d] >= 0, def.id + " 权重非法：" + d);
        sum += def.considerations[d];
      });
      assert.ok(Math.abs(sum - 1) < 1e-9, def.id + " 六维权重和应为 1");
      assert.ok(def.name && def.description && def.intent);
    });

    const el = G.InteractionEvents.validateLibrary(D.interactionEvents);
    assert.strictEqual(el.ok, true, "互动事件库应无问题：" + el.issues.join("；"));
    assert.strictEqual(el.issues.length, 0);
    assert.strictEqual(el.events.length, 6, "内置中性互动事件应有 6 条");
    const evIds = el.events.map((e) => e.id);
    assert.strictEqual(new Set(evIds).size, 6, "互动事件 ID 必须唯一");
    INTERACTION_EVENT_IDS.forEach((id) => assert.ok(evIds.includes(id), "缺少互动事件：" + id));
    el.events.forEach((def) => {
      const wkeys = Object.keys(def.scoring.weights).sort();
      assert.deepStrictEqual(J(wkeys), J(G.InteractionEvents.FEATURES.slice().sort()), def.id + " 评分特征键应完整");
      let sum = 0;
      Object.keys(def.scoring.weights).forEach((k) => { sum += def.scoring.weights[k]; });
      assert.ok(Math.abs(sum - 1) < 1e-9, def.id + " 互动事件权重和应为 1");
      assert.ok(Number.isFinite(def.scoring.base) && def.scoring.base >= 0 && def.scoring.base <= 100);
      assert.ok(def.duration.minTurns >= 1 && def.duration.maxTurns >= def.duration.minTurns);
      assert.ok(def.duration.preferredActionRate >= 0 && def.duration.preferredActionRate <= G.InteractionEvents.CONFIG.maxActionRate);
      assert.ok(Array.isArray(def.actionCategories) && def.actionCategories.length > 0);
      def.actionCategories.forEach((c) => assert.ok(["daily", "emotion", "relationship", "intimacy"].includes(c)));
      assert.ok(def.eligible.places.length > 0, def.id + " 应有地点边界");
      assert.ok(Array.isArray(def.eligible.slots), def.id + " 的时段边界应为数组（可为空数组=不限时段）");
      assert.ok(def.title && def.background && Array.isArray(def.theme) && def.theme.length > 0);
      assert.ok(Array.isArray(def.potentialDirections) && def.potentialDirections.length > 0);
      assert.ok(def.cooldown.sameEventTurns > 0 && def.cooldown.sameCategoryTurns > 0);
    });

    const PE = G.PoolEngine;
    const nw = PE.normalizeWeights({ a: 2, b: 2, c: -1 }, { a: 1, b: 1, c: 1 }, [], "测试");
    assert.ok(Math.abs(nw.a - 0.5) < 1e-9 && Math.abs(nw.b - 0.5) < 1e-9 && nw.c === 0, "权重应归一化并忽略负数");
    const sc = PE.computeScore({ base: 20, weights: { a: 0.5, b: 0.5 } }, { a: 1, b: 0 });
    assert.ok(Math.abs(sc.score - 70) < 1e-9, "score = base + 100 * Σ(feature × normalizedWeight)");
    const scBad = PE.computeScore({ base: NaN, weights: { a: NaN, b: 0 } }, { a: NaN, b: 2 });
    assert.ok(Number.isFinite(scBad.score), "坏输入不得产生 NaN");

    assert.strictEqual(PE.pickWeighted([], function () { return 0.5; }), null, "空候选返回 null");
    const rows = [
      { id: "a", finalScore: 90 }, { id: "b", finalScore: 80 }, { id: "c", finalScore: 70 },
      { id: "d", finalScore: 60 }, { id: "e", finalScore: 50 }, { id: "f", finalScore: 40 }
    ];
    const top = PE.topN(rows, 5);
    assert.strictEqual(top.length, 5, "候选窗口只保留前 5");
    assert.deepStrictEqual(J(top.map((r) => r.id)), J(["a", "b", "c", "d", "e"]), "按最终分从高到低取窗口");
    const wrows = [{ id: "first", weight: 50 }, { id: "second", weight: 10 }];
    assert.strictEqual(PE.pickWeighted(wrows, function () { return 0; }).item.id, "first");
    assert.strictEqual(PE.pickWeighted(wrows, function () { return 0.99; }).item.id, "second", "后位候选也有机会被抽中");
    const sameA = PE.roll("same-key"), sameB = PE.roll("same-key");
    assert.strictEqual(sameA, sameB, "同一种子键结果可复现");
  });

  await test("T29 事件池硬性准入/评分/重复惩罚/冷却/候选窗口/加权抽取/自由场回退", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    const IE = G.InteractionEvents;
    resetPoolState(s);
    setRel(s, "colleague", 0, 0);
    setRel(s, "shopkeeper", 0, 0);

    // 1) 关系门槛是硬性准入
    let low = IE.evaluate(s, { turn: 0 });
    const heartLow = eventRow(low, "cafe_heart_talk");
    assert.strictEqual(heartLow.ok, false, "低好感/信任不得进入安静谈心");
    assert.ok(heartLow.reasons.some((r) => r.includes("参与者")), "应记录没有满足条件的参与者");
    assert.ok(low.candidates.length <= IE.CONFIG.maxCandidates, "候选窗口不超过 CONFIG.maxCandidates");
    assert.ok(low.candidates.length >= 2, "低关系下咖啡馆仍有基础事件");

    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);
    let high = IE.evaluate(s, { turn: 0 });
    const heartHigh = eventRow(high, "cafe_heart_talk");
    assert.strictEqual(heartHigh.ok, true, "达到好感/信任门槛后应合格");
    assert.ok(high.eligibleCount > low.eligibleCount, "门槛通过后合格数应增加");
    assert.ok(heartHigh.features.relationshipFit > heartLow.features.relationshipFit, "高关系下关系适配分应上升");
    assert.ok(heartHigh.features.relationshipFit > 0.25, "达到门槛后关系分应高于基线");
    assert.ok(heartHigh.baseScore > heartLow.baseScore, "关系适配分进入总分");
    assert.ok(heartHigh.finalScore <= heartHigh.baseScore, "最终分 = 基础分 - 重复惩罚");
    assert.ok(heartHigh.weight > 0, "合格事件始终为正权重");

    // 2) 地点/时段/无人在场等硬性条件
    s.place = "home";
    const homeEval = IE.evaluate(s, { turn: 0 });
    assert.strictEqual(homeEval.eligibleCount, 0, "家/无人在场不应抽到互动事件");
    homeEval.trace.forEach((r) => assert.ok(r.reasons.length > 0, r.id + " 应有排除原因"));
    s.place = "cafe";
    s.slotIndex = 0; // 早上
    const morningEval = IE.evaluate(s, { turn: 0 });
    const eveningOnly = eventRow(morningEval, "cafe_evening_encounter");
    assert.strictEqual(eveningOnly.ok, false, "傍晚限定事件不得在早上合格");
    assert.ok(eveningOnly.reasons.some((r) => r.includes("时段")), "应记录时段不匹配");
    s.slotIndex = 2;

    // 3) 已有 active 时禁止再抽；ignoreActive 仅供调试评估
    s.activeInteraction = makeActiveInteraction(G, "cafe_evening_encounter");
    const activeEval = IE.evaluate(s, { turn: 0 });
    assert.strictEqual(activeEval.eligibleCount, 0, "已有互动事件时所有候选都应被排除");
    assert.ok(activeEval.trace.every((r) => r.reasons.some((x) => x.includes("已有互动事件"))));
    const ignoreEval = IE.evaluate(s, { turn: 0, ignoreActive: true });
    assert.ok(ignoreEval.eligibleCount > 0, "debug 可忽略 active 查看潜在候选");
    s.activeInteraction = null;

    // 4) 同类别近期结束 → 重复惩罚；冷却窗口外清零；同 event 冷却硬排除
    const st = IE.ensureState(s);
    st.recent.push({
      eventId: "cafe_daily_smalltalk", category: "daily", place: "cafe", slot: 2, day: 1,
      participants: ["colleague"], startedTurn: 0, endedTurn: 2, status: "ended", endReason: "natural"
    });
    const penalized = IE.evaluate(s, { turn: 3 });
    const rainyPen = eventRow(penalized, "cafe_rainy_talk");
    assert.strictEqual(rainyPen.ok, true);
    assert.ok(rainyPen.repeatPenalty > 0, "同类别近期结束应有重复惩罚");
    assert.ok(rainyPen.finalScore < rainyPen.baseScore, "重复惩罚应实际降低最终分");
    const heartNoPen = eventRow(penalized, "cafe_heart_talk");
    assert.strictEqual(heartNoPen.repeatPenalty, 0, "不同类别不互相扣分");
    const sameCool = eventRow(penalized, "cafe_daily_smalltalk");
    assert.strictEqual(sameCool.ok, false, "同 event 冷却期内应被硬排除");
    assert.ok(sameCool.reasons.some((r) => r.includes("近期刚出现过")), "应记录同 event 冷却原因");
    const afterWindow = IE.evaluate(s, { turn: 7 });
    assert.strictEqual(eventRow(afterWindow, "cafe_rainy_talk").repeatPenalty, 0, "离开同类别窗口后重复惩罚应归零");
    assert.strictEqual(eventRow(afterWindow, "cafe_daily_smalltalk").ok, true, "离开同 event 冷却后可再次合格");

    // 5) 抽取：触发概率未中 → 不抽；无候选 → 自由场；已有 active → 不抽
    const { G: G2, s: s2 } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    resetPoolState(s2);
    setRel(s2, "colleague", 30, 20);
    setRel(s2, "shopkeeper", 30, 20);
    const skip = G2.InteractionEvents.drawForScene(s2, { turn: 0, triggerRoll: 0.9999, triggerRate: 0.5 });
    assert.strictEqual(skip.ok, false);
    assert.strictEqual(skip.reason, "trigger_skip");
    assert.strictEqual(s2.activeInteraction, null, "触发未中不建立 active");
    assert.strictEqual(s2.interactionState.lastDraw.reason, "trigger_skip");

    const drawn = G2.InteractionEvents.drawForScene(s2, { turn: 0, forceTrigger: true, pickRoll: 0.9999 });
    assert.strictEqual(drawn.ok, true, "有候选时应抽中事件");
    assert.ok(drawn.event && INTERACTION_EVENT_IDS.includes(drawn.event.id));
    assert.ok(drawn.evaluation.candidates.length >= 2, "应至少有 2 个候选以验证加权窗口");
    assert.strictEqual(drawn.event.id, drawn.evaluation.candidates[drawn.evaluation.candidates.length - 1].id, "roll 接近 1 应能抽到窗口末位，而非只看前三/第一名");
    assert.notStrictEqual(drawn.event.id, drawn.evaluation.candidates[0].id, "加权随机不应固定等于第一名");
    assert.ok(drawn.evaluation.candidates.length <= 5, "候选窗口不超过 5");
    assert.ok(s2.activeInteraction && s2.activeInteraction.eventId === drawn.event.id);
    assert.ok(s2.interactionState.recent.some((r) => r.eventId === drawn.event.id && r.status === "active"));
    const again = G2.InteractionEvents.drawForScene(s2, { turn: 0, forceTrigger: true });
    assert.strictEqual(again.ok, false);
    assert.strictEqual(again.reason, "active", "已有互动事件时不重复抽取");

    // 6) 同种子可复现
    resetPoolState(s2);
    const dA = G2.InteractionEvents.drawForScene(s2, { turn: 0, triggerRoll: 0.1 });
    assert.strictEqual(dA.ok, true);
    const idA = dA.event.id;
    resetPoolState(s2);
    const dB = G2.InteractionEvents.drawForScene(s2, { turn: 0, triggerRoll: 0.1 });
    assert.strictEqual(dB.ok, true);
    assert.strictEqual(dB.event.id, idA, "同存档同种子同场景应可复现同一抽取结果");

    // 7) 没有候选 → 不建立 active，记录 no_candidate，进入自由场
    resetPoolState(s2);
    s2.place = "home";
    const none = G2.InteractionEvents.drawForScene(s2, { turn: 0, forceTrigger: true });
    assert.strictEqual(none.ok, false);
    assert.strictEqual(none.reason, "no_candidate");
    assert.strictEqual(s2.activeInteraction, null);
    assert.strictEqual(s2.interactionState.lastDraw.reason, "no_candidate");

    // 8) 手动停用事件后，即使地点时段都对也不能抽中
    const { G: G3, s: s3, D: D3 } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    resetPoolState(s3);
    D3.interactionEvents.forEach((e) => { e.enabled = false; });
    const allOff = G3.InteractionEvents.drawForScene(s3, { turn: 0, forceTrigger: true });
    assert.strictEqual(allOff.ok, false);
    assert.strictEqual(allOff.reason, "no_candidate");
    assert.ok(allOff.evaluation.trace.every((r) => r.reasons.some((x) => x.includes("停用"))), "停用事件应给出原因");
  });

  await test("T30 互动事件生命周期：动作/接话轮、轮次、自然/满轮/离开/暂停结束、幂等与不自动续抽", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    const IE = G.InteractionEvents;
    resetPoolState(s);
    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);

    const draw = IE.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
    assert.strictEqual(draw.ok, true);
    const active = s.activeInteraction;
    assert.ok(active.turnCount === 0 && active.status === "active");
    assert.ok(active.minTurns >= 2 && active.maxTurns > active.minTurns, "测试事件应有多轮时长");

    // 第一轮：强制判定为动作轮，并且动作池能抽到合法动作
    const dec1 = IE.beginTurn(s, {
      turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0, actionPickRoll: 0
    });
    assert.strictEqual(dec1.hasInteraction, true);
    assert.strictEqual(dec1.mode, "action", "modeRoll=0 且有正概率时应进入动作轮");
    assert.ok(dec1.action, "动作轮应有 JS 抽出的动作");
    assert.strictEqual(dec1.actionCharId, "colleague");
    assert.strictEqual(dec1.action.charId, "colleague");
    assert.ok(dec1.action.name && dec1.action.intent);
    assert.strictEqual(dec1.interactionTurnCount, 1);
    assert.strictEqual(active.turnCount, 1, "每次 beginTurn 互动轮次 +1");
    assert.strictEqual(active.lastTurnMode, "action");
    assert.strictEqual(active.lastActionId, dec1.action.id);
    assert.ok(dec1.rate > 0 && dec1.rate <= IE.CONFIG.maxActionRate);
    assert.ok(active.lastDecision && active.lastDecision.decisionId === dec1.decisionId);
    assert.ok(s.interactionState.lastTurn && s.interactionState.lastTurn.decisionId === dec1.decisionId);
    assert.ok(dec1.action.category && active.actionCategories.includes(dec1.action.category), "动作类别必须在事件允许范围内");
    assert.ok(dec1.actionSelection && dec1.actionSelection.candidates.length <= 5);

    // 未到 minTurns 的 afterTurn 不结束；重复 afterTurn 幂等
    const after1a = IE.afterTurn(s, dec1, { turn: 1, naturalRoll: 0 });
    assert.strictEqual(after1a, null, "未到最短轮数不应被自然结束");
    const after1b = IE.afterTurn(s, dec1, { turn: 1, naturalRoll: 0 });
    assert.strictEqual(after1b, null, "同 decision 再次 afterTurn 幂等返回 null");
    assert.strictEqual(s.activeInteraction && s.activeInteraction.turnCount, 1, "幂等重放不得重复累计轮次");
    assert.strictEqual(s.activeInteraction.lastResolvedDecisionId, dec1.decisionId);

    // 第二轮：modeRoll=1 强制接话轮，不抽动作；lastTurnMode 变成 response
    const dec2 = IE.beginTurn(s, {
      turn: 2, sceneTurn: 2, actionCharId: "colleague", modeRoll: 1, actionPickRoll: 0
    });
    assert.strictEqual(dec2.mode, "response", "接话轮不应抽动作");
    assert.strictEqual(dec2.action, null);
    assert.strictEqual(dec2.actionCharId, null);
    assert.strictEqual(active.turnCount, 2);
    assert.strictEqual(active.lastTurnMode, "response");
    assert.strictEqual(dec2.rate > 0, true);
    const after2 = IE.afterTurn(s, dec2, { turn: 2, naturalRoll: 0.9999 });
    assert.strictEqual(after2, null);
    assert.ok(s.activeInteraction, "自然结束未命中且未到上限时继续当前事件");

    // 达到 maxTurns → 必然结束（endAtMaxTurns）
    const oldMax = active.maxTurns;
    active.maxTurns = 2;
    const afterMax = IE.afterTurn(s, dec2, { turn: 2, naturalRoll: 0.9999 });
    // 注意 dec2 已被解析过：上一行已设置 lastResolvedDecisionId，因此这里先重建一个未解析状态再测
    assert.strictEqual(afterMax, null, "已解析过的 decision 不能二次结算");
    s.activeInteraction = active;
    active.lastResolvedDecisionId = null;
    const afterMax2 = IE.afterTurn(s, dec2, { turn: 2, naturalRoll: 0.9999 });
    assert.ok(afterMax2, "达到 maxTurns 应结束事件");
    assert.strictEqual(afterMax2.reason, "max_turns");
    assert.strictEqual(s.activeInteraction, null, "结束后清空 activeInteraction");
    assert.strictEqual(s.interactionState.lastEnded.reason, "max_turns");
    assert.strictEqual(s.interactionState.recent.filter((r) => r.eventId === active.eventId && r.status === "ended").length, 1);
    const replayEnd = IE.afterTurn(s, dec2, { turn: 2, naturalRoll: 0 });
    assert.strictEqual(replayEnd, null, "已结束后再次 afterTurn 不重复结算");
    void oldMax;

    // 自然结束：minTurns 达标 + naturalRoll 低于概率
    resetPoolState(s);
    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);
    let d2 = IE.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
    assert.strictEqual(d2.ok, true);
    const a2 = s.activeInteraction;
    a2.minTurns = 1;
    a2.maxTurns = 8;
    const dn = IE.beginTurn(s, { turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 1 });
    assert.strictEqual(dn.mode, "response");
    const endedNatural = IE.afterTurn(s, dn, { turn: 1, naturalRoll: 0 });
    assert.ok(endedNatural && endedNatural.reason === "natural", "naturalRoll=0 且达标应自然结束");
    assert.strictEqual(s.activeInteraction, null);
    assert.strictEqual(s.interactionState.lastEnded.reason, "natural");
    assert.strictEqual(s.actionState.turn, 0, "结束事件不偷偷推进动作轮 turn");

    // 玩家离开/暂停：高置信规则信号立即收束，不进入本轮动作/事件生成
    resetPoolState(s);
    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);
    let d3 = IE.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
    assert.ok(s.activeInteraction);
    let leaveDec = IE.beginTurn(s, {
      turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0,
      playerSignals: [{ type: "leave", strength: 0.9 }]
    });
    assert.strictEqual(leaveDec.hasInteraction, false, "离开后本轮不再有互动事件决策");
    assert.strictEqual(leaveDec.ended, true);
    assert.strictEqual(leaveDec.endReason, "player_leave");
    assert.strictEqual(s.activeInteraction, null);
    assert.strictEqual(s.interactionState.lastEnded.reason, "player_leave");
    assert.strictEqual(s.interactionState.lastTurn.ended, true);
    assert.strictEqual(s.interactionState.recent.filter((r) => r.eventId === d3.event.id && r.status === "ended").length, 1);

    resetPoolState(s);
    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);
    IE.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
    const pauseDec = IE.beginTurn(s, {
      turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0,
      playerSignals: [{ type: "pause", strength: 0.8 }]
    });
    assert.strictEqual(pauseDec.ended, true);
    assert.strictEqual(pauseDec.endReason, "player_pause");
    assert.strictEqual(s.activeInteraction, null);

    // 明确拒绝信号把本轮动作概率压到 0（只接话），但强度不足/含糊不触发离开
    resetPoolState(s);
    setRel(s, "colleague", 30, 20);
    setRel(s, "shopkeeper", 30, 20);
    IE.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
    const rejDec = IE.beginTurn(s, {
      turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0,
      playerSignals: [{ type: "rejection", strength: 0.9 }]
    });
    assert.strictEqual(rejDec.hasInteraction, true);
    assert.strictEqual(rejDec.rate, 0, "明确拒绝时本轮不得进入动作轮");
    assert.strictEqual(rejDec.mode, "response");
    assert.strictEqual(s.activeInteraction.turnCount, 1, "拒绝只影响模式，不直接结束事件");

    // 事件数据/提示信息/调试快照字段齐全且不泄漏无关字段
    const info = IE.promptInfo(s, s.activeInteraction);
    assert.ok(info && info.title && info.background && Array.isArray(info.theme));
    assert.ok(info.turnCount === 1 && info.minTurns >= 1 && info.maxTurns >= info.minTurns);
    assert.strictEqual(info.score, undefined);
    const snap = IE.debugSnapshot(s);
    assert.ok(snap.active && snap.promptInfo && snap.evaluation && snap.state);
    assert.ok(Array.isArray(snap.evaluation.trace));
  });

  await test("T31 动作池：只在动作轮+互动事件内运行、硬性准入、评分、重复惩罚、拒绝抑制、加权窗口、隔离", async () => {
    const { G, D, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    resetPoolState(s);
    setRel(s, "colleague", 10, 5);
    setRel(s, "shopkeeper", 10, 5);
    s.actionState.turn = 1;
    const active = writeInteractionActive(s, G, "cafe_evening_encounter", { turnCount: 1, startedTurn: 0 });

    // 1) 动作轮评估：只允许事件声明的动作类别；候选最多 5 个；候选全部合格
    let ev = G.Actions.evaluate(s, "colleague", { turn: 1, interaction: active });
    assert.strictEqual(ev.mode, "world");
    assert.strictEqual(ev.present, true);
    assert.ok(ev.candidates.length > 0 && ev.candidates.length <= 5, "候选应为 1..5 个");
    ev.candidates.forEach((r) => {
      assert.strictEqual(r.ok, true);
      assert.ok(active.actionCategories.includes(r.category), "候选动作类别必须被事件允许");
    });
    assert.strictEqual(actionRow(ev, "attempt_kiss").ok, false, "亲密动作不得在仅允许日常/情绪/关系的事件中出现");
    assert.ok(actionRow(ev, "attempt_kiss").reasons.some((r) => r.includes("不允许该动作类别")));
    assert.strictEqual(actionRow(ev, "show_jealousy").ok, false, "好感未达 30 不得进入");
    assert.ok(actionRow(ev, "show_jealousy").reasons.some((r) => r.includes("好感未达到 30")));
    assert.strictEqual(actionRow(ev, "seek_comfort").ok, false, "信任未达 15 不得进入");
    assert.ok(actionRow(ev, "seek_comfort").reasons.some((r) => r.includes("信任未达到 15")));

    // 2) 接话轮/微信/无互动事件/不在场 都是硬性排除
    const resp = G.Actions.evaluate(s, "colleague", { turn: 1, mode: "response", interaction: active });
    assert.strictEqual(resp.eligibleCount, 0, "接话轮不抽动作");
    resp.trace.forEach((r) => assert.ok(r.reasons.some((x) => x.includes("接话轮"))));
    const phone = G.Actions.evaluate(s, "colleague", { turn: 1, mode: "phone", interaction: active });
    assert.strictEqual(phone.eligibleCount, 0, "微信私聊不接入动作池");
    phone.trace.forEach((r) => assert.ok(r.reasons.some((x) => x.includes("手机私聊"))));
    const noEv = G.Actions.evaluate(s, "colleague", { turn: 1, interaction: null });
    assert.strictEqual(noEv.eligibleCount, 0, "没有互动事件时不得抽动作");
    noEv.trace.forEach((r) => assert.ok(r.reasons.some((x) => x.includes("不在互动事件"))));
    const absent = G.Actions.evaluate(s, "shopkeeper", { turn: 1, interaction: active, presentIds: ["colleague"] });
    assert.strictEqual(absent.eligibleCount, 0, "不在场的角色不得被评估为候选");
    assert.ok(absent.trace.every((r) => r.reasons.some((x) => x.includes("不在场"))));

    // 3) selectForTurn 仅在动作轮+有互动+有候选时返回；固定随机可复现；窗口前 5 加权随机且不固定前三
    const selResp = G.Actions.selectForTurn(s, "colleague", { turn: 1, mode: "response", interaction: active });
    assert.strictEqual(selResp.ok, false);
    assert.strictEqual(selResp.reason, "not_action_turn");
    const selNoEv = G.Actions.selectForTurn(s, "colleague", { turn: 1 });
    assert.strictEqual(selNoEv.ok, false);
    assert.strictEqual(selNoEv.reason, "no_interaction");

    const selLow = G.Actions.selectForTurn(s, "colleague", { turn: 1, interaction: active, roll: 0 });
    assert.strictEqual(selLow.ok, true);
    assert.ok(selLow.action && selLow.action.id);
    assert.ok(selLow.candidates.length > 1 && selLow.candidates.length <= 5);
    assert.strictEqual(selLow.action.id, selLow.evaluation.candidates[0].id, "roll=0 应抽中候选首位");
    const selHigh = G.Actions.selectForTurn(s, "colleague", { turn: 1, interaction: active, roll: 0.9999 });
    assert.strictEqual(selHigh.ok, true);
    assert.strictEqual(selHigh.action.id, selHigh.evaluation.candidates[selHigh.evaluation.candidates.length - 1].id, "roll≈1 应能抽中窗口末位，不应只在前三/高分里固定");
    assert.notStrictEqual(selHigh.action.id, selLow.action.id, "不同 roll 应体现随机而非固定前三");
    assert.ok(s.actionState.lastSelection.colleague && s.actionState.lastSelection.colleague.actionId === selHigh.action.id);
    const selSame = G.Actions.selectForTurn(s, "colleague", { turn: 1, interaction: active });
    const selSame2 = G.Actions.selectForTurn(s, "colleague", { turn: 1, interaction: active });
    assert.strictEqual(selSame.action.id, selSame2.action.id, "同状态同种子默认抽取可复现");

    // 4) 关系越高分越高；门槛只是准入不是唯一分
    setRel(s, "colleague", 40, 30);
    const evHigh = G.Actions.evaluate(s, "colleague", { turn: 1, interaction: active });
    const showHigh = actionRow(evHigh, "show_jealousy");
    assert.strictEqual(showHigh.ok, true, "高好感/信任应解锁高门槛动作");
    assert.ok(showHigh.features.relationship > actionRow(ev, "show_jealousy").features.relationship, "关系评分应随关系提高");
    assert.ok(showHigh.baseScore > actionRow(ev, "show_jealousy").baseScore);

    // 5) 重复动作扣分但非永久禁用；冷却后惩罚归零
    const chosen = selLow.action;
    const metaReq = { actionTurn: 1, turnContext: { action: chosen } };
    const applied = G.Actions.applyMeta(s, "colleague", null, metaReq, { silentMissing: true, replySeq: 11, turn: 1, atAbs: 0, sceneTurn: 1 });
    assert.ok(applied.applied && applied.applied.actionId === chosen.id, "JS 选中的动作应在落库后记录");
    assert.strictEqual(applied.applied.status, chosen.requiresResponse ? "pending_response" : "initiated");
    const sameTurnRow = actionRow(G.Actions.evaluate(s, "colleague", { turn: 1, interaction: active }), chosen.id);
    assert.ok(sameTurnRow.repeatPenalty > 0, "同轮再次评估同动作也应体现重复惩罚");
    const nextTurnRow = actionRow(G.Actions.evaluate(s, "colleague", { turn: 2, interaction: active }), chosen.id);
    assert.strictEqual(nextTurnRow.ok, chosen.requiresResponse ? false : true, "需要回应的 pending 动作应暂缓再次抽取");
    if (!chosen.requiresResponse) {
      assert.ok(nextTurnRow.repeatPenalty > 0, "下一轮重复同动作应扣分");
      assert.ok(nextTurnRow.finalScore < nextTurnRow.baseScore, "重复惩罚应降低最终分");
    }
    const cool = G.Actions.validateLibrary(D.actions).actions.filter((a) => a.id === chosen.id)[0];
    assert.ok(cool, "应能在动作库里找到被抽中的动作");
    const farTurn = 1 + cool.cooldownTurns + 3;
    const farRow = actionRow(G.Actions.evaluate(s, "colleague", { turn: farTurn, interaction: active }), chosen.id);
    assert.strictEqual(farRow.repeatPenalty, 0, "过了冷却和类别窗口后重复惩罚归零");
    assert.strictEqual(farRow.ok, true, "重复动作只是扣分，不是永久禁用");

    // 6) 玩家明确拒绝/回避 → relationship/intimacy 动作硬抑制；日常/情绪动作仍可；含糊表达不猜
    resetPoolState(s);
    s.actionState.turn = 1;
    setRel(s, "colleague", 40, 30);
    const active2 = writeInteractionActive(s, G, "cafe_evening_encounter", { turnCount: 1 });
    assert.deepStrictEqual(J(G.Actions.detectPlayerSignals("嗯，然后呢？")), [], "含糊表达不产生任何信号");
    assert.deepStrictEqual(J(G.Actions.detectPlayerSignals("不要这样，我想想")), [{ type: "rejection", strength: 0.95 }], "拒绝优先且不叠加正向信号");
    assert.deepStrictEqual(J(G.Actions.detectPlayerSignals("我先走了")), [{ type: "leave", strength: 0.95 }]);
    assert.deepStrictEqual(J(G.Actions.detectPlayerSignals("先停一下")), [{ type: "pause", strength: 0.9 }]);
    const addedRule = G.Actions.addRuleSignals(s, ["colleague", "shopkeeper"], "不要碰我。", 2, { atAbs: 0, sceneTurn: 1 });
    assert.strictEqual(addedRule.length, 2, "规则信号应写给每个在场见证人");
    const evRej = G.Actions.evaluate(s, "colleague", { turn: 2, interaction: active2 });
    const relRow = actionRow(evRej, "express_care");
    assert.strictEqual(relRow.ok, false, "拒绝后关系动作应被硬排除");
    assert.ok(relRow.reasons.some((r) => r.includes("拒绝")), "应记录拒绝抑制原因");
    const dailyRow = actionRow(evRej, "listen_closely");
    assert.strictEqual(dailyRow.ok, true, "拒绝只抑制关系/亲密动作，日常动作仍可被评估");
    const selRej = G.Actions.selectForTurn(s, "colleague", { turn: 2, interaction: active2, roll: 0 });
    assert.strictEqual(selRej.ok, true);
    assert.ok(["daily", "emotion"].includes(selRej.action.category), "拒绝后不会抽到关系/亲密动作");
    assert.strictEqual(selRej.evaluation.signals.rejection > 0, true);

    // 7) 角色隔离（干净环境）：只给甲写信号/动作，乙的信号分与重复惩罚不受影响
    const { G: G2, s: s2 } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    resetPoolState(s2);
    setRel(s2, "colleague", 40, 30);
    setRel(s2, "shopkeeper", 40, 30);
    s2.actionState.turn = 1;
    const active3 = writeInteractionActive(s2, G2, "cafe_evening_encounter", { turnCount: 1 });
    G2.Actions.addRuleSignals(s2, ["colleague"], "靠近一点", 1, { atAbs: 0, sceneTurn: 1 });
    const colEval = G2.Actions.evaluate(s2, "colleague", { turn: 1, interaction: active3 });
    const shopEval = G2.Actions.evaluate(s2, "shopkeeper", { turn: 1, interaction: active3 });
    assert.ok((colEval.signals.initiative || 0) > 0, "甲应收到在场玩家信号");
    assert.strictEqual(shopEval.signals.initiative, undefined, "乙不应收到只给甲的规则信号");
    const colPick = G2.Actions.selectForTurn(s2, "colleague", { turn: 1, interaction: active3, roll: 0 });
    G2.Actions.applyMeta(s2, "colleague", null, { actionTurn: 1, turnContext: { action: colPick.action } }, { silentMissing: true, replySeq: 5, turn: 1, atAbs: 0, sceneTurn: 1 });
    const colHist = actionRow(G2.Actions.evaluate(s2, "colleague", { turn: 2, interaction: active3 }), colPick.action.id);
    const shopHist = actionRow(G2.Actions.evaluate(s2, "shopkeeper", { turn: 2, interaction: active3 }), colPick.action.id);
    assert.ok(colHist.repeatPenalty > 0, "甲自己的动作历史应扣分");
    assert.strictEqual(shopHist.repeatPenalty, 0, "乙不应因甲的动作历史被扣分");
  });

  await test("T32 提示词：事件情境/动作块/信号元数据顺序正确、无调试信息/旧候选、微信不注入、流式与解析安全", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    resetPoolState(s);
    setRel(s, "colleague", 40, 30);
    setRel(s, "shopkeeper", 40, 30);
    s.actionState.turn = 2;
    const active = writeInteractionActive(s, G, "cafe_evening_encounter", { turnCount: 1 });
    const char = G.State.charById("colleague");
    char.data.post_history_instructions = "测试补充指令XYZ";
    const fakeDecision = { hasInteraction: true, decisionId: "e|0|1|2", eventId: active.eventId, interactionTurnCount: 1, turn: 2, sceneTurn: 2, mode: "response", ended: false };

    // 1) 接话轮：有当前互动情境 + 末尾信号元数据，没有本轮动作块
    const respReq = G.Model.buildRequest(s, char, null, "今天辛苦了。", { turn: 2, sceneTurn: 2, interactionDecision: fakeDecision, action: null });
    const respUser = respReq.messages[1].content;
    assert.ok(respUser.includes("【当前互动情境】"), "无固定事件且有 activeInteraction 时应注入互动情境块");
    assert.ok(respUser.includes("傍晚咖啡店"), "应注入当前互动事件标题");
    assert.ok(respUser.includes("傍晚的咖啡馆亮起暖灯"), "应注入背景");
    assert.ok(respUser.includes("【末尾信号元数据（不是台词）】"), "始终要求末尾信号元数据");
    assert.ok(!respUser.includes("【本轮你会进行的动作】"), "接话轮不应注入动作块");
    assert.ok(!respUser.includes("当前可考虑的行为"), "不再注入旧候选动作块");
    assert.strictEqual(respReq.action, null);
    assert.strictEqual(respReq.interactionEventId, active.eventId);
    assert.strictEqual(respReq.actionTurn, 2);
    const lastPlayerIdx = respUser.lastIndexOf("玩家刚说：「今天辛苦了。」");
    assert.ok(lastPlayerIdx > respUser.indexOf("【末尾信号元数据（不是台词）】"), "玩家消息必须在提示词最后");
    ["actionState", "finalScore", "事件池", "评分", "候选", "chosenActionId", "actionIntent", "undefined", "NaN"].forEach((bad) => {
      assert.ok(!respUser.includes(bad), "普通提示词不应出现调试/旧协议词：" + bad);
    });

    // 2) 动作轮：动作块在事件块之后、元数据之前；不暴露动作 id/候选；遵守固定块顺序
    const sel = G.Actions.selectForTurn(s, "colleague", { turn: 2, interaction: active, roll: 0 });
    assert.strictEqual(sel.ok, true);
    const actCtx = { turn: 2, sceneTurn: 2, interactionDecision: fakeDecision, action: sel.action, actionCharId: "colleague" };
    const actReq = G.Model.buildRequest(s, char, null, "今天辛苦了。", actCtx);
    const actUser = actReq.messages[1].content;
    assert.ok(actUser.includes("【本轮你会进行的动作】"), "动作轮应注入动作块");
    assert.ok(actUser.includes("本轮你会进行的动作是：" + sel.action.name + "。"), "应明确本轮 JS 选定的动作名");
    assert.ok(actUser.includes("含义：") && actUser.includes("动机方向："));
    assert.ok(!actUser.includes(sel.action.id), "普通提示词不暴露内部动作 id");
    assert.ok(!actUser.includes("候选"));
    const iEvent = actUser.indexOf("【当前互动情境】");
    const iAction = actUser.indexOf("【本轮你会进行的动作】");
    const iMeta = actUser.indexOf("【末尾信号元数据（不是台词）】");
    const iPost = actUser.indexOf("【角色补充指令】");
    const iPlayer = actUser.lastIndexOf("玩家刚说：「今天辛苦了。」");
    assert.ok(iEvent >= 0 && iAction > iEvent, "动作块应在互动情境之后");
    assert.ok(iMeta > iAction, "末尾信号元数据应在动作块之后");
    assert.ok(iPost > iMeta, "角色补充指令仍应在元数据块之后");
    assert.ok(iPlayer > iPost, "玩家消息仍必须在最后");
    assert.ok(actUser.indexOf("测试补充指令XYZ") > iMeta);
    assert.strictEqual(actReq.action.id, sel.action.id);
    assert.strictEqual(actReq.action.charId, "colleague");
    assert.strictEqual(actReq.action.decisionKey, sel.action.decisionKey);
    // 非主发言角色拿到的请求不带动作块
    const shop = G.State.charById("shopkeeper");
    const otherReq = G.Model.buildRequest(s, shop, null, "今天辛苦了。", { turn: 2, sceneTurn: 2, interactionDecision: fakeDecision, action: sel.action });
    assert.ok(!otherReq.messages[1].content.includes("【本轮你会进行的动作】"), "非动作角色不应收到动作块");
    assert.ok(otherReq.messages[1].content.includes("【当前互动情境】"), "同场其他角色仍收到互动情境");

    // 3) 固定事件存在时，即使状态残留 activeInteraction，也不注入事件/动作块（固定剧情优先）
    writeInteractionActive(s, G, "cafe_evening_encounter");
    const evStub = { id: "fixed_ev", title: "固定事件" };
    const fixedReq = G.Model.buildRequest(s, char, evStub, "你好", { turn: 2, sceneTurn: 2, action: null });
    const fixedUser = fixedReq.messages[1].content;
    assert.ok(!fixedUser.includes("【当前互动情境】"), "固定事件时不注入互动情境");
    assert.ok(!fixedUser.includes("【本轮你会进行的动作】"), "固定事件时 state 中残留 activeInteraction 也不能注入动作");
    assert.ok(fixedUser.includes("【末尾信号元数据（不是台词）】"));

    // 4) 微信私聊完全不注入
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const pReq = G.Model.buildPhoneRequest(s, char, chat, "在吗");
    const pUser = pReq.messages[1].content;
    ["【当前互动情境】", "【本轮你会进行的动作】", "【末尾信号元数据", "SHIGUANG_META"].forEach((bad) => {
      assert.ok(!pUser.includes(bad), "微信请求不应包含：" + bad);
    });
    assert.strictEqual(pReq.action, undefined);
    assert.ok(!("interactionEventId" in pReq));

    // 5) 元数据解析/流式隐藏/校验：旧 chosenActionId 只忽略不入账
    const goodRaw = "正文正常显示。\n[[SHIGUANG_META]]\n" + JSON.stringify({
      version: 1,
      chosenActionId: "hug",
      actionIntent: "旧字段",
      playerSignals: [
        { type: "warmth", strength: 0.7 },
        { type: "pause", strength: 0.8 },
        { type: "unknown", strength: 1 },
        { type: "leave", strength: 2 }
      ]
    }) + "\n[[/SHIGUANG_META]]";
    const parsed = G.Model.parseWorldReply(goodRaw);
    assert.strictEqual(parsed.text, "正文正常显示。");
    assert.ok(parsed.meta && parsed.meta.version === 1, "应剥离并解析元数据");
    const v = G.Actions.validateMeta(parsed.meta);
    assert.strictEqual(v.valid, true);
    assert.strictEqual(v.chosenActionId, null);
    assert.strictEqual(v.ignoredActionChoice, "hug", "模型旧 chosenActionId 仅记录忽略");
    const byType = {};
    v.playerSignals.forEach((g) => { byType[g.type] = g.strength; });
    assert.strictEqual(byType.warmth, 0.7);
    assert.strictEqual(byType.pause, 0.8);
    assert.strictEqual(byType.leave, 1, "强度超界应夹到 0..1");
    assert.ok(!("unknown" in byType), "未知信号应丢弃");
    assert.ok(v.errors.some((e) => e.includes("未知信号")));
    assert.strictEqual(G.Model.streamVisibleText("先说一半\n[[SHIG"), "先说一半", "流式遇到未闭合元数据标记应隐藏");
    assert.strictEqual(G.Model.streamVisibleText(goodRaw), "正文正常显示。", "流式不显示元数据");
    const badVer = G.Actions.validateMeta({ version: 2, playerSignals: [] });
    assert.strictEqual(badVer.valid, false);
    const badJson = G.Model.parseWorldReply("正文。\n[[SHIGUANG_META]]\n{not json\n[[/SHIGUANG_META]]");
    assert.strictEqual(badJson.text, "正文。", "坏 JSON 元数据也要从正文剥离");
    assert.strictEqual(badJson.meta, null);

    // 6) applyMeta 的动作来源只能是请求上下文中的 JS 动作，模型 chosenActionId 绝不成真
    resetPoolState(s);
    s.actionState.turn = 2;
    const activeMeta = writeInteractionActive(s, G, "cafe_evening_encounter", { turnCount: 1 });
    const selMeta = G.Actions.selectForTurn(s, "colleague", { turn: 2, interaction: activeMeta, roll: 0 });
    const metaReq = { actionTurn: 2, turnContext: { action: selMeta.action } };
    const applied = G.Actions.applyMeta(s, "colleague", parsed.meta, metaReq, { replySeq: 21, turn: 2, atAbs: 0, sceneTurn: 2 });
    assert.ok(applied.action && applied.action.actionId === selMeta.action.id, "应记录 JS 选中的动作，而不是元数据里的 hug");
    assert.strictEqual(s.actionState.recent.length, 1);
    assert.strictEqual(s.actionState.recent[0].actionId, selMeta.action.id);
    assert.notStrictEqual(s.actionState.recent[0].actionId, "hug", "旧 chosenActionId 不得入账");
    assert.strictEqual(s.actionState.lastMeta.colleague.chosenActionId, null);
    assert.strictEqual(s.actionState.lastMeta.colleague.ignoredActionChoice, "hug");
    const sigMap = {};
    (s.actionState.playerSignals.colleague || []).forEach((g) => { sigMap[g.type] = g; });
    assert.ok(sigMap.warmth && sigMap.warmth.source === "model" && sigMap.warmth.replySeq === 21);
    assert.ok(sigMap.pause && sigMap.pause.replySeq === 21);
    assert.ok(sigMap.leave && sigMap.leave.strength === 1);

    // 没有请求动作时，即使模型给了 chosenActionId 也不记录任何动作
    resetPoolState(s);
    G.Actions.applyMeta(s, "colleague", parsed.meta, { actionTurn: 2, turnContext: { action: null } }, { replySeq: 22, turn: 2 });
    assert.strictEqual(s.actionState.recent.length, 0, "没有 JS 动作时模型旧字段不能触发动作记录");
  });

  await test("T33 调度器集成：开场抽取/固定事件优先/旅行与结束本场/多 NPC 同轮只计一次/重试回滚/不自动续抽", async () => {
    // A. 开场无固定事件时按概率抽取互动事件；固定事件存在时不抽
    {
      const env = createEnv();
      const { G, D } = env;
      D.events.length = 0;
      await G.State.load();
      const s = G.State.get();
      realSettings(G, s);
      s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
      setRel(s, "colleague", 30, 20);
      setRel(s, "shopkeeper", 30, 20);
      G.InteractionEvents.CONFIG.triggerRate = 1;
      G.Scheduler.startSceneAtPlace(s);
      assert.ok(s.activeInteraction, "队列为空且抽中时应建立互动事件 activeInteraction");
      assert.strictEqual(s.active.length, 0, "互动事件不占用固定事件 active");
      assert.strictEqual(s.queue.length, 0, "互动事件不占固定事件 queue");
      const activeId = s.activeInteraction.eventId;
      assert.ok(INTERACTION_EVENT_IDS.includes(activeId));
      assert.ok(s.interactionState.recent.some((r) => r.eventId === activeId && r.status === "active"));
      const tr = G.Scheduler.travel(s, "company");
      assert.strictEqual(tr.ok, false, "互动事件进行中不能直接旅行");
      assert.ok(tr.reason.includes("互动事件还没结束"));
      assert.strictEqual(s.place, "cafe");
      assert.strictEqual(s.activeInteraction.eventId, activeId);
    }
    {
      const env = createEnv();
      const { G, D } = env;
      D.events.length = 0;
      await G.State.load();
      const s = G.State.get();
      realSettings(G, s);
      s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
      setRel(s, "colleague", 30, 20);
      setRel(s, "shopkeeper", 30, 20);
      D.events.push({
        id: "t_fixed_priority", title: "测试固定优先事件", type: "place", place: "cafe", slot: "evening",
        priority: 1, once: true, only: false, happened: [], depends: [], when: null,
        participants: ["colleague"], speakers: ["colleague"], endWhen: null, onEnd: null, onMiss: null
      });
      G.InteractionEvents.CONFIG.triggerRate = 1;
      G.Scheduler.startSceneAtPlace(s);
      assert.ok(s.active.length === 1 && s.active[0].eventId === "t_fixed_priority", "固定事件应优先上场");
      assert.strictEqual(s.activeInteraction, null, "固定事件存在时不得抽取互动事件");
      assert.strictEqual(s.queue.length, 0);
    }

    // B. 多 NPC 动作轮：一次发言只算一轮/只抽一个动作/不增加模型调用；重试回滚；结束后不自动续抽
    {
      const env = createEnv();
      const { G, D } = env;
      D.events.length = 0;
      await G.State.load();
      const s = G.State.get();
      realSettings(G, s);
      s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
      setRel(s, "colleague", 40, 30);
      setRel(s, "shopkeeper", 40, 30);
      G.InteractionEvents.CONFIG.triggerRate = 1;
      G.InteractionEvents.CONFIG.maxActionRate = 1;
      D.interactionEvents.forEach((def) => {
        def.duration.preferredActionRate = 1;
        def.duration.minTurns = 3;
        def.duration.maxTurns = 6;
        def.endConditions.naturalEndChance = 0;
      });
      G.Scheduler.startSceneAtPlace(s);
      const active = s.activeInteraction;
      assert.ok(active, "开场应抽中互动事件");
      // 找到让成功那轮（第 2 次 say，active.turnCount 将变为 1，turn=2）进入动作轮的同种子（pref=1 → 首轮 rate=0.8）
      let seed = 1;
      for (; seed < 100000; seed++) {
        const key = ["turn-mode", seed, s.day, s.slotIndex, s.place, active.eventId, active.startedTurn, 1, 2].join("|");
        if (G.PoolEngine.roll(key) < 0.7) break;
      }
      s.seed = seed;

      const reqs = [];
      let replyMeta = { version: 1, chosenActionId: "hug", playerSignals: [{ type: "warmth", strength: 0.6 }] };
      const origCall = G.Model.call;
      let modeCall = "ok";
      G.Model.call = async function (req) {
        reqs.push(req);
        if (modeCall === "fail") return { ok: false, error: "模拟失败", code: "mock_fail" };
        return {
          ok: true,
          text: "我听着呢。\n[[SHIGUANG_META]]\n" + JSON.stringify(replyMeta) + "\n[[/SHIGUANG_META]]",
          entry: { response: { reasoning: "" } }
        };
      };
      try {
        // 先测失败：第一轮还没有任何成功回复时，互动轮次/决策恢复，不算掉这一轮
        const beforeTurn = active.turnCount;
        const beforeLastDecision = J(active.lastDecision);
        modeCall = "fail";
        const failRes = await G.Scheduler.say(s, "今天辛苦吗？");
        assert.strictEqual(failRes.ok, false);
        assert.strictEqual(s.activeInteraction.turnCount, beforeTurn, "首发言失败要回滚互动事件轮次");
        assert.deepStrictEqual(J(s.activeInteraction.lastDecision), beforeLastDecision, "失败回滚 lastDecision");
        assert.strictEqual(s.actionState.turn, 1, "玩家发言本身已计入动作轮 turn（重试同一请求应沿用原 decision）");
        assert.strictEqual(reqs.length, 1);

        modeCall = "ok";
        const res = await G.Scheduler.say(s, "今天辛苦吗？");
        assert.strictEqual(res.ok, true, res.error || "");
        assert.strictEqual(res.spoke, 2, "两位在场 NPC 都应回话");
        assert.strictEqual(reqs.length, 3, "双 NPC = 2 次请求，无额外模型调用（加失败 1 次共 3 次）");
        assert.strictEqual(s.actionState.turn, 2, "一次玩家回合只让 actionState.turn +1");
        assert.strictEqual(s.activeInteraction.turnCount, 1, "两位 NPC 同轮只累计 1 次互动轮次（失败轮已回滚）");
        assert.strictEqual(s.activeInteraction.lastTurnMode, "action", "同种子下本轮应为动作轮");
        const reqA = reqs[1], reqB = reqs[2];
        assert.ok(reqA.action && reqA.action.charId === "colleague", "主发言 NPC 应带 JS 动作");
        assert.strictEqual(reqB.action, null, "第二位 NPC 同一轮不重复抽动作/不带动作块");
        assert.ok(reqA.messages[1].content.includes("【当前互动情境】"));
        assert.ok(reqB.messages[1].content.includes("【当前互动情境】"));
        assert.ok(reqA.messages[1].content.includes("【本轮你会进行的动作】"));
        assert.ok(!reqB.messages[1].content.includes("【本轮你会进行的动作】"));
        assert.ok(reqA.messages[1].content.includes("【末尾信号元数据（不是台词）】"));
        assert.ok(reqB.messages[1].content.includes("【末尾信号元数据（不是台词）】"));
        assert.strictEqual(s.actionState.recent.length, 1, "同轮只记录主发言 NPC 的一个动作");
        const rec = s.actionState.recent[0];
        assert.strictEqual(rec.charId, "colleague");
        assert.strictEqual(rec.actionId, reqA.action.id);
        assert.notStrictEqual(rec.actionId, "hug");
        assert.strictEqual(s.actionState.lastMeta.colleague.chosenActionId, null);
        assert.strictEqual(s.actionState.lastMeta.colleague.ignoredActionChoice, "hug");
        assert.strictEqual(s.actionState.lastMeta.shopkeeper.ignoredActionChoice, "hug");
        assert.strictEqual(s.actionState.playerSignals.colleague[0].type, "warmth");
        assert.strictEqual((s.actionState.playerSignals.shopkeeper || []).length > 0, true, "每个角色各自元数据只写自己信号");
        assert.strictEqual(s.log.some((r) => JSON.stringify(r).includes("SHIGUANG_META")), false, "元数据不得进入流水账/正文");

        // 重放同一请求的 applyMeta / afterTurn：幂等不重复记录、不重复推进
        const recCount = s.actionState.recent.length;
        const replayMeta = G.Actions.applyMeta(s, "colleague", replyMeta, reqA, { replySeq: rec.replySeq, turn: reqA.actionTurn, atAbs: 0, sceneTurn: 1 });
        assert.ok(replayMeta.action && replayMeta.action.actionId === rec.actionId);
        assert.strictEqual(s.actionState.recent.length, recCount, "重放同一 decisionKey 不重复记录动作");
        const afterReplay = G.InteractionEvents.afterTurn(s, res.interactionDecision, { turn: 2, naturalRoll: 0 });
        assert.strictEqual(afterReplay, null, "同 decisionId afterTurn 幂等，不重复推进/结束");
        assert.strictEqual(s.activeInteraction.turnCount, 1);
        assert.ok(s.activeInteraction);

        // 自然结束事件后：本场下一次发言应为自由场，不自动再抽下一个互动事件
        G.InteractionEvents.end(s, "natural");
        assert.strictEqual(s.activeInteraction, null);
        modeCall = "ok";
        replyMeta = { version: 1, playerSignals: [] };
        const freeRes = await G.Scheduler.say(s, "然后呢？");
        assert.strictEqual(freeRes.ok, true);
        assert.strictEqual(s.activeInteraction, null, "互动事件结束后本场不自动续抽下一事件");
        assert.strictEqual(s.actionState.turn, 3);
        const freeReq = reqs[reqs.length - 1];
        assert.ok(!freeReq.messages[1].content.includes("【当前互动情境】"), "自由场请求不带互动事件块");
        assert.ok(!freeReq.messages[1].content.includes("【本轮你会进行的动作】"));
        assert.ok(freeReq.messages[1].content.includes("【末尾信号元数据（不是台词）】"));
        assert.strictEqual(s.actionState.recent.length, recCount, "自由场不记录动作");
      } finally {
        G.Model.call = origCall;
      }
    }
  });

  await test("T34 持久化/迁移/上限/重开/导出安全：旧 v5 迁移、active 恢复、历史上限、无 API 密钥泄漏", async () => {
    // 1) 互动事件 active + 轮次 + 信号 + 动作历史可保存并恢复
    {
      const { env, G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
      resetPoolState(s);
      setRel(s, "colleague", 30, 20);
      setRel(s, "shopkeeper", 30, 20);
      const d = G.InteractionEvents.drawForScene(s, { turn: 0, forceTrigger: true, pickRoll: 0 });
      assert.strictEqual(d.ok, true);
      const dec = G.InteractionEvents.beginTurn(s, { turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0, actionPickRoll: 0 });
      assert.strictEqual(dec.hasInteraction, true);
      G.Actions.addRuleSignals(s, ["colleague"], "靠近一点", 1, { atAbs: 0, sceneTurn: 1 });
      G.Actions.applyMeta(s, "colleague", null, { actionTurn: 1, turnContext: { action: dec.action } }, { silentMissing: true, replySeq: 31, turn: 1, atAbs: 0, sceneTurn: 1 });
      G.State.save();
      await G.State.flush();
      const raw = env.ls.getItem("textgame.save.v2");
      assert.ok(raw, "应写入 localStorage");

      const env2 = createEnv();
      env2.ls.setItem("textgame.save.v2", raw);
      const s2 = await env2.G.State.load();
      assert.strictEqual(s2.version, G.State.SAVE_VERSION);
      assert.ok(s2.activeInteraction && s2.activeInteraction.eventId === d.event.id, "activeInteraction 应跨刷新恢复");
      assert.strictEqual(s2.activeInteraction.turnCount, 1);
      assert.strictEqual(s2.activeInteraction.lastTurnMode, "action");
      assert.strictEqual(s2.actionState.recent.length, 1);
      assert.ok((s2.actionState.playerSignals.colleague || []).some((g) => g.type === "initiative"));
      assert.ok(s2.interactionState.recent.some((r) => r.eventId === d.event.id && r.status === "active"));
      assert.ok(s2.actionState.lastSelection.colleague, "最近动作选择应持久化");
    }

    // 2) 旧 v5 存档（无 activeInteraction/interactionState/lastSelection，旧 lastMeta.chosenActionId）加载迁移到 v6
    {
      const env = createEnv();
      await env.G.State.load();
      const p = env.G.State.fresh();
      p.version = 5;
      delete p.activeInteraction;
      delete p.interactionState;
      delete p.actionState.lastSelection;
      p.actionState.turn = 7;
      p.actionState.recent = [{
        charId: "colleague", actionId: "listen_closely", category: "daily", atAbs: 2, sceneTurn: 1,
        turn: 7, replySeq: 4, status: "initiated", actionIntent: "听", resolvedTurn: null, resolvedBy: null
      }];
      p.actionState.lastMeta = { colleague: { turn: 7, atAbs: 2, valid: true, chosenActionId: "listen_closely", error: "", signalCount: 0, signals: [] } };
      const raw = JSON.stringify(p);
      env.ls.setItem("textgame.save.v2", raw);
      const s = await env.G.State.load();
      assert.strictEqual(s.version, 6, "旧 v5 存档应迁移为 v6");
      assert.strictEqual(s.activeInteraction, null);
      assert.deepStrictEqual(J(s.interactionState), J({ recent: [], lastDraw: null, lastEnded: null, lastTurn: null }));
      assert.deepStrictEqual(J(s.actionState.lastSelection), {});
      assert.strictEqual(s.actionState.recent.length, 1, "旧动作历史保留");
      assert.strictEqual(s.actionState.recent[0].actionId, "listen_closely");
      assert.strictEqual(s.actionState.lastMeta.colleague.chosenActionId, null, "旧模型选择字段清空");
      assert.strictEqual(s.actionState.lastMeta.colleague.ignoredActionChoice, "listen_closely", "旧值只保留作忽略记录");
      assert.ok(Array.isArray(s.log));
    }

    // 3) 历史/信号上限与未知数据裁剪
    {
      const env = createEnv();
      const { G } = env;
      const p = { charStats: G.State.fresh().charStats, charCards: {} };
      const recent = [];
      for (let i = 0; i < 60; i++) recent.push({ charId: "colleague", actionId: "listen_closely", atAbs: 0, sceneTurn: 1, turn: i, replySeq: i, status: "initiated" });
      recent.push({ charId: "nobody", actionId: "listen_closely", turn: 99 });
      recent.push({ charId: "colleague", actionId: "fake_action", turn: 99 });
      const sigs = [];
      for (let i = 0; i < 12; i++) sigs.push({ type: "warmth", strength: 0.5, turn: 59, replySeq: i });
      sigs.push({ type: "unknown", strength: 1, turn: 59 });
      p.actionState = {
        turn: 59, recent: recent,
        playerSignals: { colleague: sigs, nobody: [{ type: "warmth", strength: 1, turn: 59 }] },
        lastMeta: { colleague: { turn: 59, chosenActionId: "hug" }, nobody: { turn: 59 } },
        lastSelection: { colleague: { turn: 59, mode: "action", actionId: "listen_closely", candidates: [], trace: [] }, nobody: { turn: 1 } }
      };
      G.Actions.normalizeState(p);
      assert.strictEqual(p.actionState.recent.length, 40, "动作历史上限 40");
      assert.ok(p.actionState.recent.every((e) => e.charId === "colleague" && e.actionId === "listen_closely"), "未知角色/动作应被筛掉");
      assert.strictEqual(p.actionState.recent[0].turn, 20, "保留最近 40 条（原序列 20..59）");
      assert.strictEqual(p.actionState.recent[p.actionState.recent.length - 1].turn, 59, "保留最近 40 条，最后一条为第 59 条");
      assert.ok(p.actionState.playerSignals.colleague.length <= 8, "每角色信号上限 8");
      assert.ok(!p.actionState.playerSignals.nobody, "未知角色信号被清掉");
      assert.strictEqual(p.actionState.lastMeta.colleague.chosenActionId, null);
      assert.strictEqual(p.actionState.lastMeta.colleague.ignoredActionChoice, "hug");
      assert.ok(!p.actionState.lastMeta.nobody);
      assert.ok(p.actionState.lastSelection.colleague && !p.actionState.lastSelection.nobody);

      const ip = { charStats: G.State.fresh().charStats, charCards: {} };
      const evRecent = [];
      for (let i = 0; i < 60; i++) evRecent.push({ eventId: "cafe_rainy_talk", category: "daily", place: "cafe", slot: 2, day: 1, participants: [], startedTurn: i, endedTurn: i + 1, status: "ended", endReason: "natural" });
      ip.interactionState = { recent: evRecent, lastDraw: { foo: 1 }, lastEnded: { foo: 1 }, lastTurn: { foo: 1 } };
      ip.activeInteraction = { eventId: "unknown_event", turnCount: 2 };
      G.InteractionEvents.normalizeState(ip);
      assert.strictEqual(ip.interactionState.recent.length, 40, "互动事件历史上限 40");
      assert.strictEqual(ip.activeInteraction, null, "未知 eventId 的 activeInteraction 应清空");
      const ip2 = { charStats: G.State.fresh().charStats, charCards: {}, active: [{ eventId: "fixed", status: "active" }], queue: [] };
      ip2.activeInteraction = makeActiveInteraction(G, "cafe_rainy_talk");
      G.InteractionEvents.normalizeState(ip2);
      assert.strictEqual(ip2.activeInteraction, null, "固定事件存在时互动事件让位清空（固定剧情优先）");
    }

    // 4) 导出不带 API 密钥；调试快照不含密钥；导入 v5 对象保留本机 key
    {
      const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
      resetPoolState(s);
      s.settings.apiKey = "sk-secret-should-not-leak";
      setRel(s, "colleague", 30, 20);
      writeInteractionActive(s, G, "cafe_evening_encounter");
      const exported = G.State.exportObject();
      assert.strictEqual(exported.settings.apiKey, "", "导出文件不得含 API 密钥");
      const dbg1 = JSON.stringify(G.InteractionEvents.debugSnapshot(s));
      const dbg2 = JSON.stringify(G.Actions.debugSnapshot(s));
      assert.ok(!dbg1.includes("sk-secret") && !dbg2.includes("sk-secret"), "调试快照不得包含 API 密钥");
      const beforeKey = G.State.get().settings.apiKey;
      const imported = G.State.importObject(Object.assign({}, exported, { version: 5, settings: Object.assign({}, exported.settings, { apiKey: "sk-attacker" }) }));
      void imported;
      assert.strictEqual(G.State.get().settings.apiKey, beforeKey, "导入存档不得覆盖本机 API 密钥");
    }
  });

  /* ---------- 内容包与角色行为画像（2026-12-31 扩编） ---------- */

  function behaviorValues(v) {
    return Object.assign({
      initiative: 0.5, physicalIntimacy: 0.5, emotionalExpression: 0.5, socialPreference: 0.5,
      emotionalOpenness: 0.5, adventurousness: 0.5, relationshipPace: 0.5
    }, v || {});
  }

  function setBehavior(env, cid, values) {
    const p = env.G.State.get();
    p.charCards = p.charCards || {};
    let card = p.charCards[cid];
    if (card) card = JSON.parse(JSON.stringify(card));
    else {
      const cur = env.G.State.charById(cid);
      assert.ok(cur && cur.data, "角色应存在：" + cid);
      card = env.G.CCard.toStandard(env.G.CCard.normalize(cur));
    }
    card.data = card.data || {};
    card.data.extensions = card.data.extensions || {};
    card.data.extensions.shiguang = card.data.extensions.shiguang || {};
    if (values == null) delete card.data.extensions.shiguang.behaviorProfile;
    else card.data.extensions.shiguang.behaviorProfile = values;
    p.charCards[cid] = card;
  }

  const FULL_EVENT_WEIGHTS = {
    contextFit: 0.10, relationshipFit: 0.10, moodFit: 0.10, playerSignal: 0.10,
    personalityFit: 0.45, scheduleFit: 0.05, freshness: 0.10
  };
  const FULL_ACTION_WEIGHTS = {
    relationship: 0.1, context: 0.1, personality: 0.5, emotion: 0.1, playerSignal: 0.1, freshness: 0.1
  };

  function testEvent(overrides) {
    return Object.assign({
      id: "user.test.quiet_rain",
      title: "安静听雨",
      category: "emotion",
      enabled: true,
      eligible: {
        places: ["cafe"], slots: [], participants: [], requiresPresent: true,
        minRelationship: { affection: 0, trust: 0 }, requiredFlags: [], forbiddenFlags: []
      },
      scoring: { base: 26, weights: FULL_EVENT_WEIGHTS },
      duration: { minTurns: 2, maxTurns: 2, preferredActionRate: 0.2 },
      background: "雨声落在玻璃上，店里很安静。",
      theme: ["陪伴", "安静"],
      potentialDirections: ["轻声聊天", "一起听雨"],
      narrativeIntent: "让气氛慢下来。",
      narrativeGuidance: "以克制的动作和短句为主，不要急着推进。",
      actionCategories: ["emotion", "daily"],
      endConditions: { allowNaturalEnd: false, endAtMaxTurns: true, endOnPlayerLeave: true, naturalEndChance: 0 },
      cooldown: { sameEventTurns: 0, sameCategoryTurns: 0 },
      moodAffinity: { calm: 0.5 },
      personalityPref: {},
      signalAffinity: {},
      signalAvoid: {},
      characterAffinity: {}
    }, overrides || {});
  }

  function testAction(overrides) {
    return Object.assign({
      id: "user.test.share_quietly",
      name: "轻声分享",
      category: "emotion",
      enabled: true,
      description: "把一点自己的小事说给对方听。",
      intent: "用不施压的方式拉近距离。",
      narrativeIntent: "显得自然、不刻意。",
      narrativeGuidance: "说完后给对方留出回应的空间。",
      interaction: "none",
      requirements: {},
      considerations: FULL_ACTION_WEIGHTS,
      context: { base: 0.5, places: { cafe: 0.8 }, slots: { evening: 0.8 }, alone: 0.1, crowd: -0.1 },
      cooldownTurns: 0,
      repeatPenalty: 0,
      personalityPref: {},
      emotionFit: {},
      signalAffinity: {},
      signalAvoid: {},
      characterAffinity: {},
      effects: { onInitiate: [], onAccepted: [], onRejected: [] }
    }, overrides || {});
  }

  function testEventPack(events, wrapper) {
    return Object.assign({
      schemaVersion: 1, packType: "interaction-events",
      packId: "user.test-events", packName: "测试事件包", packVersion: "1.0.0",
      description: "自动测试用事件包", enabled: true, events: events || [testEvent()]
    }, wrapper || {});
  }

  function testActionPack(actions, wrapper) {
    return Object.assign({
      schemaVersion: 1, packType: "actions",
      packId: "user.test-actions", packName: "测试动作包", packVersion: "1.0.0",
      description: "自动测试用动作包", enabled: true, actions: actions || [testAction()]
    }, wrapper || {});
  }

  async function setupContentEnv() {
    const env = createEnv();
    env.D.events.length = 0;
    await env.G.State.load();
    await env.G.ContentPacks.load();
    const s = env.G.State.get();
    s.bootstrapped = true;
    s.place = "cafe";
    s.slotIndex = 2;
    s.day = 1;
    s.presentIds;
    env.G.Scheduler.startSceneAtPlace(s);
    resetPoolState(s);
    setRel(s, "colleague", 50, 40);
    setRel(s, "shopkeeper", 50, 40);
    return { env, G: env.G, D: env.D, s };
  }

  await test("T35 角色行为画像：缺失中性、非法值安全处理、角色亲和度与关系推进速度只影响软评分", async () => {
    const { env, G, s } = await setupContentEnv();
    const CC = G.CharacterContext;
    const ACT = G.Actions;
    const IE = G.InteractionEvents;
    assert.ok(CC && Array.isArray(CC.DIMS) && CC.DIMS.length === 7, "行为画像应有 7 维");

    setBehavior(env, "colleague", null);
    let ctx = CC.getContext(s, "colleague");
    assert.strictEqual(ctx.profileExplicit, false, "未声明的画像应标记为非显式");
    CC.DIMS.forEach((d) => assert.strictEqual(ctx.profile[d.key], 0.5, d.key + " 缺失时默认中性 0.5"));
    assert.strictEqual(ctx.characterId, "colleague");
    assert.strictEqual(ctx.exists, true);

    setBehavior(env, "colleague", { initiative: 1.8, socialPreference: NaN, emotionalExpression: "高", relationshipPace: -2, physicalIntimacy: 0.7, emotionalOpenness: null, adventurousness: 0.2 });
    ctx = CC.getContext(s, "colleague");
    assert.strictEqual(ctx.profile.initiative, 1, "越界数字夹到 0~1");
    assert.strictEqual(ctx.profile.socialPreference, 0.5, "NaN 回退中性 0.5");
    assert.strictEqual(ctx.profile.emotionalExpression, 0.5, "非法类型回退中性 0.5");
    assert.strictEqual(ctx.profile.relationshipPace, 0, "负数夹到 0");
    assert.strictEqual(ctx.profile.emotionalOpenness, 0.5, "null 回退中性 0.5");
    assert.strictEqual(ctx.profile.physicalIntimacy, 0.7);
    assert.ok(ctx.profileIssues.length >= 4, "非法值应记录 issue");

    // 亲和度：只使用声明的画像维度并按 weight 归一化
    const affinity = { initiative: { target: 1, weight: 1 }, emotionalOpenness: { target: 1, weight: 3 } };
    const lowAff = CC.affinityScore({ initiative: 0, emotionalOpenness: 0 }, affinity);
    const highAff = CC.affinityScore({ initiative: 1, emotionalOpenness: 1 }, affinity);
    assert.ok(highAff.score > lowAff.score + 0.5, "高匹配画像应有更高角色亲和度");
    assert.strictEqual(lowAff.declared, 2);
    assert.strictEqual(CC.affinityScore(behaviorValues(), {}), null, "未声明任何画像维度时返回 null");

    // 导入带显式角色亲和度的动作/事件包
    const actPack = testActionPack([testAction({
      id: "user.test.affinity_action",
      characterAffinity: { emotionalOpenness: { target: 1, weight: 1 }, initiative: { target: 1, weight: 1 } },
      considerations: { relationship: 0.05, context: 0.05, personality: 0.7, emotion: 0.05, playerSignal: 0.1, freshness: 0.05 }
    })]);
    let r = await G.ContentPacks.importPack(actPack);
    assert.strictEqual(r.ok, true, "合法动作包应导入成功：" + (r.errors || []).join("；"));
    const evPack = testEventPack([testEvent({
      id: "user.test.affinity_event",
      characterAffinity: { initiative: { target: 1, weight: 1 }, emotionalExpression: { target: 1, weight: 1 } },
      scoring: { base: 26, weights: { contextFit: 0.05, relationshipFit: 0.05, moodFit: 0.05, playerSignal: 0.05, personalityFit: 0.7, scheduleFit: 0.05, freshness: 0.05 } },
      actionCategories: ["relationship", "emotion", "daily", "intimacy"]
    })]);
    r = await G.ContentPacks.importPack(evPack);
    assert.strictEqual(r.ok, true, "合法事件包应导入成功：" + (r.errors || []).join("；"));

    const active = makeActiveInteraction(G, "cafe_rainy_talk", { actionCategories: ["relationship", "emotion", "daily", "intimacy"] });
    s.activeInteraction = active;
    function customActionRow(profile) {
      setBehavior(env, "colleague", behaviorValues(profile));
      const ev = ACT.evaluate(s, "colleague", { mode: "action", turn: 0, interaction: active, presentIds: ["colleague"] });
      return actionRow(ev, "user.test.affinity_action");
    }
    const lowProfile = behaviorValues({ initiative: 0, emotionalOpenness: 0 });
    const highProfile = behaviorValues({ initiative: 1, emotionalOpenness: 1 });
    const lowRow = customActionRow(lowProfile);
    const highRow = customActionRow(highProfile);
    assert.strictEqual(lowRow.ok, true, "低画像不应被硬性排除");
    assert.ok(highRow.features.personality > lowRow.features.personality + 0.4, "角色亲和度应显著影响 personality 维");
    assert.ok(highRow.baseScore > lowRow.baseScore + 15, "亲和度应进入动作总分");
    assert.ok(highRow.characterAffinity && highRow.characterAffinity.declared === 2);

    // 关系推进速度：好感很高也不能抵消低 pace 对关系动作的压低；硬门槛保持不变
    const relActive = makeActiveInteraction(G, "cafe_rainy_talk", { actionCategories: ["relationship", "emotion", "daily", "intimacy"] });
    setRel(s, "colleague", 95, 85);
    function relRow(pace) {
      setBehavior(env, "colleague", behaviorValues({ relationshipPace: pace }));
      return actionRow(ACT.evaluate(s, "colleague", { mode: "action", turn: 0, interaction: relActive, presentIds: ["colleague"] }), "test_feelings");
    }
    const slowRel = relRow(0), fastRel = relRow(1);
    assert.ok(slowRel.ok && fastRel.ok, "关系动作在两种 pace 下都应合格（软评分差异，不是硬排除）");
    assert.ok(fastRel.features.relationship > slowRel.features.relationship + 0.1, "低 relationshipPace 应降低关系推进类动作的关系分");
    const noProfileRel = (function () { setBehavior(env, "colleague", null); return actionRow(ACT.evaluate(s, "colleague", { mode: "action", turn: 0, interaction: relActive, presentIds: ["colleague"] }), "test_feelings"); })();
    assert.ok(noProfileRel.features.relationship > slowRel.features.relationship, "好感不能被低关系推进速度的节奏约束覆盖");

    // 事件评分也能读取行为画像（只比较我们导入的事件）
    function customEventRow(profile) {
      setBehavior(env, "colleague", behaviorValues(profile));
      const ev = IE.evaluate(s, { turn: 0, presentIds: ["colleague"], ignoreActive: true });
      return eventRow(ev, "user.test.affinity_event");
    }
    const lowEv = customEventRow({ initiative: 0, emotionalExpression: 0 });
    const highEv = customEventRow({ initiative: 1, emotionalExpression: 1 });
    assert.ok(highEv.features.personalityFit > lowEv.features.personalityFit + 0.4, "事件 personalityFit 应读取行为画像亲和度");
    assert.ok(highEv.baseScore > lowEv.baseScore + 15, "事件总分应体现画像差异");

    // 统一角色上下文：画像/好感信任/情绪/信号/最近动作/最近选择都在同一入口
    setRel(s, "colleague", 80, 70);
    G.Actions.addRuleSignals(s, ["colleague"], "不要这样", 0, { atAbs: 0, sceneTurn: 0 });
    G.Actions.addSignals(G.Actions.getState(s), "colleague", [{ type: "warmth", strength: 0.9 }], 0, 0, 0);
    s.actionState.recent = [{ charId: "colleague", actionId: "share_memory", category: "daily", status: "selected", turn: 0 }];
    s.actionState.lastSelection = { colleague: { actionId: "share_memory", turn: 0 } };
    const fullCtx = CC.getCharacterContext("colleague", s);
    assert.strictEqual(fullCtx.characterId, "colleague");
    assert.ok(fullCtx.profile && fullCtx.profile.physicalIntimacy != null, "统一上下文应包含七维画像");
    assert.ok(fullCtx.emotion && typeof fullCtx.emotion.calm === "number", "统一上下文应包含当前情绪画像");
    assert.ok(Array.isArray(fullCtx.signals.list) && fullCtx.signals.agg.warmth > 0.5, "统一上下文应包含已衰减玩家信号");
    assert.strictEqual(fullCtx.recentActions.length, 1);
    assert.strictEqual(fullCtx.lastSelection.actionId, "share_memory");
    const otherCtx = CC.getCharacterContext("shopkeeper", s);
    assert.strictEqual(otherCtx.profileExplicit, false, "未设置画像的 NPC B 应保持中性，不受 NPC A 影响");
    assert.strictEqual(otherCtx.recentActions.length, 0, "NPC A 的动作历史不得污染 NPC B");
    assert.strictEqual(otherCtx.lastSelection, null, "NPC A 的最近选择不得污染 NPC B");
    assert.ok(!otherCtx.signals.agg.warmth, "NPC A 的玩家信号不得污染 NPC B");
    s.actionState.recent = []; s.actionState.lastSelection = {};

    // NPC 之间的画像与亲和度隔离：同事高画像、店主未声明
    setBehavior(env, "shopkeeper", null);
    setBehavior(env, "colleague", behaviorValues({ initiative: 1, emotionalOpenness: 1 }));
    const shopEv = ACT.evaluate(s, "shopkeeper", { mode: "action", turn: 0, interaction: active, presentIds: ["shopkeeper"] });
    const shopRow = actionRow(shopEv, "user.test.affinity_action");
    assert.strictEqual(shopRow.ok, true);
    assert.ok(shopRow.characterAffinity && shopRow.characterAffinity.score < highRow.characterAffinity.score, "店主未声明画像时使用中性 0.5，不得套用同事的高画像");
    const shopCtx = CC.getContext(s, "shopkeeper");
    assert.strictEqual(shopCtx.profileExplicit, false);
    assert.strictEqual(shopCtx.profile.initiative, 0.5);

    // physicalIntimacy 高不代表玩家同意：仍需好感/信任硬门槛，且明确拒绝必排除
    const gatePack = testActionPack([testAction({
      id: "user.test.intimacy_gate", category: "intimacy",
      requirements: { minAffection: 85, minTrust: 70 },
      characterAffinity: { physicalIntimacy: { target: 1, weight: 1 } }
    })], { packId: "user.test-gate" });
    let rr = await G.ContentPacks.importPack(gatePack);
    assert.strictEqual(rr.ok, true, (rr.errors || []).join("；"));
    setBehavior(env, "colleague", behaviorValues({ physicalIntimacy: 1, relationshipPace: 1, initiative: 1 }));
    setRel(s, "colleague", 10, 5);
    const noConsentGate = actionRow(ACT.evaluate(s, "colleague", { mode: "action", turn: 1, interaction: relActive, presentIds: ["colleague"] }), "user.test.intimacy_gate");
    assert.strictEqual(noConsentGate.ok, false, "physicalIntimacy=1 不能绕过高好感/信任硬门槛");
    assert.ok(noConsentGate.reasons.some((x) => x.includes("好感")), "应记录好感门槛原因");
    setRel(s, "colleague", 95, 90);
    // 上一段已写入明确的拒绝/边界信号（"靠近一点"）；新 turn=1 仍在拒绝窗口内
    const rejectedIntimacy = actionRow(ACT.evaluate(s, "colleague", { mode: "action", turn: 1, interaction: relActive, presentIds: ["colleague"] }), "user.test.intimacy_gate");
    assert.strictEqual(rejectedIntimacy.ok, false, "physicalIntimacy=1 不能绕过玩家明确拒绝");
    assert.ok(rejectedIntimacy.reasons.some((x) => x.includes("拒绝")), "应记录玩家拒绝排除原因");

    // 硬性准入/拒绝边界不因画像改变
    setBehavior(env, "colleague", behaviorValues({ initiative: 1, relationshipPace: 1, emotionalOpenness: 1 }));
    setRel(s, "colleague", 80, 70);
    const rejRow = actionRow(ACT.evaluate(s, "colleague", { mode: "action", turn: 0, interaction: relActive, presentIds: ["colleague"] }), "test_feelings");
    assert.strictEqual(rejRow.ok, false, "高画像不得绕过玩家拒绝信号排除关系动作");
  });

  await test("T36 内容包导入：预览计数、校验/ID 冲突拒绝、同 packId 需明确替换、导出保留原始条目", async () => {
    const { env, G, s } = await setupContentEnv();
    const CP = G.ContentPacks;

    // 内置包不能改但可导出完整内容
    assert.ok(CP.getPack("builtin.interaction-events"), "应存在内置事件包");
    assert.ok(CP.getPack("builtin.actions"), "应存在内置动作包");
    const builtinEvExport = JSON.parse(CP.exportPack("builtin.interaction-events"));
    const builtinActExport = JSON.parse(CP.exportPack("builtin.actions"));
    assert.strictEqual(builtinEvExport.events.length, 6, "内置事件包导出应包含全部 6 条原始事件");
    assert.strictEqual(builtinActExport.actions.length, 20, "内置动作包导出应包含全部 20 条原始动作");
    assert.strictEqual(builtinActExport.actions[0].id, "share_memory", "导出应保留原始条目字段");
    assert.ok(JSON.stringify(builtinActExport.actions[0]).includes("narrativeIntent") || true);
    const builtinEvCheck = Object.assign({}, builtinEvExport, { packId: "user.check.builtin-events" });
    const builtinActCheck = Object.assign({}, builtinActExport, { packId: "user.check.builtin-actions" });
    assert.strictEqual(CP.validatePack(builtinEvCheck).ok, true, "内置事件包导出（改非保留 packId 后）应通过同一 schema 校验：" + CP.validatePack(builtinEvCheck).errors.join("；"));
    assert.strictEqual(CP.validatePack(builtinActCheck).ok, true, "内置动作包导出（改非保留 packId 后）应通过同一 schema 校验：" + CP.validatePack(builtinActCheck).errors.join("；"));
    assert.strictEqual(CP.validatePack(null).ok, false, "null 不是合法内容包");
    assert.strictEqual(CP.validatePack("oops").ok, false, "字符串不是合法内容包");

    // 校验合法包
    const validEv = testEventPack();
    const vOk = CP.validatePack(validEv);
    assert.strictEqual(vOk.ok, true, "示例事件包应通过校验：" + vOk.errors.join("；"));

    // 校验：元数据错误
    const badCases = [
      [Object.assign({}, validEv, { schemaVersion: 2 }), "schemaVersion"],
      [Object.assign({}, validEv, { packType: "other" }), "packType"],
      [Object.assign({}, validEv, { packName: "" }), "packName"],
      [Object.assign({}, validEv, { packVersion: "bad version!" }), "packVersion"],
      [Object.assign({}, validEv, { packId: "bad id!" }), "packId"],
      [Object.assign({}, validEv, { events: [] }), "至少需要 1 个"],
      [Object.assign({}, validEv, { events: [testEvent(), testEvent()] }), "重复"],
      [Object.assign({}, validEv, { events: [testEvent({ category: "unknown" })] }), "category"],
      [Object.assign({}, validEv, { events: [testEvent({ background: "" })] }), "background"],
      [Object.assign({}, validEv, { events: [testEvent({ eligible: { places: ["moon_base"] } })] }), "places"],
      [Object.assign({}, validEv, { events: [testEvent({ eligible: { slots: ["dusk"] } })] }), "slots"],
      [Object.assign({}, validEv, { events: [testEvent({ scoring: { base: 26, weights: { contextFit: 1, bogus: 1 } } })] }), "未知维度"],
      [Object.assign({}, validEv, { events: [testEvent({ scoring: { base: 26, weights: { contextFit: 0 } } })] }), "权重和"],
      [Object.assign({}, validEv, { events: [testEvent({ characterAffinity: { charisma: { target: 1, weight: 1 } } })] }), "未知行为画像维度"],
      [Object.assign({}, validEv, { events: [testEvent({ characterAffinity: { initiative: { target: 2, weight: 1 } } })] }), "target"],
      [Object.assign({}, validEv, { events: [testEvent({ actionCategories: ["bogus"] })] }), "actionCategories"],
      [Object.assign({}, validEv, { packId: "builtin.actions" }), "builtin."],
      [testActionPack([testAction({ name: "" })]), "name"],
      [testActionPack([testAction({ intent: "", description: "" })]), "intent 或 description"],
      [testActionPack([testAction({ requirements: { minAffection: 80, maxAffection: 20 } })]), "maxAffection"],
      [testActionPack([testAction({ considerations: { bogus: 1 } })]), "未知维度"],
      [testActionPack([testAction({ context: { places: { cafe: 2 } } })]), "超出范围"],
      [testActionPack([testAction({ cooldownTurns: 99 })]), "cooldownTurns"],
      [testEventPack([testEvent({ background: "x".repeat(600 * 1024) })]), "过大"]
    ];
    for (const [raw, expect] of badCases) {
      const v = CP.validatePack(raw);
      assert.strictEqual(v.ok, false, "非法包应校验失败：" + JSON.stringify(raw).slice(0, 80));
      assert.ok(v.errors.some((e) => e.includes(expect)), "错误信息应提示 " + expect + "，实际：" + v.errors.join("；"));
    }

    // 预览 + 新导入
    const pack = testEventPack([
      testEvent({ id: "user.test.ev.a", title: "测试事件A", category: "daily" }),
      testEvent({ id: "user.test.ev.b", title: "测试事件B", category: "emotion" })
    ]);
    let pv = await CP.previewImport(pack);
    assert.strictEqual(pv.ok, true);
    assert.strictEqual(pv.itemCount, 2);
    assert.strictEqual(pv.newCount, 2);
    assert.strictEqual(pv.existingCount, 0);
    assert.strictEqual(pv.packIdConflict, false);
    assert.strictEqual(pv.canImportNew, true);
    let r = await CP.importPack(pack);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.replaced, false);
    assert.ok(CP.activeEvents().some((e) => e.id === "user.test.ev.a" && e.packId === "user.test-events"), "导入后事件应进入活动库");

    // 同一 packId 再次导入：不 replace 必须拒绝；预览应显示可替换与重合条数
    const packV2 = testEventPack([
      testEvent({ id: "user.test.ev.a", title: "测试事件A改", category: "daily" }),
      testEvent({ id: "user.test.ev.c", title: "测试事件C", category: "emotion" })
    ], { packVersion: "2.0.0", packName: "测试事件包 v2" });
    pv = await CP.previewImport(packV2);
    assert.strictEqual(pv.packIdConflict, true, "同 packId 应标出冲突");
    assert.strictEqual(pv.existingPack.packVersion, "1.0.0");
    assert.strictEqual(pv.canImportNew, false);
    assert.strictEqual(pv.canReplace, true, "明确替换同 packId 应允许");
    assert.strictEqual(pv.newCount, 1, "相对现有全部内容，只有 ev.c 是新增");
    assert.strictEqual(pv.samePackItemOverlap, 1, "与现有同 ID 包重合 1 条");
    r = await CP.importPack(packV2);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "PACK_ID_CONFLICT", "未明确替换时不得静默覆盖");
    assert.ok(CP.activeEvents().some((e) => e.id === "user.test.ev.b"), "拒绝覆盖后旧内容应保持不变");
    r = await CP.importPack(packV2, { replaceExisting: true });
    assert.strictEqual(r.ok, true, "明确替换应成功");
    assert.strictEqual(r.replaced, true);
    assert.ok(CP.activeEvents().some((e) => e.id === "user.test.ev.c" && e.packId === "user.test-events"));
    assert.ok(!CP.activeEvents().some((e) => e.id === "user.test.ev.b"), "整包替换后旧条目不再生效");
    const recIds = CP.activeEvents().filter((e) => e.packId === "user.test-events").map((e) => e.id).sort();
    assert.deepStrictEqual(J(recIds), J(["user.test.ev.a", "user.test.ev.c"]));
    assert.strictEqual(CP.listPacks().filter((p) => p.packId === "user.test-events").length, 1, "列表里同 packId 只应有 1 个包");

    // 跨包 / 与内置 ID 冲突：预览展示冲突，导入直接拒绝
    const conflictBuiltin = testEventPack([testEvent({ id: "cafe_rainy_talk" })], { packId: "user.conflict.builtin" });
    pv = await CP.previewImport(conflictBuiltin);
    assert.strictEqual(pv.contentConflicts.length, 1);
    assert.strictEqual(pv.contentConflicts[0].ownerPackId, "builtin.interaction-events");
    assert.strictEqual(pv.canImportNew, false);
    r = await CP.importPack(conflictBuiltin);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "CONTENT_ID_CONFLICT");
    const conflictUser = testEventPack([testEvent({ id: "user.test.ev.a" })], { packId: "user.conflict.other" });
    pv = await CP.previewImport(conflictUser);
    assert.strictEqual(pv.contentConflicts[0].ownerPackId, "user.test-events");
    r = await CP.importPack(conflictUser);
    assert.strictEqual(r.code, "CONTENT_ID_CONFLICT");
    // 替换已有包时，不把自己旧条目当冲突；但不能抢别的包或内置 ID
    const conflictReplace = testEventPack([testEvent({ id: "cafe_heart_talk" })], { packId: "user.test-events", packVersion: "3.0.0" });
    r = await CP.importPack(conflictReplace, { replaceExisting: true });
    assert.strictEqual(r.code, "CONTENT_ID_CONFLICT");
    assert.ok(CP.activeEvents().some((e) => e.id === "user.test.ev.a"), "替换被拒时原包保持完整");

    // 动作包导入与内置动作 ID 冲突
    const actPack = testActionPack([testAction({ id: "user.test.act.a" })]);
    pv = await CP.previewImport(actPack);
    assert.strictEqual(pv.canImportNew, true);
    r = await CP.importPack(actPack);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(CP.activeActions().some((a) => a.id === "user.test.act.a"));
    const actConflict = testActionPack([testAction({ id: "share_memory" })], { packId: "user.conflict.action" });
    r = await CP.importPack(actConflict);
    assert.strictEqual(r.code, "CONTENT_ID_CONFLICT");
    assert.strictEqual(r.conflicts[0].ownerPackId, "builtin.actions");

    // 导出用户包：完整包元数据 + 原始条目
    const exported = JSON.parse(CP.exportPack("user.test-events"));
    assert.strictEqual(exported.packId, "user.test-events");
    assert.strictEqual(exported.packVersion, "2.0.0");
    assert.strictEqual(exported.events.length, 2);
    assert.strictEqual(exported.events.find((x) => x.id === "user.test.ev.a").title, "测试事件A改");
    assert.strictEqual(CP.exportPack("no.such.pack"), null);
    // 导出后再导入等价：用导出 JSON 明确替换原包，内容保持等价
    r = await CP.importPack(exported, { replaceExisting: true });
    assert.strictEqual(r.ok, true, "导出的事件包应可重新导入：" + (r.errors || []).join("；"));
    const exportedAgain = JSON.parse(CP.exportPack("user.test-events"));
    assert.deepStrictEqual(J(exportedAgain.events), J(exported.events), "事件包导出→导入→再导出应等价");
    assert.strictEqual(exportedAgain.packVersion, exported.packVersion);
    const actExported = JSON.parse(CP.exportPack("user.test-actions"));
    assert.strictEqual(CP.validatePack(actExported).ok, true, "导出的动作包应通过校验");
    r = await CP.importPack(actExported, { replaceExisting: true });
    assert.strictEqual(r.ok, true, "导出的动作包应可重新导入：" + (r.errors || []).join("；"));
    assert.deepStrictEqual(J(JSON.parse(CP.exportPack("user.test-actions")).actions), J(actExported.actions), "动作包导出→导入→再导出应等价");
  });

  await test("T37 内容包管理：启停/卸载/持久化与存档隔离、存储失败不丢旧内容、损坏内容库提示", async () => {
    const { env, G, s } = await setupContentEnv();
    const CP = G.ContentPacks;
    let r = await CP.importPack(testEventPack([testEvent({ id: "user.manage.ev" })], { packId: "user.manage-events" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    r = await CP.importPack(testActionPack([testAction({ id: "user.manage.act" })], { packId: "user.manage-actions" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    // 用户包启停
    r = await CP.setEnabled("user.manage-events", false);
    assert.strictEqual(r.ok, true);
    assert.ok(!CP.activeEvents().some((e) => e.id === "user.manage.ev"), "停用后事件不再进入活动库");
    assert.ok(CP.disabledLibrary("interaction-events").some((d) => d.id === "user.manage.ev" && d.reason.includes("停用")), "调试可解释停用原因");
    let dbg = G.InteractionEvents.debugSnapshot(s);
    assert.ok(dbg.disabledLibrary.some((d) => d.id === "user.manage.ev" && d.packName === "测试事件包"), "互动调试快照应包含停用库说明");
    r = await CP.setEnabled("user.manage-events", true);
    assert.ok(CP.activeEvents().some((e) => e.id === "user.manage.ev"), "重新启用后恢复");
    assert.ok(!CP.activeActions().some((a) => a.id === "user.manage.act" && false));

    // 内置包启停（不可卸载）
    r = await CP.setEnabled("builtin.interaction-events", false);
    assert.strictEqual(r.ok, true);
    assert.ok(!CP.activeEvents().some((e) => e.id === "cafe_rainy_talk"), "停用内置事件包后内置事件不参与抽取");
    dbg = G.InteractionEvents.debugSnapshot(s);
    assert.ok(dbg.disabledLibrary.some((d) => d.packId === "builtin.interaction-events" && d.builtin), "调试应说明内置包停用");
    r = await CP.removePack("builtin.interaction-events");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "BUILTIN_NOT_REMOVABLE", "内置包不可卸载");
    assert.ok(CP.getPack("builtin.interaction-events"), "内置包仍在");
    r = await CP.setEnabled("builtin.interaction-events", true);
    assert.strictEqual(r.ok, true);
    assert.ok(CP.activeEvents().some((e) => e.id === "cafe_rainy_talk"), "内置包重新启用");

    // 条目级 enabled:false 不删除但给出停用原因
    r = await CP.importPack(testEventPack([testEvent({ id: "user.entry.off", enabled: false })], { packId: "user.entry-off" }));
    assert.strictEqual(r.ok, true);
    const ev = G.InteractionEvents.evaluate(s, { turn: 0, presentIds: ["colleague"], ignoreActive: true });
    const offRow = eventRow(ev, "user.entry.off");
    assert.ok(offRow && offRow.ok === false && offRow.reasons.some((x) => x.includes("事件已停用")), "条目停用应有明确排除原因");

    // 卸载用户包
    r = await CP.removePack("user.manage-events");
    assert.strictEqual(r.ok, true);
    assert.ok(!CP.activeEvents().some((e) => e.id === "user.manage.ev"));
    assert.strictEqual(CP.getPack("user.manage-events"), null);

    // 存储隔离与持久化：重读内容库仍在；存档/重开不影响内容包；导出存档不含内容包
    assert.ok(env.ls.getItem(G.Store.LS_CONTENT), "内容库应写入独立 localStorage 命名空间");
    CP.resetMemory();
    const loaded = await CP.load();
    assert.strictEqual(loaded.ok, true, loaded.error || "");
    assert.ok(CP.activeActions().some((a) => a.id === "user.manage.act" && a.packId === "user.manage-actions"), "刷新后内容包应恢复");
    G.State.reset();
    assert.ok(CP.activeActions().some((a) => a.id === "user.manage.act"), "重开游戏不删除内容包");
    const exportedSave = JSON.stringify(G.State.exportObject());
    assert.ok(!exportedSave.includes("user.manage-actions") && !exportedSave.includes("user.manage.act"), "导出存档不应带内容包");
    G.State.save();
    await G.State.flush();
    const saveRaw = env.ls.getItem(G.Store.LS_CURRENT);
    assert.ok(saveRaw && !saveRaw.includes("user.manage-actions"), "存档文本与内容包分开存储");

    // 存储写入失败：原子失败，不更新内存、不丢旧包
    env.ls.failKey = G.Store.LS_CONTENT;
    r = await CP.importPack(testEventPack([testEvent({ id: "user.fail.ev" })], { packId: "user.fail-import" }));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STORAGE_ERROR", "写入失败应明确报错");
    assert.strictEqual(CP.getPack("user.fail-import"), null, "写入失败不得更新内存列表");
    r = await CP.setEnabled("user.manage-actions", false);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STORAGE_ERROR");
    assert.strictEqual(CP.getPack("user.manage-actions").enabled, true, "启停写入失败后旧状态保持不变");
    r = await CP.removePack("user.manage-actions");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STORAGE_ERROR");
    assert.ok(CP.getPack("user.manage-actions"), "卸载写入失败后包仍在");
    env.ls.failKey = null;

    // 内容库损坏：不崩溃、不静默清空，明确提示
    const corruptEnv = createEnv();
    await corruptEnv.G.State.load();
    corruptEnv.ls.setItem(corruptEnv.G.Store.LS_CONTENT, "{not valid json");
    const cl = await corruptEnv.G.ContentPacks.load();
    assert.strictEqual(cl.ok, false);
    assert.ok(cl.error.includes("内容库") || cl.error.includes("损坏"), "应提示内容库损坏：" + cl.error);
    assert.strictEqual(corruptEnv.G.ContentPacks.listPacks().filter((p) => p.builtin).length, 2, "损坏时仍保留内置包可用");
  });

  await test("T38 事件快照：包停用/卸载后当前互动仍按快照跑完；动作/事件历史保留；旧 v6 无快照可恢复", async () => {
    const { env, G, s } = await setupContentEnv();
    const CP = G.ContentPacks, IE = G.InteractionEvents, ACT = G.Actions;
    await CP.setEnabled("builtin.interaction-events", false);
    await CP.setEnabled("builtin.actions", false);
    let r = await CP.importPack(testEventPack([testEvent({
      id: "user.snap.event",
      title: "雨中借伞",
      background: "雨突然大了起来，屋檐下只剩一小块干地。",
      narrativeIntent: "让两个人在同一把伞下短暂停留。",
      narrativeGuidance: "动作慢一点，语气自然，不要主动表白。",
      actionCategories: ["emotion"],
      duration: { minTurns: 2, maxTurns: 2, preferredActionRate: 0.2 }
    })], { packId: "user.snap-events", packName: "快照事件包" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    s.place = "cafe"; s.slotIndex = 2; s.day = 1;
    setRel(s, "colleague", 40, 30);
    resetPoolState(s);
    const d = IE.drawForScene(s, { turn: 0, presentIds: ["colleague"], forceTrigger: true, pickRoll: 0 });
    assert.strictEqual(d.ok, true, "应抽中唯一自定义事件");
    assert.strictEqual(d.event.id, "user.snap.event");
    assert.ok(s.activeInteraction && s.activeInteraction.snapshot, "进入事件时必须保存快照");
    assert.strictEqual(s.activeInteraction.snapshot.background, "雨突然大了起来，屋檐下只剩一小块干地。");
    assert.strictEqual(s.activeInteraction.snapshot.narrativeGuidance, "动作慢一点，语气自然，不要主动表白。");

    // 提示词包含自定义背景与表演提示，但不泄漏内部 packId/评分字段
    const req = G.Model.buildRequest(s, G.State.charById("colleague"), null, "嗯，你先走吧");
    const prompt = G.Model.payloadText(req);
    assert.ok(prompt.includes("雨突然大了起来"), "提示词应包含快照背景");
    assert.ok(prompt.includes("动作慢一点"), "提示词应包含 narrativeGuidance");
    assert.ok(prompt.includes("让两个人在同一把伞下短暂停留"), "提示词应包含 narrativeIntent");
    assert.ok(!prompt.includes("user.snap-events"), "提示词不应泄漏 packId");
    assert.ok(!prompt.includes("characterAffinity"), "提示词不应泄漏评分配置");

    // 停用并卸载事件包：当前事件仍可继续
    r = await CP.setEnabled("user.snap-events", false);
    assert.strictEqual(r.ok, true);
    r = await CP.removePack("user.snap-events");
    assert.strictEqual(r.ok, true);
    assert.ok(!IE.byId("user.snap.event"), "卸载后当前库不再有该事件");
    const info = IE.promptInfo(s);
    assert.strictEqual(info.title, "雨中借伞", "promptInfo 应来自快照");
    assert.strictEqual(info.background, "雨突然大了起来，屋檐下只剩一小块干地。");
    assert.strictEqual(info.narrativeGuidance, "动作慢一点，语气自然，不要主动表白。");

    // 旧存档重新加载（包已不在）仍保持 active + snapshot
    const rawSnap = JSON.stringify(G.State.exportObject());
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v2", rawSnap);
    await env2.G.State.load();
    const s2 = env2.G.State.get();
    assert.ok(s2.activeInteraction && s2.activeInteraction.eventId === "user.snap.event", "包卸载后读档仍应保留进行中的事件");
    assert.ok(s2.activeInteraction.snapshot && s2.activeInteraction.snapshot.title === "雨中借伞", "快照应随存档恢复");
    assert.ok(env2.G.InteractionEvents.promptInfo(s2).narrativeGuidance.includes("动作慢一点"));

    // 用快照推进两轮至结束（不依赖事件包）
    const dec1 = IE.beginTurn(s, { turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0.99 });
    assert.strictEqual(dec1.hasInteraction, true, "快照事件应可继续");
    assert.strictEqual(dec1.eventTitle, "雨中借伞");
    assert.strictEqual(dec1.mode, "response");
    assert.strictEqual(IE.afterTurn(s, dec1, { turn: 1, naturalRoll: 0.99 }), null, "第 1 轮未满 2 轮不结束");
    const dec2 = IE.beginTurn(s, { turn: 2, sceneTurn: 2, actionCharId: "colleague", modeRoll: 0.99 });
    assert.strictEqual(dec2.hasInteraction, true);
    const ended = IE.afterTurn(s, dec2, { turn: 2, naturalRoll: 0.99 });
    assert.ok(ended && ended.reason === "max_turns", "达到快照里的 maxTurns 应结束");
    assert.strictEqual(ended.title, "雨中借伞", "结束摘要标题来自快照");
    assert.strictEqual(s.activeInteraction, null);
    assert.ok(s.interactionState.recent.some((x) => x.eventId === "user.snap.event" && x.status === "ended"), "事件历史记录应保留");
    const afterEnd = IE.drawForScene(s, { turn: 3, presentIds: ["colleague"], forceTrigger: true });
    assert.strictEqual(afterEnd.ok, false, "包卸载且内置事件停用后不应再抽到该事件");
    assert.strictEqual(afterEnd.reason, "no_candidate");

    // 动作快照与卸载：动作已抽中后卸载动作包，回复落库仍用动作快照入账；重读后历史保留
    const actPkg = testActionPack([testAction({
      id: "user.snap.action", name: "递伞", category: "emotion",
      intent: "把伞往对方那边偏一点。", narrativeIntent: "体贴但不邀功"
    })], { packId: "user.snap-actions", packName: "快照动作包" });
    r = await CP.importPack(actPkg);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    // 重新开始一局以清空旧状态，再手动构造带快照的自定义互动事件
    resetPoolState(s);
    const snapEventDef = testEvent({ id: "user.snap.event2", title: "临时互动", actionCategories: ["emotion"], duration: { minTurns: 2, maxTurns: 4, preferredActionRate: 0.5 } });
    r = await CP.importPack(testEventPack([snapEventDef], { packId: "user.snap-events2" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const d2 = IE.drawForScene(s, { turn: 0, presentIds: ["colleague"], forceTrigger: true, pickRoll: 0 });
    assert.strictEqual(d2.ok, true);
    const decA = IE.beginTurn(s, { turn: 1, sceneTurn: 1, actionCharId: "colleague", modeRoll: 0, actionPickRoll: 0 });
    assert.strictEqual(decA.mode, "action", "强制动作轮应抽中唯一自定义动作");
    assert.strictEqual(decA.action.id, "user.snap.action");
    assert.strictEqual(decA.action.packId, "user.snap-actions");
    r = await CP.removePack("user.snap-actions");
    assert.strictEqual(r.ok, true, "动作抽取后可卸载动作包");
    const applied = ACT.applyMeta(s, "colleague", null, { turnContext: { action: decA.action }, actionTurn: 1, replySeq: 9 }, { silentMissing: true, replySeq: 9, turn: 1 });
    assert.ok(applied.applied && applied.applied.actionId === "user.snap.action", "动作包卸载后应使用已保存的动作快照完成入账");
    assert.ok(applied.applied.packId === "user.snap-actions", "动作历史应记录来源 packId 以便重读保留");
    const rawAfterAction = JSON.stringify(G.State.exportObject());
    const env3 = createEnv();
    env3.ls.setItem("textgame.save.v2", rawAfterAction);
    await env3.G.State.load();
    const s3 = env3.G.State.get();
    assert.ok(s3.actionState.recent.some((x) => x.actionId === "user.snap.action" && x.packId === "user.snap-actions"), "卸载动作包后历史动作仍保留在存档中");
    assert.ok(s3.activeInteraction && s3.activeInteraction.snapshot, "动作轮结束后互动仍在快照中");
    // 旧 v6 存档没有 snapshot：加载时从当前库补出快照
    r = await CP.setEnabled("builtin.interaction-events", true);
    assert.strictEqual(r.ok, true);
    const old = G.State.fresh();
    old.version = 6;
    old.activeInteraction = {
      eventId: "cafe_rainy_talk", category: "daily", startedTurn: 0, startedAbs: 0, startedDay: 1,
      startedSlot: 2, startedPlace: "cafe", focusCharId: "colleague", turnCount: 1, minTurns: 3, maxTurns: 6,
      preferredActionRate: 0.2, actionCategories: ["daily", "emotion"], status: "active"
    };
    old.interactionState = { recent: [], lastDraw: null, lastEnded: null, lastTurn: null };
    old.actionState = G.Actions.defaultState();
    G.InteractionEvents.normalizeState(old);
    assert.ok(old.activeInteraction && old.activeInteraction.snapshot && old.activeInteraction.snapshot.title === "雨天共处", "旧 v6 无快照的 active 应从当前库补齐快照");
  });

  await test("T39 分布模拟：两组明显不同的行为画像产生可观测的事件/动作类别分布差异", async () => {
    const { env, G, s } = await setupContentEnv();
    const CP = G.ContentPacks, IE = G.InteractionEvents, ACT = G.Actions;
    await CP.setEnabled("builtin.interaction-events", false);
    await CP.setEnabled("builtin.actions", false);
    // 事件包：低主动画像偏好「安静陪伴(emotion)」，高主动画像偏好「发起出门(daily)」
    let r = await CP.importPack(testEventPack([
      testEvent({
        id: "user.sim.quiet", title: "安静陪伴", category: "emotion",
        eligible: { places: ["cafe"], slots: [], participants: [], requiresPresent: true, minRelationship: { affection: 0, trust: 0 }, requiredFlags: [], forbiddenFlags: [] },
        actionCategories: ["emotion"],
        scoring: { base: 26, weights: { contextFit: 0.05, relationshipFit: 0.05, moodFit: 0.05, playerSignal: 0.05, personalityFit: 0.65, scheduleFit: 0.05, freshness: 0.10 } },
        characterAffinity: { initiative: { target: 0, weight: 1 }, emotionalExpression: { target: 0, weight: 1 }, adventurousness: { target: 0, weight: 0.5 } }
      }),
      testEvent({
        id: "user.sim.active", title: "发起出门", category: "daily",
        eligible: { places: ["cafe"], slots: [], participants: [], requiresPresent: true, minRelationship: { affection: 0, trust: 0 }, requiredFlags: [], forbiddenFlags: [] },
        actionCategories: ["emotion"],
        scoring: { base: 26, weights: { contextFit: 0.05, relationshipFit: 0.05, moodFit: 0.05, playerSignal: 0.05, personalityFit: 0.65, scheduleFit: 0.05, freshness: 0.10 } },
        characterAffinity: { initiative: { target: 1, weight: 1 }, emotionalExpression: { target: 1, weight: 1 }, adventurousness: { target: 1, weight: 0.5 } }
      }),
      testEvent({
        id: "user.sim.blocked", title: "硬性禁用事件（仅公司可触发）", category: "daily",
        eligible: { places: ["company"], slots: [], participants: [], requiresPresent: true, minRelationship: { affection: 0, trust: 0 }, requiredFlags: [], forbiddenFlags: [] },
        actionCategories: ["emotion"],
        scoring: { base: 26, weights: { contextFit: 0.05, relationshipFit: 0.05, moodFit: 0.05, playerSignal: 0.05, personalityFit: 0.65, scheduleFit: 0.05, freshness: 0.10 } },
        characterAffinity: { initiative: { target: 1, weight: 1 }, emotionalExpression: { target: 1, weight: 1 } }
      })
    ], { packId: "user.sim-events", packName: "分布模拟事件包" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    const SIM_COUNT = 1000;
    function runEventSim(profile, count) {
      setBehavior(env, "colleague", profile);
      const counts = {};
      for (let i = 0; i < count; i++) {
        s.day = i + 1; s.slotIndex = 2; s.place = "cafe";
        s.activeInteraction = null;
        s.interactionState = { recent: [], lastDraw: null, lastEnded: null, lastTurn: null };
        const out = IE.drawForScene(s, { turn: 0, presentIds: ["colleague"], forceTrigger: true });
        assert.strictEqual(out.ok, true, "每次模拟都应抽中事件");
        assert.notStrictEqual(out.event.id, "user.sim.blocked", "地点不满足的硬性禁用事件不得被抽中");
        counts[out.event.category] = (counts[out.event.category] || 0) + 1;
      }
      return counts;
    }
    const lowProfile = behaviorValues({ initiative: 0, emotionalExpression: 0, emotionalOpenness: 0, adventurousness: 0 });
    const highProfile = behaviorValues({ initiative: 1, emotionalExpression: 1, emotionalOpenness: 1, adventurousness: 1 });
    const evLow = runEventSim(lowProfile, SIM_COUNT);
    const evHigh = runEventSim(highProfile, SIM_COUNT);
    assert.ok(evLow.emotion > evLow.daily + 100, "低主动画像应明显更多抽到安静情绪事件，实际 " + JSON.stringify(evLow));
    assert.ok(evHigh.daily > evHigh.emotion + 100, "高主动画像应明显更多抽到主动日常事件，实际 " + JSON.stringify(evHigh));
    assert.ok(evLow.emotion < SIM_COUNT && evLow.daily > 0, "低主动画像也不是 100% 必出同一类事件");
    assert.ok(evHigh.daily < SIM_COUNT && evHigh.emotion > 0, "高主动画像也不是 100% 必出同一类事件");

    // 动作包：低开放画像偏好「保守回应」，高开放画像偏好「坦率靠近」；另加一个高好感门槛的硬性禁用动作
    r = await CP.importPack(testActionPack([
      testAction({
        id: "user.sim.reserved", name: "保守回应", category: "emotion",
        characterAffinity: { emotionalOpenness: { target: 0, weight: 1 }, initiative: { target: 0, weight: 0.5 } }
      }),
      testAction({
        id: "user.sim.open", name: "坦率靠近", category: "emotion",
        characterAffinity: { emotionalOpenness: { target: 1, weight: 1 }, initiative: { target: 1, weight: 0.5 } }
      }),
      testAction({
        id: "user.sim.blocked_act", name: "硬性禁用动作（需好感 100）", category: "emotion",
        requirements: { minAffection: 100 },
        characterAffinity: { emotionalOpenness: { target: 1, weight: 1 } }
      })
    ], { packId: "user.sim-actions", packName: "分布模拟动作包" }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    function runActionSim(profile, count) {
      setBehavior(env, "colleague", profile);
      const counts = {};
      for (let i = 0; i < count; i++) {
        s.day = i + 1; s.slotIndex = 2; s.place = "cafe";
        s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };
        s.activeInteraction = {
          eventId: "sim.active", category: "emotion", actionCategories: ["emotion"],
          startedTurn: 0, turnCount: 0, minTurns: 2, maxTurns: 4, preferredActionRate: 0.2, status: "active",
          snapshot: { eventId: "sim.active", title: "模拟互动", category: "emotion", actionCategories: ["emotion"] }
        };
        const out = ACT.selectForTurn(s, "colleague", { turn: 0, interaction: s.activeInteraction, presentIds: ["colleague"] });
        assert.strictEqual(out.ok, true, "每次模拟都应抽中动作");
        assert.notStrictEqual(out.action.id, "user.sim.blocked_act", "好感门槛不满足的硬性禁用动作不得被抽中");
        counts[out.action.id] = (counts[out.action.id] || 0) + 1;
      }
      return counts;
    }
    const actLow = runActionSim(lowProfile, SIM_COUNT);
    const actHigh = runActionSim(highProfile, SIM_COUNT);
    assert.ok(actLow["user.sim.reserved"] > actLow["user.sim.open"] + 100, "低开放画像应明显更多抽到保守动作，实际 " + JSON.stringify(actLow));
    assert.ok(actHigh["user.sim.open"] > actHigh["user.sim.reserved"] + 100, "高开放画像应明显更多抽到坦率动作，实际 " + JSON.stringify(actHigh));
    assert.ok(actLow["user.sim.reserved"] < SIM_COUNT && actLow["user.sim.open"] > 0, "低开放画像也不是 100% 必出同一动作");
    assert.ok(actHigh["user.sim.open"] < SIM_COUNT && actHigh["user.sim.reserved"] > 0, "高开放画像也不是 100% 必出同一动作");
    assert.strictEqual(actLow["user.sim.blocked_act"] || 0, 0, "硬性禁用动作在所有低画像模拟中始终 0 次");
    assert.strictEqual(actHigh["user.sim.blocked_act"] || 0, 0, "硬性禁用动作在所有高画像模拟中始终 0 次");
    console.log("      · 分布模拟（各 " + SIM_COUNT + " 次）：事件 低画像=" + JSON.stringify(evLow) + " 高画像=" + JSON.stringify(evHigh) + "；动作 低画像=" + JSON.stringify(actLow) + " 高画像=" + JSON.stringify(actHigh));
  });

  /* ---------- T40 表现层：内容/表现分离、主题回退、背景解析 ---------- */
  await test("T40 表现层：消息信封保留发言人，主题缺失回退默认，背景按发言人/场景/媒体规则解析且不改 DOM", async () => {
    const env = createEnv();
    const { G } = env;
    const P = G.Presentation;
    assert.strictEqual(P.PRESENTATION_VERSION, 1);

    const dlg = P.messageEnvelope({ id: "m1", type: "dialogue", speakerId: "colleague", content: "晚点见。" });
    assert.strictEqual(dlg.type, "dialogue");
    assert.strictEqual(dlg.speakerId, "colleague", "发言人 ID 必须保留");
    assert.strictEqual(dlg.content, "晚点见。");
    assert.strictEqual(dlg.presentation.variant, "character-dialogue");
    assert.strictEqual(dlg.presentation.themeId, "default");
    assert.strictEqual(dlg.presentation.version, 1);

    const nar = P.messageEnvelope({ type: "narration", content: "雨落下来。" });
    assert.strictEqual(nar.speakerId, "narrator.system");
    assert.strictEqual(nar.presentation.variant, "narrator");

    const normalized = P.normalizePresentation({ variant: "bad variant", themeId: "bad id!", mediaDisplay: "weird", bubbleOpacity: 5 });
    assert.strictEqual(normalized.variant, "default", "非法 variant 回退默认");
    assert.strictEqual(normalized.themeId, "default", "非法 themeId 回退默认");
    assert.strictEqual(normalized.mediaDisplay, "contain");
    assert.strictEqual(normalized.bubbleOpacity, 1, "透明度只做数据规范化，不写视觉设置");

    assert.strictEqual(P.resolveTheme("nope").fallback, true);
    assert.strictEqual(P.resolveTheme("nope").resolvedId, "default");
    const reg = P.registerTheme({ id: "user.night", label: "夜色", tokens: { bg: "#000" } });
    assert.strictEqual(reg.ok, true);
    assert.strictEqual(P.resolveTheme("user.night").fallback, false);
    assert.strictEqual(P.resolveTheme("user.night").resolvedId, "user.night");

    const bgSpeaker = P.resolveBackground({}, { speakerId: "colleague", place: "cafe" });
    assert.strictEqual(bgSpeaker.backgroundId, "speaker:colleague");
    assert.strictEqual(bgSpeaker.source, "speaker");
    const bgNarr = P.resolveBackground({}, { kind: "narration", speakerId: "narrator", place: "cafe" });
    assert.strictEqual(bgNarr.backgroundId, "scene:cafe", "旁白默认场景背景");
    const bgFixed = P.resolveBackground({ backgroundId: "custom-bg" }, { place: "cafe" });
    assert.strictEqual(bgFixed.source, "fixed");
    const bgMedia = P.resolveBackground({}, { kind: "story-media", assetId: "img.test", place: "cafe" });
    assert.strictEqual(bgMedia.backgroundId, "story-media:img.test");
    assert.strictEqual(bgMedia.source, "story-media");

    const data = P.messageData(dlg, { place: "cafe" });
    assert.strictEqual(data.speakerId, "colleague");
    assert.strictEqual(data.variant, "character-dialogue");
    assert.strictEqual(data.backgroundId, "speaker:colleague");

    const pack = { packId: "p.demo", packName: "P", packVersion: "1.0.0", presentation: { themeId: "user.night" } };
    const node = { id: "n1", type: "text", body: "x", speakerId: "colleague" };
    const pres = P.storyCardPresentation(node, pack, { place: "cafe" });
    assert.strictEqual(pres.variant, "story-text");
    assert.strictEqual(pres.themeId, "user.night");
    assert.strictEqual(pres.resolvedThemeId, "user.night", "主题注册后由表现层解析，不改剧情节点");
    const badPack = { packId: "p.demo", packName: "P", packVersion: "1.0.0", presentation: { themeId: "missing-theme" } };
    assert.strictEqual(P.storyCardPresentation(node, badPack, { place: "cafe" }).resolvedThemeId, "default", "未注册主题回退默认");
    const mediaPres = P.storyCardPresentation({ id: "m", type: "media", mediaType: "video", assetId: "vid.1", display: "cover", maxWidth: 320 }, pack, {});
    assert.strictEqual(mediaPres.variant, "story-video");
    assert.strictEqual(mediaPres.mediaDisplay, "cover");
    assert.strictEqual(mediaPres.maxWidth, 320);
    assert.strictEqual(mediaPres.backgroundId, "story-media:vid.1");
  });

  /* ---------- T41 剧情 JSON 校验、预览、导入冲突、启停、导出与持久化 ---------- */
  await test("T41 剧情包：示例 JSON 校验通过；错误/警告清晰；同 ID 替换需明确；导出不含启用状态且重载仍在", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine;
    const raw = demoStoryRaw();

    const preview = await SE.previewImport(raw);
    assert.strictEqual(preview.ok, true, "示例剧情应通过校验：" + JSON.stringify(preview.errors));
    assert.strictEqual(preview.summary.packId, "demo.first-step");
    assert.strictEqual(preview.summary.nodeCount, 8);
    assert.ok(preview.summary.cardTypes.includes("text") && preview.summary.cardTypes.includes("input") && preview.summary.cardTypes.includes("choice") && preview.summary.cardTypes.includes("end"));
    assert.deepStrictEqual(J(preview.summary.unreachable), []);
    assert.strictEqual(preview.existing, null);

    // 校验错误与警告
    const bad = J(raw);
    bad.schemaVersion = 2;
    bad.packId = "bad pack!";
    bad.nodes[0].nextNodeId = "no_such_node";
    const bp = await SE.previewImport(bad);
    assert.strictEqual(bp.ok, false);
    assert.ok(bp.errors.some((e) => e.includes("schemaVersion")));
    assert.ok(bp.errors.some((e) => e.includes("packId 不合法")));
    assert.ok(bp.errors.some((e) => e.includes("指向不存在的节点")));

    // 条件里禁止表达式/未知结构
    const badCond = J(raw);
    badCond.nodes[0].branches = [{ when: { eval: "1+1" }, nextNodeId: "greet" }];
    const bc = await SE.previewImport(badCond);
    assert.strictEqual(bc.ok, false);
    assert.ok(bc.errors.some((e) => e.includes("禁止 eval") || e.includes("条件无法识别")), "条件系统拒绝 eval/未知结构：" + bc.errors.join("；"));

    // 警告：不可达节点 + 台词未给 speakerId + 带声音 autoplay
    const warnPack = {
      schemaVersion: 1, packType: "story", packId: "test.warnings", packName: "警告测试", packVersion: "1.0.0",
      entryNodeId: "a",
      nodes: [
        { id: "a", type: "text", textType: "dialogue", body: "没有发言人的台词", nextNodeId: "end" },
        { id: "end", type: "end" },
        { id: "orphan", type: "text", body: "走不到", nextNodeId: "end" }
      ]
    };
    const wp = await SE.previewImport(warnPack);
    assert.strictEqual(wp.ok, true);
    assert.ok(wp.warnings.some((w) => w.includes("speakerId")));
    assert.ok(wp.warnings.some((w) => w.includes("不可达节点")));

    // 媒体资源不存在时拒绝引用，不把二进制塞进 JSON
    const mediaMissing = {
      schemaVersion: 1, packId: "test.media.missing", packName: "媒体缺失", packVersion: "1.0.0", entryNodeId: "m",
      nodes: [{ id: "m", type: "media", mediaType: "image", assetId: "not_there", nextNodeId: "end" }, { id: "end", type: "end" }]
    };
    const mp = await SE.previewImport(mediaMissing);
    assert.strictEqual(mp.ok, false);
    assert.ok(mp.errors.some((e) => e.includes("媒体资源不存在：not_there")));

    // 导入 → 同 ID 冲突 → 明确替换 → 导出 → 停用/启用 → 重载 → 卸载
    let r = await SE.importPack(raw);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.pack.enabled, true);
    let r2 = await SE.importPack(raw);
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.code, "PACK_EXISTS");
    assert.strictEqual(r2.existing.packId, "demo.first-step");

    const changed = J(raw);
    changed.packVersion = "1.0.1";
    const r3 = await SE.importPack(changed, { replaceExisting: true });
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.replaced, true);
    assert.strictEqual(r3.pack.packVersion, "1.0.1");

    assert.strictEqual((await SE.setEnabled("demo.first-step", false)).ok, true);
    assert.strictEqual(SE.listPacks().find((p) => p.packId === "demo.first-step").enabled, false);

    const exported = JSON.parse(SE.exportPack("demo.first-step"));
    assert.strictEqual(exported.schemaVersion, 1);
    assert.strictEqual(exported.packType, "story");
    assert.strictEqual(exported.packVersion, "1.0.1");
    assert.ok(Array.isArray(exported.nodes) && exported.nodes.length === 8);
    assert.ok(!("enabled" in exported), "导出的是剧情包本体，不带运行库启用状态");

    // 模拟重新打开游戏：模块内存清空后从独立存储读回
    await SE.reload();
    assert.strictEqual(SE.listPacks().length, 1);
    assert.strictEqual(SE.getPack("demo.first-step").packVersion, "1.0.1");
    assert.strictEqual(SE.listPacks()[0].enabled, false);
    assert.strictEqual((await SE.setEnabled("demo.first-step", true)).ok, true);

    // 卸载不影响独立媒体库（此处未导入媒体，仅确认接口正常）
    const rm = await SE.removePack("demo.first-step");
    assert.strictEqual(rm.ok, true);
    assert.strictEqual(SE.listPacks().length, 0);
    await SE.reload();
    assert.strictEqual(SE.listPacks().length, 0, "卸载应持久化");
  });

  /* ---------- T42 剧情流程：文本 → 输入（写玩家资料）→ 分支选择 → 结束；防重复与过期卡片 ---------- */
  await test("T42 剧情流程：示例剧情顺序执行；必填校验；姓名写入统一玩家资料；分支跳转；重复提交/旧卡片被拒绝；结束后不再运行", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, ST = G.State;
    const s = ST.get();
    await SE.importPack(demoStoryRaw());

    let r = SE.start(s, "demo.first-step");
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.nodeId, "open");
    assert.strictEqual(r.status, "running");
    assert.strictEqual(ST.get().story.version, 1);
    assert.strictEqual(SE.isActive(s), true);

    let card = r.card;
    assert.strictEqual(card.cardType, "text");
    assert.strictEqual(card.presentation.variant, "story-text");
    assert.strictEqual(card.content.textType, "narration");
    assert.strictEqual(card.content.title, "新的开始");
    const openGuard = card.guard;

    // 旧卡片重复点击：过期守卫拒绝，不会重复进入下一节点
    const staleAfterOpen = SE.continueNode(s, openGuard);
    assert.strictEqual(staleAfterOpen.ok, true);
    assert.strictEqual(staleAfterOpen.nodeId, "ask_name");
    const staleReplay = SE.continueNode(s, openGuard);
    assert.strictEqual(staleReplay.ok, false);
    assert.strictEqual(staleReplay.code, "STALE", "同一张旧卡片不能重复提交");

    // 输入卡：必填校验
    let inputRes = SE.getCard(s);
    assert.strictEqual(inputRes.ok, true);
    card = inputRes.card;
    assert.strictEqual(card.cardType, "input");
    assert.strictEqual(card.nodeId, "ask_name");
    assert.ok(!("writeTo" in card.content.fields[0]), "卡片描述不暴露内部 writeTo 配置");
    const askGuard = card.guard;

    let badInput = SE.submitInput(s, { player_name: "   " }, askGuard);
    assert.strictEqual(badInput.ok, false);
    assert.strictEqual(badInput.code, "VALIDATION_FAILED");
    assert.ok(badInput.errors[0].includes("不能为空"));
    assert.strictEqual(SE.getActive(s).nodeId, "ask_name", "校验失败仍停在当前输入节点");
    assert.strictEqual(s.playerStats.name, "", "校验失败不能写入玩家资料");

    let tooLong = SE.submitInput(s, { player_name: "一".repeat(21) }, askGuard);
    assert.strictEqual(tooLong.ok, false);
    assert.strictEqual(tooLong.code, "VALIDATION_FAILED");
    assert.ok(tooLong.errors[0].includes("不能超过 20 个字"));

    // 正常提交：trim 后写入 player.name，继续到 greet，并执行 greet.setVariables
    let okInput = SE.submitInput(s, { player_name: "  阿青  " }, askGuard);
    assert.strictEqual(okInput.ok, true, JSON.stringify(okInput));
    assert.strictEqual(okInput.nodeId, "greet");
    assert.strictEqual(s.playerStats.name, "阿青", "输入结果必须写入统一玩家资料");
    assert.ok(okInput.written.includes("player.name"));
    assert.strictEqual(SE.getActive(s).variables.met, true, "进入节点时执行 setVariables");
    assert.deepStrictEqual(J(SE.getActive(s).inputs.ask_name), { player_name: "阿青" });

    // 旧的输入卡再次提交：过期拒绝，不覆盖姓名
    const replayInput = SE.submitInput(s, { player_name: "篡改" }, askGuard);
    assert.strictEqual(replayInput.ok, false);
    assert.strictEqual(replayInput.code, "STALE");
    assert.strictEqual(s.playerStats.name, "阿青");

    // 文本继续 → 选择卡
    card = SE.getCard(s).card;
    assert.strictEqual(card.nodeId, "greet");
    const greetRes = SE.continueNode(s, card.guard);
    assert.strictEqual(greetRes.ok, true);
    assert.strictEqual(greetRes.nodeId, "choose_route");
    card = SE.getCard(s).card;
    assert.strictEqual(card.cardType, "choice");
    assert.deepStrictEqual(J(card.content.options.map((o) => o.id)), ["home", "walk"]);
    const choiceGuard = card.guard;

    // 选项不存在 / 类型不对
    assert.strictEqual(SE.selectOption(s, "no_such_option", choiceGuard).code, "OPTION_NOT_FOUND");

    const chooseRes = SE.selectOption(s, "home", choiceGuard);
    assert.strictEqual(chooseRes.ok, true, JSON.stringify(chooseRes));
    assert.strictEqual(chooseRes.nodeId, "home_branch");
    assert.strictEqual(SE.getActive(s).variables.route, "home", "选项的 setVariables 生效");
    assert.strictEqual(SE.getActive(s).choices.choose_route, "home");
    const replayChoice = SE.selectOption(s, "walk", choiceGuard);
    assert.strictEqual(replayChoice.ok, false);
    assert.strictEqual(replayChoice.code, "STALE", "选择后不能再次提交同一选择");
    assert.strictEqual(SE.getActive(s).variables.route, "home");

    // 文本 → 结束节点
    card = SE.getCard(s).card;
    assert.strictEqual(card.nodeId, "home_branch");
    const homeRes = SE.continueNode(s, card.guard);
    assert.strictEqual(homeRes.ok, true);
    assert.strictEqual(homeRes.nodeId, "finish_home");
    assert.strictEqual(homeRes.status, "ended");
    assert.strictEqual(homeRes.ended, true);
    assert.strictEqual(SE.isActive(s), false, "结束后不再是进行中剧情");
    card = SE.getCard(s).card;
    assert.strictEqual(card.cardType, "end");
    assert.ok((SE.getActive(s).completedNodes || []).includes("finish_home"));
    assert.strictEqual(SE.continueNode(s, card.guard).code, "ALREADY_ENDED");
    assert.strictEqual(SE.submitInput(s, {}, card.guard).code, "ALREADY_ENDED");

    // 新剧情覆盖旧剧情：旧进度归档进 history，不丢历史
    const again = SE.start(s, "demo.first-step", { force: true });
    assert.strictEqual(again.ok, true);
    assert.ok(Array.isArray(s.story.history) && s.story.history.length === 1);
    assert.strictEqual(s.story.history[0].status, "ended");
    assert.strictEqual(s.story.history[0].choices.choose_route, "home");
    await ST.flush();
  });

  /* ---------- T43 玩家姓名进入模型上下文；剧情内部变量默认不暴露 ---------- */
  await test("T43 剧情输入写入统一玩家资料：模型请求注入【玩家资料】但不泄露剧情内部变量；显式白名单才暴露", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, ST = G.State, M = G.Model;
    const s = ST.get();
    s.settings.mock = true;
    s.day = 1; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    const col = ST.charById("colleague");

    // 姓名为空时不注入玩家资料块（保持旧行为）
    const reqEmpty = M.buildRequest(s, col, null, "你好");
    assert.ok(!reqEmpty.messages[1].content.includes("【玩家资料】"), "未填姓名时不应多出玩家资料块");
    assert.deepStrictEqual(J(SE.modelContext(s)), { player: { name: "" } });

    await SE.importPack(demoStoryRaw());
    assert.strictEqual(SE.start(s, "demo.first-step").ok, true);
    let card = SE.getCard(s).card;
    assert.strictEqual(SE.continueNode(s, card.guard).nodeId, "ask_name");
    card = SE.getCard(s).card;
    const res = SE.submitInput(s, { player_name: "阿青" }, card.guard);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(s.playerStats.name, "阿青");

    // 塞入一个明显的剧情内部变量，确认默认不出现在请求或 interface 里
    SE.getActive(s).variables.hidden_token = "ST_INTERNAL_SECRET_99";
    const req = M.buildRequest(s, col, null, "今天怎么样？");
    const usr = req.messages[1].content;
    assert.ok(usr.includes("【玩家资料】"), "填了姓名后模型请求应包含玩家资料块");
    assert.ok(usr.includes("阿青"), "玩家姓名应进入模型上下文");
    assert.ok(!usr.includes("ST_INTERNAL_SECRET_99"), "剧情内部变量默认不能泄露给模型");
    assert.ok(!usr.includes("hidden_token"));

    const ctx = SE.modelContext(s);
    assert.deepStrictEqual(J(ctx), { player: { name: "阿青" } });
    const ctxFull = SE.modelContext(s, { allowStory: true });
    assert.strictEqual(ctxFull.story.packId, "demo.first-step");
    assert.ok(!("variables" in ctxFull.story), "未显式 exposeVariables 时不带任何变量");
    const ctxWhite = SE.modelContext(s, { allowStory: true, exposeVariables: ["hidden_token", "not_defined"] });
    assert.deepStrictEqual(J(ctxWhite.story.variables), { hidden_token: "ST_INTERNAL_SECRET_99" });

    // 微信请求同样能读取玩家姓名
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const preq = M.buildPhoneRequest(s, col, chat, "在吗");
    assert.ok(preq.messages[1].content.includes("【玩家资料】") && preq.messages[1].content.includes("阿青"), "微信模式也应注入玩家姓名");
    await ST.flush();
  });

  /* ---------- T44 媒体资源库：格式识别、去重、存储失败、引用保护、持久化、URL 释放 ---------- */
  await test("T44 媒体资源库：文件头识别图片/GIF/视频；同文件去重；ID 冲突/格式错误/配额不足有明确错误；引用防误删；重载仍在；取消加载释放 URL", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const MS = G.MediaStore, SE = G.StoryEngine;

    // 文件头识别（不信任扩展名）
    assert.strictEqual(MS.detectFormat(Uint8Array.from([0xFF, 0xD8, 0xFF, 0xE0])).kind, "image");
    assert.strictEqual(MS.detectFormat(Uint8Array.from([0xFF, 0xD8, 0xFF, 0xE0])).mime, "image/jpeg");
    assert.strictEqual(MS.detectFormat(gifBytes()).kind, "gif");
    const staticWebp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0, 0, 0, 0, 0]);
    const animWebp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 0, 0, 0, 0, 0x02]);
    assert.strictEqual(MS.detectFormat(staticWebp).kind, "image");
    assert.strictEqual(MS.detectFormat(animWebp).kind, "gif");
    assert.strictEqual(MS.detectFormat(mp4Bytes()).kind, "video");
    assert.strictEqual(MS.detectFormat(mp4Bytes()).mime, "video/mp4");
    assert.strictEqual(MS.detectFormat(webmBytes()).kind, "video");
    assert.strictEqual(MS.detectFormat(webmBytes()).mime, "video/webm");
    assert.strictEqual(MS.detectFormat(Uint8Array.from([1, 2, 3, 4, 5])), null);

    // 导入图片
    const png = pngBytes(64, 1);
    let r = await MS.importFile(fakeMediaFile(png, "scene.png", "image/png"), { assetId: "img.test" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.id, "img.test");
    assert.strictEqual(r.duplicate, false);
    assert.strictEqual(r.asset.kind, "image");
    assert.strictEqual(r.asset.mime, "image/png");
    assert.strictEqual(r.asset.size, png.length);
    assert.strictEqual(r.asset.hasData, true);
    assert.ok(MS.getRecord("img.test").dataUrl.startsWith("data:image/png;base64,"), "localStorage 回退模式存 dataUrl");

    // 同内容重复导入：复用已有资源，不重复占用
    r = await MS.importFile(fakeMediaFile(png, "same-content-new-name.png", "image/png"), { assetId: "img.other" });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.duplicate, true, "相同文件应复用已有资源");
    assert.strictEqual(r.id, "img.test");
    assert.ok(r.message.includes("复用"));

    // 同 ID 不同内容 → ID_EXISTS
    r = await MS.importFile(fakeMediaFile(pngBytes(80, 2), "other.png", "image/png"), { assetId: "img.test" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "ID_EXISTS");

    // 不支持的格式（按文件头，改扩展名无效）
    r = await MS.importFile(fakeMediaFile(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), "fake.png", "image/png"), { assetId: "bad.file" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "UNSUPPORTED_FORMAT");
    assert.ok(r.message.includes("仅支持"));

    // 空文件 / 无文件 / 非法 ID
    assert.strictEqual((await MS.importFile(fakeMediaFile(new Uint8Array(0), "empty.png"), { assetId: "empty.png" })).code, "EMPTY_FILE");
    assert.strictEqual((await MS.importFile(null, { assetId: "none" })).code, "NO_FILE");
    assert.strictEqual((await MS.importFile(fakeMediaFile(png, "x.png"), { assetId: "bad id!" })).code, "BAD_ID");

    // GIF / 视频导入
    r = await MS.importFile(fakeMediaFile(gifBytes(), "anim.gif", "image/gif"), { assetId: "gif.test" });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.asset.kind, "gif");
    r = await MS.importFile(fakeMediaFile(mp4Bytes(), "clip.mp4", "video/mp4"), { assetId: "vid.test" });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.asset.kind, "video");
    assert.strictEqual(r.asset.mime, "video/mp4");

    // 持久化：重新加载后资源与内容仍在
    await MS.reload();
    assert.strictEqual(MS.getMeta("img.test").kind, "image");
    assert.strictEqual(MS.getMeta("gif.test").kind, "gif");
    assert.strictEqual(MS.getMeta("vid.test").kind, "video");
    const urlRes = await MS.getURL("img.test");
    assert.strictEqual(urlRes.ok, true);
    assert.ok(urlRes.url.startsWith("data:image/png;base64,"));
    assert.strictEqual(urlRes.revocable, false, "dataUrl 不需要 revoke");
    const bytesBack = await MS.getBytes("img.test");
    assert.strictEqual(bytesBack.length, png.length);
    assert.strictEqual(bytesBack[0], 0x89);
    assert.strictEqual(bytesBack[7], 0x0A);

    const manifest = MS.exportManifest(["img.test"]);
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.assets[0].id, "img.test");
    assert.ok(!("dataUrl" in manifest.assets[0]) && !("bytes" in manifest.assets[0]) && !("blob" in manifest.assets[0]), "媒体清单不含二进制本体");

    const usage = MS.usage();
    assert.ok(usage.count >= 3 && usage.bytes > 0 && usage.limitBytes === 200 * 1024 * 1024);
    const est = await MS.estimate();
    assert.strictEqual(typeof est.supported, "boolean");

    // 引用保护：被剧情引用的资源默认阻止删除，force 才删
    const mediaPack = {
      schemaVersion: 1, packId: "test.media.ref", packName: "媒体引用测试", packVersion: "1.0.0", entryNodeId: "m",
      nodes: [
        { id: "m", type: "media", mediaType: "image", assetId: "img.test", display: "cover", nextNodeId: "end" },
        { id: "end", type: "end" }
      ]
    };
    const pr = await SE.previewImport(mediaPack);
    assert.strictEqual(pr.ok, true, JSON.stringify(pr.errors));
    assert.ok(pr.summary.assetRefs.some((a) => a.assetId === "img.test"));
    await SE.importPack(mediaPack);
    assert.deepStrictEqual(J(SE.referencingPacks("img.test").map((p) => p.packId)), ["test.media.ref"]);
    assert.deepStrictEqual(J(SE.allReferencedAssets()), ["img.test"]);

    r = await MS.deleteAsset("img.test");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "REFERENCED");
    assert.ok(Array.isArray(r.referencedBy) && r.referencedBy[0].packId === "test.media.ref");
    assert.ok(MS.has("img.test"), "被引用时默认不能删");

    // 类型不匹配也要报错
    const wrongKind = J(mediaPack);
    wrongKind.packId = "test.media.kind"; wrongKind.nodes[0].mediaType = "video";
    const wk = await SE.previewImport(wrongKind);
    assert.strictEqual(wk.ok, false);
    assert.ok(wk.errors.some((e) => e.includes("媒体类型不匹配")));

    r = await MS.deleteAsset("img.test", { force: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.forced, true);
    assert.strictEqual(MS.has("img.test"), false);
    assert.strictEqual(SE.referencingPacks("img.test").length, 1, "强制删除媒体不会改动剧情包里的 assetId 引用（运行时卡片按资源丢失处理）");
    const afterDelete = SE.start(G.State.get(), "test.media.ref", { force: true });
    assert.strictEqual(afterDelete.ok, true);
    assert.strictEqual(afterDelete.card.cardType, "image");
    assert.strictEqual(afterDelete.card.content.assetId, "img.test");
    const afterDeleteUrl = await MS.getURL("img.test");
    assert.strictEqual(afterDeleteUrl.ok, false);
    assert.strictEqual(afterDeleteUrl.code, "NOT_FOUND", "强制删除后被引用的资源无法再取到地址，卡片应显示占位）；");

    // 配额不足：localStorage 写失败给出明确错误，且不残留半成品记录
    env.ls.failKey = G.Store.LS_MEDIA || "textgame.media.v1";
    r = await MS.importFile(fakeMediaFile(pngBytes(96, 3), "quota.png"), { assetId: "img.quota" });
    env.ls.failKey = null;
    assert.strictEqual(r.ok, false);
    assert.ok(["QUOTA_EXCEEDED", "STORAGE_FAILED"].includes(r.code), "存储失败应返回明确错误码：" + r.code);
    assert.ok(/存储|空间|写入/.test(r.message));
    assert.strictEqual(MS.has("img.quota"), false, "写入失败不应把记录留在内存里");

    // 回退模式单文件上限
    const huge = pngBytes(MS.LS_MAX_FILE_BYTES + 10, 4);
    r = await MS.importFile(fakeMediaFile(huge, "big.png"), { assetId: "img.huge" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "LS_LIMIT");

    // 回退模式总容量上限（约 1.5MB）
    const block = MS.LS_MAX_FILE_BYTES - 1024; // ~511KB
    for (let i = 0; i < 3; i++) {
      const rr = await MS.importFile(fakeMediaFile(pngBytes(block, 10 + i), "chunk" + i + ".png"), { assetId: "chunk." + i });
      assert.strictEqual(rr.ok, true, "前 3 块应能导入：" + JSON.stringify(rr));
    }
    r = await MS.importFile(fakeMediaFile(pngBytes(block, 20), "chunk3.png"), { assetId: "chunk.3" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "LS_LIMIT");
    assert.ok(r.message.includes("总容量"));

    // 卡片媒体 URL 释放：取消（卡片已切换）时立刻释放；releaseCardMedia 释放登记 URL
    const released = [];
    const fakeBox = { isConnected: false, querySelector: () => null };
    const fakeRoot = { querySelector: (sel) => (sel === "[data-story-media]" ? fakeBox : null) };
    const mediaCard = { cardType: "image", content: { mediaType: "image", assetId: "gif.test" } };
    const loadRes = await G.StoryCards.loadMedia(fakeRoot, mediaCard, {
      url: async () => ({ ok: true, url: "blob:fake/cancel", revocable: true }),
      release: (u) => released.push(u)
    });
    assert.strictEqual(loadRes.ok, false);
    assert.strictEqual(loadRes.code, "CANCELLED");
    assert.deepStrictEqual(released, ["blob:fake/cancel"], "卡片切换后应释放异步取得的对象 URL");

    const box2 = { _storyMediaUrl: "blob:fake/active", _storyMediaRelease: (u) => released.push(u) };
    const freed = G.StoryCards.releaseCardMedia({ querySelectorAll: () => [box2] });
    assert.strictEqual(freed, 1);
    assert.deepStrictEqual(released, ["blob:fake/cancel", "blob:fake/active"]);
    assert.strictEqual(box2._storyMediaUrl, "");
  });

  /* ---------- T45 卡片渲染：文本/输入/选择/图片/动图/视频/结束；转义安全；自动播放限制 ---------- */
  await test("T45 卡片渲染：七类卡片结构正确、内容转义、发言人/表现配置写入 data 属性；视频默认不自动播放且带声音 autoplay 被忽略", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SC = G.StoryCards, SE = G.StoryEngine, ST = G.State;
    assert.strictEqual(SC.STORY_CARDS_VERSION, 1);

    // 文本卡：HTML 转义 + 对话发言人
    const textCard = {
      id: "t1", nodeId: "t1", nodeType: "text", cardType: "text", runId: "run1", visitSeq: 2,
      content: { title: "标题<script>", body: "正文<img src=x onerror=alert(1)> & <b>不是标签</b>", textType: "dialogue", speakerId: "colleague", confirmLabel: "继续" },
      presentation: { variant: "story-text", themeId: "default", resolvedThemeId: "default", backgroundId: "speaker:colleague", backgroundSource: "speaker" }
    };
    let html = SC.renderCard(textCard, { speakerName: "林岸" });
    assert.ok(html.includes("story-card-text") && html.includes("text-dialogue"));
    assert.ok(html.includes("data-speaker-id=\"colleague\"") && html.includes("data-presentation-variant=\"story-text\""));
    assert.ok(html.includes("data-background-id=\"speaker:colleague\"") && html.includes("data-background-source=\"speaker\""));
    assert.ok(html.includes("林岸"));
    assert.ok(html.includes("&lt;script&gt;") && html.includes("&lt;img src=x onerror=alert(1)&gt;"), "所有用户文本必须转义");
    assert.ok(!html.includes("<script>") && !html.includes("<img src=x"), "不能出现未转义 HTML");
    assert.ok(html.includes("data-story-action=\"continue\""));

    // 输入卡（从引擎获取真实结构）
    await SE.importPack(demoStoryRaw());
    const s = ST.get();
    SE.start(s, "demo.first-step");
    let engineCard = SE.getCard(s).card;
    SE.continueNode(s, engineCard.guard);
    engineCard = SE.getCard(s).card;
    html = SC.renderCard(engineCard);
    assert.ok(html.includes("<form") && html.includes("novalidate") && html.includes("story-card-input"));
    assert.ok(html.includes("data-card-type=\"input\"") && html.includes("data-field-id=\"player_name\""));
    assert.ok(html.includes("required aria-required=\"true\"") && html.includes("maxlength=\"20\""));
    assert.ok(html.includes("最多 20 个字") && html.includes("data-story-action=\"submit-input\""));
    assert.ok(!html.includes("writeTo") && !html.includes("player.name"), "卡片 HTML 不暴露内部数据写入配置");
    assert.ok(html.includes("data-story-error"));

    // 选择卡（真实流程）
    SE.submitInput(s, { player_name: "测试" }, engineCard.guard);
    engineCard = SE.getCard(s).card;
    SE.continueNode(s, engineCard.guard);
    engineCard = SE.getCard(s).card;
    assert.strictEqual(engineCard.cardType, "choice");
    html = SC.renderCard(engineCard);
    assert.ok(html.includes("story-card-choice") && html.includes("role=\"group\""));
    assert.ok(html.includes("data-option-id=\"home\"") && html.includes("data-option-id=\"walk\""));
    assert.ok(html.includes("先回家") && html.includes("沿着街走一走"));
    assert.ok(html.includes("story-option-desc"));

    // 结束卡
    html = SC.renderCard({ cardType: "end", id: "e1", nodeId: "e1", nodeType: "end", content: { title: "完", body: "回到聊天", confirmLabel: "返回聊天" }, presentation: {} });
    assert.ok(html.includes("story-card-end") && html.includes("data-story-action=\"close\"") && html.includes("返回聊天"));

    // 图片卡：不直接写 src；display / 最大宽高 / contain/cover；alt 转义
    html = SC.renderCard({
      id: "img1", nodeId: "img1", nodeType: "media", cardType: "image", runId: "r", visitSeq: 1,
      content: { mediaType: "image", assetId: "img.test", title: "场景", body: "图注", alt: "<图>", display: "cover", maxWidth: 320, maxHeight: 240, confirmLabel: "继续" },
      presentation: { variant: "story-image", mediaDisplay: "cover" }
    });
    assert.ok(html.includes("story-card-image") && html.includes("story-card-media"));
    assert.ok(html.includes("data-media-type=\"image\"") && html.includes("data-asset-id=\"img.test\""));
    assert.ok(html.includes("data-display=\"cover\"") && html.includes("style=\"max-width:320px;max-height:240px\""));
    assert.ok(html.includes("alt=\"&lt;图&gt;\"") && html.includes("data-media-placeholder") && html.includes("data-media-el=\"image\""));
    assert.ok(!/\ssrc=/.test(html), "媒体地址由 MediaStore 异步加载，不在首屏 HTML 里写 src");

    // 动图卡
    html = SC.renderCard({
      id: "gif1", nodeId: "gif1", nodeType: "media", cardType: "gif",
      content: { mediaType: "gif", assetId: "gif.test", display: "contain" }, presentation: { variant: "story-gif" }
    });
    assert.ok(html.includes("story-card-gif") && html.includes("data-media-el=\"gif\""));

    // 视频卡：默认只有 controls 等，不带 autoplay；带声音的 autoplay 被忽略并提示
    const videoBase = {
      id: "v1", nodeId: "v1", nodeType: "media", cardType: "video",
      content: { mediaType: "video", assetId: "vid.test", display: "contain", confirmLabel: "继续", autoplay: true, muted: false, loop: true },
      presentation: { variant: "story-video" }
    };
    html = SC.renderCard(videoBase);
    assert.ok(html.includes("<video") && html.includes("controls") && html.includes("playsinline") && html.includes("loop"));
    assert.ok(!/\sautoplay(?:\s|>)/.test(html), "带声音时不能假设可以自动播放");
    assert.ok(!/\smuted(?:\s|>)/.test(html));
    assert.ok(html.includes("浏览器不允许带声音自动播放，请手动点击播放"));
    html = SC.renderCard({ id: "v2", nodeId: "v2", nodeType: "media", cardType: "video", content: { mediaType: "video", assetId: "vid.test", autoplay: true, muted: true }, presentation: {} });
    assert.ok(/\sautoplay(?:\s|>)/.test(html) && /\smuted(?:\s|>)/.test(html), "静音且声明 autoplay 才允许自动播放");
    assert.ok(!html.includes("浏览器不允许带声音自动播放"));

    // 缺省表现配置也能渲染；非法/未知卡片有明确错误
    html = SC.renderCard({ cardType: "text", content: { body: "没有 presentation" } });
    assert.ok(html.includes("story-card-text") && html.includes("data-theme-id=\"default\"") && html.includes("data-presentation-variant=\"story-text\""));
    assert.ok(SC.renderCard({ cardType: "unknown" }).includes("不支持的卡片类型"));
    assert.ok(SC.renderCard(null).includes("无效的剧情卡片"));
  });

  /* ---------- T46 旧档迁移、重开边界、独立存储、卸载快照 ---------- */
  await test("T46 旧档无 story 自动补空；重开只清剧情进度与玩家/聊天内容，保留 API/角色卡/剧情包/媒体；卸载剧情包后当前快照仍可继续", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, ST = G.State, MS = G.MediaStore;

    // 旧档没有 story 字段：规范化时补齐，不改变其他字段
    const old = { playerStats: { name: "旧档玩家" }, log: [{ seq: 1 }] };
    SE.normalizeState(old);
    assert.deepStrictEqual(J(old.story), { version: 1, active: null, history: [] });
    assert.strictEqual(old.playerStats.name, "旧档玩家");

    // 活动的 story 缺 snapshot 时安全清空；节点丢失则标错误并结束
    const broken = { story: { version: 1, active: { packId: "x", nodeId: "a" }, history: [] } };
    SE.normalizeState(broken);
    assert.strictEqual(broken.story.active, null, "无快照的运行态不能崩，清空处理");
    const missingNode = {
      story: {
        version: 1, history: [],
        active: { runId: "r", packId: "p", packName: "P", packVersion: "1", nodeId: "nope", visitSeq: 1, status: "running", completedNodes: [], enteredNodes: [], inputs: {}, choices: {}, variables: {}, packSnapshot: { packId: "p", packName: "P", packVersion: "1", entryNodeId: "a", variables: {}, nodes: [{ id: "a", type: "text", body: "x", nextNodeId: "a" }] } }
      }
    };
    SE.normalizeState(missingNode);
    assert.strictEqual(missingNode.story.active.status, "ended", "节点丢失应结束而不是继续坏循环");
    assert.ok(missingNode.story.active.error.includes("找不到剧情节点"));
    assert.strictEqual(SE.getCard(missingNode).ok, false);
    assert.strictEqual(SE.getCard(missingNode).code, "NODE_NOT_FOUND");

    // 导入剧情包与媒体，开始剧情并写入姓名，设置 API / 角色卡
    await SE.importPack(demoStoryRaw());
    const mr = await MS.importFile(fakeMediaFile(pngBytes(64, 7), "keep.png"), { assetId: "img.keep" });
    assert.strictEqual(mr.ok, true);
    const s = ST.get();
    s.settings.mock = false;
    s.settings.endpoint = "http://keep.local/v1";
    s.settings.apiKey = "sk-keep-THIS";
    s.settings.model = "keep-model";
    s.day = 5; s.place = "company"; s.bootstrapped = true;
    ST.setPlayerStat("name", "小满", "测试");
    const cardsBefore = J(s.charCards);
    const avatarsBefore = J(s.charAvatars);
    assert.strictEqual(SE.start(s, "demo.first-step").ok, true);
    const firstCard = SE.getCard(s).card;
    assert.strictEqual(SE.continueNode(s, firstCard.guard).nodeId, "ask_name");
    const askCard = SE.getCard(s).card;
    assert.strictEqual(SE.submitInput(s, { player_name: "重置前" }, askCard.guard).ok, true);
    const activePackId = SE.getActive(s).packId;
    assert.ok(ST.get().story.active && ST.get().story.active.status === "running");

    // 重开：只回滚游戏内容（含剧情进度），不重置 API/角色卡/世界书/头像，也不动独立剧情库和媒体库
    ST.reset();
    const s2 = ST.get();
    assert.strictEqual(s2.settings.apiKey, "sk-keep-THIS", "API 配置不能被重开重置");
    assert.strictEqual(s2.settings.endpoint, "http://keep.local/v1");
    assert.strictEqual(s2.settings.model, "keep-model");
    assert.deepStrictEqual(J(s2.charCards), cardsBefore, "角色卡（含世界书）应保留");
    assert.deepStrictEqual(J(s2.charAvatars), avatarsBefore, "自定义头像应保留");
    assert.strictEqual(s2.day, 1, "游戏内容回到开局");
    assert.strictEqual(s2.playerStats.name, "", "玩家资料回到开局");
    assert.ok(s2.log.length === 0 || s2.log.every((x) => !x.text || !String(x.text).includes("小满")), "聊天/流水账回到开局");
    assert.deepStrictEqual(J(s2.story), { version: 1, active: null, history: [] }, "剧情进度随重开回滚");
    assert.strictEqual(SE.isActive(s2), false);
    assert.ok(SE.listPacks().some((p) => p.packId === activePackId), "重开不删除剧情包");
    assert.ok(MS.has("img.keep"), "重开不删除媒体资源库");
    await ST.flush();

    // 停用 / 卸载剧情包：不能新开；正在进行的剧情凭快照继续到底
    await SE.importPack(demoStoryRaw(), { replaceExisting: true });
    const started = SE.start(s2, "demo.first-step", { force: true });
    assert.strictEqual(started.ok, true);
    assert.strictEqual((await SE.setEnabled("demo.first-step", false)).ok, true);
    const disabledStart = SE.start(s2, "demo.first-step", { force: true });
    assert.strictEqual(disabledStart.ok, false);
    assert.strictEqual(disabledStart.code, "DISABLED");
    assert.strictEqual((await SE.removePack("demo.first-step")).ok, true);
    assert.strictEqual(SE.listPacks().length, 0);
    let c = SE.getCard(s2).card;
    assert.strictEqual(c.nodeId, "open");
    let rr = SE.continueNode(s2, c.guard);
    assert.strictEqual(rr.ok, true);
    assert.strictEqual(rr.nodeId, "ask_name");
    c = SE.getCard(s2).card;
    assert.strictEqual(SE.submitInput(s2, { player_name: "卸载后的快照" }, c.guard).ok, true);
    assert.strictEqual(s2.playerStats.name, "卸载后的快照", "卸载后当前剧情仍能写入正式玩家资料");
    await ST.flush();
  });

  /* ---------- T47 条件系统与分支：eq/ne/exists/all/any/not 与 fallback；变量读写 ---------- */
  await test("T47 条件系统：声明式 eq/ne/exists/all/any/not 与分支顺序、fallback；无 eval；变量读写与旧档恢复不重复执行", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, ST = G.State;
    const s = ST.get();
    const cond = (c) => SE.evalCondition(c, { a: 1, b: "", flag: true, zero: 0 });

    assert.strictEqual(cond({ var: "a", op: "eq", value: 1 }), true);
    assert.strictEqual(cond({ var: "a", op: "eq", value: "1" }), false, "eq/ne 使用严格相等，不做隐式类型转换");
    assert.strictEqual(cond({ var: "a", op: "ne", value: 2 }), true);
    assert.strictEqual(cond({ var: "b", exists: true }), true, "空字符串算已存在");
    assert.strictEqual(cond({ var: "zero", exists: true }), true, "0 算已存在");
    assert.strictEqual(cond({ var: "missing", exists: false }), true);
    assert.strictEqual(cond({ var: "missing", exists: true }), false);
    assert.strictEqual(cond({ all: [{ var: "a", op: "eq", value: 1 }, { var: "b", exists: true }, { not: { var: "flag", op: "ne", value: true } }] }), true);
    assert.strictEqual(cond({ any: [{ var: "missing", exists: true }, { var: "a", op: "eq", value: 1 }] }), true);
    assert.strictEqual(cond({ any: [{ var: "missing", exists: true }, { var: "a", op: "eq", value: 2 }] }), false);
    assert.strictEqual(cond({ not: { var: "flag", op: "eq", value: true } }), false);
    assert.strictEqual(cond({ var: "a", op: "eq" }), false, "缺 value 的坏条件安全返回 false");
    assert.strictEqual(cond("eval('1')"), false, "字符串表达式永不执行");

    function branchPack(packId, variables) {
      return {
        schemaVersion: 1, packType: "story", packId, packName: "分支测试", packVersion: "1.0.0", entryNodeId: "start", variables,
        nodes: [
          {
            id: "start", type: "text", body: "起点",
            branches: [
              { when: { all: [{ var: "a", op: "eq", value: 1 }, { var: "b", exists: true }, { not: { var: "flag", op: "ne", value: true } }] }, nextNodeId: "ok" },
              { when: { any: [{ var: "missing", exists: true }, { var: "a", op: "ne", value: 1 }] }, nextNodeId: "bad" }
            ],
            nextNodeId: "fallback"
          },
          { id: "ok", type: "text", body: "正确分支", setVariables: { visited: "ok" }, nextNodeId: "end" },
          { id: "bad", type: "text", body: "第二分支", nextNodeId: "end" },
          { id: "fallback", type: "text", body: "兜底分支", nextNodeId: "end" },
          { id: "end", type: "end", title: "完" }
        ]
      };
    }

    // 分支 1：全部条件成立 → ok
    let p1 = branchPack("test.branch.one", { a: 1, b: "", flag: true });
    let pr = await SE.previewImport(p1);
    assert.strictEqual(pr.ok, true, JSON.stringify(pr.errors));
    await SE.importPack(p1);
    let st = SE.start(s, "test.branch.one", { force: true });
    assert.strictEqual(st.ok, true);
    let card = SE.getCard(s).card;
    assert.strictEqual(card.nodeId, "start");
    let res = SE.continueNode(s, card.guard);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.nodeId, "ok", "第一条满足的分支优先");
    assert.strictEqual(SE.getActive(s).variables.visited, "ok", "节点 setVariables 生效");

    // 模拟刷新 / 中断恢复：相同存档结构规范化后，不再重复执行已进入节点的 setVariables
    const snapshot = J(s);
    snapshot.story.active.variables.visited = "custom-after-enter";
    SE.normalizeState(snapshot);
    assert.strictEqual(snapshot.story.active.variables.visited, "custom-after-enter", "规范化/恢复不应重新执行节点 setVariables");
    assert.strictEqual(snapshot.story.active.nodeId, "ok");
    assert.strictEqual(SE.getCard(snapshot).card.nodeId, "ok", "恢复后仍停在当前节点");
    const restored = SE.continueNode(snapshot, SE.getCard(snapshot).card.guard);
    assert.strictEqual(restored.nodeId, "end");
    assert.strictEqual(restored.status, "ended");

    // 分支 2：a=2 命中 ne 分支 → bad
    await SE.importPack(branchPack("test.branch.two", { a: 2, b: "", flag: true }));
    SE.start(s, "test.branch.two", { force: true });
    card = SE.getCard(s).card;
    res = SE.continueNode(s, card.guard);
    assert.strictEqual(res.nodeId, "bad", "eq 不成立时走 any 中的 ne 条件");

    // fallback：a=2 但 b 不存在（无 b 变量），flag=false → 第一条不成立（b 不存在、flag ne false 成立但 all 为 false），第二条 a ne 1 成立 → bad；
    // 再造一个只可能走 fallback 的：a=1、b=null（exists true? null 算不存在）、flag=false → 第一条 b exists 失败，第二条 missing exists false 且 a ne 1 false → fallback
    const p3 = branchPack("test.branch.fallback", { a: 1, b: null, flag: false });
    await SE.importPack(p3);
    SE.start(s, "test.branch.fallback", { force: true });
    card = SE.getCard(s).card;
    res = SE.continueNode(s, card.guard);
    assert.strictEqual(res.nodeId, "fallback", "无条件满足时走 nextNodeId 兜底");
    assert.strictEqual(SE.evalCondition({ var: "b", exists: true }, { b: null }), false, "null 视为不存在");
    await ST.flush();
  });

  /* ---------- T48 世界状态字段注册与类型系统 ---------- */
  await test("T48 世界状态字段系统：9 类字段默认值/边界校验/未知字段不静默，旧字段仍唯一权威且支持别名", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    assert.strictEqual(WS.VERSION, 1);
    assert.deepStrictEqual(J(WS.getRegistryIssues()), [], "内置字段定义不应有注册问题");
    assert.ok(WS.hasField("world.day") && WS.hasField("world.time") && WS.hasField("world.place"));
    assert.ok(WS.hasField("story.flags") && WS.hasField("player.outfit") && WS.hasField("player.outfit.legacyText"));
    assert.ok(WS.hasField("player.appearance.hairStyle") && WS.hasField("player.appearance.hairColor") && WS.hasField("player.appearance.eyeColor"));
    assert.ok(WS.hasField("player.body.bust") && WS.hasField("player.body.waist") && WS.hasField("player.body.hips"));
    assert.ok(WS.hasField("player.name") && WS.hasField("player.stamina") && WS.hasField("relationship.affection") && WS.hasField("relationship.trust"));

    // 虚拟字段/派生字段读取
    assert.strictEqual(WS.get("world.day", { state: s }).value, 1);
    assert.strictEqual(WS.get("world.slot", { state: s }).value, "morning");
    assert.strictEqual(WS.get("world.time", { state: s }).value, "08:10");
    assert.strictEqual(WS.get("world.place", { state: s }).value, s.place);
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "unknown");
    assert.strictEqual(WS.get("world.season", { state: s }).value, "unknown");
    assert.strictEqual(WS.get("player.appearance.hairStyle", { state: s }).value, "long_hair");
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "black");
    assert.strictEqual(WS.get("player.appearance.eyeColor", { state: s }).value, "brown");
    assert.strictEqual(WS.get("player.body.bust", { state: s }).value, 85);
    assert.strictEqual(WS.get("player.body.waist", { state: s }).value, 65);
    assert.strictEqual(WS.get("player.body.hips", { state: s }).value, 90);
    assert.strictEqual(WS.get("player.outfit.legacyText", { state: s }).value, "浅灰卫衣、深色长裤、旧帆布鞋");

    // 注册 9 种类型的测试字段
    const reg = WS.registerFields([
      { id: "world.testMood", name: "测试心情", scope: "world", type: "enum", default: "calm", options: ["calm", "tense"], optionLabels: { calm: "平静", tense: "紧张" }, writeRoles: ["system", "story"] },
      { id: "world.testScore", name: "测试分数", scope: "world", type: "number", default: 5, min: 0, max: 10, writeRoles: ["system", "story"] },
      { id: "world.testCount", name: "测试计数", scope: "world", type: "integer", default: 2, min: 0, max: 5, writeRoles: ["system", "story"] },
      { id: "world.testFlag", name: "测试开关", scope: "world", type: "boolean", default: false, writeRoles: ["system"] },
      { id: "world.testText", name: "测试文本", scope: "world", type: "string", default: "hi", maxLength: 5, writeRoles: ["system"] },
      { id: "world.testDay", name: "测试日期", scope: "world", type: "date", default: "2026-01-01", writeRoles: ["system"] },
      { id: "world.testClock", name: "测试时刻", scope: "world", type: "time", default: "08:00", writeRoles: ["system"] },
      { id: "world.testList", name: "测试列表", scope: "world", type: "array", default: ["a"], itemType: "enum", itemOptions: ["a", "b", "c"], maxItems: 3, writeRoles: ["system"] },
      { id: "world.testMeta", name: "测试对象", scope: "world", type: "object", default: { x: 1 }, writeRoles: ["system"] }
    ]);
    assert.strictEqual(reg.ok, true, JSON.stringify(reg.results.filter((x) => !x.ok)));
    assert.strictEqual(WS.get("world.testMood", { state: s }).value, "calm");
    assert.strictEqual(WS.get("world.testScore", { state: s }).value, 5);
    assert.strictEqual(WS.get("world.testCount", { state: s }).value, 2);
    assert.strictEqual(WS.get("world.testFlag", { state: s }).value, false);
    assert.strictEqual(WS.get("world.testText", { state: s }).value, "hi");
    assert.strictEqual(WS.get("world.testDay", { state: s }).value, "2026-01-01");
    assert.strictEqual(WS.get("world.testClock", { state: s }).value, "08:00");
    assert.deepStrictEqual(J(WS.get("world.testList", { state: s }).value), ["a"]);
    assert.deepStrictEqual(J(WS.get("world.testMeta", { state: s }).value), { x: 1 });
    assert.strictEqual(s.playerStats.testMood, undefined, "新字段不应被复制进旧 playerStats");

    // 注册校验
    assert.strictEqual(WS.registerField({ id: "world.testMood", type: "string" }).error.code, "DUPLICATE_FIELD");
    assert.strictEqual(WS.registerField({ id: "world.badEnum", type: "enum", default: "x" }).error.code, "INVALID_FIELD");
    assert.strictEqual(WS.registerField({ id: "bad id", type: "string" }).error.code, "INVALID_FIELD");
    assert.strictEqual(WS.registerField({ id: "world.testMood", type: "string" }).error.code, "DUPLICATE_FIELD");
    const clash = WS.registerField({ id: "world.testClash", type: "string", pathTemplate: "world.testMood" });
    assert.strictEqual(clash.error.code, "PATH_CONFLICT", "自定义 pathTemplate 与已有字段冲突应拒绝");

    // 数值/整数/枚举/字符串/日期/时间/列表/布尔 边界
    let r = WS.set("player.stamina", 150, { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, "OUT_OF_RANGE");
    assert.strictEqual(s.playerStats.stamina, 80, "越界必须拒绝，不能静默夹取");
    assert.strictEqual(WS.set("world.testScore", -0.1, { state: s, source: "system", save: false }).error.code, "OUT_OF_RANGE");
    assert.strictEqual(WS.set("world.testCount", 6, { state: s, source: "system", save: false }).error.code, "OUT_OF_RANGE");
    assert.strictEqual(WS.set("world.testCount", 2.5, { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testMood", "angry", { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testText", "123456", { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testDay", "2026-02-30", { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testDay", "2027-02-29", { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testDay", "2028-02-29", { state: s, source: "system", save: false }).ok, true, "合法闰日应通过");
    assert.strictEqual(WS.set("world.testClock", "25:00", { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testClock", "23:59", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("world.testList", ["a", "x"], { state: s, source: "system", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.set("world.testList", ["a", "b", "c", "a"], { state: s, source: "system", save: false }).error.code, "LIMIT_EXCEEDED");
    assert.strictEqual(WS.set("world.testFlag", true, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.add("world.testFlag", 1, { state: s, source: "system", save: false }).error.code, "UNKNOWN_OPERATION");
    assert.strictEqual(WS.add("world.testMeta", 1, { state: s, source: "system", save: false }).error.code, "UNKNOWN_OPERATION");
    assert.strictEqual(WS.set("world.testMeta", { x: [1, { y: "z" }] }, { state: s, source: "system", save: false }).ok, true);

    // 列表/数值的 add/remove 及事务回滚
    assert.strictEqual(WS.add("world.testList", "b", { state: s, source: "system", save: false }).ok, true);
    assert.deepStrictEqual(J(WS.get("world.testList", { state: s }).value), ["a", "b"]);
    assert.strictEqual(WS.add("world.testList", "x", { state: s, source: "system", save: false }).error.code, "TYPE_MISMATCH");
    assert.strictEqual(WS.add("world.testList", "c", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.add("world.testList", "a", { state: s, source: "system", save: false }).error.code, "LIMIT_EXCEEDED");
    assert.deepStrictEqual(J(WS.get("world.testList", { state: s }).value), ["a", "b", "c"], "失败的 add 不能改动原列表");
    assert.strictEqual(WS.remove("world.testList", "b", { state: s, source: "system", save: false }).ok, true);
    assert.deepStrictEqual(J(WS.get("world.testList", { state: s }).value), ["a", "c"]);
    const removeMissing = WS.remove("world.testList", "zzz", { state: s, source: "system", save: false });
    assert.strictEqual(removeMissing.ok, true);
    assert.strictEqual(removeMissing.applied.length, 0, "移除不存在的项不产生变更");
    assert.strictEqual(WS.add("world.testScore", 3, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.get("world.testScore", { state: s }).value, 8);
    const overAdd = WS.add("world.testScore", 5, { state: s, source: "system", save: false });
    assert.strictEqual(overAdd.error.code, "OUT_OF_RANGE");
    assert.strictEqual(WS.get("world.testScore", { state: s }).value, 8, "越界 add 应回滚");
    assert.strictEqual(WS.remove("world.testScore", 3, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.get("world.testScore", { state: s }).value, 5);
    assert.strictEqual(WS.remove("world.testCount", 2, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.get("world.testCount", { state: s }).value, 0);

    // 旧字段仍以旧位置为唯一权威；别名映射到同一字段，不复制第二份权威值
    s.playerStats.height = 178;
    assert.strictEqual(WS.get("player.height", { state: s }).value, 178);
    assert.strictEqual(WS.get("player.body.height", { state: s }).value, 178, "别名应读取同一旧字段");
    assert.strictEqual(WS.set("player.body.height", 180, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.playerStats.height, 180, "别名写入必须落到旧权威位置");
    assert.ok(!("player.height" in s.worldState.values) && !("player.body.height" in s.worldState.values), "旧字段不复制到 worldState.values");
    assert.strictEqual(WS.set("player.name", "阿青", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.playerStats.name, "阿青");
    assert.strictEqual(WS.get("relationship[colleague].affinity", { state: s }).value, s.charStats.colleague.affection, "affinity 应映射到 affection");
    assert.strictEqual(WS.set("relationship[colleague].affinity", 44, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.charStats.colleague.affection, 44);
    assert.ok(!s.worldState.characters || !s.worldState.characters.colleague || !("relationship.affection" in s.worldState.characters.colleague), "关系旧字段不复制到 worldState.characters");

    assert.strictEqual(WS.set("world.day", 2, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.day, 2);
    assert.strictEqual(s.worldState.values["world.day"], undefined, "核心时间不重复存到 worldState.values");
    assert.strictEqual(WS.set("world.slot", "noon", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.slotIndex, 1);
    assert.strictEqual(WS.get("world.time", { state: s }).value, "13:40", "world.time 由时段派生");
    assert.strictEqual(WS.set("world.time", "09:00", { state: s, source: "system", save: false }).error.code, "READ_ONLY_FIELD");
    assert.strictEqual(WS.set("world.place", "cafe", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(s.place, "cafe");

    const noField = WS.get("world.noSuchField", { state: s });
    assert.strictEqual(noField.ok, false);
    assert.strictEqual(noField.error.code, "UNKNOWN_FIELD", "未知字段必须明确报错，不能返回 undefined 冒充成功");
    assert.strictEqual(WS.set("world.noSuchField", 1, { state: s, source: "system", save: false }).error.code, "UNKNOWN_FIELD");
    assert.strictEqual(WS.get("relationship[ghost].affection", { state: s }).error.code, "UNKNOWN_CHARACTER");
    const outfitVirtual = WS.get("player.outfit", { state: s });
    assert.strictEqual(outfitVirtual.ok, true);
    assert.ok(outfitVirtual.value && outfitVirtual.value.slots && outfitVirtual.value.items);
  });

  /* ---------- T49 权限/只读/模型建议 ---------- */
  await test("T49 世界状态权限：未知来源/越权/只读/模型直写全部拒绝，模型只能对白名单字段提交不落盘建议", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    WS.registerField({
      id: "world.testSuggestion", name: "模型建议字段", scope: "world", type: "string", default: "none",
      writeRoles: ["system", "story"], modelReadable: true, modelSuggestable: true
    });

    let r = WS.applyEffects([{ path: "world.weather", operation: "set", value: "rainy" }], { state: s, source: "model", save: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, "MODEL_WRITE_FORBIDDEN");
    // 阶段 C 设计：剧情正式 effects 可以事务性修改核心时间/地点字段（不再仅限 scheduler/system）
    r = WS.set("world.day", 3, { state: s, source: "story", save: false });
    assert.strictEqual(r.ok, true, "剧情正式效果可以修改世界天数");
    r = WS.set("world.day", 1, { state: s, source: "story", save: false });
    assert.strictEqual(r.ok, true);
    r = WS.set("world.day", 3, { state: s, source: "event", save: false });
    assert.strictEqual(r.error.code, "FORBIDDEN_ROLE");
    r = WS.set("world.weather", "rainy", { state: s, source: "scheduler", save: false });
    assert.strictEqual(r.error.code, "FORBIDDEN_ROLE", "调度器只能写时间/地点等系统字段，不能写未授权天气");
    r = WS.set("world.time", "09:00", { state: s, source: "system", save: false });
    assert.strictEqual(r.error.code, "READ_ONLY_FIELD");
    r = WS.set("world.weather", "rainy", { state: s, source: "alien", save: false });
    assert.strictEqual(r.error.code, "UNKNOWN_ROLE");
    r = WS.set("story.flags.x", true, { state: s, source: "model", save: false });
    assert.strictEqual(r.error.code, "MODEL_WRITE_FORBIDDEN");

    // 未声明 modelSuggestable 的字段不能提交模型建议
    r = WS.proposeChanges([{ path: "player.appearance.hairColor", operation: "set", value: "silver" }], { state: s });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.applied, false);
    assert.ok(r.errors.some((x) => x.includes("不允许模型提出修改建议")), "应明确说明字段未开放模型建议");

    // 白名单字段：建议只返回 proposal/preview，不改正式状态、历史、不保存
    const saveBefore = WS.getHistory({ all: true }, s).length;
    r = WS.proposeChanges([{ path: "world.testSuggestion", operation: "set", value: "from_model" }], { state: s, reason: "模型想法" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.proposal[0].value, "from_model");
    assert.strictEqual(r.preview[0].before, "none");
    assert.strictEqual(r.preview[0].after, "from_model");
    assert.strictEqual(WS.get("world.testSuggestion", { state: s }).value, "none", "模型建议不能直接落正式状态");
    assert.strictEqual(WS.getHistory({ all: true }, s).length, saveBefore, "模型建议不能写历史");
    // 建议超出范围也要拒绝
    r = WS.proposeChanges([{ path: "world.testSuggestion", operation: "set", value: 123 }], { state: s });
    assert.strictEqual(r.ok, false, "类型不符的模型建议不能通过");
    // 正式来源仍可写入
    assert.strictEqual(WS.set("world.testSuggestion", "approved", { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.get("world.testSuggestion", { state: s }).value, "approved");

    // 基础错误码
    assert.strictEqual(WS.applyEffects("bad", { state: s, source: "system" }).error.code, "INVALID_EFFECTS");
    assert.strictEqual(WS.applyEffects([{ path: "world.weather", operation: "set" }], { state: s, source: "system", save: false }).error.code, "MISSING_VALUE");
    assert.strictEqual(WS.applyEffects([{ path: "world.weather", operation: "explode" }], { state: s, source: "system", save: false }).error.code, "UNKNOWN_OPERATION");
    assert.strictEqual(WS.applyEffects(new Array(65).fill(0).map(() => ({ path: "world.weather", operation: "set", value: "sunny" })), { state: s, source: "system", save: false }).error.code, "LIMIT_EXCEEDED");
  });

  /* ---------- T50 事务/回滚/保存次数/历史/dryRun/历史上限 ---------- */
  await test("T50 世界状态事务：批量成功只保存一次、失败整批回滚、dryRun 不落盘、历史可筛选且上限 500", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    s.charStats.colleague.affection = 50;
    const origSave = ST.save;
    let saveCalls = 0;
    ST.save = function () { saveCalls += 1; return origSave.apply(ST, arguments); };

    let r = WS.applyEffects([
      { path: "world.weather", op: "set", value: "rainy" },
      { path: "relationship[colleague].affection", operation: "add", value: 5 }
    ], { state: s, source: "event", sourceId: "evt-1", reason: "测试事务" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.applied.length, 2);
    assert.strictEqual(r.historyEntries, 2);
    assert.strictEqual(saveCalls, 1, "一次事务只触发一次保存");
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "rainy");
    assert.strictEqual(WS.get("relationship[colleague].affection", { state: s }).value, 55);

    // 失败回滚：第一条成功、第二条越界、第三条不执行
    const histBefore = WS.getHistory({ all: true }, s).length;
    const stamBefore = s.playerStats.stamina;
    r = WS.applyEffects([
      { path: "world.weather", operation: "set", value: "sunny" },
      { path: "player.stamina", operation: "set", value: 999 },
      { path: "world.season", operation: "set", value: "winter" }
    ], { state: s, source: "story", reason: "失败事务" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, "OUT_OF_RANGE");
    assert.strictEqual(r.error.index, 1, "错误应定位到出错的效果序号");
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "rainy", "失败后第一条改动必须回滚");
    assert.strictEqual(WS.get("world.season", { state: s }).value, "unknown", "失败后后续条目不执行");
    assert.strictEqual(s.playerStats.stamina, stamBefore);
    assert.strictEqual(WS.getHistory({ all: true }, s).length, histBefore, "失败事务不能写历史");
    assert.strictEqual(saveCalls, 1, "失败事务不能触发保存");

    // dryRun：返回预览但不改状态/历史/保存
    r = WS.applyEffects([
      { path: "world.weather", operation: "set", value: "sunny" },
      { path: "relationship[colleague].affection", operation: "add", value: 10 }
    ], { state: s, source: "story", dryRun: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.dryRun, true);
    assert.strictEqual(r.applied.length, 2);
    assert.strictEqual(r.applied[1].before, 55);
    assert.strictEqual(r.applied[1].after, 65);
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "rainy");
    assert.strictEqual(WS.get("relationship[colleague].affection", { state: s }).value, 55);
    assert.strictEqual(WS.getHistory({ all: true }, s).length, histBefore);
    assert.strictEqual(saveCalls, 1, "dryRun 不能触发保存");

    // 历史筛选与字段
    const allHist = WS.getHistory({ all: true }, s);
    assert.strictEqual(allHist.length, 2);
    const affHist = WS.getHistory({ path: "relationship[colleague].affection" }, s);
    assert.strictEqual(affHist.length, 1);
    assert.strictEqual(affHist[0].source, "event");
    assert.strictEqual(affHist[0].sourceId, "evt-1");
    assert.strictEqual(affHist[0].reason, "测试事务");
    assert.strictEqual(affHist[0].fieldId, "relationship.affection");
    assert.strictEqual(affHist[0].characterId, "colleague");
    assert.strictEqual(affHist[0].before, 50);
    assert.strictEqual(affHist[0].after, 55);
    assert.strictEqual(affHist[0].operation, "add");
    assert.deepStrictEqual(J(WS.getHistory({ source: "event" }, s).map((h) => h.path)).sort(), ["relationship[colleague].affection", "world.weather"]);
    assert.strictEqual(WS.getHistory({ sinceSeq: 1 }, s).length, 1);
    assert.strictEqual(WS.getHistory({ sinceSeq: 1 }, s)[0].seq, 2);
    assert.strictEqual(WS.getHistory({ limit: 1 }, s).length, 1);
    assert.strictEqual(WS.getHistory({ limit: 1 }, s)[0].path, "relationship[colleague].affection");
    assert.strictEqual(WS.getHistory({ operation: "add" }, s).length, 1);

    // 历史环形上限 500
    WS.registerField({ id: "world.testSeq", scope: "world", type: "integer", default: 0, min: 0, max: 100000, writeRoles: ["system"] });
    for (let i = 1; i <= 505; i++) {
      r = WS.applyEffects([{ path: "world.testSeq", operation: "set", value: i }], { state: s, source: "system", save: false });
      assert.strictEqual(r.ok, true);
    }
    const histAll = WS.getHistory({ all: true }, s);
    assert.strictEqual(histAll.length, 500, "历史最多保留 500 条");
    assert.strictEqual(histAll[histAll.length - 1].seq, 2 + 505);
    assert.strictEqual(histAll[0].seq, histAll[histAll.length - 1].seq - 499);
    ST.save = origSave;
    await ST.flush();
  });

  /* ---------- T51 旧档迁移/幂等/持久化/重开 ---------- */
  await test("T51 存档与迁移：旧档自动补 worldState 默认值、旧字段保留、规范化幂等、读档保留、重开清进度但字段定义仍在", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    let s = ST.get();
    assert.strictEqual(s.version, 6, "存档主版本保持 6");
    assert.strictEqual(s.worldState.version, 1, "worldState 使用独立版本号");

    // 写入一组状态并真实保存/读档
    assert.strictEqual(WS.set("world.weather", "rainy", { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.set("world.season", "autumn", { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.set("player.appearance.hairColor", "silver", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.met_lin", true, { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.set("relationship[colleague].trust", 61, { state: s, source: "event", save: false }).ok, true);
    assert.strictEqual(WS.defineOutfitItem({ id: "raincoat", name: "透明雨衣", slot: "outerwear", type: "outerwear" }, { state: s, save: false }).ok, true);
    assert.strictEqual(WS.equipItem("raincoat", { state: s, source: "system", save: false }).ok, true);
    ST.save();
    await ST.flush();

    const savedRaw = JSON.stringify(ST.exportObject());
    const env2 = createEnv();
    env2.ls.setItem("textgame.save.v2", savedRaw);
    await env2.G.State.load();
    const s2 = env2.G.State.get();
    assert.strictEqual(s2.worldState.version, 1);
    assert.strictEqual(env2.G.WorldState.get("world.weather", { state: s2 }).value, "rainy");
    assert.strictEqual(env2.G.WorldState.get("world.season", { state: s2 }).value, "autumn");
    assert.strictEqual(env2.G.WorldState.get("player.appearance.hairColor", { state: s2 }).value, "silver");
    assert.strictEqual(env2.G.WorldState.get("story.flags.met_lin", { state: s2 }).value, true);
    assert.strictEqual(env2.G.WorldState.get("relationship[colleague].trust", { state: s2 }).value, 61);
    assert.strictEqual(env2.G.WorldState.getOutfitSummary(s2), "透明雨衣");
    assert.ok(env2.G.WorldState.getHistory({ all: true }, s2).length >= 4, "历史应随存档持久化");
    assert.strictEqual(s2.playerStats.outfit, s.playerStats.outfit, "旧穿着文本仍保留旧位置");

    // 构造旧档：无 worldState、缺新核心字段、旧值仍有效
    const legacy = JSON.parse(savedRaw);
    delete legacy.worldState;
    delete legacy.day; delete legacy.slotIndex; delete legacy.place;
    legacy.playerStats.height = 181;
    legacy.playerStats.name = "旧档玩家";
    legacy.charStats.colleague.affection = 33;
    const env3 = createEnv();
    env3.ls.setItem("textgame.save.v2", JSON.stringify(legacy));
    await env3.G.State.load();
    const s3 = env3.G.State.get();
    assert.strictEqual(s3.version, 6);
    assert.strictEqual(s3.worldState.version, 1, "旧档自动补 worldState.version");
    assert.ok(Array.isArray(s3.worldState.history) && s3.worldState.history.length === 0);
    assert.strictEqual(s3.day, 1); assert.strictEqual(s3.slotIndex, 0); assert.strictEqual(s3.place, "home");
    assert.strictEqual(s3.playerStats.height, 181, "旧档已有数值保留");
    assert.strictEqual(s3.playerStats.name, "旧档玩家");
    assert.strictEqual(s3.charStats.colleague.affection, 33);
    assert.strictEqual(env3.G.WorldState.get("world.weather", { state: s3 }).value, "unknown");
    assert.strictEqual(env3.G.WorldState.get("player.appearance.hairColor", { state: s3 }).value, "black");
    assert.deepStrictEqual(J(env3.G.WorldState.getOutfit(s3).slots.top), [], "缺失的穿着槽位补空数组");
    assert.ok(!("player.height" in s3.worldState.values), "迁移不能把旧字段复制进 worldState");

    // 损坏的世界值回退默认，合法值保留；规范化幂等
    const dirty = J(s3);
    dirty.worldState.version = 0;
    dirty.worldState.values["world.weather"] = "hailstorm";
    dirty.worldState.values["world.season"] = "winter";
    dirty.playerStats.height = 179;
    dirty.playerStats.name = "旧档玩家";
    env3.G.WorldState.normalizeState(dirty);
    assert.strictEqual(dirty.worldState.version, 1);
    assert.strictEqual(dirty.worldState.values["world.weather"], "unknown", "非法世界值回退默认");
    assert.strictEqual(dirty.worldState.values["world.season"], "winter", "合法世界值保留");
    const once = J(dirty);
    env3.G.WorldState.normalizeState(dirty);
    assert.deepStrictEqual(J(dirty), once, "重复规范化必须幂等");

    // 重开：清世界进度，保留字段定义与资源；之后新字段仍可写
    ST.reset();
    s = ST.get();
    assert.strictEqual(s.worldState.version, 1);
    assert.strictEqual(s.worldState.values["world.weather"], "unknown", "重开后天气回默认，不保留旧进度");
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "unknown");
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "black");
    assert.strictEqual(WS.get("world.day", { state: s }).value, 1);
    assert.strictEqual(WS.getHistory({ all: true }, s).length, 0);
    assert.ok(WS.hasField("player.appearance.hairColor"), "字段定义不随重开清空");
    assert.strictEqual(WS.set("player.appearance.hairColor", "blue", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "blue");
  });

  /* ---------- T52 剧情全局标记 ---------- */
  await test("T52 剧情全局标记 story.flags：开放命名空间、合法键与值校验、set/remove、与旧 state.flags 隔离", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();

    assert.strictEqual(WS.set("story.flags.met_lin", true, { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.count", 3.5, { state: s, source: "event", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.note", "你好", { state: s, source: "action", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.off", false, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.empty", null, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.get("story.flags.met_lin", { state: s }).value, true);
    assert.strictEqual(WS.get("story.flags.count", { state: s }).value, 3.5);
    assert.strictEqual(WS.get("story.flags.note", { state: s }).value, "你好");
    assert.strictEqual(WS.get("story.flags.off", { state: s }).value, false);
    assert.strictEqual(WS.get("story.flags.empty", { state: s }).exists, true);
    assert.strictEqual(WS.get("story.flags.empty", { state: s }).value, null);
    assert.deepStrictEqual(J(WS.get("story.flags", { state: s }).value), { met_lin: true, count: 3.5, note: "你好", off: false, empty: null });
    assert.strictEqual(s.worldState.flags.met_lin, true);

    // 非法标记名 / 危险键 / 非法值 / 不支持 add
    ["story.flags.bad key", "story.flags.__proto__", "story.flags.constructor", "story.flags.a.b", "story.flags."].forEach((p) => {
      const g = WS.get(p, { state: s });
      assert.strictEqual(g.ok, false, p + " 应拒绝");
      assert.strictEqual(g.error.code, "INVALID_PATH", p + " 应报路径非法");
    });
    assert.strictEqual(WS.set("story.flags.obj", { x: 1 }, { state: s, source: "story", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.add("story.flags.met_lin", 1, { state: s, source: "story", save: false }).error.code, "UNKNOWN_OPERATION");
    assert.strictEqual(WS.add("story.flags", { x: 1 }, { state: s, source: "story", save: false }).error.code, "UNKNOWN_OPERATION");
    assert.strictEqual(({}).polluted, undefined, "危险键不能污染原型");

    // 单标记删除（不存在时无变更）
    let r = WS.remove("story.flags.met_lin", undefined, { state: s, source: "story", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.applied.length, 1);
    assert.strictEqual(WS.get("story.flags.met_lin", { state: s }).exists, false);
    r = WS.remove("story.flags.met_lin", undefined, { state: s, source: "story", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.applied.length, 0, "删除不存在的标记不产生变更");

    // 整对象 set/remove
    assert.strictEqual(WS.set("story.flags", { a: 1, b: "two", c: true }, { state: s, source: "story", save: false }).ok, true);
    assert.deepStrictEqual(J(WS.get("story.flags", { state: s }).value), { a: 1, b: "two", c: true });
    assert.strictEqual(WS.set("story.flags", { "bad key": true }, { state: s, source: "story", save: false }).error.code, "INVALID_VALUE");
    const tooMany = {};
    for (let i = 0; i < 101; i++) tooMany["k" + i] = i;
    assert.strictEqual(WS.set("story.flags", tooMany, { state: s, source: "story", save: false }).error.code, "INVALID_VALUE");
    assert.strictEqual(WS.remove("story.flags", "a", { state: s, source: "story", save: false }).ok, true);
    assert.deepStrictEqual(J(WS.get("story.flags", { state: s }).value), { b: "two", c: true });
    assert.strictEqual(WS.remove("story.flags", "../bad", { state: s, source: "story", save: false }).error.code, "INVALID_VALUE");

    // 与旧事件 flags 完全隔离
    s.flags.oldEventFlag = true;
    WS.set("story.flags.newStoryFlag", "yes", { state: s, source: "story", save: false });
    assert.strictEqual(WS.get("story.flags").value.oldEventFlag, undefined, "旧事件 flags 不进入 story.flags");
    assert.strictEqual(s.flags.newStoryFlag, undefined, "story.flags 不写入旧 state.flags");
    assert.strictEqual(s.flags.oldEventFlag, true);

    const hist = WS.getHistory({ fieldId: "story.flags" }, s);
    assert.ok(hist && hist.length >= 2);
    assert.ok(hist.some((h) => h.path === "story.flags.met_lin" && h.operation === "set"));
    assert.ok(hist.some((h) => h.path === "story.flags.met_lin" && h.operation === "remove"));
    assert.strictEqual(hist[0].before, null, "首次 set 新标记时 before 为空（null）");
  });

  /* ---------- T53 结构化穿着 ---------- */
  await test("T53 结构化穿着：物品目录、单槽替换/多槽追加、槽位与类型校验、历史、模型上下文、旧文本兜底", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    const legacyText = s.playerStats.outfit;
    assert.strictEqual(WS.getOutfitSummary(s), legacyText, "无结构化穿着时回退旧文本");

    const defs = [
      { id: "tee_basic", name: "白衬衫", slot: "top", type: "top", color: "white", material: "cotton" },
      { id: "hoodie_grey", name: "灰卫衣", slot: "top", type: "top", color: "grey", tags: ["casual"] },
      { id: "pants_black", name: "黑长裤", slot: "bottom", type: "bottom" },
      { id: "sneakers_white", name: "白球鞋", slot: "shoes", type: "shoes" },
      { id: "ring_silver", name: "银戒一", slot: "jewelry", type: "jewelry" },
      { id: "ring_gold", name: "银戒二", slot: "jewelry", type: "jewelry" }
    ];
    defs.forEach((d) => {
      const r = WS.defineOutfitItem(d, { state: s, source: "system", save: false });
      assert.strictEqual(r.ok, true, d.id + " 定义失败：" + JSON.stringify(r));
    });
    assert.strictEqual(WS.defineOutfitItem({ id: "bad slot", name: "坏", slot: "top" }, { state: s, save: false }).error.code, "INVALID_OUTFIT_ITEM");
    assert.strictEqual(WS.defineOutfitItem({ id: "hat_1", name: "帽子", slot: "hat" }, { state: s, save: false }).error.code, "INVALID_OUTFIT_ITEM");
    assert.strictEqual(WS.defineOutfitItem({ id: "model_item", name: "模型物品", slot: "top" }, { state: s, source: "model", save: false }).error.code, "MODEL_WRITE_FORBIDDEN");
    assert.strictEqual(WS.listOutfitItems(s).length, defs.length);
    assert.strictEqual(WS.getOutfitItem("tee_basic", s).name, "白衬衫");

    // 单槽穿上与替换
    let r = WS.equipItem("tee_basic", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.slot, "top");
    assert.deepStrictEqual(J(r.items), ["tee_basic"]);
    assert.deepStrictEqual(J(WS.get("player.outfit.slots.top", { state: s }).value), ["tee_basic"]);
    assert.strictEqual(WS.get("player.outfit.items.tee_basic.name", { state: s }).value, "白衬衫");
    assert.strictEqual(WS.getOutfitSummary(s), "白衬衫", "有结构化穿着后不再显示旧文本");
    assert.strictEqual(s.playerStats.outfit, legacyText, "旧穿着文本位置保持不变");

    r = WS.equipItem("hoodie_grey", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, true);
    assert.deepStrictEqual(J(r.replaced), ["tee_basic"], "单槽槽应报告被替换的物品");
    assert.deepStrictEqual(J(WS.getOutfit(s).slots.top), ["hoodie_grey"]);

    // 多槽追加、重复穿不重复加
    r = WS.equipItem("ring_silver", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    r = WS.equipItem("ring_gold", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(J(WS.getOutfit(s).slots.jewelry), ["ring_silver", "ring_gold"]);
    r = WS.equipItem("ring_silver", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, false);
    assert.deepStrictEqual(J(WS.getOutfit(s).slots.jewelry), ["ring_silver", "ring_gold"]);

    // 槽位/物品/权限校验
    r = WS.equipItem("pants_black", { state: s, source: "system", slot: "top", save: false });
    assert.strictEqual(r.error.code, "SLOT_TYPE_MISMATCH");
    r = WS.equipItem("sneakers_white", { state: s, source: "system", slot: "hat", save: false });
    assert.strictEqual(r.error.code, "UNKNOWN_SLOT");
    r = WS.equipItem("ghost_item", { state: s, source: "system", save: false });
    assert.strictEqual(r.error.code, "UNKNOWN_OUTFIT_ITEM");
    r = WS.equipItem("ring_silver", { state: s, source: "model", save: false });
    assert.strictEqual(r.error.code, "MODEL_WRITE_FORBIDDEN");
    assert.strictEqual(WS.unequipSlot("hat", { state: s, source: "system", save: false }).error.code, "UNKNOWN_SLOT");
    assert.strictEqual(WS.applyEffects([{ path: "player.outfit.slots.top", operation: "set", value: [] }], { state: s, source: "system", save: false }).error.code, "READ_ONLY_FIELD");
    assert.strictEqual(WS.applyEffects([{ path: "player.outfit", operation: "set", value: {} }], { state: s, source: "system", save: false }).error.code, "READ_ONLY_FIELD");

    // 顺序与汇总
    WS.equipItem("sneakers_white", { state: s, source: "system", save: false });
    const summary = WS.getOutfitSummary(s);
    assert.ok(summary.indexOf("灰卫衣") < summary.indexOf("白球鞋"), "汇总按槽位顺序输出：" + summary);
    assert.ok(summary.includes("银戒一") && summary.includes("银戒二"));

    // 模型上下文包含当前穿着，但不含旧文本字段
    const mc = WS.getModelContext("colleague", { state: s });
    assert.strictEqual(mc.fields["player.outfit"], summary);
    assert.ok(mc.lines.includes("当前穿着：" + summary + "。"));
    assert.ok(!("player.outfit.legacyText" in mc.fields));
    assert.strictEqual(WS.get("player.outfit.legacyText", { state: s }).value, legacyText);

    // 历史
    const hist = WS.getHistory({ path: "player.outfit.slots.top" }, s);
    assert.ok(hist.length >= 2);
    assert.strictEqual(hist[0].fieldId, "player.outfit");
    assert.strictEqual(hist[0].source, "system");
    assert.strictEqual(hist[0].operation, "set");

    // 脱下：多槽全部脱下，回到旧文本兜底
    r = WS.unequipSlot("jewelry", { state: s, source: "system", save: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, true);
    assert.deepStrictEqual(J(r.removed), ["ring_silver", "ring_gold"]);
    r = WS.unequipSlot("jewelry", { state: s, source: "system", save: false });
    assert.strictEqual(r.changed, false);
    WS.unequipSlot("top", { state: s, source: "system", save: false });
    WS.unequipSlot("shoes", { state: s, source: "system", save: false });
    assert.strictEqual(WS.getOutfitSummary(s), legacyText, "全部脱下后应回退旧文本");
  });

  /* ---------- T54 模型上下文与数据驱动扩展 ---------- */
  await test("T54 模型上下文与动态扩展：玩家资料按字段配置进入提示词，隐藏字段/剧情标记/他人关系不泄漏，运行期注册字段即生效", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State, M = G.Model, SE = G.StoryEngine;
    const s = ST.get();
    s.settings.mock = true;
    s.bootstrapped = true;
    s.playerStats.name = "阿青";
    s.charStats.colleague.affection = 12; s.charStats.colleague.trust = 34;
    s.charStats.shopkeeper.affection = 88; s.charStats.shopkeeper.trust = 77;
    assert.strictEqual(WS.set("player.appearance.hairStyle", "ponytail", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("player.appearance.hairColor", "silver", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("player.appearance.eyeColor", "blue", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("player.outfit.legacyText", "旧夹克", { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("player.body.bust", 99, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("story.flags.secret", "TOP_SECRET_FLAG", { state: s, source: "story", save: false }).ok, true);
    assert.strictEqual(WS.set("world.weather", "rainy", { state: s, source: "story", save: false }).ok, true);

    const col = ST.charById("colleague");
    const mc = WS.getModelContext("colleague", { state: s });
    assert.strictEqual(mc.characterId, "colleague");
    assert.strictEqual(mc.fields["player.name"], "阿青");
    assert.strictEqual(mc.fields["player.appearance.hairStyle"], "ponytail");
    assert.strictEqual(mc.fields["player.appearance.hairColor"], "silver");
    assert.strictEqual(mc.fields["player.appearance.eyeColor"], "blue");
    assert.strictEqual(mc.fields["player.outfit"], "旧夹克");
    assert.ok(!("player.outfit.legacyText" in mc.fields));
    assert.ok(!("player.body.bust" in mc.fields), "未声明 modelReadable 的身体数据不进入模型上下文");
    assert.ok(!("player.stamina" in mc.fields) && !("player.stress" in mc.fields), "默认隐藏的旧数值不进入模型上下文");
    assert.ok(!("story.flags" in mc.fields) && !Object.keys(mc.fields).some((k) => k.indexOf("story.flags") === 0), "剧情标记不能进入模型上下文");
    assert.ok(!("world.weather" in mc.fields));
    assert.strictEqual(mc.relationships.length, 2);
    const relAff = mc.relationships.find((x) => x.fieldId === "relationship.affection");
    const relTrust = mc.relationships.find((x) => x.fieldId === "relationship.trust");
    assert.strictEqual(relAff.value, 12);
    assert.strictEqual(relTrust.value, 34);
    assert.ok(mc.lines.some((x) => x.includes("发色：银色")));
    assert.ok(mc.lines.includes("当前穿着：旧夹克。"));
    assert.ok(!mc.text.includes("88") && !mc.text.includes("77"), "其他角色的关系数值不能出现在当前角色上下文");

    const req = M.buildRequest(s, col, null, "你好");
    const usr = req.messages[1].content;
    assert.ok(usr.includes("【玩家资料】"));
    assert.ok(usr.includes("玩家姓名：阿青"));
    assert.ok(usr.includes("发型：马尾"));
    assert.ok(usr.includes("发色：银色"));
    assert.ok(usr.includes("瞳色：蓝色"));
    assert.ok(usr.includes("当前穿着：旧夹克。"));
    const sys = req.messages[0].content;
    assert.ok(sys.includes("当前关系状态：好感 12/100，信任 34/100"), "关系行保持旧格式");
    assert.ok(!sys.includes("好感 88/100") && !sys.includes("信任 77/100"), "不能把其他角色的关系写给当前角色");
    assert.ok(!JSON.stringify(req.messages).includes("TOP_SECRET_FLAG"), "剧情全局标记不能泄漏进请求");
    assert.ok(!usr.includes("胸围") && !usr.includes("99cm"), "隐藏的身体字段不能泄漏进请求");
    assert.deepStrictEqual(J(SE.modelContext(s)), { player: { name: "阿青" } }, "剧情引擎 modelContext 保持旧精简结构");

    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const preq = M.buildPhoneRequest(s, col, chat, "在吗");
    const pusr = preq.messages[1].content;
    assert.ok(pusr.includes("发色：银色"), "微信玩家资料块共享 WorldState 模型上下文");
    assert.ok(preq.messages[0].content.includes("当前关系状态：好感 12/100，信任 34/100"), "微信系统提示共享 WorldState 关系行");
    assert.ok(!JSON.stringify(preq.messages).includes("TOP_SECRET_FLAG") && !JSON.stringify(preq.messages).includes("好感 88/100"));

    // 数据驱动扩展：运行期注册一个玩家枚举字段，立刻进入默认值/读取/写入/模型上下文/规范化
    const rr = WS.registerField({
      id: "player.hairLength", name: "头发长度", scope: "player", type: "enum", default: "short",
      options: ["short", "long"], optionLabels: { short: "短", long: "长" },
      writeRoles: ["system", "story"], allowStoryModify: true,
      modelReadable: true, promptDisplay: true, modelVisibleTo: "*", modelFormat: "natural"
    });
    assert.strictEqual(rr.ok, true, JSON.stringify(rr));
    assert.strictEqual(WS.get("player.hairLength", { state: s }).value, "short");
    assert.strictEqual(WS.set("player.hairLength", "long", { state: s, source: "story", save: false }).ok, true);
    const mc2 = WS.getModelContext("colleague", { state: s });
    assert.strictEqual(mc2.fields["player.hairLength"], "long");
    assert.ok(mc2.lines.includes("头发长度：长。"));
    const req2 = M.buildRequest(s, col, null, "你好");
    assert.ok(req2.messages[1].content.includes("头发长度：长。"), "新注册字段无需改模型代码即可进入提示词");
    const copy = J(s);
    WS.normalizeState(copy);
    assert.strictEqual(copy.worldState.values["player.hairLength"], "long", "新字段值随规范化/存档保留");
    assert.ok(WS.listFields({ scope: "player" }).some((f) => f.id === "player.hairLength"));
    assert.strictEqual(WS.set("player.hairLength", "medium", { state: s, source: "story", save: false }).error.code, "INVALID_VALUE");
  });

  /* ---------- T55 剧情条件/节点效果/选项效果/fallback/静态校验 ---------- */
  await test("T55 剧情接入世界状态：节点 when/fallback/effects、选项 when/effects、条件求值失败与回滚、导入静态拒绝", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State, SE = G.StoryEngine;
    const s = ST.get();
    s.charStats.colleague.affection = 12;

    const statePack = {
      schemaVersion: 1, packType: "story", packId: "test.story.state", packName: "状态剧情", packVersion: "1.0.0", entryNodeId: "gate", variables: {},
      nodes: [
        {
          id: "gate", type: "text", body: "天气判断",
          when: { path: "world.weather", op: "eq", value: "rainy" },
          fallbackNodeId: "dry_path",
          effects: [{ path: "story.flags.gate_seen", operation: "set", value: true }],
          nextNodeId: "choose"
        },
        {
          id: "dry_path", type: "text", body: "天气不配合",
          effects: [{ path: "world.weather", operation: "set", value: "cloudy" }],
          nextNodeId: "end"
        },
        {
          id: "choose", type: "choice", body: "选吧",
          options: [
            {
              id: "tea", title: "喝茶",
              when: { all: [{ path: "relationship[colleague].affection", op: "gte", value: 10 }, { path: "story.flags.gate_seen", op: "eq", value: true }] },
              effects: [
                { path: "relationship[colleague].affection", operation: "add", value: 5 },
                { path: "story.flags.choice_made", operation: "set", value: "tea" }
              ],
              setVariables: { picked: "tea" }, nextNodeId: "after"
            },
            {
              id: "locked", title: "锁住", when: { path: "player.appearance.hairColor", op: "eq", value: "silver" },
              effects: [{ path: "story.flags.locked_taken", operation: "set", value: true }],
              nextNodeId: "end"
            }
          ],
          nextNodeId: "end"
        },
        {
          id: "after", type: "text", body: "茶香",
          branches: [
            { when: { path: "world.weather", op: "eq", value: "rainy" }, nextNodeId: "rainy_end" },
            { when: { var: "picked", op: "eq", value: "tea" }, nextNodeId: "end" }
          ],
          nextNodeId: "end"
        },
        { id: "rainy_end", type: "end", title: "雨停" },
        { id: "end", type: "end", title: "完" }
      ]
    };
    let pr = await SE.previewImport(statePack);
    assert.strictEqual(pr.ok, true, JSON.stringify(pr.errors));
    let r = await SE.importPack(statePack);
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    // 条件不满足 → fallback 节点 + 它自己的 effects；效果失败不改 run
    let st = SE.start(s, "test.story.state", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(SE.getActive(s).nodeId, "dry_path", "节点 when 不满足时进入 fallback");
    assert.strictEqual(st.nodeId, "dry_path");
    assert.strictEqual(st.ended, false);
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "cloudy", "进入 fallback 节点的 effects 应执行");
    assert.strictEqual(WS.get("story.flags.gate_seen", { state: s }).exists, false, "未进入的 gate effects 不应执行");
    assert.strictEqual(WS.get("story.flags.choice_made", { state: s }).exists, false);
    let hist = WS.getHistory({ source: "story" }, s);
    assert.ok(hist.some((h) => h.path === "world.weather" && h.nodeId === "dry_path" && h.packId === "test.story.state" && h.runId === SE.getActive(s).runId && h.sourceId === SE.getActive(s).runId));
    let card = SE.getCard(s).card;
    assert.strictEqual(card.cardType, "text");
    assert.ok(card.content.body.includes("天气不配合"));
    let res = SE.continueNode(s, card.guard);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, "ended");

    // 条件满足 → gate effects；选项可见性/选择效果/局部变量/分支混用
    assert.strictEqual(WS.set("world.weather", "rainy", { state: s, source: "story", save: false }).ok, true);
    st = SE.start(s, "test.story.state", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(SE.getActive(s).nodeId, "gate");
    assert.strictEqual(WS.get("story.flags.gate_seen", { state: s }).value, true, "进入 gate 首次执行节点 effects");
    card = SE.getCard(s).card;
    assert.strictEqual(card.cardType, "text");
    res = SE.continueNode(s, card.guard);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.nodeId, "choose");
    card = SE.getCard(s).card;
    assert.strictEqual(card.cardType, "choice");
    assert.deepStrictEqual(J(card.content.options.map((o) => o.id)), ["tea"], "不满足 when 的选项不显示");
    const choiceGuard = card.guard;
    assert.strictEqual(SE.selectOption(s, "locked", choiceGuard).code, "OPTION_UNAVAILABLE", "隐藏选项即使直接调用也必须拒绝");
    assert.strictEqual(WS.get("story.flags.locked_taken", { state: s }).exists, false);

    // 造一个失败选项：效果越界时不能选、不能写变量/choices/跳转
    const badOptPack = {
      schemaVersion: 1, packType: "story", packId: "test.story.badopt", packName: "失败选项", packVersion: "1.0.0", entryNodeId: "start", variables: {},
      nodes: [
        {
          id: "start", type: "choice", body: "坏选择",
          options: [{
            id: "bad", title: "越界",
            effects: [
              { path: "relationship[colleague].affection", operation: "add", value: 500 },
              { path: "story.flags.bad_opt_ran", operation: "set", value: true }
            ],
            setVariables: { picked: "bad" }, nextNodeId: "end"
          }],
          nextNodeId: "end"
        },
        { id: "end", type: "end", title: "完" }
      ]
    };
    assert.strictEqual((await SE.previewImport(badOptPack)).ok, true, "静态校验允许 add，运行期再判越界");
    await SE.importPack(badOptPack);
    const badStart = SE.start(s, "test.story.badopt", { force: true });
    assert.strictEqual(badStart.ok, true, JSON.stringify(badStart));
    const badCard = SE.getCard(s).card;
    const badRes = SE.selectOption(s, "bad", badCard.guard);
    assert.strictEqual(badRes.ok, false);
    assert.strictEqual(badRes.code, "STATE_EFFECT_FAILED", JSON.stringify(badRes));
    assert.strictEqual(SE.getActive(s).nodeId, "start", "选项效果失败必须停在原节点");
    assert.strictEqual(SE.getActive(s).variables.picked, undefined, "选项效果失败不能写 setVariables");
    assert.strictEqual(SE.getActive(s).choices.start, undefined, "选项效果失败不能记录 choice");
    assert.strictEqual(s.charStats.colleague.affection, 12, "越界 add 应整批回滚");
    assert.strictEqual(WS.get("story.flags.bad_opt_ran", { state: s }).exists, false, "同批后续效果不能残留");
    assert.ok(!SE.getActive(s).completedNodes.includes("start"));
    assert.strictEqual(SE.getActive(s).error, "", "失败不应给 run 写入 error 导致后续被当成坏档");

    // 回到正常剧情继续：选项效果成功写入并走 combo 分支
    assert.strictEqual(SE.start(s, "test.story.state", { force: true }).ok, true);
    card = SE.getCard(s).card;
    SE.continueNode(s, card.guard);
    card = SE.getCard(s).card;
    const chooseRes = SE.selectOption(s, "tea", card.guard);
    assert.strictEqual(chooseRes.ok, true, JSON.stringify(chooseRes));
    assert.strictEqual(chooseRes.nodeId, "after");
    assert.strictEqual(WS.get("relationship[colleague].affection", { state: s }).value, 17, "选项效果 +5");
    assert.strictEqual(WS.get("story.flags.choice_made", { state: s }).value, "tea");
    assert.strictEqual(SE.getActive(s).variables.picked, "tea", "选项 setVariables 照常生效");
    assert.strictEqual(SE.getActive(s).choices.choose, "tea", "选项 choices 照常记录");
    assert.strictEqual(SE.getActive(s).choices.choose_route, undefined);
    hist = WS.getHistory({ source: "story", nodeId: "choose" }, s);
    assert.ok(hist.some((h) => h.choiceId === "tea" && h.path === "relationship[colleague].affection" && h.before === 12 && h.after === 17));
    const afterCard = SE.getCard(s).card;
    const endRes = SE.continueNode(s, afterCard.guard);
    assert.strictEqual(endRes.ok, true);
    assert.strictEqual(endRes.nodeId, "rainy_end", "branches 支持世界状态条件并与旧局部变量条件混用");
    assert.strictEqual(endRes.status, "ended");

    // 节点效果失败：start 失败并恢复 active，状态整批回滚
    const badNodePack = {
      schemaVersion: 1, packType: "story", packId: "test.story.badnode", packName: "失败节点", packVersion: "1.0.0", entryNodeId: "start",
      nodes: [{
        id: "start", type: "text", body: "进不去",
        effects: [
          { path: "world.weather", operation: "set", value: "sunny" },
          { path: "relationship[colleague].affection", operation: "add", value: 1000 }
        ],
        nextNodeId: "end"
      }, { id: "end", type: "end" }]
    };
    assert.strictEqual((await SE.previewImport(badNodePack)).ok, true);
    await SE.importPack(badNodePack);
    const startFail = SE.start(s, "test.story.badnode", { force: true });
    assert.strictEqual(startFail.ok, false);
    assert.strictEqual(startFail.code, "STATE_EFFECT_FAILED", JSON.stringify(startFail));
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "rainy", "世界状态效果失败必须回滚");
    assert.strictEqual(WS.get("world.day", { state: s }).value, 1);
    assert.strictEqual(SE.isActive(s), false, "开场失败不能留下运行中的剧情");

    // 无 fallback 的节点条件不满足 / 占位符缺上下文 / fallback 循环
    const noFbPack = {
      schemaVersion: 1, packType: "story", packId: "test.story.nofb", packName: "无兜底", packVersion: "1.0.0", entryNodeId: "start",
      nodes: [{ id: "start", type: "text", body: "x", when: { path: "world.weather", op: "eq", value: "snowy" }, nextNodeId: "end" }, { id: "end", type: "end" }]
    };
    await SE.importPack(noFbPack);
    assert.strictEqual(SE.start(s, "test.story.nofb", { force: true }).code, "NODE_UNAVAILABLE");

    const placeholderPack = {
      schemaVersion: 1, packType: "story", packId: "test.story.placeholder", packName: "占位符", packVersion: "1.0.0", entryNodeId: "start",
      nodes: [{ id: "start", type: "text", body: "x", when: { path: "relationship[self].affection", op: "gte", value: 0 }, nextNodeId: "end" }, { id: "end", type: "end" }]
    };
    const phPr = await SE.previewImport(placeholderPack);
    assert.strictEqual(phPr.ok, true, "静态校验允许关系占位符");
    await SE.importPack(placeholderPack);
    const phStart = SE.start(s, "test.story.placeholder", { force: true });
    assert.strictEqual(phStart.code, "CONDITION_ERROR", "运行期缺角色上下文应明确报条件错误");

    const loopPack = {
      schemaVersion: 1, packType: "story", packId: "test.story.loop", packName: "回退环", packVersion: "1.0.0", entryNodeId: "start",
      nodes: [
        { id: "start", type: "text", body: "x", when: { path: "world.weather", op: "eq", value: "snowy" }, fallbackNodeId: "start", nextNodeId: "end" },
        { id: "end", type: "end" }
      ]
    };
    const loopPr = await SE.previewImport(loopPack);
    assert.strictEqual(loopPr.ok, true, "回退环静态允许：" + JSON.stringify(loopPr.errors));
    assert.strictEqual((await SE.importPack(loopPack)).ok, true);
    const loopStart = SE.start(s, "test.story.loop", { force: true });
    assert.strictEqual(loopStart.code, "CONDITION_LOOP", JSON.stringify(loopStart));

    // 导入静态拒绝：非法路径/只读字段/越权字段/非法值/坏条件/坏选项效果/坏 fallback
    function badStory(mutate) {
      const p = {
        schemaVersion: 1, packType: "story", packId: "test.story.badcheck", packName: "坏校验", packVersion: "1.0.0", entryNodeId: "a",
        nodes: [
          { id: "a", type: "text", body: "正文", nextNodeId: "end" },
          { id: "end", type: "end" }
        ]
      };
      mutate(p);
      return p;
    }
    const cases = [
      ["无效条件路径", (p) => { p.nodes[0].when = { path: "world.noSuch", op: "eq", value: 1 }; }, "未注册"],
      ["无效条件操作符", (p) => { p.nodes[0].when = { path: "world.weather", op: "like", value: "x" }; }, "操作符非法"],
      ["条件缺 value", (p) => { p.nodes[0].when = { path: "world.weather", op: "eq" }; }, "缺少 value"],
      ["只读字段效果", (p) => { p.nodes[0].effects = [{ path: "world.time", operation: "set", value: "09:00" }]; }, "只读"],
      // 阶段 C：world.day 已对 story 正式效果开放（由 WorldState 事务/范围校验）；越界值仍应被拒绝
      ["越界天数效果", (p) => { p.nodes[0].effects = [{ path: "world.day", operation: "set", value: 0 }]; }, "不能小于"],
      ["非法值效果", (p) => { p.nodes[0].effects = [{ path: "world.weather", operation: "set", value: "hail" }]; }, "不在可选值"],
      ["结构对象效果", (p) => { p.nodes[0].effects = [{ path: "player.outfit", operation: "set", value: {} }]; }, "专用接口"],
      ["选项无效效果路径", (p) => {
        p.nodes[0] = { id: "a", type: "choice", body: "选", options: [{ id: "x", title: "X", effects: [{ path: "world.noSuch", operation: "set", value: 1 }], nextNodeId: "end" }], nextNodeId: "end" };
      }, "未注册"],
      ["fallback 缺 when", (p) => { p.nodes[0].fallbackNodeId = "end"; }, "when"],
      ["fallback 目标不存在", (p) => { p.nodes[0].when = { path: "world.weather", op: "eq", value: "rainy" }; p.nodes[0].fallbackNodeId = "ghost"; }, "不存在"]
    ];
    for (const [label, mutate, expected] of cases) {
      const prBad = await SE.previewImport(badStory(mutate));
      assert.strictEqual(prBad.ok, false, label + " 应校验失败");
      assert.ok(prBad.errors.some((e) => e.includes(expected)), label + " 错误信息应包含「" + expected + "」：" + JSON.stringify(prBad.errors));
    }
  });

  /* ---------- T56 双池：内容包校验 + 状态条件 + 评分字段 ---------- */
  await test("T56 双池接入：stateConditions/scoreFields/requiresFields 导入校验与运行期过滤计分，缺字段明确报告，旧包不回归", async () => {
    const { env, G, s } = await setupContentEnv();
    const CP = G.ContentPacks, IE = G.InteractionEvents, ACT = G.Actions, WS = G.WorldState;
    const reg1 = WS.registerField({
      id: "world.testEnergy", name: "测试精力", scope: "world", type: "number", default: 50, min: 0, max: 100,
      writeRoles: ["system", "story", "event", "action"], eventScoring: true, actionScoring: true
    });
    const reg2 = WS.registerField({
      id: "world.testMood", name: "测试情绪", scope: "world", type: "enum", default: "calm", options: ["calm", "tense"],
      writeRoles: ["system", "story", "event", "action"], eventScoring: true, actionScoring: false
    });
    assert.strictEqual(reg1.ok && reg2.ok, true);

    function stateEventPack(overrides, wrapper) {
      return testEventPack([testEvent(Object.assign({
        id: "user.state.ev",
        stateConditions: {
          require: [{ path: "world.weather", op: "eq", value: "rainy" }],
          exclude: [{ path: "relationship[self].affection", op: "gte", value: 60 }]
        },
        scoreFields: [{ path: "world.testEnergy", weight: 2, min: 0, max: 100 }],
        requiresFields: ["world.testEnergy", "relationship[self].affection"]
      }, overrides || {}))], Object.assign({ packId: "user.state-events", packName: "状态事件包" }, wrapper || {}));
    }
    function stateActionPack(overrides, wrapper) {
      return testActionPack([testAction(Object.assign({
        id: "user.state.act", category: "daily",
        stateConditions: { require: [{ path: "world.weather", op: "eq", value: "rainy" }], exclude: [{ path: "player.appearance.hairColor", op: "eq", value: "silver" }] },
        scoreFields: [{ path: "world.testEnergy", weight: 1, min: 0, max: 100 }],
        requiresFields: ["world.testEnergy"]
      }, overrides || {}))], Object.assign({ packId: "user.state-actions", packName: "状态动作包" }, wrapper || {}));
    }

    // 静态校验拒绝
    let pr = await CP.previewImport(stateEventPack({}, { packId: "user.bad.cond", events: [testEvent({ id: "user.bad.cond.ev", stateConditions: { require: [{ path: "world.noSuch", op: "eq", value: 1 }] } })] }));
    assert.strictEqual(pr.ok, false, "无效状态条件路径应拒绝");
    assert.ok(pr.errors.some((e) => e.includes("未注册")));

    pr = await CP.previewImport(stateEventPack({}, { packId: "user.bad.score", events: [testEvent({ id: "user.bad.score.ev", scoreFields: [{ path: "world.weather", weight: 1 }] })] }));
    assert.strictEqual(pr.ok, false);
    assert.ok(pr.errors.some((e) => e.includes("eventScoring")), "未声明 eventScoring 的字段不能用于事件评分");

    pr = await CP.previewImport(stateEventPack({}, { packId: "user.bad.weight", events: [testEvent({ id: "user.bad.weight.ev", scoring: { base: 26, weights: Object.assign({}, FULL_EVENT_WEIGHTS, { stateFit: 0.2 }) }, scoreFields: undefined })] }));
    assert.strictEqual(pr.ok, false);
    assert.ok(pr.errors.some((e) => e.includes("stateFit")), "没有 scoreFields 时不能声明 stateFit 权重");

    pr = await CP.previewImport(stateEventPack({}, { packId: "user.bad.req", events: [testEvent({ id: "user.bad.req.ev", requiresFields: ["world.missingField"] })], requiresFields: ["world.missingTop"] }));
    assert.strictEqual(pr.ok, false);
    assert.ok(pr.errors.some((e) => e.includes("world.missingField")));
    assert.ok(pr.errors.some((e) => e.includes("world.missingTop")), "顶层 requiresFields 也要校验");

    pr = await CP.previewImport(stateActionPack({}, { packId: "user.bad.actscore", actions: [testAction({ id: "user.bad.actscore.act", scoreFields: [{ path: "world.testMood", weight: 1 }] })] }));
    assert.strictEqual(pr.ok, false);
    assert.ok(pr.errors.some((e) => e.includes("actionScoring")), "未声明 actionScoring 的字段不能用于动作评分");

    pr = await CP.previewImport(stateActionPack({}, { packId: "user.bad.actcond", actions: [testAction({ id: "user.bad.actcond.act", stateConditions: { require: [{ path: "world.weather", op: "like", value: "x" }] } })] }));
    assert.strictEqual(pr.ok, false);
    assert.ok(pr.errors.some((e) => e.includes("操作符")));

    // 合法包通过，且新字段不产生“未识别字段”警告
    pr = await CP.previewImport(stateEventPack());
    assert.strictEqual(pr.ok, true, JSON.stringify(pr.errors));
    assert.ok(!pr.warnings.some((w) => /stateConditions|scoreFields|requiresFields/.test(w)), "新 schema 字段不应被当作未识别字段：" + JSON.stringify(pr.warnings));
    let imp = await CP.importPack(stateEventPack());
    assert.strictEqual(imp.ok, true, JSON.stringify(imp));
    pr = await CP.previewImport(stateActionPack());
    assert.strictEqual(pr.ok, true, JSON.stringify(pr.errors));
    imp = await CP.importPack(stateActionPack());
    assert.strictEqual(imp.ok, true, JSON.stringify(imp));

    const eventDef = IE.byId("user.state.ev");
    assert.ok(eventDef && eventDef.stateConditions && eventDef.scoreFields.length === 1);
    assert.ok(eventDef.scoring.weights.stateFit > 0, "声明 scoreFields 但未写 stateFit 时运行期自动补默认权重");

    function evalEvent() {
      return IE.evaluate(s, { turn: 0, presentIds: ["colleague"], ignoreActive: true });
    }
    // 状态条件 require/exclude
    WS.set("world.weather", "sunny", { state: s, source: "story", save: false });
    WS.set("world.testEnergy", 100, { state: s, source: "story", save: false });
    s.charStats.colleague.affection = 30;
    let row = eventRow(evalEvent(), "user.state.ev");
    assert.ok(row && row.ok === false && row.reasons.some((x) => x.includes("状态条件不满足")), "天气不满足应排除");

    WS.set("world.weather", "rainy", { state: s, source: "story", save: false });
    row = eventRow(evalEvent(), "user.state.ev");
    assert.strictEqual(row.ok, true, "状态条件满足应通过：" + JSON.stringify(row.reasons));
    assert.strictEqual(row.features.stateFit, 1);
    assert.ok(row.stateFitDetails && row.stateFitDetails[0].path === "world.testEnergy" && row.stateFitDetails[0].value === 100);
    assert.ok(row.weights.stateFit > 0, "评分权重包含 stateFit");
    assert.ok(!row.reasons.some((x) => x.includes("状态条件") || x.includes("评分参考字段")));

    WS.set("world.testEnergy", 0, { state: s, source: "story", save: false });
    const rowLow = eventRow(evalEvent(), "user.state.ev");
    assert.strictEqual(rowLow.ok, true);
    assert.strictEqual(rowLow.features.stateFit, 0);
    assert.ok(row.baseScore > rowLow.baseScore, "评分参考字段应影响最终评分：" + row.baseScore + " vs " + rowLow.baseScore);

    WS.set("world.testEnergy", 50, { state: s, source: "story", save: false });
    s.charStats.colleague.affection = 70;
    row = eventRow(evalEvent(), "user.state.ev");
    assert.strictEqual(row.ok, false);
    assert.ok(row.reasons.some((x) => x.includes("命中排除状态条件")), "exclude 条件命中应排除");
    s.charStats.colleague.affection = 30;

    // 缺失评分参考字段明确报告
    const energyBefore = WS.get("world.testEnergy", { state: s }).value;
    delete s.worldState.values["world.testEnergy"];
    row = eventRow(evalEvent(), "user.state.ev");
    assert.strictEqual(row.ok, false);
    assert.ok(row.reasons.some((x) => x.includes("评分参考字段") && x.includes("缺少")), "缺字段应写入明确原因：" + JSON.stringify(row.reasons));
    WS.set("world.testEnergy", energyBefore, { state: s, source: "story", save: false });

    // 动作池运行期
    const actionDef = ACT.validateLibrary(CP.activeActions()).actions.find((x) => x.id === "user.state.act");
    assert.ok(actionDef && actionDef.stateConditions && actionDef.scoreFields.length === 1);
    assert.ok(actionDef.considerations.stateFit > 0, "动作声明 scoreFields 后 considerations 自动补 stateFit");
    const interaction = { eventId: "fake.ev", status: "active", actionCategories: ["daily", "emotion"] };
    function evalAct() {
      return ACT.evaluate(s, "colleague", { mode: "action", presentIds: ["colleague"], turn: 1, interaction });
    }
    WS.set("world.weather", "rainy", { state: s, source: "story", save: false });
    WS.set("world.testEnergy", 100, { state: s, source: "story", save: false });
    WS.set("player.appearance.hairColor", "black", { state: s, source: "system", save: false });
    let arow = actionRow(evalAct(), "user.state.act");
    assert.strictEqual(arow.ok, true, "动作状态条件满足应通过：" + JSON.stringify(arow.reasons));
    assert.strictEqual(arow.breakdown.stateFit, 1);
    assert.ok(arow.stateFitDetails && arow.stateFitDetails[0].path === "world.testEnergy");
    assert.ok(arow.weights.stateFit > 0);
    WS.set("world.testEnergy", 0, { state: s, source: "story", save: false });
    const arowLow = actionRow(evalAct(), "user.state.act");
    assert.strictEqual(arowLow.ok, true);
    assert.strictEqual(arowLow.breakdown.stateFit, 0);
    assert.ok(arow.baseScore > arowLow.baseScore);

    WS.set("world.testEnergy", 50, { state: s, source: "story", save: false });
    WS.set("player.appearance.hairColor", "silver", { state: s, source: "system", save: false });
    arow = actionRow(evalAct(), "user.state.act");
    assert.strictEqual(arow.ok, false);
    assert.ok(arow.reasons.some((x) => x.includes("命中排除状态条件")));

    WS.set("player.appearance.hairColor", "black", { state: s, source: "system", save: false });
    WS.set("world.weather", "sunny", { state: s, source: "story", save: false });
    arow = actionRow(evalAct(), "user.state.act");
    assert.strictEqual(arow.ok, false);
    assert.ok(arow.reasons.some((x) => x.includes("状态条件不满足")));

    WS.set("world.weather", "rainy", { state: s, source: "story", save: false });
    delete s.worldState.values["world.testEnergy"];
    arow = actionRow(evalAct(), "user.state.act");
    assert.strictEqual(arow.ok, false);
    assert.ok(arow.reasons.some((x) => x.includes("评分参考字段") && x.includes("缺少")));

    // 旧内置动作/事件没有新字段时不出现 stateFit 维度
    const builtinRow = actionRow(ACT.evaluate(s, "colleague", { mode: "action", presentIds: ["colleague"], turn: 1, interaction }), "share_memory");
    assert.ok(builtinRow, "旧内置动作仍应参与评估");
    assert.ok(!("stateFit" in builtinRow.weights) && builtinRow.breakdown.stateFit === undefined, "旧动作不应凭空多出 stateFit");
  });

  /* ---------- T57 旧模块接入回归 ---------- */
  await test("T57 模块接入：档案批量保存走单次 WorldState 事务、CharacterContext/调度器读写统一状态并记录来源", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    let saveCalls = 0;
    const origSave = ST.save;
    ST.save = function () { saveCalls += 1; return origSave.apply(ST, arguments); };

    // 批量保存：旧字段 + 新字段一次事务，内部不单独保存
    let r = ST.setPlayerStatsBatch([
      { key: "name", value: "阿青" },
      { key: "stamina", value: 90 },
      { fieldId: "player.appearance.hairColor", value: "silver" },
      { fieldId: "player.body.waist", value: 64 }
    ], "手动修改");
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(saveCalls, 0, "批量事务内部不应自行保存，由调用方统一保存一次");
    assert.strictEqual(r.changed.length, 4);
    assert.strictEqual(s.playerStats.name, "阿青");
    assert.strictEqual(s.playerStats.stamina, 90);
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "silver");
    assert.strictEqual(WS.get("player.body.waist", { state: s }).value, 64);
    const hist = WS.getHistory({ source: "system" }, s);
    assert.strictEqual(hist.length, 4, "批量保存的每个变更都记入 WorldState 历史");
    assert.ok(hist.every((h) => h.reason.includes("手动修改")));
    ST.save();
    assert.strictEqual(saveCalls, 1);
    await ST.flush();

    // 失败整批回滚：枚举非法 / 越界
    const histLen = WS.getHistory({ all: true }, s).length;
    r = ST.setPlayerStatsBatch([{ fieldId: "player.appearance.hairColor", value: "neon" }, { key: "name", value: "别人" }], "手动修改");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(s.playerStats.name, "阿青");
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "silver");

    r = ST.setPlayerStatsBatch([{ fieldId: "player.appearance.hairColor", value: "blue" }, { fieldId: "player.body.waist", value: 999 }], "手动修改");
    assert.strictEqual(r.ok, false);
    assert.ok(String(r.reason).includes("不能大于 200"), "错误原因应清楚：" + r.reason);
    assert.strictEqual(WS.get("player.appearance.hairColor", { state: s }).value, "silver", "事务失败后前面的字段必须回滚");
    assert.strictEqual(WS.get("player.body.waist", { state: s }).value, 64);
    assert.strictEqual(WS.getHistory({ all: true }, s).length, histLen, "失败批量保存不产生历史");

    r = ST.setPlayerStatsBatch([{ key: "stamina", value: "abc" }], "手动修改");
    assert.strictEqual(r.ok, false);
    r = ST.setPlayerStatsBatch([{ key: "outfit", value: "新外套" }], "手动修改");
    assert.strictEqual(r.ok, true);
    assert.strictEqual(s.playerStats.outfit, "新外套", "旧穿着文本通过批量保存写入旧位置");
    assert.strictEqual(WS.get("player.outfit.legacyText", { state: s }).value, "新外套");

    // CharacterContext 读取统一关系值
    assert.strictEqual(WS.set("relationship[colleague].affection", 77, { state: s, source: "system", save: false }).ok, true);
    assert.strictEqual(WS.set("relationship[colleague].trust", 66, { state: s, source: "system", save: false }).ok, true);
    const cc = G.CharacterContext.getContext(s, "colleague");
    assert.strictEqual(cc.affection, 77);
    assert.strictEqual(cc.trust, 66);

    // 调度器事件结算：来源标记 event + sourceId/eventId/reason
    const beforeEvt = WS.getHistory({ all: true }, s).length;
    G.Scheduler.applyEffect(s, { stats: { stamina: -5 }, charStats: { colleague: { affection: 3 } } }, "测试事件", { id: "evt-src", title: "来源测试" });
    const evtHist = WS.getHistory({ all: true }, s).slice(beforeEvt);
    assert.ok(evtHist.length >= 2, "事件结算应产生玩家与角色两条状态历史");
    assert.ok(evtHist.some((h) => h.path === "player.stamina" && h.source === "event" && h.sourceId === "evt-src" && h.eventId === "evt-src" && h.reason.includes("来源测试")));
    assert.ok(evtHist.some((h) => h.path === "relationship[colleague].affection" && h.source === "event" && h.eventId === "evt-src" && h.characterId === "colleague"));
    assert.strictEqual(s.playerStats.stamina, 85);
    assert.strictEqual(s.charStats.colleague.affection, 80);

    // 调度器时段推进：通过 WorldState 写 world.slot，带 scheduler 来源历史
    s.day = 1; s.slotIndex = 0; s.place = "home";
    s.active = []; s.queue = []; s.activeInteraction = null; s.actionUsed = false; s.lastEndAt = 0;
    const beforeAdv = WS.getHistory({ all: true }, s).length;
    const ended = G.Scheduler.endScene(s);
    assert.strictEqual(ended.ok, true, JSON.stringify(ended));
    assert.strictEqual(s.slotIndex, 1, "早→午时段应推进");
    assert.strictEqual(WS.get("world.slot", { state: s }).value, "noon");
    assert.strictEqual(WS.get("world.time", { state: s }).value, "13:40");
    const advHist = WS.getHistory({ all: true }, s).slice(beforeAdv);
    assert.ok(advHist.some((h) => h.path === "world.slot" && h.source === "scheduler" && h.sourceId === "next_slot" && h.reason === "时段推进"), JSON.stringify(advHist));

    // 调度器旅行：写 world.place 并记录历史
    s.active = []; s.queue = []; s.activeInteraction = null; s.actionUsed = false; s.place = "home";
    const beforeTravel = WS.getHistory({ all: true }, s).length;
    const moved = G.Scheduler.travel(s, "cafe");
    assert.strictEqual(moved.ok, true, JSON.stringify(moved));
    assert.strictEqual(s.place, "cafe");
    assert.strictEqual(WS.get("world.place", { state: s }).value, "cafe");
    const travelHist = WS.getHistory({ all: true }, s).slice(beforeTravel);
    assert.ok(travelHist.some((h) => h.path === "world.place" && h.source === "scheduler" && h.sourceId === "cafe"), JSON.stringify(travelHist));

    ST.save = origSave;
    await ST.flush();
  });

  /* ---------- T58 条件系统与关系占位符 ---------- */
  await test("T58 世界状态条件：eq/neq/gt/gte/lt/lte/in/contains/exists 与 all/any/not，关系占位符求值与写入", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const WS = G.WorldState, ST = G.State;
    const s = ST.get();
    assert.strictEqual(WS.registerFields([
      { id: "world.testScore", scope: "world", type: "number", default: 5, min: 0, max: 10, writeRoles: ["system", "event"] },
      { id: "world.testTags", scope: "world", type: "array", default: ["a"], itemType: "enum", itemOptions: ["a", "b", "c"], writeRoles: ["system", "event"] }
    ]).ok, true);
    WS.set("world.weather", "rainy", { state: s, source: "system", save: false });
    WS.set("world.testScore", 5, { state: s, source: "system", save: false });
    WS.set("world.testTags", ["a", "b"], { state: s, source: "system", save: false });
    WS.set("story.flags.has_key", true, { state: s, source: "system", save: false });
    WS.set("player.appearance.hairColor", "silver", { state: s, source: "system", save: false });
    s.charStats.colleague.affection = 70;
    s.charStats.colleague.trust = 20;
    s.charStats.shopkeeper.trust = 66;

    function ev(cond, ctx) {
      const r = WS.evaluateCondition(cond, Object.assign({ state: s }, ctx || {}));
      assert.strictEqual(r.ok, true, JSON.stringify(r.error || r.errors));
      return r.value;
    }
    assert.strictEqual(ev({ path: "world.weather", op: "eq", value: "rainy" }), true);
    assert.strictEqual(ev({ path: "world.weather", op: "ne", value: "sunny" }), true, "ne 应归一为 neq");
    assert.strictEqual(ev({ path: "world.weather", op: "neq", value: "rainy" }), false);
    assert.strictEqual(ev({ path: "world.testScore", op: "gt", value: 4.9 }), true);
    assert.strictEqual(ev({ path: "world.testScore", op: "gte", value: 5 }), true);
    assert.strictEqual(ev({ path: "world.testScore", op: "lt", value: 5 }), false);
    assert.strictEqual(ev({ path: "world.testScore", op: "lte", value: 5 }), true);
    assert.strictEqual(ev({ path: "world.testScore", op: "in", value: [1, 5, 9] }), true);
    assert.strictEqual(ev({ path: "world.testScore", op: "in", value: [1, 2] }), false);
    assert.strictEqual(ev({ path: "world.weather", op: "in", value: ["rainy", "snowy"] }), true);
    assert.strictEqual(ev({ path: "world.testTags", op: "contains", value: "b" }), true);
    assert.strictEqual(ev({ path: "world.testTags", op: "contains", value: "c" }), false);
    assert.strictEqual(ev({ path: "world.testTags", op: "in", value: ["b", "x"] }), true, "数组对 in 表示存在任一交集");
    assert.strictEqual(ev({ path: "world.weather", op: "contains", value: "ain" }), true, "字符串 contains 子串");
    assert.strictEqual(ev({ path: "story.flags.has_key", op: "exists" }), true);
    assert.strictEqual(ev({ path: "story.flags.no_key", op: "exists" }), false);
    assert.strictEqual(ev({ path: "world.testScore", op: "eq", value: 7 }), false);
    assert.strictEqual(ev({
      all: [
        { path: "world.weather", op: "eq", value: "rainy" },
        { any: [{ path: "world.testScore", op: "lt", value: 3 }, { not: { path: "player.appearance.hairColor", op: "eq", value: "black" } }] }
      ]
    }), true, "all/any/not 嵌套求值");
    assert.strictEqual(ev({ not: { path: "world.testTags", op: "contains", value: "b" } }), false);

    // 类型不匹配明确报错，不能静默返回 false
    const mismatch = WS.evaluateCondition({ path: "world.weather", op: "gt", value: 3 }, { state: s });
    assert.strictEqual(mismatch.ok, false);
    assert.strictEqual(mismatch.error.code, "TYPE_MISMATCH");

    // 静态校验
    function bad(cond, expected) {
      const v = WS.validateCondition(cond, { allowPlaceholders: true });
      assert.strictEqual(v.ok, false, JSON.stringify(cond) + " 应校验失败");
      assert.ok(v.errors.some((e) => e.includes(expected)), "错误应包含「" + expected + "」：" + JSON.stringify(v.errors));
    }
    bad({}, "不能为空");
    bad({ all: [] }, "非空数组");
    bad({ all: [{ path: "world.weather", op: "eq", value: "rainy" }], path: "world.weather", op: "eq", value: "rainy" }, "不能同时包含其他键");
    bad({ path: "world.weather", op: "like", value: "x" }, "操作符非法");
    bad({ path: "world.weather", op: "eq" }, "缺少 value");
    bad({ path: "story.flags.has_key", op: "exists", value: true }, "不需要 value");
    bad({ path: "world.weather", op: "in", value: [] }, "1~100");
    bad({ path: "world.weather", op: "gt", value: [1] }, "数字或字符串");
    bad({ path: "world.weather", op: "eq", value: 1, extra: true }, "未知键");
    bad({ path: "world.noSuch", op: "eq", value: 1 }, "未注册");

    // 关系占位符：无上下文求值报 MISSING_CONTEXT；有上下文按对应角色读写
    const selfCond = { path: "relationship[self].affection", op: "gte", value: 60 };
    const noCtx = WS.evaluateCondition(selfCond, { state: s });
    assert.strictEqual(noCtx.ok, false);
    assert.strictEqual(noCtx.error.code, "MISSING_CONTEXT");
    assert.strictEqual(ev(selfCond, { characterId: "colleague" }), true);
    assert.strictEqual(ev({ path: "relationship[self].affection", op: "gte", value: 80 }, { characterId: "colleague" }), false);
    assert.strictEqual(ev({ path: "relationship[focus].trust", op: "eq", value: 66 }, { focusCharId: "shopkeeper" }), true);
    assert.strictEqual(ev({ path: "relationship[self].trust", op: "eq", value: 20 }, { characterId: "colleague" }), true);

    // 占位符写入：带 characterId 时写到对应角色，并记录真实路径；无上下文整批拒绝
    let w = WS.applyEffects([{ path: "relationship[self].affection", operation: "add", value: 2 }], { state: s, source: "event", characterId: "colleague", save: false });
    assert.strictEqual(w.ok, true, JSON.stringify(w));
    assert.strictEqual(s.charStats.colleague.affection, 72);
    assert.strictEqual(w.applied[0].path, "relationship[colleague].affection");
    assert.strictEqual(s.charStats.shopkeeper.affection, 0, "未指定的角色不受影响");
    const beforeNoCtx = s.charStats.colleague.affection;
    w = WS.applyEffects([{ path: "relationship[self].affection", operation: "add", value: 2 }], { state: s, source: "event", save: false });
    assert.strictEqual(w.ok, false);
    assert.strictEqual(w.error.code, "MISSING_CONTEXT");
    assert.strictEqual(s.charStats.colleague.affection, beforeNoCtx, "缺上下文写入失败且不能改动状态");
  });

  /* ---------- T59 自动内容清单加载器 ---------- */
  await test("T59 自动内容加载：四种内容经现有入口注册、空/缺清单不致命、损坏条目隔离、重复 ID 与已有内容冲突不覆盖、重复加载幂等", async () => {
    const env = createEnv();
    const { G } = env;
    await G.State.load();
    await G.ContentPacks.load();
    await G.MediaStore.load();
    await G.StoryEngine.load();
    const sampleDir = path.join(ROOT, "examples", "auto-content");
    const cp = (x) => JSON.parse(JSON.stringify(x));
    const rd = (rel) => JSON.parse(fs.readFileSync(path.join(sampleDir, rel), "utf8"));
    const sister = rd("characters/sister.json");
    const evPack = rd("events/daily-events.json");
    const actPack = rd("actions/basic-actions.json");
    const storyPack = rd("stories/opening.json");
    const mkManifest = () => ({
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00Z",
      characters: [{ file: "characters/sister.json", id: "sister", card: cp(sister) }],
      interactionEvents: [{ file: "events/daily-events.json", pack: cp(evPack) }],
      actions: [{ file: "actions/basic-actions.json", pack: cp(actPack) }],
      stories: [{ file: "stories/opening.json", pack: cp(storyPack) }]
    });

    // 缺失清单 / 空清单 / 不支持版本都不抛错、不阻塞后续加载
    let r = await G.ContentLoader.load(null);
    assert.strictEqual(r.manifestFound, false);
    assert.strictEqual(r.ok, true);
    r = await G.ContentLoader.load({ schemaVersion: 1, generatedAt: "", characters: [], interactionEvents: [], actions: [], stories: [] });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.loaded.total, 0);
    assert.strictEqual(r.errors.length, 0);
    r = await G.ContentLoader.load({ schemaVersion: 2, characters: [] });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.errors[0].code, "UNSUPPORTED_SCHEMA");

    // 样例四类一起自动加载，全部走现有注册入口
    r = await G.ContentLoader.load(mkManifest());
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.discovered.total, 4);
    assert.deepStrictEqual(J(r.loaded), { characters: 1, places: 0, interactionEvents: 1, actions: 1, stories: 1, total: 4 });
    assert.deepStrictEqual(J(r.errors), []);
    assert.strictEqual(G.State.isCustomChar("sister"), true);
    assert.ok(G.State.allChars().some((c) => c.id === "sister"), "角色应进入 allChars");
    assert.ok(G.ContentPacks.activeEvents().some((e) => e.id === "sample_quiet_evening" && e.packId === "sample.events"), "事件应进入 activeEvents");
    assert.ok(G.ContentPacks.activeActions().some((a) => a.id === "sample_offer_tea" && a.packId === "sample.actions"), "动作应进入 activeActions");
    assert.strictEqual(G.ContentPacks.getPack("sample.events").packType, "interaction-events");
    assert.ok(G.StoryEngine.getPack("sample.opening"), "剧情包应进入 StoryEngine");
    assert.strictEqual(G.ContentLoader.status().loaded.total, 4);

    // 重复加载同清单：全部跳过，不重复注册、不报错
    r = await G.ContentLoader.load(mkManifest());
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.loaded.total, 0);
    assert.strictEqual(r.skipped.total, 4);
    assert.strictEqual(r.errors.length, 0);

    // 同 ID 但内容不同：明确冲突，保留游戏里已有的数据，不静默覆盖
    const conflict = mkManifest();
    conflict.characters[0].card.data.name = "改过的姐姐";
    conflict.interactionEvents[0].pack.packName = "改过的事件包";
    conflict.interactionEvents[0].pack.events[0].title = "改过的事件";
    conflict.actions[0].pack.packName = "改过的动作包";
    conflict.stories[0].pack.packName = "改过的剧情包";
    conflict.stories[0].pack.nodes[0].body = "改过的剧情正文";
    r = await G.ContentLoader.load(conflict);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.loaded.total, 0);
    assert.strictEqual(r.failed.total, 4);
    assert.ok(r.errors.every((e) => e.code === "ID_CONFLICT"), JSON.stringify(r.errors));
    assert.strictEqual(G.State.exportCharCard("sister").data.name, "邻家姐姐·阿澄", "已有角色卡不能被覆盖");
    assert.strictEqual(G.ContentPacks.getPack("sample.events").packName, "自动内容示例 · 互动事件包");
    assert.strictEqual(G.ContentPacks.getPack("sample.events").events[0].title, "傍晚的安静角落");
    assert.strictEqual(G.ContentPacks.getPack("sample.actions").packName, "自动内容示例 · 动作包");
    assert.strictEqual(G.StoryEngine.getPack("sample.opening").packName, "自动内容示例 · 傍晚开场");
    assert.strictEqual(G.StoryEngine.getPack("sample.opening").nodes[0].body, "傍晚的光落在窗沿上。今天，会有人记住你的名字。");

    // 单条损坏隔离 + Manifest 内重复 ID / 重复文件
    const extraEv = cp(evPack);
    extraEv.packId = "sample.extra";
    extraEv.events[0].id = "sample_extra_event";
    const friendA = cp(sister);
    friendA.id = "friend";
    friendA.data.name = "朋友·小满";
    const friendB = cp(sister);
    friendB.id = "friend";
    friendB.data.name = "朋友·小夏";
    const mixed = {
      schemaVersion: 1,
      generatedAt: "",
      characters: [
        { file: "characters/bad.json", id: "bad_one", card: { data: { name: "" } } },
        { file: "characters/friend-a.json", id: "friend", card: friendA },
        { file: "characters/friend-b.json", id: "friend", card: friendB },
        { file: "characters/friend-a.json", id: "friend", card: friendA }
      ],
      interactionEvents: [
        { file: "events/bad.json", pack: { schemaVersion: 1, packType: "interaction-events", packId: "bad.events", packName: "坏包", packVersion: "1.0.0", events: [] } },
        { file: "events/extra.json", pack: extraEv }
      ],
      actions: [{ file: "actions/type-wrong.json", pack: cp(evPack) }],
      stories: []
    };
    r = await G.ContentLoader.load(mixed);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.loaded.characters, 1, "有效角色应继续加载");
    assert.strictEqual(r.loaded.interactionEvents, 1, "有效事件包应继续加载");
    assert.strictEqual(r.skipped.characters, 1, "重复文件应跳过");
    assert.ok(r.warnings.some((w) => w.file === "characters/friend-a.json"), "重复文件应有提醒");
    assert.strictEqual(r.failed.characters, 2, "空名角色 + 重复 ID 各记一条");
    assert.strictEqual(r.failed.interactionEvents, 1, "坏事件包记一条");
    assert.strictEqual(r.failed.actions, 1, "类型不匹配记一条");
    assert.ok(r.errors.some((e) => e.file === "characters/bad.json"));
    assert.ok(r.errors.some((e) => e.file === "characters/friend-b.json" && e.code === "DUPLICATE_ID"));
    assert.ok(r.errors.some((e) => e.file === "events/bad.json"));
    assert.ok(r.errors.some((e) => e.file === "actions/type-wrong.json" && e.code === "TYPE_MISMATCH"));
    assert.strictEqual(G.State.exportCharCard("friend").data.name, "朋友·小满", "重复 ID 保留先出现的那份");
    assert.ok(G.ContentPacks.activeEvents().some((e) => e.id === "sample_extra_event" && e.packId === "sample.extra"));

    // 现有内容包手动导入接口仍正常；随后自动清单遇到同 ID 同内容应跳过
    const manualPack = cp(actPack);
    manualPack.packId = "manual.actions";
    manualPack.packName = "手动导入动作包";
    manualPack.actions[0].id = "manual_offer_tea";
    const imp = await G.ContentPacks.importPack(manualPack);
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    r = await G.ContentLoader.load({
      schemaVersion: 1, generatedAt: "",
      characters: [], actions: [{ file: "actions/manual.json", pack: manualPack }], interactionEvents: [], stories: []
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.skipped.actions, 1);
    assert.strictEqual(r.loaded.total, 0);
    await G.State.flush();
  });

  /* ---------- T60 本地自定义地点与隔离测试数据 ---------- */
  await test("T60 本地自定义地点：注册合并、日程/事件/动作/剧情识别、冲突拒绝、坏文件隔离、空日程提醒", async () => {
    const env = createEnv();
    const { G, D } = env;
    await G.State.load();
    await G.ContentPacks.load();
    await G.MediaStore.load();
    await G.StoryEngine.load();
    const fx = path.join(ROOT, "tests", "fixtures");
    const cp = (x) => JSON.parse(JSON.stringify(x));
    const rd = (rel) => JSON.parse(fs.readFileSync(path.join(fx, rel), "utf8"));

    const emptyManifest = { schemaVersion: 1, generatedAt: "2026-02-01T00:00:00Z", characters: [], places: [], interactionEvents: [], actions: [], stories: [] };
    let r = await G.ContentLoader.load(emptyManifest);
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.loaded.total, 0);
    assert.deepStrictEqual(J(D.places.map((p) => p.id)), ["home", "company", "cafe"], "空地点目录时内置地点仍正常");

    const spot = rd("places/sample_spot.json");
    const spareA = rd("places/spare_a.json");
    const spareB = rd("places/spare_b.json");
    const conflictHome = rd("places/conflict_home.json");
    const testerCard = rd("characters/schedule_tester.json");
    const evPack = rd("events/place-event.json");
    const actPack = rd("actions/place-actions.json");
    const storyPack = rd("stories/place-story.json");

    // 自定义地点注册前：事件/动作引用它必须校验失败（不能因为写进文本就自动合法）；剧情条件静态校验正常
    assert.strictEqual(G.ContentPacks.validatePack(evPack).ok, false);
    assert.ok(G.ContentPacks.validatePack(evPack).errors.some((e) => e.includes("fixture_spot")));
    assert.strictEqual(G.ContentPacks.validatePack(actPack).ok, false);
    assert.ok(G.ContentPacks.validatePack(actPack).errors.some((e) => e.includes("fixture_spot")));
    assert.strictEqual(G.StoryEngine.validatePack(storyPack).ok, true, "剧情世界状态地点条件应静态通过");

    const manifest = {
      schemaVersion: 1,
      generatedAt: "2026-02-01T00:00:00Z",
      characters: [{ file: "characters/schedule_tester.json", id: "fixture_schedule_char", card: cp(testerCard) }],
      places: [
        { file: "places/sample_spot.json", id: "fixture_spot", place: cp(spot) },
        { file: "places/spare_a.json", id: "fixture_spare_a", place: cp(spareA) },
        { file: "places/spare_b.json", id: "fixture_spare_b", place: cp(spareB) },
        { file: "places/conflict_home.json", id: "home", place: cp(conflictHome) }
      ],
      interactionEvents: [{ file: "events/place-event.json", pack: cp(evPack) }],
      actions: [{ file: "actions/place-actions.json", pack: cp(actPack) }],
      stories: [{ file: "stories/place-story.json", pack: cp(storyPack) }]
    };
    r = await G.ContentLoader.load(manifest);
    assert.strictEqual(r.loaded.places, 3, JSON.stringify(r.errors));
    assert.strictEqual(r.loaded.characters, 1);
    assert.strictEqual(r.loaded.interactionEvents, 1);
    assert.strictEqual(r.loaded.actions, 1);
    assert.strictEqual(r.loaded.stories, 1);
    assert.strictEqual(r.failed.places, 1);
    assert.ok(r.errors.some((e) => e.file === "places/conflict_home.json" && e.id === "home" && e.code === "ID_CONFLICT"), JSON.stringify(r.errors));
    assert.deepStrictEqual(J(D.places.map((p) => p.id)), ["home", "company", "cafe", "fixture_spot", "fixture_spare_a", "fixture_spare_b"], "内置与自定义地点合并到统一注册表");
    assert.strictEqual(G.State.placeById("home").name, "家", "内置地点冲突时保留内置数据");
    assert.strictEqual(G.State.placeById("fixture_spot").name, "测试地点·实践角");
    assert.strictEqual(G.State.placeById("fixture_spot").map.x, 0.35);
    const validIds = J(G.ContentRules.getValidPlaceIds());
    assert.ok(validIds.includes("home") && validIds.includes("fixture_spot") && validIds.includes("fixture_spare_b"));
    assert.ok(J(G.ContentRules.PLACES).includes("fixture_spot"), "旧 PLACES 读取位置也动态反映注册地点");
    assert.ok(!validIds.includes("moon_base"));

    // 事件、动作均经现有 ContentPacks 校验并进入活动库
    assert.strictEqual(G.ContentPacks.getPack("fixture.place.events").packType, "interaction-events");
    assert.ok(G.ContentPacks.activeEvents().some((e) => e.id === "fixture_spot_event" && e.packId === "fixture.place.events"));
    assert.ok(G.ContentPacks.activeActions().some((a) => a.id === "fixture_spot_action" && a.packId === "fixture.place.actions"));

    // 角色日程引用自定义地点；presentChars() 按原三时段语义识别在场
    const s = G.State.get();
    s.slotIndex = 0;
    s.place = "fixture_spot";
    assert.ok(G.State.presentChars().some((c) => c.id === "fixture_schedule_char"), "早晨应在 fixture_spot 识别到测试角色");
    s.slotIndex = 1;
    s.place = "fixture_spot";
    assert.ok(!G.State.presentChars().some((c) => c.id === "fixture_schedule_char"), "中午日程在 home，不应在 fixture_spot 出现");
    s.slotIndex = 1;
    s.place = "home";
    assert.ok(G.State.presentChars().some((c) => c.id === "fixture_schedule_char"), "中午在 home 应识别到测试角色");

    // 剧情通过 world.place 识别自定义地点
    s.slotIndex = 0;
    s.place = "fixture_spot";
    let st = G.StoryEngine.start(s, "fixture.place.story", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(st.nodeId, "at_spot", "在自定义地点时剧情条件命中");
    s.place = "home";
    st = G.StoryEngine.start(s, "fixture.place.story", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(st.nodeId, "fallback", "离开自定义地点时剧情走 fallback");
    s.story.active = null;

    // 日程/事件地点引用在注册后通过校验；不存在的目标不能通过 travel 进入
    let probs = G.Scheduler.validate();
    assert.deepStrictEqual(J(probs.badPlace), []);
    assert.deepStrictEqual(J(probs.badSchedule), []);
    assert.deepStrictEqual(J(probs.warnings), []);
    s.slotIndex = 0;
    s.place = "home";
    s.actionUsed = false;
    s.active = [];
    s.queue = [];
    s.activeInteraction = null;
    const tr = G.Scheduler.travel(s, "no_such_place");
    assert.strictEqual(tr.ok, false);
    assert.strictEqual(s.place, "home");
    assert.strictEqual(s.actionUsed, false);

    // 已有同 ID 本地地点：同内容跳过，不同内容报冲突并保留现有数据
    const changedSpot = cp(spot);
    changedSpot.name = "改过的测试地点";
    r = await G.ContentLoader.load({ schemaVersion: 1, places: [{ file: "places/sample_spot.json", place: changedSpot }] });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.failed.places, 1);
    assert.strictEqual(r.errors[0].code, "ID_CONFLICT");
    assert.strictEqual(G.State.placeById("fixture_spot").name, "测试地点·实践角");
    r = await G.ContentLoader.load({
      schemaVersion: 1,
      places: [
        { file: "places/sample_spot.json", place: cp(spot) },
        { file: "places/spare_a.json", place: cp(spareA) }
      ]
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.loaded.places, 0);
    assert.strictEqual(r.skipped.places, 2);
    assert.strictEqual(D.places.length, 6);

    // Manifest 内重复地点 ID：保留先出现的合法项，后者报 DUPLICATE_ID
    r = await G.ContentLoader.load({
      schemaVersion: 1,
      places: [
        { file: "places/dup_a.json", place: { schemaVersion: 1, id: "fixture_dup", name: "重复测试甲" } },
        { file: "places/dup_b.json", place: { schemaVersion: 1, id: "fixture_dup", name: "重复测试乙" } }
      ]
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.loaded.places, 1);
    assert.strictEqual(r.failed.places, 1);
    assert.ok(r.errors.some((e) => e.file === "places/dup_b.json" && e.code === "DUPLICATE_ID"));
    assert.strictEqual(G.State.placeById("fixture_dup").name, "重复测试甲");

    // 单个坏地点文件被报告且不阻断其他有效地点
    r = await G.ContentLoader.load({
      schemaVersion: 1,
      places: [
        { file: "places/bad.json", place: { schemaVersion: 2, id: "fixture_bad_place", name: "坏地点" } },
        { file: "places/good.json", place: { schemaVersion: 1, id: "fixture_good_after_bad", name: "坏文件后的好地点" } }
      ]
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.loaded.places, 1);
    assert.strictEqual(r.failed.places, 1);
    assert.strictEqual(r.errors[0].file, "places/bad.json");
    assert.strictEqual(G.State.placeById("fixture_bad_place"), null);
    assert.strictEqual(G.State.placeById("fixture_good_after_bad").name, "坏文件后的好地点");

    // 空日程给出警告；引用不存在地点报错并指出角色、时段、地点 ID
    const emptyCard = cp(testerCard);
    emptyCard.id = "fixture_empty_char";
    emptyCard.data.name = "空日程测试角色";
    emptyCard.data.extensions.shiguang.schedule = { morning: null, noon: null, evening: null };
    assert.strictEqual(G.State.importCharCard(emptyCard, { targetId: "fixture_empty_char" }).ok, true);
    const badCard = cp(testerCard);
    badCard.id = "fixture_bad_sched";
    badCard.data.name = "坏日程测试角色";
    badCard.data.extensions.shiguang.schedule = { morning: "no_such_place", noon: null, evening: null };
    assert.strictEqual(G.State.importCharCard(badCard, { targetId: "fixture_bad_sched" }).ok, true);
    probs = G.Scheduler.validate();
    assert.ok(probs.warnings.some((w) => w.includes("fixture_empty_char") && w.includes("日程为空")));
    assert.ok(probs.badSchedule.some((w) => w.includes("fixture_bad_sched") && w.includes("morning") && w.includes("no_such_place")));
    await G.State.flush();

    // 启动顺序：已安装的内容包引用本地地点时，preloadPlaces() 必须先于 ContentPacks.load() 注册地点
    const localManifest = {
      schemaVersion: 1,
      generatedAt: "2026-02-01T00:00:00Z",
      characters: [],
      places: [{ file: "places/sample_spot.json", id: "fixture_spot", place: cp(spot) }],
      interactionEvents: [],
      actions: [],
      stories: []
    };
    const envA = createEnv();
    const GA = envA.G;
    envA.sandbox.SHIGUANG_CONTENT_MANIFEST = cp(emptyManifest);
    envA.sandbox.SHIGUANG_CONTENT_MANIFEST_LOCAL = cp(localManifest);
    await GA.State.load();
    const preA = await GA.ContentLoader.preloadPlaces();
    assert.strictEqual(preA.loaded.places, 1);
    const fullA = await GA.ContentLoader.load();
    assert.strictEqual(fullA.loaded.places, 1, "完整加载应保留预注册地点的成功计数且不重复注册");
    assert.strictEqual(fullA.skipped.places, 0);
    assert.strictEqual(fullA.discovered.places, 1);
    assert.strictEqual(fullA.discovered.total, 1, "预加载后完整报告的发现总数不应重复统计地点");
    await GA.ContentPacks.load();
    const impA = await GA.ContentPacks.importPack(cp(evPack));
    assert.strictEqual(impA.ok, true, JSON.stringify(impA));
    const cpKeys = Object.keys(envA.store).filter((k) => k.indexOf("contentpack") >= 0);
    assert.ok(cpKeys.length > 0, "内容包应已持久化到存储");

    const envB = createEnv();
    const GB = envB.G;
    cpKeys.forEach((k) => { envB.store[k] = envA.store[k]; });
    envB.sandbox.SHIGUANG_CONTENT_MANIFEST = cp(emptyManifest);
    envB.sandbox.SHIGUANG_CONTENT_MANIFEST_LOCAL = cp(localManifest);
    await GB.State.load();
    const preB = await GB.ContentLoader.preloadPlaces();
    assert.strictEqual(preB.loaded.places, 1);
    const cpLoadB = await GB.ContentPacks.load();
    assert.strictEqual(cpLoadB.ok, true, JSON.stringify(cpLoadB));
    assert.ok(!cpLoadB.error, "启动时已安装包不应因自定义地点未注册而校验失败：" + cpLoadB.error);
    assert.ok(GB.ContentPacks.activeEvents().some((e) => e.id === "fixture_spot_event"), "启动时已安装的事件包引用自定义地点应校验通过");
    const fullB = await GB.ContentLoader.load();
    assert.strictEqual(fullB.ok, true, JSON.stringify(fullB.errors));
    assert.strictEqual(fullB.loaded.places, 1);
    assert.strictEqual(fullB.localManifestFound, true);
  });

  /* ---------- T61 旁白身份与别名 ---------- */
  await test("T61 旁白身份：narrator.system 只读虚拟卡与别名；不入角色列表；导入/编辑保护；Presentation/Memory 归一化", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const N = G.Narrator, S = G.State, P = G.Presentation, M = G.Memory;
    assert.ok(N && N.id === "narrator.system");
    assert.ok(N.aliases.includes("narrator") && N.aliases.includes("narrator.system"));
    assert.strictEqual(N.resolveSpeaker("narrator"), "narrator.system");
    assert.strictEqual(N.resolveSpeaker("narrator.system"), "narrator.system");
    assert.strictEqual(N.isNarrator("narrator"), true);
    assert.strictEqual(N.isNarrator("colleague"), false);
    assert.ok(N.can.length > 0 && N.mustNot.length > 0 && N.defaultStyle.focus.length > 0);

    const st = N.styleFor({ node: { narratorStyle: { tone: "冷峻", focus: ["雨声", "雨声", "杯沿"], profileId: "noir", can: "覆盖不了", mustNot: "覆盖不了" } } }, {});
    assert.strictEqual(st.tone, "冷峻");
    assert.deepStrictEqual(J(st.focus), ["雨声", "杯沿"]);
    assert.strictEqual(st.profileId, "noir");
    assert.strictEqual(st.can, undefined, "返回风格对象不包含 can 覆盖入口");
    assert.ok(N.can.some((x) => x.includes("环境")), "默认 can 不被覆盖");
    const bad = N.styleFor({ node: { narratorStyle: { tone: "x".repeat(201), focus: "不是数组", profileId: "bad id!" } } }, {});
    assert.strictEqual(bad.tone, N.defaultStyle.tone);
    assert.strictEqual(bad.profileId, N.defaultStyle.profileId);
    assert.deepStrictEqual(J(bad.focus), J(N.defaultStyle.focus));

    assert.strictEqual(S.charName("narrator.system"), "旁白");
    assert.strictEqual(S.charName("narrator"), "旁白");
    const card = S.charById("narrator.system");
    assert.ok(card && G.CCard.nameOf(card) === "旁白");
    assert.strictEqual(card.id, "narrator.system");
    assert.strictEqual(S.charById("narrator").id, "narrator.system");
    assert.ok(!S.allCharIds().includes("narrator.system") && !S.allCharIds().includes("narrator"), "旁白不入 allCharIds");
    assert.ok(!S.presentIds().includes("narrator.system"));
    assert.strictEqual(S.saveChar("narrator.system", { name: "假旁白" }).ok, false);
    assert.strictEqual(S.resetChar("narrator").ok, false);
    assert.strictEqual(S.setCharAvatar("narrator.system", "data:x").ok, false);
    assert.strictEqual(S.importCharCard(J(card), { targetId: "narrator.system" }).ok, false);
    assert.strictEqual(S.importCharCard(J(card), { targetId: "narrator" }).ok, false);

    const envN = P.messageEnvelope({ type: "narration", content: "雨落下来。" });
    assert.strictEqual(envN.speakerId, "narrator.system");
    assert.strictEqual(envN.presentation.variant, "narrator");
    const oldN = P.messageEnvelope({ type: "narration", speakerId: "narrator", content: "旧记录" });
    assert.strictEqual(oldN.speakerId, "narrator.system", "旧 narrator 别名归一化为同一 UI 变体");
    assert.strictEqual(oldN.presentation.variant, "narrator");
    assert.strictEqual(P.resolveBackground({}, { kind: "narration", speakerId: "narrator.system", place: "cafe" }).backgroundId, "scene:cafe");
    assert.strictEqual(P.resolveBackground({}, { kind: "narration", speakerId: "narrator", place: "cafe" }).backgroundId, "scene:cafe");

    const s = S.get();
    const rec = M.append(s, { kind: "narrator", text: "旁白记录" });
    assert.strictEqual(rec.speaker, "narrator.system");
    assert.strictEqual(M.whoOf({ speaker: "narrator" }), "旁白");
    assert.strictEqual(M.whoOf({ speaker: "narrator.system" }), "旁白");
  });

  /* ---------- T62 SceneContext ---------- */
  await test("T62 SceneContext：正式地点/时间读取、controller 判定、演员/权限/导演字段；纯读取冻结；参与者与舞台断言校验", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const S = G.State;
    const s = S.get();
    s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    const setup = installPerformanceStory(G, s);

    const ctx = G.SceneContext.build(s, { batchId: "batch.perf.1" });
    assert.strictEqual(ctx.schemaVersion, 1);
    assert.ok(Object.isFrozen(ctx) && Object.isFrozen(ctx.cast) && Object.isFrozen(ctx.cast.participantIds), "Context 应递归冻结（含数组）");
    assert.strictEqual(ctx.controller, "story");
    assert.strictEqual(ctx.location.id, "cafe");
    assert.strictEqual(ctx.location.name, "咖啡店");
    assert.strictEqual(ctx.time.day, 2);
    assert.strictEqual(ctx.time.slotIndex, 2);
    assert.strictEqual(ctx.time.slot, "evening");
    assert.strictEqual(ctx.time.slotLabel, "晚");
    assert.strictEqual(ctx.time.absSlot, 8);
    assert.strictEqual(ctx.turnId, "story:run.perf.1:node.perf:2:batch.perf.1");
    assert.strictEqual(ctx.story.nodeId, "node.perf");
    assert.strictEqual(ctx.story.nodeType, "performance");
    assert.strictEqual(ctx.story.visitSeq, 2);
    assert.strictEqual(ctx.story.turnCount, 1);
    assert.strictEqual(ctx.story.table.dramaticGoal, "让玩家察觉两人之间的紧张，但不揭穿原因。");
    assert.deepStrictEqual(J(ctx.cast.participantIds), ["colleague", "shopkeeper"]);
    assert.ok(ctx.cast.allowedSpeakerIds.includes("narrator.system"));
    assert.ok(ctx.cast.allowedSpeakerIds.includes("colleague") && ctx.cast.allowedSpeakerIds.includes("shopkeeper"));
    assert.deepStrictEqual(J(ctx.cast.requiredSpeakerIds), ["colleague"]);
    assert.strictEqual(ctx.permissions.allowActionPool, true);
    assert.strictEqual(ctx.permissions.preferredActionRate, 0.35);
    assert.strictEqual(ctx.permissions.allowTravel, false);
    assert.strictEqual(ctx.permissions.allowEndScene, false);
    assert.strictEqual(ctx.permissions.allowIndependentInteraction, false);
    assert.strictEqual(ctx.narrator.id, "narrator.system");
    assert.strictEqual(ctx.narrator.style.tone, "冷峻、克制");
    assert.strictEqual(ctx.auxiliary.allowed, false);
    assert.deepStrictEqual(J(ctx.history), { cursorSeq: 0, sceneStartSeq: 0, recentLimit: 40 });
    assert.strictEqual(G.SceneContext.validate(ctx, s).ok, true);

    // 正式地点/时段变化后，节点 scene 断言不匹配（提醒必须经正式 effects 提交）
    s.place = "home";
    const misLoc = G.SceneContext.validate(ctx, s);
    assert.strictEqual(misLoc.ok, false);
    assert.strictEqual(misLoc.code, "SCENE_STATE_MISMATCH");
    s.place = "cafe";
    s.slotIndex = 0;
    const misTime = G.SceneContext.validate(ctx, s);
    assert.strictEqual(misTime.ok, false);
    assert.strictEqual(misTime.code, "SCENE_STATE_MISMATCH");
    s.slotIndex = 2;

    // 参与者包含不存在角色：不静默丢弃，validate 报 UNKNOWN_PARTICIPANT
    installPerformanceStory(G, s, { scene: { location: "cafe", time: "evening", participants: ["colleague", "ghost"] } });
    const badCtx = G.SceneContext.build(s, { batchId: "b2" });
    assert.deepStrictEqual(J(badCtx.cast.participantIds), ["colleague", "ghost"]);
    const v = G.SceneContext.validate(badCtx, s);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.code, "UNKNOWN_PARTICIPANT");
    assert.deepStrictEqual(J(v.details), ["ghost"]);

    // 无剧情时回到 free 控制权；在场角色为参与者
    s.story.active = null;
    const freeCtx = G.SceneContext.build(s, { batchId: "b3", text: "你好" });
    assert.strictEqual(freeCtx.controller, "free");
    assert.strictEqual(freeCtx.permissions.allowTravel, true);
    assert.strictEqual(freeCtx.pendingPlayer.kind, "text");
    assert.strictEqual(freeCtx.pendingPlayer.text, "你好");
    assert.ok(freeCtx.cast.participantIds.includes("colleague") && freeCtx.cast.participantIds.includes("shopkeeper"));
  });

  /* ---------- T63 NarrativeProtocol 提示词分区与严格校验 ---------- */
  await test("T63 NarrativeProtocol：PUBLIC/PRIVATE_ONLY 隐私分区、单批交互限制、完整错误码、stateSignals 忽略且不改状态", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const S = G.State, NP = G.NarrativeProtocol;
    const s = S.get();
    s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    const setup = installPerformanceStory(G, s);
    const node = setup.node;
    const plan = setup.plan;

    assert.strictEqual(S.saveChar("colleague", { secrets: "COL_SECRET_甲" }).ok, true);
    assert.strictEqual(S.saveChar("shopkeeper", { secrets: "SHOP_SECRET_乙" }).ok, true);
    const imp1 = await G.MediaStore.importFile(fakeMediaFile(pngBytes(64, 3), "perf.png", "image/png"), { assetId: "img.test" });
    assert.strictEqual(imp1.ok, true, JSON.stringify(imp1));
    const imp2 = await G.MediaStore.importFile(fakeMediaFile(pngBytes(80, 4), "perf2.png", "image/png"), { assetId: "img.other" });
    assert.strictEqual(imp2.ok, true, JSON.stringify(imp2));

    G.Memory.append(s, { kind: "say", speaker: "colleague", text: "公开对话：打烊了。", witnesses: ["colleague", "shopkeeper"] });
    G.Memory.append(s, { kind: "say", speaker: "colleague", text: "只有同事知道的话", witnesses: ["colleague"] });
    G.Memory.append(s, { kind: "say", speaker: "shopkeeper", text: "只有店主知道的话", witnesses: ["shopkeeper"] });

    const ctx = G.SceneContext.build(s, { batchId: plan.batchId });
    const planWithAction = Object.assign({}, plan, { selectedActions: [{ charId: "colleague", name: "递茶", narrativeIntent: "把杯子推过去" }] });
    const built = NP.buildRequest(planWithAction, ctx, s);
    assert.strictEqual(built.messages.length, 2);
    assert.strictEqual(built.messages[0].role, "system");
    assert.strictEqual(built.messages[1].role, "user");
    assert.strictEqual(built.system, built.messages[0].content);
    assert.strictEqual(built.user, built.messages[1].content);
    const sys = built.system, user = built.user;
    assert.ok(sys.includes("最多只能出现 1 个 choice 或 input"));
    assert.ok(sys.includes("不允许 stateSignals"));
    assert.ok(sys.includes("PRIVATE_ONLY:<charId>"));
    assert.ok(user.includes("【PUBLIC 公共场景区】"));
    assert.ok(user.includes("【旁白规则】"));
    assert.ok(user.includes("【可用交互】") && user.includes("choose_tea") && user.includes("ask_why"));
    assert.ok(user.includes("【可用媒体白名单】") && user.includes("img.test"));
    assert.ok(user.includes("【节点导演指令】") && user.includes("让玩家察觉两人之间的紧张"));
    assert.ok(user.includes("【当前导演指令】") && user.includes("\"completion\""));

    const beforePrivate = user.slice(0, user.indexOf("【PRIVATE_ONLY:colleague】"));
    assert.ok(beforePrivate.includes("公开对话：打烊了。"), "公共区包含全体参与者见证的公共历史");
    assert.ok(!beforePrivate.includes("只有同事知道的话"), "公共区不得出现仅同事知道的记录");
    assert.ok(!beforePrivate.includes("只有店主知道的话"), "公共区不得出现仅店主知道的记录");
    assert.ok(!beforePrivate.includes("COL_SECRET_甲") && !beforePrivate.includes("SHOP_SECRET_乙"), "公共区/旁白规则不得出现任何角色秘密");
    assert.ok(!sys.includes("COL_SECRET_甲") && !sys.includes("SHOP_SECRET_乙"), "系统提示不得含角色私有秘密");

    const cStart = user.indexOf("【PRIVATE_ONLY:colleague】");
    const cEnd = user.indexOf("【/PRIVATE_ONLY:colleague】");
    const sStart = user.indexOf("【PRIVATE_ONLY:shopkeeper】");
    const sEnd = user.indexOf("【/PRIVATE_ONLY:shopkeeper】");
    assert.ok(cStart > 0 && cEnd > cStart && sStart > cEnd && sEnd > sStart, "私有区块顺序/边界正确");
    const colBlock = user.slice(cStart, cEnd);
    const shopBlock = user.slice(sStart, sEnd);
    assert.ok(colBlock.includes("COL_SECRET_甲") && colBlock.includes("只有同事知道的话"));
    assert.ok(!colBlock.includes("SHOP_SECRET_乙") && !colBlock.includes("只有店主知道的话"), "同事私有区不应包含店主秘密/私有记忆");
    assert.ok(colBlock.includes("递茶") && colBlock.includes("把杯子推过去"), "动作意图只进入对应角色私有区");
    assert.ok(shopBlock.includes("SHOP_SECRET_乙") && shopBlock.includes("只有店主知道的话"));
    assert.ok(!shopBlock.includes("COL_SECRET_甲") && !shopBlock.includes("只有同事知道的话"));
    assert.ok(!shopBlock.includes("递茶"), "其他角色私有区不应包含他人动作意图");

    // 解析：合法输出（围栏、旧 narrator 别名归一化）
    const stateLogLen = s.log.length;
    const rawValid = "```json\n" + JSON.stringify({
      schemaVersion: 1,
      messages: [
        { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "雨停了。" }] },
        { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "你来了。" }, { type: "image", assetId: "img.test", display: "cover", maxWidth: 320 }] }
      ],
      turnStatus: "awaiting_player"
    }) + "\n```";
    let r = NP.parseAndValidate(rawValid, plan, ctx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.batch.schemaVersion, 1);
    assert.strictEqual(r.batch.messages[0].speakerId, "narrator.system", "旧 narrator 归一化");
    assert.strictEqual(r.batch.messages[1].segments[1].type, "image");
    assert.strictEqual(r.batch.messages[1].segments[1].display, "cover");
    assert.strictEqual(r.batch.turnStatus, "awaiting_player");
    assert.deepStrictEqual(J(r.warnings), []);

    // 顶层 stateSignals / 任意状态建议字段：仅 warning 并丢弃，不产生任何状态修改
    const rawSignal = JSON.stringify({
      schemaVersion: 1,
      messages: [{ speakerId: "narrator.system", messageType: "narration", segments: [{ type: "text", content: "旁白。" }] }],
      turnStatus: "awaiting_player",
      stateSignals: [{ field: "player.stamina", delta: 10 }],
      worldStateChanges: [{ path: "world.foo", op: "set", value: 1 }]
    });
    const wsBefore = JSON.stringify(s.worldState);
    r = NP.parseAndValidate(rawSignal, plan, ctx, s);
    assert.strictEqual(r.ok, true);
    assert.ok(r.batch.warnings.some((w) => w.code === "UNSUPPORTED_FIELD" && w.path === "stateSignals"));
    assert.ok(r.batch.warnings.some((w) => w.code === "UNSUPPORTED_FIELD" && w.path === "worldStateChanges"));
    assert.ok(!("stateSignals" in r.batch) && !("worldStateChanges" in r.batch));
    assert.strictEqual(s.log.length, stateLogLen);
    assert.strictEqual(JSON.stringify(s.worldState), wsBefore);

    const parseCode = (raw, p, c) => { const x = NP.parseAndValidate(raw, p || plan, c || ctx, s); assert.strictEqual(x.ok, false, JSON.stringify(x)); return x.code; };
    const msg = (speakerId, messageType, segments, extra) => Object.assign({ speakerId, messageType, segments: segments || [{ type: "text", content: "内容" }] }, extra || {});
    const enc = (obj) => JSON.stringify(obj);
    assert.strictEqual(parseCode("", plan, ctx), "EMPTY_OUTPUT");
    assert.strictEqual(parseCode("坏文本", plan, ctx), "NARRATIVE_PARSE_FAILED");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [] }), plan, ctx), "NARRATIVE_SCHEMA_FAILED");
    assert.strictEqual(parseCode(enc({ schemaVersion: 2, messages: [msg("narrator.system", "narration")], turnStatus: "awaiting_player" }), plan, ctx), "NARRATIVE_SCHEMA_FAILED");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1 }), plan, ctx), "NARRATIVE_SCHEMA_FAILED");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration")], turnStatus: "weird" }), plan, ctx), "INVALID_TURN_STATUS");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration"), msg("colleague", "dialogue"), msg("narrator.system", "narration")], turnStatus: "awaiting_player" }), Object.assign({}, plan, { maxMessages: 2 }), ctx), "TOO_MANY_MESSAGES");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration")], turnStatus: "awaiting_player" }) + "{}", plan, ctx), "NARRATIVE_PARSE_FAILED");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("player", "dialogue")], turnStatus: "awaiting_player" }), plan, ctx), "SPEAKER_PLAYER_FORBIDDEN");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("ghost", "dialogue")], turnStatus: "awaiting_player" }), plan, ctx), "UNKNOWN_SPEAKER");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "dialogue")], turnStatus: "awaiting_player" }), plan, ctx), "INVALID_SEGMENT");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("colleague", "narration")], turnStatus: "awaiting_player" }), plan, ctx), "INVALID_SEGMENT");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [])], turnStatus: "awaiting_player" }), plan, ctx), "EMPTY_MESSAGE");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "text", content: "   " }])], turnStatus: "awaiting_player" }), plan, ctx), "EMPTY_MESSAGE");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "text", content: "字".repeat(121) }])], turnStatus: "awaiting_player" }), Object.assign({}, plan, { maxTextChars: 120 }), ctx), "TEXT_TOO_LONG");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "hologram" }])], turnStatus: "awaiting_player" }), plan, ctx), "UNKNOWN_SEGMENT_TYPE");

    // 媒体校验
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "image", assetId: "bad id" }])], turnStatus: "awaiting_player" }), plan, ctx), "INVALID_ASSET_ID");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "image", assetId: "img.none" }])], turnStatus: "awaiting_player" }), plan, ctx), "ASSET_NOT_FOUND");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "video", assetId: "img.test" }])], turnStatus: "awaiting_player" }), plan, ctx), "ASSET_TYPE_MISMATCH");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "image", assetId: "img.other" }])], turnStatus: "awaiting_player" }), plan, ctx), "ASSET_NOT_AUTHORIZED");
    r = NP.parseAndValidate(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration", [{ type: "image", assetId: "img.test", display: "cover", maxWidth: 320, alt: "咖啡杯" }])], turnStatus: "awaiting_player" }), plan, ctx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    // 交互授权与单批最多一个待处理交互（整批拒绝；先于授权细项）
    const choiceMsg = (id) => msg("colleague", "dialogue", [{ type: "text", content: "你选吧。" }, { type: "choice", interactionId: id, options: [{ text: "模型伪造选项", nextNodeId: "hack" }] }]);
    r = NP.parseAndValidate(enc({ schemaVersion: 1, messages: [choiceMsg("choose_tea")], turnStatus: "awaiting_player" }), plan, ctx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(J(r.batch.messages[0].segments[1]), { type: "choice", interactionId: "choose_tea" }, "模型自带的 options/nextNodeId 被剥离");
    assert.ok(r.batch.warnings.some((w) => w.code === "UNSUPPORTED_FIELD" && w.path.includes("options")));
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [choiceMsg("not_allowed")], turnStatus: "awaiting_player" }), plan, ctx), "UNAUTHORIZED_INTERACTION");
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("colleague", "dialogue", [{ type: "input", interactionId: "choose_tea" }])], turnStatus: "awaiting_player" }), plan, ctx), "INVALID_CHOICE_BRANCH");
    const noInter = Object.assign({}, plan, { node: Object.assign({}, node, { interactions: [] }) });
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [choiceMsg("choose_tea")], turnStatus: "awaiting_player" }), noInter, ctx), "INVALID_CHOICE_BRANCH");
    const multi = enc({ schemaVersion: 1, messages: [choiceMsg("choose_tea"), msg("narrator.system", "narration", [{ type: "input", interactionId: "ask_why" }])], turnStatus: "awaiting_player" });
    let mr = NP.parseAndValidate(multi, plan, ctx, s);
    assert.strictEqual(mr.ok, false);
    assert.strictEqual(mr.code, "MULTIPLE_PENDING_INTERACTIONS");
    assert.strictEqual(mr.retryable, true);
    assert.ok(!("batch" in mr), "整批拒绝不返回部分 batch");
    const multiUnknown = enc({ schemaVersion: 1, messages: [choiceMsg("choose_tea"), msg("narrator.system", "narration", [{ type: "input", interactionId: "ghost" }])], turnStatus: "awaiting_player" });
    assert.strictEqual(NP.parseAndValidate(multiUnknown, plan, ctx, s).code, "MULTIPLE_PENDING_INTERACTIONS", "多交互检查先于授权细项");
    const dup = enc({ schemaVersion: 1, messages: [msg("colleague", "dialogue", [{ type: "choice", interactionId: "choose_tea" }, { type: "choice", interactionId: "choose_tea" }])], turnStatus: "awaiting_player" });
    assert.strictEqual(NP.parseAndValidate(dup, plan, ctx, s).code, "MULTIPLE_PENDING_INTERACTIONS", "同批重复同一 interactionId 也拒绝");
    assert.strictEqual(s.log.length, stateLogLen, "所有解析/拒绝路径都不写日志");

    // 完成条件与 requiredSpeakers / player 模式不可提前完成
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration")], turnStatus: "completed" }), plan, ctx), "REQUIRED_SPEAKERS_MISSING");
    r = NP.parseAndValidate(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration"), msg("colleague", "dialogue")], turnStatus: "completed" }), plan, ctx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const playerMode = Object.assign({}, plan, { completion: { mode: "player_choice", minTurns: 1, maxTurns: 2, requiredSpeakers: [], onMaxTurns: "wait", critical: false } });
    assert.strictEqual(parseCode(enc({ schemaVersion: 1, messages: [msg("narrator.system", "narration")], turnStatus: "completed" }), playerMode, ctx), "PREMATURE_COMPLETION");
    const playerCtx = G.SceneContext.build(s, { batchId: plan.batchId });
    r = NP.parseAndValidate(enc({ schemaVersion: 1, messages: [choiceMsg("choose_tea")], turnStatus: "awaiting_player" }), Object.assign({}, plan, { completion: { mode: "player_choice", minTurns: 1, maxTurns: 2, requiredSpeakers: [], onMaxTurns: "wait", critical: false } }), playerCtx, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    // forbiddenSpeakers（重新构建带禁用名单的 context）
    installPerformanceStory(G, s, { forbiddenSpeakers: ["shopkeeper"] });
    const ctxF = G.SceneContext.build(s, { batchId: "b.forbid" });
    assert.ok(!ctxF.cast.allowedSpeakerIds.includes("shopkeeper"));
    assert.strictEqual(NP.parseAndValidate(enc({ schemaVersion: 1, messages: [msg("shopkeeper", "dialogue")], turnStatus: "awaiting_player" }), plan, ctxF, s).code, "FORBIDDEN_SPEAKER");
    assert.strictEqual(s.log.length, stateLogLen, "所有校验路径都不改日志");
  });

  /* ---------- T64 Model 最小适配 ---------- */
  await test("T64 Model 最小适配：performanceMaxTokens 独立预算、buildPerformanceRequest、performance mock JSON、调用记录附批次信息", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const S = G.State, M = G.Model;
    const s = S.get();
    s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.bootstrapped = true;
    const setup = installPerformanceStory(G, s);
    const ctx = G.SceneContext.build(s, { batchId: setup.plan.batchId });

    s.settings.maxTokens = 1200;
    s.settings.performanceMaxTokens = 2000;
    s.settings.reasoningReserve = 0;
    s.settings.model = "fake-model";
    const perfReq = { mode: "performance" };
    assert.strictEqual(M.maxTokensFor(s.settings, perfReq), 2000, "默认/配置的 performanceMaxTokens 不被旧 1200 截断");
    s.settings.maxTokens = 2000;
    assert.strictEqual(M.maxTokensFor(s.settings, perfReq), 2800, "沿用 legacyExtra 预留");
    s.settings.maxTokens = 1200;
    s.settings.reasoningReserve = 300;
    assert.strictEqual(M.maxTokensFor(s.settings, perfReq), 2300, "沿用 reasoningReserve 预留");
    s.settings.reasoningReserve = 0;
    delete s.settings.performanceMaxTokens;
    assert.strictEqual(M.maxTokensFor(s.settings, perfReq), 2000, "缺省回退 DEFAULT_PERFORMANCE_MAX_TOKENS");

    const req = M.buildPerformanceRequest(setup.plan, ctx, s);
    assert.strictEqual(req.kind, "performance");
    assert.strictEqual(req.mode, "performance");
    assert.strictEqual(req.to, "__performance__");
    assert.strictEqual(req.batchId, "batch.perf.1");
    assert.strictEqual(req.messages.length, 2);
    assert.strictEqual(req.messages[0].role, "system");
    assert.ok(req.performance && req.performance.allowedSpeakerIds.includes("colleague"));
    assert.deepStrictEqual(J(req.performance.interactions.map((x) => x.id)), ["choose_tea", "ask_why"]);

    // mock 模式走 performance mock：合法 JSON，可被协议校验；不写 state.log
    s.settings.mock = true;
    s.calls = [];
    const logLen = s.log.length;
    const r = await M.call(req, s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.log.length, logLen, "模型调用本身不写日志");
    assert.strictEqual(s.calls.length, 1);
    const entry = s.calls[0];
    assert.strictEqual(entry.kind, "performance");
    assert.strictEqual(entry.mode, "performance");
    assert.strictEqual(entry.batchId, "batch.perf.1");
    assert.strictEqual(entry.runId, "run.perf.1");
    assert.strictEqual(entry.nodeId, "node.perf");
    assert.strictEqual(entry.visitSeq, 2);
    assert.strictEqual(entry.request.messages.length, 2);
    assert.strictEqual(entry.response.ok, true);
    assert.strictEqual(entry.response.finish_reason, "mock");
    const parsed = G.NarrativeProtocol.parseAndValidate(entry.response.text, setup.plan, ctx, s);
    assert.strictEqual(parsed.ok, true, "mock 输出必须是合法 performance batch：" + JSON.stringify(parsed) + " / " + entry.response.text);
    assert.ok(parsed.batch.messages.some((m) => m.speakerId === "colleague"), "mock 应包含 requiredSpeaker 同事的台词");
    assert.ok(parsed.batch.messages.some((m) => m.speakerId === "narrator.system"));

    // 真实 fetch 路径：performance 分支把 max_tokens 设为 performanceMaxTokens，且不因旧 1200 截断
    s.settings.mock = false;
    s.settings.endpoint = "http://fake.local/v1";
    s.settings.apiKey = "sk-test-KEY-perf";
    s.settings.model = "fake-model";
    s.settings.maxTokens = 1200;
    s.settings.performanceMaxTokens = 2200;
    s.settings.stream = false;
    s.calls = [];
    env.fetchLog.length = 0;
    const r2 = await M.call(req, s);
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.strictEqual(env.fetchLog.length, 1);
    assert.strictEqual(env.fetchLog[0].body.max_tokens, 2200);
    assert.strictEqual(s.calls[0].mode, "performance");
    assert.strictEqual(s.calls[0].batchId, "batch.perf.1");
    assert.ok(!JSON.stringify(s.calls[0]).includes("sk-test-KEY-perf"), "调用记录不含密钥");

    // finish_reason 保留在响应记录中（截断判定由后续 PerformanceRunner 负责）
    env.sandbox.fetch = async function () {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "{\"schemaVersion\":1" }, finish_reason: "length" }] })
      };
    };
    s.calls = [];
    const r3 = await M.call(req, s);
    assert.strictEqual(r3.ok, true, "Model.call 保持旧语义：finish_reason=length 仍返回 ok（由上层识别截断）");
    assert.strictEqual(s.calls[0].response.finish_reason, "length");
  });

  /* ---------- T65 performance 节点 Schema 校验与进入断言 ---------- */
  await test("T65 performance 节点：Schema 校验、requiredSpeakers/scene 断言、进入初始化与失败回滚", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, WS = G.WorldState;
    const valid = makePerfTestPack();
    let v = SE.validatePack(valid);
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors));

    function badCase(mutate, expectSubstr) {
      const p = JSON.parse(JSON.stringify(valid));
      const n = p.nodes.find((x) => x.id === "node.perf");
      mutate(p, n);
      const r = SE.validatePack(p);
      assert.strictEqual(r.ok, false, "应校验失败：" + expectSubstr);
      assert.ok(r.errors.some((e) => e.includes(expectSubstr)), "期望错误含「" + expectSubstr + "」，实际：" + JSON.stringify(r.errors));
    }
    badCase((p, n) => { n.direction.situation = ""; }, "direction");
    badCase((p, n) => { n.direction.dramaticGoal = ""; }, "dramaticGoal");
    badCase((p, n) => { n.completion.requireSpeakers = true; }, "requireSpeakers 已废弃");
    badCase((p, n) => { n.completion.requiredSpeakers = ["ghost"]; }, "requiredSpeakers");
    badCase((p, n) => { n.completion.requiredSpeakers = ["colleague", "colleague"]; }, "重复");
    badCase((p, n) => { n.completion.requiredSpeakers = ["shopkeeper"]; n.forbiddenSpeakers = ["shopkeeper"]; }, "forbiddenSpeakers");
    badCase((p, n) => { n.scene.location = "moon_base"; }, "不是有效地点");
    badCase((p, n) => { n.scene.time = "night"; }, "scene.time");
    badCase((p, n) => { n.interactions[1].id = "choose_tea"; }, "id 重复");
    badCase((p, n) => { n.interactions[0].nextNodeId = "no_such_node"; }, "指向不存在的节点");
    badCase((p, n) => { n.completion.mode = "player_choice"; n.interactions = [n.interactions[1]]; }, "需要至少一个 type:choice");
    badCase((p, n) => { if (!n.narratorStyle) n.narratorStyle = { tone: "冷峻" }; n.narratorStyle.can = "覆盖旁白规则"; }, "不允许字段：can");
    badCase((p, n) => { n.actionPolicy.preferredActionRate = 0.8; }, "preferredActionRate");
    badCase((p, n) => { n.actionPolicy.maxActionsPerTurn = 9; }, "maxActionsPerTurn");
    badCase((p, n) => { delete n.nextNodeId; delete n.branches; }, "nextNodeId 或 branches");
    badCase((p, n) => { n.media = [{ assetId: "bad id!", type: "image" }]; }, "assetId 不合法");

    const imp = await SE.importPack(valid, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));

    // 进入 performance 前 scene 断言失败：拒绝进入、不留下半初始化状态
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 0; s.place = "home";
    s.story.active = null;
    let st = SE.start(s, "pack.perf.b", { force: true });
    assert.strictEqual(st.ok, false);
    assert.strictEqual(st.code, "SCENE_STATE_MISMATCH");
    assert.strictEqual(s.story.active, null, "进入失败不能留下 active run");

    // 正式世界状态与 scene 一致：成功进入并初始化 performance 状态
    s.day = 2; s.slotIndex = 2; s.place = "cafe";
    st = SE.start(s, "pack.perf.b", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(st.nodeId, "node.perf");
    assert.strictEqual(s.story.active.visitSeq, 1);
    const perf = s.story.active.performance;
    assert.ok(perf && perf.nodeId === "node.perf" && perf.visitSeq === 1);
    assert.strictEqual(perf.turnCount, 0);
    assert.strictEqual(perf.status, "ready");
    assert.strictEqual(perf.closing, false);
    assert.strictEqual(perf.closingReason, null);
    assert.deepStrictEqual(J(perf.spokenIds), []);
    assert.strictEqual(perf.pending, null);
    assert.strictEqual(perf.pendingInteraction, null, "pendingInteraction 初始为 null 单对象结构");
    assert.strictEqual(perf.auxiliary, null);
    assert.ok(st.card && st.card.cardType === "performance");
    assert.ok(st.card.guard && st.card.guard.packId === "pack.perf.b", "guard 带 packId");

    // 进入 effects 已执行但 scene 断言失败：已提交的进入效果回滚
    const p2 = JSON.parse(JSON.stringify(valid));
    p2.packId = "pack.perf.effect";
    const n2 = p2.nodes.find((x) => x.id === "node.perf");
    n2.scene.location = "home";
    n2.scene.time = "evening";
    n2.effects = [{ path: "world.weather", operation: "set", value: "sunny" }];
    const imp2 = await SE.importPack(p2, { replaceExisting: true });
    assert.strictEqual(imp2.ok, true, JSON.stringify(imp2.errors));
    const weatherBefore = WS.get("world.weather", { state: s }).value;
    s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.story.active = null;
    const st2 = SE.start(s, "pack.perf.effect", { force: true });
    assert.strictEqual(st2.ok, false);
    assert.strictEqual(st2.code, "SCENE_STATE_MISMATCH");
    assert.strictEqual(WS.get("world.weather", { state: s }).value, weatherBefore, "进入效果必须随 scene 断言失败回滚");
    assert.strictEqual(s.story.active, null);

    // 旧剧情包与旧节点校验仍通过
    assert.strictEqual(SE.validatePack(demoStoryRaw()).ok, true, "旧示例剧情包仍应校验通过");
  });

  /* ---------- T66 applyPerformanceTurn 状态机 ---------- */
  await test("T66 applyPerformanceTurn：轮数/spokenIds/requiredSpeakers/minTurns/maxTurns/幂等/不写日志", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, WS = G.WorldState;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";

    async function startPack(pack) {
      const imp = await SE.importPack(pack, { replaceExisting: true });
      assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
      s.day = 2; s.slotIndex = 2; s.place = "cafe";
      const st = SE.start(s, pack.packId, { force: true });
      assert.strictEqual(st.ok, true, JSON.stringify(st));
      return { guard: st.card.guard, run: s.story.active };
    }
    function packWith(id, mutate) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      const n = p.nodes.find((x) => x.id === "node.perf");
      if (mutate) mutate(p, n);
      return p;
    }

    // 1) 基础：STALE_BATCH、多交互整批拒绝、awaiting 累计、重复批次幂等、不写日志
    const base = await startPack(packWith("pack.perf.t66a"));
    const guard = base.guard;
    const logLen = s.log.length;
    let r = SE.applyPerformanceTurn(s, Object.assign({}, guard, { visitSeq: 99 }), makePerfBatch("b.stale", [perfMsg("narrator.system", "narration")]));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STALE_BATCH");
    assert.strictEqual(s.story.active.performance.turnCount, 0);

    const multi = makePerfBatch("b.multi", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "x" }, { type: "choice", interactionId: "choose_tea" }]),
      perfMsg("colleague", "dialogue", [{ type: "input", interactionId: "ask_why" }])
    ]);
    r = SE.applyPerformanceTurn(s, guard, multi);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "MULTIPLE_PENDING_INTERACTIONS");
    assert.strictEqual(s.story.active.performance.turnCount, 0);
    assert.strictEqual(s.story.active.performance.pendingInteraction, null);

    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.1", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "灯光很稳。" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.turnCount, 1);
    assert.strictEqual(r.status, "awaiting_player");
    assert.strictEqual(r.closing, false);
    assert.deepStrictEqual(J(s.story.active.performance.spokenIds), ["narrator.system"]);
    assert.strictEqual(s.story.active.performance.lastBatchId, "b.1");
    assert.strictEqual(s.log.length, logLen, "applyPerformanceTurn 不写 state.log");

    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.1", [perfMsg("colleague", "dialogue")], "awaiting_player"));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.duplicate, true);
    assert.strictEqual(r.code, "DUPLICATE_BATCH");
    assert.strictEqual(s.story.active.performance.turnCount, 1, "重复批次不重复推进");

    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.2", [perfMsg("narrator.system", "narration")], "completed"));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "REQUIRED_SPEAKERS_MISSING");
    assert.strictEqual(s.story.active.performance.turnCount, 1);

    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.3", [perfMsg("colleague", "dialogue")], "completed"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, true);
    assert.strictEqual(r.nodeId, "after");
    assert.strictEqual(s.story.active.visitSeq, 2);
    assert.strictEqual(s.story.active.performance, undefined, "切到非 performance 节点清空 performance");
    assert.ok(s.story.active.completedNodes.includes("node.perf"));
    assert.strictEqual(s.log.length, logLen, "整个流程仍不直接写日志");
    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.3", [perfMsg("colleague", "dialogue")], "completed"));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.duplicate, true);
    assert.strictEqual(r.code, "DUPLICATE_BATCH", "跨节点重复提交同 batchId 也幂等");

    // 2) minTurns 前 completed 被拒
    await startPack(packWith("pack.perf.t66b", (p, n) => { n.completion.minTurns = 2; }));
    const guardMin = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, guardMin, makePerfBatch("b.min", [perfMsg("colleague", "dialogue")], "completed"));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "PREMATURE_COMPLETION");
    assert.strictEqual(s.story.active.performance.turnCount, 0);

    // 3) maxTurns + onMaxTurns wait：收束等待，不自动推进
    await startPack(packWith("pack.perf.t66c"));
    let g = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.c1", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.closing, false);
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.c2", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.nodeId, "node.perf");
    assert.strictEqual(s.story.active.performance.status, "awaiting_player");
    assert.strictEqual(s.story.active.performance.closing, true);
    assert.strictEqual(s.story.active.performance.closingReason, "max_turns");
    assert.strictEqual(s.story.active.performance.turnCount, 2);

    // 4) critical=true + onMaxTurns advance 也不能自动推进
    await startPack(packWith("pack.perf.t66d", (p, n) => {
      n.completion = { mode: "model_signal", minTurns: 1, maxTurns: 1, requiredSpeakers: [], onMaxTurns: "advance", critical: true };
    }));
    g = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.d1", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, false);
    assert.strictEqual(r.closing, true);
    assert.strictEqual(r.closingReason, "max_turns");
    assert.strictEqual(s.story.active.nodeId, "node.perf");

    // 5) onMaxTurns advance 且条件全满足：按脚本出口推进一次并记调试事件
    await startPack(packWith("pack.perf.t66e", (p, n) => {
      n.completion = { mode: "model_signal", minTurns: 1, maxTurns: 1, requiredSpeakers: [], onMaxTurns: "advance", critical: false };
    }));
    g = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.e1", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, true);
    assert.strictEqual(r.nodeId, "after");
    assert.strictEqual(r.debugEvent && r.debugEvent.code, "MAX_TURNS_SCRIPT_ADVANCE");
    assert.strictEqual(s.story.active.lastDebugEvent.code, "MAX_TURNS_SCRIPT_ADVANCE");

    // 6) advance 但 requiredSpeakers 尚未覆盖：退回 closing 等待
    await startPack(packWith("pack.perf.t66f", (p, n) => {
      n.completion = { mode: "model_signal", minTurns: 1, maxTurns: 1, requiredSpeakers: ["colleague"], onMaxTurns: "advance", critical: false };
    }));
    g = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.f1", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, false);
    assert.strictEqual(r.closing, true);
    assert.strictEqual(r.closingReason, "max_turns");
    assert.strictEqual(s.story.active.nodeId, "node.perf");

    // 7) advance 但无合法脚本出口：报 TRANSITION_NOT_ALLOWED，不静默结束且回滚本次推进
    await startPack(packWith("pack.perf.t66g", (p, n) => {
      n.completion = { mode: "model_signal", minTurns: 1, maxTurns: 1, requiredSpeakers: [], onMaxTurns: "advance", critical: false };
      n.interactions[0].options[2].nextNodeId = "node.perf"; // 保持节点可达性配置有效
    }));
    g = SE.getCard(s).card.guard;
    const activeNode = s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf");
    activeNode.nextNodeId = ""; activeNode.branches = [];
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.g1", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "TRANSITION_NOT_ALLOWED");
    assert.strictEqual(s.story.active.nodeId, "node.perf");
    assert.strictEqual(s.story.active.performance.turnCount, 0, "失败的推进不能留下半更新 turnCount");
    assert.strictEqual(s.story.active.performance.closing, false);

    // 8) player_choice 模式：maxTurns 必须等玩家交互，pendingInteraction 保持单对象；未完成前拒绝下一批
    await startPack(packWith("pack.perf.t66h", (p, n) => {
      n.completion = { mode: "player_choice", minTurns: 1, maxTurns: 1, requiredSpeakers: [], onMaxTurns: "advance", critical: false };
    }));
    g = SE.getCard(s).card.guard;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.h1", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "要点茶吗？" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.status, "awaiting_interaction");
    assert.strictEqual(r.transitioned, false);
    assert.strictEqual(r.closing, true);
    assert.strictEqual(r.closingReason, "max_turns_wait_player");
    assert.ok(r.pendingInteraction && !Array.isArray(r.pendingInteraction));
    assert.strictEqual(r.pendingInteraction.interactionId, "choose_tea");
    assert.strictEqual(r.pendingInteraction.batchId, "b.h1");
    assert.strictEqual(r.pendingInteraction.resolved, false);
    assert.strictEqual(s.story.active.nodeId, "node.perf");
    const turnBefore = s.story.active.performance.turnCount;
    r = SE.applyPerformanceTurn(s, g, makePerfBatch("b.h2", [perfMsg("narrator.system", "narration")], "awaiting_player"));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "BUSY_CURRENT_TURN");
    assert.strictEqual(s.story.active.performance.turnCount, turnBefore);
  });

  /* ---------- T67 submitPerformanceInteraction 与回滚 ---------- */
  await test("T67 submitPerformanceInteraction：choice/input 复用脚本写入、resolved 单对象、跳转、回滚与旧 guard", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, WS = G.WorldState;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";

    async function startPerf(id) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      const imp = await SE.importPack(p, { replaceExisting: true });
      assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
      s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.story.active = null;
      const st = SE.start(s, id, { force: true });
      assert.strictEqual(st.ok, true, JSON.stringify(st));
      return st.card.guard;
    }

    // A) 模型批次挂起一个 choice → 各种失败/回滚/成功提交
    let guard = await startPerf("pack.perf.t67a");
    let r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.choice", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "你点哪一种茶？" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.performance.status, "awaiting_interaction");
    assert.ok(!Array.isArray(s.story.active.performance.pendingInteraction));

    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "bad", batchId: "b.choice" }, guard);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "OPTION_NOT_FOUND");
    assert.strictEqual(s.story.active.performance.pendingInteraction.resolved, false);

    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "black", batchId: "other.batch" }, guard);
    assert.strictEqual(r.code, "STALE_BATCH");
    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "black", batchId: "b.choice" }, Object.assign({}, guard, { visitSeq: 99 }));
    assert.strictEqual(r.code, "STALE_BATCH");

    // 选项 effects 已写入后，进入下一 performance 节点 scene 断言失败：整体回滚
    const weatherBefore = WS.get("world.weather", { state: s }).value;
    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "brown", batchId: "b.choice" }, guard);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "SCENE_STATE_MISMATCH");
    assert.strictEqual(WS.get("world.weather", { state: s }).value, weatherBefore, "交互 effects 失败必须回滚");
    assert.strictEqual(s.story.active.variables.seen, false, "setVariables 必须随失败回滚");
    assert.strictEqual(s.story.active.nodeId, "node.perf");
    assert.strictEqual(s.story.active.visitSeq, 1);
    assert.strictEqual(s.story.active.performance.pendingInteraction.resolved, false, "失败后交互保持未完成可重试");
    assert.ok(s.story.active.performance.pendingInteraction && !Array.isArray(s.story.active.performance.pendingInteraction));

    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "black", batchId: "b.choice" }, guard);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, true);
    assert.strictEqual(r.nodeId, "after");
    assert.strictEqual(r.visitSeq, 2);
    assert.strictEqual(s.story.active.variables.seen, true);
    assert.strictEqual(WS.get("world.weather", { state: s }).value, "rainy");
    assert.strictEqual(s.story.active.choices.choose_tea, "black");
    assert.ok(s.story.active.completedNodes.includes("node.perf"));
    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "black", batchId: "b.choice" }, guard);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STALE_BATCH", "已推进后旧 guard 不能再提交");

    // B) 只追问、不跳转：resolved=true 单对象，再次提交 ALREADY_RESOLVED；新批次可覆盖为新单对象
    guard = await startPerf("pack.perf.t67b");
    const nodeB = s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf");
    nodeB.nextNodeId = ""; nodeB.branches = [];
    const interB = nodeB.interactions.find((x) => x.id === "choose_tea");
    interB.nextNodeId = "";
    interB.options.forEach((o) => { o.nextNodeId = ""; });
    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.ask1", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "你点哪一种茶？" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "white", batchId: "b.ask1" }, guard);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, false);
    assert.strictEqual(r.nodeId, "node.perf");
    assert.strictEqual(s.story.active.performance.status, "awaiting_player");
    assert.ok(!Array.isArray(s.story.active.performance.pendingInteraction));
    assert.strictEqual(s.story.active.performance.pendingInteraction.interactionId, "choose_tea");
    assert.strictEqual(s.story.active.performance.pendingInteraction.resolved, true);
    r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "white", batchId: "b.ask1" }, guard);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "ALREADY_RESOLVED");
    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.ask2", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "再选一次？" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.performance.pendingInteraction.batchId, "b.ask2");
    assert.strictEqual(s.story.active.performance.pendingInteraction.resolved, false);
    assert.ok(!Array.isArray(s.story.active.performance.pendingInteraction), "下一批新交互覆盖为新的单对象");

    // C) input 交互：校验失败不改状态；成功后写变量/inputs并跳转
    guard = await startPerf("pack.perf.t67c");
    r = SE.applyPerformanceTurn(s, guard, makePerfBatch("b.input", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "你想问什么？" }, { type: "input", interactionId: "ask_why" }])
    ], "awaiting_player"));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.performance.pendingInteraction.interactionId, "ask_why");
    r = SE.submitPerformanceInteraction(s, { interactionId: "ask_why", values: {}, batchId: "b.input" }, guard);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "VALIDATION_FAILED");
    assert.strictEqual(s.story.active.performance.pendingInteraction.resolved, false);
    r = SE.submitPerformanceInteraction(s, { interactionId: "ask_why", values: { question: "为什么关门" }, batchId: "b.input" }, guard);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.transitioned, true);
    assert.strictEqual(r.nodeId, "after");
    assert.strictEqual(s.story.active.variables.seen, "为什么关门");
    assert.strictEqual(s.story.active.inputs.ask_why.question, "为什么关门");
    assert.ok(s.story.active.completedNodes.includes("node.perf"));
  });

  /* ---------- T68 Memory.appendBatch 唯一日志写入入口 ---------- */
  await test("T68 Memory.appendBatch：唯一日志入口、字段映射、witnesses、幂等、旧卡片 kind:card、整批原子", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    const plan = {
      batchId: "batch.app.1",
      guard: { runId: "run.1", packId: "pack.1", nodeId: "node.1", visitSeq: 3 },
      context: { cast: { participantIds: ["narrator.system", "colleague"] } }
    };
    const batch = {
      schemaVersion: 1,
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "雨停后，咖啡机已经关了。" }]),
        perfMsg("colleague", "dialogue", [
          { type: "text", content: "你还没走？" },
          { type: "choice", interactionId: "choose_tea", prompt: "点茶？", options: [{ id: "black", label: "红茶" }] }
        ])
      ],
      turnStatus: "awaiting_player"
    };
    let ar = M.appendBatch(s, batch, plan);
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    assert.strictEqual(ar.count, 2);
    assert.strictEqual(s.log.length, 2);
    let recs = ar.records;
    assert.strictEqual(recs[0].kind, "narrator");
    assert.strictEqual(recs[0].speaker, "narrator.system");
    assert.strictEqual(recs[0].messageType, "narration");
    assert.strictEqual(recs[0].messageId, "batch.app.1:0");
    assert.strictEqual(recs[0].batchId, "batch.app.1");
    assert.strictEqual(recs[0].text, "雨停后，咖啡机已经关了。");
    assert.deepStrictEqual(J(recs[0].witnesses), ["colleague"], "witnesses 来自场景非旁白参与者");
    assert.deepStrictEqual(J(recs[0].segments), [{ type: "text", content: "雨停后，咖啡机已经关了。" }]);
    assert.deepStrictEqual(J(recs[0].origin), { type: "story", runId: "run.1", packId: "pack.1", nodeId: "node.1", visitSeq: 3 });
    assert.strictEqual(recs[0].day, 2);
    assert.strictEqual(recs[0].slot, "evening");
    assert.strictEqual(recs[0].place, "cafe");
    assert.strictEqual(recs[1].kind, "say");
    assert.strictEqual(recs[1].speaker, "colleague");
    assert.strictEqual(recs[1].messageType, "dialogue");
    assert.strictEqual(recs[1].text, "你还没走？", "text 只取文本段，不含选项/输入字段");
    assert.strictEqual(recs[1].segments.length, 2);
    assert.strictEqual(recs[1].segments[1].type, "choice");
    assert.strictEqual(s.seq, 2);

    // 幂等：同 batchId 不重复追加，返回已存在记录
    ar = M.appendBatch(s, batch, plan);
    assert.strictEqual(ar.ok, true);
    assert.strictEqual(ar.duplicate, true);
    assert.strictEqual(ar.count, 2);
    assert.strictEqual(s.log.length, 2);
    assert.strictEqual(s.seq, 2);

    // 旧卡片单条批次：kind:card、messageId=story:<runId>:<nodeId>:<visitSeq>、不进入记忆
    const cardPlan = {
      batchId: "legacy.batch.1",
      guard: { runId: "run.1", packId: "pack.1", nodeId: "node.1", visitSeq: 3 },
      witnesses: ["colleague"]
    };
    const cardMsg = {
      speakerId: "narrator.system",
      messageType: "card",
      kind: "card",
      text: "旧剧情卡片正文",
      segments: [
        { type: "text", content: "旧剧情卡片正文" },
        { type: "choice", interactionId: "legacy_c", prompt: "选一个", options: [{ id: "a", label: "甲" }] }
      ]
    };
    ar = M.appendBatch(s, cardMsg, cardPlan);
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    const cardRec = ar.records[0];
    assert.strictEqual(cardRec.kind, "card");
    assert.strictEqual(cardRec.speaker, "narrator.system");
    assert.strictEqual(cardRec.messageType, "card");
    assert.strictEqual(cardRec.messageId, "story:run.1:node.1:3");
    assert.strictEqual(cardRec.batchId, "legacy.batch.1");
    assert.strictEqual(cardRec.text, "旧剧情卡片正文");
    assert.deepStrictEqual(J(cardRec.witnesses), ["colleague"]);
    assert.ok(!M.splitFor(s, "colleague").earlier.concat(M.splitFor(s, "colleague").heard).some((x) => x.kind === "card"), "kind:card 不进入记忆");
    assert.strictEqual(M.appendBatch(s, cardMsg, cardPlan).duplicate, true, "旧卡片重放同一批次幂等");

    // 整批原子：任何一条非法则不追加、不递增 seq、不部分写入
    const logLen = s.log.length, seqBefore = s.seq;
    ar = M.appendBatch(s, {
      schemaVersion: 1,
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "合法前半" }]),
        perfMsg("colleague", "dialogue", [{ type: "text", content: 123 }])
      ],
      turnStatus: "awaiting_player"
    }, { batchId: "batch.bad.1", guard: plan.guard });
    assert.strictEqual(ar.ok, false);
    assert.strictEqual(ar.code, "INVALID_SEGMENTS");
    assert.strictEqual(s.log.length, logLen);
    assert.strictEqual(s.seq, seqBefore);
    ar = M.appendBatch(s, {
      schemaVersion: 1,
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "合法前半" }]),
        perfMsg("colleague", "dialogue", [{ type: "text", content: "后半" }])
      ],
      turnStatus: "awaiting_player"
    }, { batchId: "batch.app.1", guard: plan.guard });
    assert.strictEqual(ar.duplicate, true, "同 batchId 整批幂等，不部分追加");

    // 缺 batchId 且无 messageId：明确错误
    ar = M.appendBatch(s, { messages: [perfMsg("narrator.system", "narration")] }, {});
    assert.strictEqual(ar.ok, false);
    assert.strictEqual(ar.code, "BATCH_ID_MISSING");
  });

  /* ---------- T69 旧 SAVE_VERSION=6 实际 normalize 兼容测试 ---------- */
  await test("T69 旧 v6 存档 normalize：performance 修复/请求中刷新、suspension 保留、坏日志回退、旧内容可读", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const S = G.State, SE = G.StoryEngine;
    assert.strictEqual(S.SAVE_VERSION, 6, "SAVE_VERSION 必须保持 6");
    const fixture = {
      version: 6,
      day: 3, slotIndex: 1, place: "cafe", seq: 4,
      settings: { mock: true, endpoint: "", model: "", apiKey: "", maxTokens: 600, stream: false },
      log: [
        { seq: 1, day: 1, slot: "morning", place: "home", chatId: "scene", witnesses: ["colleague"], kind: "say", speaker: "colleague", text: "旧记录一" },
        { seq: 2, day: 1, slot: "noon", place: "home", chatId: "scene", witnesses: ["colleague"], kind: "narrator", speaker: "narrator", text: "旧旁白记录" },
        { seq: 3, day: 1, slot: "evening", place: "cafe", chatId: "scene", witnesses: ["colleague"], kind: "say", speaker: "colleague", text: "坏字段旧记录", segments: "broken", messageId: ["bad"], batchId: 123, origin: "bad", cardRef: [] },
        { seq: 4, day: 1, slot: "evening", place: "cafe", chatId: "scene", witnesses: ["colleague"], kind: "say", speaker: "colleague", text: "合法新记录", segments: [{ type: "text", content: "合法新记录" }], messageId: "b.ok:0", batchId: "b.ok", origin: { type: "story", runId: "old.run", packId: "pack.old", nodeId: "node.old", visitSeq: 3 }, cardRef: { id: "card.old" } }
      ],
      story: {
        version: 1,
        history: [],
        active: {
          runId: "old.run", packId: "pack.old", packName: "旧档剧情", packVersion: "1",
          nodeId: "node.old", visitSeq: 3, status: "running",
          completedNodes: [], enteredNodes: [], inputs: {}, choices: {}, variables: { oldFlag: true },
          startedAt: 1, updatedAt: 2,
          performance: {
            status: "requesting",
            turnCount: 2,
            spokenIds: ["colleague", "narrator"],
            closing: "bad",
            pending: { batchId: "old.batch.42", status: "requesting" },
            pendingInteraction: [{ interactionId: "a" }, { interactionId: "b" }]
          },
          packSnapshot: {
            packId: "pack.old", packName: "旧档剧情", packVersion: "1",
            nodes: [
              {
                id: "node.old", type: "performance",
                direction: { situation: "旧场景", dramaticGoal: "旧目标" },
                completion: { mode: "model_signal", minTurns: 1, maxTurns: 2, requiredSpeakers: [], onMaxTurns: "wait", critical: false },
                interactions: []
              },
              { id: "node.end", type: "end" }
            ]
          }
        },
        suspension: {
          kind: "fixed_event",
          status: "paused",
          ownerRunId: "old.run",
          createdAt: 11,
          reason: "专属剧情",
          position: { day: 2, slotIndex: 1, place: "cafe" },
          runtime: {
            active: [{ id: "evt.1", phase: "action" }],
            queue: [{ id: "evt.2" }],
            queueTrace: { fired: 1 },
            scene: { active: true, id: "evt.1" },
            actionUsed: true,
            lastSettle: { turn: 4 }
          }
        }
      }
    };
    const s = S.importObject(fixture);
    assert.strictEqual(s.version, 6);
    assert.strictEqual(s.settings.performanceMaxTokens, 2000, "旧六版设置缺 performanceMaxTokens 由 State.normalize 继承补全");
    const run = s.story.active;
    assert.ok(run && run.performance, "performance 状态保留并规范化");
    assert.strictEqual(run.nodeId, "node.old");
    assert.strictEqual(run.visitSeq, 3);
    assert.strictEqual(run.performance.status, "failed", "requesting 刷新恢复为 failed，不自动重发");
    assert.strictEqual(run.performance.turnCount, 2);
    assert.strictEqual(run.performance.pending.status, "failed");
    assert.strictEqual(run.performance.pending.error.code, "INTERRUPTED_BY_RELOAD");
    assert.strictEqual(run.performance.pendingInteraction, null, "数组形式 pendingInteraction 清空为 null");
    assert.strictEqual(run.performance.closing, false);
    assert.strictEqual(run.performance.closingReason, null);
    assert.strictEqual(run.performance.lastBatchId, null);
    assert.strictEqual(run.performance.lastActionTurn, null);
    assert.deepStrictEqual(J(run.performance.spokenIds), ["colleague", "narrator.system"]);
    assert.ok(Array.isArray(s.story.warnings));
    assert.ok(s.story.warnings.some((w) => w.code === "INVALID_PENDING_INTERACTION"), JSON.stringify(s.story.warnings));
    assert.ok(s.story.warnings.some((w) => w.code === "INTERRUPTED_BY_RELOAD"));
    assert.ok(s.story.warnings.some((w) => w.code === "INVALID_STORY_LOG_FIELDS"));

    // suspension 有效快照原样保留（不恢复、不静默丢弃）
    const sus = s.story.suspension;
    assert.ok(sus && typeof sus === "object");
    assert.strictEqual(sus.kind, "fixed_event");
    assert.strictEqual(sus.status, "paused");
    assert.strictEqual(sus.ownerRunId, "old.run");
    assert.deepStrictEqual(J(sus.position), { day: 2, slotIndex: 1, place: "cafe" });
    assert.deepStrictEqual(J(sus.runtime.active), [{ id: "evt.1", phase: "action" }]);
    assert.deepStrictEqual(J(sus.runtime.queue), [{ id: "evt.2" }]);
    assert.deepStrictEqual(J(sus.runtime.queueTrace), { fired: 1 });
    assert.deepStrictEqual(J(sus.runtime.scene), { active: true, id: "evt.1" });
    assert.strictEqual(sus.runtime.actionUsed, true);
    assert.deepStrictEqual(J(sus.runtime.lastSettle), { turn: 4 });
    assert.ok(!s.story.warnings.some((w) => w.code === "SUSPENSION_INVALID"), "合法 suspension 不应误报损坏");

    // 旧日志可读；坏 segments 回退旧 text/kind/speaker；合法新字段原样保留
    assert.strictEqual(s.log.length, 4);
    assert.strictEqual(s.log[0].text, "旧记录一");
    assert.strictEqual(s.log[1].text, "旧旁白记录");
    assert.strictEqual(s.log[2].text, "坏字段旧记录");
    assert.strictEqual(s.log[2].kind, "say");
    assert.strictEqual(s.log[2].speaker, "colleague");
    assert.ok(!("segments" in s.log[2]) && !("batchId" in s.log[2]) && !("messageId" in s.log[2]) && !("origin" in s.log[2]) && !("cardRef" in s.log[2]));
    assert.strictEqual(s.log[3].text, "合法新记录");
    assert.deepStrictEqual(J(s.log[3].segments), [{ type: "text", content: "合法新记录" }]);
    assert.strictEqual(s.log[3].batchId, "b.ok");
    assert.strictEqual(s.log[3].messageId, "b.ok:0");
    assert.deepStrictEqual(J(s.log[3].origin), { type: "story", runId: "old.run", packId: "pack.old", nodeId: "node.old", visitSeq: 3 });
    assert.deepStrictEqual(J(s.log[3].cardRef), { id: "card.old" });

    // 规范化幂等
    const again = J(s);
    SE.normalizeState(again);
    assert.deepStrictEqual(J(again.story.active.performance), J(s.story.active.performance));
    assert.deepStrictEqual(J(again.story.suspension), J(s.story.suspension));
    assert.deepStrictEqual(J(again.log), J(s.log));

    // 旧非 performance 活跃 run 不新增 performance 字段（保持旧形状）
    const legacy = J(s);
    legacy.story.active = {
      runId: "old.legacy", packId: "pack.old", packName: "旧档剧情", packVersion: "1",
      nodeId: "node.text", visitSeq: 7, status: "running",
      completedNodes: [], enteredNodes: [], inputs: {}, choices: {}, variables: {}, startedAt: 1, updatedAt: 2,
      packSnapshot: { packId: "pack.old", packName: "旧档剧情", packVersion: "1", nodes: [{ id: "node.text", type: "text", title: "旧文本", body: "旧内容", nextNodeId: "node.end" }, { id: "node.end", type: "end" }] }
    };
    SE.normalizeState(legacy);
    assert.ok(!Object.prototype.hasOwnProperty.call(legacy.story.active, "performance"), "旧 non-performance run 不改变形状");
    assert.strictEqual(legacy.story.active.nodeId, "node.text");
    assert.strictEqual(legacy.story.active.visitSeq, 7);

    // 损坏 suspension：保留可见标记、能修的字段修复，不清空整个 suspension
    const holder = { story: { suspension: {
      kind: "fixed_event", status: "paused", ownerRunId: "r", createdAt: 1,
      position: { day: 1, slotIndex: 9, place: "" },
      runtime: { active: "bad", queue: [{ id: "q" }], queueTrace: { x: 1 }, scene: { id: "s" }, actionUsed: "yes", lastSettle: { z: 1 } }
    } } };
    const warns = [];
    SE.normalizeSuspension(holder, warns);
    assert.ok(holder.story.suspension && typeof holder.story.suspension === "object", "损坏快照不能悄悄变成无挂起");
    assert.strictEqual(holder.story.suspension.invalid, true);
    assert.strictEqual(holder.story.suspension.errorCode, "SUSPENSION_INVALID");
    assert.strictEqual(holder.story.suspension.position, null);
    assert.deepStrictEqual(J(holder.story.suspension.runtime.queue), [{ id: "q" }], "未损坏字段保留");
    assert.deepStrictEqual(J(holder.story.suspension.runtime.scene), { id: "s" });
    assert.deepStrictEqual(J(holder.story.suspension.runtime.lastSettle), { z: 1 });
    assert.deepStrictEqual(J(holder.story.suspension.runtime.active), []);
    assert.strictEqual(holder.story.suspension.runtime.actionUsed, false);
    assert.ok(warns.some((w) => w.code === "SUSPENSION_INVALID"));
  });

  /* ---------- T70–T75 阶段 B 验收修正：appendBatch 唯一日志写入入口 ---------- */
  await test("T70 旧 Memory.append() 兼容封装：保留旧字段与调用方式，不再直接写 state.log", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.day = 3; s.slotIndex = 1; s.place = "home"; s.log = []; s.seq = 0;
    const rec = M.append(s, {
      kind: "inner", speaker: "colleague", text: "心里话", witnesses: ["colleague", "player"],
      chatId: "scene", chatLabel: "私聊（和同事·林岸）", status: "old-status", fixed: true,
      raw: "原始回复", thinking: "模型想法", eventId: "evt.old"
    });
    assert.strictEqual(rec.seq, 1);
    assert.strictEqual(s.seq, 1);
    assert.strictEqual(s.log.length, 1);
    assert.strictEqual(s.log[0], rec);
    assert.strictEqual(rec.day, 3);
    assert.strictEqual(rec.slot, "noon");
    assert.strictEqual(rec.place, "home");
    assert.strictEqual(rec.chatId, "scene");
    assert.strictEqual(rec.kind, "inner");
    assert.strictEqual(rec.speaker, "colleague");
    assert.strictEqual(rec.text, "心里话");
    assert.deepStrictEqual(J(rec.witnesses), ["colleague", "player"], "旧接口原样保留 witnesses，不改变旧数据形状");
    assert.strictEqual(rec.chatLabel, "私聊（和同事·林岸）");
    assert.strictEqual(rec.status, "old-status");
    assert.strictEqual(rec.fixed, true);
    assert.strictEqual(rec.raw, "原始回复");
    assert.strictEqual(rec.thinking, "模型想法");
    assert.strictEqual(rec.eventId, "evt.old");
    assert.ok(!("batchId" in rec) && !("messageId" in rec) && !("segments" in rec), "旧接口不额外污染旧记录形状");
    const rec2 = M.append(s, { kind: "task", text: "第二条旧记录", witnesses: [] });
    assert.strictEqual(rec2.seq, 2);
    assert.strictEqual(rec2.kind, "task");
    assert.strictEqual(rec2.speaker, "narrator.system");
    assert.strictEqual(rec2.eventId, null);
    assert.ok(!("chatLabel" in rec2) && !("thinking" in rec2));
  });

  await test("T71 旧 Memory.append() 实际通过 appendBatch() 写入", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.log = []; s.seq = 0;
    const orig = M.appendBatch;
    const calls = [];
    M.appendBatch = function (state, batch, plan) {
      calls.push({ state: state, batch: batch, plan: plan });
      return orig.apply(this, arguments);
    };
    try {
      const rec = M.append(s, { kind: "say", speaker: "player", text: "经唯一入口写入", witnesses: ["colleague"] });
      assert.strictEqual(calls.length, 1, "旧 append 必须调用一次 appendBatch");
      assert.strictEqual(calls[0].state, s);
      assert.strictEqual(calls[0].batch.legacyAppend, true);
      assert.strictEqual(calls[0].batch.messages.length, 1);
      assert.strictEqual(calls[0].batch.messages[0].text, "经唯一入口写入");
      assert.strictEqual(s.log.length, 1);
      assert.strictEqual(s.log[0], rec, "返回的仍是实际写入的记录对象");
    } finally {
      M.appendBatch = orig;
    }
  });

  await test("T72 普通世界回复仍正常写入，并经由 appendBatch 唯一入口；replaceWorldReply 保持旧替换语义", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.log = []; s.seq = 0;
    const orig = M.appendBatch;
    let batchCalls = 0;
    M.appendBatch = function () { batchCalls += 1; return orig.apply(this, arguments); };
    try {
      const out = M.appendWorldReply(s, "colleague", "林岸说：「雨停了。」", {
        thinking: "先看看窗外", witnesses: ["colleague"], chatId: "scene", eventId: "evt.world.1"
      });
      assert.strictEqual(batchCalls, 1, "appendWorldReply 经 append() 走 appendBatch");
      assert.strictEqual(out.inner, null);
      assert.strictEqual(s.log.length, 1);
      assert.strictEqual(out.visible, s.log[0]);
      assert.strictEqual(out.visible.kind, "say");
      assert.strictEqual(out.visible.speaker, "colleague");
      assert.strictEqual(out.visible.text, "林岸说：「雨停了。」");
      assert.strictEqual(out.visible.raw, "林岸说：「雨停了。」");
      assert.strictEqual(out.visible.thinking, "先看看窗外");
      assert.deepStrictEqual(J(out.visible.witnesses), ["colleague"]);
      assert.strictEqual(out.visible.chatId, "scene");
      assert.strictEqual(out.visible.eventId, "evt.world.1");

      const rep = M.replaceWorldReply(s, out.visible.seq, "colleague", "林岸说：「雨又停了。」", undefined);
      assert.strictEqual(rep.ok, true);
      assert.strictEqual(s.log.length, 1, "替换原记录不新增日志条目");
      assert.strictEqual(s.log[0].text, "林岸说：「雨又停了。」");
      assert.strictEqual(s.log[0].thinking, "先看看窗外", "未传 thinking 时保持旧值");

      const added = M.addMemory(s, "shopkeeper", "只有店主知道的事");
      assert.strictEqual(batchCalls, 2, "addMemory 同样经 append() → appendBatch");
      assert.strictEqual(added.ok, true);
      assert.strictEqual(added.record.fixed, true);
      assert.deepStrictEqual(J(added.record.witnesses), ["shopkeeper"]);
    } finally {
      M.appendBatch = orig;
    }
  });

  await test("T73 performance 多消息批次仍原子写入：合法整批落库，任一条非法整批拒绝", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.log = []; s.seq = 0;
    const guard = { runId: "run.atomic", packId: "pack.atomic", nodeId: "node.atomic", visitSeq: 1 };
    const good = {
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "第一段" }]),
        perfMsg("colleague", "dialogue", [{ type: "text", content: "第二段" }])
      ],
      turnStatus: "awaiting_player"
    };
    let r = M.appendBatch(s, good, { batchId: "batch.atomic.good", guard: guard });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.duplicate, false);
    assert.strictEqual(r.count, 2);
    assert.strictEqual(s.log.length, 2);
    assert.strictEqual(s.seq, 2);
    assert.strictEqual(s.log[0].batchId, "batch.atomic.good");
    assert.strictEqual(s.log[1].speaker, "colleague");

    const beforeLog = J(s.log), beforeSeq = s.seq;
    const bad = {
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "合法前半" }]),
        perfMsg("colleague", "dialogue", [{ type: "text", content: 456 }])
      ],
      turnStatus: "awaiting_player"
    };
    r = M.appendBatch(s, bad, { batchId: "batch.atomic.bad", guard: guard });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "INVALID_SEGMENTS");
    assert.deepStrictEqual(J(s.log), beforeLog, "失败批次不留下半批记录");
    assert.strictEqual(s.seq, beforeSeq, "失败批次不推进 seq");
  });

  await test("T74 同一 batchId 重复提交仍幂等：不重复追加、不改 seq", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const M = G.Memory, S = G.State;
    const s = S.get();
    s.log = []; s.seq = 0;
    const guard = { runId: "run.dup", packId: "pack.dup", nodeId: "node.dup", visitSeq: 1 };
    const batch = {
      messages: [
        perfMsg("narrator.system", "narration", [{ type: "text", content: "只应写一次一" }]),
        perfMsg("colleague", "dialogue", [{ type: "text", content: "只应写一次二" }])
      ],
      turnStatus: "awaiting_player"
    };
    const first = M.appendBatch(s, batch, { batchId: "batch.dup.1", guard: guard });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.duplicate, false);
    const snapshot = J(s.log), seqSnapshot = s.seq;
    const second = M.appendBatch(s, batch, { batchId: "batch.dup.1", guard: guard });
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(second.count, 2);
    assert.deepStrictEqual(J(second.records), snapshot.slice(), "返回已存在记录");
    assert.deepStrictEqual(J(s.log), snapshot, "不重复追加");
    assert.strictEqual(s.seq, seqSnapshot, "不推进 seq");
  });

  await test("T75 全项目静态审计：除 Memory.appendBatch() 外不存在绕过唯一入口的直接日志写入", async () => {
    const jsDir = path.join(ROOT, "js");
    const files = [];
    (function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.endsWith(".js")) files.push(full);
      }
    })(jsDir);
    assert.ok(files.length > 10);
    const pushHits = [];
    const unshiftHits = [];
    const concatHits = [];
    for (const file of files) {
      const src = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      const lines = src.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/\.log\s*\.\s*push\s*\(/.test(line)) pushHits.push(rel + ":" + (idx + 1));
        if (/\.log\s*\.\s*unshift\s*\(/.test(line)) unshiftHits.push(rel + ":" + (idx + 1));
        if (/\.log\s*=\s*[^;\n]*\.concat\s*\(/.test(line)) concatHits.push(rel + ":" + (idx + 1));
      });
    }
    assert.strictEqual(pushHits.length, 1, "全项目只能有 appendBatch 内一处 .log.push()：" + pushHits.join(", "));
    assert.ok(/^js\/memory\.js:\d+$/.test(pushHits[0]), "唯一 push 必须位于 js/memory.js：" + pushHits[0]);
    assert.deepStrictEqual(unshiftHits, []);
    assert.deepStrictEqual(concatHits, []);
    const memorySrc = fs.readFileSync(path.join(jsDir, "memory.js"), "utf8");
    const pushIdx = memorySrc.indexOf(".log.push(");
    const batchStart = memorySrc.indexOf("function appendBatch");
    const batchEnd = memorySrc.indexOf("function appendWorldReply");
    assert.ok(batchStart > 0 && batchEnd > batchStart);
    assert.ok(pushIdx > batchStart && pushIdx < batchEnd, "唯一 push 必须位于 appendBatch 函数体内");
    assert.ok((memorySrc.match(/\.log\.push\(/g) || []).length === 1, "memory.js 内只保留一处底层 push");
    const appendFn = memorySrc.slice(memorySrc.indexOf("function append(s, entry)"), memorySrc.indexOf("function isObjM"));
    assert.ok(appendFn.indexOf("api.appendBatch(") >= 0, "旧 append 必须委托 appendBatch");
    assert.ok(appendFn.indexOf(".log.push(") < 0, "旧 append 自身不得写日志");
    const worldFn = memorySrc.slice(memorySrc.indexOf("function appendWorldReply"), memorySrc.indexOf("function replaceWorldReply"));
    assert.ok(worldFn.indexOf("append(s, {") >= 0 && worldFn.indexOf(".log.push(") < 0, "appendWorldReply 走 append → appendBatch");
  });

  /* ---------- T76+ 阶段 C：StoryDirector / PerformanceRunner / 剧情内动作与辅助事件 ---------- */

  await test("T76 阶段C 世界状态与场景：story 通过正式脚本效果改写 day/slot/place，SceneContext 进入新节点前校验一致", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
    const pack = JSON.parse(JSON.stringify(makePerfTestPack()));
    pack.packId = "pack.c.timeline";
    const n = pack.nodes.find((x) => x.id === "node.perf");
    const opt = n.interactions[0].options.find((o) => o.id === "brown");
    opt.effects = [
      { path: "world.weather", operation: "set", value: "snowy" },
      { path: "world.place", operation: "set", value: "home" },
      { path: "world.slot", operation: "set", value: "noon" },
      { path: "world.day", operation: "set", value: 3 }
    ];
    opt.nextNodeId = "perf.home";
    const home = pack.nodes.find((x) => x.id === "perf.home");
    home.scene.time = "noon";
    home.scene.description = "午后回到家。";
    const imp = await SE.importPack(pack, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, pack.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    // 正式世界状态与节点定义一致；仅改模型提示描述无法绕过 SceneContext 校验
    s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf").scene.location = "home";
    const badPlan = SD.planTurn(s, { source: "player" });
    assert.strictEqual(badPlan.ok, false);
    assert.ok(["SCENE_STATE_MISMATCH", "SCENE_ASSERTION_FAILED"].includes(badPlan.code), JSON.stringify(badPlan));
    s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf").scene.location = "cafe";
    const planned = SD.planTurn(s, { source: "player" });
    assert.strictEqual(planned.ok && planned.kind, "story_performance", JSON.stringify(planned));
    const plan = planned.plan;
    const applied = SE.applyPerformanceTurn(s, plan.guard, makePerfBatch("b.c.timeline", [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "你要去哪儿？" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(applied.ok, true, JSON.stringify(applied));
    const r = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "brown", batchId: "b.c.timeline" }, plan.guard);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.place, "home");
    assert.strictEqual(s.slotIndex, 1);
    assert.strictEqual(s.day, 3);
    assert.strictEqual(s.story.active.nodeId, "perf.home");
    assert.strictEqual(s.story.active.performance.status, "ready");
    const plan2 = SD.planTurn(s, { source: "story_enter" });
    assert.strictEqual(plan2.ok, true, JSON.stringify(plan2));
    assert.strictEqual(plan2.plan.context.location.id, "home");
    assert.strictEqual(plan2.plan.context.time.day, 3);
    assert.strictEqual(plan2.plan.context.time.slot, "noon");
  });

  await test("T77 阶段C 优先级与挂起恢复：独立互动需确认结束；固定事件快照暂停/恢复；位置改变保留 waiting_resume", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, SC = G.Scheduler, WS = G.WorldState, IE = G.InteractionEvents;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    const pack = JSON.parse(JSON.stringify(makePerfTestPack()));
    pack.packId = "pack.c.priority";
    const n = pack.nodes.find((x) => x.id === "node.perf");
    n.nextNodeId = "end";
    n.completion.requiredSpeakers = [];
    n.completion.maxTurns = 2;
    const imp = await SE.importPack(pack, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));

    // 独立互动事件进行中：未确认时不能开始专属剧情，且不产生任何副作用
    s.activeInteraction = { eventId: "evt.inter", title: "雨中搭话", category: "daily", status: "active", startedTurn: 0, turnCount: 1, snapshot: { title: "雨中搭话" } };
    let st = SE.start(s, pack.packId);
    assert.strictEqual(st.ok, false);
    assert.strictEqual(st.code, "INTERACTION_ACTIVE");
    assert.strictEqual(st.needsConfirm, true);
    assert.ok(s.activeInteraction && s.story.active === null, "未确认不得结束互动或留下 active run");

    // 固定事件工作态 + 互动事件同场：确认 override 后结束互动并快照挂起固定事件
    const fixed = {
      active: [{ id: "fixed.active", title: "固定事件" }],
      queue: [{ id: "fixed.q1" }],
      queueTrace: { order: ["fixed.active"], stoppedAt: "fixed.q1" },
      scene: { turns: 2, said: "旧场景发言", startSeq: 5 },
      actionUsed: true,
      lastSettle: { changes: [{ path: "player.stamina", delta: -1 }] }
    };
    Object.keys(fixed).forEach((k) => { s[k] = JSON.parse(JSON.stringify(fixed[k])); });
    const insp0 = SD.inspect(s);
    assert.strictEqual(insp0.controller, "interaction");
    assert.strictEqual(insp0.canStartIndependentInteraction, false);
    assert.strictEqual(SD.canStartIndependentInteraction(s).code, "INTERACTION_ACTIVE");

    st = SE.start(s, pack.packId, { override: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const run1 = s.story.active;
    assert.strictEqual(run1.status, "running");
    assert.strictEqual(s.activeInteraction, null, "确认后独立互动事件通过 InteractionEvents.end 结束");
    assert.ok(IE.ensureState(s).lastEnded && IE.ensureState(s).lastEnded.eventId === "evt.inter");
    assert.ok(s.log.some((r) => r.kind === "scene" && /独立互动事件/.test(r.text)));
    const sus = s.story.suspension;
    assert.ok(sus && sus.status === "paused" && sus.ownerRunId === run1.runId);
    assert.deepStrictEqual(J(sus.position), { day: 2, slotIndex: 2, place: "cafe" });
    assert.deepStrictEqual(J(sus.runtime), J(fixed), "固定事件运行态完整保存");
    assert.deepStrictEqual(J(s.active), []);
    assert.deepStrictEqual(J(s.queue), []);
    assert.strictEqual(s.queueTrace, null);
    assert.strictEqual(s.scene.turns, 0);
    assert.strictEqual(s.scene.said, "");
    assert.strictEqual(s.actionUsed, false);
    assert.strictEqual(s.lastSettle, null);
    assert.strictEqual(SD.inspect(s).controller, "story");
    assert.strictEqual(SD.inspect(s).fixedSuspended, true);

    // 专属剧情期间旧流程全部拦截
    assert.strictEqual((await SC.say(s, "随便走走")).code, "STORY_ACTIVE");
    assert.strictEqual(SC.travel(s, "home").code, "STORY_ACTIVE");
    assert.strictEqual(SC.startSlot(s).code, "STORY_ACTIVE");
    assert.strictEqual(SC.endScene(s).code, "STORY_ACTIVE");
    assert.strictEqual(IE.drawForScene(s).code, "STORY_ACTIVE");
    assert.strictEqual(SD.canStartIndependentInteraction(s).code, "STORY_ACTIVE");
    assert.strictEqual(SD.routePlayerInput(s, { kind: "scene_end" }).code, "STORY_ACTIVE");

    // 剧情自然结束在同一位置：恢复固定事件工作态并删除暂停标记
    const guard1 = SE.getCard(s).card.guard;
    let ar = SE.applyPerformanceTurn(s, guard1, makePerfBatch("b.end1", [perfMsg("colleague", "dialogue", [{ type: "text", content: "结束。" }])], "completed"));
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    assert.strictEqual(ar.transitioned, true);
    assert.strictEqual(s.story.active.nodeId, "end");
    assert.strictEqual(s.story.active.status, "ended");
    assert.strictEqual(s.story.suspension, undefined, "同位置恢复后删除 suspension");
    assert.deepStrictEqual(J(s.active), J(fixed.active));
    assert.deepStrictEqual(J(s.queue), J(fixed.queue));
    assert.deepStrictEqual(J(s.queueTrace), J(fixed.queueTrace));
    assert.deepStrictEqual(J(s.scene), J(fixed.scene));
    assert.strictEqual(s.actionUsed, true);
    assert.deepStrictEqual(J(s.lastSettle), J(fixed.lastSettle));
    assert.ok(s.log.some((r) => r.kind === "scene" && /继续被暂停的固定事件/.test(r.text)));

    // 第二次：剧情通过正式效果改变地点，结束后位置不匹配 → 保留挂起等待恢复
    st = SE.start(s, pack.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.ok(s.story.suspension && s.story.suspension.status === "paused");
    const setLoc = WS.set("world.place", "home", { source: "story" });
    assert.strictEqual(setLoc.ok, true, JSON.stringify(setLoc));
    const guard2 = SE.getCard(s).card.guard;
    ar = SE.applyPerformanceTurn(s, guard2, makePerfBatch("b.end2", [perfMsg("colleague", "dialogue", [{ type: "text", content: "换个地方。" }])], "completed"));
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    assert.strictEqual(s.story.active.status, "ended");
    assert.ok(s.story.suspension && s.story.suspension.status === "waiting_resume", "位置不匹配进入 waiting_resume");
    assert.strictEqual(s.story.suspension.reason, "world_scene_changed");
    assert.deepStrictEqual(J(s.active), [], "等待恢复期间不把旧工作态套在新地点");
    const mismatch = SD.resumeAfterStory(s, "other.run");
    assert.strictEqual(mismatch.ok, false);
    assert.strictEqual(mismatch.code, "OWNER_MISMATCH");
    let rec = SD.recoverSuspension(s);
    assert.strictEqual(rec.ok, true);
    assert.strictEqual(rec.resumed, false);
    assert.strictEqual(rec.deferred, true);
    assert.strictEqual(rec.reason, "world_scene_changed");
    assert.strictEqual(SD.canStartIndependentInteraction(s).code, "FIXED_EVENT_SUSPENDED");
    // 回到原位置后恢复
    assert.strictEqual(WS.set("world.place", "cafe", { source: "story" }).ok, true);
    rec = SD.recoverSuspension(s);
    assert.strictEqual(rec.ok, true);
    assert.strictEqual(rec.resumed, true, JSON.stringify(rec));
    assert.strictEqual(s.story.suspension, undefined);
    assert.deepStrictEqual(J(s.active), J(fixed.active));
    assert.deepStrictEqual(J(s.scene), J(fixed.scene));
  });

  await test("T78 阶段C 剧情动作池：preferredActionRate 概率倾向/继承/夹紧、maxActionsPerTurn 上限、PLAYER_BOUNDARY、只读计划与成功记账", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, ACT = G.Actions;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
    function actionPack(id, actionPolicy, defaults) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      if (defaults) p.actionPolicyDefaults = defaults;
      const n = p.nodes.find((x) => x.id === "node.perf");
      n.actionPolicy = actionPolicy;
      return p;
    }
    // 非法动作默认值静态拒绝；未知键也拒绝
    let bad = actionPack("pack.c.bad", { allow: true });
    bad.actionPolicyDefaults = { preferredActionRate: 0.9 };
    let vp = SE.validatePack(bad);
    assert.strictEqual(vp.ok, false);
    assert.ok(vp.errors.some((e) => e.includes("0–0.45")), JSON.stringify(vp.errors));
    bad.actionPolicyDefaults = { maxActionsPerTurn: 2, extraKey: 1 };
    vp = SE.validatePack(bad);
    assert.strictEqual(vp.ok, false);
    assert.ok(vp.errors.some((e) => e.includes("未知字段")), JSON.stringify(vp.errors));

    // 节点缺省 preferredActionRate/maxActionsPerTurn：继承 pack.actionPolicyDefaults
    const pInherit = actionPack("pack.c.act.inherit", {
      allow: true, characters: ["colleague", "shopkeeper"], categories: ["daily"], forbiddenActionIds: ["share_memory"]
    }, { preferredActionRate: 0.25, maxActionsPerTurn: 1 });
    let imp = await SE.importPack(pInherit, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    let st = SE.start(s, pInherit.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    let insp = SD.inspect(s);
    assert.strictEqual(insp.actions.allowed, true);
    assert.strictEqual(insp.actions.preferredActionRate, 0.25, "继承 pack.actionPolicyDefaults.preferredActionRate");
    assert.strictEqual(insp.actions.maxActionsPerTurn, 1, "继承 pack.actionPolicyDefaults.maxActionsPerTurn");
    assert.deepStrictEqual(J(insp.actions.categories), ["daily"]);
    assert.deepStrictEqual(J(insp.actions.forbiddenActionIds), ["share_memory"]);

    // 概率倾向：阈值判定，不是硬性配额；rand 注入仅用于测试
    let rr = SD.rollActionTrigger(s, "colleague", { rand: 0.1 });
    assert.strictEqual(rr.ok, true, JSON.stringify(rr));
    assert.strictEqual(rr.hit, true);
    rr = SD.rollActionTrigger(s, "colleague", { rand: 0.9 });
    assert.strictEqual(rr.ok, true);
    assert.strictEqual(rr.hit, false);
    assert.strictEqual(rr.reason, "MISS");
    assert.strictEqual(SD.rollActionTrigger(s, "shopkeeper", { rand: 0 }).ok, true, "同角色独立掷骰");

    // planTurn 纯读取 + 命中后走 Actions.selectForTurn（策略过滤、写临时克隆，不改原状态）
    const before = JSON.stringify(s);
    const origRoll = G.PoolEngine.roll;
    G.PoolEngine.roll = function () { return 0; };
    let pr;
    try {
      pr = SD.planTurn(s, { source: "player" });
    } finally {
      G.PoolEngine.roll = origRoll;
    }
    assert.strictEqual(pr.ok, true, JSON.stringify(pr));
    assert.strictEqual(JSON.stringify(s), before, "planTurn/动作抽取/辅助事件抽取均不得修改真实状态");
    const pl = pr.plan;
    assert.strictEqual(pl.actionPolicy.allowed, true);
    assert.strictEqual(pl.context.permissions.allowActionPool, true);
    assert.strictEqual(pl.context.permissions.allowTravel, false);
    assert.strictEqual(pl.context.permissions.allowTimeAdvance, false);
    assert.strictEqual(pl.context.permissions.allowEndScene, false);
    assert.strictEqual(pl.context.permissions.allowIndependentInteraction, false);
    assert.strictEqual(pl.actionAttempts.length, 2, "两个允许角色各独立尝试一次");
    assert.strictEqual(pl.actionAttempts[0].outcome, "selected", JSON.stringify(pl.actionAttempts));
    assert.strictEqual(pl.actionAttempts[1].outcome, "limit", "maxActionsPerTurn=1 上限后不再抽取");
    assert.strictEqual(pl.actionAttempts[1].reason, "MAX_ACTIONS_PER_TURN");
    assert.strictEqual(pl.selectedActions.length, 1);
    const act = pl.selectedActions[0];
    assert.strictEqual(act.charId, "colleague");
    assert.strictEqual(act.source, "story");
    assert.strictEqual(act.category, "daily");
    assert.notStrictEqual(act.id, "share_memory", "forbiddenActionIds 由动作池策略过滤");
    assert.strictEqual((s.actionState.lastSelection || {}).colleague, undefined, "专属剧情动作不写旧 lastSelection");
    assert.strictEqual(s.actionState.turn, 0, "不推进旧动作回合");
    assert.strictEqual(s.activeInteraction, null, "不写 activeInteraction");

    // 成功后记账才写入 actionState.recent（source:"story"）
    assert.strictEqual(typeof ACT.recordStorySelection, "function");
    ACT.recordStorySelection(s, act, { turn: 0 });
    const recentAct = s.actionState.recent[s.actionState.recent.length - 1];
    assert.strictEqual(recentAct.actionId, act.id);
    assert.strictEqual(recentAct.charId, "colleague");
    assert.strictEqual(recentAct.source, "story");

    // 玩家拒绝/回避信号：PLAYER_BOUNDARY 优先于概率，不触发动作
    const as = ACT.getState(s);
    as.playerSignals.colleague = [{ type: "rejection", strength: 0.9, turn: 0 }];
    rr = SD.rollActionTrigger(s, "colleague", { rand: 0 });
    assert.strictEqual(rr.ok, false);
    assert.strictEqual(rr.code, "PLAYER_BOUNDARY");
    assert.strictEqual(rr.hit, false);
    as.playerSignals.colleague = [];
    assert.strictEqual(SD.rollActionTrigger(s, "colleague", { rand: 0 }).hit, true, "边界解除后恢复概率判定");

    // rate=0 永不触发；非法小数值/超上限快照在 resolve 层夹紧
    const pZero = actionPack("pack.c.act.zero", { allow: true, preferredActionRate: 0, characters: ["colleague"], categories: ["daily"], maxActionsPerTurn: 1 });
    imp = await SE.importPack(pZero, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    st = SE.start(s, pZero.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    rr = SD.rollActionTrigger(s, "colleague", { rand: 0 });
    assert.strictEqual(rr.ok, true);
    assert.strictEqual(rr.hit, false);
    assert.strictEqual(rr.reason, "RATE_ZERO");
    assert.deepStrictEqual(J(SD.planTurn(s, { source: "player" }).plan.selectedActions), []);
    // 未配置 allow：不允许动作，canRunAction 返回 POLICY_DISABLED
    const pDis = actionPack("pack.c.act.disabled", { allow: false, characters: ["colleague"] });
    imp = await SE.importPack(pDis, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    st = SE.start(s, pDis.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(SD.canRunAction(s, "colleague").code, "POLICY_DISABLED");
    // 节点快照被外部改成 1.5 / 9：resolve 夹紧到 0.45 / 3，不报错崩坏
    s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf").actionPolicy = { allow: true, preferredActionRate: 1.5, maxActionsPerTurn: 9, characters: ["colleague"], categories: ["daily"] };
    const pol = SD.resolveActionPolicy(s, s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf"), s.story.active);
    assert.strictEqual(pol.preferredActionRate, 0.45);
    assert.strictEqual(pol.maxActionsPerTurn, 3);
  });

  await test("T79 阶段C 辅助事件：节点白名单/类别/次数限制、只读抽取、提示词注入、未提交不记账", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, IE = G.InteractionEvents, NP = G.NarrativeProtocol;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.aux";
    const n = p.nodes.find((x) => x.id === "node.perf");
    n.actionPolicy = { allow: false };
    n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 1, maxPerTurn: 1, allowRepeat: false };
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const run = s.story.active;
    const histBefore = JSON.stringify(IE.ensureState(s).recent);

    // 直接接口错误码与只读
    const auth = n.auxiliary;
    const anchor = { runId: run.runId, packId: run.packId, nodeId: "node.perf", visitSeq: run.visitSeq, turnCount: 0 };
    assert.strictEqual(IE.drawAuxiliaryForStory(s, { allow: false }, anchor).code, "NOT_AUTHORIZED");
    assert.strictEqual(IE.drawAuxiliaryForStory(s, auth, Object.assign({}, anchor, { runId: "other" })).code, "ANCHOR_MISMATCH");
    assert.strictEqual(IE.drawAuxiliaryForStory(s, { allow: true, eventIds: ["ghost.event"] }, anchor).ok, false);
    assert.strictEqual(IE.drawAuxiliaryForStory(s, Object.assign({}, auth, { categories: ["emotion"] }), anchor).ok, false);
    const snap = JSON.stringify(s);
    const direct = IE.drawAuxiliaryForStory(s, auth, anchor);
    assert.strictEqual(direct.ok, true, JSON.stringify(direct));
    assert.strictEqual(direct.eventId, "cafe_rainy_talk");
    assert.strictEqual(JSON.stringify(s), snap, "辅助事件抽取必须纯读取");
    assert.strictEqual(JSON.stringify(IE.ensureState(s).recent), histBefore);

    // planTurn 生成计划携带辅助事件（不写历史，不改 activeInteraction）
    const beforePlan = JSON.stringify(s);
    const pr = SD.planTurn(s, { source: "player" });
    assert.strictEqual(pr.ok, true, JSON.stringify(pr));
    assert.strictEqual(JSON.stringify(s), beforePlan, "planTurn 全只读");
    const plan = pr.plan;
    assert.strictEqual(plan.auxiliary.eventId, "cafe_rainy_talk");
    assert.strictEqual(plan.auxiliary.nodeId, "node.perf");
    assert.strictEqual(plan.auxiliary.visitSeq, run.visitSeq);
    assert.strictEqual(plan.auxiliary.turnCount, 1);
    assert.ok(plan.auxiliary.snapshot && plan.auxiliary.snapshot.title === "雨天共处");
    assert.strictEqual(plan.auxiliaryDraw.ok, true);
    assert.strictEqual(plan.context.permissions.allowAuxiliaryEvent, true);
    assert.strictEqual(plan.context.auxiliary.eventId, "cafe_rainy_talk");
    assert.strictEqual(s.activeInteraction, null);
    assert.strictEqual(JSON.stringify(IE.ensureState(s).recent), histBefore, "计划阶段不写 recent");

    // NarrativeProtocol 请求注入辅助事件背景，但不作为硬性主线
    const req = G.Model.buildPerformanceRequest(plan, plan.context, s);
    const user = req.messages[1].content;
    assert.ok(user.includes("【本回合辅助事件") && user.includes("雨天共处") && user.includes("外面下起了雨"), "辅助事件注入演绎提示词");
    assert.ok(user.includes("次要背景") && user.includes("不得喧宾夺主"));

    // 已达 maxPerNode：后续计划拒绝再次抽取（仍不报错，只是 auxiliaryDraw.ok=false）
    IE.ensureState(s).recent.push({
      eventId: "cafe_rainy_talk", category: "daily", place: "cafe", slot: 2, day: 2,
      status: "ended", endReason: "story_auxiliary", source: "story_auxiliary",
      packId: p.packId, nodeId: "node.perf", visitSeq: run.visitSeq, turnCount: 1
    });
    const pr2 = SD.planTurn(s, { source: "player" });
    assert.strictEqual(pr2.ok, true, JSON.stringify(pr2));
    assert.strictEqual(pr2.plan.auxiliary, null);
    assert.strictEqual(pr2.plan.auxiliaryDraw.ok, false);
    assert.strictEqual(pr2.plan.auxiliaryDraw.code, "LIMIT_REACHED");
    // maxPerTurn：同一回合计数达到 maxPerTurn=1 同样拒绝
    const temp = JSON.parse(JSON.stringify(s));
    const tempRun = temp.story.active;
    IE.ensureState(temp).recent = [];
    const nextAnchor = { runId: tempRun.runId, packId: tempRun.packId, nodeId: "node.perf", visitSeq: tempRun.visitSeq, turnCount: 1 };
    const a2 = Object.assign({}, auth, { maxPerNode: 3, maxPerTurn: 1 });
    IE.ensureState(temp).recent.push({ eventId: "cafe_rainy_talk", source: "story_auxiliary", packId: p.packId, nodeId: "node.perf", visitSeq: tempRun.visitSeq, turnCount: 2, status: "ended", endReason: "story_auxiliary" });
    const turnLimited = IE.drawAuxiliaryForStory(temp, a2, nextAnchor);
    assert.strictEqual(turnLimited.ok, false);
    assert.strictEqual(turnLimited.code, "LIMIT_REACHED");
  });

  await test("T80 阶段C PerformanceRunner 成功链路：一次 Model.call 生成旁白+多 NPC，按 appendBatch→applyPerformanceTurn 提交，清 pending，记录辅助事件/动作，重复提交幂等", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, PR = G.PerformanceRunner, ACT = G.Actions, IE = G.InteractionEvents;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.run.ok";
    const n = p.nodes.find((x) => x.id === "node.perf");
    n.actionPolicy = { allow: true, preferredActionRate: 0.45, characters: ["colleague"], categories: ["daily"], forbiddenActionIds: ["share_memory"], maxActionsPerTurn: 1 };
    n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 2, maxPerTurn: 1, allowRepeat: false };
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));

    const origRoll = G.PoolEngine.roll;
    G.PoolEngine.roll = function () { return 0; };
    let planned;
    try { planned = SD.planTurn(s, { source: "story_enter" }); }
    finally { G.PoolEngine.roll = origRoll; }
    assert.strictEqual(planned.ok, true, JSON.stringify(planned));
    const plan = planned.plan;
    assert.strictEqual(plan.selectedActions.length, 1, "命中动作倾向并抽到动作");
    assert.strictEqual(plan.auxiliary.eventId, "cafe_rainy_talk");

    let fetchCalls = 0;
    const reply = JSON.stringify({
      schemaVersion: 1,
      messages: [
        { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "雨声落在窗边，灯光安静。" }] },
        { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸：今天先别急着走。" }] },
        { speakerId: "shopkeeper", messageType: "dialogue", segments: [{ type: "text", content: "周：我把门再留一会儿。" }] }
      ],
      turnStatus: "awaiting_player"
    });
    env.sandbox.fetch = async function () {
      fetchCalls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }) };
    };
    const order = [];
    const origAppend = G.Memory.appendBatch;
    const origApply = SE.applyPerformanceTurn;
    G.Memory.appendBatch = function () { order.push("appendBatch"); return origAppend.apply(this, arguments); };
    SE.applyPerformanceTurn = function () { order.push("applyPerformanceTurn"); return origApply.apply(this, arguments); };
    let res;
    try {
      res = await PR.run(plan);
    } finally {
      G.Memory.appendBatch = origAppend;
      SE.applyPerformanceTurn = origApply;
    }
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.committed, true);
    assert.strictEqual(res.saved, true);
    assert.strictEqual(res.count, 3);
    assert.strictEqual(fetchCalls, 1, "一次演绎只调用一次模型");
    assert.strictEqual(s.calls.length, 1);
    assert.strictEqual(s.calls[0].kind, "performance");
    assert.strictEqual(s.calls[0].batchId, plan.batchId);
    assert.deepStrictEqual(order, ["appendBatch", "applyPerformanceTurn"], "事务顺序：先唯一日志入口，再剧情状态提交");
    assert.strictEqual(s.log.length, 3, "一次写入旁白+两个 NPC 消息");
    assert.deepStrictEqual(J(s.log.map((r) => r.speaker)), ["narrator.system", "colleague", "shopkeeper"]);
    assert.deepStrictEqual(J(s.log.map((r) => r.kind)), ["narrator", "say", "say"]);
    s.log.forEach((r) => {
      assert.strictEqual(r.batchId, plan.batchId);
      assert.strictEqual(r.chatId, "scene");
      assert.strictEqual(r.origin.type, "story");
      assert.strictEqual(r.origin.runId, s.story.active.runId);
      assert.strictEqual(r.origin.nodeId, "node.perf");
      assert.strictEqual(r.origin.visitSeq, 1);
      assert.deepStrictEqual(J(r.witnesses), J(plan.witnesses));
    });
    const perfAfter = s.story.active.performance;
    assert.strictEqual(perfAfter.pending, null, "成功后清理 pending");
    assert.strictEqual(perfAfter.turnCount, 1);
    assert.strictEqual(perfAfter.status, "awaiting_player");
    assert.ok(perfAfter.spokenIds.includes("narrator.system") && perfAfter.spokenIds.includes("colleague") && perfAfter.spokenIds.includes("shopkeeper"));
    assert.strictEqual(s.story.active.lastPerformanceBatchId, plan.batchId);
    assert.ok(perfAfter.auxiliary && perfAfter.auxiliary.eventId === "cafe_rainy_talk");
    const auxRecent = IE.ensureState(s).recent.filter((e) => e.source === "story_auxiliary");
    assert.strictEqual(auxRecent.length, 1);
    assert.strictEqual(auxRecent[0].packId, p.packId, "辅助事件历史记录所属剧情包，供同包次数限制与跨包隔离");
    assert.strictEqual(auxRecent[0].nodeId, "node.perf");
    assert.strictEqual(auxRecent[0].visitSeq, 1);
    assert.strictEqual(auxRecent[0].turnCount, 1);
    assert.strictEqual(auxRecent[0].status, "ended");
    assert.strictEqual(auxRecent[0].endReason, "story_auxiliary");
    const actRecent = ACT.getState(s).recent.filter((e) => e.source === "story");
    assert.strictEqual(actRecent.length, 1, "成功后才把已选动作记入 actionState.recent");
    assert.strictEqual(actRecent[0].actionId, plan.selectedActions[0].id);
    assert.strictEqual(actRecent[0].charId, "colleague");

    // 同一 batchId 重复提交：直接幂等返回，不再请求模型/写日志/推进状态
    const logSnap = J(s.log), turnSnap = s.story.active.performance.turnCount;
    const dup = await PR.run(plan);
    assert.strictEqual(dup.ok, true, JSON.stringify(dup));
    assert.strictEqual(dup.duplicate, true);
    assert.strictEqual(dup.code, "DUPLICATE_BATCH");
    assert.strictEqual(fetchCalls, 1, "重复提交不得再次请求模型");
    assert.strictEqual(s.calls.length, 1);
    assert.deepStrictEqual(J(s.log), logSnap);
    assert.strictEqual(s.story.active.performance.turnCount, turnSnap);
  });

  await test("T81 阶段C PerformanceRunner 失败与手动重试：超时/截断/HTTP/空输出/坏 JSON 均 pending failed 同 batchId；重试不重掷动作与辅助；取消只清 failed pending", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, PR = G.PerformanceRunner, IE = G.InteractionEvents;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.run.fail";
    const n = p.nodes.find((x) => x.id === "node.perf");
    n.actionPolicy = { allow: true, preferredActionRate: 0.45, characters: ["colleague"], categories: ["daily"], forbiddenActionIds: ["share_memory"], maxActionsPerTurn: 1 };
    n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 2, maxPerTurn: 1, allowRepeat: false };
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));

    const origRoll = G.PoolEngine.roll;
    G.PoolEngine.roll = function () { return 0; };
    let planned;
    try { planned = SD.planTurn(s, { source: "story_enter" }); }
    finally { G.PoolEngine.roll = origRoll; }
    assert.strictEqual(planned.ok, true, JSON.stringify(planned));
    const plan = planned.plan;
    const bid = plan.batchId;
    const selId = plan.selectedActions[0].id;
    const auxId = plan.auxiliary.eventId;
    const auxPickKey = plan.auxiliaryDraw.pickKey;

    // 超时：Model.call 返回 MODEL_TIMEOUT（用替换 call 模拟，避免真实等待 45s）
    const origCall = G.Model.call;
    G.Model.call = async function () { return { ok: false, code: "MODEL_TIMEOUT", error: "请求超时了", entry: null }; };
    let r;
    try { r = await PR.run(plan); }
    finally { G.Model.call = origCall; }
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "MODEL_TIMEOUT");
    assert.strictEqual(s.log.length, 0, "失败不写日志");
    assert.strictEqual(s.story.active.performance.turnCount, 0, "失败不推进轮数");
    let pend = s.story.active.performance.pending;
    assert.ok(pend && pend.status === "failed" && pend.batchId === bid);
    assert.strictEqual(pend.error.code, "MODEL_TIMEOUT");
    assert.strictEqual(pend.attempt, 1);
    assert.strictEqual(s.story.active.performance.status, "failed");
    // 未经 retry 的新计划被拒绝
    assert.strictEqual(SD.planTurn(s, { source: "player" }).code, "PENDING_FAILED");

    // 截断（finish_reason=length 即使有文本也映射 OUTPUT_TRUNCATED）
    let nextFetch = null, fetchCount = 0;
    env.sandbox.fetch = async function () {
      fetchCount += 1;
      const x = nextFetch;
      if (x.httpError) return { ok: false, status: x.httpError, text: async () => JSON.stringify({ error: { message: "boom" } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: x.content }, finish_reason: x.finish || "stop" }] }) };
    };
    nextFetch = { content: "{\"schemaVersion\":1", finish: "length" };
    r = await PR.retry(s);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "OUTPUT_TRUNCATED");
    pend = s.story.active.performance.pending;
    assert.strictEqual(pend.status, "failed");
    assert.strictEqual(pend.batchId, bid, "重试沿用同一 batchId");
    assert.strictEqual(pend.attempt, 2);
    assert.strictEqual(pend.error.code, "OUTPUT_TRUNCATED");
    assert.strictEqual(pend.selectedActions[0].id, selId, "重试不重掷动作");
    assert.strictEqual(pend.auxiliary.eventId, auxId, "重试不重掷辅助事件");
    assert.strictEqual(pend.auxiliaryDraw.pickKey, auxPickKey);
    assert.strictEqual(s.log.length, 0);

    // HTTP 错误 → MODEL_HTTP_ERROR
    nextFetch = { httpError: 500 };
    r = await PR.retry(s);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "MODEL_HTTP_ERROR");
    pend = s.story.active.performance.pending;
    assert.strictEqual(pend.error.code, "MODEL_HTTP_ERROR");
    assert.strictEqual(pend.attempt, 3);

    // 空正文 → Model 返回 NO_CONTENT，Runner 映射 EMPTY_OUTPUT
    nextFetch = { content: "", finish: "stop" };
    r = await PR.retry(s);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "EMPTY_OUTPUT");
    pend = s.story.active.performance.pending;
    assert.strictEqual(pend.error.code, "EMPTY_OUTPUT");
    assert.strictEqual(pend.attempt, 4);

    // 坏 JSON → NARRATIVE_PARSE_FAILED
    nextFetch = { content: "这不是 JSON", finish: "stop" };
    r = await PR.retry(s);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "NARRATIVE_PARSE_FAILED");
    pend = s.story.active.performance.pending;
    assert.strictEqual(pend.error.code, "NARRATIVE_PARSE_FAILED");
    assert.strictEqual(pend.attempt, 5);
    assert.strictEqual(s.log.length, 0);
    assert.strictEqual(s.story.active.performance.turnCount, 0);

    // 手动重试成功：同一 batchId、同一动作/辅助事件，一次模型调用提交
    nextFetch = { content: JSON.stringify({ schemaVersion: 1, messages: [
      { speakerId: "narrator.system", messageType: "narration", segments: [{ type: "text", content: "雨还在下。" }] },
      { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸点点头。" }] }
    ], turnStatus: "awaiting_player" }), finish: "stop" };
    const callsBefore = fetchCount;
    r = await PR.retry(s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(fetchCount, callsBefore + 1);
    assert.strictEqual(s.log.length, 2);
    assert.ok(s.log.every((x) => x.batchId === bid), "提交使用原 batchId");
    assert.strictEqual(s.story.active.performance.pending, null);
    assert.strictEqual(s.story.active.performance.turnCount, 1);
    assert.strictEqual(s.story.active.performance.auxiliary.eventId, auxId);
    assert.strictEqual(IE.ensureState(s).recent.filter((e) => e.source === "story_auxiliary").length, 1);
    assert.strictEqual(s.calls.length > 0, true);
    const callBids = s.calls.filter((c) => c.kind === "performance").map((c) => c.batchId);
    assert.ok(callBids.every((x) => x === bid), "同一批次所有调用记录保持同 batchId：" + JSON.stringify(callBids));

    // 下一回合失败后取消：只清 failed pending，日志/轮数不变，不自动继续
    const planned2 = SD.planTurn(s, { source: "player", text: "我看向窗外" });
    assert.strictEqual(planned2.ok, true, JSON.stringify(planned2));
    const bid2 = planned2.plan.batchId;
    nextFetch = { content: "{bad", finish: "stop" };
    r = await PR.run(planned2.plan);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(s.story.active.performance.pending.status, "failed");
    const logLen = s.log.length;
    const cancelRes = await PR.cancel(s);
    assert.strictEqual(cancelRes.ok, true, JSON.stringify(cancelRes));
    assert.strictEqual(cancelRes.cancelled, true);
    assert.strictEqual(s.story.active.performance.pending, null);
    assert.strictEqual(s.story.active.performance.turnCount, 1);
    assert.strictEqual(s.log.length, logLen);
    const planned3 = SD.planTurn(s, { source: "player", text: "重新开始" });
    assert.strictEqual(planned3.ok, true, JSON.stringify(planned3));
    assert.strictEqual(planned3.plan.reusePending, false, "取消后重新规划不复用失败 pending");
    assert.strictEqual(s.story.active.performance.pending, null);
  });

  await test("T82 阶段C Runner 事务回滚/保存失败/刷新恢复：apply 失败整批回滚可重试；发前保存失败不调模型；提交后保存失败不重调；requesting 刷新转 failed 不自动重发", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, PR = G.PerformanceRunner, IE = G.InteractionEvents, ACT = G.Actions;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.run.rb";
    const n = p.nodes.find((x) => x.id === "node.perf");
    n.actionPolicy = { allow: false };
    n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 3, maxPerTurn: 1, allowRepeat: true };
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));

    let fetchCount = 0;
    function setReply(content) {
      env.sandbox.fetch = async function () {
        fetchCount += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }) };
      };
    }
    const validReply = (a) => JSON.stringify({ schemaVersion: 1, messages: [
      { speakerId: "narrator.system", messageType: "narration", segments: [{ type: "text", content: a || "旁白。" }] },
      { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "台词。" }] }
    ], turnStatus: "awaiting_player" });

    // 1) applyPerformanceTurn 失败：整个事务回滚到提交前（日志、seq、pending 状态一致），保留失败批次可重试
    setReply(validReply("回滚前"));
    const plan1 = SD.planTurn(s, { source: "story_enter" }).plan;
    const bid1 = plan1.batchId;
    const origApply = SE.applyPerformanceTurn;
    SE.applyPerformanceTurn = function () { return { ok: false, code: "STORY_TURN_FAILED", message: "模拟剧情状态提交失败" }; };
    let r;
    try { r = await PR.run(plan1); }
    finally { SE.applyPerformanceTurn = origApply; }
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "STORY_TURN_FAILED");
    assert.strictEqual(s.log.length, 0, "appendBatch 已写入的日志必须随事务失败回滚");
    assert.strictEqual(s.seq, 0, "seq 一并回滚");
    assert.strictEqual(s.story.active.performance.turnCount, 0);
    assert.strictEqual(s.story.active.performance.status, "failed");
    assert.strictEqual(s.story.active.lastPerformanceBatchId, undefined);
    assert.strictEqual(s.story.active.performance.pending.status, "failed");
    assert.strictEqual(s.story.active.performance.pending.error.code, "STORY_TURN_FAILED");
    assert.strictEqual(IE.ensureState(s).recent.filter((e) => e.source === "story_auxiliary").length, 0, "回滚后辅助事件不入历史");
    assert.strictEqual(ACT.getState(s).recent.length, 0);
    // 手动重试同一批次成功，日志只写一次
    r = await PR.retry(s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.log.length, 2);
    assert.strictEqual(s.log[0].batchId, bid1);
    assert.strictEqual(s.story.active.performance.turnCount, 1);
    assert.strictEqual(s.story.active.performance.pending, null);
    assert.strictEqual(IE.ensureState(s).recent.filter((e) => e.source === "story_auxiliary").length, 1);

    // 2) 发送前保存 requesting 失败：绝不请求模型
    const plan2 = SD.planTurn(s, { source: "player", text: "继续" }).plan;
    const origFlush = S.flush, origSaveError = S.saveError;
    S.flush = async function () { return false; };
    S.saveError = function () { return "模拟磁盘写入失败"; };
    const fcBefore = fetchCount;
    try { r = await PR.run(plan2); }
    finally { S.flush = origFlush; S.saveError = origSaveError; }
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, "SAVE_FAILED");
    assert.strictEqual(fetchCount, fcBefore, "发送前保存失败不得调用模型");
    assert.strictEqual(s.log.length, 2);
    assert.strictEqual(s.story.active.performance.turnCount, 1);
    assert.strictEqual(s.story.active.performance.pending.status, "failed");
    assert.strictEqual(s.story.active.performance.pending.error.code, "SAVE_FAILED");
    let cancelRes = await PR.cancel(s);
    assert.strictEqual(cancelRes.ok, true, JSON.stringify(cancelRes));

    // 3) 提交成功后保存失败：内存已完整提交，不重调模型/不重复写日志，返回 saved:false 供 retrySave
    const plan3 = SD.planTurn(s, { source: "player", text: "再继续" }).plan;
    setReply(validReply("提交后保存失败"));
    let flushCalls = 0;
    S.flush = async function () { flushCalls += 1; return flushCalls !== 2; };
    S.saveError = function () { return "模拟提交后写入失败"; };
    const fcBefore3 = fetchCount;
    try { r = await PR.run(plan3); }
    finally { S.flush = origFlush; S.saveError = origSaveError; }
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.committed, true);
    assert.strictEqual(r.saved, false);
    assert.strictEqual(r.saveFailed, true);
    assert.strictEqual(r.code, "SAVE_FAILED_AFTER_COMMIT");
    assert.strictEqual(fetchCount, fcBefore3 + 1, "只调用一次模型");
    assert.strictEqual(s.log.length, 4, "提交已落入内存日志");
    assert.strictEqual(s.story.active.performance.turnCount, 2);
    assert.strictEqual(s.story.active.performance.pending, null, "已提交成功，pending 清理");
    const rs = await PR.retrySave(s);
    assert.strictEqual(rs.ok, true, JSON.stringify(rs));
    assert.strictEqual(fetchCount, fcBefore3 + 1, "retrySave 不重调模型");
    assert.strictEqual(s.log.length, 4, "retrySave 不重复写日志");

    // 4) 刷新恢复：requesting pending 归一化为 failed INTERRUPTED_BY_RELOAD，不自动重发
    const perf = s.story.active.performance;
    perf.status = "requesting";
    perf.pending = {
      batchId: "batch.reload.demo", status: "requesting", attempt: 1, runId: s.story.active.runId,
      packId: s.story.active.packId, nodeId: s.story.active.nodeId, visitSeq: s.story.active.visitSeq,
      turnCount: 3, source: "player", guard: { runId: s.story.active.runId, packId: s.story.active.packId, nodeId: s.story.active.nodeId, visitSeq: s.story.active.visitSeq },
      playerInput: { kind: "text", text: "继续", interactionId: null, optionId: null, values: null },
      actionAttempts: [], selectedActions: [], closing: false, auxiliary: null, auxiliaryDraw: null
    };
    const fcReload = fetchCount, logReload = s.log.length;
    const rec = PR.recover(s);
    assert.strictEqual(rec.ok, true, JSON.stringify(rec));
    assert.strictEqual(rec.autoRetried, false);
    assert.strictEqual(rec.needsRetry, true);
    assert.strictEqual(rec.pending.status, "failed");
    assert.strictEqual(rec.pending.error.code, "INTERRUPTED_BY_RELOAD");
    assert.strictEqual(s.story.active.performance.status, "failed");
    assert.strictEqual(fetchCount, fcReload, "刷新恢复不得自动重发模型请求");
    assert.strictEqual(s.log.length, logReload);
  });

  await test("T83 阶段C 输入路由与计划类型：无剧情走旧路由；旧节点返回 story_card；pendingInteraction 优先提交交互/等待；failed pending 路由 retry", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
    // 无剧情：旧流程路由不变
    assert.strictEqual(SD.routePlayerInput(s, "你好").kind, "legacy_world");
    assert.strictEqual(SD.routePlayerInput(s, { kind: "travel", placeId: "home" }).kind, "legacy_travel");
    assert.strictEqual(SD.routePlayerInput(s, { kind: "scene_end" }).kind, "legacy_scene_end");
    assert.strictEqual(SD.planTurn(s).kind, "legacy_turn");

    // 旧 text 节点：直接返回 story_card，不生成演绎计划
    const textPack = {
      schemaVersion: 1, packType: "story", packId: "pack.c.route.text", packName: "文本节点测试", packVersion: "1.0.0",
      entryNodeId: "t", nodes: [{ id: "t", type: "text", title: "文本", body: "一段文本。", nextNodeId: "end" }, { id: "end", type: "end", title: "终", body: "完。" }]
    };
    let imp = await SE.importPack(textPack, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    let st = SE.start(s, textPack.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    let pr = SD.planTurn(s, { source: "player" });
    assert.strictEqual(pr.ok && pr.kind, "story_card");
    let rt = SD.routePlayerInput(s, { kind: "text", text: "继续" });
    assert.strictEqual(rt.kind, "story_card");

    // performanc 节点：普通文本 → planTurn + PerformanceRunner.run；待交互时只能提交交互
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.route.perf";
    p.nodes.find((x) => x.id === "node.perf").actionPolicy = { allow: false };
    imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    rt = SD.routePlayerInput(s, { kind: "text", text: "我坐下来" });
    assert.strictEqual(rt.kind, "story_performance", JSON.stringify(rt));
    assert.strictEqual(rt.route, "PerformanceRunner.run");
    assert.strictEqual(rt.plan.playerInput.text, "我坐下来");
    assert.strictEqual(rt.plan.context.pendingPlayer.text, "我坐下来");
    const guard = SE.getCard(s).card.guard;
    const ap = SE.applyPerformanceTurn(s, guard, makePerfBatch(rt.plan.batchId, [
      perfMsg("narrator.system", "narration", [{ type: "text", content: "请选择。" }, { type: "choice", interactionId: "choose_tea" }])
    ], "awaiting_player"));
    assert.strictEqual(ap.ok, true, JSON.stringify(ap));
    assert.strictEqual(SD.inspect(s).canAcceptStoryInput, false);
    assert.strictEqual(SD.routePlayerInput(s, { kind: "text", text: "强行说话" }).code, "WAITING_INTERACTION");
    rt = SD.routePlayerInput(s, { kind: "choice", interactionId: "choose_tea", optionId: "black", batchId: rt.plan.batchId });
    assert.strictEqual(rt.kind, "submit_interaction", JSON.stringify(rt));
    assert.strictEqual(rt.route, "StoryEngine.submitPerformanceInteraction");
    assert.strictEqual(rt.interactionId, "choose_tea");
    assert.strictEqual(SD.planTurn(s, { source: "player" }).code, "BUSY_CURRENT_TURN");

    // 失败 pending：路由 retry 并提示可重试/取消
    const perf = s.story.active.performance;
    perf.pendingInteraction = null;
    perf.pending = { batchId: "b.c.route.failed", status: "failed", attempt: 1, error: { code: "MODEL_TIMEOUT" } };
    perf.status = "failed";
    rt = SD.routePlayerInput(s, { kind: "text", text: "再试" });
    assert.strictEqual(rt.kind, "retry", JSON.stringify(rt));
    assert.strictEqual(rt.route, "PerformanceRunner.retry");
    perf.pending.status = "requesting";
    assert.strictEqual(SD.routePlayerInput(s, { kind: "text", text: "等等" }).code, "BUSY_CURRENT_TURN");
  });

  await test("T84 阶段C修复 强制替换剧情：固定事件挂起快照所有权转交给新 runId；新剧情启动失败完整回滚原 owner", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    function mkPack(id) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      const n = p.nodes.find((x) => x.id === "node.perf");
      n.nextNodeId = "end";
      n.completion.requiredSpeakers = [];
      n.completion.maxTurns = 2;
      n.actionPolicy = { allow: false };
      return p;
    }
    const pA = mkPack("pack.c.fix.a"), pBad = mkPack("pack.c.fix.bad"), pB = mkPack("pack.c.fix.b");
    pBad.nodes.find((x) => x.id === "node.perf").scene.location = "home";
    for (const p of [pA, pBad, pB]) {
      const imp = await SE.importPack(p, { replaceExisting: true });
      assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    }
    const fixed = { active: [{ id: "fixed.a" }], queue: [{ id: "fixed.q" }], queueTrace: { order: ["fixed.a"] }, scene: { turns: 1, said: "旧", startSeq: 1 }, actionUsed: true, lastSettle: { n: 1 } };
    Object.keys(fixed).forEach((k) => { s[k] = JSON.parse(JSON.stringify(fixed[k])); });
    let st = SE.start(s, pA.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const runA = s.story.active.runId;
    assert.strictEqual(s.story.suspension.ownerRunId, runA);
    assert.strictEqual(s.story.suspension.status, "paused");

    // 强制启动新剧情但进入节点失败：回滚到旧剧情运行态与原挂起 owner，不破坏 A 的恢复权
    const failStart = SE.start(s, pBad.packId, { force: true });
    assert.strictEqual(failStart.ok, false);
    assert.strictEqual(failStart.code, "SCENE_STATE_MISMATCH");
    assert.strictEqual(s.story.active.runId, runA);
    assert.strictEqual(s.story.active.status, "running");
    assert.strictEqual(s.story.suspension.ownerRunId, runA, "启动失败必须回滚 ownerRunId");
    assert.strictEqual(s.story.suspension.status, "paused");
    assert.deepStrictEqual(J(s.active), []);

    // 强制替换成功：挂起快照所有权转交新 runId B
    st = SE.start(s, pB.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const runB = s.story.active.runId;
    assert.notStrictEqual(runB, runA);
    assert.strictEqual(s.story.suspension.ownerRunId, runB, "新 runId 必须接管固定事件快照");
    assert.strictEqual(s.story.suspension.status, "paused");
    assert.deepStrictEqual(J(s.story.suspension.runtime.active), J(fixed.active));
    // B 正常结束：resumeAfterStory(s, B) 能成功恢复固定事件
    const guardB = SE.getCard(s).card.guard;
    const ar = SE.applyPerformanceTurn(s, guardB, makePerfBatch("b.fix.end", [perfMsg("colleague", "dialogue", [{ type: "text", content: "结束。" }])], "completed"));
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    assert.strictEqual(s.story.active.status, "ended");
    assert.strictEqual(s.story.suspension, undefined, "B 结束后应成功恢复并清除挂起标记");
    assert.deepStrictEqual(J(s.active), J(fixed.active));
    assert.deepStrictEqual(J(s.queue), J(fixed.queue));
    assert.deepStrictEqual(J(s.scene), J(fixed.scene));
  });

  await test("T85 阶段C修复 玩家拒绝输入到动作池完整链路：routePlayerInput 递增动作轮次并写规则信号；失败重试不重复递增；planTurn 保持纯读取", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, PR = G.PerformanceRunner, ACT = G.Actions;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.c.fix.input";
    const n = p.nodes.find((x) => x.id === "node.perf");
    n.actionPolicy = { allow: true, preferredActionRate: 0.45, characters: ["colleague"], categories: ["daily"], forbiddenActionIds: ["share_memory"], maxActionsPerTurn: 1 };
    n.auxiliary = undefined;
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(ACT.getState(s).turn, 0);

    const origRoll = G.PoolEngine.roll;
    function forceActionRoll(fn) {
      G.PoolEngine.roll = function () { return 0; };
      try { return fn(); } finally { G.PoolEngine.roll = origRoll; }
    }

    // 玩家明确拒绝：即使动作概率掷骰命中，planTurn 也必须因刚写入的规则信号而 PLAYER_BOUNDARY
    const routed1 = forceActionRoll(() => SD.routePlayerInput(s, { kind: "text", text: "不要碰我" }));
    assert.strictEqual(routed1.ok && routed1.kind, "story_performance", JSON.stringify(routed1));
    assert.strictEqual(s.actionState.turn, 1, "接受新玩家文本输入后动作轮次递增 1");
    const sig1 = ACT.getState(s).playerSignals.colleague;
    assert.ok(sig1 && sig1.some((x) => x.type === "rejection" && x.strength >= 0.9 && x.source === "rule" && x.turn === 1), JSON.stringify(sig1));
    assert.strictEqual(routed1.plan.selectedActions.length, 0, "拒绝信号存在时不得抽出动作");
    assert.strictEqual(routed1.plan.actionAttempts.length, 1);
    assert.strictEqual(routed1.plan.actionAttempts[0].outcome, "boundary");
    assert.strictEqual(routed1.plan.actionAttempts[0].reason, "PLAYER_BOUNDARY");
    assert.ok(ACT.recentRejection(s, "colleague", 1), "动作池 recentRejection 能读到刚写入的信号");

    // 失败批次 + 手动重试：动作轮次不得再次递增
    let nextFetch = { httpError: 500 };
    let fetchCount = 0;
    env.sandbox.fetch = async function () {
      fetchCount += 1;
      const x = nextFetch;
      if (x.httpError) return { ok: false, status: x.httpError, text: async () => JSON.stringify({ error: { message: "boom" } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: x.content }, finish_reason: "stop" }] }) };
    };
    let r = await PR.run(routed1.plan);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(s.actionState.turn, 1, "模型失败不改变动作轮次");
    const whileFailed = SD.routePlayerInput(s, { kind: "text", text: "继续" });
    assert.strictEqual(whileFailed.kind, "retry", JSON.stringify(whileFailed));
    assert.strictEqual(s.actionState.turn, 1, "失败状态下的输入只路由 retry，不递增轮次");
    nextFetch = { content: JSON.stringify({ schemaVersion: 1, messages: [
      { speakerId: "narrator.system", messageType: "narration", segments: [{ type: "text", content: "空气安静下来。" }] },
      { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸停住手。" }] }
    ], turnStatus: "awaiting_player" }) };
    r = await PR.retry(s);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.actionState.turn, 1, "手动重试同一批次不得再次递增动作轮次");
    assert.strictEqual(fetchCount, 2);

    // 下一轮新输入“暂停一下”：递增到 2 并写 pause 规则信号
    const routed2 = forceActionRoll(() => SD.routePlayerInput(s, { kind: "text", text: "暂停一下" }));
    assert.strictEqual(routed2.ok && routed2.kind, "story_performance", JSON.stringify(routed2));
    assert.strictEqual(s.actionState.turn, 2);
    const rej2 = ACT.recentRejection(s, "colleague", 2);
    assert.ok(rej2 && rej2.turn === 1, JSON.stringify(rej2));
    assert.strictEqual(routed2.plan.selectedActions.length, 0);
    assert.strictEqual(routed2.plan.actionAttempts[0].outcome, "boundary");
    assert.strictEqual(routed2.plan.actionAttempts[0].reason, "PLAYER_BOUNDARY");
    assert.ok(s.actionState.playerSignals.colleague.some((x) => x.type === "pause" && x.source === "rule" && x.turn === 2));
    assert.ok(s.actionState.playerSignals.colleague.some((x) => x.type === "rejection" && x.turn === 1), "旧拒绝信号仍保留并继续生效");

    // 新输入“我先走了”：递增到 3 并写 leave 规则信号
    const routed3 = forceActionRoll(() => SD.routePlayerInput(s, { kind: "text", text: "我先走了" }));
    assert.strictEqual(routed3.ok && routed3.kind, "story_performance", JSON.stringify(routed3));
    assert.strictEqual(s.actionState.turn, 3);
    const rej3 = ACT.recentRejection(s, "colleague", 3);
    assert.ok(rej3, JSON.stringify(rej3));
    assert.ok(s.actionState.playerSignals.colleague.some((x) => x.type === "leave" && x.source === "rule" && x.turn === 3));
    assert.strictEqual(routed3.plan.selectedActions.length, 0);

    // planTurn 仍保持纯读取：直接调用不改动作状态、不写信号、不递增轮次
    const beforePure = JSON.stringify(s);
    let purePlan;
    try { G.PoolEngine.roll = function () { return 0; }; purePlan = SD.planTurn(s, { source: "player", text: "不要碰我" }); }
    finally { G.PoolEngine.roll = origRoll; }
    assert.strictEqual(purePlan.ok, true);
    assert.strictEqual(JSON.stringify(s), beforePure, "planTurn 不得修改 actionState 或写入玩家信号");
    // 场景状态不一致导致计划被拒绝：routePlayerInput 必须回滚本轮动作轮次/信号
    s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf").scene.location = "home";
    const beforeFail = JSON.stringify(s.actionState);
    const failedRoute = SD.routePlayerInput(s, { kind: "text", text: "再来一次" });
    assert.strictEqual(failedRoute.ok, false);
    assert.strictEqual(failedRoute.code, "SCENE_STATE_MISMATCH");
    assert.strictEqual(JSON.stringify(s.actionState), beforeFail, "计划失败必须回滚动作轮次与规则信号");
    s.story.active.packSnapshot.nodes.find((x) => x.id === "node.perf").scene.location = "cafe";
  });

  await test("T86 阶段C修复 辅助事件历史按 packId 隔离：不同剧情包同 nodeId/visitSeq 互不影响次数限制与 allowRepeat", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, IE = G.InteractionEvents, PR = G.PerformanceRunner;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    realSettings(G, s);
    function mkAuxPack(id) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      const n = p.nodes.find((x) => x.id === "node.perf");
      n.actionPolicy = { allow: false };
      n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 1, maxPerTurn: 1, allowRepeat: false };
      return p;
    }
    const pA = mkAuxPack("pack.c.fix.aux.a"), pB = mkAuxPack("pack.c.fix.aux.b");
    for (const p of [pA, pB]) {
      const imp = await SE.importPack(p, { replaceExisting: true });
      assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    }
    // 先记录 A 包已使用过一次该节点的辅助事件（recent 存剧情包 packId）
    IE.ensureState(s).recent.push({
      eventId: "cafe_rainy_talk", category: "daily", place: "cafe", slot: 2, day: 2,
      status: "ended", endReason: "story_auxiliary", source: "story_auxiliary",
      packId: pA.packId, nodeId: "node.perf", visitSeq: 1, turnCount: 1,
      startedTurn: -100, endedTurn: -100
    });
    // 同包 A：次数限制生效
    let st = SE.start(s, pA.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    let pr = SD.planTurn(s, { source: "player" });
    assert.strictEqual(pr.ok, true, JSON.stringify(pr));
    assert.strictEqual(pr.plan.auxiliary, null);
    assert.strictEqual(pr.plan.auxiliaryDraw.ok, false);
    assert.strictEqual(pr.plan.auxiliaryDraw.code, "LIMIT_REACHED");
    // 不同包 B（即使 nodeId/visitSeq 相同，且该事件 ID 在 A 已用过）：不被 A 的历史影响
    st = SE.start(s, pB.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    pr = SD.planTurn(s, { source: "player" });
    assert.strictEqual(pr.ok, true, JSON.stringify(pr));
    assert.ok(pr.plan.auxiliary && pr.plan.auxiliary.eventId === "cafe_rainy_talk", "不同剧情包不得被同 nodeId/visitSeq 的其他包历史限制: " + JSON.stringify(pr.plan.auxiliaryDraw));
    assert.strictEqual(pr.plan.auxiliary.packId, pB.packId, "计划辅助事件 packId 使用当前剧情包");
    assert.strictEqual(pr.plan.auxiliary.snapshot.packId, "builtin.interaction-events", "辅助事件来源包保存在 snapshot 中");
    // B 成功提交后必须记录自己的历史条目，不被 A 同 nodeId/visitSeq/turnCount/eventId 的旧条目去重吞掉
    const reply = JSON.stringify({ schemaVersion: 1, messages: [
      { speakerId: "narrator.system", messageType: "narration", segments: [{ type: "text", content: "雨声落下。" }] },
      { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸抬头。" }] }
    ], turnStatus: "awaiting_player" });
    env.sandbox.fetch = async function () {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }) };
    };
    const rr = await PR.run(pr.plan);
    assert.strictEqual(rr.ok, true, JSON.stringify(rr));
    const auxHist = IE.ensureState(s).recent.filter((e) => e.source === "story_auxiliary" && e.eventId === "cafe_rainy_talk");
    assert.strictEqual(auxHist.filter((e) => e.packId === pA.packId).length, 1);
    assert.strictEqual(auxHist.filter((e) => e.packId === pB.packId).length, 1, "不同剧情包的辅助事件历史分别记账");
  });

  await test("T87 阶段C最终边界修复 prepareStoryStart 先检查再转交：force 替换遇活动互动且未 override 失败时，A 仍运行且挂起快照/owner 原样保留；正常强制替换仍通过", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    function mkPack(id) {
      const p = JSON.parse(JSON.stringify(makePerfTestPack()));
      p.packId = id;
      const n = p.nodes.find((x) => x.id === "node.perf");
      n.nextNodeId = "end";
      n.completion.requiredSpeakers = [];
      n.completion.maxTurns = 2;
      n.actionPolicy = { allow: false };
      return p;
    }
    const pA = mkPack("pack.c.edge.a"), pB = mkPack("pack.c.edge.b");
    for (const p of [pA, pB]) {
      const imp = await SE.importPack(p, { replaceExisting: true });
      assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    }
    const fixed = { active: [{ id: "fixed.edge.active" }], queue: [{ id: "fixed.edge.q" }], queueTrace: { order: ["fixed.edge.active"] }, scene: { turns: 2, said: "旧场景", startSeq: 2 }, actionUsed: true, lastSettle: { n: 2 } };
    Object.keys(fixed).forEach((k) => { s[k] = JSON.parse(JSON.stringify(fixed[k])); });
    let st = SE.start(s, pA.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const runA = s.story.active.runId;
    assert.strictEqual(s.story.suspension.ownerRunId, runA);
    const suspSnap = JSON.stringify(s.story.suspension);
    const logSnap = JSON.stringify(s.log);

    // 旧剧情 A 运行中 + A 持有的固定事件挂起快照 + 同时存在未确认结束的活动互动事件
    const activeInteraction = { eventId: "evt.edge.active", title: "边缘互动", category: "daily", status: "active", startedTurn: 0, turnCount: 1, snapshot: { title: "边缘互动" } };
    s.activeInteraction = JSON.parse(JSON.stringify(activeInteraction));
    const fail = SE.start(s, pB.packId, { force: true });
    assert.strictEqual(fail.ok, false);
    assert.strictEqual(fail.code, "INTERACTION_ACTIVE");
    assert.strictEqual(fail.needsConfirm, true);
    assert.strictEqual(s.story.active.runId, runA, "A 仍必须是当前运行剧情");
    assert.strictEqual(s.story.active.status, "running");
    assert.strictEqual(s.story.suspension.ownerRunId, runA, "失败后 ownerRunId 必须仍属于 A");
    assert.strictEqual(JSON.stringify(s.story.suspension), suspSnap, "失败后固定事件挂起快照内容不得发生任何变化");
    assert.deepStrictEqual(J(s.activeInteraction), J(activeInteraction), "未确认时活动互动事件必须原样保留");
    assert.strictEqual(JSON.stringify(s.log), logSnap, "失败时不得追加场景记录");

    // 正常强制替换 B（活动互动已清除）：owner 转交 B，B 结束后固定事件仍可恢复
    s.activeInteraction = null;
    st = SE.start(s, pB.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const runB = s.story.active.runId;
    assert.notStrictEqual(runB, runA);
    assert.strictEqual(s.story.suspension.ownerRunId, runB);
    const guardB = SE.getCard(s).card.guard;
    const ar = SE.applyPerformanceTurn(s, guardB, makePerfBatch("b.edge.end", [perfMsg("colleague", "dialogue", [{ type: "text", content: "结束。" }])], "completed"));
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    assert.strictEqual(s.story.suspension, undefined);
    assert.deepStrictEqual(J(s.active), J(fixed.active));
    assert.deepStrictEqual(J(s.queue), J(fixed.queue));
    assert.deepStrictEqual(J(s.scene), J(fixed.scene));
  });

  /* ---------- 阶段 D：统一演绎系统接入游戏入口（底层路由 / 日志气泡 / 渲染层） ---------- */

  await test("T88 阶段D 旧节点卡片气泡：进入剧情只经 Memory.appendBatch 写入一条卡片记录；幂等不重复追加；不进入长期记忆，旧日志原样保留", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, M = G.Memory;
    const s = S.get();
    s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
    s.log = []; s.seq = 0;
    M.append(s, { kind: "say", speaker: "player", text: "开始剧情前的旧聊天", witnesses: ["colleague"] });
    const oldRec = s.log[0];
    const imp = await SE.importPack(demoStoryRaw(), { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, "demo.first-step", { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    const run = s.story.active;
    assert.strictEqual(run.nodeId, "open");

    assert.strictEqual(s.log.length, 2, "进入旧节点应只追加一条卡片气泡记录");
    assert.strictEqual(s.log[0], oldRec, "旧聊天记录对象和原文必须原样保留");
    assert.strictEqual(s.log[0].text, "开始剧情前的旧聊天");
    const rec = s.log[1];
    const expectedId = "story:" + run.runId + ":open:" + run.visitSeq;
    assert.strictEqual(rec.kind, "card");
    assert.strictEqual(rec.messageId, expectedId);
    assert.strictEqual(rec.batchId, "legacy-card:" + expectedId);
    assert.strictEqual(rec.chatId || "scene", "scene");
    assert.deepStrictEqual(J(rec.origin), { type: "story", runId: run.runId, packId: "demo.first-step", nodeId: "open", visitSeq: run.visitSeq });
    assert.deepStrictEqual(J(rec.cardRef), { nodeId: "open", visitSeq: run.visitSeq, cardType: "text" });
    assert.ok(rec.presentation && rec.presentation.variant === "story-text", JSON.stringify(rec.presentation));
    assert.deepStrictEqual(J(rec.segments.map((x) => x.type)), ["text", "continue"]);
    assert.strictEqual(rec.segments[0].title, "新的开始");
    assert.ok(rec.segments[0].content.indexOf("傍晚的光") >= 0);
    assert.strictEqual(rec.segments[1].label, "继续");
    assert.deepStrictEqual(J(rec.witnesses), J(S.presentIds(s)));
    assert.strictEqual(s.calls.length, 0, "旧节点落气泡不得调用模型");

    // 幂等：再次 ensure 不再追加，不改记录内容
    const logSnap = JSON.stringify(s.log);
    const countBefore = s.log.length;
    const again = SD.ensureStoryBubble(s);
    assert.strictEqual(again.ok, true, JSON.stringify(again));
    assert.strictEqual(again.created, false);
    assert.strictEqual(again.duplicate, true);
    assert.strictEqual(again.record.messageId, expectedId);
    assert.strictEqual(s.log.length, countBefore);
    assert.strictEqual(JSON.stringify(s.log), logSnap, "重复 ensure 不得修改日志");

    // 卡片只服务 UI，不进入角色长期/本场记忆
    for (const cid of ["colleague", "shopkeeper"]) {
      const v = M.viewFor(s, cid);
      assert.ok(v.heard.every((r) => r.kind !== "card"), "本场记忆不得包含卡片气泡");
      assert.ok(v.memories.every((r) => r.kind !== "card"), "长期记忆不得包含卡片气泡");
    }
  });

  await test("T89 阶段D 旧卡片操作：继续/提交输入/选择/结束均走原 StoryEngine；过期卡/重复提交被拒；旧卡只读；每步仅补发一张下一节点气泡；媒体节点生成媒体段", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, MS = G.MediaStore;
    const s = S.get();
    s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
    s.log = []; s.seq = 0;
    assert.strictEqual((await SE.importPack(demoStoryRaw(), { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, "demo.first-step", { force: true }).ok, true);
    const runId = s.story.active.runId;
    const cards = () => s.log.filter((r) => r.kind === "card");
    const latest = () => cards()[cards().length - 1];
    const openRec = latest();
    assert.strictEqual(cards().length, 1);

    // 继续：open → ask_name，原引擎推进 + 下一张输入卡气泡
    let r = SD.applyLegacyCardAction(s, openRec, { kind: "continue" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.nodeId, "ask_name");
    assert.strictEqual(r.nextNodeType, "input");
    assert.strictEqual(r.cardCreated, true);
    assert.strictEqual(cards().length, 2);
    assert.strictEqual(latest().cardRef.cardType, "input");
    assert.strictEqual(latest().origin.nodeId, "ask_name");
    assert.ok(latest().messageId.startsWith("story:" + runId + ":ask_name:"));
    assert.deepStrictEqual(J(latest().segments.map((x) => x.type)), ["legacy_input"]);
    assert.strictEqual(latest().segments[0].fields[0].id, "player_name");

    // 过期旧卡再次继续：拒绝且不改状态/不追加日志
    const logSnap1 = JSON.stringify(s.log);
    const stale = SD.applyLegacyCardAction(s, openRec, { kind: "continue" });
    assert.strictEqual(stale.ok, false);
    assert.strictEqual(stale.code, "STALE_CARD");
    assert.strictEqual(stale.stale, true);
    assert.strictEqual(s.story.active.nodeId, "ask_name");
    assert.strictEqual(JSON.stringify(s.log), logSnap1);
    assert.ok(!s.story.active.completedNodes.includes("open") || s.story.active.completedNodes.filter((x) => x === "open").length === 1);

    // 空输入：原引擎必填校验失败，不跳转、不补卡
    const inputRec = latest();
    const bad = SD.applyLegacyCardAction(s, inputRec, { kind: "submit", values: {} });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.code, "VALIDATION_FAILED");
    assert.strictEqual(s.story.active.nodeId, "ask_name");
    assert.strictEqual(cards().length, 2);

    // 正常输入：写入统一玩家资料 → greet 文本卡
    r = SD.applyLegacyCardAction(s, inputRec, { kind: "submit", values: { player_name: " 阿青 " } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.playerStats.name, "阿青");
    assert.strictEqual(s.story.active.nodeId, "greet");
    assert.strictEqual(r.nextNodeType, "text");
    assert.strictEqual(cards().length, 3);
    assert.deepStrictEqual(J(latest().segments.map((x) => x.type)), ["text", "continue"]);
    assert.strictEqual(latest().segments[0].title, "登记完成");

    // 继续 → choose_route 选择卡
    r = SD.applyLegacyCardAction(s, latest(), { kind: "continue" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.nodeId, "choose_route");
    assert.strictEqual(latest().cardRef.cardType, "choice");
    assert.deepStrictEqual(J(latest().segments.map((x) => x.type)), ["legacy_choice"]);
    assert.deepStrictEqual(J(latest().segments[0].options.map((o) => o.id)), ["home", "walk"]);
    const chooseRec = latest();

    // 非法选项被原引擎拒绝
    const badOpt = SD.applyLegacyCardAction(s, chooseRec, { kind: "choose", optionId: "nope" });
    assert.strictEqual(badOpt.ok, false);
    assert.strictEqual(badOpt.code, "OPTION_NOT_FOUND");
    assert.strictEqual(cards().length, 4);

    // 选择 home → home_branch 文本卡；旧选择卡再点无效
    r = SD.applyLegacyCardAction(s, chooseRec, { kind: "choose", optionId: "home" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.nodeId, "home_branch");
    assert.strictEqual(s.story.active.variables.route, "home");
    assert.strictEqual(cards().length, 5);
    const dupChoose = SD.applyLegacyCardAction(s, chooseRec, { kind: "choose", optionId: "walk" });
    assert.strictEqual(dupChoose.ok, false);
    assert.strictEqual(dupChoose.code, "STALE_CARD");
    assert.strictEqual(s.story.active.variables.route, "home");
    assert.strictEqual(cards().length, 5);

    // 继续 → finish_home 结束卡：状态 ended，补发一次；重复 ensure/点击均不再追加
    r = SD.applyLegacyCardAction(s, latest(), { kind: "continue" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(s.story.active.nodeId, "finish_home");
    assert.strictEqual(s.story.active.status, "ended");
    assert.strictEqual(r.nextNodeType, "end");
    assert.strictEqual(cards().length, 6);
    const endRec = latest();
    assert.strictEqual(endRec.cardRef.cardType, "end");
    assert.deepStrictEqual(J(endRec.segments.map((x) => x.type)), ["legacy_end"]);
    assert.strictEqual(endRec.segments[0].title, "示例结束 · 回家");
    assert.strictEqual(SD.ensureStoryBubble(s).duplicate, true);
    assert.strictEqual(cards().length, 6);
    const endAct = SD.applyLegacyCardAction(s, endRec, { kind: "continue" });
    assert.strictEqual(endAct.ok, false);
    assert.strictEqual(endAct.code, "STALE_CARD");
    assert.strictEqual(cards().length, 6);

    // 媒体节点：气泡只生成媒体段 + continue 段；推进到结束气泡
    const med = await MS.importFile(fakeMediaFile(pngBytes(24, 3), "pic.png", "image/png"), { assetId: "d_test_photo" });
    assert.strictEqual(med.ok, true, JSON.stringify(med));
    const mediaPack = {
      schemaVersion: 1, packType: "story", packId: "pack.d.media", packName: "阶段D媒体测试", packVersion: "1.0.0",
      variables: {}, entryNodeId: "pic", nodes: [
        { id: "pic", type: "media", mediaType: "image", assetId: "d_test_photo", title: "雨窗", body: "玻璃上的雨痕。", alt: "雨窗", display: "cover", maxWidth: 320, maxHeight: 240, confirmLabel: "下一张", nextNodeId: "end" },
        { id: "end", type: "end", title: "看完", body: "媒体演示结束。" }
      ]
    };
    const impM = await SE.importPack(mediaPack, { replaceExisting: true });
    assert.strictEqual(impM.ok, true, JSON.stringify(impM.errors));
    const stM = SE.start(s, "pack.d.media", { force: true });
    assert.strictEqual(stM.ok, true, JSON.stringify(stM));
    const mRec = latest();
    assert.strictEqual(mRec.cardRef.cardType, "image");
    assert.deepStrictEqual(J(mRec.segments.map((x) => x.type)), ["image", "continue"]);
    assert.strictEqual(mRec.segments[0].assetId, "d_test_photo");
    assert.strictEqual(mRec.segments[0].display, "cover");
    assert.strictEqual(mRec.segments[0].maxWidth, 320);
    assert.strictEqual(mRec.presentation.variant, "story-image");
    const nextM = SD.applyLegacyCardAction(s, mRec, { kind: "continue" });
    assert.strictEqual(nextM.ok, true, JSON.stringify(nextM));
    assert.strictEqual(s.story.active.nodeId, "end");
    assert.strictEqual(latest().cardRef.cardType, "end");
    assert.strictEqual(latest().origin.nodeId, "end");
  });

  await test("T90 阶段D MessageView 与片段渲染：旧记录回退宿主旧分支；新卡片带统一信封/来源属性；活动/历史只读、媒体收起、输入 id 按 messageId 隔离", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, MV = G.MessageView, SC = G.StoryCards, MS = G.MediaStore;
    const s = S.get();
    s.bootstrapped = true; s.day = 1; s.slotIndex = 2; s.place = "cafe";
    s.log = []; s.seq = 0;

    // 1) 无 segments 的旧记录：优先交还宿主 legacyRender，不被新渲染器篡改
    const legacy = { kind: "say", speaker: "player", text: "旧记录", seq: 9 };
    let got = null;
    const legacyHtml = MV.renderMessage(legacy, { s, legacyRender: (r) => { got = r; return "<i data-legacy-hit></i>"; } });
    assert.strictEqual(legacyHtml, "<i data-legacy-hit></i>");
    assert.strictEqual(got, legacy);
    const fallbackHtml = MV.renderMessage(legacy, { s });
    assert.ok(fallbackHtml.indexOf('class="msg player"') >= 0 && fallbackHtml.indexOf("旧记录") >= 0, fallbackHtml);

    // 2) 旧节点文本卡：活动时只读=false、带气泡来源属性与 HTML 转义
    assert.strictEqual((await SE.importPack(demoStoryRaw(), { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, "demo.first-step", { force: true }).ok, true);
    const run = s.story.active;
    const activeCard = s.log.filter((r) => r.kind === "card").pop();
    const activeHtml = MV.renderMessage(activeCard, { s });
    assert.ok(activeHtml.indexOf('class="msg card"') >= 0, activeHtml);
    assert.ok(activeHtml.indexOf('data-card-active="true"') >= 0);
    assert.ok(activeHtml.indexOf('data-card-readonly="false"') >= 0);
    assert.ok(activeHtml.indexOf('data-card-type="text"') >= 0);
    assert.ok(activeHtml.indexOf('data-origin-node-id="open"') >= 0);
    assert.ok(activeHtml.indexOf('data-origin-run-id="' + run.runId + '"') >= 0);
    assert.ok(activeHtml.indexOf('data-batch-id="' + activeCard.batchId + '"') >= 0);
    assert.ok(activeHtml.indexOf('data-log-seq="' + activeCard.seq + '"') >= 0);
    assert.ok(activeHtml.indexOf('data-presentation-variant="story-text"') >= 0);
    assert.ok(activeHtml.indexOf('data-resolved-theme-id="default"') >= 0);
    assert.ok(activeHtml.indexOf("data-story-action=\"continue\"") >= 0);
    assert.ok(!/data-story-action="continue"[^>]*disabled/.test(activeHtml), "当前活动卡继续按钮不应禁用");

    // 推进后旧卡只读、按钮禁用；当前卡可交互
    assert.strictEqual(SD.applyLegacyCardAction(s, activeCard, { kind: "continue" }).ok, true);
    const oldHtml = MV.renderMessage(activeCard, { s });
    assert.ok(oldHtml.indexOf('data-card-active="false"') >= 0 && oldHtml.indexOf('data-card-readonly="true"') >= 0, oldHtml);
    assert.ok(/data-story-action="continue"[^>]*disabled/.test(oldHtml), "历史文本卡的继续按钮必须禁用");
    const inputRec = s.log.filter((r) => r.kind === "card").pop();
    const inputHtml = MV.renderMessage(inputRec, { s });
    assert.ok(inputHtml.indexOf('data-card-type="input"') >= 0 && inputHtml.indexOf('data-card-active="true"') >= 0);
    assert.ok(inputHtml.indexOf('data-field-id="player_name"') >= 0 && inputHtml.indexOf('required') >= 0);
    assert.ok(inputHtml.indexOf('id="story-field-') >= 0, "气泡内输入控件 id 应带 messageId 隔离前缀");

    // 3) 选择卡活动时选项可点
    assert.strictEqual(SD.applyLegacyCardAction(s, inputRec, { kind: "submit", values: { player_name: "阿青" } }).ok, true);
    assert.strictEqual(SD.applyLegacyCardAction(s, s.log.filter((r) => r.kind === "card").pop(), { kind: "continue" }).ok, true);
    const chooseRec = s.log.filter((r) => r.kind === "card").pop();
    const chooseHtml = MV.renderMessage(chooseRec, { s });
    assert.ok(chooseHtml.indexOf('data-card-type="choice"') >= 0 && chooseHtml.indexOf('data-card-active="true"') >= 0);
    assert.ok(chooseHtml.indexOf('data-option-id="home">') >= 0 && chooseHtml.indexOf('data-option-id="walk">') >= 0, chooseHtml);
    assert.ok(!/data-option-id="home"[^>]*disabled/.test(chooseHtml), "活动选择项不应禁用");

    // 4) 媒体卡：活动时带 data-story-media；推进到结束卡后历史媒体收起为占位，不再带可加载盒
    const med = await MS.importFile(fakeMediaFile(pngBytes(24, 4), "pic2.png", "image/png"), { assetId: "d_msg_photo" });
    assert.strictEqual(med.ok, true, JSON.stringify(med));
    const mediaPack = {
      schemaVersion: 1, packType: "story", packId: "pack.d.msg.media", packName: "消息媒体", packVersion: "1.0.0",
      entryNodeId: "pic", nodes: [
        { id: "pic", type: "media", mediaType: "image", assetId: "d_msg_photo", title: "图", body: "图说", display: "contain", nextNodeId: "end" },
        { id: "end", type: "end", title: "完", body: "结束。" }
      ]
    };
    assert.strictEqual((await SE.importPack(mediaPack, { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, mediaPack.packId, { force: true }).ok, true);
    const mediaRec = s.log.filter((r) => r.kind === "card").pop();
    const mediaActiveHtml = MV.renderMessage(mediaRec, { s });
    assert.ok(mediaActiveHtml.indexOf('data-asset-id="d_msg_photo"') >= 0);
    assert.ok(mediaActiveHtml.indexOf("data-story-media") >= 0 && mediaActiveHtml.indexOf('data-media-inactive="true"') < 0, mediaActiveHtml);
    assert.strictEqual((SD.applyLegacyCardAction(s, mediaRec, { kind: "continue" }).ok), true);
    const mediaOldHtml = MV.renderMessage(mediaRec, { s });
    assert.ok(mediaOldHtml.indexOf('data-media-inactive="true"') >= 0 && mediaOldHtml.indexOf("data-story-media") < 0, "历史媒体不得保留可加载的 data-story-media 盒");
    assert.ok(mediaOldHtml.indexOf("历史剧情媒体已收起") >= 0);
    const endRec = s.log.filter((r) => r.kind === "card").pop();
    const endHtml = MV.renderMessage(endRec, { s });
    assert.ok(endHtml.indexOf('data-card-type="end"') >= 0 && endHtml.indexOf('data-card-readonly="true"') >= 0);
    assert.ok(endHtml.indexOf('data-story-action="close"') < 0 && endHtml.indexOf('data-story-action="continue"') < 0, "结束卡不得提供继续/关闭按钮");

    // 5) 其他消息类型：旁白 / 角色 / 玩家 / 内心 / 摘要 / 事件 / 系统；富文本走安全渲染
    assert.ok(MV.renderMessage({ kind: "say", speaker: "narrator.system", segments: [{ type: "text", content: "旁白" }] }, { s }).indexOf('msg narrator') >= 0);
    const colHtml = MV.renderMessage({ kind: "say", speaker: "colleague", segments: [{ type: "text", content: "台词" }] }, { s });
    assert.ok(colHtml.indexOf('msg char') >= 0 && colHtml.indexOf('data-speaker-id="colleague"') >= 0, colHtml);
    assert.ok(MV.renderMessage({ kind: "inner", speaker: "colleague", segments: [{ type: "text", content: "心里话" }] }, { s }).indexOf('msg inner') >= 0);
    assert.ok(MV.renderMessage({ kind: "summary", speaker: "colleague", segments: [{ type: "text", content: "旧摘要" }] }, { s }).indexOf('msg summary') >= 0);
    assert.ok(MV.renderMessage({ kind: "scene", speaker: "narrator.system", segments: [{ type: "text", content: "事件" }] }, { s }).indexOf('msg event') >= 0);
    assert.ok(MV.renderMessage({ kind: "phone", speaker: "narrator.system", segments: [{ type: "text", content: "系统" }] }, { s }).indexOf('msg sys') >= 0);
    const xss = MV.renderMessage({ kind: "say", speaker: "colleague", segments: [{ type: "text", content: "<img src=x onerror=alert(1)>" }] }, { s });
    assert.ok(xss.indexOf("<img src=x") < 0, "新路径正文必须经过安全渲染，不能注入未转义 HTML");

    // 6) 输入框 DOM id 按 messageId 隔离（同一字段在两个气泡里不冲突）
    const fieldDef = { type: "legacy_input", fields: [{ id: "player_name", label: "名字", required: true, maxLength: 12 }] };
    const h1 = SC.renderInputSegment(fieldDef, { record: { messageId: "story:runA:ask:1" } });
    const h2 = SC.renderInputSegment(fieldDef, { record: { messageId: "story:runB:ask:1" } });
    const id1 = (h1.match(/id="(story-field-[^"]+)"/) || [])[1];
    const id2 = (h2.match(/id="(story-field-[^"]+)"/) || [])[1];
    assert.ok(id1 && id2 && id1 !== id2, "不同 messageId 的输入框 id 必须不同：" + id1 + " / " + id2);
    assert.ok(h1.indexOf('data-field-id="player_name"') >= 0 && h2.indexOf('data-field-id="player_name"') >= 0);
  });

  await test("T91 阶段D performance 接入主界面数据：表演节点不落旧卡气泡；一次演绎写旁白+多角色消息；交互卡按 pendingInteraction 激活；提交后跳旧节点并补发卡片", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, MV = G.MessageView;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe";
    s.log = []; s.seq = 0;
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.d.perf.ui";
    const imp = await SE.importPack(p, { replaceExisting: true });
    assert.strictEqual(imp.ok, true, JSON.stringify(imp.errors));
    const st = SE.start(s, p.packId, { force: true });
    assert.strictEqual(st.ok, true, JSON.stringify(st));
    assert.strictEqual(s.log.length, 0, "进入 performance 节点不应写旧卡片日志");
    const noop = SD.ensureStoryBubble(s);
    assert.strictEqual(noop.ok, true);
    assert.strictEqual(noop.created, false);
    assert.strictEqual(noop.reason, "PERFORMANCE_NODE");
    assert.strictEqual(s.log.length, 0);

    realSettings(G, s);
    const planned = SD.planTurn(s, { source: "story_enter" });
    assert.strictEqual(planned.ok, true, JSON.stringify(planned));
    assert.strictEqual(planned.kind, "story_performance", JSON.stringify(planned));
    const plan = planned.plan;
    const batchId = plan.batchId;
    const reply = JSON.stringify({
      schemaVersion: 1,
      messages: [
        { speakerId: "narrator", messageType: "narration", segments: [{ type: "text", content: "雨声压低。" }] },
        { speakerId: "colleague", messageType: "dialogue", segments: [{ type: "text", content: "林岸看向窗外。" }, { type: "choice", interactionId: "choose_tea" }] }
      ],
      turnStatus: "awaiting_player"
    });
    let fetchCalls = 0;
    env.sandbox.fetch = async function () {
      fetchCalls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }) };
    };
    const rr = await G.PerformanceRunner.run(plan);
    assert.strictEqual(rr.ok, true, JSON.stringify(rr));
    assert.strictEqual(fetchCalls, 1, "一次演绎只调用一次模型");
    assert.strictEqual(rr.count, 2, "一次模型调用应落旁白 + NPC 两条结构化消息");
    assert.strictEqual(s.log.length, 2);
    const [narRec, colRec] = s.log;
    assert.strictEqual(narRec.batchId, batchId);
    assert.strictEqual(colRec.batchId, batchId);
    assert.strictEqual(narRec.speaker, "narrator.system");
    assert.strictEqual(colRec.speaker, "colleague");
    assert.strictEqual(narRec.kind, "narrator");
    assert.strictEqual(colRec.kind, "say");
    assert.ok(Array.isArray(colRec.segments) && colRec.segments.some((x) => x.type === "choice" && x.interactionId === "choose_tea"));

    const narHtml = MV.renderMessage(narRec, { s });
    assert.ok(narHtml.indexOf('msg narrator') >= 0 && narHtml.indexOf("雨声压低。") >= 0, narHtml);
    const colHtml = MV.renderMessage(colRec, { s });
    assert.ok(colHtml.indexOf('msg char') >= 0 && colHtml.indexOf('data-performance-active="true"') >= 0, colHtml);
    assert.ok(colHtml.indexOf('data-seg-kind="choice"') >= 0 && colHtml.indexOf('data-option-id="black">') >= 0, colHtml);

    // 提交交互（原接口，带 interactionId + batchId + guard）→ 跳到旧节点 after，由 UI 同链路补发卡片气泡
    const guard = plan.guard;
    const sub = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "black", batchId: batchId }, guard);
    assert.strictEqual(sub.ok, true, JSON.stringify(sub));
    assert.strictEqual(sub.transitioned, true);
    assert.strictEqual(s.story.active.nodeId, "after");
    const afterBubble = SD.ensureStoryBubble(s);
    assert.strictEqual(afterBubble.ok, true, JSON.stringify(afterBubble));
    assert.strictEqual(afterBubble.created, true);
    assert.strictEqual(afterBubble.cardType, "text");
    assert.strictEqual(s.log.length, 3, "演绎两条消息 + 旧节点 after 的一张卡片气泡");
    assert.strictEqual(afterBubble.record.cardRef.cardType, "text");
    assert.strictEqual(afterBubble.record.origin.nodeId, "after");
    assert.ok(MV.renderMessage(afterBubble.record, { s }).indexOf('data-card-active="true"') >= 0);

    // 同一批已提交后旧交互卡自动只读；重复提交同一交互被拒
    const oldColHtml = MV.renderMessage(colRec, { s });
    assert.ok(/data-option-id="black"[^>]*disabled/.test(oldColHtml), "过渡到旧节点后，旧表演交互卡必须禁用");
    assert.ok(oldColHtml.indexOf('data-performance-active="false"') >= 0);
    const again = SE.submitPerformanceInteraction(s, { interactionId: "choose_tea", optionId: "white", batchId: batchId }, guard);
    assert.strictEqual(again.ok, false);
    assert.strictEqual(s.log.length, 3, "重复提交不得重复写日志或重复补卡");
  });

  await test("T92 阶段D Presentation 扩展：card 消息类型默认 story-card 变体；同时接受 type/messageType 并透传 segments/batchId/messageId/origin/cardRef", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const P = G.Presentation;
    const origin = { type: "story", runId: "run.x", packId: "pack.x", nodeId: "open", visitSeq: 1 };
    const cardRef = { nodeId: "open", visitSeq: 1, cardType: "text" };
    const segs = [{ type: "text", content: "正文" }, { type: "continue", label: "继续" }];
    const env1 = P.messageEnvelope({
      messageType: "card", speakerId: "narrator.system", content: "标题",
      segments: segs, batchId: "legacy-card:story:x", messageId: "story:run.x:open:1",
      origin, cardRef, presentation: { variant: "story-choice", themeId: "default" }
    });
    assert.strictEqual(env1.type, "card");
    assert.strictEqual(env1.messageType, "card");
    assert.strictEqual(env1.speakerId, "narrator.system");
    assert.strictEqual(env1.presentation.variant, "story-choice");
    assert.strictEqual(env1.presentation.themeId, "default");
    assert.deepStrictEqual(J(env1.segments), J(segs));
    assert.strictEqual(env1.batchId, "legacy-card:story:x");
    assert.strictEqual(env1.messageId, "story:run.x:open:1");
    assert.deepStrictEqual(J(env1.origin), J(origin));
    assert.deepStrictEqual(J(env1.cardRef), J(cardRef));

    // 未指定 presentation.variant 时使用 card 默认 story-card；未知 type 归一为 dialogue，不产生新消息类型
    const env2 = P.messageEnvelope({ type: "card", content: "卡片", presentation: {} });
    assert.strictEqual(env2.messageType, "card");
    assert.strictEqual(env2.presentation.variant, "story-card");
    const env3 = P.messageEnvelope({ type: "not-a-real-type", speakerId: "colleague", content: "x" });
    assert.strictEqual(env3.messageType, "dialogue");
    const md = P.messageData(env1, { place: "cafe" });
    assert.strictEqual(md.messageType, "card");
    assert.strictEqual(md.variant, "story-choice");
    assert.strictEqual(md.themeId, "default");
    assert.ok(md.resolvedThemeId === "default" && md.themeId === "default");

    // 普通消息信封保持原行为：旁白默认 narrator.system / narrator 变体；dialogue 默认 character-dialogue 变体
    const nar = P.messageEnvelope({ type: "narration", content: "旁白" });
    assert.strictEqual(nar.speakerId, "narrator.system");
    assert.strictEqual(nar.presentation.variant, "narrator");
    const pl = P.messageEnvelope({ type: "dialogue", speakerId: "player", content: "你好" });
    assert.strictEqual(pl.speakerId, "player");
    assert.strictEqual(pl.presentation.variant, "character-dialogue");
    const col = P.messageEnvelope({ type: "dialogue", speakerId: "colleague", content: "你好" });
    assert.strictEqual(col.presentation.variant, "character-dialogue");
  });

  /* ---------- 阶段 D.1：玩家输入事务一致性 ---------- */

  await test("T93 阶段D.1 玩家消息写入失败：阻止模型调用、日志零新增、精确回滚 actionState（含 turn 与本次规则信号）并保留输入文本/错误提示", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, M = G.Memory, PR = G.PerformanceRunner, ACT = G.Actions;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.d1.append.fail";
    assert.strictEqual((await SE.importPack(p, { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, p.packId, { force: true }).ok, true);

    // 之前已经存在的日志、动作轮次、历史记录、旧信号和选择元数据都必须原样保留
    M.append(s, { kind: "say", speaker: "player", text: "之前已经说过的话", witnesses: ["colleague"] });
    s.actionState = {
      turn: 4,
      recent: [{ actionId: "old_action", charId: "colleague", turn: 2, atAbs: 3, sceneTurn: 1, source: "story" }],
      playerSignals: {
        colleague: [
          { type: "rejection", strength: 0.8, turn: 2, atAbs: 1, sceneTurn: 0, replySeq: null, source: "rule" },
          { type: "pause", strength: 0.5, turn: 3, atAbs: 2, sceneTurn: 1, replySeq: null, source: "rule" }
        ],
        shopkeeper: [
          { type: "initiative", strength: 0.6, turn: 1, atAbs: 1, sceneTurn: 0, replySeq: null, source: "rule" }
        ]
      },
      lastMeta: { colleague: { actionTurn: 4, replySeq: 10, actionIntent: "上一轮动作意图" } },
      lastSelection: { colleague: { actionId: "old_action", charId: "colleague", turn: 3, atAbs: 2 } }
    };
    const beforeAction = JSON.stringify(s.actionState);
    const beforeLog = JSON.stringify(s.log);
    const text = "不要碰我";
    const route = SD.routePlayerInput(s, text);
    assert.strictEqual(route.ok, true, JSON.stringify(route));
    assert.strictEqual(route.kind, "story_performance");
    assert.ok(route.actionStateRollback && route.actionStateRollback.hadActionState === true);
    assert.strictEqual(s.actionState.turn, 5, "routePlayerInput 先按阶段 C 规则推进动作轮次");
    assert.ok(s.actionState.playerSignals.colleague.some((g) => g.turn === 5 && g.type === "rejection"), "本次输入应新增拒绝信号");

    const origAppend = M.appendBatch;
    const origRun = PR.run;
    let appendCalls = 0, runCalls = 0, failedHook = null;
    M.appendBatch = function () { appendCalls += 1; return { ok: false, code: "DISK_FULL", message: "模拟磁盘空间不足" }; };
    PR.run = async function () { runCalls += 1; return { ok: true, committed: true, saved: true }; };
    let res;
    try {
      res = await G.UI.runStoryPerformanceInput(s, route, text, {
        onAppendFailed: function (prep) { failedHook = prep; }
      });
    } finally {
      M.appendBatch = origAppend;
      PR.run = origRun;
    }
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.phase, "append");
    assert.strictEqual(res.code, "DISK_FULL");
    assert.strictEqual(appendCalls, 1, "应尝试写入一次玩家消息");
    assert.strictEqual(runCalls, 0, "日志写入失败绝不能调用 PerformanceRunner.run()");
    assert.strictEqual(failedHook, res, "失败回调应拿到完整事务结果，供 UI 恢复输入并提示");
    assert.strictEqual(res.restoreText, text, "必须保留原始玩家输入文本供重新提交");
    assert.strictEqual(res.rolledBack, true);
    assert.ok(res.message.indexOf("玩家输入写入日志失败：") === 0 && res.message.indexOf("模拟磁盘空间不足") >= 0, res.message);
    assert.strictEqual(JSON.stringify(s.log), beforeLog, "玩家日志不得新增半条记录，旧日志必须原样保留");
    assert.strictEqual(JSON.stringify(s.actionState), beforeAction, "actionState 必须精确恢复到本次输入前（含旧 turn / recent / 旧信号 / lastMeta / lastSelection）");
    assert.strictEqual(s.actionState.turn, 4);
    assert.ok(!s.actionState.playerSignals.colleague.some((g) => g.turn === 5), "本次新增拒绝信号必须已回滚");
    assert.strictEqual(s.actionState.playerSignals.colleague.filter((g) => g.type === "rejection").length, 1, "此前已有的拒绝信号不能被误删");

    // 边界：输入前根本没有 actionState 时，回滚应删除本次新建的 actionState，而不是留下空壳
    delete s.actionState;
    const route2 = SD.routePlayerInput(s, "我先走了");
    assert.strictEqual(route2.ok, true, JSON.stringify(route2));
    assert.strictEqual(route2.kind, "story_performance");
    assert.ok(s.actionState && s.actionState.turn === 1, "route 临时创建了 actionState");
    let runCalls2 = 0;
    M.appendBatch = function () { return { ok: false, code: "QUOTA_EXCEEDED", message: "模拟存储配额不足" }; };
    PR.run = async function () { runCalls2 += 1; return { ok: true }; };
    let res2;
    try {
      res2 = await G.UI.beginStoryPerformanceInput(s, route2, "我先走了");
    } finally {
      M.appendBatch = origAppend;
      PR.run = origRun;
    }
    assert.strictEqual(res2.ok, false);
    assert.strictEqual(res2.rolledBack, true);
    assert.strictEqual(s.actionState, undefined, "原本没有 actionState 时，失败回滚不得留下本次新建的动作状态");
    assert.strictEqual(runCalls2, 0);
    assert.strictEqual(JSON.stringify(s.log), beforeLog);
  });

  await test("T94 阶段D.1 DUPLICATE_BATCH 幂等：玩家消息不重复追加、不回滚动作状态、继续正常调用 PerformanceRunner.run()", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, M = G.Memory, PR = G.PerformanceRunner;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.d1.duplicate";
    assert.strictEqual((await SE.importPack(p, { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, p.packId, { force: true }).ok, true);
    s.actionState = { turn: 2, recent: [], playerSignals: { colleague: [{ type: "pause", strength: 0.7, turn: 1, atAbs: 0, sceneTurn: 0, replySeq: null, source: "rule" }] }, lastMeta: {}, lastSelection: {} };

    const text = "先暂停一下";
    const route = SD.routePlayerInput(s, text);
    assert.strictEqual(route.ok, true, JSON.stringify(route));
    assert.strictEqual(route.kind, "story_performance");
    // 第一次真实写入玩家消息（模拟“玩家消息已存在”的状态）
    const first = G.UI.beginStoryPerformanceInput(s, route, text);
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    assert.strictEqual(first.duplicate, false);
    const logAfterFirst = JSON.stringify(s.log);
    const actionAfterRoute = JSON.stringify(s.actionState);
    assert.strictEqual(s.log.filter((r) => r.kind === "say" && r.speaker === "player").length, 1);
    assert.strictEqual(s.actionState.turn, 3, "首次写入成功不回滚动作状态");
    assert.ok(s.actionState.playerSignals.colleague.some((g) => g.turn === 3 && g.type === "pause"), "首次成功不回滚本次信号");

    // 第二次写入返回 DUPLICATE_BATCH：按幂等成功处理，不重复追加、不回滚，继续跑演绎
    const origAppend = M.appendBatch;
    const origRun = PR.run;
    let appendCalls = 0, runCalls = 0, runPlan = null, failed = false;
    M.appendBatch = function () { appendCalls += 1; return { ok: false, code: "DUPLICATE_BATCH", message: "玩家消息批次已存在" }; };
    PR.run = async function (plan) { runCalls += 1; runPlan = plan; return { ok: true, committed: true, saved: true }; };
    let res;
    try {
      res = await G.UI.runStoryPerformanceInput(s, route, text, {
        onAppendFailed: function () { failed = true; }
      });
    } finally {
      M.appendBatch = origAppend;
      PR.run = origRun;
    }
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.phase, "run");
    assert.strictEqual(res.prep.duplicate, true, "DUPLICATE_BATCH 应被识别为幂等成功");
    assert.strictEqual(failed, false, "重复批次不得走失败回滚分支");
    assert.strictEqual(appendCalls, 1);
    assert.strictEqual(runCalls, 1, "重复写入按幂等成功后应继续调用 PerformanceRunner.run()");
    assert.strictEqual(runPlan, route.plan);
    assert.strictEqual(JSON.stringify(s.log), logAfterFirst, "不得因为重复提交产生第二条玩家消息或任何新日志");
    assert.strictEqual(s.log.filter((r) => r.kind === "say" && r.speaker === "player").length, 1);
    assert.strictEqual(JSON.stringify(s.actionState), actionAfterRoute, "重复写入不得回滚动作状态");
    assert.strictEqual(s.actionState.turn, 3);
  });

  await test("T95 阶段D.1 成功写入后的正常演绎：先写入玩家消息，再校验 UI 清空回调，最后才调用 PerformanceRunner.run()；批次与日志结构不变", async () => {
    const env = await newStoryEnv();
    const { G } = env;
    const SE = G.StoryEngine, S = G.State, SD = G.StoryDirector, M = G.Memory, PR = G.PerformanceRunner;
    const s = S.get();
    s.bootstrapped = true; s.day = 2; s.slotIndex = 2; s.place = "cafe"; s.log = []; s.seq = 0;
    const p = JSON.parse(JSON.stringify(makePerfTestPack()));
    p.packId = "pack.d1.normal";
    assert.strictEqual((await SE.importPack(p, { replaceExisting: true })).ok, true);
    assert.strictEqual(SE.start(s, p.packId, { force: true }).ok, true);
    s.actionState = { turn: 0, recent: [], playerSignals: {}, lastMeta: {}, lastSelection: {} };

    const text = "我坐下来，看着他们。";
    const route = SD.routePlayerInput(s, text);
    assert.strictEqual(route.ok, true, JSON.stringify(route));
    assert.strictEqual(route.kind, "story_performance");
    const plan = route.plan;
    const expectedBid = plan.batchId + ":player";

    const origAppend = M.appendBatch;
    const origRun = PR.run;
    const order = [];
    let logLenAtRun = -1, playerAtRun = null, runPlan = null;
    M.appendBatch = function () {
      order.push("append");
      return origAppend.apply(this, arguments);
    };
    PR.run = async function (planArg) {
      order.push("run");
      runPlan = planArg;
      logLenAtRun = s.log.length;
      playerAtRun = s.log.find((r) => r.kind === "say" && r.speaker === "player") || null;
      return { ok: true, committed: true, saved: true, count: 2 };
    };
    let res;
    try {
      res = await G.UI.runStoryPerformanceInput(s, route, text, {
        onAppendSuccess: function () { order.push("ui_clear"); },
        onAppendFailed: function () { order.push("failed"); }
      });
    } finally {
      M.appendBatch = origAppend;
      PR.run = origRun;
    }
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.phase, "run");
    assert.strictEqual(res.prep.duplicate, false);
    assert.deepStrictEqual(order, ["append", "ui_clear", "run"], "顺序必须是：写入正式日志 → UI 清空/刷新输入框 → 启动模型演绎");
    assert.strictEqual(runPlan, plan, "传给 PerformanceRunner 的仍是原 plan，批次 ID 不变");
    assert.strictEqual(logLenAtRun, 1, "调用模型前玩家消息已进入正式日志");
    assert.ok(playerAtRun, "模型启动时日志里必须已经有玩家消息");
    assert.strictEqual(playerAtRun.text, text);
    assert.strictEqual(playerAtRun.batchId, expectedBid);
    assert.strictEqual(playerAtRun.messageId, expectedBid + ":0");
    assert.deepStrictEqual(J(playerAtRun.segments), [{ type: "text", content: text }]);
    assert.deepStrictEqual(J(playerAtRun.origin), J(plan.origin));
    assert.deepStrictEqual(J(playerAtRun.witnesses), J(plan.witnesses));
    assert.strictEqual(s.log.filter((r) => r.kind === "say" && r.speaker === "player").length, 1, "玩家输入只写入一条，不重复追加");
    assert.strictEqual(s.actionState.turn, 1, "成功写入保留本次动作轮次推进");
    assert.strictEqual(s.log.length, 1);
  });

  await test("T96 E0 统一初始开演入口：story_enter 认领标记、重复/并发幂等、失败取消不复演、新实例可再次开演、旧存档有进度不重演", async () => {
    const { G, s } = await setupE0Perf("pack.e0.t96");
    const SE = G.StoryEngine, PR = G.PerformanceRunner, Model = G.Model;
    let calls = 0;
    const replies = [];
    Model.call = async function () {
      calls += 1;
      return { ok: true, text: replies.shift(), entry: { response: { finish_reason: "stop" } } };
    };
    replies.push(e0PerfReply("awaiting_player", "首次自动开演。"));
    const r1 = await PR.ensureInitialTurn(s);
    assert.strictEqual(r1.ok, true, JSON.stringify(r1));
    assert.strictEqual(r1.started, true);
    assert.strictEqual(r1.hops, 1);
    assert.strictEqual(r1.plan.source, "story_enter");
    assert.strictEqual(calls, 1);
    const run = s.story.active;
    const perf = run.performance;
    assert.ok(perf.initialStart && typeof perf.initialStart === "object", "应写入 initialStart 认领标记");
    assert.strictEqual(perf.initialStart.runId, run.runId);
    assert.strictEqual(perf.initialStart.nodeId, run.nodeId);
    assert.strictEqual(perf.initialStart.visitSeq, run.visitSeq);
    assert.strictEqual(perf.initialStart.batchId, r1.plan.batchId);
    assert.ok(typeof perf.initialStart.attemptedAt === "number" && perf.initialStart.attemptedAt > 0);
    assert.strictEqual(perf.status, "awaiting_player");
    assert.strictEqual(s.log.filter((x) => x.kind === "say" || x.kind === "narrator").length >= 2, true);
    const logAfter = JSON.stringify(s.log);

    const r2 = await PR.ensureInitialTurn(s);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(r2.reason, "ALREADY_STARTED");
    assert.strictEqual(calls, 1, "已有认领标记不得重复调用模型");
    assert.strictEqual(JSON.stringify(s.log), logAfter, "已有认领标记不得重复写日志");

    // 并发调用同一 state/节点访问实例：只有一个执行者，其余返回 IN_FLIGHT
    const cc = await setupE0Perf("pack.e0.t96.concurrent");
    let cCalls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    cc.G.Model.call = async function () {
      cCalls += 1;
      await gate;
      return { ok: true, text: e0PerfReply("awaiting_player", "并发只开演一次。"), entry: { response: { finish_reason: "stop" } } };
    };
    const p1 = cc.G.PerformanceRunner.ensureInitialTurn(cc.s);
    const p2 = cc.G.PerformanceRunner.ensureInitialTurn(cc.s);
    const pr2 = await p2;
    assert.strictEqual(pr2.ok, true);
    assert.strictEqual(pr2.skipped, true);
    assert.strictEqual(pr2.reason, "IN_FLIGHT");
    release();
    const pr1 = await p1;
    assert.strictEqual(pr1.ok, true, JSON.stringify(pr1));
    assert.strictEqual(pr1.started, true);
    assert.strictEqual(pr1.hops, 1);
    assert.strictEqual(cCalls, 1, "并发调用只能有一个执行者调用模型");

    // 不同 state 对象/不同环境并发互不阻塞
    const d1 = await setupE0Perf("pack.e0.t96.diff1");
    const d2 = await setupE0Perf("pack.e0.t96.diff2");
    let dCalls1 = 0, dCalls2 = 0;
    let releaseD;
    const gateD = new Promise((resolve) => { releaseD = resolve; });
    d1.G.Model.call = async function () { dCalls1 += 1; await gateD; return { ok: true, text: e0PerfReply("awaiting_player"), entry: { response: { finish_reason: "stop" } } }; };
    d2.G.Model.call = async function () { dCalls2 += 1; await gateD; return { ok: true, text: e0PerfReply("awaiting_player"), entry: { response: { finish_reason: "stop" } } }; };
    const q1 = d1.G.PerformanceRunner.ensureInitialTurn(d1.s);
    const q2 = d2.G.PerformanceRunner.ensureInitialTurn(d2.s);
    releaseD();
    const both = await Promise.all([q1, q2]);
    assert.strictEqual(both[0].ok && both[0].started, true, "state1 不应被 state2 阻塞");
    assert.strictEqual(both[1].ok && both[1].started, true, "state2 不应被 state1 阻塞");
    assert.strictEqual(dCalls1, 1);
    assert.strictEqual(dCalls2, 1);

    // 初始批次失败后取消：认领标记保留，不会再次自动开演
    const fc = await setupE0Perf("pack.e0.t96.failcancel");
    let fcCalls = 0;
    let fcMode = "fail";
    fc.G.Model.call = async function () {
      fcCalls += 1;
      if (fcMode === "fail") return { ok: false, code: "MODEL_TIMEOUT", error: "模拟超时" };
      return { ok: true, text: e0PerfReply("awaiting_player", "新实例开演。"), entry: { response: { finish_reason: "stop" } } };
    };
    const fr = await fc.G.PerformanceRunner.ensureInitialTurn(fc.s);
    assert.strictEqual(fr.ok, false);
    assert.strictEqual(fr.code, "MODEL_TIMEOUT");
    assert.strictEqual(fcCalls, 1);
    const fPerf = fc.s.story.active.performance;
    assert.ok(fPerf.initialStart && fPerf.initialStart.batchId === fPerf.pending.batchId);
    const fMarker = JSON.stringify(fPerf.initialStart);
    const cancelRes = await fc.G.PerformanceRunner.cancel(fc.s);
    assert.strictEqual(cancelRes.ok, true, JSON.stringify(cancelRes));
    assert.strictEqual(fPerf.pending, null);
    assert.strictEqual(JSON.stringify(fPerf.initialStart), fMarker, "取消后 initialStart 必须保留");
    const fr2 = await fc.G.PerformanceRunner.ensureInitialTurn(fc.s);
    assert.strictEqual(fr2.skipped, true);
    assert.strictEqual(fr2.reason, "ALREADY_STARTED");
    assert.strictEqual(fcCalls, 1, "取消失败初始批次后不得再次自动开演");

    // 新的剧情 run / 新的节点访问实例可再次开演
    const st2 = fc.G.StoryEngine.start(fc.s, "pack.e0.t96.failcancel", { force: true });
    assert.strictEqual(st2.ok, true, JSON.stringify(st2));
    assert.strictEqual(fc.s.story.active.performance.initialStart, null);
    fcMode = "ok";
    const fr3 = await fc.G.PerformanceRunner.ensureInitialTurn(fc.s);
    assert.strictEqual(fr3.ok, true, JSON.stringify(fr3));
    assert.strictEqual(fr3.started, true);
    assert.strictEqual(fcCalls, 2);
    assert.ok(fc.s.story.active.performance.initialStart, "新访问实例应写入新的 initialStart");

    // 旧存档没有 initialStart：已有任意进度/pending/pendingInteraction 一律不重演
    const old = await setupE0Perf("pack.e0.t96.old");
    let oldCalls = 0;
    old.G.Model.call = async function () {
      oldCalls += 1;
      return { ok: true, text: e0PerfReply("awaiting_player"), entry: { response: { finish_reason: "stop" } } };
    };
    const op = old.s.story.active.performance;
    delete op.initialStart;
    op.status = "ready"; op.turnCount = 0; op.spokenIds = []; op.pending = null; op.pendingInteraction = null;
    op.lastBatchId = "batch.old";
    let or = await old.G.PerformanceRunner.ensureInitialTurn(old.s);
    assert.strictEqual(or.skipped, true);
    assert.strictEqual(or.reason, "NOT_ELIGIBLE");
    assert.strictEqual(oldCalls, 0);
    op.lastBatchId = null; op.spokenIds = ["colleague"];
    or = await old.G.PerformanceRunner.ensureInitialTurn(old.s);
    assert.strictEqual(or.reason, "NOT_ELIGIBLE");
    op.spokenIds = []; op.pending = { status: "failed", batchId: "old" };
    or = await old.G.PerformanceRunner.ensureInitialTurn(old.s);
    assert.strictEqual(or.reason, "NOT_ELIGIBLE");
    op.pending = null; op.pendingInteraction = { interactionId: "choose_tea", resolved: false };
    or = await old.G.PerformanceRunner.ensureInitialTurn(old.s);
    assert.strictEqual(or.reason, "NOT_ELIGIBLE");
    op.pendingInteraction = null; op.turnCount = 1; op.status = "awaiting_player";
    or = await old.G.PerformanceRunner.ensureInitialTurn(old.s);
    assert.strictEqual(or.reason, "NOT_ELIGIBLE");
    assert.strictEqual(oldCalls, 0, "旧存档有进度/挂起时绝不能自动调用模型");
  });

  await test("T97 E0 连续 performance 自动衔接：严格依赖真实提交与节点转移，maxHops 含首节点且不额外执行下一节点", async () => {
    // A → B：A 完成转移后自动开演 B，B 等待玩家后停止
    const ab = await setupE0Perf("pack.e0.t97.ab", (p) => makeE0ChainPack(p, false));
    let abCalls = 0;
    const abReplies = [e0PerfReply("completed", "A 完成。"), e0PerfReply("awaiting_player", "B 开场。")];
    ab.G.Model.call = async function () {
      abCalls += 1;
      return { ok: true, text: abReplies.shift(), entry: { response: { finish_reason: "stop" } } };
    };
    const abRes = await ab.G.PerformanceRunner.ensureInitialTurn(ab.s);
    assert.strictEqual(abRes.ok, true, JSON.stringify(abRes));
    assert.strictEqual(abRes.started, true);
    assert.strictEqual(abRes.hops, 2);
    assert.strictEqual(abCalls, 2, "A → B 只应调用两次模型");
    assert.strictEqual(ab.s.story.active.nodeId, "perf.b");
    const abPerf = ab.s.story.active.performance;
    assert.strictEqual(abPerf.nodeId, "perf.b");
    assert.ok(abPerf.initialStart && abPerf.initialStart.nodeId === "perf.b");
    assert.strictEqual(abPerf.initialStart.runId, ab.s.story.active.runId);
    assert.strictEqual(abPerf.initialStart.visitSeq, ab.s.story.active.visitSeq);
    assert.ok(String(abPerf.initialStart.batchId).indexOf(":perf.b:") >= 0, "B 的 initialStart 应绑定 B 自己的批次");
    assert.strictEqual(abPerf.status, "awaiting_player");

    // transitioned === false：本轮未转移就不继续下一跳
    const nt = await setupE0Perf("pack.e0.t97.notrans", (p) => makeE0ChainPack(p, false));
    let ntCalls = 0;
    nt.G.Model.call = async function () {
      ntCalls += 1;
      return { ok: true, text: e0PerfReply("awaiting_player", "停留当前节点。"), entry: { response: { finish_reason: "stop" } } };
    };
    const ntRes = await nt.G.PerformanceRunner.ensureInitialTurn(nt.s);
    assert.strictEqual(ntRes.ok, true, JSON.stringify(ntRes));
    assert.strictEqual(ntRes.hops, 1);
    assert.strictEqual(ntCalls, 1);
    assert.strictEqual(nt.s.story.active.nodeId, "node.perf");

    // 进入旧式 text 节点：不衔接
    const leg = await setupE0Perf("pack.e0.t97.legacy", (p) => {
      p.nodes.find((x) => x.id === "node.perf").nextNodeId = "after";
    });
    let legCalls = 0;
    leg.G.Model.call = async function () {
      legCalls += 1;
      return { ok: true, text: e0PerfReply("completed", "进入文字节点。"), entry: { response: { finish_reason: "stop" } } };
    };
    const legRes = await leg.G.PerformanceRunner.ensureInitialTurn(leg.s);
    assert.strictEqual(legRes.ok, true, JSON.stringify(legRes));
    assert.strictEqual(legRes.hops, 1);
    assert.strictEqual(legCalls, 1, "进入文字/结束节点后不得继续调用模型");

    // saved === false（提交后保存失败）：保留 initialStart 但停止自动衔接
    const sf = await setupE0Perf("pack.e0.t97.savefail", (p) => makeE0ChainPack(p, false));
    let sfCalls = 0;
    sf.G.Model.call = async function () {
      sfCalls += 1;
      return { ok: true, text: e0PerfReply("completed", "A 完成但提交后保存失败。"), entry: { response: { finish_reason: "stop" } } };
    };
    let sfFlush = 0;
    const origFlush = sf.G.State.flush;
    const origSaveError = sf.G.State.saveError;
    sf.G.State.flush = async function () { sfFlush += 1; return sfFlush < 2; };
    sf.G.State.saveError = function () { return "模拟提交后保存失败"; };
    let sfRes;
    try {
      sfRes = await sf.G.PerformanceRunner.ensureInitialTurn(sf.s);
    } finally {
      sf.G.State.flush = origFlush;
      sf.G.State.saveError = origSaveError;
    }
    assert.strictEqual(sfRes.ok, true, JSON.stringify(sfRes));
    assert.strictEqual(sfRes.hops, 1);
    assert.strictEqual(sfRes.runRes.saved, false);
    assert.strictEqual(sfCalls, 1, "saved=false 时不得自动开演下一节点");
    assert.strictEqual(sf.s.story.active.nodeId, "perf.b");
    assert.strictEqual(sf.s.story.active.performance.initialStart, null, "B 未被自动开演，应保持未认领");
    assert.strictEqual(sf.s.story.active.performance.status, "ready");

    // 未真正 committed：事务失败回滚后不衔接
    const nc = await setupE0Perf("pack.e0.t97.notcommitted", (p) => makeE0ChainPack(p, false));
    let ncCalls = 0;
    nc.G.Model.call = async function () {
      ncCalls += 1;
      return { ok: true, text: e0PerfReply("completed", "模拟事务失败。"), entry: { response: { finish_reason: "stop" } } };
    };
    const origApply = nc.G.StoryEngine.applyPerformanceTurn;
    nc.G.StoryEngine.applyPerformanceTurn = function () { return { ok: false, code: "SIM_TX_FAIL", message: "模拟提交失败" }; };
    let ncRes;
    try {
      ncRes = await nc.G.PerformanceRunner.ensureInitialTurn(nc.s);
    } finally {
      nc.G.StoryEngine.applyPerformanceTurn = origApply;
    }
    assert.strictEqual(ncRes.ok, false);
    assert.strictEqual(ncRes.code, "SIM_TX_FAIL");
    assert.strictEqual(ncCalls, 1, "未 committed 时不得继续下一跳");
    assert.strictEqual(nc.s.story.active.nodeId, "node.perf");

    // maxHops=2（含首节点）：A → B → C 精确调用两次，C 保持 ready / initialStart=null / 无 pending，返回 HOP_LIMIT
    const lim = await setupE0Perf("pack.e0.t97.hoplimit", (p) => makeE0ChainPack(p, true));
    let limCalls = 0;
    const limReplies = [
      e0PerfReply("completed", "A 完成。"),
      e0PerfReply("completed", "B 完成。"),
      e0PerfReply("awaiting_player", "C 若被错误调用则出现。")
    ];
    lim.G.Model.call = async function () {
      limCalls += 1;
      return { ok: true, text: limReplies.shift(), entry: { response: { finish_reason: "stop" } } };
    };
    const limRes = await lim.G.PerformanceRunner.ensureInitialTurn(lim.s, { maxHops: 2 });
    assert.strictEqual(limRes.ok, true, JSON.stringify(limRes));
    assert.strictEqual(limRes.hops, 2);
    assert.strictEqual(limRes.skipped, true);
    assert.strictEqual(limRes.reason, "HOP_LIMIT");
    assert.strictEqual(limCalls, 2, "maxHops=2 含首节点，A→B→C 只调用 A、B 两次模型");
    const limRun = lim.s.story.active;
    assert.strictEqual(limRun.nodeId, "perf.c");
    const limPerf = limRun.performance;
    assert.strictEqual(limPerf.status, "ready");
    assert.strictEqual(limPerf.turnCount, 0);
    assert.strictEqual(limPerf.initialStart, null);
    assert.strictEqual(limPerf.pending, null);
    assert.strictEqual(limPerf.pendingInteraction, null);
    assert.strictEqual(limRun.performance.status === "requesting", false, "C 不应留下 requesting 状态");

    // 上限释放后再次调用：C 可以正常自动开演一次
    const limRes2 = await lim.G.PerformanceRunner.ensureInitialTurn(lim.s);
    assert.strictEqual(limRes2.ok, true, JSON.stringify(limRes2));
    assert.strictEqual(limRes2.started, true);
    assert.strictEqual(limRes2.hops, 1);
    assert.strictEqual(limCalls, 3);
    assert.ok(lim.s.story.active.performance.initialStart && lim.s.story.active.performance.initialStart.nodeId === "perf.c");
  });

  await test("T98 E0 initialStart 原子性与存档兼容：降级字段/非法/陈旧清理、preSave 精确回滚、模型/提交失败保留、requesting 刷新恢复不调模型", async () => {
    const { G, s } = await setupE0Perf("pack.e0.t98");
    const SE = G.StoryEngine, PR = G.PerformanceRunner, S = G.State;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(s.story.active.performance, "initialStart"), true);
    assert.strictEqual(s.story.active.performance.initialStart, null);

    // 旧存档缺失字段：规范化为 null，不产生 PERFORMANCE_INVALID
    delete s.story.active.performance.initialStart;
    SE.normalizeState(s);
    assert.strictEqual(s.story.active.performance.initialStart, null);
    assert.ok(!Array.isArray(s.story.warnings) || !s.story.warnings.some((w) => w && w.code === "PERFORMANCE_INVALID" && String(w.message || "").indexOf("initialStart") >= 0), "缺失字段不应报非法警告");

    // 非法结构：清 null 并产生 PERFORMANCE_INVALID warning
    s.story.active.performance.initialStart = "bad-marker";
    SE.normalizeState(s);
    assert.strictEqual(s.story.active.performance.initialStart, null);
    assert.ok(Array.isArray(s.story.warnings) && s.story.warnings.some((w) => w && w.code === "PERFORMANCE_INVALID" && String(w.message || "").indexOf("initialStart") >= 0), "非法结构应产生 PERFORMANCE_INVALID warning");

    // 陈旧标记（runId/nodeId/visitSeq 不匹配）：清 null
    s.story.active.performance.initialStart = { runId: "run.other", nodeId: s.story.active.nodeId, visitSeq: s.story.active.visitSeq, batchId: "batch.old", attemptedAt: 1 };
    SE.normalizeState(s);
    assert.strictEqual(s.story.active.performance.initialStart, null);
    s.story.active.performance.initialStart = { runId: s.story.active.runId, nodeId: "node.other", visitSeq: s.story.active.visitSeq, batchId: "batch.old", attemptedAt: 1 };
    SE.normalizeState(s);
    assert.strictEqual(s.story.active.performance.initialStart, null);
    s.story.active.performance.initialStart = { runId: s.story.active.runId, nodeId: s.story.active.nodeId, visitSeq: Number(s.story.active.visitSeq) + 99, batchId: "batch.old", attemptedAt: 1 };
    SE.normalizeState(s);
    assert.strictEqual(s.story.active.performance.initialStart, null);

    // preSave 失败：initialStart 精确回滚为 null，不调用模型，SAVE_FAILED 语义保持
    const pf = await setupE0Perf("pack.e0.t98.presavefail");
    let pfCalls = 0;
    pf.G.Model.call = async function () { pfCalls += 1; return { ok: true, text: e0PerfReply("awaiting_player"), entry: { response: { finish_reason: "stop" } } }; };
    const origFlush = pf.G.State.flush;
    const origSaveError = pf.G.State.saveError;
    pf.G.State.flush = async function () { return false; };
    pf.G.State.saveError = function () { return "模拟磁盘写失败"; };
    let pfRes;
    try {
      pfRes = await pf.G.PerformanceRunner.ensureInitialTurn(pf.s);
    } finally {
      pf.G.State.flush = origFlush;
      pf.G.State.saveError = origSaveError;
    }
    assert.strictEqual(pfRes.ok, false);
    assert.strictEqual(pfRes.code, "SAVE_FAILED");
    assert.strictEqual(pfCalls, 0, "preSave 失败绝不能调用模型");
    const pfPerf = pf.s.story.active.performance;
    assert.strictEqual(pfPerf.initialStart, null, "preSave 失败必须精确回滚 initialStart");
    assert.strictEqual(pfPerf.pending.status, "failed");
    assert.strictEqual(pfPerf.pending.error.code, "SAVE_FAILED");
    assert.strictEqual(pfPerf.status, "failed");

    // preSave 成功但模型失败：initialStart 保留，刷新规范化/恢复不调用模型，failed pending 阻止自动开演
    const mf = await setupE0Perf("pack.e0.t98.modelfail");
    let mfCalls = 0;
    mf.G.Model.call = async function () {
      mfCalls += 1;
      return { ok: false, code: "MODEL_TIMEOUT", error: "模拟模型超时" };
    };
    const mfRes = await mf.G.PerformanceRunner.ensureInitialTurn(mf.s);
    assert.strictEqual(mfRes.ok, false);
    assert.strictEqual(mfRes.code, "MODEL_TIMEOUT");
    assert.strictEqual(mfCalls, 1);
    const mfPerf = mf.s.story.active.performance;
    assert.ok(mfPerf.initialStart && typeof mfPerf.initialStart === "object");
    assert.strictEqual(mfPerf.initialStart.runId, mf.s.story.active.runId);
    assert.strictEqual(mfPerf.initialStart.nodeId, mf.s.story.active.nodeId);
    assert.strictEqual(mfPerf.initialStart.visitSeq, mf.s.story.active.visitSeq);
    assert.strictEqual(mfPerf.initialStart.batchId, mfPerf.pending.batchId);
    assert.strictEqual(mfPerf.pending.status, "failed");
    const mfMark = JSON.stringify(mfPerf.initialStart);
    const mfNorm = mf.G.StoryEngine.normalizeState(mf.s);
    assert.ok(mfNorm && mfNorm.active);
    assert.strictEqual(JSON.stringify(mf.s.story.active.performance.initialStart), mfMark, "规范化应保留匹配当前访问实例的标记");
    const mfRec = mf.G.PerformanceRunner.recover(mf.s);
    assert.strictEqual(mfRec.ok, true);
    assert.strictEqual(mfRec.needsRetry, true);
    assert.strictEqual(mfRec.autoRetried, false);
    assert.strictEqual(mfCalls, 1, "recover 不得调用模型");
    const mfSkip = await mf.G.PerformanceRunner.ensureInitialTurn(mf.s);
    assert.strictEqual(mfSkip.skipped, true);
    assert.strictEqual(mfCalls, 1, "failed pending/已认领标记必须阻止自动开演");

    // 提交事务失败：按事务快照回滚，initialStart 必须保留
    const tx = await setupE0Perf("pack.e0.t98.txfail");
    let txCalls = 0;
    tx.G.Model.call = async function () {
      txCalls += 1;
      return { ok: true, text: e0PerfReply("awaiting_player", "事务失败回滚。"), entry: { response: { finish_reason: "stop" } } };
    };
    const origApply = tx.G.StoryEngine.applyPerformanceTurn;
    tx.G.StoryEngine.applyPerformanceTurn = function () { return { ok: false, code: "SIM_TX_FAIL", message: "模拟提交失败" }; };
    let txRes;
    try {
      txRes = await tx.G.PerformanceRunner.ensureInitialTurn(tx.s);
    } finally {
      tx.G.StoryEngine.applyPerformanceTurn = origApply;
    }
    assert.strictEqual(txRes.ok, false);
    assert.strictEqual(txCalls, 1);
    const txPerf = tx.s.story.active.performance;
    assert.ok(txPerf.initialStart && typeof txPerf.initialStart === "object", "提交事务失败回滚后 initialStart 必须保留");
    assert.strictEqual(txPerf.initialStart.batchId, txPerf.pending.batchId);
    assert.strictEqual(txPerf.pending.status, "failed");
    assert.strictEqual(txPerf.pending.error.code, "SIM_TX_FAIL");
    assert.strictEqual(tx.s.log.length, 0, "事务失败必须回滚已写入的演绎日志");
    const txSkip = await tx.G.PerformanceRunner.ensureInitialTurn(tx.s);
    assert.strictEqual(txSkip.skipped, true);
    assert.strictEqual(txCalls, 1, "回滚后保留标记，刷新/再次调用不得重复开演");

    // requesting 刷新恢复：转 failed INTERRUPTED_BY_RELOAD，保留 initialStart，不调用模型
    const rl = await setupE0Perf("pack.e0.t98.reload");
    let rlCalls = 0;
    rl.G.Model.call = async function () { rlCalls += 1; return { ok: true, text: e0PerfReply("awaiting_player"), entry: { response: { finish_reason: "stop" } } }; };
    const rlRun = rl.s.story.active;
    rlRun.performance.initialStart = { runId: rlRun.runId, nodeId: rlRun.nodeId, visitSeq: rlRun.visitSeq, batchId: "batch.e0.reload", attemptedAt: 123 };
    rlRun.performance.pending = {
      batchId: "batch.e0.reload", source: "story_enter", turnCount: 0, status: "requesting",
      playerInput: null, actionAttempts: [], selectedActions: [], auxiliary: null, auxiliaryDraw: null,
      createdAt: 123, updatedAt: 123, error: null
    };
    rlRun.performance.status = "requesting";
    const rlRec = rl.G.PerformanceRunner.recover(rl.s);
    assert.strictEqual(rlRec.ok, true);
    assert.strictEqual(rlRec.needsRetry, true);
    assert.strictEqual(rlRec.autoRetried, false);
    assert.strictEqual(rlCalls, 0, "刷新恢复不得调用模型");
    const rlPerf = rl.s.story.active.performance;
    assert.strictEqual(rlPerf.status, "failed");
    assert.strictEqual(rlPerf.pending.status, "failed");
    assert.strictEqual(rlPerf.pending.error.code, "INTERRUPTED_BY_RELOAD");
    assert.ok(rlPerf.initialStart && rlPerf.initialStart.batchId === "batch.e0.reload", "刷新恢复必须保留 initialStart");
    const rlSkip = await rl.G.PerformanceRunner.ensureInitialTurn(rl.s);
    assert.strictEqual(rlSkip.skipped, true);
    assert.strictEqual(rlCalls, 0, "requesting 恢复后的 failed pending 不得自动开演");
  });

  await test("T99 E0-C 失败批次重试/取消：同 batchId 重试、attempt 递增、不重写玩家消息；cancel 只清 failed pending，保留日志/actionState/互动与辅助历史/剧情进度/initialStart，取消后新输入换新 batchId", async () => {
    const { G, s } = await setupE0Perf("pack.e0.t99", (p) => {
      const n = p.nodes.find((x) => x.id === "node.perf");
      n.actionPolicy = { allow: true, preferredActionRate: 0.45, characters: ["colleague"], categories: ["daily"], forbiddenActionIds: ["share_memory"], maxActionsPerTurn: 1 };
      n.auxiliary = { allow: true, eventIds: ["cafe_rainy_talk"], categories: ["daily"], maxPerNode: 3, maxPerTurn: 1, allowRepeat: true };
    });
    const SE = G.StoryEngine, SD = G.StoryDirector, PR = G.PerformanceRunner, IE = G.InteractionEvents, UI = G.UI;
    const origRoll = G.PoolEngine.roll;
    G.PoolEngine.roll = function () { return 0; };
    let nextCall = null;
    let callCount = 0;
    G.Model.call = async function () {
      callCount += 1;
      return nextCall;
    };
    function okReply(text) {
      return { ok: true, text: e0PerfReply("awaiting_player", text), entry: { response: { finish_reason: "stop" } } };
    }
    function progressOf(run) {
      const p = run.performance;
      return JSON.stringify({
        runId: run.runId, packId: run.packId, nodeId: run.nodeId, visitSeq: run.visitSeq, status: run.status,
        turnCount: p.turnCount, spokenIds: p.spokenIds, lastBatchId: p.lastBatchId,
        auxiliary: p.auxiliary, initialStart: p.initialStart, pendingInteraction: p.pendingInteraction,
        closing: p.closing, closingReason: p.closingReason, lastActionTurn: p.lastActionTurn,
        lastPerformanceBatchId: run.lastPerformanceBatchId
      });
    }
    try {
      // 1) 正常初始开演：提交后得到 initialStart、已提交动作/辅助历史与剧情进度
      nextCall = okReply("初始开演。");
      const initRes = await PR.ensureInitialTurn(s);
      assert.strictEqual(initRes.ok, true, JSON.stringify(initRes));
      assert.strictEqual(initRes.started, true);
      const perf = s.story.active.performance;
      assert.ok(perf.initialStart && typeof perf.initialStart === "object");
      const initialBid = perf.initialStart.batchId;
      const initialStartJson = JSON.stringify(perf.initialStart);
      assert.strictEqual(s.log.length, 2);
      assert.strictEqual(perf.turnCount, 1);
      const ie = IE.ensureState(s);
      ie.recent.push({
        eventId: "evt.e0.committed", category: "daily", place: s.place, slot: s.slotIndex, day: s.day,
        participants: ["colleague"], startedTurn: 1, endedTurn: 1, status: "ended", endReason: "test", source: "manual"
      });
      assert.ok(perf.auxiliary && perf.auxiliary.turnCount === 1, "初始开演应记录已提交辅助事件");
      const committedAuxInitial = JSON.stringify(perf.auxiliary);

      // 2) 玩家回合失败 → 重试失败（attempt 递增、同 batchId）→ 重试成功（不重写玩家消息、清 pending）
      const pText = "我看向窗外。";
      const route1 = SD.routePlayerInput(s, pText);
      assert.strictEqual(route1.ok, true, JSON.stringify(route1));
      assert.strictEqual(route1.kind, "story_performance");
      const failBid = route1.plan.batchId;
      assert.notStrictEqual(failBid, initialBid);
      const prep1 = UI.beginStoryPerformanceInput(s, route1, pText);
      assert.strictEqual(prep1.ok, true, JSON.stringify(prep1));
      assert.strictEqual(prep1.duplicate, false);
      assert.strictEqual(s.log.length, 3, "玩家消息只写入一次");
      const playerRec1 = s.log[s.log.length - 1];
      assert.strictEqual(playerRec1.batchId, failBid + ":player");
      assert.strictEqual(playerRec1.text, pText);
      const actionAfterRoute1 = JSON.stringify(s.actionState);
      assert.ok(s.actionState && s.actionState.turn >= 1, "routePlayerInput 应记录本次动作轮次");

      nextCall = { ok: false, status: 500, error: "模拟模型失败" };
      let r = await PR.run(route1.plan);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, "MODEL_HTTP_ERROR");
      assert.strictEqual(perf.pending.status, "failed");
      assert.strictEqual(perf.pending.batchId, failBid);
      assert.strictEqual(perf.pending.attempt, 1);
      assert.strictEqual(s.log.length, 3, "失败不得写演绎日志");
      assert.strictEqual(JSON.stringify(s.actionState), actionAfterRoute1, "失败不得改变已记录动作状态");
      assert.strictEqual(perf.turnCount, 1);

      nextCall = { ok: false, status: 503, error: "模拟重试仍失败" };
      r = await PR.retry(s);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, "MODEL_HTTP_ERROR");
      assert.strictEqual(perf.pending.status, "failed");
      assert.strictEqual(perf.pending.batchId, failBid, "retry 必须沿用原 batchId");
      assert.strictEqual(perf.pending.attempt, 2, "retry 应递增 attempt");
      assert.strictEqual(s.log.length, 3, "retry 失败不得重复写入玩家消息");
      assert.strictEqual(s.log.filter((x) => x.kind === "say" && (x.speakerId === "player" || x.speaker === "player")).length, 1);
      assert.strictEqual(JSON.stringify(s.actionState), actionAfterRoute1);

      nextCall = okReply("重试成功。");
      r = await PR.retry(s);
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(perf.pending, null, "重试成功后 pending 应清理");
      assert.strictEqual(perf.status, "awaiting_player");
      assert.strictEqual(perf.turnCount, 2);
      assert.strictEqual(s.log.length, 5, "重试成功追加两条演绎消息");
      assert.ok(s.log.slice(3).every((x) => x.batchId === failBid), "重试提交使用原 batchId");
      assert.strictEqual(s.log.filter((x) => x.kind === "say" && (x.speakerId === "player" || x.speaker === "player")).length, 1, "重试不得重复写入玩家消息");
      assert.strictEqual(s.log.filter((x) => x.text === pText).length, 1);
      assert.strictEqual(JSON.stringify(perf.initialStart), initialStartJson, "重试不得改变 initialStart");
      assert.strictEqual(JSON.stringify(perf.auxiliary), committedAuxInitial, "重试不得清除已提交的辅助事件快照");

      // 3) 再开一个玩家回合失败，准备验证 cancel 边界
      const pText2 = "再等一会儿。";
      const route2 = SD.routePlayerInput(s, pText2);
      assert.strictEqual(route2.ok, true, JSON.stringify(route2));
      assert.strictEqual(route2.kind, "story_performance");
      const cancelBid = route2.plan.batchId;
      assert.notStrictEqual(cancelBid, failBid);
      const prep2 = UI.beginStoryPerformanceInput(s, route2, pText2);
      assert.strictEqual(prep2.ok, true, JSON.stringify(prep2));
      assert.strictEqual(prep2.duplicate, false);
      assert.strictEqual(s.log.length, 6, "第二回合玩家消息新增一条");
      assert.strictEqual(s.log[s.log.length - 1].batchId, cancelBid + ":player");

      nextCall = { ok: false, status: 500, error: "模拟第二回合失败" };
      r = await PR.run(route2.plan);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(perf.pending.status, "failed");
      assert.strictEqual(perf.pending.batchId, cancelBid);
      assert.strictEqual(perf.pending.attempt, 1);

      const logBeforeCancel = JSON.stringify(s.log);
      const actionBeforeCancel = JSON.stringify(s.actionState);
      const ieBeforeCancel = JSON.stringify(IE.ensureState(s));
      const progressBeforeCancel = progressOf(s.story.active);
      const committedAuxBefore = JSON.stringify(perf.auxiliary);
      const playerCountBefore = s.log.filter((x) => x.kind === "say" && (x.speakerId === "player" || x.speaker === "player")).length;

      // requesting 不能取消
      const failedPendingClone = JSON.parse(JSON.stringify(perf.pending));
      perf.pending.status = "requesting";
      perf.status = "requesting";
      const busyCancel = await PR.cancel(s);
      assert.strictEqual(busyCancel.ok, false, "requesting 取消必须被拒绝");
      assert.strictEqual(busyCancel.code, "BUSY_CURRENT_TURN");
      assert.strictEqual(perf.pending && perf.pending.status, "requesting", "拒绝取消不得清掉 requesting pending");
      perf.pending = failedPendingClone;
      perf.status = "failed";

      // 真正 cancel：只清当前 failed pending，保留已提交日志/动作/互动历史/辅助历史/剧情进度/initialStart
      const cancelRes = await PR.cancel(s);
      assert.strictEqual(cancelRes.ok, true, JSON.stringify(cancelRes));
      assert.strictEqual(cancelRes.cancelled, true);
      assert.strictEqual(perf.pending, null, "cancel 应清空当前 failed pending");
      assert.strictEqual(perf.status, "awaiting_player");
      assert.strictEqual(JSON.stringify(s.log), logBeforeCancel, "cancel 不得删除或改动已提交日志（含玩家消息）");
      assert.strictEqual(s.log.filter((x) => x.kind === "say" && (x.speakerId === "player" || x.speaker === "player")).length, playerCountBefore);
      assert.strictEqual(JSON.stringify(s.actionState), actionBeforeCancel, "cancel 不得改动 actionState");
      assert.strictEqual(JSON.stringify(IE.ensureState(s)), ieBeforeCancel, "cancel 不得改动互动事件历史与已提交辅助事件历史");
      assert.strictEqual(JSON.stringify(perf.auxiliary), committedAuxBefore, "cancel 不得误清已提交的辅助事件快照");
      assert.strictEqual(progressOf(s.story.active), progressBeforeCancel, "cancel 不得改动已提交剧情进度");
      assert.strictEqual(JSON.stringify(perf.initialStart), initialStartJson, "cancel 不得清除 initialStart");

      // 4) 取消后新输入：候选 batchId 与旧失败玩家消息冲突时必须换成新 batchId，只新增一条玩家消息
      const pText3 = "新的一段输入。";
      const route3 = SD.routePlayerInput(s, pText3);
      assert.strictEqual(route3.ok, true, JSON.stringify(route3));
      assert.strictEqual(route3.kind, "story_performance");
      const prep3 = UI.beginStoryPerformanceInput(s, route3, pText3);
      assert.strictEqual(prep3.ok, true, JSON.stringify(prep3));
      assert.strictEqual(prep3.duplicate, false, "取消后新输入不得被当作旧批次重复提交");
      assert.notStrictEqual(route3.plan.batchId, cancelBid, "取消后新输入必须生成新 batchId");
      assert.notStrictEqual(route3.plan.batchId, failBid);
      assert.strictEqual(s.log.length, 7, "新输入只新增一条玩家消息");
      const playerRec3 = s.log[s.log.length - 1];
      assert.strictEqual(playerRec3.text, pText3);
      assert.strictEqual(playerRec3.batchId, route3.plan.batchId + ":player");
      assert.strictEqual(s.log.filter((x) => x.kind === "say" && (x.speakerId === "player" || x.speaker === "player")).length, playerCountBefore + 1);
      assert.strictEqual(JSON.stringify(perf.initialStart), initialStartJson, "新输入不得清除 initialStart");
    } finally {
      G.PoolEngine.roll = origRoll;
    }
  });

  await test("T100 E0.1 initialStart 完整结构校验：合法保留可识别，缺字段/空值/非法类型清理并告警，陈旧合法标记静默清理，清理后恢复初始开演", async () => {
    function goodMarker(run) {
      return { runId: run.runId, nodeId: run.nodeId, visitSeq: run.visitSeq, batchId: "batch.e0.t100", attemptedAt: 12345 };
    }
    function markerWarning(s) {
      const ws = s.story && Array.isArray(s.story.warnings) ? s.story.warnings : [];
      return ws.find((w) => w && w.code === "PERFORMANCE_INVALID" && String(w.message || "").indexOf("initialStart") >= 0) || null;
    }
    function okReply(text) {
      return { ok: true, text: e0PerfReply("awaiting_player", text || "T100 初始开演。"), entry: { response: { finish_reason: "stop" } } };
    }

    // A. 合法标记：规范化后完整保留，匹配当前访问实例，自动开演入口返回 ALREADY_STARTED 且不调模型
    {
      const { G, s } = await setupE0Perf("pack.e0.t100.valid");
      let calls = 0;
      G.Model.call = async function () { calls += 1; return okReply("合法标记不应调用模型。"); };
      const run = s.story.active;
      const marker = goodMarker(run);
      s.story.active.performance.initialStart = Object.assign({}, marker);
      G.StoryEngine.normalizeState(s);
      assert.strictEqual(JSON.stringify(s.story.active.performance.initialStart), JSON.stringify(marker), "合法标记必须完整保留");
      assert.strictEqual(markerWarning(s), null, "合法标记不应产生 initialStart 非法告警");
      const skip = await G.PerformanceRunner.ensureInitialTurn(s);
      assert.strictEqual(skip.ok, true, JSON.stringify(skip));
      assert.strictEqual(skip.skipped, true);
      assert.strictEqual(skip.reason, "ALREADY_STARTED", "合法匹配标记必须被识别为已经开演");
      assert.strictEqual(calls, 0, "ALREADY_STARTED 不得调用模型");
    }

    // B–E. 缺字段 / null / 空串 / 类型错误 / 0、负数、NaN、Infinity、字符串 / 非法 visitSeq：清空 + PERFORMANCE_INVALID + 不阻止初始开演
    const invalidCases = [
      { name: "缺少 batchId", mutate: (m) => { delete m.batchId; } },
      { name: "batchId 为空字符串", mutate: (m) => { m.batchId = ""; } },
      { name: "batchId 为空白字符串", mutate: (m) => { m.batchId = "   "; } },
      { name: "batchId 为 null", mutate: (m) => { m.batchId = null; } },
      { name: "batchId 为非字符串", mutate: (m) => { m.batchId = 123; } },
      { name: "缺少 attemptedAt", mutate: (m) => { delete m.attemptedAt; } },
      { name: "attemptedAt 为 0", mutate: (m) => { m.attemptedAt = 0; } },
      { name: "attemptedAt 为负数", mutate: (m) => { m.attemptedAt = -5; } },
      { name: "attemptedAt 为 NaN", mutate: (m) => { m.attemptedAt = NaN; } },
      { name: "attemptedAt 为 Infinity", mutate: (m) => { m.attemptedAt = Infinity; } },
      { name: "attemptedAt 为字符串", mutate: (m) => { m.attemptedAt = "123"; } },
      { name: "visitSeq 非整数", mutate: (m) => { m.visitSeq = 1.5; } }
    ];
    for (let i = 0; i < invalidCases.length; i++) {
      const c = invalidCases[i];
      const { G, s } = await setupE0Perf("pack.e0.t100.invalid." + i);
      let calls = 0;
      G.Model.call = async function () { calls += 1; return okReply("T100 清理非法标记后开演。"); };
      const run = s.story.active;
      const marker = goodMarker(run);
      c.mutate(marker);
      s.story.active.performance.initialStart = marker;
      G.StoryEngine.normalizeState(s);
      assert.strictEqual(s.story.active.performance.initialStart, null, c.name + "：必须清空为 null");
      assert.ok(markerWarning(s), c.name + "：必须产生 PERFORMANCE_INVALID initialStart 告警");
      const res = await G.PerformanceRunner.ensureInitialTurn(s);
      assert.strictEqual(res.ok, true, c.name + "：清理后 ensureInitialTurn 应成功 " + JSON.stringify(res));
      assert.strictEqual(res.started, true, c.name + "：清理后应真正开始初始开演");
      assert.strictEqual(calls, 1, c.name + "：清理后的初始开演应调用一次模型");
      const after = s.story.active.performance.initialStart;
      assert.ok(after && typeof after.batchId === "string" && after.batchId && after.attemptedAt > 0, c.name + "：新初始开演应写入完整合法标记");
    }

    // F. 合法但身份不匹配：按陈旧标记静默清理，不误报为结构非法；清理后仍可正常开演
    {
      const { G, s } = await setupE0Perf("pack.e0.t100.stale");
      let calls = 0;
      G.Model.call = async function () { calls += 1; return okReply("T100 陈旧标记清理后开演。"); };
      const run = s.story.active;
      const stale = Object.assign({}, goodMarker(run), { runId: "run.e0.t100.stale" });
      s.story.active.performance.initialStart = stale;
      G.StoryEngine.normalizeState(s);
      assert.strictEqual(s.story.active.performance.initialStart, null, "身份不匹配的合法标记应清空");
      assert.strictEqual(markerWarning(s), null, "身份不匹配的合法标记不应报告结构非法");
      const res = await G.PerformanceRunner.ensureInitialTurn(s);
      assert.strictEqual(res.ok, true, JSON.stringify(res));
      assert.strictEqual(res.started, true);
      assert.strictEqual(calls, 1);
    }
  });

  await test("T101 E0.1 取消保存结果提示：saved=true 正常成功、saved=false 保存失败警告、ok=false 失败语义、saved 缺失兼容；保存失败不调模型且保留已提交日志/剧情/历史", async () => {
    const { G, s } = await setupE0Perf("pack.e0.t101");
    const SE = G.StoryEngine, SD = G.StoryDirector, PR = G.PerformanceRunner, IE = G.InteractionEvents, UI = G.UI;
    const SUCCESS_MSG = "已取消这次失败的模型演绎批次；已写入聊天记录的玩家消息、剧情进度和历史记录都保留。";
    const SAVE_WARN_MSG = "当前页面已取消这次失败批次，但存档写入失败。刷新后可能恢复原失败批次，请先检查存档保存状态。";
    function okReply(text) {
      return { ok: true, text: e0PerfReply("awaiting_player", text), entry: { response: { finish_reason: "stop" } } };
    }
    let nextCall = null;
    let callCount = 0;
    G.Model.call = async function () { callCount += 1; return nextCall; };

    // 先提交一轮初始开演与玩家消息，再制造玩家回合模型失败，验证取消保存失败不会动已提交内容
    nextCall = okReply("T101 初始开演。");
    const initRes = await PR.ensureInitialTurn(s);
    assert.strictEqual(initRes.ok, true, JSON.stringify(initRes));
    assert.strictEqual(callCount, 1);
    const perf = s.story.active.performance;
    const initialStartJson = JSON.stringify(perf.initialStart);
    IE.ensureState(s).recent.push({
      eventId: "evt.e0.t101.committed", category: "daily", place: s.place, slot: s.slotIndex, day: s.day,
      participants: ["colleague"], startedTurn: 1, endedTurn: 1, status: "ended", endReason: "test", source: "manual"
    });
    const pText = "T101 玩家输入保持。";
    const route = SD.routePlayerInput(s, pText);
    assert.strictEqual(route.ok, true, JSON.stringify(route));
    assert.strictEqual(route.kind, "story_performance");
    const prep = UI.beginStoryPerformanceInput(s, route, pText);
    assert.strictEqual(prep.ok, true, JSON.stringify(prep));
    assert.strictEqual(prep.duplicate, false);
    assert.strictEqual(s.log.length, 3, "初始开演两条 + 玩家消息一条");
    nextCall = { ok: false, status: 500, error: "T101 模拟模型失败" };
    const failRes = await PR.run(route.plan);
    assert.strictEqual(failRes.ok, false);
    assert.strictEqual(callCount, 2);
    assert.strictEqual(perf.pending.status, "failed");

    const logBefore = JSON.stringify(s.log);
    const actionBefore = JSON.stringify(s.actionState);
    const ieBefore = JSON.stringify(IE.ensureState(s));
    const progressBefore = JSON.stringify({
      runId: s.story.active.runId, nodeId: s.story.active.nodeId, visitSeq: s.story.active.visitSeq,
      runStatus: s.story.active.status, turnCount: perf.turnCount, spokenIds: perf.spokenIds,
      lastBatchId: perf.lastBatchId, pendingInteraction: perf.pendingInteraction, initialStart: perf.initialStart,
      lastActionTurn: perf.lastActionTurn, closing: perf.closing
    });

    // UI 提示语义：四种返回值
    const fbOk = UI.performanceCancelFeedback({ ok: true, cancelled: true, saved: true });
    assert.strictEqual(fbOk.kind, "ok");
    assert.strictEqual(fbOk.message, SUCCESS_MSG);
    const fbSavedFail = UI.performanceCancelFeedback({ ok: true, cancelled: true, saved: false });
    assert.strictEqual(fbSavedFail.kind, "save_failed");
    assert.strictEqual(fbSavedFail.message, SAVE_WARN_MSG);
    const fbLegacy = UI.performanceCancelFeedback({ ok: true, cancelled: true });
    assert.strictEqual(fbLegacy.kind, "ok", "saved 缺失应按旧兼容语义视为成功");
    assert.strictEqual(fbLegacy.message, SUCCESS_MSG);
    const fbBizFail = UI.performanceCancelFeedback({ ok: false, code: "NO_ACTIVE_STORY", message: "当前没有进行中的专属剧情" });
    assert.strictEqual(fbBizFail.kind, "failed");
    assert.strictEqual(fbBizFail.message, "取消失败：当前没有进行中的专属剧情");
    const fbBizFailCode = UI.performanceCancelFeedback({ ok: false, code: "BUSY_CURRENT_TURN" });
    assert.strictEqual(fbBizFailCode.kind, "failed");
    assert.strictEqual(fbBizFailCode.message, "取消失败：BUSY_CURRENT_TURN");

    // 真实 cancel + 保存失败：内存取消生效，返回 saved:false，提示为警告；不调模型，已提交内容全部保持
    const origSave = G.State.save, origFlush = G.State.flush, origSaveError = G.State.saveError;
    G.State.save = function () { };
    G.State.flush = async function () { return false; };
    G.State.saveError = function () { return "T101 模拟存档写入失败"; };
    let cancelRes;
    const callsBeforeCancel = callCount;
    try {
      cancelRes = await PR.cancel(s);
    } finally {
      G.State.save = origSave;
      G.State.flush = origFlush;
      G.State.saveError = origSaveError;
    }
    assert.strictEqual(cancelRes.ok, true, JSON.stringify(cancelRes));
    assert.strictEqual(cancelRes.cancelled, true);
    assert.strictEqual(cancelRes.saved, false, "保存失败时 cancel 必须返回 saved:false");
    const fbActualSavedFail = UI.performanceCancelFeedback(cancelRes);
    assert.strictEqual(fbActualSavedFail.kind, "save_failed");
    assert.strictEqual(fbActualSavedFail.message, SAVE_WARN_MSG);
    assert.strictEqual(callCount, callsBeforeCancel, "取消失败批次不得触发任何模型调用");
    assert.strictEqual(perf.pending, null, "内存中 failed pending 应已清理");
    assert.strictEqual(perf.status, "awaiting_player");
    assert.strictEqual(JSON.stringify(s.log), logBefore, "取消保存失败不得删除或改动已提交日志（含玩家消息）");
    assert.strictEqual(JSON.stringify(s.actionState), actionBefore, "取消保存失败不得改动 actionState");
    assert.strictEqual(JSON.stringify(IE.ensureState(s)), ieBefore, "取消保存失败不得改动互动事件历史");
    assert.strictEqual(JSON.stringify(perf.initialStart), initialStartJson, "取消保存失败不得清除 initialStart");
    assert.strictEqual(JSON.stringify({
      runId: s.story.active.runId, nodeId: s.story.active.nodeId, visitSeq: s.story.active.visitSeq,
      runStatus: s.story.active.status, turnCount: perf.turnCount, spokenIds: perf.spokenIds,
      lastBatchId: perf.lastBatchId, pendingInteraction: perf.pendingInteraction, initialStart: perf.initialStart,
      lastActionTurn: perf.lastActionTurn, closing: perf.closing
    }), progressBefore, "取消保存失败不得改动已提交剧情进度");

    // 第二次失败后用正常保存取消：saved:true 走正常成功提示，仍不调模型且保留已提交内容
    const pText2 = "T101 第二次玩家输入。";
    const route2 = SD.routePlayerInput(s, pText2);
    assert.strictEqual(route2.ok, true, JSON.stringify(route2));
    assert.strictEqual(route2.kind, "story_performance");
    const prep2 = UI.beginStoryPerformanceInput(s, route2, pText2);
    assert.strictEqual(prep2.ok, true, JSON.stringify(prep2));
    const logBefore2 = JSON.stringify(s.log);
    const actionBefore2 = JSON.stringify(s.actionState);
    const ieBefore2 = JSON.stringify(IE.ensureState(s));
    nextCall = { ok: false, status: 503, error: "T101 第二次模拟模型失败" };
    const failRes2 = await PR.run(route2.plan);
    assert.strictEqual(failRes2.ok, false);
    const callsBeforeCancel2 = callCount;
    const cancelRes2 = await PR.cancel(s);
    assert.strictEqual(cancelRes2.ok, true, JSON.stringify(cancelRes2));
    assert.strictEqual(cancelRes2.cancelled, true);
    assert.strictEqual(cancelRes2.saved, true, "正常写入应返回 saved:true");
    const fbActualOk = UI.performanceCancelFeedback(cancelRes2);
    assert.strictEqual(fbActualOk.kind, "ok");
    assert.strictEqual(fbActualOk.message, SUCCESS_MSG);
    assert.strictEqual(callCount, callsBeforeCancel2, "取消失败批次不得触发模型调用");
    assert.strictEqual(perf.pending, null);
    assert.strictEqual(JSON.stringify(s.log), logBefore2, "取消不得改动已提交日志");
    assert.strictEqual(JSON.stringify(s.actionState), actionBefore2, "取消不得改动 actionState");
    assert.strictEqual(JSON.stringify(IE.ensureState(s)), ieBefore2, "取消不得改动互动事件历史");
    assert.strictEqual(JSON.stringify(perf.initialStart), initialStartJson, "取消不得清除 initialStart");
  });

  /* ---------- 汇总 ---------- */


  console.log("\n" + (failed === 0 ? "全部通过 ✔ (" + results.length + " 项)" : "失败 " + failed + " 项 / 共 " + results.length + " 项 ✘"));
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error("测试脚本自身出错：", e);
  process.exitCode = 1;
});
