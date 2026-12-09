import type {
  ProviderSessionUsage,
  ProviderUsageBalance,
  ProviderUsageSnapshot,
  ProviderUsageStatus,
  ProviderUsageWindow,
  ProviderUsageWindowStatus,
} from '@shared/types';

export function usageSnapshot(
  provider: string,
  authMode: ProviderUsageSnapshot['auth_mode'],
  changes: Partial<ProviderUsageSnapshot> = {},
): ProviderUsageSnapshot {
  return {
    schema_version: 1,
    kind: authMode === 'api_key' ? 'api_key_usage' : 'status_only',
    provider,
    subprovider: null,
    auth_mode: authMode,
    plan_label: null,
    status: 'unknown',
    primary_window_id: null,
    windows: [],
    overage_status: null,
    using_overage: false,
    balance: null,
    session_usage: null,
    quota_error: null,
    source: 'passive_turn',
    observed_at: new Date().toISOString(),
    refreshable: true,
    ...changes,
  };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function numeric(value: unknown): number | null {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || value.trim() === '')
  )
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function nonnegative(value: unknown): number | null {
  const number = numeric(value);
  return number === null ? null : Math.max(0, number);
}

export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function epochSeconds(value: unknown): string | null {
  const seconds = numeric(value);
  if (seconds === null || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function windowStatus(value: unknown): ProviderUsageWindowStatus | null {
  return value === 'allowed' ||
    value === 'allowed_warning' ||
    value === 'rejected'
    ? value
    : null;
}

export function usageWindow(
  minutes: number,
  used: number,
  resetsAt: string | null,
  status?: ProviderUsageWindowStatus | null,
  idOverride?: ProviderUsageWindow['id'],
): ProviderUsageWindow {
  const duration = Math.max(1, Math.trunc(minutes));
  const usedPercent = Number(Math.min(100, Math.max(0, used)).toFixed(10));
  const id =
    idOverride ??
    (duration === 300
      ? 'five_hour'
      : duration === 1440
        ? 'daily'
        : duration === 10080
          ? 'seven_day'
          : (`window_${duration}m` as const));
  const label =
    id === 'five_hour'
      ? '5h'
      : id === 'daily'
        ? '24h'
        : id === 'seven_day'
          ? '7d'
          : duration % 60 === 0
            ? `${duration / 60}h`
            : `${duration}m`;
  return {
    id,
    label,
    window_seconds: duration * 60,
    used_percent: usedPercent,
    remaining_percent: Number((100 - usedPercent).toFixed(10)),
    resets_at: resetsAt,
    status:
      status ??
      (usedPercent === 100
        ? 'rejected'
        : usedPercent >= 80
          ? 'allowed_warning'
          : 'allowed'),
  };
}

export function sessionUsage(
  input: unknown,
  output: unknown,
  cached?: unknown,
  cost?: unknown,
): ProviderSessionUsage {
  return {
    input_tokens: Math.trunc(nonnegative(input) ?? 0),
    output_tokens: Math.trunc(nonnegative(output) ?? 0),
    cached_input_tokens: Math.trunc(nonnegative(cached) ?? 0),
    total_cost_usd: nonnegative(cost),
  };
}

export function addSessionUsage(
  previous: ProviderSessionUsage | null,
  next: ProviderSessionUsage | null,
): ProviderSessionUsage | null {
  if (!previous || !next) return previous ?? next;
  return sessionUsage(
    previous.input_tokens + next.input_tokens,
    previous.output_tokens + next.output_tokens,
    previous.cached_input_tokens + next.cached_input_tokens,
    previous.total_cost_usd === null && next.total_cost_usd === null
      ? null
      : (previous.total_cost_usd ?? 0) + (next.total_cost_usd ?? 0),
  );
}

export function balanceDefaults(): ProviderUsageBalance {
  return {
    currency: 'USD',
    remaining: null,
    limit: null,
    used: null,
    granted: null,
    topped_up: null,
    unlimited: false,
    is_free_tier: false,
    resets_at: null,
  };
}

function exhausted(window: ProviderUsageWindow): boolean {
  return window.status === 'rejected' || window.remaining_percent <= 0;
}

const windowOrder: Partial<Record<ProviderUsageWindow['id'], number>> = {
  five_hour: 0,
  daily: 1,
  seven_day: 2,
};

export function normalizeUsage(
  snapshot: ProviderUsageSnapshot,
): ProviderUsageSnapshot {
  const windows = snapshot.windows;
  const primary = [...windows].sort(
    (a, b) =>
      Number(exhausted(b)) - Number(exhausted(a)) ||
      a.remaining_percent - b.remaining_percent ||
      (windowOrder[a.id] ?? 3) - (windowOrder[b.id] ?? 3) ||
      a.window_seconds - b.window_seconds,
  )[0];
  let status: ProviderUsageStatus = snapshot.status;
  if (status !== 'auth_required') {
    if (snapshot.quota_error) {
      status =
        snapshot.overage_status === 'allowed' && snapshot.using_overage
          ? 'warning'
          : 'exhausted';
    } else if (snapshot.kind === 'subscription') {
      if (windows.some(exhausted)) {
        status =
          snapshot.overage_status === 'allowed' && snapshot.using_overage
            ? 'warning'
            : 'exhausted';
      } else {
        status = windows.some(
          (window) =>
            window.status === 'allowed_warning' ||
            window.remaining_percent <= 20,
        )
          ? 'warning'
          : 'healthy';
      }
    } else if (snapshot.kind === 'prepaid_balance' && snapshot.balance) {
      const { unlimited, remaining, limit, is_available } = snapshot.balance;
      status = is_available === false ? 'exhausted' : 'healthy';
      if (status === 'healthy' && !unlimited && remaining !== null) {
        if (remaining <= 0) status = 'exhausted';
        else if (
          (limit !== null && limit > 0 && remaining / limit <= 0.15) ||
          (limit === null && remaining < 2)
        )
          status = 'warning';
      }
    }
  }
  return { ...snapshot, primary_window_id: primary?.id ?? null, status };
}

export function rolloverUsageWindow(
  window: ProviderUsageWindow,
  nowMs: number,
): ProviderUsageWindow {
  if (window.resets_at === null || !(Date.parse(window.resets_at) <= nowMs))
    return window;
  return {
    ...window,
    used_percent: 0,
    remaining_percent: 100,
    status: 'allowed',
    resets_at: null,
  };
}

export function applyWindowRollover(
  snapshot: ProviderUsageSnapshot,
  nowMs: number,
): ProviderUsageSnapshot {
  let rolledOver = 0;
  const windows = snapshot.windows.map((window): ProviderUsageWindow => {
    const updated = rolloverUsageWindow(window, nowMs);
    if (updated !== window) rolledOver += 1;
    return updated;
  });
  const allReset =
    rolledOver > 0 &&
    windows.every(
      (window) =>
        window.resets_at === null &&
        window.status === 'allowed' &&
        window.used_percent === 0,
    );
  const quota_error = allReset ? null : snapshot.quota_error;
  return normalizeUsage({ ...snapshot, windows, quota_error });
}
