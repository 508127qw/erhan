const G = require('./game.js');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; }
  else { fail++; console.error('  ✗ ' + msg); }
}
function eq(a, b, msg) { ok(a === b, msg + ' (期望 ' + b + ', 实际 ' + a + ')'); }
function section(t) { console.log('== ' + t + ' =='); }

section('1. 地图几何');
eq(G.COLS, 96, 'COLS');
eq(G.ROWS, 64, 'ROWS');
const xz = G.proj(117.20, 34.26);
eq(G.cityAt(xz.c, xz.r), '徐州', '徐州定位');
ok(G.isFort(xz.c, xz.r), '徐州是工事');
const nc = G.proj(118.35, 34.37);
eq(G.cityAt(nc.c, nc.r), '新安镇', '新安镇定位');
const hz = G.proj(119.16, 34.60);
eq(G.cityAt(hz.c, hz.r), '海州', '海州定位');
const nz = G.proj(117.85, 34.32);
eq(G.cityAt(nz.c, nz.r), '碾庄', '碾庄定位');
const sdj = G.proj(116.78, 33.44);
eq(G.cityAt(sdj.c, sdj.r), '双堆集', '双堆集定位');
const cgz = G.proj(116.40, 33.95);
eq(G.cityAt(cgz.c, cgz.r), '陈官庄', '陈官庄定位');
// 河流通行
const riverCell = G.proj(118.08, 34.22);
ok(G.isRiver(riverCell.c, riverCell.r), '运河格是河道');
ok(G.isBridge(riverCell.c, riverCell.r), '窑湾渡口是桥');
// 找一个非桥的河道格
let riverNoBridge = null;
for (let r = 0; r < G.ROWS && !riverNoBridge; r++)
  for (let c = 0; c < G.COLS && !riverNoBridge; c++)
    if (G.isRiver(c, r) && !G.isBridge(c, r)) riverNoBridge = { c, r };
ok(riverNoBridge != null, '存在非桥河道格');

section('2. 单位编制');
const units = G.makeUnits();
console.log('  单位总数：', units.length);
eq(units.length, 144, '144 个单位');
const kmt = units.filter(u => u.side === 'kmt');
const pla = units.filter(u => u.side === 'pla');
console.log('  国军', kmt.length, '解放军', pla.length);
ok(kmt.length > 60, '国军 60+');
ok(pla.length > 50, '解放军 50+');
// 三大集团
const corps7 = units.filter(u => u.group === 'corps7');
const corps12 = units.filter(u => u.group === 'corps12');
const duyu = units.filter(u => u.group === 'duyu');
console.log('  corps7', corps7.length, 'corps12', corps12.length, 'duyu', duyu.length);
ok(corps7.length > 0, '第7兵团有单位');
ok(corps12.length > 0, '第12兵团有单位');
ok(duyu.length > 0, '杜聿明集团有单位');

section('3. 堆叠上限');
const stackMap = new Map();
for (const u of units) {
  const k = u.c + ',' + u.r;
  stackMap.set(k, (stackMap.get(k) || 0) + 1);
}
let maxDivStack = 0;
for (const [k, n] of stackMap) {
  const divs = units.filter(u => (u.c + ',' + u.r) === k && ['inf','arm','cav'].includes(u.type)).length;
  maxDivStack = Math.max(maxDivStack, divs);
}
ok(maxDivStack <= 3, '每格师级大单位 ≤ 3（实际最大 ' + maxDivStack + '）');

section('4. 移动消耗');
ok(G.moveCost(0, 0, 1, 0) >= 1, '平原移动 ≥1');
ok(G.moveCost(0, 0, 0, 0) === Infinity || G.isWater(0, 0) === false, '非水域可走');
// 铁路加速
const xz2 = G.proj(117.20, 34.26);
ok(G.isRail(xz2.c, xz2.r), '徐州在铁路上');
// 渡河标记
ok(G.needsRiverCross(riverNoBridge.c, riverNoBridge.r), '无桥渡河需掷骰');
ok(!G.needsRiverCross(riverCell.c, riverCell.r), '有桥格无需掷骰');

