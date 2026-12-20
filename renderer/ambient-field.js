// 氛围字群：换行时把当前行切成碎片撒进画面，随行数增长而变大、变糊、变淡，
// 到第四阶消散。
//
// 本文件是 MeloX（https://github.com/youshen2/MeloX，GPL-3.0）的衍生作品，
// 逐段移植自 `SkylineAmbientLyricsView.swift`（含同文件的 `SkylineAmbientLyricItem`
// 与 `SkylineAmbientChangeModifier`）。整体以 GPL-3.0 发布，见 ../LICENSE。

import { unit } from './deterministic-random.js';
import { EASING, transition } from './timing.js';

/** Swift: `SkylineAmbientLyricsView.maximumGrowthStage` */
const MAXIMUM_GROWTH_STAGE = 3;

/** Swift default at the normal density; higher density settings raise this quota. */
const MAXIMUM_NEW_TEXTS_PER_LINE = 4;

/**
 * 各增长阶段的放大倍数与模糊半径（Swift: `SkylineAmbientLyricItem.growthScale`
 * / `.blurRadius`）。字块每换一行升一阶，所以屏幕上任何时刻都是最近约四行歌词
 * 的残影叠在一起 —— 这就是天际屏那种「回声」感的来源。
 */
const GROWTH_SCALE = [0.78, 1, 1.26, 1.6];
const GROWTH_BLUR = [0.4, 1.1, 2.4, 4.6];

/** Swift: `SkylineAmbientLyricItem.visibleOpacity` 里那几个系数。 */
const STAGE_OPACITY = [1, 0.86, 0.62, 0.36];

/**
 * 插入 / 移除的不对称过渡（Swift: `textTransition`）。
 * 两侧都作用在字块**自身外观之上**：插入是「更糊、透明、更小」，移除是「更糊、
 * 透明、更大」，所以数值要与该阶的 blur/scale 相加、相乘，不能直接覆盖。
 */
const TEXT_TRANSITION = {
  insertion: { blurRadius: 12, opacity: 0, scale: 0.72 },
  removal: { blurRadius: 9, opacity: 0, scale: 1.2 },
};

/** 漂浮：Swift 的 `.easeInOut(duration: 9).repeatForever(autoreverses: true)`。 */
export const DRIFT_DURATION_SECONDS = 9;

/** 四阶的完整外观，方便一眼看出「越老越大越糊越淡」，也供离线测试使用。 */
export const GROWTH = GROWTH_SCALE.map((scale, stage) => ({
  scale,
  blur: GROWTH_BLUR[stage],
  opacity: STAGE_OPACITY[stage],
}));

/**
 * 把一行歌词切成碎片：英文等文字按完整单词保留，汉字/假名/韩文按字符切分；
 * 标点分隔碎片，音符等符号保留为独立碎片。密度只会改变连续 CJK 字符的组合数，
 * 不会把英文单词拆成字母。
 */
export function lyricFragments(text, maximumCharacters) {
  const fragmentLength = Math.max(1, Math.floor(Number(maximumCharacters) || 1));
  const source = String(text ?? '');
  const graphemes = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      .segment(source), ({ segment }) => segment)
    : [...source];
  const out = [];
  let word = '';
  let cjkRun = [];

  const flushWord = () => {
    if (word) out.push(word);
    word = '';
  };
  const flushCjk = () => {
    for (let start = 0; start < cjkRun.length; start += fragmentLength) {
      out.push(cjkRun.slice(start, start + fragmentLength).join(''));
    }
    cjkRun = [];
  };

  for (let index = 0; index < graphemes.length; index += 1) {
    const grapheme = graphemes[index];
    const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
      .test(grapheme);
    const isWordCharacter = /[\p{L}\p{N}]/u.test(grapheme);
    const isInternalApostrophe = /^[’']$/u.test(grapheme)
      && word
      && index + 1 < graphemes.length
      && /[\p{L}\p{N}]/u.test(graphemes[index + 1]);

    if (isCjk) {
      flushWord();
      cjkRun.push(grapheme);
    } else if (isWordCharacter || isInternalApostrophe) {
      flushCjk();
      word += grapheme;
    } else if (/^[\s\p{P}]+$/u.test(grapheme)) {
      flushWord();
      flushCjk();
    } else {
      // Swift 原实现会保留符号（例如 ♪），这里按一个字素保留。
      flushWord();
      flushCjk();
      out.push(grapheme);
    }
  }
  flushWord();
  flushCjk();
  return out;
}

/**
 * 碎片过多时**等距采样**而不是取前 N 个 —— 保证碎片来自整行的各个位置。
 * 对应 Swift 的 `selectedFragments()`。
 */
