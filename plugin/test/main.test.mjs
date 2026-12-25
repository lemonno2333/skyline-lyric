// 插件主脚本的离线测试。
//   node test/main.test.mjs
//
// 插件跑在网易云的渲染进程里，那边下不了断点，所以这里搭一套假环境把它整份跑一遍：
// 假的 betterncm / betterncm_native / channel / fetch / DOM，外加一个假宿主。
//
// 断言全部落在「插件往外发了什么、写了什么日志」上 —— 那是它唯一的输出面。
//
// 一处要紧的构造：假网络必须装在插件那层 fetch 包装的**下面**。插件 wrapFetch()
// 是把 window.fetch 换成自己的、再调原来那个，所以歌词只有走「原来的那个」才会
// 被它看见。因此歌词响应由最底层的假服务器提供，测试再从 window.fetch 发请求出去。
//
// 这里刻意不用 jsdom：插件真正用到的 DOM 只有设置面板那几行，自己搭更省事，
// 也让插件目录不必再装一份依赖。

import { readFileSync } from 'node:fs';
import { eq, ok, report } from '../../renderer/test/harness.mjs';

// 方案 C：内置 overlay.zip 按版本释放到 <dataPath>\skyline-overlay\runtime-<version>\
const RUNTIME_DIR = 'C:\\betterncm\\skyline-overlay\\runtime-0.1.1';
const RUNTIME_EXE = `${RUNTIME_DIR}\\overlay.exe`;
const BUNDLED_ZIP = 'C:\\betterncm\\plugins_runtime\\skyline-lyric\\overlay.zip';
const OLD_RUNTIME_DIR = 'C:\\betterncm\\skyline-overlay\\runtime-0.0.9';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = () => new Promise((r) => setImmediate(r));
// 一次请求要走 wrapFetch 的 then 链、再走 onLyricPayload 的 async，几个微任务
// 才落定。测试里凡是「发出去之后就该看到结果」的地方都先 settle() 一下。
const settle = async (n = 4) => { for (let i = 0; i < n; i++) await flush(); };

// ── 假宿主 ────────────────────────────────────────────────
//
// 一个最小的 /health + /lyrics + /sync 服务，路由照着 overlay/src/main.cpp 写。
const skyHost = {
  running: false,          // 宿主进程在不在
  port: 51000,
  token: 'token-abc',
  pid: 4242,
  posts: [],               // 收到的 POST
  healthCalls: 0,
  execCalls: [],           // betterncm.app.exec 的入参
  // GET /settings（插件设置页的初值）。设成 false 模拟**老宿主**：那条路由是随这一版
  // 一起加的，老宿主上会 404，插件据此把整块设置藏起来。
  settingsRoute: true,
  // GET /control（工具栏上那三个播放按钮的反向通道）。宿主把命令攒在队列里，插件来取；
  // 取走就清空 —— 与 main.cpp 里那个 std::deque 的行为一致。
  controlCmds: [],
  controlCalls: 0,
  // 宿主在线时插件经 POST /log 写来的日志（单独存，不随 skyHost.posts.length = 0 清空）
  logs: [],
  settings: {
    version: '0.1.1',
    bgAlpha: 88,
    locked: false,
    hideNative: true,
    fullscreen: false,
    visible: true,
    currentFontSize: 58,
    secondaryFontSize: 28,
    preferWordTiming: true,
    ambientMaxVisible: 14,
    transparentBg: false,
    // 辉光与副歌词这三项刻意用**非默认值**：默认值（dark / 55 / true）与被测控件
    // 写死的初值一模一样，控件不看宿主也能躺过 —— 那样「初值来自宿主」就是一句空话。
    glowPolarity: 'light',
    glowAlpha: 30,
    showTranslation: false,
  },
};

let lyricBody = null;      // 下一次 /song/lyric 请求会拿到的响应体
/** 歌曲详情接口的假响应，键是歌曲 id。缺的键回一个「查不到」的空壳。 */
const songDetails = new Map();
const detailRequests = [];   // 每次 /api/song/detail 请求的 id，用来钉「只发一次」

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);

  if (u.endsWith('/health')) {
    skyHost.healthCalls++;
    // 宿主没起来时是 ECONNREFUSED，fetch 报 TypeError —— 照抄这个行为，插件的
    // 「连不上」分支就是照着它写的。
    if (!skyHost.running) throw new TypeError('fetch failed');
    return { ok: true, status: 200, clone: () => ({ text: async () => '{"ok":true}' }) };
  }

  // 歌名兜底用的那个公开接口（main.js 的 fetchSongDetail）。它由插件自己发起，
  // 不经过宿主的 HTTP，所以这里按 URL 直接答。
  if (u.includes('/api/song/detail')) {
    const id = /ids=\[(\d+)\]/.exec(u)?.[1] ?? '';
    detailRequests.push(id);
    const found = songDetails.get(id);
    return {
      ok: true,
      status: 200,
      json: async () => (found ? { songs: [found] } : { songs: [] }),
    };
  }

  // 设置页读宿主的当前设置（初值，见 main.js 的 fetchSettings）。**只拦 GET** ——
  // POST /settings 是设置页的写路径，归下面那段 POST 分支管。
  if (u.endsWith('/settings') && init.method !== 'POST') {
    if (!skyHost.running) throw new TypeError('fetch failed');
    if (!skyHost.settingsRoute) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => skyHost.settings };
  }

  // 工具栏那三个播放按钮的反向通道。取走就清空 —— 与宿主那个队列的行为一致。
  if (u.endsWith('/control') && init.method !== 'POST') {
    if (!skyHost.running) throw new TypeError('fetch failed');
    skyHost.controlCalls++;
    const cmds = skyHost.controlCmds;
    skyHost.controlCmds = [];
    return { ok: true, status: 200, json: async () => ({ ok: true, cmds }) };
  }

  if (init.method === 'POST') {    if (!skyHost.running) throw new TypeError('fetch failed');   // 宿主被关掉了
    const pathname = new URL(u).pathname;
    const body = JSON.parse(init.body);
    if (pathname === '/log') {
      skyHost.logs.push(`[${body.level}] ${body.message}`);
      return { ok: true, status: 200 };
    }
    skyHost.posts.push({
      path: pathname,
      headers: init.headers,
      body,
    });
    return { ok: true, status: 200 };
  }

  if (/\/song\/lyric/.test(u)) {
    // 在请求发出的这一刻就把响应体定下来，免得测试随后改了 lyricBody 影响这次响应
    const body = JSON.stringify(lyricBody);
    return {
      ok: true,
      status: 200,
      json: async () => JSON.parse(body),
      clone: () => ({ text: async () => body }),
    };
  }

  throw new TypeError(`意外的请求 ${u}`);
};

// ── 假 betterncm ──────────────────────────────────────────
const files = new Map();     // 假文件系统，键是插件用的相对路径
const config = new Map();
const openedUrls = [];
const normPath = (p) => String(p ?? '').replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
const fsPaths = new Set([BUNDLED_ZIP, OLD_RUNTIME_DIR]);
const unzipCalls = [];
const removedPaths = [];
let logWrites = 0;
const pluginEventHandlers = {};

globalThis.betterncm = {
  fs: {
    writeFileText: async (path, text) => {
      files.set(path, text);
      logWrites++;
      return true;
    },
    exists: async (path) => fsPaths.has(normPath(path)) || [...fsPaths].some((x) => normPath(x) === normPath(path)),
    mkdir: async (path) => {
      fsPaths.add(normPath(path));
      return true;
    },
    unzip: async (zipPath, destDir) => {
      unzipCalls.push({ zipPath, destDir });
      fsPaths.add(normPath(destDir));
      fsPaths.add(normPath(`${destDir}\\overlay.exe`));
      fsPaths.add(normPath(`${destDir}\\web\\overlay.html`));
      return true;
    },
    readDir: async (dir) => {
      const prefix = `${normPath(dir)}\\`;
      const names = new Set();
      for (const p of fsPaths) {
        const np = normPath(p);
        if (!np.startsWith(prefix)) continue;
        const rest = np.slice(prefix.length);
        const first = rest.split('\\')[0];
        if (first) names.add(first);
      }
      return [...names];
    },
    remove: async (path) => {
      removedPaths.push(path);
      const target = normPath(path);
      for (const p of [...fsPaths]) {
        const np = normPath(p);
        if (np === target || np.startsWith(`${target}\\`)) fsPaths.delete(p);
      }
      return true;
    },
  },
  app: {
    getDataPath: async () => 'C:\\betterncm',
    exec: async (cmd) => {
      skyHost.execCalls.push(cmd);
      return true;
    },
  },
  ncm: {
    openUrl: (url) => openedUrls.push(url),
    getNCMFullVersion: () => '3.1.23.204764',
    getNCMPackageVersion: () => '3.1.23',
    // 这个接口在 NCM 3.1.23 上返回 null（BetterNCM 那个是「摸」出来的内部接口，版本
    // 一变就断）—— 主题色那几节要的就是这个现实，能切过去才测得出来。
    getPlayingSong: () => (playingSongBroken ? null : ({
      data: {
        id: 12345,
        name: '测试歌曲',
        al: { picUrl: 'http://x/cover.jpg' },
        ar: [{ name: '歌手甲' }, { name: '歌手乙' }],
      },
      from: {},
    })),
  },
};
/** getPlayingSong 是不是坏的（见上面）。 */
let playingSongBroken = false;

globalThis.betterncm_native = {
  fs: {
    readFileText: (path) => {
      if (path === './skyline-overlay/skyline.log') return files.get(path) ?? '';
      if (path !== './skyline-overlay/port.json') return '';
      if (!skyHost.running) return '';   // 宿主没跑时这个文件不该被当真
      return JSON.stringify({ port: skyHost.port, token: skyHost.token, pid: skyHost.pid });
    },
  },
};

