// 中央歌词：当前行 + 下一行预览 + 上一行的退场。
//
// 本文件是 MeloX（https://github.com/youshen2/MeloX，GPL-3.0）的衍生作品，
// 逐段移植自 `SkylineCentralLyricsView.swift`。整体以 GPL-3.0 发布，见 ../LICENSE。
//
// ── 布局对照 ────────────────────────────────────────────────
// Swift 是一棵 VStack（当前行、下一行，间距 spacing），整棵居中于画面中心；
// 退场行放在 `.background{}` 里 —— 那里不参与布局，只是叠在 VStack 的bounds上
// 再按 offset 走。对应到 DOM：
//
//   .sky-central            ← GeometryReader 的框
//     .sky-central-anchor   ← VStack（flex column，居中）
//       .sky-outgoing-layer ← .background{}
//       .sky-current        ← 流内
//       .sky-next           ← 流内
//
// 当前行**不在**画面正中，而是被「间距 + 下一行高」顶上去半个行高；退场行的
// 起点正好是当前行原来的落点，所以看起来是同一行字在往上飘。

import { EASING, entranceDuration, transition } from './timing.js';

function unitProgress(value) {
  return Math.max(0, Math.min(1, value));
}

function smootherStep(value) {
  const progress = unitProgress(value);
  return progress * progress * progress * (progress * (progress * 6 - 15) + 10);
}

// ── 字号固定 + 折排 ─────────────────────────────────────────
// 字号的**上限是用户设置值**（见 skyline.js 的 _computeScale），**与行内容无关** ——
// 同一屏里几行歌词的字号因此是一致的。
//
// 长句靠**折排**容纳，不靠缩字号：一排放不下就折成两排，两排还放不下的超长句
// 才缩它自己（下限 0.6 倍）。所以正常句子的字号完全一致，只有病态长句会变小。
//
// MeloX 的预览行正是这个策略：`.lineLimit(2)` + `.minimumScaleFactor(0.72)`。
//
// `padX` 是左右留白（skyline.js 的 --sky-pad-x）。CSS 已经用 padding 把文字推进来了，
// 所以这里的折排宽度必须按**内容宽**（盒子宽 − 2×padX）算 —— 按盒子宽算会以为那
// 一排放得下，于是不缩字号，文字就贴着留白边界往外挤。
const FIT_WIDTH_RATIO = 0.98;  // 行宽上限占**内容宽**的比例
const FIT_MIN_RATIO = 0.6;     // 超长句字号的下限倍率
const NARROW_CHAR_RATIO = 0.55; // 非全角字符按 0.55 个字号宽估
const MAX_ROWS = 2;            // 折到这个排数以内就不缩字号

/** 全角字符（汉字、假名、全角标点……）在等宽意义上占一个字号宽。 */
function isWideChar(ch) {
  const c = ch.codePointAt(0);
  return (
    (c >= 0x1100 && c <= 0x115f) ||   // 谚文字母
    (c >= 0x2e80 && c <= 0xa4cf) ||   // 部首扩展 ~ 彝文（含中日韩标点、假名）
    (c >= 0xac00 && c <= 0xd7a3) ||   // 谚文音节
    (c >= 0xf900 && c <= 0xfaff) ||   // 兼容汉字
    (c >= 0xfe30 && c <= 0xfe4f) ||   // 中日韩兼容形式
    (c >= 0xff00 && c <= 0xff60) ||   // 全角形式
    (c >= 0xffe0 && c <= 0xffe6) ||   // 全角符号
    (c >= 0x20000 && c <= 0x3fffd)    // 扩展区汉字
  );
}

/** 整行折合「几个字号宽」。汉字算 1，其余按 0.55 估。 */
function countUnits(text) {
  let units = 0;
  for (const ch of text ?? '') units += isWideChar(ch) ? 1 : NARROW_CHAR_RATIO;
  return units;
}

