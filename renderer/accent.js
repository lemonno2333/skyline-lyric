// 从封面图里取一个「能在黑底上发亮」的主题色。
//
// 和 iOS 的 Vibrant / MeloX 的 ArtworkAccentColorProvider 一个思路：
// 把图缩到很小做颜色聚类，丢掉太暗、太亮、太灰的色块，在剩下的里面挑最有
// 代表性的那个，最后把明度和饱和度拉进一个安全区间 —— 封面里抽出来的颜色
// 常常是脏的（暗部、阴影），直接拿来当辉光色会糊成一团黑。

const SAMPLE_SIZE = 48;

/** 加载图片；带 crossOrigin 以便 canvas 不被污染。 */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // 同源/带 CORS 头时 canvas 才能 getImageData；否则安全起见会抛 SecurityError
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`封面加载失败: ${url}`));
    img.src = url;
  });
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h: h * 360, s, l };
}

function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg = Math.floor(((h % 360) + 360) % 360 / 60);
  const [r, g, b] = [
    [c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x],
  ][seg];
  const to = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/**
 * @param {string} url 封面地址
 * @returns {Promise<string|null>} `#rrggbb`，失败返回 null（调用方保留默认色）
 */
export async function sampleAccent(url) {
  if (!url) return null;

  let img;
  try {
    img = await loadImage(url);
  } catch {
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SAMPLE_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);

  let data;
  try {
    ({ data } = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE));
  } catch {
    // 跨域且服务端没给 CORS 头 —— canvas 被污染，读不了像素
    return null;
  }

  // 按色相分桶（每 30° 一桶），桶内累积饱和度当权重
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue; // 透明像素
    const { h, s, l } = rgbToHsl(data[i], data[i + 1], data[i + 2]);
    // 丢掉近黑、近白和灰：这些当辉光色没有存在感
    if (s < 0.15 || l < 0.12 || l > 0.92) continue;

    const key = Math.floor(h / 30);
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = { weight: 0, r: 0, g: 0, b: 0, hSum: 0, n: 0 }));
    // 越饱和越有代表性
    const w = s * s;
    b.weight += w;
    b.r += data[i] * w;
    b.g += data[i + 1] * w;
    b.b += data[i + 2] * w;
    b.hSum += h;
    b.n += 1;
  }

  if (!buckets.size) return null;

  // 权重最高的桶胜出
  const best = [...buckets.values()].reduce((a, b) => (b.weight > a.weight ? b : a));
  const avgH = best.hSum / best.n;
  const avg = rgbToHsl(best.r / best.weight, best.g / best.weight, best.b / best.weight);

  // 拉到黑底上读得清的区间
  return hslToHex(avgH, clamp(avg.s, 0.45, 0.95), clamp(avg.l, 0.58, 0.74));
}
