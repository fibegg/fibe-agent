import type { ProviderUsageSnapshot, ProviderUsageWindow } from '@shared/types';
import {
  applyWindowRollover,
  asRecord,
  epochSeconds,
  numeric,
  usageSnapshot,
  usageWindow,
  windowStatus,
} from '../provider-usage/provider-usage.snapshot';

const SEVEN_DAY_IDS = [
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_overage_included',
] as const;

const SEVEN_DAY_HEADER_PREFIXES = [
  '7d',
  '7d_opus',
  '7d-opus',
  '7d_sonnet',
  '7d-sonnet',
  '7d_overage_included',
  '7d-overage-included',
] as const;

const KNOWN_PLANS: Record<string, string> = {
  free: 'Claude Free',
  pro: 'Claude Pro',
  max: 'Claude Max',
  team: 'Claude Team',
  enterprise: 'Claude Enterprise',
};

export function claudePlanLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase().replace(/^claude[\s_-]+/, '');
  return KNOWN_PLANS[normalized] ?? null;
}

function moreConstrainingWindow(
  candidate: ProviderUsageWindow,
  previous: ProviderUsageWindow | undefined,
): boolean {
  if (!previous) return true;
  const candidateRejected =
    candidate.status === 'rejected' || candidate.remaining_percent <= 0;
  const previousRejected =
    previous.status === 'rejected' || previous.remaining_percent <= 0;
  if (candidateRejected !== previousRejected) return candidateRejected;
  if (candidate.remaining_percent !== previous.remaining_percent) {
    return candidate.remaining_percent < previous.remaining_percent;
  }
  return previous.resets_at === null && candidate.resets_at !== null;
}

export function claudeRateLimits(value: unknown): ProviderUsageSnapshot | null {
  const limits = asRecord(value);
  const unified = asRecord(limits.unifiedWindows);
  const windows = new Map<ProviderUsageWindow['id'], ProviderUsageWindow>();

  const consider = (
    minutes: 300 | 10080,
    windowId: 'five_hour' | 'seven_day',
    candidates: Record<string, unknown>[],
  ) => {
    for (const window of candidates) {
      const status = windowStatus(window.status);
      const used =
        numeric(window.utilization) ?? (status === 'rejected' ? 1 : null);
      if (used === null) continue;
      const parsed = usageWindow(
        minutes,
        used * 100,
        epochSeconds(window.resetsAt),
        status,
        windowId,
      );
      if (moreConstrainingWindow(parsed, windows.get(windowId))) {
        windows.set(windowId, parsed);
      }
    }
  };

  consider(300, 'five_hour', [
    asRecord(unified.five_hour),
    ...(limits.rateLimitType === 'five_hour' ? [limits] : []),
  ]);

  consider(10080, 'seven_day', [
    ...SEVEN_DAY_IDS.map((id) => asRecord(unified[id])),
    ...(SEVEN_DAY_IDS.includes(limits.rateLimitType as (typeof SEVEN_DAY_IDS)[number])
      ? [limits]
      : []),
  ]);

  const overageStatus = windowStatus(limits.overageStatus);
  const usingOverage =
    limits.isUsingOverage === true || limits.overageInUse === true;
  if (
    !windows.size &&
    !overageStatus &&
    typeof limits.isUsingOverage !== 'boolean' &&
    typeof limits.overageInUse !== 'boolean'
  )
    return null;
  const snapshot = usageSnapshot('claude-code', 'oauth', {
    kind: 'subscription',
    windows: [...windows.values()],
    overage_status: overageStatus,
    using_overage: usingOverage,
  });
  return applyWindowRollover(snapshot, Date.now());
}