// ── 假的播放通道 ──────────────────────────────────────────
const channelCalls = [];
const channelHandlers = new Map();
globalThis.channel = {
  registerCall: (name, fn) => { channelCalls.push(name); channelHandlers.set(name, fn); },
  call: () => {},
};

// ── 假 DOM ────────────────────────────────────────────────
class MockElement {}
if (typeof globalThis.Element === 'undefined') globalThis.Element = MockElement;

function makeEl(tag) {
  const classes = new Set();
  return Object.assign(new globalThis.Element(), {
    tagName: tag,
    style: { cssText: '' },
    children: [],
    textContent: '',
    value: '',
    type: '',
    isConnected: true,
    onclick: null,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle: (n, force) => {
        const on = force === undefined ? !classes.has(n) : !!force;
        if (on) classes.add(n);
        else classes.delete(n);
        return on;
      },
    },
    appendChild(child) { this.children.push(child); return child; },
    append(...kids) { this.children.push(...kids); },
    // 设置页重画「悬浮窗设置」那一块时用它（见 main.js 的 renderHostSettings）
    replaceChildren(...kids) { this.children = kids; },
    getAttribute: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => false,
  });
}
/** 深度优先找一个符合条件的元素（设置面板是一棵浅树，够用）。 */
function findDeep(node, test) {
  if (!node || typeof node !== 'object') return null;
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const found = findDeep(child, test);
    if (found) return found;
  }
  return null;
}

/** 按标签文字找一个复选框 —— 宿主那批开关是按文字区分的（见 main.js 的 mkCheck）。 */
function checkByLabel(root, label) {
  return findDeep(root, (el) => el.tagName === 'label'
    && (el.children ?? []).some((c) => c.nodeType === 3 && String(c.textContent).includes(label))
    && (el.children ?? []).some((c) => c.tagName === 'input'));
}

/** 假选择器表：测试往里面塞元素，querySelectorAll 原样吐出来。 */
const selectorResults = new Map();
/** 造一张假的封面图元素 —— src + 渲染尺寸，插件筛封面就看这两样。 */
function makeImg(src, w = 200, h = 200) {
  return { tagName: 'IMG', src, getBoundingClientRect: () => ({ width: w, height: h }) };
}

/**
 * 造一棵假的 DOM 子树，给「歌名/歌手取自底部播放条」那条路用。
 *
 * 只实现插件真正用到的两种选择器：`.类名` 和标签名 —— main.js 的 titleFromBox 就是
 * `.title` 里挑 span、`box.querySelector('.author')` 这两下。**容器**那层的选择器
 * （`[class*="songPlayInfo"]`）走的是上面的 selectorResults，因为那是版本相关的哈希
 * 类名，只能在真机上验。
 */
function node(tag, { cls = '', text = '', kids = [] } = {}) {
  const el = {
    tagName: tag,
    className: cls,
    textContent: text,
    children: [],
    classList: { contains: (c) => cls.split(/\s+/).filter(Boolean).includes(c) },
    appendChild(child) { el.children.push(child); return child; },
  };
  const matches = (n, sel) => (sel.startsWith('.')
    ? n.classList.contains(sel.slice(1))
    : n.tagName === sel.toLowerCase());
  el.querySelectorAll = (sel) => {
    const out = [];
    const walk = (n) => {
      for (const child of n.children) {
        if (matches(child, sel)) out.push(child);
        walk(child);
      }
    };
    walk(el);
    return out;
  };
  el.querySelector = (sel) => el.querySelectorAll(sel)[0] ?? null;
  for (const kid of kids) el.appendChild(kid);
  return el;
}

/** 底部播放条里那一块：div.title > span(歌名) + span.link("-") + span.author(歌手)。 */
function songPlayInfo(title, artist) {
  const titleEl = node('div', {
    cls: 'title',
    kids: [
      node('span', { text: title }),
      node('span', { cls: 'link', text: '-' }),
      ...(artist ? [node('span', { cls: 'author', text: artist })] : []),
    ],
  });
  return node('div', { cls: 'songPlayInfo_s1140jsx', kids: [titleEl] });
}

/** 挂在 document.body 上的事件回调（Material You Theme 换颜色时派的那个）。 */
const bodyHandlers = new Map();

/**
 * 假的元素行内样式 —— 自定义属性就存在这里。
 *
 * 插件读 MyT 的调色板走 getComputedStyle(...).getPropertyValue('--md-…')，所以下面
 * 那个假 getComputedStyle 就是照这个查的。MyT 两种写法都有：当前生效的 accent 写在
 * body 的行内样式上，`--md-dynamic-*` 那批在它注入的样式表里 —— 用例把值塞进哪个元素，
 * 就等于模拟了哪一种。
 */
function makeStyle() {
  const v = new Map();
  return {
    cssText: '',
    getPropertyValue: (k) => v.get(k) ?? '',
    setProperty: (k, val) => { v.set(k, String(val)); },
    removeProperty: (k) => { v.delete(k); },
  };
}

const docListeners = new Map();
globalThis.document = {
  createElement: makeEl,
  createTextNode: (text) => ({ nodeType: 3, textContent: text }),
  head: makeEl('head'),
  getElementById: () => null,
  addEventListener: (type, fn) => {
    (docListeners.get(type) ?? (() => { const a = []; docListeners.set(type, a); return a; })()).push(fn);
  },
  // 主题色那条路要按选择器找封面图。这里**不做真的 CSS 匹配** —— 那几个选择器是在
  // 真机上对着网易云的页面验过的（照搬 Material You Theme），用例要钉的是插件拿到
  // 元素之后怎么筛：只认 http(s)、尺寸门槛、按选择器顺序取第一个。
  querySelectorAll: (sel) => selectorResults.get(sel) ?? [],
  querySelector: (sel) => (selectorResults.get(sel) ?? [])[0] ?? null,
  // MyT 换颜色时会往 document.body 派事件，插件挂了个监听来立刻补推。
  body: {
    addEventListener: (type, fn) => bodyHandlers.set(type, fn),
    style: makeStyle(),
  },
  documentElement: { style: makeStyle() },
};
/** 浏览器全局的那个 —— 插件的调色板读取就走它，假实现只认上面那些行内样式。 */
globalThis.getComputedStyle = (el) => ({
  getPropertyValue: (k) => el?.style?.getPropertyValue?.(k) ?? '',
});
// 一个能手动触发 load 的假 XHR —— 插件会替换 open/send，测试要能跑完整个来回。
const xhrInstances = [];
globalThis.XMLHttpRequest = function XMLHttpRequest() {
  this._listeners = {};
  xhrInstances.push(this);
};
XMLHttpRequest.prototype.open = function open(method, url) { this.openedWith = url; };
XMLHttpRequest.prototype.send = function send() {};
XMLHttpRequest.prototype.addEventListener = function addEventListener(type, fn) {
  (this._listeners[type] ??= []).push(fn);
};
/** 造一个 XHR、发出请求、让它带着响应体触发 load。 */
function xhrFetch(url, body) {
  const x = new XMLHttpRequest();
  x.open('GET', url);
  x.send();
  x.responseText = JSON.stringify(body);
  for (const fn of x._listeners.load ?? []) fn();
}

// window 就是全局本身（浏览器里也是这么个关系），插件对 window.fetch 的包装
// 因此等价于对裸 fetch 的包装。
globalThis.window = globalThis;
globalThis.window.chrome = undefined;

// 网易云自己的歌词钩子。启动时就得在，否则插件要等 5 秒才重试。
const hookPassThrough = [];
globalThis.window.onProcessLyrics = function (lyric, songId) {
  hookPassThrough.push(songId);
  return 'original-ret';
};

// ── 假的 plugin 对象（框架注入脚本时的第一个参数）────────
globalThis.plugin = {
  manifest: { slug: 'skyline-lyric', version: '0.1.1' },
  pluginPath: './plugins_runtime/skyline-lyric',
  getConfig: (key, fallback) => (config.has(key) ? config.get(key) : fallback),
  setConfig: (key, value) => config.set(key, value),
  onConfig: (fn) => { pluginEventHandlers.config = fn; },
};

// ── 跑起来 ────────────────────────────────────────────────
// 插件启动时会往 console 打前 60 行日志。断言读的是落盘的那份，所以这里把它的
// 输出滤掉 —— 但不能整体静音，那会把断言器自己的 PASS/FAIL 也一起吞掉。
const realLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && args[0].startsWith('[天际屏]')) return;
  realLog(...args);
};

const baseFetch = globalThis.fetch;
// 用和 BetterNCM 完全一样的方式把脚本跑起来：框架那边也是
// new Function("plugin", source)。这样能顺带钉住一件事 —— main.js 里不能出现
// require / module / exports 这些东西，那在宿主里根本不存在。
const source = readFileSync(new URL('../main.js', import.meta.url), 'utf8');
new Function('plugin', source)(globalThis.plugin);
// 插件把 window.fetch 包掉了；浏览器里裸 fetch 走的就是它。globalThis 和 window
// 是同一个对象，所以这里其实是个恒等式，写出来是为了标明这层关系。
globalThis.fetch = window.fetch;

const logged = () => `${files.get('./skyline-overlay/skyline.log') ?? ''}\n${skyHost.logs.join('\n')}`;
const postsTo = (path) => skyHost.posts.filter((p) => p.path === path);
/** 等一个条件成立 —— 插件内部是异步的，只能轮询观察它的外部效果。 */
async function until(label, test, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (test()) return true;
    await sleep(50);
  }
  ok(`等到「${label}」`, false, `超时 ${timeoutMs}ms`);
  return false;
}

/**
 * 等日志里出现某句话。
 *
 * 和 until 的区别是它不读 Date.now —— 有一处用例把时钟冻住了（要造「位置不新鲜」，
 * 真等 4 秒太慢），而 until 的判超时正是靠 Date.now，冻住之后它就永远等不完。
 * 这里只按真实的定时器数数。
 */
