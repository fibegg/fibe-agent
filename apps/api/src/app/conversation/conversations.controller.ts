import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FileCheckpointsService } from '../playgrounds/file-checkpoints.service';
import { forkUploads } from './fork-uploads';
import type { FastifyReply } from 'fastify';
import {
  ConversationManagerService,
  DEFAULT_CONVERSATION_ID,
  INBOX_CONVERSATION_ID,
  type ConversationBundle,
  type ConversationMeta,
} from './conversation-manager.service';
import { enrichMessagesWithActivityUsage } from '../messages/enrich-messages-with-usage';
import { parseMessagePageQuery, sliceMessagePage } from '../messages/message-page';
import { SessionRegistryService } from '../orchestrator/session-registry.service';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { SendMessageDto } from '../agent/dto/send-message.dto';
import { InterruptAgentDto } from '../agent/dto/interrupt-agent.dto';
import { handleSendMessage } from '../agent/agent-send-message.handler';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { WS_EVENT } from '@shared/ws-constants';
import { ProviderTrafficStoreService } from '../provider-traffic/provider-traffic-store.service';
import type { CommittedRequestState } from '../message-store/message-store.service';

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STORE_GENERATION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

@Controller('conversations')
@UseGuards(AgentAuthGuard)
export class ConversationsController {
  constructor(
    private readonly convManager: ConversationManagerService,
    private readonly sessionRegistry: SessionRegistryService,
    private readonly orchestrator: OrchestratorService,
    private readonly providerTrafficStore: ProviderTrafficStoreService,
    @Optional() private readonly checkpoints?: FileCheckpointsService,
  ) {}

  @Get()
  list(): (ConversationMeta & { waitingForInput?: boolean })[] {
    const waiting = this.orchestrator.waitingConversationIds();
    return this.convManager.list().map((meta) => ({
      ...meta,
      isProcessing: this.sessionRegistry.isConversationProcessing(meta.id),
      ...(waiting.has(meta.id) ? { waitingForInput: true } : {}),
    }));
  }

  @Post()
  create(
    @Body()
    body: {
      id?: string;
      conversationId?: string;
      conversation_id?: string;
      title?: string;
    },
  ): ConversationMeta {
    const requestedId =
      body?.id ?? body?.conversationId ?? body?.conversation_id;
    if (typeof requestedId === 'string' && requestedId.trim()) {
      try {
        return this.convManager.createWithId(requestedId, body?.title);
      } catch (err) {
        throw new BadRequestException(
          err instanceof Error ? err.message : 'invalid conversation id',
        );
      }
    }
    return this.convManager.create(body?.title);
  }

  @Patch(':id/title')
  setTitle(
    @Param('id') id: string,
    @Body() body: { title: string },
  ): { ok: boolean } {
    return { ok: this.convManager.setTitle(id, body.title) };
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() body: { title?: string },
  ): { ok: boolean } {
    if (!this.convManager.get(id)) {
      throw new NotFoundException('Conversation not found');
    }
    if (typeof body.title === 'string') {
      return { ok: this.convManager.setTitle(id, body.title) };
    }
    return { ok: true };
  }

  @Delete(':id')
  async delete(@Param('id') id: string): Promise<{ ok: boolean }> {
    if (this.sessionRegistry.sessionActions?.has(id)) throw new ConflictException('AGENT_BUSY');
    if (id === DEFAULT_CONVERSATION_ID || id === INBOX_CONVERSATION_ID) {
      return { ok: false };
    }
    if (!this.convManager.get(id)) {
      throw new NotFoundException('Conversation not found');
    }
    return {
      ok: await this.convManager.delete(id, () => {
        this.sessionRegistry.broadcast(WS_EVENT.CONVERSATION_DELETED, { id });
        this.checkpoints?.clear(id);
        this.sessionRegistry.destroyConversation(id);
      }),
    };
  }

