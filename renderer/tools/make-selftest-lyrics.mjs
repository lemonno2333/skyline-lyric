import { buildLyrics } from '../lyric-format.js';
import { writeFileSync } from 'node:fs';

const SONG = [
  { text: '夜色漫过天际线', dur: 2600, tr: 'Night spills over the skyline' },
  { text: '路灯把影子拉得很长', dur: 2200, tr: 'Street lamps stretch the shadows long' },
  { text: '我数着回家的第七个路口', dur: 2900 },
  { text: '风从耳边经过', dur: 900 },
  { text: '它没有停下来', dur: 1000 },
  { text: '像所有没说完的话', dur: 2400, tr: 'Like every unfinished sentence' },
  { text: '悬在半空', dur: 800 },
  { text: '等着一个不会来的回答', dur: 2700 },
  { text: '于是我把车窗摇下来', dur: 2100 },
  { text: '让整座城市灌进来', dur: 2300 },
  { text: '霓虹在挡风玻璃上碎成一片海', dur: 3200, tr: 'Neon shatters into a sea on the windshield' },
  { text: '这一刻', dur: 700 },
  { text: '我只想开得再远一点', dur: 2800 },
  { text: '远到天亮', dur: 3000, tr: 'Far enough to see the dawn' },
];
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmt = (ms) => `${pad(Math.floor(ms/60000))}:${pad(Math.floor((ms%60000)/1000))}.${pad(Math.floor(ms%1000),3)}`;

const lrc = [], tlyric = [], yrc = [];
let t = 1500;
for (const line of SONG) {
  lrc.push(`[${fmt(t)}]${line.text}`);
  if (line.tr) tlyric.push(`[${fmt(t)}]${line.tr}`);
  const chars = [...line.text];
  const per = line.dur / chars.length;
  let body = '';
  chars.forEach((c, i) => { body += `(${Math.round(t + i*per)},${Math.round(per)},0)${c}`; });
  yrc.push(`[${t},${line.dur}]${body}`);
  t += line.dur;
}
const raw = { lrc: lrc.join('\n'), tlyric: tlyric.join('\n'), yrc: yrc.join('\n') };
// 每三行抽掉一行逐字，验证伪逐字回退
raw.yrc = raw.yrc.split('\n').filter((_, i) => i % 3 !== 2).join('\n');

const built = buildLyrics(raw);
const payload = { title: '天际屏自检', accent: null, positionMs: 1200, playing: true, lines: built.lines, totalMs: t };
writeFileSync('E:/Re-BetterNCM/skyline-lyric/overlay/bin/selftest-lyrics.json', JSON.stringify(payload));
console.log('lines', built.lines.length, '带逐字', built.lines.filter(l => l.words).length, 'total', t);
