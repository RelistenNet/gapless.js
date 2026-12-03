// Measurement harness for the streaming prototype (src/streaming), run by hand.
// Setup: put the MP3s in ./media (t02.mp3, betty02.mp3, splitA/B.mp3) with
// ffmpeg references (<name>.native.f32: f32le stereo at the file rate;
// <name>.m48.f32: mono 48 kHz, pan=mono|c0=0.5*c0+0.5*c1); bundle
// src/streaming/index.ts -> ./streaming.bundle.mjs and src/index.ts ->
// ./gapless.bundle.mjs with esbuild; `node server.mjs`, then e.g.
// `node run.mjs chrome play.html "test=play&files=t02"` and
// `node analyze.mjs results.jsonl`. Pages: play.html (TTFS, seams, seek,
// gapless), decode.html (decoder conformance vs ffmpeg), dad.html
// (decodeAudioData on frame-cut chunks), probe.html (WebCodecs support).
//
// Static server with Range support, ?delay=ms on whole-file GETs, ?kbps=N
// bandwidth throttle (per response), ?lat=ms per-request latency,
// POST /result -> results.jsonl (or $OUT).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
const root = path.dirname(new URL(import.meta.url).pathname);
const media = path.join(root, 'media');
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
};
// One shared link: every throttled response draws from the same bandwidth.
let linkFreeAt = 0;
function throttle(kbps) {
  const bytesPerMs = (kbps * 1000) / 8 / 1000;
  return new Transform({
    highWaterMark: 4096,
    transform(chunk, _e, cb) {
      const push = (off) => {
        if (off >= chunk.length) return cb();
        const piece = chunk.subarray(off, off + 2048);
        const start = Math.max(Date.now(), linkFreeAt);
        linkFreeAt = start + piece.length / bytesPerMs;
        setTimeout(() => {
          this.push(piece);
          push(off + piece.length);
        }, Math.max(0, linkFreeAt - Date.now()));
      };
      push(0);
    },
  });
}
http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/upload') {
      const name = path.basename(url.searchParams.get('name'));
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        fs.mkdirSync(path.join(root, 'rec'), { recursive: true });
        fs.writeFileSync(path.join(root, 'rec', name), Buffer.concat(parts));
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/result') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        fs.appendFileSync(path.join(root, process.env.OUT ?? 'results.jsonl'), body.trim() + '\n');
        res.end('ok');
      });
      return;
    }
    const delay = +(url.searchParams.get('delay') ?? 0);
    const kbps = +(url.searchParams.get('kbps') ?? 0);
    const latency = +(url.searchParams.get('lat') ?? 0);
    const go = () =>
      delay && !req.headers.range && req.method === 'GET' ? setTimeout(serve, delay) : serve();
    latency ? setTimeout(go, latency) : go();
    function serve() {
      const file = url.pathname.startsWith('/media/')
        ? path.join(media, path.basename(url.pathname))
        : path.join(root, url.pathname === '/' ? 'e2e.html' : path.basename(url.pathname));
      if (!fs.existsSync(file)) {
        res.statusCode = 404;
        return res.end();
      }
      const size = fs.statSync(file).size;
      const type = types[path.extname(file)] ?? 'application/octet-stream';
      const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
      const h = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length',
        'Cache-Control': 'no-store',
      };
      let start = 0,
        end = size - 1;
      if (range) {
        start = range[1] ? +range[1] : 0;
        end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
        res.writeHead(206, {
          ...h,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': end - start + 1,
        });
      } else res.writeHead(200, { ...h, 'Content-Length': size });
      if (req.method === 'HEAD') return res.end();
      const s = fs.createReadStream(file, { start, end });
      (kbps ? s.pipe(throttle(kbps)) : s).pipe(res);
      res.on('close', () => s.destroy());
    }
  })
  .listen(+process.env.PORT || 8766, () => console.log('listening'));
