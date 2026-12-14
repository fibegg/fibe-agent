import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SessionContext } from './session-context';
import type { OutboundEvent } from './orchestrator.service';
import { StrategyRegistryService } from '../strategies/strategy-registry.service';
import { WS_EVENT } from '@shared/ws-constants';
import { ConversationManagerService } from '../conversation/conversation-manager.service';

export interface ConversationLiveState {
  conversationId: string;
  streamId: string;
  revision: number;
  isProcessing: boolean;
  streamText: string;
  structuredOutput: boolean;
  currentActivityId: string | null;
  queuedTurns: number;
  queue: {
    id?: string;
    messageId?: string;
    text: string;
    policy: 'queue' | 'steer';
    canSteer?: boolean;
    attachmentFilenames?: string[];
    imageUrls?: string[];
    createdAt?: string;
  }[];
  startedAt: string | null;
  finishedAt: string | null;
}

const RECENT_STREAM_RETENTION_MS = 30_000;

/**
 * Owns connection sessions. Per-conversation sets make scoped broadcasts O(k),
 * while the all-session cache is invalidated on create and destroy.
 */
@Injectable()
export class SessionRegistryService {
  private readonly logger = new Logger(SessionRegistryService.name);
  private readonly sequences = new Map<string, { streamId: string; revision: number }>();
  private readonly sessions = new Map<string, SessionContext>();
  readonly sessionActions = new Set<string>();

  strategyFor(id: string) {
    return this.strategyRegistry.resolveStrategy(this.conversationManager.dataDirProvider(id));
  }
  /** Per-conversation session sets for O(k) broadcastToConversation. */
  private readonly byConversation = new Map<string, Set<SessionContext>>();
  /** Cached result of `all()`: invalidated on create/destroy. */
  private _allCache: SessionContext[] | null = null;

  constructor(
    private readonly strategyRegistry: StrategyRegistryService,
    private readonly conversationManager: ConversationManagerService,
  ) {}

  /** Creates an isolated strategy instance bound to one conversation. */
  create(conversationId = 'default', clientConnected = true): SessionContext {
    const detached = this.sessionsForConversation(conversationId).find(
      (s) => !s.isClientConnected && (s.isProcessing || s.queuePreparations || s.queuedTurns.length),
    );
    if (detached) {
      detached.isClientConnected = true;
      detached.destroyWhenIdle = false;
      this.logger.log(
        `Session reattached: ${detached.sessionId} conversation:${conversationId}`,
      );
      this.broadcastSessionCount();
      return detached;
    }

    const sessionId = randomUUID();
    const strategy = this.strategyRegistry.resolveStrategy(
      this.conversationManager.dataDirProvider(conversationId),
    );
    const ctx = new SessionContext(sessionId, strategy, conversationId);
    ctx.isClientConnected = clientConnected;
    this.sessions.set(sessionId, ctx);
    this.addToConversationIndex(ctx);
    this._allCache = null;
    this.logger.log(
      `Session created: ${sessionId} conversation:${conversationId} (total: ${this.sessions.size})`,
    );
    this.broadcastSessionCount();
    return ctx;
  }

  get(sessionId: string): SessionContext | undefined {
    return this.sessions.get(sessionId);
  }

  /** All active sessions (cached: O(1) on repeat calls between mutations). */
  all(): SessionContext[] {
    if (!this._allCache) {
      this._allCache = [...this.sessions.values()];
    }
    return this._allCache;
  }

  connected(): SessionContext[] {
    return this.all().filter((s) => s.isClientConnected);
  }

  processingForConversation(
    conversationId: string,
  ): SessionContext | undefined {
    const inIndex = this.sessionsForConversation(conversationId);
    // If the index has entries, use it (fast path O(k))
    if (inIndex.length > 0) return inIndex.find((s) => s.isProcessing);
    // Fallback: scan all sessions for the conversationId (handles runtime mutations)
    return this.all().find(
      (s) => s.conversationId === conversationId && s.isProcessing,
    );
  }

  reservedForConversation(conversationId: string): SessionContext | undefined {
    return this.processingForConversation(conversationId) ?? this.sessionsForConversation(conversationId)
      .find(session => session.queuePreparations || session.queuedTurns.length);
  }

