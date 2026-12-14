import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeSdkStrategy } from './claude-sdk.strategy';
import { resolveLocalMcpLaunch } from '../local-mcp/local-mcp-launch';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

function makeStrategy(
  useApiTokenMode = false,
  dataDir?: string,
  defaultDataDir?: string,
  conversationId = 'conv-123',
): ClaudeSdkStrategy {
  const provider = dataDir
    ? {
        getConversationDataDir: () => dataDir,
        ...(defaultDataDir
          ? { getDefaultConversationDataDir: () => defaultDataDir }
          : {}),
        getConversationId: () => conversationId,
      }
    : undefined;
  return new ClaudeSdkStrategy(useApiTokenMode, provider as never);
}

function freshState() {
  return {
    inThinking: false,
    currentToolBlock: null as { name?: string; inputStr: string } | null,
    usage: null as { inputTokens: number; outputTokens: number } | null,
    emittedVisibleOutput: false,
    emittedTextDelta: false,
    errorText: '',
    sessionId: null as string | null,
  };
}

function readApiPackageJson(): {
  name?: string;
  dependencies?: Record<string, string>;
} {
  for (const path of [
    join(process.cwd(), 'package.json'),
    join(process.cwd(), 'apps/api/package.json'),
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        name?: string;
        dependencies?: Record<string, string>;
      };
      if (parsed.name === '@fibe.gg/api') return parsed;
    } catch {
      /* keep looking; tests may run from the workspace root or apps/api */
    }
  }
  throw new Error('Unable to locate apps/api/package.json');
}

// Access private handleSdkMessage and handleStreamEvent via casting.
function handleMsg(
  strategy: ClaudeSdkStrategy,
  message: SDKMessage,
  state: ReturnType<typeof freshState>,
  onChunk: (c: string) => void,
  callbacks?: Parameters<ClaudeSdkStrategy['executePromptStreaming']>[3],
) {
  (
    strategy as unknown as {
      handleSdkMessage: (
        m: SDKMessage,
        s: typeof state,
        cb: (c: string) => void,
        cbs?: typeof callbacks,
      ) => void;
    }
  ).handleSdkMessage(message, state, onChunk, callbacks);
}

function handleEvent(
  strategy: ClaudeSdkStrategy,
  rawEvent: unknown,
  state: ReturnType<typeof freshState>,
  onChunk: (c: string) => void,
  callbacks?: Parameters<ClaudeSdkStrategy['executePromptStreaming']>[3],
) {
  (
    strategy as unknown as {
      handleStreamEvent: (
        e: unknown,
        s: typeof state,
        cb: (c: string) => void,
        cbs?: typeof callbacks,
      ) => void;
    }
  ).handleStreamEvent(rawEvent, state, onChunk, callbacks);
}

describe('ClaudeSdkStrategy › runtime packaging', () => {
  test('declares the Claude agent SDK as an API runtime dependency', () => {
    const pkg = readApiPackageJson();
    const rootPkg = JSON.parse(
      readFileSync(
        join(import.meta.dir, '../../../../..', 'package.json'),
        'utf8',
      ),
    );
    const version = pkg.dependencies?.['@anthropic-ai/claude-agent-sdk'];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version).toBe(
      rootPkg.dependencies['@anthropic-ai/claude-agent-sdk'],
    );
  });
});

