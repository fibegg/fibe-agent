import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { encryptData } from '../crypto/crypto.util';

/** Serializes atomic JSON writes, optionally coalescing them behind a debounce. */
export class SequentialJsonWriter {
  private chain: Promise<void> = Promise.resolve();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private writeError: unknown;
  private retired = false;
  private suspended = false;

  constructor(
    private readonly filePath: string,
    private readonly getSnapshot: () => unknown,
    private readonly encryptionKey?: string,
    private readonly debounceMs = 0,
    private readonly onWriteFailure?: () => void,
  ) {}

  /** Schedules an immediate chained write or a debounced one. */
  schedule(): void {
    if (this.retired || this.suspended) return;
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

  /** Put an identified checkpoint in the same writer queue as ordinary snapshots. */
  scheduleCheckpoint(write: () => void): Promise<void> {
    if (this.retired || this.suspended) return Promise.reject(new Error('Cannot checkpoint a closed store'));
    const checkpoint = this.chain.then(() => {
      if (this.retired) throw new Error('Cannot checkpoint a retired store');
      const pending = this.debounceTimer;
      write();
      // Only a successful snapshot has covered the independently scheduled write.
      if (pending !== null && this.debounceTimer === pending) this.destroy();
    });
    this.chain = checkpoint.then(
      () => { this.writeError = undefined; },
      (error: unknown) => { this.writeError = error; },
    );
    return checkpoint;
  }

  /** Flushes and waits for pending writes. */
  async flush(strict = false): Promise<void> {
    if (this.debounceMs > 0 && this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      this.enqueueWrite();
    }
    await this.chain;
    if (strict && this.writeError !== undefined) throw this.writeError;
  }

  /** Cancels a pending debounce after the final flush. */
  destroy(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  quiesce(): Promise<void> {
    const pending = this.flush();
    this.suspended = true;
    return pending;
  }

  resume(): void {
    this.suspended = false;
  }

  retire(): void {
    this.retired = true;
    this.destroy();
  }

  private enqueueWrite(): void {
    this.chain = this.chain
      .then(async () => {
        if (this.retired) return;
        await this.writeSnapshot();
        this.writeError = undefined;
      })
      .catch((err) => {
        this.writeError = err;
        this.onWriteFailure?.();
        console.error('SequentialJsonWriter failed:', err);
      });
  }

  private async writeSnapshot(): Promise<void> {
    const json = JSON.stringify(this.getSnapshot(), null, 2);
    const dataToWrite = this.encryptionKey
      ? encryptData(json, this.encryptionKey)
      : json;
    await this.writeAtomically(dataToWrite);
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
      this.onWriteFailure?.();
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
      this.onWriteFailure?.();
      /* Best-effort: some filesystems do not allow fsync on directories. */
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          this.onWriteFailure?.();
          /* ignore close errors */
        }
      }
    }
  }
}
