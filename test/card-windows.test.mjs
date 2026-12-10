import test from 'node:test';
import assert from 'node:assert/strict';
import { createCpampClient, mergeWindows, selectCardWindows } from '../cpamp-client.mjs';
import { effectiveRemaining } from '../public/quota.mjs';

const NOW = Date.parse('2026-12-10T01:00:00Z');
const snapshot = (id, kind, duration, overrides = {}) => ({ provider_window_id: id, window_kind: kind,
  model_scope_kind: 'family', model_scope_key: 'codex_main', window_mode: 'fixed', duration_seconds: duration,
  cycle_start_ms: NOW - 2 * duration * 1000, cycle_end_ms: NOW - duration * 1000,
  observed_at_ms: NOW - 3 * duration * 1000, used_percent: 15, remaining_percent: 85, stale: true, ...overrides });

test('Codex cards omit daily snapshot inventory and keep exactly CPAMP standard 5h/week slots', () => {
  const windows = mergeWindows({ provider: 'codex' }, [snapshot('weekly', 'weekly', 604800),
    snapshot('window-1d-0', 'daily', 86400), snapshot('five-hour', 'five_hour', 18000)]);
  const cards = selectCardWindows('codex', windows);
  assert.deepEqual(cards.map(w => w.canonical_id), ['five-hour', 'weekly']);
  assert.deepEqual(cards.map(w => w.remaining_percent), [85, 85]);
  assert.equal(windows.length, 3, 'Filtering belongs to cards, not stored snapshot inventory');
});

test('Codex cards order standard windows by duration and match CPAMP two-slot card limit', () => {
  const f = { provider: 'codex' };
  const month = snapshot('monthly', 'monthly', 2592000);
  const week = snapshot('weekly', 'weekly', 604800);
  const five = snapshot('five-hour', 'five_hour', 18000);
  assert.deepEqual(selectCardWindows('codex', mergeWindows(f, [month, week, five])).map(w => w.canonical_id), ['five-hour', 'weekly']);
  assert.deepEqual(selectCardWindows('codex', mergeWindows(f, [month, five])).map(w => w.canonical_id), ['five-hour', 'monthly']);
  assert.deepEqual(selectCardWindows('codex', mergeWindows(f, [month])).map(w => w.window_kind), ['monthly']);
  assert.deepEqual(selectCardWindows('codex', mergeWindows(f, [snapshot('day', 'daily', 86400)])), []);
});

test('model, feature and incomplete windows cannot overwrite or appear as main Codex quota', () => {
  const windows = mergeWindows({ provider: 'codex' }, [snapshot('five-hour', 'five_hour', 18000),
    snapshot('five-hour', 'five_hour', 18000, { model_scope_kind: 'models', model_scope_key: '', model_ids: ['spark'], observed_at_ms: NOW, remaining_percent: 1 }),
    snapshot('weekly', 'weekly', 604800, { model_scope_kind: 'feature', model_scope_key: 'code_review' }),
    snapshot('monthly', 'monthly', 2592000, { model_scope_kind: 'models', model_scope_key: '', model_ids: [] })]);
  assert.equal(windows.length, 4);
  const cards = selectCardWindows('codex', windows);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].canonical_id, 'five-hour');
  assert.equal(cards[0].remaining_percent, 85);
});

test('Codex snapshot primary/secondary aliases respect an explicitly reported weekly or monthly kind', () => {
  const cards = selectCardWindows('codex', mergeWindows({ provider: 'codex' }, [
    snapshot('primary', 'weekly', 604800), snapshot('secondary', 'monthly', 2592000),
  ]));
  assert.deepEqual(cards.map(w => w.canonical_id), ['weekly', 'monthly']);
});

test('28–31 day header windows are monthly, while 1-day Codex windows remain absent from cards', () => {
  for (const days of [28, 29, 30, 31]) {
    const f = { provider: 'codex', quota: { observed_at: NOW, signals: {
      'X-Codex-Primary-Used-Percent': '12', 'X-Codex-Primary-Window-Minutes': String(days * 1440),
      'X-Codex-Primary-Reset-At': (NOW + 86400000) / 1000,
    } } };
    assert.equal(selectCardWindows('codex', mergeWindows(f))[0].window_kind, 'monthly');
  }
});

test('Codex-only filtering preserves other providers daily quota windows', () => {
  const w = snapshot('daily', 'daily', 86400);
  assert.equal(selectCardWindows('claude', [w])[0], w);
  assert.equal(selectCardWindows('codex', [w]).length, 0);
});

test('browser percentage keeps CPAMP last observation after expiry and preserves missing data', () => {
  const w = { remaining_percent: 70, used_percent: 30, cycle_end_ms: NOW - 1,
    observed_at_ms: NOW - 2, window_mode: 'fixed', reset_elapsed: true };
  assert.equal(effectiveRemaining(w, NOW), 70);
  assert.equal(effectiveRemaining({ ...w, remaining_percent: null }, NOW), null);
});

test('the public API and usage queries share the same filtered Codex card windows', async () => {
  const f = { name: 'private.json', provider: 'codex', status: 'active', disabled: true };
  const windows = [snapshot('five-hour', 'five_hour', 18000), snapshot('window-1d-0', 'daily', 86400),
    snapshot('weekly', 'weekly', 604800, { used_percent: 30, remaining_percent: 70 })];
  const calls = [];
  const client = createCpampClient({ now: () => NOW, readKey: async () => 'test-key', fetchImpl: async (url, options) => {
    calls.push(url.pathname);
    const data = url.pathname.endsWith('auth-files') ? { files: [f] } : url.pathname.endsWith('query')
      ? { items: [{ row_key: f.name, windows }] } : { items: [] };
    return { ok: true, json: async () => data };
  } });
  const data = await client.getQuotas();
  assert.equal(data.upstream_ok, true);
  assert.deepEqual(data.accounts[0].windows.map(w => w.label), ['5h', '周限额']);
  assert.deepEqual(data.accounts[0].windows.map(w => w.remaining_percent), [85, 70]);
  assert.ok(data.accounts[0].windows.every(w => w.stale && w.reset_elapsed && w.dollars.used === null));
  assert.equal(calls.some(path => path.endsWith('account-window-usage')), false);
});
