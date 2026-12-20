// 天际屏歌词 —— 顶层装配。
//
// 本文件是 MeloX（https://github.com/youshen2/MeloX，GPL-3.0）的衍生作品。
// 视觉部分逐段移植自 `SkylineLyricsView.swift`（背景三层、`activeLyricIndex`、
// `ambientTransitionDuration`、主题色渐变）；播放时钟与尺寸自适应是本项目加的。
// 整体以 GPL-3.0 发布，见 ../LICENSE。
//
// 层级（对应 SwiftUI 的 ZStack 顺序）：
//   1. 背景      黑底 + 主题色径向辉光 + 上下暗角
//   2. 氛围字群  换行时从当前行切碎片撒进画面，随行数增长而变大变糊变淡
//   3. 中央歌词  当前行居中 + 下一行预览，换行时从预览的位置「升格」上来

import { SkylineAmbientLyrics, lyricFragments, pickFragments, GROWTH } from './ambient-field.js';
import { SkylineCentralLyrics } from './central-lyrics.js';
import { entranceDuration } from './timing.js';
import { unit, mixed } from './deterministic-random.js';

/** MeloX 的中央行基准字号，所有字号比例都以它为分母（见 _computeScale）。 */
const BASE_CURRENT_FONT_SIZE = 58;
/** 中央行字号的绝对上下限；真正的上限是用户设置值（见 _computeScale）。 */
const MIN_CURRENT_FONT_SIZE = 12;
const MAX_CURRENT_FONT_SIZE = 140;

/**
 * 歌词左右留白，各占歌词区宽度的比例。
 *
 * 贴着窗口边缘排字很难看，留一道白边视觉上舒服得多。这个数字要**同时**喂给
 * CSS（真正把文字推进来）和 central-lyrics 的收缩计算（折排宽度得按内容宽算，
 * 不然会以为放得下就缩了），所以只在这里定义一次，两边都从 `--sky-pad-x` /
 * `_centralOptions().padX` 取。
 */
const SKY_PAD_RATIO = 0.06;

/**
 * `activeIndex` 的「还没呈现过任何东西」哨兵。
 *
 * 不能用 -1：现在 -1 专门表示「已经在演前奏」（见 _loop）。`_activeIndexAt`
 * 只会返回 -1..n-1，永远返回不到它，所以两者不会撞上。
 */
const NOT_PRESENTED = -2;

export const DEFAULT_SETTINGS = {
  accent: '#ff9ec4',
  /** MD3 secondary role for the preview line; null follows the current accent. */
  secondaryColor: null,

  // 氛围字群
  ambientFontSize: 34, // 基准字号，实际会乘窗口缩放
  ambientMaxChars: 4, // 每个碎片最多几个字（Swift: ambientMaximumCharacters）
  ambientMaxVisible: 14, // 场上最多保留几个字块（Swift: ambientMaximumVisibleTexts）；设置页里的「氛围字密度」，0 = 关
  ambientOpacity: 1.0, // 乘在 baseOpacity(0.15~0.24) 上
  ambientBlur: 1.0, // Swift: ambientBlur
  ambientMaxTilt: 7, // 最大倾角（度）
  ambientDrift: 1.0, // 漂浮幅度

  // 中央歌词
  /** 中央行字号**上限**（用户设置值），默认 58 = MeloX 的基准字号。
   *  窗口再大也不会超过它；窗口太矮时由高度约束压小（见 _computeScale）。
   *  宿主推设置时改写，见 overlay/src/main.cpp 的 POST /settings。 */
  currentFontSize: 58,
  /** 副歌词（译文）的独立字号上限；默认约等于旧样式的 0.42em。 */
  secondaryFontSize: 24,
  currentWidthRatio: 0.78, // Swift: currentLyricsWidth，占画面宽度比例
  currentSpacing: 26, // 当前行与预览行的间距
  nextFontSize: 22,
  nextOpacity: 0.34,
  /**
   * 透明模式：背景板、主题色辉光、上下暗角全隐去，只剩歌词浮在桌面上。
   *
   * 与「把 bgAlpha 调到 0」不是一回事 —— 那条只管 `.sky-bg`，辉光与暗角还在。开了它
   * 之后 `--sky-bg-alpha` 不再起作用（宿主设置页里那条滑块会跟着禁用）。它落在
   * `.sky-root` 的类上而不是自定义属性上，见 skyline.css。
   */
  transparentBg: false,
  /**
   * 透明模式下文字背后那层辉光/阴影的**明暗**与**浓度**（宿主设置页里两项）。
   *
   * 没有背景板时歌词直接压在桌面/网页上，同一个颜色在亮底和暗底上总有一边读不清 ——
   * 所以这两项交给用户：`glowPolarity` 取 'dark'（暗色阴影，亮底上用）或 'light'
   * （亮色辉光，暗底上用），`glowAlpha` 是 0..100 的整数百分比。两个值在 _rescale 里
   * 写成 `--sky-glow-color` / `--sky-glow-alpha`（见 skyline.css 那两处 text-shadow）。
   */
  glowPolarity: 'dark',
  glowAlpha: 55,
  /** 顶部工具栏占掉的高度（CSS px）。宿主推设置时改写，见 setToolbarHeight。 */
  toolbarHeight: 0,
  /** Swift: currentLyricMaximumScale。逐字高亮与退场放大共用这一个值。 */
  maximumPlaybackScale: 1.08,
  // MeloX 的天际屏中央视图是 `showsTranslation: false`（译文在标准歌词页显示）。
  // 这里保留成可选项，默认沿用本项目原有的开启状态。
  showTranslation: true,
  /** 逐字：既负责「有逐字数据就高亮」，也负责「没有就按时长伪逐字」。 */
  wordEmphasis: true,
  /**
   * 时间轴取哪一条（见 lyric-format.js 的 buildLyrics）。
   * 默认 true：有逐字数据的行，行时间取**逐字数据**的时间 —— 与网易云歌词详情页
   * （它的卡拉 OK 走 yrc）一致。关掉就退回「一切以 lrc 为准」的旧行为。
   *
   * 光看数据判不出哪条轴与音频真正对齐，所以留了这个开关供现场校正；
   * 改它要**立刻重解析**，见 host-bridge.js。
   */
  preferWordTiming: true,
};

