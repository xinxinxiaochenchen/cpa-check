import test from 'node:test';
import assert from 'node:assert/strict';
import { createCpampClient, codexUsageWindows } from '../cpamp-client.mjs';
const NOW = Date.parse('2026-12-10T06:20:00Z');
const f = { name: 'disabled-fixture.json', provider: 'codex', auth_index: 'private-index', status: 'disabled', disabled: true,
  email: 'fixture@example.com', id_token: { chatgpt_account_id: 'private-account-id' } };
const rate = (used = 0) => ({ rate_limit: {
  primary_window: { used_percent: used, limit_window_seconds: 18000, reset_at: (NOW + 18000000) / 1000 },
  secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: (NOW + 7200000) / 1000 },
} });
function harness() {
  let time = NOW, status = 200, payload = rate(), file = { ...f };
  const calls = [];
  const client = createCpampClient({ readKey: async () => 'private-admin-key', now: () => time, ttlMs: 0,
    fetchImpl: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({ path: url.pathname, method: options.method, body });
      let data;
      if (url.pathname.endsWith('auth-files')) data = { files: [file] };
      else if (url.pathname.endsWith('header-snapshots')) data = { items: [] };
      else if (url.pathname.endsWith('api-call')) data = { status_code: status, body: JSON.stringify(status === 200 ? payload : { error: 'private-server-error' }) };
      else if (url.pathname.endsWith('/query')) data = { items: [{ row_key: file.name, windows: [
        { provider_window_id: 'five-hour', window_kind: 'five_hour', used_percent: 15, remaining_percent: 85, duration_seconds: 18000,
          observed_at_ms: NOW - 86400000, cycle_end_ms: NOW - 80000000, cycle_start_ms: NOW - 98000000, stale: true },
        { provider_window_id: 'weekly', window_kind: 'weekly', used_percent: 30, remaining_percent: 70, duration_seconds: 604800,
          observed_at_ms: NOW - 86400000, cycle_end_ms: NOW - 80000000, cycle_start_ms: NOW - 684800000, stale: true },
      ] }] };
      else if (url.pathname.endsWith('account-window-usage')) data = { items: body.windows.map(w => ({
        request_key: w.request_key, matched: true, scope_match_status: 'complete', total_requests: w.provider_window_id === 'weekly' ? 100 : 0,
        total_tokens: w.provider_window_id === 'weekly' ? 62700000 : 0, total_cost: w.provider_window_id === 'weekly' ? 19.542 : 0,
        last_seen_ms: w.provider_window_id === 'weekly' ? NOW - 100000 : null,
      })) };
      else if (url.pathname.endsWith('account-history')) data = { items: [] };
      else throw new Error('Unexpected path');
      return { ok: true, json: async () => data };
    } });
  return { client, calls, advance: ms => time += ms, fail: () => status = 403, recover: () => status = 200,
    payload: value => payload = value, replace: () => file = { ...file, auth_index: 'replacement-index' } };
}

test('disabled credential refresh matches CPAMP 100%/70% and weekly dollar query without enabling it', async () => {
  const h = harness(), data = await h.client.getQuotas();
  assert.equal(data.upstream_ok, true);
  const a = data.accounts[0];
  assert.equal(a.status, 'disabled');
  assert.deepEqual(a.windows.map(w => w.remaining_percent), [100, 70]);
  assert.ok(a.windows.every(w => !w.stale && !w.reset_elapsed));
  assert.equal(a.windows[0].dollars.used, null, 'A just-started empty range has no CPAMP usage result');
  assert.deepEqual(a.windows[1].dollars, { used: 19.542, estimated_total: 65.14, estimated_remaining: 45.6, forecast_basis: 'quota' });
  const query = h.calls.find(c => c.path.endsWith('account-window-usage')).body.windows;
  assert.equal(query.find(w => w.provider_window_id === 'weekly').from_ms, NOW + 7200000 - 604800000);
  const proxy = h.calls.find(c => c.path.endsWith('api-call'));
  assert.deepEqual(proxy.body, { authIndex: 'private-index', method: 'GET', url: 'https://chatgpt.com/backend-api/wham/usage',
    header: { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json',
      'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)',
      'Chatgpt-Account-Id': 'private-account-id' } });
  assert.ok(h.calls.every(c => c.method === 'GET' || c.path.endsWith('/query') || c.path.endsWith('api-call') || c.path.endsWith('account-history') || c.path.endsWith('account-window-usage')));
  assert.doesNotMatch(JSON.stringify(data), /private-index|private-account-id|private-admin-key|\$TOKEN\$/);
});

