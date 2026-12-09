import { BadRequestException, Controller, Get, NotFoundException, Query, UseGuards } from '@nestjs/common';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { enrichMessagesWithActivityUsage } from './enrich-messages-with-usage';
import {
  ConversationManagerService,
  DEFAULT_CONVERSATION_ID,
  INBOX_CONVERSATION_ID,
} from '../conversation/conversation-manager.service';

@Controller()
@UseGuards(AgentAuthGuard)
export class MessagesController {
  constructor(
    private readonly conversationManager: ConversationManagerService,
  ) {}

  @Get('messages')
  getAll(@Query('conversationId') conversationId?: unknown) {
    let bundle;
    if (conversationId !== undefined) {
      if (typeof conversationId !== 'string' || !conversationId.trim()) {
        throw new BadRequestException('conversationId must be a non-empty string');
      }
      bundle = this.conversationManager.get(conversationId);
      if (!bundle) throw new NotFoundException('Conversation not found');
    } else {
      bundle = this.conversationManager.getOrCreate(DEFAULT_CONVERSATION_ID);
      if (bundle.messageStore.count() === 0) {
        bundle = this.conversationManager.get(INBOX_CONVERSATION_ID) ?? bundle;
      }
    }
    return enrichMessagesWithActivityUsage(
      bundle.messageStore.all(),
      bundle.activityStore.all()
    );
  }
}
