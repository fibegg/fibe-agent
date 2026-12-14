import { ClaudeTasks } from './claude-tasks';
import { claudeRoleHooks, subagentModels } from './subagent-models';
import { claudeAnswers, elicit } from './provider-questions';
import type { ProviderUsageSnapshot } from '@shared/types';
import { readUsageCommand } from '../provider-usage/provider-usage-command';
import { applyWindowRollover, asRecord, nonnegative, sessionUsage, usageSnapshot } from '../provider-usage/provider-usage.snapshot';
import {
  claudeAuthUsage,
  claudePlanLabel,
  claudeRateLimits,
  fetchClaudeOAuthUsage,
} from './claude-provider-usage';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { resolveEffort } from '@shared/effort.constants';
import { detectProviderAuthFailure } from '@shared/provider-auth-errors';
import type {
  AgentRuntimeOptions,
  AuthConnection,
  ConversationDataDirProvider,
  LogoutConnection,
  ProviderUsageRefreshContext,
  StreamingCallbacks,
  SteerAgentResult,
  ToolEvent,
} from './strategy.types';
import { INTERRUPTED_MESSAGE } from './strategy.types';
import { AbstractCLIStrategy } from './abstract-cli.strategy';
import { buildProviderArgs, type ProviderArgsConfig } from './provider-args';
import { getEnrichedPath, resolveClaude } from './resolve-claude';
import { toolUseToEvent } from './tool-use-to-event';
import { resolveLocalMcpLaunch } from '../local-mcp/local-mcp-launch';
import type {
  McpServerConfig,
  Options as ClaudeSdkOptions,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

const CLAUDE_OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
const CLAUDE_API_TOKEN_ENVS = ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'] as const;
const PLAYGROUND_DIR = join(process.cwd(), 'playground');
const CLAUDE_WORKSPACE_SUBDIR = 'claude_workspace';
const SESSION_MARKER_FILE = '.claude_session';
const CLAUDE_SDK_CLIENT_APP = 'fibe-agent/claude-sdk';
const SDK_INTERRUPTED_ERROR_NAME = 'AbortError';
const CLAUDE_INTERRUPT_FORCE_CLOSE_MS = 2_000;
const DEFAULT_CLAUDE_SDK_EVENT_TIMEOUT_MS = 180_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CLAUDE_PROVIDER_ARGS_CONFIG: ProviderArgsConfig = {
  defaultArgs: {},
  blockedArgs: {
    '--dangerously-skip-permissions': true,
    '--no-chrome': true,
    '--effort': false,
    '--model': false,
    '--resume': false,
    '--session-id': false,
    '--output-format': false,
    '--input-format': false,
    '-p': false,
  },
};

type ClaudeSdkQueryFunction =
  (typeof import('@anthropic-ai/claude-agent-sdk'))['query'];
type RuntimeClaudeAgentSdkModule = {
  query?: unknown;
  default?: {
    query?: unknown;
  };
};

function getClaudeConfigDir(): string {
  return (
    process.env.SESSION_DIR || join(process.env.HOME ?? '/home/node', '.claude')
  );
}

function isNativeHomeFallback(home: string | undefined): boolean {
  return !home || home === '/home/node' || home === '/home/claude';
}

function getClaudeHomeDir(): string {
  const sessionDir = process.env.SESSION_DIR;
  const home = process.env.HOME?.trim();
  if (sessionDir && isNativeHomeFallback(home)) return dirname(sessionDir);
  return home || '/home/node';
}

function getClaudeXdgEnv(): Record<string, string> {
  if (!process.env.SESSION_DIR) return {};
  const homeDir = getClaudeHomeDir();
  const env: Record<string, string> = {};
  if (!process.env.XDG_CONFIG_HOME?.trim())
    env.XDG_CONFIG_HOME = join(homeDir, '.config');
  if (!process.env.XDG_DATA_HOME?.trim())
    env.XDG_DATA_HOME = join(homeDir, '.local', 'share');
  if (!process.env.XDG_STATE_HOME?.trim())
    env.XDG_STATE_HOME = join(homeDir, '.local', 'state');
  if (!process.env.XDG_CACHE_HOME?.trim())
    env.XDG_CACHE_HOME = join(homeDir, '.cache');
  return env;
}

function claudeProcessDefaults(): Record<string, string> {
  const env: Record<string, string> = {};
  if (!process.env.BROWSER?.trim()) env.BROWSER = '/bin/true';
  if (!process.env.DISPLAY?.trim()) env.DISPLAY = '';
  return env;
}

function getTokenFilePath(): string {
  return join(getClaudeConfigDir(), 'agent_token.txt');
}

function localMcpServer(): McpServerConfig {
  const launch = resolveLocalMcpLaunch({
    PORT: process.env['PORT'],
  });

  return {
    type: 'stdio',
    command: launch.command,
    args: launch.args,
    env: launch.env,
  };
}

function inlineMcpServers(): Record<string, McpServerConfig> {
  return {
    'fibe-local': localMcpServer(),
  };
}

function providerTokensToExtraArgs(
  tokens: string[],
): Record<string, string | null> {
  const args: Record<string, string | null> = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (key === 'dangerously-skip-permissions') continue;
    const next = tokens[i + 1];
    if (next && !next.startsWith('-')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = null;
    }
  }
  return args;
}

