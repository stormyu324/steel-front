// 无浏览器测试环境：把 public/rts/index.html 里的游戏脚本放进 Node 的 vm 沙箱运行。
// 画布、DOM、音频、网络都换成什么也不做的替身，只验证游戏逻辑本身（模拟、AI、存档、绘制代码不报错）。
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HTML_PATH = path.join(ROOT, 'public/rts/index.html');

export function gameScript() {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const blocks = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  if (!blocks.length) throw new Error('index.html 里没有找到 <script>');
  return blocks[blocks.length - 1];
}

// 万能替身：任意读属性、任意调用都返回自己，转成数字是 0。用于画布上下文等只需"不报错"的对象
function stub() {
  const fn = function () {};
  const p = new Proxy(fn, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === 'then') return undefined;
      if (k in t && k !== 'name' && k !== 'length') return t[k];
      return p;
    },
    set(t, k, v) { t[k] = v; return true; },
    apply() { return p; },
    construct() { return p; },
  });
  return p;
}

function fakeCtx2d(canvas) {
  const img = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0)) * 4).fill(255) });
  const base = {
    canvas,
    getImageData: (x, y, w, h) => img(w, h),
    createImageData: (w, h) => (typeof w === 'object' ? img(w.width, w.height) : img(w, h)),
    putImageData() {},
    measureText: s => ({ width: String(s).length * 7 }),
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    isPointInPath: () => false,
  };
  const s = stub();
  return new Proxy(base, { get: (t, k) => (k in t ? t[k] : s), set: (t, k, v) => { t[k] = v; return true; } });
}

function fakeElement(tag = 'div', id = '') {
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(), id, style: {}, dataset: {}, children: [], value: '', textContent: '', innerHTML: '',
    width: 300, height: 150, offsetWidth: tag === 'canvas' ? 300 : 208, offsetHeight: 0, clientWidth: 300, clientHeight: 150, disabled: false, title: '',
    classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); },
      toggle(c, on) { const v = on === undefined ? !this._s.has(c) : !!on; v ? this._s.add(c) : this._s.delete(c); return v; }, contains(c) { return this._s.has(c); } },
    addEventListener(t, f) { (listeners[t] ||= []).push(f); }, removeEventListener() {}, dispatch(t, e) { (listeners[t] || []).forEach(f => f(e)); },
    appendChild(c) { this.children.push(c); return c; }, prepend(c) { this.children.unshift(c); }, remove() {}, append(...c) { this.children.push(...c); },
    setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k] ?? null; }, focus() {}, blur() {}, click() { if (this.onclick) this.onclick({}); },
    querySelector: () => fakeElement(), querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 150, width: 300, height: 150 }),
    getContext() { return this._ctx ||= fakeCtx2d(this); }, toDataURL: () => 'data:,', scrollIntoView() {}, insertAdjacentHTML() {}, closest: () => null, contains: () => false, matches: () => false, scrollTo() {}, setPointerCapture() {}, releasePointerCapture() {},
  };
  return el;
}

// 可复现的随机数：同一个种子每次模拟结果一样，出问题时能重现
export function mulberry32(a) {
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

// 载入游戏，返回 { run(code), get(name), ... }。run 在游戏脚本的全局作用域里执行代码，可以直接读写 G、tick、newGame 等
// 只支持游戏里用到的两种写法："#容器 标签" 和 "#容器 [data-属性]"。从 index.html 里找出对应元素，做成替身
function makeQueryAll(html) {
  const cache = new Map();
  return sel => {
    if (cache.has(sel)) return cache.get(sel);
    const m = /^#([\w-]+)\s+(?:(\w+)|\[([\w-]+)\])$/.exec(sel.trim());
    let out = [];
    if (m) {
      const start = html.indexOf(`id="${m[1]}"`);
      const body = start < 0 ? '' : html.slice(start, html.indexOf('</div>', start) + (m[1] === 'overlay' ? html.length : 0));
      const re = m[2] ? new RegExp(`<${m[2]}\\b([^>]*)>`, 'g') : new RegExp(`<(\\w+)\\b([^>]*\\b${m[3]}="[^"]*"[^>]*)>`, 'g');
      for (const t of body.matchAll(re)) {
        const attrs = m[2] ? t[1] : t[2], el = fakeElement(m[2] || t[1]);
        for (const [, k, v] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
          el[k] = v;
          if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
        }
        out.push(el);
      }
    }
    cache.set(sel, out);
    return out;
  };
}

export function loadGame({ seed = 1 } = {}) {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const els = new Map();
  const byId = id => { if (!els.has(id)) els.set(id, fakeElement(id === 'game' || id === 'mini' ? 'canvas' : 'div', id)); return els.get(id); };
  const store = new Map();
  const errors = [];
  const sandbox = {
    console,
    document: {
      getElementById: byId, createElement: t => fakeElement(t), querySelector: () => fakeElement(), querySelectorAll: makeQueryAll(html),
      addEventListener() {}, removeEventListener() {}, hidden: false, hasFocus: () => false, body: fakeElement('body'), documentElement: fakeElement('html'),
      title: '浮岩战线 · 即时战略', fullscreenElement: null,
    },
    navigator: { userAgent: 'node-test', maxTouchPoints: 0, vibrate() {} },
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    location: { search: '', pathname: '/rts/', host: 'localhost', protocol: 'http:', href: 'http://localhost/rts/' },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    performance: { now: () => 0 }, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, screen: { width: 1280, height: 800 },
    addEventListener() {}, removeEventListener() {}, confirm: () => true, alert() {}, prompt: () => null,
    WebSocket: function () { throw new Error('测试环境不联网'); }, DOMMatrix: function () { return stub(); }, Image: function () { return fakeElement('img'); },
    Path2D: function () { return stub(); }, URL, Date, Math: Object.create(Math),
  };
  sandbox.Math.random = mulberry32(seed);
  sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(gameScript(), ctx, { filename: 'public/rts/index.html' });
  const run = code => vm.runInContext(code, ctx);
  return {
    run, els: byId, store, errors,
    diag: () => JSON.parse(run('JSON.stringify(DIAG.errs.map(e => e.msg))')),
    // 按固定步长推进 sec 秒游戏时间；对局结束就提前停
    simulate(sec) { run(`for (let i = 0, n = ${Math.round(sec * 30)}; i < n && !G.over; i++) tick(DT);`); return run('G.time'); },
  };
}
