/* 事件数据 —— 第一章「拾光」：7 天、19 条剧情事件 + 2 条系统事件
 *
 * 结构先说清楚（日程固定带来的后果，改日程这个冲突就散了）：
 *   周整天在店里，林岸早/午在公司、只有晚上在店里。
 *   「早/午」在店里 = 只有周；「早/午」在公司 = 只有林岸 —— 白天去哪，就是选边；
 *   「晚」在店里 = 两个人都在 —— 晚场天然是三个人。
 *
 * 第 7 天怎么摊牌（很重要）：
 *   引擎是「在一个地方演完一场 → 时段往下走 → 还是这个地方」，
 *   所以第 7 天你早上在哪，中午就在哪摊牌：
 *     早上走到店里 / 早上就在店里  → 店里那一版
 *     早上走到公司 / 在公司        → 公司那一版
 *     早上待在家没动               → 家里那一版（兜底，等于这一天过去了）
 *   三版都在第 7 天「午」开场，priority 6~7 + only，一开场就占掉这个时段。
 *   「说开」那两版写了 endWhen.minTurns 1：你一句不说，就滑到收店 / 盲签。
 *
 * 字段说明（全部可选字段都写了 null 或空数组，方便照着改）：
 *   id         唯一标识，别的用 happened / depends 引用它
 *   type       forced 强制 / place 地点 / invite 邀约
 *   place      限定地点 id，null 不限（邀约时是"约定的地点"）
 *   slot       morning / noon / evening，null 不限
 *   priority   数字越小越优先，省略就是 100；同优先级当场随机
 *   once       是否只演一次（同组抽签没抽中的不算演过）
 *   happened   这些事件都要"演完"（outcome = done，当天也算）
 *   depends    这些事件都要"今天之前"演完
 *   solo       轮到它检查时，队列还得是空的才通过（它不阻挡后面的事件）
 *   only       通过后本时段不再检查后面的事件（旧写法 exclusive 等价）
 *   when       结构化条件，支持 all / any / not 嵌套；旧的 day / stats / flags / noFlags 照旧
 *   random     0~1 的通过概率，每时段摇一次，刷新不变
 *   group      同组事件按 weight 只抽一个（同组没抽中的不打 once 标记）
 *   weight     同组抽签的权重，默认 1
 *   duration   2 = 当场结算，然后整个下一个时段跳过（晚上不顺延到第二天）
 *   expiresIn  邀约专用：发出后还能赴约的时段数
 *   onCross    只在该数值"首次跨过"时触发（配合 when.stats 用）
 *   title      界面上的场景名（goal 写成对象时建议填，否则拿 id 顶）
 *   goal       本场方向：字符串=所有参与者共用；{角色id: "…"}=每人只拿到自己那份
 *              —— 写的是这个人的处境和心情，不是任务清单
 *   mustNot    禁止做的事：数组=共用；{角色id: [...]}=每人一份
 *   participants 本场参与者；省略则用 speakers，再省略就是所有在场的人
 *   endWhen    结算条件；null = 一定算完成
 *   onEnd      完成时：改玩家数值 stats / 角色关系数值 charStats / 设标记 / 清标记 / 写一句流水账
 *              stats: { stamina:+4 } 只改玩家数值；
 *              charStats: { colleague: { affection:+3, trust:+1 } } 改指定角色（"*" = 本场所有参与者）；
 *              旧写法 stats.familiarity 仍兼容，会自动记到本场参与者各自的好感上。
 *   onMiss     错过或没达成时：同上
 *   speakers   指定谁开口；省略则由代码按在场角色决定
 *
 * 时间窗：剧情事件统一写了「第 N 天起、第 6 天止」，
 * 因为第 7 天「午」就是摊牌、是第一章最后一场，演完不该再冒出第 5、6 天的戏。
 *
 * 这一章的标记（flags）—— 想知道谁知道了什么，就看这些键：
 *   project_started  早会立项了（林岸把你拉进组）
 *   met_zhou         第一次进店，周记得你
 *   lin_sniffed      林岸在店里探过经营
 *   knew_rent        你知道涨租的具体情况
 *   saw_folder       你见过那张门面尺寸图
 *   saw_tremor       你看见过周手抖
 *   zhou_asked       周开过口求你顶班
 *   helped_zhou      你真去顶过班
 *   lin_asked        林岸开口要你在公司替他说话
 *   knew_debt        你知道烘焙机被抵押
 *   knew_bid         你知道林岸已经签了意向
 *   saw_sign         你看见过那张「月底谢客」
 *   kept_shop / shop_closed / deal_signed / deal_blind / both_lost   第 7 天的结局
 */

