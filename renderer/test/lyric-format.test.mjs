// 歌词解析测试：解析器是纯函数，可以完全离线验证。
//   node test/lyric-format.test.mjs

import { parseLrc, parseYrc, buildLyrics } from '../lyric-format.js';
import { eq, ok, report } from './harness.mjs';

// ── LRC ──────────────────────────────────────────────────
// 一行挂多个时间标签（副歌复用同一句歌词的写法）
eq('多时间标签', parseLrc('[00:01.00][00:05.00]同一句'),
  [{ time: 1000, text: '同一句' }, { time: 5000, text: '同一句' }]);

// offset 为负数表示歌词整体提前
eq('offset 生效', parseLrc('[offset:-500]\n[00:02.00]甲'), [{ time: 2500, text: '甲' }]);

// 两位小数是百分秒，三位是毫秒 —— 两种写法都要认
eq('百分秒与毫秒', parseLrc('[00:01.50]a\n[00:02.250]b'),
  [{ time: 1500, text: 'a' }, { time: 2250, text: 'b' }]);

eq('元数据行被忽略', parseLrc('[ti:歌名]\n[ar:歌手]\n[00:01.00]正文'),
  [{ time: 1000, text: '正文' }]);

eq('无时间标签的行被忽略', parseLrc('这不是歌词\n[00:01.00]这才是'),
  [{ time: 1000, text: '这才是' }]);

eq('结果按时间排序', parseLrc('[00:05.00]后\n[00:01.00]前').map((l) => l.text), ['前', '后']);

eq('空输入', parseLrc(''), []);
eq('null 输入', parseLrc(null), []);

// ── YRC（逐字）──────────────────────────────────────────
eq('yrc 绝对时间', parseYrc('[1000,600](1000,300,0)你(1300,300,0)好'),
  [{
    time: 1000, duration: 600, words: [
      { time: 1000, text: '你', duration: 300 },
      { time: 1300, text: '好', duration: 300 }],
  }]);

// 有些实现给的是相对行首的偏移，字时间小于行首时间时应当自动补齐
eq('yrc 相对偏移', parseYrc('[5000,600](0,300,0)你(300,300,0)好'),
  [{
    time: 5000, duration: 600, words: [
      { time: 5000, text: '你', duration: 300 },
      { time: 5300, text: '好', duration: 300 }],
  }]);

eq('yrc 无有效字则丢弃该行', parseYrc('[1000,600]没有字元素'), []);
eq('yrc 空输入', parseYrc(''), []);

// ── 三路合并 ─────────────────────────────────────────────
const merged = buildLyrics({ lrc: '[00:01.00]甲\n[00:05.00]乙', tlyric: '[00:01.02]A' });
eq('合并后文本', merged.lines.map((l) => l.text), ['甲', '乙']);
eq('翻译按时间就近匹配', merged.lines.map((l) => l.translation), ['A', undefined]);
eq('无逐字时用下一行补 duration', merged.lines.map((l) => l.duration), [4000, 4000]);

// 时间差太远的翻译不应被硬套上去
eq('翻译超出容差不匹配',
  buildLyrics({ lrc: '[00:01.00]甲', tlyric: '[00:09.00]A' }).lines[0].translation, undefined);

// 逐字数据按时间贴到 lrc 的行上
const withYrc = buildLyrics({
  lrc: '[00:01.00]你好世界',
  yrc: '[1000,900](1000,300,0)你(1300,300,0)好(1600,300,0)世界',
});
eq('行文本来自 lrc', withYrc.lines[0].text, '你好世界');
eq('逐字已挂到该行', withYrc.lines[0].words.length, 3);

// 关键回归：残缺的 yrc 不能把没有逐字的行整行吃掉。
// （曾经以 yrc 为骨架，14 行的歌词只出来 10 行。）
const partial = buildLyrics({
  lrc: ['[00:01.00]第一行', '[00:04.00]第二行', '[00:07.00]第三行'].join('\n'),
  yrc: ['[1000,2000](1000,1000,0)第一(2000,1000,0)行',
        '[7000,2000](7000,2000,0)第三行'].join('\n'),
});
eq('残缺 yrc 不丢行', partial.lines.length, 3);
eq('残缺 yrc 保留全部文本', partial.lines.map((l) => l.text), ['第一行', '第二行', '第三行']);
eq('有逐字的行挂上 words', partial.lines.map((l) => !!l.words), [true, false, true]);

// 完全没有 lrc 时才用 yrc 当骨架
const yrcOnly = buildLyrics({
  yrc: '[1000,900](1000,300,0)你(1300,300,0)好(1600,300,0)世界',
});
eq('仅 yrc 时行文本由字拼回', yrcOnly.lines[0].text, '你好世界');

