import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createCpampClient } from './cpamp-client.mjs';

const ROOT = new URL('./public/', import.meta.url);
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/assets/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/assets/format.mjs', ['format.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/quota.mjs', ['quota.mjs', 'text/javascript; charset=utf-8']],
  ...['codex', 'claude', 'antigravity', 'gemini', 'iflow', 'kimi', 'qwen', 'xai'].map(
    name => [`/assets/icons/${name}.svg`, [`icons/${name}.svg`, 'image/svg+xml; charset=utf-8']]
  ),
]);
export function createServer({ client = createCpampClient() } = {}) {
  const handler = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      res.setHeader('Connection', 'close');
      send(405, { error: 'read_only_mode', message: 'This service is strictly read-only.' });
      return;
    }
    try {
      // Match the raw path against a fixed map: no decode, resolve, or filesystem user input.
      const rawUrl = req.url || '';
      const qIndex = rawUrl.indexOf('?');
      const path = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      if (ASSETS.has(path)) {
        const [file, type] = ASSETS.get(path);
        send(200, await readFile(new URL(file, ROOT)), type);
      } else if (path === '/api/quotas' || path === '/api/health') {
        const forceFresh = path === '/api/quotas' && qIndex !== -1 && new URLSearchParams(rawUrl.slice(qIndex + 1)).get('fresh') === '1';
        const data = await client.getQuotas({ forceFresh });
        if (path === '/api/health') send(200, { ok: true, mode: 'read-only', upstream_ok: data.upstream_ok, fetched_at_ms: data.fetched_at_ms });
        else send(data.fetched_at_ms === null ? 503 : 200, data);
      } else send(404, { error: 'not_found' });
    } catch { send(503, { error: 'temporarily_unavailable' }); }
  };
  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 15000, headersTimeout: 10000 }, handler);
  // Node handles these outside the normal request event; still enforce the same method guard.
  server.on('checkContinue', handler);
  server.on('checkExpectation', handler);
  server.on('connect', (_req, socket) => {
    const body = JSON.stringify({ error: 'read_only_mode', message: 'This service is strictly read-only.' });
    socket.end(`HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if ((process.env.MASK_ACCOUNTS || 'true') !== 'true') throw new Error('Account masking is required');
  const server = createServer();
  const port = Number(process.env.PORT || 18318);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`cpa-check listening on port ${port} in read-only mode`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  });
}
