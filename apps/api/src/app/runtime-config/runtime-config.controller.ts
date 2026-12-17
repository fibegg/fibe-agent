import { Controller, Get } from '@nestjs/common';
import { StrategyRegistryService } from '../strategies/strategy-registry.service';

export interface RuntimeConfig {
  userAvatarUrl: string | null;
  userAvatarBase64: string | null;
  assistantAvatarUrl: string | null;
  assistantAvatarBase64: string | null;
  agentProvider: string | null;
  agentProviderLabel: string | null;
  simplicate: boolean;
  lockChatModel: boolean;
  structuredOutput: boolean;
  requestReplyLink: boolean;
  questionForms: boolean;
  fileCheckpoints: boolean;
  sessionActions: boolean;
}

function providerLabel(provider: string | null): string | null {
  if (!provider) return null;
  switch (provider.trim().toLowerCase()) {
    case 'claude-code':
    case 'claude':
      return 'Claude';
    case 'openai-codex':
    case 'openai':
    case 'codex':
      return 'Codex';
    case 'gemini':
      return 'Gemini';
    case 'antigravity':
      return 'Antigravity';
    case 'pi':
      return 'Pi';
    case 'opencode':
    case 'opencodex':
      return 'OpenCode';
    case 'cursor':
      return 'Cursor';
    case 'mock':
      return 'Mock';
    default:
      return provider.trim();
  }
}

function truthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes(value?.trim().toLowerCase() ?? '');
}

@Controller()
export class RuntimeConfigController {
  constructor(private readonly strategyRegistry: StrategyRegistryService) {}

  @Get('runtime-config')
  getConfig(): RuntimeConfig {
    const agentProvider = process.env.AGENT_PROVIDER?.trim() || 'claude-code';
    const strategy = this.strategyRegistry.resolveStrategy();
    return {
      questionForms: true,
      fileCheckpoints: true,
      sessionActions: !!strategy.forkSession || !!strategy.compactSession,
      userAvatarUrl: process.env.USER_AVATAR_URL?.trim() || null,
      userAvatarBase64: process.env.USER_AVATAR_BASE64?.trim() || null,
      assistantAvatarUrl: process.env.ASSISTANT_AVATAR_URL?.trim() || null,
      assistantAvatarBase64: process.env.ASSISTANT_AVATAR_BASE64?.trim() || null,
      agentProvider,
      agentProviderLabel: providerLabel(agentProvider),
      simplicate: truthy(process.env.SIMPLICATE),
      lockChatModel: truthy(process.env.LOCK_CHAT_MODEL),
      structuredOutput:
        strategy.supportsStructuredOutput?.() ?? false,
      requestReplyLink: true,
    };
  }
}