export class SkylineCentralLyrics {
  constructor(root, options) {
    this.root = root;

    this.anchor = document.createElement('div');
    this.anchor.className = 'sky-central-anchor';
    this.outgoingLayer = document.createElement('div');
    this.outgoingLayer.className = 'sky-outgoing-layer';
    this.anchor.appendChild(this.outgoingLayer);
    this.root.appendChild(this.anchor);

    // ── 对应 Swift 的一串 @State ──
    this.displayedLine = null;
    this.displayedNextLine = null;
    this.outgoingLine = null;
    this.currentLyricHeight = 0;
    this.nextLyricHeight = 0;
    this.promotionSourceHeight = 0;
    this.currentLyricReveal = 1;
    this.nextLyricReveal = 1;
    this.nextLyricPositionProgress = 1;
    this.outgoingLyricProgress = 1;
    this.hasPresentedInitialLine = false;

    // ── DOM 引用 ──
    this.currentEl = null;
    this.nextEl = null;
    this.outgoingEl = null;
    this.currentElLine = null;
    this.nextElLine = null;
    this.outgoingElLine = null;
    this.currentWords = null;

    /** Swift: `lyricEntranceDuration`。同时用作逐字上浮的延迟。 */
    this.lyricEntranceDuration = 0.46;
    this._wordEmphasisReadyAt = 0;
    /** 每次换行自增；异步回调靠它判断自己是不是已经被下一次换行取代（对应
     *  SwiftUI `.task(id: line.id)` 的自动取消）。 */
    this._generation = 0;
    this._raf = 0;
    this._exitTimer = 0;

    this.setOptions(options);
  }

  // ── 视图参数 ────────────────────────────────────────────────
  // 单位一律是**渲染后的像素**（也就是已经乘过窗口缩放的值），这样量出来的
  // 高度和字号是同一套单位，下面那些偏移量算出来才自洽。
  // `scale` 是另一回事：它只用来缩放 MeloX 里写死的点值（72 / 28 / 7 / 10）。

  setOptions(options) {
    this.options = { ...this.options, ...options };
    this.anchor.style.width = `${this.width}px`;
    this.anchor.style.gap = `${this.spacing}px`;
    // 字号、行高、收缩倍率都随尺寸变，就地重刷一遍。**不重建 DOM** —— 重建会丢掉
    // 正在播的入场进度和逐字高亮，而拖窗口时 resize 是每帧一次。
    if (this.currentEl) {
      this.currentEl.style.fontSize = `${this.currentLyricFontSize}px`;
      // 主行颜色是 _applyStyle 写入的行内样式，不能像背景和预览行那样只靠 CSS 变量继承。
      // 取色异步完成时会通过 Skyline.applyAccent → setOptions 更新 accentColor；同步重写
      // 当前行，才能让正在播放的歌词也从上一首的颜色切换到新颜色。入场未完成时仍保持白色，
      // 由入场结束的 _applyStyle 再切到最新主题色。
      const currentColor = this.currentLyricReveal >= 1 ? this.accentColor : '#ffffff';
      if (this.currentEl.style.color !== currentColor) this.currentEl.style.color = currentColor;
      this._applySecondaryFontSize(this.currentEl);
      this.currentLyricHeight = this._measure(this.currentEl, this.currentLyricFontSize * 1.2);
    }
    if (this.nextEl) {
      this.nextEl.style.fontSize = `${this.nextLyricFontSize}px`;
      this.nextEl.style.width = `${this.columnWidth}px`;
      this.nextLyricHeight = this._measure(this.nextEl, this.nextLyricFontSize * 1.2);
    }
    if (this.outgoingEl) {
      this.outgoingEl.style.fontSize =
        `${this._fontSizeFor(this.outgoingElLine, this.currentLyricBaseFontSize, this.maxLineWidth)}px`;
      this.outgoingEl.style.color = this.accentColor;
    }
  }