  isConversationProcessing(
    conversationId: string,
    excludeSessionId?: string,
  ): boolean {
    const inIndex = this.sessionsForConversation(conversationId);
    if (inIndex.length > 0) {
      return inIndex.some(
        (s) => s.sessionId !== excludeSessionId && s.isProcessing,
      );
    }
    return this.all().some(
      (s) =>
        s.conversationId === conversationId &&
        s.sessionId !== excludeSessionId &&
        s.isProcessing,
    );
  }

  liveConversationState(conversationId: string): ConversationLiveState {
    const sequence = this.sequence(conversationId);
    const processing = this.processingForConversation(conversationId);
    if (processing) {
      return {
        conversationId,
        streamId: sequence.streamId,
        revision: sequence.revision,
        isProcessing: true,
        streamText: processing.streamTextAccumulated,
        structuredOutput: !!processing.activeResponseFormat,
        currentActivityId: processing.currentActivityId,
        queuedTurns: processing.queuedTurns.length,
        queue: processing.queuedTurns.map((turn) => ({
          ...(turn.policy === 'queue' && turn.text.trim() && !turn.responseFormat &&
              !processing.activeResponseFormat && processing.strategy.supportsImmediateSteer?.() &&
              (processing.strategy.supportsSteerContent ||
                !(turn.imageUrls.length || turn.attachmentFilenames?.length || turn.audioFilename))
            ? { canSteer: true } : {}),
          id: turn.id,
          messageId: turn.messageId,
          text: turn.displayText ?? turn.text,
          policy: turn.policy,
          imageUrls: turn.imageUrls,
          createdAt: turn.createdAt,
          ...(turn.attachmentFilenames?.length
            ? { attachmentFilenames: turn.attachmentFilenames }
            : {}),
        })),
        startedAt: processing.streamStartedAt,
        finishedAt: null,
      };
    }
    const completed = this.recentCompletedStreamForConversation(conversationId);
    return {
      conversationId,
      streamId: sequence.streamId,
      revision: sequence.revision,
      isProcessing: false,
      streamText: completed?.lastStreamText ?? '',
      structuredOutput: completed?.lastStreamStructuredOutput ?? false,
      currentActivityId: null,
      queuedTurns: completed?.queuedTurns.length ?? 0,
      queue:
        completed?.queuedTurns.map((turn) => ({
          id: turn.id,
          messageId: turn.messageId,
          text: turn.displayText ?? turn.text,
          policy: turn.policy,
          imageUrls: turn.imageUrls,
          createdAt: turn.createdAt,
          ...(turn.attachmentFilenames?.length
            ? { attachmentFilenames: turn.attachmentFilenames }
            : {}),
        })) ?? [],
      startedAt: completed?.lastStreamStartedAt ?? null,
      finishedAt: completed?.lastStreamFinishedAt ?? null,
    };
  }

  private sequence(conversationId: string) {
    let sequence = this.sequences.get(conversationId);
    if (!sequence) {
      sequence = { streamId: randomUUID(), revision: 0 };
      this.sequences.set(conversationId, sequence);
    }
    return sequence;
  }

  private recentCompletedStreamForConversation(
    conversationId: string,
  ): SessionContext | undefined {
    const cutoff = Date.now() - RECENT_STREAM_RETENTION_MS;
    return this.sessionsForConversation(conversationId)
      .filter((s) => {
        if (!s.lastStreamText || !s.lastStreamFinishedAt) return false;
        const finishedAt = Date.parse(s.lastStreamFinishedAt);
        return !Number.isNaN(finishedAt) && finishedAt >= cutoff;
      })
      .sort(
        (a, b) =>
          Date.parse(b.lastStreamFinishedAt ?? '') -
          Date.parse(a.lastStreamFinishedAt ?? ''),
      )[0];
  }

  get size(): number {
    return this.connected().length;
  }

  destroy(sessionId: string): void {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return;
    ctx.destroy();
    this.sessions.delete(sessionId);
    this.removeFromConversationIndex(ctx);
    this._allCache = null;
    this.logger.log(
      `Session destroyed: ${sessionId} (total: ${this.sessions.size})`,
    );
    this.broadcastSessionCount();
  }

  stopConversationRuntime(conversationId: string): void {
    this.strategyRegistry.stopConversationRuntime(conversationId);
  }

