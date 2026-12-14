import type { ProviderUsageSnapshot } from '@shared/types';
import { sessionUsage, usageSnapshot } from '../provider-usage/provider-usage.snapshot';
import { fetchGeminiQuota, googleQuotaUsage } from './google-provider-usage';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  detectProviderAuthFailure,
  detectProviderFailure,
} from '@shared/provider-auth-errors';
import type {
  AuthConnection,
  ConversationDataDirProvider,
  LogoutConnection,
  SteerAgentResult,
} from './strategy.types';
import { INTERRUPTED_MESSAGE } from './strategy.types';
import { AbstractCLIStrategy } from './abstract-cli.strategy';
import { runAuthProcess } from './auth-process-helper';
import { buildProviderArgs, type ProviderArgsConfig } from './provider-args';
import { ProviderConversationPaths } from './provider-conversation-paths';

const GEMINI_API_KEY_ENV = 'GEMINI_API_KEY';
const AUTH_REQUIRED_MESSAGE =
  'Authentication required. Please sign in with Google.';
const GEMINI_AUTH_TYPE_API_KEY = 'gemini-api-key';
const GEMINI_AUTH_TYPE_OAUTH = 'oauth-personal';
const GEMINI_WORKSPACE_SUBDIR = 'gemini_workspace';
const SESSION_MARKER_FILE = '.gemini_session';
const GEMINI_RESUME_LATEST = 'latest';
interface GeminiSessionFile {
  sessionId: string;
  filePath: string;
  lastUpdatedMs: number;
  mtimeMs: number;
  content: string;
}

interface GeminiCapturedSession {
  sessionId: string;
  output: string | null;
}

/** Converts Rails' concrete SESSION_DIR to Gemini CLI's parent-home setting. */
function getGeminiHomeEnv(): { GEMINI_CLI_HOME?: string } {
  if (process.env.GEMINI_CLI_HOME?.trim()) return {};

  const sessionDir = process.env.SESSION_DIR;
  if (!sessionDir) return {};
  return { GEMINI_CLI_HOME: dirname(sessionDir) };
}

function getGeminiProcessEnv(
  extraEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    ...getGeminiHomeEnv(),
    NO_BROWSER: 'true',
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
    ...process.env,
    ...extraEnv,
  };
}

/** Omits NO_BROWSER so Gemini CLI 0.40+ prints its consent and OAuth URL flow. */
function getGeminiAuthProcessEnv(): NodeJS.ProcessEnv {
  const env = getGeminiProcessEnv();
  const { NO_BROWSER: _, ...rest } = env;
  return rest;
}

function getGeminiConfigDir(): string {
  if (process.env.SESSION_DIR?.trim()) return process.env.SESSION_DIR;
  if (process.env.GEMINI_CLI_HOME?.trim())
    return join(process.env.GEMINI_CLI_HOME, '.gemini');
  return join(process.env.HOME ?? '/home/node', '.gemini');
}

function getModelArgsList(model: string): string[] {
  if (!model || model === 'undefined') return [];
  return ['-m', model];
}

const GEMINI_PROVIDER_ARGS_CONFIG: ProviderArgsConfig = {
  defaultArgs: {},
  blockedArgs: {
    '--yolo': true, // non-interactive mode, always enforced
    '-p': false, // handled dynamically
    '--prompt': false,
    '--prompt-interactive': false,
    '--output-format': false,
    '-o': false,
    '--resume': false,
    '-r': false,
    '--session-id': false,
    '--session-file': false,
    '--acp': false,
    '--experimental-acp': false,
  },
};

/** Builds Gemini CLI arguments, binding dash-prefixed prompts with `-p=<value>`. */
export function buildGeminiArgs(
  effectivePrompt: string,
  model: string,
  sessionId: string | null,
): string[] {
  return [
    ...getModelArgsList(model),
    ...(sessionId ? ['--resume', sessionId] : []),
    `-p=${effectivePrompt}`,
    '--output-format',
    'stream-json',
    ...buildProviderArgs(GEMINI_PROVIDER_ARGS_CONFIG),
  ];
}

