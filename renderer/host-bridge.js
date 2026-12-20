// 宿主消息桥：把 WebView2 的消息通道接到 SkylineLyrics 上。
//
// 宿主只做「管道」——它不解析歌词 JSON，收到什么就原样转给页面。所以这里拿到的
// payload 就是插件 POST 上来的那个对象。
//
// 在普通浏览器里打开调试页时 window.chrome.webview 不存在，此时静默跳过，
// 渲染器照常工作（调试页自己造数据驱动）。

import { sampleAccent } from './accent.js';
import { buildLyrics } from './lyric-format.js';

/** 设置里可以直接透传到渲染器配置的键。 */
const PASSTHROUGH = new Set([
  'ambientFontSize', 'ambientMaxChars', 'ambientMaxVisible', 'ambientMaxNewPerLine',
  'ambientOpacity', 'ambientBlur', 'ambientMaxTilt', 'ambientDrift',
  'currentFontSize', 'secondaryFontSize', 'currentSpacing', 'nextFontSize', 'nextOpacity',
  'showTranslation', 'wordEmphasis', 'transparentBg',
  // 透明模式下文字背后那层辉光/阴影的明暗与浓度（见 skyline.js 的 _rescale 与
  // skyline.css 里那两处 text-shadow）。
  'glowPolarity', 'glowAlpha',
  // 时间轴取哪一条（见 lyric-format.js 的 buildLyrics）。改它要立刻重解析，
  // 不能等换歌 —— 那是用来现场比对两条时间轴的开关。
  'preferWordTiming',
]);

/** 两份原始歌词文本是不是同一份（逐字段比）。 */
function sameRawText(a, b) {
  if (!a || !b) return false;
  return (a.lrc ?? '') === (b.lrc ?? '') && (a.yrc ?? '') === (b.yrc ?? '')
    && (a.tlyric ?? '') === (b.tlyric ?? '') && (a.romalrc ?? '') === (b.romalrc ?? '');
}

/**
 * 从载荷里挑出**真的给了的**歌名/歌手。
 *
 * 插件是「变哪项带哪项」地补推（见 plugin/main.js 的 pushMetaIfChanged），没出现的
 * 键必须是「别动」而不是「清空」；而换歌那一次的载荷是刻意给全量的（缺的字段就是
 * 清空，免得把上一首的歌名留在卡片上）。两种语义都落在同一个判断上：键在不在。
 * 注意 JSON 会把 `undefined` 的键整个丢掉，所以 `'title' in p` 是可靠的。
 */
function providedTrack(p) {
  const track = {};
  if ('title' in p) track.title = p.title;
  if ('artist' in p) track.artist = p.artist;
  return track;
}

