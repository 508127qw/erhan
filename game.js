/* 淮海战役兵棋 · 规则内核（纯函数，UMD：node require / 浏览器 window.HUAIHAI）
 * 规则参考《大决战：淮海战役》，明确省略：疲劳度、补给、AI（热座双人对战）。
 * 回合制：1 回合 = 2 天，1948-11-06 ~ 1949-01-10，共 33 回合。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HUAIHAI = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  "use strict";

  // ==================== 常量 ====================
  const HEX = 16;
  const LON0 = 114.4, LAT0 = 35.5;
  const LON_PER = 18.46, LAT_PER = 22.26;   // 格 / 度，1 格 ≈ 5 公里
  const COLS = 96, ROWS = 64;
  const TOTAL_TURNS = 33;                     // 11-06 ~ 01-10，每回合 2 天

  const QUALITY_MULT = { elite: 1.3, veteran: 1.1, regular: 1.0, green: 0.8 };
  const QUALITY_MORALE = { elite: 88, veteran: 80, regular: 72, green: 60 };
  const SUPPORT_CHARGES = { pla: 5, kmt: 3 }; // 炮兵/空军支援次数
  const SUPPORT_BONUS = 0.4;                  // 支援 +40% 攻击力
  const ZOC_STEPS = 2;                        // 满编（steps>=2）才投射 ZOC
  const MAX_STACK_DIV = 3;                    // 每格最多 3 个师级大单位

  const SIDE_LABEL = { pla: '解放军', kmt: '国军' };

  // 三大集团（解放军须全歼）→ 由 corps 字段映射
  const GROUP_OF = {
    '第7兵团': 'corps7',
    '第12兵团': 'corps12',
    '第2兵团': 'duyu', '第13兵团': 'duyu', '第16兵团': 'duyu',
  };
  const MAIN_GROUPS = ['corps7', 'corps12', 'duyu'];

  // ==================== 六角格几何（尖顶，odd-r 偏移） ====================
  const SQRT3 = Math.sqrt(3);
  function inMap(c, r) { return c >= 0 && c < COLS && r >= 0 && r < ROWS; }
  function proj(lon, lat) { return { c: Math.round((lon - LON0) * LON_PER), r: Math.round((LAT0 - lat) * LAT_PER) }; }
  function offsetToCube(c, r) { const x = c - (r - (r & 1)) / 2, z = r; return { x, z, y: -x - z }; }
  function cubeToOffset(x, z) { return { c: Math.round(x + (z - (z & 1)) / 2), r: Math.round(z) }; }
  function hexCenter(c, r) { return { x: HEX * SQRT3 * (c + 0.5 * (r & 1)), y: HEX * 1.5 * r }; }
  function hexCorners(cx, cy, s) {
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const a = Math.PI / 180 * (60 * i - 30);
      pts.push([cx + s * Math.cos(a), cy + s * Math.sin(a)]);
    }
    return pts;
  }
  function cubeRound(x, y, z) {
    let rx = Math.round(x), ry = Math.round(y), rz = Math.round(z);
    const dx = Math.abs(rx - x), dy = Math.abs(ry - y), dz = Math.abs(rz - z);
    if (dx > dy && dx > dz) rx = -ry - rz;
    else if (dy > dz) ry = -rx - rz;
    else rz = -rx - ry;
    return { x: rx, y: ry, z: rz };
  }
  function hexLine(a, b) {
    const ac = offsetToCube(a.c, a.r), bc = offsetToCube(b.c, b.r);
    const n = Math.max(Math.abs(ac.x - bc.x), Math.abs(ac.y - bc.y), Math.abs(ac.z - bc.z));
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t = n === 0 ? 0 : i / n;
      const rr = cubeRound(ac.x + (bc.x - ac.x) * t, ac.y + (bc.y - ac.y) * t, ac.z + (bc.z - ac.z) * t);
      const o = cubeToOffset(rr.x, rr.z);
      if (!out.length || out[out.length - 1].c !== o.c || out[out.length - 1].r !== o.r) out.push(o);
    }
    return out;
  }
  function neighbors(c, r) {
    const q = offsetToCube(c, r);
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];
    const out = [];
    for (const [dx, dz] of dirs) {
      const o = cubeToOffset(q.x + dx, q.z + dz);
      if (inMap(o.c, o.r)) out.push(o);
    }
    return out;
  }
  function hexDistance(a, b) {
    const ac = offsetToCube(a.c === undefined ? a.col : a.c, a.r === undefined ? a.row : a.r);
    const bc = offsetToCube(b.c === undefined ? b.col : b.c, b.r === undefined ? b.row : b.r);
    return Math.max(Math.abs(ac.x - bc.x), Math.abs(ac.y - bc.y), Math.abs(ac.z - bc.z));
  }

  // ==================== 地图数据 ====================
  const terrain = new Map();      // key -> 'plain'|'hill'|'marsh'|'water'
  const riverSet = new Set();     // 河道格
  const railSet = new Set();
  const roadSet = new Set();
  const bridgeSet = new Set();
  const fortSet = new Set();
  const cities = [];              // {c, r, name, tier}
  const RIVERS = [], RAILS = [], ROADS = [];

  const K = (c, r) => c + ',' + r;
  function setT(c, r, t) { if (inMap(c, r)) terrain.set(K(c, r), t); }

  function river(lonlatPts) {
    const pts = lonlatPts.map(p => proj(p[0], p[1]));
    const cells = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const seg = hexLine(pts[i], pts[i + 1]);
      for (const h of seg) {
        if (!cells.length || cells[cells.length - 1].c !== h.c || cells[cells.length - 1].r !== h.r) cells.push(h);
      }
    }
    RIVERS.push(cells);
    for (const h of cells) if (inMap(h.c, h.r)) riverSet.add(K(h.c, h.r));
  }
  function rail(lonlatPts) {
    const pts = lonlatPts.map(p => proj(p[0], p[1]));
    const cells = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const seg = hexLine(pts[i], pts[i + 1]);
      for (const h of seg) {
        if (!cells.length || cells[cells.length - 1].c !== h.c || cells[cells.length - 1].r !== h.r) cells.push(h);
        if (inMap(h.c, h.r)) railSet.add(K(h.c, h.r));
      }
    }
    RAILS.push(cells);
  }
  function road(lonlatPts) {
    const pts = lonlatPts.map(p => proj(p[0], p[1]));
    const cells = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const seg = hexLine(pts[i], pts[i + 1]);
      for (const h of seg) {
        if (!cells.length || cells[cells.length - 1].c !== h.c || cells[cells.length - 1].r !== h.r) cells.push(h);
        if (inMap(h.c, h.r)) roadSet.add(K(h.c, h.r));
      }
    }
    ROADS.push(cells);
  }
  function bridge(lon, lat) { const p = proj(lon, lat); if (inMap(p.c, p.r)) bridgeSet.add(K(p.c, p.r)); }
  function fort(lon, lat) { const p = proj(lon, lat); if (inMap(p.c, p.r)) fortSet.add(K(p.c, p.r)); }
  function city(lon, lat, name, tier) { const p = proj(lon, lat); if (inMap(p.c, p.r)) cities.push({ c: p.c, r: p.r, name, tier }); }
  function lakeEllipse(lon, lat, rLon, rLat) {
    const c0 = proj(lon, lat);
    for (let r = c0.r - Math.ceil(rLat * LAT_PER) - 1; r <= c0.r + Math.ceil(rLat * LAT_PER) + 1; r++)
      for (let c = c0.c - Math.ceil(rLon * LON_PER) - 1; c <= c0.c + Math.ceil(rLon * LON_PER) + 1; c++) {
        if (!inMap(c, r)) continue;
        const dx = (c - c0.c) / (rLon * LON_PER), dy = (r - c0.r) / (rLat * LAT_PER);
        if (dx * dx + dy * dy <= 1) setT(c, r, 'water');
      }
  }
  function patch(lon, lat, rLon, rLat, t) {
    const c0 = proj(lon, lat);
    for (let r = c0.r - Math.ceil(rLat * LAT_PER) - 1; r <= c0.r + Math.ceil(rLat * LAT_PER) + 1; r++)
      for (let c = c0.c - Math.ceil(rLon * LON_PER) - 1; c <= c0.c + Math.ceil(rLon * LON_PER) + 1; c++) {
        if (!inMap(c, r)) continue;
        const dx = (c - c0.c) / (rLon * LON_PER), dy = (r - c0.r) / (rLat * LAT_PER);
        if (dx * dx + dy * dy <= 1 && terrain.get(K(c, r)) !== 'water') setT(c, r, t);
      }
  }

  // ---- 河流 ----
  river([[115.8, 32.89], [116.3, 32.85], [116.8, 32.90], [117.2, 32.95], [117.39, 32.92], [117.7, 33.05], [117.88, 33.14], [118.3, 33.20], [118.5, 33.20]]);
  river([[117.3, 34.80], [117.5, 34.70], [117.74, 34.56], [117.8, 34.45], [117.96, 34.34], [118.08, 34.22], [118.28, 33.96], [118.6, 33.70], [119.0, 33.60]]);
  river([[118.2, 35.20], [118.15, 34.90], [118.0, 34.60], [117.95, 34.40], [118.0, 34.30]]);
  river([[118.5, 35.10], [118.4, 34.70], [118.35, 34.37], [118.4, 34.15], [118.3, 34.00]]);
  river([[116.21, 33.50], [116.56, 33.27], [116.7, 33.30], [116.78, 33.44], [117.0, 33.40], [117.3, 33.32], [117.5, 33.20], [117.6, 33.10]]);
  river([[116.21, 33.50], [116.4, 33.40], [116.56, 33.27], [116.9, 33.10], [117.2, 32.95]]);
  river([[116.45, 33.94], [116.7, 33.70], [116.98, 33.63], [117.3, 33.60], [117.55, 33.55], [117.89, 33.48], [118.2, 33.40], [118.4, 33.30]]);
  river([[116.79, 33.97], [116.98, 33.63], [117.3, 33.60], [117.55, 33.55], [117.89, 33.48]]);

  // ---- 湖泊 ----
  lakeEllipse(117.25, 34.85, 0.13, 0.18);
  lakeEllipse(118.25, 34.10, 0.12, 0.13);
  lakeEllipse(118.60, 33.15, 0.16, 0.19);

  // ---- 丘陵 ----
  patch(117.30, 34.30, 0.08, 0.07, 'hill');
  patch(117.35, 34.90, 0.18, 0.14, 'hill');
  patch(116.90, 34.10, 0.10, 0.10, 'hill');
  patch(116.70, 33.95, 0.08, 0.08, 'hill');
  patch(117.05, 33.60, 0.06, 0.06, 'hill');

  // ---- 沼泽 ----
  patch(117.10, 34.60, 0.08, 0.08, 'marsh');
  patch(117.45, 34.70, 0.08, 0.08, 'marsh');
  patch(118.10, 34.00, 0.10, 0.10, 'marsh');
  patch(118.45, 33.30, 0.10, 0.10, 'marsh');

  // ---- 铁路 ----
  rail([[119.16, 34.60], [118.35, 34.37], [117.96, 34.34], [117.2, 34.26], [116.52, 34.44], [116.34, 34.42], [115.65, 34.41]]);
  rail([[117.16, 35.11], [117.27, 34.79], [117.2, 34.26], [117.1, 33.67], [116.98, 33.63], [117.3, 33.32], [117.39, 32.92]]);

  // ---- 公路 ----
  road([[117.2, 34.26], [117.0, 33.8], [116.98, 33.63], [117.3, 33.32], [117.39, 32.92]]);
  road([[117.2, 34.26], [116.6, 34.0], [116.45, 33.94], [116.21, 33.50], [116.56, 33.27], [115.81, 32.89]]);
  road([[117.2, 34.26], [116.52, 34.44], [116.34, 34.42], [115.65, 34.41]]);
  road([[117.2, 34.26], [117.45, 34.44], [117.74, 34.56], [117.32, 34.81]]);
  road([[117.2, 34.26], [117.0, 34.6], [116.94, 34.72], [116.60, 34.70], [116.08, 34.79]]);
  road([[116.98, 33.63], [117.55, 33.55], [117.89, 33.48], [118.28, 33.96]]);
  road([[117.2, 34.26], [118.0, 34.0], [118.28, 33.96]]);
  road([[117.2, 34.26], [116.79, 33.97], [116.77, 33.91]]);

  // ---- 桥梁 / 渡口 ----
  bridge(117.96, 34.34); bridge(117.74, 34.56); bridge(118.08, 34.22);
  bridge(117.39, 32.92); bridge(117.30, 33.32); bridge(115.81, 32.89);
  bridge(116.56, 33.27); bridge(116.98, 33.63); bridge(118.28, 33.96);
  bridge(116.70, 33.32); bridge(117.55, 33.55);

  // ---- 城镇 ----
  city(117.20, 34.26, '徐州', 1);
  city(117.39, 32.92, '蚌埠', 1);
  city(116.98, 33.63, '宿县', 1);
  city(115.65, 34.41, '商丘', 1);
  city(118.28, 33.96, '宿迁', 1);
  city(119.16, 34.60, '海州', 2);
  city(118.35, 34.37, '新安镇', 2);
  city(117.96, 34.34, '邳县', 2);
  city(117.74, 34.56, '台儿庄', 2);
  city(117.32, 34.81, '枣庄', 2);
  city(117.16, 35.11, '滕县', 2);
  city(117.27, 34.79, '临城', 2);
  city(117.45, 34.44, '贾汪', 2);
  city(116.34, 34.42, '砀山', 2);
  city(116.95, 34.19, '萧县', 2);
  city(116.45, 33.94, '永城', 2);
  city(116.77, 33.91, '濉溪', 2);
  city(117.10, 33.67, '符离集', 2);
  city(117.30, 33.32, '固镇', 2);
  city(117.55, 33.55, '灵璧', 2);
  city(117.89, 33.48, '泗县', 2);
  city(116.56, 33.27, '蒙城', 2);
  city(116.21, 33.50, '涡阳', 2);
  city(115.81, 32.89, '阜阳', 2);
  city(117.20, 32.95, '怀远', 2);
  city(117.85, 34.32, '碾庄', 3);
  city(116.78, 33.44, '双堆集', 3);
  city(116.40, 33.95, '陈官庄', 3);
  city(116.50, 33.85, '青龙集', 3);
  city(116.70, 33.32, '南坪', 3);
  city(117.15, 33.35, '任桥', 3);
  city(117.88, 33.14, '五河', 3);
  city(116.94, 34.72, '沛县', 3);
  city(116.60, 34.70, '丰县', 3);
  city(116.08, 34.79, '单县', 3);
  city(116.13, 34.24, '夏邑', 3);
  city(116.52, 34.44, '黄口', 3);
  city(118.08, 34.22, '窑湾', 3);
  city(117.55, 34.38, '大许家', 3);
  city(117.60, 34.40, '曹八集', 3);
  city(116.55, 33.62, '临涣', 3);

  // ---- 国军防御工事 ----
  fort(117.20, 34.26); fort(117.85, 34.32); fort(116.40, 33.95); fort(116.78, 33.44);
  fort(116.98, 33.63); fort(117.39, 32.92); fort(116.34, 34.42); fort(117.45, 34.44);

  // 地图查询
  function terrainAt(c, r) { return terrain.get(K(c, r)) || 'plain'; }
  function isWater(c, r) { return terrainAt(c, r) === 'water'; }
  function isRiver(c, r) { return riverSet.has(K(c, r)); }
  function isRail(c, r) { return railSet.has(K(c, r)); }
  function isRoad(c, r) { return roadSet.has(K(c, r)); }
  function isBridge(c, r) { return bridgeSet.has(K(c, r)); }
  function isFort(c, r) { return fortSet.has(K(c, r)); }
  function cityAt(c, r) { const c0 = cities.find(x => x.c === c && x.r === r); return c0 ? c0.name : null; }

  // ==================== 单位数据（1948-11-05 双方兵力部署，师级） ====================
  // [side, 军/纵队名, 简称, 指挥官, 所属兵团, 素质, 兵种, 攻, 防, 移, 兵力, 经度, 纬度, 师番号数组]
  const UNIT_DEFS = [
    // 国军：黄百韬第7兵团（新安镇）
    ['kmt', '第25军', '25', '陈士章', '第7兵团', 'elite', 'inf', 5, 5, 4, 3, 118.35, 34.37, ['40师','108师','148师']],
    ['kmt', '第63军', '63', '陈章',   '第7兵团', 'regular', 'inf', 4, 4, 4, 2, 118.20, 34.30, ['152师','186师']],
    ['kmt', '第64军', '64', '刘镇湘', '第7兵团', 'veteran', 'inf', 5, 5, 4, 3, 118.35, 34.37, ['156师','159师']],
    ['kmt', '第100军','100','周志道', '第7兵团', 'regular', 'inf', 4, 4, 4, 2, 118.40, 34.45, ['44师','63师']],
    ['kmt', '第44军', '44', '王泽浚', '第7兵团', 'regular', 'inf', 4, 4, 4, 2, 119.16, 34.60, ['150师','162师']],
    // 国军：第三绥靖区（贾汪）
    ['kmt', '第59军', '59', '刘振三', '第三绥靖区', 'green', 'inf', 3, 4, 4, 2, 117.45, 34.44, ['38师','180师']],
    ['kmt', '第77军', '77', '王长海', '第三绥靖区', 'green', 'inf', 3, 4, 4, 2, 117.74, 34.56, ['37师','132师']],
    // 国军：邱清泉第2兵团（徐州以西砀山）
    ['kmt', '第5军',  '5',  '熊笑三', '第2兵团', 'elite', 'arm', 7, 7, 6, 3, 116.34, 34.42, ['45师','46师','200师']],
    ['kmt', '第70军', '70', '高吉人', '第2兵团', 'regular', 'inf', 4, 4, 4, 2, 116.50, 34.40, ['32师','96师','139师']],
    ['kmt', '第74军', '74', '邱维达', '第2兵团', 'veteran', 'inf', 6, 6, 4, 3, 116.50, 34.42, ['51师','57师','58师']],
    ['kmt', '第12军', '12', '舒荣',   '第2兵团', 'green', 'inf', 3, 3, 4, 2, 116.85, 34.30, ['112师','238师']],
    // 国军：李弥第13兵团（徐州东北）
    ['kmt', '第8军',  '8',  '周开成', '第13兵团', 'regular', 'inf', 5, 5, 4, 3, 117.35, 34.42, ['42师','170师','新3师']],
    ['kmt', '第9军',  '9',  '黄淑',   '第13兵团', 'regular', 'inf', 5, 5, 4, 2, 117.50, 34.38, ['3师','166师','253师']],
    // 国军：孙元良第16兵团（宿县）
    ['kmt', '第41军', '41', '胡临聪', '第16兵团', 'regular', 'inf', 4, 4, 4, 2, 116.98, 33.63, ['122师','124师']],
    ['kmt', '第47军', '47', '汪匣锋', '第16兵团', 'regular', 'inf', 4, 4, 4, 2, 117.00, 33.80, ['125师','127师']],
    // 国军：徐州守备
    ['kmt', '徐州警备', '徐警', '张秉均', '徐州剿总', 'green', 'inf', 2, 3, 3, 2, 117.20, 34.26, ['警1总队','警2总队']],
    // 国军：第8兵团（蚌埠，刘汝明）
    ['kmt', '第55军', '55', '曹福林', '第8兵团', 'green', 'inf', 3, 4, 4, 2, 117.39, 32.92, ['29师','74师','181师']],
    ['kmt', '第68军', '68', '刘汝珍', '第8兵团', 'green', 'inf', 3, 4, 4, 2, 117.10, 32.90, ['81师','119师','143师']],
    // 国军：第6兵团（蚌埠，李延年）
    ['kmt', '第54军', '54', '阙汉骞', '第6兵团', 'regular', 'inf', 4, 4, 4, 2, 117.60, 32.95, ['8师','198师','291师']],
    ['kmt', '第99军', '99', '胡长青', '第6兵团', 'regular', 'inf', 4, 4, 4, 2, 117.39, 32.92, ['92师','99师','268师']],
    // 国军：黄维第12兵团（确山一带，地图西缘外）
    ['kmt', '第10军', '10', '覃道善', '第12兵团', 'regular', 'inf', 4, 4, 4, 2, 114.55, 33.10, ['18师','75师','114师']],
    ['kmt', '第14军', '14', '熊绶春', '第12兵团', 'regular', 'inf', 4, 4, 4, 2, 114.50, 33.20, ['10师','83师','85师']],
    ['kmt', '第18军', '18', '杨伯涛', '第12兵团', 'elite', 'arm', 7, 7, 5, 3, 114.55, 33.00, ['11师','118师','49师']],
    ['kmt', '第85军', '85', '吴绍周', '第12兵团', 'regular', 'inf', 4, 4, 4, 2, 114.50, 32.90, ['23师','110师','216师']],
    // 解放军：华野突击集团
    ['pla', '第1纵队',  '1纵', '叶飞',   '华野', 'elite', 'inf', 5, 5, 5, 3, 118.50, 34.72, ['1师','2师','3师']],
    ['pla', '第4纵队',  '4纵', '陶勇',   '华野', 'elite', 'inf', 5, 5, 5, 3, 118.30, 34.72, ['10师','11师','12师']],
    ['pla', '第6纵队',  '6纵', '王必成', '华野', 'veteran', 'inf', 5, 5, 5, 3, 118.55, 34.68, ['16师','17师','18师']],
    ['pla', '第8纵队',  '8纵', '张仁初', '华野', 'regular', 'inf', 4, 4, 5, 2, 118.00, 34.80, ['22师','23师','24师']],
    ['pla', '第9纵队',  '9纵', '聂凤智', '华野', 'veteran', 'inf', 5, 5, 5, 3, 118.40, 34.80, ['25师','26师','27师']],
    ['pla', '第13纵队', '13纵','周志坚', '华野', 'regular', 'inf', 4, 4, 5, 2, 118.20, 34.78, ['37师','38师','39师']],
    // 解放军：华野阻援集团
    ['pla', '第2纵队',  '2纵', '滕海清', '华野', 'regular', 'inf', 4, 4, 5, 2, 117.90, 34.50, ['4师','5师','6师']],
    ['pla', '第3纵队',  '3纵', '何以祥', '华野', 'regular', 'inf', 4, 4, 5, 2, 117.70, 34.52, ['7师','8师','9师']],
    ['pla', '第7纵队',  '7纵', '成钧',   '华野', 'veteran', 'inf', 5, 5, 5, 3, 117.80, 34.42, ['19师','20师','21师']],
    ['pla', '第10纵队', '10纵','宋时轮', '华野', 'veteran', 'inf', 5, 5, 5, 3, 117.60, 34.60, ['28师','29师','30师']],
    ['pla', '第11纵队', '11纵','胡炳云', '华野', 'regular', 'inf', 4, 4, 5, 2, 118.00, 34.40, ['31师','32师','33师']],
    ['pla', '第12纵队', '12纵','谢振华', '华野', 'regular', 'inf', 4, 4, 5, 2, 118.30, 34.32, ['34师','35师','36师']],
    // 解放军：华野其他
    ['pla', '鲁中南纵队', '鲁中', '钱钧',   '华野', 'green', 'inf', 3, 3, 5, 2, 117.90, 34.85, ['鲁中1旅','鲁中2旅']],
    ['pla', '特种兵纵队', '特纵', '陈锐霆', '华野', 'elite', 'art', 5, 2, 3, 3, 118.50, 34.70, ['炮1团','炮2团']],
    ['pla', '苏北军区',   '苏北', '管文蔚', '华野', 'green', 'inf', 3, 3, 5, 2, 118.40, 34.00, ['苏北1旅','苏北2旅']],
    // 解放军：中野（豫东）
    ['pla', '中野第1纵队', '中1', '杨勇',   '中野', 'veteran', 'inf', 5, 5, 5, 3, 115.80, 34.20, ['1旅','2旅','3旅']],
    ['pla', '中野第2纵队', '中2', '陈再道', '中野', 'regular', 'inf', 4, 4, 5, 2, 115.60, 34.30, ['4旅','5旅','6旅']],
    ['pla', '中野第3纵队', '中3', '陈锡联', '中野', 'regular', 'inf', 4, 4, 5, 2, 115.90, 33.90, ['7旅','8旅','9旅']],
    ['pla', '中野第4纵队', '中4', '陈赓',   '中野', 'veteran', 'inf', 5, 5, 5, 3, 115.50, 34.00, ['10旅','11旅','12旅','13旅']],
    ['pla', '中野第6纵队', '中6', '王近山', '中野', 'regular', 'inf', 4, 4, 5, 2, 115.70, 33.80, ['16旅','17旅','18旅']],
    ['pla', '中野第9纵队', '中9', '秦基伟', '中野', 'regular', 'inf', 4, 4, 5, 2, 116.00, 33.70, ['25旅','26旅','27旅']],
    // 兵团指挥部（HQ，非师级，不拆）
    ['kmt', '徐州剿总', '剿总', '刘峙',   '徐州剿总', 'elite', 'hq', 1, 1, 4, 1, 117.20, 34.26, null],
    ['kmt', '第2兵团部', '2兵', '邱清泉', '第2兵团', 'elite', 'hq', 1, 1, 4, 1, 116.34, 34.42, null],
    ['kmt', '第7兵团部', '7兵', '黄百韬', '第7兵团', 'elite', 'hq', 1, 1, 4, 1, 118.35, 34.37, null],
    ['kmt', '第13兵团部', '13兵', '李弥',  '第13兵团', 'veteran', 'hq', 1, 1, 4, 1, 117.35, 34.42, null],
    ['kmt', '第16兵团部', '16兵', '孙元良', '第16兵团', 'regular', 'hq', 1, 1, 4, 1, 116.98, 33.63, null],
    ['kmt', '第12兵团部', '12兵', '黄维',  '第12兵团', 'elite', 'hq', 1, 1, 4, 1, 114.55, 33.00, null],
    ['kmt', '第6兵团部', '6兵', '李延年', '第6兵团', 'regular', 'hq', 1, 1, 4, 1, 117.39, 32.92, null],
    ['kmt', '第8兵团部', '8兵', '刘汝明', '第8兵团', 'regular', 'hq', 1, 1, 4, 1, 117.10, 32.90, null],
    ['kmt', '第三绥靖区部', '绥区', '冯治安', '第三绥靖区', 'green', 'hq', 1, 1, 4, 1, 117.45, 34.44, null],
    ['pla', '华野指挥部', '华野', '粟裕',   '华野', 'elite', 'hq', 1, 1, 5, 1, 118.30, 34.72, null],
    ['pla', '中野指挥部', '中野', '刘伯承', '中野', 'elite', 'hq', 1, 1, 5, 1, 115.50, 34.00, null],
    // 兵团直属炮兵团（art，非师级，不拆）
    ['kmt', '第2兵团炮兵团', '2炮', '邱清泉', '第2兵团', 'elite', 'art', 5, 1, 3, 2, 116.34, 34.42, null],
    ['kmt', '第7兵团炮兵团', '7炮', '黄百韬', '第7兵团', 'veteran', 'art', 5, 1, 3, 2, 118.35, 34.37, null],
    ['kmt', '第12兵团炮兵团', '12炮', '黄维',  '第12兵团', 'elite', 'art', 5, 1, 3, 2, 114.55, 33.00, null],
    ['kmt', '第13兵团炮兵团', '13炮', '李弥',  '第13兵团', 'veteran', 'art', 5, 1, 3, 2, 117.35, 34.42, null],
    ['kmt', '徐州剿总炮兵团', '徐炮', '刘峙',  '徐州剿总', 'veteran', 'art', 5, 1, 3, 2, 117.20, 34.26, null],
    // 工兵连（eng，非师级，不拆）
    ['kmt', '第7兵团工兵连', '7工', '黄百韬', '第7兵团', 'regular', 'eng', 1, 2, 4, 1, 118.35, 34.37, null],
    ['kmt', '第2兵团工兵连', '2工', '邱清泉', '第2兵团', 'regular', 'eng', 1, 2, 4, 1, 116.34, 34.42, null],
    ['kmt', '第12兵团工兵连', '12工', '黄维',  '第12兵团', 'regular', 'eng', 1, 2, 4, 1, 114.55, 33.00, null],
    ['pla', '华野工兵连', '华工', '粟裕',   '华野', 'regular', 'eng', 1, 2, 5, 1, 118.30, 34.72, null],
    ['pla', '中野工兵连', '中工', '刘伯承', '中野', 'regular', 'eng', 1, 2, 5, 1, 115.50, 34.00, null],
  ];

  const QUALITY_EDGE = { elite: '#f0c040', veteran: '#c8c8c8', regular: 'rgba(0,0,0,.45)', green: 'rgba(0,0,0,.45)' };
  const SIDE_FILL = { pla: '#b03a2e', kmt: '#2f5d9e' };

  // 展开为算子；每格最多 3 个师级大单位
  function makeUnits() {
    const units = [];
    let uid = 0;
    const divLoad = new Map();
    function placeDiv(base) {
      const k0 = K(base.c, base.r);
      if ((divLoad.get(k0) || 0) < MAX_STACK_DIV) { divLoad.set(k0, (divLoad.get(k0) || 0) + 1); return base; }
      let frontier = [base], seen = new Set([k0]);
      while (frontier.length) {
        const nxt = [];
        for (const f of frontier) {
          for (const n of neighbors(f.c, f.r)) {
            const k = K(n.c, n.r);
            if (seen.has(k)) continue;
            seen.add(k);
            if ((divLoad.get(k) || 0) < MAX_STACK_DIV) { divLoad.set(k, (divLoad.get(k) || 0) + 1); return n; }
            nxt.push(n);
          }
        }
        frontier = nxt;
      }
      return base;
    }
    for (const [side, name, corpsShort, cmd, corps, quality, type, atk, def, mov, steps, lon, lat, divs] of UNIT_DEFS) {
      const p = proj(lon, lat);
      const isDiv = type === 'inf' || type === 'arm' || type === 'cav';
      // 师番号数组（如 ['40师','108师','148师']）；null 表示非师级单位不拆（指挥部/炮兵/工兵）
      const divList = Array.isArray(divs) ? divs : [null];
      for (let i = 0; i < divList.length; i++) {
        const cell = isDiv ? placeDiv(p) : p;
        const divNo = divList[i];
        units.push({
          id: corpsShort + '-' + i, side, name, cmd, corps,
          corpsShort,                             // 军/纵简称（如 '25'、'1纵'）
          short: divNo || corpsShort,             // 算子番号：师番号（如 '40师'），非师级用军简称
          group: GROUP_OF[corps] || null,
          quality, type,
          atk, def, mov,
          steps, maxSteps: steps,
          morale: QUALITY_MORALE[quality],
          c: cell.c, r: cell.r,
          moved: false, attacked: false, destroyed: false, defected: false,
        });
      }
    }
    return units;
  }

  // ==================== 地形规则 ====================
  // 移动消耗（进入目标格）
  function moveCost(fromC, fromR, c, r) {
    if (isWater(c, r)) return Infinity;
    const t = terrainAt(c, r);
    let cost = t === 'hill' ? 2 : t === 'marsh' ? 2 : 1;
    if (isRail(fromC, fromR) && isRail(c, r)) cost = 0.7;
    else if (isRoad(fromC, fromR) && isRoad(c, r)) cost = 0.9;
    if (isRiver(c, r) && !isBridge(c, r)) cost += 1; // 渡河额外消耗
    return cost;
  }
  function isPassable(c, r) { return inMap(c, r) && !isWater(c, r); }
  // 需要渡河掷骰（进入河道格且非桥）
  function needsRiverCross(c, r) { return isRiver(c, r) && !isBridge(c, r); }
  // 防御地形加成
  function defenseTerrain(c, r) {
    const t = terrainAt(c, r);
    if (isFort(c, r)) return 0.5;
    const cty = cities.find(x => x.c === c && x.r === r);
    if (cty) return cty.tier === 1 ? 0.6 : cty.tier === 2 ? 0.4 : 0.25;
    if (t === 'hill') return 0.25;
    return 0;
  }

  // ==================== 单位查询 ====================
  function unitAt(units, c, r) { return units.filter(u => !u.destroyed && u.c === c && u.r === r); }
  function activeUnits(units) { return units.filter(u => !u.destroyed); }
  function unitsOf(units, side) { return activeUnits(units).filter(u => u.side === side); }
  // 某格师级大单位数（堆叠上限）
  function divCountAt(units, c, r) {
    return unitAt(units, c, r).filter(u => u.type === 'inf' || u.type === 'arm' || u.type === 'cav').length;
  }

  // ==================== ZOC（满编才投射） ====================
  function zocExerted(u) { return !u.destroyed && u.steps >= ZOC_STEPS; }
  function zocOf(units, side) {
    const s = new Set();
    for (const u of activeUnits(units)) {
      if (u.side !== side || !zocExerted(u)) continue;
      for (const n of neighbors(u.c, u.r)) s.add(K(n.c, n.r));
    }
    return s;
  }
  function inEnemyZoc(units, side, c, r) {
    const enemy = side === 'pla' ? 'kmt' : 'pla';
    return zocOf(units, enemy).has(K(c, r));
  }

  // ==================== 机动 ====================
  // 计算单位可达格（Dijkstra，按机动点数）；返回 Map key -> {cost, path}
  function computeReach(unit, units) {
    const reach = new Map();
    const startK = K(unit.c, unit.r);
    reach.set(startK, { cost: 0, from: null });
    const pq = [{ c: unit.c, r: unit.r, cost: 0 }];
    const enemy = unit.side === 'pla' ? 'kmt' : 'pla';
    const enemyZoc = zocOf(units, enemy);
    const maxMp = unit.mov;
    while (pq.length) {
      pq.sort((a, b) => a.cost - b.cost);
      const cur = pq.shift();
      const curK = K(cur.c, cur.r);
      if (reach.get(curK).cost < cur.cost) continue;
      for (const n of neighbors(cur.c, cur.r)) {
        const nk = K(n.c, n.r);
        if (!isPassable(n.c, n.r)) continue;
        if (n.c === unit.c && n.r === unit.r) continue;
        // 敌方单位占据的格不能进
        if (unitAt(units, n.c, n.r).some(u => u.side === enemy)) continue;
        // 师级大单位堆叠上限
        if ((unit.type === 'inf' || unit.type === 'arm' || unit.type === 'cav') && divCountAt(units, n.c, n.r) >= MAX_STACK_DIV) continue;
        const step = moveCost(cur.c, cur.r, n.c, n.r);
        if (!isFinite(step)) continue;
        let cost = cur.cost + step;
        const inZoc = enemyZoc.has(nk) && !unitAt(units, n.c, n.r).some(u => u.side === unit.side);
        // 进入敌方 ZOC 需 +1 且须停止
        if (inZoc) cost += 1;
        if (cost > maxMp + 1e-9) continue;
        if (!reach.has(nk) || cost < reach.get(nk).cost) {
          reach.set(nk, { cost, from: curK, riverCross: needsRiverCross(n.c, n.r) });
          pq.push({ c: n.c, r: n.r, cost });
        }
      }
    }
    return reach;
  }
  function rollRiverCrossing() { return Math.floor(Math.random() * 6) + 1 >= 4; } // d6>=4 成功

  // ==================== 战斗 ====================
  // 单个单位战斗力
  function unitStrength(u) {
    return u.steps * 10 * QUALITY_MULT[u.quality] * (u.morale / 100);
  }
  // 攻击目标：相邻敌军
  function attackTargets(unit, units) {
    const enemy = unit.side === 'pla' ? 'kmt' : 'pla';
    const out = [];
    for (const n of neighbors(unit.c, unit.r)) {
      for (const u of unitAt(units, n.c, n.r)) {
        if (u.side === enemy) out.push(u);
      }
    }
    return out;
  }
  // 可参与围攻某守军的所有攻击单位（相邻且未攻击）
  function attackersFor(target, units) {
    const enemy = target.side === 'pla' ? 'kmt' : 'pla';
    return activeUnits(units).filter(u => u.side === enemy && !u.attacked && hexDistance(u, target) === 1);
  }
  // 多路围攻：最强全效，其余 65%
  function attackPower(attackers) {
    const sorted = attackers.slice().sort((a, b) => unitStrength(b) - unitStrength(a));
    let sum = 0;
    sorted.forEach((u, i) => { sum += unitStrength(u) * (i === 0 ? 1 : 0.65); });
    return sum;
  }
  function defensePower(target) {
    return unitStrength(target) * (1 + defenseTerrain(target.c, target.r));
  }
  function crtColumn(odds) {
    if (odds >= 4) return '4:1';
    if (odds >= 3) return '3:1';
    if (odds >= 2) return '2:1';
    if (odds >= 1.5) return '1.5:1';
    if (odds >= 1) return '1:1';
    if (odds >= 0.5) return '1:2';
    if (odds >= 1 / 3) return '1:3';
    return '1:4';
  }
  // CRT：列 -> d6(1..6) -> 结果码。A2/A1=攻损2/1步, AX=攻方被歼, EX=双方各损1, D1/D2=守损1/2, DE=守方被歼
  const CRT = {
    '4:1':  ['D1', 'D1', 'D2', 'D2', 'DE', 'DE'],
    '3:1':  ['EX', 'D1', 'D1', 'D2', 'D2', 'DE'],
    '2:1':  ['A1', 'EX', 'D1', 'D1', 'D2', 'D2'],
    '1.5:1':['A1', 'EX', 'EX', 'D1', 'D1', 'D2'],
    '1:1':  ['A2', 'A1', 'EX', 'EX', 'D1', 'D1'],
    '1:2':  ['A2', 'A2', 'A1', 'EX', 'EX', 'D1'],
    '1:3':  ['AX', 'A2', 'A2', 'A1', 'EX', 'EX'],
    '1:4':  ['AX', 'AX', 'A2', 'A2', 'A1', 'EX'],
  };
  const RESULT_TEXT = {
    A2: '进攻受挫，攻击方损 2 步',
    A1: '进攻受阻，攻击方损 1 步',
    AX: '攻击方主力被歼！',
    EX: '血战，双方各损 1 步',
    D1: '守方损 1 步',
    D2: '守方损 2 步',
    DE: '守方被全歼！',
  };
  function rollD6() { return Math.floor(Math.random() * 6) + 1; }

  // 战斗预判（不修改单位）
  function combatPreview(attackers, target, support) {
    const atk = attackPower(attackers) * (support ? (1 + SUPPORT_BONUS) : 1);
    const def = defensePower(target);
    const odds = def > 0 ? atk / def : 99;
    return { atk: Math.round(atk), def: Math.round(def), odds: +odds.toFixed(2), column: crtColumn(odds) };
  }

  // 结算战斗，直接修改 units；返回 {code, die, column, notes, attackersLost, defenderDestroyed, defected}
  function resolveCombat(units, attackers, target, die, support) {
    const preview = combatPreview(attackers, target, support);
    const code = CRT[preview.column][Math.max(0, Math.min(5, die - 1))];
    const notes = [];
    let defected = false;
    // 攻击方损失按战力排序分摊（最强先损）
    const sortedAtk = attackers.slice().sort((a, b) => unitStrength(b) - unitStrength(a));
    function loseAtk(n) {
      for (const a of sortedAtk) {
        if (n <= 0) break;
        if (a.destroyed) continue;
        const d = Math.min(a.steps, n);
        a.steps -= d; n -= d;
        a.morale = Math.max(40, a.morale - 6);
        if (a.steps <= 0) { a.destroyed = true; notes.push(a.name + ' 被歼'); }
      }
    }
    if (code === 'A2' || code === 'A1' || code === 'AX') {
      const n = code === 'AX' ? 99 : (code === 'A2' ? 2 : 1);
      loseAtk(n);
      notes.push(RESULT_TEXT[code]);
    } else if (code === 'EX') {
      loseAtk(1);
      target.steps -= 1;
      target.morale = Math.max(40, target.morale - 6);
      if (target.steps <= 0) { target.destroyed = true; notes.push(target.name + ' 被歼'); }
      notes.push(RESULT_TEXT.EX);
    } else { // D1/D2/DE
      const n = code === 'DE' ? 99 : (code === 'D2' ? 2 : 1);
      target.steps = Math.max(0, target.steps - n);
      target.morale = Math.max(40, target.morale - 6);
      if (target.steps <= 0) { target.destroyed = true; notes.push(target.name + ' 被歼'); }
      notes.push(RESULT_TEXT[code]);
    }
    // 攻击方士气：成功 +2，失败 -2
    attackers.forEach(a => { if (!a.destroyed) a.morale = Math.min(92, Math.max(40, a.morale + (code[0] === 'D' ? 2 : -2))); });
    return { code, die, column: preview.column, notes, defected };
  }

  // ==================== 政治攻势（解放军专属） ====================
  function politicalAttack(target) {
    target.morale = Math.max(20, target.morale - 15);
    const defect = target.morale < 40 && (target.quality === 'green' || target.group === 'sanz' || target.morale < 25);
    if (defect) {
      target.defected = true;
      target.destroyed = true;
      return { defected: true, note: target.name + ' 阵前起义！' };
    }
    return { defected: false, note: target.name + ' 士气动摇（-' + 15 + '）' };
  }

  // ==================== 胜负判定 ====================
  // 某集团是否仍存活（含尚未入场？此处无入场，全部在场）
  function groupLeft(units, group) {
    return activeUnits(units).filter(u => u.group === group).length;
  }
  // 徐州格
  const XUZHOU = proj(117.20, 34.26);

  // 检查胜利。endOfDay=true 表示日终（双方都行动完）
  function checkWin(state) {
    // 解放军胜：三大集团全灭
    if (MAIN_GROUPS.every(g => groupLeft(state.units, g) === 0)) {
      return { over: true, winner: 'pla', detail: '国军第7兵团、第12兵团与杜聿明集团全部就歼，徐州解放，淮海战役胜利！' };
    }
    // 国军胜：坚守至最后回合（徐州未被攻克视为坚守）
    if (state.turn >= TOTAL_TURNS) {
      return { over: true, winner: 'kmt', detail: '国军坚守至战役结束（' + TOTAL_TURNS + ' 回合），解放军未能全歼三大主力集团。' };
    }
    return { over: false };
  }

  // ==================== AI ====================
  // 返回 AI 方（state.phase 方）应执行的动作数组；轮到玩家时返回 null
  // 难度：normal 保守（攻击阈值高、慎用支援），hard 激进（阈值低、积极支援）
  function aiNextAction(state) {
    if (state.status !== 'playing') return null;
    const side = state.phase;
    const hard = state.difficulty === 'hard';
    const enemy = side === 'pla' ? 'kmt' : 'pla';
    const notDone = activeUnits(state.units).filter(u => u.side === side && !u.moved && !u.attacked);
    if (!notDone.length) return [{ type: 'END_PHASE' }];

    const atkThr = side === 'pla' ? (hard ? 1.2 : 1.5) : (hard ? 1.1 : 1.3);

    // 1) 政治攻势（仅解放军，目标士气低落的国军）
    if (side === 'pla') {
      for (const u of notDone) {
        const ts = attackTargets(u, state.units).filter(t => t.morale < (hard ? 60 : 45));
        if (ts.length) {
          ts.sort((a, b) => a.morale - b.morale);
          return [{ type: 'SELECT', id: u.id }, { type: 'POLITICAL', targetId: ts[0].id }];
        }
      }
    }

    // 2) 攻击：找全局最优攻击（含是否用支援）
    let best = null;
    for (const u of notDone) {
      for (const t of attackTargets(u, state.units)) {
        const attackers = attackersFor(t, state.units).slice(0, 4);
        const pv = combatPreview(attackers, t, false);
        const pvSup = combatPreview(attackers, t, true);
        let useSupport = false, odds;
        if (pv.odds >= atkThr) { odds = pv.odds; }
        else if (pvSup.odds >= atkThr) { useSupport = true; odds = pvSup.odds; }
        else continue;
        if (!best || odds > best.odds) best = { u, t, useSupport, odds };
      }
    }
    if (best) {
      const seq = [
        { type: 'SELECT', id: best.u.id },
        { type: 'BEGIN_ATTACK', targetId: best.t.id },
      ];
      if (best.useSupport) seq.push({ type: 'SET_SUPPORT', on: true });
      seq.push({ type: 'ROLL_COMBAT' });
      return seq;
    }

    // 3) 移动：逐单位向目标靠拢
    for (const u of notDone) {
      const reach = computeReach(u, state.units);
      if (!reach || reach.size <= 1) continue;
      const goal = side === 'pla' ? nearestMainEnemy(state.units, u) : XUZHOU;
      let bestCell = null, bestScore = Infinity;
      for (const [k, cell] of reach) {
        if (k === K(u.c, u.r)) continue;
        const c = +k.split(',')[0], r = +k.split(',')[1];
        let score = hexDistance({ c, r }, goal);
        score -= defenseTerrain(c, r) * (side === 'kmt' ? 2 : 0.5); // 国军偏好据守
        if (cell.riverCross) score += hard ? 0.5 : 1.5;             // 渡河风险
        if (score < bestScore) { bestScore = score; bestCell = { c, r }; }
      }
      if (bestCell) return [{ type: 'SELECT', id: u.id }, { type: 'MOVE', c: bestCell.c, r: bestCell.r }];
    }

    return [{ type: 'END_PHASE' }];
  }

  // 距 u 最近的国军三大主力集团单位位置（解放军追击目标）
  function nearestMainEnemy(units, u) {
    let best = null, bd = Infinity;
    for (const e of activeUnits(units)) {
      if (e.side !== 'kmt') continue;
      if (e.group !== 'corps7' && e.group !== 'corps12' && e.group !== 'duyu') continue;
      const d = hexDistance(u, e);
      if (d < bd) { bd = d; best = e; }
    }
    return best ? { c: best.c, r: best.r } : XUZHOU;
  }

  // ==================== 状态机 ====================
  function dateOf(turn) {
    const d = new Date(1948, 10, 6); // 1948-11-06
    d.setDate(d.getDate() + (turn - 1) * 2);
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function newGame(opts) {
    opts = opts || {};
    const units = makeUnits();
    const playerSide = opts.playerSide || 'pla';
    const aiSide = opts.aiSide || null;   // null = 热座双人无 AI
    return {
      turn: 1,
      phase: 'pla',              // 每回合解放军先行动
      playerSide,
      aiSide,                    // AI 阵营（对面），null=热座
      difficulty: opts.difficulty || 'normal',
      units,
      log: [{ id: 1, text: '1948 年 11 月 6 日，淮海战役爆发。解放军先手。' }],
      logSeq: 2,
      selected: null,
      reach: null,               // Map key -> {cost, riverCross, from}
      pending: null,             // 战斗预判 {attackers:[id], targetId, support, preview}
      supportUsed: { pla: 0, kmt: 0 },
      status: 'playing',         // playing | pla_win | kmt_win
      statusDetail: '',
    };
  }

  function pushLog(state, text) {
    state.log.push({ id: state.logSeq++, text });
    if (state.log.length > 400) state.log.shift();
  }

  function beginPhase(state) {
    state.selected = null;
    state.reach = null;
    state.pending = null;
    for (const u of state.units) {
      if (!u.destroyed) { u.moved = false; u.attacked = false; }
    }
  }

  // reducer：纯函数式动作分发（就地修改 + 返回新引用）
  const ACTIONS = {
    SELECT(state, a) {
      const u = state.units.find(x => x.id === a.id);
      if (!u || u.destroyed) return;
      if (u.side !== state.phase) { state.selected = u; state.reach = null; state.pending = null; return; }
      state.selected = u;
      if (!u.moved) state.reach = computeReach(u, state.units);
      else state.reach = null;
      state.pending = null;
    },
    MOVE(state, a) {
      const c = a.c, r = a.r;
      const u = state.selected;
      if (!u || u.moved || u.side !== state.phase) return;
      const nk = K(c, r);
      if (!state.reach || !state.reach.has(nk)) return;
      const cell = state.reach.get(nk);
      if (cell.riverCross && !rollRiverCrossing()) {
        pushLog(state, u.short + ' 渡河失败，滞留原地。');
        u.moved = true;
        state.selected = null; state.reach = null;
        return;
      }
      u.c = c; u.r = r;
      u.moved = true;
      const enteredZoc = inEnemyZoc(state.units, u.side, c, r);
      pushLog(state, u.short + ' 移动至 (' + c + ',' + r + ')' + (enteredZoc ? '，进入敌方控制区' : ''));
      state.selected = u; state.reach = null;
    },
    BEGIN_ATTACK(state, a) {
      const u = state.selected;
      if (!u || u.side !== state.phase) return;
      const target = state.units.find(x => x.id === a.targetId);
      if (!target || target.destroyed || target.side === u.side) return;
      if (hexDistance(u, target) !== 1) return;
      const attackers = attackersFor(target, state.units).slice(0, 4);
      if (!attackers.some(x => x.id === u.id)) return;
      state.pending = { attackers: attackers.map(x => x.id), targetId: a.targetId, support: false, preview: combatPreview(attackers, target, false) };
    },
    SET_SUPPORT(state, a) {
      if (!state.pending) return;
      const target = state.units.find(x => x.id === state.pending.targetId);
      const side = state.phase;
      const remaining = SUPPORT_CHARGES[side] - (state.supportUsed[side] || 0);
      if (a.on && remaining <= 0) return;
      const attackers = state.pending.attackers.map(id => state.units.find(x => x.id === id)).filter(Boolean);
      state.pending.support = a.on;
      state.pending.preview = combatPreview(attackers, target, a.on);
    },
    ROLL_COMBAT(state, a) {
      if (!state.pending) return;
      const target = state.units.find(x => x.id === state.pending.targetId);
      const attackers = state.pending.attackers.map(id => state.units.find(x => x.id === id)).filter(Boolean);
      const support = state.pending.support;
      const side = state.phase;
      const d = a.die != null ? a.die : rollD6();
      const res = resolveCombat(state.units, attackers, target, d, support);
      if (support) state.supportUsed[side] = (state.supportUsed[side] || 0) + 1;
      attackers.forEach(x => { x.attacked = true; });
      pushLog(state, '【' + SIDE_LABEL[side] + '进攻】' + attackers.map(x => x.short).join('+') + ' → ' + target.short +
        '（' + res.column + ' 掷 ' + d + '）：' + res.notes.join('，'));
      state.pending = null;
      state.selected = null;
      const win = checkWin(state);
      if (win.over) { state.status = win.winner === 'pla' ? 'pla_win' : 'kmt_win'; state.statusDetail = win.detail; }
    },
    POLITICAL(state, a) {
      const u = state.selected;
      if (!u || u.side !== 'pla' || state.phase !== 'pla') return;
      const target = state.units.find(x => x.id === a.targetId);
      if (!target || target.destroyed || target.side !== 'kmt') return;
      if (hexDistance(u, target) !== 1) return;
      const res = politicalAttack(target);
      pushLog(state, '【政治攻势】' + u.short + ' 对 ' + target.short + '：' + res.note);
      u.attacked = true;
      state.selected = null;
      const win = checkWin(state);
      if (win.over) { state.status = win.winner === 'pla' ? 'pla_win' : 'kmt_win'; state.statusDetail = win.detail; }
    },
    END_PHASE(state) {
      if (state.phase === 'pla') {
        state.phase = 'kmt';
        beginPhase(state);
        pushLog(state, '—— 国军行动（第 ' + state.turn + ' 回合）——');
      } else {
        const win = checkWin(state);
        if (win.over) { state.status = win.winner === 'pla' ? 'pla_win' : 'kmt_win'; state.statusDetail = win.detail; return; }
        state.turn += 1;
        state.phase = 'pla';
        beginPhase(state);
        pushLog(state, '—— 第 ' + state.turn + ' 回合 · ' + dateOf(state.turn) + ' · 解放军行动——');
      }
    },
  };

  function reducer(state, action) {
    const fn = ACTIONS[action.type];
    if (fn) fn(state, action);
    return state;
  }

  return {
    // 常量
    HEX, COLS, ROWS, LON0, LAT0, LON_PER, LAT_PER, TOTAL_TURNS, SQRT3,
    QUALITY_MULT, QUALITY_MORALE, SUPPORT_CHARGES, SUPPORT_BONUS, ZOC_STEPS, MAX_STACK_DIV,
    SIDE_LABEL, GROUP_OF, MAIN_GROUPS, QUALITY_EDGE, SIDE_FILL,
    // 几何
    inMap, proj, offsetToCube, cubeToOffset, hexCenter, hexCorners, cubeRound, hexLine, neighbors, hexDistance,
    // 地图数据
    RIVERS, RAILS, ROADS, cities, XUZHOU,
    // 地图查询
    terrainAt, isWater, isRiver, isRail, isRoad, isBridge, isFort, cityAt,
    // 单位
    UNIT_DEFS, makeUnits, unitAt, activeUnits, unitsOf, divCountAt,
    // 规则
    moveCost, isPassable, needsRiverCross, defenseTerrain,
    zocExerted, zocOf, inEnemyZoc, computeReach, rollRiverCrossing,
    unitStrength, attackTargets, attackersFor, attackPower, defensePower, crtColumn, CRT, RESULT_TEXT,
    combatPreview, resolveCombat, politicalAttack, rollD6,
    groupLeft, checkWin, dateOf,
    // 状态机
    newGame, reducer, ACTIONS, beginPhase,
    // AI
    aiNextAction,
  };
});
