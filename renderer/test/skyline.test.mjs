// 渲染引擎测试。
//   node test/skyline.test.mjs
//
// 分两部分：
//   1. 纯函数（PRNG / 碎片切分 / 时长推导）—— 不需要 DOM
//   2. 引擎行为 —— 用 jsdom 真跑一遍换行、逐字、seek、resize
//
// jsdom 里 offsetHeight 恒为 0，布局量不出来；引擎对此有兜底，所以断言只覆盖
// 结构与时序，不涉及真实尺寸。

import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { eq, near, ok, report } from './harness.mjs';

// ── 1. 纯函数 ────────────────────────────────────────────
const { SkylineLyrics, unit, mixed, lyricFragments, pickFragments, entranceDuration, GROWTH,
  buildTitleLine, cleanTrackText } = await import('../skyline.js');

ok('同种子给出同结果（否则字块属性会每帧乱跳）', unit(12345n) === unit(12345n));
ok('不同种子给出不同结果', unit(1n) !== unit(2n));
ok('unit 落在 [0,1)', [...Array(500).keys()].every((i) => {
  const v = unit(BigInt(i) * 0x9e3779b97f4a7c15n);
  return v >= 0 && v < 1;
}));
eq('mixed 截断到 64 位', mixed((1n << 64n) + 7n), mixed(7n));

const mean = [...Array(1000).keys()]
  .reduce((a, i) => a + unit(BigInt(i + 1) * 0x9e3779b97f4a7c15n), 0) / 1000;
ok(`分布大致均匀（均值 ${mean.toFixed(3)}）`, Math.abs(mean - 0.5) < 0.05);

eq('中文按定长切块', lyricFragments('夜色漫过天际线', 4), ['夜色漫过', '天际线']);
eq('标点被丢弃', lyricFragments('你好，世界', 4), ['你好', '世界']);
eq('英文按完整单词保留', lyricFragments('hello world', 4), ['hello', 'world']);
eq('英文撇号缩写不断开', lyricFragments("don't stop", 4), ["don't", 'stop']);
eq('空行不产生碎片', lyricFragments('', 4), []);
eq('纯标点不产生碎片', lyricFragments('，。！', 4), []);
eq('maxChars=1 即逐字', lyricFragments('甲乙丙', 1), ['甲', '乙', '丙']);
// 符号按单个字素保留，不当分隔符
eq('符号按单个字素保留', lyricFragments('♪♪', 4), ['♪', '♪']);

eq('碎片不超上限时原样返回', pickFragments(['a', 'b'], 4), ['a', 'b']);
eq('碎片超上限时均匀取样（而非取前 N 个）',
  pickFragments(['a', 'b', 'c', 'd', 'e', 'f'], 3), ['a', 'c', 'e']);
eq('取样不越界', pickFragments(['a', 'b', 'c'], 2), ['a', 'b']);

// 这条曾经挂过：入参是毫秒、min/max 是秒，不换算的话结果恒等于上限，
// 「快歌动画收紧」会完全失效。
eq('无下一行时用兜底值', entranceDuration(0, 0.65, 0.08, 0.82, 0.82), 0.82);
near('600ms 间隔 → 0.39s', entranceDuration(600, 0.65, 0.08, 0.82, 0.82), 0.39);
eq('长间隔被上限截断', entranceDuration(5000, 0.65, 0.08, 0.82, 0.82), 0.82);
eq('短间隔被下限截断', entranceDuration(20, 0.65, 0.08, 0.82, 0.82), 0.08);
eq('NaN 走兜底', entranceDuration(NaN, 0.65, 0.08, 0.82, 0.82), 0.82);
ok('快歌的过渡确实比慢歌短',
  entranceDuration(800, 0.65, 0.08, 0.82, 0.82) < entranceDuration(4000, 0.65, 0.08, 0.82, 0.82));

// 歌名/歌手是从页面 DOM 上扒下来的：网易云给长歌名套跑马灯，里面带换行与全角空格，
// 原样塞进歌词行会多出一截空白。
eq('歌名里的换行与多余空白压成一个空格',
  cleanTrackText(' 夜色漫过\n天际线 '), '夜色漫过 天际线');
eq('不是字符串一律当空', [cleanTrackText(null), cleanTrackText(undefined), cleanTrackText(7)],
  ['', '', '']);

// 合成歌名行（第 5 项）：歌名占主歌词位、歌手是下面那行小字，真正的歌词在后面等着。
// 它是**一行歌词**，不是另画的一块浮层 —— 所以字段照歌词行的来。
const titleLine = buildTitleLine({ title: ' 夜色漫过\n天际线 ', artist: '某位歌手' });
eq('行时间排在所有真实歌词之前', titleLine.time, -1);
eq('文本是清洗过的歌名', titleLine.text, '夜色漫过 天际线');
eq('歌手落在译文那个位置上', titleLine.translation, '某位歌手');
ok('带 synthetic（不喂氛围字群，否则歌名会在背景里一直漂）', titleLine.synthetic === true);
ok('带 subAlways（关掉副歌词时歌手仍然显示）', titleLine.subAlways === true);
eq('没有逐字数据，整行走', titleLine.words, []);
// 只有歌手没有歌名：屏幕上没什么可报的，不合成行
eq('没有歌名就不合成行', buildTitleLine({ artist: '某位歌手' }), null);
eq('空对象也不合成行', buildTitleLine(), null);
// 没给歌手时不该出现一个空的副行
eq('没有歌手就没有副行', buildTitleLine({ title: '只有歌名' }).translation, undefined);

eq('增长共四阶', GROWTH.length, 4);
ok('越老越大越糊越淡', GROWTH.every((g, i) => i === 0
  || (g.scale > GROWTH[i - 1].scale && g.blur > GROWTH[i - 1].blur
    && g.opacity < GROWTH[i - 1].opacity)));

// ── 2. 引擎行为（jsdom）─────────────────────────────────
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
global.window = dom.window;
global.document = dom.window.document;