export function pickFragments(fragments, maxCount) {
  if (fragments.length <= maxCount) return fragments;
  const stride = fragments.length / maxCount;
  return Array.from({ length: maxCount }, (_, index) =>
    fragments[Math.min(Math.floor(index * stride), fragments.length - 1)]);
}

/**
 * 一个氛围字块。对应 Swift 的 `SkylineAmbientLyricItem`，三个派生属性原样保留。
 */
export class SkylineAmbientLyricItem {
  constructor(fields) {
    this.id = fields.id;
    this.text = fields.text;
    this.x = fields.x;
    this.y = fields.y;
    this.baseScale = fields.baseScale;
    this.baseOpacity = fields.baseOpacity;
    this.rotation = fields.rotation;
    this.driftX = fields.driftX;
    this.driftY = fields.driftY;
    this.growthStage = fields.growthStage ?? 0;
    this.el = null;
    this.inner = null;
  }

  get growthScale() {
    return GROWTH_SCALE[Math.min(this.growthStage, MAXIMUM_GROWTH_STAGE)];
  }

  get blurRadius() {
    return GROWTH_BLUR[Math.min(this.growthStage, MAXIMUM_GROWTH_STAGE)];
  }

  get visibleOpacity() {
    // 第 0 阶就是基准值本身，之后逐阶乘系数
    return this.baseOpacity
      * STAGE_OPACITY[Math.min(this.growthStage, MAXIMUM_GROWTH_STAGE)];
  }
}

/**
 * 氛围字群。对应 Swift 的 `SkylineAmbientLyricsView`。
 */
export class SkylineAmbientLyrics {
  constructor(root, options) {
    this.root = root;
    this.items = [];
    this.nextItemID = 0;
    this.hasSeededField = false;
    this.lastLineText = null;
    this.options = {};
    this.setOptions(options);
  }

  /**
   * 对应 Swift 的视图参数。其中 `scale` 是本项目加的：MeloX 里 12 / 9 这些模糊
   * 半径是写死的点值，而我们的字号是按窗口推导的，不跟着缩放的话大字号会配一层
   * 看不出来的糊。
   */
  setOptions(options) {
    const previousFontSize = this.options.baseFontSize;
    const previousLimit = this.options.maximumVisibleTexts;
    const previousOpacityScale = this.options.opacityScale;
    this.options = { ...this.options, ...options };
    // 字号是建元素时写死在外层 div 上的（见 _createElement），就地改参数碰不到它 ——
    // 窗口拉大之后，已经在场上的字块会一直保持旧字号，直到被淘汰为止。这里补一次；
    // 每次 resize 就改这一点样式，不重建 DOM，随机位置和成长阶段都留着。
    if (this.options.baseFontSize !== previousFontSize) {
      for (const item of this.items) {
        if (item.el) item.el.style.fontSize = `${this.options.baseFontSize ?? 0}px`;
      }
    }
    // 透明模式会抬高氛围字浓度；让已经在屏幕上的字块也立即应用新浓度。
    if (this.options.opacityScale !== previousOpacityScale) {
      for (const item of this.items) this._paint(item, { animate: false });
    }
    // 密度滑块要立刻可见：调低就裁掉多余字块，调高则用当前歌词补足空位。
    if (this.options.maximumVisibleTexts !== previousLimit) {
      const limit = this.visibleLimit();
      if (limit < (previousLimit ?? 0)) {
        this.trimToVisibleLimit(limit);
      } else if (limit > (previousLimit ?? 0) && this.lastLineText) {
        // 密度调高时立即补当前歌词的碎片，不用等下一次换行才看见变化。
        const missing = Math.max(0, limit - this.items.length);
        this.items.push(...this.makeNewItems(this.lastLineText, 0.35, missing));
      }
    }
  }

  /**
   * 换一行歌词时推进一次。对应 Swift 的 `advanceField()`。
   *
   * 注意 Swift 用**同一个动画**包住升阶、新增、裁剪三件事（`withAnimation`
   * 一次性提交），所以这里也只有一条 transition 时长。
   */
  advanceField(lineText, transitionDuration) {
    this.lastLineText = String(lineText ?? '');
    // 1) 老的升一阶；已经到顶的直接丢弃（走移除过渡）
    const survivors = [];
    for (const item of this.items) {
      if (item.growthStage < MAXIMUM_GROWTH_STAGE) {
        item.growthStage += 1;
        this._applyStage(item, transitionDuration);
        survivors.push(item);
      } else {
        this._remove(item, transitionDuration);
      }
    }

    // 2) 从当前行取碎片追加。上限为 0 就是「关掉氛围字群」，一个都不该建 —— 建了
    //    也会立刻被下面那步裁掉，只是白跑一趟过渡。
    if (this.visibleLimit() > 0) {
      survivors.push(...this.makeNewItems(lineText, transitionDuration));
    }

    // 3) 只保留最后 N 个（Swift: `suffix(max(maximumVisibleTexts, 1))`）。
    //    本项目的上限是**用户设置**（设置页里的「氛围字密度」，0 = 关），所以不能再
    //    像 Swift 那样夹到至少 1；夹取只负责把畸形值挡在外面（见 visibleLimit）。
    const limit = this.visibleLimit();
    if (survivors.length > limit) {
      survivors
        .splice(0, survivors.length - limit)
        .forEach((item) => this._remove(item, transitionDuration));
    }

    // 注意不能用 `slice(-limit)`：limit 为 0 时 -0 就是 0，等于「一个都别裁」。
    this.items = limit > 0 ? survivors.slice(-limit) : [];
    this.hasSeededField = true;
  }

