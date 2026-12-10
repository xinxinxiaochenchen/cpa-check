import { createCpampClient } from '../cpamp-client.mjs';

try {
  const data = await createCpampClient({ ttlMs: 0 }).getQuotas();
  if (data.fetched_at_ms === null) {
    console.error('Cannot read CPAMP. Check CPAMP_BASE_URL and the administrator key/file.');
    process.exitCode = 1;
  } else if (data.warnings.some(w => w !== 'quota_live_unavailable')) {
    console.error(`CPAMP connected but required queries failed: ${data.warnings.join(', ')}.`);
    console.error('Use a CPAMP version with auth-files, quota-snapshots/query, monitoring/header-snapshots, monitoring/account-history and monitoring/account-window-usage APIs.');
    process.exitCode = 1;
  } else {
    if (data.warnings.includes('quota_live_unavailable')) console.warn('Some provider quotas are unavailable; the dashboard will mark fallback records.');
    console.log(`CPAMP ready: ${data.accounts.length} credentials, ${data.accounts.reduce((n, a) => n + a.windows.length, 0)} quota windows.`);
  }
} catch {
  console.error('Invalid configuration. Check the CPAMP origin URL, cache TTL, timeout and key file.');
  process.exitCode = 1;
}