/** Returns assistant text from one Gemini stream-json line. */
export function parseGeminiStreamJsonLine(line: string): string | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed.type === 'message' &&
      parsed.role === 'assistant' &&
      typeof parsed.content === 'string'
    ) {
      return parsed.content;
    }
  } catch {
    // Gemini also writes plain-text warnings to this stream.
  }
  return null;
}

export class GeminiStrategy extends AbstractCLIStrategy {
  private _apiToken: string | null = null;
  private readonly paths: ProviderConversationPaths;

  constructor(
    useApiTokenMode = false,
    conversationDataDir?: ConversationDataDirProvider,
  ) {
    super(GeminiStrategy.name, useApiTokenMode, conversationDataDir);
    this.paths = new ProviderConversationPaths({
      conversationDataDir,
      workspaceSubdir: GEMINI_WORKSPACE_SUBDIR,
      fallbackWorkspaceDir: join(process.cwd(), 'playground'),
      sessionMarkerFile: SESSION_MARKER_FILE,
    });
  }

  private getGeminiWorkspaceDir(): string {
    return this.paths.getWorkspaceDir();
  }

  getWorkingDir(): string {
    return this.getGeminiWorkspaceDir();
  }

  prepareWorkingDir(): void {
    this.paths.prepareWorkspace();
  }

  private readStoredSession(): string | null {
    const stored = this.paths.readSessionMarker();
    if (stored) return stored;
    try {
      // Older builds wrote an empty marker in the workspace and resumed the
      // latest Gemini session implicitly. Keep that only for default/legacy
      // compatibility; UUID conversations must have an explicit Gemini UUID.
      if (
        this.shouldReadLegacyWorkspaceMarker() &&
        existsSync(this.paths.getLegacyWorkspaceMarkerPath())
      ) {
        return GEMINI_RESUME_LATEST;
      }
    } catch {
      // An unreadable marker means there is no resumable session.
    }
    return null;
  }

  private shouldReadLegacyWorkspaceMarker(): boolean {
    const provider = this.conversationDataDir;
    if (!provider) return true;
    if (provider.getConversationId?.() === 'default') return true;
    const defaultDir = provider.getDefaultConversationDataDir?.();
    return Boolean(
      defaultDir && defaultDir === provider.getConversationDataDir(),
    );
  }

  private writeStoredSession(sessionId: string): void {
    this.paths.writeSessionMarker(sessionId);
  }

  private clearStoredSession(): void {
    this.paths.clearSessionMarker();
  }

  private getGeminiTmpDir(): string {
    return join(getGeminiConfigDir(), 'tmp');
  }

  private normalizeProjectPath(path: string): string {
    let normalized = resolve(path);
    try {
      normalized = realpathSync.native(normalized);
    } catch {
      // The path may not exist yet.
    }
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }

