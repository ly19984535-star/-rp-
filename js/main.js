/* 装配 —— 按顺序把各模块接起来，本身不含规则
 *
 * 启动顺序（阶段一改成异步）：
 *   1 await State.load()   打开存储（IndexedDB→localStorage 回退）＋自动迁移 v1 旧档
 *   2 ContentLoader.preloadPlaces() 先注册本地自定义地点（供 ContentPacks.load 校验已安装内容包）
 *   3 读取内容包/媒体/剧情库 → ContentLoader.load() 合并清单加载其余内容 → 数据检查 + Scheduler.boot
 *   4 UI.init ＋ 挂上“存档失败”提示
 */
(async function () {
  "use strict";

  try {
    await Game.State.load();
  } catch (e) {
    console.error("读取存档失败（会从新的一局开始）：", e);
  }

  /* 先只注册本地自定义地点（合并基础+本地清单），再让 ContentPacks.load() 校验已安装的事件/动作包；
   * 这样已持久化的内容包引用自定义地点时不会在启动校验时被误判为“地点不存在”。 */
  try {
    if (Game.ContentLoader && Game.ContentLoader.preloadPlaces) {
      await Game.ContentLoader.preloadPlaces();
    }
  } catch (e) {
    console.warn("预加载地点失败（不影响游戏主体启动）：", e);
  }

  var s = Game.State.get();
  try {
    if (Game.ContentPacks && Game.ContentPacks.load) {
      var cpLoad = await Game.ContentPacks.load();
      if (cpLoad && cpLoad.error) {
        setTimeout(function () { Game.UI.toast("内容库提醒：" + cpLoad.error); }, 700);
      }
    }
  } catch (e) {
    console.warn("读取内容库失败：", e);
  }

  // 独立媒体资源库与剧情包库（与存档分开；不随重开删除）
  try {
    if (Game.MediaStore && Game.MediaStore.load) {
      await Game.MediaStore.load();
    }
  } catch (e) {
    console.warn("读取媒体资源库失败：", e);
    setTimeout(function () { Game.UI.toast("媒体库提醒：" + ((e && e.message) || e)); }, 900);
  }
  try {
    if (Game.StoryEngine && Game.StoryEngine.load) {
      var stLoad = await Game.StoryEngine.load();
      if (stLoad && stLoad.error) {
        setTimeout(function () { Game.UI.toast("剧情库提醒：" + stLoad.error); }, 800);
      }
    }
  } catch (e) {
    console.warn("读取剧情库失败：", e);
  }

  // 自动内容清单（characters/ places/ events/ actions/ stories/ 经工具生成 content-manifest.local.js，合并云端基础清单）
  try {
    if (Game.ContentLoader && Game.ContentLoader.load) {
      var clLoad = await Game.ContentLoader.load();
      if (clLoad && clLoad.manifestFound === false) {
        setTimeout(function () { Game.UI.toast("未找到 content-manifest.js，可运行 python tools/build-content-manifest.py 生成本地清单"); }, 950);
      } else if (clLoad && clLoad.errors && clLoad.errors.length) {
        console.warn("自动内容加载有问题（调试面板里能看到）：", clLoad.errors);
        setTimeout(function () { Game.UI.toast("自动内容加载：" + clLoad.errors.length + " 项未加载，详情见调试面板"); }, 850);
      }
    }
  } catch (e) {
    console.warn("自动内容加载失败（不影响游戏主体启动）：", e);
  }

  var problems = Game.Scheduler.validate();
  if (problems.total > 0) {
    console.warn("数据检查发现问题（调试面板里也能看到）：", problems);
  }

  function recoverySnapshot(state) {
    try {
      return JSON.stringify({
        story: state.story || null,
        active: state.active || null,
        queue: state.queue || null,
        queueTrace: state.queueTrace == null ? null : state.queueTrace,
        scene: state.scene || null,
        actionUsed: !!state.actionUsed,
        lastSettle: state.lastSettle == null ? null : state.lastSettle,
        logLen: Array.isArray(state.log) ? state.log.length : 0
      });
    } catch (e) { return ""; }
  }
  function saveRecoveredOnce() {
    try { if (Game.State && typeof Game.State.save === "function") Game.State.save(); } catch (e) { /* 保存错误由 State 横幅提示 */ }
  }

  // E0：启动恢复严格按依赖顺序执行。先规范化/恢复演绎与固定事件 suspension，再启动调度器与界面。
  try {
    if (Game.PerformanceRunner && typeof Game.PerformanceRunner.recover === "function") {
      var perfRec = Game.PerformanceRunner.recover(s);
      if (perfRec && perfRec.changed) saveRecoveredOnce();
    }
  } catch (e) {
    console.warn("恢复演绎批次状态失败：", e);
  }
  try {
    if (Game.StoryDirector && typeof Game.StoryDirector.recoverSuspension === "function") {
      var susBefore = recoverySnapshot(s);
      Game.StoryDirector.recoverSuspension(s);
      var susAfter = recoverySnapshot(s);
      if (susBefore !== susAfter) saveRecoveredOnce();
    }
  } catch (e) {
    console.warn("恢复固定事件 suspension 失败：", e);
  }

  Game.Scheduler.boot(s);

  // 阶段 D：读档恢复 —— 旧节点缺卡片气泡则幂等补发一次；performance 节点由统一入口自动开演，不自动重发失败请求。
  // 不再调用 StoryUI.resume() 打开旧遮罩层，剧情卡片直接在聊天流中显示。
  try {
    if (Game.StoryDirector && typeof Game.StoryDirector.ensureStoryBubble === "function") {
      var bubble = Game.StoryDirector.ensureStoryBubble(s);
      if (bubble && bubble.created && Game.State && typeof Game.State.save === "function") Game.State.save();
    }
  } catch (e) {
    console.warn("补发剧情卡片气泡失败：", e);
  }

  Game.UI.init();
  if (Game.StoryUI && Game.StoryUI.init) {
    Game.StoryUI.init();
  }
  try {
    if (Game.UI && typeof Game.UI.ensureInitialStoryPerformance === "function") {
      await Game.UI.ensureInitialStoryPerformance(s);
    }
  } catch (e) {
    console.warn("启动自动开演失败：", e);
  }
  try {
    if (Game.UI && typeof Game.UI.refreshAll === "function") Game.UI.refreshAll();
  } catch (e) { /* 忽略 */ }

  // 保存失败 → 界面上方出现红色横幅（含重试 / 导出）；恢复后自动收起
  Game.State.onSaveError(function (msg) { Game.UI.showSaveError(msg); });
  Game.UI.showSaveError(Game.State.saveError());

  // 读档失败/版本不认识：明确告诉玩家原始存档是否已另存备份，别让人以为只是普通新局
  var loadNotice = Game.State.loadInfo().error;
  if (loadNotice) {
    setTimeout(function () { Game.UI.toast("读档提醒：" + loadNotice); }, 600);
  }

  // 存储降级要提前说一声（每种情况只说一次，记在 localStorage 里）
  function noticeOnce(key, msg) {
    try {
      if (window.localStorage.getItem(key)) return;
      window.localStorage.setItem(key, "1");
    } catch (e) { /* 记不住也没关系，下次再说一遍 */ }
    setTimeout(function () { Game.UI.toast(msg); }, 500);
  }
  try {
    var mode = Game.Store.mode();
    if (mode === "localstorage") {
      noticeOnce("textgame.notice.idbfallback.v2",
        "这个浏览器不让本地文件用 IndexedDB，已退回旧的本地存储（容量约 5MB，建议偶尔去调试面板「导出存档」备份）。");
    } else if (mode === "memory") {
      noticeOnce("textgame.notice.nostore.v2",
        "这个浏览器不允许本地存档，进度不会自动保存。可以在调试面板里手动导出。");
    }
  } catch (e) { /* 忽略 */ }

  // 关页面/切标签前再催一次保存，并释放媒体对象 URL
  window.addEventListener("pagehide", function () {
    try { Game.State.save(); } catch (e) {}
    try { if (Game.MediaStore && Game.MediaStore.releaseAllUrls) Game.MediaStore.releaseAllUrls(); } catch (e) {}
  });

  // 让双击打开时也能看见有没有数据问题
  window.addEventListener("error", function (e) {
    console.error("运行时错误：", e.message);
  });
})();