  get accentColor() { return this.options.accentColor ?? '#ff9ec4'; }
  get width() { return this.options.width ?? 800; }
  /**
   * 预览行的列宽（MeloX 的 `currentLyricsWidth`，0.78W）。
   *
   * 只有预览行收在这个栏宽里（Swift 那边是那棵 VStack 的宽度 + `.lineLimit(2)`，预览行
   * 折成两行是原项目的观感）。当前行**不**收 —— 它比栏宽时，Chromium 会把整行从栏的
   * 左边缘开始排、只往右溢出，而逐行收缩是按歌词区整宽算的，于是「判定为放得下」的长句
   * 会被窗口右边缘裁掉一个字。当前行铺满整宽，文本自己居中，才不会裁。
   */
  get columnWidth() { return this.options.columnWidth ?? this.width; }
  /**
   * 单行可用的最大宽度（px）；实际边界是它再乘 FIT_WIDTH_RATIO。由 skyline.js 按
   * **歌词区宽度**推出来传进来，也就是当前行盒子的宽度 —— 两者必须一致，见 columnWidth。
   */
  get maxLineWidth() { return this.options.maxLineWidth ?? this.width; }
  /** 左右留白（px），由 skyline.js 按歌词区宽度算好传进来，与 CSS 的 padding 同值。 */
  get padX() { return this.options.padX ?? 0; }

  /**
   * 盒子的**内容宽** = 盒子宽 − 两侧留白。折排与缩字号都按它算：CSS 的
   * `padding-inline: var(--sky-pad-x)` 已经把文字限制在这个宽度里了。
   */
  _contentWidth(boxWidth) {
    return Math.max((boxWidth || 0) - this.padX * 2, 0);
  }
  get spacing() { return this.options.spacing ?? 26; }
  get currentLyricBaseFontSize() { return this.options.currentLyricFontSize ?? 58; }
  get secondaryLyricFontSize() { return this.options.secondaryLyricFontSize ?? 24; }
  get nextLyricBaseFontSize() { return this.options.nextLyricFontSize ?? 22; }
  /** 实际用的字号 = 基准 × 该行的倍率（见 _fitFactor）。当前行铺满整宽，按整宽判。 */
  get currentLyricFontSize() {
    return this._fontSizeFor(
      this.currentElLine, this.currentLyricBaseFontSize, this.maxLineWidth);
  }
  /** 预览行收在 0.78W 的中央栏里，折排宽度比当前行窄，得按它自己的盒子判。 */
  get nextLyricFontSize() {
    return this._fontSizeFor(
      this.nextElLine, this.nextLyricBaseFontSize, this.columnWidth);
  }
  get nextLyricOpacity() { return this.options.nextLyricOpacity ?? 0.34; }
  get maximumPlaybackScale() { return this.options.maximumPlaybackScale ?? 1.08; }

  /** MeloX 里写死的点值要跟着字号一起缩放，否则大字号会配一圈看不见的糊。 */
  _scaled(points) { return points * (this.options.scale ?? 1); }

  /**
   * 这一行的字号倍率。**折到 MAX_ROWS 排以内就不缩**，也就是说正常句子恒为 1 ——
   * 同一屏里几行的字号因此完全一致。只有折满两排还放不下的超长句才缩它自己，
   * 下限 0.6（再小就该换更多排了，而那会让矮窗口装不下）。
   *
   * 用字符宽度**估算**，不用 getBoundingClientRect：这个值在每次 resize 都要重算，
   * 量一次就强制一次回流；而且 jsdom 里量什么都是 0，估算才测得到。汉字按一个字
   * 字号宽、其余按 0.55 估 —— 歌词以汉字为主，误差在可接受范围内。
   *
   * @param {string} text
   * @param {number} baseFontSize 基准字号（px）
   * @param {number} boxWidth     该行的盒子宽（px）。当前行铺满整宽、预览行收在
   *                              0.78W 的中央栏里，两者可用宽度不同，必须分开传。
   *                              这里会自动扣掉两侧留白，按**内容宽**算。
   */
  _fitFactor(text, baseFontSize, boxWidth) {
    if (!text || baseFontSize <= 0) return 1;
    const natural = countUnits(text) * baseFontSize;
    const limit = (this._contentWidth(boxWidth || this.maxLineWidth) || 1) * FIT_WIDTH_RATIO;
    if (natural <= limit * MAX_ROWS) return 1;   // 两排内放得下 → 用统一字号
    return Math.max((limit * MAX_ROWS) / natural, FIT_MIN_RATIO);
  }

