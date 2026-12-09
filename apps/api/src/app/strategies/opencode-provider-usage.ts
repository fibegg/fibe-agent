import type { ProviderUsageSnapshot } from '@shared/types';
import {
  asRecord,
  balanceDefaults,
  isoDate,
  nonnegative,
  sessionUsage,
  usageSnapshot,
} from '../provider-usage/provider-usage.snapshot';

async function balanceRequest(
  url: string,
  key: string,
): Promise<{ status: number; body: unknown }> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, body: null };
    }
    return { status: response.status, body: await response.json() };
  } catch {
    return { status: 0, body: null };
  }
}

export function opencodeTokens(tokens: unknown, cost?: unknown) {
  const values = asRecord(tokens);
  return sessionUsage(
    values.input,
    values.output,
    asRecord(values.cache).read,
    cost,
  );
}

export async function refreshOpenRouterUsage(
  key: string,
): Promise<ProviderUsageSnapshot | null> {
  const [keyResult, creditsResult] = await Promise.all([
    balanceRequest('https://openrouter.ai/api/v1/key', key),
    balanceRequest('https://openrouter.ai/api/v1/credits', key),
  ]);
  if (keyResult.status === 401 || keyResult.status === 403) {
    return usageSnapshot('opencode', 'api_key', {
      subprovider: 'openrouter',
      status: 'auth_required',
    });
  }
  const limits = asRecord(asRecord(keyResult.body).data);
  const credits = asRecord(asRecord(creditsResult.body).data);
  const limit = nonnegative(limits.limit);
  const used = nonnegative(limits.usage);
  const totalCredits = nonnegative(credits.total_credits);
  const totalUsage = nonnegative(credits.total_usage);
  const wallet =
    totalCredits !== null && totalUsage !== null
      ? Math.max(0, totalCredits - totalUsage)
      : null;
  const unlimited = limits.limit === null;
  const keyRemaining =
    nonnegative(limits.limit_remaining) ??
    (limit !== null && used !== null ? Math.max(0, limit - used) : null);
  const remaining = unlimited
    ? null
    : keyRemaining === null
      ? wallet
      : wallet === null
        ? keyRemaining
        : Math.min(keyRemaining, wallet);
  if (!unlimited && remaining === null) return null;
  return usageSnapshot('opencode', 'api_key', {
    subprovider: 'openrouter',
    kind: 'prepaid_balance',
    balance: {
      ...balanceDefaults(),
      limit,
      used: used ?? totalUsage,
      remaining,
      unlimited,
      is_free_tier: limits.is_free_tier === true,
      resets_at: isoDate(limits.resets_at ?? limits.limit_reset_at),
    },
  });
}

export async function refreshDeepseekUsage(
  key: string,
): Promise<ProviderUsageSnapshot | null> {
  const result = await balanceRequest(
    'https://api.deepseek.com/user/balance',
    key,
  );
  if (result.status === 401 || result.status === 403) {
    return usageSnapshot('opencode', 'api_key', {
      subprovider: 'deepseek',
      status: 'auth_required',
    });
  }
  const balances = asRecord(result.body).balance_infos;
  if (!Array.isArray(balances)) return null;
  const supported = balances.map(asRecord).flatMap((entry) => {
    const remaining = nonnegative(entry.total_balance);
    if (
      (entry.currency !== 'USD' && entry.currency !== 'CNY') ||
      remaining === null
    )
      return [];
    return [
      {
        ...balanceDefaults(),
        currency: entry.currency as 'USD' | 'CNY',
        remaining,
        granted: nonnegative(entry.granted_balance),
        topped_up: nonnegative(entry.topped_up_balance),
      },
    ];
  });
  // Prefer a usable balance and use USD when both currencies have the same funded state.
  const balance = supported.sort(
    (a, b) =>
      Number(b.remaining > 0) - Number(a.remaining > 0) ||
      Number(b.currency === 'USD') - Number(a.currency === 'USD'),
  )[0];
  return balance
    ? usageSnapshot('opencode', 'api_key', {
        subprovider: 'deepseek',
        kind: 'prepaid_balance',
        balance,
      })
    : null;
}
