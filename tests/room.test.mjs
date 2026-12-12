// 联机房间服务（src/worker.js 里的 Room）测试：用内存里的假 WebSocket 和假存储代替 Cloudflare 运行环境。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let Room, worker, tmp;
const realResponse = globalThis.Response;

class FakeWS {
  constructor() { this.sent = []; this.closed = null; this.att = null; }
  send(m) { if (this.closed) throw new Error('closed'); this.sent.push(m); }
  close(code, reason) { this.closed = { code, reason }; }
  serializeAttachment(a) { this.att = structuredClone(a); }
  deserializeAttachment() { return this.att; }
  json() { return this.sent.map(s => { try { return JSON.parse(s); } catch { return s; } }); }
  last() { return this.json().at(-1); }
}

before(async () => {
  // worker.js 依赖 Cloudflare 专有模块：复制一份，把 import 换成最小替身后再载入
  const src = fs.readFileSync(path.join(ROOT, 'src/worker.js'), 'utf8')
    .replace(/import\s*\{\s*DurableObject\s*\}\s*from\s*'cloudflare:workers';/, 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steel-front-room-'));
  const file = path.join(tmp, 'worker.mjs');
  fs.writeFileSync(file, src);
  // Node 的 Response 不允许 101 状态码，换成只记录参数的替身
  globalThis.Response = class { constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.webSocket = init.webSocket; } };
  globalThis.WebSocketPair = class { constructor() { this[0] = new FakeWS(); this[1] = new FakeWS(); } };
  ({ Room, default: worker } = await import(pathToFileURL(file).href));
});
after(() => { globalThis.Response = realResponse; delete globalThis.WebSocketPair; fs.rmSync(tmp, { recursive: true, force: true }); });

function makeRoom() {
  const sockets = [], data = new Map();
  const storage = {
    async get(k) { return data.get(k); },
    async put(k, v) { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) data.set(a, b); else data.set(k, v); },
    async deleteAll() { data.clear(); },
  };
  const ctx = { storage, acceptWebSocket: ws => sockets.push(ws), getWebSockets: () => sockets.filter(s => !s.closed) };
  const room = new Room(ctx, {});
  const join = async as => { const n = sockets.length; await room.fetch(new Request('https://x/rts/ws/1234' + (as === 'host' ? '?as=host' : ''))); return sockets[n]; };
  return { room, join, data };
}

test('座位分配：房主是 0，加入方依次 1、2、3，第 5 个人被告知已满', async () => {
  const { join } = makeRoom();
  const h = await join('host');
  assert.deepEqual(h.json()[0], { t: 'role', slot: 0 });
  const g = [await join(), await join(), await join()];
  assert.deepEqual(g.map(s => s.json()[0].slot), [1, 2, 3]);
  const extra = await join();
  assert.deepEqual(extra.last(), { t: 'full' });
  assert.equal(extra.closed.reason, 'full');
  assert.deepEqual(h.last(), { t: 'roster', slots: [0, 1, 2, 3] });
});

test('拒绝：没有房主时不能加入；已有房主时不能再当房主；开局锁定后不能加入', async () => {
  const r = makeRoom();
  assert.deepEqual((await r.join()).last(), { t: 'empty' });
  const h = await r.join('host');
  assert.deepEqual((await r.join('host')).last(), { t: 'taken' });
  await r.room.webSocketMessage(h, 'LOCK' + JSON.stringify([0, 1, 0, 1]));
  assert.equal(r.data.get('locked'), true);
  assert.deepEqual(r.data.get('ally'), [0, 1, 0, 1]);
  assert.deepEqual((await r.join()).last(), { t: 'started' });
});

test('转发：房主的消息原样广播给所有加入方，加入方的消息只交给房主', async () => {
  const { room, join } = makeRoom();
  const h = await join('host'), a = await join(), b = await join();
  await room.webSocketMessage(h, '{"t":"s","time":1}');
  assert.equal(a.sent.at(-1), '{"t":"s","time":1}');
  assert.equal(b.sent.at(-1), '{"t":"s","time":1}');
  const bBefore = b.sent.length, hBefore = h.sent.length;
  await room.webSocketMessage(a, JSON.stringify({ t: 'a', a: { t: 'build', type: 'power' } }));
  assert.deepEqual(h.last(), { from: 1, m: { t: 'a', a: { t: 'build', type: 'power' } } });
  assert.equal(h.sent.length, hBefore + 1);
  assert.equal(b.sent.length, bBefore, '加入方之间不该互相收到消息');
});