  /** 某一行实际用的字号。正常句子恒等于基准字号，只有超长句才小一点。 */
  _fontSizeFor(line, baseFontSize, boxWidth) {
    return baseFontSize * this._fitFactor(line?.text, baseFontSize, boxWidth);
  }

  // ── 派生量（与 Swift 同名，便于对照）──────────────────────────

  /** Swift: `currentLyricStartingScale` —— 新行从多大开始长大。 */
  get currentLyricStartingScale() {
    return Math.min(
      Math.max(this.nextLyricFontSize / Math.max(this.currentLyricFontSize, 1), 0.35),
      0.95,
    );
  }

  /** Swift: `currentLyricStartOffset` —— 新行从多低的地方升上来。 */
  get currentLyricStartOffset() {
    const sourceHeight = Math.max(this.promotionSourceHeight, this.nextLyricFontSize);
    return this.currentLyricHeight * 0.5 + this.spacing + sourceHeight * 0.5;
  }

  /** Swift: `nextLyricStartOffset` —— 预览行从多低的地方升上来。 */
  get nextLyricStartOffset() {
    return Math.max(this.nextLyricFontSize * 3.4, this._scaled(72));
  }

  /** Swift: `outgoingLyricOffset` —— 退场行的纵向位置。 */
  get outgoingLyricOffset() {
    // 起点先往下挪半个「行距 + 被升格行高」，正好是它还在流里时的落点，
    // 然后再往上走，重心才落在原位附近而不是凭空出现
    const sourceOffset = -(this.spacing + this.promotionSourceHeight) * 0.5;
    const upwardTravel = Math.max(this.currentLyricFontSize * 0.55, this._scaled(28));
    return sourceOffset - upwardTravel * this.outgoingLyricProgress;
  }

  /** Swift: `outgoingLyricBlurRadius` —— 模糊是随进度长出来的，不是一开始就糊。 */
  get outgoingLyricBlurRadius() {
    return Math.max(this.currentLyricFontSize * 0.12, this._scaled(7))
      * this.outgoingLyricProgress;
  }

  /**
   * Swift: `outgoingLyricScale`。
   * 关键：退场行是**放大**着化开的（1 → maximumPlaybackScale），不是缩小。
   * 只有「有时序的歌词」才放大 —— 没有逐字也没有行时长的行，Swift 让它保持 1。
   */
  get outgoingLyricScale() {
    if (!this.outgoingLine || !this.usesTimedLyrics(this.outgoingLine)) return 1;
    return Math.max(this.maximumPlaybackScale, 1);
  }

  /**
   * 有没有**真实**的逐字数据（网易云的 yrc）。只有它才驱动逐字高亮。
   *
   * 这跟下面的 usesTimedLyrics 是**有意分开的两个判据**，别合并：
   *   * 本函数管逐字高亮 —— 只认真数据。没有 yrc 的歌整行一起走，不做伪逐字。
   *   * usesTimedLyrics 管退场放大 —— 沿用 MeloX 的判据（含伪时序回退），
   *     因为「上一行放大着化开」是换行的主要观感，跟逐字是两回事。
   */
  hasRealWords(line) {
    return Boolean(this.options.wordByWord) && Boolean(line?.words?.length);
  }

  /** Swift: `usesTimedLyrics(for:)`。只用于 outgoingLyricScale，见 hasRealWords。 */
  usesTimedLyrics(line) {
    if (!line) return false;
    if (this.hasRealWords(line)) return true;
    return Boolean(this.options.usesPseudoTiming)
      && (line.duration ?? 0) > 0
      && (line.text ?? '') !== '';
  }

  // ── 呈现新行 ────────────────────────────────────────────────

