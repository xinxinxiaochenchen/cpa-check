import { readFile } from 'node:fs/promises';
import { createHmac, randomBytes } from 'node:crypto';

// This is the complete upstream surface. Paths and methods never come from HTTP input.
const ENDPOINTS = Object.freeze({
  files: ['GET', '/v0/management/auth-files'],
  headers: ['GET', '/v0/management/monitoring/header-snapshots'],
  codexUsage: ['POST', '/v0/management/api-call'],
  snapshots: ['POST', '/v0/management/quota-snapshots/query'],
  history: ['POST', '/v0/management/monitoring/account-history'],
  usage: ['POST', '/v0/management/monitoring/account-window-usage'],
});
const PROVIDERS = new Set(['codex', 'claude', 'antigravity', 'kimi', 'xai', 'gemini', 'openai', 'qwen', 'iflow']);
const PLANS = new Map(['free', 'plus', 'pro', 'team', 'business', 'enterprise', 'education', 'ultra', 'max'].map(x => [x, x[0].toUpperCase() + x.slice(1)]));
export const number = value => value === null || value === undefined || value === '' || typeof value === 'boolean' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const clamp = value => Math.max(0, Math.min(100, value));
const nonnegative = value => { const n = number(value); return n === null ? null : Math.max(0, n); };
const asArray = value => Array.isArray(value) ? value : [];
export function timestamp(value) {
  if (!value) return null;
  const n = number(value);
  const ms = n !== null ? (n < 1e11 ? n * 1000 : n) : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? ms : null;
}
export function maskEmail(value) {
  const s = String(value || '');
  const match = s.match(/^([^@\s]+)@([a-z0-9.-]+\.[a-z]{2,})$/i);
  return match ? `${match[1].slice(0, Math.min(3, Math.max(1, match[1].length - 1)))}***@${match[2]}` : '未提供邮箱';
}
export function maskFilename(value) {
  const s = String(value || '').split(/[\\/]/).at(-1);
  const match = s.match(/^([^@\s]+)@([a-z0-9.-]+\.[a-z]{2,}?)(-(?:free|plus|pro|team|business|enterprise))?\.json$/i);
  if (match) return `${match[1].slice(0, Math.min(3, Math.max(1, match[1].length - 1)))}***@${match[2]}${match[3] || ''}.json`;
  // Never echo arbitrary filenames: they can contain tokens, paths, or account IDs.
  return '凭证***' + (/\.json$/i.test(s) ? '.json' : '');
}
export function normalizeSuccessRate(value, success, total) {
  const ratio = number(value) ?? (number(total) > 0 ? (number(success) ?? 0) / number(total) : null);
  return ratio === null ? null : clamp(ratio * 100);
}
function metrics(raw) {
  if (!raw || raw.matched === false) return null;
  return {
    total_requests: nonnegative(raw.total_requests), success_calls: nonnegative(raw.success_calls),
    failure_calls: nonnegative(raw.failure_calls), total_tokens: nonnegative(raw.total_tokens),
    total_cost: nonnegative(raw.total_cost),
    success_rate_percent: normalizeSuccessRate(raw.success_rate, raw.success_calls, raw.total_requests),
  };
}
function canonicalWindow(raw, codex) {
  const id = String(raw.provider_window_id || '').toLowerCase().replaceAll('_', '-');
  const scope = windowScope(raw);
  const main = scope.kind === 'all' || scope.kind === 'family' && scope.key?.toLowerCase() === 'codex_main';
  if (codex && main && ['five-hour', 'weekly', 'monthly', 'primary', 'secondary'].includes(id)) {
    return ({ five_hour: 'five-hour', weekly: 'weekly', monthly: 'monthly' })[raw.window_kind] || id;
  }
  return `${id}:${scope.kind}:${scope.key || ''}:${(scope.models || []).slice().sort().join(',')}`;
}
function normalizeWindow(raw, source) {
  const used = number(raw.used_percent);
  const remaining = number(raw.remaining_percent);
  const currentCycle = raw.current_cycle && typeof raw.current_cycle === 'object' ? raw.current_cycle : null;
  return {
    ...raw, used_percent: used === null ? null : clamp(used),
    window_kind: String(raw.window_kind || ({ 'five-hour': 'five_hour', primary: 'five_hour', secondary: 'weekly', weekly: 'weekly', monthly: 'monthly' })[raw.provider_window_id] || 'unknown').toLowerCase().replaceAll('-', '_'),
    remaining_percent: remaining === null ? (used === null ? null : clamp(100 - used)) : clamp(remaining),
    observed_at_ms: timestamp(raw.observed_at_ms),
    quota_observed_at_ms: timestamp(raw.field_sources?.quota?.observed_at_ms) ?? timestamp(raw.observed_at_ms),
    cycle_start_ms: timestamp(currentCycle?.actual_start_ms ?? raw.cycle_start_ms),
    cycle_end_ms: timestamp(currentCycle?.scheduled_end_ms ?? raw.cycle_end_ms),
    duration_seconds: nonnegative(currentCycle?.duration_seconds ?? raw.duration_seconds),
    window_mode: typeof raw.window_mode === 'string' ? raw.window_mode.toLowerCase() : (source === 'live' ? 'fixed' : 'unknown'),
    source,
  };
}
export function isWindowResetElapsed(w, nowMs) {
  if (!w || !w.cycle_end_ms || w.cycle_end_ms > nowMs) return false;
  if (w.window_mode === 'non_window' || w.window_mode === 'rolling') return false;
  return w.observed_at_ms === null || w.observed_at_ms < w.cycle_end_ms;
}
function codexSignalSources(file) {
  const sources = [];
  if (file.quota && typeof file.quota === 'object') sources.push(file.quota);
  if (file.model_quotas && typeof file.model_quotas === 'object') {
    for (const [model, entry] of Object.entries(file.model_quotas)) {
      if (model.toLowerCase().includes('spark')) continue;
      if (entry && typeof entry === 'object') sources.push(entry);
    }
  }
  return sources;
}
// CPAMP Accounts uses monitoring header snapshots, whose timestamp is the quota
// observation time. auth-files.observed_at is a later credential update time.
export function withHeaderQuota(file, headers = [], nowMs = Date.now()) {
  if (String(file.provider || file.type).toLowerCase() !== 'codex') return file;
  const index = String(file.auth_index ?? '').trim().toLowerCase();
  const name = String(file.name ?? '').trim().toLowerCase();
  const matching = headers.filter(h => name && String(h.auth_file_snapshot ?? '').trim().toLowerCase() === name &&
    (!index || String(h.auth_index ?? '').trim().toLowerCase() === index));
  matching.sort((a, b) => (timestamp(b.timestamp_ms) ?? 0) - (timestamp(a.timestamp_ms) ?? 0));
  const h = matching[0];
  if (!h) return file;
  const q = h.response_metadata?.quota;
  const model = String(h.resolved_model || h.analytics_model || h.requested_model || h.model || '').trim().toLowerCase();
  // Never promote model-specific or unidentified request quota to account quota.
  if (!q || !model || model.includes('spark')) return { ...file, quota: null, model_quotas: null };
  const signals = {};
  const ends = [];
  for (const [key, prefix] of [['primary', 'Primary'], ['secondary', 'Secondary']]) {
    const w = q[key];
    if (!w) continue;
    const minutes = number(w.window_minutes);
    const end = timestamp(w.reset_at_ms) ?? (number(w.reset_after_seconds) > 0 && timestamp(h.timestamp_ms)
      ? timestamp(h.timestamp_ms) + number(w.reset_after_seconds) * 1000 : null);
    if (minutes === 0 && !end) continue;
    if (number(w.used_percent) === null && !end && !(minutes > 0)) continue;
    ends.push(end);
    signals[`X-Codex-${prefix}-Used-Percent`] = w.used_percent;
    signals[`X-Codex-${prefix}-Reset-At`] = end;
    if (minutes > 0) signals[`X-Codex-${prefix}-Window-Minutes`] = minutes;
  }
  // Expired observations remain available via CPAMP's persisted snapshot query.
  if (ends.length && ends.every(end => end && end <= nowMs)) return { ...file, quota: null, model_quotas: null };
  signals['X-Codex-Plan-Type'] = q.plan_type;
  return { ...file, quota: { observed_at: h.timestamp_ms, signals }, model_quotas: null };
}
// Same read-only provider request as CPAMP's account quota refresh. The proxy
// target/method are constants; no browser input or credential token is forwarded.
export function codexUsageWindows(payload, observedAt) {
  const rate = payload?.rate_limit ?? payload?.rateLimit;
  if (!rate || typeof rate !== 'object') throw new Error('Invalid Codex quota response');
  const windows = [];
  for (const [key, alias, fallback] of [['primary_window', 'primaryWindow', 18000], ['secondary_window', 'secondaryWindow', 604800]]) {
    const raw = rate[key] ?? rate[alias];
    if (!raw) continue;
    const duration = number(raw.limit_window_seconds ?? raw.limitWindowSeconds);
    if (duration !== null && duration <= 0) continue;
    const seconds = duration ?? fallback;
    const used = number(raw.used_percent ?? raw.usedPercent);
    const resetAfter = number(raw.reset_after_seconds ?? raw.resetAfterSeconds);
    const end = timestamp(raw.reset_at ?? raw.resetAt) ??
      (resetAfter !== null && resetAfter > 0 ? observedAt + resetAfter * 1000 : null);
    if (used === null && !end) continue;
    const id = seconds === 18000 ? 'five-hour' : seconds === 604800 ? 'weekly' :
      seconds >= 2419200 && seconds <= 2678400 ? 'monthly' : `window-${seconds}s`;
    windows.push({ provider_window_id: id, window_kind: id === 'five-hour' ? 'five_hour' : id,
      window_mode: 'fixed', model_scope_kind: 'family', model_scope_key: 'codex_main',
      observed_at_ms: observedAt, used_percent: used, remaining_percent: used === null ? null : clamp(100 - used),
      cycle_end_ms: end, cycle_start_ms: end ? end - seconds * 1000 : null,
      duration_seconds: seconds, stale: false, plan_type: payload.plan_type ?? payload.planType });
  }
  return windows;
}
export function mergeWindows(file, snapshots = [], activeWindows = null) {
  const codex = String(file.provider || file.type).toLowerCase() === 'codex';
  const merged = new Map();
  const put = (raw, source) => {
    const w = normalizeWindow(raw, source);
    const key = canonicalWindow(w, codex);
    const old = merged.get(key);
    if (!old) { merged.set(key, w); return; }
    // Quota and lifecycle metadata have separate observation clocks in CPAMP.
    // A metadata refresh must not make an older percentage look current.
    const newer = (w.observed_at_ms ?? 0) >= (old.observed_at_ms ?? 0);
    const differentCycle = Boolean(w.cycle_end_ms && old.cycle_end_ms &&
      Math.abs(w.cycle_end_ms - old.cycle_end_ms) > (codex ? 60000 : 0));
    if (differentCycle) {
      if (newer) merged.set(key, w);
      return;
    }
    const meta = newer ? w : old;
    const hasQuota = x => x.used_percent !== null || x.remaining_percent !== null;
    const quota = hasQuota(w) && (!hasQuota(old) ||
      (w.quota_observed_at_ms ?? 0) >= (old.quota_observed_at_ms ?? 0)) ? w : old;
    // Header reset timestamps jitter. Keep CPAMP's actual cycle start/end instead
    // of reconstructing the billing range from a rounded response header.
    const lifecycle = w.current_cycle ? w : old.current_cycle ? old : null;
    merged.set(key, { ...meta,
      ...(lifecycle ? { current_cycle: lifecycle.current_cycle, previous_cycle: lifecycle.previous_cycle,
        availability: lifecycle.availability, cycle_start_ms: lifecycle.cycle_start_ms,
        cycle_end_ms: lifecycle.cycle_end_ms, duration_seconds: lifecycle.duration_seconds } : {}),
      used_percent: quota.used_percent, remaining_percent: quota.remaining_percent,
      quota_observed_at_ms: quota.quota_observed_at_ms,
    });
  };
  if (codex) {
    for (const q of codexSignalSources(file)) {
      const signals = q.signals || {};
      for (const [prefix, defaultId, defaultKind, minutes] of [['Primary', 'five-hour', 'five_hour', 300], ['Secondary', 'weekly', 'weekly', 10080]]) {
        const used = number(signals[`X-Codex-${prefix}-Used-Percent`]);
        const end = timestamp(signals[`X-Codex-${prefix}-Reset-At`]);
        const duration = number(signals[`X-Codex-${prefix}-Window-Minutes`]);
        if (used === null && !end && !(duration > 0)) continue;
        if (used === 0 && !end && !(duration > 0)) continue;
        // Primary/Secondary describe header positions; a weekly-only plan puts its week in Primary.
        if (duration !== null && duration <= 0) continue;
        const seconds = (duration > 0 ? duration : minutes) * 60;
        const monthly = seconds >= 2419200 && seconds <= 2678400;
        const id = seconds === 604800 ? 'weekly' : seconds === 18000 ? 'five-hour' : monthly ? 'monthly' : duration === null ? defaultId : `window-${duration}m`;
        const kind = seconds === 604800 ? 'weekly' : seconds === 18000 ? 'five_hour' : monthly ? 'monthly' : duration === null ? defaultKind : 'unknown';
        put({ provider_window_id: id, window_kind: kind, window_mode: 'fixed', model_scope_kind: 'family', model_scope_key: 'codex_main', used_percent: used, observed_at_ms: timestamp(q.observed_at), cycle_end_ms: end, cycle_start_ms: end ? end - seconds * 1000 : null, duration_seconds: seconds, plan_type: signals['X-Codex-Plan-Type'], stale: false }, 'live');
      }
    }
  }
  for (const w of asArray(snapshots)) put(w, 'snapshot');
  if (activeWindows !== null) {
    const inventory = new Set(activeWindows.map(w => canonicalWindow(w, codex)));
    // A successful current inventory may remove a former 5h/week window.
    for (const [key, w] of merged) {
      const scope = windowScope(w);
      if ((scope.kind === 'all' || scope.kind === 'family' && scope.key === 'codex_main') && !inventory.has(key)) merged.delete(key);
    }
    for (const w of activeWindows) put(w, 'api');
  }
  return [...merged.entries()].map(([key, w]) => ({ ...w, canonical_id: key }));
}
export function selectCardWindows(provider, windows) {
  if (String(provider).toLowerCase() !== 'codex') return windows;
  // CPAMP accounts-card kje / Sje / Bk: only standard 5h, weekly and monthly windows,
  // ordered by duration, with two slots. Snapshot inventory also contains daily/model windows.
  const defaults = { five_hour: 18000, weekly: 604800, monthly: 2592000 };
  return windows.filter(w => {
    const scope = windowScope(w);
    return Object.hasOwn(defaults, w.window_kind) && scope.complete &&
      (scope.kind === 'all' || scope.kind === 'family' && scope.key?.toLowerCase() === 'codex_main');
  }).map((w, index) => ({ w, index, duration: w.duration_seconds > 0 ? w.duration_seconds : defaults[w.window_kind] }))
    .sort((a, b) => a.duration - b.duration || a.index - b.index)
    .slice(0, 2).map(({ w }) => w);
}
function windowScope(w) {
  const kind = String(w.model_scope_kind || 'all').toLowerCase();
  const key = typeof w.model_scope_key === 'string' ? w.model_scope_key : undefined;
  const models = asArray(w.model_ids).filter(x => typeof x === 'string' && x.trim());
  return { kind, key, ...(models.length ? { models } : {}), complete: kind === 'all' || kind === 'family' && Boolean(key || models.length) || ['models', 'product', 'feature'].includes(kind) && models.length > 0 };
}
function trustedUsage(raw) {
  if (raw?.matched !== true || (raw.scope_match_status ?? 'complete') !== 'complete') return null;
  const values = [raw.total_requests, raw.total_tokens, raw.total_cost];
  return values.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    ? { requests: values[0], tokens: values[1], cost: values[2] } : null;
}
const roundMoney = n => Number.isFinite(n * 100) ? Math.round(n * 100) / 100 : n;
export function windowDollars(w, currentRaw, previousRaw, nowMs) {
  const empty = { used: null, estimated_total: null, estimated_remaining: null, forecast_basis: null };
  if (isWindowResetElapsed(w, nowMs)) return empty;
  const current = trustedUsage(currentRaw);
  if (!current) return empty;
  const result = { ...empty, used: current.cost };
  const lifecycle = w.availability !== undefined || w.current_cycle !== undefined || w.previous_cycle !== undefined;
  const eligible = !lifecycle || w.current_cycle?.forecast_eligible === true;
  if (!['fixed', 'calendar'].includes(w.window_mode) || !windowScope(w).complete || !eligible || w.stale ||
      (w.availability !== undefined && w.availability !== 'active') || !w.cycle_start_ms || !w.cycle_end_ms) return result;

  // Match CPAMP: don't divide a newer cost by an older quota percentage.
  const observed = w.quota_observed_at_ms ?? w.observed_at_ms;
  const lastSeen = timestamp(currentRaw.last_seen_ms);
  const aligned = observed && lastSeen && lastSeen <= observed;
  const ahead = observed && lastSeen && lastSeen > observed;
  const used = number(w.used_percent);
  let forecast = null, basis = null;
  if (aligned && used > 0 && used <= 100 && (current.requests || current.tokens || current.cost)) {
    const factor = 100 / used;
    forecast = { requests: Math.max(current.requests, Math.round(current.requests * factor)), tokens: Math.max(current.tokens, Math.round(current.tokens * factor)), cost: Math.max(current.cost, roundMoney(current.cost * factor)) };
    basis = 'quota';
  } else if (!ahead && (!lifecycle || w.previous_cycle?.forecast_eligible === true)) {
    forecast = trustedUsage(previousRaw);
    basis = 'previous';
  }
  if (!forecast || !Object.values(forecast).every(Number.isFinite) || forecast.requests < current.requests ||
      forecast.tokens < current.tokens || forecast.cost + 1e-9 < current.cost) return result;
  return { ...result, estimated_total: forecast.cost, estimated_remaining: roundMoney(Math.max(0, forecast.cost - current.cost)), forecast_basis: basis };
}
function accountBase(f) {
  return { auth_file_snapshot: f.name, auth_index: f.auth_index || '', account_snapshot: f.account || f.email || '', auth_label_snapshot: f.label || '', auth_provider_snapshot: f.provider || '', auth_account_id_snapshot: (typeof f.id_token === 'object' && f.id_token?.chatgpt_account_id) || '', source: f.name };
}
function recent(raw) {
  const events = asArray(raw).map(x => ({
    time_ms: timestamp(x.timestamp_ms || x.time),
    time_label: typeof x.time === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(x.time) ? x.time : null,
    success: typeof x.failed === 'boolean' ? (x.failed ? 0 : 1) : nonnegative(x.success) ?? 0,
    failed: typeof x.failed === 'boolean' ? (x.failed ? 1 : 0) : nonnegative(x.failed) ?? 0,
  }));
  if (events.length && events.every(x => x.time_ms)) events.sort((a, b) => a.time_ms - b.time_ms);
  return events.slice(-20);
}
function statusOf(f) {
  if (f.disabled) return 'disabled';
  if (f.unavailable) return 'unavailable';
  if (asArray(f.cooldowns).length) return 'cooldown';
  return ['active', 'ready', 'ok'].includes(f.status) ? 'available' : 'unavailable';
}
export function createCpampClient({ baseUrl = process.env.CPAMP_BASE_URL || 'http://127.0.0.1:18317', adminKey = process.env.CPAMP_ADMIN_KEY || '', keyFile = process.env.CPAMP_ADMIN_KEY_FILE || (adminKey ? null : '/var/lib/docker/volumes/cpa-manager-data/_data/admin.key'), ttlMs = Number(process.env.CACHE_TTL_MS ?? 1500), freshCooldownMs = 500, queryLiveQuota = true, liveQuotaTtlMs = 5000, fetchImpl = fetch, readKey = () => keyFile ? readFile(keyFile, 'utf8') : adminKey, now = Date.now, timeoutMs = Number(process.env.CPAMP_TIMEOUT_MS ?? 8000) } = {}) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new Error('Invalid CPAMP_BASE_URL');
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error('Invalid CACHE_TTL_MS');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('Invalid CPAMP_TIMEOUT_MS');
  if (!Number.isFinite(liveQuotaTtlMs) || liveQuotaTtlMs < 1000) throw new Error('Invalid live quota interval');
  const liveCache = new Map();
  const salt = randomBytes(32);
  const opaque = value => createHmac('sha256', salt).update(String(value)).digest('hex').slice(0, 20);
  let cache, lastLoadedAt = 0, expiresAt = 0, pending;
  async function request(operation, key, body) {
    if (!Object.hasOwn(ENDPOINTS, operation)) throw new Error('Upstream operation is not allowed');
    const [method, path] = ENDPOINTS[operation];
    const response = await fetchImpl(new URL(path, base), {
      method, headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error('Upstream read failed');
    return response.json();
  }
  async function currentCodexQuotas(files, key) {
    const results = new Map();
    if (!queryLiveQuota) return results;
    const candidates = files.filter(f => String(f.provider || f.type).toLowerCase() === 'codex' && f.auth_index);
    const identities = new Set(candidates.map(f => opaque(`${f.name}:${f.auth_index}:${f.id_token?.chatgpt_account_id || ''}`)));
    for (const id of liveCache.keys()) if (!identities.has(id)) liveCache.delete(id);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (cursor < candidates.length) {
        const f = candidates[cursor++];
        const id = opaque(`${f.name}:${f.auth_index}:${f.id_token?.chatgpt_account_id || ''}`);
        let cached = liveCache.get(id);
        if (!cached || now() >= cached.nextAt) {
          try {
            const accountId = typeof f.id_token?.chatgpt_account_id === 'string' ? f.id_token.chatgpt_account_id : '';
            const response = await request('codexUsage', key, {
              authIndex: String(f.auth_index), method: 'GET', url: 'https://chatgpt.com/backend-api/wham/usage',
              header: { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json',
                'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)',
                ...(accountId ? { 'Chatgpt-Account-Id': accountId } : {}) },
            });
            const status = number(response.status_code ?? response.statusCode);
            if (status === null || status < 200 || status >= 300) throw new Error('Codex quota unavailable');
            const payload = typeof response.body === 'string' ? JSON.parse(response.body) : response.body;
            const windows = codexUsageWindows(payload, now());
            cached = { windows, failed: false, nextAt: now() + liveQuotaTtlMs };
          } catch {
            cached = { windows: cached?.windows ?? null, failed: true, nextAt: now() + Math.max(30000, liveQuotaTtlMs) };
          }
          liveCache.set(id, cached);
        }
        results.set(f.name, cached);
      }
    }));
    return results;
  }
  async function load() {
    const fetched = now();
    const key = String(await readKey()).trim();
    if (!key) throw new Error('Upstream key unavailable');
    const filesResponse = await request('files', key);
    if (!Array.isArray(filesResponse.files)) throw new Error('Invalid auth-files response');
    const files = filesResponse.files;
    const warnings = [];
    const [snapshots, history, headers, active] = await Promise.allSettled([
      request('snapshots', key, { accounts: files.map(f => ({ row_key: f.name, provider: f.provider, account: accountBase(f) })), now_ms: fetched, include_inactive: false }),
      request('history', key, { accounts: files.map(f => ({ row_key: f.name, ...accountBase(f) })) }),
      request('headers', key),
      currentCodexQuotas(files, key),
    ]);
    function items(result, code) {
      if (result.status === 'fulfilled' && Array.isArray(result.value.items)) return result.value.items;
      warnings.push(code); return [];
    }
    const snapshotMap = new Map(items(snapshots, 'quota_snapshots_unavailable').map(x => [x.row_key, x.windows]));
    const historyMap = new Map(items(history, 'account_history_unavailable').map(x => [x.row_key, x]));
    const headerItems = items(headers, 'quota_headers_unavailable');
    const activeMap = active.status === 'fulfilled' ? active.value : new Map();
    if (active.status === 'rejected' || [...activeMap.values()].some(v => v.failed)) warnings.push('quota_live_unavailable');
    const records = files.map(raw => {
      const f = withHeaderQuota(raw, headerItems, fetched);
      const current = activeMap.get(f.name);
      const windows = selectCardWindows(f.provider || f.type, mergeWindows(f, snapshotMap.get(f.name), current?.windows ?? null));
      if (current?.failed) for (const w of windows) w.stale = true;
      return { f, windows };
    });
    const usageWindows = [];
    for (const { f, windows } of records) for (const w of windows) {
      const scope = windowScope(w);
      if (!scope.complete) continue;
      const addPeriod = (period, from, to) => {
        if (!from || !to || from >= to) return;
        const requestKey = `${f.name}:${w.canonical_id}:${period}`;
        w[period === 'current' ? 'request_key' : 'previous_request_key'] = requestKey;
        usageWindows.push({ request_key: requestKey, row_key: f.name, provider_window_id: w.provider_window_id, period, from_ms: from, to_ms: to, model_scope: scope, ...accountBase(f) });
      };
      const activeCycle = !w.current_cycle || (w.current_cycle.state === 'active' && w.current_cycle.actual_end_ms == null);
      if (!isWindowResetElapsed(w, fetched) && !w.stale && activeCycle && (w.availability === undefined || w.availability === 'active')) {
        addPeriod('current', w.cycle_start_ms, Math.min(fetched, w.cycle_end_ms ?? fetched));
      }
      if (['fixed', 'calendar'].includes(w.window_mode) && w.previous_cycle?.forecast_eligible === true) {
        addPeriod('previous', timestamp(w.previous_cycle.actual_start_ms), timestamp(w.previous_cycle.actual_end_ms));
      }
    }
    let usageMap = new Map();
    if (usageWindows.length) {
      try {
        const result = await request('usage', key, { windows: usageWindows });
        if (!Array.isArray(result.items)) throw new Error('Invalid usage response');
        usageMap = new Map(result.items.map(x => [x.request_key, x]));
      } catch { warnings.push('window_usage_unavailable'); }
    }
    const accounts = records.map(({ f, windows }) => {
      const token = typeof f.id_token === 'object' && f.id_token ? f.id_token : {};
      const provider = String(f.provider || f.type || '').toLowerCase();
      const plan = String(token.plan_type || f.quota?.signals?.['X-Codex-Plan-Type'] || windows.find(w => w.plan_type)?.plan_type || '').toLowerCase();
      const until = timestamp(token.chatgpt_subscription_active_until);
      const h = historyMap.get(f.name);
      return {
        id: opaque(f.name), provider: PROVIDERS.has(provider) ? provider : 'other',
        email: maskEmail(f.email || f.account), filename: maskFilename(f.name), status: statusOf(f),
        priority: number(f.priority), plan: PLANS.get(plan) || null,
        subscription_until_ms: until, subscription_days_remaining: until ? Math.max(0, Math.ceil((until - fetched) / 86400000)) : null,
        history: metrics(h), recent_requests: recent(f.recent_requests?.length ? f.recent_requests : h?.recent_requests),
        windows: windows.map((w, i) => {
          const canonical = w.canonical_id;
          const kind = String(w.window_kind || '').toLowerCase();
          const label = canonical === 'five-hour' ? '5h' : canonical === 'weekly' ? '周限额' : ({ daily: '日限额', weekly: '周限额', monthly: '月限额', five_hour: '5h' }[kind] || (w.duration_seconds ? `${Math.round(w.duration_seconds / 3600 * 10) / 10}h 窗口` : `额度 ${i + 1}`));
          const resetElapsed = isWindowResetElapsed(w, fetched);
          return {
            id: ['five-hour', 'weekly'].includes(canonical) ? canonical : opaque(canonical), label,
            used_percent: w.used_percent,
            remaining_percent: w.remaining_percent,
            observed_at_ms: w.observed_at_ms, cycle_start_ms: w.cycle_start_ms, cycle_end_ms: w.cycle_end_ms,
            duration_seconds: w.duration_seconds,
            window_mode: w.window_mode,
            expired: w.cycle_end_ms ? w.cycle_end_ms <= fetched : false,
            reset_elapsed: resetElapsed,
            stale: resetElapsed || Boolean(w.stale), source: w.source, usage: metrics(usageMap.get(w.request_key)),
            dollars: windowDollars(w, usageMap.get(w.request_key), usageMap.get(w.previous_request_key), fetched),
          };
        }),
      };
    });
    return { mode: 'read-only', upstream_ok: warnings.length === 0, stale: false, fetched_at_ms: fetched, warnings, accounts };
  }
  return Object.freeze({
    async getQuotas({ forceFresh = false } = {}) {
      const current = now();
      if (cache && current < expiresAt && (!forceFresh || current - lastLoadedAt < Math.min(freshCooldownMs, ttlMs))) return cache;
      if (pending) return pending;
      pending = (async () => {
        try { cache = await load(); }
        catch { cache = cache ? { ...cache, upstream_ok: false, stale: true, warnings: ['upstream_unavailable'] } : { mode: 'read-only', upstream_ok: false, stale: false, fetched_at_ms: null, warnings: ['upstream_unavailable'], accounts: [] }; }
        lastLoadedAt = now();
        expiresAt = lastLoadedAt + ttlMs;
        return cache;
      })().finally(() => { pending = null; });
      return pending;
    },
  });
}