async function waitForLog(needle, timeoutMs = 8000) {
  for (let waited = 0; waited <= timeoutMs; waited += 200) {
    if (logged().includes(needle)) return true;
    await sleep(200);
  }
  return false;
}

// ── 1. 启动 ───────────────────────────────────────────────
ok('fetch 被包上了（歌词只能这么拦）', window.fetch !== baseFetch);
ok('已订阅原生的播放事件',
  channelCalls.includes('audioplayer.onPlayProgress') && channelCalls.includes('audioplayer.onPlayState'),
  channelCalls.join(', '));
await settle(8);
eq('启动时不把普通 info 日志落盘', logWrites, 0);
eq('启动时不自动 exec 拉起宿主', skyHost.execCalls.length, 0);
eq('宿主没起来之前不推任何东西', skyHost.posts.length, 0);

// ── 2. 通过设置页手动启动宿主（首次释放方案 C overlay.zip）──
const bootPanel = pluginEventHandlers.config?.();
const bootLaunch = findDeep(bootPanel, (el) => el.tagName === 'button' && el.textContent === '启动天际屏');
ok('注册了启动天际屏按钮', !!bootLaunch);
bootLaunch?.onclick?.();
await until('手动点击后调用 exec 拉起宿主', () => skyHost.execCalls.length > 0);
eq('首次启动自动解压内置 overlay.zip', unzipCalls.length, 1);
eq('解压来源是插件目录内的 overlay.zip', unzipCalls[0]?.zipPath, BUNDLED_ZIP);
eq('解压目标是按版本命名的运行目录', unzipCalls[0]?.destDir, RUNTIME_DIR);
await until('释放成功后清理旧版本运行目录', () => removedPaths.some((p) => normPath(p) === normPath(OLD_RUNTIME_DIR)));
eq('拉起的是释放后的 overlay.exe，且带引号',
  skyHost.execCalls[0], `"${RUNTIME_EXE}"`);

// ── 3. 宿主起来了 ─────────────────────────────────────────
skyHost.running = true;
await until('手动启动后按钮报出端口', () => bootLaunch?.textContent === `已启动（端口 ${skyHost.port}）`);
ok('启动成功后发送了 /heartbeat', postsTo('/heartbeat').length > 0);

// ── 4. 进度 ───────────────────────────────────────────────
// 实测载荷是 (歌曲 id, 位置秒, 状态) —— 三个参数。位置在第二个上。
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')(12345, 12.5, 1);
await settle();
eq('进度推给了 /sync', postsTo('/sync').length, 1);
eq('取的是第二个参数（秒数）', postsTo('/sync')[0]?.body.positionMs, 12500);
eq('秒换算成毫秒、带着播放状态', postsTo('/sync')[0]?.body.playing, true);
eq('带着令牌', postsTo('/sync')[0]?.headers['x-skyline-token'], skyHost.token);

// 回归：plugin.log 里真实出现过的那一条。当时「取最后一个数字」把 145.02 读成了
// 状态 1，进度被钉死在 1 秒，歌词停在第一行不动 —— 用户看到的就是「卡死」。
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')('502455381_RFNS05', 145.02, 1);
await settle();
eq('三参数载荷读的是位置而不是尾部的状态', postsTo('/sync')[0]?.body.positionMs, 145020);

// 节流：挪了不到 250ms 不重复发
const before = postsTo('/sync').length;
channelHandlers.get('audioplayer.onPlayProgress')('502455381_RFNS05', 145.06, 1);
await settle();
eq('位置几乎没动时不刷屏', postsTo('/sync').length, before);

channelHandlers.get('audioplayer.onPlayProgress')('502455381_RFNS05', 145.30, 1);
await settle();
eq('挪够了就发', postsTo('/sync').length, before + 1);

// 状态：数字编码（0 停 / 1 播 / 2 暂停）
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, 2);
await settle();
eq('2 当作暂停', postsTo('/sync')[0]?.body.playing, false);

skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, 1);
await settle();
eq('1 当作播放', postsTo('/sync')[0]?.body.playing, true);

// 状态：布尔
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, false);
await settle();
eq('布尔 false 也认', postsTo('/sync')[0]?.body.playing, false);

// 状态：字符串（RNP 的 Ae() 是按 "|" 切开读最后一段的，这里同样收）
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, 'player|resume');
await settle();
eq('字符串 resume 也认', postsTo('/sync')[0]?.body.playing, true);

// 状态：不认识的载荷 —— 保持原状态，不许把画面弄乱
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, { weird: 1 });
await settle();
eq('认不出的状态不动画面', postsTo('/sync').length, 0);

// 进度：把歌曲 id 当秒数的那种误读必须被拦下。网易云的歌曲 id 是 8~10 位，
// 远超一首曲子的秒数；这个上限拦不住小数字，但那种数字本来就分不清是 id 还是
// 一首几小时长的现场录音，只能认。
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')(2000000000);
await settle();
eq('只有一个大数字（歌曲 id）时不推进度', postsTo('/sync').length, 0);
await until('被拦下的载荷也留在日志里', () => logged().includes('onPlayProgress 载荷不认识'));

// ── 4b. 暂停之后不许被进度事件冲回播放（回归）────────────────
// 网易云暂停时照样发进度事件（只是位置不再变），而 onPlayProgress 以前是无条件
// `lastPlaying = true` —— 刚收到的暂停立刻被下一条进度冲掉，实机上的表现就是
// 「暂停了歌词还在自己滚」。现在只有「还没收到过权威状态」时才允许由位置推断。
//
// 这一块放在日志那两条断言**之后**：插件只记前 5 条进度/状态事件，这里要发好几条，
// 排在前面会把那两条的日志额度吃光。
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayState')(12345, 2);        // 暂停
await settle();
eq('暂停生效', postsTo('/sync')[0]?.body.playing, false);

skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')('502455381_RFNS05', 145.30, 1);  // 位置没动
await settle();
eq('暂停后位置没动的进度不会把画面推回播放',
  postsTo('/sync').some((p) => p.body.playing === true), false);

// 位置往前走了也**不**翻 —— 收到过权威状态之后，状态就只由 onPlayState 说了算。
// 否则暂停中拖一下进度条（网易云这时会连着发一串进度），画面就自己滚起来了。
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')('502455381_RFNS05', 146.10, 1);
await settle();
eq('暂停中拖进度条也不会变成播放',
  postsTo('/sync').some((p) => p.body.playing === true), false);
eq('但新位置照推不误', postsTo('/sync')[0]?.body.positionMs, 146100);

// ── 5. 歌词 ───────────────────────────────────────────────
// 造一个真实的 /api/song/lyric/v1 响应：外面的壳是 data，里面才是那几份文本。
const FULL_LYRIC = {
  code: 200,
  data: {
    lrc: { lyric: '[00:01.00]第一行\n[00:05.00]第二行' },
    yrc: { lyric: '[1000,900](1000,300,0)第(1300,300,0)一(1600,300,0)行' },
    tlyric: { lyric: '[00:01.00]first line' },
  },
};
/** 模拟页面自己发一次请求，把歌词喂给插件拦下来的那份包装。 */
const requestLyrics = async (id) => {
  await window.fetch(`https://interface3.music.163.com/eapi/song/lyric/v1?id=${id}&lv=-1&kv=-1&tv=-1`,
    { method: 'GET' });
  await settle();
};

// 先让进度事件报到一声，报的正是这首歌（id 都是 12345）—— 真实流程里页面请求的
// 就是正在播的那首。位置跟不跟歌词走，取决于两条 id 对不对得上（见 main.js 的
// sameSong）：上面 4b 那几条事件报的是 502455381，跟这里不是同一首歌。
channelHandlers.get('audioplayer.onPlayProgress')('12345_HZ7B8C', 12.5, 1);
await settle();

lyricBody = FULL_LYRIC;
skyHost.posts.length = 0;
await requestLyrics(12345);
await until('歌词推给了 /lyrics', () => postsTo('/lyrics').length > 0);

eq('歌词端点收到一份', postsTo('/lyrics').length, 1);
const lyricPost = postsTo('/lyrics')[0]?.body ?? {};
eq('原始文本原样带上（解析留给页面）', lyricPost.raw?.lrc, FULL_LYRIC.data.lrc.lyric);
eq('逐字文本也带上', lyricPost.raw?.yrc, FULL_LYRIC.data.yrc.lyric);
eq('译文也带上', lyricPost.raw?.tlyric, FULL_LYRIC.data.tlyric.lyric);
eq('歌名来自 getPlayingSong', lyricPost.title, '测试歌曲');
eq('歌手拼在一起', lyricPost.artist, '歌手甲 / 歌手乙');
eq('封面地址带上了（主题色要用）', lyricPost.coverUrl, 'http://x/cover.jpg');
ok('推歌词时一并带上当前进度', typeof lyricPost.positionMs === 'number', String(lyricPost.positionMs));

// 同一份歌词重复到达不该重复推
await requestLyrics(12345);
eq('同样的歌词不重复推', postsTo('/lyrics').length, 1);

// 换歌：歌词变了就要推
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]下一首' } } };
await requestLyrics(999);
await until('换歌后重新推', () => postsTo('/lyrics').length === 2);
eq('新歌词确实推了', postsTo('/lyrics')[1]?.body?.raw?.lrc, '[00:01.00]下一首');

// 没有歌词的曲子：字段在、内容空。必须推出去，让宿主把上一首的画面清掉。
lyricBody = { code: 200, nolyric: true, data: { lrc: { lyric: '' }, yrc: { lyric: '' } } };
skyHost.posts.length = 0;
await requestLyrics(1000);
await until('无歌词也通知一声', () => postsTo('/lyrics').length === 1);
eq('无歌词时推的是一份空歌词', postsTo('/lyrics')[0]?.body?.raw?.lrc, '');
ok('空歌词同样带 yrc 字段', 'yrc' in (postsTo('/lyrics')[0]?.body?.raw ?? {}));

