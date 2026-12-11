import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { toPublicMessage } from '../message-store/message-store.service';
import { ConversationManagerService, DEFAULT_CONVERSATION_ID } from '../conversation/conversation-manager.service';
import { SessionRegistryService } from '../orchestrator/session-registry.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';

@Injectable()
export class DataPrivacyService {
  constructor(
    private readonly config: ConfigService,
    private readonly conversations: ConversationManagerService,
    private readonly sessions: SessionRegistryService,
    private readonly modelStore: ModelStoreService,
    private readonly effortStore: EffortStoreService,
  ) {}

  exportData(): Record<string, unknown> {
    const { messageStore, activityStore } = this.conversations.getOrCreate(DEFAULT_CONVERSATION_ID);
    const messages = messageStore.all();
    return {
      messages: messageStore.hasAttributionMetadata() ? messages.map(toPublicMessage) : messages,
      activities: activityStore.all(),
      model: this.modelStore.get(),
      effort: this.effortStore.get(),
      exported_at: new Date().toISOString(),
      agent_id: this.config.getConversationId(),
    };
  }

  async deleteData(): Promise<void> {
    const erased = await this.conversations.eraseDefault(() => {
      this.sessions.destroyConversation(DEFAULT_CONVERSATION_ID);
    });
    if (!erased) throw new InternalServerErrorException('Failed to delete conversation data');
  }
}
