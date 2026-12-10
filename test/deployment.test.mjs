import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, chmod, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createCpampClient } from '../cpamp-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cpa-check-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const python = (file, args = [], env = process.env) => execFileSync('python3', [join(root, 'scripts', file), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('a custom CPAMP origin and server-side environment key work without the default Docker volume', async () => {
  const calls = [];
  const key = 'fictional-admin-key';
  const client = createCpampClient({ baseUrl: 'http://cpamp.internal:29317', adminKey: key, keyFile: null,
    fetchImpl: async (url, options) => {
      calls.push(url.href);
      assert.equal(options.headers.Authorization, `Bearer ${key}`);
      return { ok: true, json: async () => url.pathname.endsWith('auth-files') ? { files: [] } : { items: [] } };
    } });
  const data = await client.getQuotas();
  assert.equal(data.upstream_ok, true);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(url => url.startsWith('http://cpamp.internal:29317/')));
  assert.ok(!JSON.stringify(data).includes(key));
});

test('an explicit key file has precedence and is reread when CPAMP rotates it', async t => {
  const dir = await fixture(t), keyFile = join(dir, 'admin.key');
  await writeFile(keyFile, 'old-fixture-key\n');
  const seen = [];
  const client = createCpampClient({ keyFile, adminKey: 'unused-fixture-key', ttlMs: 0,
    fetchImpl: async (url, options) => {
      seen.push(options.headers.Authorization);
      return { ok: true, json: async () => url.pathname.endsWith('auth-files') ? { files: [] } : { items: [] } };
    } });
  await client.getQuotas();
  await writeFile(keyFile, 'new-fixture-key\n');
  await client.getQuotas();
  assert.deepEqual(seen, [...Array(4).fill('Bearer old-fixture-key'), ...Array(4).fill('Bearer new-fixture-key')]);
});

test('timeout configuration rejects nonfinite, out-of-range and fractional values', () => {
  for (const timeoutMs of [NaN, Infinity, -1, 0, 99, 120001, 100.5]) assert.throws(() => createCpampClient({ timeoutMs }));
  for (const timeoutMs of [100, 8000, 120000]) assert.doesNotThrow(() => createCpampClient({ timeoutMs }));
});

test('installer configuration supports custom URLs, paths and ports; updates preserve settings', async t => {
  const dir = await fixture(t), keyFile = join(dir, 'external key.key');
  await writeFile(keyFile, 'fixture-key\n');
  python('configure.py', ['--directory', dir, '--cpamp-url', 'http://127.0.0.1:29317', '--key-file', keyFile, '--port', '29318', '--bind', '127.0.0.1']);
  let env = await readFile(join(dir, '.env'), 'utf8');
  assert.ok(env.includes("PORT='29318'"));
  assert.ok(env.includes("CPAMP_BASE_URL='http://127.0.0.1:29317'"));
  assert.ok(env.includes(keyFile));
  assert.equal((await stat(join(dir, '.env'))).mode & 0o777, 0o600);
  assert.ok(!env.includes('fixture-key'));
  python('configure.py', ['--directory', dir, '--port', '29319']);
  env = await readFile(join(dir, '.env'), 'utf8');
  assert.ok(env.includes("PORT='29319'"));
  assert.ok(env.includes("CPAMP_BASE_URL='http://127.0.0.1:29317'"));
  assert.ok(env.includes(keyFile));
});

test('Docker discovery handles a nonstandard volume and published CPAMP port', async t => {
  const dir = await fixture(t), dataDir = join(dir, 'custom-data');
  await mkdir(dataDir);
  await writeFile(join(dataDir, 'admin.key'), 'fixture-secret-never-output\n');
  const docker = join(dir, 'docker');
  const container = { Name: '/custom-cpamp', Config: { Image: 'example/cpa-manager-plus:v1' },
    Mounts: [{ Source: dataDir, Destination: '/custom/data' }],
    NetworkSettings: { Ports: { '18317/tcp': [{ HostIp: '0.0.0.0', HostPort: '29317' }] } } };
  await writeFile(docker, '#!/usr/bin/env python3\nimport json,sys\nprint("fixture-id" if sys.argv[1]=="ps" else '+JSON.stringify(JSON.stringify([container]))+')\n');
  await chmod(docker, 0o755);
  const output = python('discover.py', [], { ...process.env, PATH: dir + ':' + process.env.PATH });
  const [discovered] = JSON.parse(output);
  assert.equal(discovered.url, 'http://127.0.0.1:29317');
  assert.deepEqual(discovered.key_files, [join(dataDir, 'admin.key')]);
  assert.ok(!output.includes('fixture-secret-never-output'));
  python('configure.py', ['--directory', dir], { ...process.env, PATH: dir + ':' + process.env.PATH });
  const env = await readFile(join(dir, '.env'), 'utf8');
  assert.ok(env.includes('http://127.0.0.1:29317'));
  assert.ok(env.includes(join(dataDir, 'admin.key')));
});

