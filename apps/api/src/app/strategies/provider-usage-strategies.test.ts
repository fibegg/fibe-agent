import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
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
import { claudeRateLimits } from './claude-provider-usage';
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

  test('Claude refresh uses auth status only and raw Anthropic keys keep a null balance', async () => {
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
    process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-key';
    expect(await strategy.refreshProviderUsage(cached)).toMatchObject({
      kind: 'api_key_usage',
      auth_mode: 'api_key',
      windows: [],
      balance: null,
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

  test('OpenRouter represents an uncapped free-tier key and uses available credits for a capped key', async () => {
    process.env.OPENROUTER_API_KEY = 'fixture-openrouter-key';
    let limit: number | null = null;
    globalThis.fetch = mock(async (url: string) =>
      url.endsWith('credits')
        ? Response.json({ data: { total_credits: 20, total_usage: 19 } })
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
      unlimited: true,
      remaining: null,
    });
    limit = 10;
    expect((await strategy.refreshProviderUsage(null)).balance).toMatchObject({
      unlimited: false,
      remaining: 1,
    });
  });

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