  /**
   * 场上最多留几个字块。设置页里那根「氛围字密度」滑块（0 = 关掉氛围字群）。
   *
   * 只做「挡住畸形值」的夹取：非有限数按 1（和 Swift 的默认一致），负数按 0，
   * 其余向下取整。**不**夹到至少 1 —— 0 是个有意义的值。
   */
  visibleLimit() {
    const raw = this.options.maximumVisibleTexts ?? 1;
    if (!Number.isFinite(raw)) return 1;
    return Math.max(0, Math.floor(raw));
  }

  /** 密度越高，歌词碎片越短，且每行新增数随可见上限增长。 */
  newTextsPerLine() {
    const limit = this.visibleLimit();
    if (limit === 0) return 0;
    return Math.min(limit, Math.max(
      MAXIMUM_NEW_TEXTS_PER_LINE,
      Math.ceil(limit / (MAXIMUM_GROWTH_STAGE + 1)),
    ));
  }

  /** 对应 Swift 的 `trimToVisibleLimit(_:)`。上限被调小时由 setOptions 调用。 */
  trimToVisibleLimit(limit) {
    if (this.items.length <= limit) return;
    const overflow = this.items.splice(0, this.items.length - limit);
    // Swift 这里用 `.easeOut(duration: 0.35)`，与换行过渡的 smooth 不同；它本就只在
    // 「可见上限被改变」时触发 —— 本项目里就是用户拖那根密度滑块。
    overflow.forEach((item) => this._remove(item, 0.35, EASING.easeOut));
  }

  /** 对应 Swift 的 `makeNewItems()`。 */
  makeNewItems(lineText, transitionDuration, maximumCount = this.newTextsPerLine()) {
    const fieldWidth = Math.max(0,
      Number(this.options.fieldWidth) || this.root.clientWidth || window.innerWidth || 0);
    const fieldHeight = Math.max(0,
      Number(this.options.fieldHeight) || this.root.clientHeight || window.innerHeight || 0);
    return this.selectedFragments(lineText, maximumCount).map((fragment) => {
      // Swift: `defer { nextItemID += 1 }`，先取号再自增
      const identifier = this.nextItemID;
      this.nextItemID += 1;

      const seed = (BigInt(identifier + 1) * 0x9e3779b97f4a7c15n)
        & ((1n << 64n) - 1n);
      // 位置用真随机铺满画面（Swift 用 SystemRandomNumberGenerator）；
      // 其余属性用确定性种子，碎片一生不变
      const randomX = Math.random();
      const randomY = Math.random();
      const scaleVariation = 0.82 + unit(seed ^ 0xbf58476d1ce4e5b9n) * 0.36;
      const opacityVariation = 0.15 + unit(seed ^ 0xd6e8feb86659fd93n) * 0.09;
      const signedRotation = unit(seed ^ 0xa0761d6478bd642fn) * 2 - 1;
      const driftDirectionX = randomX < 0.5 ? 1 : -1;
      const driftDirectionY = randomY < 0.5 ? -1 : 1;

      const item = new SkylineAmbientLyricItem({
        id: identifier,
        text: fragment,
        // 位置保存为视口内的 CSS 像素。resize 更新可用区域，但不重算已有字块的位置。
        x: randomX * fieldWidth,
        y: randomY * fieldHeight,
        baseScale: scaleVariation,
        baseOpacity: opacityVariation,
        rotation: signedRotation * (this.options.maximumTilt ?? 0),
        driftX: driftDirectionX
          * (6 + unit(seed ^ 0xe7037ed1a0b428dbn) * 12),
        driftY: driftDirectionY
          * (2 + unit(seed ^ 0x8ebc6af09c88c6e3n) * 4),
        growthStage: 0,
      });

      this._createElement(item);

      // 插入过渡：先落到 active（更糊/透明/更小），下一帧再回到 identity
      const insert = TEXT_TRANSITION.insertion;
      this._paint(item, {
        blurOffset: insert.blurRadius * this._scale(),
        scaleFactor: insert.scale,
        opacity: insert.opacity,
        animate: false,
      });
      requestAnimationFrame(() => {
        // 上限很小时，刚建出来的字块可能当帧就被裁掉了，别再把它拉回本位
        if (item.removed || !item.el?.isConnected) return;
        this._applyStage(item, transitionDuration);
      });

      return item;
    });
  }

