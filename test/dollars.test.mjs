import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeWindows, windowDollars } from '../cpamp-client.mjs';
import { quotaDollars, sumQuotaDollars } from '../public/quota.mjs';

const NOW = Date.parse('2026-12-10T01:00:00Z');
const win = (extra = {}) => ({ id: 'weekly', used_percent: 4, remaining_percent: 96,
  window_mode: 'fixed', cycle_start_ms: NOW - 86400000, cycle_end_ms: NOW + 6 * 86400000,
  observed_at_ms: NOW, quota_observed_at_ms: NOW, stale: false, ...extra });
const usage = (extra = {}) => ({ matched: true, scope_match_status: 'complete', total_requests: 344,
  total_tokens: 30392000, total_cost: 20.1908, last_seen_ms: NOW - 1, ...extra });
const dollars = (w = win(), u = usage(), previous) => windowDollars(w, u, previous, NOW);

test('CPAMP rounds the predicted period cost to cents; remaining subtracts current actual cost', () => {
  const d = dollars();
  assert.deepEqual(d, { used: 20.1908, estimated_total: 504.77, estimated_remaining: 484.58, forecast_basis: 'quota' });
  const exhausted = dollars(win({ used_percent: 100 }), usage({ total_cost: 20.194 }));
  assert.equal(exhausted.estimated_total, 20.194);
  assert.equal(exhausted.estimated_remaining, 0);
});

test('zero or missing percentages preserve actual cost without inventing a total', () => {
  for (const pct of [0, null, undefined, NaN]) {
    const d = dollars(win({ used_percent: pct }));
    assert.equal(d.used, 20.1908);
    assert.equal(d.estimated_total, null);
    assert.equal(d.estimated_remaining, null);
  }
  assert.equal(dollars(win(), usage({ total_cost: 0 })).estimated_total, 0);
  assert.equal(dollars(win(), usage({ total_requests: 0, total_tokens: 0, total_cost: 0 })).estimated_total, null);
});

test('newer usage cannot be divided by an older percentage or fall back to a previous cycle', () => {
  const previous = usage({ total_requests: 1000, total_tokens: 1e9, total_cost: 100 });
  const newer = dollars(win(), usage({ last_seen_ms: NOW + 1 }), previous);
  assert.equal(newer.used, 20.1908);
  assert.equal(newer.estimated_total, null);
  assert.equal(dollars(win(), usage({ last_seen_ms: null })).estimated_total, null);
  assert.equal(dollars(win({ quota_observed_at_ms: NOW - 2 }), usage()).estimated_total, null);
});

test('only complete, finite, matched usage supplies dollar amounts', () => {
  for (const raw of [undefined, usage({ matched: false }), usage({ scope_match_status: 'partial' }),
    usage({ total_cost: null }), usage({ total_cost: NaN }), usage({ total_cost: Infinity }),
    usage({ total_cost: -1 }), usage({ total_tokens: null })]) {
    assert.deepEqual(windowDollars(win(), raw, undefined, NOW), { used: null, estimated_total: null, estimated_remaining: null, forecast_basis: null });
  }
});

test('expired windows hide the previous cycle dollars; stale, rolling or incomplete scopes cannot forecast', () => {
  assert.equal(dollars(win({ cycle_end_ms: NOW - 1, observed_at_ms: NOW - 2 })).used, null);
  for (const extra of [{ stale: true }, { window_mode: 'rolling' }, { window_mode: 'non_window' },
    { model_scope_kind: 'models', model_ids: [] }, { availability: 'inactive' },
    { current_cycle: { forecast_eligible: false } }]) {
    assert.equal(dollars(win(extra)).estimated_total, null);
  }
  assert.equal(dollars(win({ used_percent: Number.MIN_VALUE })).estimated_total, null);
});

test('eligible previous-cycle actuals provide CPAMP fallback, subject to current usage lower bounds', () => {
  const w = win({ used_percent: 0, current_cycle: { forecast_eligible: true }, previous_cycle: { forecast_eligible: true } });
  const previous = usage({ total_requests: 1000, total_tokens: 1e9, total_cost: 100 });
  assert.deepEqual(dollars(w, usage(), previous), {
    used: 20.1908, estimated_total: 100, estimated_remaining: 79.81, forecast_basis: 'previous',
  });
  assert.equal(dollars({ ...w, previous_cycle: { forecast_eligible: false } }, usage(), previous).estimated_total, null);
  assert.equal(dollars(w, usage(), { ...previous, total_cost: 1 }).estimated_total, null);
  assert.equal(dollars(w, usage(), { ...previous, total_tokens: 1 }).estimated_total, null);
});

test('weekly Primary signals merge into the weekly snapshot and a zero-length Secondary adds no window', () => {
  const snapshot = { ...win(), provider_window_id: 'weekly', window_kind: 'weekly', duration_seconds: 604800,
    model_scope_kind: 'family', model_scope_key: 'codex_main', current_cycle: { actual_start_ms: NOW - 80000000, scheduled_end_ms: NOW + 6 * 86400000, duration_seconds: 604800, forecast_eligible: true } };
  const file = { provider: 'codex', quota: { observed_at: NOW + 1, signals: {
    'X-Codex-Primary-Used-Percent': '5', 'X-Codex-Primary-Window-Minutes': '10080',
    'X-Codex-Primary-Reset-At': snapshot.cycle_end_ms / 1000,
    'X-Codex-Secondary-Used-Percent': '0', 'X-Codex-Secondary-Window-Minutes': '0',
  } } };
  const windows = mergeWindows(file, [snapshot]);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].canonical_id, 'weekly');
  assert.equal(windows[0].used_percent, 5);
  assert.equal(windows[0].cycle_start_ms, snapshot.current_cycle.actual_start_ms);
  assert.equal(windows[0].current_cycle.forecast_eligible, true);
  file.quota.signals['X-Codex-Primary-Window-Minutes'] = '60';
  assert.equal(mergeWindows(file)[0].canonical_id.startsWith('five-hour'), false);
});

test('5h and weekly dollar totals stay separate and expose partial coverage and real zeros', () => {
  const accounts = [
    { windows: [win({ dollars: { used: 20, estimated_remaining: 480, estimated_total: 500 } }),
      win({ id: 'five-hour', dollars: { used: 5, estimated_remaining: 45, estimated_total: 50 } })] },
    { windows: [win({ dollars: { used: 0, estimated_remaining: null, estimated_total: null } })] },
    { windows: [win({ dollars: null })] },
  ];
  assert.deepEqual(sumQuotaDollars(accounts, 'weekly', NOW), {
    used: 20, estimated_remaining: 480, estimated_total: 500, used_count: 2, estimated_count: 1, window_count: 3,
  });
  assert.equal(sumQuotaDollars(accounts, 'five-hour', NOW).used, 5);
  assert.equal(sumQuotaDollars([], 'weekly', NOW).used, null);
  assert.equal(sumQuotaDollars(accounts.slice(1, 2), 'weekly', NOW).used, 0);
});

test('the browser discards dollar values when a cached cycle resets, without treating unknown as zero', () => {
  const w = win({ cycle_end_ms: NOW + 1000, dollars: { used: 20, estimated_remaining: 480, estimated_total: 500 } });
  assert.equal(quotaDollars(w, NOW).used, 20);
  assert.equal(quotaDollars(w, NOW + 1001).used, null);
  assert.equal(quotaDollars(win({ dollars: { used: NaN } }), NOW).used, null);
});
