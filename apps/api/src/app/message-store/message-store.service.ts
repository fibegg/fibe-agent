import type { ResponseFormat } from '@shared/response-format';
import type { AttachmentMetadata } from '@shared/types';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ConfigService } from '../config/config.service';
import { SequentialJsonWriter } from '../persistence/sequential-json-writer';
import { decryptData, encryptData } from '../crypto/crypto.util';

export interface StoryEntry {
  id: string;
  type: string;
  message: string;
  timestamp: string;
  details?: string;
}

export interface StoredMessage {
  structuredOutput?: unknown;
  id: string;
  role: 'user' | 'assistant';
  body: string;
  created_at: string;
  story?: StoryEntry[];
  model?: string;
  activityId?: string;
  imageUrls?: string[];
  attachmentFilenames?: string[];
  attachments?: AttachmentMetadata[];
  apiRequest?: StoredApiRequest;
  replyRequestId?: string;
}

/** Delivery identity on the existing user message; ordinary chat rows omit it. */
export interface StoredApiRequest {
  responseFormat?: ResponseFormat;
  storeGeneration?: string;
  fingerprint: string;
  text: string;
  conversationId?: string;
  busyPolicy: 'reject' | 'queue' | 'steer';
  images?: string[];
  queueOrder?: number;
  queuedText?: string;
  queuedPolicy?: 'queue' | 'steer';
  queuedFallback?: true;
  outcome?: {
    accepted: boolean; messageId?: string; conversationId?: string; resolvedPolicy?: string;
    resolution?: 'started' | 'steered' | 'queued'; fallbackReason?: string;
    executionState?: StoredApiRequest['state']; queueCount?: number; error?: string; reason?: string;
  };
  state: 'pending' | 'running' | 'completed' | 'failed' | 'outcome_unknown';
  replyMessageId?: string;
  replyCommitEpoch?: string; // retained for projection of history from the earlier writer
  replyPublication?: ReplyEpoch;
}

/** Older verified receipts used true before the proof tracked continuity across checkpoints. */
type ReplyEpoch = true | string;
type Publication = { file: string; directory: string; epoch?: string; receiptStates?: string[] };
type GenerationMetadata = { generation: string; publication?: Publication; unconfirmed?: true; cancelled?: string[] };
type ReceiptMutation = () => () => void;

export interface CommittedRequestState {
  requestId: string;
  executionState: StoredApiRequest['state'];
  replyMessageId: string | null;
}

export type PublicMessage = Omit<StoredMessage, 'replyRequestId' | 'apiRequest'> & {
  apiRequest?: Omit<StoredApiRequest, 'replyMessageId' | 'replyCommitEpoch' | 'replyPublication'>;
  requestId?: string;
};

function hasAttribution(message: StoredMessage): boolean {
  return !!message.apiRequest || 'replyRequestId' in message;
}

export function toPublicMessage(message: StoredMessage): PublicMessage {
  if (!hasAttribution(message)) return message;
  const { replyRequestId, ...result } = message;
  if (result.apiRequest) {
    const { replyMessageId: _replyMessageId, replyCommitEpoch: _replyCommitEpoch, replyPublication: _replyPublication, ...apiRequest } = result.apiRequest;
    result.apiRequest = apiRequest;
  }
  return result.role === 'assistant' && replyRequestId ? { ...result, requestId: replyRequestId } : result;
}