  @Get(':id/messages')
  messages(
    @Param('id') id: string,
    @Query('limit') limit: unknown,
    @Query('before') before: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const pageQuery = parseMessagePageQuery(limit, before);
    const bundle = this.requireBundle(id);
    if (!pageQuery) {
      return enrichMessagesWithActivityUsage(
        bundle.messageStore.all(),
        bundle.activityStore.all(),
      );
    }
    const page = sliceMessagePage(bundle.messageStore.all(), pageQuery);
    if (!page) throw new NotFoundException('Message not found');
    reply.header('X-Has-More', String(page.hasMore));
    return enrichMessagesWithActivityUsage(
      page.messages,
      bundle.activityStore.all(),
    );
  }

  @Get(':id/activities')
  activities(@Param('id') id: string) {
    return this.requireBundle(id).activityStore.all();
  }

  @Get(':id/requests/:requestId')
  requestState(
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Query('storeGeneration') storeGeneration: unknown,
  ): CommittedRequestState {
    if (!REQUEST_ID_PATTERN.test(requestId)) {
      throw new BadRequestException('Invalid requestId');
    }
    if (typeof storeGeneration !== 'string' || !STORE_GENERATION_PATTERN.test(storeGeneration)) {
      throw new BadRequestException('storeGeneration must be a UUID');
    }
    const state = this.convManager.get(id)?.messageStore.getCommittedRequestState(
      requestId.toLowerCase(),
      storeGeneration,
      id,
    );
    if (!state) throw new NotFoundException('Request not found');
    return state;
  }

  @Get(':id/live')
  live(@Param('id') id: string) {
    this.requireBundle(id);
    return { ...this.sessionRegistry.liveConversationState(id), pendingPrompts: this.orchestrator.pendingPrompts(id) };
  }

  @Post(':id/prompts/:promptId/answer')
  @HttpCode(HttpStatus.OK)
  answerPrompt(@Param('id') id: string, @Param('promptId') promptId: string, @Body() body: import('@shared/types').PromptAnswer) {
    this.requireBundle(id);
    return this.orchestrator.answerPrompt(id, promptId, body);
  }

  @Get(':id/session-actions')
  sessionActions(@Param('id') id: string) {
    const source = this.requireBundle(id);
    if (id === INBOX_CONVERSATION_ID || source.meta.readonly || !source.messageStore.count() ||
        this.convManager.isRetiring(id) || this.sessionRegistry.sessionActions.has(id) ||
        this.sessionRegistry.reservedForConversation(id) || this.orchestrator.pendingPrompts(id).length) {
      return {fork: false, compact: false};
    }
    const strategy = this.sessionRegistry.strategyFor(id);
    const ready = !!strategy.sessionReady?.();
    return {
      fork: ready && !!strategy.forkSession && !!strategy.adoptSession,
      compact: ready && !!strategy.compactSession,
    };
  }

  @Post(':id/fork')
  fork(@Param('id') id: string) {
    return this.runSessionAction(id, 'fork');
  }

  @Post(':id/compact')
  @HttpCode(HttpStatus.OK)
  compact(@Param('id') id: string) {
    return this.runSessionAction(id, 'compact');
  }

  private async runSessionAction(id: string, action: 'fork' | 'compact') {
    const source = this.requireBundle(id);
    const registry = this.sessionRegistry;
    if (!this.sessionActions(id)[action]) throw new ConflictException('Session action unavailable');
    registry.sessionActions.add(id);
    let target: string | undefined;
    try {
      const strategy = registry.strategyFor(id);
      const model = this.orchestrator.effectiveModel();
      if (action === 'compact') {
        if (!strategy.compactSession) throw new Error('Unsupported provider');
        await strategy.compactSession(model);
        return {ok: true};
      }
      if (!strategy.forkSession) throw new Error('Unsupported provider');
      const nativeId = await strategy.forkSession(model);
      if (!nativeId || this.convManager.get(id) !== source || this.convManager.isRetiring(id)) {
        throw new Error('Source changed');
      }
      const meta = this.convManager.create(source.meta.title + ' (fork)');
      target = meta.id;
      registry.sessionActions.add(target);
      const destination = this.requireBundle(target);
      const fork = registry.strategyFor(target);
      if (!fork.adoptSession) throw new Error('Unsupported provider');
      fork.adoptSession(nativeId);
      // Request receipts and attribution belong to the source store only.
      const messages = structuredClone(source.messageStore.all());
      for (const message of messages) {
        delete message.apiRequest;
        delete message.replyRequestId;
      }
      await forkUploads(this.convManager.dataDirFor(id), this.convManager.dataDirFor(target), messages);
      destination.messageStore.hydrate(messages);
      destination.activityStore.hydrate(structuredClone(source.activityStore.all()));
      await Promise.all([destination.messageStore.flush(true), destination.activityStore.flush()]);
      registry.broadcast(WS_EVENT.CONVERSATIONS_UPDATED, {});
      return meta;
    } catch {
      if (target) {
        const failed = target;
        await this.convManager.delete(failed, () => registry.destroyConversation(failed));
      }
      throw new BadGatewayException('Provider session action failed');
    } finally {
      if (target) registry.sessionActions.delete(target);
      registry.sessionActions.delete(id);
    }
  }

