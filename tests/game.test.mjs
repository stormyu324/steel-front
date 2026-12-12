// 游戏逻辑测试：电脑对电脑自动对战、各玩法和战役能跑、存档读档、联机快照同步、绘制代码不报错。
// 运行：npm test（或 node --test tests/）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadGame } from './harness.mjs';

const count = (g, what, team) => g.run(`G.${what}.filter(e => !e.dead && e.team === ${team}).length`);
const noDiag = g => assert.deepEqual(g.diag(), [], '游戏内诊断面板记录到了报错');

test('页面脚本能载入，菜单列出全部战役关卡', () => {
  const g = loadGame();
  const n = g.run('MISSIONS.length');
  assert.ok(n >= 1);
  assert.equal(g.els('missions').children.length, n);
  assert.equal(g.run('G'), null);
  noDiag(g);
});

test('菜单：点「困难」遭遇战按钮能直接开局', () => {
  const g = loadGame({ seed: 2 });
  const btn = g.run(`document.querySelectorAll('#overlay [data-d]').find(b => b.dataset.d === '2')`);
  assert.ok(btn && btn.onclick, '找不到困难按钮');
  btn.onclick();
  assert.equal(g.run('G.cfg.level'), 2);
  assert.equal(g.run('G.cfg.mode'), 'dom');
  assert.ok(g.run(`G.blds.some(b => b.team === 0 && b.type === 'cy')`), '玩家没有建造厂');
  g.simulate(30);
  noDiag(g);
});

test('电脑对电脑：一局歼灭战能打出胜负，过程中双方都有发展', () => {
  const g = loadGame({ seed: 7 });
  g.run(`newGame({ level: 2, size: 56, sea: false, mission: null, fac: ['n', 'r', 'e', 'n'], mode: 'dom', money: 5000, act: [0, 1], bots: [0, 1] })`);
  g.simulate(120);
  for (const t of [0, 1]) {
    assert.ok(count(g, 'blds', t) >= 4, `${t} 号阵营 2 分钟后建筑太少`);
    assert.ok(g.run(`G.teams[${t}].has.ref`), `${t} 号阵营 2 分钟内没造出精炼厂`);
  }
  g.simulate(25 * 60);
  assert.equal(g.run('G.over'), true, '25 分钟内没分出胜负');
  const w = g.run('G.winner');
  assert.ok(w === 0 || w === 1);
  assert.equal(count(g, 'blds', 1 - w), 0, '输的一方还有建筑');
  noDiag(g);
});

for (const mode of ['dom', 'koth', 'surv', 'ctf', 'eco']) {
  test(`玩法「${mode}」：模拟 4 分钟不报错`, () => {
    const g = loadGame({ seed: 11 });
    g.run(`newGame({ level: 1, size: 56, sea: false, mission: null, fac: ['r', 'e', 'n', 'n'], mode: '${mode}', money: 10000, act: [0, 1], bots: [0, 1] })`);
    g.simulate(240);
    assert.ok(g.run('G.time') > 0);
    if (mode === 'koth') assert.equal(g.run('G.points.length'), 3);
    if (mode === 'surv') assert.ok(g.run('G.surv.wave') >= 1, '生存模式 4 分钟内没来第一波');
    if (mode === 'ctf') assert.ok(g.run('G.flags.length') >= 2);
    noDiag(g);
  });
}

test('四人混战 + 海岛大地图：模拟 5 分钟不报错，有电脑造出海军或空军', () => {
  const g = loadGame({ seed: 3 });
  g.run(`newGame({ level: 2, size: 96, sea: true, mission: null, fac: ['n', 'r', 'e', 'r'], mode: 'dom', money: 20000, act: [0, 1, 2, 3], bots: [0, 1, 2, 3] })`);
  g.simulate(300);
  assert.ok(g.run(`G.blds.some(b => !b.dead && b.team < 4 && (b.type === 'yard' || b.type === 'air'))`), '5 分钟内没有电脑造船坞或机场');
  noDiag(g);
});

