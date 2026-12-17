import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { AntigravityStrategy } from './antigravity.strategy';
import { ClaudeSdkStrategy } from './claude-sdk.strategy';
import { CursorStrategy } from './cursor.strategy';
import { GeminiStrategy } from './gemini.strategy';
import { MockStrategy } from './mock.strategy';
import { OpencodeAppServer, OpencodeStrategy } from './opencode.strategy';
import { PiRuntime, PiStrategy } from './pi.strategy';
import { OpenaiCodexStrategy } from './openai-codex.strategy';
import type { AgentStrategy, ConversationDataDirProvider } from './strategy.types';

const PROVIDER_NAMES = [
  'mock',
  'gemini',
  'antigravity',
  'claude-code',
  'cursor',
  'openai',
  'openai-codex',
  'opencode',
  'opencodex',
  'pi',
] as const;

const AUTH_MODE_NAMES = ['oauth', 'api-token'] as const;

type ProviderName = (typeof PROVIDER_NAMES)[number];
type AuthMode = (typeof AUTH_MODE_NAMES)[number];

export const DEFAULT_PROVIDER: ProviderName = 'claude-code';
const DEFAULT_AUTH_MODE: AuthMode = 'oauth';

function resolveAuthMode(): AuthMode {
  const raw = (process.env.AGENT_AUTH_MODE ?? '').toLowerCase();
  if (!raw) return DEFAULT_AUTH_MODE;
  const candidate = raw as AuthMode;
  return (AUTH_MODE_NAMES as readonly string[]).includes(candidate) ? candidate : DEFAULT_AUTH_MODE;
}

@Injectable()
export class StrategyRegistryService implements OnModuleDestroy {
  private readonly piRuntimes = new Map<string, PiRuntime>();
  private readonly opencodeServers = new Map<string, OpencodeAppServer>();

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.stopOpencodeServers(), this.stopPiRuntimes()]);
  }

  stopConversationRuntime(conversationId: string, removed = false): void {
    void this.piRuntimes.get(conversationId)?.stop(true);
    if (removed) this.piRuntimes.delete(conversationId);
    void this.opencodeServers.get(conversationId)?.stop();
    if (removed) this.opencodeServers.delete(conversationId);
  }

  private async stopPiRuntimes(): Promise<void> {
    await Promise.all([...this.piRuntimes.values()].map(runtime => runtime.stop(true)));
  }

  private async stopOpencodeServers(): Promise<void> {
    await Promise.all([...this.opencodeServers.values()].map((server) => server.stop()));
  }

  private resolveOpencodeStrategy(conversationDataDir: ConversationDataDirProvider): OpencodeStrategy {
    const conversationId = conversationDataDir.getConversationId?.();
    if (!conversationId) return new OpencodeStrategy(conversationDataDir);
    let server = this.opencodeServers.get(conversationId);
    if (!server) {
      server = new OpencodeAppServer();
      this.opencodeServers.set(conversationId, server);
    }
    return new OpencodeStrategy(conversationDataDir, server, () => { void this.stopOpencodeServers(); });
  }

  constructor(private readonly config: ConfigService) {}

  resolveStrategy(conversationDataDir: ConversationDataDirProvider = this.config): AgentStrategy {
    const providerName =
      (process.env.AGENT_PROVIDER as ProviderName | undefined) ?? DEFAULT_PROVIDER;
    const authMode = resolveAuthMode();
    const useApiToken = authMode === 'api-token';

    switch (providerName) {
      case 'mock':
        return new MockStrategy(this.config);
      case 'gemini':
        return new GeminiStrategy(useApiToken, conversationDataDir);
      case 'antigravity':
        return new AntigravityStrategy(useApiToken, conversationDataDir);
      case 'claude-code':
        return new ClaudeSdkStrategy(useApiToken, conversationDataDir);
      case 'cursor':
        return new CursorStrategy(useApiToken, conversationDataDir);
      case 'openai':
      case 'openai-codex':
        return new OpenaiCodexStrategy(useApiToken, conversationDataDir);
      case 'pi': {
        const id = conversationDataDir.getConversationId?.() || 'default';
        const runtime = this.piRuntimes.get(id) ?? new PiRuntime();
        this.piRuntimes.set(id, runtime);
        return new PiStrategy(conversationDataDir, runtime, () => { void this.stopPiRuntimes(); });
      }
      case 'opencode':
      case 'opencodex':
        return this.resolveOpencodeStrategy(conversationDataDir);
      default:
        throw new Error(
          `Unknown AGENT_PROVIDER: '${providerName}'. Available: ${PROVIDER_NAMES.join(', ')}`
        );
    }
  }
}
