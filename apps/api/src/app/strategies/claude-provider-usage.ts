import type { ProviderUsageSnapshot, ProviderUsageWindow } from '@shared/types';
import {
  asRecord,
  epochSeconds,
  numeric,
  usageSnapshot,
  usageWindow,
  windowStatus,
} from '../provider-usage/provider-usage.snapshot';

export function claudeRateLimits(value: unknown): ProviderUsageSnapshot | null {
  const limits = asRecord(value);
  const unified = asRecord(limits.unifiedWindows);
  const windows: ProviderUsageWindow[] = [];
  for (const [id, minutes] of [
    ['five_hour', 300],
    ['seven_day', 10080],
  ] as const) {
    const values = [
      asRecord(unified[id]),
      ...(limits.rateLimitType === id ? [limits] : []),
    ];
    for (const window of values) {
      const status = windowStatus(window.status);
      const used =
        numeric(window.utilization) ?? (status === 'rejected' ? 1 : null);
      if (used === null) continue;
      windows.push(
        usageWindow(minutes, used * 100, epochSeconds(window.resetsAt), status),
      );
      break;
    }
  }
  const overageStatus = windowStatus(limits.overageStatus);
  const usingOverage =
    limits.isUsingOverage === true || limits.overageInUse === true;
  if (
    !windows.length &&
    !overageStatus &&
    typeof limits.isUsingOverage !== 'boolean' &&
    typeof limits.overageInUse !== 'boolean'
  )
    return null;
  return usageSnapshot('claude-code', 'oauth', {
    kind: 'subscription',
    windows,
    overage_status: overageStatus,
    using_overage: usingOverage,
  });
}

export function claudeAuthUsage(
  payload: unknown,
  cached: ProviderUsageSnapshot | null,
  apiKey: boolean,
): ProviderUsageSnapshot {
  const status = asRecord(payload);
  const plan =
    typeof status.subscriptionType === 'string'
      ? status.subscriptionType.toLowerCase().replace(/^claude\s+/, '')
      : '';
  const knownPlans: Record<string, string> = {
    free: 'Claude Free',
    pro: 'Claude Pro',
    max: 'Claude Max',
    team: 'Claude Team',
    enterprise: 'Claude Enterprise',
  };
  if (apiKey)
    return usageSnapshot('claude-code', 'api_key', { status: 'healthy' });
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
      plan_label: knownPlans[plan] ?? cached.plan_label,
      observed_at: new Date().toISOString(),
    };
  }
  return usageSnapshot('claude-code', 'oauth', {
    kind: knownPlans[plan] ? 'subscription' : 'status_only',
    plan_label: knownPlans[plan] ?? null,
    status: status.loggedIn === true ? 'healthy' : 'unknown',
  });
}
