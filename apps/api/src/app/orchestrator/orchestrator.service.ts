import { ProviderUsageService } from '../provider-usage/provider-usage.service';
import type { ResponseFormat } from '@shared/response-format';
import { withGhWrapper } from '../github-token-refresh/github-git-credentials';
import {
  compileResponseFormat,
  assertStructuredOutputSupport,
  validateStructuredOutput,
  StructuredOutputError,
} from '../strategies/structured-output';
import { ConflictException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { exec } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isProviderAuthFailureMessage } from '@shared/provider-auth-errors';
import { ConfigService } from '../config/config.service';
import { ActivityStoreService } from '../activity-store/activity-store.service';
import {
  MessageStoreService,
  StoreGenerationChangedError,
  toPublicMessage,
  type PublicMessage,
  type StoredStoryEntry,
  type StoredMessage,
  type StoredApiRequest,
} from '../message-store/message-store.service';
import { FibeSyncService } from '../fibe-sync/fibe-sync.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';
import { AgentModeStoreService } from '../agent-mode/agent-mode.store.service';
import { createAgentModeTriggerStream, stripAgentModeTriggers } from '../agent-mode/agent-mode-trigger-stream';
import { stripLeadingModeMarkers, withoutAnnouncedMode } from '../agent-mode/announced-mode-marker';
import { isImageDataUrl, UploadsService } from '../uploads/uploads.service';
import type {
  AuthConnection,
  LogoutConnection,
  ThinkingStep,
  TokenUsage,
} from '../strategies/strategy.types';
import { INTERRUPTED_MESSAGE } from '../strategies/strategy.types';
import {
  AUTH_STATUS as AUTH_STATUS_VAL,
  ERROR_CODE,
  WS_ACTION,
  WS_EVENT,
} from '@shared/ws-constants';
import type { AgentModeValue } from '@shared/agent-mode.constants';

import { writeMcpConfig } from '../config/mcp-config-writer';

import { ChatPromptContextService } from './chat-prompt-context.service';
import {
  finishAgentStream,
  type FinishAgentStreamDeps,
} from './finish-agent-stream';
import { createStreamingCallbacks } from './orchestrator-streaming-callbacks';
import { GemmaRouterService } from '../gemma-router/gemma-router.service';
import { GemmaMcpToolsService } from '../gemma-router/gemma-mcp-tools.service';
import { LocalMcpService } from '../local-mcp/local-mcp.service';
import {
  SessionContext,
  type BusyPolicy,
  type QueuedAgentTurn,
} from './session-context';
import { SessionRegistryService } from './session-registry.service';
import {
  ConversationManagerService,
  DEFAULT_CONVERSATION_ID,
  INBOX_CONVERSATION_ID,
  type ConversationBundle,
} from '../conversation/conversation-manager.service';

export interface OutboundEvent {
  type: string;
  data: Record<string, unknown>;
}

type AgentControlAction = 'interrupt' | 'queue' | 'steer';

interface AgentControlResult {
  accepted: boolean;
  action: AgentControlAction;
  conversationId?: string;
  interrupted?: boolean;
  messageId?: string;
  resolvedPolicy?: string;
  queueCount?: number;
  error?: string;
  reason?: string;
}

type ControlTargetResolution =
  | { accepted: true; ctx: SessionContext }
  | { accepted: false; result: AgentControlResult };

type ApiSendResult = {
  accepted: boolean;
  messageId?: string;
  error?: string;
  reason?: string;
  conversationId?: string;
  resolvedPolicy?: string;
  queueCount?: number;
  executionState?: StoredApiRequest['state'];
  resolution?: 'started' | 'steered' | 'queued';
  fallbackReason?: string;
};

type RequestDelivery = {
  id: string;
  metadata: StoredApiRequest;
  store: MessageStoreService;
  generation: string;
  conversationId: string;
};
type ApiAdmission = RequestDelivery & { existing?: StoredMessage };
type QueuedReply = { owner: RequestDelivery; promoting?: boolean };

@Injectable()
export class OrchestratorService implements OnModuleInit {
  private readonly logger = new Logger(OrchestratorService.name);
  /** Shared auth state: if provider is authed, all sessions benefit. */
  private sharedIsAuthenticated = false;
  private readonly acceptedRequestIds = new Set<StoredApiRequest>();
  private readonly steeredRequests = new WeakMap<SessionContext, Set<RequestDelivery>>();
  private readonly queueOperations = new WeakSet<QueuedAgentTurn>();
  private readonly activeRuns = new WeakMap<SessionContext, { state?: 'completed' | 'failed' }>();
  private readonly nextQueuePositions = new WeakMap<MessageStoreService, number>();
  private readonly queuedReplies = new WeakMap<QueuedAgentTurn, QueuedReply>();
  private readonly rejectedReceipts = new Map<string, { fingerprint: string; outcome: ApiSendResult }>();
  private readonly requestAdmissions = new Map<string, { fingerprint: string; result: Promise<ApiSendResult> }>();
  /** Cached system prompt shared across all sessions. */
  private sharedSystemPromptFromFile: string | null = null;

  constructor(
    private readonly modelStore: ModelStoreService,
    private readonly effortStore: EffortStoreService,
    private readonly config: ConfigService,
    private readonly sessionRegistry: SessionRegistryService,
    private readonly uploadsService: UploadsService,
    private readonly fibeSync: FibeSyncService,
    private readonly chatPromptContext: ChatPromptContextService,
    private readonly gemmaRouter: GemmaRouterService,
    private readonly gemmaMcpTools: GemmaMcpToolsService,
    private readonly agentModeStore: AgentModeStoreService,
    private readonly localMcp: LocalMcpService,
    private readonly conversationManager: ConversationManagerService,
    @Optional() private readonly providerUsage?: ProviderUsageService,
  ) {}

  get providerUsageSnapshot() {
    return this.providerUsage?.getSnapshot() ?? null;
  }

  async onModuleInit(): Promise<void> {
    this.providerUsage?.subscribe((providerUsage) => {
      this.sessionRegistry.broadcast(WS_EVENT.PROVIDER_USAGE_UPDATED, { providerUsage });
      this.fibeSync.syncProviderUsage(providerUsage);
    });
    if (this.providerUsage) this.fibeSync.syncProviderUsage(this.providerUsageSnapshot);
    // Build the fibe-local entry here, where we already hold a reference to the
    // LocalMcpService and can use __dirname-based resolution without touching webpack.
    const localServer = this.localMcp.getServerLaunch();
    writeMcpConfig({
      'fibe-local': {
        command: localServer.command,
        args: localServer.args,
        env: {
          ...localServer.env,
        },
      },
    });
    if (!this.config.getSystemPrompt()) {
      const builtinPath = join(
        process.cwd(),
        'dist',
        'assets',
        'SYSTEM_PROMPT.md',
      );
      if (existsSync(builtinPath)) {
        try {
          this.sharedSystemPromptFromFile = await readFile(builtinPath, 'utf8');
        } catch {
          this.logger.warn('Failed to read built-in system prompt file');
        }
      }
    }

    this.localMcp.hasListener = id => id !== INBOX_CONVERSATION_ID &&
      this.sessionRegistry.connected().some(client => client.conversationId === id);
    this.localMcp.outbound$.subscribe((event) => {
      const data = event.data as Record<string, unknown>;
      const conversationId =
        typeof data.conversationId === 'string' ? data.conversationId : null;
      if (conversationId) {
        this.sessionRegistry.broadcastToConversation(
          conversationId,
          event.type,
          data,
        );
        if (event.type === WS_EVENT.ASK_USER_PROMPT ||
            event.type === WS_EVENT.CONFIRM_ACTION_PROMPT ||
            event.type === WS_EVENT.PROMPT_CLOSED) {
          // Other conversations need only a sidebar refresh, never prompt data.
          this.sessionRegistry.broadcast(WS_EVENT.CONVERSATIONS_UPDATED, {});
        }
      } else {
        this.sessionRegistry.broadcast(event.type, data);
      }
    });

    this.localMcp.registerModeAccessors(
      () => this.agentModeStore.get(),
      (mode) => this.setAgentMode(mode),
    );

    if (this.config.isGemmaRouterEnabled()) {
      void this.gemmaMcpTools.refresh();
    }

    const defaultBundle = this.conversationManager.getOrCreate(DEFAULT_CONVERSATION_ID);
    if (this.config.isFibeHydrateEnabled()) {
      try {
        const messagesContent = await this.fibeSync.hydrate('messages');
        if (messagesContent) {
          try {
            const parsed = JSON.parse(messagesContent);
            await defaultBundle.messageStore.mergeHydratedHistory(parsed);
          } catch (e) {
            this.logger.warn(`Failed to parse hydrated messages: ${e}`);
          }
        }

        const activityContent = await this.fibeSync.hydrate('activity');
        if (activityContent) {
          try {
            const parsed = JSON.parse(activityContent);
            defaultBundle.activityStore.mergeHydratedActivities(parsed);
            await defaultBundle.activityStore.flush();
          } catch (e) {
            this.logger.warn(`Failed to parse hydrated activity: ${e}`);
          }
        }
      } catch (err) {
        this.logger.error(`Error during hydration: ${err}`);
      }
    }
    for (const id of new Set([DEFAULT_CONVERSATION_ID, INBOX_CONVERSATION_ID, ...this.conversationManager.list().map(meta => meta.id)])) {
      try { this.conversationManager.get(id)?.messageStore.reconcileInterruptedPublication(); }
      catch (error) { this.logger.warn(`Could not reconcile delivery publication for ${id}: ${error}`); }
    }
    const interruptedTurns = await this.conversationManager.recoverInterruptedTurns();
    for (const conversationId of interruptedTurns) {
      const store = this.conversationManager.get(conversationId)?.messageStore;
      if (store) void this.fibeSync.syncMessages(() => JSON.stringify(store.all()), conversationId);
    }
    await this.recoverPendingApiRequests(true);
  }

  /** Re-admit only persisted turns that never crossed the provider-effect boundary. */
  async recoverPendingApiRequests(interrupted = false): Promise<void> {
    const records = this.apiRequestMessages();
    const blocked = new Set<string>();
    for (const { store, message, conversationId } of records) {
      const request = message.apiRequest;
      try {
        if (interrupted && request?.state === 'running' && request.storeGeneration && store.canAcceptDelivery(request.storeGeneration)) {
          await store.updateRequestState(message.id, 'outcome_unknown');
        }
      } catch (error) {
        blocked.add(conversationId);
        this.logger.warn(`Could not recover execution receipts in ${conversationId}: ${error}`);
      }
    }
    records.sort((a, b) => a.conversationId.localeCompare(b.conversationId) ||
      (a.message.apiRequest?.queueOrder ?? -1) - (b.message.apiRequest?.queueOrder ?? -1) ||
      a.message.created_at.localeCompare(b.message.created_at));
    for (const { store, message, conversationId } of records) {
      const request = message.apiRequest;
      if (request?.state !== 'pending' || !request.storeGeneration || blocked.has(conversationId)) continue;
      try {
        if (!store.canAcceptDelivery(request.storeGeneration)) continue;
        await this.sendMessageFromApi(request.text, conversationId, request.images,
          message.attachmentFilenames, request.busyPolicy, message.id, request.storeGeneration, request.responseFormat);
      } catch (error) {
        blocked.add(conversationId);
        this.logger.warn(`Could not re-admit pending work in ${conversationId}: ${error}`);
      }
    }
  }

  private apiRequestMessages(): Array<{ store: MessageStoreService; message: StoredMessage; conversationId: string }> {
    const ids = new Set([DEFAULT_CONVERSATION_ID, INBOX_CONVERSATION_ID, ...this.conversationManager.list().map((meta) => meta.id)]);
    return [...ids].flatMap((conversationId) => {
      const store = this.conversationManager.get(conversationId)?.messageStore;
      return store ? store.all().filter((message) => message.apiRequest).map((message) => ({ store, message, conversationId })) : [];
    });
  }