describe('ClaudeSdkStrategy › handleSdkMessage', () => {
  let strategy: ClaudeSdkStrategy;
  let state: ReturnType<typeof freshState>;
  let chunks: string[];

  beforeEach(() => {
    strategy = makeStrategy();
    state = freshState();
    chunks = [];
  });

  test('extracts session_id from any message that carries one', () => {
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: 'sess-abc',
        message: { role: 'assistant', content: [] },
      } as unknown as SDKMessage,
      state,
      () => undefined,
    );
    expect(state.sessionId).toBe('sess-abc');
  });

  test('ignores blank session_id strings', () => {
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: '   ',
        message: { role: 'assistant', content: [] },
      } as unknown as SDKMessage,
      state,
      () => undefined,
    );
    expect(state.sessionId).toBeNull();
  });

  test('assistant message with text content emits chunk when no text delta was seen', () => {
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hello world' }],
        },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toEqual(['Hello world']);
    expect(state.emittedVisibleOutput).toBe(true);
  });

  test('assistant snapshot is suppressed when text_delta already emitted', () => {
    state.emittedTextDelta = true;
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'duplicate' }],
        },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toHaveLength(0);
  });

  test('assistant message with error text accumulates errorText', () => {
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: 's1',
        error: 'Something went wrong',
        message: { role: 'assistant', content: [] },
      } as unknown as SDKMessage,
      state,
      () => undefined,
    );
    expect(state.errorText).toBe('Something went wrong');
  });

  test('multiple errors are newline-separated', () => {
    state.errorText = 'First error';
    handleMsg(
      strategy,
      {
        type: 'assistant',
        session_id: 's1',
        error: 'Second error',
        message: { role: 'assistant', content: [] },
      } as unknown as SDKMessage,
      state,
      () => undefined,
    );
    expect(state.errorText).toBe('First error\nSecond error');
  });

  test('result message fires onUsage callback', () => {
    const usages: unknown[] = [];
    handleMsg(
      strategy,
      {
        type: 'result',
        session_id: 's1',
        subtype: 'success',
        is_error: false,
        result: 'output',
        usage: { input_tokens: 10, output_tokens: 20 },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
      { onUsage: (u) => usages.push(u) },
    );
    expect(usages).toHaveLength(1);
    expect((usages[0] as { inputTokens: number }).inputTokens).toBe(10);
  });

  test('emits subscription limits and reports raw API-key turn accounting with no balance', () => {
    const snapshots: unknown[] = [];
    const callbacks = { onProviderUsage: (value: unknown) => snapshots.push(value) };
    const previousKey = process.env.ANTHROPIC_API_KEY;
    try {
      delete process.env.ANTHROPIC_API_KEY;
      handleMsg(strategy, {
        type: 'rate_limit_event', rate_limit_info: {
          rateLimitType: 'five_hour', utilization: 0.8, status: 'allowed_warning',
        },
      } as SDKMessage, state, () => undefined, callbacks);
      process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-key';
      handleMsg(strategy, {
        type: 'result', subtype: 'success', is_error: false, result: 'ok',
        usage: { input_tokens: 17, output_tokens: 3, cache_read_input_tokens: 8 }, total_cost_usd: 0.032,
      } as SDKMessage, state, () => undefined, callbacks);
      expect(snapshots).toMatchObject([
        { kind: 'subscription', windows: [{ remaining_percent: 20 }] },
        { kind: 'api_key_usage', balance: null, session_usage: {
          input_tokens: 17, output_tokens: 3, cached_input_tokens: 8, total_cost_usd: 0.032,
        } },
      ]);
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    }
  });

  test('result message emits result text when no text delta was seen', () => {
    handleMsg(
      strategy,
      {
        type: 'result',
        session_id: 's1',
        subtype: 'success',
        is_error: false,
        result: 'Only output',
        usage: { input_tokens: 1, output_tokens: 2 },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toEqual(['Only output']);
    expect(state.emittedVisibleOutput).toBe(true);
  });

  test('result message does not re-emit when text_delta was already seen', () => {
    state.emittedVisibleOutput = true;
    handleMsg(
      strategy,
      {
        type: 'result',
        session_id: 's1',
        subtype: 'success',
        is_error: false,
        result: 'Already shown',
        usage: { input_tokens: 1, output_tokens: 2 },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toHaveLength(0);
  });

  test('is_error result accumulates errorText', () => {
    handleMsg(
      strategy,
      {
        type: 'result',
        session_id: 's1',
        subtype: 'error',
        is_error: true,
        errors: ['Tool failed', 'Timeout'],
      } as unknown as SDKMessage,
      state,
      () => undefined,
    );
    expect(state.errorText).toContain('Tool failed');
    expect(state.errorText).toContain('Timeout');
  });

  test('only-hidden-thinking followed by result emits result text', () => {
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'internal reasoning' },
      },
      state,
      (c) => chunks.push(c),
    );
    expect(state.emittedVisibleOutput).toBe(false);

    handleMsg(
      strategy,
      {
        type: 'result',
        session_id: 's1',
        subtype: 'success',
        is_error: false,
        result: 'Visible answer',
        usage: { input_tokens: 5, output_tokens: 3 },
      } as unknown as SDKMessage,
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toEqual(['Visible answer']);
  });
});

describe('ClaudeSdkStrategy › handleStreamEvent', () => {
  let strategy: ClaudeSdkStrategy;
  let state: ReturnType<typeof freshState>;
  let chunks: string[];

  beforeEach(() => {
    strategy = makeStrategy();
    state = freshState();
    chunks = [];
  });

  test('text_delta emits visible chunk and sets flags', () => {
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'streaming text' },
      },
      state,
      (c) => chunks.push(c),
    );
    expect(chunks).toEqual(['streaming text']);
    expect(state.emittedVisibleOutput).toBe(true);
    expect(state.emittedTextDelta).toBe(true);
  });

  test('text_delta after thinking closes reasoning and emits chunk', () => {
    const events: string[] = [];
    state.inThinking = true;
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'answer' },
      },
      state,
      (c) => chunks.push(c),
      {
        onReasoningEnd: () => events.push('end'),
      },
    );
    expect(events).toEqual(['end']);
    expect(state.inThinking).toBe(false);
    expect(chunks).toEqual(['answer']);
  });

  test('thinking_delta fires onReasoningStart once and onReasoningChunk each time', () => {
    const starts: number[] = [];
    const reasoningChunks: string[] = [];
    const cb = {
      onReasoningStart: () => starts.push(1),
      onReasoningChunk: (t: string) => reasoningChunks.push(t),
    };
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'part A' },
      },
      state,
      () => undefined,
      cb,
    );
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'part B' },
      },
      state,
      () => undefined,
      cb,
    );
    expect(starts).toHaveLength(1); // Only called once on first chunk
    expect(reasoningChunks).toEqual(['part A', 'part B']);
    expect(state.inThinking).toBe(true);
  });

  test('content_block_start tool_use creates currentToolBlock', () => {
    handleEvent(
      strategy,
      {
        type: 'content_block_start',
        content_block: { type: 'tool_use', name: 'bash' },
      },
      state,
      () => undefined,
    );
    expect(state.currentToolBlock).toEqual({ name: 'bash', inputStr: '' });
  });

  test('input_json_delta accumulates into currentToolBlock.inputStr', () => {
    state.currentToolBlock = { name: 'bash', inputStr: '' };
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: '{"cmd"' },
      },
      state,
      () => undefined,
    );
    handleEvent(
      strategy,
      {
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: ':"ls"}' },
      },
      state,
      () => undefined,
    );
    expect(state.currentToolBlock.inputStr).toBe('{"cmd":"ls"}');
  });

  test('content_block_stop with tool fires onTool with parsed input and clears block', () => {
    state.currentToolBlock = { name: 'bash', inputStr: '{"command":"ls -la"}' };
    const toolEvents: unknown[] = [];
    handleEvent(
      strategy,
      { type: 'content_block_stop' },
      state,
      () => undefined,
      {
        onTool: (e) => toolEvents.push(e),
      },
    );
    expect(toolEvents).toHaveLength(1);
    expect(state.currentToolBlock).toBeNull();
  });

  test('content_block_stop with malformed JSON still fires onTool (no input)', () => {
    state.currentToolBlock = { name: 'bash', inputStr: 'not json' };
    const toolEvents: unknown[] = [];
    handleEvent(
      strategy,
      { type: 'content_block_stop' },
      state,
      () => undefined,
      {
        onTool: (e) => toolEvents.push(e),
      },
    );
    expect(toolEvents).toHaveLength(1);
  });

  test('content_block_stop while inThinking fires onReasoningEnd', () => {
    state.inThinking = true;
    const events: string[] = [];
    handleEvent(
      strategy,
      { type: 'content_block_stop' },
      state,
      () => undefined,
      {
        onReasoningEnd: () => events.push('end'),
      },
    );
    expect(events).toEqual(['end']);
    expect(state.inThinking).toBe(false);
  });

  test('message_start sets usage from event', () => {
    handleEvent(
      strategy,
      {
        type: 'message_start',
        message: { usage: { input_tokens: 15, output_tokens: 0 } },
      },
      state,
      () => undefined,
    );
    expect(state.usage?.inputTokens).toBe(15);
  });

  test('message_stop fires onUsage when usage is set', () => {
    state.usage = { inputTokens: 10, outputTokens: 5 };
    const usages: unknown[] = [];
    handleEvent(strategy, { type: 'message_stop' }, state, () => undefined, {
      onUsage: (u) => usages.push(u),
    });
    expect(usages).toHaveLength(1);
  });

  test('ignores null/non-object raw events', () => {
    expect(() =>
      handleEvent(strategy, null, state, () => undefined),
    ).not.toThrow();
    expect(() =>
      handleEvent(strategy, 'string', state, () => undefined),
    ).not.toThrow();
    expect(() =>
      handleEvent(strategy, 42, state, () => undefined),
    ).not.toThrow();
  });
});