  @Get(':id/provider-traffic')
  providerTraffic(@Param('id') id: string) {
    this.requireBundle(id);
    return this.providerTrafficStore.all(id);
  }

  @Post(':id/agent/send-message')
  async sendMessage(
    @Param('id') id: string,
    @Body() body: SendMessageDto,
  ): Promise<{ accepted: true; messageId: string; resolvedPolicy?: string }> {
    this.requireBundle(id);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text && !body.images?.length && !body.attachmentFilenames?.length) {
      throw new BadRequestException('text is required and must be non-empty');
    }
    const result = await this.orchestrator.sendMessageFromApi(
      text,
      id,
      body.images,
      body.attachmentFilenames,
      body.busyPolicy,
      body.requestId,
      body.storeGeneration,
      body.responseFormat,
    );
    return handleSendMessage(result);
  }

  @Post(':id/agent/interrupt')
  @HttpCode(HttpStatus.ACCEPTED)
  interrupt(
    @Param('id') id: string,
    @Body() _body: InterruptAgentDto,
  ): ReturnType<OrchestratorService['interruptFromApi']> {
    this.requireBundle(id);
    return this.orchestrator.interruptFromApi(id);
  }

  @Delete(':id/queue/:turnId')
  async removeQueuedTurn(
    @Param('id') id: string,
    @Param('turnId') turnId: string,
  ): Promise<{
    accepted: true;
    removed: boolean;
    conversationId?: string;
    queueCount?: number;
    messageId?: string;
  }> {
    this.requireBundle(id);
    return {
      accepted: true,
      ...(await this.orchestrator.removeQueuedTurnFromApi(id, turnId)),
    };
  }

  @Patch(':id/queue/:turnId')
  async updateQueuedTurn(
    @Param('id') id: string,
    @Param('turnId') turnId: string,
    @Body() body: { text?: string; policy?: 'queue' | 'steer' },
  ): Promise<{
    accepted: true;
    updated: boolean;
    conversationId?: string;
    queueCount?: number;
    messageId?: string;
  }> {
    this.requireBundle(id);
    return {
      accepted: true,
      ...(await this.orchestrator.updateQueuedTurnFromApi(id, turnId, body)),
    };
  }

  @Post(':id/queue/reorder')
  async reorderQueuedTurns(
    @Param('id') id: string,
    @Body() body: { turnIds?: string[]; turn_ids?: string[] },
  ): Promise<{
    accepted: true;
    reordered: boolean;
    conversationId?: string;
    queueCount?: number;
  }> {
    this.requireBundle(id);
    return {
      accepted: true,
      ...(await this.orchestrator.reorderQueuedTurnsFromApi(
        id,
        body.turnIds ?? body.turn_ids ?? [],
      )),
    };
  }

  private requireBundle(id: string): ConversationBundle {
    const bundle =
      id === DEFAULT_CONVERSATION_ID || id === INBOX_CONVERSATION_ID
        ? this.convManager.getOrCreate(id)
        : this.convManager.get(id);
    if (!bundle) throw new NotFoundException('Conversation not found');
    return bundle;
  }
}