/**
 * 文本清洗。歌名是从页面 DOM 上扒下来的（见 plugin/main.js 的 trackFromDom），
 * 网易云给长歌名套了跑马灯、里面还夹着换行与全角空格，原样塞进歌词行会多出一截空白。
 */
function cleanTrackText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

/**
 * 合成歌名行的行时间。负数保证它排在所有真实歌词之前，且不破坏 `_activeIndexAt`
 * 那个二分查找要求的「行序单调」（见 lyric-format.js 里同一条约定）。
 */
const TITLE_LINE_TIME = -1;

/**
 * 合成行的「时长」。
 *
 * 正常播放时它用不上（首次呈现不做入场动画）。但往回拖到前奏再播一遍时，它会作为
 * 一行**带动画**的歌词重新呈现 —— 给个短值让填充很快走完，不至于看着歌名在被慢慢
 * 「唱」十几秒。
 */
const TITLE_LINE_DURATION = 800;

/**
 * 把「正在播放的歌名/歌手」做成一条**合成歌词行**，排在所有真实歌词之前。
 *
 * 作者要的是「歌名和歌手按歌词的显示逻辑显示，真正的歌词在下面等着」：与其另画一块
 * 卡片（原 track-card.js），不如就让它是一行 —— 首句时间一到，`present()` 自然把它
 * 顶上去当残影，一行状态机都不用改，它也就白得了歌词那套字号、主题色与入场/退场。
 *
 * 两个标记位各有用途：
 *   * `subAlways` —— 歌手复用译文那个元素显示（见 central-lyrics.js 的 _fillLine），
 *     但**不**随「显示副歌词」开关消失：歌手不是译文。
 *   * `synthetic` —— `_advanceTo` 不把它喂进氛围字群，否则歌名会在背景里一直漂。
 */
export function buildTitleLine(track = {}) {
  const title = cleanTrackText(track.title);
  if (!title) return null;   // 只有歌手没有歌名：屏幕上没什么可报的
  return {
    time: TITLE_LINE_TIME,
    duration: TITLE_LINE_DURATION,
    text: title,
    translation: cleanTrackText(track.artist) || undefined,
    synthetic: true,
    subAlways: true,
    words: [],
  };
}

