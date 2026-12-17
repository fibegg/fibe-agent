import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  piAgentDir,
  piLiteral,
  readPiConfig,
  writePiFile,
} from '../config/pi-config';
import { asRecord } from '../provider-usage/provider-usage.snapshot';
import { AbstractCLIStrategy } from './abstract-cli.strategy';
import { PiRpcProcess } from './pi-rpc-process';
import { resolvePi } from './resolve-pi';
import { PiTurn } from './pi-turn';
import { ProviderConversationPaths } from './provider-conversation-paths';
import { assertStructuredOutputSupport } from './structured-output';
import {
  INTERRUPTED_MESSAGE,
  type AgentRuntimeOptions,
  type AuthConnection,
  type ConversationDataDirProvider,
  type LogoutConnection,
  type StreamingCallbacks,
} from './strategy.types';

const apiKeys = [
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
];
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function turnTimeout(): number {
  const ms = Number(process.env.PI_TURN_TIMEOUT_MS);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 86_400_000
    ? ms
    : 30 * 60_000;
}

// Strategies belong to connections. The process belongs to the conversation.
export class PiRuntime {
  private current?: { rpc: PiRpcProcess; fingerprint: string };
  private closing = Promise.resolve();
  private idle?: NodeJS.Timeout;
  private generation = 0;

  async acquire(
    fingerprint: string,
    start: (command: string) => PiRpcProcess,
  ): Promise<PiRpcProcess> {
    clearTimeout(this.idle);
    if (this.current?.rpc.alive && this.current.fingerprint === fingerprint)
      return this.current.rpc;
    const closing = this.stop();
    const generation = this.generation;
    const [, command] = await Promise.all([closing, resolvePi()]);
    if (generation !== this.generation) throw new Error(INTERRUPTED_MESSAGE);
    const rpc = start(command);
    this.current = { rpc, fingerprint };
    return rpc;
  }

  release(rpc: PiRpcProcess): void {
    if (this.current?.rpc !== rpc) return;
    this.idle = setTimeout(() => {
      void this.stop();
    }, 5 * 60_000);
    this.idle.unref();
  }

  stop(interrupt = false): Promise<void> {
    this.generation++;
    clearTimeout(this.idle);
    const rpc = this.current?.rpc;
    this.current = undefined;
    if (rpc) this.closing = rpc.close(interrupt);
    return this.closing;
  }
}

export class PiStrategy extends AbstractCLIStrategy {
  private readonly paths: ProviderConversationPaths;
  private active = false;

  constructor(
    data: ConversationDataDirProvider,
    private readonly runtime = new PiRuntime(),
    private readonly stopAll = () => {
      void runtime.stop(true);
    },
  ) {
    super(PiStrategy.name, true, data);
    this.paths = new ProviderConversationPaths({
      conversationDataDir: data,
      workspaceSubdir: 'pi_workspace',
      fallbackWorkspaceDir: join(process.cwd(), 'playground'),
      sessionMarkerFile: '.pi-session.jsonl',
    });
  }

  getWorkingDir(): string {
    return resolve(this.paths.getWorkspaceDir());
  }
  prepareWorkingDir(): void {
    this.paths.prepareWorkspace();
  }
  private get file(): string {
    return resolve(this.paths.getSessionMarkerPath());
  }
  private get auth(): string {
    return join(piAgentDir(), 'auth.json');
  }
  private get models(): string {
    return join(piAgentDir(), 'models.json');
  }

  providerUsageCredentialFiles(): string[] {
    return [this.auth, this.models];
  }

  async checkAuthStatus(): Promise<boolean> {
    if (apiKeys.some((name) => process.env[name]?.trim())) return true;
    const credentials = Object.values(readPiConfig(this.auth)).map(asRecord);
    if (
      credentials.some(
        (c) =>
          c.type === 'api_key' && typeof c.key === 'string' && c.key.trim(),
      )
    )
      return true;
    const providers = asRecord(readPiConfig(this.models).providers);
    return Object.values(providers).some((value) => {
      const key = asRecord(value).apiKey;
      return typeof key === 'string' && !!key.trim();
    });
  }

