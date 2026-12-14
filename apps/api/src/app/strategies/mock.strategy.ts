import { Logger } from '@nestjs/common';
import type { AuthConnection, LogoutConnection } from './strategy.types';
import type { ConversationDataDirProvider } from './strategy.types';
import { INTERRUPTED_MESSAGE, type AgentStrategy } from './strategy.types';
import { buildProviderArgs, type ProviderArgsConfig } from './provider-args';

const MOCK_AUTH_DELAY_MS = 1000;
const MOCK_LOGOUT_DELAY_MS = 500;
const MOCK_ECHO_PROMPT_ENV = 'MOCK_ECHO_PROMPT';
const MOCK_PROVIDER_ARGS_CONFIG: ProviderArgsConfig = {
  defaultArgs: {},
  blockedArgs: {
    '--dangerously-skip-permissions': false,
    '--dangerously-bypass-approvals-and-sandbox': false,
    '--daemon': false,
    '--detach': false,
    '--force': false,
    '--format': false,
    '--json': false,
    '--output-format': false,
    '--print': false,
    '--prompt': false,
    '--yolo': false,
    '-d': false,
    '-p': false,
  },
};

export class MockStrategy implements AgentStrategy {
  private readonly logger = new Logger(MockStrategy.name);
  private streamCancel: (() => void) | null = null;

  constructor(_config?: ConversationDataDirProvider) {
    void _config;
  }

  getWorkingDir(): null {
    return null;
  }

  executeAuth(connection: AuthConnection): void {
    this.logger.log('executeAuth: Mocking auth success in 1s');
    setTimeout(() => {
      connection.sendAuthSuccess();
    }, MOCK_AUTH_DELAY_MS);
  }

  submitAuthCode(code: string): void {
    this.logger.log(`submitAuthCode called with code: ${code}`);
  }

  cancelAuth(): void {
    /* no-op for mock */
  }

  clearCredentials(): void {
    this.logger.log('clearCredentials: Skipping credential deletion');
  }

  executeLogout(connection: LogoutConnection): void {
    this.logger.log('executeLogout: Mocking logout in 500ms');
    connection.sendLogoutOutput('Logging out (mock)...\n');
    setTimeout(() => {
      connection.sendLogoutSuccess();
    }, MOCK_LOGOUT_DELAY_MS);
  }

  checkAuthStatus(): Promise<boolean> {
    this.logger.log('checkAuthStatus: Returning true');
    return Promise.resolve(true);
  }

  listModels(): Promise<string[]> {
    return Promise.resolve(['mock-model-a', 'mock-model-b', 'mock-model-c']);
  }

  interruptAgent(): void {
    this.streamCancel?.();
  }

  sessionReady() { return true; }
  async forkSession() { return crypto.randomUUID(); }
  adoptSession(_id: string) { /* Mock turns have no provider state. */ }
  async compactSession() { /* Mock turns have no context window. */ }

  executePromptStreaming(
    prompt: string,
    _model: string,
    onChunk: (chunk: string) => void,
    callbacks?: import('./strategy.types').StreamingCallbacks,
    systemPrompt?: string
  ): Promise<void> {
    if (callbacks?.askQuestions && prompt.trim().endsWith('[mock:questions]')) {
      const cancel = new AbortController();
      this.streamCancel = () => cancel.abort();
      return callbacks.askQuestions([
        { id: 'database', prompt: 'Choose a database', multiSelect: false, allowCustomText: true,
          options: [{ label: 'SQLite', description: 'Local' }, { label: 'PostgreSQL' }] },
        { id: 'checks', prompt: 'Choose checks', multiSelect: true, allowCustomText: false,
          options: [{ label: 'Tests' }, { label: 'Lint' }] },
      ], cancel.signal).then(answers => {
        if (cancel.signal.aborted) throw new Error(INTERRUPTED_MESSAGE);
        onChunk(answers ? JSON.stringify(answers) : 'Skipped');
      }).finally(() => { this.streamCancel = null; });
    }
    return new Promise((resolve, reject) => {
      const timeoutRef: { id: ReturnType<typeof setTimeout> | null } = { id: null };
      this.streamCancel = () => {
        this.streamCancel = null;
        if (timeoutRef.id !== null) clearTimeout(timeoutRef.id);
        reject(new Error(INTERRUPTED_MESSAGE));
      };
      callbacks?.onReasoningChunk?.('Considering the request...\n');
      callbacks?.onReasoningChunk?.('Preparing a helpful response.\n');
      callbacks?.onReasoningEnd?.();
      callbacks?.onPlan?.([{ content: 'Prepare example', status: 'in_progress' }]);
      callbacks?.onToolProgress?.({ id: 'example', name: 'Write', path: 'example-output.ts', status: 'running' });
      callbacks?.onTool?.({
        kind: 'file_created',
        name: 'example-output.ts',
        path: 'example-output.ts',
        summary: 'Sample file created by mock agent',
      });
      timeoutRef.id = setTimeout(() => {
        callbacks?.onToolProgress?.({ id: 'example', status: 'completed' });
        callbacks?.onPlan?.([{ content: 'Prepare example', status: 'completed' }]);
        this.streamCancel = null;
        timeoutRef.id = null;
        if (process.env[MOCK_ECHO_PROMPT_ENV] === 'true') {
          onChunk('[MOCKED RESPONSE]\n');
          onChunk(`SYSTEM_PROMPT:\n${systemPrompt ?? ''}\n`);
          onChunk(`PROVIDER_ARGS_JSON:\n${process.env.PROVIDER_ARGS ?? '{}'}\n`);
          onChunk(`PROVIDER_CLI_TOKENS_JSON:\n${JSON.stringify(buildProviderArgs(MOCK_PROVIDER_ARGS_CONFIG))}\n`);
          onChunk(`PROMPT:\n${prompt}`);
        } else {
          const timestamp = new Date().toISOString();
          onChunk('[MOCKED RESPONSE] Hello! ');
          onChunk(`The current timestamp is ${timestamp}`);
        }
        resolve();
      }, MOCK_AUTH_DELAY_MS);
    });
  }
}
