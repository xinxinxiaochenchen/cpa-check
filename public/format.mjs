export function compact(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return Math.round(n).toLocaleString('zh-CN');
}

export const money = value => (
  value === null || value === undefined || !Number.isFinite(Number(value))
    ? '—'
    : `$${Number(value).toFixed(2)}`
);

export function percent(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function resetLabel(end, now = Date.now()) {
  if (!end) return '';
  const delta = end - now;
  if (delta <= 0) return '';
  if (delta >= 86400000) return `${Math.floor(delta / 86400000)} 天后`;
  if (delta >= 3600000) return `${Math.floor(delta / 3600000)} 小时后`;
  if (delta >= 60000) return `${Math.floor(delta / 60000)} 分钟后`;
  return '<1 分钟后';
}
