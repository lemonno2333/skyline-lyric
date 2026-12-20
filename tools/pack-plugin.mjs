// 一键打包 skyline-lyric BetterNCM 插件（方案 C：自包含单 .plugin 包）
//
// 用法：
//   node tools/pack-plugin.mjs [--out <path>] [--stage-dir <dir>]
//
// 产物：
//   dist/<slug>-<version>.plugin
//   dist/<slug>-<version>.plugin.sha256
//   (可选) <stage-dir>/  用于推送到 release 分支供 BetterNCM 插件商店抓取
//
// 结构：
//   <slug>-<version>.plugin (ZIP)
//     ├── manifest.json
//     ├── main.js
//     ├── LICENSE
//     ├── NOTICE.md
//     └── overlay.zip (Store，内嵌宿主包)
//           ├── overlay.exe
//           ├── LICENSE
//           ├── NOTICE.md
//           └── web/
//                 └── <10 个前端生产文件>

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');

const WEB_FILES = [
  'overlay.html',
  'skyline.css',
  'skyline.js',
  'timing.js',
  'deterministic-random.js',
  'ambient-field.js',
  'central-lyrics.js',
  'lyric-format.js',
  'accent.js',
  'host-bridge.js',
];

// ── 标准 IEEE 802.3 CRC-32 ─────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ── 零依赖 PKZIP 2.0 写入器 ────────────────────────────────
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const isDir = entry.name.endsWith('/');
    const name = entry.name.replace(/\\/g, '/');
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = isDir ? Buffer.alloc(0) : Buffer.from(entry.data);
    const shouldCompress = !isDir && entry.compress !== false;
    const method = shouldCompress ? 8 : 0;
    const body = shouldCompress ? deflateRawSync(raw, { level: 9 }) : raw;
    const crc = isDir ? 0 : crc32(raw);

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);   // signature
    lfh.writeUInt16LE(20, 4);           // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6);       // general purpose flag (UTF-8)
    lfh.writeUInt16LE(method, 8);       // compression method
    lfh.writeUInt16LE(0, 10);           // mod time
    lfh.writeUInt16LE(0x5421, 12);      // mod date (2022-01-01, reproducible)
    lfh.writeUInt32LE(crc, 14);         // CRC-32
    lfh.writeUInt32LE(body.length, 18); // compressed size
    lfh.writeUInt32LE(raw.length, 22);  // uncompressed size
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);           // extra field length

    localParts.push(lfh, nameBuf, body);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);   // signature
    cdh.writeUInt16LE(20, 4);           // version made by
    cdh.writeUInt16LE(20, 6);           // version needed
    cdh.writeUInt16LE(0x0800, 8);       // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);           // extra length
    cdh.writeUInt16LE(0, 32);           // comment length
    cdh.writeUInt16LE(0, 34);           // disk number start
    cdh.writeUInt16LE(0, 36);           // internal file attrs
    cdh.writeUInt32LE(isDir ? 0x10 : 0, 38); // external file attrs
    cdh.writeUInt32LE(offset, 42);      // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);              // signature
  eocd.writeUInt16LE(0, 4);                       // disk number
  eocd.writeUInt16LE(0, 6);                       // start disk
  eocd.writeUInt16LE(entries.length, 8);          // entries on disk
  eocd.writeUInt16LE(entries.length, 10);         // total entries
  eocd.writeUInt32LE(centralBuf.length, 12);      // central dir size
  eocd.writeUInt32LE(offset, 16);                 // central dir offset
  eocd.writeUInt16LE(0, 20);                      // comment length

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function requireFile(relPath) {
  const full = join(ROOT_DIR, relPath);
  if (!existsSync(full)) {
    throw new Error(`缺少必需文件: ${full}`);
  }
  return readFileSync(full);
}