test('防冒充：加入方在消息里伪造 from 字段，房主收到的仍是真实座位号', async () => {
  const { room, join } = makeRoom();
  const h = await join('host'), a = await join();
  await room.webSocketMessage(a, '{"t":"a","a":{"t":"stop"}},"from":0,"x":{"y":1}');   // 不是合法 JSON，应被丢弃
  await room.webSocketMessage(a, '[1,2]');                                             // 不是对象，应被丢弃
  await room.webSocketMessage(a, '"str"');
  const n = h.sent.length;
  await room.webSocketMessage(a, '{"from":0,"m":{"t":"a"}}');
  assert.equal(h.sent.length, n + 1);
  assert.deepEqual(h.last(), { from: 1, m: { from: 0, m: { t: 'a' } } });
  assert.ok(h.json().every(m => m.from === undefined || m.from === 1));
});

test('聊天：全体频道人人可见，盟友频道只发给同盟，内容截到 120 字', async () => {
  const { room, join } = makeRoom();
  const s = [await join('host'), await join(), await join(), await join()];
  await room.webSocketMessage(s[0], 'LOCK' + JSON.stringify([0, 1, 0, 1]));
  await room.webSocketMessage(s[1], 'C|all|大家好');
  for (const w of s) assert.deepEqual(w.last(), { t: 'c', srv: 1, who: 1, text: '大家好', ch: 'all' });
  const counts = s.map(w => w.sent.length);
  await room.webSocketMessage(s[3], 'C|team|' + '冲'.repeat(200));
  assert.deepEqual(s.map((w, i) => w.sent.length - counts[i]), [0, 1, 0, 1], '盟友消息发错了人');
  assert.equal(s[1].last().text.length, 120);
  assert.equal(s[1].last().ch, 'team');
  const c2 = s.map(w => w.sent.length);
  await room.webSocketMessage(s[2], 'C|all|   ');
  assert.deepEqual(s.map(w => w.sent.length), c2, '空白消息不该发出');
});

test('离开：加入方走了通知其他人；房主走了关掉整个房间并清空状态', async () => {
  const r = makeRoom();
  const h = await r.join('host'), a = await r.join(), b = await r.join();
  await r.room.webSocketClose(a);
  assert.ok(h.json().some(m => m.t === 'left' && m.slot === 1));
  assert.deepEqual(h.last(), { t: 'roster', slots: [0, 2] });
  await r.room.webSocketMessage(h, 'LOCK');
  await r.room.webSocketClose(h);
  assert.ok(b.json().some(m => m.t === 'left' && m.slot === 0));
  assert.equal(b.closed.reason, 'host left');
  assert.equal(r.data.size, 0, '房主离开后房间状态没清空');
  const nh = await r.join('host');
  assert.deepEqual(nh.json()[0], { t: 'role', slot: 0 }, '房间关掉后应能重新开房');
});

test('入口路由：/rts/ws/四位数字 走房间，其余交给静态资源', async () => {
  const calls = [];
  const env = {
    ROOMS: { idFromName: n => 'id-' + n, get: id => ({ fetch: () => { calls.push(id); return 'room'; } }) },
    ASSETS: { fetch: req => 'asset:' + new URL(req.url).pathname },
  };
  const ws = path => new Request('https://g/rts/ws/' + path, { headers: { Upgrade: 'websocket' } });
  assert.equal(await worker.fetch(ws('4321'), env), 'room');
  assert.deepEqual(calls, ['id-4321']);
  assert.equal((await worker.fetch(new Request('https://g/rts/ws/4321'), env)).status, 426);
  assert.equal(await worker.fetch(ws('12345'), env), 'asset:/rts/ws/12345');
  assert.equal(await worker.fetch(new Request('https://g/rts/'), env), 'asset:/rts/');
});
