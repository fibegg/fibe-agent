import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '../config/config.service';
import {
  MessageStoreService,
  type StoredMessage,
} from '../message-store/message-store.service';
import {
  ActivityStoreService,
  type StoredActivityEntry,
} from '../activity-store/activity-store.service';
import { SequentialJsonWriter } from '../persistence/sequential-json-writer';
import type { ConversationDataDirProvider } from '../strategies/strategy.types';

export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: string;
  lastMessageAt: string;
  readonly?: boolean;
  system?: boolean;
  hiddenWhenEmpty?: boolean;
  messageCount?: number;
  isProcessing?: boolean;
}

export const TURN_MARKER_FILE = 'turn-in-progress.json';
export const INTERRUPTED_TURN_NOTICE =
  'My last reply was cut off because the Agent restarted. Send your message again to continue.';
export const DEFAULT_CONVERSATION_ID = 'default';
export const DEFAULT_CONVERSATION_TITLE = 'Default';
export const INBOX_CONVERSATION_ID = 'inbox';
export const INBOX_CONVERSATION_TITLE = 'INBOX';
export const EXTERNAL_CONVERSATION_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface ConversationBundle {
  meta: ConversationMeta;
  messageStore: MessageStoreService;
  activityStore: ActivityStoreService;
}

interface ConversationTombstone {
  id: string;
  dir: string;
  tombstonedAt: string;
}

/** Delegates shared config while overriding the conversation data directory. */
class ConversationScopedConfig {
  constructor(
    private readonly dir: string,
    private readonly real: ConfigService,
  ) {}
  getConversationDataDir(): string {
    return this.dir;
  }
  getEncryptionKey() {
    return this.real.getEncryptionKey();
  }
}

/**
 * Persists named conversation stores under `<dataDir>/conversations`; the
 * singleton stores remain the legacy default conversation.
 */
@Injectable()
export class ConversationManagerService implements OnModuleDestroy {
  private readonly logger = new Logger(ConversationManagerService.name);
  private readonly bundles = new Map<string, ConversationBundle>();
  private readonly conversationsDir: string;
  private readonly indexPath: string;
  private readonly tombstonesPath: string;
  private readonly indexWriter: SequentialJsonWriter;
  private cleanupRetryTimer?: NodeJS.Timeout;

  constructor(private readonly config: ConfigService) {
    this.conversationsDir = join(config.getDataDir(), 'conversations');
    this.indexPath = join(this.conversationsDir, 'index.json');
    this.tombstonesPath = join(this.conversationsDir, 'tombstones.json');
    mkdirSync(this.conversationsDir, { recursive: true });
    this.indexWriter = new SequentialJsonWriter(
      this.indexPath,
      () =>
        [...this.bundles.values()].map((b) => {
          const { messageCount: _mc, isProcessing: _ip, ...meta } = b.meta;
          return meta;
        }),
      undefined,
      300, // debounce: rapid touch() calls (one per message) coalesce
    );
    this.loadIndex();
    this.ensureDefaultConversation();
    if (this.retryTombstonedCleanup() > 0) this.scheduleTombstoneRetry();
  }

  onModuleDestroy(): Promise<void> {
    this.indexWriter.destroy();
    return this.indexWriter.flush();
  }

  list(): ConversationMeta[] {
    return [...this.bundles.values()]
      .map((b) => this.enrichedMeta(b))
      .filter((meta) => !meta.hiddenWhenEmpty || (meta.messageCount ?? 0) > 0)
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  }

  get(id: string): ConversationBundle | undefined {
    return this.bundles.get(id);
  }

  /** The default ID retains the legacy single-conversation directory. */
  getOrCreate(id: string): ConversationBundle {
    const existing = this.bundles.get(id);
    if (existing) return existing;
    return this.createBundle(id);
  }

  messages(id: string): StoredMessage[] {
    return this.requireExistingOrDefault(id).messageStore.all();
  }

  activities(id: string): StoredActivityEntry[] {
    return this.requireExistingOrDefault(id).activityStore.all();
  }