function parseFlagArg(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const value = argv[idx + 1];
  if (!value) throw new Error(`${flag} 需要指定路径`);
  return resolve(value);
}

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function main() {
  const manifestBuf = requireFile('plugin/manifest.json');
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const slug = manifest.slug;
  const version = manifest.version;
  if (!slug || !version) {
    throw new Error('plugin/manifest.json 缺少 slug 或 version 字段');
  }

  const mainJsBuf = requireFile('plugin/main.js');
  const licenseBuf = requireFile('LICENSE');
  const noticeBuf = requireFile('NOTICE.md');
  const exeBuf = requireFile('overlay/bin/overlay.exe');
  if (exeBuf.length < 2 || exeBuf[0] !== 0x4d || exeBuf[1] !== 0x5a) {
    throw new Error('overlay/bin/overlay.exe 不是有效的 Windows 可执行文件（缺少 MZ 头）');
  }

  const overlayEntries = [
    { name: 'overlay.exe', data: exeBuf, compress: true },
    { name: 'LICENSE', data: licenseBuf, compress: true },
    { name: 'NOTICE.md', data: noticeBuf, compress: true },
    { name: 'web/', compress: false },
    ...WEB_FILES.map((file) => ({
      name: `web/${file}`,
      data: requireFile(`renderer/${file}`),
      compress: true,
    })),
  ];
  const overlayZip = buildZip(overlayEntries);

  const pluginEntries = [
    { name: 'manifest.json', data: manifestBuf, compress: true },
    { name: 'main.js', data: mainJsBuf, compress: true },
    { name: 'LICENSE', data: licenseBuf, compress: true },
    { name: 'NOTICE.md', data: noticeBuf, compress: true },
    { name: 'overlay.zip', data: overlayZip, compress: false },
  ];
  const pluginZip = buildZip(pluginEntries);

  const argv = process.argv.slice(2);
  const outPath = parseFlagArg(argv, '--out')
    ?? join(ROOT_DIR, 'dist', `${slug}-${version}.plugin`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, pluginZip);

  const sha256 = createHash('sha256').update(pluginZip).digest('hex');
  const shaPath = `${outPath}.sha256`;
  const fileName = outPath.split(/[\\/]/).pop();
  writeFileSync(shaPath, `${sha256}  ${fileName}\n`, 'utf8');

  const sizeKiB = pluginZip.length / 1024;
  console.log(`[OK] 已生成插件包: ${outPath} (${formatSize(pluginZip.length)})`);
  console.log(`[OK] 内嵌宿主包: overlay.zip (${formatSize(overlayZip.length)}, ${overlayEntries.length} 项)`);
  if (sizeKiB > 800) {
    console.warn(`[WARN] 插件包体积 ${sizeKiB.toFixed(1)} KiB 超过 BetterNCM-Plugins 800 KiB 限制！`);
  } else if (sizeKiB > 600) {
    console.warn(`[WARN] 插件包体积 ${sizeKiB.toFixed(1)} KiB 接近 BetterNCM-Plugins 800 KiB 限制`);
  }
  console.log(`[OK] SHA-256: ${sha256}`);
  console.log(`[OK] 校验文件: ${shaPath}`);

  const stageDir = parseFlagArg(argv, '--stage-dir');
  if (stageDir) {
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, 'manifest.json'), manifestBuf);
    writeFileSync(join(stageDir, 'main.js'), mainJsBuf);
    writeFileSync(join(stageDir, 'overlay.zip'), overlayZip);
    writeFileSync(join(stageDir, 'LICENSE'), licenseBuf);
    writeFileSync(join(stageDir, 'NOTICE.md'), noticeBuf);
    if (manifest.preview) {
      const exactSrc = join(ROOT_DIR, 'docs/assets', manifest.preview);
      const fallbackSrc = join(ROOT_DIR, 'docs/assets/preview-classic.svg');
      const previewSrc = existsSync(exactSrc) ? exactSrc : fallbackSrc;
      if (existsSync(previewSrc)) {
        writeFileSync(join(stageDir, manifest.preview), readFileSync(previewSrc));
      }
    }
    console.log(`[OK] 已生成商店 release 分支目录: ${stageDir}`);
  }
}

main();
