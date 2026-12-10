import test from 'node:test';
import assert from 'node:assert/strict';
import { createCpampClient, maskEmail, maskFilename, mergeWindows, normalizeSuccessRate } from '../cpamp-client.mjs';
import { resetLabel } from '../public/format.mjs';

const NOW = Date.parse('2026-12-05T02:00:00Z');
const SECRET = 'admin-secret-never-return';
const paths = {
  headers: '/v0/management/monitoring/header-snapshots',
  files: '/v0/management/auth-files', snapshots: '/v0/management/quota-snapshots/query',
  history: '/v0/management/monitoring/account-history', usage: '/v0/management/monitoring/account-window-usage',
};
function file(name = 'codex-opaque-sampleperson@example.com-team.json') {
  return { name, provider: 'codex', account: 'sampleperson@example.com', email: 'sampleperson@example.com',
    status: 'active', priority: 10, auth_index: 'RAW_AUTH_INDEX', path: '/private/credentials.json', oauth_token: 'OAUTH_SECRET',
    id_token: { chatgpt_account_id: 'RAW_ACCOUNT_ID', jwt: 'RAW_ID_TOKEN_JWT', plan_type: 'team', chatgpt_subscription_active_until: NOW + 22 * 86400000 },
    quota: { observed_at: new Date(NOW).toISOString(), signals: { 'X-Codex-Primary-Used-Percent': '25', 'X-Codex-Primary-Reset-At': (NOW + 3600000) / 1000, 'X-Codex-Secondary-Used-Percent': '15', 'X-Codex-Secondary-Reset-At': (NOW + 6 * 86400000) / 1000 } },
    recent_requests: [{ time: NOW, success: 2, failed: 0 }],
  };
}
const snapshot = (id, overrides = {}) => ({ provider_window_id: id, window_kind: id === 'five-hour' ? 'five_hour' : 'weekly', model_scope_kind: 'family', model_scope_key: 'codex_main', observed_at_ms: NOW - 1000, cycle_start_ms: NOW - 3600000, cycle_end_ms: NOW + 3600000, duration_seconds: 18000, used_percent: 40, ...overrides });
function harness({ files = [file()], fail = new Set(), ttlMs = 5000, custom } = {}) {
  let time = NOW;
  const calls = [];
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, 'http://127.0.0.1:18317');
    assert.ok(Object.values(paths).includes(url.pathname), `Unexpected upstream endpoint ${url.pathname}`);
    assert.equal(options.method, [paths.files, paths.headers].includes(url.pathname) ? 'GET' : 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: url.pathname, body });
    if (fail.has(url.pathname)) throw new Error(`${SECRET} OAUTH_SECRET private upstream error`);
    let result;
    if (url.pathname === paths.files) result = { files };
    else if (url.pathname === paths.headers) result = { items: [] };
    else if (url.pathname === paths.snapshots) result = { items: files.map(f => ({ row_key: f.name, windows: [snapshot('five-hour'), snapshot('weekly', { cycle_end_ms: NOW - 1 })] })) };
    else if (url.pathname === paths.history) result = { items: files.map(f => ({ row_key: f.name, matched: true, total_requests: 200, success_calls: 191, failure_calls: 9, total_tokens: 14100, total_cost: 0.01, success_rate: 0.955, oauth_token: 'OAUTH_SECRET' })) };
    else result = { items: body.windows.map(w => ({ request_key: w.request_key, row_key: w.row_key, matched: true, total_requests: 2, total_tokens: 13900, total_cost: 0.01, success_rate: 1 })) };
    if (custom) result = custom(url.pathname, result, body);
    return { ok: true, json: async () => result };
  };
  return { calls, fail, client: createCpampClient({ queryLiveQuota: false, fetchImpl, readKey: async () => SECRET, now: () => time, ttlMs }), advance: ms => { time += ms; } };
}

