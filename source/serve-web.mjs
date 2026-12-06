import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { createRoomHandler } from './webrtc/rooms.mjs';

// --lan also serves other computers on this network (multiplayer); without it only this PC can connect.
const lan = process.argv.includes('--lan');
const args = process.argv.slice(2).filter(value => value !== '--lan');
const root = path.resolve(args[0] || 'Build/WebGL');
const port = Number(args[1] || 8088);
const bind = lan ? process.env.HFF_BIND || '0.0.0.0' : '127.0.0.1';
const handleRoomRequest = createRoomHandler({ lan });
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.data': 'application/octet-stream', '.bundle': 'application/octet-stream',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };

http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { res.writeHead(400).end('Bad request'); return; }
  const { pathname, searchParams } = url;
  if (pathname === '/webrtc-signaling' || pathname.startsWith('/webrtc-signaling/')) {
    await handleRoomRequest(req, res, pathname, searchParams);
    return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return;
  }
  let file;
  try {
    file = path.resolve(root, '.' + decodeURIComponent(pathname));
    if (file !== root && !file.startsWith(root + path.sep)) throw new Error('path');
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  } catch { res.writeHead(404).end('Not found'); return; }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404).end('Not found'); return; }
    const compression = file.endsWith('.br') ? 'br' : file.endsWith('.gz') ? 'gzip' : null;
    const extension = path.extname(compression ? file.slice(0, -3) : file);
    const immutable = /(?:^|[._-])[a-f0-9]{32}(?:[._-]|$)/i.test(path.basename(file));
    const etag = '"' + stat.size.toString(16) + '-' + stat.mtimeMs.toString(16) + '"';
    const headers = { 'Content-Type': mime[extension] || 'application/octet-stream',
      'ETag': etag, 'Last-Modified': stat.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp', 'Accept-Ranges': 'bytes' };
    // browsers only accept Brotli over localhost or HTTPS, so unpack it here for other computers on the network
    const unpack = compression === 'br' && !/\bbr\b/.test(req.headers['accept-encoding'] || '');
    if (unpack) {
      headers.ETag = etag.slice(0, -1) + '-plain"';
      delete headers['Accept-Ranges'];
      if (req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, headers).end(); return; }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      pipeline(fs.createReadStream(file), zlib.createBrotliDecompress(), res, () => {});
      return;
    }
    if (compression) headers['Content-Encoding'] = compression;
    const unchanged = req.headers['if-none-match']
      ? req.headers['if-none-match'].split(/\s*,\s*/).includes(etag)
      : req.headers['if-modified-since'] && Date.parse(req.headers['if-modified-since']) >= Math.floor(stat.mtimeMs / 1000) * 1000;
    if (unchanged && !req.headers.range) { res.writeHead(304, headers).end(); return; }
    let start = 0, end = stat.size - 1, status = 200;
    if (req.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (!range || (!range[1] && !range[2])) { res.writeHead(416).end(); return; }
      if (!range[1]) start = Math.max(0, stat.size - Number(range[2]));
      else { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end(); return;
      }
      status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = Math.max(0, end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || !stat.size) { res.end(); return; }
    pipeline(fs.createReadStream(file, { start, end }), res, () => {});
  });
}).listen(port, bind, () => {
  console.log(`Serving ${root}\nOn this PC:  http://localhost:${port}`);
  if (!lan) return;
  for (const list of Object.values(os.networkInterfaces()))
    for (const net of list) if (net.family === 'IPv4' && !net.internal) console.log(`Other computers on your network:  http://${net.address}:${port}`);
});
