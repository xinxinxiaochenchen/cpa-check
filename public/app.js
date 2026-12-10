import { money, percent, resetLabel } from './format.mjs';
import { effectiveRemaining, isWindowResetElapsed, quotaDollars, sumQuotaDollars } from './quota.mjs';

const $ = id => document.getElementById(id);
const MODE_STORAGE_KEY = 'cpamp_overview_mode';
const OVERVIEW_MODES = new Set(['bar', 'ring']);
const RING_CIRCUMFERENCE = 2 * Math.PI * 24;

function readSavedMode() {
  try {
    const saved = localStorage.getItem(MODE_STORAGE_KEY);
    return OVERVIEW_MODES.has(saved) ? saved : 'bar';
  } catch {
    return 'bar';
  }
}
function saveMode(mode) {
  try {
    localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage failures in restricted browser modes.
  }
}
const state = { data: null, filter: 'all', sort: 'default', overviewMode: readSavedMode(), timer: null, busy: false, lastFetchAt: 0 };

const STATUS_LABEL = {
  available: '可用',
  disabled: '已禁用',
  unavailable: '不可用',
  cooldown: '冷却中',
};

const PROVIDER_META = {
  codex: { label: 'Codex', short: 'CX', icon: '/assets/icons/codex.svg' },
  claude: { label: 'Claude', short: 'CL', icon: '/assets/icons/claude.svg' },
  antigravity: { label: 'Antigravity', short: 'AG', icon: '/assets/icons/antigravity.svg' },
  gemini: { label: 'Gemini', short: 'GM', icon: '/assets/icons/gemini.svg' },
  kimi: { label: 'Kimi', short: 'KM', icon: '/assets/icons/kimi.svg' },
  xai: { label: 'xAI', short: 'XA', icon: '/assets/icons/xai.svg' },
  openai: { label: 'OpenAI', short: 'OA', icon: '/assets/icons/codex.svg' },
  qwen: { label: 'Qwen', short: 'QW', icon: '/assets/icons/qwen.svg' },
  iflow: { label: 'iFlow', short: 'IF', icon: '/assets/icons/iflow.svg' },
  other: { label: 'Other', short: '••', icon: null },
};

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

function toneClass(value) {
  if (value === null || value === undefined) return '';
  if (value < 20) return 'is-low';
  if (value < 50) return 'is-mid';
  return 'is-high';
}