  /**
   * 前奏态：歌曲已经在放，但第一句还没到 —— 先把它摆在**预览位**等着。
   *
   * 要紧的是最后那个 `hasPresentedInitialLine = true`。`present()` 里
   * `shouldAnimate` 取的就是它，所以置真之后，第一句真正开始时那次 present()
   * 才会走入场动画 —— 那一行是从预览位弹到主歌词位的，而不是凭空落位。
   * 少了这一句，前奏里摆得好好的预览会在开唱瞬间「啪」地跳上去，弹的动作没了。
   *
   * 这是本项目的扩展，MeloX 没有对应实现：它的 activeLyricIndex 在没有
   * highlightedLyricID 时直接退回第 0 行，压根不区分「前奏」和「正在唱」。
   */
  presentIntro(line) {
    this._generation += 1;
    cancelAnimationFrame(this._raf);
    clearTimeout(this._exitTimer);
    this.outgoingLine = null;
    this._removeOutgoing();

    this.displayedLine = null;
    this.displayedNextLine = line ?? null;
    this.promotionSourceHeight = 0;
    // 预览行直接在本位显示，不做入场：它「早就在那儿了」，是接下来那一行要从
    // 这里升上去，而不是它自己要飞进来。
    this.currentLyricReveal = 1;
    this.nextLyricReveal = 1;
    this.nextLyricPositionProgress = 1;
    this.outgoingLyricProgress = 1;
    this.hasPresentedInitialLine = true;

    this._syncStructure();
    this._applyStyle(false);
  }

  /**
   * 对应 Swift 的 `presentCurrentLyrics()`。
   *
   * Swift 用两次 `await Task.sleep` 分三拍（落起始状态 → 播入场 → 摘掉退场行）。
   * 这里改用 rAF：宿主和测试都是靠 rAF 推进时间线的，用 `await` 会脱离那条线，
   * 动画在离屏/无头环境下就永远播不完。
   */
  present(line, nextLine, availableMs) {
    const generation = ++this._generation;
    const shouldAnimate = this.hasPresentedInitialLine;
    // 必须在换掉预览文字**之前**量：此刻的预览行正是马上要升格上来的那一行
    const sourceHeight = this.nextLyricHeight;
    const previousLine = this.displayedLine;

    this.lyricEntranceDuration = entranceDuration(availableMs, 0.72, 0.06, 0.46, 0.46);

    // ── withAnimation(nil)：起始状态直接落位，不播 ──
    this.outgoingLine = shouldAnimate ? previousLine : null;
    this.outgoingLyricProgress = shouldAnimate ? 0 : 1;
    this.displayedLine = line;
    this.displayedNextLine = nextLine ?? null;
    this.promotionSourceHeight = sourceHeight;
    this.currentLyricReveal = shouldAnimate ? 0 : 1;
    this.nextLyricReveal = shouldAnimate ? 0 : 1;
    this.nextLyricPositionProgress = shouldAnimate ? 0 : 1;
    this.hasPresentedInitialLine = true;
    // Swift: `playbackScaleStartDelay: lyricEntranceDuration` —— 入场没走完之前
    // 不提前上浮逐字，否则「整行入场」和「逐字移动」两套动画会打架
    this._wordEmphasisReadyAt = performance.now()
      + (shouldAnimate ? this.lyricEntranceDuration * 1000 : 0);

    this._syncStructure();
    this._applyStyle(false);
    if (!shouldAnimate) return;

    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(() => {
      if (generation !== this._generation) return;
      // 对应 Swift 的四处 withAnimation，各用各的曲线（见 _applyStyle）
      this.currentLyricReveal = 1;
      this.outgoingLyricProgress = 1;
      this.nextLyricPositionProgress = 1;
      this.nextLyricReveal = 1;
      this._applyStyle(true);

      // 对应 Swift 的 `withAnimation(nil) { outgoingLine = nil }`
      clearTimeout(this._exitTimer);
      this._exitTimer = setTimeout(() => {
        if (generation !== this._generation) return;
        this.outgoingLine = null;
        this._removeOutgoing();
      }, this.lyricEntranceDuration * 1000);
    });
  }

  // ── 重绘（对应 SwiftUI 声明式 body 的那部分）─────────────────

