import { readFileSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { encryptData } from '../crypto/crypto.util';

type Checkpoint = { rollback: () => void; confirm: () => void; token: string };
type PrepareCheckpoint = () => Checkpoint | (() => void) | undefined;
type PendingSnapshot = { data: string; token?: string };
type Publication = {
  committed?: string;
  pending: Set<PendingSnapshot>;
  overlapping?: boolean;
  overlapFenced?: boolean;
  previousFailed?: boolean;
  failed?: PendingSnapshot;
};

/** Serializes atomic JSON writes, optionally coalescing them behind a debounce. */
export class SequentialJsonWriter {
  // Message stores for the legacy default path can have separate writers.
  private static readonly publications = new Map<string, Publication>();
  private chain: Promise<{ error?: unknown }> = Promise.resolve({});
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private acknowledgeNextWrite = false;

  constructor(
    private readonly filePath: string,
    private readonly getSnapshot: () => unknown,
    private readonly encryptionKey?: string,
    private readonly debounceMs = 0,
    private readonly trackCommits = false,
    private readonly fenceOverlap?: () => void,
  ) {}

  /** Schedules an immediate chained write or a debounced one. */
  schedule(acknowledge = false): void {
    if (this.debounceMs > 0) {
      this.acknowledgeNextWrite ||= acknowledge;
      if (this.debounceTimer !== null) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.flushDebouncedWrite();
      }, this.debounceMs);
    } else {
      this.enqueueWrite(acknowledge);
    }
  }

  /** Applies a mutation only for its own write and rolls it back before the next snapshot on failure. */
  scheduleCheckpoint(prepare: PrepareCheckpoint): void {
    this.destroy();
    this.enqueueWrite(true, prepare);
  }

  /** Flushes and waits for pending writes. */
  async flush(strict = false): Promise<void> {
    if (this.debounceMs > 0 && this.debounceTimer !== null) {
      this.flushDebouncedWrite();
    }
    const result = await this.chain;
    if (strict && 'error' in result) throw result.error;
  }

  /** Reads the active file, keeping its prior version visible until a tracked replacement is acknowledged. */
  readCommittedContents(unconfirmedCheckpoint?: string): string | undefined {
    const data = this.readContents();
    const publications = SequentialJsonWriter.publications;
    const publication = publications.get(this.filePath);
    if (publication) {
      if (publication.overlapping || publication.previousFailed) return undefined;
      if (unconfirmedCheckpoint) {
        // On restart there is no prior acknowledged view for an unconfirmed checkpoint.
        const checkpoint = publication.pending.values().next().value ?? publication.failed;
        return checkpoint?.token === unconfirmedCheckpoint ? publication.committed : undefined;
      }
      if (data !== undefined &&
          (publication.failed?.data === data || [...publication.pending].some(snapshot => snapshot.data === data))) {
        return publication.committed;
      }
      if (publication.pending.size === 0) publications.delete(this.filePath);
    }
    if (unconfirmedCheckpoint) return undefined;
    return data;
  }

  /** Cancels a pending debounce after the final flush. */
  destroy(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.acknowledgeNextWrite = false;
  }

  private flushDebouncedWrite(): void {
    const acknowledge = this.acknowledgeNextWrite;
    this.destroy();
    this.enqueueWrite(acknowledge);
  }

  private enqueueWrite(acknowledge: boolean, prepare?: PrepareCheckpoint): void {
    this.chain = this.chain
      .then(async () => {
        await this.writeSnapshot(acknowledge, prepare);
        return {};
      })
      .catch((err) => {
        console.error('SequentialJsonWriter failed:', err);
        return { error: err };
      });
  }

  private async writeSnapshot(acknowledge: boolean, prepare?: PrepareCheckpoint): Promise<void> {
    const prepared = prepare?.();
    const checkpoint = typeof prepared === 'function' ? undefined : prepared;
    try {
      const json = JSON.stringify(this.getSnapshot(), null, 2);
      const data = this.encryptionKey ? encryptData(json, this.encryptionKey) : json;
      if (this.trackCommits) await this.publishTracked(data, acknowledge, checkpoint);
      else await this.writeAtomically(data);
    } catch (error) {
      const rollback = typeof prepared === 'function' ? prepared : prepared?.rollback;
      rollback?.();
      throw error;
    }
  }

  private async publishTracked(data: string, acknowledge: boolean, checkpoint?: Checkpoint): Promise<void> {
    const publications = SequentialJsonWriter.publications;
    const previous = publications.get(this.filePath);
    const publication: Publication = previous?.pending.size ? previous : {
      pending: new Set(),
      previousFailed: !!previous?.failed,
    };
    const snapshot = { data, token: checkpoint?.token };
    if (publication.pending.size > 0) {
      publication.overlapping = true;
      publication.committed = undefined;
    }
    publications.set(this.filePath, publication);
    publication.pending.add(snapshot);
    try {
      if (publication.overlapping && !publication.overlapFenced) {
        this.fenceOverlap?.();
        publication.overlapFenced = true;
      }
      if (acknowledge && !publication.overlapping && !publication.previousFailed) {
        const contents = await readFile(this.filePath, 'utf8').catch(() => undefined);
        if (!publication.overlapping) publication.committed = contents;
      }
      await this.writeAtomically(data, !!checkpoint);
      if (checkpoint && !publication.overlapping && this.readContents() === data) checkpoint.confirm();
    } catch (error) {
      publication.failed = snapshot;
      throw error;
    } finally {
      publication.pending.delete(snapshot);
      if (publication.pending.size === 0 && !publication.failed) publications.delete(this.filePath);
    }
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

  private async writeAtomically(data: string, requireDirectorySync = false): Promise<void> {
    const tempPath = this.nextTempPath();
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      handle = await open(tempPath, 'wx', 0o600);
      await handle.writeFile(data, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;

      await rename(tempPath, this.filePath);
      await this.syncDirectory(dirname(this.filePath), requireDirectorySync);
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

  private async syncDirectory(dir: string, strict: boolean): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(dir, 'r');
      await handle.sync();
    } catch (error) {
      if (strict) throw error;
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