export function connectHost(sky, { onStatus, onSettings } = {}) {
  const wv = window.chrome?.webview;
  if (!wv) {
    console.log('[天际屏] 不在 WebView2 宿主中，跳过消息桥');
    return { available: false, send: () => {} };
  }

  let lastCover = null;
  /** 最近一次收到的**原始**歌词文本。`preferWordTiming` 变了要拿它重解析。 */
  let lastRaw = null;
  /** 当前生效的「行时间取逐字数据」开关（见 lyric-format.js 的 buildLyrics）。 */
  let preferWordTiming = sky.s.preferWordTiming !== false;

  /** 按当前开关重解析缓存下来的原始歌词。没收到过 raw 时什么都不做。 */
  const reparseLyrics = () => {
    if (!lastRaw) return;
    sky.setLyrics(buildLyrics(lastRaw, { preferWordTiming }));
  };

  wv.addEventListener('message', (ev) => {
    // 宿主用 PostWebMessageAsJson，所以这里已经是解析好的对象
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'lyrics': {
        const p = msg.payload ?? {};
        // 同一份歌词再推一遍 = 插件在补推主题色（Material You Theme 的颜色算得比歌词
        // 慢一步，见 plugin/main.js 的 pushAccentIfChanged）。这时**只换颜色**：不重建
        // 行、也不碰播放位置 —— 重建会让正在走的时钟被下面「没有位置就归零」那条分支
        // 打回去，为了换个颜色不值当。
        const sameRaw = !!p.raw && sameRawText(lastRaw, p.raw);
        // 两路都收：
        //   lines —— 已经排好的行数组（调试工具和自检脚本走这条，payload 自带几何）
        //   raw   —— 网易云的原始歌词文本 { lrc, yrc, tlyric, romalrc }（插件走这条）
        // raw 在这里解析而不是在插件里：解析器只该有一份，而 lyric-format.js 的
        // buildLyrics 是本项目里被用例覆盖过的那一份。
        let lines = null;
        if (Array.isArray(p.lines)) {
          lines = p.lines;
          lastRaw = null;           // 这条路上没有原始文本，重解析无处可依
        } else if (p.raw) {
          lastRaw = p.raw;          // 留着：改 preferWordTiming 时要拿它重来一遍
          lines = buildLyrics(p.raw, { preferWordTiming }).lines;
        }
        if (sameRaw && lines?.length) {
          if (p.accent) {
            sky.applyAccent(p.accent);
            lastCover = null;
          }
          if ('secondary' in p) sky.applySecondary(p.secondary);
          // 同一份歌词的补推也可能是歌名/歌手迟到了（详情接口比歌词慢一步，见
          // plugin/main.js 的 pushMetaIfChanged）—— 只应用给到的那几项。
          sky.setTrack(providedTrack(p));
          console.log('[天际屏] 同一份歌词，只更新元数据', p.accent ?? '(没带颜色)');
          break;
        }
        if (lines) {
          sky.setLyrics({ lines });
          // 新歌必须重设 secondary；没有 MD3 role 时清掉上一首的色值并跟随 primary。
          sky.applySecondary('secondary' in p ? p.secondary : null);
          // 歌名/歌手：新的一份歌词就**整体重设**一遍，缺的字段按空处理 —— 否则切到
          // 一首还没拿到歌名的歌时，卡片上会留着上一首的名字。
          sky.setTrack({ title: p.title ?? null, artist: p.artist ?? null });
        }
        // 播放位置要么跟着歌词一起来，要么走单独的 sync
        if (typeof p.positionMs === 'number') {
          sky.setPosition(p.positionMs, p.playing !== false);
        } else if (lines?.length) {
          // 换了歌词却**没带**位置：插件只在位置新鲜时才带它（切歌那一瞬它还是上一首
          // 的收尾值，见 plugin/main.js 的 FRESH_MS）。这时必须从头开始走 —— 让新歌
          // 踩着上一首的收尾位置显示的话，画面会停在「新歌里对应 204 秒的那一句」
          // 不动，正是用户报的现象。
          //
          // 按「在播」从 0 起跑而不是冻住：歌词多半正是开唱那一刻推来的，实时走一遍
          // 大体是对的；插件那边的自愈多半几秒内就把真正的进度补上，届时的 sync 会
          // 精确校准。冻住则要等下一次 sync 才动，白白僵着。
          sky.setPosition(0, true);
        }
        // 主题色：插件若已给出就直接用；否则拿封面自己采（可能是跨域图，
        // 采不到就保留当前颜色，不会把界面弄坏）
        if (p.accent) {
          sky.applyAccent(p.accent);
          lastCover = null;
        } else if (p.coverUrl && p.coverUrl !== lastCover) {
          lastCover = p.coverUrl;
          sampleAccent(p.coverUrl).then((c) => {
            // 采样是异步的，期间可能又换歌了 —— 只认还在等的这张封面
            if (c && lastCover === p.coverUrl) sky.applyAccent(c);
            // 失败时它自己静默返回 null，界面看上去就只是「颜色没变」。留一句日志，
            // 否则「为什么主题色一直不动」只能靠猜（多半是跨域 canvas 被污染）。
            else if (!c) console.log('[天际屏] 封面取色失败，保留当前颜色', p.coverUrl);
          });
        }
        console.log('[天际屏] 收到歌词', p.title ?? '', `${p.lines?.length ?? 0} 行`);
        onStatus?.({ type: 'lyrics', count: p.lines?.length ?? 0 });
        break;
      }

      case 'sync': {
        const p = msg.payload ?? {};
        if (typeof p.positionMs === 'number') {
          sky.setPosition(p.positionMs, p.playing !== false);
        }
        break;
      }

      case 'settings': {
        const p = msg.payload ?? {};
        if (typeof p.bgAlpha === 'number') {
          document.documentElement.style.setProperty('--sky-bg-alpha', String(p.bgAlpha));
        }
        if (typeof p.toolbarHeight === 'number') sky.setToolbarHeight(p.toolbarHeight);

        const patch = {};
        for (const [k, v] of Object.entries(p)) {
          if (PASSTHROUGH.has(k)) patch[k] = v;
        }
        // applySettings 里带一次 _rescale —— 改字号/留白必须重算，否则界面纹丝不动
        if (Object.keys(patch).length) sky.applySettings(patch);

        // 「行时间取逐字数据」是要现场校正的开关，改了得**立刻**重解析：等换歌才能
        // 看到效果的话，就没法一眼比对两条时间轴到底哪条对。
        const next = sky.s.preferWordTiming !== false;
        if (next !== preferWordTiming) {
          preferWordTiming = next;
          reparseLyrics();
        }

        // locked 的权威在宿主那边（命中测试是它做的），页面只负责照着显示，
        // 所以这里不自己存状态，原样交给外层去决定工具栏长什么样。
        onSettings?.(p);
        console.log('[天际屏] 应用设置', p);
        break;
      }

      // 工具栏已经不在这个页面里了（宿主那边是独立的原生窗口），所以没有需要
      // 宿主转发指针事件的地方 —— 页面自己收得到真实鼠标事件，见 overlay.html。
      case 'clear':
        sky.setLyrics({ lines: [] });
        // 歌名/歌手也要清：合成歌名行是从 this.track 现算的，只清歌词的话它会自己
        // 留下来 —— 屏幕上就成了「一首没有词、却一直挂着上一首歌名」的歌。
        sky.setTrack({ title: null, artist: null });
        onStatus?.({ type: 'clear' });
        break;

      default:
        console.log('[天际屏] 未知消息', msg.type);
    }
  });

  // 告诉宿主可以补发缓存状态了
  wv.postMessage({ type: 'ready' });
  console.log('[天际屏] 已上报就绪');

  return {
    available: true,
    send: (obj) => wv.postMessage(obj),
  };
}