function average(accounts, id, nowMs = Date.now()) {
  const values = accounts.flatMap(a =>
    a.windows
      .filter(w => w.id === id)
      .map(w => effectiveRemaining(w, nowMs))
      .filter(v => v !== null && v !== undefined)
  );
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

function buildDollars(dollars, { overview = false } = {}) {
  const block = el('div', 'quota-dollars');
  const item = (label, value, cls) => {
    const formatted = money(value);
    const node = el('span', `dollar-item ${cls}`);
    const valNode = el('strong', formatted === '—' ? 'dollar-value is-empty' : 'dollar-value', formatted);
    node.append(el('span', 'dollar-label', label), valNode);
    return node;
  };
  const usedPartial = overview && dollars.used_count > 0 && dollars.used_count < dollars.window_count;
  const remainingPartial = overview && dollars.estimated_count > 0 && dollars.estimated_count < dollars.window_count;
  block.append(
    item(usedPartial ? '已用 (部分)' : '已用', dollars.used, 'dollar-used'),
    item(remainingPartial ? '预计剩余 (部分)' : '预计剩余', dollars.estimated_remaining, 'dollar-remaining'),
    item('预估总额', dollars.estimated_total, 'dollar-total')
  );
  if (overview && dollars.window_count > 0 && dollars.estimated_count < dollars.window_count) {
    block.append(el('span', 'dollar-note', `可估算窗口 ${dollars.estimated_count}/${dollars.window_count}`));
  }
  block.title = '按 CPAMP 的周期用量与额度比例估算；预计剩余 = 预估周期总额 − 已用。缺少依据时显示 —。';
  return block;
}

function buildQuotaRow(win, nowMs = Date.now()) {
  const row = el('div', 'quota-row');
  const head = el('div', 'quota-head');

  const labelGroup = el('div', 'quota-title');
  labelGroup.append(el('span', 'window-pill', win.label));

  const resetElapsed = isWindowResetElapsed(win, nowMs);
  const rawReset = resetElapsed ? '' : resetLabel(win.cycle_end_ms, nowMs);
  if (rawReset) {
    labelGroup.append(el('span', 'quota-reset', `${rawReset}重置`));
  }

  if (resetElapsed) labelGroup.append(el('span', 'window-flag', '历史记录'));
  else if (win.stale) labelGroup.append(el('span', 'window-flag', '上次记录'));

  const remaining = effectiveRemaining(win, nowMs);
  const tone = toneClass(remaining);
  const pct = el('div', `quota-pct ${tone}`);
  pct.append(el('span', 'quota-pct-hint', '剩余'), el('strong', '', percent(remaining)));
  head.append(labelGroup, pct);

  const track = el('div', `progress-track ${tone}`);
  const progress = el('progress', 'progress-el');
  progress.max = 100;
  progress.value = remaining ?? 0;
  progress.setAttribute('aria-label', `${win.label}剩余额度`);
  track.append(progress);

  if (resetElapsed && win.cycle_end_ms) {
    row.title = `CPAMP 尚无此窗口的新周期记录，显示上次额度。原周期于 ${new Date(win.cycle_end_ms).toLocaleString('zh-CN')} 到期${win.observed_at_ms ? `，记录时间 ${new Date(win.observed_at_ms).toLocaleString('zh-CN')}` : ''}。`;
  } else if (win.observed_at_ms) {
    row.title = `记录于 ${new Date(win.observed_at_ms).toLocaleString('zh-CN')}${win.source === 'snapshot' ? '（快照）' : '（实时）'}`;
  }

  row.append(head, track, buildDollars(quotaDollars(win, nowMs)));
  return row;
}

function buildCard(account, nowMs = Date.now()) {
  const card = el('article', `card card-${account.status}`);
  const provider = PROVIDER_META[account.provider] || PROVIDER_META.other;

  // 1. Compact Header
  const header = el('div', 'card-header');
  let avatar;
  if (provider.icon) {
    avatar = el('div', 'avatar avatar-icon');
    const img = el('img', 'provider-icon');
    img.src = provider.icon;
    img.alt = '';
    img.width = 24;
    img.height = 24;
    img.decoding = 'async';
    avatar.append(img);
  } else {
    avatar = el('div', `avatar provider-${account.provider}`, provider.short);
  }
  avatar.setAttribute('aria-hidden', 'true');

  const identity = el('div', 'identity');
  identity.title = account.filename;

  const title = el('h2', 'account-email', account.email);
  const meta = el('div', 'account-meta');
  meta.append(el('span', 'meta-chip', provider.label));

  if (account.plan) {
    meta.append(el('span', 'meta-chip meta-plan', account.plan));
  }

  identity.append(title, meta);

  const status = el('span', `status-badge status-${account.status}`);
  status.append(el('span', 'status-dot'), document.createTextNode(STATUS_LABEL[account.status] || '未知'));

  header.append(avatar, identity, status);

  // 2. Primary Focus: Quota Windows
  const quotas = el('div', 'quotas');
  if (!account.windows.length) {
    quotas.append(el('p', 'no-quota', '暂无已保存的额度记录'));
  } else {
    for (const win of account.windows) {
      quotas.append(buildQuotaRow(win, nowMs));
    }
  }

  // 3. Streamlined Health Footer: Recent 20-bucket Strip + Success Rate
  const details = el('div', 'card-stats');
  const rateValue = account.history?.success_rate_percent ?? null;
  const buckets = account.recent_requests || [];
  const okCount = buckets.reduce((sum, b) => sum + b.success, 0);
  const failCount = buckets.reduce((sum, b) => sum + b.failed, 0);

  const recentHead = el('div', 'recent-head');
  const recentLeft = el('div', 'recent-title');
  recentLeft.append(el('span', 'recent-label', '近 20 时段'));

  const recentSummary = el('span', 'recent-summary');
  recentSummary.append(
    el('span', 'is-ok', String(okCount)),
    document.createTextNode('/'),
    el('span', failCount ? 'is-err' : 'is-zero', String(failCount))
  );
  recentLeft.append(recentSummary);

  const rateTone = rateValue === null ? '' : rateValue < 80 ? 'is-low' : rateValue < 95 ? 'is-mid' : 'is-high';
  const rateBadge = el('div', `rate-inline ${rateTone}`);
  rateBadge.append(el('span', 'rate-label', '成功率'), el('strong', 'rate-value', percent(rateValue)));

  recentHead.append(recentLeft, rateBadge);

  const strip = el('div', 'recent-strip');
  const padded = [...Array(Math.max(0, 20 - buckets.length)).fill(null), ...buckets];
  for (const bucket of padded) {
    const cls = bucket?.failed
      ? (bucket.success ? 'seg is-mixed' : 'seg is-bad')
      : (bucket?.success ? 'seg is-good' : 'seg');
    const seg = el('span', cls);
    seg.title = bucket
      ? `${bucket.time_label || (bucket.time_ms ? new Date(bucket.time_ms).toLocaleString('zh-CN') : '时间未知')} · 成功 ${bucket.success} / 失败 ${bucket.failed}`
      : '暂无请求';
    strip.append(seg);
  }

  details.append(recentHead, strip);
  card.append(header, quotas, details);
  return card;
}

function setKpiTone(node, value) {
  if (!node) return;
  node.classList.remove('is-high', 'is-mid', 'is-low');
  const cls = toneClass(value);
  if (cls) node.classList.add(cls);
}

function applyOverviewMode() {
  const overview = document.querySelector('.overview');
  overview?.classList.toggle('mode-bar', state.overviewMode === 'bar');
  overview?.classList.toggle('mode-ring', state.overviewMode === 'ring');
  document.querySelectorAll('[data-overview-mode]').forEach(button => {
    const selected = button.dataset.overviewMode === state.overviewMode;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function updateQuotaKpi(prefix, value) {
  const valueEl = $(prefix);
  const trackEl = $(`${prefix}-track`);
  const barEl = $(`${prefix}-bar`);
  const ringEl = $(`${prefix}-ring`);
  const ringArcEl = $(`${prefix}-ring-arc`);
  const ringTextEl = $(`${prefix}-ring-text`);
  const formatted = percent(value);
  const clamped = value === null || value === undefined ? 0 : Math.max(0, Math.min(100, value));

  valueEl.textContent = formatted;
  setKpiTone(valueEl, value);
  setKpiTone(trackEl, value);
  barEl.value = clamped;

  if (ringEl && ringArcEl && ringTextEl) {
    ringTextEl.textContent = formatted;
    setKpiTone(ringEl, value);
    ringEl.classList.toggle('is-empty', value === null || value === undefined || clamped <= 0);
    const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
    ringArcEl.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
    ringArcEl.setAttribute('stroke-dashoffset', offset.toFixed(2));
  }
}

function render() {
  const data = state.data;
  if (!data) return;

  const nowMs = Date.now();
  const accounts = data.accounts;
  const availableAccounts = accounts.filter(a => a.status === 'available');
  const showFiveHour = availableAccounts.length > 0 && availableAccounts.every(a => a.windows.some(w => w.id === 'five-hour'));
  $('kpi-five-hour').hidden = !showFiveHour;
  document.querySelector('.overview')?.classList.toggle('without-five-hour', !showFiveHour);
  const availableCount = availableAccounts.length;
  const abnormalCount = accounts.length - availableCount;
  const availRatio = accounts.length ? (availableCount / accounts.length) * 100 : null;
  const avg5h = average(availableAccounts, 'five-hour', nowMs);
  const avgWeekly = average(availableAccounts, 'weekly', nowMs);

  $('total').textContent = String(accounts.length);
  $('available').textContent = String(availableCount);
  if ($('summary-total')) $('summary-total').textContent = String(accounts.length);
  if ($('summary-abnormal')) $('summary-abnormal').textContent = String(abnormalCount);
  if ($('available-bar')) $('available-bar').value = availRatio ?? 0;
  setKpiTone($('available-track'), availRatio);

  updateQuotaKpi('five-hour', avg5h);
  updateQuotaKpi('weekly', avgWeekly);
  for (const id of ['five-hour', 'weekly']) {
    $(`${id}-dollars`).replaceChildren(buildDollars(sumQuotaDollars(availableAccounts, id, nowMs), { overview: true }));
  }

  $('count-all').textContent = String(accounts.length);
  $('count-available').textContent = String(availableCount);
  $('count-abnormal').textContent = String(abnormalCount);

  $('updated').textContent = data.fetched_at_ms
    ? new Date(data.fetched_at_ms).toLocaleTimeString('zh-CN', { hour12: false })
    : '尚未获取';
  $('connection').textContent = data.upstream_ok ? '已同步' : '部分待更新';
  $('sync-pill').classList.toggle('is-degraded', !data.upstream_ok);

  const rows = accounts.filter(a => {
    if (state.filter === 'available') return a.status === 'available';
    if (state.filter === 'abnormal') return a.status !== 'available';
    return true;
  });

  if (state.sort !== 'default') {
    const pick = a => {
      const win = a.windows.find(w => w.id === state.sort);
      return win ? (effectiveRemaining(win, nowMs) ?? Infinity) : Infinity;
    };
    rows.sort((a, b) => pick(a) - pick(b));
  }

  $('cards').replaceChildren(
    ...(rows.length
      ? rows.map(row => buildCard(row, nowMs))
      : [el('div', 'empty', accounts.length ? '当前筛选下没有匹配的凭证' : '暂无凭证记录')])
  );
}

async function refresh({ fresh = false } = {}) {
  if (state.busy) return;
  state.busy = true;
  const btn = $('refresh');
  btn.disabled = true;
  btn.classList.add('is-loading');

  try {
    const response = await fetch(fresh ? '/api/quotas?fresh=1' : '/api/quotas', {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.accounts)) throw new Error('Unavailable');

    state.data = data;
    state.lastFetchAt = Date.now();
    $('notice').hidden = data.upstream_ok;
    $('notice').textContent = data.stale
      ? 'CPAMP 暂时无法读取，当前展示上次成功同步的记录。'
      : '部分状态或快照数据暂时不可用，缺失项已显示为 —。';
    render();
  } catch {
    $('notice').hidden = false;
    $('notice').textContent = '暂时无法读取额度数据，请稍后刷新重试。';
    $('connection').textContent = '连接中断';
    $('sync-pill').classList.add('is-degraded');
    if (!state.data) {
      $('cards').replaceChildren(el('div', 'empty', '额度数据暂不可用'));
    }
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

document.querySelectorAll('[data-filter]').forEach(button => {
  button.addEventListener('click', () => {
    state.filter = button.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach(b => {
      const selected = b === button;
      b.classList.toggle('active', selected);
      b.setAttribute('aria-pressed', String(selected));
    });
    render();
  });
});

document.querySelectorAll('[data-overview-mode]').forEach(button => {
  button.addEventListener('click', () => {
    const mode = button.dataset.overviewMode;
    if (!OVERVIEW_MODES.has(mode)) return;
    state.overviewMode = mode;
    saveMode(mode);
    applyOverviewMode();
  });
});

$('sort').addEventListener('change', event => {
  state.sort = event.target.value;
  render();
});

function configureAutoRefresh() {
  clearInterval(state.timer);
  state.timer = null;
  const seconds = Number($('auto-refresh').value);
  if ([5, 30, 60].includes(seconds)) {
    state.timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, seconds * 1000);
  }
}

$('auto-refresh').addEventListener('change', configureAutoRefresh);

$('refresh').addEventListener('click', () => refresh({ fresh: true }));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - state.lastFetchAt > 3000) {
    refresh({ fresh: true });
  }
});
setInterval(() => {
  if (state.data && !document.hidden) render();
}, 60000);

applyOverviewMode();
configureAutoRefresh();
refresh();
