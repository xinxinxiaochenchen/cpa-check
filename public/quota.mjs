export function isWindowResetElapsed(win, nowMs = Date.now()) {
  if (win.reset_elapsed) return true;
  if (!win.cycle_end_ms || win.cycle_end_ms > nowMs) return false;
  if (win.window_mode === 'non_window' || win.window_mode === 'rolling') return false;
  return win.observed_at_ms === null || win.observed_at_ms < win.cycle_end_ms;
}

// CPAMP retains the last observed percentage; elapsed time alone is not a new quota observation.
export function effectiveRemaining(win) {
  return win.remaining_percent;
}

const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export function quotaDollars(win, nowMs = Date.now()) {
  if (isWindowResetElapsed(win, nowMs)) return { used: null, estimated_total: null, estimated_remaining: null };
  return Object.fromEntries(['used', 'estimated_total', 'estimated_remaining'].map(key => [key, amount(win.dollars?.[key])]));
}

export function sumQuotaDollars(accounts, id, nowMs = Date.now()) {
  const windows = accounts.flatMap(a => a.windows.filter(w => w.id === id));
  const values = windows.map(w => quotaDollars(w, nowMs));
  const sum = key => {
    const known = values.map(v => v[key]).filter(v => v !== null);
    const total = known.reduce((a, b) => a + b, 0);
    return { value: known.length && Number.isFinite(total) ? total : null, count: known.length };
  };
  const used = sum('used'), remaining = sum('estimated_remaining'), total = sum('estimated_total');
  return { used: used.value, estimated_remaining: remaining.value, estimated_total: total.value,
    used_count: used.count, estimated_count: remaining.count, window_count: windows.length };
}