  executeAuth(connection: AuthConnection): void {
    this.currentConnection = connection;
    void this.checkAuthStatus()
      .then((ok) => {
        if (this.currentConnection !== connection) return;
        if (ok) connection.sendAuthSuccess();
        else connection.sendAuthManualToken();
      })
      .catch(() => {
        if (this.currentConnection === connection)
          connection.sendError('Check Pi credential configuration');
      });
  }

  submitAuthCode(code: string): void {
    const connection = this.currentConnection;
    if (!connection) return;
    if (!code.trim()) return connection.sendAuthStatus('unauthenticated');
    const provider = process.env.PI_API_PROVIDER?.trim() || 'openrouter';
    if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(provider))
      return connection.sendError('Invalid Pi API provider');
    try {
      const auth = {
        ...readPiConfig(this.auth),
        [provider]: { type: 'api_key', key: piLiteral(code.trim()) },
      };
      writePiFile(this.auth, JSON.stringify(auth));
      this.stopAll();
      this.currentConnection = null;
      connection.sendAuthSuccess();
    } catch {
      connection.sendError('Could not save Pi credentials');
    }
  }

  clearCredentials(): void {
    this.cancelAuth();
    this.stopAll();
    rmSync(this.auth, { force: true });
  }

  executeLogout(connection: LogoutConnection): void {
    this.clearCredentials();
    connection.sendLogoutSuccess();
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...this.getProviderRuntimeEnv(),
      PI_CODING_AGENT_DIR: piAgentDir(),
      FIBE_CHAT_CONVERSATION_ID:
        this.conversationDataDir?.getConversationId?.() || 'default',
    };
  }

  async listModels(): Promise<string[]> {
    this.prepareWorkingDir();
    const rpc = new PiRpcProcess(
      await resolvePi(),
      this.getWorkingDir(),
      this.env(),
      [
        '--no-session',
        '--no-approve',
        '--no-extensions',
        '--no-skills',
        '--no-context-files',
      ],
    );
    try {
      const { models } = await rpc.request('get_available_models');
      if (!Array.isArray(models)) throw new Error('Invalid Pi model catalog');
      return [
        ...new Set(
          models
            .map(asRecord)
            .flatMap(({ provider, id }) =>
              typeof provider === 'string' && typeof id === 'string'
                ? [provider + '/' + id]
                : [],
            ),
        ),
      ];
    } finally {
      await rpc.close();
    }
  }

  // Pi resumes in the *stored* cwd. Do not silently run in a different workspace.
  private sessionId(file: string): string {
    if (!lstatSync(file).isFile()) throw new Error('Invalid Pi session file');
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(16384);
      const n = readSync(fd, buffer, 0, buffer.length, 0);
      const header = JSON.parse(buffer.toString('utf8', 0, n).split('\n')[0]);
      if (
        header.type === 'session' &&
        typeof header.id === 'string' &&
        header.id &&
        realpathSync(header.cwd) === realpathSync(this.getWorkingDir())
      )
        return header.id;
    } catch {
      /* Do not expose transcript content. */
    } finally {
      closeSync(fd);
    }
    throw new Error(
      'Pi session is invalid or belongs to a different workspace',
    );
  }

  sessionReady(): boolean {
    try {
      return !!this.sessionId(this.file);
    } catch {
      return false;
    }
  }

  hasNativeSessionSupport(): boolean {
    return this.sessionReady();
  }

  private async open(systemPrompt?: string): Promise<PiRpcProcess> {
    this.prepareWorkingDir();
    const cwd = this.getWorkingDir();
    const state = dirname(this.file);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const id = existsSync(this.file) ? this.sessionId(this.file) : undefined;
    const env = this.env();
    const args = [
      '--session-dir',
      state,
      '--session',
      this.file,
      '--no-approve',
      '--no-extensions',
      '-e',
      'builtin:mcp',
      '--no-skills',
      '--no-prompt-templates',
    ];
    for (const dir of [
      join(piAgentDir(), 'skills'),
      join(cwd, '.pi', 'skills'),
      join(cwd, '.agents', 'skills'),
    ]) {
      if (existsSync(dir)) args.push('--skill', dir);
    }
    const instructions = join(state, '.pi-system.md');
    if (systemPrompt) args.push('--append-system-prompt', instructions);
    const hash = createHash('sha256').update(
      JSON.stringify([cwd, env, args, systemPrompt]),
    );
    for (const file of [
      this.auth,
      this.models,
      join(piAgentDir(), 'mcp.json'),
      join(piAgentDir(), 'settings.json'),
      join(cwd, 'AGENTS.md'),
    ]) {
      if (existsSync(file)) hash.update(file).update(readFileSync(file));
    }
    // A reset may remove the session underneath a warm process.
    if (!id) void this.runtime.stop();
    const rpc = await this.runtime.acquire(hash.digest('hex'), (command) => {
      if (systemPrompt) writePiFile(instructions, systemPrompt);
      else rmSync(instructions, { force: true });
      return new PiRpcProcess(command, cwd, env, args);
    });
    const data = await rpc.request('get_state');
    if (
      data.isStreaming ||
      data.sessionFile !== this.file ||
      (id && data.sessionId !== id)
    )
      throw new Error('Pi did not open the requested session');
    return rpc;
  }

  private async select(
    rpc: PiRpcProcess,
    model: string,
    effort?: string,
  ): Promise<void> {
    if (model) {
      const split = model.indexOf('/');
      if (split <= 0 || split === model.length - 1)
        throw new Error('Use a provider/model ID for Pi');
      await rpc.request('set_model', {
        provider: model.slice(0, split),
        modelId: model.slice(split + 1),
      });
    }
    if (effort) {
      const result = await rpc.request('get_available_thinking_levels');
      const available = result.levels;
      if (Array.isArray(available)) {
        const requested = levels.indexOf(effort === 'ultra' ? 'max' : effort);
        const level =
          levels
            .filter((l, i) => i <= requested && available.includes(l))
            .pop() ?? available[0];
        if (typeof level === 'string')
          await rpc.request('set_thinking_level', { level });
      }
    }
  }

  override steerAgent(message: string, queueFallback = true): 'queued' {
    if (queueFallback && message.trim())
      this.pendingSteerMessages.push(message.trim());
    return 'queued';
  }

  override interruptAgent(): void {
    if (!this.active) return;
    this.streamInterrupted = true;
    void this.runtime.stop(true);
  }

  async executePromptStreaming(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
    options?: AgentRuntimeOptions,
  ): Promise<void> {
    assertStructuredOutputSupport(this, options?.responseFormat);
    if (this.active) throw new Error('Pi is already processing a turn');
    this.active = true;
    this.streamInterrupted = false;
    const turn = new PiTurn(onChunk, callbacks);
    try {
      const rpc = await this.open(systemPrompt);
      await this.select(rpc, model, options?.effort);
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      await rpc.prompt(
        this.buildPromptWithPending(prompt),
        turn.event,
        turnTimeout(),
      );
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      turn.finish();
      this.sessionId(this.file);
      chmodSync(this.file, 0o600);
      this.runtime.release(rpc);
    } catch (error) {
      await this.runtime.stop(true);
      if (this.streamInterrupted) throw new Error(INTERRUPTED_MESSAGE);
      throw error;
    } finally {
      this.active = false;
      turn.endReasoning();
    }
  }

  async compactSession(model: string): Promise<void> {
    if (!this.sessionReady()) throw new Error('No Pi session');
    try {
      const rpc = await this.open();
      await this.select(rpc, model);
      await rpc.request('compact', {}, 180_000);
    } finally {
      await this.runtime.stop();
    }
  }

  async forkSession(_model: string): Promise<string> {
    const source = this.sessionId(this.file);
    try {
      const rpc = await this.open();
      // RPC fork rewinds to a user message. Clone preserves the current leaf.
      const result = await rpc.request('clone');
      if (result.cancelled !== false) throw new Error('Pi clone cancelled');
      const { sessionFile } = await rpc.request('get_state');
      if (
        typeof sessionFile !== 'string' ||
        dirname(sessionFile) !== dirname(this.file) ||
        sessionFile === this.file ||
        this.sessionId(sessionFile) === source
      )
        throw new Error('Invalid Pi clone');
      return sessionFile;
    } finally {
      await this.runtime.stop();
    }
  }

  adoptSession(file: string): void {
    if (!basename(file).endsWith('.jsonl') || existsSync(this.file))
      throw new Error('Invalid Pi fork');
    this.sessionId(file);
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    renameSync(file, this.file);
    chmodSync(this.file, 0o600);
  }
}
