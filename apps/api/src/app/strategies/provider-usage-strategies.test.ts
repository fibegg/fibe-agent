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
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeSdkStrategy } from './claude-sdk.strategy';
import {
  claudeRateLimitHeaders,
  claudeRateLimits,
} from './claude-provider-usage';
import { codexRateLimits, readCodexRollout } from './codex-provider-usage';
import { OpenaiCodexStrategy } from './openai-codex.strategy';
import { OpencodeStrategy } from './opencode.strategy';
import { GeminiStrategy } from './gemini.strategy';
import { CursorStrategy } from './cursor.strategy';
import { AntigravityStrategy } from './antigravity.strategy';
import { googleQuotaUsage } from './google-provider-usage';
import { _resetResolveClaudeCache } from './resolve-claude';
import { sessionUsage } from '../provider-usage/provider-usage.snapshot';

const future = 2_000_000_000;
const reset = '2033-05-18T03:33:20.000Z';

describe('provider usage adapter contracts', () => {
  let directory: string;
  let env: NodeJS.ProcessEnv;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'strategy-provider-usage-'));
    env = { ...process.env };
    for (const key of [
      'OPENAI_API_KEY',
      'CLAUDE_API_KEY',
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'CURSOR_API_KEY',
      'CURSOR_AUTH_TOKEN',
      'ANTIGRAVITY_HOME',
      'OPENCODE_CONFIG_CONTENT',
    ])
      delete process.env[key];
    process.env.SESSION_DIR = directory;
    process.env.CODEX_HOME = directory;
    process.env.CURSOR_CONFIG_HOME = directory;
  });

  afterEach(() => {
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env))
      if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    _resetResolveClaudeCache();
    rmSync(directory, { recursive: true, force: true });
  });

  function executable(name: string, script: string): string {
    const path = join(directory, name);
    writeFileSync(path, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
    return path;
  }

  test('Claude parses independently optional unified windows and the single-window fallback', () => {
    const weekly = claudeRateLimits({
      unifiedWindows: { seven_day: { utilization: 0.824, resetsAt: future } },
      overageStatus: 'allowed',
      isUsingOverage: true,
    });
    expect(weekly).toMatchObject({
      kind: 'subscription',
      using_overage: true,
      overage_status: 'allowed',
      windows: [
        {
          id: 'seven_day',
          used_percent: 82.4,
          remaining_percent: 17.6,
          resets_at: reset,
        },
      ],
    });
    const fiveHour = claudeRateLimits({
      unifiedWindows: { five_hour: { utilization: 0.32 } },
      rateLimitType: 'seven_day',
      utilization: 1,
      status: 'rejected',
      resetsAt: future,
    });
    expect(fiveHour?.windows).toMatchObject([
      { id: 'five_hour', used_percent: 32, resets_at: null },
      { id: 'seven_day', status: 'rejected', remaining_percent: 0 },
    ]);
    expect(
      claudeRateLimits({ rateLimitType: 'overage', utilization: 1 }),
    ).toBeNull();
  });

  test('Claude refresh probes unified rate-limit headers for OAuth tokens, falls back to auth status offline, and keeps raw Anthropic keys with a null balance', async () => {
    const requests = join(directory, 'claude-args.json');
    process.env.CLAUDE_PATH = executable(
      'claude',
      `
      require('node:fs').writeFileSync(${JSON.stringify(requests)}, JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }));
    `,
    );
    _resetResolveClaudeCache();
    const strategy = new ClaudeSdkStrategy();

    // 1. Offline / without stored OAuth token: preserves cached windows via auth status.
    const cached = claudeRateLimits({
      rateLimitType: 'five_hour',
      utilization: 0.4,
      resetsAt: future,
    });
    expect(await strategy.refreshProviderUsage(cached)).toMatchObject({
      plan_label: 'Claude Max',
      windows: cached?.windows,
    });
    expect(JSON.parse(readFileSync(requests, 'utf8'))).toEqual([
      'auth',
      'status',
    ]);

    // 2. Stored setup-token (`agent_token.txt`): probes Anthropic /v1/messages unified rate-limit headers (including 7d-only and 5h+7d accounts).
    writeFileSync(join(directory, 'agent_token.txt'), 'fixture-claude-oauth-token', {
      mode: 0o600,
    });
    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url: String(input), auth: headers.get('authorization') });
      return new Response(JSON.stringify({ id: 'msg_fixture' }), {
        status: 200,
        headers: {
          'anthropic-ratelimit-unified-5h-utilization': '0.58',
          'anthropic-ratelimit-unified-5h-reset': String(future),
          'anthropic-ratelimit-unified-5h-status': 'allowed',
          'anthropic-ratelimit-unified-7d-utilization': '0.96',
          'anthropic-ratelimit-unified-7d-reset': String(future),
          'anthropic-ratelimit-unified-7d-status': 'allowed_warning',
          'anthropic-ratelimit-unified-overage-status': 'rejected',
        },
      });
    }) as typeof fetch;

    const live = await strategy.refreshProviderUsage(null);
    expect(fetchCalls).toEqual([
      {
        url: 'https://api.anthropic.com/v1/messages',
        auth: 'Bearer fixture-claude-oauth-token',
      },
    ]);
    expect(live).toMatchObject({
      kind: 'subscription',
      auth_mode: 'oauth',
      plan_label: 'Claude Max',
      status: 'warning',
      primary_window_id: 'seven_day',
      overage_status: 'rejected',
      windows: [
        {
          id: 'five_hour',
          used_percent: 58,
          remaining_percent: 42,
          resets_at: reset,
          status: 'allowed',
        },
        {
          id: 'seven_day',
          used_percent: 96,
          remaining_percent: 4,
          resets_at: reset,
          status: 'allowed_warning',
        },
      ],
    });

    // 3. 7-day-only account header parsing (no 5h window header) + 429 quota exhaustion headers.
    const weeklyOnly = claudeRateLimitHeaders({
      'anthropic-ratelimit-unified-7d-utilization': '0.97',
      'anthropic-ratelimit-unified-7d-reset': String(future),
      'anthropic-ratelimit-unified-7d-status': 'allowed_warning',
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    });
    expect(weeklyOnly).toMatchObject({
      kind: 'subscription',
      primary_window_id: 'seven_day',
      status: 'warning',
      windows: [
        {
          id: 'seven_day',
          used_percent: 97,
          remaining_percent: 3,
          resets_at: reset,
        },
      ],
    });

    // 4. Raw Anthropic API keys keep a null balance and never invoke the OAuth probe or CLI.
    rmSync(requests);
    fetchCalls.length = 0;
    process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-key';
    expect(await strategy.refreshProviderUsage(cached)).toMatchObject({
      kind: 'api_key_usage',
      auth_mode: 'api_key',
      status: 'healthy',
      windows: [],
      balance: null,
    });
    expect(fetchCalls).toHaveLength(0);
    expect(() => readFileSync(requests)).toThrow();
  });

  test('Claude resets 95% utilization at the exact boundary and keeps the live weekly window', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(reset));
    const snapshot = claudeRateLimits({
      unifiedWindows: {
        five_hour: {
          utilization: 0.95,
          resetsAt: future,
          status: 'allowed_warning',
        },
        seven_day: { utilization: 0.25, resetsAt: future + 1 },
      },
    });
    expect(snapshot).toMatchObject({
      primary_window_id: 'seven_day',
      status: 'healthy',
      windows: [
        {
          id: 'five_hour',
          used_percent: 0,
          remaining_percent: 100,
          resets_at: null,
          status: 'allowed',
        },
        { id: 'seven_day', used_percent: 25, remaining_percent: 75 },
      ],
    });
    expect(
      claudeRateLimits({
        rateLimitType: 'seven_day',
        status: 'rejected',
        resetsAt: future - 1,
      }),
    ).toMatchObject({
      status: 'healthy',
      windows: [{ remaining_percent: 100, status: 'allowed' }],
    });
  });

  test('Codex duration classifies weekly primary, daily secondary, arbitrary windows and credits', () => {
    expect(
      codexRateLimits({
        primary: { window_minutes: 10080, used_percent: 86, resets_at: future },
        secondary: null,
        plan_type: 'self_serve_business_prolite',
        credits: { has_credits: true, balance: '3.50' },
      }),
    ).toMatchObject({
      plan_label: 'ChatGPT Business Pro Lite',
      windows: [
        {
          id: 'seven_day',
          window_seconds: 604800,
          used_percent: 86,
          resets_at: reset,
        },
      ],
      balance: { currency: 'USD', remaining: 3.5 },
    });
    expect(
      codexRateLimits({
        rateLimits: {
          primary: { windowDurationMins: 1440, usedPercent: 77 },
          secondary: { windowDurationMins: 720, usedPercent: 18 },
          credits: { unlimited: true },
        },
      }),
    ).toMatchObject({
      windows: [
        { id: 'daily', label: '24h' },
        { id: 'window_720m', label: '12h' },
      ],
      balance: { unlimited: true, remaining: null },
    });
    expect(
      codexRateLimits({ primary: { window_minutes: 360, used_percent: 150 } })
        .windows[0],
    ).toMatchObject({ id: 'five_hour', used_percent: 100 });
  });

  test('Codex rolls over a past 5h window and clamps the current weekly window', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(reset));
    expect(
      codexRateLimits({
        rateLimitsByLimitId: {
          codex: {
            primary: {
              windowDurationMins: 300,
              usedPercent: 95,
              resetsAt: future - 1,
            },
            secondary: {
              windowDurationMins: 10080,
              usedPercent: 101,
              resetsAt: future + 1,
            },
          },
        },
      }),
    ).toMatchObject({
      primary_window_id: 'seven_day',
      status: 'exhausted',
      windows: [
        {
          id: 'five_hour',
          used_percent: 0,
          remaining_percent: 100,
          resets_at: null,
        },
        {
          id: 'seven_day',
          used_percent: 100,
          remaining_percent: 0,
          status: 'rejected',
        },
      ],
    });
    expect(
      codexRateLimits({
        primary: { window_minutes: 300, used_percent: 95, resets_at: future },
        secondary: {
          window_minutes: 360,
          used_percent: -1,
          resets_at: future + 1,
        },
      }),
    ).toMatchObject({
      status: 'healthy',
      windows: [
        {
          id: 'five_hour',
          used_percent: 0,
          remaining_percent: 100,
          resets_at: new Date((future + 1) * 1000).toISOString(),
        },
      ],
    });
  });

  function rolloutFile(
    thread: string,
    timestamp: string,
    used: number,
  ): string {
    const dir = join(directory, 'sessions', '2026', '12', '09');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-12-09-${thread}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        timestamp,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { window_minutes: 10080, used_percent: used },
          },
          info: {
            total_token_usage: {
              input_tokens: 70,
              output_tokens: 11,
              cached_input_tokens: 42,
            },
            last_token_usage: {
              input_tokens: 7,
              output_tokens: 2,
              cached_input_tokens: 4,
            },
          },
        },
      }) + '\n{"incomplete"',
    );
    return path;
  }

  test('Codex uses the newest rollout and excludes rate and token records before credential replacement', () => {
    const previous = rolloutFile('older', '2026-12-09T14:00:00Z', 20);
    const latest = rolloutFile('newer', '2026-12-09T15:00:00Z', 83);
    utimesSync(previous, new Date(10_000), new Date(10_000));
    utimesSync(latest, new Date(20_000), new Date(20_000));
    const result = readCodexRollout(directory, 0);
    expect(result.limits?.windows[0]).toMatchObject({
      id: 'seven_day',
      used_percent: 83,
    });
    expect(result.total).toEqual(sessionUsage(70, 11, 42));
    expect(
      readCodexRollout(directory, 0, 'older').limits?.windows[0].used_percent,
    ).toBe(20);
    expect(
      readCodexRollout(directory, Date.parse('2026-12-09T16:00:00Z')),
    ).toMatchObject({
      limits: null,
      total: null,
      baseline: sessionUsage(70, 11, 42),
    });
  });

  test('Codex refresh uses initialize and account RPCs only, with rollout and API-key paths', async () => {
    const requests = join(directory, 'codex-requests.jsonl');
    process.env.CODEX_BIN = executable(
      'codex',
      `
      const fs = require('node:fs');
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { method, id } = JSON.parse(line);
        fs.appendFileSync(${JSON.stringify(requests)}, method + '\\n');
        if (id === undefined) return;
        const limits = { rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 32 } } };
        const account = { account: { type: 'chatgpt', planType: 'self_serve_business_prolite' } };
        const response = method === 'account/read' ? account : method === 'account/rateLimits/read' ? limits : {};
        console.log(JSON.stringify({ id, result: response }));
      });
    `,
    );
    const strategy = new OpenaiCodexStrategy();
    expect(await strategy.refreshProviderUsage(null)).toMatchObject({
      plan_label: 'ChatGPT Business Pro Lite',
      windows: [{ id: 'seven_day', used_percent: 32 }],
    });
    expect(readFileSync(requests, 'utf8').trim().split('\n')).toEqual([
      'initialize',
      'initialized',
      'account/rateLimits/read',
      'account/read',
    ]);

    process.env.CODEX_BIN = join(directory, 'missing-codex');
    rolloutFile('offline', new Date().toISOString(), 91);
    expect(await strategy.refreshProviderUsage(null)).toMatchObject({
      windows: [{ id: 'seven_day', used_percent: 91 }],
      session_usage: sessionUsage(70, 11, 42),
    });
    process.env.OPENAI_API_KEY = 'fixture-openai-key';
    expect(await strategy.refreshProviderUsage(null)).toMatchObject({
      kind: 'api_key_usage',
      windows: [],
      balance: null,
    });
  });

  test('OpenRouter queries both read-only endpoints and accepts a child key with forbidden credits', async () => {
    process.env.OPENROUTER_API_KEY = 'fixture-openrouter-key';
    const requests = mock(async (url: string, options: RequestInit) => {
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
      expect(options.signal).toBeInstanceOf(AbortSignal);
      if (url.endsWith('credits')) return new Response(null, { status: 403 });
      return Response.json({
        data: { limit: 20, usage: 18, limit_remaining: 2, is_free_tier: false },
      });
    });
    globalThis.fetch = requests as unknown as typeof fetch;
    expect(
      await new OpencodeStrategy().refreshProviderUsage(null),
    ).toMatchObject({
      kind: 'prepaid_balance',
      subprovider: 'openrouter',
      balance: { limit: 20, used: 18, remaining: 2, unlimited: false },
    });
    expect(requests.mock.calls.map(([url]) => url)).toEqual([
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/credits',
    ]);
  });

  test('OpenRouter can use the capped key when reading the wallet body times out', async () => {
    process.env.OPENROUTER_API_KEY = 'fixture-openrouter-key';
    const controller = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(
      controller.signal,
    );
    try {
      globalThis.fetch = mock(async (url: string, { signal }: RequestInit) => {
        if (url.endsWith('/key'))
          return Response.json({ data: { limit: 10, usage: 8 } });
        return {
          ok: true,
          json: () =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
              controller.abort();
            }),
        };
      }) as unknown as typeof fetch;
      const snapshot = await new OpencodeStrategy().refreshProviderUsage(null);
      expect(timeout).toHaveBeenCalledTimes(2);
      expect(timeout).toHaveBeenCalledWith(4500);
      expect(snapshot.balance).toMatchObject({
        remaining: 2,
        unlimited: false,
      });
    } finally {
      timeout.mockRestore();
    }
  });

  test('OpenRouter displays prepaid funds for uncapped keys and keeps the free-tier flag', async () => {
    process.env.OPENROUTER_API_KEY = 'fixture-openrouter-key';
    let limit: number | null = null;
    let walletUsage = 19;
    globalThis.fetch = mock(async (url: string) =>
      url.endsWith('credits')
        ? Response.json({
            data: { total_credits: 20, total_usage: walletUsage },
          })
        : Response.json({
            data: {
              limit,
              limit_remaining: limit,
              is_free_tier: limit === null,
            },
          }),
    ) as unknown as typeof fetch;
    const strategy = new OpencodeStrategy();
    expect((await strategy.refreshProviderUsage(null)).balance).toMatchObject({
      is_free_tier: true,
      unlimited: false,
      limit: null,
      remaining: 1,
    });
    walletUsage = 20;
    expect(await strategy.refreshProviderUsage(null)).toMatchObject({
      status: 'exhausted',
      balance: { unlimited: false, remaining: 0 },
    });
    limit = 10;
    walletUsage = 19;
    expect((await strategy.refreshProviderUsage(null)).balance).toMatchObject({
      unlimited: false,
      remaining: 1,
    });
  });

  test.each([
    [
      { limit: null, usage: 8, limit_remaining: null },
      null,
      { unlimited: true, remaining: null },
    ],
    [{ limit: 10, usage: 8 }, null, { limit: 10, used: 8, remaining: 2 }],
    [{ limit: 10, usage: 12 }, null, { limit: 10, used: 12, remaining: 0 }],
    [
      null,
      { total_credits: 10, total_usage: 4 },
      { unlimited: false, remaining: 6 },
    ],
    [
      { limit: 'Infinity', usage: 'NaN' },
      { total_credits: 10, total_usage: 4 },
      { limit: null, used: 4, remaining: 6 },
    ],
    [
      { limit: 'NaN', usage: 'Infinity', limit_remaining: 'Infinity' },
      { total_credits: 'Infinity', total_usage: 'NaN' },
      null,
    ],
  ])(
    'OpenRouter normalizes key %j and wallet %j',
    async (key, credits, balance) => {
      process.env.OPENROUTER_API_KEY = 'fixture-openrouter-key';
      globalThis.fetch = mock(async (url: string) => {
        const data = url.endsWith('/key') ? key : credits;
        return data
          ? Response.json({ data })
          : new Response(null, { status: 403 });
      }) as unknown as typeof fetch;
      const snapshot = await new OpencodeStrategy().refreshProviderUsage(null);
      if (balance) expect(snapshot.balance).toMatchObject(balance);
      else expect(snapshot.balance).toBeNull();
    },
  );

  test('OpenCode refresh selects the configured model and keeps custom endpoint credentials local', async () => {
    process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-key';
    process.env.DEEPSEEK_API_KEY = 'fixture-deepseek-key';
    const probe = mock(async () =>
      Response.json({
        balance_infos: [{ currency: 'USD', total_balance: '4.20' }],
      }),
    );
    globalThis.fetch = probe as unknown as typeof fetch;
    const strategy = new OpencodeStrategy();
    expect(
      await strategy.refreshProviderUsage(null, {
        model: 'deepseek/deepseek-chat',
      }),
    ).toMatchObject({ subprovider: 'deepseek', kind: 'prepaid_balance' });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider: { deepseek: { options: { baseURL: 'https://proxy.example' } } },
    });
    expect(
      await strategy.refreshProviderUsage(null, {
        model: 'deepseek/deepseek-chat',
      }),
    ).toMatchObject({
      subprovider: 'deepseek',
      kind: 'api_key_usage',
      balance: null,
      status: 'healthy',
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  test('DeepSeek keeps CNY amounts in CNY and prefers USD when both balances are funded', async () => {
    process.env.DEEPSEEK_API_KEY = 'fixture-deepseek-key';
    let usd = '0';
    globalThis.fetch = mock(async (url: string, options: RequestInit) => {
      expect(url).toBe('https://api.deepseek.com/user/balance');
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
      return Response.json({
        balance_infos: [
          {
            currency: 'CNY',
            total_balance: '12.25',
            granted_balance: '2.25',
            topped_up_balance: '10',
          },
          { currency: 'USD', total_balance: usd },
        ],
      });
    }) as unknown as typeof fetch;
    const strategy = new OpencodeStrategy();
    expect((await strategy.refreshProviderUsage(null)).balance).toMatchObject({
      currency: 'CNY',
      remaining: 12.25,
      granted: 2.25,
      topped_up: 10,
    });
    usd = '5.10';
    expect((await strategy.refreshProviderUsage(null)).balance).toMatchObject({
      currency: 'USD',
      remaining: 5.1,
    });
  });

  test.each([
    [false, [{ currency: 'CNY', total_balance: '4.20' }], 'CNY', 4.2],
    [true, [{ currency: 'USD', total_balance: '0' }], 'USD', 0],
    [false, [], null, null],
  ] as const)(
    'DeepSeek reports exhausted for availability %s and balances %j',
    async (is_available, balance_infos, currency, remaining) => {
      process.env.DEEPSEEK_API_KEY = 'fixture-deepseek-key';
      globalThis.fetch = mock(async () =>
        Response.json({ is_available, balance_infos }),
      ) as unknown as typeof fetch;
      const snapshot = await new OpencodeStrategy().refreshProviderUsage(null);
      expect(snapshot.status).toBe('exhausted');
      if (currency)
        expect(snapshot.balance).toMatchObject({
          currency,
          remaining,
          is_available,
        });
      else expect(snapshot.balance).toBeNull();
    },
  );

  test('wallet probes discard errors and response text containing credentials', async () => {
    const key = 'fixture-opaque-deepseek-key';
    const privateText = `Authorization: Bearer ${key}`;
    process.env.DEEPSEEK_API_KEY = key;
    const probe = mock(async () => new Response(privateText, { status: 401 }));
    globalThis.fetch = probe as unknown as typeof fetch;
    const strategy = new OpencodeStrategy();
    const rejected = await strategy.refreshProviderUsage(null);
    expect(rejected).toMatchObject({
      status: 'auth_required',
      quota_error: null,
    });
    probe.mockImplementation(async () => {
      throw new Error(privateText);
    });
    const failed = await strategy.refreshProviderUsage(null);
    expect(failed).toMatchObject({ status: 'unknown', quota_error: null });
    for (const result of [rejected, failed]) {
      expect(JSON.stringify(result)).not.toContain('Authorization');
      expect(JSON.stringify(result)).not.toContain(key);
    }
  });

  test.each([
    'anthropic',
    'openai',
    'gemini',
    'custom-anthropic',
    'custom-openai-compatible',
    'custom-gemini',
  ])(
    'OpenCode refresh for %s does not send its key to a balance endpoint',
    async (provider) => {
      const probe = mock(async () => new Response(null, { status: 403 }));
      globalThis.fetch = probe as unknown as typeof fetch;
      writeFileSync(
        join(directory, 'auth.json'),
        JSON.stringify({ api_key: 'fixture-key', provider }),
      );
      expect(
        await new OpencodeStrategy().refreshProviderUsage(null),
      ).toMatchObject({
        subprovider: provider,
        kind: 'api_key_usage',
        balance: null,
        status: 'healthy',
      });
      expect(probe).not.toHaveBeenCalled();
    },
  );

  test('Antigravity only invokes the usage subcommand, with an isolated home and defensive fallback', async () => {
    const calls = join(directory, 'agy-calls.json');
    process.env.ANTIGRAVITY_BIN = executable(
      'agy',
      `
      require('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), isolated: process.env.HOME !== ${JSON.stringify(process.env.HOME)} }));
      console.log(JSON.stringify({ tier: 'Google AI Pro', buckets: [
        { window_minutes: 300, remainingFraction: 0.12, resetsAt: ${future} },
        { window_id: 'seven_day', usedPercent: 25 }, { remainingFraction: 'invalid' },
      ] }));
    `,
    );
    const strategy = new AntigravityStrategy();
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      plan_label: 'Google AI Pro',
      windows: [
        { id: 'five_hour', used_percent: 88, resets_at: reset },
        { id: 'seven_day', used_percent: 25 },
      ],
    });
    expect(JSON.parse(readFileSync(calls, 'utf8'))).toEqual({
      args: ['usage', '--json'],
      isolated: true,
    });
    process.env.ANTIGRAVITY_BIN = join(directory, 'missing-agy');
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'status_only',
      windows: [],
    });
  });

  test('Gemini sends only a quota probe for valid OAuth and degrades for expired OAuth or missing endpoint', async () => {
    const quota = mock(async (url: string, options: RequestInit) => {
      expect(url).toBe(
        'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
      );
      expect(options).toMatchObject({
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({ project: 'fixture-project' }),
      });
      return Response.json({
        buckets: [
          { remainingFraction: 0.5 },
          { remainingFraction: 0.1, resetTime: reset },
        ],
      });
    });
    globalThis.fetch = quota as unknown as typeof fetch;
    const strategy = new GeminiStrategy();
    const path = join(directory, 'oauth_creds.json');
    const write = (expiry: number) =>
      writeFileSync(
        path,
        JSON.stringify({
          access_token: 'fixture-google-token',
          expiry_date: expiry,
          project_id: 'fixture-project',
        }),
      );
    write(0);
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'status_only',
      windows: [],
    });
    expect(quota).not.toHaveBeenCalled();
    write(Date.now() + 60_000);
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'subscription',
      windows: [{ id: 'daily', used_percent: 90, resets_at: reset }],
    });
    quota.mockImplementation(async () => new Response(null, { status: 403 }));
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'status_only',
      windows: [],
    });
    process.env.GEMINI_API_KEY = 'fixture-gemini-key';
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'api_key_usage',
      balance: null,
    });
    expect(quota).toHaveBeenCalledTimes(2);
  });

  test('Google bucket parsing ignores malformed durations and amounts', () => {
    expect(
      googleQuotaUsage(
        {
          buckets: [
            { limit: 0, remainingAmount: 0 },
            { usedPercent: 101, windowMinutes: 0 },
          ],
        },
        'antigravity',
      ),
    ).toMatchObject({ kind: 'status_only', windows: [] });
  });

  test('Cursor refresh classifies unauthenticated and raw key states without a turn', async () => {
    process.env.CURSOR_AGENT_BIN = executable(
      'cursor-agent',
      'console.log(JSON.stringify({ isAuthenticated: false }));',
    );
    const strategy = new CursorStrategy();
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'status_only',
      status: 'auth_required',
    });
    process.env.CURSOR_API_KEY = 'fixture-cursor-key';
    expect(await strategy.refreshProviderUsage()).toMatchObject({
      kind: 'api_key_usage',
      auth_mode: 'api_key',
      balance: null,
      status: 'healthy',
    });
  });
});
