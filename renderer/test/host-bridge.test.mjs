// 宿主消息桥测试。
//   node test/host-bridge.test.mjs
//
// 桥是插件与渲染器之间唯一的接口，payload 形状有两路来源：
//   * lines —— 已经排好的行数组（自检脚本、调试工具）
//   * raw   —— 网易云的原始歌词文本（BetterNCM 插件）
// 插件那条路走的是 raw，所以它必须在这里被钉住。

import { JSDOM } from 'jsdom';
import { eq, ok, report } from './harness.mjs';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
global.window = dom.window;
global.document = dom.window.document;

const { connectHost } = await import('../host-bridge.js');

// ── 假 WebView2 ──────────────────────────────────────────
const messageHandlers = [];
const posted = [];
dom.window.chrome = {
  webview: {
    addEventListener: (type, fn) => { if (type === 'message') messageHandlers.push(fn); },
    postMessage: (m) => posted.push(m),
  },
};

// ── 假渲染器 ─────────────────────────────────────────────
const calls = [];
/** setTrack 单独记一笔：绝大多数断言只关心「有没有重建行 / 有没有动位置」，
 *  歌名混进 calls 会把那些顺序断言冲乱。 */
const tracks = [];
const secondaries = [];
const settingsSeen = [];
const sky = {
  s: {},
  rescales: 0,
  // 桥通过 applySettings 改设置（内部带一次重算，见 skyline.js）
  applySettings(patch) { Object.assign(this.s, patch); this.rescales += 1; },
  setLyrics: (p) => calls.push(['setLyrics', p]),
  setTrack: (t) => tracks.push(t),
  setPosition: (p, playing) => calls.push(['setPosition', p, playing]),
  applyAccent: (c) => calls.push(['applyAccent', c]),
  applySecondary: (c) => secondaries.push(c),
  setToolbarHeight: (h) => calls.push(['setToolbarHeight', h]),
};

const bridge = connectHost(sky, { onSettings: (p) => settingsSeen.push(p) });
ok('桥已连接', bridge.available === true);
eq('连接后立刻上报 ready', posted, [{ type: 'ready' }]);

/** 派发一条宿主消息。桥内部每收一条都 console.log，这里静音以免淹没断言。 */
function send(msg) {
  const real = console.log;
  console.log = () => {};
  try {
    for (const fn of messageHandlers) fn({ data: msg });
  } finally {
    console.log = real;
  }
}
const last = () => calls[calls.length - 1];

// ── lines 路（原样透传）───────────────────────────────────
calls.length = 0;
const LINES = [{ time: 0, duration: 3000, text: '甲' }];
send({ type: 'lyrics', payload: { title: 'T', positionMs: 1200, playing: true, lines: LINES } });
eq('lines 原样交给渲染器', calls[0], ['setLyrics', { lines: LINES }]);
eq('同一份 payload 里的位置也生效', calls[1], ['setPosition', 1200, true]);

// ── raw 路（插件走这条）───────────────────────────────────
// 载荷是插件 extractRaw() 之后的样子：{lrc, yrc, tlyric} 三份都是字符串。
calls.length = 0;
send({
  type: 'lyrics',
  payload: {
    title: 'raw',
    positionMs: 500,
    playing: false,
    raw: {
      lrc: '[00:01.00]第一行\n[00:05.00]第二行',
      yrc: '[1000,900](1000,300,0)第(1300,300,0)一(1600,300,0)行',
      tlyric: '[00:01.00]first',
    },
  },
});
const built = calls[0]?.[1]?.lines;
eq('raw 在页面这边解析成行', built?.map((l) => l.text), ['第一行', '第二行']);
eq('译文也一并解析出来', built?.[0]?.translation, 'first');
eq('逐字挂到了对应行', built?.[0]?.words?.map((w) => w.text), ['第', '一', '行']);
eq('raw 路同样带位置', calls[1], ['setPosition', 500, false]);

// 同一份歌词重推 —— 插件补推主题色时就是这么干的（Material You Theme 的颜色算得比
// 歌词慢一步，见 plugin/main.js 的 pushAccentIfChanged）。这时**只换颜色**：不重建
// 行、不碰位置。重建会让正在走的时钟被上面「没有位置就归零」那条分支打回去，为了
// 换个颜色付这个代价不值当。
calls.length = 0;
send({
  type: 'lyrics',
  payload: {
    accent: '#3b7bef',
    raw: {
      lrc: '[00:01.00]第一行\n[00:05.00]第二行',
      yrc: '[1000,900](1000,300,0)第(1300,300,0)一(1600,300,0)行',
      tlyric: '[00:01.00]first',
    },
  },
});
eq('同一份歌词重推时只换颜色（不重建行、不动位置）', calls, [['applyAccent', '#3b7bef']]);

