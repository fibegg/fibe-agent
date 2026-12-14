import { opencodeRoles, subagentModels } from './subagent-models';
import { formQuestions } from '../local-mcp/question-form';
import { sanitizeLogValue } from './sanitize-log-value';
import type { ProviderSessionUsage, ProviderUsageSnapshot } from '@shared/types';
import { addSessionUsage, asRecord, usageSnapshot } from '../provider-usage/provider-usage.snapshot';
import { opencodeTokens, refreshDeepseekUsage, refreshOpenRouterUsage } from './opencode-provider-usage';
import { assertStructuredOutputSupport } from './structured-output';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  detectProviderAuthFailure,
  detectProviderFailure,
  type ProviderFailure,
} from '@shared/provider-auth-errors';
import type {
  AgentRuntimeOptions,
  AuthConnection,
  ConversationDataDirProvider,
  LogoutConnection,
  ProviderUsageRefreshContext,
  SteerAgentResult,
  StreamingCallbacks,
  TokenUsage,
  ToolEvent,
} from './strategy.types';
import { INTERRUPTED_MESSAGE } from './strategy.types';
import { buildProviderArgs, type ProviderArgsConfig } from './provider-args';
import { AbstractCLIStrategy } from './abstract-cli.strategy';
import {
  HttpAppServerProcess,
  type HttpAppServerOutput,
} from './http-app-server-process';
import { ProviderConversationPaths } from './provider-conversation-paths';

const PLAYGROUND_DIR = join(process.cwd(), 'playground');
const OPENCODE_WORKSPACE_SUBDIR = 'opencode_workspace';
const SESSION_MARKER_FILE = '.opencode_session';
const OPENCODE_CONFIG_FILE = 'opencode.json';
const DOCKER_MCP_BINARY = '/usr/local/bin/mcp-server-docker';
const OPENCODE_APP_SERVER_REQUEST_TIMEOUT_MS = 120_000;
const OPENCODE_APP_SERVER_TURN_TIMEOUT_MS = 60 * 1000;
const OPENCODE_APP_SERVER_TURN_TIMEOUT_ENV =
  'OPENCODE_APP_SERVER_TURN_TIMEOUT_MS';
const OPENCODE_APP_SERVER_EVENT_LOG_LIMIT = 5;
const OPENCODE_APP_SERVER_RECENT_EVENT_LIMIT = 12;
const MISSING_SESSION_ERROR_PATTERNS = [
  /No conversation found with session ID:/i,
  /\b(conversation|session)\b[^\n]*\b(not found|missing)\b/i,
  /\b(failed|unable)\b[^\n]*\b(resume|continue)\b/i,
];

/** Preapproves permissions that non-interactive runs would otherwise reject. */
const YOLO_CONFIG = JSON.stringify(
  {
    $schema: 'https://opencode.ai/config.json',
    permission: 'allow',
    autoupdate: false,
    share: 'disabled',
    snapshot: false,
  },
  null,
  2,
);

/** API-key variables that let OpenCode skip its auth modal. */
const API_KEY_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;

function opencodeDataDir(): string {
  return (
    process.env.SESSION_DIR ||
    join(process.env.HOME ?? '/home/node', '.local', 'share', 'opencode')
  );
}

const OPENCODE_PROVIDER_ARGS_CONFIG: ProviderArgsConfig = {
  defaultArgs: {
    '--thinking': true,
  },
  blockedArgs: {
    // Structured output is mandatory.
    '--format': 'json',
  },
};

const OPENCODE_SESSION_PERMISSION_ALLOW_ALL = [
  { permission: '*', pattern: '*', action: 'allow' },
];

/** Builds run arguments; `--` keeps dash-prefixed prompts positional. */
export function buildOpencodeRunArgs(
  effectivePrompt: string,
  modelArgs: string[],
  sessionId: string | null,
): string[] {
  return [
    'run',
    ...(sessionId === 'legacy'
      ? ['--continue']
      : sessionId
        ? ['--session', sessionId]
        : []),
    ...modelArgs,
    ...buildProviderArgs(OPENCODE_PROVIDER_ARGS_CONFIG),
    '--',
    effectivePrompt,
  ];
}

function opencodeAuthFile(): string {
  return join(opencodeDataDir(), 'auth.json');
}

/** Whether OpenCode can use an API key from the environment. */
function hasEnvApiKey(): boolean {
  return API_KEY_ENV_VARS.some((k) => !!process.env[k]?.trim());
}

function missingSessionError(message: string): boolean {
  return MISSING_SESSION_ERROR_PATTERNS.some((pattern) =>
    pattern.test(message),
  );
}

function useAppServerTransport(): boolean {
  const explicitTransport = (process.env.OPENCODE_AGENT_TRANSPORT ?? '')
    .trim()
    .toLowerCase();
  if (explicitTransport === 'run' || explicitTransport === 'cli') return false;
  if (explicitTransport === 'app-server' || explicitTransport === 'appserver')
    return true;

  const explicitFlag = (process.env.OPENCODE_USE_APP_SERVER ?? '')
    .trim()
    .toLowerCase();
  if (['1', 'true', 'yes'].includes(explicitFlag)) return true;
  if (['0', 'false', 'no'].includes(explicitFlag)) return false;
  return true;
}

function parseOpencodeModel(
  model: string,
): { providerID: string; modelID: string } | undefined {
  if (!model || model === 'undefined') return undefined;
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return {
    providerID: model.slice(0, slash),
    modelID: model.slice(slash + 1),
  };
}

function normalizeVariant(effort?: string): string | undefined {
  const normalized = effort?.trim();
  return normalized || undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const maybeData = error as {
      data?: unknown;
      message?: unknown;
      name?: unknown;
    };
    if (typeof maybeData.message === 'string') return maybeData.message;
    if (typeof maybeData.name === 'string') return maybeData.name;
    if (maybeData.data && typeof maybeData.data === 'object') {
      const data = maybeData.data as { message?: unknown };
      if (typeof data.message === 'string') return data.message;
    }
  }
  return JSON.stringify(error);
}

function errorDetectionText(error: unknown): string {
  const parts = [errorMessage(error)];
  if (error && typeof error === 'object' && !(error instanceof Error)) {
    try {
      parts.push(JSON.stringify(error));
    } catch {
      // Keep the short message for circular payloads.
    }
  }
  return parts.join('\n');
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || /\babort(?:ed)?\b/i.test(error.message))
  );
}

class OpenCodeAppServerTurnTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenCodeAppServerTurnTimeoutError';
  }
}

const STORED_PROVIDERS = [
  'openrouter',
  'anthropic',
  'openai',
  'gemini',
  'deepseek',
  'custom-openai-compatible',
  'custom-anthropic',
  'custom-gemini',
] as const;

type StoredProvider = (typeof STORED_PROVIDERS)[number];

interface StoredAuth {
  apiKey: string;
  provider: StoredProvider;
  baseURL?: string;
}

const STORED_PROVIDER_ENV_KEYS: Record<StoredProvider, string[]> = {
  openrouter: ['OPENROUTER_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  'custom-openai-compatible': ['OPENAI_API_KEY'],
  'custom-anthropic': ['ANTHROPIC_API_KEY'],
  'custom-gemini': [
    'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GOOGLE_API_KEY',
  ],
};

const OPENCODE_PROVIDER_IDS: Record<StoredProvider, string> = {
  openrouter: 'openrouter',
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
  deepseek: 'deepseek',
  'custom-openai-compatible': 'openai',
  'custom-anthropic': 'anthropic',
  'custom-gemini': 'google',
};

function normalizeStoredProvider(provider?: string): StoredProvider {
  const raw = provider?.trim();
  if (raw === 'custom-openai') return 'custom-openai-compatible';
  if (raw && (STORED_PROVIDERS as readonly string[]).includes(raw))
    return raw as StoredProvider;
  return 'openrouter';
}

export function resolveOpencodeAppServerTurnTimeoutMs(): number {
  const raw = process.env[OPENCODE_APP_SERVER_TURN_TIMEOUT_ENV]?.trim();
  if (!raw) return OPENCODE_APP_SERVER_TURN_TIMEOUT_MS;

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0)
    return OPENCODE_APP_SERVER_TURN_TIMEOUT_MS;
  return parsed;
}

interface OpenCodeSession {
  id: string;
  title?: string;
}

interface OpenCodeMessage {
  structured?: unknown;
  id: string;
  sessionID: string;
  parentID?: string;
  role: 'user' | 'assistant';
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
  };
  error?: unknown;
}

interface OpenCodePart {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  reason?: string;
  cost?: number;
  text?: string;
  tool?: string;
  callID?: string;
  state?: {
    status?: string;
    input?: unknown;
    output?: unknown;
    error?: unknown;
    title?: string;
    metadata?: unknown;
  };
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
  };
}

interface OpenCodeMessageResponse {
  info: OpenCodeMessage;
  parts: OpenCodePart[];
}

interface OpenCodeEvent {
  type?: string;
  properties?: {
    todos?: unknown;
    id?: string;
    questions?: unknown;
    requestID?: string;
    sessionID?: string;
    messageID?: string;
    partID?: string;
    field?: string;
    delta?: string;
    part?: OpenCodePart;
    info?: OpenCodeMessage | OpenCodeSession;
    status?: { type?: string };
    error?: unknown;
  };
}

type OpenCodeTurnSignal = 'visible_output' | 'idle';

interface OpenCodeEventState {
  questions?: Map<string, AbortController>;
  onQuestionChange?: () => void;
  structuredOutput?: unknown;
  usageByMessage: Map<string, ProviderSessionUsage>;
  usageByStep: Map<string, { messageId: string; usage: ProviderSessionUsage }>;
  sessionId: string;
  startedAt: number;
  promptText: string;
  providerID: string;
  modelID: string;
  resolvedModel: string;
  onChunk: (chunk: string) => void;
  callbacks?: StreamingCallbacks;
  errorResult: string;
  reasoningOpen: boolean;
  hasVisibleOutput: boolean;
  idle: boolean;
  completed: boolean;
  turnResult: Promise<OpenCodeTurnSignal>;
  resolveTurn: (signal: OpenCodeTurnSignal) => void;
  rejectTurn: (error: Error) => void;
  idleResult: Promise<void>;
  resolveIdle: () => void;
  rejectIdle: (error: Error) => void;
  processOutputBuffer: string;
  eventTypes: string[];
  recentEventTypes: string[];
  eventCount: number;
  onTurnProgress?: () => void;
  postStepFinishIdleTimer?: NodeJS.Timeout | null;
  retireAppServerAfterTurn?: boolean;
  messagePostStarted: boolean;
  idleObservedAfterPost: boolean;
  currentTurnObserved: boolean;
  currentUserMessageId: string | null;
  preCurrentTurnMessageIds: Set<string>;
  postStartMessageIds: Set<string>;
  currentAssistantMessageIds: Set<string>;
  assistantIdsByParentUserId: Map<string, Set<string>>;
  textPartsByMessageId: Map<string, OpenCodePart>;
  textByPartId: Map<string, string>;
  rawTextByPartId: Map<string, string>;
  partTypeById: Map<string, string>;
  emittedToolStateByPartId: Map<string, string>;
  /** Message roles used to suppress echoed user text. */
  messageRoleById: Map<string, string>;
}