test('每一关战役都能开局并模拟 3 分钟不报错', () => {
  const n = loadGame().run('MISSIONS.length');
  for (let i = 0; i < n; i++) {
    const g = loadGame({ seed: 100 + i });
    g.run(`newGame(Object.assign({ mission: ${i}, fac: ['n', 'r', 'e', 'n'] }, MISSIONS[${i}].cfg))`);
    g.simulate(180);
    assert.deepEqual(g.diag(), [], `第 ${i + 1} 关报错`);
  }
});

test('存档后读档：单位、建筑、资金都还原', () => {
  const g = loadGame({ seed: 5 });
  g.run(`newGame({ level: 1, size: 56, sea: false, mission: null, fac: ['n', 'r', 'e', 'n'], mode: 'dom', money: 5000, act: [0, 1], bots: [0, 1] })`);
  g.simulate(150);
  const before = g.run(`JSON.stringify({ u: G.units.filter(u => !u.dead).length, b: G.blds.filter(b => !b.dead).length, m: G.teams.map(t => Math.round(t.money)), t: G.time })`);
  g.run('saveGame(true)');
  assert.ok(g.store.get('steelfront_save'), '没写入存档');
  const h = loadGame({ seed: 99 });
  h.store.set('steelfront_save', g.store.get('steelfront_save'));
  assert.equal(h.run('loadGame()'), true);
  const after = h.run(`JSON.stringify({ u: G.units.filter(u => !u.dead).length, b: G.blds.filter(b => !b.dead).length, m: G.teams.map(t => Math.round(t.money)), t: G.time })`);
  assert.equal(after, before);
  h.simulate(60);
  noDiag(h);
});

test('联机：房主开局后加入方能收到初始状态和快照，加入方的指令在房主那边生效', () => {
  const host = loadGame({ seed: 21 }), guest = loadGame({ seed: 22 });
  // 两边各自的 WebSocket 换成数组，模拟服务端 Room 的转发规则：房主广播给加入方，加入方的消息包一层 {from, m} 给房主
  host.run(`globalThis.__out = []; NET.ws = { readyState: 1, send: s => __out.push(s) }; NET.role = 'host'; NET.slot = 0; NET.slots = [0, 1]; menu.size = 56; menu.bots = 0; menu.mode = 'ffa'`);
  guest.run(`globalThis.__out = []; NET.ws = { readyState: 1, send: s => __out.push(s) }; NET.role = 'guest'; NET.slot = 1; NET.slots = [0, 1]`);
  const relay = () => {
    for (const s of host.run('__out.splice(0)')) if (!s.startsWith('LOCK')) guest.run(`netMsg(${s}, 'guest')`);
    for (const s of guest.run('__out.splice(0)')) host.run(`netMsg({ from: 1, m: ${s} }, 'host')`);
  };
  host.run('hostStart()');
  assert.ok(host.run('G && G.cfg.pvp'), '房主没开局');
  relay();
  assert.ok(guest.run('G && G.cfg.pvp'), '加入方没收到初始状态');
  assert.equal(guest.run('ME'), 1);
  host.simulate(5); relay();
  const ids = s => s.run(`JSON.stringify(G.units.filter(u => !u.dead).map(u => u.id).sort((a, b) => a - b))`);
  assert.equal(ids(guest), ids(host), '快照后两边单位不一致');
  // 加入方下令建发电厂，经房主执行
  guest.run(`act({ t: 'build', type: 'power' })`); relay();
  assert.equal(host.run('G.teams[1].prod.bld.type'), 'power', '加入方的建造指令没在房主那边生效');
  host.simulate(20); relay();
  assert.equal(guest.run('G.teams[1].prod.bld.ready'), true, '加入方没看到发电厂造好');
  guest.run('guestFrame(1 / 30)');
  noDiag(host); noDiag(guest);
});

test('绘制：画面、侧边栏、小地图在对局各阶段都不报错', () => {
  const g = loadGame({ seed: 8 });
  g.run(`newGame({ level: 2, size: 72, sea: true, mission: null, fac: ['e', 'n', 'r', 'n'], mode: 'dom', money: 10000, act: [0, 1], bots: [0, 1] })`);
  const draw = () => g.run('resize(); render(); updSidebar(); renderMini();');
  draw();
  for (let i = 0; i < 6; i++) { g.simulate(60); draw(); g.run(`G.sel = G.units.filter(u => !u.dead && u.team === 0).slice(0, 8)`); draw(); }
  noDiag(g);
});
