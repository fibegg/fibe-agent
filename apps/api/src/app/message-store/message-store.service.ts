import type { ResponseFormat } from '@shared/response-format';
import type { AttachmentMetadata } from '@shared/types';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
  outcome?: {
    accepted: boolean; messageId?: string; conversationId?: string; resolvedPolicy?: string;
    resolution?: 'started' | 'steered' | 'queued'; fallbackReason?: string;
    executionState?: StoredApiRequest['state']; queueCount?: number; error?: string; reason?: string;
  };
  state: 'pending' | 'running' | 'completed' | 'failed' | 'outcome_unknown';
  replyMessageId?: string;
  /** Matches the generation's current reply epoch only for safely retained associations. */
  replyCommitEpoch?: string;
}

type GenerationMetadata = {
  generation: string;
  directory?: string;
  replyEpoch?: string;
  replyCheckpoints?: Record<string, string>;
};

export interface CommittedRequestState {
  requestId: string;
  executionState: StoredApiRequest['state'];
  replyMessageId: string | null;
}

export type PublicMessage = Omit<StoredMessage, 'replyRequestId' | 'apiRequest'> & {
  apiRequest?: Omit<StoredApiRequest, 'replyMessageId' | 'replyCommitEpoch'>;
  requestId?: string;
};

export function toPublicMessage(message: StoredMessage): PublicMessage {
  const { replyRequestId, ...result } = message;
  if (result.apiRequest) {
    const { replyMessageId: _replyMessageId, replyCommitEpoch: _replyCommitEpoch, ...apiRequest } = result.apiRequest;
    result.apiRequest = apiRequest;
  }
  return result.role === 'assistant' && replyRequestId ? { ...result, requestId: replyRequestId } : result;
}

/** Alias for consumers that import the story-entry type from this module. */
export type StoredStoryEntry = StoryEntry;

export class StoreGenerationChangedError extends Error {
  constructor() { super('STORE_GENERATION_CHANGED'); }
}

@Injectable()
export class MessageStoreService implements OnModuleDestroy {
  private messages: StoredMessage[] = [];
  /** O(1) lookups and mutations by message ID. */
  private readonly indexById = new Map<string, StoredMessage>();
  private readonly storePath: string;
  private readonly previousMessagesPath: string;
  private readonly generationPath: string;
  private readonly jsonWriter: SequentialJsonWriter;
  private observedDirectory?: string;
  private corruptHistory = false;

