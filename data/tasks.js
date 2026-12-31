/* 任务数据（占位）
 *
 * 这里放"任务定义"（模板/可发布的条目），玩家进行中的任务存在存档的 s.tasks[] 里。
 * 阶段三返工后，角色邀约（data/events.js 里 type:"invite" 的事件）在剧情条件满足时
 * 会自动发成任务、出现在顶栏「任务」面板；那些任务的定义仍然写在 events.js 里。
 * 以后要加不依赖事件的普通任务，再把模板放这里；现在为空数组。
 */
window.GameData = window.GameData || {};

window.GameData.tasks = [];