  /** Backward-compat: shared authentication flag for REST endpoint */
  get isAuthenticated(): boolean {
    return this.sharedIsAuthenticated;
  }
  set isAuthenticated(v: boolean) {
    this.sharedIsAuthenticated = v;
  }
  /** Backward-compat: true if ANY session is processing */
  get isProcessing(): boolean {
    return this.sessionRegistry.all().some((s) => s.isProcessing);
  }
  get queueCount(): number {
    return this.sessionRegistry
      .all()
      .reduce((sum, s) => sum + s.queuedTurns.length, 0);
  }
  get lastError(): string | null {
    const latest = this.sessionRegistry
      .all()
      .find(
        (s) => typeof s.lastError === 'string' && s.lastError.trim() !== '',
      );
    return latest?.lastError ?? null;
  }
  /** Backward-compat: default conversation message store (used by REST /messages endpoint). */
  get messages(): MessageStoreService {
    return this.conversationManager.getOrCreate(DEFAULT_CONVERSATION_ID).messageStore;
  }
  ensureStrategySettings(): void {
    /* no-op in multi-session mode */
  }

  /**
   * Returns per-conversation MessageStore + ActivityStore for the given session.
   * Session callbacks must never create a conversation after it was removed.
   */
  private stores(ctx: SessionContext): {
    messageStore: MessageStoreService;
    activityStore: ActivityStoreService;
  } {
    const bundle = this.conversationManager.get(ctx.conversationId);
    if (!bundle || ctx.destroyed) throw new StoreGenerationChangedError();
    return bundle;
  }

  private finishStreamDeps(ctx: SessionContext, bundle: ConversationBundle, owner?: RequestDelivery): FinishAgentStreamDeps {
    const { messageStore: fMsg, activityStore: fAct } = bundle;
    const bcast = (type: string, data?: Record<string, unknown>) =>
      this.sessionRegistry.broadcastToConversation(
        ctx.conversationId,
        type,
        data ?? {},
      );
    return {
      messageStore: fMsg,
      modelStore: this.modelStore,
      activityStore: fAct,
      fibeSync: this.fibeSync,
      send: bcast,
      getCurrentActivityId: () => ctx.currentActivityId,
      clearLastStreamUsage: () => {
        ctx.lastStreamUsage = undefined;
      },
      clearReasoningText: () => {
        ctx.reasoningTextAccumulated = '';
      },
      conversationId: ctx.conversationId,
      replyRequestId: owner?.store === fMsg && this.matchesReplyDelivery(ctx, owner) ? owner.id : undefined,
    };
  }

  private isCurrentStore(ctx: SessionContext, store: MessageStoreService, allowRetiring = false): boolean {
    return !ctx.destroyed && (allowRetiring || !this.conversationManager.isRetiring(ctx.conversationId)) &&
      this.conversationManager.get(ctx.conversationId)?.messageStore === store;
  }

  private matchesReplyDelivery(ctx: SessionContext, delivery: RequestDelivery): boolean {
    if (ctx.conversationId !== delivery.conversationId ||
        !this.isCurrentStore(ctx, delivery.store) ||
        delivery.store.getById(delivery.id)?.apiRequest !== delivery.metadata ||
        delivery.metadata.storeGeneration !== delivery.generation) return false;
    try {
      return delivery.store.matchesReplyScope(delivery.generation);
    } catch {
      return false;
    }
  }

  private async flushStores(ctx?: SessionContext): Promise<void> {
    const convStores = ctx ? this.stores(ctx) : this.conversationManager.getOrCreate(DEFAULT_CONVERSATION_ID);
    await Promise.all([
      convStores.messageStore.flush(),
      convStores.activityStore.flush(),
      this.modelStore.flush(),
      this.effortStore.flush(),
    ]);
  }

  /** Returns the resolved mode label, or null when invalid. */
  setAgentMode(mode: string): AgentModeValue | null {
    const resolved = this.agentModeStore.set(mode);
    if (!resolved) return null;
    this.sessionRegistry.broadcast(WS_EVENT.AGENT_MODE_UPDATED, {
      mode: resolved,
    });
    return resolved;
  }

  async handleClientMessage(
    ctx: SessionContext,
    msg: {
      action: string;
      code?: string;
      text?: string;
      model?: string;
      effort?: string;
      mode?: string;
      images?: string[];
      audio?: string;
      audioFilename?: string;
      attachmentFilenames?: string[];
      responseFormat?: ResponseFormat;
      busyPolicy?: BusyPolicy;
      story?: Array<{
        id: string;
        type: string;
        message: string;
        timestamp: string;
        details?: string;
      }>;
    },
  ): Promise<void> {
    if (ctx.destroyed || this.conversationManager.isRetiring(ctx.conversationId)) return;
    if (this.sessionRegistry.sessionActions?.has(ctx.conversationId) &&
        [WS_ACTION.SEND_CHAT_MESSAGE, WS_ACTION.QUEUE_MESSAGE, WS_ACTION.STEER_MESSAGE, WS_ACTION.RESET_CONVERSATION].some(action => action === msg.action)) {
      ctx.send(WS_EVENT.ERROR, { message: ERROR_CODE.AGENT_BUSY });
      return;
    }
    const handlers: Record<string, () => Promise<void> | void> = {
      [WS_ACTION.CHECK_AUTH_STATUS]: () => this.checkAndSendAuthStatus(ctx),
      [WS_ACTION.INITIATE_AUTH]: () => this.handleInitiateAuth(ctx),
      [WS_ACTION.SUBMIT_AUTH_CODE]: () =>
        this.handleSubmitAuthCode(ctx, msg.code ?? ''),
      [WS_ACTION.CANCEL_AUTH]: () => this.handleCancelAuth(ctx),
      [WS_ACTION.REAUTHENTICATE]: () => this.handleReauthenticate(ctx),
      [WS_ACTION.LOGOUT]: () => this.handleLogout(ctx),
      [WS_ACTION.REFRESH_PROVIDER_USAGE]: async () => {
        const before = this.providerUsageSnapshot;
        const providerUsage = await this.providerUsage?.refresh() ?? null;
        if (providerUsage === before) ctx.send(WS_EVENT.PROVIDER_USAGE_UPDATED, { providerUsage });
      },
      [WS_ACTION.SEND_CHAT_MESSAGE]: async () => {
        const processing = this.sessionRegistry.reservedForConversation(ctx.conversationId);
        if (processing) {
          await this.handleBusyMessage(processing, ctx, {
            text: msg.text ?? '',
            images: msg.images,
            audio: msg.audio,
            audioFilename: msg.audioFilename,
            attachmentFilenames: msg.attachmentFilenames,
            busyPolicy: msg.busyPolicy ?? 'queue',
            responseFormat: msg.responseFormat,
          });
        } else {
          await this.handleChatMessage(
            ctx,
            msg.text ?? '',
            msg.images,
            msg.audio,
            msg.audioFilename,
            msg.attachmentFilenames,
            msg.responseFormat,
          );
        }
      },
      [WS_ACTION.QUEUE_MESSAGE]: () =>
        this.handleControlMessage('queue', ctx, { text: msg.text ?? '', responseFormat: msg.responseFormat }),
      [WS_ACTION.STEER_MESSAGE]: () =>
        this.handleControlMessage('steer', ctx, { text: msg.text ?? '', responseFormat: msg.responseFormat }),
      [WS_ACTION.SUBMIT_STORY]: () =>
        this.handleSubmitStory(ctx, msg.story ?? []),
      [WS_ACTION.GET_MODEL]: () => this.handleGetModel(ctx),
      [WS_ACTION.SET_MODEL]: () => this.handleSetModel(ctx, msg.model ?? ''),
      [WS_ACTION.GET_EFFORT]: () => this.handleGetEffort(ctx),
      [WS_ACTION.SET_EFFORT]: () => this.handleSetEffort(ctx, msg.effort ?? ''),
      [WS_ACTION.INTERRUPT_AGENT]: () => this.handleInterruptControl(ctx),
      [WS_ACTION.SET_AGENT_MODE]: () => this.handleSetAgentMode(msg.mode ?? ''),
      [WS_ACTION.ANSWER_USER_QUESTION]: () =>
        this.handleAnswerUserQuestion(
          (msg as { promptId?: string }).promptId ?? (msg as { questionId?: string }).questionId ?? '',
          msg as import('@shared/types').PromptAnswer,
          ctx.conversationId,
        ),
      [WS_ACTION.CONFIRM_ACTION_RESPONSE]: () =>
        this.handleConfirmActionResponse(
          (msg as { promptId?: string }).promptId ?? (msg as { questionId?: string }).questionId ?? '',
          !!(msg as { confirmed?: boolean }).confirmed,
          ctx.conversationId,
        ),
      [WS_ACTION.RESET_CONVERSATION]: () => this.handleResetConversation(ctx),
    };

    const handler = handlers[msg.action];
    if (handler) {
      try {
        await handler();
      } catch (error) {
        if (error instanceof StructuredOutputError) {
          ctx.send(WS_EVENT.ERROR, { code: error.code, message: error.message });
          return;
        }
        if (!(error instanceof ConflictException) ||
          (msg.action !== WS_ACTION.ANSWER_USER_QUESTION && msg.action !== WS_ACTION.CONFIRM_ACTION_RESPONSE)) throw error;
        ctx.send(WS_EVENT.ERROR, { error: 'stale_prompt', statusCode: 409 });
      }
    } else {
      this.logger.warn(`Unknown action: ${msg.action}`);
    }
  }

  handleClientConnected(ctx: SessionContext): void {
    ctx.isAuthenticated = this.sharedIsAuthenticated;
    ctx.cachedSystemPromptFromFile = this.sharedSystemPromptFromFile;
    const anyProcessing = this.sessionRegistry
      .all()
      .some((s) => s.isProcessing);
    const isConversationProcessing =
      ctx.isProcessing ||
      this.sessionRegistry.isConversationProcessing(
        ctx.conversationId,
        ctx.sessionId,
      );
    const liveState = isConversationProcessing
      ? this.sessionRegistry.liveConversationState(ctx.conversationId)
      : null;
    ctx.send(WS_EVENT.AUTH_STATUS, {
      status: ctx.isAuthenticated
        ? AUTH_STATUS_VAL.AUTHENTICATED
        : AUTH_STATUS_VAL.UNAUTHENTICATED,
      isProcessing: isConversationProcessing,
      anyProcessing,
      startedAt: liveState?.startedAt ?? null,
    });
    if (ctx.sendActivitySnapshot) {
      ctx.send(WS_EVENT.ACTIVITY_SNAPSHOT, {
        activity: this.stores(ctx).activityStore.all(),
      });
    }
    ctx.send(WS_EVENT.AGENT_MODE_UPDATED, { mode: this.agentModeStore.get() });
    ctx.send(WS_EVENT.MODEL_UPDATED, { model: this.effectiveModel() });
    ctx.send(WS_EVENT.EFFORT_UPDATED, { effort: this.effectiveEffort() });
    if (this.providerUsage) ctx.send(WS_EVENT.PROVIDER_USAGE_UPDATED, { providerUsage: this.providerUsageSnapshot });
  }

  private async checkAndSendAuthStatus(ctx: SessionContext): Promise<void> {
    const authenticated = await ctx.strategy.checkAuthStatus();
    if (authenticated) this.providerUsage?.finishCredentialChange();
    this.sharedIsAuthenticated = authenticated;
    const sessions = this.sessionRegistry.all();
    const anyProcessing = sessions.some((s) => s.isProcessing);
    for (const s of sessions) {
      s.isAuthenticated = authenticated;
      const isConversationProcessing =
        s.isProcessing ||
        this.sessionRegistry.isConversationProcessing(
          s.conversationId,
          s.sessionId,
        );
      const liveState = isConversationProcessing
        ? this.sessionRegistry.liveConversationState(s.conversationId)
        : null;
      s.send(WS_EVENT.AUTH_STATUS, {
        status: authenticated
          ? AUTH_STATUS_VAL.AUTHENTICATED
          : AUTH_STATUS_VAL.UNAUTHENTICATED,
        isProcessing: isConversationProcessing,
        anyProcessing,
        startedAt: liveState?.startedAt ?? null,
      });
    }
  }