export class SkylineLyrics {
  constructor(container, settings = {}) {
    this.s = { ...DEFAULT_SETTINGS, ...settings };
    this.root = container;
    this.root.classList.add('sky-root');
    this._buildDom();

    this.lines = [];
    /** 解析出来的真实歌词行（不含合成的那条歌名行，见 _composeLines）。 */
    this.baseLines = [];
    /** 正在播放的歌名/歌手。补推是「变哪项带哪项」，所以这里也按「键在不在」合并。 */
    this.track = { title: '', artist: '' };
    this.activeIndex = NOT_PRESENTED;
    this.clock = { posMs: 0, at: 0, playing: false };
    this._raf = 0;
    this._lastFramePos = -1;

    this._onResize = () => this._rescale();
    window.addEventListener('resize', this._onResize);
    this._rescale();

    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }

  _buildDom() {
    this.root.innerHTML = '';
    this.bg = document.createElement('div');
    this.bg.className = 'sky-bg';
    this.glow = document.createElement('div');
    this.glow.className = 'sky-glow';
    this.vignette = document.createElement('div');
    this.vignette.className = 'sky-vignette';
    this.ambientRoot = document.createElement('div');
    this.ambientRoot.className = 'sky-ambient';
    this.centralRoot = document.createElement('div');
    this.centralRoot.className = 'sky-central';

    this.root.append(this.bg, this.glow, this.vignette, this.ambientRoot, this.centralRoot);
    this.applyAccent(this.s.accent, false);
  }

  /**
   * 歌词区尺寸。量的是根元素自己的盒子 —— 顶部工具栏那一条已经被 .sky-root 的
   * inset 排除在外了，所以这里拿到的就是「窗口减去工具栏」。
   * jsdom 不做布局，clientWidth/Height 恒为 0，那时退回视口尺寸，测试才跑得下去。
   */
  get size() {
    return {
      width: this.root.clientWidth || window.innerWidth,
      height: this.root.clientHeight || window.innerHeight,
    };
  }

  /**
   * 设置顶部工具栏的高度（CSS px）。宿主推设置时调用；改了要重算尺寸，
   * 否则字号还是按整个视口算的，歌词会顶到工具栏底下。
   */
  setToolbarHeight(px) {
    const height = Math.max(0, Number(px) || 0);
    if (height === this.s.toolbarHeight) return;
    this.s.toolbarHeight = height;
    document.documentElement.style.setProperty('--sky-toolbar-h', `${height}px`);
    this._rescale();
  }

  /**
   * 批量应用设置项（宿主推来的 settings 消息）。
   *
   * 改完必须重算一次尺寸：字号、留白、间距都是从 `s` **现取**的（见 _centralOptions），
   * 不重算的话改字号不会有任何效果 —— 界面纹丝不动，看着像设置没生效。
   */
  applySettings(patch = {}) {
    Object.assign(this.s, patch);
    this._rescale();
  }

  /**
   * 由歌词区盒子推导全局缩放。
   *
   * **字号的上限是用户设置值**（`currentFontSize`，默认 58 = MeloX 的基准）。窗口变宽、
   * 变高都不再把字放大 —— 只有窗口**装不下**时才缩小。这一条是需求：字号是用户定的，
   * 不该被窗口牵着走。
   *
   * 唯一会压小字号的约束是**高度**：竖直方向要容下「当前行最多两排 + 间距 + 预览行
   * 一排」，所以按 3.4 个行高分（H×0.92/3.4）。这个值比单行时的 H×0.34 小 —— 那是
   * 「保证每行完整可见」的代价：长句折成两排也不会被窗口上下切掉。
   *
   * 宽度方向**不在这里管**：一排放不下由 central-lyrics 折成两排，折满两排还放不下
   * 的超长句才缩它自己。以前这里还有一条 `W×0.88/12`（名义一屏 12 字），正是它让
   * 字号随窗口宽度变化，已去掉。
   *
   * 字号**只与窗口高度和设置值有关，与行内容无关** —— 这就是「字号固定」：同一屏里
   * 几行歌词的字号必然一致，不会一行大一行小。
   *
   * 再夹在 12~140px 之间：下界是还认得出的最小字号，上界兜住畸形设置。
   * 缩放以 58 为分母，于是 nextFontSize(22)、ambientFontSize(34) 这些设置值自动
   * 保持 0.38 / 0.59 的原始比例。
   */
  _computeScale() {
    const { height } = this.size;
    const fitHeight = (height * 0.92) / 3.4;
    const font = Math.min(
      Math.max(Math.min(this.s.currentFontSize, fitHeight), MIN_CURRENT_FONT_SIZE),
      MAX_CURRENT_FONT_SIZE,
    );
    return font / BASE_CURRENT_FONT_SIZE;
  }