  _syncStructure() {
    // ── 当前行：每行新建一个，旧的整块丢掉 ──
    // （旧行不留在流里 —— MeloX 把它放进 .background，那里不占位）
    if (this.currentElLine !== this.displayedLine) {
      this.currentEl?.remove();
      this.currentEl = null;
      this.currentWords = null;
      this.currentElLine = this.displayedLine;
      if (this.displayedLine) {
        this.currentEl = this._buildCurrentEl(this.displayedLine);
        // 插在 next 之前，流里的顺序才是 [当前行, 下一行]
        this.anchor.insertBefore(this.currentEl, this.nextEl ?? null);
      }
    }

    // ── 下一行：文本变了就换文本（SwiftUI 里是同一个视图换内容，不算插入）──
    const wantNext = this.displayedNextLine;
    if (!wantNext) {
      this.nextEl?.remove();
      this.nextEl = null;
      this.nextElLine = null;
    } else {
      if (!this.nextEl) {
        this.nextEl = document.createElement('div');
        this.nextEl.className = 'sky-next';
        // 宽度也得在这里落一次，理由同下面的字号：新建的元素拿不到 setOptions 那次赋值，
        // 而 `.sky-next` 的 CSS 里没有宽度（靠 100% 继承），不设就变成铺满整宽，
        // 预览行的折行宽度就跟着当前行走。（容器 align-items: center 会居中这个盒子。）
        this.nextEl.style.width = `${this.columnWidth}px`;
        this.anchor.appendChild(this.nextEl);
      }
      if (this.nextElLine !== wantNext) {
        this.nextEl.textContent = wantNext.text ?? '';
        this.nextElLine = wantNext;
        // 字号必须在这里落一次：CSS 里 .sky-next 没写字号（靠继承），而 setOptions
        // 只在元素已存在时才刷 —— 于是新建出来的预览行一直吃的是继承来的字号，
        // nextLyricFontSize 这个参数实际上不生效。逐行收缩也要求它按自己的文本算。
        this.nextEl.style.fontSize = `${this.nextLyricFontSize}px`;
      }
    }

    // ── 退场残影 ──
    if (this.outgoingLine) {
      if (!this.outgoingEl || this.outgoingElLine !== this.outgoingLine) {
        this.outgoingEl?.remove();
        this.outgoingEl = this._buildOutgoingEl(this.outgoingLine);
        this.outgoingLayer.appendChild(this.outgoingEl);
        this.outgoingElLine = this.outgoingLine;
      }
    } else {
      this._removeOutgoing();
    }

    // ── 量高度 ──
    // Swift 用 onGeometryChange 异步测量；这里同步量。transform 不影响
    // offsetHeight，所以量到的就是未经缩放/位移的原始高度，与 SwiftUI 一致。
    if (this.currentEl) {
      this.currentLyricHeight = this._measure(
        this.currentEl, this.currentLyricFontSize * 1.2);
    }
    if (this.nextEl) {
      this.nextLyricHeight = this._measure(
        this.nextEl, this.nextLyricFontSize * 1.2);
    }
  }

  _applyStyle(animate) {
    const dur = this.lyricEntranceDuration;
    const reveal = this.currentLyricReveal;
    const startScale = this.currentLyricStartingScale;
    const nextOpacity = this.nextLyricOpacity;

    if (this.currentEl) {
      const el = this.currentEl;
      el.style.transition = animate
        ? transition(dur, EASING.spring, 'transform', 'opacity', 'color')
        : 'none';
      el.style.transform =
        `translateY(${(this.currentLyricStartOffset * (1 - reveal)).toFixed(2)}px)`
        + ` scale(${(startScale + (1 - startScale) * reveal).toFixed(4)})`;
      el.style.opacity = String(nextOpacity + (1 - nextOpacity) * reveal);
      // Swift: `.white.mix(with: accentColor, by: currentLyricReveal, in: .perceptual)`
      // —— 入场时是白的，落位后**完全**变成主题色。
      // CSS 的 color 过渡在 sRGB 空间插值，与 .perceptual 在中途略有差别，但两端
      // 锚点一致（白 / 主题色），落位后的颜色和原项目一模一样。
      el.style.color = reveal >= 1 ? this.accentColor : '#ffffff';
    }

    if (this.nextEl) {
      const el = this.nextEl;
      // 位置走 spring、透明度走 timingCurve(0.16,0.84,0.24,1) —— 两条曲线不同，
      // 只能拆成两条 transition
      el.style.transition = animate
        ? `${transition(dur, EASING.spring, 'transform')}, `
          + transition(dur, EASING.timingCurve, 'opacity')
        : 'none';
      el.style.transform =
        `translateY(${(this.nextLyricStartOffset * (1 - this.nextLyricPositionProgress)).toFixed(2)}px)`;
      el.style.opacity = String(nextOpacity * this.nextLyricReveal);
    }

    if (this.outgoingEl) {
      const el = this.outgoingEl;
      el.style.transition = animate
        ? transition(dur, EASING.easeOut, 'transform', 'opacity', 'filter')
        : 'none';
      el.style.fontSize =
        `${this._fontSizeFor(this.outgoingElLine, this.currentLyricBaseFontSize, this.maxLineWidth)}px`;
      // 相对 .sky-outgoing-layer 居中，再按 offset 走
      el.style.transform =
        `translate(-50%, -50%)`
        + ` translateY(${this.outgoingLyricOffset.toFixed(2)}px)`
        + ` scale(${this.outgoingLyricScale})`;
      el.style.filter = `blur(${this.outgoingLyricBlurRadius.toFixed(2)}px)`;
      el.style.opacity = String(1 - this.outgoingLyricProgress);
    }
  }