describe('ClaudeSdkStrategy › session marker', () => {
  let tmpDir: string;
  let strategy: ClaudeSdkStrategy;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-marker-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function readMarker(
    s: ClaudeSdkStrategy,
    workspaceDir: string,
  ): string | null {
    return (
      s as unknown as { readSessionMarker: (d: string) => string | null }
    ).readSessionMarker(workspaceDir);
  }

  function writeMarker(
    s: ClaudeSdkStrategy,
    workspaceDir: string,
    id: string,
  ): void {
    (
      s as unknown as { writeSessionMarker: (d: string, id: string) => void }
    ).writeSessionMarker(workspaceDir, id);
  }

  test('readSessionMarker returns null when no conversationDataDir is set', () => {
    strategy = makeStrategy(); // no dataDir
    expect(readMarker(strategy, tmpDir)).toBeNull();
  });

  test('readSessionMarker returns null when marker file does not exist', () => {
    strategy = makeStrategy(false, tmpDir);
    expect(readMarker(strategy, tmpDir)).toBeNull();
  });

  test('readSessionMarker returns the stored session ID', () => {
    strategy = makeStrategy(false, tmpDir);
    writeMarker(strategy, tmpDir, 'my-session-123');
    expect(readMarker(strategy, tmpDir)).toBe('my-session-123');
  });

  test('readSessionMarker returns null for empty marker file', () => {
    strategy = makeStrategy(false, tmpDir);
    writeFileSync(join(tmpDir, '.claude_session'), '   ');
    expect(readMarker(strategy, tmpDir)).toBeNull();
  });

  test('writeSessionMarker does nothing when no conversationDataDir', () => {
    strategy = makeStrategy(); // no dataDir
    expect(() => writeMarker(strategy, tmpDir, 'sid')).not.toThrow();
    expect(readMarker(strategy, tmpDir)).toBeNull();
  });
});