test('server-side masks known, short, path-like and non-email identifiers', () => {
  assert.equal(maskEmail('sampleperson@example.com'), 'sam***@example.com');
  assert.equal(maskEmail('a@example.com'), 'a***@example.com');
  assert.equal(maskEmail('ab@example.com'), 'a***@example.com');
  assert.equal(maskEmail('not-an-email-token'), '未提供邮箱');
  assert.equal(maskFilename('codex-0bd5ad25-sampleperson@example.com-team.json'), 'cod***@example.com-team.json');
  assert.equal(maskFilename('../../SENSITIVE-OAUTH.json'), '凭证***.json');
  assert.equal(maskFilename('opaque-private-token'), '凭证***');
});
test('Codex live and scoped snapshots merge once per canonical window using newest valid percentage', () => {
  const f = file();
  const merged = mergeWindows(f, [snapshot('five-hour'), snapshot('weekly', { observed_at_ms: NOW + 1, used_percent: 80 })]);
  assert.equal(merged.length, 2);
  const five = merged.find(w => w.canonical_id === 'five-hour'), week = merged.find(w => w.canonical_id === 'weekly');
  assert.equal(five.remaining_percent, 75);
  assert.equal(five.source, 'live');
  assert.equal(five.duration_seconds, 18000);
  assert.equal(five.cycle_start_ms, five.cycle_end_ms - 18000000);
  assert.equal(week.remaining_percent, 20);
  assert.equal(week.source, 'snapshot');
  assert.equal(mergeWindows(f, [snapshot('five-hour', { observed_at_ms: NOW + 1, used_percent: null })]).find(w => w.canonical_id === 'five-hour').remaining_percent, 75);
});
test('missing live signals fall back to snapshots and retain distinct non-Codex scopes', () => {
  const f = file(); f.quota = { signals: {} };
  assert.equal(mergeWindows(f, [snapshot('five-hour')])[0].remaining_percent, 60);
  const windows = mergeWindows({ provider: 'claude' }, [snapshot('weekly', { model_scope_key: 'model_a' }), snapshot('weekly', { model_scope_key: 'model_b' })]);
  assert.equal(windows.length, 2);
  assert.notEqual(windows[0].canonical_id, windows[1].canonical_id);
  assert.equal(mergeWindows(f, [snapshot('weekly', { used_percent: 130 })])[0].remaining_percent, 0);
});
test('success rate is a 0–1 ratio and reset labels match CPAMP floor countdown rules', () => {
  assert.equal(normalizeSuccessRate(1), 100);
  assert.equal(normalizeSuccessRate(0.955), 95.5);
  assert.equal(normalizeSuccessRate(0), 0);
  assert.equal(normalizeSuccessRate(undefined, 2, 4), 50);
  assert.equal(normalizeSuccessRate(undefined, 0, 0), null);
  assert.equal(resetLabel(NOW - 1, NOW), '');
  assert.equal(resetLabel(NOW + 30 * 1000, NOW), '<1 分钟后');
  assert.equal(resetLabel(NOW + 35 * 60000 + 40000, NOW), '35 分钟后');
  assert.equal(resetLabel(NOW + 4 * 3600000 + 30 * 60000, NOW), '4 小时后');
  assert.equal(resetLabel(NOW + 4 * 86400000 + 3 * 3600000, NOW), '4 天后');
  assert.equal(resetLabel(null, NOW), '');
});
test('whitelisted JSON contains masked identifiers, accurate usage, and no secrets or raw fields', async () => {
  const fallback = file('codex-fallbackuser@example.com-team.json'); fallback.email = fallback.account = 'fallbackuser@example.com'; fallback.quota = { signals: {} };
  const h = harness({ files: [file(), fallback] });
  const data = await h.client.getQuotas();
  assert.equal(data.upstream_ok, true);
  assert.equal(data.accounts.length, 2);
  assert.equal(data.accounts[0].history.success_rate_percent, 95.5);
  assert.equal(data.accounts[0].subscription_days_remaining, 22);
  assert.equal(data.accounts[0].windows[0].usage.total_tokens, 13900);
  assert.equal(data.accounts[1].windows.length, 2);
  assert.equal(data.accounts[1].windows[1].expired, true);
  assert.equal(data.accounts[1].windows[1].reset_elapsed, true);
  assert.equal(data.accounts[1].windows[1].remaining_percent, 60);
  assert.equal(data.accounts[1].windows[1].used_percent, 40);
  assert.equal(data.accounts[1].windows[1].stale, true);
  const json = JSON.stringify(data);
  for (const secret of [SECRET, 'OAUTH_SECRET', 'RAW_ID_TOKEN_JWT', 'RAW_ACCOUNT_ID', 'RAW_AUTH_INDEX', '/private/credentials.json', 'sampleperson', 'fallbackuser', 'auth_index', 'chatgpt_account_id', 'id_token', 'row_key', 'path']) assert.ok(!json.includes(secret), `Leaked ${secret}`);
  const usage = h.calls.find(c => c.path === paths.usage);
  assert.ok(usage.body.windows.every(w => w.from_ms < w.to_ms));
  assert.equal(new Set(usage.body.windows.map(w => w.request_key)).size, 3);
  assert.ok(usage.body.windows.every(w => w.to_ms <= NOW));
  assert.equal(data.accounts[1].windows[1].usage, null);
  assert.equal(data.accounts[1].windows[1].dollars.used, null);
  assert.deepEqual(h.calls.map(c => c.path).sort(), Object.values(paths).sort());
});
test('TTL cache and singleflight deduplicate concurrent reads and refresh on expiry or forceFresh after cooldown', async () => {
  const h = harness();
  const results = await Promise.all(Array.from({ length: 25 }, () => h.client.getQuotas()));
  assert.equal(h.calls.length, 5);
  assert.ok(results.every(x => x === results[0]));
  h.advance(300); await h.client.getQuotas({ forceFresh: true }); assert.equal(h.calls.length, 5);
  h.advance(300); await h.client.getQuotas({ forceFresh: true }); assert.equal(h.calls.length, 10);
  h.advance(4999); await h.client.getQuotas(); assert.equal(h.calls.length, 10);
  h.advance(1); await Promise.all([h.client.getQuotas(), h.client.getQuotas()]); assert.equal(h.calls.length, 15);
});
test('scoped CPAMP cycle usage flows to public dollar amounts without duplicate weekly/5h headers', async () => {
  const f = file();
  f.quota.signals = {
    'X-Codex-Primary-Used-Percent': '4', 'X-Codex-Primary-Window-Minutes': '10080',
    'X-Codex-Primary-Reset-At': (NOW + 6 * 86400000) / 1000,
    'X-Codex-Secondary-Used-Percent': '0', 'X-Codex-Secondary-Window-Minutes': '0',
  };
  const h = harness({ files: [f], custom: (path, result) => {
    if (path === paths.snapshots) return { items: [{ row_key: f.name, windows: [snapshot('weekly', {
      window_mode: 'fixed', observed_at_ms: NOW - 1, used_percent: 4,
      current_cycle: { state: 'active', actual_start_ms: NOW - 86400000, scheduled_end_ms: NOW + 6 * 86400000, duration_seconds: 604800, forecast_eligible: true },
    })] }] };
    if (path === paths.usage) return { items: result.items.map(x => ({ ...x, total_cost: 20.1908, last_seen_ms: NOW - 1, scope_match_status: 'complete' })) };
    return result;
  } });
  const data = await h.client.getQuotas();
  assert.equal(data.upstream_ok, true);
  assert.equal(data.accounts[0].windows.length, 1);
  const w = data.accounts[0].windows[0];
  assert.equal(w.id, 'weekly');
  assert.deepEqual(w.dollars, { used: 20.1908, estimated_total: 504.77, estimated_remaining: 484.58, forecast_basis: 'quota' });
  const queries = h.calls.find(c => c.path === paths.usage).body.windows;
  assert.equal(queries.length, 1);
  assert.equal(queries[0].from_ms, NOW - 86400000);
  assert.equal(queries[0].to_ms, NOW);
  assert.deepEqual(queries[0].model_scope, { kind: 'family', key: 'codex_main', complete: true });
});
test('expired windows retain CPAMP observed percentages, mark stale and suppress old dollar amounts', async () => {
  const f = file();
  f.quota = {
    observed_at: new Date(NOW - 30 * 60000).toISOString(),
    signals: {
      'X-Codex-Primary-Used-Percent': '7',
      'X-Codex-Primary-Reset-At': (NOW - 10 * 60000) / 1000,
      'X-Codex-Secondary-Used-Percent': '11',
      'X-Codex-Secondary-Reset-At': (NOW + 4 * 86400000) / 1000,
    },
  };
  const h = harness({
    files: [f],
    custom: (path, result) => path === paths.snapshots ? {
      items: [{
        row_key: f.name,
        windows: [
          snapshot('five-hour', { window_mode: 'fixed', observed_at_ms: NOW - 30 * 60000, cycle_end_ms: NOW - 10 * 60000, used_percent: 7, remaining_percent: 93, stale: true }),
          snapshot('weekly', { window_mode: 'fixed', observed_at_ms: NOW - 30 * 60000, cycle_end_ms: NOW + 4 * 86400000, used_percent: 11, remaining_percent: 89, stale: false }),
        ],
      }],
    } : result,
  });
  const data = await h.client.getQuotas();
  const five = data.accounts[0].windows.find(w => w.id === 'five-hour');
  const week = data.accounts[0].windows.find(w => w.id === 'weekly');
  assert.equal(five.remaining_percent, 93);
  assert.equal(five.used_percent, 7);
  assert.equal(five.reset_elapsed, true);
  assert.equal(five.stale, true);
  assert.equal(five.dollars.used, null);
  assert.equal(week.remaining_percent, 89);
  assert.equal(week.used_percent, 11);
  assert.equal(week.reset_elapsed, false);
});
test('newer model_quotas signals and current_cycle scheduled_end_ms are honored', () => {
  const f = file();
  f.quota = { observed_at: new Date(NOW - 60000).toISOString(), signals: { 'X-Codex-Primary-Used-Percent': '30', 'X-Codex-Primary-Reset-At': (NOW + 3600000) / 1000 } };
  f.model_quotas = {
    'gpt-6.1-sol': { observed_at: new Date(NOW).toISOString(), signals: { 'X-Codex-Primary-Used-Percent': '5', 'X-Codex-Primary-Reset-At': (NOW + 18000000) / 1000 } },
  };
  const merged = mergeWindows(f, [snapshot('weekly', { cycle_end_ms: NOW + 1000, current_cycle: { actual_start_ms: NOW - 5000, scheduled_end_ms: NOW + 999000, duration_seconds: 604800 } })]);
  const five = merged.find(w => w.canonical_id === 'five-hour');
  const week = merged.find(w => w.canonical_id === 'weekly');
  assert.equal(five.remaining_percent, 95);
  assert.equal(week.cycle_end_ms, NOW + 999000);
});
test('20-bucket auth status takes precedence; history event fallback handles boolean failures and strips trace IDs', async () => {
  const f = file();
  f.recent_requests = Array.from({ length: 20 }, () => ({ time: '10:00-10:10', success: 2, failed: 1 }));
  const custom = (path, result) => path === paths.history ? { items: [{ row_key: f.name, recent_requests: [{ timestamp_ms: NOW, failed: false, header_trace_id: 'PRIVATE_TRACE' }, { timestamp_ms: NOW - 1, failed: true, header_trace_id: 'PRIVATE_TRACE' }] }] } : result;
  const a = (await harness({ files: [f], custom }).client.getQuotas()).accounts[0];
  assert.equal(a.recent_requests.length, 20);
  assert.deepEqual(a.recent_requests[0], { time_ms: null, time_label: '10:00-10:10', success: 2, failed: 1 });
  f.recent_requests = [];
  const b = (await harness({ files: [f], custom }).client.getQuotas()).accounts[0];
  assert.equal(b.recent_requests[0].failed, 1);
  assert.equal(b.recent_requests[1].success, 1);
  assert.ok(!JSON.stringify(b).includes('PRIVATE_TRACE'));
});
test('each optional source can fail independently without losing credential cards or leaking errors', async () => {
  for (const path of [paths.snapshots, paths.history, paths.usage, paths.headers]) {
    const h = harness({ fail: new Set([path]) });
    const data = await h.client.getQuotas();
    assert.equal(data.accounts.length, 1); assert.equal(data.upstream_ok, false);
    assert.equal(data.accounts[0].windows.length, 2);
    assert.equal(data.warnings.length, 1);
    assert.ok(!JSON.stringify(data).includes(SECRET));
    if (path === paths.history) assert.equal(data.accounts[0].history, null);
    if (path === paths.usage) assert.equal(data.accounts[0].windows[0].usage, null);
  }
});
test('upstream failure retains prior data and original fetch time; cold failure is safe and cached', async () => {
  const h = harness(); const good = await h.client.getQuotas(); h.advance(5001); h.fail.add(paths.files);
  const stale = await h.client.getQuotas();
  assert.equal(stale.stale, true); assert.equal(stale.upstream_ok, false);
  assert.equal(stale.fetched_at_ms, good.fetched_at_ms); assert.deepEqual(stale.accounts, good.accounts);
  h.fail.delete(paths.files); h.advance(5001); assert.equal((await h.client.getQuotas()).stale, false);
  const cold = harness({ fail: new Set([paths.files]) });
  const down = await cold.client.getQuotas();
  assert.equal(down.fetched_at_ms, null); assert.deepEqual(down.accounts, []);
  assert.equal(down.upstream_ok, false); await cold.client.getQuotas(); assert.equal(cold.calls.length, 1);
});
test('empty accounts, invalid cycles, and non-Codex windows are handled without invalid usage queries', async () => {
  const empty = harness({ files: [] }); assert.deepEqual((await empty.client.getQuotas()).accounts, []);
  assert.equal(empty.calls.length, 4);
  const f = file(); f.provider = 'claude'; f.quota = {};
  const h = harness({ files: [f], custom: (path, result) => path === paths.snapshots ? { items: [{ row_key: f.name, windows: [snapshot('daily', { window_kind: 'daily', cycle_start_ms: NOW, cycle_end_ms: NOW - 1 }), snapshot('weekly', { cycle_start_ms: null, cycle_end_ms: null })] }] } : result });
  const data = await h.client.getQuotas();
  assert.equal(data.accounts[0].provider, 'claude'); assert.equal(data.accounts[0].windows.length, 2);
  assert.ok(data.accounts[0].windows.every(w => w.usage === null));
  assert.equal(h.calls.length, 4);
});
test('upstream redirects, invalid JSON and missing keys fail closed without exposing their contents', async () => {
  for (const options of [
    { readKey: async () => '' },
    { readKey: async () => { throw new Error(SECRET); } },
    { readKey: async () => SECRET, fetchImpl: async () => ({ ok: false, status: 302 }) },
    { readKey: async () => SECRET, fetchImpl: async () => ({ ok: true, json: async () => { throw new Error(SECRET); } }) },
  ]) {
    const result = await createCpampClient(options).getQuotas();
    assert.equal(result.fetched_at_ms, null); assert.ok(!JSON.stringify(result).includes(SECRET));
  }
  for (const baseUrl of ['https://user:pass@example.com', 'file:///etc/passwd', 'http://localhost:18317/private', 'http://localhost/?token=secret']) assert.throws(() => createCpampClient({ baseUrl }));
});
