import test from 'node:test';
import assert from 'node:assert/strict';
import { createCpampClient, mergeWindows, withHeaderQuota, windowDollars } from '../cpamp-client.mjs';
const NOW = Date.parse('2026-12-10T06:00:00Z');
const END = NOW + 3600000;
const file = { name: 'fixture.json', auth_index: 'index-a', provider: 'codex', status: 'active',
  quota: { observed_at: NOW + 500, signals: { 'X-Codex-Primary-Used-Percent': 80,
    'X-Codex-Primary-Reset-At': END, 'X-Codex-Primary-Window-Minutes': 300 } } };
const header = (extra = {}) => ({ auth_file_snapshot: file.name, auth_index: file.auth_index,
  timestamp_ms: NOW, model: 'gpt-5-codex', response_metadata: { quota: {
    primary: { used_percent: 20, reset_at_ms: END, window_minutes: 300 } } }, ...extra });
const snapshot = (extra = {}) => ({ provider_window_id: 'five-hour', window_kind: 'five_hour',
  window_mode: 'fixed', model_scope_kind: 'family', model_scope_key: 'codex_main',
  observed_at_ms: NOW, used_percent: 20, remaining_percent: 80, cycle_end_ms: END,
  cycle_start_ms: END - 18000000, duration_seconds: 18000, stale: false, ...extra });

test('monitoring quota observation wins over later auth-files refresh timestamps', () => {
  const effective = withHeaderQuota(file, [header()], NOW);
  const [w] = mergeWindows(effective);
  assert.equal(w.used_percent, 20);
  assert.equal(w.quota_observed_at_ms, NOW);
  assert.equal(mergeWindows(file)[0].used_percent, 80);
});

test('header matching rejects replaced credentials and other accounts', () => {
  for (const h of [header({ auth_index: 'old-index' }), header({ auth_file_snapshot: 'other.json' })]) {
    assert.equal(withHeaderQuota(file, [h], NOW), file);
  }
  const noIndex = { ...file, auth_index: '' };
  assert.equal(mergeWindows(withHeaderQuota(noIndex, [header()], NOW))[0].used_percent, 20);
});

test('model-specific and unknown header scopes cannot become account-wide quota', () => {
  for (const model of ['', 'gpt-5.3-codex-spark']) {
    assert.deepEqual(mergeWindows(withHeaderQuota(file, [header({ model })], NOW)), []);
  }
});

test('fresh snapshot quota is compared with the quota timestamp, not the metadata timestamp', () => {
  const [w] = mergeWindows(withHeaderQuota(file, [header()], NOW), [snapshot({
    observed_at_ms: NOW + 1000, used_percent: 90, remaining_percent: 10,
    field_sources: { quota: { observed_at_ms: NOW - 1000 } },
  })]);
  assert.equal(w.used_percent, 20);
  assert.equal(w.remaining_percent, 80);
  assert.equal(w.quota_observed_at_ms, NOW);
  const usage = { matched: true, total_requests: 10, total_tokens: 100, total_cost: 2, last_seen_ms: NOW + 1 };
  assert.equal(windowDollars(w, usage, null, NOW).estimated_total, null);
});

test('a confirmed new cycle without quota clears old percentages instead of carrying them forward', () => {
  const [w] = mergeWindows(withHeaderQuota(file, [header()], NOW), [snapshot({
    observed_at_ms: NOW + 1, used_percent: null, remaining_percent: null,
    cycle_end_ms: END + 18000000, cycle_start_ms: END,
  })]);
  assert.equal(w.remaining_percent, null);
  assert.equal(w.used_percent, null);
});

test('remaining-only evidence displays a percent without inventing a forecast input', () => {
  const [w] = mergeWindows({ provider: 'codex' }, [snapshot({ used_percent: null, remaining_percent: 75 })]);
  assert.equal(w.remaining_percent, 75);
  assert.equal(w.used_percent, null);
});

test('CPAMP lifecycle survives 49-second header drift and controls queried dollar usage', async () => {
  let used = 20;
  const actualStart = END - 18000000 - 2000;
  const queries = [];
  const client = createCpampClient({ queryLiveQuota: false, now: () => NOW + 1000, ttlMs: 0, readKey: async () => 'fixture-key',
    fetchImpl: async (url, options) => {
      let value;
      if (url.pathname.endsWith('auth-files')) value = { files: [file] };
      else if (url.pathname.endsWith('header-snapshots')) value = { items: [header({ response_metadata: { quota: {
        primary: { used_percent: used, reset_at_ms: END + 49000, window_minutes: 300 },
      } } })] };
      else if (url.pathname.endsWith('/query')) value = { items: [{ row_key: file.name, windows: [snapshot({
        used_percent: used, remaining_percent: 100 - used, availability: 'active',
        current_cycle: { state: 'active', actual_start_ms: actualStart, scheduled_end_ms: END,
          duration_seconds: 18000, forecast_eligible: true },
      })] }] };
      else if (url.pathname.endsWith('account-window-usage')) {
        const { windows } = JSON.parse(options.body);
        queries.push(...windows);
        value = { items: windows.map(w => ({ request_key: w.request_key, matched: true, scope_match_status: 'complete',
          total_requests: 10, total_tokens: 100, total_cost: 2, last_seen_ms: NOW })) };
      } else value = { items: [] };
      return { ok: true, json: async () => value };
    } });
  const first = await client.getQuotas();
  assert.equal(first.upstream_ok, true);
  assert.equal(queries[0].from_ms, actualStart);
  assert.equal(first.accounts[0].windows[0].remaining_percent, 80);
  assert.deepEqual(first.accounts[0].windows[0].dollars,
    { used: 2, estimated_total: 10, estimated_remaining: 8, forecast_basis: 'quota' });
  used = 25;
  const second = await client.getQuotas();
  assert.equal(second.accounts[0].windows[0].remaining_percent, 75);
  assert.deepEqual(second.accounts[0].windows[0].dollars,
    { used: 2, estimated_total: 8, estimated_remaining: 6, forecast_basis: 'quota' });
});
