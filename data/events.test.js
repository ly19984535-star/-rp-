/* 测试事件（默认关闭）—— 只用来验证第 5 步的新规则
 *
 * 怎么开：
 *   1 地址栏加 ?test=1 打开（会记住，刷新后仍然开着）
 *   2 或点调试面板里的「测试事件」按钮
 *   关掉：地址栏 ?test=0，或再点一次那个按钮
 *
 * 这些事件只在开关打开时才塞进 GameData.events，
 * 关着的时候正式事件和存档一点都不受影响。
 *
 * 每条测试事件的 id 都以 t3_ / t4_ / t7_ / t8_ 开头，对应规则编号：
 *   t3_  happened / depends 的区别（同一天 vs 必须更早）
 *   t4_  solo / only
 *   t7_  group 权重抽签
 *   t8_  duration 占两个时段
 */

(function () {
  "use strict";

  var KEY = "textgame.test.v1";

  function readSwitch() {
    var q = "";
    try { q = String(location.search || ""); } catch (e) { q = ""; }

    if (/[?&]test=1\b/.test(q)) { try { localStorage.setItem(KEY, "1"); } catch (e) {} return true; }
    if (/[?&]test=0\b/.test(q)) { try { localStorage.removeItem(KEY); } catch (e) {} return false; }

    try { return localStorage.getItem(KEY) === "1"; } catch (e) { return false; }
  }

  var LIST = [

    /* ── 规则 3：happened 当天算，depends 必须今天之前 ────────────
     * 两条都放在家里·中午，等的都是"自家早上"的 t4_solo_first
     * （测试事件之间互相依赖，不跟剧情事件绑在一起，剧情怎么换都不影响这组）。
     * 第 1 天：早上在家演完 t4_solo_first，中午还在家 →
     *   t3_happened 通过（第几位），t3_depends 失败「是今天发生的，得在今天之前」。
     * 第 2 天中午还在家 → 两个都通过。
     * 注意优先级要比 t8_long（家·午，priority 10，duration 2）更小，
     * 否则会被 duration 抢先、两条都变成"被跳过"。
     */
    {
      id: "t3_happened",
      title: "测试3A·happened（当天就算）",
      type: "place", place: "home", slot: "noon",
      priority: 5, once: false,
      happened: ["t4_solo_first"],
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试3A 结算：happened 认当天。" }
    },
    {
      id: "t3_depends",
      title: "测试3B·depends（必须更早）",
      type: "place", place: "home", slot: "noon",
      priority: 6, once: false,
      depends: ["t4_solo_first"],
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试3B 结算：depends 要求更早发生。" }
    },

    /* ── 规则 4：solo 只看"轮到它时队列空不空"，only 通过后截断 ─────
     * 场景一：家里·早上 → t4_solo_first 排第一（priority 5）→ 两个都通过。
     * 场景二：公司·中午 → t4_before（60）先通过 → t4_solo（61）失败。
     * 场景三：公司·晚上 → t4_only（70）通过 → t4_tail（71）显示"已停止检查"。
     */
    {
      id: "t4_solo_first",
      title: "测试4A·solo 排第一",
      type: "place", place: "home", slot: "morning",
      priority: 5, once: false, solo: true,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4A 结算：solo 排第一时通过了。" }
    },
    {
      id: "t4_after_solo",
      title: "测试4B·solo 后面的普通事件",
      type: "place", place: "home", slot: "morning",
      priority: 6, once: false,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4B 结算：solo 没有挡住后面的事件。" }
    },
    {
      id: "t4_before",
      title: "测试4C·先占一个普通事件",
      type: "place", place: "company", slot: "noon",
      priority: 60, once: false,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4C 结算。" }
    },
    {
      id: "t4_solo",
      title: "测试4D·solo 排在它后面",
      type: "place", place: "company", slot: "noon",
      priority: 61, once: false, solo: true,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4D 结算：solo 前面已有事件时不该通过。" }
    },
    {
      id: "t4_only",
      title: "测试4E·only 通过后截断",
      type: "place", place: "company", slot: "evening",
      priority: 70, once: false, only: true,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4E 结算：only 让后面的事件不再检查。" }
    },
    {
      id: "t4_tail",
      title: "测试4F·排 only 后面",
      type: "place", place: "company", slot: "evening",
      priority: 71, once: false,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试4F 结算：only 之后不该轮到它。" }
    },

    /* ── 规则 7：同组按权重只抽一个，没抽中的不打 once 标记 ─────────
     * 咖啡店·晚上，同组 g_demo：A 权重 3（priority 80），B 权重 1（81）。
     * 排队面板里应该一条"同组按权重抽中"，另一条"同组未抽中（抽中了 …）"。
     * 两条都写了 once: true —— 没抽中的那条第二天还是候选，
     * 说明它并没有被打上"演过了"的标记。
     */
    {
      id: "t7_group_a",
      title: "测试7A·同组权重 3",
      type: "place", place: "cafe", slot: "evening",
      priority: 80, once: true,
      group: "g_demo", weight: 3,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试7A 结算：权重 3 的那条被抽中了。" }
    },
    {
      id: "t7_group_b",
      title: "测试7B·同组权重 1",
      type: "place", place: "cafe", slot: "evening",
      priority: 81, once: true,
      group: "g_demo", weight: 1,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试7B 结算：权重 1 的那条被抽中了。" }
    },

    /* ── 规则 8：duration 2 占两个时段 ──────────────────────────────
     * 家里·中午：t8_long 通过并占掉「中午 + 晚上」，
     *   结算后时间直接跳到第 2 天早上，t8_dur_tail 显示"被 duration 跳过"。
     * 家里·晚上：t8_evening 也能通过，但晚上不顺延到第二天，
     *   结算后只走一格到第 2 天早上。
     */
    {
      id: "t8_long",
      title: "测试8A·占两个时段",
      type: "place", place: "home", slot: "noon",
      priority: 10, once: false, duration: 2,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试8A 结算：这一场占掉了中午和晚上。" }
    },
    {
      id: "t8_dur_tail",
      title: "测试8B·被 duration 跳过",
      type: "place", place: "home", slot: "noon",
      priority: 82, once: false,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试8B 结算：被 duration 跳过时不该轮到它。" }
    },
    {
      id: "t8_evening",
      title: "测试8C·晚上占时段不顺延",
      type: "place", place: "home", slot: "evening",
      priority: 11, once: false, duration: 2,
      goal: "随便聊两句，测试用。",
      mustNot: [], endWhen: null,
      onEnd: { log: "测试8C 结算：晚上不顺延到第二天。" }
    }
  ];

  window.GameDataTestEvents = LIST;
  window.GameDataTest = {
    on: function () { return readSwitch(); },
    /* 调试面板的按钮用：切换开关，返回切换后的状态 */
    toggle: function () {
      var now = false;
      try {
        now = localStorage.getItem(KEY) === "1";
        if (now) localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, "1");
      } catch (e) { now = false; }
      return !now;
    }
  };

  if (readSwitch()) {
    LIST.forEach(function (ev) { GameData.events.push(ev); });
    window.GameDataTestOn = true;
  } else {
    window.GameDataTestOn = false;
  }
})();
