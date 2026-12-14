import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  OpencodeStrategy,
  buildOpencodeRunArgs,
  opencodeConfigInstallDirs,
  resolveOpencodeAppServerTurnTimeoutMs,
  settleOpencodeConfigDirDependencies,
} from './opencode.strategy';
import { StrategyRegistryService } from './strategy-registry.service';
import type { AuthConnection, LogoutConnection } from './strategy.types';

const TEST_HOME = join(tmpdir(), `opencode-test-home-${process.pid}`);

const strategies: OpencodeStrategy[] = [];

function makeStrategy(...args: ConstructorParameters<typeof OpencodeStrategy>): OpencodeStrategy {
  const strategy = new OpencodeStrategy(...args);
  strategies.push(strategy);
  return strategy;
}

async function stopStrategies(): Promise<void> {
  await Promise.all(strategies.splice(0).map((strategy) => strategy.shutdown()));
}

function writeFakeOpencode(path: string): void {
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
if (process.env.OPENCODE_FAKE_ARGS_PATH) {
  fs.writeFileSync(process.env.OPENCODE_FAKE_ARGS_PATH, JSON.stringify(args));
}
if (process.env.OPENCODE_FAKE_ENV_PATH) {
  fs.writeFileSync(process.env.OPENCODE_FAKE_ENV_PATH, process.env.OPENCODE_CONFIG_CONTENT || '');
}
function record(value) {
  if (!process.env.OPENCODE_FAKE_REQUESTS_PATH) return;
  fs.appendFileSync(process.env.OPENCODE_FAKE_REQUESTS_PATH, JSON.stringify(value) + '\\n');
}
function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => body += chunk);
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : undefined); }
      catch { resolve(body); }
    });
  });
}
function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}
function sendEvent(clients, event) {
  for (const client of clients) client.write('data: ' + JSON.stringify(event) + '\\n\\n');
}
if (args[0] === 'serve') {
  const port = Number(args[args.indexOf('--port') + 1]);
  record({ type: 'spawn', pid: process.pid });
  let stallsSessionChecks = false;
  if (process.env.OPENCODE_FAKE_MODE === 'first-server-stalls-session-check') {
    try {
      fs.writeFileSync(process.env.OPENCODE_FAKE_REQUESTS_PATH + '.stalled', String(process.pid), { flag: 'wx' });
      stallsSessionChecks = true;
    } catch {}
  }
  const clients = new Set();
  const sessionID = process.env.OPENCODE_FAKE_SESSION_ID || 'ses_fakeOpenCodeSession';
  let messageCounter = 0;
  let answered;
  const answerReceived = new Promise(resolve => { answered = resolve; });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + port);
    record({
      method: req.method,
      path: url.pathname,
      connection: req.headers.connection,
      query: Object.fromEntries(url.searchParams.entries()),
    });
    if (req.method === 'GET' && url.pathname === '/global/health') {
      sendJson(res, 200, { healthy: true, version: 'fake' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      clients.add(res);
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      if (process.env.OPENCODE_FAKE_REPLAY_PREVIOUS_EVENTS === '1') {
        res.write('data: ' + JSON.stringify({ type: 'message.updated', properties: { info: { id: 'msg_old_assistant', sessionID, role: 'assistant' } } }) + '\\n\\n');
        res.write('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { part: { id: 'prt_old_text', sessionID, messageID: 'msg_old_assistant', type: 'text', text: 'stale replay response' } } }) + '\\n\\n');
        res.write('data: ' + JSON.stringify({ type: 'session.idle', properties: { sessionID } }) + '\\n\\n');
      }
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/session/' + sessionID + '/fork') {
      sendJson(res, 200, {id:'ses_forked'});
      return;
    }
    if (req.method === 'POST' && url.pathname === '/session/' + sessionID + '/summarize') {
      const body = await readBody(req);
      sendJson(res, 200, body.providerID === 'openai' && body.modelID === 'gpt-5.4');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/question/q1/reply') {
      record({type:'form-answer',body:await readBody(req)});
      answered();
      sendJson(res, 200, true);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      const body = await readBody(req);
      record({ type: 'create-session-body', query: Object.fromEntries(url.searchParams.entries()), body });
      sendJson(res, 200, {
        id: sessionID,
        slug: 'fake',
        version: 'fake',
        projectID: 'fake-project',
        directory: url.searchParams.get('directory'),
        title: body?.title || 'fake',
        time: { created: Date.now(), updated: Date.now() },
      });
      sendEvent(clients, { type: 'session.created', properties: { info: { id: sessionID } } });
      return;
    }
    const sessionMatch = url.pathname.match(/^\\/session\\/([^/]+)$/);
    if (req.method === 'GET' && sessionMatch && stallsSessionChecks) {
      return;
    }
    if (req.method === 'GET' && sessionMatch) {
      if (process.env.OPENCODE_FAKE_MODE === 'missing-session') {
        sendJson(res, 404, { error: 'No conversation found with session ID: ' + sessionMatch[1] });
        return;
      }
      sendJson(res, 200, { id: sessionMatch[1], title: 'existing' });
      return;
    }
    const abortMatch = url.pathname.match(/^\\/session\\/([^/]+)\\/abort$/);
    if (req.method === 'POST' && abortMatch) {
      record({ type: 'abort', sessionID: abortMatch[1], query: Object.fromEntries(url.searchParams.entries()) });
      sendJson(res, 200, true);
      return;
    }
    const syncMessageModes = new Set([
      'empty-no-idle',
      'null',
      'null-before-events',
      'hang-after-events',
      'response-before-idle',
      'response-before-session-error',
    ]);
    const promptAsyncMatch = url.pathname.match(/^\\/session\\/([^/]+)\\/prompt_async$/);
    const messageMatch = url.pathname.match(/^\\/session\\/([^/]+)\\/message$/);
    if (req.method === 'POST' && promptAsyncMatch && syncMessageModes.has(process.env.OPENCODE_FAKE_MESSAGE_RESPONSE || '')) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (req.method === 'POST' && (promptAsyncMatch || messageMatch)) {
      const isPromptAsync = Boolean(promptAsyncMatch);
      const targetSessionId = (promptAsyncMatch || messageMatch)[1];
      if (process.env.OPENCODE_FAKE_MODE === 'missing-session') {
        sendJson(res, 404, { error: 'No conversation found with session ID: ' + targetSessionId });
        return;
      }
      const body = await readBody(req);
      record({ type: 'message-body', endpoint: isPromptAsync ? 'prompt_async' : 'message', sessionID: targetSessionId, query: Object.fromEntries(url.searchParams.entries()), body });
      if (isPromptAsync) {
        res.writeHead(204);
        res.end();
      }
      const rawMessage = process.env.OPENCODE_FAKE_MESSAGE || 'fake app-server response';
      const turnNumber = ++messageCounter;
      const text = rawMessage === 'per-turn' ? 'reply-' + turnNumber : rawMessage;
      const prompt = (body && body.parts && body.parts[0] && body.parts[0].text) || 'hello';
      const userMessageID = 'msg_user_' + turnNumber;
      const assistantMessageID = 'msg_assistant_' + turnNumber;
      const userPartID = 'prt_user_' + turnNumber;
      const reasoningPartID = 'prt_reason_' + turnNumber;
      const textPartID = 'prt_text_' + turnNumber;
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'empty-no-idle') {
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: userMessageID, sessionID: targetSessionId, role: 'user' } } });
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: assistantMessageID, sessionID: targetSessionId, role: 'assistant' } } });
      if (body?.format) sendEvent(clients, { type: 'message.updated', properties: { info: { id: assistantMessageID, sessionID: targetSessionId, role: 'assistant', structured: { answer: 'ok' } } } });
        sendJson(res, 200, {
          info: {
            id: assistantMessageID,
            sessionID: targetSessionId,
            role: 'assistant',
            tokens: { input: 3, output: 0, cache: { read: 0, write: 0 }, reasoning: 0 },
          },
          parts: [],
        });
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'session-error') {
        if (!isPromptAsync) sendJson(res, 200, null);
        await new Promise((resolve) => setTimeout(resolve, 25));
        sendEvent(clients, { type: 'session.error', properties: { sessionID: targetSessionId, error: { message: 'fake provider failure' } } });
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'structured-session-quota') {
        if (!isPromptAsync) sendJson(res, 200, null);
        await new Promise((resolve) => setTimeout(resolve, 25));
        sendEvent(clients, {
          type: 'session.error',
          properties: {
            sessionID: targetSessionId,
            error: {
              message: 'Provider authentication failed',
              statusCode: 429,
              responseBody: {
                error: {
                  status: 'RESOURCE_EXHAUSTED',
                  message: 'Quota exceeded for prompt-body-that-must-not-leak sk-test-secret',
                },
              },
            },
          },
        });
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'provider-log-quota') {
        console.error('ERROR service=llm error={"name":"AI_APICallError","statusCode":429,"responseBody":{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for prompt-body-that-must-not-leak sk-test-secret"}}} stream error');
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'plain-provider-error') {
        console.error('provider request failed: helper exit code 127; Bearer private-token-value; x-api-key=header-key-value; configured ' + process.env.ANTHROPIC_API_KEY + '; native native-opaque-value ' + 'padding '.repeat(60) + 'too-far');
        return;
      }
      const sendNullBeforeEvents = process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'null-before-events';
      if (sendNullBeforeEvents) {
        sendJson(res, 200, null);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (isPromptAsync) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (process.env.OPENCODE_FAKE_EVENT_ORDER === 'part-before-user-no-mode') {
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: assistantMessageID, sessionID: targetSessionId, parentID: userMessageID, role: 'assistant' } } });
        sendEvent(clients, { type: 'message.part.updated', properties: { part: { id: userPartID, sessionID: targetSessionId, messageID: userMessageID, type: 'text', text: prompt } } });
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: userMessageID, sessionID: targetSessionId, role: 'user' } } });
      } else {
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: userMessageID, sessionID: targetSessionId, role: 'user' } } });
        sendEvent(clients, { type: 'message.part.updated', properties: { part: { id: userPartID, sessionID: targetSessionId, messageID: userMessageID, type: 'text', text: '[MODE]Casting...[/MODE]\\n' + prompt } } });
        sendEvent(clients, { type: 'message.updated', properties: { info: { id: assistantMessageID, sessionID: targetSessionId, role: 'assistant' } } });
      }
      if (body?.format) sendEvent(clients, { type: 'message.updated', properties: { info: { id: assistantMessageID, sessionID: targetSessionId, role: 'assistant', structured: { answer: 'ok' } } } });
      sendEvent(clients, { type: 'message.part.updated', properties: { part: { id: reasoningPartID, sessionID: targetSessionId, messageID: assistantMessageID, type: 'reasoning', text: 'thinking' } } });
      const snapshotFirst = process.env.OPENCODE_FAKE_EVENT_ORDER === 'snapshot-first';
      if (prompt.includes('progress-probe')) {
        sendEvent(clients, {type:'question.asked',properties:{id:'q1',sessionID:targetSessionId,questions:[{question:'Choose',options:[{label:'A'}]}]}});
        await answerReceived;
        sendEvent(clients, { type: 'todo.updated', properties: { sessionID: 'other', todos: [] } });
        sendEvent(clients, { type: 'todo.updated', properties: { sessionID: targetSessionId, todos: [{ content: 'Build', status: 'completed' }] } });
        for (const status of ['running', 'completed']) {
          sendEvent(clients, { type: 'message.part.updated', properties: { part: {
            id: 'tool-part', sessionID: targetSessionId, messageID: assistantMessageID, type: 'tool',
            tool: 'bash', callID: 'command-id', state: { status, input: { command: 'pwd' }, output: 'ok' },
          } } });
        }
      }
      if (snapshotFirst) {
        sendEvent(clients, { type: 'message.part.updated', properties: { part: { id: textPartID, sessionID: targetSessionId, messageID: assistantMessageID, type: 'text', text } } });
      }
      sendEvent(clients, { type: 'message.part.delta', properties: { sessionID: targetSessionId, messageID: assistantMessageID, partID: textPartID, field: 'text', delta: text.slice(0, Math.ceil(text.length / 2)) } });
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'output-no-idle' ||
          (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'second-turn-hangs' && turnNumber === 2)) {
        return;
      }
      sendEvent(clients, { type: 'message.part.delta', properties: { sessionID: targetSessionId, messageID: assistantMessageID, partID: textPartID, field: 'text', delta: text.slice(Math.ceil(text.length / 2)) } });
      if (!snapshotFirst) {
        sendEvent(clients, { type: 'message.part.updated', properties: { part: { id: textPartID, sessionID: targetSessionId, messageID: assistantMessageID, type: 'text', text } } });
      }
      sendEvent(clients, { type: 'message.part.updated', properties: { part: {
        id: 'step-' + assistantMessageID, sessionID: targetSessionId, messageID: assistantMessageID,
        type: 'step-finish', tokens: { input: 3, output: 4, cache: { read: 2 } }, cost: 0.02,
      } } });
      sendEvent(clients, { type: 'message.updated', properties: { info: {
        id: assistantMessageID, sessionID: targetSessionId, role: 'assistant',
        tokens: { input: 3, output: 4, cache: { read: 2 } }, cost: 0.02,
      } } });
      const delayTerminalEvent = process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'response-before-idle'
        || process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'response-before-session-error';
      if (!delayTerminalEvent) {
        sendEvent(clients, { type: 'session.idle', properties: { sessionID: targetSessionId } });
      }
      if (isPromptAsync) {
        return;
      }
      if (sendNullBeforeEvents) {
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'hang-after-events') {
        return;
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'null') {
        sendJson(res, 200, null);
        return;
      }
      sendJson(res, 200, {
        info: {
          id: assistantMessageID,
          ...(body?.format ? { structured: { answer: 'ok' } } : {}),
          sessionID: targetSessionId,
          role: 'assistant',
          tokens: { input: 3, output: 4, cache: { read: 2, write: 0 }, reasoning: 0 },
          cost: 0.02,
        },
        parts: [
          { id: reasoningPartID, sessionID: targetSessionId, messageID: assistantMessageID, type: 'reasoning', text: 'thinking' },
          { id: textPartID, sessionID: targetSessionId, messageID: assistantMessageID, type: 'text', text },
        ],
      });
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'response-before-idle') {
        setTimeout(() => sendEvent(clients, { type: 'session.idle', properties: { sessionID: targetSessionId } }), 75);
      }
      if (process.env.OPENCODE_FAKE_MESSAGE_RESPONSE === 'response-before-session-error') {
        setTimeout(() => sendEvent(clients, {
          type: 'session.error',
          properties: { sessionID: targetSessionId, error: { message: 'delayed provider failure' } },
        }), 25);
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });
  server.listen(port, '127.0.0.1');
  return;
}
if (process.env.OPENCODE_FAKE_MODE === 'missing-session') {
  console.error('No conversation found with session ID: stale-opencode-session');
  process.exit(1);
}
if (process.env.OPENCODE_FAKE_MODE === 'empty') {
  process.exit(0);
}
console.log(JSON.stringify({ type: 'text', part: { text: process.env.OPENCODE_FAKE_MESSAGE || 'fake response' } }));
process.stdout.write(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 5, output: 6, cache: { read: 3 } }, cost: 0.03 } }));
`,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
}

describe('OpencodeStrategy', () => {
  let _oldHome: string | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  // Keys we may set/clear during tests
  const envKeys = [
    'HOME',
    'PATH',
    'SESSION_DIR',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GOOGLE_API_KEY',
    'OPENROUTER_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_BASE',
    'OPENCODE_FAKE_ARGS_PATH',
    'OPENCODE_FAKE_ENV_PATH',
    'OPENCODE_FAKE_MODE',
    'OPENCODE_FAKE_MESSAGE',
    'OPENCODE_FAKE_MESSAGE_RESPONSE',
    'OPENCODE_FAKE_EVENT_ORDER',
    'OPENCODE_FAKE_REPLAY_PREVIOUS_EVENTS',
    'OPENCODE_FAKE_REQUESTS_PATH',
    'OPENCODE_CONFIG_CONTENT',
    'SUBAGENT_MODELS',
    'OPENCODE_AGENT_TRANSPORT',
    'OPENCODE_USE_APP_SERVER',
    'OPENCODE_APP_SERVER_TURN_TIMEOUT_MS',
  ] as const;

  beforeEach(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env.HOME = TEST_HOME;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_BASE;
    delete process.env.OPENCODE_FAKE_ARGS_PATH;
    delete process.env.OPENCODE_FAKE_ENV_PATH;
    delete process.env.OPENCODE_FAKE_MODE;
    delete process.env.OPENCODE_FAKE_MESSAGE;
    delete process.env.OPENCODE_FAKE_MESSAGE_RESPONSE;
    delete process.env.OPENCODE_FAKE_EVENT_ORDER;
    delete process.env.OPENCODE_FAKE_REPLAY_PREVIOUS_EVENTS;
    delete process.env.OPENCODE_FAKE_REQUESTS_PATH;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS;
    process.env.OPENCODE_AGENT_TRANSPORT = 'run';
    delete process.env.OPENCODE_USE_APP_SERVER;
    if (existsSync(TEST_HOME)) {
      rmSync(TEST_HOME, { recursive: true, force: true });
    }
    mkdirSync(TEST_HOME, { recursive: true });
  });

  afterEach(async () => {
    await stopStrategies();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (existsSync(TEST_HOME)) {
      rmSync(TEST_HOME, { recursive: true, force: true });
    }
  });

  function makeConnection(): AuthConnection & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      sendAuthUrlGenerated: (url: string) => calls.push(`url:${url}`),
      sendDeviceCode: (code: string) => calls.push(`device:${code}`),
      sendAuthManualToken: () => calls.push('manual_token'),
      sendAuthSuccess: () => calls.push('auth_success'),
      sendAuthStatus: (status: string) => calls.push(`status:${status}`),
      sendError: (msg: string) => calls.push(`error:${msg}`),
    };
  }

  function makeLogoutConnection(): LogoutConnection & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      sendLogoutOutput: (text: string) => calls.push(`output:${text}`),
      sendLogoutSuccess: () => calls.push('logout_success'),
      sendError: (msg: string) => calls.push(`error:${msg}`),
    };
  }

  test('executeAuth shows manual token modal when no env key set', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('manual_token');
    expect(conn.calls).not.toContain('auth_success');
  });

  test('executeAuth skips modal when ANTHROPIC_API_KEY is set', () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
    expect(conn.calls).not.toContain('manual_token');
  });

  test('executeAuth skips modal when OPENAI_API_KEY is set', () => {
    process.env.OPENAI_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
  });

  test('executeAuth skips modal when OPENROUTER_API_KEY is set', () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
  });

  test('executeAuth skips modal when GEMINI_API_KEY is set', () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
  });

  test('executeAuth skips modal when GOOGLE_GENERATIVE_AI_API_KEY is set', () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
  });

  test('executeAuth skips modal when GOOGLE_API_KEY is set', () => {
    process.env.GOOGLE_API_KEY = 'test-key';
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    expect(conn.calls).toContain('auth_success');
  });

  test('recognizes injected native provider OAuth and API credentials', async () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    for (const credential of [
      {
        type: 'oauth',
        refresh: 'fixture-refresh',
        access: 'fixture-access',
        expires: Date.now() + 60_000,
      },
      { type: 'api', key: 'fixture-key' },
    ]) {
      writeFileSync(
        join(authDir, 'auth.json'),
        JSON.stringify({ anthropic: credential }),
      );
      const strategy = makeStrategy();
      expect(await strategy.checkAuthStatus()).toBe(true);
      const savedSessionDir = process.env.SESSION_DIR;
      process.env.SESSION_DIR = authDir;
      try {
        const env = (
          strategy as unknown as { buildOpencodeEnv(): NodeJS.ProcessEnv }
        ).buildOpencodeEnv();
        expect(env.XDG_DATA_HOME).toBe(join(TEST_HOME, '.local', 'share'));
      } finally {
        if (savedSessionDir === undefined) delete process.env.SESSION_DIR;
        else process.env.SESSION_DIR = savedSessionDir;
      }
      const conn = makeConnection();
      strategy.executeAuth(conn);
      expect(conn.calls).toContain('auth_success');
    }
  });

  test('routes arbitrary scoped native homes to the same writable XDG directory', () => {
    const savedSessionDir = process.env.SESSION_DIR;
    process.env.SESSION_DIR = join(TEST_HOME, 'custom-session');
    try {
      const strategy = makeStrategy();
      const env = (
        strategy as unknown as { buildOpencodeEnv(): NodeJS.ProcessEnv }
      ).buildOpencodeEnv();
      expect(realpathSync(join(env.XDG_DATA_HOME ?? '', 'opencode'))).toBe(
        realpathSync(process.env.SESSION_DIR),
      );
    } finally {
      if (savedSessionDir === undefined) delete process.env.SESSION_DIR;
      else process.env.SESSION_DIR = savedSessionDir;
    }
  });

  test('submitAuthCode writes auth file and signals success', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('test-api-key-123');
    expect(conn.calls).toContain('auth_success');
    const authFile = join(
      TEST_HOME,
      '.local',
      'share',
      'opencode',
      'auth.json',
    );
    expect(existsSync(authFile)).toBe(true);
    expect(JSON.parse(readFileSync(authFile, 'utf8')).provider).toBe(
      'openrouter',
    );
  });

  test('submitAuthCode with empty string sends unauthenticated', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('');
    expect(conn.calls).toContain('status:unauthenticated');
    expect(conn.calls).not.toContain('auth_success');
  });

  test('submitAuthCode with whitespace-only sends unauthenticated', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('   ');
    expect(conn.calls).toContain('status:unauthenticated');
  });

  test('checkAuthStatus returns false when no env key and no stored key', async () => {
    const strategy = makeStrategy();
    expect(await strategy.checkAuthStatus()).toBe(false);
  });

  test('checkAuthStatus returns true when ANTHROPIC_API_KEY env set', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    const strategy = makeStrategy();
    expect(await strategy.checkAuthStatus()).toBe(true);
  });

  test('checkAuthStatus returns true after submitAuthCode', async () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('my-key');
    expect(await strategy.checkAuthStatus()).toBe(true);
  });

  test('stored provider metadata selects the provider env key', () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({
        api_key: 'test-anthropic-key',
        provider: 'anthropic',
      }),
    );

    const strategy = makeStrategy();
    const env = (
      strategy as unknown as { buildOpencodeEnv: () => NodeJS.ProcessEnv }
    ).buildOpencodeEnv();

    expect(env.ANTHROPIC_API_KEY).toBe('test-anthropic-key');
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  test('stored Gemini provider metadata sets all Google env aliases', () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({
        api_key: 'test-gemini-key',
        provider: 'gemini',
      }),
    );

    const strategy = makeStrategy();
    const env = (
      strategy as unknown as { buildOpencodeEnv: () => NodeJS.ProcessEnv }
    ).buildOpencodeEnv();

    expect(env.GEMINI_API_KEY).toBe('test-gemini-key');
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBe('test-gemini-key');
    expect(env.GOOGLE_API_KEY).toBe('test-gemini-key');
  });

  test('stored custom provider metadata applies base URL config', () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({
        api_key: 'test-custom-key',
        provider: 'custom-anthropic',
        base_url: 'https://anthropic-proxy.example.test/v1',
      }),
    );

    const strategy = makeStrategy();
    const env = (
      strategy as unknown as { buildOpencodeEnv: () => NodeJS.ProcessEnv }
    ).buildOpencodeEnv();
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}');

    expect(env.ANTHROPIC_API_KEY).toBe('test-custom-key');
    expect(config.provider.anthropic.options.baseURL).toBe(
      'https://anthropic-proxy.example.test/v1',
    );
  });

  test('merges subagent models without losing role settings or changing permissions', () => {
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({agent:{explore:{description:'Existing'},build:{model:'main'}}});
    process.env.SUBAGENT_MODELS = JSON.stringify({explore:'openai/small',build:'bad/change',reviewer:'not-qualified'});
    const env = (makeStrategy() as unknown as { buildOpencodeEnv: () => NodeJS.ProcessEnv }).buildOpencodeEnv();
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}');
    expect(config.permission).toBe('allow');
    expect(config.agent).toEqual({explore:{description:'Existing',mode:'subagent',model:'openai/small'},build:{model:'main'}});
  });

  test('stored custom-gemini provider metadata maps base URL config to OpenCode google provider', () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({
        api_key: 'test-custom-gemini-key',
        provider: 'custom-gemini',
        base_url: 'https://gemini-proxy.example.test/v1beta',
      }),
    );

    const strategy = makeStrategy();
    const env = (
      strategy as unknown as { buildOpencodeEnv: () => NodeJS.ProcessEnv }
    ).buildOpencodeEnv();
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}');

    expect(env.GEMINI_API_KEY).toBe('test-custom-gemini-key');
    expect(config.provider.google.options.baseURL).toBe(
      'https://gemini-proxy.example.test/v1beta',
    );
  });

  test('cancelAuth prevents subsequent submitAuthCode from signaling', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.cancelAuth();
    strategy.submitAuthCode('key');
    expect(conn.calls).toEqual(['manual_token']);
  });

  test('clearCredentials removes auth file', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('my-key');
    const authFile = join(
      TEST_HOME,
      '.local',
      'share',
      'opencode',
      'auth.json',
    );
    expect(existsSync(authFile)).toBe(true);
    strategy.clearCredentials();
    expect(existsSync(authFile)).toBe(false);
  });

  test('executeLogout clears credentials and signals success', () => {
    const strategy = makeStrategy();
    const logoutConn = makeLogoutConnection();
    strategy.executeLogout(logoutConn);
    expect(logoutConn.calls).toContain('logout_success');
  });

  test('getModelArgs returns --model flag without prefix when no OpenRouter key', () => {
    const strategy = makeStrategy();
    expect(strategy.getModelArgs('anthropic/claude-sonnet-4')).toEqual([
      '--model',
      'anthropic/claude-sonnet-4',
    ]);
  });

  test('getModelArgs auto-prefixes openrouter/ when OPENROUTER_API_KEY is set', () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    const strategy = makeStrategy();
    expect(strategy.getModelArgs('openai/gpt-5.4')).toEqual([
      '--model',
      'openrouter/openai/gpt-5.4',
    ]);
  });

  test('getModelArgs does not double-prefix when model already has openrouter/', () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    const strategy = makeStrategy();
    expect(strategy.getModelArgs('openrouter/openai/gpt-5.4')).toEqual([
      '--model',
      'openrouter/openai/gpt-5.4',
    ]);
  });

  test('getModelArgs returns empty array for empty model', () => {
    const strategy = makeStrategy();
    expect(strategy.getModelArgs('')).toEqual([]);
  });

  test('getModelArgs returns empty for undefined model', () => {
    const strategy = makeStrategy();
    expect(strategy.getModelArgs('undefined')).toEqual([]);
  });

  test('interruptAgent does not throw', () => {
    const strategy = makeStrategy();
    strategy.interruptAgent();
  });

  test('uses the default app-server turn timeout when no override is set', () => {
    expect(resolveOpencodeAppServerTurnTimeoutMs()).toBe(60 * 1000);
  });

  test('uses OPENCODE_APP_SERVER_TURN_TIMEOUT_MS when set to a positive integer', () => {
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '180000';
    expect(resolveOpencodeAppServerTurnTimeoutMs()).toBe(180000);
  });

  test('ignores invalid OPENCODE_APP_SERVER_TURN_TIMEOUT_MS values', () => {
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '0';
    expect(resolveOpencodeAppServerTurnTimeoutMs()).toBe(60 * 1000);

    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = 'not-a-number';
    expect(resolveOpencodeAppServerTurnTimeoutMs()).toBe(60 * 1000);
  });

  test('constructor with conversationDataDir', () => {
    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'conv-data'),
      getEncryptionKey: () => undefined,
    });
    expect(strategy).toBeDefined();
  });

  test('getModelArgs auto-prefixes when stored OpenRouter key is active', () => {
    const strategy = makeStrategy();
    const conn = makeConnection();
    strategy.executeAuth(conn);
    strategy.submitAuthCode('sk-or-test-openrouter-key');
    const args = strategy.getModelArgs('openai/gpt-5.4');
    expect(args).toEqual(['--model', 'openrouter/openai/gpt-5.4']);
  });

  test('getModelArgs does not prefix when stored OpenAI key is active', () => {
    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({
        api_key: 'sk-test-openai-key',
        provider: 'openai',
      }),
    );

    const strategy = makeStrategy();
    const args = strategy.getModelArgs('openai/gpt-5.4');
    expect(args).toEqual(['--model', 'openai/gpt-5.4']);
  });

  test('executePromptStreaming defaults to opencode app-server transport', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    delete process.env.OPENCODE_AGENT_TRANSPORT;
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const argsPath = join(TEST_HOME, 'opencode-default-args.json');
    process.env.OPENCODE_FAKE_ARGS_PATH = argsPath;

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'default-transport-conv'),
      getEncryptionKey: () => undefined,
    });

    await strategy.executePromptStreaming(
      'hello',
      'openai/gpt-5.4',
      () => undefined,
    );

    const args = JSON.parse(readFileSync(argsPath, 'utf8'));
    expect(args[0]).toBe('serve');
    expect(args).toContain('--print-logs');
  });

  test.each([
    ['app-server', 3, 4, 2, 0.02],
    ['run', 5, 6, 3, 0.03],
  ] as const)('reports cached tokens and cost over the %s transport once', async (transport, input, output, cached, cost) => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = transport;
    process.env.OPENAI_API_KEY = 'fixture-openai-key';
    const strategy = makeStrategy({ getConversationDataDir: () => join(TEST_HOME, 'usage-conv') });
    const usage: unknown[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', () => undefined, {
      onProviderUsage: (snapshot) => usage.push(snapshot),
    });
    expect(usage).toMatchObject([{
      subprovider: 'openai', kind: 'api_key_usage', balance: null,
      session_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_cost_usd: cost },
    }]);
  });

  test('clearCredentials is safe when no auth file exists', () => {
    const strategy = makeStrategy();
    strategy.clearCredentials();
  });

  test('executePromptStreaming clears stale session marker when OpenCode reports missing conversation', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const argsPath = join(TEST_HOME, 'opencode-args.json');
    process.env.OPENCODE_FAKE_ARGS_PATH = argsPath;
    process.env.OPENCODE_FAKE_MODE = 'missing-session';

    const convDir = join(TEST_HOME, 'missing-session-conv');
    const workspaceDir = join(convDir, 'opencode_workspace');
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(convDir, '.opencode_session'), 'legacy');

    const strategy = makeStrategy({
      getConversationDataDir: () => convDir,
      getEncryptionKey: () => undefined,
    });

    await expect(
      strategy.executePromptStreaming(
        'continue',
        'openai/gpt-5.4',
        () => undefined,
      ),
    ).rejects.toThrow(
      'No conversation found with session ID: stale-opencode-session',
    );
    expect(JSON.parse(readFileSync(argsPath, 'utf8'))).toEqual([
      'run',
      '--continue',
      '--model',
      'openai/gpt-5.4',
      '--thinking',
      '--format',
      'json',
      '--',
      'continue',
    ]);
    expect(existsSync(join(convDir, '.opencode_session'))).toBe(false);
  });

  test('executePromptStreaming preserves MCP servers in OPENCODE_CONFIG_CONTENT', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.ANTHROPIC_API_KEY = 'test-key';
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      mcp: {
        fibe: {
          type: 'local',
          enabled: true,
          command: ['fibe', 'mcp', 'serve'],
        },
      },
    });

    const envPath = join(TEST_HOME, 'opencode-env.json');
    process.env.OPENCODE_FAKE_ENV_PATH = envPath;

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'mcp-config-conv'),
      getEncryptionKey: () => undefined,
    });

    await strategy.executePromptStreaming(
      'hello',
      'openai/gpt-5.4',
      () => undefined,
    );

    const config = JSON.parse(readFileSync(envPath, 'utf8'));
    expect(config.permission).toBe('allow');
    expect(config.autoupdate).toBe(false);
    expect(config.share).toBe('disabled');
    expect(config.snapshot).toBe(false);
    expect(config.mcp.fibe).toEqual({
      type: 'local',
      enabled: true,
      command: ['fibe', 'mcp', 'serve'],
    });
  });

  for (const responseMode of ['json', 'null']) {
    test(`OpenCode structured output survives ${responseMode} response and SSE completion`, async () => {
      const bin = join(TEST_HOME, 'structured-bin');
      mkdirSync(bin, { recursive: true });
      writeFakeOpencode(join(bin, 'opencode'));
      process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
      process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
      process.env.ANTHROPIC_API_KEY = 'test-key';
      process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = responseMode;
      const requestsPath = join(TEST_HOME, 'structured-requests.jsonl');
      process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;
      const strategy = makeStrategy({ getConversationDataDir: () => join(TEST_HOME, 'structured-data'), getEncryptionKey: () => undefined });
      const responseFormat = { type: 'json_schema' as const, schema: { type: 'object' } };
      const output: unknown[] = [];
      await strategy.executePromptStreaming('extract', '', () => undefined, { onStructuredOutput: (value) => output.push(value) }, undefined, { responseFormat });
      expect(output).toEqual([{ answer: 'ok' }]);
      const requests = readFileSync(requestsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(requests.find((r) => r.type === 'message-body').body.format).toEqual(responseFormat);
      process.env.OPENCODE_AGENT_TRANSPORT = 'cli';
      expect(strategy.supportsStructuredOutput()).toBe(false);
      expect(() => strategy.executePromptStreaming('extract', '', () => undefined, undefined, undefined, { responseFormat })).toThrow('active provider or transport');
    });
  }

  test('executePromptStreaming uses OpenCode serve app-server with shared workspace and per-conversation session marker', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const requestsPath = join(TEST_HOME, 'opencode-requests.jsonl');
    process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;
    const defaultDir = join(TEST_HOME, 'default-data');
    const convDir = join(TEST_HOME, 'conversation-data');
    const strategy = makeStrategy({
      getConversationDataDir: () => convDir,
      getDefaultConversationDataDir: () => defaultDir,
      getConversationId: () => 'conversation-a',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    const reasoning: string[] = [];
    const tools: unknown[] = [];
    const plans: unknown[] = [];
    await strategy.executePromptStreaming(
      'hello progress-probe',
      'openai/gpt-5.4',
      (chunk) => chunks.push(chunk),
      { onReasoningChunk: (chunk) => reasoning.push(chunk),
        askQuestions: async () => [['A']], onPlan: p => plans.push(p), onToolProgress: t => tools.push(t) },
    );

    const joinedChunks = chunks.join('');
    expect(plans).toEqual([[{ content: 'Build', status: 'completed' }]]);
    expect(tools[0]).toMatchObject({ id: 'command-id', command: 'pwd', status: 'running' });
    expect(tools[1]).toMatchObject({ id: 'command-id', output: 'ok', status: 'completed' });
    expect(joinedChunks).toContain('fake app-server response');
    expect(joinedChunks).not.toBe(
      'fake app-server responsefake app-server response',
    );
    expect(reasoning.join('')).toContain('thinking');
    expect(readFileSync(join(convDir, '.opencode_session'), 'utf8')).toBe(
      'ses_fakeOpenCodeSession',
    );
    expect(
      existsSync(join(defaultDir, 'opencode_workspace', 'opencode.json')),
    ).toBe(true);
    expect(existsSync(join(convDir, 'opencode_workspace'))).toBe(false);
    expect(readFileSync(requestsPath, 'utf8')).toContain('"answers":[["A"]]');
    expect(await strategy.forkSession('openai/gpt-5.4')).toBe('ses_forked');
    await strategy.compactSession('openai/gpt-5.4');
    expect(readFileSync(join(convDir, '.opencode_session'), 'utf8')).toBe('ses_fakeOpenCodeSession');

    const requests = readFileSync(requestsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            path?: string;
            query?: Record<string, string>;
            body?: Record<string, unknown>;
          },
      );
    const messageRequest = requests.find(
      (request) => request.type === 'message-body',
    );
    expect(messageRequest?.body?.model).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5.4',
    });
    expect(messageRequest?.query?.directory).toBe(
      join(defaultDir, 'opencode_workspace'),
    );
  });

  test('executePromptStreaming dedupes deltas that arrive after a full text snapshot', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_EVENT_ORDER = 'snapshot-first';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'snapshot-first-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'conversation-snapshot-first',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks.join('')).toBe('fake app-server response');
  });

  test('executePromptStreaming accepts null app-server message responses when SSE delivered output', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'null';
    process.env.OPENCODE_FAKE_MESSAGE = 'sse-only response';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'null-message-response-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'null-message-response',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks.join('')).toContain('sse-only response');
  });

  test('executePromptStreaming waits for SSE output when app-server responds before events', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'null-before-events';
    process.env.OPENCODE_FAKE_MESSAGE = 'delayed sse response';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'delayed-null-message-response-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'delayed-null-message-response',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks.join('')).toContain('delayed sse response');
  });

  test('executePromptStreaming completes from SSE output when app-server message POST does not finish', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'hang-after-events';
    process.env.OPENCODE_FAKE_MESSAGE = 'sse post hang response';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'hanging-message-post-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'hanging-message-post',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks.join('')).toContain('sse post hang response');
  });

  test('executePromptStreaming waits for app-server idle after streamed output', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'output-no-idle';
    process.env.OPENCODE_FAKE_MESSAGE = 'partial output without idle';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '50';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'output-no-idle-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'output-no-idle',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await expect(
      strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
        chunks.push(chunk),
      ),
    ).rejects.toThrow(
      'no session.idle or session.error received after assistant output',
    );
    expect(chunks.join('')).toContain('partial output');
  });

  test('executePromptStreaming waits for app-server idle after a JSON response', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'response-before-idle';
    process.env.OPENCODE_FAKE_MESSAGE = 'json response before idle';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'response-before-idle-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'response-before-idle',
      getEncryptionKey: () => undefined,
    });

    const startedAt = Date.now();
    const chunks: string[] = [];
    await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
      chunks.push(chunk),
    );

    expect(chunks.join('')).toContain('json response before idle');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50);
  });

  test('executePromptStreaming surfaces app-server session errors after a JSON response', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE =
      'response-before-session-error';
    process.env.OPENCODE_FAKE_MESSAGE = 'json response before delayed error';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'response-before-session-error-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'response-before-session-error',
      getEncryptionKey: () => undefined,
    });

    const chunks: string[] = [];
    await expect(
      strategy.executePromptStreaming('hello', 'openai/gpt-5.4', (chunk) =>
        chunks.push(chunk),
      ),
    ).rejects.toThrow('delayed provider failure');
    expect(chunks.join('')).toContain('json response before delayed error');
    // This is a resumable session identity created before the turn, not a success receipt.
    expect(
      readFileSync(
        join(
          TEST_HOME,
          'response-before-session-error-conv',
          '.opencode_session',
        ),
        'utf8',
      ),
    ).toBe('ses_fakeOpenCodeSession');
  });

  test('executePromptStreaming times out and clears session when app-server returns no output or idle event', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'empty-no-idle';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '50';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const convDir = join(TEST_HOME, 'empty-no-idle-conv');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, '.opencode_session'),
      'ses_existingOpenCodeSession',
    );
    const strategy = makeStrategy({
      getConversationDataDir: () => convDir,
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'empty-no-idle',
      getEncryptionKey: () => undefined,
    });

    await expect(
      strategy.executePromptStreaming(
        'hello',
        'openai/gpt-5.4',
        () => undefined,
      ),
    ).rejects.toThrow('OpenCode app-server turn timed out after 50ms');
    expect(existsSync(join(convDir, '.opencode_session'))).toBe(false);
  });

  test('executePromptStreaming surfaces app-server session errors', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'session-error';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '1000';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'session-error-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'session-error',
      getEncryptionKey: () => undefined,
    });

    await expect(
      strategy.executePromptStreaming(
        'hello',
        'openai/gpt-5.4',
        () => undefined,
      ),
    ).rejects.toThrow('fake provider failure');
  });

  test('executePromptStreaming surfaces OpenCode app-server provider output failures without prompt leakage', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'provider-log-quota';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '2000';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'provider-log-quota-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'provider-log-quota',
      getEncryptionKey: () => undefined,
    });

    let message = '';
    try {
      await strategy.executePromptStreaming(
        'hello',
        'openai/gpt-5.4',
        () => undefined,
      );
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('OpenCode provider quota/rate limit exhausted');
    expect(message).not.toContain('prompt-body-that-must-not-leak');
    expect(message).not.toContain('sk-test-secret');
  });

  test('executePromptStreaming includes a short redacted excerpt from a plain provider failure', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'plain-provider-error';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '2000';
    process.env.ANTHROPIC_API_KEY = 'configured-opaque-value';
    const nativeData = join(TEST_HOME, 'plain-provider-auth');
    process.env.SESSION_DIR = nativeData;
    mkdirSync(nativeData, { recursive: true });
    writeFileSync(join(nativeData, 'auth.json'), JSON.stringify({
      openai: { type: 'oauth', access: 'native-opaque-value' },
    }));

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'plain-provider-error-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'plain-provider-error',
      getEncryptionKey: () => undefined,
    });

    let message = '';
    try {
      await strategy.executePromptStreaming('hello', 'openai/gpt-5.4', () => undefined);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('OpenCode provider app-server request failed');
    expect(message).toContain('helper exit code 127; Bearer [redacted]; x-api-key=[redacted]; configured [redacted]; native [redacted]');
    for (const hidden of ['HTTP 127', 'private-token-value', 'header-key-value', 'configured-opaque-value', 'native-opaque-value', 'too-far']) {
      expect(message).not.toContain(hidden);
    }
  });

  test('executePromptStreaming classifies structured app-server quota errors before auth-like messages', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'structured-session-quota';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '2000';
    process.env.ANTHROPIC_API_KEY = 'test-key';

    const strategy = makeStrategy({
      getConversationDataDir: () =>
        join(TEST_HOME, 'structured-session-quota-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'structured-session-quota',
      getEncryptionKey: () => undefined,
    });

    let message = '';
    try {
      await strategy.executePromptStreaming(
        'hello',
        'google/gemini-2.5-flash-lite',
        () => undefined,
      );
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('OpenCode provider quota/rate limit exhausted');
    expect(message).not.toContain('OpenCode provider authentication failed');
    expect(message).not.toContain('prompt-body-that-must-not-leak');
    expect(message).not.toContain('sk-test-secret');
  });

  test('executePromptStreaming posts one OpenCode app-server message per user turn', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const requestsPath = join(TEST_HOME, 'opencode-sequential-requests.jsonl');
    process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'opencode-sequential-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'opencode-sequential',
      getEncryptionKey: () => undefined,
    });
    const chunks: string[] = [];

    process.env.OPENCODE_FAKE_MESSAGE = 'first opencode response';
    await strategy.executePromptStreaming(
      'first turn',
      'openai/gpt-5.4',
      (chunk) => chunks.push(chunk),
    );
    process.env.OPENCODE_FAKE_MESSAGE = 'second opencode response';
    await strategy.executePromptStreaming(
      'second turn',
      'openai/gpt-5.4',
      (chunk) => chunks.push(chunk),
    );

    const requests = readFileSync(requestsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            path?: string;
            body?: { parts?: Array<{ text?: string }> };
          },
      );
    const messageRequests = requests.filter(
      (request) => request.type === 'message-body',
    );
    expect(chunks.join('')).toBe(
      'first opencode responsesecond opencode response',
    );
    expect(messageRequests).toHaveLength(2);
    expect(messageRequests[0].body?.parts?.[0]?.text).toBe('first turn');
    expect(messageRequests[1].body?.parts?.[0]?.text).toBe('second turn');
    expect(
      requests.filter((request) => request.type === 'create-session-body'),
    ).toHaveLength(1);
    expect(
      requests.some(
        (request) => request.path === '/session/ses_fakeOpenCodeSession',
      ),
    ).toBe(true);
  });

  function appServerFixture() {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENAI_API_KEY = 'test-key';

    const requestsPath = join(TEST_HOME, 'lifecycle-requests.jsonl');
    process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;
    const requests = (): Array<{ type?: string; pid?: number; sessionID?: string; path?: string }> =>
      readFileSync(requestsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const pids = () => requests().flatMap((request) => request.pid ?? []);
    const data = {
      getConversationDataDir: () => join(TEST_HOME, 'lifecycle-conv'),
      getConversationId: () => 'lifecycle',
    };
    return { data, requests, pids };
  }

  const model = 'openai/gpt-4o-mini';
  const noChunk = () => undefined;

  test('reuses one server across turns and connection strategies for the same conversation', async () => {
    const { data, requests, pids } = appServerFixture();
    const registry = new StrategyRegistryService({} as never);
    const previousProvider = process.env.AGENT_PROVIDER;
    process.env.AGENT_PROVIDER = 'opencode';
    try {
      const first = registry.resolveStrategy(data);
      const second = registry.resolveStrategy(data);
      expect(first).not.toBe(second);
      const chunks: string[] = [];
      await first.executePromptStreaming('first turn', model, (chunk) => chunks.push(chunk));
      first.interruptAgent?.(); // An idle WebSocket disconnect must leave the server usable.
      await second.executePromptStreaming('second turn', model, (chunk) => chunks.push(chunk));

      expect(pids()).toHaveLength(1);
      const sent = requests().filter((request) => request.type === 'message-body');
      expect(sent.map((request) => request.sessionID)).toEqual([
        'ses_fakeOpenCodeSession',
        'ses_fakeOpenCodeSession',
      ]);
      expect(chunks.join('')).toBe('fake app-server responsefake app-server response');
      expect(requests().filter((request) => request.type === 'create-session-body')).toHaveLength(1);
    } finally {
      await registry.onModuleDestroy();
      if (previousProvider === undefined) delete process.env.AGENT_PROVIDER;
      else process.env.AGENT_PROVIDER = previousProvider;
    }
  });

  test('restarts on model, MCP, native auth and workspace config changes', async () => {
    const { data, pids, requests } = appServerFixture();
    const strategy = makeStrategy(data);
    const send = (modelName: string) => strategy.executePromptStreaming('prompt', modelName, noChunk);
    await send(model);
    const otherModel = 'openai/gpt-5.4';
    await send(otherModel);
    expect(pids()).toHaveLength(2);

    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: { docker: { enabled: false } } });
    await send(otherModel);
    expect(pids()).toHaveLength(3);

    const authDir = join(TEST_HOME, '.local', 'share', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, 'auth.json'), JSON.stringify({ openai: { type: 'api', key: 'another-key' } }));
    await send(otherModel);
    expect(pids()).toHaveLength(4);

    writeFileSync(join(strategy.getWorkingDir(), 'opencode.json'), JSON.stringify({ autoupdate: false }));
    await send(otherModel);
    expect(pids()).toHaveLength(5);
    expect(new Set(pids()).size).toBe(5);
    expect(requests().filter((request) => request.type === 'create-session-body')).toHaveLength(1);
  });

  test('a stalled reused server is replaced without its exit failing the turn', async () => {
    const { data, requests, pids } = appServerFixture();
    process.env.OPENCODE_FAKE_MODE = 'first-server-stalls-session-check';
    process.env.OPENCODE_FAKE_MESSAGE = 'per-turn';
    const strategy = makeStrategy(data);
    const chunks: string[] = [];
    await strategy.executePromptStreaming('first turn', model, (chunk) => chunks.push(chunk));
    await strategy.executePromptStreaming('second turn', model, (chunk) => chunks.push(chunk));

    expect(pids()).toHaveLength(2);
    expect(chunks.join('')).toBe('reply-1reply-1');
    expect(requests().filter((request) => request.type === 'create-session-body')).toHaveLength(1);
    expect(
      requests().filter((request) => request.type === 'message-body').map((request) => request.sessionID),
    ).toEqual(['ses_fakeOpenCodeSession', 'ses_fakeOpenCodeSession']);
  }, 20_000);

  test('restarts a crashed server and resumes the saved session', async () => {
    const { data, requests, pids } = appServerFixture();
    const strategy = makeStrategy(data);
    await strategy.executePromptStreaming('first turn', model, noChunk);
    const [pid] = pids();
    process.kill(pid, 'SIGKILL');
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
        break;
      }
      await Bun.sleep(10);
    }

    await strategy.executePromptStreaming('second turn', model, noChunk);
    expect(pids()).toHaveLength(2);
    expect(requests().filter((request) => request.type === 'create-session-body')).toHaveLength(1);
    expect(requests().filter((request) => request.path === '/session/ses_fakeOpenCodeSession')).toHaveLength(1);
  });

  test('interrupts a reused turn, sends the abort request and releases its server', async () => {
    const { data, requests, pids } = appServerFixture();
    process.env.OPENCODE_FAKE_MESSAGE_RESPONSE = 'second-turn-hangs';
    const strategy = makeStrategy(data);
    await strategy.executePromptStreaming('first turn', model, noChunk);
    let receivedOutput!: () => void;
    const visibleOutput = new Promise<void>((resolve) => { receivedOutput = resolve; });
    const turn = strategy.executePromptStreaming('second turn', model, receivedOutput);
    void turn.catch(() => undefined);
    await visibleOutput;
    expect(pids()).toHaveLength(1);
    strategy.interruptAgent();

    await expect(turn).rejects.toThrow('INTERRUPTED');
    expect(requests().filter((request) => request.type === 'abort')).toHaveLength(1);
    expect(() => process.kill(pids()[0], 0)).toThrow();
    await strategy.executePromptStreaming('third turn', model, noChunk);
    expect(pids()).toHaveLength(2);
  });

  test('stops the reusable server on application shutdown', async () => {
    const { data, pids } = appServerFixture();
    const registry = new StrategyRegistryService({} as never);
    const previousProvider = process.env.AGENT_PROVIDER;
    process.env.AGENT_PROVIDER = 'opencode';
    try {
      await registry.resolveStrategy(data).executePromptStreaming('start', model, noChunk);
      const [pid] = pids();
      expect(process.kill(pid, 0)).toBe(true);
      await registry.onModuleDestroy();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await registry.onModuleDestroy();
      if (previousProvider === undefined) delete process.env.AGENT_PROVIDER;
      else process.env.AGENT_PROVIDER = previousProvider;
    }
  });

  test('executePromptStreaming ignores replayed app-server events before the current user turn', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.OPENCODE_FAKE_REPLAY_PREVIOUS_EVENTS = '1';
    process.env.OPENCODE_FAKE_MESSAGE = 'current opencode response';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const requestsPath = join(TEST_HOME, 'opencode-replay-requests.jsonl');
    process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'opencode-replay-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'opencode-replay',
      getEncryptionKey: () => undefined,
    });
    const chunks: string[] = [];

    await strategy.executePromptStreaming(
      'current turn',
      'openai/gpt-5.4',
      (chunk) => chunks.push(chunk),
    );

    const requests = readFileSync(requestsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            body?: { parts?: Array<{ text?: string }> };
          },
      );
    const messageRequests = requests.filter(
      (request) => request.type === 'message-body',
    );
    expect(chunks.join('')).toBe('current opencode response');
    expect(chunks.join('')).not.toContain('stale replay response');
    expect(messageRequests).toHaveLength(1);
    expect(messageRequests[0].body?.parts?.[0]?.text).toBe('current turn');
  });

  test('executePromptStreaming app-server clears stale OpenCode session marker on missing session', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    process.env.OPENCODE_FAKE_MODE = 'missing-session';

    const convDir = join(TEST_HOME, 'stale-app-server-conv');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(
      join(convDir, '.opencode_session'),
      'ses_staleOpenCodeSession',
    );
    const strategy = makeStrategy({
      getConversationDataDir: () => convDir,
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'conversation-b',
      getEncryptionKey: () => undefined,
    });

    await expect(
      strategy.executePromptStreaming(
        'hello',
        'openai/gpt-5.4',
        () => undefined,
      ),
    ).rejects.toThrow(
      'No conversation found with session ID: ses_staleOpenCodeSession',
    );
    expect(existsSync(join(convDir, '.opencode_session'))).toBe(false);
  });

  test('steerAgent degrades to queued app-server input for OpenCode', async () => {
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const requestsPath = join(TEST_HOME, 'opencode-steer-requests.jsonl');
    process.env.OPENCODE_FAKE_REQUESTS_PATH = requestsPath;

    const strategy = makeStrategy({
      getConversationDataDir: () => join(TEST_HOME, 'steer-conv'),
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'conversation-c',
      getEncryptionKey: () => undefined,
    });
    strategy.steerAgent('adjust course');

    await strategy.executePromptStreaming(
      'continue',
      'openai/gpt-5.4',
      () => undefined,
    );

    const requests = readFileSync(requestsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            body?: { parts?: Array<{ text?: string }> };
          },
      );
    const messageRequest = requests.find(
      (request) => request.type === 'message-body',
    );
    expect(messageRequest?.body?.parts?.[0]?.text).toContain(
      '[Operator Interruption]',
    );
    expect(messageRequest?.body?.parts?.[0]?.text).toContain('adjust course');
    expect(messageRequest?.body?.parts?.[0]?.text).toContain('continue');
  });

  test('completes 6 reused turns without [MODE] when user part and assistant parentID arrive before user role and closes HTTP connections', async () => {
    const { data, requests, pids } = appServerFixture();
    process.env.OPENCODE_FAKE_EVENT_ORDER = 'part-before-user-no-mode';
    process.env.OPENCODE_FAKE_MESSAGE = 'per-turn';
    process.env.OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = '500';
    const strategy = makeStrategy(data);

    for (let turn = 1; turn <= 6; turn++) {
      const chunks: string[] = [];
      await strategy.executePromptStreaming(
        `Runtime matrix follow-up ${turn}. Reply with one concise sentence.`,
        model,
        (chunk) => chunks.push(chunk),
      );
      expect(chunks.join('')).toBe(`reply-${turn}`);
    }

    expect(pids()).toHaveLength(1);
    const httpCalls = requests().filter((request) => Boolean(request.path));
    expect(httpCalls.length).toBeGreaterThanOrEqual(13);
    for (const call of httpCalls) {
      expect((call as { connection?: string }).connection).toBe('close');
    }
    const promptAsyncCalls = requests().filter(
      (request) => (request as { endpoint?: string }).endpoint === 'prompt_async',
    );
    expect(promptAsyncCalls).toHaveLength(6);
  });
});

describe('OpencodeStrategy app-server SSE filtering', () => {
  const savedFilterEnv: Record<string, string | undefined> = {};
  const filterEnvKeys = [
    'HOME',
    'PATH',
    'ANTHROPIC_API_KEY',
    'OPENCODE_AGENT_TRANSPORT',
    'OPENCODE_FAKE_MESSAGE',
    'OPENCODE_FAKE_MESSAGE_RESPONSE',
    'OPENCODE_FAKE_ENV_PATH',
    'OPENCODE_FAKE_ARGS_PATH',
    'OPENCODE_FAKE_MODE',
    'OPENCODE_FAKE_REQUESTS_PATH',
    'OPENCODE_CONFIG_CONTENT',
    'SUBAGENT_MODELS',
    'OPENCODE_USE_APP_SERVER',
    'OPENCODE_FAKE_SESSION_ID',
  ] as const;

  beforeEach(() => {
    for (const k of filterEnvKeys) savedFilterEnv[k] = process.env[k];
    process.env.HOME = TEST_HOME;
    process.env.OPENCODE_AGENT_TRANSPORT = 'app-server';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    delete process.env.OPENCODE_FAKE_MODE;
    delete process.env.OPENCODE_FAKE_MESSAGE;
    delete process.env.OPENCODE_FAKE_MESSAGE_RESPONSE;
    if (existsSync(TEST_HOME))
      rmSync(TEST_HOME, { recursive: true, force: true });
    mkdirSync(TEST_HOME, { recursive: true });
    const fakeBinDir = join(TEST_HOME, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFakeOpencode(join(fakeBinDir, 'opencode'));
    process.env.PATH = `${fakeBinDir}:${process.env.PATH ?? ''}`;
  });

  afterEach(async () => {
    await stopStrategies();
    for (const k of filterEnvKeys) {
      if (savedFilterEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedFilterEnv[k];
    }
    if (existsSync(TEST_HOME))
      rmSync(TEST_HOME, { recursive: true, force: true });
  });

  function makeFilterStrategy(convDir: string) {
    return makeStrategy({
      getConversationDataDir: () => convDir,
      getDefaultConversationDataDir: () => join(TEST_HOME, 'default-data'),
      getConversationId: () => 'filter-test-conv',
      getEncryptionKey: () => undefined,
    });
  }

  test('does not echo the user prompt in assistant chunks', async () => {
    const convDir = join(TEST_HOME, 'filter-conv-1');
    const strategy = makeFilterStrategy(convDir);
    const chunks: string[] = [];
    await strategy.executePromptStreaming(
      'say only hi',
      'openai/gpt-5.4',
      (c) => chunks.push(c),
    );
    const joined = chunks.join('');
    expect(joined).not.toContain('say only hi');
    expect(joined).toContain('fake app-server response');
    expect(joined).not.toContain('say only hi');
  });

  test('user-message text part with [MODE] prefix is excluded from assistant chunks', async () => {
    // The fake server emits a user-message part: "[MODE]Casting...[/MODE]\n<prompt>"
    // This must never appear in the assistant output chunks
    const convDir = join(TEST_HOME, 'filter-conv-2');
    const strategy = makeFilterStrategy(convDir);
    const chunks: string[] = [];
    await strategy.executePromptStreaming(
      'unique-test-prompt-xyz',
      'openai/gpt-5.4',
      (c) => chunks.push(c),
    );
    const joined = chunks.join('');
    expect(joined).not.toContain('[MODE]');
    expect(joined).not.toContain('[/MODE]');
    expect(joined).not.toContain('unique-test-prompt-xyz');
    expect(joined).toContain('fake app-server response');
  });

  test('assistant content streams via deltas without user prompt contamination', async () => {
    process.env.OPENCODE_FAKE_MESSAGE = 'DELTA_RESPONSE';
    const convDir = join(TEST_HOME, 'filter-conv-3');
    const strategy = makeFilterStrategy(convDir);
    const chunks: string[] = [];
    await strategy.executePromptStreaming(
      'my secret prompt',
      'openai/gpt-5.4',
      (c) => chunks.push(c),
    );
    const joined = chunks.join('');
    expect(joined).not.toContain('my secret prompt');
    expect(joined).toContain('DELTA_RESPONSE');
  });

  test('reasoning chunks stream separately without user prompt contamination', async () => {
    const convDir = join(TEST_HOME, 'filter-conv-4');
    const strategy = makeFilterStrategy(convDir);
    const chunks: string[] = [];
    const reasoning: string[] = [];
    await strategy.executePromptStreaming(
      'think and respond',
      'openai/gpt-5.4',
      (c) => chunks.push(c),
      { onReasoningChunk: (c) => reasoning.push(c) },
    );
    expect(reasoning.join('')).toContain('thinking');
    expect(chunks.join('')).not.toContain('think and respond');
    expect(chunks.join('')).toContain('fake app-server response');
  });
});

describe('buildOpencodeRunArgs', () => {
  test('places `--` immediately before the prompt so opencode treats it as a positional', () => {
    const args = buildOpencodeRunArgs(
      'hello',
      ['--model', 'openai/gpt-5.4'],
      null,
    );
    expect(args).toEqual([
      'run',
      '--model',
      'openai/gpt-5.4',
      '--thinking',
      '--format',
      'json',
      '--',
      'hello',
    ]);
  });

  test('still delimits the prompt with `--` when it starts with a dash (markdown bullet)', () => {
    const dashPrompt = '- bullet from system prompt\n[SYSCHECK]';
    const args = buildOpencodeRunArgs(
      dashPrompt,
      ['--model', 'openai/gpt-5.4'],
      null,
    );
    const separatorIndex = args.indexOf('--');
    expect(separatorIndex).toBeGreaterThan(-1);
    expect(args[separatorIndex + 1]).toBe(dashPrompt);
    expect(args[args.length - 1]).toBe(dashPrompt);
  });

  test('resumes the exact saved session', () => {
    const args = buildOpencodeRunArgs('hi', [], 'session-123');
    expect(args).toEqual([
      'run',
      '--session',
      'session-123',
      '--thinking',
      '--format',
      'json',
      '--',
      'hi',
    ]);
  });
});

describe('OpencodeStrategy workspace git boundary', () => {
  test('initializes a .git boundary in non-repository workspaces and preserves ancestor .git boundaries', () => {
    const isolatedRoot = join(tmpdir(), `fibe-oc-git-boundary-${process.pid}-${Date.now()}`);
    const workspace = join(isolatedRoot, 'opencode_workspace');
    const repoRoot = join(isolatedRoot, 'existing_repo');
    const nestedWorkspace = join(repoRoot, 'subdir');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    mkdirSync(nestedWorkspace, { recursive: true });
    try {
      const strategy = makeStrategy();
      const ensureYolo = (
        strategy as unknown as { ensureYoloConfig: (dir: string) => void }
      ).ensureYoloConfig.bind(strategy);

      ensureYolo(workspace);
      expect(existsSync(join(workspace, 'opencode.json'))).toBe(true);
      expect(JSON.parse(readFileSync(join(workspace, 'opencode.json'), 'utf8')).snapshot).toBe(false);
      expect(existsSync(join(workspace, '.git'))).toBe(true);

      ensureYolo(nestedWorkspace);
      expect(existsSync(join(nestedWorkspace, 'opencode.json'))).toBe(true);
      expect(existsSync(join(nestedWorkspace, '.git'))).toBe(false);
    } finally {
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });
});

describe('OpenCode config dir dependency install', () => {
  const lockDeps = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages[''].dependencies;

  test('marks a pristine config dir as installed so OpenCode skips its in-process npm install', () => {
    const dir = join(tmpdir(), `fibe-oc-settle-${process.pid}-${Date.now()}`, 'opencode');
    try {
      expect(settleOpencodeConfigDirDependencies(dir)).toBe(true);
      expect(existsSync(join(dir, 'node_modules'))).toBe(true);
      expect(lockDeps(dir)).toEqual({ '@opencode-ai/plugin': '*' });
      expect(settleOpencodeConfigDirDependencies(dir)).toBe(false);
    } finally {
      rmSync(dirname(dir), { recursive: true, force: true });
    }
  });

  test('settles a half-finished install that only declares the plugin and preserves lock entries', () => {
    const dir = join(tmpdir(), `fibe-oc-settle-partial-${process.pid}-${Date.now()}`);
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@opencode-ai/plugin': '1.18.34' } }));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/zod': { version: '4.0.0' } } }));
    try {
      expect(settleOpencodeConfigDirDependencies(dir)).toBe(true);
      const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      expect(lock.packages['node_modules/zod']).toEqual({ version: '4.0.0' });
      expect(lock.packages[''].dependencies).toEqual({ '@opencode-ai/plugin': '*' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('leaves user-managed config dependencies and unreadable lockfiles to OpenCode', () => {
    const userDir = join(tmpdir(), `fibe-oc-settle-user-${process.pid}-${Date.now()}`);
    const brokenDir = `${userDir}-broken`;
    mkdirSync(userDir, { recursive: true });
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(userDir, 'package.json'), JSON.stringify({ dependencies: { 'opencode-foo': '1.0.0' } }));
    writeFileSync(join(brokenDir, 'package-lock.json'), '{not json');
    try {
      expect(settleOpencodeConfigDirDependencies(userDir)).toBe(false);
      expect(existsSync(join(userDir, 'node_modules'))).toBe(false);
      expect(existsSync(join(userDir, 'package-lock.json'))).toBe(false);
      expect(settleOpencodeConfigDirDependencies(brokenDir)).toBe(false);
      expect(readFileSync(join(brokenDir, 'package-lock.json'), 'utf8')).toBe('{not json');
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(brokenDir, { recursive: true, force: true });
    }
  });

  test('lists the same config dirs OpenCode installs into, bounded by the workspace .git', () => {
    const root = realpathSync(tmpdir());
    const base = join(root, `fibe-oc-dirs-${process.pid}-${Date.now()}`);
    const home = join(base, 'home');
    const workspace = join(base, 'data', 'conv', 'opencode_workspace');
    mkdirSync(join(workspace, '.git'), { recursive: true });
    mkdirSync(join(workspace, '.opencode', 'skills'), { recursive: true });
    mkdirSync(join(base, 'data', '.opencode'), { recursive: true }); // Above the .git boundary.
    mkdirSync(join(home, '.opencode'), { recursive: true });
    try {
      expect(opencodeConfigInstallDirs(workspace, { HOME: home, OPENCODE_CONFIG_DIR: join(base, 'extra') })).toEqual([
        join(home, '.config', 'opencode'),
        join(workspace, '.opencode'),
        join(home, '.opencode'),
        join(base, 'extra'),
      ]);
      expect(opencodeConfigInstallDirs(workspace, { HOME: home, XDG_CONFIG_HOME: join(base, 'xdg'), OPENCODE_DISABLE_PROJECT_CONFIG: '1' })).toEqual([
        join(base, 'xdg', 'opencode'),
        join(home, '.opencode'),
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('ensureYoloConfig settles the global and workspace config dirs before OpenCode boots', () => {
    const base = join(tmpdir(), `fibe-oc-yolo-settle-${process.pid}-${Date.now()}`);
    const workspace = join(base, 'opencode_workspace');
    mkdirSync(join(workspace, '.opencode'), { recursive: true });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = join(base, 'home');
    delete process.env.XDG_CONFIG_HOME;
    try {
      const strategy = makeStrategy();
      (strategy as unknown as { ensureYoloConfig: (dir: string) => void }).ensureYoloConfig(workspace);
      expect(lockDeps(join(base, 'home', '.config', 'opencode'))).toEqual({ '@opencode-ai/plugin': '*' });
      expect(lockDeps(join(workspace, '.opencode'))).toEqual({ '@opencode-ai/plugin': '*' });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