const OPENCODE_PLUGIN_PACKAGE = '@opencode-ai/plugin';

/** Mirrors OpenCode 1.18 `ConfigPaths.directories`: each one receives a boot-time dependency install. */
export function opencodeConfigInstallDirs(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = env.HOME || homedir();
  const dirs = [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')];
  if (!env.OPENCODE_DISABLE_PROJECT_CONFIG) {
    // OpenCode walks from the directory up to the worktree (the nearest `.git`).
    for (let dir = resolve(workspaceDir); ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.opencode'))) dirs.push(join(dir, '.opencode'));
      if (existsSync(join(dir, '.git')) || dir === dirname(dir)) break;
    }
  }
  if (existsSync(join(home, '.opencode'))) dirs.push(join(home, '.opencode'));
  if (env.OPENCODE_CONFIG_DIR) dirs.push(resolve(env.OPENCODE_CONFIG_DIR));
  return [...new Set(dirs)];
}

function readJsonRecord(path: string): Record<string, unknown> | null | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Marks a config dir's dependencies as installed when Fibe owns it: no package.json,
 * or one that declares only `@opencode-ai/plugin`. Unwritable dirs are skipped by
 * OpenCode itself; user-managed manifests and unreadable lockfiles are left alone.
 * Returns whether the directory was changed.
 */
export function settleOpencodeConfigDirDependencies(dir: string): boolean {
  mkdirSync(dir, { recursive: true });
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return false;
  }
  const manifest = readJsonRecord(join(dir, 'package.json'));
  if (manifest === null) return false;
  const declared = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = manifest?.[field];
    if (deps && typeof deps === 'object') for (const name of Object.keys(deps)) declared.add(name);
  }
  declared.delete(OPENCODE_PLUGIN_PACKAGE);
  if (declared.size > 0) return false;

  const lockPath = join(dir, 'package-lock.json');
  const lock = readJsonRecord(lockPath);
  if (lock === null) return false;
  const packages = (lock?.packages && typeof lock.packages === 'object' ? lock.packages : {}) as Record<string, unknown>;
  const root = (packages[''] && typeof packages[''] === 'object' ? packages[''] : {}) as Record<string, unknown>;
  const rootDeps = (root.dependencies && typeof root.dependencies === 'object' ? root.dependencies : {}) as Record<string, unknown>;
  let changed = false;
  if (!existsSync(join(dir, 'node_modules'))) {
    mkdirSync(join(dir, 'node_modules'));
    changed = true;
  }
  if (!(OPENCODE_PLUGIN_PACKAGE in rootDeps)) {
    const next = {
      lockfileVersion: 3,
      requires: true,
      ...lock,
      packages: {
        ...packages,
        '': { ...root, dependencies: { ...rootDeps, [OPENCODE_PLUGIN_PACKAGE]: '*' } },
      },
    };
    writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
    changed = true;
  }
  return changed;
}

/** Owns the process across connection sessions for one conversation. */
export class OpencodeAppServer {
  private current: { fingerprint: string; process: HttpAppServerProcess } | null = null;
  private closing = Promise.resolve();

  reuse(fingerprint: string): HttpAppServerProcess | undefined {
    if (this.current?.fingerprint === fingerprint && this.current.process.isRunning()) {
      return this.current.process;
    }
    return undefined;
  }

  replace(fingerprint: string, process: HttpAppServerProcess): Promise<void> {
    const closing = this.stop();
    this.current = { fingerprint, process };
    return closing;
  }

  stop(process = this.current?.process): Promise<void> {
    if (process && process === this.current?.process) {
      this.current = null;
      this.closing = Promise.all([this.closing, process.close()]).then(() => undefined);
    }
    return this.closing;
  }
}

function appServerFingerprint(cwd: string, model: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME ?? '/home/node';
  const userConfig = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const userData = join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode');
  const files = new Set([
    opencodeAuthFile(),
    join(userData, 'auth.json'),
    join(userData, 'mcp-auth.json'),
    join(userConfig, 'config.json'),
  ]);
  const configDirs = [userConfig, env.OPENCODE_CONFIG_DIR];
  for (let dir = resolve(cwd); dir !== dirname(dir); dir = dirname(dir)) {
    configDirs.push(dir, join(dir, '.opencode'));
  }
  for (const dir of configDirs) {
    if (!dir) continue;
    files.add(resolve(cwd, dir, OPENCODE_CONFIG_FILE));
    files.add(resolve(cwd, dir, 'opencode.jsonc'));
  }
  if (env.OPENCODE_CONFIG) files.add(resolve(cwd, env.OPENCODE_CONFIG));

  const hash = createHash('sha256').update(
    JSON.stringify([cwd, model, Object.entries(env).sort()]),
  );
  for (const file of files) {
    try {
      hash.update(JSON.stringify([file, createHash('sha256').update(readFileSync(file)).digest('hex')]));
    } catch {
      // A missing or unreadable file contributes no configuration.
    }
  }
  return hash.digest('hex');
}

export class OpencodeStrategy extends AbstractCLIStrategy {
  private readonly paths: ProviderConversationPaths;
  private activeAppServer: HttpAppServerProcess | null = null;
  private activeAppServerState: OpenCodeEventState | null = null;
  private appServerAbort?: Promise<unknown>;
  private activeAppServerSessionId: string | null = null;
  private activeSseAbort: AbortController | null = null;
  private activePromptAbort: AbortController | null = null;

  constructor(
    conversationDataDir?: ConversationDataDirProvider,
    private readonly appServer = new OpencodeAppServer(),
    private readonly stopAuthenticatedServers = () => { void this.shutdown(); },
  ) {
    super(OpencodeStrategy.name, false, conversationDataDir);
    this.paths = new ProviderConversationPaths({
      conversationDataDir,
      workspaceSubdir: OPENCODE_WORKSPACE_SUBDIR,
      fallbackWorkspaceDir: PLAYGROUND_DIR,
      sessionMarkerFile: SESSION_MARKER_FILE,
    });
  }

  private getOpencodeWorkspaceDir(): string {
    return this.paths.getWorkspaceDir();
  }

  getWorkingDir(): string {
    return this.getOpencodeWorkspaceDir();
  }

  prepareWorkingDir(): void {
    this.paths.prepareWorkspace();
  }

  sessionReady() { return useAppServerTransport() && !!this.readStoredSession()?.startsWith('ses_'); }

  adoptSession(id: string) { this.writeStoredSession(id); }

  private async sessionAction(action: 'fork' | 'summarize', model: string) {
    const id = this.readStoredSession();
    if (!this.sessionReady() || !id) throw new Error('No OpenCode session');
    await this.appServer.stop();
    const server = this.createAppServer(this.getWorkingDir(), this.buildOpencodeEnv());
    try {
      await server.start();
      const {providerID, modelID} = this.resolveAppServerTurn(model);
      const result = await server.json<OpenCodeSession | boolean>(
        '/session/' + encodeURIComponent(id) + '/' + action, {
          method: 'POST', query: this.appServerQuery(), timeoutMs: 180000,
          body: action === 'fork' ? {} : { providerID, modelID, auto: false },
        });
      if (action === 'summarize' && result === true) return id;
      if (action === 'fork' && typeof result === 'object' && result?.id?.startsWith('ses_') && result.id !== id) return result.id;
      throw new Error('OpenCode session action failed');
    } finally { await server.close(); }
  }

  forkSession(model: string) { return this.sessionAction('fork', model); }
  async compactSession(model: string) { await this.sessionAction('summarize', model); }

  private readStoredSession(): string | null {
    return this.paths.readSessionMarker();
  }

  private writeStoredSession(sessionId: string): void {
    this.paths.writeSessionMarker(sessionId);
  }

  private clearStoredSession(): void {
    this.paths.clearSessionMarker();
  }

  providerUsageCredentialFiles(): string[] {
    const xdg = !process.env.SESSION_DIR && process.env.XDG_DATA_HOME;
    return xdg ? [join(xdg, 'opencode', 'auth.json'), opencodeAuthFile()] : [opencodeAuthFile()];
  }

  private readNativeProviderAuth(): Record<string, unknown> {
    for (const file of this.providerUsageCredentialFiles()) {
      try {
        return asRecord(JSON.parse(readFileSync(file, 'utf8')));
      } catch { /* Try the historical OpenCode auth path. */ }
    }
    return {};
  }

