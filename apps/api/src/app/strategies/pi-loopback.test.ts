import { expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { writeMcpConfig } from '../config/mcp-config-writer';
import { PiStrategy } from './pi.strategy';
import { StrategyRegistryService } from './strategy-registry.service';

// Exercise the exact installed Pi CLI, including its real MCP stdio transport,
// against an isolated OpenAI-compatible endpoint. Never use developer credentials.
test('Pi runs a local tool, streams, resumes, forks and compacts offline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fibe-pi-loop-'));
  const config = join(root, 'config');
  mkdirSync(config);
  const original = { ...process.env };
  const calls: string[] = [];
  const questions: unknown[] = [];
  const model = 'fixture/team/nested:free';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json();
      if (new URL(request.url).pathname === '/api/local-tool-call') {
        questions.push(body);
        return Response.json({
          ok: true,
          result:
            body.tool === 'ask_user'
              ? { answer: 'turquoise' }
              : { confirmed: true },
        });
      }
      if (
        request.headers.get('authorization') !== 'Bearer local-key' ||
        body.model !== 'team/nested:free'
      )
        return new Response('Bad local model request', { status: 401 });
      calls.push(JSON.stringify(body));
      const ask = calls.length <= 2;
      const delta = ask
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'call_' + calls.length,
                type: 'function',
                function: {
                  name:
                    calls.length === 1
                      ? 'mcp__fibe_local__ask_user'
                      : 'mcp__fibe_local__confirm_action',
                  arguments: JSON.stringify(
                    calls.length === 1
                      ? { question: 'Color?' }
                      : { message: 'Proceed?' },
                  ),
                },
              },
            ],
          }
        : { content: 'Done ✓' };
      const chunks = [
        {
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', ...delta },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            { index: 0, delta: {}, finish_reason: ask ? 'tool_calls' : 'stop' },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 12,
            total_tokens: 132,
          },
        },
      ];
      return new Response(
        chunks
          .map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n')
          .join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  const data = (id: string) => ({
    getConversationId: () => id,
    getConversationDataDir: () => join(root, id),
    getDefaultConversationDataDir: () => join(root, 'shared'),
  });
  const registry = new StrategyRegistryService(data('default') as never);
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, {
      PATH:
        resolve(__dirname, '../../../../../node_modules/.bin') +
        ':' +
        original.PATH,
      HOME: root,
      SESSION_DIR: config,
      PI_OFFLINE: '1',
      AGENT_PROVIDER: 'pi',
      PI_TURN_TIMEOUT_MS: '15000',
    });
    writeFileSync(
      join(config, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: 'http://127.0.0.1:' + server.port + '/v1',
            api: 'openai-completions',
            apiKey: 'local-key',
            models: [
              { id: 'team/nested:free', contextWindow: 32768, maxTokens: 2048 },
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(config, 'settings.json'),
      JSON.stringify({
        retry: { enabled: false },
        compaction: { keepRecentTokens: 1, reserveTokens: 1024 },
      }),
    );
    writeMcpConfig({
      'fibe-local': {
        command: process.execPath,
        args: [resolve(__dirname, '../local-mcp/local-mcp.server.ts')],
        env: { PORT: String(server.port), CONVERSATION_ID: 'wrong' },
      },
    });
    const strategy = registry.resolveStrategy(data('source')) as PiStrategy;
    const skills = join(
      strategy.getWorkingDir(),
      '.agents/skills/fixture-skill',
    );
    mkdirSync(skills, { recursive: true });
    writeFileSync(
      join(skills, 'SKILL.md'),
      '---\nname: fixture-skill\ndescription: Check fixture behavior\n---\nExample',
    );
    writeFileSync(
      join(strategy.getWorkingDir(), 'AGENTS.md'),
      'PROJECT INSTRUCTION',
    );
    expect(await strategy.checkAuthStatus()).toBe(true);
    expect(await strategy.listModels()).toContain(model);
    const chunks: string[] = [];
    const tools: string[] = [];
    const usage: number[] = [];
    await strategy.executePromptStreaming(
      'first message',
      model,
      (c) => chunks.push(c),
      {
        onToolProgress: (t) => tools.push(t.status),
        onUsage: (u) => usage.push(u.outputTokens),
      },
      'TEST SYSTEM INSTRUCTION',
      { effort: 'max' },
    );
    expect(calls[0]).toContain('TEST SYSTEM INSTRUCTION');
    expect(calls[0]).toContain('PROJECT INSTRUCTION');
    expect(calls[0]).toContain('fixture-skill');
    expect(calls[0]).toContain('mcp__fibe_local__ask_user');
    expect(questions).toMatchObject([
      {
        conversationId: 'source',
        tool: 'ask_user',
        args: { question: 'Color?' },
      },
      {
        conversationId: 'source',
        tool: 'confirm_action',
        args: { message: 'Proceed?' },
      },
    ]);
    expect(calls[2]).toContain('confirmed');
    expect(calls[1]).toContain('turquoise');
    expect(chunks.join('')).toBe('Done ✓');
    expect(tools).toContain('completed');
    expect(usage).toEqual([36]);
    expect(strategy.sessionReady()).toBe(true);
    registry.stopConversationRuntime('source');
    const resumed = registry.resolveStrategy(data('source')) as PiStrategy;
    await resumed.executePromptStreaming(
      'second message',
      model,
      () => undefined,
    );
    expect(calls.at(-1)).toContain('first message');
    const fork = registry.resolveStrategy(data('fork')) as PiStrategy;
    fork.adoptSession(await resumed.forkSession(model));
    expect(fork.sessionReady()).toBe(true);
    await fork.executePromptStreaming('fork only', model, () => undefined);
    expect(calls.at(-1)).toContain('second message');
    expect(
      readFileSync(join(root, 'source', '.pi-session.jsonl'), 'utf8'),
    ).not.toContain('fork only');
    await fork.compactSession(model);
    expect(
      readFileSync(join(root, 'fork', '.pi-session.jsonl'), 'utf8'),
    ).toContain('"type":"compaction"');
  } finally {
    await registry.onModuleDestroy();
    server.stop(true);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, original);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