  dataDirProvider(id: string): ConversationDataDirProvider {
    return {
      getConversationDataDir: () => this.convDir(id),
      getDefaultConversationDataDir: () => this.config.getConversationDataDir(),
      getConversationId: () => id,
    };
  }

  dataDirFor(id: string): string {
    return this.convDir(id);
  }

  create(title?: string): ConversationMeta {
    return this.createWithId(randomUUID(), title);
  }

  /** Idempotently create a conversation with a caller-provided safe ID. */
  createWithId(id: string, title?: string): ConversationMeta {
    const normalizedId = id.trim();
    if (!EXTERNAL_CONVERSATION_ID_PATTERN.test(normalizedId)) {
      throw new Error('conversation id must be 1-128 URL-safe characters');
    }
    const existing = this.bundles.get(normalizedId);
    if (existing) {
      if (
        !this.isProtected(normalizedId) &&
        typeof title === 'string' &&
        title.trim()
      ) {
        existing.meta.title = title.trim();
        this.flushIndex();
      }
      return this.enrichedMeta(existing);
    }
    const now = new Date().toISOString();
    const meta: ConversationMeta = {
      id: normalizedId,
      title: title ?? 'New chat',
      createdAt: now,
      lastMessageAt: now,
      readonly: false,
      system: false,
      hiddenWhenEmpty: false,
    };
    const bundle = this.createBundle(normalizedId, meta);
    this.logger.log(`Conversation created: ${normalizedId}`);
    return this.enrichedMeta(bundle);
  }

  setTitle(id: string, title: string): boolean {
    if (this.isProtected(id)) return false;
    const bundle = this.bundles.get(id);
    if (!bundle) return false;
    bundle.meta.title = title;
    this.flushIndex();
    return true;
  }

  touch(id: string): void {
    const bundle = this.bundles.get(id);
    if (!bundle) return;
    bundle.meta.lastMessageAt = new Date().toISOString();
    this.flushIndex();
  }

  /** The default conversation falls back to its legacy Claude marker. */
  getClaudeSessionMarker(id: string): string | null {
    return (
      this.readSessionMarker(join(this.convDir(id), '.claude_session')) ??
      (id === DEFAULT_CONVERSATION_ID
        ? this.readSessionMarker(
            join(this.claudeWorkspaceDir(id), '.claude_session'),
          )
        : null)
    );
  }

