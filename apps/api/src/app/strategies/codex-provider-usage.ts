import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  ProviderSessionUsage,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
} from '@shared/types';
import {
  asRecord,
  balanceDefaults,
  epochSeconds,
  nonnegative,
  normalizeUsage,
  numeric,
  rolloverUsageWindow,
  sessionUsage,
  usageSnapshot,
  usageWindow,
} from '../provider-usage/provider-usage.snapshot';

export function codexTokenUsage(value: unknown): ProviderSessionUsage | null {
  const tokens = asRecord(value);
  const input = numeric(tokens.inputTokens ?? tokens.input_tokens);
  const output = numeric(tokens.outputTokens ?? tokens.output_tokens);
  if (input === null && output === null) return null;
  return sessionUsage(
    input,
    output,
    tokens.cachedInputTokens ?? tokens.cached_input_tokens,
  );
}

export function codexUsageDelta(
  current: ProviderSessionUsage,
  baseline: ProviderSessionUsage,
): ProviderSessionUsage {
  return sessionUsage(
    current.input_tokens - baseline.input_tokens,
    current.output_tokens - baseline.output_tokens,
    current.cached_input_tokens - baseline.cached_input_tokens,
  );
}

function planLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const plans: Record<string, string> = {
    free: 'ChatGPT Free',
    go: 'ChatGPT Go',
    plus: 'ChatGPT Plus',
    pro: 'ChatGPT Pro',
    prolite: 'ChatGPT Pro Lite',
    promax: 'ChatGPT Pro Max',
    team: 'ChatGPT Team',
    self_serve_business_prolite: 'ChatGPT Business Pro Lite',
    self_serve_business_usage_based: 'ChatGPT Business',
    business: 'ChatGPT Business',
    enterprise: 'ChatGPT Enterprise',
    ent26: 'ChatGPT Enterprise',
    enterprise_cbp_automation: 'ChatGPT Enterprise',
    enterprise_cbp_usage_based: 'ChatGPT Enterprise',
    edu: 'ChatGPT Edu',
    edu_plus: 'ChatGPT Edu Plus',
    edu_pro: 'ChatGPT Edu Pro',
  };
  return plans[value] ?? null;
}

export function codexRateLimits(
  value: unknown,
  accountPlan?: unknown,
): ProviderUsageSnapshot {
  const root = asRecord(value);
  const buckets = asRecord(root.rateLimitsByLimitId);
  const limits = asRecord(buckets.codex ?? root.rateLimits ?? value);
  const windows = new Map<ProviderUsageWindow['id'], ProviderUsageWindow>();
  const nowMs = Date.now();
  for (const raw of [limits.primary, limits.secondary]) {
    const window = asRecord(raw);
    const minutes = numeric(window.windowDurationMins ?? window.window_minutes);
    const used = numeric(window.usedPercent ?? window.used_percent);
    if (minutes === null || minutes < 1 || used === null) continue;
    const id =
      minutes <= 360
        ? 'five_hour'
        : minutes >= 1200 && minutes <= 1680
          ? 'daily'
          : minutes >= 9000 && minutes <= 11520
            ? 'seven_day'
            : undefined;
    const candidate = usageWindow(
      minutes,
      used,
      epochSeconds(window.resetsAt ?? window.resets_at),
      undefined,
      id,
    );
    const parsed = rolloverUsageWindow(candidate, nowMs);
    const previous = windows.get(parsed.id);
    if (
      !previous ||
      parsed.remaining_percent < previous.remaining_percent ||
      (parsed.remaining_percent === previous.remaining_percent &&
        previous.resets_at === null &&
        parsed.resets_at !== null)
    )
      windows.set(parsed.id, parsed);
  }
  const credits = asRecord(limits.credits);
  const remaining = nonnegative(credits.balance);
  const balance =
    credits.unlimited === true ||
    remaining !== null ||
    credits.hasCredits === false ||
    credits.has_credits === false
      ? {
          ...balanceDefaults(),
          unlimited: credits.unlimited === true,
          remaining: credits.unlimited === true ? null : (remaining ?? 0),
        }
      : null;
  const plan =
    planLabel(accountPlan) ?? planLabel(limits.planType ?? limits.plan_type);
  const snapshot = usageSnapshot('openai-codex', 'oauth', {
    kind:
      windows.size || plan
        ? 'subscription'
        : balance
          ? 'prepaid_balance'
          : 'status_only',
    plan_label: plan,
    balance,
    windows: [...windows.values()],
  });
  return normalizeUsage(snapshot);
}