// 可控时钟 + 手动 rAF：让「时间流逝」完全由测试决定，结果才可复现
let now = 0;
global.performance = { now: () => now };
let queue = new Map();
let rafId = 0;
global.requestAnimationFrame = (cb) => { queue.set(++rafId, cb); return rafId; };
global.cancelAnimationFrame = (id) => { queue.delete(id); };

/** 推进 ms 毫秒，逐帧（16ms）跑完这段时间。 */
function pump(ms, step = 16) {
  for (let i = 0; i < ms; i += step) {
    now += step;
    const batch = [...queue.values()];
    queue.clear();
    for (const cb of batch) cb(now);
  }
}

// 旧行的退场靠 setTimeout 移除，而同步测试里定时器不会触发，DOM 中会同时存在
// 多代 .sky-current。文档序最后的那个才是当前行。
const currentLine = () => [...document.querySelectorAll('.sky-current')].at(-1);

const LINES = [
  { time: 0, duration: 1000, text: '甲乙丙丁',
    words: [0, 1, 2, 3].map((i) => ({ time: i * 250, text: '甲乙丙丁'[i], duration: 250 })) },
  { time: 1000, duration: 1000, text: '戊己庚辛' },            // 无逐字 → 整行走，不拆 span
  { time: 2000, duration: 1000, text: '壬癸', translation: 'T2' },
  { time: 3000, duration: 1000, text: '子丑寅卯' },
  { time: 4000, duration: 1000, text: '辰巳午未' },
  { time: 5000, duration: 1000, text: '申酉戌亥' },
];

const sky = new SkylineLyrics(document.body, {});

const layers = ['.sky-bg', '.sky-glow', '.sky-vignette', '.sky-ambient', '.sky-central'];
ok('三层结构齐备', layers.every((c) => document.querySelector(c)), layers.join(' '));
ok('无歌词时主循环不报错', pump(200) === undefined);

sky.setLyrics({ lines: LINES });
pump(32);
eq('未开始播放时没有氛围字块', sky.ambient.items.length, 0);

sky.setPosition(0, true);
pump(100);
ok('第一行已渲染', !!currentLine());
ok('第一行文本正确', currentLine().textContent.startsWith('甲乙丙丁'),
  currentLine().textContent);
eq('有逐字数据时拆成 span', currentLine().querySelectorAll('.sky-word').length, 4);
ok('氛围字块已产生', sky.ambient.items.length > 0);

const liftY = (el) => {
  const m = /translateY\((-?[\d.]+)px\)/.exec(el?.style?.transform ?? '');
  return m ? Number(m[1]) : 0;
};

// 逐字上浮（MeloX 风格）：走到 600ms，已唱/正唱的甲(0)/乙(250)/丙(500) 均上浮，未到的丁(750) 仍为 0
sky.setPosition(600, true);
pump(50);
const words0 = [...currentLine().querySelectorAll('.sky-word')];
const [y0, y1, y2, y3] = words0.map(liftY);
ok('已唱与正唱的字上浮、未到的字不动',
  y0 < 0 && y1 < 0 && y2 < 0 && y3 === 0,
  words0.map((w) => `${w.textContent}:${liftY(w)}`).join(', '));
ok('更早唱完的字上浮幅度不小于刚起步的字',
  y0 <= y2 && y2 < 0,
  `甲:${y0}, 丙:${y2}`);

sky.setPosition(1100, true);
pump(80);
ok('已换到第 2 行', currentLine().textContent.startsWith('戊己庚辛'),
  currentLine().textContent);
// 没有 yrc 的行：整行一起走，**不再按行时长均分造伪逐字**。
// 这一条以前是反过来的（期望 4 个 span），是需求变更后有意翻的。
eq('无逐字的行不拆 span', currentLine().querySelectorAll('.sky-word').length, 0);
eq('无逐字的行文本仍然完整', currentLine().textContent, '戊己庚辛');

// ── 英文逐字的空格（回归）─────────────────────────────────
// 实测：英文歌词里预览行正常，**正在唱的那一句**所有空格都没了 —— 「Hello world」
// 显示成「Helloworld」。
//
// 原因是逐字单元整个进了 .sky-word，而它是 inline-block（逐字放大要一个能 transform
// 的盒子），行盒末尾的可折叠空白在 inline-block 内部会被丢掉；yrc 的空格正挂在词尾
// （"Hello "，见 lyric-format.js 的 parseYrc）。预览行走的是 line.text、没有 span，
// 所以只有当前行中招。现在空白由 _appendWord 铺在 span **外面**（行容器是
// white-space: normal，空白照常显示、也照旧提供折行机会）。
const enBox = document.createElement('div');
document.body.appendChild(enBox);
const enSky = new SkylineLyrics(enBox, {});
enSky.setLyrics({ lines: [
  { time: 0, duration: 1000, text: 'Hello world', words: [
    { time: 0, duration: 400, text: 'Hello ' },
    { time: 400, duration: 600, text: 'world' },
  ] },
  // 整个单元都是空白（数据里偶尔会多出这么一个 token）：它不该建 span，也不该让
  // updateWordProgress 在它身上取 style 崩掉。
  { time: 1000, duration: 1000, text: '甲 乙', words: [
    { time: 1000, duration: 400, text: '甲' },
    { time: 1400, duration: 100, text: ' ' },
    { time: 1500, duration: 500, text: '乙' },
  ] },
] });
enSky.setPosition(0, true);
pump(64);
const enLine = () => [...enBox.querySelectorAll('.sky-current')].at(-1);
eq('英文逐字行的空格没丢', enLine().textContent, 'Hello world');
eq('span 里只有字，空白留在外面',
  [...enLine().querySelectorAll('.sky-word')].map((s) => s.textContent), ['Hello', 'world']);