  /** Writes or clears the Claude marker used to import native sessions. */
  setClaudeSessionMarker(id: string, sessionId: string | null): boolean {
    const dir = this.convDir(id);
    const markerPath = join(dir, '.claude_session');
    try {
      if (sessionId?.trim()) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(markerPath, sessionId.trim());
      } else {
        if (existsSync(markerPath)) rmSync(markerPath, { force: true });
        if (id === DEFAULT_CONVERSATION_ID) {
          const legacyPath = join(
            this.claudeWorkspaceDir(id),
            '.claude_session',
          );
          if (existsSync(legacyPath)) rmSync(legacyPath, { force: true });
        }
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Failed to update Claude session marker for ${id}: ${err}`,
      );
      return false;
    }
  }

  delete(id: string, beforeCleanup?: () => void): boolean {
    if (this.isProtected(id)) return false;
    const bundle = this.bundles.get(id);
    if (!bundle) return false;
    try {
      bundle.messageStore.invalidateDeliveryGeneration();
    } catch (error) {
      this.logger.warn(`Failed to invalidate deliveries for ${id}: ${error}`);
      return false;
    }
    beforeCleanup?.();
    this.bundles.delete(id);
    this.flushIndex();
    const dir = this.convDir(id);
    if (!this.removeConversationDir(id, dir)) {
      bundle.messageStore.latchDeliveryLookup();
      this.markTombstoned(id, dir);
    }
    this.logger.log(`Conversation deleted: ${id}`);
    return true;
  }

  private convDir(id: string): string {
    // 'default' uses the legacy getConversationDataDir() path so existing
    // single-conversation installs are unaffected.
    if (id === DEFAULT_CONVERSATION_ID)
      return this.config.getConversationDataDir();
    return join(this.conversationsDir, id);
  }

  private turnMarkerPath(id: string): string {
    return join(this.convDir(id), TURN_MARKER_FILE);
  }

  /** Records that a turn is in progress; removed when the turn ends on any path. */
  markTurnStarted(id: string, userMessageId?: string): void {
    try {
      const path = this.turnMarkerPath(id);
      mkdirSync(this.convDir(id), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          startedAt: new Date().toISOString(),
          ...(userMessageId ? { userMessageId } : {}),
        }),
      );
      renameSync(tmp, path);
    } catch (err) {
      this.logger.warn(`Could not write turn marker for ${id}: ${err}`);
    }
  }

  clearTurnMarker(id: string): void {
    try {
      rmSync(this.turnMarkerPath(id), { force: true });
    } catch (err) {
      this.logger.warn(`Could not clear turn marker for ${id}: ${err}`);
    }
  }

  /**
   * Appends one notice to every conversation whose turn was cut off by a
   * process restart. The message is persisted before the marker is removed.
   */
  async recoverInterruptedTurns(): Promise<string[]> {
    const recovered: string[] = [];
    for (const [id, bundle] of this.bundles) {
      if (!existsSync(this.turnMarkerPath(id))) continue;
      try {
        bundle.messageStore.add('assistant', INTERRUPTED_TURN_NOTICE);
        await bundle.messageStore.flush(true);
        this.clearTurnMarker(id);
        this.touch(id);
        recovered.push(id);
      } catch (err) {
        this.logger.warn(`Could not record interrupted turn for ${id}: ${err}`);
      }
    }
    return recovered;
  }

  private claudeWorkspaceDir(id: string): string {
    return join(this.convDir(id), 'claude_workspace');
  }

  private readSessionMarker(path: string): string | null {
    if (!existsSync(path)) return null;
    try {
      const stored = readFileSync(path, 'utf8').trim();
      return stored || null;
    } catch {
      return null;
    }
  }

  private createBundle(
    id: string,
    meta?: ConversationMeta,
  ): ConversationBundle {
    const dir = this.convDir(id);
    mkdirSync(dir, { recursive: true });

    const scopedConfig = new ConversationScopedConfig(
      dir,
      this.config,
    ) as unknown as ConfigService;
    const messageStore = new MessageStoreService(scopedConfig);
    const activityStore = new ActivityStoreService(scopedConfig);

    const now = new Date().toISOString();
    const resolvedMeta: ConversationMeta = meta ?? {
      id,
      title: this.defaultTitleFor(id),
      createdAt: now,
      lastMessageAt: now,
    };
    this.applySystemFlags(resolvedMeta);

    const bundle: ConversationBundle = {
      meta: resolvedMeta,
      messageStore,
      activityStore,
    };
    this.bundles.set(id, bundle);
    this.flushIndex();
    return bundle;
  }

  private loadIndex(): void {
    if (!existsSync(this.indexPath)) return;
    try {
      const raw = readFileSync(this.indexPath, 'utf8');
      const metas: ConversationMeta[] = JSON.parse(raw);
      for (const meta of metas) {
        if (!this.bundles.has(meta.id)) {
          this.applySystemFlags(meta);
          this.createBundle(meta.id, meta);
        }
      }
    } catch {
      this.logger.warn('Failed to parse conversations index, starting fresh');
    }
  }

  private ensureDefaultConversation(): void {
    this.ensureSystemConversation(
      DEFAULT_CONVERSATION_ID,
      DEFAULT_CONVERSATION_TITLE,
    );
    this.ensureSystemConversation(
      INBOX_CONVERSATION_ID,
      INBOX_CONVERSATION_TITLE,
    );
  }

  private ensureSystemConversation(id: string, title: string): void {
    const existing = this.bundles.get(id);
    if (existing) {
      if (existing.meta.title !== title) {
        existing.meta.title = title;
        this.flushIndex();
      }
      this.applySystemFlags(existing.meta);
      return;
    }
    const now = new Date().toISOString();
    this.createBundle(id, {
      id,
      title,
      createdAt: now,
      lastMessageAt: now,
    });
  }

  private requireExistingOrDefault(id: string): ConversationBundle {
    if (id === DEFAULT_CONVERSATION_ID || id === INBOX_CONVERSATION_ID) {
      return this.getOrCreate(id);
    }
    const bundle = this.get(id);
    if (!bundle) throw new Error(`Conversation not found: ${id}`);
    return bundle;
  }

  private enrichedMeta(bundle: ConversationBundle): ConversationMeta {
    this.applySystemFlags(bundle.meta);
    return {
      ...bundle.meta,
      messageCount: bundle.messageStore.count(),
    };
  }

  private applySystemFlags(meta: ConversationMeta): void {
    if (meta.id === DEFAULT_CONVERSATION_ID) {
      meta.title = DEFAULT_CONVERSATION_TITLE;
      meta.readonly = false;
      meta.system = false;
      meta.hiddenWhenEmpty = false;
      return;
    }
    if (meta.id === INBOX_CONVERSATION_ID) {
      meta.title = INBOX_CONVERSATION_TITLE;
      meta.readonly = true;
      meta.system = true;
      meta.hiddenWhenEmpty = true;
      return;
    }
    meta.readonly = false;
    meta.system = false;
    meta.hiddenWhenEmpty = false;
  }

  private defaultTitleFor(id: string): string {
    if (id === DEFAULT_CONVERSATION_ID) return DEFAULT_CONVERSATION_TITLE;
    if (id === INBOX_CONVERSATION_ID) return INBOX_CONVERSATION_TITLE;
    return 'New chat';
  }

  private isProtected(id: string): boolean {
    return id === DEFAULT_CONVERSATION_ID || id === INBOX_CONVERSATION_ID;
  }

  private flushIndex(): void {
    this.indexWriter.schedule();
  }

  private removeConversationDir(id: string, dir: string): boolean {
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      return !existsSync(dir);
    } catch (err) {
      this.logger.warn(
        `Failed to remove conversation dir ${dir} for ${id}: ${err}`,
      );
      return false;
    }
  }

  private markTombstoned(id: string, dir: string): void {
    const tombstones = this.readTombstones();
    const existing = tombstones.find((entry) => entry.id === id);
    if (existing) {
      existing.dir = dir;
      existing.tombstonedAt = new Date().toISOString();
    } else {
      tombstones.push({ id, dir, tombstonedAt: new Date().toISOString() });
    }
    this.writeTombstones(tombstones);
    this.scheduleTombstoneRetry();
  }

  private retryTombstonedCleanup(): number {
    const remaining = this.readTombstones().filter(
      (entry) => !this.removeConversationDir(entry.id, entry.dir),
    );
    this.writeTombstones(remaining);
    return remaining.length;
  }

  private scheduleTombstoneRetry(): void {
    if (this.cleanupRetryTimer) return;
    this.cleanupRetryTimer = setTimeout(() => {
      this.cleanupRetryTimer = undefined;
      if (this.retryTombstonedCleanup() > 0) this.scheduleTombstoneRetry();
    }, 30_000);
    this.cleanupRetryTimer.unref?.();
  }

  private readTombstones(): ConversationTombstone[] {
    if (!existsSync(this.tombstonesPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.tombstonesPath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is ConversationTombstone =>
          typeof entry?.id === 'string' &&
          typeof entry.dir === 'string' &&
          typeof entry.tombstonedAt === 'string',
      );
    } catch (err) {
      this.logger.warn(`Failed to read conversation tombstones: ${err}`);
      return [];
    }
  }

  private writeTombstones(tombstones: ConversationTombstone[]): void {
    try {
      if (tombstones.length === 0) {
        if (existsSync(this.tombstonesPath))
          rmSync(this.tombstonesPath, { force: true });
        return;
      }
      writeFileSync(
        this.tombstonesPath,
        JSON.stringify(tombstones, null, 2),
        'utf8',
      );
    } catch (err) {
      this.logger.warn(`Failed to write conversation tombstones: ${err}`);
    }
  }
}
