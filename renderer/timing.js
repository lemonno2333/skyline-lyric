// 缓动与时长：SwiftUI `Animation` → CSS `transition` 的映射表。
//
// 本文件是 MeloX（https://github.com/youshen2/MeloX，GPL-3.0）的衍生作品 ——
// 表里的每一条都对应原项目里散落的一处 `.animation` / `withAnimation`。
// 整体以 GPL-3.0 发布，见 ../LICENSE。
//
// CSS 没有弹簧也没有 timingCurve，只能取近似；取不到的都在下面注明。

export const EASING = {
  /**
   * `.spring(duration:bounce:0.18)`。
   * CSS 的贝塞尔不能过冲后再回稳，只能把过冲写进控制点：第二控制点的 y 给到
   * 1.3（>1 即越过终点），落点会「弹」一下再回来，最接近 bounce 0.18 的手感。
   * 注意这是近似 —— 弹簧的过冲量随 duration 变化，贝塞尔不会。
   */
  spring: 'cubic-bezier(.34,1.3,.64,1)',

  /**
   * `.timingCurve(0.16, 0.84, 0.24, 1)`。
   * 四个控制点原样搬过来，这条是精确的。
   */
  timingCurve: 'cubic-bezier(.16,.84,.24,1)',

  /** `.easeOut` —— CSS 同名，直接用关键字。 */
  easeOut: 'ease-out',

  /**
   * `.smooth(duration:)`。
   * SwiftUI 的 smooth 是 smoothstep（3t²−2t³），两端一阶导为 0；
   * cubic-bezier(.45,0,.55,1) 是它的常用近似。直接写 `ease` 会在起步处明显偏快。
   */
  smooth: 'cubic-bezier(.45,0,.55,1)',

  /** `.easeInOut(duration:)`，用于主题色渐变等处的过渡。 */
  easeInOut: 'ease-in-out',
};

/**
 * 生成一条 CSS `transition` 的值。
 * @param {number} seconds 时长（秒）
 * @param {string} easing  EASING 里的某一条
 * @param {...string} properties 参与过渡的属性名
 */
export function transition(seconds, easing, ...properties) {
  const duration = `${Math.max(seconds, 0)}s`;
  return properties.map((property) => `${property} ${duration} ${easing}`).join(', ');
}

/**
 * 由「到下一行的间隔」推导动画时长，快歌自动收紧。
 *
 * 对应 `SkylineCentralLyricsView.lyricEntranceDuration`
 * （factor 0.72 / 区间 0.06~0.46 / 兜底 0.46，另见 SkylineLyricsView 的 0.65/0.08/0.82）。
 *
 * @param {number} availableMs 距离下一行的毫秒数；非正数或非有限值即视为「没有下一行」
 * @param {number} factor      取间隔的几成
 * @param {number} min         下限，单位**秒**（CSS 过渡用）
 * @param {number} max         上限，单位**秒**
 * @param {number} fallback    取不到间隔时的兜底值，单位**秒**
 * @returns {number} 秒
 */
export function entranceDuration(availableMs, factor, min, max, fallback) {
  if (!Number.isFinite(availableMs) || availableMs <= 0) return fallback;
  // 入参是毫秒、min/max 是秒，这里必须换算，漏了的话结果恒等于上限
  const seconds = availableMs / 1000;
  return Math.min(Math.max(seconds * factor, min), max);
}