// 逐字上浮照旧：一个单元可能落在不止一个 span 上（词内夹空白时），也可能一个都没有
const enWordsStart = [...enLine().querySelectorAll('.sky-word')];
ok('开唱时第一个词上浮、第二个词未动',
  liftY(enWordsStart[0]) < 0 && liftY(enWordsStart[1]) === 0,
  enWordsStart.map((s) => `${s.textContent}:${liftY(s)}`).join(', '));
enSky.setPosition(450, true);
pump(64);
const enWordsMid = [...enLine().querySelectorAll('.sky-word')];
ok('第二个词照旧上浮', liftY(enWordsMid[1]) < 0,
  enWordsMid.map((s) => `${s.textContent}:${liftY(s)}`).join(', '));

enSky.setPosition(1600, true);
pump(64);
eq('纯空白 token 不建 span', [...enLine().querySelectorAll('.sky-word')]
  .map((s) => s.textContent), ['甲', '乙']);
eq('它那个空格照样显示出来', enLine().textContent, '甲 乙');
enSky.destroy();

// ── 旧行的退场方式（回归）─────────────────────────────────
// 这套效果里「文字怎么消失」是最显眼的部分。MeloX 的做法是：
//   旧行**放大**到 maximumPlaybackScale、变糊、上移、淡出，同时染成主题色。
// 曾经写成只上移+淡出（不放大、不变色），观感与原项目完全不同。
//
// 退场行是挂在 VStack 的 .background 里的一个**全新纯文本**元素（Swift 那边就是
// 一个新的 Text），所以它是 .sky-outgoing，不带逐字 span 也不带译文。
const ghost = document.querySelector('.sky-outgoing');
ok('换行后旧行仍在场（残影）', !!ghost);

if (ghost) {
  ok('旧行是放大着消散，不是缩小',
    /scale\((?!1\))[\d.]+\)/.test(ghost.style.transform)
      && parseFloat(/scale\(([\d.]+)\)/.exec(ghost.style.transform)?.[1] ?? '1') > 1,
    ghost.style.transform);
  ok('旧行被模糊', /blur\([\d.]+px\)/.test(ghost.style.filter), ghost.style.filter);
  eq('旧行已淡出', ghost.style.opacity, '0');
  ok('旧行是纯文本（不带逐字/译文）',
    !ghost.querySelector('.sky-word') && !ghost.querySelector('.sky-translation'),
    ghost.innerHTML);
  // 旧行要染成主题色 —— 曾经这里恒为白色
  const accentNormalized = ghost.style.color.replace(/\s/g, '');
  ok('旧行染成主题色（不是白色）',
    accentNormalized !== 'rgb(255,255,255)' && accentNormalized !== '#fff'
      && accentNormalized !== 'white' && accentNormalized !== '',
    ghost.style.color);
}

// 当前行落位后应当完全染上主题色，且过渡里包含 color
ok('当前行入场过渡包含 color 插值',
  currentLine().style.transition.includes('color'), currentLine().style.transition);
ok('当前行落位后为主题色（不是白色）',
  currentLine().style.color !== '#ffffff' && currentLine().style.color !== '',
  currentLine().style.color);
// ── 入场起点（回归）───────────────────────────────────────
// 新行不是凭空长出来的：它从**预览行此刻所在的位置**起步，更小、更淡、是白的，
// 再长大着升到中央。这几条必须同时成立，否则观感是「跳出来」而不是「升格」。
// 这里另起一个引擎，直接同步调 _advanceTo —— 起始状态是在 rAF 之前落下的，
// 用 pump 驱动就抓不到那一刻了。
const box = document.createElement('div');
document.body.appendChild(box);
const sky2 = new SkylineLyrics(box, {});
sky2.setLyrics({ lines: LINES });
sky2._advanceTo(0);   // 第一行：Swift 的 hasPresentedInitialLine，不播动画直接落位
sky2._advanceTo(1);   // 第二行：这一步只落起始状态，动画要等下一帧

const startEl = box.querySelector('.sky-current');
const startNext = box.querySelector('.sky-next');
ok('入场起点比终点小', /scale\(0?\.\d+\)/.test(startEl.style.transform),
  startEl.style.transform);
ok('入场起点是半透明的', parseFloat(startEl.style.opacity) < 1, startEl.style.opacity);
ok('入场起点在下方', /translateY\([1-9][\d.]*px\)/.test(startEl.style.transform),
  startEl.style.transform);
ok('入场起点是白色（落位后才染主题色）',
  ['#ffffff', 'rgb(255, 255, 255)'].includes(startEl.style.color), startEl.style.color);
ok('预览行从下方升上来',
  /translateY\([1-9][\d.]*px\)/.test(startNext.style.transform), startNext.style.transform);

pump(400);            // 让入场动画跑完
ok('入场终点是放大到 1', /scale\(1(\.0+)?\)/.test(startEl.style.transform),
  startEl.style.transform);
eq('入场终点完全不透明', startEl.style.opacity, '1');
ok('预览行已升到落点', /translateY\(0(\.0+)?px\)/.test(startNext.style.transform),
  startNext.style.transform);

sky2.destroy();

// ── 前奏态（本项目扩展，MeloX 没有）─────────────────────────
// MeloX 没有前奏这个概念：它的 activeLyricIndex 在还没有高亮行时直接退回第 0 行，
// 于是前奏里中央就已经摆出「正在唱」的样子。本项目要求不同 —— 歌已经在放、第一句
// 还没到时，先把第一句摆在**预览位**等着，等它真正开唱再弹上主歌词位。
const introBox = document.createElement('div');
document.body.appendChild(introBox);
const introSky = new SkylineLyrics(introBox, {});
introSky.setLyrics({ lines: [
  { time: 3000, duration: 1000, text: '第一句' },
  { time: 4000, duration: 1000, text: '第二句' },
] });
introSky.setPosition(500, true);   // 0.5s：歌在放，第一句还在 3s
pump(16);
eq('前奏时主歌词位空着', introBox.querySelectorAll('.sky-current').length, 0);
eq('前奏时第一句已在预览位', introBox.querySelector('.sky-next')?.textContent, '第一句');
ok('前奏的预览行直接落位（它「早就在那儿」，不播入场）',
  /translateY\(0(\.0+)?px\)/.test(introBox.querySelector('.sky-next').style.transform),
  introBox.querySelector('.sky-next').style.transform);
