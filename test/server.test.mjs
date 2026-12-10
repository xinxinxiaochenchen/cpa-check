import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.mjs';

function request(port, path = '/', method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
}
function raw(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(payload));
    let body = ''; socket.on('data', chunk => { body += chunk; });
    socket.on('end', () => resolve(body)); socket.on('error', reject);
    socket.setTimeout(3000, () => socket.destroy(new Error('Socket timeout')));
  });
}
async function setup(t, client) {
  const server = createServer({ client });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}
const data = { mode: 'read-only', upstream_ok: true, fetched_at_ms: 1796436000000, accounts: [] };

test('browser entrypoint and formatting modules parse successfully', () => {
  for (const path of ['../public/app.js', '../public/format.mjs', '../public/quota.mjs']) execFileSync(process.execPath, ['--check', fileURLToPath(new URL(path, import.meta.url))]);
});

test('POST PUT PATCH DELETE OPTIONS TRACE and arbitrary paths fail immediately with read-only 405', async t => {
  let calls = 0;
  const port = await setup(t, { getQuotas: async () => { calls++; return data; } });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) {
    for (const path of ['/', '/api/quotas', '/v0/management/auth-files', '/unknown']) {
      const result = await request(port, path, method);
      assert.equal(result.status, 405); assert.equal(result.headers.allow, 'GET, HEAD');
      assert.deepEqual(JSON.parse(result.body), { error: 'read_only_mode', message: 'This service is strictly read-only.' });
      assert.equal(result.headers['x-content-type-options'], 'nosniff');
    }
  }
  assert.equal(calls, 0);
});
test('Expect headers, upload bodies and CONNECT cannot bypass the method guard', async t => {
  let calls = 0;
  const port = await setup(t, { getQuotas: async () => { calls++; return data; } });
  for (const expect of ['100-continue', 'some-expectation']) {
    const result = await raw(port, `POST /api/quotas HTTP/1.1\r\nHost: localhost\r\nExpect: ${expect}\r\nContent-Length: 99999\r\n\r\n`);
    assert.match(result, /^HTTP\/1.1 405/); assert.doesNotMatch(result, /100 Continue/);
  }
  const connect = await raw(port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n');
  assert.match(connect, /^HTTP\/1.1 405/); assert.match(connect, /Allow: GET, HEAD/);
  assert.equal(calls, 0);
});
test('GET and HEAD have fixed routes, correct MIME types and security headers', async t => {
  const port = await setup(t, { getQuotas: async () => data });
  for (const path of ['/', '/assets/styles.css', '/assets/app.js', '/assets/format.mjs', '/assets/quota.mjs', '/assets/icons/codex.svg', '/api/quotas', '/api/health']) {
    const get = await request(port, path), head = await request(port, path, 'HEAD');
    assert.equal(get.status, 200); assert.equal(head.status, 200); assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
    assert.equal(get.headers['x-frame-options'], 'SAMEORIGIN'); assert.equal(get.headers['referrer-policy'], 'no-referrer');
    assert.equal(get.headers['x-content-type-options'], 'nosniff'); assert.equal(get.headers['cache-control'], 'no-store');
    assert.match(get.headers['content-security-policy'], /default-src 'none'/);
  }
  const home = await request(port); assert.match(home.body, /凭证额度看板/); assert.match(home.body, /只读/);
  assert.doesNotMatch(home.body, /<input|<form|toggle/i);
  assert.deepEqual(JSON.parse((await request(port, '/api/health')).body), { ok: true, mode: 'read-only', upstream_ok: true, fetched_at_ms: data.fetched_at_ms });
});
test('unknown paths, encoded traversal, upstream paths and absolute targets are never proxied', async t => {
  let calls = 0; const port = await setup(t, { getQuotas: async () => { calls++; return data; } });
  for (const path of ['/server.mjs', '/assets/../server.mjs', '/assets/%2e%2e/server.mjs', '/%2e%2e/etc/passwd', '/assets/%2fetc/passwd', '/assets/styles.css/extra', '//api/quotas', '/v0/management/api-call', '/v0/management/quota-snapshots', 'http://upstream.example/api/quotas']) {
    const result = await request(port, path); assert.equal(result.status, 404, path);
  }
  assert.equal(calls, 0);
});
test('GET /api/quotas?fresh=1 forwards forceFresh=true while keeping read-only semantics', async t => {
  const seen = [];
  const port = await setup(t, { getQuotas: async (opts = {}) => { seen.push(opts); return data; } });
  assert.equal((await request(port, '/api/quotas')).status, 200);
  assert.equal((await request(port, '/api/quotas?fresh=1')).status, 200);
  assert.deepEqual(seen, [{ forceFresh: false }, { forceFresh: true }]);
});
test('cold failure is 503, stale data stays available, and internal errors remain generic', async t => {
  let value = { ...data, fetched_at_ms: null, upstream_ok: false };
  const port = await setup(t, { getQuotas: async () => { if (!value) throw new Error('PRIVATE_KEY'); return value; } });
  assert.equal((await request(port, '/api/quotas')).status, 503);
  value = { ...data, stale: true, upstream_ok: false };
  assert.equal((await request(port, '/api/quotas')).status, 200);
  value = null;
  const result = await request(port, '/api/quotas'); assert.equal(result.status, 503);
  assert.deepEqual(JSON.parse(result.body), { error: 'temporarily_unavailable' });
});