  private async handleInitiateAuth(ctx: SessionContext): Promise<void> {
    const currentlyAuthenticated = await ctx.strategy.checkAuthStatus();
    if (currentlyAuthenticated) {
      this.setAllSessionsAuthenticated(true);
      this.sessionRegistry.broadcast(WS_EVENT.AUTH_SUCCESS);
    } else {
      const connection = this.createAuthConnection(ctx);
      ctx.strategy.executeAuth(connection);
    }
  }

  private handleSubmitAuthCode(ctx: SessionContext, code: string): void {
    ctx.strategy.submitAuthCode(code);
  }

  private handleCancelAuth(ctx: SessionContext): void {
    ctx.strategy.cancelAuth();
    this.setAllSessionsAuthenticated(false);
    this.sessionRegistry.broadcast(WS_EVENT.AUTH_STATUS, {
      status: AUTH_STATUS_VAL.UNAUTHENTICATED,
      anyProcessing: false,
    });
  }

  private async handleReauthenticate(ctx: SessionContext): Promise<void> {
    ctx.strategy.cancelAuth();
    ctx.strategy.clearCredentials();
    this.providerUsage?.beginCredentialChange();
    this.setAllSessionsAuthenticated(false);
    this.sessionRegistry.broadcast(WS_EVENT.AUTH_STATUS, {
      status: AUTH_STATUS_VAL.UNAUTHENTICATED,
      anyProcessing: false,
    });
    const connection = this.createAuthConnection(ctx);
    ctx.strategy.executeAuth(connection);
  }

  private handleLogout(ctx: SessionContext): void {
    ctx.strategy.cancelAuth();
    this.providerUsage?.beginCredentialChange();
    this.setAllSessionsAuthenticated(false);
    for (const s of this.sessionRegistry.all()) s.isProcessing = false;
    this.sessionRegistry.broadcast(WS_EVENT.AUTH_STATUS, {
      status: AUTH_STATUS_VAL.UNAUTHENTICATED,
      anyProcessing: false,
    });
    const connection = this.createLogoutConnection(ctx);
    ctx.strategy.executeLogout(connection);
  }

  private setAllSessionsAuthenticated(authenticated: boolean): void {
    this.sharedIsAuthenticated = authenticated;
    for (const s of this.sessionRegistry.all())
      s.isAuthenticated = authenticated;
    if (authenticated) {
      this.providerUsage?.finishCredentialChange();
      void this.recoverPendingApiRequests().catch(() => this.logger.warn('Pending caller request recovery failed'));
    }
  }