// 「已经在演前奏就什么都不做」那道闸：少了它每帧都会重建预览行，前奏里会一直闪
const introNext = introBox.querySelector('.sky-next');
pump(64);
ok('前奏态稳定，不每帧重建', introBox.querySelector('.sky-next') === introNext);

// 唱到第一句：它应当从预览位**升格**上来 —— 以「更小、更淡、在下方、还是白的」
// 起步，再长大着落到中央。这正是 presentIntro 里那个 hasPresentedInitialLine = true
// 换来的：少了它，present() 会直接落位，「弹上去」整个动作就没有了。
introSky.setPosition(3050, true);
pump(16);
const introCur = introBox.querySelector('.sky-current');
ok('开唱时第一句升上了主歌词位', !!introCur && introCur.textContent.startsWith('第一句'),
  introCur?.textContent);
ok('它是从下方升上来的', /translateY\([1-9][\d.]*px\)/.test(introCur.style.transform),
  introCur.style.transform);
ok('它是从小放大的', /scale\(0?\.\d+\)/.test(introCur.style.transform),
  introCur.style.transform);
ok('它起步时是半透明的', parseFloat(introCur.style.opacity) < 1, introCur.style.opacity);
ok('它起步时是白的（落位后才染主题色）',
  ['#ffffff', 'rgb(255, 255, 255)'].includes(introCur.style.color), introCur.style.color);
introSky.destroy();

// ── 歌名当歌词（第 5 项）────────────────────────────────────
// 没有歌词时显示歌名/歌手，原来走的是**另一套**（前奏卡片：绝对定位、自己一套字号与
// 淡入淡出），与歌词的显示逻辑不搭。现在它是一条**合成歌词行**，排在所有真实歌词
// 之前：前奏里它占主歌词位，首句在预览位等着；首句一到，present() 照常把它顶上去当
// 残影 —— 作者要的「歌名按歌词的逻辑显示，真正的歌词就在下面等着」。
//
// 白得的东西：二分查找、预览位、残影、seek 全都照用；`lines.length` 从此不为 0，
// 无歌词的歌也不会在 _loop 开头被整个 return 掉。
const titleBox = document.createElement('div');
document.body.appendChild(titleBox);
const titleSky = new SkylineLyrics(titleBox, {});
const titleCur = () => titleBox.querySelector('.sky-current');
const titleNext = () => titleBox.querySelector('.sky-next');
const titled = () => titleCur()?.textContent ?? '';

const INTRO_LINES = [
  { time: 3000, duration: 1000, text: '第一句' },
  { time: 4000, duration: 1000, text: '第二句' },
];
titleSky.setLyrics({ lines: INTRO_LINES });
// 网易云的长歌名在 DOM 里带换行与多余空白（见 plugin/main.js 的 trackFromDom）
titleSky.setTrack({ title: ' 夜色漫过\n天际线 ', artist: '某位歌手 / 另一位' });
titleSky.setPosition(0, false);   // 从头、暂停中：位置一点都不推进
pump(16);
ok('歌名占了主歌词位', titled().startsWith('夜色漫过 天际线'), titled());
eq('歌手是它下面那行小字', titleCur().querySelector('.sky-sub')?.textContent, '某位歌手 / 另一位');
// 它借的是译文那个元素（位置与结构一样），额外挂 sky-sub 把字号调回原来卡片那一档
eq('歌手那一行借译文的结构、另挂 sky-sub 改字号',
  titleCur().querySelector('.sky-sub').className, 'sky-translation sky-sub');
eq('首句已经在预览位等着', titleNext()?.textContent, '第一句');
eq('没有另画一块浮层', titleBox.querySelectorAll('.sky-track').length, 0);
// 位置一动不动也得渲染出来（歌名常常是暂停中推来的，见 setTrack 里那个 NaN 哨兵）
ok('暂停中推来的歌名也立刻上屏', !!titleCur());

// 首句开唱：把歌名顶上去当残影
titleSky.setPosition(3050, true);
pump(16);
ok('开唱后主歌词位换成首句',
  titleCur().textContent.startsWith('第一句'), titled());
eq('歌名成了残影（照歌词那套退场）',
  titleBox.querySelector('.sky-outgoing')?.textContent, '夜色漫过 天际线');

// 合成行不进氛围字群：进去了歌名会在背景里一直漂（它不是唱过的词）
const ambTexts = titleSky.ambient.items.map((i) => i.text);
ok('歌名没被撒进背景（残影只在中央）',
  !ambTexts.some((t) => (t ?? '').includes('夜色')), ambTexts.join('/'));

// 往回拖到前奏：歌名重新占位，首句回到预览位
titleSky.setPosition(500, false);
pump(48);
ok('拖回前奏后歌名重新占位', titled().startsWith('夜色漫过 天际线'), titled());
eq('首句回到预览位', titleNext()?.textContent, '第一句');

// 补推是「变哪项带哪项」：只给歌手不该把歌名清掉（见 host-bridge 的 providedTrack）
titleSky.setTrack({ artist: '换了个歌手' });
pump(16);
eq('只补推歌手时歌名保留', titleCur().querySelector('.sky-sub')?.textContent, '换了个歌手');
ok('歌名照旧', titled().startsWith('夜色漫过 天际线'), titled());
// 换歌时是给全量的，缺的字段按清空处理 —— 歌名没了，合成行必须同时消失，
// 不能留一行只有歌手、或者更糟：上一首的歌名
titleSky.setTrack({ title: null, artist: null });
pump(16);
eq('歌名清空后合成行也没了', titled(), '');
eq('退回老的「首句在预览位等着」', titleNext()?.textContent, '第一句');
eq('合成行确实从行数组里摘掉了', titleSky.lines.length, INTRO_LINES.length);