  // ── 元素构造 ────────────────────────────────────────────────

  _buildCurrentEl(line) {
    const el = document.createElement('div');
    el.className = 'sky-current';
    el.style.fontSize =
      `${this._fontSizeFor(line, this.currentLyricBaseFontSize, this.maxLineWidth)}px`;
    this._fillLine(el, line);
    return el;
  }

  /**
   * 退场行。Swift 在这里渲染的是一个全新的 `Text` —— 没有逐字高亮、没有译文。
   * 所以不能把旧的当前行元素挪过来复用，得按文本重建。
   *
   * 字号也按**它自己的**文本算：退场行往往比当前行长，用当前行的倍率会溢出去。
   */
  _buildOutgoingEl(line) {
    const el = document.createElement('div');
    el.className = 'sky-outgoing';
    el.textContent = line.text ?? '';
    el.style.fontSize =
      `${this._fontSizeFor(line, this.currentLyricBaseFontSize, this.maxLineWidth)}px`;
    el.style.color = this.accentColor;
    return el;
  }

  _fillLine(el, line) {
    // 逐字高亮只认**真实**逐字数据，没有就整行走（不再按行时长均分造伪逐字）。
    const words = this.hasRealWords(line) ? line.words : [];
    el.textContent = '';

    if (words.length) {
      for (const word of words) word.els = this._appendWord(el, word);
    } else {
      el.textContent = line.text ?? '';
    }

    // MeloX 的天际屏中央视图是 `showsTranslation: false`（译文在标准歌词页里
    // 显示）。这里保留成可选项，默认沿用本项目原有的开启状态。
    //
    // `subAlways` 是给合成歌名行用的（见 skyline.js 的 buildTitleLine）：它把歌手放在
    // 这一行里显示，但歌手不是译文 —— 关掉副歌词不该把歌手一起关掉。
    if ((this.options.showTranslation || line.subAlways) && line.translation) {
      const translation = document.createElement('div');
      translation.className = line.subAlways ? 'sky-translation sky-sub' : 'sky-translation';
      translation.textContent = line.translation;
      if (!line.subAlways) this._applySecondaryFontSizeToElement(translation);
      el.appendChild(translation);
    }

    this.currentWords = words.length ? words : null;
  }

  /** 副歌词有自己的字号；合成歌名行里的歌手（sky-sub）沿用原有大小。 */
  _applySecondaryFontSize(el) {
    this._applySecondaryFontSizeToElement(
      el?.querySelector('.sky-translation:not(.sky-sub)'),
    );
  }

  _applySecondaryFontSizeToElement(el) {
    if (el) el.style.fontSize = `${this.secondaryLyricFontSize}px`;
  }