  constructor(private readonly config: ConfigService) {
    const dir = this.config.getConversationDataDir();
    this.storePath = join(dir, 'messages.json');
    this.previousMessagesPath = join(dir, 'messages.previous.json');
    this.generationPath = join(dir, 'message-store-generation.json');
    this.observedDirectory = this.directoryIdentity();

    this.jsonWriter = new SequentialJsonWriter(
      this.storePath,
      () => this.messages,
      this.config.getEncryptionKey(),
      200, // debounce: rapid successive writes coalesce into one atomic flush
      true, // observe publication of the shared history path
      () => this.fenceOverlappingReplies(),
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
        this.corruptHistory = true;
        console.error('Failed to parse messages.json:', err);
      }
    }
  }

  all(): StoredMessage[] {
    return this.messages;
  }

  /** O(1) count without building a new array. */
  count(): number {
    return this.messages.length;
  }

  /** O(1) lookup by ID. */
  getById(id: string): StoredMessage | undefined {
    return this.indexById.get(id);
  }

  /** Reads the active conversation's acknowledged history without creating a delivery scope. */
  getCommittedRequestState(requestId: string, storeGeneration: string): CommittedRequestState | undefined {
    requestId = requestId.toLowerCase();
    const metadata = this.readReplyGeneration(storeGeneration);
    if (!metadata) return undefined;
    const live = this.indexById.get(requestId);
    if (live?.role !== 'user' || live.apiRequest?.storeGeneration !== storeGeneration) return undefined;

    const unconfirmed = metadata.replyCheckpoints?.[requestId];
    const data = this.jsonWriter.readCommittedContents(unconfirmed);
    if (data === undefined) return undefined;
    const history: StoredMessage[] = JSON.parse(decryptData(data, this.config.getEncryptionKey()));
    if (!Array.isArray(history)) return undefined;
    const saved = history.find(message => message?.id === requestId);
    const receipt = saved?.apiRequest;
    if (saved?.role !== 'user' || saved.created_at !== live.created_at ||
        receipt?.storeGeneration !== storeGeneration || receipt.fingerprint !== live.apiRequest.fingerprint) return undefined;

    const executionState = receipt.state;
    let replyMessageId: string | null = null;
    if (!unconfirmed && metadata.directory && receipt.replyCommitEpoch === (metadata.replyEpoch ?? metadata.generation) && receipt.replyMessageId &&
        (executionState === 'completed' || executionState === 'failed')) {
      const activeReply = this.indexById.get(receipt.replyMessageId);
      const savedReply = history.find(message => message?.id === receipt.replyMessageId);
      if (activeReply?.role === 'assistant' && savedReply?.role === 'assistant' &&
          activeReply.created_at === savedReply.created_at && activeReply.body === savedReply.body) {
        replyMessageId = savedReply.id;
      }
    }
    return { requestId, executionState, replyMessageId };
  }

  /** Only explicit delivery admission creates this metadata; history stays an array. */
  deliveryGeneration(): string {
    if (this.corruptHistory) throw new Error('Cannot admit delivery with corrupt message history');
    const existing = this.readGeneration();
    if (existsSync(this.storePath)) return existing ?? this.writeGeneration();
    // A sidecar without its history is incomplete recovery, not the old scope.
    if (existing) {
      this.messages = [];
      this.indexById.clear();
    }
    const history = JSON.stringify(this.messages);
    this.writeDurably(this.storePath, this.config.getEncryptionKey() ? encryptData(history, this.config.getEncryptionKey()) : history);
    return this.writeGeneration();
  }

  matchesGeneration(expected: string | undefined): boolean {
    return !!expected && !this.corruptHistory && existsSync(this.storePath) && this.readGeneration() === expected;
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
    return !!this.readReplyGeneration(expected);
  }

  get replyDirectory(): string | undefined {
    return this.observedDirectory;
  }

  private directoryIdentity(): string | undefined {
    try {
      const directory = statSync(dirname(this.storePath), { bigint: true });
      return `${directory.dev}:${directory.ino}:${directory.birthtimeNs}`;
    } catch {
      return undefined;
    }
  }

  private isTombstoned(): boolean {
    const directory = dirname(this.storePath);
    const parent = dirname(directory);
    if (basename(parent) !== 'conversations') return false;
    // ConversationManagerService keeps this list beside the named directories.
    try {
      const entries: unknown = JSON.parse(readFileSync(join(parent, 'tombstones.json'), 'utf8'));
      return !Array.isArray(entries) || entries.some(entry =>
        entry?.id === basename(directory) || (typeof entry?.dir === 'string' && resolve(entry.dir) === resolve(directory)));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  private readReplyGeneration(expected: string): GenerationMetadata | undefined {
    if (this.corruptHistory || !existsSync(this.storePath) || this.isTombstoned()) return undefined;
    const directory = this.directoryIdentity();
    const metadata = this.readGenerationMetadata();
    if (!directory || metadata?.generation !== expected ||
        (metadata.directory !== undefined && metadata.directory !== directory)) return undefined;
    if (metadata.directory === undefined && this.observedDirectory && this.observedDirectory !== directory) return undefined;
    this.observedDirectory = directory;
    return metadata;
  }

  private readGenerationMetadata(): GenerationMetadata | undefined {
    if (!existsSync(this.generationPath)) return undefined;
    const metadata = JSON.parse(readFileSync(this.generationPath, 'utf8'));
    if (typeof metadata.generation !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(metadata.generation)) {
      throw new Error('Invalid message store generation metadata');
    }
    return metadata;
  }

  private readGeneration(): string | undefined {
    return this.readGenerationMetadata()?.generation;
  }

  private writeGeneration(): string {
    const generation = randomUUID();
    const directory = this.directoryIdentity();
    this.writeDurably(this.generationPath, JSON.stringify({ generation, directory }));
    this.observedDirectory = directory;
    return generation;
  }

  /** Lost ordering can make an old, previously valid association reappear in the final file. */
  private fenceOverlappingReplies(): void {
    const metadata = this.readGenerationMetadata();
    if (!metadata?.directory) return;
    this.writeDurably(this.generationPath, JSON.stringify({ ...metadata, replyEpoch: randomUUID() }));
  }

  private beginSettlementCheckpoint(id: string, generation: string | undefined): {
    token: string; epoch: string; confirm: () => void;
  } | undefined {
    if (!generation) return undefined;
    const metadata = this.readReplyGeneration(generation);
    if (!metadata || metadata.replyCheckpoints?.[id]) return undefined;
    const token = randomUUID();
    // Install the guard before the history rename, so losing process memory cannot expose an uncertain settlement.
    try {
      this.writeDurably(this.generationPath, JSON.stringify({
        ...metadata,
        directory: metadata.directory ?? this.directoryIdentity(),
        replyCheckpoints: { ...metadata.replyCheckpoints, [id]: token },
      }));
    } catch {
      return undefined;
    }
    return {
      token,
      epoch: metadata.replyEpoch ?? generation,
      confirm: () => {
        try {
          const current = this.readReplyGeneration(generation);
          if (current?.replyCheckpoints?.[id] !== token) return;
          const { replyCheckpoints, ...scope } = current;
          delete replyCheckpoints[id];
          this.writeDurably(this.generationPath, JSON.stringify(Object.keys(replyCheckpoints).length
            ? { ...scope, replyCheckpoints }
            : scope));
        } catch {
          // History was synced. A retained guard only makes this delivery unavailable.
        }
      },
    };
  }

  private writeDurably(path: string, content: string): void {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      renameSync(temporary, path);
      const directoryFd = openSync(dir, 'r');
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }

  private rotateGeneration(): void {
    // Read disk, not an instance cache: legacy and scoped stores can share this directory.
    if (existsSync(this.generationPath) || this.messages.some((message) => message.apiRequest)) this.writeGeneration();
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
    if (request) msg.apiRequest = request.metadata;
    if (imageUrls?.length) msg.imageUrls = imageUrls;
    if (model) msg.model = model;
    if (attachmentFilenames?.length)
      msg.attachmentFilenames = attachmentFilenames;
    if (role === 'assistant' && replyRequestId) msg.replyRequestId = replyRequestId;

    this.messages.push(msg);
    this.indexById.set(msg.id, msg);
    this.jsonWriter.schedule(!!request);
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
    if (rotateGeneration && msg.apiRequest) this.rotateGeneration();
    this.indexById.delete(id);
    this.messages = this.messages.filter((m) => m.id !== id);
    this.jsonWriter.schedule();
    return true;
  }

  clear(): void {
    this.rotateGeneration();
    this.corruptHistory = false;
    this.messages = [];
    this.indexById.clear();
    this.jsonWriter.schedule();
  }

  /**
   * Archive the current messages to messages.previous.json, then clear the active store.
   * A single rolling archive is kept (previous is overwritten on each reset).
   */
  reset(): void {
    this.rotateGeneration();
    this.corruptHistory = false;
    if (this.messages.length > 0) {
      try {
        writeFileSync(
          this.previousMessagesPath,
          JSON.stringify(this.messages, null, 2),
          'utf8',
        );
      } catch (err) {
        console.error('Failed to archive messages to previous:', err);
      }
    }
    this.messages = [];
    this.indexById.clear();
    this.jsonWriter.schedule();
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

  finalizeLastAssistant(story: StoryEntry[], activityId?: string | null): void {
    if (this.messages.length === 0) return;
    const last = this.messages[this.messages.length - 1];
    if (last.role === 'assistant') {
      last.story = story;
      if (activityId) last.activityId = activityId;
      this.jsonWriter.schedule();
    }
  }

  flush(strict = false): Promise<void> {
    return this.jsonWriter.flush(strict);
  }

  async saveRequestOutcome(id: string, outcome: NonNullable<StoredApiRequest['outcome']>): Promise<void> {
    const request = this.indexById.get(id)?.apiRequest;
    if (!request) throw new StoreGenerationChangedError();
    this.assertGeneration(request.storeGeneration);
    request.outcome = { ...outcome };
    this.jsonWriter.schedule(true);
    await this.flush(true);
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
    this.jsonWriter.scheduleCheckpoint(() => {
      if (this.indexById.get(id)?.apiRequest !== request) return;
      if (state === 'running') {
        this.assertGeneration(request.storeGeneration);
      }
      const previous = request.state;
      const previousReply = request.replyMessageId;
      const previousEpoch = request.replyCommitEpoch;
      const terminal = state === 'completed' || state === 'failed';
      const link = terminal && reply?.request === request &&
        reply.message.role === 'assistant' && this.indexById.get(reply.message.id) === reply.message && reply.isCurrent();
      const checkpoint = terminal ? this.beginSettlementCheckpoint(id, request.storeGeneration) : undefined;
      request.state = state;
      if (link && checkpoint) {
        request.replyMessageId = reply.message.id;
        request.replyCommitEpoch = checkpoint.epoch;
      } else if (state !== previous) {
        delete request.replyMessageId;
        delete request.replyCommitEpoch;
      }
      const rollback = () => {
        request.state = previous;
        if (previousReply === undefined) delete request.replyMessageId;
        else request.replyMessageId = previousReply;
        if (previousEpoch === undefined) delete request.replyCommitEpoch;
        else request.replyCommitEpoch = previousEpoch;
      };
      return checkpoint ? { ...checkpoint, rollback } : rollback;
    });
    await this.flush(true);
    if (state === 'running') {
      this.assertGeneration(request.storeGeneration);
      if (this.indexById.get(id)?.apiRequest !== request) throw new StoreGenerationChangedError();
    }
  }

  updateRequestQueueOrder(id: string, queueOrder: number): void {
    const request = this.indexById.get(id)?.apiRequest;
    if (!request) return;
    request.queueOrder = queueOrder;
    this.jsonWriter.schedule();
  }

  async onModuleDestroy(): Promise<void> {
    await this.jsonWriter.flush();
    this.jsonWriter.destroy();
  }

  private rebuildIndex(): void {
    this.indexById.clear();
    for (const msg of this.messages) {
      this.indexById.set(msg.id, msg);
    }
  }
}