test('provider reads are shared for five seconds; refreshed percentages propagate automatically', async () => {
  const h = harness();
  await Promise.all([h.client.getQuotas(), h.client.getQuotas()]);
  h.advance(4999); await h.client.getQuotas({ forceFresh: true });
  assert.equal(h.calls.filter(c => c.path.endsWith('api-call')).length, 1);
  h.payload(rate(12)); h.advance(1);
  const data = await h.client.getQuotas();
  assert.equal(h.calls.filter(c => c.path.endsWith('api-call')).length, 2);
  assert.equal(data.accounts[0].windows[0].remaining_percent, 88);
});

test('provider failure retains known quota as stale, reports degradation and backs off before recovery', async () => {
  const h = harness(); await h.client.getQuotas();
  h.advance(5000); h.fail();
  const stale = await h.client.getQuotas();
  assert.equal(stale.upstream_ok, false);
  assert.deepEqual(stale.warnings, ['quota_live_unavailable']);
  assert.equal(stale.accounts[0].windows[0].remaining_percent, 100);
  assert.ok(stale.accounts[0].windows.every(w => w.stale && w.dollars.estimated_total === null));
  assert.doesNotMatch(JSON.stringify(stale), /private-server-error/);
  h.advance(5000); await h.client.getQuotas();
  assert.equal(h.calls.filter(c => c.path.endsWith('api-call')).length, 2);
  h.recover(); h.advance(25000);
  assert.equal((await h.client.getQuotas()).upstream_ok, true);
});

test('initial provider failure uses historical snapshot without fabricating fresh quota', async () => {
  const h = harness(); h.fail();
  const data = await h.client.getQuotas();
  assert.equal(data.upstream_ok, false);
  assert.deepEqual(data.accounts[0].windows.map(w => w.remaining_percent), [85, 70]);
  assert.ok(data.accounts[0].windows.every(w => w.stale));
});

test('credential replacement cannot reuse the prior credential provider cache', async () => {
  const h = harness(); await h.client.getQuotas();
  h.replace(); h.payload(rate(40));
  assert.equal((await h.client.getQuotas()).accounts[0].windows[0].remaining_percent, 60);
  assert.equal(h.calls.filter(c => c.path.endsWith('api-call')).length, 2);
});

test('weekly-only provider inventory removes historical 5h windows; empty inventory removes both', async () => {
  const h = harness();
  h.payload({ rate_limit: { primary_window: rate().rate_limit.secondary_window,
    secondary_window: { used_percent: 0, limit_window_seconds: 0 } } });
  const data = await h.client.getQuotas();
  assert.deepEqual(data.accounts[0].windows.map(w => w.id), ['weekly']);
  h.advance(5000); h.payload({ rate_limit: {} });
  assert.deepEqual((await h.client.getQuotas()).accounts[0].windows, []);
});

test('active quota parser accepts camelCase and relative reset, rejecting invalid responses', () => {
  const [w] = codexUsageWindows({ rateLimit: { primaryWindow: { usedPercent: 5, limitWindowSeconds: 604800, resetAfterSeconds: 1000 } } }, NOW);
  assert.equal(w.window_kind, 'weekly');
  assert.equal(w.remaining_percent, 95);
  assert.equal(w.cycle_end_ms, NOW + 1000000);
  assert.throws(() => codexUsageWindows({}, NOW));
});
