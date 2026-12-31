/* 通用评分与抽取核心（事件池 / 动作池共用算法，不共用权重配置）
 *
 * 约定：
 *   - 特征值统一归一化到 0..1；
 *   - scoring = { base, weights }，weights 会被归一化为和为 1；
 *   - score = base + 100 * Σ(feature × normalizedWeight)，无 NaN；
 *   - 硬性准入由各池自己负责，本文件只提供通用数学与可复现随机。
 */
window.Game = window.Game || {};

Game.PoolEngine = (function () {
  "use strict";

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function finiteNum(v, fallback) {
    var n = Number(v);
    return (typeof v !== "boolean" && v !== "" && v != null && isFinite(n)) ? n : fallback;
  }

  function intNum(v, fallback) {
    var n = finiteNum(v, fallback);
    return isFinite(n) ? Math.floor(n) : fallback;
  }

  function clamp01(v, fallback) {
    var n = finiteNum(v, fallback);
    if (!isFinite(n)) n = 0;
    return clamp(n, 0, 1);
  }

  function str(v) { return typeof v === "string" ? v : (v == null ? "" : String(v)); }
  function arr(v) { return Array.isArray(v) ? v : []; }

  /* 和 Scheduler 的随机种子算法保持一致：同一存档、同一 key 结果固定 */
  function hashStr(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function seededRand(key) {
    return mulberry32(hashStr(String(key == null ? "" : key)));
  }

  function roll(key, rand) {
    if (typeof rand === "function") return clamp01(rand(), 0.5);
    if (typeof rand === "number" && isFinite(rand)) return clamp01(rand, 0.5);
    return seededRand(key)();
  }

  /* 归一化权重表：负值/非数值按 0，缺失或全 0 时回退默认值并记录 issues */
  function normalizeWeights(raw, defaults, issues, label) {
    var keys = Object.keys(defaults || {});
    var out = {}, sum = 0, bad = false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      if (raw != null) { bad = true; if (issues) issues.push((label || "配置") + " 的权重不是对象，已回退默认"); }
      Object.keys(defaults).forEach(function (k) { out[k] = finiteNum(defaults[k], 0); sum += out[k]; });
    } else {
      keys.forEach(function (k) {
        var v = finiteNum(raw[k], NaN);
        if (!isFinite(v) || v < 0) { bad = true; v = 0; }
        out[k] = v;
        sum += v;
      });
      // 允许数据写额外的特征键（仍参与归一化），但默认键必须存在
      Object.keys(raw).forEach(function (k) {
        if (k in out) return;
        var v = finiteNum(raw[k], NaN);
        if (isFinite(v) && v > 0) { out[k] = v; sum += v; bad = true; }
      });
      if (sum <= 0) {
        bad = true;
        out = {};
        sum = 0;
        keys.forEach(function (k) { out[k] = finiteNum(defaults[k], 0); sum += out[k]; });
      }
    }
    if (sum <= 0) {
      // 理论上不会到这里；兜底均匀权重，保证不会 NaN
      sum = keys.length || 1;
      keys.forEach(function (k) { out[k] = 1 / sum; });
      if (issues) issues.push((label || "配置") + " 的权重全为 0，已回退均匀权重");
      return out;
    }
    if (bad && issues) issues.push((label || "配置") + " 的权重缺失或非法，已安全回退/归一");
    Object.keys(out).forEach(function (k) { out[k] = out[k] / sum; });
    return out;
  }

  function normalizeScoreConfig(raw, defaults, issues, label) {
    var d = defaults || {};
    var src = (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
    var base = finiteNum(src.base, NaN);
    if (!isFinite(base)) {
      base = finiteNum(d.base, 0);
      if (src.base != null && issues) issues.push((label || "配置") + " 的 base 非法，已用默认值");
    }
    base = clamp(base, 0, 100);
    var weights = normalizeWeights(src.weights, d.weights || {}, issues, label);
    return { base: base, weights: weights };
  }

  function computeScore(scoring, features) {
    var base = finiteNum(scoring && scoring.base, 0);
    var weights = (scoring && scoring.weights) || {};
    var fv = {};
    var weighted = 0;
    Object.keys(weights).forEach(function (k) {
      var f = clamp01(features ? features[k] : 0, 0);
      fv[k] = f;
      weighted += f * finiteNum(weights[k], 0);
    });
    var total = base + weighted * 100;
    if (!isFinite(total)) total = base || 0;
    return { baseScore: base, features: fv, weightedPoints: weighted * 100, score: Math.max(0, total) };
  }

  /* 按 finalScore 排序取前 N 个（同分用 id 字典序保证可复现） */
  function topN(rows, n) {
    var list = (rows || []).slice().sort(function (a, b) {
      var d = finiteNum(b.finalScore, 0) - finiteNum(a.finalScore, 0);
      if (Math.abs(d) > 1e-9) return d;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
    return list.slice(0, Math.max(0, intNum(n, list.length)));
  }

  /* 权重随机抽取：list 每项要求 weight/finalWeight > 0；空列表返回 null */
  function pickWeighted(list, rand) {
    var rows = Array.isArray(list) ? list : [];
    if (!rows.length) return null;
    var total = 0;
    var weights = rows.map(function (item) {
      var w = finiteNum(item && (item.weight != null ? item.weight : item.finalWeight), NaN);
      if (!isFinite(w) || w <= 0) w = 0.0001; // 正权重兜底，不把合格项目变禁用
      total += w;
      return w;
    });
    if (!(total > 0)) return null;
    var r = typeof rand === "function" ? clamp01(rand(), 0.5) : (isFinite(Number(rand)) ? clamp01(Number(rand), 0.5) : Math.random());
    var target = r * total;
    var acc = 0;
    for (var i = 0; i < rows.length; i++) {
      acc += weights[i];
      if (target < acc || i === rows.length - 1) {
        return { item: rows[i], index: i, roll: r, totalWeight: total, weight: weights[i] };
      }
    }
    return { item: rows[0], index: 0, roll: r, totalWeight: total, weight: weights[0] };
  }

  return {
    clamp: clamp,
    clamp01: clamp01,
    finiteNum: finiteNum,
    intNum: intNum,
    str: str,
    arr: arr,
    hashStr: hashStr,
    mulberry32: mulberry32,
    seededRand: seededRand,
    roll: roll,
    normalizeWeights: normalizeWeights,
    normalizeScoreConfig: normalizeScoreConfig,
    computeScore: computeScore,
    topN: topN,
    pickWeighted: pickWeighted
  };
})();