async function loadClaudeAgentSdkQuery(): Promise<ClaudeSdkQueryFunction> {
  const sdk = (await import(
    '@anthropic-ai/claude-agent-sdk'
  )) as RuntimeClaudeAgentSdkModule;
  const candidate = sdk.query ?? sdk.default?.query;
  if (typeof candidate !== 'function') {
    const exportsList = Object.keys(sdk).sort().join(', ') || '(none)';
    throw new Error(
      `@anthropic-ai/claude-agent-sdk query export is unavailable; expected function, got ${typeof candidate}. Exports: ${exportsList}`,
    );
  }
  return candidate as ClaudeSdkQueryFunction;
}

function userTextMessage(
  text: string,
  sessionId: string | null,
): SDKUserMessage {
  return {
    type: 'user',
    session_id: sessionId ?? '',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
  };
}

function messageSessionId(message: SDKMessage): string | null {
  const maybe = message as { session_id?: unknown };
  return typeof maybe.session_id === 'string' && maybe.session_id.trim()
    ? maybe.session_id.trim()
    : null;
}

function usageFromObject(
  usage: unknown,
  fallback?: { inputTokens: number; outputTokens: number } | null,
): { inputTokens: number; outputTokens: number } | null {
  if (!usage || typeof usage !== 'object') return fallback ?? null;
  const u = usage as {
    input_tokens?: number;
    output_tokens?: number;
    inputTokens?: number;
    outputTokens?: number;
  };
  const inputTokens =
    typeof u.input_tokens === 'number'
      ? u.input_tokens
      : typeof u.inputTokens === 'number'
        ? u.inputTokens
        : (fallback?.inputTokens ?? 0);
  const outputTokens =
    typeof u.output_tokens === 'number'
      ? u.output_tokens
      : typeof u.outputTokens === 'number'
        ? u.outputTokens
        : (fallback?.outputTokens ?? 0);
  return { inputTokens, outputTokens };
}

function assistantText(message: SDKMessage): string | null {
  if (message.type !== 'assistant') return null;
  const blocks = message.message.content as Array<{
    type: string;
    text?: string;
  }>;
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
  return text || null;
}

function isRecoverableResumeExit(message: string): boolean {
  return (
    /\bpty_exited:\s*code=1\b/i.test(message) ||
    /No conversation found with session ID/i.test(message)
  );
}

function claudeSdkEventTimeoutMs(): number {
  const configured = Number(process.env.CLAUDE_SDK_EVENT_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured >= 0) return configured;
  return DEFAULT_CLAUDE_SDK_EVENT_TIMEOUT_MS;
}

class AsyncMessageQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly queued: T[] = [];
  private waiter: ((value: IteratorResult<T>) => void) | null = null;
  private closed = false;

  enqueue(value: T): void {
    if (this.closed)
      throw new Error('Cannot enqueue into a closed Claude SDK input stream');
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ done: false, value });
      return;
    }
    this.queued.push(value);
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ done: true, value: undefined });
    }
  }

  next(): Promise<IteratorResult<T>> {
    if (this.queued.length) {
      const value = this.queued.shift() as T;
      return Promise.resolve({ done: false, value });
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }
}

interface ClaudeSdkConversationRecord {
  query: ClaudeSdkQuery;
  questions: { pending: number; onChange?: () => void };
  input: AsyncMessageQueue<SDKUserMessage>;
  iterator: AsyncIterator<SDKMessage>;
  recordKey: string;
  workspaceDir: string;
  sessionId: string | null;
  busy: boolean;
  closed: boolean;
}

interface StreamTurnState {
  tasks?: ClaudeTasks;
  hasParentPlan?: boolean;
  inThinking: boolean;
  currentToolBlock: { name?: string; inputStr: string } | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  emittedVisibleOutput: boolean;
  emittedTextDelta: boolean;
  errorText: string;
  sessionId: string | null;
  resumedSessionId?: string | null;
}

type ClaudeAuthCredential =
  | { kind: 'oauth'; value: string }
  | {
      kind: 'api';
      value: string;
      envKey?: (typeof CLAUDE_API_TOKEN_ENVS)[number];
    };

export class ClaudeSdkStrategy extends AbstractCLIStrategy {
  private static readonly records = new Map<
    string,
    ClaudeSdkConversationRecord
  >();
  private _pendingAuthCheck: Promise<boolean> | null = null;
  private activeRecord: ClaudeSdkConversationRecord | null = null;

  constructor(
    useApiTokenMode = false,
    conversationDataDir?: ConversationDataDirProvider,
  ) {
    super(ClaudeSdkStrategy.name, useApiTokenMode, conversationDataDir);
  }

  private getClaudeWorkspaceDir(): string {
    const sharedDataDir =
      this.conversationDataDir?.getDefaultConversationDataDir?.() ??
      this.conversationDataDir?.getConversationDataDir();
    if (sharedDataDir) return join(sharedDataDir, CLAUDE_WORKSPACE_SUBDIR);
    return PLAYGROUND_DIR;
  }

  private getClaudeStateDir(): string | null {
    return this.conversationDataDir?.getConversationDataDir() ?? null;
  }

  private getRecordKey(workspaceDir: string): string {
    return this.conversationDataDir?.getConversationId?.() ?? workspaceDir;
  }

  getWorkingDir(): string {
    return this.getClaudeWorkspaceDir();
  }

  prepareWorkingDir(): void {
    const workspaceDir = this.getClaudeWorkspaceDir();
    if (!existsSync(workspaceDir)) mkdirSync(workspaceDir, { recursive: true });
  }