  private readProjectSessions(workspaceDir: string): GeminiSessionFile[] {
    const tmpDir = this.getGeminiTmpDir();
    if (!existsSync(tmpDir)) return [];
    const expectedRoot = this.normalizeProjectPath(workspaceDir);
    const sessions: GeminiSessionFile[] = [];
    let projectEntries: import('node:fs').Dirent[];
    try {
      projectEntries = readdirSync(tmpDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const entry of projectEntries) {
      if (!entry.isDirectory()) continue;
      const projectDir = join(tmpDir, entry.name);
      const projectRootPath = join(projectDir, '.project_root');
      let owner = '';
      try {
        if (!existsSync(projectRootPath)) continue;
        owner = readFileSync(projectRootPath, 'utf8').trim();
      } catch {
        continue;
      }
      if (this.normalizeProjectPath(owner) !== expectedRoot) continue;

      const chatsDir = join(projectDir, 'chats');
      let chatFiles: import('node:fs').Dirent[];
      try {
        chatFiles = readdirSync(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of chatFiles) {
        if (!file.isFile() || !file.name.startsWith('session-')) continue;
        if (!file.name.endsWith('.json') && !file.name.endsWith('.jsonl'))
          continue;
        const filePath = join(chatsDir, file.name);
        const parsed = this.readGeminiSessionFile(filePath);
        if (parsed) sessions.push(parsed);
      }
    }
    return sessions;
  }

  private readGeminiSessionFile(filePath: string): GeminiSessionFile | null {
    try {
      const content = readFileSync(filePath, 'utf8');
      const parsed = this.parseGeminiSessionHeader(content);
      const sessionId =
        typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
      if (!sessionId) return null;
      const lastUpdated =
        typeof parsed.lastUpdated === 'string'
          ? Date.parse(parsed.lastUpdated)
          : Number.NaN;
      const mtimeMs = statSync(filePath).mtimeMs;
      return {
        sessionId,
        filePath,
        lastUpdatedMs: Number.isFinite(lastUpdated) ? lastUpdated : mtimeMs,
        mtimeMs,
        content,
      };
    } catch {
      return null;
    }
  }

  private parseGeminiSessionHeader(content: string): Record<string, unknown> {
    const trimmed = content.trimStart();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Try the JSONL header below.
    }
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) return {};
    return JSON.parse(firstLine) as Record<string, unknown>;
  }