  /**
   * 尺寸变化：只改参数，**不重建 DOM**。
   *
   * v1 这里每次都 `_rebuild()`，因为它把字号算死在建元素的那一刻。但重建会把氛围字块
   * 的随机位置、成长阶段和入场进度一起丢掉 —— 拖窗口时 resize 是每帧一次，画面会一直
   * 闪。现在中央行与氛围字块都支持就地改参数（setOptions），于是只要把新参数递下去，
   * 逐字高亮和动画进度都原样留着，也就不需要防抖了。
   */
  _rescale() {
    this.scale = this._computeScale();
    this.root.style.setProperty('--sky-scale', String(this.scale));
    // 透明模式只是个类（背景三件套都是 CSS 画的，见 skyline.css）。写在这里是因为
    // applySettings 走的就是 _rescale —— 宿主改这一项时能立刻落到画面上。切换类本身
    // 是幂等的，resize 时每帧调一次也没有代价。
    this.root.classList.toggle('sky-transparent', this.s.transparentBg === true);
    // 留白写成 **px** 而不是百分比：central-lyrics 要拿它算内容宽，与 CSS 的
    // padding 必须是同一个数，否则「缩字号」和「留白」各算各的，两边对不上。
    this.root.style.setProperty('--sky-pad-x', `${this.size.width * SKY_PAD_RATIO}px`);
    // 透明模式下文字背后那层辉光/阴影（见 skyline.css）。宿主推设置时也走这条 —— 与
    // 透明模式那个类同一个道理。`--sky-glow-color` 给的是 `r,g,b` 三个分量而不是一个
    // 颜色：CSS 那边要拿它配 `rgba(...)` 才能把浓度单独做成一个变量。
    this.root.style.setProperty('--sky-glow-color',
      this.s.glowPolarity === 'light' ? '255, 255, 255' : '0, 0, 0');
    this.root.style.setProperty('--sky-glow-alpha',
      String(Math.max(0, Math.min(100, Number(this.s.glowAlpha) || 0)) / 100));
    this.central?.setOptions(this._centralOptions());
    this.ambient?.setOptions(this._ambientOptions());
  }

  /**
   * 换主题色。对应 Swift 的
   * `withAnimation(.easeInOut(duration: 0.8)) { accentRGB = sampledColor }` ——
   * 颜色本身写进 CSS 变量，过渡交给 `.sky-root` 上的 `transition: --sky-accent`
   * （靠 `@property` 把自定义属性注册成可插值的 `<color>`）。
   */
  applyAccent(color, animate = true) {
    this.s.accent = color;
    if (!animate) this.root.style.setProperty('transition', 'none');
    this.root.style.setProperty('--sky-accent', color);
    if (!this.s.secondaryColor) this.root.style.setProperty('--sky-secondary', color);
    if (!animate) {
      // 强制结算，下一帧恢复过渡，免得后续所有改动都被这条 none 吃掉
      void this.root.offsetHeight;
      this.root.style.removeProperty('transition');
    }
    this.ambient?.setOptions({});
    this.central?.setOptions({ accentColor: color });
  }

  /**
   * Apply the MD3 secondary role to the upcoming lyric. If the host has no generated
   * secondary role, keep the preview in the current accent family instead of white.
   */
  applySecondary(color) {
    this.s.secondaryColor = typeof color === 'string' && color ? color : null;
    this.root.style.setProperty('--sky-secondary', this.s.secondaryColor ?? this.s.accent);
  }

