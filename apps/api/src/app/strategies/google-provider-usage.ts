import type { ProviderUsageSnapshot, ProviderUsageWindow } from '@shared/types';
import {
  asRecord,
  epochSeconds,
  isoDate,
  numeric,
  usageSnapshot,
  usageWindow,
  windowStatus,
} from '../provider-usage/provider-usage.snapshot';

export function googleQuotaUsage(
  payload: unknown,
  provider: 'gemini' | 'antigravity',
): ProviderUsageSnapshot {
  const root = asRecord(payload);
  const rawQuota = root.quota ?? root.usage;
  const quota = asRecord(rawQuota);
  const buckets =
    root.buckets ??
    root.quotaBuckets ??
    root.quota_buckets ??
    quota.buckets ??
    quota.quotaBuckets ??
    quota.quota_buckets ??
    rawQuota;
  const windows = new Map<ProviderUsageWindow['id'], ProviderUsageWindow>();
  for (const [bucketKey, raw] of Object.entries(
    Array.isArray(buckets) ? buckets : asRecord(buckets),
  )) {
    const bucket = asRecord(raw);
    const used = numeric(bucket.usedPercent ?? bucket.used_percent);
    const fraction = numeric(
      bucket.remainingFraction ?? bucket.remaining_fraction,
    );
    const remaining = numeric(
      bucket.remainingPercent ?? bucket.remaining_percent,
    );
    const limit = numeric(bucket.limit ?? bucket.total);
    const count = numeric(bucket.remainingAmount ?? bucket.remaining_amount);
    const usage =
      used ??
      (fraction !== null
        ? (1 - fraction) * 100
        : remaining !== null
          ? 100 - remaining
          : limit !== null && limit > 0 && count !== null
            ? 100 * (1 - count / limit)
            : null);
    const status = windowStatus(bucket.status);
    if (usage === null && status !== 'rejected') continue;
    const duration = numeric(
      bucket.windowMinutes ??
        bucket.window_minutes ??
        bucket.windowDurationMins,
    );
    const seconds = numeric(
      bucket.windowSeconds ??
        bucket.window_seconds ??
        bucket.windowDurationSeconds,
    );
    const id =
      bucket.windowId ??
      bucket.window_id ??
      bucket.id ??
      bucket.period ??
      bucketKey;
    const minutes =
      duration ??
      (seconds !== null ? seconds / 60 : null) ??
      (id === 'five_hour' || id === '5h'
        ? 300
        : id === 'seven_day' || id === '7d'
          ? 10080
          : id === 'daily' || id === '24h' || provider === 'gemini'
            ? 1440
            : null);
    if (minutes === null || minutes < 1) continue;
    const reset =
      bucket.resetTime ??
      bucket.reset_time ??
      bucket.resets_at ??
      bucket.resetsAt ??
      bucket.resetAt;
    const window = usageWindow(
      minutes,
      usage ?? 100,
      isoDate(reset) ?? epochSeconds(reset),
      status,
    );
    const previous = windows.get(window.id);
    // Model-specific quota buckets can share a duration. Keep the most constraining one.
    if (
      !previous ||
      (window.status === 'rejected' && previous.status !== 'rejected') ||
      ((window.status === previous.status || previous.status !== 'rejected') &&
        window.remaining_percent < previous.remaining_percent)
    ) {
      windows.set(window.id, window);
    }
  }
  const tier = root.tier ?? root.plan ?? root.userTier ?? quota.tier;
  const tierName =
    typeof tier === 'string'
      ? tier
      : (asRecord(tier).displayName ?? asRecord(tier).name);
  const planLabel =
    typeof tierName === 'string' &&
    /^[a-z0-9][a-z0-9 _.-]{0,40}$/i.test(tierName)
      ? tierName
      : null;
  return usageSnapshot(provider, 'oauth', {
    kind: windows.size ? 'subscription' : 'status_only',
    plan_label: planLabel,
    status:
      root.loggedIn === false || root.authenticated === false
        ? 'auth_required'
        : windows.size
          ? 'healthy'
          : 'unknown',
    windows: [...windows.values()],
  });
}

export async function fetchGeminiQuota(
  credentials: unknown,
  project?: string,
): Promise<ProviderUsageSnapshot> {
  const creds = asRecord(credentials);
  if (
    typeof creds.access_token !== 'string' ||
    !creds.access_token.trim() ||
    (typeof creds.expiry_date === 'number' && creds.expiry_date <= Date.now())
  ) {
    return googleQuotaUsage(null, 'gemini');
  }
  try {
    const response = await fetch(
      'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        headers: {
          Authorization: `Bearer ${creds.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(project ? { project } : {}),
      },
    );
    if (response.ok) return googleQuotaUsage(await response.json(), 'gemini');
    await response.body?.cancel();
  } catch {
    /* The private quota endpoint is optional. */
  }
  return googleQuotaUsage(null, 'gemini');
}