test('an environment-provided key is stored privately, never printed or placed in dotenv', async t => {
  const dir = await fixture(t), bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), '#!/bin/sh\nexit 1\n');
  await chmod(join(bin, 'docker'), 0o755);
  const key = 'fictional-env-key-only-for-tests';
  const output = python('configure.py', ['--directory', dir, '--cpamp-url', 'http://127.0.0.1:29317'],
    { ...process.env, PATH: bin + ':' + process.env.PATH, CPAMP_ADMIN_KEY: key });
  const keyFile = join(dir, 'secrets', 'cpamp-admin.key');
  assert.equal((await readFile(keyFile, 'utf8')).trim(), key);
  assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
  assert.ok(!output.includes(key));
  assert.ok(!(await readFile(join(dir, '.env'), 'utf8')).includes(key));
});

test('installer rejects invalid URLs, ports and missing key files before container startup', async t => {
  const dir = await fixture(t), key = join(dir, 'admin.key');
  await writeFile(key, 'fixture-key\n');
  const base = ['--directory', dir, '--cpamp-url', 'http://127.0.0.1:29317', '--key-file', key];
  for (const options of [['--port', '0'], ['--port', '65536'], ['--cpamp-url', 'http://user:pass@example.com'],
    ['--cpamp-url', 'http://example.com/private'], ['--key-file', join(dir, 'missing')]]) {
    assert.throws(() => python('configure.py', [...base, ...options]));
  }
});

test('running the installed updater keeps a custom installation directory', async t => {
  const dir = await fixture(t), custom = join(dir, 'custom-install'), bin = join(dir, 'bin');
  await mkdir(custom); await mkdir(bin);
  await writeFile(join(custom, '.cpa-check-install'), '');
  await writeFile(join(custom, 'install.sh'), await readFile(join(root, 'install.sh')));
  await writeFile(join(bin, 'docker'), '#!/bin/sh\nexit 0\n');
  await chmod(join(bin, 'docker'), 0o755);
  // The source check intentionally fails, after directory selection but before any app files change.
  try {
    execFileSync('bash', [join(custom, 'install.sh'), '--source', join(dir, 'nonexistent')], {
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, CPA_CHECK_INSTALL_DIR: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.fail('The invalid source should fail');
  } catch (error) {
    assert.match(String(error.stderr), /Invalid cpa-check source directory/);
    assert.doesNotMatch(String(error.stderr), /Installation directory is not an existing/);
  }
  assert.equal((await stat(join(custom, '.cpa-check-install'))).isFile(), true);
});


test('installer preflight permits an expired provider credential but rejects missing CPAMP storage APIs', async t => {
  let failStorage = false;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('auth-files')) res.end(JSON.stringify({ files: [{ name: 'fixture.json', provider: 'codex', auth_index: 'fixture', disabled: true }] }));
    else if (req.url.endsWith('api-call')) res.end(JSON.stringify({ status_code: 401, body: '{}' }));
    else if (failStorage && req.url.endsWith('/query')) { res.statusCode = 404; res.end('{}'); }
    else res.end(JSON.stringify({ items: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const env = { ...process.env, CPAMP_BASE_URL: `http://127.0.0.1:${server.address().port}`, CPAMP_ADMIN_KEY: 'fixture-key', CPAMP_ADMIN_KEY_FILE: '' };
  const run = () => promisify(execFile)(process.execPath, [join(root, 'scripts/check.mjs')], { env });
  const result = await run();
  assert.match(result.stdout, /CPAMP ready/);
  assert.match(result.stderr, /Some provider quotas are unavailable/);
  failStorage = true;
  await assert.rejects(run, e => e.code === 1 && /required queries failed/.test(e.stderr));
});