// 逐字与行时间差太远时不硬贴
eq('逐字超出容差不匹配',
  buildLyrics({ lrc: '[00:01.00]甲', yrc: '[20000,900](20000,900,0)乙' }).lines[0].words,
  undefined);

// 罗马音走的是和翻译一样的就近匹配
eq('罗马音合并',
  buildLyrics({ lrc: '[00:01.00]甲', romalrc: '[00:01.00]jia' }).lines[0].romanization, 'jia');

// 伪逐字（synthesizeWords）已随需求移除：没有 yrc 的歌整行一起走，不再按行时长
// 均分造字。这里钉住「没有逐字数据时 words 就是 undefined」——渲染器据此决定
// 不拆 span（见 central-lyrics 的 hasRealWords）。
eq('无 yrc 时不给行造逐字',
  buildLyrics({ lrc: '[00:01.00]甲' }).lines[0].words, undefined);

// ── 时间轴：行时间取逐字数据 ────────────────────────────────
//
// 网易云的 lrc/tlyric 是一条时间轴，yrc 是**另一条**，同一句能差 1.3 秒以上。
// 实测那首歌逐句 +1270~+1570ms 且**渐变**（两条轴速率不同），一个全局平移修不好，
// 所以只能逐行取 yrc 自己的时间。客户端自己的卡拉 OK 走 yrc，这样才和详情页一致。

eq('行时间取逐字数据（lrc 17s / yrc 18.27s → 18.27s）',
  buildLyrics({ lrc: '[00:17.00]甲', yrc: '[18270,3070](18270,110,0)甲' }).lines[0].time,
  18270);

// 偏移是**逐行不同**的：不能靠整体平移，必须每行取自己那份
eq('逐行各取各的偏移，不是整体平移', buildLyrics({
  lrc: '[00:10.00]甲\n[00:20.00]乙',
  yrc: '[11300,900](11300,900,0)甲\n[21600,900](21600,900,0)乙',
}).lines.map((l) => l.time), [11300, 21600]);

// 关键回归：译文**不能**跟着换轴。
// tlyric 与 lrc 同轴（实测最近时间差 0ms、49/49 命中），若拿新的行时间去配，
// 700ms 容差内一个都配不上，译文会整首消失。
const axis = buildLyrics({
  lrc: '[00:17.00]甲',
  tlyric: '[00:17.00]A',
  romalrc: '[00:17.00]jia',
  yrc: '[18270,3070](18270,110,0)甲',
});
eq('行时间取 yrc', axis.lines[0].time, 18270);
eq('译文仍按 lrc 时间匹配，不会消失', axis.lines[0].translation, 'A');
eq('罗马音同理', axis.lines[0].romanization, 'jia');

// 重复的副歌句：文本一样，靠「时间最近」配对到正确的那一遍，不是都认第一遍
const chorus = buildLyrics({
  lrc: '[00:10.00]副歌\n[01:00.00]副歌',
  yrc: '[11400,1000](11400,500,0)副(11900,500,0)歌\n'
     + '[61400,1000](61400,500,0)副(61900,500,0)歌',
});
eq('副歌第一次配到第一遍', chorus.lines[0].words[0].time, 11400);
eq('副歌第二次配到第二遍（不是重复用第一遍的）', chorus.lines[1].words[0].time, 61400);
eq('两行各自的时间', chorus.lines.map((l) => l.time), [11400, 61400]);

// 文本对不上时只**借 words**，不动行时间 —— 文本都不是同一句，它的时间更不该信
const borrowed = buildLyrics({ lrc: '[00:01.00]甲', yrc: '[1700,300](1700,150,0)乙(1850,150,0)丙' });
eq('文本对不上时行时间保持 lrc', borrowed.lines[0].time, 1000);
eq('但仍然借到了逐字', borrowed.lines[0].words.length, 2);

// 换完若出现倒挂（二分查找会查错行），整体退回 lrc 时间
const inverted = buildLyrics({
  lrc: '[00:10.00]甲\n[00:12.00]乙',
  yrc: '[11500,500](11500,500,0)甲\n[11300,500](11300,500,0)乙',
});
eq('倒挂时整体退回 lrc 时间', inverted.lines.map((l) => l.time), [10000, 12000]);
ok('退回后仍然单调（二分查找安全）',
  inverted.lines.every((l, i) => i === 0 || l.time >= inverted.lines[i - 1].time));

// 关掉开关就完全退回 v3 的「一切以 lrc 为准」
const legacy = buildLyrics(
  { lrc: '[00:17.00]甲', yrc: '[18270,3070](18270,110,0)甲' },
  { preferWordTiming: false },
);
eq('关掉 preferWordTiming 后行时间仍是 lrc', legacy.lines[0].time, 17000);
eq('但逐字照挂', legacy.lines[0].words.length, 1);

report();