// 不是歌词响应时不许乱清屏
lyricBody = { code: 200, data: { somethingElse: true } };
skyHost.posts.length = 0;
await requestLyrics(1001);
eq('认不出歌词字段时什么都不做', postsTo('/lyrics').length, 0);

// ── 5b. 走 XHR 的那条路 ───────────────────────────────────
// 网易云的歌词不一定走 fetch（打的包不一样，走的接口也不一样），两条都得拦。
skyHost.posts.length = 0;
xhrFetch('https://interface3.music.163.com/eapi/song/lyric/v1?id=2002',
  { code: 200, data: { lrc: { lyric: '[00:01.00]走 XHR 来的' } } });
await until('XHR 拦到的歌词也推了', () => postsTo('/lyrics').length === 1);
eq('XHR 路的歌词内容对得上', postsTo('/lyrics')[0]?.body?.raw?.lrc, '[00:01.00]走 XHR 来的');
ok('原来的 open 参数照旧传下去',
  xhrInstances.some((x) => x.openedWith?.includes('/song/lyric')), '');

// ── 5c. 位置只在「属于这首歌、而且够新」时才跟着歌词走 ──────
// 回归：切歌之后画面停在上一首的收尾位置（204s）那一句不动。位置是**属于某首歌**的，
// 而它跟着歌词一起推的时候有两个坑，各有一条用例：
//   * 换歌了 —— 网易云放到末尾才切，切的那一瞬事件往往**刚刚**才来过，光看新旧会
//     让上一首的收尾位置蒙混过关（见 main.js 的 sameSong）。
//   * 事件断了 —— 回调被顶掉（见 healIfSilent），位置从此不再前进。
// 两条都不满足时**不带** positionMs，页面把位置归零从头走（见 host-bridge.js）。
//
// 这一段的时钟是假的：真等 4 秒太慢，而「够不够新」本来就是这个时钟说了算。
const realNow = Date.now;
let fakeNow = realNow();
Date.now = () => fakeNow;

// id 对得上：位置照旧跟着歌词一起推
channelHandlers.get('audioplayer.onPlayProgress')('4242_RFNS05', 7.5, 1);
await settle();
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]位置新鲜' } } };
skyHost.posts.length = 0;
await requestLyrics(4242);
eq('位置新鲜时照旧跟歌词一起推', postsTo('/lyrics')[0]?.body.positionMs, 7500);

// 换歌：事件才来过（时钟没动），但报的是别的歌 —— 位置是上一首的收尾值，不能跟过去
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]换歌了' } } };
skyHost.posts.length = 0;
await requestLyrics(4343);
const switchedBody = postsTo('/lyrics')[0]?.body ?? {};
eq('换歌的歌词照推', switchedBody.raw?.lrc, '[00:01.00]换歌了');
ok('换歌时位置不跟过去（事件再新也是上一首的）',
  !('positionMs' in switchedBody), JSON.stringify(switchedBody));

// 事件断了：id 是同一首，但时钟往前拨过阈值
fakeNow += 30000;
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]静了很久' } } };
skyHost.posts.length = 0;
await requestLyrics(4242);
const staleBody = postsTo('/lyrics')[0]?.body ?? {};
eq('静默后的歌词照推', staleBody.raw?.lrc, '[00:01.00]静了很久');
ok('位置不新鲜时不带 positionMs（页面会把位置归零）',
  !('positionMs' in staleBody), JSON.stringify(staleBody));

// ── 5d. 事件断了要自己重新注册 ────────────────────────────
// 网易云的 channel.registerCall 是单槽的，别人的注册会把我们的回调顶掉（见 main.js
// 的 healIfSilent）。断了就必须自己抢回来，否则画面永远冻在断的那一刻。
//
// 看护定时器每 2 秒看一眼，普通 info 日志不再落盘，直接观察 channel.registerCall 调用数。
const callsBeforeHeal = channelCalls.length;
ok('认出进度事件断了并重新注册',
  await until('重新注册 channel 回调', () => channelCalls.length > callsBeforeHeal, 6000), '');

// 事件回来了：位置又能跟着歌词走（报的是 4444 这首歌，与下面那份歌词对得上）
channelHandlers.get('audioplayer.onPlayProgress')('4444_HZ7B8C', 8.2, 1);
await settle();
Date.now = realNow;   // 假时钟到此为止，下面几条按真实时间算
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]又新鲜了' } } };
skyHost.posts.length = 0;
await requestLyrics(4444);
eq('进度事件回来之后位置又能跟着走', postsTo('/lyrics')[0]?.body.positionMs, 8200);

// ── 5e. 主题色：MyT 算好的优先，封面兜底 ───────────────────
// getSong() 在 NCM 3.1.23 上返回 null（BetterNCM 那个接口是「摸」出来的），所以主题色
// 全靠这两条来路。封面选择器本身是对着网易云页面验过的（照搬 Material You Theme），
// 这里用假选择器表喂进去，钉的是插件拿到元素之后怎么筛。
const COVER_SEL = '#page_pc_mini_bar img';

// 先按实机来：3.1.23 上 getPlayingSong() 是坏的，歌名/封面只能从别处找。
playingSongBroken = true;

// (1) 两路都没有：既不带 accent，也不带封面
selectorResults.set(COVER_SEL, []);
delete window.mdCoverDominantColor;
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]没有主题色' } } };
skyHost.posts.length = 0;
await requestLyrics(5100);
const bareBody = postsTo('/lyrics')[0]?.body ?? {};
ok('两个来源都没有时不带 accent', !('accent' in bareBody), JSON.stringify(bareBody));
ok('也不带 coverUrl', !('coverUrl' in bareBody), JSON.stringify(bareBody));

// (2) MyT 的**种子**（梯子最下面那一级）：ARGB 整数转成 #rrggbb。也是「MyT 哪天把
//     调色板变量改名了」时的行为 —— 这一条绿着就说明退化路径没坏。
window.mdCoverDominantColor = 0xff3b7bef;
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]有主题色' } } };
skyHost.posts.length = 0;
await requestLyrics(5200);
eq('MyT 的颜色转成 #rrggbb', postsTo('/lyrics')[0]?.body.accent, '#3b7bef');

// (2a) MyT **算完之后**的调色板优先于它的种子。种子是原料：Celebi 量化出来最饱和的那
// 一簇（实测 `#15fdfd` 那种顶格的青）；界面上好看的是它把种子喂进 HCT、按亮暗两套
// scheme 生成的结果 —— 暗色面上 Material 规定 primary 取 tone 80，就发布在
// `--md-dynamic-dark-primary` 上。种子还在，但不该被用。
//
// 同时把「当前生效的 accent」也塞上（它的值是 11,12,13，一个必须**不**被选中的值）：
// 两级都在时才钉得住偏好顺序 —— 歌词画在暗底上，按 Material 该取 tone 80 那一级，
// 而不是浅色主题下 tone 40 的那个（暗底上会闷）。这是刻意的取舍，见 main.js 的注释。
const bodyStyle = globalThis.document.body.style;
bodyStyle.setProperty('--md-dynamic-dark-primary', 'rgb(5, 6, 7)');
bodyStyle.setProperty('--md-accent-color', 'rgb(11, 12, 13)');
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]有调色板' } } };
skyHost.posts.length = 0;
await requestLyrics(5210);
await until('推了带调色板的那份歌词', () => postsTo('/lyrics').length > 0);
eq('用 MyT 的调色板，不是它的种子', postsTo('/lyrics')[0]?.body.accent, '#050607');
ok('两级都在时取暗色 primary（不是当前主题那个）',
  postsTo('/lyrics')[0]?.body.accent !== '#0b0c0d');

// (2b) 暗色 primary 读不到时（MyT 版本不同、或它把变量改名了）退到它**当前生效**的
// accent —— 那个写在 body 的行内样式上。暗色主题下与上一级同值，浅色主题下是 tone 40。
bodyStyle.removeProperty('--md-dynamic-dark-primary');
bodyStyle.setProperty('--md-accent-color', 'rgb(8, 9, 10)');
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]只有当前主题色' } } };
skyHost.posts.length = 0;
await requestLyrics(5220);
await until('推了带 accent 的那份歌词', () => postsTo('/lyrics').length > 0);
eq('退到 MyT 当前生效的 accent', postsTo('/lyrics')[0]?.body.accent, '#08090a');

// (2c) 没有种子时 MyT 照样会发这两个变量，值是它表里写死的占位灰 128/180 —— 那是
// 「我这儿没有调色板」的哨兵。认了就会从「有颜色」退化成一片灰（比用种子还糟），
// 必须落回自己采封面。
bodyStyle.removeProperty('--md-accent-color');
bodyStyle.setProperty('--md-dynamic-dark-primary', 'rgb(180, 180, 180)');
delete window.mdCoverDominantColor;
selectorResults.set(COVER_SEL, [makeImg('https://p1.music.126.net/grey.jpg')]);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]只有占位灰' } } };
skyHost.posts.length = 0;
await requestLyrics(5230);
await until('推了带封面的那份歌词', () => postsTo('/lyrics').length > 0);
const greyBody = postsTo('/lyrics')[0]?.body ?? {};
ok('占位灰不算颜色（不带 accent）', !('accent' in greyBody), JSON.stringify(greyBody));
eq('落回自己采封面', greyBody.coverUrl, 'https://p1.music.126.net/grey.jpg');

// 收尾：把调色板变量清掉，后面几节（(5)(5b) 那些）要钉的正是种子那一级。
bodyStyle.removeProperty('--md-dynamic-dark-primary');
selectorResults.set(COVER_SEL, []);