  private getEnvValue(
    keys: readonly string[],
  ): { key: string; value: string } | null {
    for (const key of keys) {
      const value = process.env[key];
      if (value && value.trim()) return { key, value: value.trim() };
    }
    return null;
  }

  private getEnvOAuthToken(): string | null {
    return this.getEnvValue([CLAUDE_OAUTH_TOKEN_ENV])?.value ?? null;
  }

  private getEnvApiToken(): {
    key: (typeof CLAUDE_API_TOKEN_ENVS)[number];
    value: string;
  } | null {
    const token = this.getEnvValue(CLAUDE_API_TOKEN_ENVS);
    if (!token) return null;
    return {
      key: token.key as (typeof CLAUDE_API_TOKEN_ENVS)[number],
      value: token.value,
    };
  }

  private getStoredToken(): string | null {
    const tokenPath = getTokenFilePath();
    if (!existsSync(tokenPath)) return null;
    const token = readFileSync(tokenPath, 'utf8').trim();
    return token || null;
  }

  private getAuthCredential(): ClaudeAuthCredential | null {
    if (this.useApiTokenMode) {
      const apiToken = this.getEnvApiToken();
      if (apiToken) {
        return { kind: 'api', value: apiToken.value, envKey: apiToken.key };
      }
      const storedToken = this.getStoredToken();
      if (storedToken) return { kind: 'api', value: storedToken };
      const oauthToken = this.getEnvOAuthToken();
      if (oauthToken) return { kind: 'oauth', value: oauthToken };
      return null;
    }

    const oauthToken = this.getEnvOAuthToken() ?? this.getStoredToken();
    return oauthToken ? { kind: 'oauth', value: oauthToken } : null;
  }