interface CodexRollout {
  limits: ProviderUsageSnapshot | null;
  total: ProviderSessionUsage | null;
  baseline: ProviderSessionUsage | null;
  last: ProviderSessionUsage | null;
}

const ROLLOUT_TAIL_BYTES = 2 * 1024 * 1024;

function* rollouts(path: string, depth: number): Generator<string> {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (depth > 0) {
      if (entry.isDirectory()) yield* rollouts(child, depth - 1);
    } else if (
      entry.isFile() &&
      entry.name.startsWith('rollout-') &&
      entry.name.endsWith('.jsonl')
    ) {
      yield child;
    }
  }
}

export function readCodexRollout(
  home: string,
  since: number,
  threadId?: string,
): CodexRollout {
  const empty: CodexRollout = {
    limits: null,
    total: null,
    baseline: null,
    last: null,
  };
  let newest: { path: string; mtime: number; birthtime: number } | undefined;
  try {
    for (const path of rollouts(join(home, 'sessions'), 3)) {
      if (threadId && !path.endsWith(`-${threadId}.jsonl`)) continue;
      try {
        const { mtimeMs, birthtimeMs } = statSync(path);
        if (!newest || mtimeMs > newest.mtime)
          newest = { path, mtime: mtimeMs, birthtime: birthtimeMs };
      } catch {
        /* The CLI may archive a rollout while scanning. */
      }
    }
    if (!newest) return empty;
    const file = openSync(newest.path, 'r');
    try {
      const size = fstatSync(file).size;
      const bytes = Buffer.alloc(Math.min(size, ROLLOUT_TAIL_BYTES));
      const count = readSync(file, bytes, 0, bytes.length, size - bytes.length);
      const lines = bytes.toString('utf8', 0, count).split('\n');
      if (size > bytes.length) lines.shift();
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line.includes('token_count') && !line.includes('"rate_limits"'))
          continue;
        try {
          const event = JSON.parse(line);
          const payload = asRecord(event.payload ?? event);
          const info = asRecord(payload.info);
          const parsedTime =
            typeof event.timestamp === 'string'
              ? Date.parse(event.timestamp)
              : NaN;
          const time = Number.isFinite(parsedTime)
            ? parsedTime
            : newest.birthtime;
          const total = codexTokenUsage(
            info.total_token_usage ?? payload.total_token_usage,
          );
          if (time < since) {
            if (total && !empty.baseline) empty.baseline = total;
            continue;
          }
          if (!empty.limits && payload.rate_limits) {
            const snapshot = codexRateLimits(payload.rate_limits);
            if (
              snapshot.windows.length ||
              snapshot.balance ||
              snapshot.plan_label
            ) {
              empty.limits = {
                ...snapshot,
                observed_at: new Date(time || newest.mtime).toISOString(),
              };
            }
          }
          if (total && !empty.total) {
            empty.total = total;
            empty.last = codexTokenUsage(
              info.last_token_usage ?? payload.last_token_usage,
            );
          }
          if (empty.limits && empty.total && (since === 0 || empty.baseline))
            break;
        } catch {
          /* A partial JSONL record is normal during a turn. */
        }
      }
    } finally {
      closeSync(file);
    }
  } catch {
    /* A new or unavailable Codex home has no usable rollouts. */
  }
  return empty;
}