  /**
   * 把一个逐字单元铺进行容器，返回它**可见**的那几个 span。
   *
   * 空白（英文逐字数据挂在词尾，见 lyric-format.js 的 parseYrc）铺成文本节点，
   * 只有字本身进 `.sky-word`。不能把 `word.text` 整个塞进 span：`.sky-word` 是
   * inline-block（逐字上浮要一个能 transform 的盒子），而行盒末尾的可折叠空白在
   * inline-block 内部会被丢掉 —— 于是「Hello world」渲染成「Helloworld」，正在唱的
   * 那一句空格全没了；预览行走的是 `line.text`（没有 span），所以看着正常。
   *
   * 空白留在**行容器**里就没这个问题：容器是 `white-space: normal`，空白既照常显示，
   * 也照旧提供换行机会（两个相邻的原子内联之间本来就靠不住）。
   *
   * 一个单元可能切出不止一个 span（词内夹着空白时），也可能一个都没有（整个单元就是
   * 空白）—— 后者在 updateWordProgress 里必须跳过。
   */
  _appendWord(el, word) {
    const spans = [];
    for (const piece of String(word.text ?? '').split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        el.appendChild(document.createTextNode(piece));
        continue;
      }
      // 英文仍按词成组；单个时序片段若包含多个中日韩字符，则拆成单字，
      // 让逐字揭示与上浮都落在单个字上。
      const pieces = /[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff]/u.test(piece)
        ? Array.from(piece)
        : [piece];
      for (const glyph of pieces) {
        const span = document.createElement('span');
        span.className = 'sky-word';
        span.textContent = glyph;
        span.style.transition = 'transform .22s ease';
        el.appendChild(span);
        spans.push(span);
      }
    }
    return spans;
  }

  // ── 逐字 ────────────────────────────────────────────────────

  /** 按 YRC 时序让歌词字/词按 MeloX 方式轻微上浮。 */
  updateWordProgress(positionMs) {
    const words = this.currentWords;
    if (!words?.length) return;
    // 入场期间延后上浮，避免两套 transform 打架。
    const emphasisReady = performance.now() >= this._wordEmphasisReadyAt;

    const fontSize = Number.parseFloat(this.currentEl?.style.fontSize)
      || this.currentLyricBaseFontSize;
    // MeloX 按字号的 10% 计算逐字上浮距离，并限制在 1.5–6 px。
    const playedRise = Math.min(Math.max(fontSize * 0.1, 1.5), 6);
    for (const word of words) {
      const start = Number(word.time) || 0;
      const duration = Math.max(0, Number(word.duration) || 0);
      const liftDuration = duration + 320;
      const liftProgress = emphasisReady && duration > 0 && positionMs > start
        ? smootherStep((positionMs - start) / liftDuration)
        : 0;
      const translateY = -playedRise * liftProgress;
      // 整个单元都是空白时它一个可见 span 都没有（见 _appendWord）—— 那是正常情况，
      // 不是漏建，跳过即可。
      const spans = word.els ?? [];
      for (const span of spans) {
        const transform = `translateY(${translateY.toFixed(2)}px)`;
        if (span.style.transform !== transform) {
          span.style.transform = transform;
        }
      }
    }
  }

  _removeOutgoing() {
    this.outgoingEl?.remove();
    this.outgoingEl = null;
    this.outgoingElLine = null;
  }

  /** jsdom 里 offsetHeight 恒为 0，兜底成按字号推算的行高，测试才能跑下去。 */
  _measure(el, fallback) {
    return el.offsetHeight || fallback;
  }

  clear() {
    this._generation += 1;
    cancelAnimationFrame(this._raf);
    clearTimeout(this._exitTimer);
    this.currentEl?.remove();
    this._removeOutgoing();
    this.nextEl?.remove();
    this.currentEl = null;
    this.nextEl = null;
    this.currentElLine = null;
    this.nextElLine = null;
    this.currentWords = null;
    this.displayedLine = null;
    this.displayedNextLine = null;
    this.outgoingLine = null;
    this.currentLyricHeight = 0;
    this.nextLyricHeight = 0;
    this.promotionSourceHeight = 0;
    this.currentLyricReveal = 1;
    this.nextLyricReveal = 1;
    this.nextLyricPositionProgress = 1;
    this.outgoingLyricProgress = 1;
    this.hasPresentedInitialLine = false;
  }
}