  private usageProvider(modelProvider?: string): {
    id: string | null;
    key: string | null;
    oauth: boolean;
    baseUrl?: string;
  } {
    const stored = this.getStoredAuth();
    const native = this.readNativeProviderAuth();
    const enabled = STORED_PROVIDERS.find((provider) =>
      STORED_PROVIDER_ENV_KEYS[provider].some((name) => process.env[name]?.trim()));
    const nativeProvider = Object.keys(native).find((id) =>
      ['api', 'oauth'].includes(String(asRecord(native[id]).type)));
    const selected = (modelProvider === '(default)' ? null : modelProvider) ??
      stored?.provider ?? enabled ?? nativeProvider ?? null;
    if (!selected) return { id: null, key: null, oauth: false };

    const normalized = selected === 'google' ? 'gemini' : selected;
    const id = stored && normalized === OPENCODE_PROVIDER_IDS[stored.provider] ? stored.provider : normalized;
    const envKey = STORED_PROVIDER_ENV_KEYS[id as StoredProvider]
      ?.map((name) => process.env[name]?.trim()).find(Boolean);
    const auth = asRecord(native[selected] ?? native[id] ?? (id === 'gemini' ? native.google : null));

    let providers: Record<string, unknown> = {};
    try {
      providers = asRecord(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').provider);
    } catch { /* Missing or invalid optional config. */ }
    const configured = asRecord(asRecord(providers[selected] ?? providers[id]).options);
    const configuredKey = typeof configured.apiKey === 'string' ? configured.apiKey.trim() : '';
    const envReference = configuredKey.match(/^\{env:([A-Z0-9_]+)\}$/i);
    const explicitKey = envReference ? process.env[envReference[1]]?.trim() :
      configuredKey.startsWith('{') ? null : configuredKey;
    const key = explicitKey || envKey || (stored?.provider === id ? stored.apiKey : null) ||
      (auth.type === 'api' && typeof auth.key === 'string' ? auth.key.trim() : null);
    const baseUrl = typeof configured.baseURL === 'string' ? configured.baseURL :
      stored?.provider === id ? stored.baseURL : undefined;
    return { id, key, oauth: !key && auth.type === 'oauth', baseUrl };
  }

  private passiveUsage(providerId: string | undefined, usage: ProviderSessionUsage): ProviderUsageSnapshot {
    const { id, key, oauth } = this.usageProvider(providerId);
    const raw = Boolean(key) || Boolean(id?.startsWith('custom-'));
    const balanceProvider = id === 'openrouter' || id === 'deepseek';
    return usageSnapshot('opencode', raw ? 'api_key' : oauth ? 'oauth' : 'unknown', {
      subprovider: id, session_usage: usage, status: 'healthy',
      kind: raw && !balanceProvider ? 'api_key_usage' : 'status_only',
    });
  }

  async refreshProviderUsage(
    cached: ProviderUsageSnapshot | null,
    { model }: ProviderUsageRefreshContext = {},
  ): Promise<ProviderUsageSnapshot> {
    const selected = model ? parseOpencodeModel(this.resolveModelForApi(model))?.providerID : null;
    const { id, key, oauth, baseUrl } = this.usageProvider(selected ?? cached?.subprovider ?? undefined);
    const base = usageSnapshot('opencode', key ? 'api_key' : oauth ? 'oauth' : 'unknown', {
      subprovider: id,
      status: key ? 'healthy' : 'unknown',
    });
    if (!key || (id !== 'openrouter' && id !== 'deepseek')) return base;

    const vendor = id === 'openrouter' ? 'https://openrouter.ai' : 'https://api.deepseek.com';
    if (baseUrl) {
      try {
        if (new URL(baseUrl).origin !== vendor) return base;
      } catch {
        return base;
      }
    }
    const balance = id === 'openrouter' ? await refreshOpenRouterUsage(key) : await refreshDeepseekUsage(key);
    return balance ?? (cached?.subprovider === id ? cached : null) ?? { ...base, kind: 'status_only', status: 'unknown' };
  }

  /** Reads the API key saved through the auth modal. */
  private getStoredAuth(): StoredAuth | null {
    const authFile = opencodeAuthFile();
    if (!existsSync(authFile)) return null;
    try {
      const content = readFileSync(authFile, 'utf8');
      const auth = JSON.parse(content) as {
        api_key?: string;
        provider?: string;
        base_url?: string;
      };
      const apiKey = auth?.api_key?.trim();
      if (!apiKey) return null;
      const baseURL = auth.base_url?.trim();
      return {
        apiKey,
        provider: normalizeStoredProvider(auth.provider),
        ...(baseURL ? { baseURL } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Native CLI credentials can contain provider API keys or OAuth tokens. */
  private hasNativeCredentials(): boolean {
    try {
      const auth = JSON.parse(
        readFileSync(opencodeAuthFile(), 'utf8'),
      ) as Record<
        string,
        { type?: string; key?: string; access?: string; refresh?: string }
      >;
      return Object.values(auth).some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          ((entry.type === 'api' && Boolean(entry.key?.trim())) ||
            (entry.type === 'oauth' &&
              Boolean(entry.access?.trim() || entry.refresh?.trim()))),
      );
    } catch {
      return false;
    }
  }

  private getStoredApiKey(): string | null {
    return this.getStoredAuth()?.apiKey ?? null;
  }

  private createOpenCodeEventState(
    turn: { resolvedModel: string; providerID: string; modelID: string },
    promptText: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
  ): OpenCodeEventState {
    let resolvePromise!: (signal: OpenCodeTurnSignal) => void;
    let rejectPromise!: (error: Error) => void;
    const turnResult = new Promise<OpenCodeTurnSignal>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    turnResult.catch(() => undefined);
    let resolveIdlePromise!: () => void;
    let rejectIdlePromise!: (error: Error) => void;
    const idleResult = new Promise<void>((resolve, reject) => {
      resolveIdlePromise = resolve;
      rejectIdlePromise = reject;
    });
    idleResult.catch(() => undefined);

    const state: OpenCodeEventState = {
      sessionId: '',
      usageByMessage: new Map(),
      usageByStep: new Map(),
      startedAt: Date.now(),
      promptText,
      providerID: turn.providerID,
      modelID: turn.modelID,
      resolvedModel: turn.resolvedModel,
      onChunk,
      callbacks,
      errorResult: '',
      reasoningOpen: false,
      hasVisibleOutput: false,
      idle: false,
      completed: false,
      turnResult,
      resolveTurn: () => undefined,
      rejectTurn: () => undefined,
      idleResult,
      resolveIdle: () => undefined,
      rejectIdle: () => undefined,
      processOutputBuffer: '',
      eventTypes: [],
      recentEventTypes: [],
      eventCount: 0,
      messagePostStarted: false,
      idleObservedAfterPost: false,
      currentTurnObserved: false,
      currentUserMessageId: null,
      preCurrentTurnMessageIds: new Set(),
      postStartMessageIds: new Set(),
      currentAssistantMessageIds: new Set(),
      assistantIdsByParentUserId: new Map(),
      textPartsByMessageId: new Map(),
      textByPartId: new Map(),
      rawTextByPartId: new Map(),
      partTypeById: new Map(),
      emittedToolStateByPartId: new Map(),
      messageRoleById: new Map(),
    };

    state.resolveTurn = (signal: OpenCodeTurnSignal) => {
      if (state.completed) return;
      state.completed = true;
      resolvePromise(signal);
    };
    state.rejectTurn = (error: Error) => {
      if (state.completed) return;
      state.completed = true;
      rejectPromise(error);
    };
    state.resolveIdle = () => {
      if (state.postStepFinishIdleTimer) {
        clearTimeout(state.postStepFinishIdleTimer);
        state.postStepFinishIdleTimer = null;
      }
      resolveIdlePromise();
    };
    state.rejectIdle = (error: Error) => {
      if (state.postStepFinishIdleTimer) {
        clearTimeout(state.postStepFinishIdleTimer);
        state.postStepFinishIdleTimer = null;
      }
      rejectIdlePromise(error);
    };
    return state;
  }

  /** Whether an environment or stored API key is available. */
  checkAuthStatus(): Promise<boolean> {
    return Promise.resolve(
      hasEnvApiKey() ||
        this.getStoredApiKey() !== null ||
        this.hasNativeCredentials(),
    );
  }

  /** Skips the modal when an environment API key is available. */
  executeAuth(connection: AuthConnection): void {
    this.currentConnection = connection;

    if (
      hasEnvApiKey() ||
      this.getStoredApiKey() ||
      this.hasNativeCredentials()
    ) {
      this.logger.log('API key found in environment: skipping auth modal');
      connection.sendAuthSuccess();
      return;
    }

    connection.sendAuthManualToken();
  }

  submitAuthCode(code: string): void {
    const trimmed = (code ?? '').trim();
    if (trimmed) {
      const dataDir = opencodeDataDir();
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
      }
      writeFileSync(
        opencodeAuthFile(),
        JSON.stringify({ api_key: trimmed, provider: 'openrouter' }),
        { mode: 0o600 },
      );
      if (this.currentConnection) {
        this.currentConnection.sendAuthSuccess();
      }
    } else {
      this.currentConnection?.sendAuthStatus('unauthenticated');
    }
  }

  override cancelAuth(): void {
    this.currentConnection = null;
  }

  clearCredentials(): void {
    const authFile = opencodeAuthFile();
    if (existsSync(authFile)) {
      rmSync(authFile, { force: true });
    }
    this.stopAuthenticatedServers();
  }

  executeLogout(connection: LogoutConnection): void {
    this.clearCredentials();
    connection.sendLogoutSuccess();
  }

  getModelArgs(model: string): string[] {
    if (!model || model === 'undefined') return [];

    let resolved = model;

    // OpenRouter accepts short model IDs here but OpenCode requires its prefix.
    if (!resolved.startsWith('openrouter/') && this.isOpenRouterActive()) {
      resolved = `openrouter/${resolved}`;
    }

    return ['--model', resolved];
  }

  /** Whether OpenRouter is selected by environment or a stored manual key. */
  private isOpenRouterActive(): boolean {
    if (process.env.OPENROUTER_API_KEY?.trim()) return true;
    return !hasEnvApiKey() && this.getStoredAuth()?.provider === 'openrouter';
  }

  private static readonly LIST_MODELS_TIMEOUT_MS = 15_000;

  /** Environment overrides for non-interactive execution. */
  private static readonly YOLO_ENV: Record<string, string> = {
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_DISABLE_PRUNE: '1',
  };

  private static readonly YOLO_CONFIG: Record<string, unknown> = {
    permission: 'allow',
    autoupdate: false,
    share: 'disabled',
    snapshot: false,
  };

  private static isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  private static mergeRecords(
    base: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, patchValue] of Object.entries(patch)) {
      const baseValue = merged[key];
      merged[key] =
        OpencodeStrategy.isRecord(baseValue) &&
        OpencodeStrategy.isRecord(patchValue)
          ? OpencodeStrategy.mergeRecords(baseValue, patchValue)
          : patchValue;
    }
    return merged;
  }

  private static readConfigContent(
    env: NodeJS.ProcessEnv,
  ): Record<string, unknown> {
    try {
      if (!env.OPENCODE_CONFIG_CONTENT) return {};
      const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
      return OpencodeStrategy.isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private static mergeConfigContent(
    env: NodeJS.ProcessEnv,
    patch: Record<string, unknown>,
  ): void {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(
      OpencodeStrategy.mergeRecords(
        OpencodeStrategy.readConfigContent(env),
        patch,
      ),
    );
  }

  /** Merges defaults without replacing MCP servers in the highest-priority config. */
  private static applyYoloConfigContent(env: NodeJS.ProcessEnv): void {
    OpencodeStrategy.mergeConfigContent(env, OpencodeStrategy.YOLO_CONFIG);
  }

  private static applyStoredProviderConfig(
    env: NodeJS.ProcessEnv,
    storedAuth: StoredAuth,
  ): void {
    if (!storedAuth.baseURL) return;

    OpencodeStrategy.mergeConfigContent(env, {
      provider: {
        [OPENCODE_PROVIDER_IDS[storedAuth.provider]]: {
          options: {
            baseURL: storedAuth.baseURL,
          },
        },
      },
    });
  }

  private static useInstalledDockerMcp(env: NodeJS.ProcessEnv): void {
    if (!existsSync(DOCKER_MCP_BINARY)) return;
    const config = OpencodeStrategy.readConfigContent(env);
    if (!OpencodeStrategy.isRecord(config.mcp)) return;
    for (const server of Object.values(config.mcp)) {
      if (!OpencodeStrategy.isRecord(server) || server.type !== 'local') continue;
      const command = server.command;
      if (Array.isArray(command) && command[0] === 'uvx' && command[1] === 'mcp-server-docker') {
        server.command = [DOCKER_MCP_BINARY, ...command.slice(2)];
      }
    }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  }

  private buildOpencodeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.getProviderRuntimeEnv(),
      ...OpencodeStrategy.YOLO_ENV,
    };
    if (process.env.SESSION_DIR) {
      const dataDir = resolve(opencodeDataDir());
      if (basename(dataDir) === 'opencode') {
        env.XDG_DATA_HOME = dirname(dataDir);
      } else {
        // XDG always appends /opencode. Preserve arbitrary FIBE session paths
        // through a local alias so native OAuth refresh writes back to that home.
        env.XDG_DATA_HOME = join(dataDir, '.fibe-xdg-data');
        mkdirSync(env.XDG_DATA_HOME, { recursive: true });
        const alias = join(env.XDG_DATA_HOME, 'opencode');
        if (!existsSync(alias))
          symlinkSync(
            dataDir,
            alias,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
      }
    }
    OpencodeStrategy.applyYoloConfigContent(env);
    const agent = opencodeRoles(subagentModels(env.SUBAGENT_MODELS));
    if (Object.keys(agent).length) OpencodeStrategy.mergeConfigContent(env, { agent });
    OpencodeStrategy.useInstalledDockerMcp(env);
    const storedAuth = this.getStoredAuth();

    if (storedAuth) {
      for (const key of STORED_PROVIDER_ENV_KEYS[storedAuth.provider]) {
        if (!env[key]?.trim()) env[key] = storedAuth.apiKey;
      }
      OpencodeStrategy.applyStoredProviderConfig(env, storedAuth);
    }

    return env;
  }

  listModels(): Promise<string[]> {
    return new Promise((resolve) => {
      const env = this.buildOpencodeEnv();

      let stdout = '';
      const proc = spawn('opencode', ['models', '--refresh'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const timer = setTimeout(() => {
        proc.kill();
        this.logger.warn('opencode models timed out');
        resolve([]);
      }, OpencodeStrategy.LIST_MODELS_TIMEOUT_MS);

      proc.stdout?.on('data', (data: Buffer | string) => {
        stdout += data.toString();
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          resolve([]);
          return;
        }
        const models = stdout
          .split('\n')
          // eslint-disable-next-line no-control-regex
          .map((l) => l.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').trim())
          .filter((model) => /^[a-z0-9_.-]+\/[^\s]+$/.test(model));
        resolve([...new Set(models)]);
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        this.logger.warn('opencode models failed', err.message);
        resolve([]);
      });
    });
  }

  override interruptAgent(): void {
    this.streamInterrupted = true;
    this.activeSseAbort?.abort();
    this.activePromptAbort?.abort();
    const interrupted = new Error(INTERRUPTED_MESSAGE);
    this.activeAppServerState?.rejectTurn(interrupted);
    this.activeAppServerState?.rejectIdle(interrupted);
    const appServer = this.activeAppServer;
    const sessionId = this.activeAppServerSessionId;
    if (appServer && sessionId) {
      this.appServerAbort ??= appServer
        .json(`/session/${encodeURIComponent(sessionId)}/abort`, {
          method: 'POST',
          query: this.appServerQuery(),
          timeoutMs: 5_000,
        })
        .catch(() => undefined);
    } else if (appServer) {
      void this.appServer.stop(appServer);
    }
    this.currentStreamProcess?.kill();
  }

  override steerAgent(message: string, queueFallback = true): SteerAgentResult {
    const trimmed = message.trim();
    if (!trimmed) return 'queued';
    // OpenCode cannot steer a turn in flight; queue this for the next prompt.
    if (queueFallback) this.pendingSteerMessages.push(trimmed);
    return 'queued';
  }

  /** Writes the non-interactive permission config and bounds worktree discovery when absent. */
  private ensureYoloConfig(workspaceDir: string): void {
    const configPath = join(workspaceDir, OPENCODE_CONFIG_FILE);
    try {
      if (!existsSync(configPath)) {
        writeFileSync(configPath, YOLO_CONFIG, { mode: 0o644 });
        this.logger.log('Wrote yolo opencode.json config');
      }
    } catch (err) {
      this.logger.warn(
        'Failed to write opencode.json config',
        (err as Error).message,
      );
    }
    this.ensureWorkspaceGitBoundary(workspaceDir);
    this.ensureConfigDirDependenciesSettled(workspaceDir);
  }

  /**
   * OpenCode 1.18 forks an in-process npm (Arborist) install of `@opencode-ai/plugin`
   * into every config directory on instance boot. With network access that install
   * pins the server's only JS thread and grows RSS until the 2 GB runtime OOMs, so
   * `/event`, `/session` and prompt processing stall mid-turn. OpenCode skips the
   * install when `node_modules` exists and `package-lock.json` already lists every
   * required package, so Fibe-owned (pristine) config dirs are marked settled.
   * Directories with their own dependencies are left for OpenCode to manage.
   */
  private ensureConfigDirDependenciesSettled(
    workspaceDir: string,
    env: NodeJS.ProcessEnv = process.env,
  ): void {
    for (const dir of opencodeConfigInstallDirs(workspaceDir, env)) {
      try {
        settleOpencodeConfigDirDependencies(dir);
      } catch (err) {
        this.logger.warn(
          `Failed to settle OpenCode config dependencies in ${dir}`,
          (err as Error).message,
        );
      }
    }
  }

  /**
   * OpenCode walks upward for `.git` and falls back to `worktree: "/"` when none exists,
   * scanning/watching the entire container root (including `/opt/fibe/host`) and OOMing.
   */
  private ensureWorkspaceGitBoundary(workspaceDir: string): void {
    try {
      for (
        let dir = resolve(workspaceDir);
        dir !== dirname(dir);
        dir = dirname(dir)
      ) {
        if (existsSync(join(dir, '.git'))) return;
      }
      spawnSync('git', ['init', '-q'], {
        cwd: workspaceDir,
        stdio: 'ignore',
        timeout: 5_000,
      });
    } catch (err) {
      this.logger.warn(
        'Failed to initialize git boundary in OpenCode workspace',
        (err as Error).message,
      );
    }
  }

  supportsStructuredOutput(): boolean {
    return useAppServerTransport();
  }

  executePromptStreaming(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
    runtimeOptions?: AgentRuntimeOptions,
  ): Promise<void> {
    assertStructuredOutputSupport(this, runtimeOptions?.responseFormat);
    if (useAppServerTransport()) {
      return this.executePromptStreamingAppServer(
        prompt,
        model,
        onChunk,
        callbacks,
        systemPrompt,
        runtimeOptions,
      );
    }
    void this.appServer.stop();
    return this.executePromptStreamingRun(
      prompt,
      model,
      onChunk,
      callbacks,
      systemPrompt,
    );
  }

  private executePromptStreamingRun(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      this.streamInterrupted = false;
      const workspaceDir = this.getOpencodeWorkspaceDir();
      this.prepareWorkingDir();

      this.ensureYoloConfig(workspaceDir);

      const sessionId = this.readStoredSession();

      const pendingMessages = this.consumePendingMessages();
      let finalPrompt = prompt;
      if (pendingMessages) {
        finalPrompt = `[Operator Interruption]\n${pendingMessages}\n\n${prompt}`;
      }
      const effectivePrompt = systemPrompt
        ? `${systemPrompt}\n${finalPrompt}`
        : finalPrompt;
      const opencodeArgs = buildOpencodeRunArgs(
        effectivePrompt,
        this.getModelArgs(model),
        sessionId,
      );

      const env = this.buildOpencodeEnv();
      const storedKey = this.getStoredApiKey();

      if (!hasEnvApiKey() && !storedKey && !this.hasNativeCredentials()) {
        reject(
          new Error('Not authenticated. Please provide an API key first.'),
        );
        return;
      }

      this.logger.log(`Spawning opencode: model=${model || '(default)'}`);

      const opencodeProcess = spawn('opencode', opencodeArgs, {
        env,
        cwd: workspaceDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.currentStreamProcess = opencodeProcess;

      let errorResult = '';
      let lineBuffer = '';
      let hasEmittedOutput = false;

      const stripAnsi = (s: string) =>
        // eslint-disable-next-line no-control-regex
        s.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');

      const providerId = parseOpencodeModel(this.resolveModelForApi(model))?.providerID;
      let turnUsage: ProviderSessionUsage | null = null;
      const readLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const event = JSON.parse(trimmed) as {
            type: string;
            error?: { name?: string; data?: { message?: string } };
            part?: {
              type?: string;
              text?: string;
              name?: string;
              summary?: string;
              path?: string;
              tokens?: unknown;
              cost?: number;
            };
          };

          switch (event.type) {
            case 'text':
              if (event.part?.text) {
                if (event.part.text.trim()) hasEmittedOutput = true;
                onChunk(event.part.text);
              }
              break;
            case 'tool_call':
              if (callbacks?.onTool && event.part) {
                hasEmittedOutput = true;
                callbacks.onTool({
                  kind: 'tool_call',
                  name: event.part.name ?? 'tool',
                  path: event.part.path,
                  summary: event.part.summary,
                  details: JSON.stringify(event.part),
                });
              }
              break;
            case 'step_start':
              hasEmittedOutput = true;
              callbacks?.onReasoningChunk?.('Thinking…\n');
              break;
            case 'thinking':
              if (event.part?.text && callbacks?.onReasoningChunk) {
                hasEmittedOutput = true;
                callbacks.onReasoningChunk(event.part.text);
              }
              break;
            case 'step-finish':
            case 'step_finish':
              if (event.part?.tokens || event.part?.cost !== undefined) {
                turnUsage = addSessionUsage(turnUsage, opencodeTokens(event.part.tokens, event.part.cost));
              }
              hasEmittedOutput = true;
              callbacks?.onReasoningEnd?.();
              break;
            case 'error': {
              const msg =
                event.error?.data?.message ??
                event.error?.name ??
                'Unknown opencode error';
              errorResult += msg;
              onChunk(`⚠️ ${msg}`);
              break;
            }
            default:
              break;
          }
        } catch {
          if (trimmed) hasEmittedOutput = true;
          onChunk(trimmed);
        }
      };

      opencodeProcess.stdout?.on('data', (data: Buffer | string) => {
        lineBuffer += data.toString();
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() ?? '';
        lines.forEach(readLine);
      });

      opencodeProcess.stderr?.on('data', (data: Buffer | string) => {
        const text = stripAnsi(data.toString());
        errorResult += text;
        if (callbacks?.onReasoningChunk) {
          callbacks.onReasoningChunk(text);
        }
      });

      opencodeProcess.on('close', (code) => {
        this.currentStreamProcess = null;
        if (lineBuffer.trim()) readLine(lineBuffer);
        if (turnUsage) callbacks?.onProviderUsage?.(this.passiveUsage(providerId, turnUsage));

        callbacks?.onReasoningEnd?.();
        if (this.streamInterrupted) {
          reject(new Error(INTERRUPTED_MESSAGE));
          return;
        }
        const shouldInspectFailure =
          (code !== 0 && code !== null) ||
          !hasEmittedOutput ||
          Boolean(errorResult.trim());
        if (shouldInspectFailure) {
          const authError = detectProviderAuthFailure('OpenCode', errorResult);
          if (authError) {
            reject(authError);
            return;
          }
        }
        if ((code === 0 || code === null) && !hasEmittedOutput) {
          this.clearStoredSession();
          reject(
            new Error(
              errorResult.trim() ||
                'Agent process completed successfully but returned no output. Session not saved to prevent corruption.',
            ),
          );
          return;
        }
        if (code !== 0 && code !== null) {
          if (missingSessionError(errorResult)) {
            this.clearStoredSession();
          }
          reject(
            new Error(errorResult.trim() || `Process exited with code ${code}`),
          );
        } else {
          this.writeStoredSession('legacy');
          resolve();
        }
      });

      opencodeProcess.on('error', (err) => {
        this.currentStreamProcess = null;
        this.logger.error('OpenCode process error', err);
        reject(err);
      });
    });
  }

  private async executePromptStreamingAppServer(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
    runtimeOptions?: AgentRuntimeOptions,
  ): Promise<void> {
    this.streamInterrupted = false;
    this.prepareWorkingDir();
    const workspaceDir = this.getWorkingDir();
    this.ensureYoloConfig(workspaceDir);

    const storedKey = this.getStoredApiKey();
    if (!hasEnvApiKey() && !storedKey && !this.hasNativeCredentials()) {
      throw new Error('Not authenticated. Please provide an API key first.');
    }

    const pendingMessages = this.consumePendingMessages();
    let finalPrompt = prompt;
    if (pendingMessages) {
      finalPrompt = `[Operator Interruption]\n${pendingMessages}\n\n${prompt}`;
    }

    const turn = this.resolveAppServerTurn(model);
    const turnTimeoutMs = resolveOpencodeAppServerTurnTimeoutMs();
    const env = this.buildOpencodeEnv();
    const fingerprint = appServerFingerprint(workspaceDir, turn.resolvedModel, env);
    const reusedServer = this.appServer.reuse(fingerprint);
    const appServer = reusedServer ?? this.createAppServer(workspaceDir, env);
    this.activeAppServer = appServer;
    const state = this.createOpenCodeEventState(
      turn,
      finalPrompt,
      onChunk,
      callbacks,
    );

    this.activeAppServerState = state;
    let completed = false;
    let eventStream: { stop: () => void; done: Promise<void> } | null = null;
    // Turn handlers follow the server that actually serves this turn: when a stale
    // reused server is replaced, its (intentional) exit must not fail the turn.
    let unbindAppServerHandlers: () => void = () => undefined;
    const bindAppServerHandlers = (server: HttpAppServerProcess) => {
      unbindAppServerHandlers();
      const unsubscribeOutput = server.onOutput((output) =>
        this.handleAppServerOutput(state, output),
      );
      const unsubscribeClose = server.onClose(() => {
        const error = new Error(this.withAppServerErrorExcerpt(
          'OpenCode app-server exited during the turn',
          state.processOutputBuffer,
        ));
        state.rejectTurn(error);
        state.rejectIdle(error);
      });
      unbindAppServerHandlers = () => {
        unsubscribeOutput();
        unsubscribeClose();
      };
    };
    bindAppServerHandlers(appServer);
    const existingSessionId = this.readStoredSession();
    try {
      this.logAppServerPhase(state, reusedServer ? 'reused' : 'starting');
      try {
        if (!reusedServer) {
          await this.appServer.replace(fingerprint, appServer);
          await appServer.start();
          this.logAppServerPhase(state, 'started');
        }
      } catch (err) {
        const message = errorMessage(err);
        if (/\b(?:timed out|timeout)\b/i.test(message)) {
          throw new OpenCodeAppServerTurnTimeoutError(
            `OpenCode app-server startup timed out for ${this.describeAppServerTurn(state)}: ${sanitizeLogValue(message)}`,
          );
        }
        throw new Error(
          `OpenCode app-server startup failed for ${this.describeAppServerTurn(state)}: ${sanitizeLogValue(message)}`,
        );
      }
      let activeServer = appServer;
      let usingReusedServer = Boolean(reusedServer);
      const restartFreshServer = async (phase: string, err: unknown) => {
        this.logAppServerPhase(
          state,
          phase,
          `reason=${sanitizeLogValue(errorMessage(err))}`,
        );
        eventStream?.stop();
        await eventStream?.done.catch(() => undefined);
        eventStream = null;
        const freshServer = this.createAppServer(workspaceDir, env);
        this.activeAppServer = freshServer;
        bindAppServerHandlers(freshServer);
        await this.appServer.replace(fingerprint, freshServer);
        await freshServer.start();
        activeServer = freshServer;
        usingReusedServer = false;
        this.logAppServerPhase(state, 'started');
        eventStream = await this.openAppServerEventStream(
          activeServer,
          state,
          OPENCODE_APP_SERVER_REQUEST_TIMEOUT_MS,
        );
      };
      try {
        eventStream = await this.openAppServerEventStream(
          activeServer,
          state,
          usingReusedServer ? 3_000 : OPENCODE_APP_SERVER_REQUEST_TIMEOUT_MS,
        );
      } catch (err) {
        if (!usingReusedServer || this.streamInterrupted) throw err;
        await restartFreshServer('reused_event_stream_fallback_restart', err);
      }
      this.logAppServerPhase(state, 'event_stream_connected');
      let sessionId: string;
      try {
        sessionId = await this.ensureAppServerSession(
          activeServer,
          existingSessionId,
          usingReusedServer ? 5_000 : 15_000,
        );
      } catch (err) {
        const msg = errorMessage(err);
        if (
          !usingReusedServer ||
          this.streamInterrupted ||
          missingSessionError(msg) ||
          msg.includes('404')
        ) {
          throw err;
        }
        await restartFreshServer('reused_session_check_fallback_restart', err);
        sessionId = await this.ensureAppServerSession(
          activeServer,
          existingSessionId,
          15_000,
        );
      }
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      state.sessionId = sessionId;
      this.activeAppServerSessionId = sessionId;
      this.logAppServerPhase(state, 'session_ready');

      this.logAppServerPhase(state, 'message_post_start');
      const response = await this.postAppServerMessage(
        activeServer,
        state,
        sessionId,
        finalPrompt,
        systemPrompt,
        runtimeOptions,
      );
      this.logAppServerPhase(
        state,
        'message_post_complete',
        `response=${response ? 'json' : 'null'} parts=${response?.parts?.length ?? 0}`,
      );
      if (response) {
        this.markCurrentAssistantMessage(state, response.info?.id);
        for (const part of response.parts ?? [])
          this.handleOpenCodePart(state, part);
        this.handleOpenCodeMessageInfo(state, response.info);
        if (
          state.idleObservedAfterPost &&
          !state.idle &&
          (state.hasVisibleOutput || state.structuredOutput !== undefined)
        ) {
          state.idle = true;
          this.endReasoning(state);
          state.resolveIdle();
          state.resolveTurn('idle');
        }
      }
      if (!response) {
        await this.waitForAppServerTurnEvents(state, turnTimeoutMs, true);
      } else if (!state.errorResult.trim()) {
        await this.waitForAppServerTurnEvents(state, turnTimeoutMs, true);
      }
      this.endReasoning(state);

      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      if (state.errorResult.trim()) {
        const authError = detectProviderAuthFailure(
          'OpenCode',
          state.errorResult,
        );
        if (authError) throw authError;
        throw new Error(state.errorResult.trim());
      }
      if (!state.hasVisibleOutput) {
        this.clearStoredSession();
        throw new Error(
          state.errorResult.trim() ||
            'Agent process completed successfully but returned no output. Session not saved to prevent corruption.',
        );
      }
      if (runtimeOptions?.responseFormat) callbacks?.onStructuredOutput?.(state.structuredOutput);
      this.writeStoredSession(sessionId);
      completed = true;
      this.logAppServerPhase(state, 'turn_complete');
    } catch (err) {
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      const message = err instanceof Error ? err.message : String(err);
      this.logAppServerPhase(
        state,
        'turn_failed',
        `error=${sanitizeLogValue(message)}`,
      );
      const authError = detectProviderAuthFailure('OpenCode', message);
      if (authError) throw authError;
      if (
        err instanceof OpenCodeAppServerTurnTimeoutError &&
        !state.hasVisibleOutput
      ) {
        this.clearStoredSession();
      }
      if (existingSessionId && missingSessionError(message)) {
        this.clearStoredSession();
      }
      throw err;
    } finally {
      unbindAppServerHandlers();
      eventStream?.stop();
      await eventStream?.done.catch(() => undefined);
      if (callbacks?.onProviderUsage) {
        let usage: ProviderSessionUsage | null = null;
        for (const [id, message] of state.usageByMessage) {
          if (this.assistantMessageBelongsToCurrentTurn(state, id)) usage = addSessionUsage(usage, message);
        }
        for (const step of state.usageByStep.values()) {
          if (!state.usageByMessage.has(step.messageId) &&
              this.assistantMessageBelongsToCurrentTurn(state, step.messageId)) {
            usage = addSessionUsage(usage, step.usage);
          }
        }
        if (usage) callbacks.onProviderUsage(this.passiveUsage(state.providerID, usage));
      }
      if (state.postStepFinishIdleTimer) {
        clearTimeout(state.postStepFinishIdleTimer);
        state.postStepFinishIdleTimer = null;
      }
      this.activeSseAbort = null;
      this.activePromptAbort = null;
      await this.appServerAbort;
      this.appServerAbort = undefined;
      for (const question of state.questions?.values() ?? []) question.abort();
      this.activeAppServerSessionId = null;
      this.activeAppServerState = null;
      if (!completed || this.streamInterrupted || state.retireAppServerAfterTurn) {
        await this.appServer.stop(this.activeAppServer ?? appServer);
      }
      this.activeAppServer = null;
    }
  }

  private createAppServer(cwd: string, env: NodeJS.ProcessEnv): HttpAppServerProcess {
    return new HttpAppServerProcess(
      'opencode',
      (port) => [
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
        '--log-level',
        'ERROR',
        '--print-logs',
      ],
      {
        env,
        cwd,
        logger: this.logger,
        healthPath: '/global/health',
        terminateProcessGroup: true,
        startupTimeoutMs: 20_000,
        requestTimeoutMs: OPENCODE_APP_SERVER_REQUEST_TIMEOUT_MS,
      },
    );
  }

  private appServerQuery(): Record<string, string> {
    return { directory: this.getWorkingDir() };
  }

  private async ensureAppServerSession(
    appServer: HttpAppServerProcess,
    existingSessionId: string | null,
    requestTimeoutMs = 15_000,
  ): Promise<string> {
    if (existingSessionId?.startsWith('ses_')) {
      try {
        const session = await appServer.json<OpenCodeSession>(
          `/session/${encodeURIComponent(existingSessionId)}`,
          { query: this.appServerQuery(), timeoutMs: requestTimeoutMs },
        );
        return session.id;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!missingSessionError(message) && !message.includes('404'))
          throw err;
        this.clearStoredSession();
        throw err;
      }
    }

    const session = await appServer.json<OpenCodeSession>('/session', {
      method: 'POST',
      query: this.appServerQuery(),
      timeoutMs: requestTimeoutMs,
      body: {
        title: `Fibe ${this.conversationDataDir?.getConversationId?.() ?? 'conversation'}`,
        permission: OPENCODE_SESSION_PERMISSION_ALLOW_ALL,
      },
    });
    this.writeStoredSession(session.id);
    return session.id;
  }

  private async postAppServerMessage(
    appServer: HttpAppServerProcess,
    state: OpenCodeEventState,
    sessionId: string,
    prompt: string,
    systemPrompt?: string,
    runtimeOptions?: AgentRuntimeOptions,
  ): Promise<OpenCodeMessageResponse | null> {
    const controller = new AbortController();
    this.activePromptAbort = controller;
    const timeoutMs = resolveOpencodeAppServerTurnTimeoutMs();
    const body: Record<string, unknown> = {
      parts: [{ type: 'text', text: prompt }],
      ...(runtimeOptions?.responseFormat ? { format: runtimeOptions.responseFormat } : {}),
    };
    const parsedModel = parseOpencodeModel(state.resolvedModel);
    if (parsedModel) body.model = parsedModel;
    if (systemPrompt) body.system = systemPrompt;
    const variant = normalizeVariant(runtimeOptions?.effort);
    if (variant) body.variant = variant;

    let idleGraceTimer: NodeJS.Timeout | null = null;
    try {
      state.messagePostStarted = true;
      try {
        await appServer.json<undefined>(
          `/session/${encodeURIComponent(sessionId)}/prompt_async`,
          {
            method: 'POST',
            query: this.appServerQuery(),
            body,
            signal: controller.signal,
            timeoutMs,
          },
        );
        this.logAppServerPhase(state, 'prompt_async_accepted');
        return null;
      } catch (asyncErr) {
        const asyncMsg = errorMessage(asyncErr);
        const promptAsyncUnsupported =
          !this.streamInterrupted &&
          !isAbortError(asyncErr) &&
          !missingSessionError(asyncMsg) &&
          /\b404\b|\bnot found\b/i.test(asyncMsg);
        if (!promptAsyncUnsupported) throw asyncErr;
      }
      const response = appServer.json<OpenCodeMessageResponse | null>(
        `/session/${encodeURIComponent(sessionId)}/message`,
        {
          method: 'POST',
          query: this.appServerQuery(),
          body,
          signal: controller.signal,
          timeoutMs,
        },
      );
      const idleSignal = state.idleResult.then(
        () =>
          new Promise<{ type: 'turn_signal'; reason: 'idle' }>((resolve) => {
            idleGraceTimer = setTimeout(
              () => resolve({ type: 'turn_signal', reason: 'idle' }),
              150,
            );
            idleGraceTimer.unref?.();
          }),
      );
      const result = await Promise.race([
        response.then((value) => ({ type: 'response' as const, value })),
        idleSignal,
      ]);
      if (result.type === 'turn_signal') {
        controller.abort();
        response.catch(() => undefined);
        this.logAppServerPhase(
          state,
          'message_post_aborted_after_turn_signal',
          `reason=${result.reason}`,
        );
        return null;
      }
      return result.value;
    } catch (err) {
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      const message = errorMessage(err);
      if (isAbortError(err) || /\btimed out\b/i.test(message)) {
        this.activePromptAbort?.abort();
        this.activeSseAbort?.abort();
        const events = this.describeAppServerEvents(state);
        const detail = state.hasVisibleOutput
          ? `no session.idle or session.error received after assistant output; events=${events}`
          : sanitizeLogValue(message);
        throw new OpenCodeAppServerTurnTimeoutError(
          `OpenCode app-server message POST timed out after ${timeoutMs}ms for ${this.describeAppServerTurn(state)}: ${detail}`,
        );
      }
      throw err;
    } finally {
      if (idleGraceTimer) clearTimeout(idleGraceTimer);
      controller.abort();
      if (this.activePromptAbort === controller) this.activePromptAbort = null;
    }
  }

  private resolveModelForApi(model: string): string {
    const args = this.getModelArgs(model);
    const modelIndex = args.indexOf('--model');
    if (modelIndex >= 0 && args[modelIndex + 1]) return args[modelIndex + 1];
    return model;
  }

  private resolveAppServerTurn(model: string): {
    resolvedModel: string;
    providerID: string;
    modelID: string;
  } {
    const resolvedModel = this.resolveModelForApi(model);
    const parsedModel = parseOpencodeModel(resolvedModel);
    const displayModel =
      resolvedModel && resolvedModel !== 'undefined'
        ? resolvedModel
        : '(default)';
    return {
      resolvedModel,
      providerID: parsedModel?.providerID ?? '(default)',
      modelID: parsedModel?.modelID ?? displayModel,
    };
  }

  private describeAppServerTurn(state: OpenCodeEventState): string {
    return `provider=${state.providerID} model=${state.modelID} session=${state.sessionId || '(pending)'} elapsed_ms=${Date.now() - state.startedAt}`;
  }

  private logAppServerPhase(
    state: OpenCodeEventState,
    phase: string,
    detail?: string,
  ): void {
    this.logger.log(
      `OpenCode app-server ${phase}: ${this.describeAppServerTurn(state)}${detail ? ` ${detail}` : ''}`,
    );
  }

  /** First events plus the most recent ones, so timeouts show where the turn stopped. */
  private describeAppServerEvents(state: OpenCodeEventState): string {
    if (!state.eventCount) return 'none';
    const first = state.eventTypes.join(',');
    if (state.eventCount <= state.eventTypes.length) return first;
    return `${first} ... recent=${state.recentEventTypes.join(',')} total=${state.eventCount}`;
  }

  private markAppServerVisibleOutput(state: OpenCodeEventState): void {
    state.hasVisibleOutput = true;
    state.resolveTurn('visible_output');
    if (state.idleObservedAfterPost && !state.idle) {
      state.idle = true;
      this.endReasoning(state);
      state.resolveIdle();
      state.resolveTurn('idle');
    }
  }

  private markCurrentUserMessage(
    state: OpenCodeEventState,
    messageId: string | undefined,
  ): void {
    if (!messageId || state.currentUserMessageId) return;
    state.preCurrentTurnMessageIds.delete(messageId);
    state.currentUserMessageId = messageId;
    state.currentTurnObserved = true;
    const childAssistants = state.assistantIdsByParentUserId.get(messageId);
    if (childAssistants) {
      for (const assistantId of childAssistants) {
        this.markCurrentAssistantMessage(state, assistantId);
      }
    }
  }

  private markCurrentAssistantMessage(
    state: OpenCodeEventState,
    messageId: string | undefined,
  ): void {
    if (!messageId) return;
    state.preCurrentTurnMessageIds.delete(messageId);
    state.currentAssistantMessageIds.add(messageId);
    state.currentTurnObserved = true;
  }

  private userPartMatchesCurrentPrompt(
    state: OpenCodeEventState,
    part: OpenCodePart,
  ): boolean {
    if (
      !state.messagePostStarted ||
      part.messageID === state.currentUserMessageId
    )
      return false;
    const text = part.text ?? '';
    if (!text) return false;
    if (text.includes(state.promptText)) return true;

    const normalizedPart = text.replace(/\s+/g, ' ').trim();
    const normalizedPrompt = state.promptText.replace(/\s+/g, ' ').trim();
    return (
      Boolean(normalizedPrompt) && normalizedPart.includes(normalizedPrompt)
    );
  }

  private assistantMessageBelongsToCurrentTurn(
    state: OpenCodeEventState,
    messageId: string | undefined,
  ): boolean {
    if (!messageId) return false;
    if (state.currentAssistantMessageIds.has(messageId)) return true;
    if (state.preCurrentTurnMessageIds.has(messageId)) return false;
    if (!state.currentUserMessageId || messageId === state.currentUserMessageId)
      return false;

    this.markCurrentAssistantMessage(state, messageId);
    return true;
  }

  private failAppServerTurn(state: OpenCodeEventState, message: string): void {
    state.errorResult += state.errorResult ? `\n${message}` : message;
    const error = new Error(message);
    state.rejectTurn(error);
    state.rejectIdle(error);
  }

  private failAppServerProviderError(
    state: OpenCodeEventState,
    error: unknown,
  ): string {
    const failure = detectProviderFailure(errorDetectionText(error));
    const message = failure
      ? this.appServerProviderFailureMessage(state, failure)
      : this.appServerErrorExcerpt(errorMessage(error)) || 'OpenCode app-server request failed';
    this.failAppServerTurn(state, message);
    return message;
  }

  private handleAppServerOutput(
    state: OpenCodeEventState,
    output: HttpAppServerOutput,
  ): void {
    state.processOutputBuffer =
      `${state.processOutputBuffer}${output.text}`.slice(-16 * 1024);
    const failure = detectProviderFailure(state.processOutputBuffer);
    if (!failure) return;

    const message = this.appServerProviderFailureMessage(state, failure);
    if (state.errorResult.includes(message)) return;
    this.logAppServerPhase(
      state,
      'provider_failure',
      `stream=${output.stream} kind=${failure.kind} reason=${sanitizeLogValue(failure.reason)}`,
    );
    this.failAppServerTurn(state, this.withAppServerErrorExcerpt(message, state.processOutputBuffer));
  }

  private appServerErrorExcerpt(output: string): string {
    const nativeSecrets = Object.values(this.readNativeProviderAuth()).flatMap((entry) => {
      const { access, key, refresh } = asRecord(entry);
      return [access, key, refresh];
    });
    const secrets = [this.getStoredApiKey(), ...API_KEY_ENV_VARS.map((key) => process.env[key]), ...nativeSecrets]
      .filter((secret): secret is string => typeof secret === 'string' && !!secret.trim())
      .map((secret) => secret.trim())
      .sort((a, b) => b.length - a.length);
    let redacted = stripVTControlCharacters(output);
    for (const secret of secrets) {
      redacted = redacted.replaceAll(secret, '[redacted]');
    }
    return sanitizeLogValue(redacted).replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  private withAppServerErrorExcerpt(message: string, output: string): string {
    // Keep provider JSON bodies out of the excerpt, including incomplete objects.
    if (output.includes('{')) return message;
    const lastLine = output.trim().split(/\r?\n/).at(-1) ?? '';
    const excerpt = this.appServerErrorExcerpt(lastLine);
    return excerpt ? `${message} ${excerpt}` : message;
  }

  private appServerProviderFailureMessage(
    state: OpenCodeEventState,
    failure: ProviderFailure,
  ): string {
    const turn = this.describeAppServerTurn(state);
    const reason = sanitizeLogValue(failure.reason);

    switch (failure.kind) {
      case 'quota':
        return `OpenCode provider quota/rate limit exhausted for ${turn} (${reason}).`;
      case 'rate_limit':
        return `OpenCode provider rate limited for ${turn} (${reason}).`;
      case 'auth':
      case 'missing_credentials':
        return `OpenCode provider authentication failed for ${turn} (${reason}).`;
      case 'model_not_found':
        return `OpenCode provider model not found for ${turn} (${reason}).`;
      case 'missing_session':
        return `OpenCode app-server session failed for ${turn} (${reason}).`;
      case 'provider_error':
      default:
        return `OpenCode provider app-server request failed for ${turn} (${reason}).`;
    }
  }

  private async waitForAppServerTurnEvents(
    state: OpenCodeEventState,
    timeoutMs: number,
    requireIdle = false,
  ): Promise<void> {
    if (state.errorResult.trim()) return;
    if (requireIdle ? state.idle : state.idle || state.hasVisibleOutput) return;
    if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);

    let timeout: NodeJS.Timeout | null = null;
    const allowActivityExtension = timeoutMs >= 30_000;
    let hardDeadlineAt =
      Date.now() +
      (allowActivityExtension
        ? Math.max(timeoutMs, Math.min(timeoutMs * 2, 110_000))
        : timeoutMs);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      const arm = () => {
        if (timeout) clearTimeout(timeout);
        const remaining = allowActivityExtension
          ? Math.min(timeoutMs, Math.max(1, hardDeadlineAt - Date.now()))
          : timeoutMs;
        timeout = setTimeout(() => {
          this.activePromptAbort?.abort();
          this.activeSseAbort?.abort();
          const events = this.describeAppServerEvents(state);
          const reason =
            requireIdle && state.hasVisibleOutput
              ? 'no session.idle or session.error received after assistant output'
              : 'no assistant output, session.idle, or session.error received';
          reject(
            new OpenCodeAppServerTurnTimeoutError(
              `OpenCode app-server turn timed out after ${timeoutMs}ms for ${this.describeAppServerTurn(state)}: ${reason}; events=${events}`,
            ),
          );
        }, remaining);
        timeout.unref?.();
      };
      let pausedAt: number | undefined;
      state.onQuestionChange = () => {
        if (state.questions?.size) {
          if (timeout) clearTimeout(timeout);
          pausedAt ??= Date.now();
        } else {
          if (pausedAt !== undefined) hardDeadlineAt += Date.now() - pausedAt;
          pausedAt = undefined;
          arm();
        }
      };
      state.onQuestionChange();
      if (allowActivityExtension) {
        state.onTurnProgress = () => {
          if (!state.questions?.size && Date.now() < hardDeadlineAt) arm();
        };
      }
    });