  private getClaudeProcessEnv(
    extraEnv: Record<string, string | undefined> = {},
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.getProxyEnv(),
      HOME: getClaudeHomeDir(),
      ...getClaudeXdgEnv(),
      PATH: getEnrichedPath(process.env.PATH ?? ''),
      CLAUDE_AGENT_SDK_CLIENT_APP: CLAUDE_SDK_CLIENT_APP,
    };
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }

  providerUsageCredentialFiles(): string[] {
    return [getTokenFilePath(), join(getClaudeConfigDir(), '.credentials.json'),
      join(getClaudeHomeDir(), '.claude', '.credentials.json')];
  }

  private isRawApiKey(credential = this.getAuthCredential()): boolean {
    return credential?.kind === 'api' || this.getEnvApiToken() !== null;
  }

  private getCredentialsFileOAuth(): {
    accessToken: string;
    subscriptionType?: string;
  } | null {
    for (const file of [
      join(getClaudeConfigDir(), '.credentials.json'),
      join(getClaudeHomeDir(), '.claude', '.credentials.json'),
    ]) {
      try {
        if (!existsSync(file)) continue;
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
          claudeAiOauth?: { accessToken?: unknown; subscriptionType?: unknown };
        };
        const accessToken =
          typeof parsed?.claudeAiOauth?.accessToken === 'string'
            ? parsed.claudeAiOauth.accessToken.trim()
            : '';
        if (!accessToken) continue;
        const subscriptionType =
          typeof parsed?.claudeAiOauth?.subscriptionType === 'string'
            ? parsed.claudeAiOauth.subscriptionType
            : undefined;
        return { accessToken, subscriptionType };
      } catch {
        /* Ignore unreadable or partial credential files. */
      }
    }
    return null;
  }

  private canProbeAnthropicOrigin(): boolean {
    const raw = process.env.ANTHROPIC_BASE_URL?.trim();
    if (!raw) return true;
    try {
      return new URL(raw).origin === 'https://api.anthropic.com';
    } catch {
      return false;
    }
  }

  async refreshProviderUsage(
    cached: ProviderUsageSnapshot | null,
    context: ProviderUsageRefreshContext = {},
  ): Promise<ProviderUsageSnapshot> {
    const credential = this.getAuthCredential();
    if (this.isRawApiKey(credential)) {
      return usageSnapshot('claude-code', 'api_key', { status: 'healthy' });
    }
    const credsFile =
      credential?.kind === 'oauth' ? null : this.getCredentialsFileOAuth();
    const oauthToken =
      credential?.kind === 'oauth'
        ? credential.value
        : (credsFile?.accessToken ?? null);
    const env: Record<string, string | undefined> = {};
    if (credential?.kind === 'oauth')
      env.CLAUDE_CODE_OAUTH_TOKEN = credential.value;
    const [probed, payload] = await Promise.all([
      oauthToken && this.canProbeAnthropicOrigin()
        ? fetchClaudeOAuthUsage(oauthToken, { model: context.model })
        : Promise.resolve(null),
      readUsageCommand(
        resolveClaude(),
        ['auth', 'status'],
        {
          env: this.getClaudeProcessEnv(env),
        },
        3800,
      ),
    ]);
    if (probed?.status === 'auth_required') return probed;
    const authUsage = claudeAuthUsage(
      payload,
      cached && applyWindowRollover(cached, Date.now()),
    );
    if (
      authUsage.auth_mode === 'api_key' ||
      (!probed && authUsage.status === 'auth_required')
    ) {
      return authUsage;
    }
    if (probed) {
      const planLabel =
        authUsage.plan_label ??
        claudePlanLabel(credsFile?.subscriptionType) ??
        (cached?.auth_mode === 'oauth' ? cached.plan_label : null) ??
        null;
      return applyWindowRollover(
        {
          ...probed,
          plan_label: planLabel,
        },
        Date.now(),
      );
    }
    return authUsage;
  }

  private turnCost(total: unknown, state: StreamTurnState): number | null {
    const cost = nonnegative(total);
    if (cost === null) return null;
    const directory = this.getClaudeStateDir();
    const path = directory ? join(directory, '.claude_usage_cost') : null;
    let previous: number | null = null;
    if (state.resumedSessionId && path) {
      try {
        const baseline = JSON.parse(readFileSync(path, 'utf8'));
        if (baseline.sessionId === state.resumedSessionId) previous = nonnegative(baseline.cost);
      } catch { /* Older sessions may have no cost baseline. */ }
    }
    if (path && state.sessionId) {
      try {
        if (directory) mkdirSync(directory, { recursive: true });
        writeFileSync(path, JSON.stringify({ sessionId: state.sessionId, cost }), { mode: 0o600 });
      } catch { /* Usage cannot interfere with an in-flight turn. */ }
    }
    if (state.resumedSessionId && previous === null) return null;
    return previous !== null && cost >= previous ? cost - previous : cost;
  }

  async listModels(): Promise<string[]> {
    const query = await loadClaudeAgentSdkQuery();
    const input = new AsyncMessageQueue<SDKUserMessage>();
    const credential = this.getAuthCredential();
    const envOverrides: Record<string, string | undefined> =
      claudeProcessDefaults();
    if (credential?.kind === 'oauth')
      envOverrides.CLAUDE_CODE_OAUTH_TOKEN = credential.value;
    else if (credential?.kind === 'api') {
      envOverrides.CLAUDE_CODE_OAUTH_TOKEN = undefined;
      envOverrides[credential.envKey ?? 'ANTHROPIC_API_KEY'] = credential.value;
    }
    const cwd = this.getWorkingDir();
    mkdirSync(cwd, { recursive: true });
    // Initialize the control channel without sending a billable user prompt.
    const sdkQuery = query({
      prompt: input,
      options: {
        cwd,
        env: this.getClaudeProcessEnv(envOverrides),
        pathToClaudeCodeExecutable: resolveClaude(),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const models = await Promise.race([
        sdkQuery.supportedModels(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Claude model discovery timed out.')),
            15_000,
          );
        }),
      ]);
      return [...new Set(models.map((model) => model.value).filter(Boolean))];
    } finally {
      clearTimeout(timer);
      input.close();
      sdkQuery.close();
    }
  }

  executeAuth(connection: AuthConnection): void {
    this.currentConnection = connection;
    const token = this.getAuthCredential();
    if (this.useApiTokenMode) {
      if (token) {
        connection.sendAuthSuccess();
      } else {
        connection.sendAuthManualToken();
      }
      return;
    }
    connection.sendAuthManualToken();
  }

  submitAuthCode(code: string): void {
    const trimmed = (code ?? '').trim();
    if (!trimmed) {
      this.currentConnection?.sendAuthStatus('unauthenticated');
      return;
    }
    const configDir = getClaudeConfigDir();
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
    writeFileSync(getTokenFilePath(), trimmed, { mode: 0o600 });
    this.currentConnection?.sendAuthSuccess();
  }

  clearCredentials(): void {
    const tokenPath = getTokenFilePath();
    if (existsSync(tokenPath)) rmSync(tokenPath, { force: true });
    this.closeAllSdkRecords();
  }

  executeLogout(connection: LogoutConnection): void {
    this.closeAllSdkRecords();
    const credential = this.getAuthCredential();
    const envOverrides: Record<string, string | undefined> = {};
    if (credential?.kind === 'oauth') {
      envOverrides.CLAUDE_CODE_OAUTH_TOKEN = credential.value;
    }
    const logoutProcess = spawn(resolveClaude(), ['auth', 'logout'], {
      env: this.getClaudeProcessEnv(envOverrides),
      shell: false,
    });
    logoutProcess.stdin?.end();

    const handleOutput = (data: Buffer | string) =>
      connection.sendLogoutOutput(data.toString());
    logoutProcess.stdout?.on('data', handleOutput);
    logoutProcess.stderr?.on('data', handleOutput);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.clearCredentials();
      connection.sendLogoutSuccess();
    };
    logoutProcess.on('close', finish);
    logoutProcess.on('error', finish);
  }

  checkAuthStatus(): Promise<boolean> {
    const authStatusTimeoutMs = 10_000;

    if (this.useApiTokenMode) {
      return Promise.resolve(this.getAuthCredential() !== null);
    }

    const credential = this.getAuthCredential();
    if (this._pendingAuthCheck) return this._pendingAuthCheck;

    this._pendingAuthCheck = new Promise<boolean>((resolve) => {
      const envOverrides: Record<string, string | undefined> = {};
      if (credential?.kind === 'oauth') {
        envOverrides.CLAUDE_CODE_OAUTH_TOKEN = credential.value;
      }

      const checkProcess = spawn(resolveClaude(), ['auth', 'status'], {
        env: this.getClaudeProcessEnv(envOverrides),
        shell: false,
      });
      checkProcess.stdin?.end();

      let outputStr = '';
      let resolved = false;
      const finish = (result: boolean) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        this._pendingAuthCheck = null;
        resolve(result);
      };
      const timer = setTimeout(() => {
        checkProcess.kill();
        finish(false);
      }, authStatusTimeoutMs);

      checkProcess.stdout?.on('data', (data: Buffer | string) => {
        outputStr += data.toString();
      });
      checkProcess.on('close', (code) => {
        if (code !== 0) {
          finish(false);
          return;
        }
        try {
          const ansiControlPattern =
            // eslint-disable-next-line no-control-regex -- strips terminal ANSI/OSC control sequences from CLI auth output.
            /\x1b(?:\[[0-9;]*[a-zA-Z]|[=>]?[0-9]*[a-zA-Z]|\][^\x07]*\x07|[78])/g;
          const cleaned = outputStr
            .replace(ansiControlPattern, '')
            .replace(/\r/g, '');
          const jsonStart = cleaned.indexOf('{');
          const jsonEnd = cleaned.lastIndexOf('}');
          const jsonStr =
            jsonStart !== -1 && jsonEnd !== -1
              ? cleaned.slice(jsonStart, jsonEnd + 1)
              : cleaned;
          const status = JSON.parse(jsonStr) as { loggedIn?: boolean };
          finish(status.loggedIn === true);
        } catch {
          finish(false);
        }
      });
      checkProcess.on('error', () => finish(false));
    });

    return this._pendingAuthCheck;
  }

  supportsStructuredOutput(): boolean {
    return true;
  }

  async executePromptStreaming(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
    runtimeOptions?: AgentRuntimeOptions,
  ): Promise<void> {
    this.streamInterrupted = false;
    const workspaceDir = this.getClaudeWorkspaceDir();
    this.prepareWorkingDir();

    const pendingMessages = this.consumePendingMessages();
    const finalPrompt = pendingMessages
      ? `[Operator Interruption]\n${pendingMessages}\n\n${prompt}`
      : prompt;
    let allowResumeRecovery = true;

    while (true) {
      const record = await this.getOrCreateRecord(
        workspaceDir,
        model,
        systemPrompt,
        runtimeOptions,
        callbacks,
      );
      if (record.busy) {
        throw new Error('AGENT_BUSY');
      }

      record.busy = true;
      this.activeRecord = record;

      const state: StreamTurnState = {
        inThinking: false,
        currentToolBlock: null,
        usage: null,
        emittedVisibleOutput: false,
        emittedTextDelta: false,
        errorText: '',
        sessionId: record.sessionId,
        resumedSessionId: this.readSessionMarker(workspaceDir),
      };

      try {
        record.input.enqueue(userTextMessage(finalPrompt, record.sessionId));
        await this.readUntilTurnComplete(record, state, onChunk, callbacks);
        if (state.errorText.trim()) {
          throw new Error(state.errorText.trim());
        }
        if (!state.emittedVisibleOutput) {
          throw new Error(
            'Agent process completed successfully but returned no output. Session not saved to prevent corruption.',
          );
        }
        if (state.sessionId) {
          record.sessionId = state.sessionId;
          this.writeSessionMarker(workspaceDir, state.sessionId);
        }
        return;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        if (this.streamInterrupted || raw === SDK_INTERRUPTED_ERROR_NAME) {
          // Claude has already written the interrupted turn to its session. Keep
          // the marker so the next message resumes it: without it a retry starts
          // a fresh session that has never seen the interrupted request.
          if (state.sessionId) {
            record.sessionId = state.sessionId;
            this.writeSessionMarker(workspaceDir, state.sessionId);
          }
          throw new Error(INTERRUPTED_MESSAGE);
        }
        const authError = detectProviderAuthFailure('Claude Code', raw);
        if (authError) throw authError;
        if (
          allowResumeRecovery &&
          record.sessionId &&
          isRecoverableResumeExit(raw)
        ) {
          allowResumeRecovery = false;
          this.clearSessionMarker(workspaceDir);
          this.logger.warn(
            'Claude resume session was rejected; cleared marker and retrying once with a fresh session',
          );
          continue;
        }
        throw err;
      } finally {
        record.busy = false;
        if (this.activeRecord === record) this.activeRecord = null;
        this.closeRecord(record);
      }
    }
  }

  override interruptAgent(): void {
    const record = this.activeRecord;
    this.interruptRecord(record);
  }

  override steerAgent(message: string, queueFallback = true): SteerAgentResult {
    const trimmed = message.trim();
    if (queueFallback && trimmed) this.pendingSteerMessages.push(trimmed);
    this.interruptRecord(this.activeRecord);
    return 'queued';
  }

  private interruptRecord(record: ClaudeSdkConversationRecord | null): void {
    this.streamInterrupted = true;
    if (!record || record.closed) return;
    void record.query.interrupt().catch(() => {
      this.closeRecord(record);
    });
    const timer = setTimeout(() => {
      if (!record.closed && record.busy) this.closeRecord(record);
    }, CLAUDE_INTERRUPT_FORCE_CLOSE_MS);
    timer.unref?.();
  }

  sessionReady() { return !!this.readSessionMarker(this.getWorkingDir()); }

  adoptSession(id: string) {
    this.writeSessionMarker(this.getWorkingDir(), id);
    if (this.readSessionMarker(this.getWorkingDir()) !== id) throw new Error('Cannot save Claude fork');
  }

  async forkSession() {
    const dir = this.getWorkingDir();
    const source = this.readSessionMarker(dir);
    if (!source) throw new Error('No Claude session');
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const { sessionId } = await sdk.forkSession(source, { dir });
    if (!sessionId || sessionId === source) throw new Error('Invalid Claude fork');
    return sessionId;
  }

  async compactSession(model: string) {
    if (!this.sessionReady()) throw new Error('No Claude session');
    const record = await this.getOrCreateRecord(this.getWorkingDir(), model, undefined, undefined);
    if (record.busy) throw new Error('AGENT_BUSY');
    record.busy = true;
    const timeout = setTimeout(() => this.closeRecord(record), 180000);
    try {
      record.input.enqueue(userTextMessage('/compact', record.sessionId));
      let compacted = false;
      while (true) {
        const {value, done} = await this.nextSdkMessage(record);
        if (done) break;
        if (value.type === 'system' && value.subtype === 'compact_boundary') compacted = true;
        if (value.type === 'result') {
          if (!value.is_error && compacted) return;
          break;
        }
      }
      throw new Error('Claude did not confirm compaction');
    } finally {
      clearTimeout(timeout);
      this.closeRecord(record);
    }
  }

  hasNativeSessionSupport(): boolean {
    return true;
  }

  private async getOrCreateRecord(
    workspaceDir: string,
    model: string,
    systemPrompt: string | undefined,
    runtimeOptions: AgentRuntimeOptions | undefined,
    callbacks?: StreamingCallbacks,
  ): Promise<ClaudeSdkConversationRecord> {
    const recordKey = this.getRecordKey(workspaceDir);
    const existing = ClaudeSdkStrategy.records.get(recordKey);
    if (existing && !existing.closed) {
      if (existing.busy) return existing;
      // The Claude SDK can still yield delayed messages from a completed turn.
      // Start every new user turn with a fresh query and resume the saved native
      // Claude session instead of reusing an idle iterator that may contain stale output.
      this.closeRecord(existing);
    }

    const query = await loadClaudeAgentSdkQuery();
    const input = new AsyncMessageQueue<SDKUserMessage>();
    const credential = this.getAuthCredential();
    const envOverrides: Record<string, string | undefined> =
      claudeProcessDefaults();
    if (credential?.kind === 'oauth') {
      envOverrides.CLAUDE_CODE_OAUTH_TOKEN = credential.value;
    } else if (credential?.kind === 'api') {
      envOverrides.CLAUDE_CODE_OAUTH_TOKEN = undefined;
      envOverrides[credential.envKey ?? 'ANTHROPIC_API_KEY'] = credential.value;
    }
    const markerSessionId = this.readSessionMarker(workspaceDir);
    const fibeConversationId = this.conversationDataDir?.getConversationId?.();
    const fibeSessionId =
      !markerSessionId && fibeConversationId && UUID_RE.test(fibeConversationId)
        ? fibeConversationId
        : undefined;
    if (fibeConversationId) {
      envOverrides.CONVERSATION_ID = fibeConversationId;
    }
    const mcpServers = inlineMcpServers();
    const claudeExecutable = resolveClaude();
    this.logger.log(`Using Claude executable: ${claudeExecutable}`);
    const providerArgsConfig: ProviderArgsConfig = {
      ...CLAUDE_PROVIDER_ARGS_CONFIG,
      blockedArgs: { ...CLAUDE_PROVIDER_ARGS_CONFIG.blockedArgs },
    };
    if (!model.trim()) delete providerArgsConfig.blockedArgs?.['--model'];
    const questions: ClaudeSdkConversationRecord['questions'] = { pending: 0 };
    const ask: StreamingCallbacks['askQuestions'] = async (form, signal) => {
      questions.pending++;
      questions.onChange?.();
      try {
        return await callbacks?.askQuestions?.(form, signal) ?? null;
      } finally {
        questions.pending--;
        questions.onChange?.();
      }
    };
    const options: ClaudeSdkOptions = {
      cwd: workspaceDir,
      env: this.getClaudeProcessEnv(envOverrides),
      pathToClaudeCodeExecutable: claudeExecutable,
      model: model.trim() || undefined,
      effort: resolveEffort(
        runtimeOptions?.effort ?? process.env.CLAUDE_EFFORT,
      ),
      permissionMode: 'bypassPermissions',
      ...claudeRoleHooks(subagentModels()),
      canUseTool: async (tool, input, { signal }) => {
        if (tool === 'AskUserQuestion') return claudeAnswers(input, ask, signal);
        return { behavior: 'allow', updatedInput: input };
      },
      onElicitation: (request, { signal }) => elicit(request, ask, signal),
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      ...(runtimeOptions?.responseFormat ? { outputFormat: runtimeOptions.responseFormat } : {}),
      additionalDirectories: this.getPlaygroundDirs(),
      extraArgs: providerTokensToExtraArgs(
        buildProviderArgs(providerArgsConfig),
      ),
      ...(mcpServers ? { mcpServers } : {}),
      ...(markerSessionId ? { resume: markerSessionId } : {}),
      ...(fibeSessionId ? { sessionId: fibeSessionId } : {}),
      ...(systemPrompt
        ? {
            systemPrompt: {
              type: 'preset',
              preset: 'claude_code',
              append: systemPrompt.trim(),
            },
          }
        : {}),
    };

    const sdkQuery = query({ prompt: input, options });
    const record: ClaudeSdkConversationRecord = {
      query: sdkQuery,
      questions,
      input,
      iterator: sdkQuery[Symbol.asyncIterator](),
      recordKey,
      workspaceDir,
      sessionId: markerSessionId ?? fibeSessionId ?? null,
      busy: false,
      closed: false,
    };
    ClaudeSdkStrategy.records.set(recordKey, record);
    return record;
  }

  private async readUntilTurnComplete(
    record: ClaudeSdkConversationRecord,
    state: StreamTurnState,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
  ): Promise<void> {
    while (true) {
      const { value, done } = await this.nextSdkMessage(record);
      if (done)
        throw new Error('Claude SDK stream ended without a terminal result.');
      this.handleSdkMessage(value, state, onChunk, callbacks);
      if (value.type === 'result') break;
    }
  }

  private async nextSdkMessage(
    record: ClaudeSdkConversationRecord,
  ): Promise<IteratorResult<SDKMessage>> {
    const timeoutMs = claudeSdkEventTimeoutMs();
    if (timeoutMs === 0) return record.iterator.next();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      record.questions.onChange = () => {
        if (timer) clearTimeout(timer);
        // An open operator form has its own timeout in LocalMcpService.
        if (record.questions.pending) return;
        timer = setTimeout(() => {
          this.closeRecord(record);
          reject(new Error(`Claude Code produced no SDK events for ${timeoutMs}ms; the provider turn appears stuck.`));
        }, timeoutMs);
        timer.unref?.();
      };
      record.questions.onChange();
    });

    try {
      return await Promise.race([record.iterator.next(), timeout]);
    } finally {
      record.questions.onChange = undefined;
      if (timer) clearTimeout(timer);
    }
  }

  private handleSdkMessage(
    message: SDKMessage,
    state: StreamTurnState,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
  ): void {
    const nested = 'parent_tool_use_id' in message && !!message.parent_tool_use_id;
    const nextSessionId = nested ? null : messageSessionId(message);
    if (nextSessionId) state.sessionId = nextSessionId;

    if (message.type === 'system' &&
        (message.subtype === 'task_started' || message.subtype === 'task_progress') &&
        message.tool_use_id && message.subagent_type) {
      callbacks?.onToolProgress?.({
        id: message.tool_use_id, name: 'Agent', status: 'running',
        role: message.subagent_type, model: subagentModels().get(message.subagent_type),
      });
    }

    // The complete SDK blocks carry stable tool identities, unlike partial
    // JSON deltas. Keep the existing streamed tool notifications intact.
    if (message.type === 'assistant' || message.type === 'user') {
      const blocks = message.message?.content;
      if (Array.isArray(blocks)) for (const block of blocks) {
        if (block.type === 'tool_use') {
          const input = asRecord(block.input);
          const query = input.query ?? input.pattern;
          const role = ['Agent', 'Task'].includes(block.name) && typeof input.subagent_type === 'string'
            ? input.subagent_type : undefined;
          if (!nested && block.name.startsWith('Task')) {
            (state.tasks ??= new ClaudeTasks()).start(block.id, block.name, input);
          }
          if (block.name === 'TodoWrite' && (!nested || !state.hasParentPlan)) {
            if (!nested) state.hasParentPlan = true;
            callbacks?.onPlan?.(input.todos);
          }
          callbacks?.onToolProgress?.({
            id: block.id, name: block.name, status: 'running',
            role, model: role ? subagentModels().get(role) ?? (typeof input.model === 'string' ? input.model : undefined) : undefined,
            query: typeof query === 'string' ? query : undefined,
            command: typeof input.command === 'string' ? input.command : undefined,
            path: typeof input.file_path === 'string' ? input.file_path : undefined,
            parentId: message.parent_tool_use_id ?? undefined,
          });
        } else if (block.type === 'tool_result') {
          if (!nested && message.type === 'user') {
            const plan = state.tasks?.finish(block.tool_use_id, !!block.is_error, message.tool_use_result, block.content);
            if (plan) {
              state.hasParentPlan = true;
              callbacks?.onPlan?.(plan);
            }
          }
          callbacks?.onToolProgress?.({
            id: block.tool_use_id, status: block.is_error ? 'failed' : 'completed',
            output: typeof block.content === 'string' ? block.content : undefined,
          });
        }
      }
    }

    // Child text, reasoning and partial JSON do not belong to the parent reply.
    if (nested) return;
    if (message.type === 'assistant') {
      const error = message.error;
      if (error) state.errorText += `${state.errorText ? '\n' : ''}${error}`;
      if (!state.emittedTextDelta) {
        const text = assistantText(message);
        if (text) {
          state.emittedVisibleOutput = true;
          onChunk(text);
        }
      }
      return;
    }

    if (message.type === 'rate_limit_event' && callbacks?.onProviderUsage && !this.isRawApiKey()) {
      const snapshot = claudeRateLimits(message.rate_limit_info);
      if (snapshot) callbacks.onProviderUsage(snapshot);
      return;
    }

    if (message.type === 'result') {
      if (message.usage && callbacks?.onProviderUsage) {
        const apiKey = this.isRawApiKey();
        const usage = message.usage;
        callbacks.onProviderUsage(usageSnapshot('claude-code', apiKey ? 'api_key' : 'oauth', {
          status: message.is_error ? 'unknown' : 'healthy',
          session_usage: sessionUsage(
            usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens,
            apiKey ? this.turnCost(message.total_cost_usd, state) : null,
          ),
        }));
      }
      if (message.subtype === 'success' && !message.is_error && message.structured_output !== undefined) {
        state.emittedVisibleOutput = true;
        callbacks?.onStructuredOutput?.(message.structured_output);
      }
      const usage = usageFromObject(message.usage, state.usage);
      if (usage) {
        state.usage = usage;
        callbacks?.onUsage?.(usage);
      }
      if (message.is_error) {
        const errors =
          'errors' in message ? message.errors.join('\n') : message.result;
        state.errorText += `${state.errorText ? '\n' : ''}${errors}`;
      } else if (
        !state.emittedVisibleOutput &&
        'result' in message &&
        message.result
      ) {
        state.emittedVisibleOutput = true;
        onChunk(message.result);
      }
      return;
    }

    if (message.type === 'stream_event') {
      this.handleStreamEvent(
        message.event as unknown,
        state,
        onChunk,
        callbacks,
      );
    }
  }

  private handleStreamEvent(
    rawEvent: unknown,
    state: StreamTurnState,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
  ): void {
    if (!rawEvent || typeof rawEvent !== 'object') return;
    const ev = rawEvent as {
      type?: string;
      delta?: {
        type?: string;
        text?: string;
        thinking?: string;
        partial_json?: string;
      };
      content_block?: { type?: string; name?: string; input?: unknown };
      message?: { usage?: unknown };
      usage?: unknown;
    };

    if (ev.type === 'message_start') {
      state.usage = usageFromObject(ev.message?.usage, state.usage);
    }
    if (ev.type === 'message_delta') {
      state.usage = usageFromObject(ev.usage, state.usage);
    }
    if (ev.type === 'message_stop' && state.usage) {
      callbacks?.onUsage?.(state.usage);
    }

    if (
      ev.type === 'content_block_start' &&
      ev.content_block?.type === 'tool_use'
    ) {
      state.currentToolBlock = { name: ev.content_block.name, inputStr: '' };
      return;
    }

    if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'text_delta' && ev.delta.text) {
        if (state.inThinking) {
          callbacks?.onReasoningEnd?.();
          state.inThinking = false;
        }
        state.emittedVisibleOutput = true;
        state.emittedTextDelta = true;
        onChunk(ev.delta.text);
      }
      if (ev.delta.type === 'thinking_delta') {
        const thinkingChunk = ev.delta.thinking ?? ev.delta.text ?? '';
        if (thinkingChunk) {
          if (!state.inThinking) {
            state.inThinking = true;
            callbacks?.onReasoningStart?.();
          }
          callbacks?.onReasoningChunk?.(thinkingChunk);
        }
      }
      if (ev.delta.type === 'input_json_delta' && state.currentToolBlock) {
        state.currentToolBlock.inputStr += ev.delta.partial_json || '';
      }
      return;
    }

    if (ev.type === 'content_block_stop') {
      if (state.inThinking) {
        callbacks?.onReasoningEnd?.();
        state.inThinking = false;
        return;
      }
      if (!state.currentToolBlock) return;
      let input: Record<string, unknown> | undefined;
      try {
        if (state.currentToolBlock.inputStr.trim()) {
          input = JSON.parse(state.currentToolBlock.inputStr) as Record<
            string,
            unknown
          >;
        }
      } catch {
        /* ignore malformed tool input */
      }
      const event: ToolEvent = toolUseToEvent(
        { name: state.currentToolBlock.name },
        input,
      );
      callbacks?.onTool?.(event);
      state.currentToolBlock = null;
    }
  }

  private readSessionMarker(workspaceDir: string): string | null {
    if (!this.conversationDataDir) return null;
    const markerPath = this.getSessionMarkerPath();
    const stored = markerPath ? this.readMarkerFile(markerPath) : null;
    if (stored) return stored;

    const stateDir = this.getClaudeStateDir();
    const defaultDir =
      this.conversationDataDir.getDefaultConversationDataDir?.();
    if (stateDir && defaultDir && stateDir !== defaultDir) return null;
    return this.readMarkerFile(join(workspaceDir, SESSION_MARKER_FILE));
  }

  private writeSessionMarker(workspaceDir: string, sessionId: string): void {
    if (!this.conversationDataDir) return;
    const markerPath =
      this.getSessionMarkerPath() ?? join(workspaceDir, SESSION_MARKER_FILE);
    try {
      writeFileSync(markerPath, sessionId);
    } catch {
      /* ignore */
    }
  }

  private clearSessionMarker(workspaceDir: string): void {
    if (!this.conversationDataDir) return;
    const paths = new Set<string>();
    const markerPath = this.getSessionMarkerPath();
    if (markerPath) paths.add(markerPath);
    paths.add(join(workspaceDir, SESSION_MARKER_FILE));
    for (const path of paths) {
      try {
        rmSync(path, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private getSessionMarkerPath(): string | null {
    const stateDir = this.getClaudeStateDir();
    if (!stateDir) return null;
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
    return join(stateDir, SESSION_MARKER_FILE);
  }

  private readMarkerFile(path: string): string | null {
    if (!existsSync(path)) return null;
    const stored = readFileSync(path, 'utf8').trim();
    return stored || null;
  }

  private closeRecord(record: ClaudeSdkConversationRecord): void {
    if (record.closed) return;
    record.closed = true;
    try {
      record.input.close();
    } catch {
      /* ignore close failures */
    }
    try {
      record.query.close();
    } catch {
      /* ignore close failures */
    }
    ClaudeSdkStrategy.records.delete(record.recordKey);
  }

  private closeAllSdkRecords(): void {
    for (const record of ClaudeSdkStrategy.records.values()) {
      this.closeRecord(record);
    }
  }

  private getPlaygroundDirs(): string[] {
    try {
      if (!existsSync(PLAYGROUND_DIR)) return [];
      return readdirSync(PLAYGROUND_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(PLAYGROUND_DIR, entry.name));
    } catch {
      return [];
    }
  }
}