export function claudeRateLimitHeaders(
  headers: Headers | Record<string, string | undefined>,
): ProviderUsageSnapshot | null {
  const get = (name: string): string | null => {
    const lower = name.toLowerCase();
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(lower);
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lower && typeof value === 'string') return value;
    }
    return null;
  };

  const windows = new Map<ProviderUsageWindow['id'], ProviderUsageWindow>();
  const claim = get('anthropic-ratelimit-unified-representative-claim');
  const topStatus = windowStatus(get('anthropic-ratelimit-unified-status'));
  const topReset = epochSeconds(get('anthropic-ratelimit-unified-reset'));

  const addHeaderBucket = (
    prefix: string,
    minutes: 300 | 10080,
    windowId: 'five_hour' | 'seven_day',
    matchesClaim: boolean,
  ) => {
    const status =
      windowStatus(get(`anthropic-ratelimit-unified-${prefix}-status`)) ??
      (matchesClaim ? topStatus : null);
    const used =
      numeric(get(`anthropic-ratelimit-unified-${prefix}-utilization`)) ??
      (status === 'rejected' ? 1 : null);
    if (used === null) return;
    const resetsAt =
      epochSeconds(get(`anthropic-ratelimit-unified-${prefix}-reset`)) ??
      (matchesClaim ? topReset : null);
    const parsed = usageWindow(minutes, used * 100, resetsAt, status, windowId);
    if (moreConstrainingWindow(parsed, windows.get(windowId))) {
      windows.set(windowId, parsed);
    }
  };

  addHeaderBucket('5h', 300, 'five_hour', claim === 'five_hour');
  for (const prefix of SEVEN_DAY_HEADER_PREFIXES) {
    addHeaderBucket(
      prefix,
      10080,
      'seven_day',
      SEVEN_DAY_IDS.includes(claim as (typeof SEVEN_DAY_IDS)[number]),
    );
  }

  const overageStatus = windowStatus(
    get('anthropic-ratelimit-unified-overage-status'),
  );
  const overageInUseHeader = get('anthropic-ratelimit-unified-overage-in-use');
  const usingOverage = overageInUseHeader === 'true';

  if (!windows.size && !overageStatus && overageInUseHeader === null) {
    return null;
  }

  const snapshot = usageSnapshot('claude-code', 'oauth', {
    kind: 'subscription',
    windows: [...windows.values()],
    overage_status: overageStatus,
    using_overage: usingOverage,
  });
  return applyWindowRollover(snapshot, Date.now());
}

const DEFAULT_CLAUDE_PROBE_MODEL = 'claude-haiku-4-5';

export async function fetchClaudeOAuthUsage(
  token: string,
  options: { model?: string; timeoutMs?: number } = {},
): Promise<ProviderUsageSnapshot | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const timeoutMs = options.timeoutMs ?? 3800;
  const deadline = Date.now() + timeoutMs;
  const candidateModels = [DEFAULT_CLAUDE_PROBE_MODEL];
  if (
    options.model &&
    options.model.trim() &&
    options.model.trim() !== DEFAULT_CLAUDE_PROBE_MODEL
  ) {
    candidateModels.push(options.model.trim());
  }

  for (let index = 0; index < candidateModels.length; index += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 250) break;
    const model = candidateModels[index];
    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(remainingMs),
        headers: {
          Authorization: `Bearer ${trimmed}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219',
          'content-type': 'application/json',
          'user-agent': 'claude-code/2.1.0',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: '.' }],
        }),
      });
      const parsed = claudeRateLimitHeaders(response.headers);
      if (parsed) {
        await response.body?.cancel();
        return parsed;
      }
      if (response.status === 401) {
        await response.body?.cancel();
        return usageSnapshot('claude-code', 'oauth', {
          status: 'auth_required',
        });
      }
      if (response.status === 403) {
        const body = asRecord(await response.json().catch(() => null));
        const err = asRecord(body.error);
        if (err.type === 'authentication_error') {
          return usageSnapshot('claude-code', 'oauth', {
            status: 'auth_required',
          });
        }
        return null;
      }
      await response.body?.cancel();
      if (response.status === 404 && index + 1 < candidateModels.length) {
        continue;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

export function claudeAuthUsage(
  payload: unknown,
  cached: ProviderUsageSnapshot | null,
): ProviderUsageSnapshot {
  const status = asRecord(payload);
  const planLabel = claudePlanLabel(status.subscriptionType);
  if (
    ['api_key', 'apikey', 'api-key', 'console'].includes(
      String(status.authMethod).toLowerCase(),
    )
  ) {
    return usageSnapshot('claude-code', 'api_key', {
      status: status.loggedIn === false ? 'auth_required' : 'healthy',
    });
  }
  if (status.loggedIn === false)
    return usageSnapshot('claude-code', 'oauth', { status: 'auth_required' });
  if (
    cached?.auth_mode === 'oauth' &&
    (cached.kind === 'subscription' || status.loggedIn !== true)
  ) {
    return {
      ...cached,
      plan_label: planLabel ?? cached.plan_label,
      observed_at: new Date().toISOString(),
    };
  }
  return usageSnapshot('claude-code', 'oauth', {
    kind: planLabel ? 'subscription' : 'status_only',
    plan_label: planLabel,
    status: status.loggedIn === true ? 'healthy' : 'unknown',
  });
}