  /** 碎片过多时等距采样；短歌词重复取样到密度配额，位置仍各自随机。 */
  selectedFragments(text, maximumCount = this.newTextsPerLine()) {
    if (maximumCount <= 0) return [];
    // 密度只决定选取/显示多少块；切分规则只由 maximumCharacters 决定，
    // 不随 density 改变，英文单词也始终保持完整。
    const fragments = lyricFragments(text, this.options.maximumCharacters);
    if (!fragments.length) return [];
    if (fragments.length >= maximumCount) return pickFragments(fragments, maximumCount);
    // 短歌词也按密度补足本行配额；每个副本仍来自原歌词，只是落在不同位置。
    return Array.from({ length: maximumCount }, (_, index) =>
      fragments[Math.floor(index * fragments.length / maximumCount)]);
  }

  /** @deprecated 保留给旧调用点，直接用上面的模块级 `lyricFragments` 即可。 */
  lyricFragments(text) {
    return lyricFragments(text, this.options.maximumCharacters);
  }

  /** 建元素。外层管定位与漂浮，内层管缩放/旋转/模糊/透明度 —— 两套 transform
   *  各占一层才不会互相覆盖（Swift 里靠 modifier 顺序，CSS 里只能靠嵌套）。 */
  _createElement(item) {
    const el = document.createElement('div');
    el.className = 'sky-amb';
    el.style.left = `${item.x}px`;
    el.style.top = `${item.y}px`;

    const driftScale = this.options.driftScale ?? 1;
    el.style.setProperty('--dx', `${item.driftX * driftScale}px`);
    el.style.setProperty('--dy', `${item.driftY * driftScale}px`);
    el.style.fontSize = `${this.options.baseFontSize ?? 0}px`;

    const inner = document.createElement('span');
    inner.className = 'sky-amb-inner';
    inner.textContent = item.text;
    el.appendChild(inner);

    item.el = el;
    item.inner = inner;
    this.root.appendChild(el);
  }

  /** 把某一阶的外观写到 DOM。`blurOffset` / `scaleFactor` / `opacity` 是叠加在
   *  自身外观之上的过渡修正量（对应 Swift 的 `SkylineAmbientChangeModifier`）。 */
  _paint(item, { blurOffset = 0, scaleFactor = 1, opacity = null, animate = true, duration = 0, easing = EASING.smooth } = {}) {
    if (!item.inner) return;
    const inner = item.inner;
    inner.style.transition = animate ? this._transitionValue(duration, easing) : 'none';

    const blur = item.blurRadius * (this.options.blurScale ?? 1) * this._scale() + blurOffset;
    const scale = item.baseScale * item.growthScale * scaleFactor;
    inner.style.transform = `scale(${scale}) rotate(${item.rotation}deg)`;
    inner.style.filter = `blur(${blur}px)`;
    inner.style.opacity = String(
      opacity ?? item.visibleOpacity * (this.options.opacityScale ?? 1),
    );
  }

  /** 升阶 / 落位：对应 Swift 里 `withAnimation(.smooth(duration:))` 的那次重绘。 */
  _applyStage(item, duration) {
    this._paint(item, { animate: true, duration });
  }

  /** 移除：先播移除过渡，再从 DOM 摘掉（Swift 的 `.transition(.asymmetric(removal:))`）。 */
  _remove(item, duration, easing = EASING.smooth) {
    if (!item.inner || item.removed) return;
    item.removed = true;
    const removal = TEXT_TRANSITION.removal;
    this._paint(item, {
      animate: true,
      duration,
      easing,
      blurOffset: removal.blurRadius * this._scale(),
      scaleFactor: removal.scale,
      opacity: removal.opacity,
    });
    const delay = Math.max(duration, 0.08) * 1000 + 60;
    setTimeout(() => item.el?.remove(), delay);
  }

  _transitionValue(duration, easing) {
    return transition(duration, easing, 'transform', 'opacity', 'filter');
  }

  /** MeloX 里那些写死的点值（模糊半径）要跟着字号一起缩放。 */
  _scale() {
    return this.options.scale ?? 1;
  }

  clear() {
    this.items.forEach((item) => item.el?.remove());
    this.items = [];
    this.nextItemID = 0;
    this.hasSeededField = false;
    this.lastLineText = null;
  }
}

export { MAXIMUM_GROWTH_STAGE, MAXIMUM_NEW_TEXTS_PER_LINE };
