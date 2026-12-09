import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { Logger } from '@nestjs/common';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderUsageSnapshot } from '@shared/types';
import { ProviderUsageController } from './provider-usage.controller';
import {
  ProviderUsageService,
  applyWindowRollover,
} from './provider-usage.service';
import {
  balanceDefaults,
  sessionUsage,
  usageSnapshot,
  usageWindow,
} from './provider-usage.snapshot';

const NOW = Date.parse('2026-12-09T15:10:12.000Z');
const reset = (offset: number) => new Date(NOW + offset).toISOString();
const subscription = (...windows: ProviderUsageSnapshot['windows']) =>
  usageSnapshot('claude-code', 'oauth', { kind: 'subscription', windows });

describe('provider usage window and balance rules', () => {
  test('rolls over at the exact reset, reselects the primary window and clears the quota once all have reset', () => {
    const initial = {
      ...subscription(
        usageWindow(300, 100, reset(0)),
        usageWindow(10080, 85, reset(1000)),
      ),
      quota_error: 'rate limit reached',
    };
    const first = applyWindowRollover(initial, NOW);
    expect(first.windows[0]).toMatchObject({
      used_percent: 0,
      remaining_percent: 100,
      status: 'allowed',
      resets_at: null,
    });
    expect(first.primary_window_id).toBe('seven_day');
    expect(first.quota_error).toBe('rate limit reached');
    const second = applyWindowRollover(first, NOW + 1000);
    expect(second).toMatchObject({
      primary_window_id: 'five_hour',
      status: 'healthy',
      quota_error: null,
    });
    expect(initial.windows[0].used_percent).toBe(100);
  });

  test('prioritizes rejected windows, then remaining percentage and canonical tie order', () => {
    const tied = subscription(
      usageWindow(10080, 80, null),
      usageWindow(1440, 80, null),
      usageWindow(300, 80, null),
    );
    expect(applyWindowRollover(tied, NOW)).toMatchObject({
      primary_window_id: 'five_hour',
      status: 'warning',
    });
    expect(
      applyWindowRollover({ ...tied, windows: tied.windows.slice(0, 2) }, NOW)
        .primary_window_id,
    ).toBe('daily');
    const rejected = subscription(
      usageWindow(300, 94, null),
      usageWindow(10080, 10, null, 'rejected'),
    );
    expect(applyWindowRollover(rejected, NOW)).toMatchObject({
      primary_window_id: 'seven_day',
      status: 'exhausted',
    });
    expect(
      applyWindowRollover(
        { ...rejected, overage_status: 'allowed', using_overage: true },
        NOW,
      ).status,
    ).toBe('warning');
    expect(
      applyWindowRollover({ ...rejected, overage_status: 'allowed' }, NOW)
        .status,
    ).toBe('exhausted');
    expect(
      applyWindowRollover(subscription(usageWindow(300, 79.9, null)), NOW)
        .status,
    ).toBe('healthy');
    expect(
      applyWindowRollover(
        subscription(usageWindow(300, 30, null, 'allowed_warning')),
        NOW,
      ).status,
    ).toBe('warning');
  });

  test.each([
    [0, 20, false, 'exhausted'],
    [3, 20, false, 'warning'],
    [3.01, 20, false, 'healthy'],
    [1.99, null, false, 'warning'],
    [2, null, false, 'healthy'],
    [0, null, true, 'healthy'],
    [null, null, true, 'healthy'],
  ] as const)(
    'remaining %s, limit %s, unlimited %s gives %s',
    (remaining, limit, unlimited, status) => {
      const snapshot = usageSnapshot('opencode', 'api_key', {
        kind: 'prepaid_balance',
        balance: { ...balanceDefaults(), remaining, limit, unlimited },
      });
      expect(applyWindowRollover(snapshot, NOW).status).toBe(status);
    },
  );
});