describe('ClaudeSdkStrategy › executePromptStreaming turns', () => {
  let tmpDir: string;
  let queryCalls: Array<{
    prompt: AsyncIterable<unknown>;
    options: {
      resume?: string;
      sessionId?: string;
      env?: Record<string, string | undefined>;
      model?: string;
      effort?: string;
      mcpServers?: Record<string, { env?: Record<string, string> }>;
    };
  }>;
  let closedCalls: number[];
  let receivedPrompts: string[];
  let failResumedSessionOnce: boolean;
  let hangBeforeFirstEvent: boolean;
  let omitResult: boolean;
  let abortAfterText: boolean;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-turns-'));
    queryCalls = [];
    closedCalls = [];
    receivedPrompts = [];
    failResumedSessionOnce = false;
    hangBeforeFirstEvent = false;
    omitResult = false;
    abortAfterText = false;
    (
      ClaudeSdkStrategy as unknown as { records: Map<string, unknown> }
    ).records.clear();
    mock.module('@anthropic-ai/claude-agent-sdk', () => ({
      forkSession: async (id: string) => ({sessionId: id + '-fork'}),
      query: ({
        prompt,
        options,
      }: {
        prompt: AsyncIterable<unknown>;
        options: {
          resume?: string;
          sessionId?: string;
          env?: Record<string, string | undefined>;
          model?: string;
          effort?: string;
          mcpServers?: Record<string, { env?: Record<string, string> }>;
        };
      }) => {
        const callIndex = queryCalls.length;
        queryCalls.push({ prompt, options });
        const iterator = (async function* () {
          const input = prompt[Symbol.asyncIterator]();
          const turn = await input.next();
          const text = JSON.stringify(turn.value ?? {});
          receivedPrompts.push(text);
          if (failResumedSessionOnce && options.resume) {
            failResumedSessionOnce = false;
            yield {
              type: 'result',
              session_id: options.resume,
              subtype: 'error',
              is_error: true,
              errors: ['pty_exited: code=1'],
              result: 'pty_exited: code=1',
            };
            return;
          }
          if (hangBeforeFirstEvent) {
            await new Promise<never>(() => {
              /* never resolves */
            });
            return;
          }
          if (text.includes('/compact')) yield { type: 'system', subtype: 'compact_boundary' };
          if (text.includes('role probe')) {
            yield { type: 'assistant', message: { content: [
              { type: 'tool_use', id: 'todo', name: 'TaskCreate', input: { subject: 'Verify' } },
              { type: 'tool_use', id: 'agent', name: 'Agent', input: { subagent_type: 'Explore' } },
            ] } };
            yield { type: 'user', tool_use_result: {task: {id:'7'}}, message: { content: [
              { type: 'tool_result', tool_use_id: 'todo', content: 'ok' },
            ] } };
            yield { type: 'assistant', parent_tool_use_id: 'agent', message: { content: [
              { type: 'text', text: 'child answer' },
              { type: 'tool_use', id: 'nested', name: 'TodoWrite', input: { todos: [] } },
            ] } };
            yield { type: 'assistant', message: { content: [
              { type: 'tool_use', id: 'update', name: 'TaskUpdate', input: { taskId:'7',status:'completed' } },
            ] } };
            yield { type: 'user', message: { content: [
              { type: 'tool_result', tool_use_id: 'update', content: 'ok' },
            ] } };
          }
          if (text.includes('show progress')) {
            yield { type: 'assistant', parent_tool_use_id: 'agent', message: { content: [
              { type: 'tool_use', id: 'list', name: 'TodoWrite', input: { todos: [{ content: 'Test', status: 'in_progress' }] } },
              { type: 'tool_use', id: 'cmd', name: 'Bash', input: { command: 'npm test' } },
            ] } };
            yield { type: 'user', message: { content: [
              { type: 'tool_result', tool_use_id: 'cmd', is_error: true, content: 'test failed' },
            ] } };
          }
          yield {
            type: 'assistant',
            session_id: `session-${callIndex}`,
            message: {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: `answer-${callIndex}:${text.includes('second turn') ? 'second' : 'first'}`,
                },
              ],
            },
          };
          if (abortAfterText) {
            const abort = new Error('AbortError');
            abort.name = 'AbortError';
            throw abort;
          }
          if (omitResult) return;
          yield {
            type: 'result',
            session_id: `session-${callIndex}`,
            subtype: 'success',
            is_error: false,
            result: '',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        })();
        return {
          [Symbol.asyncIterator]: () => iterator,
          interrupt: async () => undefined,
          close: () => {
            closedCalls.push(callIndex);
          },
          supportedModels: async () => [
            { value: 'sonnet' },
            { value: 'opus' },
            { value: 'sonnet' },
          ],
          setModel: async () => undefined,
        };
      },
    }));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.AGENT_PASSWORD;
    delete process.env.CONVERSATION_ID;
    delete process.env.PORT;
    delete process.env.SESSION_DIR;
    delete process.env.CLAUDE_SDK_EVENT_TIMEOUT_MS;
    (
      ClaudeSdkStrategy as unknown as { records: Map<string, unknown> }
    ).records.clear();
  });

  test('answers Claude questions in bypass mode and compacts without redirecting the source to its fork', async () => {
    const strategy = makeStrategy(false, tmpDir);
    await strategy.executePromptStreaming('hello', '', () => undefined, { askQuestions: async () => [['Tests','Lint']] });
    const options = queryCalls[0].options as import('@anthropic-ai/claude-agent-sdk').Options;
    const input = {questions:[{question:'Checks?', multiSelect:true, options:[{label:'Tests'},{label:'Lint'}]}]};
    const result = await options.canUseTool?.('AskUserQuestion', input, {signal:new AbortController().signal, toolUseID:'q'});
    expect(result).toMatchObject({behavior:'allow',updatedInput:{answers:{'Checks?':'Tests, Lint'}}});
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(options.disallowedTools).toBeUndefined();
    expect(options.hooks).toBeUndefined();
    expect(await strategy.forkSession()).toBe('session-0-fork');
    await strategy.compactSession('');
    expect(queryCalls[1].options.resume).toBe('session-0');
    expect(receivedPrompts.at(-1)).toContain('/compact');
  });

  test('applies role models without leaking child answers or replacing the main task list', async () => {
    const previous = process.env.SUBAGENT_MODELS;
    try {
      process.env.SUBAGENT_MODELS = '{"Explore":"haiku"}';
      const plans: unknown[] = [];
      const tools: unknown[] = [];
      const chunks: string[] = [];
      await makeStrategy(false, tmpDir).executePromptStreaming('role probe', 'opus', chunk => chunks.push(chunk), {
        onPlan: plan => plans.push(plan), onToolProgress: tool => tools.push(tool),
      });
      const options = queryCalls[0].options as import('@anthropic-ai/claude-agent-sdk').Options;
      expect(options.permissionMode).toBe('bypassPermissions');
      expect(options.model).toBe('opus');
      const hook = options.hooks?.PreToolUse?.[0].hooks[0];
      expect(await hook?.({ hook_event_name:'PreToolUse', tool_name:'Agent',
        tool_input:{subagent_type:'Explore',prompt:'read'} } as never, 'agent', {signal:new AbortController().signal}))
        .toEqual({hookSpecificOutput:{hookEventName:'PreToolUse', updatedInput:{subagent_type:'Explore',prompt:'read',model:'haiku'}}});
      expect(tools[1]).toMatchObject({role:'Explore',model:'haiku'});
      expect(chunks.join('')).not.toContain('child answer');
      expect(plans).toEqual([[{content:'Verify',status:'pending'}],[{content:'Verify',status:'completed'}]]);
    } finally {
      if (previous === undefined) delete process.env.SUBAGENT_MODELS;
      else process.env.SUBAGENT_MODELS = previous;
    }
  });

  test('tracks Claude todos and nested tool results with bypass permissions', async () => {
    const strategy = makeStrategy(false, tmpDir);
    const tools: unknown[] = [];
    const plans: unknown[] = [];
    await strategy.executePromptStreaming('show progress', '', () => undefined, {
      onToolProgress: t => tools.push(t), onPlan: p => plans.push(p),
    });
    expect(queryCalls[0].options).toMatchObject({ permissionMode: 'bypassPermissions' });
    expect(plans).toEqual([[{ content: 'Test', status: 'in_progress' }]]);
    expect(tools[1]).toMatchObject({ id: 'cmd', command: 'npm test', parentId: 'agent', status: 'running' });
    expect(tools[2]).toMatchObject({ id: 'cmd', status: 'failed', output: 'test failed' });
  });

  test('passes a per-turn schema to the SDK without leaking it into the next query', async () => {
    const strategy = makeStrategy(false, tmpDir);
    const responseFormat = { type: 'json_schema' as const, schema: { type: 'object' } };
    await strategy.executePromptStreaming('structured', '', () => undefined, undefined, undefined, { responseFormat });
    await strategy.executePromptStreaming('ordinary', '', () => undefined);
    expect((queryCalls[0].options as Record<string, unknown>).outputFormat).toEqual(responseFormat);
    expect((queryCalls[1].options as Record<string, unknown>).outputFormat).toBeUndefined();
  });

  test('starts a fresh Claude SDK query for every user turn and resumes the saved session', async () => {
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );
    const chunks: string[] = [];

    await strategy.executePromptStreaming('first turn', 'opus', (chunk) =>
      chunks.push(chunk),
    );
    await strategy.executePromptStreaming('second turn', 'opus', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks).toEqual(['answer-0:first', 'answer-1:second']);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[0].options.resume).toBeUndefined();
    expect(queryCalls[1].options.resume).toBe('session-0');
    expect(closedCalls).toEqual([0, 1]);
  });

  test('keeps the session of an interrupted first turn so the next message resumes it', async () => {
    abortAfterText = true;
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );
    await expect(
      strategy.executePromptStreaming('first turn', 'opus', () => undefined),
    ).rejects.toThrow('INTERRUPTED');
    expect(readFileSync(join(tmpDir, '.claude_session'), 'utf8')).toBe(
      'session-0',
    );

    abortAfterText = false;
    await strategy.executePromptStreaming('second turn', 'opus', () => undefined);
    expect(queryCalls[1].options.resume).toBe('session-0');
  });

  test('rejects an incomplete SDK stream after visible text', async () => {
    omitResult = true;
    const strategy = new ClaudeSdkStrategy(false, {
      getConversationDataDir: () => tmpDir,
    });
    await expect(
      strategy.executePromptStreaming('hello', '', () => undefined),
    ).rejects.toThrow('without a terminal result');
    expect(existsSync(join(tmpDir, '.claude_session'))).toBe(false);
  });

  test('discovers models through SDK control channel without sending a prompt', async () => {
    const strategy = new ClaudeSdkStrategy(false, {
      getConversationDataDir: () => tmpDir,
    });
    expect(await strategy.listModels()).toEqual(['sonnet', 'opus']);
    expect(receivedPrompts).toEqual([]);
    expect(closedCalls).toEqual([0]);
    expect(existsSync(join(tmpDir, '.claude_session'))).toBe(false);
  });

  test('applies model and effort changes to the next fresh provider turn', async () => {
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );

    await strategy.executePromptStreaming(
      'first turn',
      'opus',
      () => undefined,
      undefined,
      undefined,
      { effort: 'low' },
    );
    await strategy.executePromptStreaming(
      'second turn',
      'sonnet',
      () => undefined,
      undefined,
      undefined,
      { effort: 'max' },
    );

    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[0].options.model).toBe('opus');
    expect(queryCalls[0].options.effort).toBe('low');
    expect(queryCalls[0].options.resume).toBeUndefined();
    expect(queryCalls[1].options.model).toBe('sonnet');
    expect(queryCalls[1].options.effort).toBe('max');
    expect(queryCalls[1].options.resume).toBe('session-0');
  });

  test('clears a stale resume marker and retries the same turn once fresh', async () => {
    writeFileSync(join(tmpDir, '.claude_session'), 'stale-session');
    failResumedSessionOnce = true;
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );
    const chunks: string[] = [];

    await strategy.executePromptStreaming('recover turn', 'opus', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks).toEqual(['answer-1:first']);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[0].options.resume).toBe('stale-session');
    expect(queryCalls[1].options.resume).toBeUndefined();
    expect(receivedPrompts).toHaveLength(2);
    expect(receivedPrompts[0]).toContain('recover turn');
    expect(receivedPrompts[1]).toContain('recover turn');
    expect(existsSync(join(tmpDir, '.claude_session'))).toBe(true);
    expect(readFileSync(join(tmpDir, '.claude_session'), 'utf8')).toBe(
      'session-1',
    );
  });

  test('routes fibe-local through non-secret inline MCP config and conversation env', async () => {
    process.env.AGENT_PASSWORD = 'agent-secret';
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );
    const workspaceDir = strategy.getWorkingDir();
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      join(workspaceDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          fibe: {
            type: 'stdio',
            command: 'fibe',
            args: ['mcp', 'serve'],
            env: { FIBE_API_KEY: 'secret-token' },
          },
        },
      }),
    );

    await strategy.executePromptStreaming(
      'first turn',
      'opus',
      () => undefined,
    );

    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].options.env?.CONVERSATION_ID).toBe(
      'likeable-project-1',
    );
    const launch = resolveLocalMcpLaunch({ PORT: process.env['PORT'] });
    expect(queryCalls[0].options.mcpServers).toEqual({
      'fibe-local': { type: 'stdio', ...launch },
    });
    expect(JSON.stringify(queryCalls[0].options.mcpServers)).not.toContain(
      'secret-token',
    );
    expect(JSON.stringify(queryCalls[0].options.mcpServers)).not.toContain(
      'agent-secret',
    );
  });

  test('folds pending steer text into the next fresh provider turn', async () => {
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );
    const chunks: string[] = [];

    strategy.steerAgent?.('change direction');
    await strategy.executePromptStreaming('continue work', 'opus', (chunk) =>
      chunks.push(chunk),
    );
    const text = receivedPrompts[0] ?? '';

    expect(chunks).toEqual(['answer-0:first']);
    expect(text).toContain('[Operator Interruption]');
    expect(text).toContain('change direction');
    expect(text).toContain('continue work');
  });

  test('fails a turn when Claude SDK produces no events', async () => {
    process.env.CLAUDE_SDK_EVENT_TIMEOUT_MS = '5';
    hangBeforeFirstEvent = true;
    const strategy = makeStrategy(
      false,
      tmpDir,
      undefined,
      'likeable-project-1',
    );

    await expect(
      strategy.executePromptStreaming('stalled turn', 'haiku', () => undefined),
    ).rejects.toThrow(
      'Claude Code produced no SDK events for 5ms; the provider turn appears stuck.',
    );

    expect(receivedPrompts).toHaveLength(1);
    expect(closedCalls).toEqual([0]);
    expect(existsSync(join(tmpDir, '.claude_session'))).toBe(false);
  });

  test('api-token mode does not copy Anthropic API keys into the OAuth token env', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-token';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-oauth-token';
    const strategy = makeStrategy(
      true,
      tmpDir,
      undefined,
      'likeable-project-1',
    );

    await strategy.executePromptStreaming(
      'first turn',
      'opus',
      () => undefined,
    );

    expect(queryCalls[0].options.env?.ANTHROPIC_API_KEY).toBe(
      'sk-ant-api-token',
    );
    expect(queryCalls[0].options.env).not.toHaveProperty(
      'CLAUDE_CODE_OAUTH_TOKEN',
    );
  });

  test('api-token mode uses a stored manual key as Anthropic API key', async () => {
    process.env.SESSION_DIR = tmpDir;
    writeFileSync(join(tmpDir, 'agent_token.txt'), 'sk-ant-manual-token');
    const strategy = makeStrategy(
      true,
      tmpDir,
      undefined,
      'likeable-project-1',
    );

    await strategy.executePromptStreaming(
      'first turn',
      'opus',
      () => undefined,
    );

    expect(queryCalls[0].options.env?.ANTHROPIC_API_KEY).toBe(
      'sk-ant-manual-token',
    );
    expect(queryCalls[0].options.env).not.toHaveProperty(
      'CLAUDE_CODE_OAUTH_TOKEN',
    );
  });
});