  destroyConversation(conversationId: string): void {
    for (const ctx of this.sessionsForConversation(conversationId)) {
      this.destroy(ctx.sessionId);
    }
    this.strategyRegistry.stopConversationRuntime(conversationId, true);
    this.sequences.delete(conversationId);
  }

  /**
   * Browser disconnected. If the agent is running, keep the runtime session in
   * the registry so the provider turn can finish and the same conversation
   * remains locked. It is removed by destroyIfDetachedAndIdle() once complete.
   */
  detach(sessionId: string): void {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return;
    ctx.isClientConnected = false;
    if (ctx.isProcessing || ctx.queuePreparations || ctx.queuedTurns.length) {
      ctx.destroyWhenIdle = true;
      this.logger.log(`Session detached while processing: ${sessionId}`);
      this.broadcastSessionCount();
      return;
    }
    this.destroy(sessionId);
  }

  destroyIfDetachedAndIdle(sessionId: string): void {
    const ctx = this.sessions.get(sessionId);
    if (
      !ctx ||
      ctx.isClientConnected ||
      ctx.isProcessing ||
      ctx.queuePreparations ||
      ctx.queuedTurns.length ||
      !ctx.destroyWhenIdle
    )
      return;
    this.destroy(sessionId);
  }

  broadcast(type: string, data: Record<string, unknown> = {}): void {
    const event: OutboundEvent = { type, data };
    for (const ctx of this.sessions.values()) {
      ctx.outbound$.next(event);
    }
  }

  /**
   * Push an event only to sessions bound to a given conversation.
   * O(k) where k = sessions in that conversation: uses per-conversation index.
   */
  broadcastToConversation(
    conversationId: string,
    type: string,
    data: Record<string, unknown> = {},
  ): void {
    let sequencing: Record<string, unknown> = {};
    if ([WS_EVENT.STREAM_START, WS_EVENT.STREAM_CHUNK, WS_EVENT.STREAM_END, WS_EVENT.QUEUE_UPDATED].includes(type as typeof WS_EVENT.STREAM_START)) {
      const sequence = this.sequence(conversationId);
      sequence.revision += 1;
      sequencing = { streamId: sequence.streamId, revision: sequence.revision };
      if (type !== WS_EVENT.QUEUE_UPDATED) {
        const processing = this.processingForConversation(conversationId);
        sequencing.structuredOutput = processing
          ? !!processing.activeResponseFormat
          : this.recentCompletedStreamForConversation(conversationId)
              ?.lastStreamStructuredOutput ?? false;
      }
    }
    const event: OutboundEvent = {
      type,
      data: { conversationId, ...data, ...sequencing },
    };
    const set = this.byConversation.get(conversationId);
    if (!set) return;
    for (const ctx of set) {
      ctx.outbound$.next(event);
    }
  }

  /**
   * Push auth_status to every session with the current anyProcessing flag.
   * Called when any session's isProcessing changes so all UIs stay in sync.
   * Single pass: compute anyProcessing once, then iterate once.
   */
  broadcastAuthStatus(
    status: string,
    extraData: Record<string, unknown> = {},
  ): void {
    const sessions = this.all();
    const anyProcessing = sessions.some((s) => s.isProcessing);
    for (const s of sessions) {
      const isProcessing =
        s.isProcessing ||
        this.isConversationProcessing(s.conversationId, s.sessionId);
      const liveState = isProcessing
        ? this.liveConversationState(s.conversationId)
        : null;
      s.send('auth_status', {
        status,
        isProcessing,
        anyProcessing,
        startedAt: liveState?.startedAt ?? null,
        ...extraData,
      });
    }
  }

  private broadcastSessionCount(): void {
    this.broadcast(WS_EVENT.SESSIONS_UPDATED, { count: this.size });
  }

  private sessionsForConversation(conversationId: string): SessionContext[] {
    const set = this.byConversation.get(conversationId);
    return set ? [...set] : [];
  }

  private addToConversationIndex(ctx: SessionContext): void {
    let set = this.byConversation.get(ctx.conversationId);
    if (!set) {
      set = new Set();
      this.byConversation.set(ctx.conversationId, set);
    }
    set.add(ctx);
  }

  private removeFromConversationIndex(ctx: SessionContext): void {
    const set = this.byConversation.get(ctx.conversationId);
    if (!set) return;
    set.delete(ctx);
    if (set.size === 0) {
      this.byConversation.delete(ctx.conversationId);
    }
  }
}