describe('ProviderUsageService', () => {
  let directory: string;
  let credentialFile: string;
  let service: ProviderUsageService;
  let refreshProviderUsage: ReturnType<typeof mock>;
  const env = process.env.ANTHROPIC_API_KEY;

  const createService = () =>
    new ProviderUsageService(
      { getDataDir: () => directory } as never,
      {
        resolveStrategy: () => ({
          refreshProviderUsage,
          providerUsageCredentialFiles: () => [credentialFile],
        }),
      } as never,
    );

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(NOW));
    directory = mkdtempSync(join(tmpdir(), 'provider-usage-test-'));
    credentialFile = join(directory, 'fixture-auth.json');
    refreshProviderUsage = mock(async () => null);
    service = createService();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
    if (env === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = env;
  });

  test('merges sparse passive windows and accumulates token and cost increments on disk', () => {
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 25, reset(60_000))),
    );
    service.recordPassiveUpdate(
      subscription(usageWindow(10080, 85, reset(120_000))),
    );
    service.accumulateSessionUsage(sessionUsage(10, 2, 4));
    service.accumulateSessionUsage(sessionUsage(14, 3, 5, 0.02));
    const expected = service.getSnapshot();
    expect(expected).toMatchObject({
      kind: 'subscription',
      primary_window_id: 'seven_day',
      status: 'warning',
      session_usage: sessionUsage(24, 5, 9, 0.02),
      balance: null,
    });
    expect(expected?.windows).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(join(directory, 'provider-usage.json'), 'utf8')),
    ).toEqual(expected);
    expect(
      readdirSync(directory).filter((file) => file.endsWith('.tmp')),
    ).toHaveLength(0);
    const restarted = createService();
    expect(restarted.getSnapshot()).toEqual(expected);
    restarted.onModuleDestroy();
  });

  test('publishes rollover on schedule and preserves the exact controller response envelope', async () => {
    const updates = mock();
    service.subscribe(updates);
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 100, reset(1000))),
    );
    const controller = new ProviderUsageController(service);
    expect(controller.get().providerUsage?.status).toBe('exhausted');
    jest.advanceTimersByTime(1000);
    expect(updates).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'healthy' }),
    );
    expect(await controller.refresh()).toEqual(controller.get());
  });

  test('coalesces requests, honors cooldown and supports force without duplicating an active probe', async () => {
    let finish!: (value: ProviderUsageSnapshot) => void;
    refreshProviderUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = service.refresh();
    expect(service.refresh({ force: true })).toBe(first);
    await Promise.resolve();
    finish(subscription(usageWindow(300, 40, reset(60_000))));
    expect(await first).toMatchObject({ source: 'manual_refresh' });
    expect(await service.refresh()).toEqual(service.getSnapshot());
    expect(refreshProviderUsage).toHaveBeenCalledTimes(1);
    refreshProviderUsage.mockImplementation(async () => null);
    await service.refresh({ force: true });
    jest.advanceTimersByTime(14_999);
    await service.refresh();
    expect(refreshProviderUsage).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    await service.refresh();
    expect(refreshProviderUsage).toHaveBeenCalledTimes(3);
  });

  test('returns cached usage after five seconds and ignores a late balance result', async () => {
    let finish!: (value: ProviderUsageSnapshot) => void;
    refreshProviderUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 30, reset(60_000))),
    );
    const first = service.refresh();
    const completed = mock();
    void first.then(completed);
    await Promise.resolve();
    jest.advanceTimersByTime(4999);
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    const cached = await first;
    expect(cached?.windows[0].remaining_percent).toBe(70);
    finish(subscription(usageWindow(300, 90, reset(60_000))));
    await Promise.resolve();
    expect(service.getSnapshot()).toBe(cached);

    refreshProviderUsage.mockImplementation(async () =>
      subscription(usageWindow(300, 10, reset(60_000))),
    );
    expect(
      (await service.refresh({ force: true }))?.windows[0].remaining_percent,
    ).toBe(90);
  });

  test('keeps refresh failures out of the logger, snapshot and cache', async () => {
    const warn = spyOn(Logger.prototype, 'warn');
    const error = spyOn(Logger.prototype, 'error');
    const key = 'fixture-opaque-api-key';
    const privateText = `Authorization: Bearer ${key}`;
    refreshProviderUsage.mockImplementation(async () => {
      throw new Error(privateText);
    });
    try {
      expect(await service.refresh()).toBeNull();
      expect(readFileSync(join(directory, 'provider-usage.json'), 'utf8')).toBe(
        'null',
      );
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test('keeps new passive accounting when refresh resolves and rejects old credentials after clear', async () => {
    let finish!: (value: ProviderUsageSnapshot) => void;
    refreshProviderUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 10, reset(90_000))),
    );
    const first = service.refresh();
    await Promise.resolve();
    service.recordPassiveUpdate({
      ...subscription(usageWindow(300, 30, reset(90_000))),
      session_usage: sessionUsage(20, 2),
    });
    finish(subscription(usageWindow(300, 20, reset(90_000))));
    expect(await first).toMatchObject({
      windows: [expect.objectContaining({ used_percent: 30 })],
      session_usage: sessionUsage(20, 2),
    });

    const oldGeneration = service.getGeneration();
    const oldProbe = service.refresh({ force: true });
    await Promise.resolve();
    service.clear();
    finish(subscription(usageWindow(300, 90, reset(90_000))));
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 100, reset(90_000))),
      oldGeneration,
    );
    expect(await oldProbe).toBeNull();
    expect(service.getSnapshot()).toBeNull();
    expect(
      JSON.parse(readFileSync(join(directory, 'provider-usage.json'), 'utf8')),
    ).toBeNull();
  });

  test('invalidates live environment changes and native credential replacements across restart', () => {
    process.env.ANTHROPIC_API_KEY = 'fixture-api-key-one';
    service.recordPassiveUpdate(
      usageSnapshot('claude-code', 'api_key', {
        session_usage: sessionUsage(1, 2),
      }),
    );
    expect(service.getSnapshot()?.session_usage).toEqual(sessionUsage(1, 2));
    process.env.ANTHROPIC_API_KEY = 'fixture-api-key-two';
    expect(service.getSnapshot()).toBeNull();

    writeFileSync(credentialFile, 'fixture-oauth-one');
    service.recordPassiveUpdate(
      subscription(usageWindow(300, 10, reset(60_000))),
    );
    writeFileSync(credentialFile, 'fixture-oauth-two');
    const restarted = createService();
    expect(restarted.getSnapshot()).toBeNull();
    expect(service.getSnapshot()).toBeNull();
    restarted.onModuleDestroy();
  });

  test('stores fixed quota reasons and recovers after a successful turn', () => {
    service.recordQuotaFailure(
      'HTTP 429 insufficient_quota Authorization: Bearer fixture-sensitive-details',
    );
    expect(service.getSnapshot()).toMatchObject({
      source: 'quota_failure',
      status: 'exhausted',
      quota_error: 'quota exhausted',
    });
    const stored = readFileSync(join(directory, 'provider-usage.json'), 'utf8');
    expect(stored).not.toContain('Authorization');
    expect(stored).not.toContain('fixture-sensitive-details');
    service.recordPassiveUpdate(
      usageSnapshot('claude-code', 'api_key', {
        status: 'healthy',
        session_usage: sessionUsage(3, 4),
      }),
    );
    expect(service.getSnapshot()).toMatchObject({
      status: 'healthy',
      quota_error: null,
      balance: null,
    });
    service.recordQuotaFailure('HTTP 401 unauthorized');
    expect(service.getSnapshot()?.status).toBe('auth_required');
  });
});