function identity(stat: BigIntStats): string {
  if (!stat.ino || !stat.birthtimeNs) throw new Error('Cannot identify the history file version');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function fileVersion(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.mtimeNs}:${stat.size}`;
}

function receiptStateDigest(message: StoredMessage, receipt: StoredApiRequest): string {
  return createHash('sha256').update(JSON.stringify([
    message.id, message.created_at, receipt.fingerprint, receipt.state,
  ])).digest('hex');
}

/** Alias for consumers that import the story-entry type from this module. */
export type StoredStoryEntry = StoryEntry;

export class StoreGenerationChangedError extends Error {
  constructor() { super('STORE_GENERATION_CHANGED'); }
}

@Injectable()
export class MessageStoreService implements OnModuleDestroy {
  private static readonly unavailablePaths = new Set<string>();
  private messages: StoredMessage[] = [];
  /** O(1) lookups and mutations by message ID. */
  private readonly indexById = new Map<string, StoredMessage>();
  private readonly storePath: string;
  private readonly previousMessagesPath: string;
  private readonly generationPath: string;
  private readonly jsonWriter: SequentialJsonWriter;
  private corruptHistory = false;
  private containsAttribution = false;
  private retired = false;

  constructor(private readonly config: ConfigService) {
    const dir = this.config.getConversationDataDir();
    this.storePath = join(dir, 'messages.json');
    this.previousMessagesPath = join(dir, 'messages.previous.json');
    this.generationPath = join(dir, 'message-store-generation.json');

    this.jsonWriter = new SequentialJsonWriter(
      this.storePath,
      () => this.messages,
      this.config.getEncryptionKey(),
      200, // debounce: rapid successive writes coalesce into one atomic flush
      () => this.latchDeliveryLookup(),
    );

    if (existsSync(this.storePath)) {
      try {
        const raw = readFileSync(this.storePath, 'utf8');
        const decrypted = decryptData(raw, this.config.getEncryptionKey());
        this.messages = JSON.parse(decrypted);
        if (!Array.isArray(this.messages)) throw new Error('messages.json must contain an array');
        this.rebuildIndex();
      } catch (err) {
        this.messages = [];
        this.containsAttribution = false;
        this.corruptHistory = true;
        console.error('Failed to parse messages.json:', err);
      }
    }
  }

  all(): StoredMessage[] {
    return this.messages;
  }

  hasAttributionMetadata(): boolean {
    return this.containsAttribution;
  }

  /** O(1) count without building a new array. */
  count(): number {
    return this.messages.length;
  }

  /** O(1) lookup by ID. */
  getById(id: string): StoredMessage | undefined {
    return this.indexById.get(id);
  }

  getCommittedRequestState(requestId: string, storeGeneration: string, conversationId?: string): CommittedRequestState | undefined {
    requestId = requestId.toLowerCase();
    if (this.lookupUnavailable()) return undefined;
    const live = this.messages.find(message => message.id === requestId);
    if (live?.role !== 'user' || live.apiRequest?.storeGeneration !== storeGeneration ||
        (conversationId && live.apiRequest.conversationId && live.apiRequest.conversationId !== conversationId)) return undefined;
    try {
      const metadata = this.readGenerationMetadata();
      if (metadata?.generation !== storeGeneration) return undefined;
      if (metadata.unconfirmed) this.latchDeliveryLookup();
      const { publication } = metadata;
      if (!publication || metadata.unconfirmed) return undefined;
      if (!this.matchesPublicationDirectory(publication)) {
        this.latchDeliveryLookup();
        return undefined;
      }
      const fd = openSync(this.storePath, 'r');
      let history: StoredMessage[];
      let activeFile: string;
      try {
        activeFile = fileVersion(fstatSync(fd, { bigint: true }));
        history = JSON.parse(decryptData(readFileSync(fd, 'utf8'), this.config.getEncryptionKey()));
      } finally { closeSync(fd); }
      if (!this.matchesPublication({ file: activeFile, directory: publication.directory })) return undefined;
      if (!Array.isArray(history)) {
        this.latchDeliveryLookup();
        return undefined;
      }
      const saved = history.find(message => message.id === requestId);
      const receipt = saved?.apiRequest;
      if (saved?.role !== 'user' || saved.created_at !== live.created_at ||
          receipt?.storeGeneration !== storeGeneration || receipt.fingerprint !== live.apiRequest.fingerprint ||
          (conversationId && receipt.conversationId && receipt.conversationId !== conversationId)) return undefined;
      const executionState = receipt.state;
      if (activeFile !== publication.file) {
        // A healthy ordinary snapshot can carry a committed receipt forward.
        // Older publications relied on the saved acceptance or settlement as evidence of admission.
        const committed = publication.receiptStates
          ? publication.receiptStates.includes(receiptStateDigest(saved, receipt))
          : receipt.outcome?.accepted === true || !!receipt.replyPublication;
        return committed ? { requestId, executionState, replyMessageId: null } : undefined;
      }
      let replyMessageId: string | null = null;
      if ((executionState === 'completed' || executionState === 'failed') &&
          receipt.replyPublication === (publication.epoch ?? true) && receipt.replyMessageId) {
        const reply = this.messages.find(message => message.id === receipt.replyMessageId);
        const persisted = history.find(message => message.id === receipt.replyMessageId);
        if (reply?.role === 'assistant' && reply.replyRequestId === requestId &&
            persisted?.role === 'assistant' && persisted.replyRequestId === requestId &&
            reply.body === persisted.body && reply.created_at === persisted.created_at) replyMessageId = reply.id;
      }
      return { requestId, executionState, replyMessageId };
    } catch {
      this.latchDeliveryLookup();
      return undefined;
    }
  }

  /** Only explicit delivery admission creates this metadata; history stays an array. */
  deliveryGeneration(): string {
    if (this.retired || this.corruptHistory) throw new Error('Cannot admit delivery with unavailable message history');
    try {
      const existing = this.readGeneration();
      if (existsSync(this.storePath)) return existing ?? this.writeGeneration();
      // A sidecar without its history is incomplete recovery, not the old scope.
      if (existing) {
        this.messages = [];
        this.indexById.clear();
        this.containsAttribution = false;
      }
      const history = JSON.stringify(this.messages);
      this.writeDurably(this.storePath, this.config.getEncryptionKey() ? encryptData(history, this.config.getEncryptionKey()) : history);
      return this.writeGeneration();
    } catch (error) {
      this.latchDeliveryLookup();
      throw error;
    }
  }

  /** Recover execution state without treating an interrupted publication as reply proof. */
  reconcileInterruptedPublication(): void {
    if (this.deliveryLookupLatched() || this.corruptHistory) return;
    try {
      const guard = this.readGenerationMetadata();
      if (!guard?.unconfirmed) return;
      const guarded = guard.publication;
      if (!guarded?.receiptStates || !existsSync(this.storePath) || !this.matchesPublicationDirectory(guarded)) {
        this.writeGeneration();
        return;
      }
      const committedStates = new Set(guarded.receiptStates);
      const cancelled = new Set(guard.cancelled);
      this.messages = this.messages.filter(message => !cancelled.has(message.id));
      for (const message of this.messages) {
        const receipt = message.apiRequest;
        if (receipt?.storeGeneration !== guard.generation) continue;
        if (receipt.state === 'running' || !committedStates.has(receiptStateDigest(message, receipt))) {
          receipt.state = 'outcome_unknown';
        }
        delete receipt.replyMessageId;
        delete receipt.replyPublication;
      }
      this.rebuildIndex();
      const history = JSON.stringify(this.messages, null, 2);
      const key = this.config.getEncryptionKey();
      const file = this.writeDurably(this.storePath, key ? encryptData(history, key) : history, true);
      if (!file || !this.matchesPublication({ file, directory: guarded.directory })) throw new Error('Cannot confirm recovered history');
      const publication = { file, directory: guarded.directory, epoch: randomUUID(), receiptStates: this.receiptDigests(guard.generation) };
      this.writeDurably(this.generationPath, JSON.stringify({ generation: guard.generation, publication, cancelled: guard.cancelled }));
    } catch (error) {
      this.latchDeliveryLookup();
      throw error;
    }
  }

  private receiptDigests(generation: string): string[] {
    return this.messages.flatMap(message => {
      const receipt = message.apiRequest;
      return message.role === 'user' && receipt?.storeGeneration === generation ? [receiptStateDigest(message, receipt)] : [];
    });
  }

  canAcceptDelivery(generation: string): boolean {
    return this.matchesGeneration(generation) && !this.lookupUnavailable() && !this.readGenerationMetadata()?.unconfirmed;
  }

  wasRequestCancelled(id: string): boolean {
    return this.readGenerationMetadata()?.cancelled?.includes(id) ?? false;
  }

  matchesGeneration(expected: string | undefined): boolean {
    return !!expected && !this.retired && !this.corruptHistory && existsSync(this.storePath) && this.readGeneration() === expected;
  }

  assertGeneration(expected: string | undefined): void {
    if (!this.matchesGeneration(expected)) throw new StoreGenerationChangedError();
  }

  assertRequestGeneration(id: string): void {
    const request = this.indexById.get(id)?.apiRequest;
    if (!request) throw new StoreGenerationChangedError();
    this.assertGeneration(request.storeGeneration);
  }

  matchesReplyScope(expected: string): boolean {
    try {
      if (this.lookupUnavailable() || !this.matchesGeneration(expected)) return false;
      const metadata = this.readGenerationMetadata();
      if (metadata?.unconfirmed || (metadata?.publication && !this.matchesPublicationDirectory(metadata.publication))) {
        this.latchDeliveryLookup();
        return false;
      }
      return true;
    } catch {
      this.latchDeliveryLookup();
      return false;
    }
  }

  latchDeliveryLookup(): void {
    if (!this.retired) MessageStoreService.unavailablePaths.add(resolve(this.storePath));
  }

  private deliveryLookupLatched(): boolean {
    return MessageStoreService.unavailablePaths.has(resolve(this.storePath));
  }

  private lookupUnavailable(): boolean {
    if (this.retired || this.corruptHistory || this.deliveryLookupLatched()) return true;
    const dir = dirname(this.storePath);
    const parent = dirname(dir);
    if (basename(parent) !== 'conversations') return false;
    try {
      const entries: unknown = JSON.parse(readFileSync(join(parent, 'tombstones.json'), 'utf8'));
      if (Array.isArray(entries) && entries.every(entry => typeof entry?.id === 'string' && entry.id !== basename(dir))) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    }
    this.latchDeliveryLookup();
    return true;
  }

  private matchesPublicationDirectory(publication: Publication): boolean {
    return publication.directory === identity(statSync(dirname(this.storePath), { bigint: true }));
  }

  private matchesPublication(publication: Publication): boolean {
    return this.matchesPublicationDirectory(publication) &&
      publication.file === fileVersion(statSync(this.storePath, { bigint: true }));
  }

  private readGeneration(): string | undefined {
    return this.readGenerationMetadata()?.generation;
  }

  private readGenerationMetadata(): GenerationMetadata | undefined {
    if (!existsSync(this.generationPath)) return undefined;
    const metadata = JSON.parse(readFileSync(this.generationPath, 'utf8'));
    if (typeof metadata.generation !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(metadata.generation)) {
      throw new Error('Invalid message store generation metadata');
    }
    return metadata;
  }

  private writeGeneration(): string {
    const generation = randomUUID();
    this.writeDurably(this.generationPath, JSON.stringify({ generation }));
    return generation;
  }

  private writeDurably(path: string, content: string, identify = false, syncDirectory = true): string | undefined {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    let version: string | undefined;
    let renamed = false;
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, content, 'utf8');
        fsyncSync(fd);
        if (identify) version = fileVersion(fstatSync(fd, { bigint: true }));
      } finally { closeSync(fd); }
      renameSync(temporary, path);
      renamed = true;
      if (syncDirectory) {
        const directoryFd = openSync(dir, 'r');
        try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      }
    } finally { if (!renamed && existsSync(temporary)) unlinkSync(temporary); }
    return version;
  }

  invalidateDeliveryGeneration(): void {
    // Read disk, not an instance cache: legacy and scoped stores can share this directory.
    try {
      if (existsSync(this.generationPath) || this.messages.some((message) => message.apiRequest)) this.writeGeneration();
    } catch (error) {
      // A failure syncing the directory can leave the replacement generation visible.
      this.latchDeliveryLookup();
      throw error;
    }
  }

  add(
    role: 'user' | 'assistant',
    body: string,
    imageUrls?: string[],
    model?: string,
    attachmentFilenames?: string[],
    request?: { id: string; metadata: StoredApiRequest },
    attachments?: AttachmentMetadata[],
    structuredOutput?: unknown,
    replyRequestId?: string,
  ): StoredMessage {
    if (request && this.indexById.has(request.id)) throw new Error('request message already exists');
    const msg: StoredMessage = {
      id: request?.id ?? randomUUID(),
      role,
      body,
      created_at: new Date().toISOString(),
    };
    if (structuredOutput !== undefined) msg.structuredOutput = structuredOutput;
    if (attachments?.length) msg.attachments = attachments;
    if (request) {
      msg.apiRequest = request.metadata;
      this.containsAttribution = true;
    }
    if (imageUrls?.length) msg.imageUrls = imageUrls;
    if (model) msg.model = model;
    if (attachmentFilenames?.length)
      msg.attachmentFilenames = attachmentFilenames;
    if (role === 'assistant' && replyRequestId) {
      msg.replyRequestId = replyRequestId;
      this.containsAttribution = true;
    }

    this.messages.push(msg);
    this.indexById.set(msg.id, msg);
    this.jsonWriter.schedule();
    return msg;
  }

  /** O(1) body update via Map index. */
  updateBody(id: string, body: string): boolean {
    const msg = this.indexById.get(id);
    if (!msg) return false;
    msg.body = body;
    this.jsonWriter.schedule();
    return true;
  }

  /** O(1) removal via Map index. */
  removeById(id: string, rotateGeneration = true): boolean {
    const msg = this.indexById.get(id);
    if (!msg) return false;
    if (rotateGeneration && msg.apiRequest) this.invalidateDeliveryGeneration();
    this.indexById.delete(id);
    this.messages = this.messages.filter((m) => m.id !== id);
    if (hasAttribution(msg)) this.containsAttribution = this.messages.some(hasAttribution);
    this.jsonWriter.schedule();
    return true;
  }

  async cancelQueuedRequest(id: string): Promise<boolean> {
    const message = this.getById(id);
    const request = message?.apiRequest;
    if (!request || request.state !== 'pending') return false;
    await this.checkpoint(request.storeGeneration, () => {
      this.assertRequestGeneration(id);
      if (this.getById(id) !== message || request.state !== 'pending') throw new StoreGenerationChangedError();
      return () => {
        const previous = this.messages;
        this.messages = previous.filter(row => row !== message);
        this.rebuildIndex();
        return () => {
          this.messages = previous;
          this.rebuildIndex();
        };
      };
    }, { cancelId: id, requirePublication: true });
    return true;
  }

  async saveQueuedRequest(id: string, text: string, policy: 'queue' | 'steer', fallback = false, order?: number): Promise<void> {
    const message = this.getById(id);
    const request = message?.apiRequest;
    if (!message || !request) throw new StoreGenerationChangedError();
    await this.checkpoint(request.storeGeneration, () => {
      this.assertRequestGeneration(id);
      if (this.getById(id) !== message || (request.state !== 'pending' && !(fallback && request.state === 'running'))) {
        throw new StoreGenerationChangedError();
      }
      return () => {
        const { queuedText, queuedPolicy, queuedFallback, state, queueOrder } = request;
        const body = message.body;
        message.body = text;
        if (order !== undefined) request.queueOrder = order;
        Object.assign(request, { queuedText: text, queuedPolicy: policy, queuedFallback: fallback ? true : undefined, state: 'pending' });
        return () => {
          message.body = body;
          Object.assign(request, { queuedText, queuedPolicy, queuedFallback, state, queueOrder });
        };
      };
    }, { requirePublication: true });
  }

  clear(): void {
    this.invalidateDeliveryGeneration();
    this.corruptHistory = false;
    this.messages = [];
    this.indexById.clear();
    this.containsAttribution = false;
    this.jsonWriter.schedule();
  }

  /**
   * Archive the current messages to messages.previous.json, then clear the active store.
   * A single rolling archive is kept (previous is overwritten on each reset).
   */
  reset(): void {
    this.invalidateDeliveryGeneration();
    this.corruptHistory = false;
    if (this.messages.length > 0) {
      try {
        const history = JSON.stringify(this.messages, null, 2);
        const key = this.config.getEncryptionKey();
        this.writeDurably(this.previousMessagesPath, key ? encryptData(history, key) : history);
      } catch (err) {
        if (this.messages.some(message => message.replyRequestId)) this.latchDeliveryLookup();
        console.error('Failed to archive messages to previous:', err);
      }
    }
    this.messages = [];
    this.indexById.clear();
    this.containsAttribution = false;
    this.jsonWriter.schedule();
  }

  async mergeHydratedHistory(messages: StoredMessage[]): Promise<void> {
    if (!Array.isArray(messages)) return;
    const localIds = new Set(this.messages.map(message => message.id));
    // Admission evidence is local to this store and generation.
    const missing = messages.filter(message => !localIds.has(message.id) && !message.apiRequest && !message.replyRequestId);
    if (!missing.length) return;
    this.messages = [...missing, ...this.messages];
    this.rebuildIndex();
    this.jsonWriter.schedule();
    await this.flush(true);
  }

  hydrate(messages: StoredMessage[]): void {
    if (Array.isArray(messages) && messages.length > 0) {
      // Control-plane history can lag acceptance. It must not erase the local
      // delivery checkpoint or turn a running request back into recoverable work.
      const localRequests = new Map(this.messages.filter((message) => message.apiRequest).map((message) => [message.id, message]));
      this.messages = messages.map((message) => {
        const local = localRequests.get(message.id);
        localRequests.delete(message.id);
        return local ?? message;
      });
      this.messages.push(...localRequests.values());
      this.rebuildIndex();
      this.jsonWriter.schedule();
    }
  }

  async finalizeLastAssistant(story: StoryEntry[], activityId?: string | null): Promise<void> {
    const last = this.messages.at(-1);
    if (last?.role !== 'assistant') return;
    const requestId = last.replyRequestId;
    const generation = requestId ? this.getById(requestId)?.apiRequest?.storeGeneration : undefined;
    const apply = () => {
      const previousStory = last.story;
      const previousActivityId = last.activityId;
      last.story = story;
      if (activityId) last.activityId = activityId;
      return () => {
        last.story = previousStory;
        last.activityId = previousActivityId;
      };
    };
    if (requestId && generation && this.getCommittedRequestState(requestId, generation)?.replyMessageId === last.id) {
      await this.checkpoint(generation, () => this.getById(last.id) === last ? apply : undefined);
    } else {
      apply();
      this.jsonWriter.schedule();
    }
  }

  flush(strict = false, checkpoint?: Promise<void>): Promise<void> {
    return checkpoint ?? this.jsonWriter.flush(strict);
  }

  flushRequestAdmission(generation: string | undefined): Promise<void> {
    return this.checkpoint(generation, undefined, { requirePublication: !!generation });
  }

  async saveRequestOutcome(id: string, outcome: NonNullable<StoredApiRequest['outcome']>): Promise<void> {
    const request = this.indexById.get(id)?.apiRequest;
    if (!request) throw new StoreGenerationChangedError();
    this.assertGeneration(request.storeGeneration);
    await this.checkpoint(request.storeGeneration, () => {
      if (this.getById(id)?.apiRequest !== request) throw new StoreGenerationChangedError();
      return () => {
        const previous = request.outcome;
        request.outcome = { ...outcome };
        return () => { request.outcome = previous; };
      };
    }, { requirePublication: true });
  }

  async updateRequestState(
    id: string,
    state: StoredApiRequest['state'],
    reply?: { request: StoredApiRequest; message: StoredMessage; isCurrent: () => boolean },
  ): Promise<void> {
    const request = this.indexById.get(id)?.apiRequest;
    if (!request) {
      if (state === 'running') throw new StoreGenerationChangedError();
      return;
    }
    if (state === 'running') this.assertGeneration(request.storeGeneration);
    await this.checkpoint(request.storeGeneration, replyEpoch => {
      if (this.indexById.get(id)?.apiRequest !== request) {
        if (state === 'running') throw new StoreGenerationChangedError();
        return;
      }
      if (state === 'running') {
        this.assertGeneration(request.storeGeneration);
      }
      const previous = request.state;
      const previousReply = request.replyMessageId;
      const previousPublication = request.replyPublication;
      const ownsReply = replyEpoch !== undefined && (state === 'completed' || state === 'failed') && reply?.request === request &&
        reply.message.role === 'assistant' && reply.message.replyRequestId === id &&
        this.messages.includes(reply.message) && reply.isCurrent();
      return () => {
        request.state = state;
        if (ownsReply) {
          request.replyMessageId = reply.message.id;
          request.replyPublication = replyEpoch;
        } else if (state !== previous) {
          delete request.replyMessageId;
          delete request.replyPublication;
        }
        return () => {
          request.state = previous;
          if (previousReply === undefined) delete request.replyMessageId;
          else request.replyMessageId = previousReply;
          if (previousPublication === undefined) delete request.replyPublication;
          else request.replyPublication = previousPublication;
        };
      };
    }, { requirePublication: state === 'running' || !!reply });
    if (state === 'running') {
      this.assertGeneration(request.storeGeneration);
      if (this.indexById.get(id)?.apiRequest !== request) throw new StoreGenerationChangedError();
    }
  }

  private async checkpoint(
    generation?: string,
    prepare?: (replyEpoch?: ReplyEpoch) => ReceiptMutation | undefined,
    options: { cancelId?: string; requirePublication?: boolean } = {},
  ): Promise<void> {
    const { cancelId, requirePublication } = options;
    const written = this.jsonWriter.scheduleCheckpoint(() => {
      let rollback: (() => void) | undefined;
      let recoveryGuard: GenerationMetadata | undefined;
      try {
        // The legacy writer refuses to publish into a missing conversation directory.
        const directory = identity(statSync(dirname(this.storePath), { bigint: true }));
        const metadata = generation ? this.readGenerationMetadata() : undefined;
        const previous = metadata?.publication;
        if (previous && previous.directory !== directory) this.latchDeliveryLookup();
        const canPublish = !!metadata && metadata.generation === generation && !metadata.unconfirmed && !this.lookupUnavailable();
        if (requirePublication && !canPublish) throw new StoreGenerationChangedError();
        // A replacement file loses the prior reply proof. A verified checkpoint can start a fresh epoch.
        const replyEpoch = canPublish
          ? (previous && this.matchesPublication(previous) ? previous.epoch ?? true : randomUUID())
          : undefined;
        const apply = prepare?.(replyEpoch);
        if (canPublish && this.deliveryLookupLatched()) throw new Error('Cannot confirm the active history scope');
        // This is synchronous inside the writer queue. A reader before it starts sees the previous file and proof.
        const cancelled = cancelId ? [...(metadata?.cancelled ?? []), cancelId] : metadata?.cancelled;
        if (canPublish) {
          recoveryGuard = { generation: metadata.generation, publication: previous, unconfirmed: true, cancelled };
          this.writeDurably(this.generationPath, JSON.stringify(recoveryGuard));
        }
        rollback = apply?.();
        const json = JSON.stringify(this.messages, null, 2);
        const key = this.config.getEncryptionKey();
        const file = this.writeDurably(this.storePath, key ? encryptData(json, key) : json, canPublish);
        if (canPublish) {
          if (!file || !this.matchesPublication({ file, directory }) || this.readGeneration() !== generation) {
            throw new Error('Cannot confirm the active history publication');
          }
          // History and its directory are synced. If this final rename is lost, the durable guard stays in place.
          const epoch = typeof replyEpoch === 'string' ? replyEpoch : undefined;
          const publication = { file, directory, epoch, receiptStates: this.receiptDigests(metadata.generation) };
          this.writeDurably(this.generationPath, JSON.stringify({ generation, publication, cancelled }), false, false);
        }
      } catch (error) {
        rollback?.();
        if (error instanceof StoreGenerationChangedError && !rollback) throw error;
        this.latchDeliveryLookup();
        try {
          if (generation && this.readGeneration() === generation) {
            this.writeDurably(this.generationPath, JSON.stringify(recoveryGuard ?? { generation, unconfirmed: true }));
          }
        } catch { /* The in-process latch remains closed. */ }
        throw error;
      }
    });
    await Promise.all([this.flush(true, written), written]);
  }

  async saveQueueOrder(ids: string[]): Promise<void> {
    const receipts = ids.flatMap((id, index) => {
      const request = this.getById(id)?.apiRequest;
      return request ? [{ id, request, index }] : [];
    });
    const generation = receipts[0]?.request.storeGeneration;
    if (!generation) return;
    await this.checkpoint(generation, () => {
      this.assertGeneration(generation);
      if (receipts.some(({ id, request }) => this.getById(id)?.apiRequest !== request || request.state !== 'pending')) {
        throw new StoreGenerationChangedError();
      }
      return () => {
        const previous = receipts.map(({ request }) => request.queueOrder);
        for (const { request, index } of receipts) request.queueOrder = index;
        return () => receipts.forEach(({ request }, index) => { request.queueOrder = previous[index]; });
      };
    }, { requirePublication: true });
  }

  flushCompletedTurn(): Promise<void> {
    return this.checkpoint();
  }

  async onModuleDestroy(): Promise<void> {
    await this.jsonWriter.flush();
    this.jsonWriter.destroy();
  }

  quiesce(): Promise<void> {
    return this.jsonWriter.quiesce();
  }

  resume(): void {
    this.jsonWriter.resume();
  }

  retire(): void {
    this.retired = true;
    this.jsonWriter.retire();
    MessageStoreService.unavailablePaths.delete(resolve(this.storePath));
  }

  private rebuildIndex(): void {
    this.indexById.clear();
    this.containsAttribution = false;
    for (const msg of this.messages) {
      this.indexById.set(msg.id, msg);
      if (!this.containsAttribution && hasAttribution(msg)) this.containsAttribution = true;
    }
  }
}