// (2e) 设置里选「亮色」时就取亮色那一套。两套都塞上不同的值 —— 这样钉住的是「设置真的
// 在选」，而不只是「亮色也能读」。（暗色默认那半边由 (2a) 钉着：那一节没动过配置。）
bodyStyle.setProperty('--md-dynamic-dark-primary', 'rgb(1, 1, 1)');
bodyStyle.setProperty('--md-dynamic-light-primary', 'rgb(20, 30, 40)');
config.set('accentScheme', 'light');
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]选了亮色方案' } } };
skyHost.posts.length = 0;
await requestLyrics(5240);
await until('推了亮色方案那份歌词', () => postsTo('/lyrics').length > 0);
eq('选了亮色就取亮色那一套', postsTo('/lyrics')[0]?.body.accent, '#141e28');

// 收尾：恢复成「没设置过」的样子，后面几节要钉的正是默认行为 —— 两个调色板变量也得
// 一并清掉，否则它们会继续压着种子那几级（(3)(4)(5) 全都会跟着变）。
config.delete('accentScheme');
bodyStyle.removeProperty('--md-dynamic-light-primary');
bodyStyle.removeProperty('--md-dynamic-dark-primary');

// (3) 没有 MyT 时退回封面：只认 http(s)、尺寸要够大（占位图和小图标都不算）
delete window.mdCoverDominantColor;
selectorResults.set(COVER_SEL, [
  makeImg('data:image/png;base64,xxx'),            // 占位图
  makeImg('https://p1.music.126.net/small.jpg', 12, 12),   // 小图标
  makeImg('https://p1.music.126.net/cover.jpg'),   // 真封面
]);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]封面兜底' } } };
skyHost.posts.length = 0;
await requestLyrics(5300);
eq('取第一个够大的 http 封面', postsTo('/lyrics')[0]?.body.coverUrl,
  'https://p1.music.126.net/cover.jpg');

// (4) 只有 orpheus://（网易云进程内部协议，渲染器加载不了）→ 不带，但日志要说明
selectorResults.set(COVER_SEL, [makeImg('orpheus://cache/?url=xxx')]);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]只有 orpheus' } } };
skyHost.posts.length = 0;
await requestLyrics(5400);
await until('用不了的封面写进了日志', () => logged().includes('orpheus://'));
ok('用不了的封面不带给渲染器',
  !('coverUrl' in (postsTo('/lyrics')[0]?.body ?? {})), JSON.stringify(postsTo('/lyrics')[0]?.body));

// (5) 颜色迟到：MyT 要等新封面 load 完才算得出来，切歌时我们先读到的是上一首的 ——
// 变了必须补推一次，而且是**同一份歌词、不带位置**（页面靠这个只换颜色，见
// host-bridge.js 的 sameRaw 那段）。
window.mdCoverDominantColor = 0xff112233;
ok('认出颜色变了并补推一次',
  await until('补推主题色', () => postsTo('/lyrics').length >= 2, 4000), '');
const accentPush = postsTo('/lyrics').at(-1)?.body ?? {};
eq('补推的是新颜色', accentPush.accent, '#112233');
eq('补推的是同一份歌词', accentPush.raw?.lrc, '[00:01.00]只有 orpheus');
ok('补推不带位置（免得把页面正在走的时钟打回去）',
  !('positionMs' in accentPush), JSON.stringify(accentPush));

// (5b) MyT 换颜色时会派事件，听见就立刻补推，不用等那 1 秒的轮询
window.mdCoverDominantColor = 0xff445566;
skyHost.posts.length = 0;
bodyHandlers.get('md-dominant-color-change')?.();
await settle();
eq('事件一到就补推，不等轮询', postsTo('/lyrics').at(-1)?.body.accent, '#445566');

// 收尾：把全局清掉，免得后面几节被这个看护定时器插进额外的推送
delete window.mdCoverDominantColor;
selectorResults.set(COVER_SEL, []);

// (6) getSong() 能用的版本上，它给的封面优先（DOM 那条只是兜底）
playingSongBroken = false;
selectorResults.set(COVER_SEL, [makeImg('https://p1.music.126.net/dom.jpg')]);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:01.00]getSong 能用' } } };
skyHost.posts.length = 0;
await requestLyrics(5500);
eq('getSong 拿得到时优先用它', postsTo('/lyrics')[0]?.body.coverUrl, 'http://x/cover.jpg');
selectorResults.set(COVER_SEL, []);

// ── 5f. 歌名/歌手：DOM 优先，详情接口兜底 ───────────────────
// getPlayingSong() 在 NCM 3.1.23 上是断的，所以长前奏那张卡片上的歌名得另找出路。
// 两条：底部播放条的 DOM 文本（当场就有，不发请求），以及公开的 song/detail 接口
// （只在 DOM 也没给出东西时才用）。两条都只走**补推** —— 换歌那一次的首次载荷里
// 只放「按 id 认人」的来源，因为切歌一瞬播放条上挂的还是上一首的内容（见 main.js）。
playingSongBroken = true;
delete window.mdCoverDominantColor;
selectorResults.set('#page_pc_mini_bar', []);
selectorResults.set('[class*="DefaultBarWrapper"]', []);

const TRACK_SEL = '[class*="songPlayInfo"]';

// (1) DOM 命中：当场就有歌名，**不发**详情请求
selectorResults.set(TRACK_SEL, [songPlayInfo('夜色漫过天际线', '某位歌手')]);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:12.00]首句很远' } } };
skyHost.posts.length = 0;
detailRequests.length = 0;
await requestLyrics(6001);
const domFirst = postsTo('/lyrics')[0]?.body ?? {};
ok('首次载荷里不带 DOM 来的歌名（切歌一瞬它可能是上一首的）',
  !domFirst.title, JSON.stringify(domFirst));
ok('歌名随后补推上来', await until('补推歌名',
  () => postsTo('/lyrics').at(-1)?.body?.title === '夜色漫过天际线', 4000), '');
const domPush = postsTo('/lyrics').at(-1)?.body ?? {};
eq('歌手也一起补上', domPush.artist, '某位歌手');
eq('补推的是同一份歌词（渲染器靠这个只换元数据，不重建行）',
  domPush.raw?.lrc, '[00:12.00]首句很远');
ok('补推不带位置（免得把页面正在走的时钟打回去）',
  !('positionMs' in domPush), JSON.stringify(domPush));
eq('DOM 命中时不发详情请求', detailRequests.length, 0);

// (2) 不刷屏：一秒一次的轮询对同一份元数据只推一次
const afterDom = postsTo('/lyrics').length;
await sleep(2500);
eq('同一份元数据不会被轮询反复推', postsTo('/lyrics').length, afterDom);

// (3) DOM 没命中 → 退回详情接口，拿到歌名后再补推一次
selectorResults.set(TRACK_SEL, []);
songDetails.set('6101', {
  name: '接口给的歌名',
  artists: [{ name: '甲' }, { name: '乙' }],
  album: { picUrl: 'https://p1.music.126.net/api.jpg' },
});
lyricBody = { code: 200, data: { lrc: { lyric: '[00:08.00]另一首' } } };
skyHost.posts.length = 0;
detailRequests.length = 0;
await requestLyrics(6101);
eq('没有 DOM 时按 id 发一次详情请求', detailRequests, ['6101']);
ok('详情带回来的歌名补推上去', await until('详情补推',
  () => postsTo('/lyrics').at(-1)?.body?.title === '接口给的歌名', 4000), '');
const apiPush = postsTo('/lyrics').at(-1)?.body ?? {};
eq('多个歌手按老规矩拼在一起', apiPush.artist, '甲 / 乙');
eq('还是同一份歌词', apiPush.raw?.lrc, '[00:08.00]另一首');
eq('只问了一次（缓存挡住了后面对同一首的追问）', detailRequests.length, 1);

// (4) 详情接口返回了空壳（查不到这首歌）时什么都不推 —— 卡片就只是不出现
songDetails.delete('6101');
selectorResults.set(TRACK_SEL, []);
lyricBody = { code: 200, data: { lrc: { lyric: '[00:08.00]查不到' } } };
skyHost.posts.length = 0;
await requestLyrics(6201);
await settle(8);
eq('查不到歌名时只推了换歌那一次', postsTo('/lyrics').length, 1);
ok('查不到时也没有歌名', !postsTo('/lyrics')[0]?.body?.title, JSON.stringify(postsTo('/lyrics')[0]?.body));

// 收尾：把假 DOM 清干净，免得后面的用例被这个每秒钟的看护插进额外推送
selectorResults.set(TRACK_SEL, []);
playingSongBroken = false;

// ── 6. onProcessLyrics 钩子 ───────────────────────────────
// 插件挂在 window.onProcessLyrics 上，自己收一份，同时必须把原函数原样调下去。
skyHost.posts.length = 0;
const hookRet = window.onProcessLyrics({ lrc: { lyric: '[00:01.00]来自钩子' } }, 777);
eq('原钩子照旧被调用', hookPassThrough, [777]);
eq('原钩子的返回值原样传出去', hookRet, 'original-ret');
await until('钩子里拿到的歌词也推了', () => postsTo('/lyrics').length === 1);
eq('推的是钩子给的那份', postsTo('/lyrics')[0]?.body?.raw?.lrc, '[00:01.00]来自钩子');

// ── 7. 设置面板 ───────────────────────────────────────────
const panel = pluginEventHandlers.config?.();
ok('注册了设置面板（框架把它塞进插件管理页）', !!panel && panel.tagName === 'div');

const input = findDeep(panel, (el) => el.tagName === 'input');
ok('面板上有宿主路径输入框', !!input);
eq('输入框初值为空（留空即自动寻址）', input?.value, '');
ok('输入框有自动寻址占位提示', String(input?.placeholder ?? '').includes('自动'));

const save = findDeep(panel, (el) => el.tagName === 'button' && el.textContent === '保存');
ok('面板上有保存按钮', !!save);
input.value = 'D:\\Other\\overlay.exe';
save?.onclick?.();
eq('保存写进了插件配置', config.get('exePath'), 'D:\\Other\\overlay.exe');
eq('保存按钮给了反馈', save?.textContent, '已保存');