// 无歌词的曲子（纯音乐）：只有合成那一行，它就是当前行 —— 不会像以前那样空白
const instBox = document.createElement('div');
document.body.appendChild(instBox);
const instSky = new SkylineLyrics(instBox, {});
instSky.setTrack({ title: '纯音乐', artist: '某位歌手' });
instSky.setLyrics({ lines: [] });
instSky.setPosition(5000, true);
pump(48);
eq('没有歌词时主歌词位就是歌名',
  instBox.querySelector('.sky-current')?.textContent, '纯音乐某位歌手');
eq('没有预览行', instBox.querySelectorAll('.sky-next').length, 0);
instSky.destroy();

// 关掉副歌词：歌手照样在（`subAlways`，歌手不是译文）
const noSubBox = document.createElement('div');
document.body.appendChild(noSubBox);
const noSubSky = new SkylineLyrics(noSubBox, { showTranslation: false });
noSubSky.setLyrics({ lines: [{ time: 3000, duration: 3000, text: '甲', translation: '译' }] });
noSubSky.setTrack({ title: '歌名', artist: '歌手' });
noSubSky.setPosition(500, false);        // 前奏里：当前行是歌名，首句在预览位
pump(16);
eq('关掉副歌词后歌手的行照旧显示',
  noSubBox.querySelector('.sky-sub')?.textContent, '歌手');
noSubSky.setPosition(3500, false);       // 开唱：当前行换成真歌词
pump(16);
eq('关掉副歌词后译文不显示', noSubBox.querySelectorAll('.sky-translation').length, 0);
eq('该行只剩歌词文本', noSubBox.querySelector('.sky-current')?.textContent, '甲');
noSubSky.destroy();
titleSky.destroy();


sky.setPosition(2100, true);
pump(80);
ok('翻译已渲染', !!currentLine().querySelector('.sky-translation'));
eq('翻译内容正确', currentLine().querySelector('.sky-translation').textContent, 'T2');

sky.setPosition(5100, true);
pump(120);
ok(`氛围字块数量受上限约束（实际 ${sky.ambient.items.length}）`,
  sky.ambient.items.length <= 14);
ok('老字块确已被淘汰', sky.ambient.items.length < LINES.length * 4,
  `${sky.ambient.items.length}`);

// 往回 seek：残影的年龄已经乱了，应当重建
const beforeSeek = sky.ambient.items.length;
sky.setPosition(100, true);
pump(80);
ok('往回 seek 触发重建', sky.ambient.items.length < beforeSeek + 4,
  `${beforeSeek} → ${sky.ambient.items.length}`);
ok('往回 seek 后回到正确的行', currentLine().textContent.startsWith('甲乙丙丁'),
  currentLine().textContent);

// 暂停
sky.setPosition(3100, false);
pump(500);
const frozen = currentLine().textContent;
pump(500);
eq('暂停后画面定住', currentLine().textContent, frozen);

// ── 氛围字密度（设置页里那根滑块）─────────────────────────
// 「背景里漂浮的上一句的随机字词」原本是写死的上限 14（Swift 的
// maximumVisibleTexts）。现在它是**用户设置**：宿主读自己的 settings.ini 推给页面
// （见 host-bridge 的 PASSTHROUGH），0 就是关掉氛围字群。
/** 8 行、每行 1 秒：下面要连着换上好几行才有字块累积。 */
const AMB_LINES = Array.from({ length: 8 }, (_, i) => ({
  time: i * 1000, duration: 1000, text: `第${i}行歌词`,
}));
const ambBox = document.createElement('div');
document.body.appendChild(ambBox);
const ambSky = new SkylineLyrics(ambBox, { ambientMaxVisible: 2 });
ambSky.setLyrics({ lines: AMB_LINES });
ambSky.setPosition(0, true);
pump(64);
for (let i = 1; i <= 5; i += 1) {
  ambSky.setPosition(i * 1000 + 500, true);
  pump(64);
}
ok(`密度 2 时场上不超过 2 块（实际 ${ambSky.ambient.items.length}）`,
  ambSky.ambient.items.length > 0 && ambSky.ambient.items.length <= 2);

// 调到 0 要**当场**清空。等下一次换行才收敛的话，拖到 0 之后画面上还飘着十几块，
// 看着像没生效。
ambSky.applySettings({ ambientMaxVisible: 0 });
eq('密度调到 0 当场清空', ambSky.ambient.items.length, 0);
ambSky.setPosition(6500, true);
pump(96);
eq('之后也不再产生新字块', ambSky.ambient.items.length, 0);

ambSky.applySettings({ ambientMaxVisible: 4 });
ambSky.setPosition(7500, true);
pump(96);
ok('调回 4 之后重新开始飘', ambSky.ambient.items.length > 0,
  `${ambSky.ambient.items.length}`);
ambSky.destroy();

// ── 透明模式 ─────────────────────────────────────────────
// 作者要的「像歌词悬浮在桌面上，不要面板颜色」。它跟「把面板不透明度调到 0」不是
// 一回事：那条只管 .sky-bg，主题色辉光与上下暗角照旧画在上面。
// 分工是 JS 挂类 + CSS 落笔，所以两边都要盯住。
const tBox = document.createElement('div');
document.body.appendChild(tBox);
const tSky = new SkylineLyrics(tBox, {});
eq('默认不是透明模式', tSky.root.classList.contains('sky-transparent'), false);
tSky.applySettings({ transparentBg: true });
eq('打开后根元素挂上那个类（CSS 从这里生效）',
  tSky.root.classList.contains('sky-transparent'), true);
tSky.applySettings({ transparentBg: false });
eq('关掉就摘掉', tSky.root.classList.contains('sky-transparent'), false);
tSky.destroy();