describe('ClaudeSdkStrategy › AsyncMessageQueue', () => {
  // Access via module internals is not possible since it's private; test through strategy internals
  test('enqueue before next returns immediately', async () => {
    // We verify the queue works by watching that executePromptStreaming can receive messages
    // indirectly: tested through the broader flow. Here we access the class directly via eval.
    // Instead, we test through the strategy: if steerAgent works, queue works.
    const strategy = makeStrategy();
    expect(() => strategy.steerAgent?.('msg')).not.toThrow();
  });

  test('steerAgent interrupts an active Claude SDK stream for immediate restart', async () => {
    const strategy = makeStrategy();
    const interrupt = mock(async () => undefined);
    (strategy as unknown as { activeRecord: unknown }).activeRecord = {
      closed: false,
      busy: true,
      query: { interrupt },
    };

    const result = strategy.steerAgent?.('change direction');
    await Promise.resolve();

    expect(result).toBe('queued');
    expect(
      (strategy as unknown as { streamInterrupted: boolean }).streamInterrupted,
    ).toBe(true);
    expect(interrupt).toHaveBeenCalled();
  });

  test('interruptAgent sets streamInterrupted flag', () => {
    const strategy = makeStrategy();
    // Before interrupt
    expect(
      (strategy as unknown as { streamInterrupted: boolean }).streamInterrupted,
    ).toBe(false);
    strategy.interruptAgent();
    expect(
      (strategy as unknown as { streamInterrupted: boolean }).streamInterrupted,
    ).toBe(true);
  });
});