// 面板的颜色必须全部跟着插件管理页自己的主题走，一个写死的色值都不许有。
// 回归：面板根上原先是 color:var(--bncm-fg,#ddd) —— 那个变量框架里根本没有，于是
// 永远落到 #ddd 这个浅灰兜底；用户把网易云切成亮色主题之后，整页的字都是浅灰的，
// 根本看不见。控件底写死的深色（#2a2a2a / #3a3a3a）是同一个病：亮色主题下成了
// 深底深字（表单控件不继承 color，所以那几处还得显式写 color:inherit）。
const hardcoded = (el) => (el?.style?.cssText ?? '').match(/#[0-9a-f]{3,8}|--bncm-/gi) ?? [];
// 取色方案下拉：下面那一段（7c）要试它，先在这里取出来，顺手也纳入颜色检查。
const schemeSel = findDeep(panel, (el) => el.tagName === 'select');
for (const [what, el] of [['面板根', panel], ['路径输入框', input], ['保存按钮', save],
  ['取色方案下拉', schemeSel]]) {
  eq(`${what}上没有写死的颜色`, hardcoded(el), []);
}

// 商店上架准则第 5 项：显著的源码仓库与问题反馈入口（走 betterncm.ncm.openUrl）
const repoBtn = findDeep(panel, (el) => el.tagName === 'button' && el.textContent === '源代码仓库（GitHub）');
const issuesBtn = findDeep(panel, (el) => el.tagName === 'button' && el.textContent === '问题反馈（GitHub Issues）');
ok('面板上有源代码仓库按钮', !!repoBtn);
ok('面板上有问题反馈按钮', !!issuesBtn);
eq('源代码仓库按钮上没有写死的颜色', hardcoded(repoBtn), []);
eq('问题反馈按钮上没有写死的颜色', hardcoded(issuesBtn), []);
openedUrls.length = 0;
repoBtn?.onclick?.();
issuesBtn?.onclick?.();
eq('点击按钮通过 openUrl 打开仓库与 Issues', openedUrls, [
  'https://github.com/lemonno2333/skyline-lyric',
  'https://github.com/lemonno2333/skyline-lyric/issues',
]);

const launch = findDeep(panel, (el) => el.tagName === 'button' && el.textContent === '启动天际屏');
ok('面板上有手动启动按钮', !!launch);
launch?.onclick?.();
await until('手动启动时认出宿主已经在跑', () => launch?.textContent === `已启动（端口 ${skyHost.port}）`);

// ── 7b. 字号滑块与时间轴开关 ──────────────────────────────
// 这两项都**必须**经过宿主：settings 消息是宿主推给歌词页的（它读自己的
// settings.ini），插件的 setConfig 只写 localStorage，到不了那个页面。
// 所以两边都要看：本地存了一份（滑块下次有初值），也 POST 给了宿主（真正生效）。
const slider = findDeep(panel, (el) => el.tagName === 'input' && el.name === 'currentFontSize');
ok('面板上有字号滑块', !!slider);
eq('滑块范围是 16~140，与宿主 /settings 的夹取范围一致',
  [slider?.min, slider?.max], ['16', '140']);
eq('滑块初值取本地缓存', slider?.value, '58');

skyHost.posts.length = 0;
slider.value = '90';
slider.oninput?.();
await until('字号推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是新字号', postsTo('/settings')[0]?.body.currentFontSize, 90);
eq('带着令牌', postsTo('/settings')[0]?.headers['x-skyline-token'], skyHost.token);
eq('本地也存了一份（下次打开面板滑块有初值）', config.get('currentFontSize'), 90);

// 时间轴开关：默认跟逐字数据，去掉就退回 lrc 的行时间
const timeBox = checkByLabel(panel, '歌词时间轴跟随逐字数据')?.children
  ?.find((c) => c.tagName === 'input');
ok('面板上有时间轴开关', !!timeBox);
eq('默认勾上（跟逐字数据那条轴）', timeBox?.checked, true);

skyHost.posts.length = 0;
timeBox.checked = false;
timeBox.onchange?.();
await until('时间轴开关推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是 false', postsTo('/settings')[0]?.body.preferWordTiming, false);
eq('本地也存了一份', config.get('preferWordTiming'), false);

// ── 7c. 歌词取色方案（浅 / 深）────────────────────────────
// MyT 从同一个封面种子里生成两套调色板，取哪一套是**插件自己**定得了的事（见
// paletteFromTheme），所以这一项只存本地、不用惊动宿主 —— 与上面那两项正好相反。
// 改完得立刻重推一次颜色，否则要等下一首歌才换。
ok('面板上有取色方案下拉', !!schemeSel);
eq('两个选项就是 MyT 的两套', schemeSel?.children.map((o) => o.value), ['dark', 'light']);
// 文案说的是**取出来的字色**：`dark` 那套取自暗色 scheme 的 primary（tone 80），画出来
// 是亮而柔的字。写「暗色 / 亮色」会被读成字体颜色的深浅，正好反过来。
eq('选项文案说的是字体颜色的浅深，不是主题的明暗',
  schemeSel?.children.map((o) => o.textContent),
  ['浅色（字体颜色更亮，推荐）', '深色（字体颜色更深）']);
eq('默认浅色那一套（Material 对暗面的取法：tone 80）', schemeSel?.value, 'dark');

// 亮色那一套塞个值，切过去之后推的应该就是它。
// 这里**只 flush 微任务、不等定时器**：轮询是一秒一次，等它也能等到同样的结果，那就
// 分不出「立刻重推」和「下次轮询顺手捎上」了（同 5b 那条的处理）。
bodyStyle.setProperty('--md-dynamic-light-primary', 'rgb(20, 30, 40)');
skyHost.posts.length = 0;
schemeSel.value = 'light';
schemeSel.onchange?.();
await settle();
eq('切了方案就立刻重推颜色（不等下一次轮询）', postsTo('/lyrics')[0]?.body.accent, '#141e28');
eq('选中的方案存进了插件配置', config.get('accentScheme'), 'light');

// 再开一次面板，初值该来自刚才存下的那份配置（和上面的滑块同一个规矩）
const panelAgain = pluginEventHandlers.config?.();
eq('重开面板时初值是上次选的那个',
  findDeep(panelAgain, (el) => el.tagName === 'select')?.value, 'light');

// 收尾：清掉，别影响后面的用例（默认态就是「没设置过」）
bodyStyle.removeProperty('--md-dynamic-light-primary');
config.delete('accentScheme');

// ── 7d. 托盘菜单那几项也在设置页里 ─────────────────────────
// 这些项的权威在宿主那边（它读自己的 settings.ini），插件的 localStorage 到不了，
// 所以**只经由 HTTP**：初值 GET /settings，改动 POST /settings。这里既钉住它读到的
// 初值，也钉住它推出去的东西。
await until('设置页读到了宿主设置', () => !!checkByLabel(panel, '锁定桌面歌词'));

const alpha = findDeep(panel, (el) => el.tagName === 'input' && el.name === 'bgAlpha');
ok('面板上有面板不透明度滑块', !!alpha);
eq('滑块范围是 0~95，与宿主 SetBgAlpha 的夹取范围一致',
  [alpha?.min, alpha?.max], ['0', '95']);
eq('滑块初值来自宿主（插件本地一份都不存）', alpha?.value, '88');

skyHost.posts.length = 0;
alpha.value = '40';
alpha.oninput?.();
await until('不透明度推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是新不透明度', postsTo('/settings')[0]?.body.bgAlpha, 40);
eq('带着令牌', postsTo('/settings')[0]?.headers['x-skyline-token'], skyHost.token);

// 氛围字密度：背景里漂着的上几句残影最多留几块。0 是**有意义**的值（关掉字群），
// 所以这根滑块的 min 也是 0 —— 跟不透明度那根靠 min/max 区分不开，认人靠 name。
const density = findDeep(panel,
  (el) => el.tagName === 'input' && el.name === 'ambientMaxVisible');
ok('面板上有氛围字密度滑块', !!density);
eq('滑块范围是 0~30，与宿主 kMaxAmbientVisible 一致',
  [density?.min, density?.max], ['0', '30']);
eq('滑块初值来自宿主', density?.value, '14');

skyHost.posts.length = 0;
density.value = '6';
density.oninput?.();
await until('密度推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是新密度', postsTo('/settings')[0]?.body.ambientMaxVisible, 6);
eq('带着令牌', postsTo('/settings')[0]?.headers['x-skyline-token'], skyHost.token);

// 透明模式：推给宿主，并顺手把那根不透明度滑块禁掉 —— 背景板整个不画了，留着它
// 空转是骗人的。
const transparent = checkByLabel(panel, '透明模式')?.children
  ?.find((c) => c.tagName === 'input');
ok('面板上有透明模式开关', !!transparent);
eq('初值来自宿主（默认关）', transparent?.checked, false);
eq('没开透明时不透明度滑块可用', alpha?.disabled, false);

skyHost.posts.length = 0;
transparent.checked = true;
transparent.onchange?.();
await until('透明模式推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是 true', postsTo('/settings')[0]?.body.transparentBg, true);
eq('开了透明模式就不透明度滑块被禁用', alpha?.disabled, true);

transparent.checked = false;
transparent.onchange?.();
eq('关掉透明模式又恢复可用', alpha?.disabled, false);

for (const [label, key, initial] of [
  ['锁定桌面歌词', 'locked', false],
  ['隐藏网易云自带的桌面歌词', 'hideNative', true],
  ['全屏铺满主屏', 'fullscreen', false],
]) {
  const box = checkByLabel(panel, label);
  const input = box?.children?.find((c) => c.tagName === 'input');
  ok(`面板上有「${label}」开关`, !!input);
  eq(`「${label}」的初值来自宿主`, input?.checked, initial);
  skyHost.posts.length = 0;
  input.checked = !initial;
  input.onchange?.();
  await until(`「${label}」推给了宿主`, () => postsTo('/settings').length > 0);
  eq(`「${label}」推的是新值`, postsTo('/settings')[0]?.body[key], !initial);
}

// 动作按钮：与托盘右键菜单里那几个一一对应（宿主 RunCommand 认得这些名字）
const btnIn = (root, text) => findDeep(root, (el) => el.tagName === 'button'
  && el.textContent === text);
const cmdOf = (text) => btnIn(panel, text);
/** 点一个动作按钮，返回它发给宿主的命令名。 */
async function clickCommand(text) {
  skyHost.posts.length = 0;
  cmdOf(text)?.onclick?.();
  await until(`「${text}」发出命令`, () => postsTo('/command').length > 0);
  return postsTo('/command')[0]?.body?.name;
}

// 宿主说当前可见，所以按钮的字面是「隐藏悬浮窗」
eq('显示/隐藏按钮', await clickCommand('隐藏悬浮窗'), 'toggleVisible');
eq('重载页面按钮', await clickCommand('重载页面'), 'reload');
eq('打开错误日志按钮', await clickCommand('打开错误日志'), 'openLog');
eq('退出按钮', await clickCommand('退出悬浮窗'), 'quit');
eq('命令带着令牌', postsTo('/command')[0]?.headers['x-skyline-token'], skyHost.token);

// 老宿主（没有 GET /settings 这条路由）：整块藏起来并说明原因，而不是摆一堆点不动的开关
skyHost.settingsRoute = false;
const oldPanel = pluginEventHandlers.config?.();
await until('老宿主上给出了提示', () => {
  const miss = findDeep(oldPanel, (el) => typeof el.textContent === 'string'
    && el.textContent.includes('宿主未连接'));
  return !!miss;
});
ok('老宿主上没有任何宿主设置控件',
  !checkByLabel(oldPanel, '锁定桌面歌词') && !cmdOf('重载页面'), '');
eq('老宿主上不透明度滑块也不在',
  findDeep(oldPanel, (el) => el.tagName === 'input' && el.name === 'bgAlpha'), null);
skyHost.settingsRoute = true;

// 字号滑块与时间轴开关仍然在（老宿主也照常可用 —— 这两项本来就是本地 + POST 双写）
ok('老宿主上字号滑块照旧',
  !!findDeep(oldPanel, (el) => el.tagName === 'input' && el.name === 'currentFontSize'));

// 「启动天际屏」之后那一块要自己补上。
// 这是个真实的开场：用户刚把悬浮窗关掉、又在这一页把它启动起来，而这一块是在**启动
// 之前**画的（那时读不到宿主设置，只能显示提示）。不重画的话它会一直挂着那句话，
// 看着像启动没生效 —— 顺手把「老宿主换成了新宿主」也归到同一条路上。
btnIn(oldPanel, '启动天际屏')?.onclick?.();
await until('启动之后那一块补上了', () => !!checkByLabel(oldPanel, '锁定桌面歌词'), 4000);
ok('补上之后提示就没了',
  !findDeep(oldPanel, (el) => typeof el.textContent === 'string'
    && el.textContent.includes('宿主未连接')), '');

// ── 7e. 文字辉光与副歌词（第 2 / 7 项）────────────────────
// 这两项与上面那批同一个规矩：权威在宿主那边（它读自己的 settings.ini 再推给歌词页），
// 所以只经由 HTTP，本地一份都不存。
const glowSelEl = findDeep(panel, (el) => el.tagName === 'select' && el.name === 'glowPolarity');
ok('面板上有文字辉光明暗下拉', !!glowSelEl);
eq('两个选项就是暗色阴影与亮色辉光',
  glowSelEl?.children.map((o) => o.value), ['dark', 'light']);
eq('初值来自宿主', glowSelEl?.value, 'light');

skyHost.posts.length = 0;
glowSelEl.value = 'dark';
glowSelEl.onchange?.();
await until('辉光明暗推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是 dark', postsTo('/settings')[0]?.body.glowPolarity, 'dark');
eq('本地一份都不存', config.has('glowPolarity'), false);

const glowAlphaEl = findDeep(panel, (el) => el.tagName === 'input' && el.name === 'glowAlpha');
ok('面板上有文字辉光强度滑块', !!glowAlphaEl);
eq('范围 0~100，与宿主 POST /settings 的夹取范围一致',
  [glowAlphaEl?.min, glowAlphaEl?.max], ['0', '100']);
eq('强度初值也来自宿主', glowAlphaEl?.value, '30');
skyHost.posts.length = 0;
glowAlphaEl.value = '80';
glowAlphaEl.oninput?.();
await until('辉光强度推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是新强度', postsTo('/settings')[0]?.body.glowAlpha, 80);

// 副歌词字号滑块：权威在宿主那边，只经由 HTTP
const secondaryFontEl = findDeep(panel, (el) => el.tagName === 'input' && el.name === 'secondaryFontSize');
ok('面板上有副歌词字号滑块', !!secondaryFontEl);
eq('副歌词字号范围 8~72', [secondaryFontEl?.min, secondaryFontEl?.max], ['8', '72']);
eq('副歌词字号初值来自宿主', secondaryFontEl?.value, '28');
skyHost.posts.length = 0;
secondaryFontEl.value = '32';
secondaryFontEl.oninput?.();
await until('副歌词字号推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是新副歌词字号', postsTo('/settings')[0]?.body.secondaryFontSize, 32);

// 副歌词开关：关掉之后译文那一行不显示（歌手不受影响 —— 歌名走的是合成歌名行，
// 它带的 subAlways 让歌手那一行不随这一项消失，这一层由渲染器的用例钉着）。
const transSwitch = checkByLabel(panel, '显示副歌词')?.children
  ?.find((c) => c.tagName === 'input');
ok('面板上有显示副歌词开关', !!transSwitch);
// 假宿主这一项给的是 false —— 开关要是自己写死「开」，这里就当场露馅
eq('初值来自宿主', transSwitch?.checked, false);
skyHost.posts.length = 0;
transSwitch.checked = true;
transSwitch.onchange?.();
await until('副歌词开关推给了宿主', () => postsTo('/settings').length > 0);
eq('推的是 true', postsTo('/settings')[0]?.body.showTranslation, true);

// ── 7f. 播放控制：宿主 → 插件的反向通道（第 4 项）──────────
// 工具栏上那三个按钮按在**宿主**那边，而能操作播放的只有插件（它在网易云的页面里）。
// 宿主把命令攒进队列，插件每 250ms 取一次（GET /control），取到就走一个两级梯子：
// 第 1 级是网易云内部的 dispatch，第 2 级是点它自己的按钮。每级的成败都进日志。
/** 造一个假的播放条。React 把 fiber 挂在 DOM 节点的 `__reactFiber$xxx` 上（后缀随机）。 */
const fakeBar = ({ dispatch = null, hotkey = null, buttons = [] } = {}) => {
  const el = { tagName: 'DIV', className: 'DefaultBarWrapper_x', children: buttons,
    parentElement: null };
  if (dispatch || hotkey) {
    el['__reactFiber$skyline'] = { memoizedProps: { dispatch, handleHotkey: hotkey }, return: null };
  }
  return el;
};
const dispatchCalls = [];
const hotkeyCalls = [];
const clickCalls = [];
const mkBtn = (w, h, label) => ({
  getBoundingClientRect: () => ({ width: w, height: h }), click: () => clickCalls.push(label),
});

// 第 1 级：从底部播放条顺着 fiber 找到 dispatch。它对应的正是网易云自己按钮点下去的
// 那个 action —— 语义一致，也不受按钮尺寸/位置改动的影响。
selectorResults.set('div[class*="DefaultBarWrapper"]',
  [fakeBar({ dispatch: (a) => dispatchCalls.push(a) })]);
skyHost.controlCmds.push('prev');
await until('命令被插件取走', () => dispatchCalls.length > 0, 4000);
eq('prev 走 react dispatch', dispatchCalls[0],
  { type: 'playing/jump2Track', payload: { flag: -1, type: 'call', triggerScene: 'miniBar' } });

dispatchCalls.length = 0;
skyHost.controlCmds.push('next');
await until('next 也被取走', () => dispatchCalls.length > 0, 4000);
eq('next 只差一个 flag', dispatchCalls[0]?.payload?.flag, 1);
eq('类型仍是 jump2Track', dispatchCalls[0]?.type, 'playing/jump2Track');

dispatchCalls.length = 0;
skyHost.controlCmds.push('playPause');
await until('playPause 也被取走', () => dispatchCalls.length > 0, 4000);
eq('playPause 走 switchResumeOrPause', dispatchCalls[0]?.type, 'playing/switchResumeOrPause');

// fiber 上能摸到网易云自己的热键处理函数时优先用它 —— 那是它给全局快捷键走的路。
dispatchCalls.length = 0;
selectorResults.set('div[class*="DefaultBarWrapper"]',
  [fakeBar({ hotkey: (k) => hotkeyCalls.push(k), dispatch: (a) => dispatchCalls.push(a) })]);
skyHost.controlCmds.push('playPause');
await until('热键那条路被走到', () => hotkeyCalls.length > 0, 4000);
eq('传的是网易云的热键名', hotkeyCalls[0], 'play_pause');
eq('有热键就不去碰 dispatch', dispatchCalls.length, 0);

// 第 2 级：fiber 里什么都没有时退到点它自己的按钮。按**尺寸**认 —— 40×40 是播放/暂停，
// 两侧小一圈的是上一曲 / 下一曲（NCM 3.1.x 实测）。
const barBtns = { tagName: 'DIV', className: 'cmd-space btns', parentElement: null,
  children: [mkBtn(24, 28, 'prev'), mkBtn(40, 40, 'play'), mkBtn(24, 28, 'next')] };
selectorResults.set('div[class*="DefaultBarWrapper"]', []);
selectorResults.set('.cmd-space.btns', [barBtns]);

skyHost.controlCmds.push('prev');
await until('退到 DOM 点击那一级', () => clickCalls.length > 0, 4000);
eq('点的是最左边那个小按钮（上一曲）', clickCalls[0], 'prev');

clickCalls.length = 0;
skyHost.controlCmds.push('next');
await until('next 也点了', () => clickCalls.length > 0, 4000);
eq('点的是最右边那个（下一曲）', clickCalls[0], 'next');

clickCalls.length = 0;
skyHost.controlCmds.push('playPause');
await until('playPause 也点了', () => clickCalls.length > 0, 4000);
eq('点的是 40×40 那个（播放/暂停）', clickCalls[0], 'play');

// 两级都不行：落一行日志就完事。按下去没反应，但日志里能看出该修哪一级 ——
// 下次重试那一遍（切歌时 DOM 正在重绘）也走完了，最后落这句。
selectorResults.set('div[class*="DefaultBarWrapper"]', []);
selectorResults.set('.cmd-space.btns', []);
skyHost.controlCmds.push('prev');
await until('落了一行失败日志',
  () => logged().includes('播放控制 prev 失败：react 里没找到 dispatch，DOM 里也没认出播放条'), 4000);

// 收尾：把假的播放条撤掉，别影响后面的用例
selectorResults.delete('div[class*="DefaultBarWrapper"]');
selectorResults.delete('.cmd-space.btns');

// ── 8. 宿主中途消失 ───────────────────────────────────────
// 关掉宿主之后进度不该再推（推也没人收），而且插件不能崩。
skyHost.running = false;
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')(12345, 30.0, 1);
await settle();
eq('宿主不在时不推', skyHost.posts.length, 0);
await until('连不上之后把它记进日志', () => logged().includes('POST /sync 失败'));
// 宿主没了之后，状态变化也不该再发请求
channelHandlers.get('audioplayer.onPlayState')(12345, 1);
await settle();
eq('宿主不在时状态也不推', skyHost.posts.length, 0);

// ── 9. 宿主断开后不自动拉起 ───────────────────────────────
// 插件现在仅响应明确的手动启动请求（设置页「启动天际屏」或原生桌面歌词按钮）。
const execBefore = skyHost.execCalls.length;
await sleep(2500);
eq('宿主断开后定期探测不会自动 exec', skyHost.execCalls.length, execBefore);

// ── 9b. 用户自己把宿主开起来时，插件要认得出来 ─────────────
skyHost.running = true;              // 用户手动开的
skyHost.posts.length = 0;
cmdOf('重载页面')?.onclick?.();        // 任何一条碰宿主的动作都会先探一次
await until('命令也发出去了（说明真的接上了）', () => postsTo('/command').length > 0, 4000);
eq('发的是 reload', postsTo('/command')[0]?.body?.name, 'reload');

// ── 9c. 宿主断开后点「启动天际屏」必须真能把它拉起来 ─────────
skyHost.running = false;             // 宿主退出，port.json 被它自己的退出路径删掉
skyHost.posts.length = 0;
channelHandlers.get('audioplayer.onPlayProgress')(12345, 31.0, 1);
await settle();                      // 推不动了，顺带把 host 清掉

const launchBtn = btnIn(panel, '启动天际屏');
const execBeforeManual = skyHost.execCalls.length;
launchBtn?.onclick?.();
await until('手动启动真的去 exec 了', () => skyHost.execCalls.length > execBeforeManual, 4000);
eq('拉起的是配置里的路径', skyHost.execCalls.at(-1), `"${config.get('exePath')}"`);
skyHost.running = true;              // 宿主起来了：port.json 与健康检查重新有效
await until('按钮报出了端口', () => launchBtn?.textContent?.startsWith('已启动'), 4000);
eq('报的是宿主的端口', launchBtn?.textContent, `已启动（端口 ${skyHost.port}）`);

// ── 9d. 接管网易云原生桌面歌词按钮 ─────────────────────────
const clickHooks = docListeners.get('click') ?? [];
ok('已安装原生桌面歌词按钮点击钩子', clickHooks.length > 0);
const nativeBtn = makeEl('button');
nativeBtn.matches = (sel) => sel.includes('button');
nativeBtn.getAttribute = (attr) => (attr === 'title' ? '打开桌面歌词' : null);
nativeBtn.closest = (sel) => (sel.includes('.side') ? { closest: () => null } : null);
const makeClickEvent = (target) => {
  const ev = {
    target,
    prevented: false,
    stopped: false,
    immediateStopped: false,
    composedPath: () => [target],
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.immediateStopped = true; },
  };
  return ev;
};