  /** 当前行的中央歌词几何参数（对应 Swift 的 `currentLyrics(at:in:)`）。 */
  _centralOptions() {
    const scale = this.scale;
    return {
      // 当前行铺满歌词区，文本自己居中（Swift 那边这一行也是画在整块画面中央的）。
      // 不能让它收进 0.78W 的中央栏：比栏宽的长句会被 Chromium 从栏的左边缘开始排、
      // 只往右溢出，于是按整宽收缩到 0.92W 的那一行会被窗口右边缘裁掉一个字。
      // 实测：1040 宽的窗口里 16 字（收缩后 957px）就裁到了 x=1039 的边上。
      width: this.size.width,
      // Swift: `width: size.width * currentLyricsWidth` —— 这一条约束的是预览行的折行宽度
      columnWidth: this.size.width * this.s.currentWidthRatio,
      // 单行收缩的边界就是当前行的盒子宽（见上），实际用到的上限是它 × 0.92
      maxLineWidth: this.size.width,
      // 左右留白（px）。central-lyrics 拿它算**内容宽** = 盒子宽 − 2×padX，
      // 与 CSS 里那条 padding 是同一个数（见 _rescale）。
      padX: this.size.width * SKY_PAD_RATIO,
      currentLyricFontSize: this.s.currentFontSize * scale,
      secondaryLyricFontSize: this.s.secondaryFontSize * scale,
      nextLyricFontSize: this.s.nextFontSize * scale,
      nextLyricOpacity: this.s.nextOpacity,
      spacing: this.s.currentSpacing * scale,
      accentColor: this.s.accent,
      maximumPlaybackScale: this.s.maximumPlaybackScale,
      scale,
      // Swift 有 lyricsWordByWord / lyricsPseudoWordByWord 两个开关，本项目合并成
      // wordEmphasis 一个
      wordByWord: this.s.wordEmphasis,
      usesPseudoTiming: this.s.wordEmphasis,
      showTranslation: this.s.showTranslation,
    };
  }

  _ambientOptions() {
    const scale = this.scale;
    return {
      fieldWidth: this.size.width,
      fieldHeight: this.size.height,
      baseFontSize: this.s.ambientFontSize * scale,
      maximumCharacters: this.s.ambientMaxChars,
      maximumVisibleTexts: this.s.ambientMaxVisible,
      // 透明桌面模式没有背景板托住低透明度残影，稍微提亮氛围字；用户的浓度设置仍生效。
      opacityScale: this.s.ambientOpacity * (this.s.transparentBg ? 1.65 : 1),
      blurScale: this.s.ambientBlur,
      maximumTilt: this.s.ambientMaxTilt,
      driftScale: this.s.ambientDrift,
      scale,
    };
  }

  /**
   * 换一批歌词。
   *
   * 存下来的是**真实**歌词行；`this.lines` 是它与合成歌名行拼出来的结果（见
   * _composeLines）—— 合成行什么时候在、长什么样只取决于 this.track，两条时序各自
   * 更新，谁后到都不会把对方覆盖掉。
   *
   * @param {{lines:Array}} payload  buildLyrics() 的输出
   */
  setLyrics(payload) {
    this.baseLines = payload?.lines ?? [];
    this._composeLines();
    this._rebuild();
  }

  /**
   * 换歌名/歌手（宿主推来的元数据）。
   *
   * 只认**真的出现在对象里**的键：`{ title: null }` 是「把歌名清掉」，`{ artist: 'x' }`
   * 是「只改歌手」。两种时机都对得上 —— 换歌时给全量（缺的字段就是 null，整体重置，
   * 免得把上一首的歌名留在屏幕上），补推时只给变了的那一项。
   */
  setTrack(track = {}) {
    let changed = false;
    for (const key of ['title', 'artist']) {
      if (!Object.prototype.hasOwnProperty.call(track, key)) continue;
      const next = cleanTrackText(track[key]);
      if (next === this.track[key]) continue;
      this.track[key] = next;
      changed = true;
    }
    if (!changed) return;   // 补推一秒一次，没变就别重建
    this._composeLines();
    // 歌名/歌手常常是**暂停中**推来的（位置不推进），而 _loop 开头那道「位置变化不到
    // 8ms 就不干活」的闸会把这一帧整个吃掉 —— 歌名就得到下次位置推进才出现，看着像
    // 设置没生效。_rebuild 里的哨兵是 -1：abs(0 − (−1)) < 8，位置恰在 0 附近时照样会
    // 被吃掉，所以这里用 NaN（与它比较恒为 false，必然重算）。
    this._rebuild();
    this._lastFramePos = NaN;
  }

  /**
   * 把真实歌词行与合成歌名行拼成 this.lines。
   *
   * 歌名走在最前面（time = -1），于是「还没到第一句」那段前奏里它就是当前行，首句在
   * 预览位等着 —— 作者要的「歌名按歌词的逻辑显示，真正的歌词在下面等着」落地就靠这一条。
   */
  _composeLines() {
    const titleLine = buildTitleLine(this.track);
    this.lines = titleLine ? [titleLine, ...this.baseLines] : this.baseLines.slice();
  }