describe('ClaudeSdkStrategy › utility functions', () => {
  const strategy = makeStrategy();

  test('usageFromObject handles snake_case keys', () => {
    const state = freshState();
    const chunks: string[] = [];
    handleEvent(
      strategy,
      {
        type: 'message_start',
        message: { usage: { input_tokens: 7, output_tokens: 3 } },
      },
      state,
      () => chunks.push(''),
    );
    expect(state.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  test('usageFromObject handles camelCase keys', () => {
    const state = freshState();
    handleEvent(
      strategy,
      {
        type: 'message_start',
        message: { usage: { inputTokens: 4, outputTokens: 8 } },
      },
      state,
      () => undefined,
    );
    expect(state.usage).toEqual({ inputTokens: 4, outputTokens: 8 });
  });

  test('usageFromObject returns null for non-object', () => {
    const state = freshState();
    handleEvent(
      strategy,
      {
        type: 'message_start',
        message: { usage: null },
      },
      state,
      () => undefined,
    );
    expect(state.usage).toBeNull();
  });
});

describe('ClaudeSdkStrategy › checkAuthStatus (API token mode)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-auth-status-'));
    process.env.SESSION_DIR = tmpDir;
  });

  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_API_KEY;
    delete process.env.SESSION_DIR;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('returns true when env token is set and useApiTokenMode=true', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key-123';
    const strategy = makeStrategy(true);
    expect(await strategy.checkAuthStatus()).toBe(true);
  });

  test('missing API key opens the manual token dialog', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_API_KEY;
    const events: string[] = [];
    makeStrategy(true).executeAuth({
      sendAuthManualToken: () => events.push('manual'),
      sendAuthSuccess: () => events.push('success'),
      sendAuthStatus: (status) => events.push(status),
      sendAuthUrlGenerated: () => undefined,
      sendDeviceCode: () => undefined,
      sendError: () => undefined,
    });
    expect(events).toEqual(['manual']);
  });

  test('returns false when no env token and useApiTokenMode=true', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_API_KEY;
    const strategy = makeStrategy(true);
    expect(await strategy.checkAuthStatus()).toBe(false);
  });
});