// 宿主在线时点击 -> 发送 quit 命令
skyHost.running = true;
skyHost.posts.length = 0;
const evQuit = makeClickEvent(nativeBtn);
for (const fn of clickHooks) fn(evQuit);
ok('拦截了原生按钮默认点击事件', evQuit.prevented && evQuit.stopped && evQuit.immediateStopped);
await until('在线时点击发送 quit 命令', () => postsTo('/command').some((p) => p.body?.name === 'quit'), 4000);

// 宿主离线时点击 -> 复用已释放的 overlay.exe，不重复解压
skyHost.running = false;
config.delete('exePath');
await sleep(300);
const unzipBeforeNative = unzipCalls.length;
const execBeforeNative = skyHost.execCalls.length;
const evStart = makeClickEvent(nativeBtn);
for (const fn of clickHooks) fn(evStart);
await until('离线时点击原生按钮拉起宿主', () => skyHost.execCalls.length > execBeforeNative, 4000);
eq('已释放时不再重复解压 overlay.zip', unzipCalls.length, unzipBeforeNative);
eq('原生按钮复用版本化运行目录中的 overlay.exe', skyHost.execCalls.at(-1), `"${RUNTIME_EXE}"`);
skyHost.running = true;
await until('原生按钮启动完成', () => skyHost.posts.length >= 0, 500);
await sleep(350);

