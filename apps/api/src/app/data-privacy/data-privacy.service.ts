import { Injectable, Logger } from '@nestjs/common';
import { rmSync } from 'node:fs';
import { ConfigService } from '../config/config.service';
import { MessageStoreService, toPublicMessage } from '../message-store/message-store.service';
import { ActivityStoreService } from '../activity-store/activity-store.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';

@Injectable()
export class DataPrivacyService {
  private readonly logger = new Logger(DataPrivacyService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly messageStore: MessageStoreService,
    private readonly activityStore: ActivityStoreService,
    private readonly modelStore: ModelStoreService,
    private readonly effortStore: EffortStoreService,
  ) {}

  exportData(): Record<string, unknown> {
    const messages = this.messageStore.all();
    return {
      messages: this.messageStore.hasAttributionMetadata() ? messages.map(toPublicMessage) : messages,
      activities: this.activityStore.all(),
      model: this.modelStore.get(),
      effort: this.effortStore.get(),
      exported_at: new Date().toISOString(),
      agent_id: this.config.getConversationId(),
    };
  }

  deleteData(): void {
    const dataDir = this.config.getConversationDataDir();

    // 1. Clear in-memory stores so they don't rewrite to disk
    this.messageStore.clear();
    this.activityStore.clear();

    try {
      rmSync(dataDir, { recursive: true, force: true });
      this.logger.log(`Deleted user data directory: ${dataDir}`);
    } catch (err) {
      this.logger.error(`Failed to delete data directory: ${dataDir}`, err);
    }
  }
}