// ── 歌名/歌手（合成歌名行用，第 5 项）──────────────────────
// 插件是「变哪项带哪项」地补推：详情接口比歌词慢一步，歌名往往是**同一份歌词**再推
// 一次时才带上来的。所以同一份歌词的补推不只是换颜色，还可能带着元数据。
tracks.length = 0;
calls.length = 0;
send({
  type: 'lyrics',
  payload: { title: '夜色漫过天际线', raw: {
    lrc: '[00:01.00]第一行\n[00:05.00]第二行',
    yrc: '[1000,900](1000,300,0)第(1300,300,0)一(1600,300,0)行',
    tlyric: '[00:01.00]first',
  } },
});
eq('同一份歌词补推歌名：仍然不重建行、不动位置', calls, []);
eq('只应用给到的那一项（没给的歌手不能当成清空）', tracks, [{ title: '夜色漫过天际线' }]);

// 换歌那一次是**整体重设**：缺的字段就是清空，否则屏幕上会留着上一首的歌名
calls.length = 0;
tracks.length = 0;
send({ type: 'lyrics', payload: { title: '新歌', artist: '甲 / 乙', raw: { lrc: '[00:01.00]丙' } } });
eq('新歌词带上歌名与歌手', tracks, [{ title: '新歌', artist: '甲 / 乙' }]);
ok('新歌词照旧重建了行', calls[0]?.[0] === 'setLyrics', JSON.stringify(calls));

calls.length = 0;
tracks.length = 0;
send({ type: 'lyrics', payload: { raw: { lrc: '[00:01.00]丁' } } });
eq('没带歌名时按清空处理（不留上一首的）', tracks, [{ title: null, artist: null }]);

// ── secondary role（预览行主题色）──────────────────────────
secondaries.length = 0;
calls.length = 0;
send({ type: 'lyrics', payload: { secondary: '#aabbcc', raw: { lrc: '[00:01.00]带副色' } } });
eq('新歌词带 secondary 时原样应用', secondaries, ['#aabbcc']);

secondaries.length = 0;
calls.length = 0;
send({ type: 'lyrics', payload: { raw: { lrc: '[00:01.00]不带副色' } } });
eq('新歌词不带 secondary 时传 null 清空上一首颜色', secondaries, [null]);

secondaries.length = 0;
calls.length = 0;
send({ type: 'lyrics', payload: { secondary: '#112233', raw: { lrc: '[00:01.00]不带副色' } } });
eq('同一份歌词补推 secondary：不重建行、不动位置', calls, []);
eq('同一份歌词补推 secondary：只更新 secondary', secondaries, ['#112233']);

secondaries.length = 0;
calls.length = 0;
send({ type: 'lyrics', payload: { title: '仅改歌名', raw: { lrc: '[00:01.00]不带副色' } } });
eq('同一份歌词补推不带 secondary 时不调用 applySecondary', secondaries, []);

// 换了歌词却没带位置：必须从头开始走，不能沿用上一首的位置。
// 插件只在位置新鲜时才带 positionMs —— 切歌那一瞬它还是上一首的收尾值（实测 204s），
// 照用的话画面会停在「新歌里对应 204 秒的那一句」不动，正是用户报的现象。
calls.length = 0;
send({ type: 'lyrics', payload: { raw: { lrc: '[00:01.00]甲\n[00:05.00]乙' } } });
eq('没带位置的新歌词照旧上画面', calls[0]?.[0], 'setLyrics');
eq('位置归零并让它自己走（等下一次 sync 校准）', calls[1], ['setPosition', 0, true]);

// 反过来：无歌词的那一份不该动位置（画面本来就是空的，别把时钟也清了）
calls.length = 0;
send({ type: 'lyrics', payload: { raw: { lrc: '' } } });
eq('空歌词只清画面、不动位置', calls, [['setLyrics', { lines: [] }]]);

// raw 里什么都没有（网易云对无歌词的歌回 data:-400）时，应当把画面清掉，
// 而不是留着上一首的歌词。
calls.length = 0;
send({ type: 'lyrics', payload: { raw: {} } });
eq('raw 解析不出行时清空画面', calls, [['setLyrics', { lines: [] }]]);

// 两路同时在时以 lines 为准（自检脚本会同时带上，不能被 raw 抢走）
calls.length = 0;
send({ type: 'lyrics', payload: { lines: LINES, raw: { lrc: '[00:01.00]不该出现' } } });
eq('lines 优先于 raw', calls[0], ['setLyrics', { lines: LINES }]);

// 既没有 lines 也没有 raw：什么都不做，别把正在放的歌词擦掉
// （只有歌名、没有歌词的载荷就是这种 —— 卡片得跟着**歌词**走，不能自己冒出来）
calls.length = 0;
tracks.length = 0;
send({ type: 'lyrics', payload: { title: '空' } });
eq('两路都没有时不动画面', calls, []);
eq('两路都没有时也不动歌名', tracks, []);

// ── sync ─────────────────────────────────────────────────
calls.length = 0;
send({ type: 'sync', payload: { positionMs: 4321, playing: false } });
eq('sync 只更新位置', calls, [['setPosition', 4321, false]]);