// ── 9e. 方案 C 兜底寻址与全部缺失错误日志 ───────────────────
const fallbackPluginExe = 'C:\\betterncm\\plugins_runtime\\skyline-lyric\\overlay\\overlay.exe';
const fallbackDataExe = 'C:\\betterncm\\skyline-overlay\\overlay.exe';
skyHost.running = false;
fsPaths.clear();
fsPaths.add(normPath(fallbackPluginExe));
const execBeforePluginDir = skyHost.execCalls.length;
launchBtn?.onclick?.();
await until('无 overlay.zip 时回退到插件目录 overlay/overlay.exe',
  () => skyHost.execCalls.length > execBeforePluginDir, 4000);
eq('插件目录兜底路径正确', skyHost.execCalls.at(-1), `"${fallbackPluginExe}"`);

fsPaths.clear();
fsPaths.add(normPath(fallbackDataExe));
const execBeforeDataDir = skyHost.execCalls.length;
launchBtn?.onclick?.();
await until('回退到数据目录 skyline-overlay/overlay.exe',
  () => skyHost.execCalls.length > execBeforeDataDir, 4000);
eq('数据目录兜底路径正确', skyHost.execCalls.at(-1), `"${fallbackDataExe}"`);

fsPaths.clear();
const execBeforeMissing = skyHost.execCalls.length;
launchBtn?.onclick?.();
await until('所有候选均不存在时写错误日志',
  () => logged().includes('找不到天际屏宿主程序'), 4000);
eq('找不到宿主时不调用 exec', skyHost.execCalls.length, execBeforeMissing);
skyHost.running = true;
await settle(8);

// ── 9f. 原生按钮接管开关与误拦防护 ─────────────────────────
const playlistBtn = makeEl('button');
playlistBtn.matches = (sel) => sel.includes('button');
playlistBtn.getAttribute = (attr) => (attr === 'title' ? '播放列表' : null);
playlistBtn.closest = (sel) => (sel.includes('.side') ? { closest: () => null } : null);
const evPlaylist = makeClickEvent(playlistBtn);
for (const fn of clickHooks) fn(evPlaylist);
eq('非歌词按钮（如播放列表）不会被误拦截', evPlaylist.prevented, false);

const hookBox = checkByLabel(panel, '接管网易云原生桌面歌词按钮')?.children
  ?.find((c) => c.tagName === 'input');
ok('面板上有接管原生桌面歌词按钮开关', !!hookBox);
eq('接管开关默认开启', hookBox?.checked, true);
hookBox.checked = false;
hookBox.onchange?.();
eq('关闭开关写入配置', config.get('hookNativeLyricsBtn'), false);
const evDisabled = makeClickEvent(nativeBtn);
for (const fn of clickHooks) fn(evDisabled);
eq('关闭接管后点击原生按钮不再拦截', evDisabled.prevented, false);
hookBox.checked = true;
hookBox.onchange?.();
eq('重新开启开关恢复拦截配置', config.get('hookNativeLyricsBtn'), true);

// ── 9g. channel.registerCall 多播链式包装与自定义 exePath 校验 ─
const externalProgress = [];
channel.registerCall('audioplayer.onPlayProgress', (id, sec) => {
  externalProgress.push([id, sec]);
});
channelHandlers.get('audioplayer.onPlayProgress')('99999_TEST', 42.5, 1);
await settle();
eq('其他插件注册的 onPlayProgress 回调不会被吞掉', externalProgress, [['99999_TEST', 42.5]]);

// 自定义非法 exePath（含引号 / 非 .exe）必须被拦截，绝不传给 betterncm.app.exec
skyHost.running = false;
const execBeforeBad = skyHost.execCalls.length;
config.set('exePath', 'C:\\evil.exe" --arg');
launchBtn?.onclick?.();
await until('非法自定义 exePath 写入错误日志', () => logged().includes('自定义宿主路径无效'), 4000);
eq('包含引号的自定义路径不调用 exec', skyHost.execCalls.length, execBeforeBad);

config.set('exePath', 'C:\\not-an-exe.bat');
launchBtn?.onclick?.();
await settle(8);
eq('非 .exe 后缀的自定义路径不调用 exec', skyHost.execCalls.length, execBeforeBad);
config.delete('exePath');
skyHost.running = true;
await settle(8);

console.log = realLog;
report();