  /**
   * 校准播放位置。页面自己用 rAF 插值，所以调用频率可以很低。
   * @param {number} posMs
   * @param {boolean} playing
   */
  setPosition(posMs, playing = true) {
    this.clock = { posMs, at: performance.now(), playing };
  }

  _rebuild() {
    this.ambient?.clear();
    this.central?.clear();
    this.ambient = new SkylineAmbientLyrics(this.ambientRoot, this._ambientOptions());
    this.central = new SkylineCentralLyrics(this.centralRoot, this._centralOptions());
    // 回到「什么都没呈现过」，下一次 _loop 会按位置重新决定是演前奏还是直接上第一句
    this.activeIndex = NOT_PRESENTED;
    // 换歌词之后必须**立刻**渲染，不能等播放位置变化。`_loop` 开头有个「位置变化不到
    // 8ms 就不干活」的短路，而推送新歌词时位置往往是没动的（暂停中、或者和上一首推送
    // 的位置一样）—— 那时这里刚把画面清空，却没人再来渲染，悬浮窗就一直空着，直到位置
    // 下次推进。端到端测试就是这么发现它的：同一位置连推两首，第二首永远是空白。
    this._lastFramePos = -1;
  }

  /** 当前实际播放位置：外部校准 + 本地插值。 */
  positionMs() {
    const clock = this.clock;
    if (!clock.playing) return clock.posMs;
    return clock.posMs + (performance.now() - clock.at);
  }

  /** 对应 Swift 的 `activeLyricIndex`：最后一个 time <= pos 的行。 */
  _activeIndexAt(pos) {
    const lines = this.lines;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= pos) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  /**
   * 到下一行的可用时长（毫秒）。对应 Swift 的 `availableDisplayDuration`。
   * 拿不到有效值时返回 0，让 entranceDuration 走兜底。
   */
  _availableDuration(index) {
    const line = this.lines[index];
    const next = this.lines[index + 1];
    const ms = next ? next.time - line.time : line.duration;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  _advanceTo(index) {
    const line = this.lines[index];
    const next = this.lines[index + 1];
    const available = this._availableDuration(index);

    // 氛围字群的过渡时长单独一套系数（0.65 / 0.08~0.82）。
    // 合成歌名行不喂进去：那会让歌名在背景里一直漂（它是块抬头，不是唱过的词）。
    if (!line.synthetic) {
      this.ambient.advanceField(
        line.text ?? '',
        entranceDuration(available, 0.65, 0.08, 0.82, 0.82),
      );
    }
    this.central.present(line, next, available);
    this.activeIndex = index;
  }

  _loop() {
    this._raf = requestAnimationFrame(this._loop);
    if (!this.lines.length) return;

    const pos = this.positionMs();
    if (Math.abs(pos - this._lastFramePos) < 8) return; // 变化太小就不干活
    this._lastFramePos = pos;

    const index = this._activeIndexAt(pos);

    if (index < 0) {
      // 前奏：歌曲已经在放，但第一句还没到。先把第一句摆在**预览位**等着 ——
      // 到点时 present() 会从那个位置把它弹上主歌词位（见 central.presentIntro）。
      // 已经在演前奏（activeIndex === -1）就什么都不做，免得每帧重建。
      if (this.activeIndex !== -1) {
        this._rebuild();
        this.central.presentIntro(this.lines[0]);
        this.activeIndex = -1;
      }
    } else if (index < this.activeIndex) {
      // 往回 seek（用户拖了进度条）：残影的年龄已经乱了，清干净重来。
      // 必须在 _advanceTo 之前判，否则 activeIndex 已被改小，这个分支永远不成立。
      // 拖回前奏的情形 index 是 -1，走上面那个分支。
      this._rebuild();
      this._advanceTo(index);
    } else if (index !== this.activeIndex) {
      this._advanceTo(index);
    }

    this.central?.updateWordProgress(pos);
  }

  destroy() {
    cancelAnimationFrame(this._raf);
    window.removeEventListener('resize', this._onResize);
    this.central?.clear();
    this.ambient?.clear();
    this.root.innerHTML = '';
  }
}

// 下面这些与 DOM 无关，导出供离线测试直接验证
export { unit, mixed, lyricFragments, pickFragments, entranceDuration, GROWTH, cleanTrackText };
