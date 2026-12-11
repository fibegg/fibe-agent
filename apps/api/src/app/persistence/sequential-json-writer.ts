import { readFileSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { encryptData } from '../crypto/crypto.util';

type PrepareCheckpoint = () => (() => void) | undefined;
type PendingSnapshot = { data: string };
type Publication = {
  committed?: string;
  pending: Set<PendingSnapshot>;
  initializing?: Promise<void>;
  failed?: string;
};

/** Serializes atomic JSON writes, optionally coalescing them behind a debounce. */
export class SequentialJsonWriter {
  // Message stores for the legacy default path can have separate writers.
  private static readonly publications = new Map<string, Publication>();
  private chain: Promise<{ error?: unknown }> = Promise.resolve({});
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly filePath: string,
    private readonly getSnapshot: () => unknown,
    private readonly encryptionKey?: string,
    private readonly debounceMs = 0,
    private readonly trackCommits = false,
  ) {}

  /** Schedules an immediate chained write or a debounced one. */
  schedule(): void {
    if (this.debounceMs > 0) {
      if (this.debounceTimer !== null) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        this.enqueueWrite();
      }, this.debounceMs);
    } else {
      this.enqueueWrite();
    }
  }

  /** Applies a mutation only for its own write and rolls it back before the next snapshot on failure. */
  scheduleCheckpoint(prepare: PrepareCheckpoint): void {
    this.destroy();
    this.enqueueWrite(prepare);
  }

  /** Flushes and waits for pending writes. */
  async flush(strict = false): Promise<void> {
    if (this.debounceMs > 0 && this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      this.enqueueWrite();
    }
    const result = await this.chain;
    if (strict && 'error' in result) throw result.error;
  }

  /** Reads the active file, keeping its prior version visible until a tracked replacement is acknowledged. */
  readCommittedContents(): string | undefined {
    const data = this.readContents();
    const publications = SequentialJsonWriter.publications;
    const publication = publications.get(this.filePath);
    if (!publication || publication.initializing) return data;
    if (data !== undefined &&
        (publication.failed === data || [...publication.pending].some(snapshot => snapshot.data === data))) {
      return publication.committed;
    }
    if (publication.pending.size === 0) publications.delete(this.filePath);
    return data;
  }

  /** Cancels a pending debounce after the final flush. */
  destroy(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private enqueueWrite(prepare?: PrepareCheckpoint): void {
    this.chain = this.chain
      .then(async () => {
        await this.writeSnapshot(prepare);
        return {};
      })
      .catch((err) => {
        console.error('SequentialJsonWriter failed:', err);
        return { error: err };
      });
  }

  private async writeSnapshot(prepare?: PrepareCheckpoint): Promise<void> {
    const rollback = prepare?.();
    try {
      const json = JSON.stringify(this.getSnapshot(), null, 2);
      const data = this.encryptionKey ? encryptData(json, this.encryptionKey) : json;
      if (this.trackCommits) await this.publishTracked(data);
      else await this.writeAtomically(data);
    } catch (error) {
      rollback?.();
      throw error;
    }
  }

  private async publishTracked(data: string): Promise<void> {
    const publications = SequentialJsonWriter.publications;
    const publication = publications.get(this.filePath) ?? this.beginPublication();
    const snapshot = { data };
    publications.set(this.filePath, publication);
    publication.pending.add(snapshot);
    try {
      await publication.initializing;
      await this.writeAtomically(data);
      if ((publication.pending.size > 1 || publication.failed !== undefined) && this.readContents() === data) {
        publication.committed = data;
        publication.failed = undefined;
      }
    } catch (error) {
      if (this.readContents() === data) publication.failed = data;
      throw error;
    } finally {
      publication.pending.delete(snapshot);
      if (publication.pending.size === 0 &&
          (publication.failed === undefined || this.readContents() !== publication.failed)) {
        publications.delete(this.filePath);
      }
    }
  }

  private beginPublication(): Publication {
    const publication: Publication = { pending: new Set() };
    publication.initializing = readFile(this.filePath, 'utf8').then(
      data => { publication.committed = data; },
      () => undefined,
    ).finally(() => { publication.initializing = undefined; });
    return publication;
  }

  private readContents(): string | undefined {
    try {
      return readFileSync(this.filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  private nextTempPath(): string {
    const dir = dirname(this.filePath);
    const file = basename(this.filePath);
    return join(
      dir,
      `.${file}.${process.pid}.${randomUUID()}.tmp`,
    );
  }

  private async writeAtomically(data: string): Promise<void> {
    const tempPath = this.nextTempPath();
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      handle = await open(tempPath, 'wx', 0o600);
      await handle.writeFile(data, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;

      await rename(tempPath, this.filePath);
      await this.syncDirectory(dirname(this.filePath));
    } catch (err) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          /* ignore close errors */
        }
      }
      try {
        await unlink(tempPath);
      } catch {
        /* ignore cleanup errors */
      }
      throw err;
    }
  }

  private async syncDirectory(dir: string): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(dir, 'r');
      await handle.sync();
    } catch {
      /* Best-effort: some filesystems do not allow fsync on directories. */
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          /* ignore close errors */
        }
      }
    }
  }
}
