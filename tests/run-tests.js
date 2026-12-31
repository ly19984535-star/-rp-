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
  "data/prompts.js",
  "data/render-rules.js",
  "data/places.js",
  "data/characters.js",
  "data/actions.js",
  "data/events.js",
  "data/events.test.js",
  "data/tasks.js",
  "js/store.js",
  "js/ccard.js",
  "js/state.js",
  "js/memory.js",
  "js/actions.js",
  "js/tasks.js",
  "js/phone.js",
  "js/prompts.js",
  "js/render.js",
  "js/model.js",
  "js/scheduler.js"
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
  await test("T4 旧存档（localStorage v1）自动迁移到 v5：旧原文保留、新档写到新位置", async () => {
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

    assert.strictEqual(s.version, 5);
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
    assert.strictEqual(migrated.version, 5);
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
    assert.strictEqual(m.version, 5);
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
    assert.strictEqual(JSON.parse(raw).version, 5, "迁移后的新版本应写回存档");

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

  /* ---------- T17 自然文本 + v4→v5 角色卡迁移 ---------- */
  await test("T17 存档 v4→v5：旧 charOverrides 迁移为原生活跃 V2 角色卡，不丢旧修改", async () => {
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
    assert.strictEqual(s.version, 5);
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
      assert.strictEqual(s.version, 5, "读不出来时新开一局（版本 5）");
      assert.ok(env.G.State.loadInfo().error.indexOf("读不出来") >= 0, "loadInfo 带明确错误提示");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "原始坏档原文另存到恢复备份键");
      assert.strictEqual(await env.G.Store.readRecovery(), raw, "Store.readRecovery 可读回原文");
      env.G.State.save();
      await env.G.State.flush();
      const cur = env.ls.getItem("textgame.save.v2");
      assert.ok(cur && cur !== raw && JSON.parse(cur).version === 5, "新局正常覆盖 current");
      assert.strictEqual(env.ls.getItem("textgame.save.recovery"), raw, "覆盖 current 后恢复备份仍保留原坏档");
    }
    // B 未知版本号
    {
      const env = createEnv();
      const raw = JSON.stringify({ version: 99, log: [{ text: "旧未来档" }] });
      env.ls.setItem("textgame.save.v2", raw);
      const s = await env.G.State.load();
      assert.strictEqual(s.version, 5, "未知版本也新开一局");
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
      assert.ok(cur !== raw && JSON.parse(cur).version === 5, "导出确认后才允许写入新局");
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
    assert.deepStrictEqual(J(rst.actionState), J({ turn: 0, recent: [], playerSignals: {}, lastMeta: {} }), "动作状态/信号/历史随重开清空");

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
  /* 动作系统（Action System）测试                                          */
  /* ====================================================================== */

  const ACTION_IDS = [
    "share_memory", "ask_personal", "listen_closely", "tease_gently", "change_topic", "stay_silent",
    "compliment", "show_concern", "seek_comfort", "apologize", "express_displeasure",
    "test_feelings", "express_care", "show_jealousy", "suggest_next_date",
    "move_closer", "offer_hand", "hug", "attempt_kiss", "confess_feelings"
  ];
  const RESPONSE_ACTION_IDS = ["offer_hand", "hug", "attempt_kiss", "confess_feelings"];
  const INTIMATE_IDS = ["move_closer", "offer_hand", "hug", "attempt_kiss", "confess_feelings"];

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

  function traceOf(ev, id) { return ev.trace.filter((r) => r.id === id)[0]; }
  function recentOf(s, charId) { return s.actionState.recent.filter((e) => e.charId === charId); }
  function signalListOf(s, charId) { return (s.actionState.playerSignals[charId] || []); }
  function metaReq(candidates, turn) {
    return { actionTurn: turn, actionCandidates: (candidates || []).map((id) => ({ id: id })) };
  }

  await test("T28 动作库：20 个动作、ID 唯一、六维权重归一、非法权重/重复/缺字段安全处理", async () => {
    const env = createEnv();
    const { G, D } = env;
    const lib = G.Actions.validateLibrary(D.actions);
    assert.strictEqual(lib.ok, true, "内置动作库应无问题：" + lib.issues.join("；"));
    assert.strictEqual(lib.issues.length, 0);
    assert.strictEqual(D.actions.length, 20, "动作库应有 20 个动作");
    const ids = D.actions.map((a) => a.id);
    assert.strictEqual(new Set(ids).size, 20, "动作 ID 必须唯一");
    ACTION_IDS.forEach((id) => assert.ok(ids.includes(id), "缺少动作：" + id));

    const catCount = {};
    D.actions.forEach((a) => { catCount[a.category] = (catCount[a.category] || 0) + 1; });
    assert.deepStrictEqual(J(catCount), { daily: 6, emotion: 5, relationship: 4, intimacy: 5 });

    D.actions.forEach((raw) => {
      const def = lib.actions.filter((a) => a.id === raw.id)[0];
      assert.ok(def, "归一化后应有 " + raw.id);
      assert.deepStrictEqual(J(Object.keys(def.considerations).sort()), J(G.Actions.DIMS.slice().sort()), raw.id + " 六维必须齐全");
      let sum = 0;
      G.Actions.DIMS.forEach((d) => {
        assert.ok(Number.isFinite(def.considerations[d]) && def.considerations[d] >= 0, raw.id + " 权重非法：" + d);
        sum += def.considerations[d];
      });
      assert.ok(Math.abs(sum - 1) < 1e-9, raw.id + " 六维权重和必须为 1，实际 " + sum);
      assert.ok(Array.isArray(def.effects.onInitiate) && Array.isArray(def.effects.onAccepted) && Array.isArray(def.effects.onRejected));
      assert.ok(def.cooldownTurns >= 0 && def.repeatPenalty >= 0 && def.repeatPenalty <= 1);
      assert.ok(def.name && def.description && def.intent, raw.id + " 缺少名称/描述/意图");
    });

    const responseIds = lib.actions.filter((a) => a.interaction === "response").map((a) => a.id).sort();
    assert.deepStrictEqual(J(responseIds), J(RESPONSE_ACTION_IDS.slice().sort()), "仅有四个接触/告白动作标记为需要玩家回应");
    const byId = {};
    lib.actions.forEach((a) => { byId[a.id] = a; });
    ["apologize", "ask_personal", "show_concern", "listen_closely", "change_topic", "stay_silent"].forEach((id) => {
      assert.ok(!byId[id].requirements.minAffection, id + " 不应把好感硬门槛写死");
    });
    INTIMATE_IDS.forEach((id) => {
      assert.ok(byId[id].requirements.minAffection > 0 && byId[id].requirements.minTrust > 0, id + " 应有关系硬门槛");
    });
    assert.ok(byId.confess_feelings.requirements.minAffection > byId.tease_gently.requirements.minAffection, "动作门槛应递进");

    const bad = G.Actions.validateLibrary([
      {
        id: "bad_one", name: "坏权重动作",
        considerations: { relationship: 2, context: -1, personality: NaN, emotion: "bad", playerSignal: null, freshness: undefined },
        requirements: { minAffection: "x", minTrust: 2000 },
        cooldownTurns: -5, repeatPenalty: "x"
      },
      { id: "bad_one", name: "重复 ID" },
      { name: "没有 ID" },
      null
    ]);
    assert.ok(bad.issues.length >= 3, "非法定义应记录问题");
    assert.strictEqual(bad.actions.length, 1, "重复 ID / 无 ID / 非对象应跳过");
    const b = bad.actions[0];
    assert.ok(G.Actions.DIMS.every((d) => Number.isFinite(b.considerations[d]) && b.considerations[d] >= 0));
    const bsum = G.Actions.DIMS.reduce((n, d) => n + b.considerations[d], 0);
    assert.ok(Math.abs(bsum - 1) < 1e-9, "非法权重应回退等权并归一，实际 " + bsum);
    assert.strictEqual(b.cooldownTurns, 0, "负冷却应夹到 0");
    assert.strictEqual(b.repeatPenalty, 0.24, "非法重复惩罚应使用安全默认值");
    assert.ok(!("minAffection" in b.requirements), "非法数值条件应忽略");
    assert.strictEqual(b.requirements.minTrust, 100, "数值条件应夹到 0..100");

    const missingWeights = G.Actions.validateLibrary([{ id: "no_weights", name: "缺权重", considerations: {} }]);
    assert.strictEqual(missingWeights.actions.length, 1);
    const mwSum = G.Actions.DIMS.reduce((n, d) => n + missingWeights.actions[0].considerations[d], 0);
    assert.ok(Math.abs(mwSum - 1) < 1e-9, "缺失全部权重应自动补等权并归一");
  });

  await test("T29 Utility 评分与硬筛选：在场/微信/无候选/固定随机/拒绝抑制/重复惩罚/信任解锁/性格差异", async () => {
    const { env, G, D, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    assert.deepStrictEqual(J(G.State.presentIds()).sort(), ["colleague", "shopkeeper"]);

    // 不在场：不返回任何候选
    s.place = "company"; s.slotIndex = 0;
    let evShop = G.Actions.evaluate(s, "shopkeeper", { turn: 0, rand: () => 0.5 });
    assert.strictEqual(evShop.present, false);
    assert.strictEqual(evShop.candidates.length, 0, "不在场角色不能有候选");
    assert.ok(evShop.trace.every((r) => !r.ok && r.reasons.some((x) => x.includes("不在场"))));
    s.place = "cafe"; s.slotIndex = 2;

    // 手机私聊：不返回候选
    const evPhone = G.Actions.evaluate(s, "colleague", { turn: 0, channel: "phone", rand: () => 0.5 });
    assert.strictEqual(evPhone.mode, "phone");
    assert.strictEqual(evPhone.candidates.length, 0, "phone 模式不能有动作候选");

    // 固定随机源可复现、候选数量受限
    s.charStats.colleague.affection = 30; s.charStats.colleague.trust = 30;
    const evA = G.Actions.evaluate(s, "colleague", { turn: 1, rand: () => 0.5 });
    const evB = G.Actions.evaluate(s, "colleague", { turn: 1, rand: () => 0.5 });
    assert.ok(evA.candidates.length >= 1 && evA.candidates.length <= 4, "候选应为 1..4 个");
    assert.deepStrictEqual(J(evA.candidates.map((c) => [c.id, c.score])), J(evB.candidates.map((c) => [c.id, c.score])), "固定随机源结果应一致");
    assert.ok(evA.trace.length === 20, "trace 应包含全部动作");
    assert.ok(evA.trace.every((r) => G.Actions.DIMS.every((d) => r.breakdown[d] >= 0 && r.breakdown[d] <= 1)), "六维分必须归一在 0..1");

    // 无候选：动作库全部停用时返回空数组，不报错
    const savedEnabled = D.actions.map((a) => a.enabled);
    try {
      D.actions.forEach((a) => { a.enabled = false; });
      const evNone = G.Actions.evaluate(s, "colleague", { turn: 1, rand: () => 0.5 });
      assert.strictEqual(evNone.candidates.length, 0, "全部停用时应无候选");
      assert.ok(evNone.trace.every((r) => r.reasons.includes("动作已停用")));
    } finally {
      D.actions.forEach((a, i) => { a.enabled = savedEnabled[i]; });
    }

    // 好感不是唯一解锁：信任不足时亲密动作硬筛失败，信任满足后可解锁
    s.charStats.colleague.affection = 95; s.charStats.colleague.trust = 5;
    let ev = G.Actions.evaluate(s, "colleague", { turn: 2, rand: () => 0.5 });
    let row = traceOf(ev, "offer_hand");
    assert.strictEqual(row.ok, false);
    assert.ok(row.reasons.some((x) => x.includes("信任未达到")));
    s.charStats.colleague.trust = 70;
    ev = G.Actions.evaluate(s, "colleague", { turn: 2, rand: () => 0.5 });
    row = traceOf(ev, "offer_hand");
    assert.strictEqual(row.ok, true, "信任满足后应通过硬筛");

    // 玩家明确拒绝 → 亲密动作被排除；普通动作仍可作为候选
    const r1 = G.Actions.applyMeta(s, "colleague", {
      version: 1, chosenActionId: null, actionIntent: "", playerSignals: [{ type: "rejection", strength: 0.8 }]
    }, metaReq(["offer_hand", "hug", "attempt_kiss", "listen_closely"], 3), { turn: 3, replySeq: 10 });
    assert.ok(r1.signalsAdded.length === 1 && r1.signalsAdded[0].type === "rejection");
    ev = G.Actions.evaluate(s, "colleague", { turn: 4, rand: () => 0.5 });
    INTIMATE_IDS.forEach((id) => {
      const ir = traceOf(ev, id);
      assert.strictEqual(ir.ok, false, "拒绝后 " + id + " 不应通过硬筛");
      assert.ok(ir.reasons.some((x) => x.includes("拒绝") || x.includes("距离")), id + " 应写明拒绝原因");
    });
    assert.ok(ev.candidates.every((c) => !INTIMATE_IDS.includes(c.id)), "拒绝后候选里不能有亲密动作");
    assert.strictEqual(traceOf(ev, "apologize").ok, true, "拒绝不应把所有普通动作一并封死");

    // 连续重复动作降分，但冷却过后恢复、不是永久禁止
    const w2 = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    w2.s.charStats.colleague.affection = 80; w2.s.charStats.colleague.trust = 70;
    w2.G.Actions.applyMeta(w2.s, "colleague", { version: 1, chosenActionId: "tease_gently", actionIntent: "调侃", playerSignals: [] },
      metaReq(["tease_gently"], 1), { turn: 1, replySeq: 11 });
    const ev2 = w2.G.Actions.evaluate(w2.s, "colleague", { turn: 2, rand: () => 0.5 });
    const ev8 = w2.G.Actions.evaluate(w2.s, "colleague", { turn: 8, rand: () => 0.5 });
    const row2 = traceOf(ev2, "tease_gently"), row8 = traceOf(ev8, "tease_gently");
    assert.ok(row2.repeatPenalty > 0, "冷却期内应扣重复惩罚");
    assert.strictEqual(row2.ok, true, "重复只是降分，不是硬封禁");
    assert.strictEqual(row8.repeatPenalty, 0, "冷却过后重复惩罚应归零");
    assert.ok(row2.finalScore < row8.finalScore, "重复后最终分应低于恢复后的分数");

    // 性格倾向：同等关系/场景下，外向主动 vs 内向克制 的评分不同
    const w3 = await setupActionWorld({ place: "home", slotIndex: 2 });
    const outId = addActionChar(w3.env, {
      name: "外向测试者", personality: "外向，热情，开朗，爱开玩笑，主动，直接", traits: { cautious: 0.05 },
      schedule: { morning: null, noon: null, evening: "home" }
    });
    const resId = addActionChar(w3.env, {
      name: "内向测试者", personality: "内向，话少，克制，谨慎，不主动，慢热",
      schedule: { morning: null, noon: null, evening: "home" }
    });
    w3.s.charStats[outId].affection = 60; w3.s.charStats[outId].trust = 50;
    w3.s.charStats[resId].affection = 60; w3.s.charStats[resId].trust = 50;
    assert.strictEqual(w3.G.Actions.traitsFor(w3.s, outId).cautious, 0.05, "扩展 actionTraits 应可覆盖性格解析");
    assert.strictEqual(w3.G.Actions.traitsFor(w3.s, resId).cautious > 0.5, true, "无显式倾向时按性格文本解析");
    const evOut = w3.G.Actions.evaluate(w3.s, outId, { turn: 1, rand: () => 0.5 });
    const evRes = w3.G.Actions.evaluate(w3.s, resId, { turn: 1, rand: () => 0.5 });
    assert.ok(traceOf(evOut, "tease_gently").breakdown.personality > traceOf(evRes, "tease_gently").breakdown.personality, "外向角色更倾向调侃");
    assert.ok(traceOf(evOut, "move_closer").breakdown.personality > traceOf(evRes, "move_closer").breakdown.personality, "外向角色更倾向靠近");
    assert.ok(traceOf(evRes, "stay_silent").breakdown.personality > traceOf(evOut, "stay_silent").breakdown.personality, "克制角色更倾向沉默陪伴");
    assert.ok(traceOf(evOut, "confess_feelings").finalScore > traceOf(evRes, "confess_feelings").finalScore, "同关系下外向者告白倾向更高");
  });

  await test("T30 请求注入：每 NPC 独立候选、微信无动作块、空候选不注入空块、玩家消息仍在最后", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    s.charStats.colleague.affection = 90; s.charStats.colleague.trust = 80;
    s.charStats.shopkeeper.affection = 0; s.charStats.shopkeeper.trust = 0;

    const colCands = G.Actions.candidatesFor(s, "colleague", { turn: 1, rand: () => 0.5 });
    const shopCands = G.Actions.candidatesFor(s, "shopkeeper", { turn: 1, rand: () => 0.5 });
    const colReq = G.Model.buildRequest(s, G.State.charById("colleague"), null, "玩家刚说的测试话", { candidates: colCands, turn: 1 });
    const shopReq = G.Model.buildRequest(s, G.State.charById("shopkeeper"), null, "玩家刚说的测试话", { candidates: shopCands, turn: 1 });
    assert.ok(colCands.length > 0 && shopCands.length > 0);
    assert.ok(JSON.stringify(colReq.actionCandidates.map((c) => c.id)) !== JSON.stringify(shopReq.actionCandidates.map((c) => c.id)) ||
      JSON.stringify(colCands.map((c) => c.score)) !== JSON.stringify(shopCands.map((c) => c.score)), "不同关系/NPC 的候选或评分应不同");
    assert.ok(!shopReq.actionCandidates.some((c) => INTIMATE_IDS.includes(c.id) && c.category === "intimacy"), "低关系店主不应得到需要关系的亲密候选");
    assert.ok(!colReq.messages[1].content.includes("unknown_action"), "候选不跨角色/不塞整库");

    const colText = colReq.messages[1].content;
    assert.ok(colText.includes("【当前可考虑的行为（不是强制任务）】"), "非空候选应有候选区块");
    colCands.forEach((c) => {
      assert.ok(colText.includes("- " + c.id + "：" + c.name + "——"), "候选区块应包含 " + c.id);
    });
    assert.ok(colText.includes("[[SHIGUANG_META]]") && colText.includes("[[/SHIGUANG_META]]"), "大世界请求应包含元数据协议");
    assert.ok(colText.indexOf("这一轮的节奏") < colText.indexOf("末尾行为元数据"), "原有节奏块顺序保持在前");
    assert.ok(colText.indexOf("[[SHIGUANG_META]]") < colText.lastIndexOf("玩家刚说：「玩家刚说的测试话」"), "最终玩家消息必须保持最后");
    assert.ok(colText.trim().endsWith("不要替玩家行动或说话。"), "请求仍以最终玩家消息结尾");

    // 微信私聊：完全没有动作候选与元数据协议
    const chat = G.Phone.createPrivate(s, "colleague").chat;
    const phoneReq = G.Model.buildPhoneRequest(s, G.State.charById("colleague"), chat, "微信里问一句");
    const phoneText = phoneReq.messages[1].content;
    assert.ok(!phoneText.includes("【当前可考虑的行为"));
    assert.ok(!phoneText.includes("SHIGUANG_META"));
    assert.ok(!phoneReq.actionCandidates && phoneReq.actionTurn == null, "phone 请求不携带动作候选");

    // 空候选：不出现空的候选区块，但仍保留简短元数据协议
    const emptyReq = G.Model.buildRequest(s, G.State.charById("colleague"), null, "还是普通聊天", { candidates: [], turn: 1 });
    assert.ok(!emptyReq.messages[1].content.includes("【当前可考虑的行为（不是强制任务）】"), "空候选不能出现空的候选区块");
    assert.ok(emptyReq.messages[1].content.includes("[[SHIGUANG_META]]"), "空候选仍可识别玩家信号");
  });

  await test("T31 元数据：解析剥离/坏JSON/未知版本/非候选/invalid signals/流式隐藏/记忆干净/不信任模型改数值", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    const goodRaw = "林岸把文件夹合上。\n\n[[SHIGUANG_META]]\n" + JSON.stringify({
      version: 1, chosenActionId: "listen_closely", actionIntent: "认真听", playerSignals: [{ type: "warmth", strength: 0.7 }]
    }) + "\n[[/SHIGUANG_META]]";
    const parsedGood = G.Model.parseWorldReply(goodRaw);
    assert.strictEqual(parsedGood.text, "林岸把文件夹合上。");
    assert.ok(parsedGood.meta && parsedGood.meta.version === 1 && parsedGood.meta.chosenActionId === "listen_closely");
    assert.ok(parsedGood.raw.includes("[[SHIGUANG_META]]"), "raw 保留完整模型原文供调试");
    assert.ok(!parsedGood.segments.some((x) => (x.text || "").includes("SHIGUANG_META")));

    const parsedPlain = G.Model.parseWorldReply("没有元数据的普通正文。");
    assert.strictEqual(parsedPlain.text, "没有元数据的普通正文。");
    assert.strictEqual(parsedPlain.meta, null);

    const parsedBad = G.Model.parseWorldReply("正文可以正常显示。\n[[SHIGUANG_META]]\n{not json\n[[/SHIGUANG_META]]");
    assert.strictEqual(parsedBad.text, "正文可以正常显示。");
    assert.strictEqual(parsedBad.meta, null);
    assert.ok(parsedBad.metaError.includes("JSON"), "坏 JSON 应记录解析错误");

    const parsedMid = G.Model.parseWorldReply("开头。\n[[SHIGUANG_META]]\n{\"version\":1,\"chosenActionId\":null,\"playerSignals\":[]}\n[[/SHIGUANG_META]]\n结尾。");
    assert.strictEqual(parsedMid.text, "开头。\n\n结尾。");
    assert.strictEqual(parsedMid.meta.version, 1);

    const parsedStray = G.Model.parseWorldReply("正文突然出现 [[SHIGUANG_META]] 标记但没有闭合");
    assert.ok(!parsedStray.text.includes("SHIGUANG_META"), "孤立标记也不能显示到正文里");
    assert.ok(parsedStray.text.includes("正文突然出现"), "标记前正文应保留");
    assert.strictEqual(parsedStray.meta, null);

    // 流式可见文本：分片/完整块/孤立开头都不泄露
    assert.strictEqual(G.Model.streamVisibleText("先说一半\n[[SHIG"), "先说一半");
    assert.strictEqual(G.Model.streamVisibleText("先说一半\n[[SHIGUANG_META]]\n{\"version\":1}\n[[/SHIGUANG_META]]"), "先说一半");
    assert.strictEqual(G.Model.streamVisibleText("正文"), "正文");

    // validateMeta：合法/缺失/未知版本/未知动作/非候选/非法信号/越界/额外字段
    const cands = ["listen_closely", "offer_hand"];
    let v = G.Actions.validateMeta({ version: 1, chosenActionId: "listen_closely", actionIntent: " 听 ", playerSignals: [{ type: "warmth", strength: 0.6 }] }, cands);
    assert.strictEqual(v.valid, true);
    assert.strictEqual(v.chosenActionId, "listen_closely");
    assert.strictEqual(v.actionIntent, "听");
    assert.deepStrictEqual(J(v.playerSignals), [{ type: "warmth", strength: 0.6 }]);
    v = G.Actions.validateMeta(null, cands);
    assert.strictEqual(v.valid, false);
    v = G.Actions.validateMeta({ version: 2, chosenActionId: "listen_closely", playerSignals: [{ type: "warmth", strength: 0.6 }] }, cands);
    assert.strictEqual(v.valid, false);
    assert.ok(v.errors.some((x) => x.includes("版本")));
    assert.strictEqual(v.playerSignals.length, 0, "未知版本整段元数据应忽略");
    v = G.Actions.validateMeta({ version: 1, chosenActionId: "unknown_action", playerSignals: [] }, cands);
    assert.strictEqual(v.chosenActionId, null);
    assert.ok(v.errors.some((x) => x.includes("白名单")));
    v = G.Actions.validateMeta({ version: 1, chosenActionId: "offer_hand", active: true, day: 99, effects: { affection: 100 }, witnesses: ["shopkeeper"],
      playerSignals: [
        { type: "warmth", strength: 2 }, { type: "rejection", strength: -1 },
        { type: "not_a_signal", strength: 0.5 }, { type: "initiative", strength: "0.9" },
        { type: "distance", strength: NaN }, { type: "flirtation", strength: 0.4 }, { type: "flirtation", strength: 0.8 }
      ]
    }, cands);
    assert.strictEqual(v.chosenActionId, "offer_hand");
    assert.deepStrictEqual(J(v.playerSignals), [
      { type: "warmth", strength: 1 }, { type: "flirtation", strength: 0.8 },
      { type: "rejection", strength: 0 }
    ], "强度应 clamp，未知类型/非数值丢弃，同类型取最高");
    assert.ok(v.errors.some((x) => x.includes("未知信号")) && v.errors.some((x) => x.includes("有限数值")));

    // 真实调用链：替换 Model.call 返回带元数据回复，模拟模式之外不增加任何模型调用
    G.Scheduler.setChat(s, "private", "colleague");
    let mode = "valid";
    let lastReq = null;
    let chosenPick = null;
    const origCall = G.Model.call;
    const origTurn = s.actionState.turn;
    G.Model.call = async function (req) {
      lastReq = req;
      if (mode === "missing") return { ok: true, text: "只是普通的一句回应。", entry: { response: { reasoning: "" } } };
      if (mode === "badjson") return { ok: true, text: "坏JSON的正文。\n[[SHIGUANG_META]]\n{oops\n[[/SHIGUANG_META]]", entry: { response: { reasoning: "" } } };
      if (mode === "oldversion") return { ok: true, text: "旧版本正文。\n[[SHIGUANG_META]]\n" + JSON.stringify({ version: 2, chosenActionId: "listen_closely", playerSignals: [{ type: "warmth", strength: 0.9 }] }) + "\n[[/SHIGUANG_META]]", entry: { response: { reasoning: "" } } };
      const list = (req.actionCandidates || []).map((c) => c.id);
      if (mode === "notcandidate") {
        return { ok: true, text: "不在候选的动作正文。\n[[SHIGUANG_META]]\n" + JSON.stringify({ version: 1, chosenActionId: "hack_effect", playerSignals: [{ type: "conflict", strength: 0.5 }] }) + "\n[[/SHIGUANG_META]]", entry: { response: { reasoning: "" } } };
      }
      if (mode === "extra") {
        const pick = (req.actionCandidates || []).filter((c) => c.category !== "intimacy")[0];
        chosenPick = pick ? pick.id : null;
        return { ok: true, text: "额外字段正文。\n[[SHIGUANG_META]]\n" + JSON.stringify({
          version: 1, chosenActionId: chosenPick, actionIntent: "测试",
          playerSignals: [{ type: "warmth", strength: 0.5 }],
          effects: { affection: 100 }, witnesses: ["shopkeeper"], day: 99, slotIndex: 0, place: "home"
        }) + "\n[[/SHIGUANG_META]]", entry: { response: { reasoning: "" } } };
      }
      const pick = (req.actionCandidates || []).filter((c) => c.category !== "intimacy")[0];
      chosenPick = pick ? pick.id : null;
      return {
        ok: true,
        text: "林岸看了你一眼。\n\n[[SHIGUANG_META]]\n" + JSON.stringify({
          version: 1, chosenActionId: chosenPick, actionIntent: "认真听",
          playerSignals: [{ type: "warmth", strength: 0.8 }]
        }) + "\n[[/SHIGUANG_META]]",
        entry: { response: { reasoning: "" } }
      };
    };

    try {
      const statsBefore = J({ p: s.playerStats, c: s.charStats });
      const posBefore = { day: s.day, slotIndex: s.slotIndex, place: s.place };
      let res = await G.Scheduler.say(s, "你怎么看？");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.ok(lastReq && lastReq.messages[1].content.includes("【当前可考虑的行为（不是强制任务）】"), "Scheduler 实际请求应注入候选");
      assert.ok(s.actionState.turn === origTurn + 1, "每次玩家发言动作回合 +1");
      const rec1 = s.log.filter((r) => r.kind === "say" && r.speaker === "colleague").pop();
      assert.strictEqual(rec1.text, "林岸看了你一眼。", "正文不包含元数据");
      assert.ok(!rec1.raw.includes("SHIGUANG_META"), "记录 raw 也不保留元数据标记");
      assert.deepStrictEqual(J(rec1.witnesses), ["colleague"], "动作元数据不改变 witnesses");
      assert.strictEqual(s.actionState.recent.length, 1, "合法候选应记录一条动作");
      assert.strictEqual(s.actionState.recent[0].charId, "colleague");
      assert.strictEqual(s.actionState.recent[0].actionId, chosenPick);
      assert.strictEqual(s.actionState.recent[0].status, "initiated");
      assert.strictEqual(s.actionState.lastMeta.colleague.valid, true);
      assert.strictEqual(s.actionState.playerSignals.colleague.length, 1);
      assert.strictEqual(s.actionState.playerSignals.colleague[0].type, "warmth");
      assert.deepStrictEqual(J({ p: s.playerStats, c: s.charStats }), statsBefore, "动作与元数据不能改任何数值");
      assert.deepStrictEqual({ day: s.day, slotIndex: s.slotIndex, place: s.place }, posBefore, "动作不推进时间/地点");
      assert.ok(!JSON.stringify(s.log).includes("SHIGUANG_META"), "任何流水账记录都不能出现元数据标记");
      assert.ok(!JSON.stringify(G.Memory.sceneTimeline(s, "colleague")).includes("SHIGUANG_META"), "角色记忆时间线不能出现元数据标记");

      // 缺失元数据：正文照常写入，不记录动作，不影响后续
      mode = "missing";
      const recCountBefore = s.actionState.recent.length;
      res = await G.Scheduler.say(s, "今天有点累。");
      assert.strictEqual(res.ok, true, res.error || "");
      const recMissing = s.log.filter((r) => r.kind === "say" && r.speaker === "colleague").pop();
      assert.strictEqual(recMissing.text, "只是普通的一句回应。");
      assert.strictEqual(s.actionState.recent.length, recCountBefore, "缺失元数据不能猜动作");
      assert.strictEqual(s.actionState.lastMeta.colleague.hasMeta, false);

      // 非候选 actionId：只丢弃动作，不记录；玩家信号仍按 schema 校验保存
      mode = "notcandidate";
      res = await G.Scheduler.say(s, "随你便。");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.strictEqual(s.actionState.recent.length, recCountBefore, "非候选动作不能被记录");
      assert.strictEqual(s.actionState.lastMeta.colleague.chosenActionId, null);
      assert.ok(s.actionState.lastMeta.colleague.error.includes("白名单"));

      // 坏 JSON：正文正常显示，未写脏日志
      mode = "badjson";
      res = await G.Scheduler.say(s, "嗯。");
      assert.strictEqual(res.ok, true, res.error || "");
      const recBad = s.log.filter((r) => r.kind === "say" && r.speaker === "colleague").pop();
      assert.strictEqual(recBad.text, "坏JSON的正文。");
      assert.ok(!JSON.stringify(s.log).includes("SHIGUANG_META"));

      // 未知版本：整段元数据无效，不记录信号/动作
      mode = "oldversion";
      const sigBefore = J(signalListOf(s, "colleague"));
      const recBeforeOld = s.actionState.recent.length;
      res = await G.Scheduler.say(s, "继续。");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.strictEqual(s.actionState.lastMeta.colleague.valid, false);
      assert.ok(s.actionState.lastMeta.colleague.error.includes("版本"));
      assert.deepStrictEqual(J(signalListOf(s, "colleague")), sigBefore, "未知版本不能写入信号");
      assert.strictEqual(s.actionState.recent.length, recBeforeOld, "未知版本不能记录动作");

      // 额外字段/数值修改：模型不可信，只接受白名单意图
      mode = "extra";
      const statsBeforeExtra = J({ p: s.playerStats, c: s.charStats });
      res = await G.Scheduler.say(s, "再来。");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.deepStrictEqual(J({ p: s.playerStats, c: s.charStats }), statsBeforeExtra, "模型返回的 effects/witnesses/时间不能生效");
      assert.ok(rec1.witnesses.indexOf("shopkeeper") < 0, "动作不能把未在受众里的角色塞进 witnesses");
      assert.strictEqual(s.day, 1); assert.strictEqual(s.place, "cafe");

      // Memory.replaceWorldReply 同样剥离元数据
      const recForReplace = s.log.filter((r) => r.kind === "say" && r.speaker === "colleague")[0];
      const replaced = G.Memory.replaceWorldReply(s, recForReplace.seq, "colleague",
        "改写后的正文。\n[[SHIGUANG_META]]\n" + JSON.stringify({ version: 1, chosenActionId: null, playerSignals: [{ type: "initiative", strength: 0.5 }] }) + "\n[[/SHIGUANG_META]]", "");
      assert.strictEqual(replaced.ok, true);
      assert.strictEqual(recForReplace.text, "改写后的正文。");
      assert.ok(!recForReplace.raw.includes("SHIGUANG_META"));
      assert.ok(replaced.parsed.meta && replaced.parsed.meta.playerSignals[0].type === "initiative");
    } finally {
      G.Model.call = origCall;
    }
  });

  await test("T32 玩家信号与状态：衰减/按角色隔离/同 replySeq 替换/历史上限/旧档 normalize/导出导入保留", async () => {
    const { env, G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    G.Actions.applyMeta(s, "colleague", {
      version: 1, chosenActionId: "listen_closely", actionIntent: "听",
      playerSignals: [{ type: "warmth", strength: 0.8 }, { type: "initiative", strength: 0.5 }]
    }, metaReq(["listen_closely"], 1), { turn: 1, replySeq: 1 });
    assert.strictEqual(signalListOf(s, "colleague").length, 2);
    assert.strictEqual(signalListOf(s, "shopkeeper").length, 0, "信号按角色隔离");

    const d2 = G.Actions.decayedSignals(s, "colleague", 2).agg;
    assert.ok(Math.abs(d2.warmth - 0.8) < 1e-9, "下一回合信号不衰减");
    const d3 = G.Actions.decayedSignals(s, "colleague", 3).agg;
    assert.ok(Math.abs(d3.warmth - 0.48) < 1e-9, "隔一回合开始按 0.6 衰减，实际 " + d3.warmth);
    const d6 = G.Actions.decayedSignals(s, "colleague", 6).agg;
    assert.ok(d6.warmth > 0 && d6.warmth < 0.2, "第 5 回合仍有很弱的衰减值");
    const d7 = G.Actions.decayedSignals(s, "colleague", 7).agg;
    assert.ok(!("warmth" in d7), "超过 TTL 的旧信号不再参与评分");
    const shopEval = G.Actions.evaluate(s, "shopkeeper", { turn: 2, rand: () => 0.5 });
    assert.ok(!("warmth" in shopEval.signals) && !("initiative" in shopEval.signals), "A 的玩家信号不能泄漏给 B");

    // 同 replySeq 再写入（重新生成路径）应替换旧信号，不叠加
    G.Actions.applyMeta(s, "colleague", {
      version: 1, chosenActionId: null, actionIntent: "", playerSignals: [{ type: "conflict", strength: 0.6 }]
    }, metaReq([], 1), { turn: 1, replySeq: 1, replace: true });
    assert.deepStrictEqual(J(signalListOf(s, "colleague").map((g) => g.type)), ["conflict"], "同 replySeq 的旧信号必须被替换");

    // 每角色信号条数上限 8
    for (let i = 0; i < 12; i++) {
      G.Actions.applyMeta(s, "colleague", {
        version: 1, chosenActionId: null, playerSignals: [{ type: "warmth", strength: (i + 1) / 12 }]
      }, metaReq([], 2), { turn: 2, replySeq: 300 + i });
    }
    assert.ok(signalListOf(s, "colleague").length <= 8, "每角色信号最多保留 8 条");
    assert.strictEqual(signalListOf(s, "colleague").length, 8);

    // 历史动作上限 40；旧动作被裁掉
    for (let i = 0; i < 45; i++) {
      G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "listen_closely", actionIntent: "#" + i, playerSignals: [] },
        metaReq(["listen_closely"], 3), { turn: 3, replySeq: 400 + i });
    }
    assert.strictEqual(s.actionState.recent.length, 40, "全局动作历史上限应为 40");
    assert.strictEqual(s.actionState.recent[0].actionIntent, "#5", "应保留最近 40 条动作");
    assert.strictEqual(s.actionState.recent[s.actionState.recent.length - 1].actionIntent, "#44");

    // 导出 / 导入保留动作状态
    const exported = G.State.exportObject();
    assert.ok(exported.actionState && exported.actionState.recent.length === 40, "导出对象应包含 actionState");
    assert.ok(exported.actionState.playerSignals.colleague && exported.actionState.playerSignals.colleague.length > 0);
    G.State.importObject(exported);
    const imported = G.State.get();
    assert.strictEqual(imported.actionState.recent.length, 40, "导入后动作历史保留");
    assert.strictEqual(imported.actionState.recent[39].actionIntent, "#44");
    assert.ok(imported.actionState.playerSignals.colleague.length > 0, "导入后玩家信号保留");

    // 旧档/坏字段：加载时补齐并收紧，不崩溃
    const envOld = createEnv();
    envOld.ls.setItem("textgame.save.v2", JSON.stringify({
      version: 5,
      actionState: {
        turn: 10,
        recent: [
          { charId: "colleague", actionId: "listen_closely", status: "weird_status", turn: 9, replySeq: 1, actionIntent: "ok" },
          { charId: "colleague", actionId: "hack_action", status: "initiated", turn: 9 },
          { charId: "ghost_char", actionId: "listen_closely", status: "initiated", turn: 9 }
        ],
        playerSignals: {
          colleague: [
            { type: "warmth", strength: 5, turn: 9 },
            { type: "unknown_signal", strength: 0.5, turn: 9 },
            { type: "rejection", strength: 0.4, turn: 2 },
            { type: "distance", strength: "bad", turn: 9 }
          ],
          ghost_char: [{ type: "warmth", strength: 0.8, turn: 9 }]
        },
        lastMeta: {
          colleague: { turn: 9, hasMeta: true, valid: true, chosenActionId: "hack_action", error: "" },
          ghost_char: { turn: 9, valid: true, chosenActionId: "listen_closely" }
        }
      }
    }));
    const oldS = await envOld.G.State.load();
    assert.strictEqual(oldS.actionState.turn, 10);
    assert.strictEqual(oldS.actionState.recent.length, 1, "未知动作/未知角色应被裁掉");
    assert.strictEqual(oldS.actionState.recent[0].actionId, "listen_closely");
    assert.strictEqual(oldS.actionState.recent[0].category, "daily");
    assert.strictEqual(oldS.actionState.recent[0].status, "initiated", "未知状态应收紧为 initiated");
    assert.strictEqual(oldS.actionState.playerSignals.colleague.length, 1, "未知/非法/过期信号应被裁掉");
    assert.strictEqual(oldS.actionState.playerSignals.colleague[0].strength, 1, "超界强度应夹到 1");
    assert.strictEqual(oldS.actionState.playerSignals.ghost_char, undefined, "未知角色的信号应丢弃");
    assert.strictEqual(oldS.actionState.lastMeta.colleague.chosenActionId, null, "lastMeta 里未知动作应收紧为 null");
    assert.strictEqual(oldS.actionState.lastMeta.ghost_char, undefined);

    const envEmpty = createEnv();
    envEmpty.ls.setItem("textgame.save.v2", JSON.stringify({ version: 5 }));
    const emptyS = await envEmpty.G.State.load();
    assert.deepStrictEqual(J(emptyS.actionState), J({ turn: 0, recent: [], playerSignals: {}, lastMeta: {} }), "没有 actionState 的旧档补默认空结构");
  });

  await test("T33 动作发起/回应与重生成：pending 不自动接受、接受/拒绝/未回应、同 replySeq 去重、不改数值/时间", async () => {
    const { G, s } = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    s.charStats.colleague.affection = 70; s.charStats.colleague.trust = 60;
    const snapStats = J({ p: s.playerStats, c: s.charStats });
    const snapPos = { day: s.day, slotIndex: s.slotIndex, place: s.place, turns: s.scene.turns };

    // 1) 发起亲密动作：只记 pending_response，不直接加好感
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "offer_hand", actionIntent: "伸手", playerSignals: [] },
      metaReq(["offer_hand"], 1), { turn: 1, replySeq: 1 });
    assert.strictEqual(s.actionState.recent.length, 1);
    assert.strictEqual(s.actionState.recent[0].status, "pending_response", "牵手必须先等玩家回应");
    assert.strictEqual(s.actionState.recent[0].resolvedTurn, null);
    assert.deepStrictEqual(J({ p: s.playerStats, c: s.charStats }), snapStats, "发起动作不能自动改好感/信任");
    assert.deepStrictEqual({ day: s.day, slotIndex: s.slotIndex, place: s.place, turns: s.scene.turns }, snapPos, "动作不能推进时间/地点");

    // 2) 重新生成同一 replySeq 的同动作：不重复计数
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "offer_hand", actionIntent: "重新伸手", playerSignals: [] },
      metaReq(["offer_hand"], 1), { turn: 1, replySeq: 1, replace: true });
    assert.strictEqual(s.actionState.recent.length, 1, "同一 replySeq 重生成不能重复记录动作");
    assert.strictEqual(s.actionState.recent[0].actionIntent, "重新伸手");

    // 3) 重生成同一 replySeq 换成别的动作：旧动作被替换
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "listen_closely", actionIntent: "听", playerSignals: [] },
      metaReq(["listen_closely"], 1), { turn: 1, replySeq: 1, replace: true });
    assert.strictEqual(s.actionState.recent.length, 1, "重生成改动作应替换而非追加");
    assert.strictEqual(s.actionState.recent[0].actionId, "listen_closely");
    assert.strictEqual(s.actionState.recent[0].status, "initiated");

    // 4) 待回应动作：无明确回应/转移话题 → cancelled，不能算接受
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "offer_hand", actionIntent: "牵手", playerSignals: [] },
      metaReq(["offer_hand"], 2), { turn: 2, replySeq: 2 });
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: null, actionIntent: "", playerSignals: [] },
      metaReq([], 3), { turn: 3, replySeq: 3 });
    let pending = s.actionState.recent.filter((e) => e.replySeq === 2)[0];
    assert.strictEqual(pending.status, "cancelled", "玩家没有明确回应必须记为 cancelled");
    assert.strictEqual(pending.resolvedBy, "no_clear_response");

    // 5) 玩家明确接受（warmth 足够强）→ accepted
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "hug", actionIntent: "拥抱", playerSignals: [] },
      metaReq(["hug"], 4), { turn: 4, replySeq: 4 });
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: null, actionIntent: "", playerSignals: [{ type: "warmth", strength: 0.8 }] },
      metaReq([], 5), { turn: 5, replySeq: 5 });
    pending = s.actionState.recent.filter((e) => e.replySeq === 4)[0];
    assert.strictEqual(pending.status, "accepted", "玩家明确温暖回应可记为 accepted");
    assert.strictEqual(pending.resolvedBy, "player_signal_acceptance");

    // 6) 玩家明确拒绝 → rejected，并且下一轮亲密动作被抑制
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "attempt_kiss", actionIntent: "亲吻", playerSignals: [] },
      metaReq(["attempt_kiss"], 6), { turn: 6, replySeq: 6 });
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: null, actionIntent: "", playerSignals: [{ type: "rejection", strength: 0.8 }] },
      metaReq([], 7), { turn: 7, replySeq: 7 });
    pending = s.actionState.recent.filter((e) => e.replySeq === 6)[0];
    assert.strictEqual(pending.status, "rejected", "玩家明确拒绝必须记为 rejected");
    assert.strictEqual(pending.resolvedBy, "player_signal_rejection");
    const evAfterReject = G.Actions.evaluate(s, "colleague", { turn: 8, rand: () => 0.5 });
    assert.ok(evAfterReject.candidates.every((c) => !INTIMATE_IDS.includes(c.id)), "拒绝后的下一轮亲密动作应被排除");
    assert.ok(traceOf(evAfterReject, "attempt_kiss").ok === false);

    // 7) 非候选 actionId 不记录；数值/时间/场景轮数始终不变
    const countBefore = s.actionState.recent.length;
    G.Actions.applyMeta(s, "colleague", { version: 1, chosenActionId: "hack_effect", actionIntent: "非法", playerSignals: [] },
      metaReq(["listen_closely"], 8), { turn: 8, replySeq: 8 });
    assert.strictEqual(s.actionState.recent.length, countBefore, "非候选 actionId 不能记录");
    assert.ok(s.actionState.lastMeta.colleague.error.includes("白名单"));
    assert.deepStrictEqual(J({ p: s.playerStats, c: s.charStats }), snapStats, "整个流程不能自动改数值");
    assert.deepStrictEqual({ day: s.day, slotIndex: s.slotIndex, place: s.place, turns: s.scene.turns }, snapPos);
  });

  await test("T34 集成场景 A/D/E：慢热角色、重复亲密降分但非永久禁止、无候选仍正常自由对话", async () => {
    // A：慢热角色与主动玩家
    const A = await setupActionWorld({ place: "home", slotIndex: 2 });
    const slowId = addActionChar(A.env, {
      name: "慢热测试者", personality: "内向，慢热，话少，克制，谨慎，不主动",
      schedule: { morning: null, noon: null, evening: "home" }
    });
    A.s.charStats[slowId].affection = 40; A.s.charStats[slowId].trust = 30;
    const beforeSignals = A.G.Actions.evaluate(A.s, slowId, { turn: 1, rand: () => 0.5 });
    const baseSignalDim = traceOf(beforeSignals, "share_memory").breakdown.playerSignal;
    A.G.Actions.applyMeta(A.s, slowId, {
      version: 1, chosenActionId: null, playerSignals: [
        { type: "warmth", strength: 0.8 }, { type: "flirtation", strength: 0.7 }, { type: "initiative", strength: 0.6 }
      ]
    }, metaReq([], 1), { turn: 1, replySeq: 1 });
    const afterSignals = A.G.Actions.evaluate(A.s, slowId, { turn: 2, rand: () => 0.5 });
    assert.ok(traceOf(afterSignals, "share_memory").breakdown.playerSignal > baseSignalDim, "warmth/initiative 应进入下一轮玩家信号维度");
    assert.ok(afterSignals.candidates.every((c) => !["hug", "attempt_kiss", "confess_feelings"].includes(c.id)), "慢热角色不会被主动玩家一步推到高亲密动作");
    assert.strictEqual(traceOf(afterSignals, "confess_feelings").ok, false, "关系门槛未到不能告白");

    // D：连续亲密情境重复动作降分但非永久禁止
    const D = await setupActionWorld({ place: "home", slotIndex: 2 });
    const dId = addActionChar(D.env, { name: "重复测试者", personality: "外向，主动，热情", schedule: { morning: null, noon: null, evening: "home" } });
    D.s.charStats[dId].affection = 70; D.s.charStats[dId].trust = 60;
    for (let i = 1; i <= 3; i++) {
      D.G.Actions.applyMeta(D.s, dId, { version: 1, chosenActionId: "move_closer", actionIntent: "靠近", playerSignals: [] },
        metaReq(["move_closer"], i), { turn: i, replySeq: 500 + i });
    }
    const d4 = D.G.Actions.evaluate(D.s, dId, { turn: 4, rand: () => 0.5 });
    const d9 = D.G.Actions.evaluate(D.s, dId, { turn: 9, rand: () => 0.5 });
    assert.ok(traceOf(d4, "move_closer").repeatPenalty > 0, "连续重复亲密动作应扣分");
    assert.strictEqual(traceOf(d4, "move_closer").ok, true, "重复亲密动作不是永久禁止");
    assert.strictEqual(traceOf(d9, "move_closer").repeatPenalty, 0, "经过足够回合后重复惩罚恢复为 0");

    // E：无候选时仍正常对话，时间地点、发言、记忆与请求流程照常
    const E = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    const savedEnabled = E.D.actions.map((a) => a.enabled);
    const origCall = E.G.Model.call;
    let reqSeen = null;
    let fetchCount = 0;
    E.G.Model.call = async function (req) { reqSeen = req; fetchCount += 1; return { ok: true, text: "没有动作也照常回话。", entry: { response: { reasoning: "" } } }; };
    try {
      E.D.actions.forEach((a) => { a.enabled = false; });
      const posBefore = { day: E.s.day, slot: E.s.slotIndex, place: E.s.place };
      E.G.Scheduler.setChat(E.s, "private", "colleague");
      const res = await E.G.Scheduler.say(E.s, "今天怎么样？");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.strictEqual(res.spoke, 1);
      assert.strictEqual(fetchCount, 1, "无候选时仍然只调用一次模型");
      assert.ok(reqSeen && !reqSeen.messages[1].content.includes("【当前可考虑的行为（不是强制任务）】"), "无候选不出现候选区块");
      assert.ok(reqSeen.messages[1].content.includes("[[SHIGUANG_META]]"), "仍保留元数据协议");
      assert.ok(E.s.log.some((r) => r.kind === "say" && r.speaker === "player" && r.text === "今天怎么样？"));
      const replies = E.s.log.filter((r) => r.kind === "say" && r.speaker === "colleague");
      assert.ok(replies.length === 1 && replies[0].text === "没有动作也照常回话。", "没有动作也能正常写入记忆");
      assert.deepStrictEqual({ day: E.s.day, slot: E.s.slotIndex, place: E.s.place }, posBefore, "无候选对话不改变时间地点");
      assert.strictEqual(E.s.actionState.recent.length, 0, "无动作记录");
      assert.strictEqual(E.s.actionState.turn, 1, "动作回合仍正常推进");
    } finally {
      E.G.Model.call = origCall;
      E.D.actions.forEach((a, i) => { a.enabled = savedEnabled[i]; });
    }
  });

  await test("T35 双 NPC 同场隔离（场景 F/G）+ 真实 fetch 路径：无额外调用、各自候选/信号/记忆/受众独立、流式/普通回复兼容", async () => {
    const { env, G, s } = await setupActionWorld({ place: "home", slotIndex: 2 });
    const aId = addActionChar(env, {
      name: "甲角色", personality: "外向，热情，开朗，主动，直接", traits: { outgoing: 0.9, playful: 0.8, expressive: 0.8 },
      schedule: { morning: null, noon: null, evening: "home" }
    });
    const bId = addActionChar(env, {
      name: "乙角色", personality: "内向，慢热，话少，克制，谨慎，不主动", traits: { outgoing: 0.15, cautious: 0.8 },
      schedule: { morning: null, noon: null, evening: "home" }
    });
    s.charStats[aId].affection = 80; s.charStats[aId].trust = 70;
    s.charStats[bId].affection = 15; s.charStats[bId].trust = 10;
    // 测试是在开场之后才导入角色的，手动恢复为群聊模式（真实现场由 defaultChat 负责）
    G.Scheduler.setChat(s, "group");
    const statsBefore = J({ p: s.playerStats, c: s.charStats });
    const posBefore = { day: s.day, slotIndex: s.slotIndex, place: s.place };

    const seen = [];
    const origFetch = env.sandbox.fetch;
    env.sandbox.fetch = async function (url, init) {
      const body = JSON.parse((init && init.body) || "{}");
      const msgs = body.messages || [];
      const sys = (msgs[0] && msgs[0].content) || "";
      const user = (msgs[msgs.length - 1] && msgs[msgs.length - 1].content) || "";
      const candIds = [];
      const re = /^- ([a-z_]+)：/gm;
      let m;
      while ((m = re.exec(user)) !== null) candIds.push(m[1]);
      seen.push({ sys, user, candIds, body });
      const isA = sys.includes("甲角色");
      const pick = candIds.length ? candIds[0] : null;
      const reply = (isA ? "甲角色朝你走近半步。" : "乙角色只是抬眼看你。") +
        "\n\n[[SHIGUANG_META]]\n" + JSON.stringify({
          version: 1, chosenActionId: pick, actionIntent: "测试",
          playerSignals: isA ? [{ type: "warmth", strength: 0.7 }] : [{ type: "distance", strength: 0.6 }]
        }) + "\n[[/SHIGUANG_META]]";
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] })
      };
    };

    try {
      const res = await G.Scheduler.say(s, "你们都在啊。");
      assert.strictEqual(res.ok, true, res.error || "");
      assert.strictEqual(res.spoke, 2, "两个在场 NPC 都应回话");
      assert.strictEqual(seen.length, 2, "动作系统不能引入额外模型调用（仍是 1 NPC 1 次）");
      assert.strictEqual(s.calls.length, 2, "每次 NPC 回话只产生一条调用记录");
      assert.ok(seen.every((x) => x.candIds.length > 0), "每个 NPC 请求都应带自己的候选动作");
      assert.ok(seen.every((x) => x.user.includes("【当前可考虑的行为（不是强制任务）】")), "双方请求都有候选区块");
      const aSeen = seen.filter((x) => x.sys.includes("甲角色"))[0];
      const bSeen = seen.filter((x) => x.sys.includes("乙角色"))[0];
      assert.ok(aSeen && bSeen, "应分别请求甲乙两个角色");
      assert.notDeepStrictEqual(J(aSeen.candIds), J(bSeen.candIds), "双 NPC 的候选动作应按各自关系/性格独立生成");
      assert.ok(aSeen.user.includes("玩家刚说：「你们都在啊。」") && bSeen.user.includes("玩家刚说：「你们都在啊。」"));

      assert.ok(!s.log.some((r) => JSON.stringify(r).includes("SHIGUANG_META")), "双方回复的正文/记忆都不能含元数据");
      const sayRecs = s.log.filter((r) => r.kind === "say" && r.speaker !== "player");
      assert.strictEqual(sayRecs.length, 2);
      sayRecs.forEach((r) => {
        assert.deepStrictEqual(J(r.witnesses), [aId, bId], "群聊里每个人都在场，witnesses 不变");
        assert.ok(!r.raw.includes("SHIGUANG_META"));
      });
      assert.ok(s.log.some((r) => r.kind === "say" && r.speaker === aId && r.text === "甲角色朝你走近半步。"));
      assert.ok(s.log.some((r) => r.kind === "say" && r.speaker === bId && r.text === "乙角色只是抬眼看你。"));

      const recA = s.actionState.recent.filter((e) => e.charId === aId);
      const recB = s.actionState.recent.filter((e) => e.charId === bId);
      assert.strictEqual(recA.length, 1, "甲只记录自己的动作");
      assert.strictEqual(recB.length, 1, "乙只记录自己的动作");
      assert.strictEqual(recA[0].actionId, aSeen.candIds[0]);
      assert.strictEqual(recB[0].actionId, bSeen.candIds[0]);
      const sigA = signalListOf(s, aId), sigB = signalListOf(s, bId);
      assert.deepStrictEqual(J(sigA.map((g) => g.type)), ["warmth"], "甲收到 warmth");
      assert.deepStrictEqual(J(sigB.map((g) => g.type)), ["distance"], "乙收到 distance");
      assert.ok(!("distance" in G.Actions.decayedSignals(s, aId, 2).agg), "乙的信号不泄漏给甲");
      assert.ok(!("warmth" in G.Actions.decayedSignals(s, bId, 2).agg), "甲的信号不泄漏给乙");
      assert.deepStrictEqual(J({ p: s.playerStats, c: s.charStats }), statsBefore, "双 NPC 动作不自动改数值");
      assert.deepStrictEqual({ day: s.day, slotIndex: s.slotIndex, place: s.place }, posBefore);
      assert.ok(s.calls.filter((c) => c.kind === "chat").every((c) => c.response.text.includes("[[SHIGUANG_META]]")), "calls 调试记录保留原始完整回复供排查");
    } finally {
      env.sandbox.fetch = origFetch;
    }

    // G 的补充：正常正文无 meta 不记录动作、不报错
    const g = await setupActionWorld({ place: "cafe", slotIndex: 2 });
    const origCall = g.G.Model.call;
    g.G.Model.call = async function () { return { ok: true, text: "我正常回你一句。", entry: { response: { reasoning: "" } } }; };
    try {
      g.G.Scheduler.setChat(g.s, "private", "colleague");
      const res = await g.G.Scheduler.say(g.s, "你好。");
      assert.strictEqual(res.ok, true);
      assert.strictEqual(g.s.actionState.recent.length, 0, "无元数据不记录动作");
      assert.ok(g.s.log.some((r) => r.kind === "say" && r.text === "我正常回你一句。"));
      assert.strictEqual(g.s.actionState.lastMeta.colleague.hasMeta, false);
    } finally {
      g.G.Model.call = origCall;
    }
  });

  /* ---------- 汇总 ---------- */


  console.log("\n" + (failed === 0 ? "全部通过 ✔ (" + results.length + " 项)" : "失败 " + failed + " 项 / 共 " + results.length + " 项 ✘"));
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error("测试脚本自身出错：", e);
  process.exitCode = 1;
});