// CSS 那半边：jsdom 不加载 skyline.css，也没有真实布局，所以这里直接查文件里的
// 选择器。至少钉住「背景三件套都在同一个透明模式下被抹掉」—— 免得将来只删掉其中
// 一条，画面上仍然留着一层辉光或暗角。
const css = readFileSync(new URL('../skyline.css', import.meta.url), 'utf8');
for (const layer of ['.sky-bg', '.sky-glow', '.sky-vignette']) {
  ok(`透明模式下抹掉 ${layer}`, css.includes(`.sky-root.sky-transparent ${layer}`));
}

// ── 透明模式下的文字辉光（第 2 项）──────────────────────────
// 没有背景板时歌词直接压在桌面/网页上，同一个颜色在亮底和暗底上总有一边读不清 ——
// 所以文字背后那层辉光的**明暗**与**浓度**交给用户。两个值由 _rescale 写成自定义
// 属性挂在根上（宿主推设置走的正是 applySettings → _rescale），CSS 那边配成
// rgba(var(--sky-glow-color), var(--sky-glow-alpha))。
const gBox = document.createElement('div');
document.body.appendChild(gBox);
const gSky = new SkylineLyrics(gBox, {});
eq('默认是暗色阴影', gSky.root.style.getPropertyValue('--sky-glow-color'), '0, 0, 0');
eq('默认浓度 55%', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '0.55');
gSky.applySettings({ glowPolarity: 'light', glowAlpha: 80 });
eq('选了亮色辉光就是白的', gSky.root.style.getPropertyValue('--sky-glow-color'), '255, 255, 255');
eq('浓度按百分比落成小数', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '0.8');
// 它要**当场**生效：拖滑块走的是同一条路（applySettings → _rescale）
gSky.applySettings({ glowPolarity: 'dark', glowAlpha: 0 });
eq('拖到 0 就是没有那一层', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '0');
eq('回到暗色', gSky.root.style.getPropertyValue('--sky-glow-color'), '0, 0, 0');
// 越界的值夹回 0..100；非数字按 0（宿主推来的东西不能信）
gSky.applySettings({ glowAlpha: 140 });
eq('超上限被夹到 1', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '1');
gSky.applySettings({ glowAlpha: -5 });
eq('负值被夹到 0', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '0');
gSky.applySettings({ glowAlpha: 'abc' });
eq('非数字按 0', gSky.root.style.getPropertyValue('--sky-glow-alpha'), '0');
gSky.destroy();

// CSS 那半边：那道辉光必须**吃这两个变量**，而且要有兜底值 —— 老宿主推设置时
// 没有这两项，变量是空的，空掉等于这一层整个消失（比原来更糟）。
const glowSel = '.sky-root.sky-transparent .sky-central-anchor';
const glowStart = css.indexOf(glowSel);
const glowDecls = css.slice(glowStart, css.indexOf('}', glowStart));
ok('透明模式那一段还在（下面的断言才有意义）', glowStart >= 0);
ok('辉光用上了用户调的两个变量',
  glowDecls.includes('rgba(var(--sky-glow-color, 0, 0, 0), var(--sky-glow-alpha, 0.55))'),
  glowDecls);
// 对称的 `0 0` 才是辉光；`0 1px` 只是个投影，压在暗底上等于没有。
// 注意别去整份 CSS 里找 —— .sky-central-anchor 自己那条（非透明模式）也是 `0 0`，
// 那样写的话这条断言永远不会挂。
ok('是四面糊开的辉光，不是单侧投影',
  /text-shadow:\s*0 0 calc\(10px \* var\(--sky-scale\)\)/.test(glowDecls), glowDecls);
ok('主题色那道照旧留着（辉光是叠上去的，不是替换）', glowDecls.includes('color-mix('), glowDecls);

