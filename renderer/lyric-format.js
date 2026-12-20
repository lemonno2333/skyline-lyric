// 歌词格式解析：把网易云返回的 lrc / tlyric / yrc 归一成统一的内部模型。
//
// 内部模型：
//   { lines: [ { time, duration, text, translation, words: [{time, text, duration}] } ] }
//   time / duration 单位均为毫秒；words 可缺省（没有逐字数据时）。

/** 把 "[mm:ss.mmm]" 或 "[mm:ss:cc]" 解析成毫秒。解析不出来返回 null。 */
function parseTimestamp(tag) {
  const m = /^(\d+):(\d{1,2})(?:[.:](\d{1,3}))?$/.exec(tag.trim());
  if (!m) return null;
  const min = Number(m[1]);
  const sec = Number(m[2]);
  let frac = m[3] ?? '0';
  // 两位当作百分秒，三位当作毫秒
  if (frac.length === 1) frac += '00';
  else if (frac.length === 2) frac += '0';
  const ms = Number(frac.slice(0, 3));
  return min * 60000 + sec * 1000 + ms;
}

/**
 * 解析标准 LRC。返回 [{ time, text }]；顺带把 [offset:] 也算进去。
 * 元数据行（ti/ar/al/by/…）会被忽略。
 */
export function parseLrc(raw) {
  if (!raw) return [];
  const out = [];
  let offset = 0;

  for (const line of raw.split(/\r?\n/)) {
    const meta = /^\[(ti|ar|al|by|offset|re|ve|length):(.*)\]$/i.exec(line.trim());
    if (meta) {
      if (meta[1].toLowerCase() === 'offset') offset = Number(meta[2]) || 0;
      continue;
    }
    // 一行可能挂多个时间标签：[00:01.00][00:05.00]同一句
    const tags = [...line.matchAll(/\[([^\]]+)\]/g)];
    if (!tags.length) continue;
    const text = line.slice(tags[tags.length - 1].index + tags[tags.length - 1][0].length).trim();
    for (const tag of tags) {
      const t = parseTimestamp(tag[1]);
      if (t === null) continue;
      out.push({ time: t - offset, text });
    }
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

/**
 * 解析网易云的 YRC（逐字）。
 * 行格式：[lineStart,lineDuration](wordStart,wordDuration,flag)字...
 * 时间均为绝对毫秒；也有实现给出相对偏移，这里用行首时间做判据兜住。
 * 返回 [{ time, duration, words:[{time, text, duration}] }]
 */
export function parseYrc(raw) {
  if (!raw) return [];
  const out = [];

  for (const line of raw.split(/\r?\n/)) {
    const head = /^\[(\d+),(\d+)\]/.exec(line.trim());
    if (!head) continue;

    const lineStart = Number(head[1]);
    const lineDuration = Number(head[2]);
    const body = line.slice(head[0].length);

    const words = [];
    // 逐个 "(start,dur,flag)文本" 抓取；文本一直取到下一个 '(' 为止
    const re = /\((\d+),(\d+),(-?\d+)\)([^(]*)/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      let start = Number(m[1]);
      // 判据：小于行首时间说明给的是相对偏移
      if (start < lineStart) start += lineStart;
      const text = m[4];
      if (text === '') continue;
      words.push({ time: start, text, duration: Number(m[2]) });
    }

    if (!words.length) continue;
    out.push({
      time: lineStart,
      duration: lineDuration || undefined,
      words,
    });
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

/**
 * 文本对不上时，退回按时间找逐字数据的容差。
 * 比行与行的正常间隔小，免得贴到隔壁句子上。
 */
const WORD_FALLBACK_TOLERANCE = 2000;

/**
 * 合并各路数据成内部模型。
 *
 * @param {{lrc?:string, tlyric?:string, yrc?:string, romalrc?:string}} src
 * @param {{preferWordTiming?:boolean}} [opts]
 *   `preferWordTiming`（默认 true）：有逐字数据的行，**行时间取逐字数据的时间**。
 *
 *   网易云给的 lrc/tlyric 是一条时间轴，yrc 是**另一条**，同一句能差 1.3 秒以上。
 *   实测某曲逐句 +1270~+1570ms，而且是**渐变**的（两条轴速率不同），一个全局平移
 *   修不好。客户端自己的卡拉 OK 渲染走 yrc，所以要跟它的歌词详情页对上，就得用 yrc。
 *   关掉则退回「一切以 lrc 为准」的旧行为。
 */
export function buildLyrics(src = {}, opts = {}) {
  const preferWordTiming = opts.preferWordTiming !== false;
  const plain = parseLrc(src.lrc);
  const translated = parseLrc(src.tlyric);
  const roma = parseLrc(src.romalrc);
  const syllable = parseYrc(src.yrc);

  // 骨架用 lrc，不是 yrc。
  // 残缺的 yrc（只有部分行带逐字）在真实歌曲里很常见，若拿它当骨架，那些
  // 没有逐字的行会被整行丢掉。逐字数据只作为附属信息按时间贴到对应行上。
  // 只有在完全拿不到 lrc 时，才退而用 yrc 自己当骨架。
  const base = plain.length
    ? plain.map((p) => ({ time: p.time, text: p.text }))
    : syllable.map((s) => ({
        time: s.time,
        duration: s.duration,
        text: s.words.map((w) => w.text).join(''),
        words: s.words,
      }));

  const nearest = (list, time, tolerance) => {
    let best = null;
    let bestGap = Infinity;
    for (const item of list) {
      const gap = Math.abs(item.time - time);
      if (gap < bestGap) { bestGap = gap; best = item; }
    }
    return bestGap <= tolerance ? best : null;
  };

  // ── 把逐字数据贴到行上 ──────────────────────────────────────
  //
  // **文本优先，时间只用来在候选里消歧**。
  //
  // 旧实现是「按时间就近贴、容差 500ms」。但两条时间轴差 1.3 秒以上，时间根本靠不住：
  // 实测那首歌**整首**都贴不上（每句的 gap 都超过容差），逐字高亮全丢了。
  // 而文本一致是强得多的证据。重复的副歌句（文本相同、出现多次）再用「时间最近」
  // 挑出正确的那一遍，而不是永远认第一遍。
  const yrcText = (e) => (e.words.map((w) => w.text).join('')).replace(/\s+/g, '');
  const claimed = new Set();          // 已被认领的逐字条目，一个条目只贴一行
  const matches = new Array(base.length).fill(null);

  // 第一遍：只按文本配对。**必须整遍跑完再谈时间回退** —— 否则某个文本对不上的行
  // 会先用时间回退把后面某行的逐字条目抢走（它只是「碰巧时间近」而已）。
  for (let i = 0; i < base.length; i++) {
    const want = (base[i].text ?? '').replace(/\s+/g, '');
    if (!want) continue;              // 空行（[00:05.000] 那种纯占位）不参与配对
    let best = -1;
    let bestGap = Infinity;
    for (let j = 0; j < syllable.length; j++) {
      if (claimed.has(j) || yrcText(syllable[j]) !== want) continue;
      const gap = Math.abs(syllable[j].time - base[i].time);
      if (gap < bestGap) { bestGap = gap; best = j; }
    }
    if (best >= 0) {
      claimed.add(best);
      matches[i] = { entry: syllable[best], adoptTime: true };
    }
  }

  // 第二遍：文本对不上的行，退回按时间就近找一份 —— **只借 words，不动行时间**。
  // 文本都不是同一句，它的时间更不该信。
  for (let i = 0; i < base.length; i++) {
    if (matches[i] || !(base[i].text ?? '').trim()) continue;
    let best = -1;
    let bestGap = Infinity;
    for (let j = 0; j < syllable.length; j++) {
      if (claimed.has(j)) continue;
      const gap = Math.abs(syllable[j].time - base[i].time);
      if (gap < bestGap) { bestGap = gap; best = j; }
    }
    if (best >= 0 && bestGap <= WORD_FALLBACK_TOLERANCE) {
      claimed.add(best);
      matches[i] = { entry: syllable[best], adoptTime: false };
    }
  }

  const lines = base.map((line, i) => {
    const hit = matches[i];
    const at = line.time;             // lrc 骨架时间
    return {
      ...line,
      // 行时间改用逐字数据（见 buildLyrics 的 preferWordTiming 说明）
      time: preferWordTiming && hit?.adoptTime ? hit.entry.time : at,
      words: hit?.entry.words?.length ? hit.entry.words : undefined,
      // 翻译与罗马音**仍然按 lrc 骨架时间**匹配，不是上面那个新行时间。
      // tlyric 与 lrc 是同一条时间轴（实测最近时间差 0ms、49/49 命中），一旦改用
      // yrc 时间，700ms 容差内一个都配不上，译文会**整首消失**。
      translation: nearest(translated, at, 700)?.text,
      romanization: nearest(roma, at, 700)?.text,
    };
  });

  // 行序必须保持单调：skyline.js 的 _activeIndexAt() 是二分查找，乱序会直接查错行。
  // 逐字时间整体比 lrc 晚是常态，换完仍然单调；真出现倒挂就整体退回 lrc 时间
  // （words 留着，退回的是 v3 的行为，不会更糟）。
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].time < lines[i - 1].time) {
      for (let j = 0; j < lines.length; j++) lines[j].time = base[j].time;
      break;
    }
  }

  // 补 duration：没有逐字的行，用下一行的时间差补上。
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].duration) continue;
    const next = lines[i + 1];
    lines[i].duration = next ? Math.max(next.time - lines[i].time, 0) : 4000;
  }

  return { lines };
}
