// 确定性随机。
//
// 本文件是 MeloX（https://github.com/youshen2/MeloX，GPL-3.0）的衍生作品，
// 逐段移植自 `DeterministicRandom.swift`。整体以 GPL-3.0 发布，见 ../LICENSE。
//
// 用途：氛围字块的缩放/透明度/倾角必须由「第几个碎片」唯一决定，这样同一个
// 碎片在它的一生里属性恒定，换行重算也不会跳变。位置则刻意用真随机（见
// ambient-field.js），否则所有碎片会永远叠在同一个点上。

/** UInt64 的位宽掩码。BigInt 的乘法不会回绕，所以每步都要自己截断。 */
export const MASK64 = (1n << 64n) - 1n;

/** splitMix64 的混合函数，对应 Swift 的 `DeterministicRandom.mixed`。 */
export function mixed(seed) {
  let value = BigInt.asUintN(64, seed);
  value = ((value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  value = ((value ^ (value >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  value = value ^ (value >> 31n);
  return value;
}

/** 对应 Swift 的 `DeterministicRandom.splitMix64`。 */
export function splitMix64(seed) {
  return mixed((BigInt(seed) + 0x9e3779b97f4a7c15n) & MASK64);
}

/** 对应 Swift 的 `DeterministicRandom.unit`：结果落在 [0, 1)。 */
export function unit(seed) {
  return Number(mixed(seed) % 10000n) / 10000;
}

/** 对应 Swift 的 `DeterministicRandom.closedUnit`：结果落在 [0, 1]。 */
export function closedUnit(seed) {
  return Number(mixed(seed) % 10000n) / 9999;
}