describe('ClaudeSdkStrategy › auth management', () => {
  let tmpDir: string;
  let savedSessionDir: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-auth-'));
    savedSessionDir = process.env.SESSION_DIR;
    process.env.SESSION_DIR = tmpDir;
  });

  afterEach(() => {
    if (savedSessionDir === undefined) delete process.env.SESSION_DIR;
    else process.env.SESSION_DIR = savedSessionDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('submitAuthCode writes token file and calls sendAuthSuccess', () => {
    const strategy = makeStrategy();
    const events: string[] = [];
    const connection = {
      sendAuthSuccess: () => events.push('success'),
      sendAuthStatus: (s: string) => events.push(s),
      sendAuthManualToken: () => events.push('manual'),
      sendDeviceCode: () => undefined,
      sendAuthUrlGenerated: () => undefined,
    };
    (
      strategy as unknown as { currentConnection: typeof connection }
    ).currentConnection = connection;
    strategy.submitAuthCode('my-oauth-token');
    expect(events).toContain('success');
  });

  test('submitAuthCode with empty code sends unauthenticated', () => {
    const strategy = makeStrategy();
    const events: string[] = [];
    const connection = {
      sendAuthSuccess: () => events.push('success'),
      sendAuthStatus: (s: string) => events.push(s),
      sendAuthManualToken: () => events.push('manual'),
      sendDeviceCode: () => undefined,
      sendAuthUrlGenerated: () => undefined,
    };
    (
      strategy as unknown as { currentConnection: typeof connection }
    ).currentConnection = connection;
    strategy.submitAuthCode('  ');
    expect(events).toContain('unauthenticated');
  });

  test('clearCredentials does not throw even when token file does not exist', () => {
    const strategy = makeStrategy();
    expect(() => strategy.clearCredentials()).not.toThrow();
  });
});