// ── 副歌词跟随主题色（第 6 项）─────────────────────────────
// 译文以前写死白色：整句染成主题色之后，下面那行译文还白着，像两块拼在一起的。
// 现在它 `color: inherit` —— 当前行的颜色是行内写在行元素上的（唱完是主题色，
// 没唱到是白色，见 central-lyrics.js 的 _applyStyle），继承下来自然跟着走。
const transStart = css.indexOf('.sky-translation {');
const transBlock = css.slice(transStart, css.indexOf('}', transStart));
// 注释里提到 text-shadow 也算命中，先剥掉注释再查
const transDecls = transBlock.replace(/\/\*[\s\S]*?\*\//g, '');
ok('译文那一块存在（下面的断言才有意义）', transStart >= 0);
ok('译文颜色是继承来的', transDecls.includes('color: inherit'), transDecls);
ok('没有再把白色写死', !/#fff/i.test(transDecls), transDecls);
// 以前这里单压一道 `text-shadow: none`，正是它让译文/歌手在透明模式下没有描边 ——
// 第 2 项要的正好相反：那道辉光要压给每一行字
ok('译文不再单独压掉那道辉光', !/text-shadow:\s*none/.test(transDecls), transDecls);

// 运行时那半边：译文元素不该有行内 color（有的话就把继承截断了）
const tcolBox = document.createElement('div');
document.body.appendChild(tcolBox);
const tcolSky = new SkylineLyrics(tcolBox, {});
tcolSky.setLyrics({ lines: [{ time: 0, duration: 3000, text: '甲', translation: '译' }] });
tcolSky._advanceTo(0);
const transEl = tcolBox.querySelector('.sky-translation');
eq('译文元素存在', transEl?.textContent, '译');
eq('译文没有写行内颜色（继承当前行）', transEl.style.color, '');
ok('当前行本身染着颜色，继承才有意义', tcolSky.central.currentEl.style.color !== '');
tcolSky.destroy();

// ── 尺寸自适应（Phase D）───────────────────────────────────
// v1 是拿窗口对 1920×1080 等比缩放，窗口一小字号就掉到 0.55 的下限；悬浮窗能被拉到
// 400×160，那样字小得看不清 —— 而窗口小恰恰最需要「取最佳值」。
// 以前那套还按 W×0.88/12（名义一屏 12 字）取小，正是它让字号随窗口缩放，已去掉。
//
// 字号**只与窗口高度和设置值有关，与行内容无关**，同一屏里几行歌词
// 的字号必然一致 —— 这就是「字号固定」。
//
// 字号的**上限是用户设置值**（currentFontSize，默认 58 = MeloX 的基准）：窗口变宽、
// 变高都不再把字放大，只有窗口**装不下**时才缩小。这是本轮的要求 —— 字号是用户定的，
// 不该被窗口牵着走。
//
// 唯一会压小字号的约束是**高度**：竖直方向要容下「当前行两排 + 间距 + 预览行一排」，
// 所以按 H×0.92/3.4 分。以前还有一条 W×0.88/12（名义一屏 12 字）取小，正是它让字号
// 随窗口缩放，已去掉。
//
// 另起一个引擎：下面几条要把窗口尺寸当自变量，用 sky 会把它的动画状态搅进来。
const sizeSky = new SkylineLyrics(document.createElement('div'), {});
const derivedFont = (w, h) => {
  dom.window.innerWidth = w;
  dom.window.innerHeight = h;
  return sizeSky._computeScale() * 58;
};
near('高度够就顶格用设置值（1040×264 → 58px）', derivedFont(1040, 264), 58, 0.001);
near('宽扁窗也是设置值（1600×300 → 58px）', derivedFont(1600, 300), 58, 0.001);
near('4K 全屏也不会超过设置值（3840×2160 → 58px）', derivedFont(3840, 2160), 58, 0.001);
// 这条是本次改动的靶心：同高不同宽，字号必须一模一样 —— 宽度已彻底不参与计算
eq('同高不同宽，字号不变（不再随窗口缩放）', derivedFont(1040, 264), derivedFont(4000, 264));
// 窗口矮到装不下时由高度约束压小；再矮就停在下限
near('矮窗被高度约束压小（1040×120 → 32.5px）', derivedFont(1040, 120), 32.47, 0.05);
near('极矮窗触到下限 12px', derivedFont(400, 40), 12, 0.001);
// 同一条基准推出来的比例，nextFontSize / ambientFontSize 不该被改坏
near('预览行保持 22/58 的比例', sizeSky._centralOptions().nextLyricFontSize
  / sizeSky._centralOptions().currentLyricFontSize, 22 / 58, 1e-9);
sizeSky.destroy();

// 设置值是**上限**，不是被放大：调大之后矮窗仍然按高度压，高窗才用得上。
const bigSky = new SkylineLyrics(document.createElement('div'), { currentFontSize: 100 });
// _computeScale 是「实际字号 / 58」的比值（58 是 MeloX 的基准分母），所以乘回 58
// 才是实际字号 —— 设成 100 也不会改变这个分母。
const bigFont = (w, h) => {
  dom.window.innerWidth = w;
  dom.window.innerHeight = h;
  return bigSky._computeScale() * 58;
};
near('设置 100 时矮窗仍被高度压到 71.4px', bigFont(1040, 264), 71.44, 0.05);
near('设置 100 时高窗才用得上 100px', bigFont(1040, 800), 100, 0.001);
near('设置 100 时超大的窗口也不会超过 100px', bigFont(4000, 3000), 100, 0.001);
bigSky.destroy();

// 长句的处理：**折排优先，缩字兜底**。
// 一排放不下就折成两排；两排够用就保持基准字号（所以正常句子的字号是一致的），
// 只有折满两排仍放不下的超长句才缩它自己。MeloX 的预览行就是这个策略
// （.lineLimit(2) + .minimumScaleFactor(0.72)）。
const fitSky = new SkylineLyrics(document.createElement('div'), {});
dom.window.innerWidth = 1040;
dom.window.innerHeight = 264;
// central/ambient 是 _rebuild 里建的，得先建出来；建完再 _rescale 一次，
// 让它们拿到这个窗口尺寸对应的缩放
fitSky.setLyrics({ lines: [] });
fitSky._rescale();
const fitBase = fitSky.central.currentLyricBaseFontSize;
// 留白是**一个数字喂两个消费者**：CSS 的 padding（--sky-pad-x）和缩字号用的内容宽。
// 两者必须是同一个数，否则「留白」和「折排」各算各的，长句会贴着留白边界往外挤。
eq('留白按歌词区宽的 6% 写成 px 挂到 CSS 变量上',
  fitSky.root.style.getPropertyValue('--sky-pad-x'), '62.4px');
eq('同一份留白也传给了 central-lyrics', fitSky.central.padX, 62.4);
const fontOf = (text) => {
  fitSky.setLyrics({ lines: [{ time: 0, duration: 3000, text }] });
  fitSky._advanceTo(0);
  return parseFloat(fitSky.central.currentEl.style.fontSize);
};

near('短句用基准字号，不无谓地缩', fontOf('夜色漫过天际线'), fitBase, 0.01);
// 12 字是名义的一屏，正好该放得下
near('12 字仍用基准字号', fontOf('一二三四五六七八九十十一'), fitBase, 0.01);
// 30 字 = (2×内容宽×0.98)/基准字号，正好是两排的容量上界。
// 内容宽 = 1040 − 2×62.4（左右各 6% 留白）= 915.2 → 两排 1793.8px；30×58 = 1740px 放得下，
// 31×58 = 1798px 就超了。
near('30 字踩在两排容量上界 → 仍是基准字号', fontOf('甲'.repeat(30)), fitBase, 0.01);

// 关键行为变更：一排放不下**不再立刻缩字号**，而是折成两排 —— 两排够用就用基准字号。
// 这一条以前是反的（16 字被收缩到 0.9 倍），因为那时 CSS 是 nowrap、根本折不了行，
// 结果缩到下限还超宽的字就被窗口右边缘切掉了。
near('16 字一排放不下，但折两排够用 → 仍是基准字号',
  fontOf('一二三四五六七八九十甲乙丙丁戊己'), fitBase, 0.01);
// 越过两排容量，才缩**这一行自己**
const overFont = fontOf('甲'.repeat(40));
ok(`40 字超出两排容量，被收缩（${overFont.toFixed(1)}px < ${fitBase.toFixed(1)}px）`,
  overFont < fitBase);
ok(`收缩倍率仍在下限之上（${(overFont / fitBase).toFixed(3)} > 0.6）`, overFont / fitBase > 0.6);
ok('40 字收缩后落回两排的内容宽预算内（≤ 2×915.2×0.98）',
  40 * overFont <= 2 * 915.2 * 0.98 + 0.5, `${(40 * overFont).toFixed(0)}px`);

// 33 字：按内容宽要缩（1914 > 1793.8），按整盒子宽就不用（1914 < 2×1040×0.98）——
// 用它钉住「折排宽度必须扣掉留白」这件事，漏传 padX 这条就会挂
ok('33 字证明折排按内容宽算（留白被扣掉了）', fontOf('甲'.repeat(33)) < fitBase);

// 下限 0.6：再长也不缩了 —— 宁可稍微溢出，也不能小到看不清。
// 52 字左右踩到这条线（2×915.2×0.98 / 0.6 / 58px ≈ 51.6 字）
near('52 字停在下限 0.6 倍', fontOf('甲'.repeat(52)) / fitBase, 0.6, 0.005);
near('200 字也停在 0.6 倍', fontOf('甲'.repeat(200)) / fitBase, 0.6, 0.005);

// 当前行铺满整宽、预览行收在 0.78W 的中央栏里 —— 两个盒子的折排宽度不同，
// 必须各按各的盒子算，否则预览行会以为自己放得下。
// （上面那些单行 payload 没有预览行，nextEl 是 null，所以这几条得等有预览行时再查）
fitSky.setLyrics({ lines: [
  { time: 0, duration: 3000, text: '短' },
  { time: 3000, duration: 3000, text: '这是一句特别长的歌词要把窗口整个撑满看看会不会溢出' },
] });
fitSky._advanceTo(0);
eq('当前行的盒子是歌词区整宽', fitSky.central.anchor.style.width, '1040px');
eq('预览行收在 0.78W 的中央栏里', fitSky.central.nextEl.style.width, '811.2px');
near('当前行用基准字号', parseFloat(fitSky.central.currentEl.style.fontSize), fitBase, 0.01);
near('预览行的长句折两排够用，不缩',
  parseFloat(fitSky.central.nextEl.style.fontSize),
  fitSky.central.nextLyricBaseFontSize, 0.01);

// 70 字的预览行：按 811.2 的内容宽（811.2 − 2×62.4 = 686.4）要缩，
// 按 1040 的整宽就不用 —— 用它钉住「各按各的盒子算」，传错盒子这条就会挂
fitSky.setLyrics({ lines: [
  { time: 0, duration: 3000, text: '短' },
  { time: 3000, duration: 3000, text: '甲'.repeat(70) },
] });
fitSky._advanceTo(0);
const previewBase = fitSky.central.nextLyricBaseFontSize;
const previewFont = parseFloat(fitSky.central.nextEl.style.fontSize);
ok(`70 字的预览行按自己的内容宽收缩（${previewFont.toFixed(1)}px < ${previewBase.toFixed(1)}px）`,
  previewFont < previewBase * 0.99);
ok('缩完落回两排的内容宽预算内（≤ 2×686.4×0.98）',
  70 * previewFont <= 2 * 686.4 * 0.98 + 0.5, `${(70 * previewFont).toFixed(0)}px`);
fitSky.destroy();

// 换歌词必须立刻生效，哪怕播放位置一点没动。
// _loop 开头有「位置变化不到 8ms 就不干活」的短路，而推送新歌词时位置常常是没动的
// （暂停中，或者和上一首推送的位置相同）。此时 _rebuild() 已经清空了画面，若没人再来
// 渲染，悬浮窗就会一直空着，直到位置下次推进 —— 端到端测试里就是空了一整张截图。
const swapBox = document.createElement('div');
document.body.appendChild(swapBox);
const swapSky = new SkylineLyrics(swapBox, {});
swapSky.setLyrics({ lines: [{ time: 0, duration: 3000, text: '第一首' }] });
swapSky.setPosition(2000, false);
pump(64);
eq('第一首已渲染', swapSky.central.displayedLine?.text, '第一首');

// 同一位置、暂停中，直接换成第二首
swapSky.setLyrics({ lines: [{ time: 0, duration: 3000, text: '第二首' }] });
swapSky.setPosition(2000, false);
pump(64);
eq('位置没动也换成了新歌词', swapSky.central.displayedLine?.text, '第二首');
eq('而且真的画进了 DOM', swapBox.querySelector('.sky-current')?.textContent, '第二首');
swapSky.destroy();

// resize 只改参数不重建：重建会把氛围字块的随机位置和入场进度一起丢掉，
// 而拖窗口时 resize 是每帧一次，那样画面会一直闪。
//
// 字号现在只由**高度**和用户设置值决定（见 _computeScale）：所以要靠 resize 换字号
// 就得改高度 —— 只把窗口拉宽是不该有任何变化的，那正是本轮的要求。
const itemEl = sky.ambient.items[0]?.el;
const itemFontBefore = itemEl?.style.fontSize;
const lineBefore = currentLine();
dom.window.innerWidth = 3840;
dom.window.innerHeight = 200;
dom.window.dispatchEvent(new dom.window.Event('resize'));
pump(64);
ok('resize 后仍有内容', !!currentLine());
ok('resize 不重建当前行（同一个 DOM 节点）', currentLine() === lineBefore);
ok('resize 后氛围字块换了字号', itemEl.style.fontSize !== itemFontBefore,
  `${itemFontBefore} → ${itemEl.style.fontSize}`);
ok('resize 不重建氛围字块（随机位置与成长阶段都留着）',
  sky.ambient.items[0]?.el === itemEl);

sky.destroy();
pump(64);
eq('destroy 清空 DOM', document.querySelectorAll('.sky-current').length, 0);
eq('destroy 停掉主循环', queue.size, 0);

report();