    try {
      await Promise.race([
        requireIdle ? state.idleResult : state.turnResult,
        timeoutPromise,
      ]);
    } finally {
      state.onQuestionChange = undefined;
      state.onTurnProgress = undefined;
      if (timeout) clearTimeout(timeout);
    }
  }

  private async openAppServerEventStream(
    appServer: HttpAppServerProcess,
    state: OpenCodeEventState,
    connectTimeoutMs = OPENCODE_APP_SERVER_REQUEST_TIMEOUT_MS,
  ): Promise<{ stop: () => void; done: Promise<void> }> {
    const controller = new AbortController();
    this.activeSseAbort = controller;
    const timeout = setTimeout(() => controller.abort(), connectTimeoutMs);
    timeout.unref?.();
    let res: Response;
    try {
      res = await fetch(appServer.url('/event', this.appServerQuery()), {
        headers: {
          Accept: 'text/event-stream',
          Connection: 'close',
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      const message = errorMessage(err);
      if (isAbortError(err)) {
        throw new OpenCodeAppServerTurnTimeoutError(
          `OpenCode app-server event stream did not connect after ${connectTimeoutMs}ms for ${this.describeAppServerTurn(state)}: ${sanitizeLogValue(message)}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.logger.error(
        `OpenCode event stream failed with ${res.status}: ${body}`,
      );
      throw new Error(
        `OpenCode event stream failed with ${res.status}: ${body}`,
      );
    }

    const done = this.consumeAppServerEvents(
      res,
      state,
      controller.signal,
    ).catch((err) => {
      if (!controller.signal.aborted) {
        this.logger.warn(`OpenCode event stream ended unexpectedly: ${err}`);
      }
    });

    return {
      stop: () => controller.abort(),
      done,
    };
  }

  private async consumeAppServerEvents(
    response: Response,
    state: OpenCodeEventState,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          this.handleOpenCodeEvent(state, trimmed.slice('data:'.length).trim());
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private handleOpenCodeEvent(state: OpenCodeEventState, data: string): void {
    if (!data) return;
    let event: OpenCodeEvent;
    try {
      event = JSON.parse(data) as OpenCodeEvent;
    } catch {
      return;
    }
    const props = event.properties ?? {};
    if (event.type) {
      state.eventCount += 1;
      if (event.type !== 'message.part.delta') {
        state.recentEventTypes.push(event.type);
        if (state.recentEventTypes.length > OPENCODE_APP_SERVER_RECENT_EVENT_LIMIT)
          state.recentEventTypes.shift();
      }
    }
    if (
      event.type &&
      state.eventTypes.length < OPENCODE_APP_SERVER_EVENT_LOG_LIMIT
    ) {
      state.eventTypes.push(event.type);
      this.logAppServerPhase(state, 'event', `type=${event.type}`);
    }

    switch (event.type) {
      case 'question.asked': {
        const server = this.activeAppServer;
        const id = props.id;
        if (!server || !id || !state.sessionId || props.sessionID !== state.sessionId || !state.messagePostStarted) break;
        const pending = state.questions ??= new Map();
        if (pending.has(id)) break;
        const controller = new AbortController();
        pending.set(id, controller);
        state.onQuestionChange?.();
        const questions = formQuestions(props.questions);
        const answer = async () => {
          const answers = questions && await state.callbacks?.askQuestions?.(questions, controller.signal);
          if (controller.signal.aborted || state.idle || server !== this.activeAppServer) return;
          await server.json('/question/' + encodeURIComponent(id) + (answers ? '/reply' : '/reject'), {
            method: 'POST', query: this.appServerQuery(), body: answers ? { answers } : {},
          });
        };
        void answer().catch(() => {
          if (!controller.signal.aborted) {
            const error = new Error('OpenCode could not accept the answer');
            state.rejectTurn(error);
            state.rejectIdle(error);
          }
        }).finally(() => {
          pending.delete(id);
          state.onQuestionChange?.();
        });
        break;
      }
      case 'question.replied':
      case 'question.rejected':
        if (props.sessionID === state.sessionId) state.questions?.get(props.requestID ?? props.id ?? '')?.abort();
        break;
      case 'todo.updated':
        if (props.sessionID === state.sessionId) state.callbacks?.onPlan?.(props.todos);
        break;
      case 'message.updated':
        state.onTurnProgress?.();
        this.handleOpenCodeMessageInfo(
          state,
          props.info as OpenCodeMessage | undefined,
        );
        break;
      case 'message.part.updated':
        state.onTurnProgress?.();
        if (props.part) this.handleOpenCodePart(state, props.part);
        break;
      case 'message.part.delta':
        state.onTurnProgress?.();
        this.handleOpenCodePartDelta(state, props);
        break;
      case 'session.error':
        if (
          props.sessionID === state.sessionId &&
          state.messagePostStarted &&
          props.error
        ) {
          const msg = this.failAppServerProviderError(state, props.error);
          state.onChunk(`⚠️ ${msg}`);
        }
        break;
      case 'session.status':
        if (props.status?.type === 'idle') {
          this.handleOpenCodeSessionIdle(state, props.sessionID);
        }
        break;
      case 'session.idle':
        this.handleOpenCodeSessionIdle(state, props.sessionID);
        break;
      default:
        break;
    }
  }

  private handleOpenCodeSessionIdle(
    state: OpenCodeEventState,
    sessionID: string | undefined,
  ): void {
    if (sessionID !== state.sessionId) return;
    if (state.currentTurnObserved) {
      state.idle = true;
      this.endReasoning(state);
      state.resolveIdle();
      state.resolveTurn('idle');
    } else if (state.messagePostStarted && state.postStartMessageIds.size > 0) {
      state.idleObservedAfterPost = true;
    }
  }

  private handleOpenCodeMessageInfo(
    state: OpenCodeEventState,
    info?: OpenCodeMessage,
  ): void {
    if (!info || info.sessionID !== state.sessionId) return;
    if (info.id && info.role) state.messageRoleById.set(info.id, info.role);
    if (
      info.id &&
      state.messagePostStarted &&
      !state.preCurrentTurnMessageIds.has(info.id)
    ) {
      state.postStartMessageIds.add(info.id);
    }
    if (info.role === 'assistant' && info.id && info.parentID) {
      let children = state.assistantIdsByParentUserId.get(info.parentID);
      if (!children) {
        children = new Set();
        state.assistantIdsByParentUserId.set(info.parentID, children);
      }
      children.add(info.id);
      if (
        state.currentUserMessageId &&
        info.parentID === state.currentUserMessageId
      ) {
        this.markCurrentAssistantMessage(state, info.id);
      }
    }
    if (info.role === 'user' && info.id && !state.currentUserMessageId) {
      const seenPart = state.textPartsByMessageId.get(info.id);
      if (seenPart && this.userPartMatchesCurrentPrompt(state, seenPart)) {
        this.markCurrentUserMessage(state, info.id);
      }
    }
    if (info.id && !state.currentUserMessageId)
      state.preCurrentTurnMessageIds.add(info.id);
    if (info.role === 'assistant' && (info.tokens || info.cost !== undefined)) {
      state.usageByMessage.set(info.id, opencodeTokens(info.tokens, info.cost));
    }
    if (info.role === 'assistant' && info.structured !== undefined && this.assistantMessageBelongsToCurrentTurn(state, info.id)) {
      state.structuredOutput = info.structured;
      this.markAppServerVisibleOutput(state);
    }
    if (info.error) {
      if (
        info.role === 'assistant' &&
        !this.assistantMessageBelongsToCurrentTurn(state, info.id)
      )
        return;
      const msg = this.failAppServerProviderError(state, info.error);
      state.onChunk(`⚠️ ${msg}`);
    }
    if (
      info.role === 'assistant' &&
      info.tokens &&
      state.callbacks?.onUsage &&
      this.assistantMessageBelongsToCurrentTurn(state, info.id)
    ) {
      state.callbacks.onUsage(this.tokensFrom(info.tokens));
    }
  }

  private handleOpenCodePart(
    state: OpenCodeEventState,
    part: OpenCodePart,
  ): void {
    if (part.sessionID !== state.sessionId) return;
    state.partTypeById.set(part.id, part.type);
    if (
      part.messageID &&
      state.messagePostStarted &&
      !state.preCurrentTurnMessageIds.has(part.messageID)
    ) {
      state.postStartMessageIds.add(part.messageID);
    }
    if (!state.currentUserMessageId && part.messageID)
      state.preCurrentTurnMessageIds.add(part.messageID);
    switch (part.type) {
      case 'text': {
        if (part.messageID) state.textPartsByMessageId.set(part.messageID, part);
        const parentRole = state.messageRoleById.get(part.messageID);
        if (parentRole === 'user') {
          if (this.userPartMatchesCurrentPrompt(state, part)) {
            this.markCurrentUserMessage(state, part.messageID);
          }
          break;
        }
        // Identify echoed user text before role metadata arrives, even without a [MODE] prefix.
        if (
          parentRole !== 'assistant' &&
          ((part.text ?? '').startsWith('[MODE]') ||
            (!state.currentUserMessageId &&
              this.userPartMatchesCurrentPrompt(state, part)))
        ) {
          if (this.userPartMatchesCurrentPrompt(state, part)) {
            this.markCurrentUserMessage(state, part.messageID);
          }
          break;
        }
        if (!this.assistantMessageBelongsToCurrentTurn(state, part.messageID))
          break;
        this.emitPartTextDelta(state, part, 'assistant');
        break;
      }
      case 'reasoning':
        if (!this.assistantMessageBelongsToCurrentTurn(state, part.messageID))
          break;
        this.emitPartTextDelta(state, part, 'reasoning');
        break;
      case 'tool':
        if (!this.assistantMessageBelongsToCurrentTurn(state, part.messageID))
          break;
        if (state.postStepFinishIdleTimer) {
          clearTimeout(state.postStepFinishIdleTimer);
          state.postStepFinishIdleTimer = null;
        }
        this.emitToolPart(state, part);
        break;
      case 'step-start':
        if (state.postStepFinishIdleTimer) {
          clearTimeout(state.postStepFinishIdleTimer);
          state.postStepFinishIdleTimer = null;
        }
        this.startReasoning(state);
        break;
      case 'step-finish':
        if (part.tokens || part.cost !== undefined) {
          state.usageByStep.set(part.id, { messageId: part.messageID, usage: opencodeTokens(part.tokens, part.cost) });
        }
        if (part.tokens && state.callbacks?.onUsage) {
          state.callbacks.onUsage(this.tokensFrom(part.tokens));
        }
        this.endReasoning(state);
        if (
          !state.idle &&
          part.reason &&
          part.reason !== 'tool-calls' &&
          part.reason !== 'tool_calls' &&
          this.assistantMessageBelongsToCurrentTurn(state, part.messageID) &&
          (state.hasVisibleOutput || state.structuredOutput !== undefined)
        ) {
          if (state.postStepFinishIdleTimer) {
            clearTimeout(state.postStepFinishIdleTimer);
          }
          state.postStepFinishIdleTimer = setTimeout(() => {
            state.postStepFinishIdleTimer = null;
            if (state.idle || state.errorResult.trim() || this.streamInterrupted) return;
            state.idle = true;
            state.retireAppServerAfterTurn = true;
            this.endReasoning(state);
            state.resolveIdle();
            state.resolveTurn('idle');
          }, 1_500);
          state.postStepFinishIdleTimer.unref?.();
        }
        break;
      default:
        break;
    }
  }

  private handleOpenCodePartDelta(
    state: OpenCodeEventState,
    props: NonNullable<OpenCodeEvent['properties']>,
  ): void {
    if (
      props.sessionID !== state.sessionId ||
      props.field !== 'text' ||
      !props.partID ||
      !props.delta
    )
      return;
    const partType = state.partTypeById.get(props.partID);

    const parentRole = props.messageID
      ? state.messageRoleById.get(props.messageID)
      : undefined;
    if (parentRole === 'user') return;
    if (!this.assistantMessageBelongsToCurrentTurn(state, props.messageID))
      return;

    const rawAccumulated =
      (state.rawTextByPartId.get(props.partID) ?? '') + props.delta;
    state.rawTextByPartId.set(props.partID, rawAccumulated);

    // [MODE] identifies an echoed user part when no role event arrived.
    if (rawAccumulated.startsWith('[MODE]')) {
      if (!rawAccumulated.includes('[/MODE]')) return;
      return;
    }

    // Remove echoed mode context before emitting a delta.
    let clean = rawAccumulated;
    const modeEnd = rawAccumulated.lastIndexOf('[/MODE]');
    if (modeEnd >= 0) {
      clean = rawAccumulated.slice(modeEnd + '[/MODE]'.length).trimStart();
    } else if (rawAccumulated.includes('[MODE]')) {
      return;
    }

    const previousClean = state.textByPartId.get(props.partID) ?? '';
    if (previousClean.startsWith(clean)) return;
    const delta = clean.startsWith(previousClean)
      ? clean.slice(previousClean.length)
      : clean;
    state.textByPartId.set(props.partID, clean);

    if (!delta) return;
    if (partType === 'reasoning') {
      this.startReasoning(state);
      state.callbacks?.onReasoningChunk?.(delta);
    } else {
      this.markAppServerVisibleOutput(state);
      state.onChunk(delta);
    }
  }

  private emitPartTextDelta(
    state: OpenCodeEventState,
    part: OpenCodePart,
    target: 'assistant' | 'reasoning',
  ): void {
    const rawText = part.text ?? '';
    const text = rawText.replace(/\[MODE\][\s\S]*?\[\/MODE\]/g, '').trimStart();
    const previous = state.textByPartId.get(part.id) ?? '';
    const delta = text.startsWith(previous)
      ? text.slice(previous.length)
      : text;
    state.textByPartId.set(part.id, text);
    if (!delta) return;
    if (target === 'reasoning') {
      this.startReasoning(state);
      state.callbacks?.onReasoningChunk?.(delta);
    } else {
      this.markAppServerVisibleOutput(state);
      state.onChunk(delta);
    }
  }

  private emitToolPart(state: OpenCodeEventState, part: OpenCodePart): void {
    const serialized = JSON.stringify(part.state ?? part);
    if (state.emittedToolStateByPartId.get(part.id) === serialized) return;
    state.emittedToolStateByPartId.set(part.id, serialized);
    this.markAppServerVisibleOutput(state);
    const input = asRecord(part.state?.input);
    const query = input.query ?? input.pattern;
    const status = part.state?.status;
    const role = part.tool === 'task' && typeof input.subagent_type === 'string' ? input.subagent_type : undefined;
    if (part.tool === 'todowrite' && status !== 'error') state.callbacks?.onPlan?.(input.todos);
    state.callbacks?.onToolProgress?.({
      id: part.callID || part.id, name: part.tool ?? part.state?.title,
      role, model: role ? opencodeRoles(subagentModels())[role]?.model : undefined,
      query: typeof query === 'string' ? query : undefined,
      status: status === 'error' || status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : 'running',
      command: typeof input.command === 'string' ? input.command : undefined,
      path: typeof input.filePath === 'string' ? input.filePath : undefined,
      output: typeof part.state?.output === 'string' ? part.state.output : undefined,
    });
    const toolEvent: ToolEvent = {
      kind: 'tool_call',
      name: part.tool ?? part.state?.title ?? 'tool',
      summary: part.state?.title ?? part.state?.status,
      details: JSON.stringify(part),
    };
    state.callbacks?.onTool?.(toolEvent);
  }

  private startReasoning(state: OpenCodeEventState): void {
    if (state.reasoningOpen) return;
    state.reasoningOpen = true;
    state.callbacks?.onReasoningStart?.();
  }

  private endReasoning(state: OpenCodeEventState): void {
    if (!state.reasoningOpen) return;
    state.reasoningOpen = false;
    state.callbacks?.onReasoningEnd?.();
  }

  private tokensFrom(
    tokens: NonNullable<OpenCodeMessage['tokens']>,
  ): TokenUsage {
    return {
      inputTokens: tokens.input ?? 0,
      outputTokens: tokens.output ?? 0,
    };
  }

  shutdown(): Promise<void> {
    return this.appServer.stop();
  }

  hasNativeSessionSupport(): boolean {
    return true;
  }
}