  async sendMessageFromApi(
    text: string,
    conversationId?: string,
    images?: string[],
    attachmentFilenames?: string[],
    busyPolicy: BusyPolicy = 'reject',
    requestId?: string,
    storeGeneration?: string,
    responseFormat?: ResponseFormat,
  ): Promise<ApiSendResult> {
    try {
      compileResponseFormat(responseFormat);
    } catch (error) {
      if (error instanceof StructuredOutputError) return { accepted: false, error: error.code, reason: error.message };
      throw error;
    }
    if (!requestId) return this.sendApiMessage(text, conversationId, images, attachmentFilenames, busyPolicy, undefined, responseFormat);
    requestId = requestId.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return { accepted: false, error: 'Invalid requestId' };
    }
    const scope = this.resolveDeliveryScope(conversationId, false);
    if (!scope.accepted) return scope;
    const scopedStore = this.conversationManager.get(scope.conversationId)?.messageStore;
    if (!storeGeneration || !scopedStore?.canAcceptDelivery(storeGeneration)) {
      return { accepted: false, messageId: requestId, error: 'STORE_GENERATION_CHANGED' };
    }
    if (scopedStore.wasRequestCancelled(requestId)) return { accepted: false, error: 'REQUEST_OUTCOME_UNKNOWN' };
    conversationId = scope.conversationId;
    const fingerprint = createHash('sha256').update(JSON.stringify([
      text.trim(), conversationId?.trim() || null, images ?? [], attachmentFilenames ?? [], busyPolicy,
      ...(responseFormat ? [responseFormat] : []),
    ])).digest('hex');
    const rejected = this.rejectedReceipts.get(requestId);
    if (rejected) return rejected.fingerprint === fingerprint ? { ...rejected.outcome } : { accepted: false, error: 'REQUEST_ID_CONFLICT' };
    const inFlight = this.requestAdmissions.get(requestId);
    if (inFlight) return inFlight.fingerprint === fingerprint ? inFlight.result : { accepted: false, error: 'REQUEST_ID_CONFLICT' };
    const existing = this.apiRequestMessages().find(({ message }) => message.id === requestId);
    if (existing) {
      const request = existing.message.apiRequest;
      if (!request) return { accepted: false, error: 'REQUEST_ID_CONFLICT' };
      if (request.fingerprint !== fingerprint) return { accepted: false, error: 'REQUEST_ID_CONFLICT' };
      if (request.storeGeneration !== storeGeneration) return { accepted: false, messageId: requestId, error: 'REQUEST_OUTCOME_UNKNOWN' };
      if (request.state === 'outcome_unknown') return {
        accepted: false, messageId: requestId, error: 'REQUEST_OUTCOME_UNKNOWN',
        conversationId: existing.conversationId, executionState: request.state,
      };
      if (request.outcome && (request.state !== 'pending' || this.acceptedRequestIds.has(request))) return { ...request.outcome, executionState: request.state };
      if (request.state !== 'pending' || this.acceptedRequestIds.has(request)) {
        return { accepted: true, messageId: requestId, conversationId: existing.conversationId, executionState: request.state };
      }
    }
    const metadata = existing?.message.apiRequest ?? {
      storeGeneration,
      fingerprint, text: text.trim(), conversationId: conversationId?.trim() || undefined, busyPolicy,
      images, responseFormat, queueOrder: -1, state: 'pending' as const,
    };
    const id = requestId;
    const result = Promise.resolve().then(async (): Promise<ApiSendResult> => {
      try {
        const outcome = await this.sendApiMessage(metadata.queuedText ?? text, existing?.conversationId ?? conversationId, images, attachmentFilenames,
          metadata.queuedFallback ? 'queue' : metadata.queuedPolicy ?? busyPolicy,
          { id, metadata, existing: existing?.message, store: scopedStore, generation: storeGeneration, conversationId }, responseFormat);
        if (outcome.accepted) {
          if (metadata.state === 'pending') this.acceptedRequestIds.add(metadata);
          const receipt = metadata.outcome ?? { ...outcome, executionState: metadata.state };
          if (scopedStore.getById(id)?.apiRequest !== metadata || !scopedStore.canAcceptDelivery(storeGeneration)) throw new StoreGenerationChangedError();
          await scopedStore.saveRequestOutcome(id, receipt);
          return { ...receipt, executionState: metadata.state };
        }
        if (outcome.error === 'text is required and must be non-empty' || outcome.error === 'Uploaded file not found') {
          this.rejectedReceipts.set(id, { fingerprint, outcome });
          if (this.rejectedReceipts.size > 1000) this.rejectedReceipts.delete(this.rejectedReceipts.keys().next().value!);
        }
        return outcome;
      } catch (error) {
        if (error instanceof StoreGenerationChangedError) return { accepted: false, messageId: id, error: 'STORE_GENERATION_CHANGED' };
        throw error;
      } finally {
        this.requestAdmissions.delete(id);
      }
    });
    this.requestAdmissions.set(id, { fingerprint, result });
    return result;
  }

  /** Resolve once before the caller pins its receipt; ordinary status never calls this. */
  resolveDeliveryScope(conversationId?: string, createGeneration = true):
    { accepted: true; conversationId: string; storeGeneration?: string } | { accepted: false; error: string } {
    let target = conversationId?.trim();
    if (!target) {
      const active = this.processingSessions();
      if (active.length > 1) return { accepted: false, error: 'Multiple active agent runs; provide conversationId.' };
      target = active[0]?.conversationId ?? INBOX_CONVERSATION_ID;
    }
    const stores = this.conversationManager.get(target);
    if (!stores || this.conversationManager.isRetiring(target)) return { accepted: false, error: 'Conversation not found' };
    return { accepted: true, conversationId: target, ...(createGeneration ? { storeGeneration: stores.messageStore.deliveryGeneration() } : {}) };
  }

  private async sendApiMessage(
    text: string,
    conversationId?: string,
    images?: string[],
    attachmentFilenames?: string[],
    busyPolicy: BusyPolicy = 'reject',
    admission?: ApiAdmission,
    responseFormat?: ResponseFormat,
  ): Promise<ApiSendResult> {
    if (!text.trim() && !images?.length && !attachmentFilenames?.length) {
      return { accepted: false, error: 'text is required and must be non-empty' };
    }
    if (!text.trim() && (images?.length || attachmentFilenames?.length)) {
      const scope = this.resolveDeliveryScope(conversationId, false);
      if (!scope.accepted) return scope;
      const exists = (filename: string) => !!this.uploadsService.getPath(filename, scope.conversationId);
      if (images?.some(image => !isImageDataUrl(image) && !exists(image)) ||
          attachmentFilenames?.some(filename => !exists(filename))) {
        return { accepted: false, error: 'Uploaded file not found' };
      }
    }
    const requestedConversationId = conversationId?.trim();
    const busyResult = this.routeBusyApiMessage(
      text, requestedConversationId, images, attachmentFilenames, busyPolicy, admission, responseFormat,
    );
    if (busyResult) return busyResult;

    const targetConversationId = requestedConversationId || INBOX_CONVERSATION_ID;
    if (!this.conversationManager.get(targetConversationId)) {
      return { accepted: false, error: 'Conversation not found' };
    }

    let ctx = this.findIdleSession(targetConversationId);
    if (!ctx) {
      ctx = this.sessionRegistry.create(targetConversationId, false);
    }
    try {
      assertStructuredOutputSupport(ctx.strategy, responseFormat);
    } catch (error) {
      if (error instanceof StructuredOutputError) return { accepted: false, error: error.code, reason: error.message };
      throw error;
    }
    await this.checkAndSendAuthStatus(ctx);
    if (!ctx.isAuthenticated)
      return { accepted: false, error: ERROR_CODE.NEED_AUTH };
    // Authentication yields: another REST or WebSocket request may have claimed
    // this conversation in the meantime. Recheck before reserving the session.
    const busyAfterAuth = this.routeBusyApiMessage(
      text, requestedConversationId, images, attachmentFilenames, busyPolicy, admission, responseFormat,
    );
    if (busyAfterAuth) return busyAfterAuth;
    ctx.isProcessing = true;
    ctx.activeResponseFormat = responseFormat;
    let prepared: Awaited<ReturnType<OrchestratorService['addUserMessageAndEmit']>>;
    try {
      prepared = await this.addUserMessageAndEmit(
        ctx, text, images, undefined, undefined, attachmentFilenames, admission,
      );
    } catch (error) {
      ctx.isProcessing = false;
      ctx.activeResponseFormat = undefined;
      // A queue request may have arrived during preparation. Preserve that turn
      // and let it run after releasing this failed request's reservation.
      void this.drainQueuedTurns(ctx).catch((err) =>
        this.logger.warn('REST queued-message recovery failed', err),
      );
      throw error;
    }
    const { messageId, text: _text, imageUrls: urls, audioFilename: af, attachmentFilenames: att } = prepared;
    void this.runAgentResponse(ctx, _text, urls, af, att, admission?.id, responseFormat, admission)
      .then(() => this.drainQueuedTurns(ctx))
      .catch((err) =>
        this.logger.warn('REST send-message agent run failed', err),
      );
    return { accepted: true, messageId, conversationId: ctx.conversationId, resolution: 'started' };
  }

  /** Synchronous idle inspection; only an already-busy route returns a promise. */
  private routeBusyApiMessage(
    text: string,
    requestedConversationId: string | undefined,
    images: string[] | undefined,
    attachmentFilenames: string[] | undefined,
    busyPolicy: BusyPolicy,
    admission?: ApiAdmission,
    responseFormat?: ResponseFormat,
  ): ReturnType<OrchestratorService['sendMessageFromApi']> | null {
    const activeProcessing = this.processingSessions();
    let processing: SessionContext | undefined;
    if (requestedConversationId) {
      if (!this.conversationManager.get(requestedConversationId) || this.conversationManager.isRetiring(requestedConversationId)) {
        return Promise.resolve({ accepted: false, error: 'Conversation not found' });
      }
      if (this.sessionRegistry.sessionActions?.has(requestedConversationId)) {
        return Promise.resolve({ accepted: false, error: ERROR_CODE.AGENT_BUSY });
      }
      processing = this.sessionRegistry.reservedForConversation(requestedConversationId);
    } else if ((busyPolicy === 'queue' || busyPolicy === 'steer') && activeProcessing.length > 0) {
      const resolution = this.resolveControlTarget(requestedConversationId, busyPolicy);
      if (!resolution.accepted) {
        return Promise.resolve(this.controlFailureForSendMessage(resolution.result));
      }
      processing = resolution.ctx;
    } else if (!requestedConversationId && activeProcessing.length > 0) {
      const onlyActive = activeProcessing.length === 1 ? activeProcessing[0] : undefined;
      return Promise.resolve({
        accepted: false,
        error: ERROR_CODE.AGENT_BUSY,
        reason: onlyActive
          ? 'Agent run is active; provide conversationId or a queue/steer busyPolicy.'
          : 'Multiple active agent runs; provide conversationId.',
        ...(onlyActive ? { conversationId: onlyActive.conversationId } : {}),
      });
    } else {
      const targetConversationId = requestedConversationId || INBOX_CONVERSATION_ID;
      if (!this.conversationManager.get(targetConversationId)) {
        return Promise.resolve({ accepted: false, error: 'Conversation not found' });
      }
      processing = this.sessionRegistry.reservedForConversation(targetConversationId);
    }
    if (!processing) return null;
    const target = processing;
    return this.acceptBusyMessage(target, target, {
      text, images, attachmentFilenames, busyPolicy, admission, responseFormat,
    }).then((result) => ({
      ...result,
      conversationId: target.conversationId,
      queueCount: target.queuedTurns.length,
    }));
  }

  private interruptSession(ctx: SessionContext): void {
    if (ctx.cliAbort) ctx.cliAbort.abort();
    else ctx.strategy.interruptAgent?.();
  }

  interruptFromApi(conversationId?: string): AgentControlResult {
    const resolution = this.resolveControlTarget(
      conversationId?.trim(),
      'interrupt',
    );
    if (!resolution.accepted) {
      return { ...resolution.result, interrupted: false };
    }

    this.interruptSession(resolution.ctx);
    return {
      accepted: true,
      action: 'interrupt',
      interrupted: true,
      conversationId: resolution.ctx.conversationId,
    };
  }

  async removeQueuedTurnFromApi(
    conversationId: string | undefined,
    turnId: string,
  ): Promise<{
    removed: boolean;
    conversationId?: string;
    queueCount?: number;
    messageId?: string;
  }> {
    const normalizedTurnId = turnId.trim();
    if (!normalizedTurnId) return { removed: false };

    const targetConversationId = conversationId?.trim();
    const ctx = targetConversationId
      ? this.sessionRegistry.processingForConversation(targetConversationId)
      : this.sessionRegistry
          .all()
          .find(
            (session) => session.isProcessing && session.queuedTurns.length > 0,
          );
    if (!ctx) return { removed: false };

    const numericIndex = Number.parseInt(normalizedTurnId, 10);
    const index = ctx.queuedTurns.findIndex(
      (turn, candidateIndex) =>
        turn.id === normalizedTurnId ||
        (!Number.isNaN(numericIndex) &&
          String(numericIndex) === normalizedTurnId &&
          candidateIndex === numericIndex),
    );
    if (index < 0)
      return {
        removed: false,
        conversationId: ctx.conversationId,
        queueCount: ctx.queuedTurns.length,
      };

    const removed = ctx.queuedTurns[index];
    const { messageStore } = this.stores(ctx);
    if (!this.isCurrentStore(ctx, messageStore) || this.queueOperations.has(removed)) {
      return { removed: false, conversationId: ctx.conversationId, queueCount: ctx.queuedTurns.length };
    }
    this.queueOperations.add(removed);
    try {
      const request = messageStore.getById(removed.messageId)?.apiRequest;
      if (request) {
        if (!await messageStore.cancelQueuedRequest(removed.messageId)) {
          return { removed: false, conversationId: ctx.conversationId, queueCount: ctx.queuedTurns.length };
        }
        this.acceptedRequestIds.delete(request);
      } else {
        messageStore.removeById(removed.messageId);
      }
      ctx.queuedTurns = ctx.queuedTurns.filter(turn => turn !== removed);
      this.emitQueueUpdate(ctx, removed.messageId);
      return { removed: true, conversationId: ctx.conversationId, queueCount: ctx.queuedTurns.length, messageId: removed.messageId };
    } finally {
      this.queueOperations.delete(removed);
      this.scheduleQueueDrain(ctx);
    }
  }

  async updateQueuedTurnFromApi(
    conversationId: string | undefined,
    turnId: string,
    payload: { text?: string; policy?: Exclude<BusyPolicy, 'reject'> },
  ): Promise<{
    updated: boolean;
    conversationId?: string;
    queueCount?: number;
    messageId?: string;
  }> {
    const normalizedTurnId = turnId.trim();
    if (!normalizedTurnId) return { updated: false };

    const targetConversationId = conversationId?.trim();
    const ctx = targetConversationId
      ? this.sessionRegistry.processingForConversation(targetConversationId)
      : this.sessionRegistry
          .all()
          .find(
            (session) => session.isProcessing && session.queuedTurns.length > 0,
          );
    if (!ctx) return { updated: false };

    const turn = this.findQueuedTurn(ctx, normalizedTurnId);
    if (!turn)
      return {
        updated: false,
        conversationId: ctx.conversationId,
        queueCount: ctx.queuedTurns.length,
      };

    const { messageStore } = this.stores(ctx);
    if (!this.isCurrentStore(ctx, messageStore) || this.queueOperations.has(turn)) return { updated: false };
    this.queueOperations.add(turn);
    try {
      const nextText = payload.text?.trim() || turn.displayText || turn.text;
      const delivery = this.requestDelivery(ctx, turn.messageId, messageStore);
      const requestedPolicy = payload.policy ?? turn.policy;
      const policy = requestedPolicy === 'steer' && delivery && (turn.responseFormat || ctx.activeResponseFormat) ? 'queue' : requestedPolicy;
      if (delivery) await messageStore.saveQueuedRequest(turn.messageId, nextText, policy, !!delivery.metadata.queuedFallback);
      else if (payload.text?.trim()) messageStore.updateBody(turn.messageId, nextText);
      if (!this.isCurrentStore(ctx, messageStore)) return { updated: false };
      const promote = policy === 'steer' && turn.policy !== 'steer';
      turn.text = nextText;
      turn.displayText = nextText;
      turn.policy = policy;
      if (promote && ctx.isProcessing && ctx.strategy.steerAgent && nextText &&
          (!(turn.imageUrls.length || turn.attachmentFilenames?.length || turn.audioFilename) || ctx.strategy.supportsSteerContent)) {
        const run = this.activeRuns.get(ctx);
        const steerText = (turn.imageUrls.length || turn.attachmentFilenames?.length || turn.audioFilename)
          ? await this.chatPromptContext.buildFullPrompt(nextText, turn.imageUrls, turn.audioFilename, turn.attachmentFilenames, undefined, ctx.conversationId)
          : nextText;
        if (this.isCurrentStore(ctx, messageStore) && ctx.isProcessing && this.activeRuns.get(ctx) === run) {
          if (delivery) await messageStore.updateRequestState(turn.messageId, 'running');
          const outcome = this.isCurrentStore(ctx, messageStore) && ctx.isProcessing && this.activeRuns.get(ctx) === run
            ? await ctx.strategy.steerAgent(steerText, false, !!delivery) : undefined;
          if (outcome === 'outcome_unknown' && delivery) {
            const retirement = this.conversationManager.waitForRetirement(ctx.conversationId);
            if (retirement) await retirement;
            if (this.matchesReplyDelivery(ctx, delivery)) await messageStore.updateRequestState(turn.messageId, 'outcome_unknown');
            ctx.queuedTurns = ctx.queuedTurns.filter(queued => queued !== turn);
          } else if (outcome === 'handled') {
            if (delivery) await this.settleHandledSteer(ctx, delivery, run);
            ctx.queuedTurns = ctx.queuedTurns.filter(queued => queued !== turn);
          } else if (delivery && this.isCurrentStore(ctx, messageStore)) {
            await messageStore.saveQueuedRequest(turn.messageId, nextText, policy, true);
            const reply = this.queuedReplies.get(turn);
            if (reply) reply.promoting = true;
          }
        }
      }
      this.emitQueueUpdate(ctx);
      return { updated: true, conversationId: ctx.conversationId, queueCount: ctx.queuedTurns.length, messageId: turn.messageId };
    } finally {
      this.queueOperations.delete(turn);
      this.scheduleQueueDrain(ctx);
    }
  }

  async reorderQueuedTurnsFromApi(
    conversationId: string | undefined,
    turnIds: string[],
  ): Promise<{ reordered: boolean; conversationId?: string; queueCount?: number }> {
    const targetConversationId = conversationId?.trim();
    const ctx = targetConversationId
      ? this.sessionRegistry.processingForConversation(targetConversationId)
      : this.sessionRegistry
          .all()
          .find(
            (session) => session.isProcessing && session.queuedTurns.length > 0,
          );
    if (!ctx) return { reordered: false };

    const byId = new Map<string, QueuedAgentTurn>(
      ctx.queuedTurns.map((turn, index) => [turn.id || String(index), turn]),
    );
    const used = new Set<string>();
    const ordered = turnIds
      .map((id) => {
        const turn = byId.get(id);
        if (turn?.identified && used.has(id)) return undefined;
        if (turn) used.add(id);
        return turn;
      })
      .filter((turn): turn is QueuedAgentTurn => Boolean(turn));
    const rest = ctx.queuedTurns.filter(
      (turn, index) => !used.has(turn.id || String(index)),
    );
    const reordered = [...ordered, ...rest];
    if (reordered.some(turn => this.queueOperations.has(turn))) return { reordered: false };
    for (const turn of reordered) this.queueOperations.add(turn);
    try {
      const { messageStore } = this.stores(ctx);
      if (!this.isCurrentStore(ctx, messageStore)) return { reordered: false };
      await messageStore.saveQueueOrder(reordered.map(turn => turn.messageId));
      if (!this.isCurrentStore(ctx, messageStore)) return { reordered: false };
      const original = new Set(reordered);
      ctx.queuedTurns = [...reordered, ...ctx.queuedTurns.filter(turn => !original.has(turn))];
      this.emitQueueUpdate(ctx);
      return { reordered: true, conversationId: ctx.conversationId, queueCount: ctx.queuedTurns.length };
    } finally {
      for (const turn of reordered) this.queueOperations.delete(turn);
      this.scheduleQueueDrain(ctx);
    }
  }

  private findQueuedTurn(
    ctx: SessionContext,
    turnId: string,
  ): QueuedAgentTurn | undefined {
    const numericIndex = Number.parseInt(turnId, 10);
    return ctx.queuedTurns.find(
      (turn, candidateIndex) =>
        turn.id === turnId ||
        (!Number.isNaN(numericIndex) &&
          String(numericIndex) === turnId &&
          candidateIndex === numericIndex),
    );
  }

  private processingSessions(): SessionContext[] {
    return this.sessionRegistry.all().filter((session) => session.isProcessing);
  }

  private resolveControlTarget(
    conversationId: string | undefined,
    action: AgentControlAction,
  ): ControlTargetResolution {
    const targetConversationId = conversationId?.trim();
    if (targetConversationId) {
      const ctx = action === 'interrupt'
        ? this.sessionRegistry.processingForConversation(targetConversationId)
        : this.sessionRegistry.reservedForConversation(targetConversationId);
      if (ctx) return { accepted: true, ctx };

      if (!this.conversationManager.get(targetConversationId)) {
        return {
          accepted: false,
          result: {
            accepted: false,
            action,
            conversationId: targetConversationId,
            error: 'Conversation not found',
            reason: 'Conversation not found',
          },
        };
      }
      const reason = `No active agent run for conversation ${targetConversationId}.`;
      return {
        accepted: false,
        result: {
          accepted: false,
          action,
          conversationId: targetConversationId,
          error: ERROR_CODE.AGENT_BUSY,
          reason,
        },
      };
    }

    const active = this.processingSessions();
    const onlyActive = active[0];
    if (active.length === 1 && onlyActive)
      return { accepted: true, ctx: onlyActive };
    const reason =
      active.length === 0
        ? 'No active agent run.'
        : 'Multiple active agent runs; provide conversationId.';
    return {
      accepted: false,
      result: {
        accepted: false,
        action,
        error: ERROR_CODE.AGENT_BUSY,
        reason,
      },
    };
  }

  private controlFailureForSendMessage(result: AgentControlResult): {
    accepted: false;
    error: string;
    reason: string;
    conversationId?: string;
  } {
    return {
      accepted: false,
      error: result.error ?? ERROR_CODE.AGENT_BUSY,
      reason: result.reason ?? result.error ?? ERROR_CODE.AGENT_BUSY,
      ...(result.conversationId
        ? { conversationId: result.conversationId }
        : {}),
    };
  }

  private emitControlResult(
    requesterCtx: SessionContext,
    result: AgentControlResult,
  ): void {
    requesterCtx.send(
      WS_EVENT.CONTROL_RESULT,
      result as unknown as Record<string, unknown>,
    );
    if (!result.accepted) {
      requesterCtx.send(WS_EVENT.ERROR, {
        message: result.reason ?? result.error ?? ERROR_CODE.AGENT_BUSY,
        ...(result.error?.startsWith('STRUCTURED_OUTPUT_') || result.error === 'INVALID_RESPONSE_FORMAT' ? { code: result.error } : {}),
      });
    }
  }

  private handleInterruptControl(requesterCtx: SessionContext): void {
    const resolution = this.resolveControlTarget(
      requesterCtx.conversationId,
      'interrupt',
    );
    if (!resolution.accepted) {
      this.emitControlResult(requesterCtx, {
        ...resolution.result,
        interrupted: false,
      });
      return;
    }

    this.interruptSession(resolution.ctx);
    this.emitControlResult(requesterCtx, {
      accepted: true,
      action: 'interrupt',
      interrupted: true,
      conversationId: resolution.ctx.conversationId,
    });
  }

  private async handleControlMessage(
    action: Exclude<AgentControlAction, 'interrupt'>,
    requesterCtx: SessionContext,
    payload: {
      text: string;
      images?: string[];
      audio?: string;
      audioFilename?: string;
      attachmentFilenames?: string[];
      responseFormat?: ResponseFormat;
    },
  ): Promise<void> {
    const resolution = this.resolveControlTarget(
      requesterCtx.conversationId,
      action,
    );
    if (!resolution.accepted) {
      this.emitControlResult(requesterCtx, resolution.result);
      return;
    }

    const result = await this.acceptBusyMessage(resolution.ctx, requesterCtx, {
      ...payload,
      busyPolicy: action,
    });
    this.emitControlResult(requesterCtx, {
      accepted: result.accepted,
      action,
      conversationId: resolution.ctx.conversationId,
      messageId: result.messageId,
      resolvedPolicy: result.resolvedPolicy,
      queueCount: resolution.ctx.queuedTurns.length,
      error: result.error,
      reason: result.reason ?? result.error,
    });
  }

  /**
   * Find an idle session. When a conversationId is supplied, a session already
   * bound to that conversation is preferred to maintain context continuity.
   */
  private findIdleSession(conversationId?: string): SessionContext | undefined {
    const sessions = this.sessionRegistry.all();
    if (conversationId)
      return sessions.find(
        (s) => s.conversationId === conversationId && !s.isProcessing,
      );
    return sessions.find((s) => !s.isProcessing);
  }

  private async addUserMessageAndEmit(
    ctx: SessionContext,
    text: string,
    images?: string[],
    audio?: string,
    audioFilenameFromClient?: string,
    attachmentFilenames?: string[],
    admission?: ApiAdmission,
  ): Promise<{
    messageId: string;
    text: string;
    imageUrls: string[];
    audioFilename: string | null;
    attachmentFilenames: string[] | undefined;
  }> {
    const { messageStore: ctxMsgStore } = this.stores(ctx);
    const check = () => {
      if (!this.isCurrentStore(ctx, ctxMsgStore) || (admission && admission.store !== ctxMsgStore)) {
        throw new StoreGenerationChangedError();
      }
    };
    check();
    const imageUrls: string[] = admission?.existing?.imageUrls ?? [];
    if (!admission?.existing && images?.length) {
      for (const dataUrl of images) {
        check();
        try {
          imageUrls.push(
            await this.uploadsService.saveImage(dataUrl, ctx.conversationId),
          );
        } catch {
          this.logger.warn('Failed to save one image, skipping');
        }
      }
    }
    let audioFilename: string | null = audioFilenameFromClient ?? null;
    if (!audioFilename && audio) {
      check();
      try {
        audioFilename = await this.uploadsService.saveAudio(
          audio,
          ctx.conversationId,
        );
      } catch {
        this.logger.warn('Failed to save voice recording, skipping');
      }
    }
    check();
    if (admission) ctxMsgStore.assertGeneration(admission.metadata.storeGeneration);
    const userMessage = admission?.existing ?? ctxMsgStore.add(
      'user',
      text,
      imageUrls.length ? imageUrls : undefined,
      undefined,
      attachmentFilenames?.length ? attachmentFilenames : undefined,
      admission,
      [
        ...imageUrls.map(filename => this.uploadsService.getAttachmentMetadata(filename, ctx.conversationId, 'image')),
        ...(attachmentFilenames ?? []).map(filename => this.uploadsService.getAttachmentMetadata(filename, ctx.conversationId, 'document')),
      ],
    );
    try {
      if (admission) await ctxMsgStore.flushRequestAdmission(admission.generation);
      else await ctxMsgStore.flush();
      check();
      if (admission) {
        ctxMsgStore.assertGeneration(admission.metadata.storeGeneration);
        if (ctxMsgStore.getById(userMessage.id) !== userMessage) throw new StoreGenerationChangedError();
      }
    } catch (error) {
      if (admission && !admission.existing) ctxMsgStore.removeById(userMessage.id, false);
      throw error;
    }
    void this.fibeSync.syncMessages(
      () => JSON.stringify(ctxMsgStore.all()),
      ctx.conversationId,
    );
    const publicUserMessage: PublicMessage = admission ? toPublicMessage(userMessage) : userMessage;
    this.sessionRegistry.broadcastToConversation(
      ctx.conversationId,
      WS_EVENT.MESSAGE,
      publicUserMessage,
    );
    this.conversationManager.touch(ctx.conversationId);
    return {
      messageId: userMessage.id,
      text: userMessage.body,
      imageUrls,
      audioFilename,
      attachmentFilenames,
    };
  }

  private async runAgentResponse(
    ctx: SessionContext,
    text: string,
    imageUrls: string[],
    audioFilename: string | null,
    attachmentFilenames?: string[],
    requestMessageId?: string,
    responseFormat?: ResponseFormat,
    owner?: RequestDelivery,
    replyEligible = !owner?.metadata.queuedFallback,
  ): Promise<void> {
    const bundle = this.conversationManager.get(ctx.conversationId);
    const retirement = () => this.conversationManager.waitForRetirement(ctx.conversationId);
    const initialRetirement = retirement();
    if (initialRetirement) await initialRetirement;
    if (!bundle || !this.isCurrentStore(ctx, bundle.messageStore)) {
      ctx.isProcessing = false;
      ctx.activeResponseFormat = undefined;
      return;
    }
    const { messageStore: requestStore, activityStore } = bundle;
    const primary = owner ?? (requestMessageId ? this.requestDelivery(ctx, requestMessageId, requestStore) : undefined);
    const isCurrent = () => this.isCurrentStore(ctx, requestStore, true) &&
      (!primary || (primary.store === requestStore && requestStore.getById(primary.id)?.apiRequest === primary.metadata &&
        primary.metadata.storeGeneration === primary.generation && requestStore.matchesGeneration(primary.generation)));
    const run: { state?: 'completed' | 'failed' } = {};
    this.activeRuns.set(ctx, run);
    let streamEnd: Record<string, unknown> | undefined;
    const finishDeps = () => {
      const deps = this.finishStreamDeps(ctx, bundle, replyEligible ? primary : undefined);
      return { ...deps, send: (type: string, data?: Record<string, unknown>) => {
        if (type === WS_EVENT.STREAM_END) streamEnd = data ?? {};
        else if (isCurrent()) deps.send(type, data);
      } };
    };
    // Failure here leaves a recoverable pending turn and prevents every provider effect.
    if (requestMessageId && requestStore) {
      try {
        if (!primary || primary.metadata.state !== 'pending' || !isCurrent() || !requestStore.canAcceptDelivery(primary.generation)) throw new StoreGenerationChangedError();
        await requestStore.updateRequestState(requestMessageId, 'running');
        this.acceptedRequestIds.delete(primary.metadata);
      } catch (error) {
        ctx.isProcessing = false;
        ctx.activeResponseFormat = undefined;
        if (primary) this.acceptedRequestIds.delete(primary.metadata);
        this.activeRuns.delete(ctx);
        throw error;
      }
    }
    const sendRunError = (data: Record<string, unknown>) => {
      if (responseFormat) {
        this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.ERROR, data);
      } else {
        ctx.send(WS_EVENT.ERROR, data);
      }
    };
    const usageGeneration = this.providerUsage?.getGeneration();
    let requestState: 'completed' | 'failed' = 'completed';
    let replyMessage: StoredMessage | undefined;
    let accumulated = '';
    let rawReply = '';
    const settleRun = async () => {
      const pendingRetirement = retirement();
      if (pendingRetirement) await pendingRetirement;
      run.state = requestState;
      this.activeRuns.delete(ctx);
      const settledRequests = this.steeredRequests.get(ctx) ?? new Set<RequestDelivery>();
      this.steeredRequests.delete(ctx);
      if (primary) settledRequests.add(primary);
      if (!isCurrent()) {
        ctx.isProcessing = false;
        ctx.activeResponseFormat = undefined;
        return;
      }
      try {
        for (const delivery of settledRequests) {
          const beforeSettlement = retirement();
          if (beforeSettlement) await beforeSettlement;
          if (!isCurrent()) break;
          if (!this.matchesReplyDelivery(ctx, delivery)) throw new StoreGenerationChangedError();
          const link = replyMessage && delivery === primary && replyEligible
            ? { request: delivery.metadata, message: replyMessage, isCurrent: () => this.matchesReplyDelivery(ctx, delivery) }
            : undefined;
          await delivery.store.updateRequestState(delivery.id, requestState, link);
        }
        const beforeFlush = retirement();
        if (beforeFlush) await beforeFlush;
        if (!isCurrent()) {
          ctx.isProcessing = false;
          ctx.activeResponseFormat = undefined;
          return;
        }
        if (replyMessage && !settledRequests.size) await requestStore.flushCompletedTurn();
        await requestStore.flush(true);
        const afterFlush = retirement();
        if (afterFlush) await afterFlush;
        if (isCurrent()) {
          this.conversationManager.clearTurnMarker(ctx.conversationId);
          if (streamEnd) this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.STREAM_END, streamEnd);
        }
      } catch (error) {
        ctx.lastError = 'Caller request execution receipt could not be persisted';
        this.logger.warn(`${ctx.lastError}: ${error}`);
        if (isCurrent()) sendRunError({ message: ctx.lastError });
      }
      ctx.cliAbort = undefined;
      if (isCurrent()) await this.flushStores(ctx);
      ctx.isProcessing = false;
      if (ctx.streamTextAccumulated.trim()) {
        ctx.lastStreamText = ctx.streamTextAccumulated;
        ctx.lastStreamStructuredOutput = !!ctx.activeResponseFormat;
        ctx.lastStreamStartedAt = ctx.streamStartedAt;
        ctx.lastStreamFinishedAt = new Date().toISOString();
      } else {
        ctx.lastStreamText = '';
        ctx.lastStreamStructuredOutput = false;
        ctx.lastStreamStartedAt = null;
        ctx.lastStreamFinishedAt = null;
      }
      ctx.streamTextAccumulated = '';
      ctx.streamStartedAt = null;
      ctx.activeResponseFormat = undefined;
      // Notify all sessions that no agent is running anymore (anyProcessing may now be false)
      this.sessionRegistry.broadcast(WS_EVENT.SESSIONS_UPDATED, {
        count: this.sessionRegistry.size,
        anyProcessing: this.sessionRegistry.all().some((s) => s.isProcessing),
      });
      this.sessionRegistry.destroyIfDetachedAndIdle(ctx.sessionId);
    };
    const finalizePlainText = () => {
      // The trigger stream can consume the inner marker before we see its framing.
      const reply = stripLeadingModeMarkers(rawReply);
      if (reply === rawReply) return;
      accumulated = stripAgentModeTriggers(reply, () => undefined);
      ctx.streamTextAccumulated = accumulated;
    };
    const syntheticStepId = 'generating-response';
    const syntheticStep: ThinkingStep = {
      id: syntheticStepId,
      title: 'Generating response',
      status: 'processing',
      timestamp: new Date(),
    };
    ctx.lastError = null;
    ctx.activeResponseFormat = responseFormat;
    try {
      const beforeStart = retirement();
      if (beforeStart) await beforeStart;
      if (!isCurrent()) return;
      this.conversationManager.markTurnStarted(ctx.conversationId, requestMessageId);
      const validate = compileResponseFormat(responseFormat);
      assertStructuredOutputSupport(ctx.strategy, responseFormat);
      let structuredOutput: unknown;
      let systemPrompt = '';
      const configSystemPrompt = this.config.getSystemPrompt();
      if (configSystemPrompt) {
        systemPrompt = configSystemPrompt;
      } else if (ctx.cachedSystemPromptFromFile !== null) {
        systemPrompt = ctx.cachedSystemPromptFromFile;
      }
      const injectPromptHistory = !ctx.strategy.hasNativeSessionSupport?.();
      const historyMessages = injectPromptHistory
        ? (() => {
            const allMessages = requestStore.all();
            return allMessages.length > 1
              ? allMessages
                  .slice(0, -1)
                  .map((m) => ({ role: m.role, body: m.body }))
              : undefined;
          })()
        : undefined;

      // Gemma pre-pass: classify user intent → inject MCP tool hints into the prompt.
      // Runs only when GEMMA_ROUTER_ENABLED=true and Ollama is reachable.
      // Stored chat history is never modified: only the built prompt changes.
      let routedText = text;
      if (!responseFormat && this.config.isGemmaRouterEnabled()) {
        const mcpTools = this.gemmaMcpTools.getTools();
        this.logger.log(
          `[GemmaRouter] input: "${text.slice(0, 80)}", tools: ${mcpTools.length}`,
        );
        if (mcpTools.length) {
          if (requestMessageId) requestStore?.assertRequestGeneration(requestMessageId);
          const gemmaResult = await this.gemmaRouter.analyze(text, mcpTools);
          const afterRouter = retirement();
          if (afterRouter) await afterRouter;
          if (!isCurrent()) return;
          this.logger.log(
            `[GemmaRouter] result: ${JSON.stringify(gemmaResult)}`,
          );
          if (!gemmaResult.skipped && gemmaResult.action) {
            const action = gemmaResult.action;
            if (action.type === 'EXECUTE_CLI') {
              if (requestMessageId) requestStore?.assertRequestGeneration(requestMessageId);
              replyMessage = await this.executeCliDirectly(
                ctx,
                action.command,
                syntheticStepId,
                syntheticStep,
                finishDeps(),
                isCurrent,
              );
              return; // Short-circuit Big LLM
            } else if (action.type === 'DELEGATE_TO_AGENT') {
              if (
                action.confidence >= this.config.getGemmaConfidenceThreshold()
              ) {
                routedText = this.chatPromptContext.injectToolHint(
                  text,
                  action.tools,
                  action.confidence,
                );
                this.logger.log(
                  `[GemmaRouter] injected hint: tools: [${action.tools.join(', ')}], confidence: ${Math.round(action.confidence * 100)}%`,
                );
              } else {
                this.logger.log(
                  `[GemmaRouter] no hint injected: confidence: ${action.confidence}`,
                );
              }
            }
          } else {
            this.logger.log(`[GemmaRouter] skipped`);
          }
        }
      }

      // Mode hint injection: tells the agent CLI what mode the operator has set.
      // Applied after Gemma routing so the mode frame is the outermost context.
      const currentMode = this.agentModeStore.get();
      routedText = this.chatPromptContext.injectModeHint(
        routedText,
        currentMode,
      );

      const fullPrompt = await this.chatPromptContext.buildFullPrompt(
        routedText,
        imageUrls,
        audioFilename,
        attachmentFilenames,
        historyMessages,
        ctx.conversationId,
      );
      const beforeProvider = retirement();
      if (beforeProvider) await beforeProvider;
      if (!isCurrent()) return;
      const model = this.effectiveModel();
      const effort = this.effectiveEffort();
      const previousAssistantMessages = requestStore.all()
        .filter((message) => message.role === 'assistant')
        .map((message) => message.body);
      const streamStartedAt = new Date().toISOString();
      ctx.streamTextAccumulated = '';
      ctx.streamStartedAt = streamStartedAt;
      ctx.lastStreamText = '';
      ctx.lastStreamStructuredOutput = false;
      ctx.lastStreamStartedAt = null;
      ctx.lastStreamFinishedAt = null;
      this.sessionRegistry.broadcastToConversation(
        ctx.conversationId,
        WS_EVENT.STREAM_START,
        { model, startedAt: streamStartedAt },
      );
      const streamStartEntry: StoredStoryEntry = {
        id: randomUUID(),
        type: 'stream_start',
        message: 'Response started',
        timestamp: streamStartedAt,
        details: model ? `Model: ${model}` : undefined,
      };
      const rAct = activityStore;
      const currentActivity = rAct.createWithEntry(streamStartEntry);
      ctx.currentActivityId = currentActivity.id;
      ctx.reasoningTextAccumulated = '';
      this.sessionRegistry.broadcastToConversation(
        ctx.conversationId,
        WS_EVENT.ACTIVITY_APPENDED,
        { entry: currentActivity },
      );
      this.sessionRegistry.broadcastToConversation(
        ctx.conversationId,
        WS_EVENT.THINKING_STEP,
        {
          id: syntheticStep.id,
          title: syntheticStep.title,
          status: syntheticStep.status,
          details: syntheticStep.details,
          timestamp: syntheticStep.timestamp.toISOString(),
        },
      );
      ctx.lastStreamUsage = undefined;
      const bcastConv = (type: string, data?: Record<string, unknown>) => {
        if (isCurrent()) this.sessionRegistry.broadcastToConversation(ctx.conversationId, type, data ?? {});
      };
      const streamDeps = {
        send: bcastConv,
        activityStore: rAct,
        getCurrentActivityId: () => isCurrent() && !retirement() ? ctx.currentActivityId : null,
        getReasoningText: () => ctx.reasoningTextAccumulated,
        appendReasoningText: (t: string) => {
          ctx.reasoningTextAccumulated += t;
        },
        clearReasoningText: () => {
          ctx.reasoningTextAccumulated = '';
        },
        setLastStreamUsage: (u: TokenUsage | undefined) => {
          ctx.lastStreamUsage = u;
        },
      };
      const callbacks = createStreamingCallbacks(streamDeps);
      if (this.providerUsage) {
        callbacks.onProviderUsage = (snapshot) => this.providerUsage?.recordPassiveUpdate(snapshot, usageGeneration);
      }
      if (responseFormat) {
        callbacks.onStructuredOutput = (value) => { structuredOutput = value; };
      }
      const modeTriggerStream = createAgentModeTriggerStream((mode) => {
        this.setAgentMode(mode);
      });
      const emitVisibleChunk = (chunk: string) => {
        if (!chunk || !isCurrent()) return;
        accumulated += chunk;
        ctx.streamTextAccumulated += chunk;
        this.sessionRegistry.broadcastToConversation(
          ctx.conversationId,
          WS_EVENT.STREAM_CHUNK,
          { text: chunk },
        );
      };
      if (requestMessageId) requestStore?.assertRequestGeneration(requestMessageId);
      const prompts = new AbortController();
      callbacks.askQuestions = async (questions, signal) => {
        if (!isCurrent() || !questions.length) return null;
        const reply = await this.localMcp.askForm(questions, ctx.conversationId,
          signal ? AbortSignal.any([signal, prompts.signal]) : prompts.signal);
        return reply.answers ?? null;
      };
      try {
        await ctx.strategy.executePromptStreaming(
          fullPrompt,
          model,
          (chunk) => {
            if (responseFormat || !isCurrent()) return;
            rawReply += chunk;
            emitVisibleChunk(modeTriggerStream.push(chunk));
          },
          callbacks,
          systemPrompt || undefined,
          { effort, previousAssistantMessages, ...(responseFormat ? { responseFormat } : {}) },
        );
      } finally {
        prompts.abort();
      }
      const afterProvider = retirement();
      if (afterProvider) await afterProvider;
      if (!isCurrent()) return;
      ctx.pendingSteerRestart = false;
      if (validate) {
        validateStructuredOutput(validate, structuredOutput);
        structuredOutput = withoutAnnouncedMode(structuredOutput);
        // Only the validated final answer enters history and the text stream.
        emitVisibleChunk(JSON.stringify(structuredOutput));
        bcastConv(WS_EVENT.STRUCTURED_OUTPUT, { output: structuredOutput });
      } else {
        emitVisibleChunk(modeTriggerStream.flush());
        finalizePlainText();
      }
      replyMessage = finishAgentStream(
        finishDeps(),
        accumulated,
        syntheticStepId,
        syntheticStep,
        ctx.lastStreamUsage,
        structuredOutput,
      );
    } catch (err) {
      requestState = 'failed';
      const afterProvider = retirement();
      if (afterProvider) await afterProvider;
      if (!isCurrent()) return;
      const raw = err instanceof Error ? err.message : String(err);
      this.providerUsage?.recordQuotaFailure(raw, usageGeneration);
      if (raw === INTERRUPTED_MESSAGE) {
        if (ctx.cliAbort?.signal.aborted) accumulated = ctx.streamTextAccumulated;
        finalizePlainText();
        if (accumulated.trim()) {
          replyMessage = finishAgentStream(
            finishDeps(),
            accumulated,
            syntheticStepId,
            syntheticStep,
            ctx.lastStreamUsage,
          );
        } else if (ctx.pendingSteerRestart) {
          ctx.send(WS_EVENT.THINKING_STEP, {
            id: syntheticStep.id,
            title: syntheticStep.title,
            status: 'complete',
            details: 'Restarting with operator steering.',
            timestamp: new Date().toISOString(),
          });
          if (ctx.reasoningTextAccumulated) {
            ctx.send(WS_EVENT.REASONING_END, {});
            ctx.reasoningTextAccumulated = '';
          }
          ctx.currentActivityId = null;
          ctx.lastStreamUsage = undefined;
          ctx.pendingSteerRestart = false;
        } else {
          ctx.send(WS_EVENT.THINKING_STEP, {
            id: syntheticStep.id,
            title: syntheticStep.title,
            status: 'complete',
            details: 'Interrupted before producing output.',
            timestamp: new Date().toISOString(),
          });
          if (ctx.reasoningTextAccumulated) {
            ctx.send(WS_EVENT.REASONING_END, {});
            ctx.reasoningTextAccumulated = '';
          }
          ctx.currentActivityId = null;
          ctx.lastStreamUsage = undefined;
          sendRunError({
            message: 'Interrupted before producing output.',
            ...(responseFormat ? { code: 'STRUCTURED_OUTPUT_INTERRUPTED' } : {}),
          });
        }
      } else {
        const message =
          raw.length > 500 ? raw.slice(0, 500).trim() + '...' : raw;
        ctx.lastError = message;
        if (isProviderAuthFailureMessage(message)) {
          this.isAuthenticated = false;
        }
        ctx.send(WS_EVENT.THINKING_STEP, {
          id: syntheticStep.id,
          title: syntheticStep.title,
          status: 'complete',
          details: message,
          timestamp: new Date().toISOString(),
        });
        this.persistAgentErrorActivity(ctx, message);
        if (ctx.reasoningTextAccumulated) {
          ctx.send(WS_EVENT.REASONING_END, {});
          ctx.reasoningTextAccumulated = '';
        }
        ctx.currentActivityId = null;
        ctx.lastStreamUsage = undefined;
        sendRunError({
          message,
          ...(err instanceof StructuredOutputError
            ? { code: err.code }
            : responseFormat ? { code: 'STRUCTURED_OUTPUT_FAILED' } : {}),
        });
      }
    } finally {
      await settleRun();
    }
  }

  private persistAgentErrorActivity(
    ctx: SessionContext,
    message: string,
  ): void {
    const { activityStore } = this.stores(ctx);
    const activityId = ctx.currentActivityId;
    if (!activityId) return;

    activityStore.appendEntry(activityId, {
      id: randomUUID(),
      type: 'error',
      message: 'Provider turn failed',
      timestamp: new Date().toISOString(),
      details: message,
    });

    const entry = activityStore.getById(activityId);
    if (entry) {
      this.sessionRegistry.broadcastToConversation(
        ctx.conversationId,
        WS_EVENT.ACTIVITY_UPDATED,
        { entry },
      );
    }
    void this.fibeSync.syncActivity(
      () => JSON.stringify(activityStore.all()),
      ctx.conversationId,
    );
  }

  private async handleChatMessage(
    ctx: SessionContext,
    text: string,
    images?: string[],
    audio?: string,
    audioFilenameFromClient?: string,
    attachmentFilenames?: string[],
    responseFormat?: ResponseFormat,
  ): Promise<void> {
    compileResponseFormat(responseFormat);
    assertStructuredOutputSupport(ctx.strategy, responseFormat);
    if (!ctx.isAuthenticated) {
      ctx.send(WS_EVENT.ERROR, { message: ERROR_CODE.NEED_AUTH });
      return;
    }
    ctx.isProcessing = true;
    ctx.activeResponseFormat = responseFormat;
    this.sessionRegistry.broadcast(WS_EVENT.SESSIONS_UPDATED, {
      count: this.sessionRegistry.size,
      anyProcessing: true,
    });
    const {
      text: _t,
      imageUrls,
      audioFilename,
      attachmentFilenames: att,
    } = await this.addUserMessageAndEmit(
      ctx,
      text,
      images,
      audio,
      audioFilenameFromClient,
      attachmentFilenames,
    );
    await this.runAgentResponse(ctx, _t, imageUrls, audioFilename, att, undefined, responseFormat);
    await this.drainQueuedTurns(ctx);
  }

  private async handleBusyMessage(
    processingCtx: SessionContext,
    requesterCtx: SessionContext,
    payload: {
      text: string;
      images?: string[];
      audio?: string;
      audioFilename?: string;
      attachmentFilenames?: string[];
      responseFormat?: ResponseFormat;
      busyPolicy?: BusyPolicy;
      admission?: ApiAdmission;
    },
  ): Promise<void> {
    const result = await this.acceptBusyMessage(
      processingCtx,
      requesterCtx,
      payload,
    );
    if (!result.accepted) {
      requesterCtx.send(WS_EVENT.ERROR, {
        message: result.reason ?? result.error ?? ERROR_CODE.AGENT_BUSY,
        ...(result.error?.startsWith('STRUCTURED_OUTPUT_') || result.error === 'INVALID_RESPONSE_FORMAT' ? { code: result.error } : {}),
      });
    }
  }

  private async acceptBusyMessage(
    processingCtx: SessionContext,
    requesterCtx: SessionContext,
    payload: {
      text: string;
      images?: string[];
      audio?: string;
      audioFilename?: string;
      attachmentFilenames?: string[];
      responseFormat?: ResponseFormat;
      busyPolicy?: BusyPolicy;
      admission?: ApiAdmission;
    },
  ): Promise<{
    accepted: boolean;
    messageId?: string;
    error?: string;
    reason?: string;
    resolvedPolicy?: string;
    resolution?: 'started' | 'steered' | 'queued';
    fallbackReason?: string;
  }> {
    try {
      compileResponseFormat(payload.responseFormat);
      assertStructuredOutputSupport(processingCtx.strategy, payload.responseFormat);
    } catch (error) {
      if (error instanceof StructuredOutputError) return { accepted: false, error: error.code, reason: error.message };
      throw error;
    }
    const text = payload.text.trim();
    if (!text && !payload.images?.length && !payload.attachmentFilenames?.length)
      return {
        accepted: false,
        error: 'text is required and must be non-empty',
      };

    const policy = this.normalizeBusyPolicy(payload.busyPolicy);
    if (!processingCtx.isProcessing && !processingCtx.queuePreparations && !processingCtx.queuedTurns.length && !payload.admission) {
      if (requesterCtx !== processingCtx) requesterCtx.conversationId = processingCtx.conversationId;
      await this.handleChatMessage(processingCtx, text, payload.images, payload.audio, payload.audioFilename,
        payload.attachmentFilenames, payload.responseFormat);
      return { accepted: true, resolvedPolicy: 'started', resolution: 'started' };
    }
    if (policy === 'reject') return { accepted: false, error: ERROR_CODE.AGENT_BUSY };

    processingCtx.queuePreparations++;
    try {
      const run = this.activeRuns.get(processingCtx);
      const { messageStore } = this.stores(processingCtx);
      const saved = await this.addUserMessageAndEmit(processingCtx, text, payload.images, payload.audio,
        payload.audioFilename, payload.attachmentFilenames, payload.admission);
      const hasContent = !!(saved.imageUrls.length || saved.attachmentFilenames?.length || saved.audioFilename);
      const unsupportedContent = hasContent && !processingCtx.strategy.supportsSteerContent;
      const structuredTurn = !!(payload.responseFormat || processingCtx.activeResponseFormat);
      const canSteer = () => this.isCurrentStore(processingCtx, messageStore) && processingCtx.isProcessing && this.activeRuns.get(processingCtx) === run;
      let attemptedSteer = false;
      if (policy === 'steer' && !structuredTurn && !unsupportedContent && canSteer() && processingCtx.strategy.steerAgent) {
        const steerText = hasContent
          ? await this.chatPromptContext.buildFullPrompt(saved.text, saved.imageUrls, saved.audioFilename, saved.attachmentFilenames, undefined, processingCtx.conversationId)
          : saved.text;
        if (canSteer()) {
          if (payload.admission) await messageStore.updateRequestState(saved.messageId, 'running');
          attemptedSteer = true;
          if (canSteer()) {
            processingCtx.pendingSteerRestart = true;
            const result = await processingCtx.strategy.steerAgent(steerText, false, !!payload.admission);
            if (result === 'outcome_unknown' && payload.admission) {
              const retirement = this.conversationManager.waitForRetirement(processingCtx.conversationId);
              if (retirement) await retirement;
              if (this.matchesReplyDelivery(processingCtx, payload.admission)) {
                await messageStore.updateRequestState(saved.messageId, 'outcome_unknown');
              }
              processingCtx.pendingSteerRestart = false;
              return { accepted: false, messageId: saved.messageId, error: 'REQUEST_OUTCOME_UNKNOWN' };
            }
            if (result === 'handled') {
              if (payload.admission) await this.settleHandledSteer(processingCtx, payload.admission, run);
              processingCtx.pendingSteerRestart = false;
              return { accepted: true, messageId: saved.messageId, resolvedPolicy: 'steer', resolution: 'steered' };
            }
          }
        }
      }
      if (!this.isCurrentStore(processingCtx, messageStore)) throw new StoreGenerationChangedError();
      const resolvedPolicy = attemptedSteer ? 'steer' : 'queue';
      if (payload.admission) {
        const order = this.nextQueuePositions.get(messageStore) ?? Math.max(-1,
          ...messageStore.all().map(row => row.apiRequest?.queueOrder ?? -1));
        this.nextQueuePositions.set(messageStore, order + 1);
        await messageStore.saveQueuedRequest(saved.messageId, saved.text, resolvedPolicy,
          attemptedSteer || !!payload.admission.metadata.queuedFallback, order + 1);
      }
      if (!this.isCurrentStore(processingCtx, messageStore)) throw new StoreGenerationChangedError();
      const turn: QueuedAgentTurn = {
        id: randomUUID(), messageId: saved.messageId, responseFormat: payload.responseFormat,
        ...(payload.admission ? { identified: true } : {}),
        text: saved.text, displayText: saved.text, imageUrls: saved.imageUrls, audioFilename: saved.audioFilename,
        attachmentFilenames: saved.attachmentFilenames, policy: resolvedPolicy, createdAt: new Date().toISOString(),
      };
      if (payload.admission) this.queuedReplies.set(turn, { owner: payload.admission, promoting: !!payload.admission.metadata.queuedFallback });
      processingCtx.queuedTurns.push(turn);
      this.emitQueueUpdate(processingCtx);
      return { accepted: true, messageId: saved.messageId, resolvedPolicy, resolution: 'queued', ...(policy === 'steer' ? {
        fallbackReason: structuredTurn ? 'structured_output_requires_new_turn' : unsupportedContent ? 'steer_unsupported_content' :
          processingCtx.strategy.steerAgent ? 'steer_queued' : 'steer_unsupported',
      } : {}) };
    } finally {
      processingCtx.queuePreparations--;
      this.scheduleQueueDrain(processingCtx);
      this.sessionRegistry.destroyIfDetachedAndIdle(processingCtx.sessionId);
    }
  }

  private emitQueueUpdate(ctx: SessionContext, removedMessageId?: string): void {
    const live = this.sessionRegistry.liveConversationState(ctx.conversationId);
    this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.QUEUE_UPDATED, {
      queue: live.queue, queuedTurns: live.queuedTurns,
      ...(removedMessageId ? { removedMessageId } : {}),
    });
  }

  private scheduleQueueDrain(ctx: SessionContext): void {
    if (ctx.isProcessing || ctx.destroyed || !ctx.queuedTurns.length) return;
    void this.drainQueuedTurns(ctx).catch(error => this.logger.warn('Queued turn failed to drain', error));
  }

  private async drainQueuedTurns(ctx: SessionContext): Promise<void> {
    while (!ctx.isProcessing && !ctx.destroyed && ctx.queuedTurns.length > 0) {
      const retirement = this.conversationManager.waitForRetirement(ctx.conversationId);
      if (retirement) {
        await retirement;
        continue;
      }
      const next = ctx.queuedTurns[0];
      if (this.queueOperations.has(next) || this.sessionRegistry.isConversationProcessing(ctx.conversationId, ctx.sessionId)) return;
      const store = this.stores(ctx).messageStore;
      const request = store.getById(next.messageId)?.apiRequest;
      const reply = next.identified || request ? this.queuedReplies.get(next) : undefined;
      ctx.queuedTurns.shift();
      if ((next.identified || request) && (!reply || request?.state !== 'pending' || !this.matchesReplyDelivery(ctx, reply.owner))) {
        this.emitQueueUpdate(ctx);
        continue;
      }
      ctx.isProcessing = true;
      ctx.activeResponseFormat = next.responseFormat;
      this.emitQueueUpdate(ctx);
      this.sessionRegistry.broadcast(WS_EVENT.SESSIONS_UPDATED, { count: this.sessionRegistry.size, anyProcessing: true });
      try {
        await this.runAgentResponse(ctx, next.text, next.imageUrls, next.audioFilename, next.attachmentFilenames,
          request ? next.messageId : undefined, next.responseFormat, reply?.owner, !reply?.promoting);
      } catch (error) {
        this.logger.warn(`Could not dispatch queued turn ${next.id}: ${error}`);
      }
    }
  }

  private requestDelivery(ctx: SessionContext, id: string, store: MessageStoreService): RequestDelivery | undefined {
    const metadata = store.getById(id)?.apiRequest;
    return metadata?.storeGeneration ? { id, metadata, store, generation: metadata.storeGeneration, conversationId: ctx.conversationId } : undefined;
  }

  private async settleHandledSteer(ctx: SessionContext, delivery: RequestDelivery, run: { state?: 'completed' | 'failed' } | undefined): Promise<void> {
    const retirement = this.conversationManager.waitForRetirement(ctx.conversationId);
    if (retirement) await retirement;
    if (!this.matchesReplyDelivery(ctx, delivery)) return;
    if (!run?.state && this.activeRuns.get(ctx) === run && ctx.isProcessing) {
      const receipts = this.steeredRequests.get(ctx) ?? new Set<RequestDelivery>();
      receipts.add(delivery);
      this.steeredRequests.set(ctx, receipts);
    } else {
      await delivery.store.updateRequestState(delivery.id, run?.state ?? 'outcome_unknown');
    }
  }

  private normalizeBusyPolicy(policy: BusyPolicy | undefined): BusyPolicy {
    return policy === 'reject' || policy === 'steer' || policy === 'queue'
      ? policy
      : 'reject';
  }

  private createAuthConnection(ctx: SessionContext): AuthConnection {
    return {
      sendAuthUrlGenerated: (url) =>
        ctx.send(WS_EVENT.AUTH_URL_GENERATED, { url }),
      sendDeviceCode: (code) => ctx.send(WS_EVENT.AUTH_DEVICE_CODE, { code }),
      sendAuthManualToken: () => ctx.send(WS_EVENT.AUTH_MANUAL_TOKEN),
      sendAuthSuccess: () => {
        this.setAllSessionsAuthenticated(true);
        this.sessionRegistry.broadcast(WS_EVENT.AUTH_SUCCESS);
      },
      sendAuthStatus: (status) =>
        ctx.send(WS_EVENT.AUTH_STATUS, {
          status,
          isProcessing: ctx.isProcessing,
        }),
      sendError: (message) => ctx.send(WS_EVENT.ERROR, { message }),
    };
  }

  private createLogoutConnection(ctx: SessionContext): LogoutConnection {
    return {
      sendLogoutOutput: (text) => ctx.send(WS_EVENT.LOGOUT_OUTPUT, { text }),
      sendLogoutSuccess: () => {
        this.providerUsage?.clear();
        this.setAllSessionsAuthenticated(false);
        this.sessionRegistry.broadcast(WS_EVENT.LOGOUT_SUCCESS);
      },
      sendError: (message) => ctx.send(WS_EVENT.ERROR, { message }),
    };
  }

  private async handleSubmitStory(
    ctx: SessionContext,
    story: StoredStoryEntry[],
  ): Promise<void> {
    const { messageStore: sMsg, activityStore: sAct } = this.stores(ctx);
    if (ctx.currentActivityId) {
      const entry = sAct.getById(ctx.currentActivityId);
      const backendStory = entry?.story ?? [];
      const useClientStory = story.length > backendStory.length;
      const storyToUse = useClientStory ? story : backendStory;
      if (useClientStory && entry)
        sAct.replaceStory(ctx.currentActivityId, story);
      await sMsg.finalizeLastAssistant(storyToUse, ctx.currentActivityId);
      const finalEntry = sAct.getById(ctx.currentActivityId);
      if (finalEntry) {
        this.sessionRegistry.broadcastToConversation(
          ctx.conversationId,
          WS_EVENT.ACTIVITY_UPDATED,
          { entry: finalEntry },
        );
      }
      ctx.currentActivityId = null;
    } else {
      // If currentActivityId is null, this might be a duplicate submission from a second tab.
      // A duplicate tab submission updates the existing assistant activity.
      this.logger.debug(
        'Received submit_story but currentActivityId is null (possible duplicate from another tab).',
      );
      const allMessages = sMsg.all();
      const lastMsg = allMessages[allMessages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        const backendStory = lastMsg.story ?? [];
        const useClientStory = story.length > backendStory.length;
        if (useClientStory) {
          await sMsg.finalizeLastAssistant(story, lastMsg.activityId);
          if (lastMsg.activityId) {
            sAct.replaceStory(lastMsg.activityId, story);
          }
        }
      }
    }
    void this.fibeSync.syncMessages(
      () => JSON.stringify(sMsg.all()),
      ctx.conversationId,
    );
    void this.fibeSync.syncActivity(
      () => JSON.stringify(sAct.all()),
      ctx.conversationId,
    );
    await Promise.all([sMsg.flush(), sAct.flush()]);
  }

  effectiveModel(): string {
    return this.modelStore.get();
  }

  private effectiveEffort(): string {
    return this.effortStore.get();
  }

  private handleGetModel(ctx: SessionContext): void {
    ctx.send(WS_EVENT.MODEL_UPDATED, { model: this.effectiveModel() });
  }

  private async handleSetModel(
    ctx: SessionContext,
    model: string,
  ): Promise<void> {
    const value = this.modelStore.set(model);
    await this.modelStore.flush();
    this.sessionRegistry.broadcast(WS_EVENT.MODEL_UPDATED, { model: value });
  }

  private handleGetEffort(ctx: SessionContext): void {
    ctx.send(WS_EVENT.EFFORT_UPDATED, { effort: this.effectiveEffort() });
  }

  private async handleSetEffort(
    ctx: SessionContext,
    effort: string,
  ): Promise<void> {
    const value = this.effortStore.set(effort);
    await this.effortStore.flush();
    this.sessionRegistry.broadcast(WS_EVENT.EFFORT_UPDATED, { effort: value });
  }

  waitingConversationIds(): Set<string> {
    return this.localMcp.waitingConversationIds();
  }

  pendingPrompts(conversationId: string) {
    return this.localMcp.pendingPrompts(conversationId);
  }

  answerPrompt(conversationId: string, promptId: string, payload: import('@shared/types').PromptAnswer): { accepted: true } {
    this.localMcp.resolveQuestion(promptId, payload, conversationId);
    return { accepted: true };
  }

  private handleAnswerUserQuestion(questionId: string, { answer, answers, skipped }: import('@shared/types').PromptAnswer, conversationId: string): void {
    this.localMcp.resolveQuestion(questionId, answers || skipped ? { answers, skipped } : { answer: answer ?? '' }, conversationId);
  }

  private handleConfirmActionResponse(
    questionId: string,
    confirmed: boolean,
    conversationId: string,
  ): void {
    this.localMcp.resolveQuestion(questionId, { confirmed }, conversationId);
  }

  private handleSetAgentMode(mode: string): void {
    const resolved = this.setAgentMode(mode);
    if (!resolved) {
      this.logger.warn(`SET_AGENT_MODE: invalid mode "${mode}": ignoring`);
    }
  }

  /**
   * Reset the conversation: archive messages, clear stores, notify all connected clients.
   * Refused while the agent is actively processing a request.
   */
  private async handleResetConversation(ctx: SessionContext): Promise<void> {
    // Refuse if ANY session is actively processing (any tab's agent is running)
    if (this.sessionRegistry.all().some(s => s.isProcessing ||
        (s.conversationId === ctx.conversationId && (s.queuePreparations || s.queuedTurns.some(turn => turn.identified))))) {
      ctx.send(WS_EVENT.ERROR, {
        message: 'Cannot reset while the agent is processing a request.',
      });
      return;
    }
    this.sessionRegistry.stopConversationRuntime(ctx.conversationId);
    const resetAt = new Date().toISOString();
    const { messageStore: rMsg, activityStore: rAct } = this.stores(ctx);
    rMsg.reset();
    rAct.clear();
    await this.flushStores(ctx);
    this.logger.log(
      `Conversation reset at ${resetAt} (conversation: ${ctx.conversationId})`,
    );
    this.sessionRegistry.broadcastToConversation(
      ctx.conversationId,
      WS_EVENT.CONVERSATION_RESET,
      { resetAt },
    );
  }

  private async executeCliDirectly(
    ctx: SessionContext,
    command: string,
    syntheticStepId: string,
    syntheticStep: ThinkingStep,
    deps: FinishAgentStreamDeps,
    isCurrent: () => boolean,
  ): Promise<StoredMessage | undefined> {
    this.logger.log(`[GemmaRouter] executing CLI directly: ${command}`);
    const model = 'CLI Router';
    const streamStartedAt = new Date().toISOString();
    ctx.streamStartedAt = streamStartedAt;
    ctx.streamTextAccumulated = '';
    this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.STREAM_START, { model, startedAt: streamStartedAt });
    const streamStartEntry: StoredStoryEntry = {
      id: randomUUID(),
      type: 'stream_start',
      message: 'Response started',
      timestamp: streamStartedAt,
      details: `Model: ${model}`,
    };
    const cliAct = deps.activityStore;
    const currentActivity = cliAct.createWithEntry(streamStartEntry);
    ctx.currentActivityId = currentActivity.id;
    ctx.send(WS_EVENT.ACTIVITY_APPENDED, { entry: currentActivity });

    const execAsync = promisify(exec);
    const abort = new AbortController();
    ctx.cliAbort = abort;
    let cliOut = `> ${command}\n\n`;
    ctx.streamTextAccumulated = cliOut;
    this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.STREAM_CHUNK, { text: cliOut });

    try {
      const envPath = withGhWrapper(
        `${process.env['DATA_DIR'] || '/app/data'}/.fibe/bin:/usr/local/bin:${process.env.PATH || ''}`,
      );
      const { stdout, stderr } = await execAsync(command, {
        env: { ...process.env, PATH: envPath },
        signal: abort.signal,
      });
      const retirement = this.conversationManager.waitForRetirement(ctx.conversationId);
      if (retirement) await retirement;
      if (!isCurrent()) return undefined;
      if (abort.signal.aborted) throw new Error(INTERRUPTED_MESSAGE);
      const output =
        stdout || stderr || 'Command executed successfully with no output.';
      cliOut += output;
      ctx.streamTextAccumulated = cliOut;
      this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.STREAM_CHUNK, { text: output });
    } catch (e) {
      const retirement = this.conversationManager.waitForRetirement(ctx.conversationId);
      if (retirement) await retirement;
      if (!isCurrent()) return undefined;
      if (abort.signal.aborted) throw new Error(INTERRUPTED_MESSAGE);
      const errText = e instanceof Error ? e.message : String(e);
      cliOut += `Error: ${errText}`;
      ctx.streamTextAccumulated = cliOut;
      this.sessionRegistry.broadcastToConversation(ctx.conversationId, WS_EVENT.STREAM_CHUNK, { text: `Error: ${errText}` });
    }
    return finishAgentStream(
      deps,
      cliOut,
      syntheticStepId,
      syntheticStep,
      undefined,
    );
  }
}
