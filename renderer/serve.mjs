// 调试页用的静态服务器。
//   node serve.mjs  →  http://127.0.0.1:8777
//
// 需要它是因为 index.html 用的是 ES module —— 浏览器对 file:// 下的模块导入
// 会按跨域处理直接拦掉，双击打开是白屏。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT ?? 8777);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const rel = url.pathname === '/' ? '/index.html' : url.pathname;

  // 把 ../ 之类的路径挡掉，别让静态服务器能读出去
  const target = join(ROOT, normalize(rel).replace(/^([/\\])+/, ''));
  if (!target.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  try {
    const body = await readFile(target);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',   // 改完刷新即可见，省得和缓存较劲
    });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`天际屏调试页: http://127.0.0.1:${PORT}`);
  console.log('  ?timeMs=12000   冻结到某一刻');
  console.log('  ?debug=layout   画参考线');
});