  private parseGeminiSessionRecords(
    content: string,
  ): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    const pushRecord = (value: unknown) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        records.push(value as Record<string, unknown>);
      }
    };
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (Array.isArray(parsed.messages)) {
        for (const message of parsed.messages) pushRecord(message);
      } else {
        pushRecord(parsed);
      }
    } catch {
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          pushRecord(JSON.parse(trimmed));
        } catch {
          // Session history may include plain-text diagnostics.
        }
      }
    }

    return records;
  }

  private geminiSessionRecordText(
    record: Record<string, unknown>,
  ): string | null {
    const content = record.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const chunks = content.map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const item = part as Record<string, unknown>;
        return typeof item.text === 'string' ? item.text : '';
      });
      const text = chunks.join('');
      return text ? text : null;
    }
    if (typeof record.text === 'string') return record.text;
    return null;
  }

  private isGeminiUserSessionRecord(record: Record<string, unknown>): boolean {
    return (
      record.type === 'user' ||
      (record.type === 'message' && record.role === 'user')
    );
  }

  private isGeminiAssistantSessionRecord(
    record: Record<string, unknown>,
  ): boolean {
    return (
      record.type === 'gemini' ||
      (record.type === 'message' && record.role === 'assistant')
    );
  }

  private extractGeminiSessionOutput(
    content: string,
    promptNeedle: string,
  ): string | null {
    const records = this.parseGeminiSessionRecords(content);
    const trimmedNeedle = promptNeedle.trim().slice(0, 512);

    if (trimmedNeedle) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const record = records[i];
        if (!this.isGeminiUserSessionRecord(record)) continue;
        const text = this.geminiSessionRecordText(record);
        if (!text?.includes(trimmedNeedle)) continue;

        const chunks: string[] = [];
        for (let j = i + 1; j < records.length; j += 1) {
          const responseRecord = records[j];
          if (this.isGeminiUserSessionRecord(responseRecord)) break;
          if (!this.isGeminiAssistantSessionRecord(responseRecord)) continue;
          const responseText = this.geminiSessionRecordText(responseRecord);
          if (responseText) chunks.push(responseText);
        }
        const output = chunks.join('').trim();
        return output ? output : null;
      }
    }

    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (!this.isGeminiAssistantSessionRecord(record)) continue;
      const output = this.geminiSessionRecordText(record)?.trim();
      if (output) return output;
    }

    return null;
  }

  private captureSessionAfterRun(
    workspaceDir: string,
    knownSessionIds: Set<string>,
    startedAtMs: number,
    promptNeedle: string,
  ): GeminiCapturedSession | null {
    const cutoffMs = startedAtMs - 5_000;
    const sessions = this.readProjectSessions(workspaceDir)
      .filter(
        (session) =>
          !knownSessionIds.has(session.sessionId) ||
          session.lastUpdatedMs >= cutoffMs ||
          session.mtimeMs >= cutoffMs,
      )
      .sort(
        (a, b) =>
          Math.max(b.lastUpdatedMs, b.mtimeMs) -
          Math.max(a.lastUpdatedMs, a.mtimeMs),
      );
    if (sessions.length === 0) return null;

    const trimmedNeedle = promptNeedle.trim().slice(0, 512);
    if (trimmedNeedle) {
      const matching = sessions.find((session) =>
        session.content.includes(trimmedNeedle),
      );
      if (matching) {
        return {
          sessionId: matching.sessionId,
          output: this.extractGeminiSessionOutput(
            matching.content,
            promptNeedle,
          ),
        };
      }
    }
    const newest = sessions[0];
    return {
      sessionId: newest.sessionId,
      output: this.extractGeminiSessionOutput(newest.content, promptNeedle),
    };
  }

  ensureSettings(authType = GEMINI_AUTH_TYPE_OAUTH): void {
    const geminiConfigDir = getGeminiConfigDir();
    if (!existsSync(geminiConfigDir)) {
      mkdirSync(geminiConfigDir, { recursive: true });
    }
    const settingsPath = join(geminiConfigDir, 'settings.json');
    let existing: Record<string, unknown> = {};
    try {
      if (existsSync(settingsPath)) {
        existing = JSON.parse(readFileSync(settingsPath, 'utf8'));
      }
    } catch {
      // Unreadable settings fall back to defaults.
    }

    const config = {
      ...existing,
      security: {
        ...((existing.security as Record<string, unknown>) ?? {}),
        auth: {
          ...((((existing.security as Record<string, unknown>) ?? {})
            .auth as Record<string, unknown>) ?? {}),
          selectedType: authType,
        },
      },
    };
    writeFileSync(settingsPath, JSON.stringify(config, null, 2));
  }

  private ensureRuntimeSettings(): void {
    this.ensureSettings(
      this.useApiTokenMode ? GEMINI_AUTH_TYPE_API_KEY : GEMINI_AUTH_TYPE_OAUTH,
    );
  }

  executeAuth(connection: AuthConnection): void {
    this.currentConnection = connection;

    if (this.useApiTokenMode) {
      this.ensureRuntimeSettings();
      const token = this.getApiToken();
      if (token && token.trim()) {
        this.currentConnection.sendAuthSuccess();
      } else {
        this.currentConnection.sendAuthManualToken();
      }
      return;
    }

    this.ensureRuntimeSettings();
    let authUrlExtracted = false;
    let isCode42Expected = false;
    let consentAnswered = false;

    const { process: proc, cancel } = runAuthProcess('gemini', ['-p', ''], {
      env: getGeminiAuthProcessEnv(),
      onData: (output) => {
        if (
          output.includes('No input provided via stdin') ||
          output.includes('Loaded cached credentials')
        ) {
          isCode42Expected = true;
        }

        // Gemini CLI 0.40+ requires consent before printing the OAuth URL.
        if (
          !consentAnswered &&
          (output.includes('Do you want to continue') ||
            output.includes('[Y/n]'))
        ) {
          consentAnswered = true;
          this.logger.log('Gemini consent prompt detected: auto-answering Y');
          try {
            proc.stdin?.write('Y\n');
          } catch {
            // The process may close stdin before prompt detection.
          }
        }

        const visitMatch = output.match(
          /Please visit the following URL[^\n]*\n+\s*(https:\/\/\S+)/,
        );
        const bareMatch = output.match(
          /https:\/\/accounts\.google\.com[^\s"'<>]+/,
        );
        const urlMatch = visitMatch?.[1] ?? bareMatch?.[0];
        if (urlMatch && !authUrlExtracted) {
          authUrlExtracted = true;
          this.currentConnection?.sendAuthUrlGenerated(urlMatch);
        }
      },
      onClose: (code) => {
        this.logger.log(`Gemini Auth Process exited with code ${code}`);
        if (this.currentConnection) {
          if (code === 0 || (code === 42 && isCode42Expected)) {
            this.currentConnection.sendAuthSuccess();
          } else {
            this.currentConnection.sendAuthStatus('unauthenticated');
          }
        }
        this.activeAuthProcess = null;
        this.authCancel = null;
        this.currentConnection = null;
      },
      onError: (err) => {
        this.logger.error('Gemini Auth Process error', err);
        if (this.currentConnection) {
          const isNotFound = (err as NodeJS.ErrnoException).code === 'ENOENT';
          if (isNotFound) {
            this.currentConnection.sendError(
              'Gemini CLI not found. Install it with: npm install -g @google/gemini-cli\n' +
                'Alternatively, set AGENT_AUTH_MODE=api-token and provide your GEMINI_API_KEY.',
            );
            this.currentConnection.sendAuthManualToken();
          } else {
            this.currentConnection.sendAuthStatus('unauthenticated');
          }
          this.currentConnection = null;
        }
        this.activeAuthProcess = null;
        this.authCancel = null;
      },
    });

    this.activeAuthProcess = proc;
    this.authCancel = cancel;
  }

  submitAuthCode(code: string): void {
    const trimmed = (code ?? '').trim();
    if (this.useApiTokenMode) {
      if (trimmed) {
        this._apiToken = trimmed;
        this.ensureRuntimeSettings();
        writeFileSync(
          join(getGeminiConfigDir(), 'auth.json'),
          JSON.stringify({ api_key: trimmed }),
          { mode: 0o600 },
        );
        this.currentConnection?.sendAuthSuccess();
      } else {
        this.currentConnection?.sendAuthStatus('unauthenticated');
      }
      return;
    }
    if (this.activeAuthProcess?.stdin) {
      this.activeAuthProcess.stdin.write(trimmed + '\n');
    }
  }

  clearCredentials(): void {
    this._apiToken = null;
    const credentialFiles = [
      'auth.json',
      'oauth_creds.json',
      'credentials.json',
      '.credentials.json',
    ];
    const geminiConfigDir = getGeminiConfigDir();
    for (const file of credentialFiles) {
      const filePath = join(geminiConfigDir, file);
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    }
    const configSubDirs = ['Configure', 'auth'];
    for (const dir of configSubDirs) {
      const dirPath = join(geminiConfigDir, dir);
      if (existsSync(dirPath)) {
        rmSync(dirPath, { recursive: true, force: true });
      }
    }
  }

  executeLogout(connection: LogoutConnection): void {
    // Gemini exposes /auth in its interactive UI, not an `auth logout` command.
    this.cancelAuth();
    this.clearCredentials();
    connection.sendLogoutSuccess();
  }

  private getApiToken(): string | null {
    const envToken = process.env[GEMINI_API_KEY_ENV]?.trim();
    if (envToken) return envToken;
    if (this._apiToken) return this._apiToken;
    try {
      const auth = JSON.parse(
        readFileSync(join(getGeminiConfigDir(), 'auth.json'), 'utf8'),
      ) as { api_key?: string };
      return auth.api_key?.trim() || null;
    } catch {
      return null;
    }
  }

  providerUsageCredentialFiles(): string[] {
    if (process.env[GEMINI_API_KEY_ENV]?.trim()) return [];
    return ['auth.json', 'oauth_creds.json', 'credentials.json', '.credentials.json']
      .map((file) => join(getGeminiConfigDir(), file));
  }

  async refreshProviderUsage(): Promise<ProviderUsageSnapshot> {
    if (process.env[GEMINI_API_KEY_ENV]?.trim() || (this.useApiTokenMode && this.getApiToken())) {
      return usageSnapshot('gemini', 'api_key', { status: 'healthy' });
    }
    try {
      const credentials = JSON.parse(readFileSync(join(getGeminiConfigDir(), 'oauth_creds.json'), 'utf8'));
      const project = process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID ||
        (typeof credentials.project_id === 'string' ? credentials.project_id : undefined);
      return await fetchGeminiQuota(credentials, project);
    } catch {
      return googleQuotaUsage(null, 'gemini');
    }
  }

  checkAuthStatus(): Promise<boolean> {
    if (this.useApiTokenMode) {
      this.ensureRuntimeSettings();
      const token = this.getApiToken();
      return Promise.resolve(Boolean(token));
    }

    return new Promise((resolve) => {
      this.ensureRuntimeSettings();
      const geminiProcess = spawn('gemini', ['-p', ''], {
        env: getGeminiProcessEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let outputStr = '';
      let resolved = false;
      let isCode42Expected = false;
      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        geminiProcess.kill();
        resolve(false);
      }, 15_000);

      const handleData = (data: Buffer | string) => {
        if (resolved) return;
        const text = data.toString();
        outputStr += text;
        if (
          text.includes('No input provided via stdin') ||
          text.includes('Loaded cached credentials')
        ) {
          isCode42Expected = true;
        }
        if (
          /https:\/\/accounts\.google\.com[^\s"'>]+/.test(outputStr) ||
          text.includes('Waiting for authentication')
        ) {
          resolved = true;
          clearTimeout(timer);
          geminiProcess.kill();
          resolve(false);
        }
      };

      geminiProcess.stdout?.on('data', handleData);
      geminiProcess.stderr?.on('data', handleData);

      geminiProcess.on('close', (code) => {
        clearTimeout(timer);
        if (!resolved) {
          resolved = true;
          resolve(code === 0 || (code === 42 && isCode42Expected));
        }
      });

      geminiProcess.on('error', () => {
        clearTimeout(timer);
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      });
    });
  }

  getModelArgs(model: string): string[] {
    if (!model || model === 'undefined') return [];
    return ['-m', model];
  }

  listModels(): Promise<string[]> {
    return Promise.resolve(['pro', 'flash', 'flash-lite']);
  }

  private static readonly GOOGLE_OAUTH_URL_REGEX =
    /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/;

  executePromptStreaming(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: import('./strategy.types').StreamingCallbacks,
    systemPrompt?: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      this.streamInterrupted = false;
      this.ensureRuntimeSettings();
      const workspaceDir = this.getGeminiWorkspaceDir();
      this.prepareWorkingDir();
      const storedSessionId = this.readStoredSession();

      const pendingMessages = this.consumePendingMessages();
      let finalPrompt = prompt;
      if (pendingMessages) {
        finalPrompt = `[Operator Interruption]\n${pendingMessages}\n\n${prompt}`;
      }
      const effectivePrompt = systemPrompt
        ? `${systemPrompt}\n${finalPrompt}`
        : finalPrompt;
      const knownSessionIds = new Set(
        this.readProjectSessions(workspaceDir).map(
          (session) => session.sessionId,
        ),
      );
      const startedAtMs = Date.now();
      const geminiArgs = buildGeminiArgs(
        effectivePrompt,
        model,
        storedSessionId,
      );

      const env: NodeJS.ProcessEnv = getGeminiProcessEnv(this.getProviderRuntimeEnv());
      if (this.useApiTokenMode) {
        const token = this.getApiToken();
        if (token) {
          env[GEMINI_API_KEY_ENV] = token;
        }
      }

      const geminiProcess = spawn('gemini', geminiArgs, {
        env,
        cwd: workspaceDir,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.currentStreamProcess = geminiProcess;

      let errorResult = '';
      let stdoutBuffer = '';
      let authUrlEmitted = false;
      let hasEmittedOutput = false;
      let lineCarryOver = '';
      let streamSessionId: string | null = null;
      let terminalStatus: string | null = null;
      const readStreamLine = (line: string) => {
        const content = parseGeminiStreamJsonLine(line);
        if (content !== null) {
          hasEmittedOutput = true;
          onChunk(content);
        }
        try {
          const event = JSON.parse(line);
          if (event.type === 'init' && typeof event.session_id === 'string')
            streamSessionId = event.session_id;
          if (event.type === 'tool_use') {
            const parameters = event.parameters ?? {};
            if (event.tool_name === 'write_todos') callbacks?.onPlan?.(parameters.todos);
            callbacks?.onToolProgress?.({
              id: event.tool_id, name: event.tool_name, status: 'running',
              query: parameters.query ?? parameters.pattern,
              command: parameters.command, path: parameters.file_path || parameters.path,
            });
            callbacks?.onTool?.({
              kind: 'tool_call',
              name: event.tool_name || 'tool',
              command: parameters.command,
              path: parameters.file_path || parameters.path,
              details: JSON.stringify(parameters),
            });
            callbacks?.onStep?.({
              id: event.tool_id,
              title: event.tool_name || 'tool',
              status: 'processing',
              timestamp: new Date(),
            });
          }
          if (event.type === 'tool_result') {
            callbacks?.onToolProgress?.({
              id: event.tool_id, status: event.error || event.status === 'error' || event.status === 'failed' ? 'failed' : 'completed',
              output: event.error?.message ?? event.output,
            });
            callbacks?.onStep?.({
              id: event.tool_id,
              title: event.error?.message || event.output || 'Tool complete',
              status: 'complete',
              timestamp: new Date(),
            });
          }
          if (event.type === 'error' && event.severity === 'error')
            errorResult += `\n${event.message || 'Gemini stream failed'}`;
          if (event.type === 'result') {
            terminalStatus = event.status;
            if (event.error?.message) errorResult += `\n${event.error.message}`;
            const counts = event.stats;
            if (counts) {
              callbacks?.onUsage?.({
                inputTokens: counts.input_tokens ?? 0,
                outputTokens: counts.output_tokens ?? 0,
              });
            }
            const apiKey = Boolean(env[GEMINI_API_KEY_ENV]?.trim());
            callbacks?.onProviderUsage?.(usageSnapshot('gemini', apiKey ? 'api_key' : 'oauth', {
              status: event.status === 'success' ? 'healthy' : 'unknown',
              session_usage: counts ? sessionUsage(
                counts.input_tokens, counts.output_tokens, counts.cached ?? counts.cached_tokens ?? counts.cached_input_tokens,
              ) : null,
            }));
          }
        } catch {
          /* plain-text warnings are not response events */
        }
      };

      const detectAndEmitAuthUrl = (output: string): boolean => {
        if (authUrlEmitted) return true;
        const match = output.match(GeminiStrategy.GOOGLE_OAUTH_URL_REGEX);
        if (match) {
          authUrlEmitted = true;
          callbacks?.onAuthRequired?.(match[0]);
          return true;
        }
        return false;
      };

      geminiProcess.stdout?.on('data', (data: Buffer | string) => {
        const raw = data.toString();
        stdoutBuffer += raw;
        if (detectAndEmitAuthUrl(stdoutBuffer)) {
          geminiProcess.kill();
          reject(new Error(AUTH_REQUIRED_MESSAGE));
          return;
        }

        const combined = lineCarryOver + raw;
        const lines = combined.split('\n');
        lineCarryOver = lines.pop() ?? '';

        lines.forEach(readStreamLine);
      });

      geminiProcess.stderr?.on('data', (data: Buffer | string) => {
        const text = data.toString();
        errorResult += text;
        if (detectAndEmitAuthUrl(errorResult)) {
          geminiProcess.kill();
          reject(new Error(AUTH_REQUIRED_MESSAGE));
        }
      });

      geminiProcess.on('close', (code) => {
        this.currentStreamProcess = null;
        if (this.streamInterrupted) {
          reject(new Error(INTERRUPTED_MESSAGE));
          return;
        }
        if (lineCarryOver.trim()) readStreamLine(lineCarryOver);
        const capturedSession =
          code === 0 || code === null
            ? this.captureSessionAfterRun(
                workspaceDir,
                knownSessionIds,
                startedAtMs,
                finalPrompt,
              )
            : null;
        if (
          (code === 0 || code === null) &&
          !hasEmittedOutput &&
          capturedSession?.output
        ) {
          hasEmittedOutput = true;
          onChunk(capturedSession.output);
        }
        const failedOrEmpty =
          (code !== 0 && code !== null) || !hasEmittedOutput;
        const combinedOutput = [errorResult, stdoutBuffer]
          .filter((s) => s.trim())
          .join('\n');
        if (failedOrEmpty) {
          const authError = detectProviderAuthFailure('Gemini', combinedOutput);
          if (authError) {
            reject(authError);
            return;
          }

          const providerFailure = detectProviderFailure(combinedOutput);
          if (providerFailure?.kind === 'model_not_found') {
            reject(
              new Error(
                'Invalid model specified. Please check the model name and try again.',
              ),
            );
            return;
          }
          if (
            providerFailure?.kind === 'quota' ||
            providerFailure?.kind === 'rate_limit'
          ) {
            callbacks?.onProviderUsage?.(usageSnapshot(
              'gemini', env[GEMINI_API_KEY_ENV]?.trim() ? 'api_key' : 'oauth', {
                status: 'exhausted',
                quota_error: providerFailure.kind === 'quota' ? 'quota exhausted' : 'rate limit reached',
              },
            ));
            reject(
              new Error(
                'Provider quota or rate limit exhausted for Gemini. Please try again later or switch to a different model.',
              ),
            );
            return;
          }
        }
        if (code !== 0 && this.missingSessionError(errorResult)) {
          this.clearStoredSession();
        }
        if ((code === 0 || code === null) && !hasEmittedOutput) {
          this.clearStoredSession();
          reject(
            new Error(
              'Agent process completed successfully but returned no output. Session not saved to prevent corruption.',
            ),
          );
          return;
        }
        if (code === 0 || code === null) {
          if (terminalStatus !== 'success') {
            reject(
              new Error(
                errorResult.trim() ||
                  'Gemini stream ended without a successful result.',
              ),
            );
            return;
          }
          const capturedSessionId =
            streamSessionId ||
            (storedSessionId && storedSessionId !== GEMINI_RESUME_LATEST
              ? storedSessionId
              : capturedSession?.sessionId);
          if (capturedSessionId) {
            this.writeStoredSession(capturedSessionId);
          } else {
            this.logger.warn(
              'Gemini completed but no session UUID was found; next turn will use Fibe history injection.',
            );
          }
          resolve();
        } else {
          reject(
            new Error(
              [
                errorResult.trim() ? `STDERR: ${errorResult.trim()}` : '',
                `Process exited with code ${code}`,
              ]
                .filter(Boolean)
                .join('\n\n'),
            ),
          );
        }
      });

      geminiProcess.on('error', (err) => {
        this.currentStreamProcess = null;
        reject(err);
      });
    });
  }

  hasNativeSessionSupport(): boolean {
    return this.readStoredSession() !== null;
  }

  override steerAgent(message: string, queueFallback = true): SteerAgentResult {
    const trimmed = message.trim();
    if (!trimmed) return 'queued';
    // Gemini has no in-flight steering boundary; queue this for the next prompt.
    if (queueFallback) this.pendingSteerMessages.push(trimmed);
    return 'queued';
  }
}
