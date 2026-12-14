import type { ProviderUsageSnapshot } from '@shared/types';
import type { ToolActivity, FormQuestion } from '@shared/types';
import type { ResponseFormat } from '@shared/response-format';
export interface AuthConnection {
  sendAuthUrlGenerated(url: string): void;
  sendDeviceCode(code: string): void;
  sendAuthManualToken(): void;
  sendAuthSuccess(): void;
  sendAuthStatus(status: string): void;
  sendError(message: string): void;
}

export interface LogoutConnection {
  sendLogoutOutput(text: string): void;
  sendLogoutSuccess(): void;
  sendError(message: string): void;
}

export type ThinkingStepStatus = 'pending' | 'processing' | 'complete';

export interface ThinkingStep {
  id: string;
  title: string;
  status: ThinkingStepStatus;
  details?: string;
  timestamp: Date;
}

export interface ToolEvent {
  kind: 'file_created' | 'tool_call';
  name: string;
  path?: string;
  summary?: string;
  command?: string;
  details?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface StreamingCallbacks {
  askQuestions?: (questions: FormQuestion[], signal?: AbortSignal) => Promise<string[][] | null>;
  onPlan?: (steps: unknown) => void;
  onToolProgress?: (tool: Omit<ToolActivity, 'name'> & { name?: string }) => void;
  onStructuredOutput?: (value: unknown) => void;
  onReasoningStart?: () => void;
  onReasoningChunk?: (text: string) => void;
  onReasoningEnd?: () => void;
  onStep?: (step: ThinkingStep) => void;
  onTool?: (event: ToolEvent) => void;
  onAuthRequired?: (url: string) => void;
  onUsage?: (usage: TokenUsage) => void;
  /** Session usage in a passive snapshot is the increment for this emission. */
  onProviderUsage?: (snapshot: ProviderUsageSnapshot) => void;
}

export interface AgentRuntimeOptions {
  responseFormat?: ResponseFormat;
  effort?: string;
  previousAssistantMessages?: string[];
}

export const INTERRUPTED_MESSAGE = 'INTERRUPTED';

export type SteerAgentResult = 'handled' | 'queued' | 'outcome_unknown';

export interface ConversationDataDirProvider {
  getConversationDataDir(): string;
  getDefaultConversationDataDir?(): string;
  getConversationId?(): string;
}

export interface ProviderUsageRefreshContext {
  /** Ignore local provider history observed before the credentials changed. */
  notBeforeMs?: number;
  model?: string;
}

export interface AgentCliStrategy {
  providerUsageCredentialFiles?(): string[];
  refreshProviderUsage?(
    cached: ProviderUsageSnapshot | null,
    context?: ProviderUsageRefreshContext,
  ): Promise<ProviderUsageSnapshot | null>;

  supportsStructuredOutput?(): boolean;
  ensureSettings?(): void;
  getWorkingDir?(): string | null;
  prepareWorkingDir?(): void;
  executeAuth(connection: AuthConnection): void;
  submitAuthCode(code: string): void;
  cancelAuth(): void;
  clearCredentials(): void;
  executeLogout(connection: LogoutConnection): void;
  checkAuthStatus(): Promise<boolean>;
  getModelArgs?(model: string): string[];
  listModels?(): Promise<string[]>;
  interruptAgent?(): void;
  /** Accepts the same file-path/OCR context used by ordinary turns. */
  supportsSteerContent?: boolean;
  supportsImmediateSteer?(): boolean;
  steerAgent?(message: string, queueFallback?: boolean, reportUnknown?: boolean): void | SteerAgentResult | Promise<void | SteerAgentResult>;
  hasNativeSessionSupport?(): boolean;
  sessionReady?(): boolean;
  forkSession?(model: string): Promise<string>;
  adoptSession?(id: string): void;
  compactSession?(model: string): Promise<void>;
  executePromptStreaming(
    prompt: string,
    model: string,
    onChunk: (chunk: string) => void,
    callbacks?: StreamingCallbacks,
    systemPrompt?: string,
    runtimeOptions?: AgentRuntimeOptions
  ): Promise<void>;
}

export type AgentStrategy = AgentCliStrategy;