// playing 缺省时按「在播」处理（渲染器要据此决定是否本地插值）
calls.length = 0;
send({ type: 'sync', payload: { positionMs: 10 } });
eq('playing 缺省为真', calls, [['setPosition', 10, true]]);

// 没有 positionMs 的 sync 不该把位置打回 0
calls.length = 0;
send({ type: 'sync', payload: { playing: true } });
eq('sync 缺 positionMs 时不动', calls, []);

// ── settings ─────────────────────────────────────────────
calls.length = 0;
settingsSeen.length = 0;
send({ type: 'settings', payload: { toolbarHeight: 36, bgAlpha: 0.5, nextOpacity: 0.4, locked: true } });
eq('工具栏高度推给渲染器', calls[0], ['setToolbarHeight', 36]);
eq('白名单里的键直接改渲染器设置', sky.s.nextOpacity, 0.4);
ok('不在白名单里的键不会被塞进设置', !('locked' in sky.s), JSON.stringify(sky.s));
eq('整份设置也交给外层（工具栏形态由它决定）', settingsSeen[0].locked, true);
// 字号/留白/间距都是渲染器从设置里**现取**的，不重算就完全不生效 ——
// 表现是「拖了滑块，字纹丝不动」。以前这里只往 sky.s 里塞值，没有重算。
eq('改设置让渲染器重算了一次尺寸', sky.rescales, 1);

// 透明模式下的文字辉光（第 2 项）与副歌词开关（第 7 项）也要收得下：宿主推来的这两项
// 落在 PASSTHROUGH 之外的话，设置页里拖了滑块页面纹丝不动。
calls.length = 0;
settingsSeen.length = 0;
sky.rescales = 0;
send({ type: 'settings', payload: {
  glowPolarity: 'light', glowAlpha: 80, showTranslation: false, transparentBg: true,
} });
eq('辉光的明暗进了渲染器设置', sky.s.glowPolarity, 'light');
eq('辉光的浓度进了渲染器设置', sky.s.glowAlpha, 80);
eq('副歌词开关进了渲染器设置', sky.s.showTranslation, false);
eq('透明模式开关进了渲染器设置', sky.s.transparentBg, true);
eq('推这两项同样会重算一次', sky.rescales, 1);

// ── 时间轴开关要立刻重解析 ────────────────────────────────
// 「行时间取逐字数据」是要现场校正的开关（见 lyric-format.js）：改完必须拿缓存下来的
// 原始歌词**立刻**重来一遍 —— 等换歌才生效的话，就没法一眼比对两条时间轴哪条对。
calls.length = 0;
send({ type: 'lyrics', payload: { raw: {
  lrc: '[00:17.00]甲',
  yrc: '[18270,3070](18270,110,0)甲',
} } });
eq('默认按逐字数据取行时间', calls[0][1].lines[0].time, 18270);

calls.length = 0;
send({ type: 'settings', payload: { preferWordTiming: false } });
eq('关掉开关后立刻重解析（不用等换歌）', calls[0]?.[0], 'setLyrics');
eq('行时间退回 lrc', calls[0][1].lines[0].time, 17000);
eq('开关本身也记进了渲染器设置', sky.s.preferWordTiming, false);

calls.length = 0;
send({ type: 'settings', payload: { preferWordTiming: true } });
eq('打开开关同样立刻重解析', calls[0][1].lines[0].time, 18270);

// 没收到过 raw（走 lines 路）时改开关不该凭空造出歌词
calls.length = 0;
send({ type: 'lyrics', payload: { lines: LINES } });
calls.length = 0;
send({ type: 'settings', payload: { preferWordTiming: false } });
eq('没有原始歌词可重解析时不动画面', calls.filter((c) => c[0] === 'setLyrics'), []);

// ── clear ────────────────────────────────────────────────
calls.length = 0;
tracks.length = 0;
send({ type: 'clear' });
eq('clear 清空歌词', calls[0], ['setLyrics', { lines: [] }]);
// 歌名也要清：合成歌名行是从 track 现算的，只清歌词的话它会自己留下来 ——
// 屏幕上就成了「一首没有词、却一直挂着上一首歌名」的歌
eq('clear 同时清掉歌名/歌手', tracks, [{ title: null, artist: null }]);

// ── 非宿主环境 ────────────────────────────────────────────
// 浏览器里打开调试页时没有 window.chrome.webview，桥必须安静地退场。
const bare = new JSDOM('<!doctype html><body></body>').window;
const savedChrome = dom.window.chrome;
delete dom.window.chrome;
global.window = dom.window;
const quiet = connectHost(sky, {});
eq('没有 WebView2 时不报错、不发送', quiet.available, false);
eq('退场后的 send 是空操作', quiet.send({ type: 'x' }) === undefined, true);
dom.window.chrome = savedChrome;

report();
