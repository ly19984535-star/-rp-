/* 地点注册表 —— 内置地点写在这里；本地自定义地点由 js/content-loader.js 从清单注册进同一个 GameData.places。
 * 数据字段兼容旧内置地点（id / name / ambient）与本地地点 Schema（description / category / map / tags / extensions）。
 * 其他模块只读取 GameData.places，不关心地点来源。
 */
window.GameData = window.GameData || {};

window.GameData.places = [
  {
    id: "home",
    name: "家",
    ambient: "一室一厅，冰箱在响，窗外是别人的空调外机。",
    map: { region: "city", x: 0.32, y: 0.90 }
  },
  {
    id: "company",
    name: "公司",
    ambient: "开放工位，键盘声没停过，白板上还留着上周的字。",
    map: { region: "city", x: 0.23, y: 0.23 }
  },
  {
    id: "cafe",
    name: "咖啡店",
    ambient: "吧台对着街，下午的光很好，磨豆机偶尔响一下。",
    map: { region: "city", x: 0.71, y: 0.43 }
  }
];

(function () {
  "use strict";
  function places() {
    var gd = window.GameData;
    if (!gd.places) gd.places = [];
    return gd.places;
  }

  function placeById(id) {
    var list = places();
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    return null;
  }

  function getValidPlaceIds() {
    var out = [];
    places().forEach(function (p) {
      if (p && typeof p.id === "string" && p.id && out.indexOf(p.id) < 0) out.push(p.id);
    });
    return out;
  }

  function registerPlace(place) {
    if (!place || typeof place !== "object" || typeof place.id !== "string" || !place.id.trim()) {
      return { ok: false, reason: "地点缺少合法 id" };
    }
    var id = place.id.trim();
    if (placeById(id)) return { ok: false, reason: "地点 id 已存在：" + id };
    places().push(place);
    return { ok: true, id: id, place: place };
  }

  window.GameData.getValidPlaceIds = getValidPlaceIds;
  window.GameData.placeById = placeById;
  window.GameData.registerPlace = registerPlace;
})();