describe('ClaudeSdkStrategy › hasNativeSessionSupport', () => {
  test('returns true', () => {
    expect(makeStrategy().hasNativeSessionSupport()).toBe(true);
  });
});

describe('ClaudeSdkStrategy › getWorkingDir', () => {
  test('uses conversationDataDir when provided', () => {
    const strategy = makeStrategy(false, '/data/conv-123');
    expect(strategy.getWorkingDir()).toContain('claude_workspace');
    expect(strategy.getWorkingDir()).toContain('conv-123');
  });

  test('uses shared default workspace when a default data dir is provided', () => {
    const strategy = makeStrategy(
      false,
      '/data/conversations/thread-a',
      '/data/default-agent',
    );
    expect(strategy.getWorkingDir()).toBe(
      join('/data/default-agent', 'claude_workspace'),
    );
  });

  test('falls back to playground dir when no conversationDataDir', () => {
    const strategy = makeStrategy();
    expect(strategy.getWorkingDir()).toContain('playground');
  });
});

 test('Claude forwards only successful structured results, including empty objects', () => {
   const strategy = makeStrategy();
   const output: unknown[] = [];
   const state = freshState();
   handleMsg(strategy, { type: 'result', subtype: 'success', is_error: false, structured_output: {} } as SDKMessage, state, () => undefined, { onStructuredOutput: (value) => output.push(value) });
   expect(output).toEqual([{}]);
   expect(state.emittedVisibleOutput).toBe(true);
   handleMsg(strategy, { type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, errors: ['schema failed'], structured_output: {} } as unknown as SDKMessage, state, () => undefined, { onStructuredOutput: (value) => output.push(value) });
   expect(output).toHaveLength(1);
   expect(state.errorText).toContain('schema failed');
 });