section('5. 机动可达');
const u1 = pla.find(u => u.corpsShort === '1纵' && u.c !== undefined);
const reach = G.computeReach(u1, units);
ok(reach.size > 1, '1纵 可达格 > 1（实际 ' + reach.size + '）');
ok(reach.has(u1.c + ',' + u1.r), '起点在可达集');

section('6. 战斗预判');
const p4 = pla.find(u => u.corpsShort === '4纵' && u.c !== undefined);
const k100 = kmt.find(u => u.corpsShort === '100');
// 初始部署双方未必相邻（历史上 11/5 华野尚未接敌）；人为把一 KMT 师级单位放到 PLA 单位旁以测战斗
let atkU = null, defU = null;
atkU = pla.find(u => ['inf','arm','cav'].includes(u.type) && u.steps >= 2 && !u.destroyed);
if (atkU) {
  defU = kmt.find(u => ['inf','arm','cav'].includes(u.type) && u.steps >= 2 && !u.destroyed);
  if (defU) {
    let placed = false;
    for (const n of G.neighbors(atkU.c, atkU.r)) {
      if (G.isPassable(n.c, n.r)) { defU.c = n.c; defU.r = n.r; placed = true; break; }
    }
    if (!placed) defU = null;
  }
}
ok(atkU && defU, '可构造相邻 PLA-KMT 对');
if (atkU && defU) {
  const prev = G.combatPreview([atkU], defU, false);
  console.log('  预判：', atkU.short, '攻', defU.short, '赔率', prev.odds, '列', prev.column);
  ok(prev.odds > 0, '赔率 > 0');
  ok(G.CRT[prev.column] && G.CRT[prev.column].length === 6, 'CRT 列有效');
}

section('7. 战斗结算');
if (atkU && defU) {
  const before = defU.steps;
  const res = G.resolveCombat(units, [atkU], defU, 6, false);
  console.log('  掷6 →', res.code, res.notes.join('；'));
  ok(['A2','A1','AX','EX','D1','D2','DE'].includes(res.code), '结果码合法');
  ok(res.column && res.die === 6, '返回列与骰值');
}

section('8. 政治攻势');
const g59 = kmt.find(u => u.corpsShort === '59' && !u.destroyed);
if (g59) {
  g59.morale = 35;
  const r = G.politicalAttack(g59);
  ok(r.defected === true, '59军 士气35 起义');
  ok(g59.defected === true && g59.destroyed === true, '起义单位被移除');
}

section('9. 状态机');
const s = G.newGame();
eq(s.phase, 'pla', '初始解放军先手');
eq(s.turn, 1, '第 1 回合');
eq(s.units.length, 144, 'newGame 144 单位');
// 选择解放军单位
const sel = s.units.find(u => u.side === 'pla' && !u.destroyed && ['inf','arm','cav'].includes(u.type));
G.reducer(s, { type: 'SELECT', id: sel.id });
eq(s.selected.id, sel.id, 'SELECT 生效');
ok(s.reach && s.reach.size > 0, 'SELECT 后有 reach');
// 结束阶段 → 国军
G.reducer(s, { type: 'END_PHASE' });
eq(s.phase, 'kmt', 'END_PHASE 后国军');
G.reducer(s, { type: 'END_PHASE' });
eq(s.turn, 2, '国军结束后回合推进');
eq(s.phase, 'pla', '回到解放军');

section('10. 胜负判定');
const s2 = G.newGame();
// 全灭三大集团
for (const u of s2.units) {
  if (G.MAIN_GROUPS.includes(u.group)) { u.destroyed = true; }
}
const win = G.checkWin(s2);
ok(win.over === true && win.winner === 'pla', '三大集团全灭 → 解放军胜');

const s3 = G.newGame();
s3.turn = G.TOTAL_TURNS;
const win3 = G.checkWin(s3);
ok(win3.over === true && win3.winner === 'kmt', '坚守到最后 → 国军胜');

section('11. 日期');
eq(G.dateOf(1), '1948年11月6日', '第1回合日期');
eq(G.dateOf(33), '1949年1月9日', '第33回合日期');

console.log('\n======== 结果：' + pass + ' passed, ' + fail + ' failed ========');
process.exit(fail > 0 ? 1 : 0);