window.GameData = window.GameData || {};

window.GameData.events = [

  /* ── 第 1 天 ────────────────────────────────────────────── */

  {
    id: "d1_standup",
    title: "早会 · 街区试点",
    type: "forced",
    place: "company",
    slot: "morning",
    priority: 5,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { day: { lte: 1 } },
    expiresIn: null,
    onCross: false,

    goal: "会开完你还得把这条街跑通。你想让这个人跟你一起进这个项目，但不想让他太早闻出味儿来——你要的是一个「你早就知道」的人，不是汇报对象。",
    mustNot: ["房东", "拾光", "那家咖啡店", "意向书", "签字"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: null,

    onEnd: {
      flags: ["project_started"],
      log: "散会时他叫住你：「晚上去那家店坐坐？我想听听常客怎么说。」"
    },
    onMiss: null
  },

  {
    id: "d1_first_cup",
    title: "第一杯",
    type: "place",
    place: "cafe",
    slot: null,
    priority: 20,
    once: true,
    only: false,
    happened: [],
    depends: [],
    when: { day: { lte: 6 } },
    expiresIn: null,
    onCross: false,

    goal: "今天早上房东来过，你算了一遍，算不出来。你把新到的豆子磨了一杯给这个第一次进门的人，少收了两块——你想让这条街上多一个会再来的人。",
    mustNot: ["房租", "涨价", "关门", "抵押"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { familiarity: +3, stamina: +4 },
      flags: ["met_zhou"],
      log: "他把杯子推过来的时候，手指在杯沿上停了一下"
    },
    onMiss: null
  },

  {
    id: "d1_lin_evening",
    title: "「晚上去坐坐」",
    type: "invite",
    place: "cafe",
    slot: "evening",
    priority: 15,
    once: true,
    only: false,
    happened: [],
    depends: [],
    when: { all: [{ day: { lte: 6 } }, { any: [{ flags: ["project_started"] }, { day: { gte: 2 } }] }] },
    expiresIn: 2,
    onCross: false,

    goal: {
      colleague: "你装成一个路过的人，但每一句问的都是能算成钱的东西。你不想让店主看出你是来估价的，又怕问得太浅、什么也问不出来。",
      shopkeeper: "你看得出这个人不是来喝咖啡的。你不想失礼，也不想把自己这十年的账摊给一个生人看——你把杯子洗得比平时响。"
    },
    mustNot: {
      colleague: ["房东", "我认识房东", "接手", "转租", "意向"],
      shopkeeper: ["抵押", "利息", "手抖", "关门"]
    },
    participants: ["colleague", "shopkeeper"],
    speakers: ["colleague", "shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +3, familiarity: +1 },
      flags: ["lin_sniffed"],
      log: "他走的时候回头看了一眼门面，像在量尺寸"
    },
    onMiss: {
      stats: { stress: +2 },
      log: "他没等到你，自己去了店里，回来只说了一句：那地方不错"
    }
  },

  /* ── 第 2 天 ────────────────────────────────────────────── */

  {
    id: "d2_rent_notice",
    title: "玻璃门内侧那张纸",
    type: "place",
    place: "cafe",
    slot: null,
    priority: 25,
    once: true,
    only: false,
    happened: ["d1_first_cup"],
    depends: [],
    when: { all: [{ day: { gte: 2 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "那张纸是你自己贴的，贴完又觉得丢人。你在想要不要跟常客说一句——说重了像求人，说轻了他听不出来。",
    mustNot: ["抵押", "利息", "手抖", "借钱"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { familiarity: +2, stress: +3 },
      flags: ["knew_rent"],
      log: "玻璃门内侧那张调租通知，字很小"
    },
    onMiss: null
  },

  {
    id: "d2_lin_folder",
    title: "文件夹的一角",
    type: "place",
    place: "company",
    slot: "noon",
    priority: 30,
    once: true,
    only: false,
    happened: [],
    depends: [],
    when: {
      all: [
        { day: { gte: 2 } },
        { day: { lte: 6 } },
        { any: [{ flags: ["project_started"] }, { day: { gte: 3 } }] }
      ]
    },
    expiresIn: null,
    onCross: false,

    goal: "你手上这张图不能给任何人看，可你又确实想有人帮你算一算那道门的宽度够不够摆吧台。你合上文件夹的动作慢了一点。",
    mustNot: ["房东", "意向书", "我签了", "抢"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: null,

    onEnd: {
      stats: { stress: +2 },
      flags: ["saw_folder"],
      log: "文件夹里露出半张门面尺寸图，宽度和拾光一模一样"
    },
    onMiss: null
  },

  /* ── 第 3 天 ────────────────────────────────────────────── */

  {
    id: "d3_tremor",
    title: "杯子磕在台面上",
    type: "place",
    place: "cafe",
    slot: "evening",
    priority: 22,
    once: true,
    only: false,
    happened: ["d2_rent_notice"],
    depends: [],
    when: { all: [{ day: { gte: 3 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "手又抖了。你转身进后厨，是不想被人看见那个杯子在台面上磕出的声音——你还撑得住，你只是不想被当成一个已经不行的人。",
    mustNot: ["手抖", "病", "退休", "做不了"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { familiarity: +2, stress: +2 },
      flags: ["saw_tremor"],
      log: "杯子磕在台面上，响了一声。他转身进了后厨"
    },
    onMiss: null
  },

  {
    id: "d3_zhou_ask",
    title: "顶两个下午",
    type: "place",
    place: "cafe",
    slot: null,
    priority: 24,
    once: true,
    only: false,
    happened: ["d2_rent_notice"],
    depends: [],
    when: { all: [{ day: { gte: 3 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "你绕了三圈才说到正题：月底那两天缺人。开口求一个常客，比涨租更让你难受——你甚至先想好了被拒绝时怎么接话。",
    mustNot: ["抵押", "利息", "手抖", "借钱"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: { minTurns: 1 },

    onEnd: {
      stats: { familiarity: +3, stress: +2 },
      flags: ["zhou_asked"],
      log: "他把「工钱我按小时给」说得很轻，像怕被人听见"
    },
    onMiss: {
      stats: { familiarity: -1 },
      log: "话到嘴边又咽回去了。他最后只说了句「慢用」"
    }
  },

  /* ── 第 4 天 ────────────────────────────────────────────── */

  {
    id: "d4_cover_shift",
    title: "「店里缺人」",
    type: "invite",
    place: "cafe",
    slot: null,
    priority: 18,
    once: true,
    only: false,
    happened: ["d3_zhou_ask"],
    depends: [],
    when: { all: [{ day: { gte: 4 } }, { day: { lte: 6 } }] },
    expiresIn: 2,
    onCross: false,

    goal: "你今天一个人顶两个位置，围裙还是昨天那条。你不想让这孩子看出你其实很高兴有人肯来。",
    mustNot: ["抵押", "利息", "谢谢", "可怜"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stamina: -6, familiarity: +4, stress: +2 },
      flags: ["helped_zhou"],
      log: "你系上围裙站在吧台后面，第一次从里面看这条街"
    },
    onMiss: {
      stats: { familiarity: -2, stress: +1 },
      log: "周一个人撑了一天，收店时把椅子摞得很高"
    }
  },

  {
    id: "d4_lin_pitch",
    title: "新门店计划",
    type: "place",
    place: "company",
    slot: "noon",
    priority: 26,
    once: true,
    only: false,
    happened: ["d2_lin_folder"],
    depends: [],
    when: { all: [{ day: { gte: 4 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "公司给的窗口只有一个季度，你已经把话往外放了一半。你不想在这人面前显得像抢别人饭碗，但你也确实需要有人替你说话——你更希望他自己想到「这店该换人做」，而不是你开口求。",
    mustNot: ["房东", "我认识房东", "意向书", "我签了"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: null,

    onEnd: {
      stats: { stress: +3 },
      flags: ["lin_asked"],
      log: "他把测算表推过来，目标铺面那一栏写着：街角那间，四十二平"
    },
    onMiss: null
  },

  /* ── 第 5 天 ────────────────────────────────────────────── */

  {
    id: "d5_debt",
    title: "抽屉里的合同",
    type: "place",
    place: "cafe",
    slot: "evening",
    priority: 21,
    once: true,
    only: false,
    happened: ["d3_zhou_ask"],
    depends: [],
    when: { all: [{ flags: ["helped_zhou"] }, { day: { gte: 5 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "你把机器抵了三个月，利息按天算。这天晚上店里没人，你擦杯子擦得比平时久——你想让这孩子知道，又怕他知道以后，你在他眼里就只剩一个算不清账的老头。",
    mustNot: ["借钱", "帮我", "可怜", "还不上"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +4, familiarity: +2 },
      flags: ["knew_debt"],
      log: "抵押合同摊在吧台上，他用两根手指压着利息那一行"
    },
    onMiss: null
  },

  {
    id: "d5_bid",
    title: "意向书",
    type: "place",
    place: "company",
    slot: "noon",
    priority: 27,
    once: true,
    only: false,
    happened: ["d4_lin_pitch"],
    depends: [],
    when: { all: [{ flags: ["lin_asked"] }, { day: { gte: 5 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "意向书就在抽屉里，签名是你自己的。你把它推过去的时候，想的不是公司会不会知道，而是这个人会怎么看你——你已经没有退路，你只希望他也别留退路。",
    mustNot: ["房东是我亲戚", "我故意的", "涨租"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: null,

    onEnd: {
      stats: { stress: +4 },
      flags: ["knew_bid"],
      log: "意向书上是他的名字，日期比涨租通知还早半个月"
    },
    onMiss: null
  },

  /* ── 第 6 天 ────────────────────────────────────────────── */

  /* 这两场是同一个晚上的两场戏：先「续水」，再「交接清单」。
     不写 happened 依赖，就是让它们排在同一时段连着演。 */
  {
    id: "d6_both_table",
    title: "续水",
    type: "place",
    place: "cafe",
    slot: "evening",
    priority: 8,
    once: true,
    only: false,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 6 } }, { day: { lte: 6 } }, { any: [{ flags: ["knew_debt"] }, { flags: ["knew_bid"] }] }] },
    expiresIn: null,
    onCross: false,

    goal: {
      colleague: "你坐在他店里喝他续的第二杯水，脑子里还是那张平面图。你想让对面这个人看到的是「两个成年人在谈生意」，不是「一个人等着另一个人滚」。",
      shopkeeper: "你给他续了第二杯水，手很稳，稳得你自己都意外。你不想在这孩子面前输掉什么，也不想先开口赶人。"
    },
    mustNot: {
      colleague: ["房东", "意向书", "涨租是我", "接手"],
      shopkeeper: ["抵押", "利息", "手抖", "关门"]
    },
    participants: ["colleague", "shopkeeper"],
    speakers: ["colleague", "shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +5 },
      log: "两个人客气到发冷，谁都不先走，都在等你说话"
    },
    onMiss: null
  },

  {
    id: "d6_handover",
    title: "交接清单",
    type: "place",
    place: "cafe",
    slot: "evening",
    priority: 9,
    once: true,
    only: false,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 6 } }, { day: { lte: 6 } }, { any: [{ flags: ["knew_debt"] }, { flags: ["knew_bid"] }] }] },
    expiresIn: null,
    onCross: false,

    goal: {
      colleague: "你把清单放在台面上，是因为你不想再来第二趟。你希望这件事看起来像一件已经安排好的事，而不是你在催一个老人。",
      shopkeeper: "那页纸上有咖啡机的折旧。你把它推回去的时候，只想保住一件很小的事：这里还是你的店，哪怕只到月底。"
    },
    mustNot: {
      colleague: ["房东", "涨租是我", "意向书"],
      shopkeeper: ["可怜", "抵押", "利息"]
    },
    participants: ["colleague", "shopkeeper"],
    speakers: ["colleague", "shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +4, familiarity: +1 },
      log: "周用两根手指把清单推回去：「我还没死。」"
    },
    onMiss: null
  },

  {
    id: "d6_closing_sign",
    title: "写好的那张纸",
    type: "place",
    place: "cafe",
    slot: "noon",
    priority: 23,
    once: true,
    only: false,
    happened: ["d2_rent_notice"],
    depends: [],
    when: { all: [{ day: { gte: 4 } }, { day: { lte: 6 } }] },
    expiresIn: null,
    onCross: false,

    goal: "「月底谢客」四个字你写了三遍，每一遍都太像告别。你把它揉了扔进垃圾桶——你还没决定要不要贴。",
    mustNot: ["抵押", "利息", "手抖", "撑不住"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +3 },
      flags: ["saw_sign"],
      log: "垃圾桶里那张纸被揉过又摊开过，边角有指印"
    },
    onMiss: null
  },

  /* ── 第 7 天 · 摊牌（午）──────────────────────────────────
   * 一个时段只有一次行动，你早上在哪，中午就在哪摊牌。
   * 能不能「说开」，取决于前六天换来的标记：
   *   店里说开 → 需要 knew_debt（帮过周 → 收到邀约 → 看到合同）
   *   公司说开 → 需要 knew_bid（听过计划 → 看到意向书）
   */

  {
    id: "d7_cafe_open",
    title: "第 7 天 · 店里 · 把话说开",
    type: "place",
    place: "cafe",
    slot: "noon",
    priority: 6,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 7 } }, { flags: ["knew_debt"] }] },
    expiresIn: null,
    onCross: false,

    goal: "你知道这孩子知道。你甚至有点松了口气——这十年没人替你算过账，现在有人肯坐下来算。你怕的是他说「我帮不了」，也怕他真的帮。",
    mustNot: ["借钱", "可怜", "施舍"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: { minTurns: 1 },

    onEnd: {
      stats: { familiarity: +8, stress: -3 },
      flags: ["kept_shop"],
      log: "钥匙还在他手里。他说，月底之后再谈。——第一章完"
    },
    onMiss: {
      stats: { familiarity: -3, stress: +6 },
      flags: ["shop_closed"],
      log: "你什么也没说。他把钥匙放在台上，说「以后也来」。——第一章完"
    }
  },

  {
    id: "d7_cafe_blind",
    title: "第 7 天 · 店里 · 你什么都不知道",
    type: "place",
    place: "cafe",
    slot: "noon",
    priority: 7,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 7 } }, { noFlags: ["knew_debt"] }] },
    expiresIn: null,
    onCross: false,

    goal: "你已经不打算解释了。这孩子来过很多次，但从没问过一句要紧的话——你把最后一杯水推过去，只想把今天过完。",
    mustNot: ["抵押", "利息", "手抖"],
    participants: ["shopkeeper"],
    speakers: ["shopkeeper"],
    endWhen: null,

    onEnd: {
      stats: { stress: +6, familiarity: -3 },
      flags: ["shop_closed"],
      log: "他收杯子的时候没抬头。卷帘门放下来的声音很轻。——第一章完"
    },
    onMiss: null
  },

  {
    id: "d7_company_open",
    title: "第 7 天 · 公司 · 把话说开",
    type: "place",
    place: "company",
    slot: "noon",
    priority: 6,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 7 } }, { flags: ["knew_bid"] }] },
    expiresIn: null,
    onCross: false,

    goal: "工位上只剩你们两个人。你知道他看得出你手里有什么了，反而松了——你想谈条件，也想听他说一句「这事你做得不地道」。",
    mustNot: ["假装不知道", "我没签", "与我无关"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: { minTurns: 1 },

    onEnd: {
      stats: { familiarity: +2, stress: -5 },
      flags: ["deal_signed"],
      log: "你把意向书翻过来，在背面写了两行条件。——第一章完"
    },
    onMiss: {
      stats: { stress: +4, familiarity: -2 },
      flags: ["deal_blind"],
      log: "他说完他要说的，问你「你觉得呢」。你说不出具体的东西。——第一章完"
    }
  },

  {
    id: "d7_company_blind",
    title: "第 7 天 · 公司 · 他没打算告诉你",
    type: "place",
    place: "company",
    slot: "noon",
    priority: 7,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { all: [{ day: { gte: 7 } }, { noFlags: ["knew_bid"] }] },
    expiresIn: null,
    onCross: false,

    goal: "你按流程把方案讲完，一句多的都没说。对面这个人跟了你一周，什么也没问出来——你打算就这样把事办了。",
    mustNot: ["意向书", "房东", "我签了"],
    participants: ["colleague"],
    speakers: ["colleague"],
    endWhen: null,

    onEnd: {
      stats: { stress: +4, familiarity: -2 },
      flags: ["deal_blind"],
      log: "会议室外有人在打印东西，纸一页一页往外吐。——第一章完"
    },
    onMiss: null
  },

  {
    id: "d7_let_go",
    title: "第 7 天 · 家 · 谁也没去找",
    type: "place",
    place: "home",
    slot: "noon",
    priority: 6,
    once: true,
    only: true,
    happened: [],
    depends: [],
    when: { day: { gte: 7 } },
    expiresIn: null,
    onCross: false,

    goal: "",
    mustNot: [],
    participants: [],
    speakers: [],
    endWhen: null,

    onEnd: {
      stats: { stress: +8, familiarity: -5 },
      flags: ["both_lost"],
      log: "你在家坐着，听见楼下卷帘门放下来的声音。——第一章完"
    },
    onMiss: null
  },

  /* ── 系统事件（不是剧情，但没它们玩不下去）────────────────── */

  {
    id: "n_home_night",
    title: "回家过夜",
    type: "place",
    place: "home",
    slot: "evening",
    priority: 90,
    once: false,
    only: false,
    happened: [],
    depends: [],
    when: null,
    expiresIn: null,
    onCross: false,

    goal: "",
    mustNot: [],
    participants: [],
    speakers: [],
    endWhen: null,

    onEnd: {
      stats: { stamina: +12, stress: -5 },
      log: "你把杯子洗了，把手机扣在床头。这一夜睡得很沉"
    },
    onMiss: null
  },

  {
    id: "n_worn_out",
    title: "撑不住了",
    type: "place",
    place: null,
    slot: null,
    priority: 95,
    once: false,
    only: false,
    happened: [],
    depends: [],
    when: { stats: { stamina: { lte: 25 } } },
    expiresIn: null,
    onCross: true,

    goal: "",
    mustNot: [],
    participants: [],
    speakers: [],
    endWhen: null,

    onEnd: {
      stats: { stress: +2 },
      log: "你在台阶上坐了一会儿，才想起来自己一天没吃东西"
    },
    onMiss: null
  }
];
