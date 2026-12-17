import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { asRecord } from '../provider-usage/provider-usage.snapshot';
import { INTERRUPTED_MESSAGE } from './strategy.types';

const launchError =
  'Could not launch Pi. Set PI_VERSION or install pi on PATH.';
type RecordData = Record<string, unknown>;
interface Pending {
  resolve(data: RecordData): void;
  reject(error: Error): void;
}

// Never echo upstream payloads, stderr, or prompts into logs or Chat.
export function piError(detail: unknown): Error {
  const message = typeof detail === 'string' ? detail : '';
  if (/429|rate.limit|quota|insufficient (funds|credits)/i.test(message))
    return new Error('Pi provider quota or rate limit exceeded');
  if (/401|403|unauthori[sz]ed|api.key|authentication/i.test(message))
    return new Error('Pi provider authentication failed. Check your API key.');
  if (/model not found|no model/i.test(message))
    return new Error(
      'Pi model unavailable. Refresh models or check credentials.',
    );
  if (/ECONNREFUSED|fetch failed|connect timeout/i.test(message))
    return new Error('Pi could not connect to the model endpoint');
  return new Error('Pi provider request failed');
}

// Pi uses typed JSONL records, not JSON-RPC. Session events have no request ID.
// Only one prompt may own this process until the entire retry loop settles.
export class PiRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<string, Pending>();
  private turn?: { event(data: RecordData): void; fail(error: Error): void };
  // A local timeout detaches the caller before Pi has stopped its tools.
  private unsettled = false;
  private sequence = 0;
  private closed = false;
  private buffer = '';

  constructor(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    args: string[],
  ) {
    this.child = spawn(command, ['--mode', 'rpc', ...args], {
      cwd,
      env,
      stdio: 'pipe',
    });
    this.child.stderr.resume();
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (data: string) => this.read(data));
    this.child.stdin.on('error', () => this.fail(new Error('Pi input closed')));
    this.child.stdout.on('error', () =>
      this.fail(new Error('Pi output closed')),
    );
    this.child.on('error', () => this.fail(new Error(launchError)));
    this.exited = new Promise((resolve) => {
      this.child.once('close', () => {
        this.fail(new Error('Pi exited before completing the request'));
        resolve();
      });
    });
  }

  get alive(): boolean {
    return !this.closed;
  }

  private read(data: string): void {
    // Split only on LF. Unicode line separators can occur inside JSON strings.
    const lines = (this.buffer + data).split('\n');
    this.buffer = lines.pop() ?? '';
    if (this.buffer.length > 64 * 1024 * 1024)
      return this.fail(new Error('Pi record too large'));
    for (const line of lines) {
      if (this.closed || !line.trim()) continue;
      try {
        const record = asRecord(JSON.parse(line));
        if (record.type === 'response') {
          const pending = this.pending.get(String(record.id));
          if (!pending) continue;
          if (record.success === true) pending.resolve(asRecord(record.data));
          else pending.reject(piError(record.error));
        } else if (record.type === 'extension_ui_request') {
          // Fibe dialogs use fibe-local. Never leave a headless extension waiting.
          if (
            ['input', 'select', 'editor', 'confirm'].includes(
              String(record.method),
            )
          ) {
            this.send({
              type: 'extension_ui_response',
              id: record.id,
              cancelled: true,
            });
          }
        } else {
          this.turn?.event(record);
        }
      } catch {
        this.fail(new Error('Invalid Pi event stream'));
      }
    }
  }

  private send(record: RecordData): void {
    if (this.child.pid === undefined) throw new Error(launchError);
    if (this.closed || !this.child.stdin.writable)
      throw new Error('Pi process is unavailable');
    this.child.stdin.write(JSON.stringify(record) + '\n');
  }

  request(
    type: string,
    fields: RecordData = {},
    timeout = 30_000,
  ): Promise<RecordData> {
    return new Promise((resolve, reject) => {
      const id = String(++this.sequence);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi timed out waiting for ' + type));
      }, timeout);
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      this.pending.set(id, {
        resolve(data) {
          done();
          resolve(data);
        },
        reject(error) {
          done();
          reject(error);
        },
      });
      try {
        this.send({ ...fields, type, id });
      } catch (error) {
        done();
        reject(error);
      }
    });
  }

  prompt(
    message: string,
    onEvent: (data: RecordData) => void,
    timeout: number,
  ): Promise<void> {
    if (this.turn || this.unsettled)
      return Promise.reject(new Error('Pi is already processing a turn'));
    return new Promise<void>((resolve, reject) => {
      let accepted = false;
      let settled = false;
      const timer = setTimeout(
        () => finish(new Error('Pi turn timed out')),
        timeout,
      );
      const finish = (error?: Error) => {
        if (!error && !(accepted && settled)) return;
        clearTimeout(timer);
        this.turn = undefined;
        if (error) reject(error);
        else resolve();
      };
      this.unsettled = true;
      this.turn = {
        event: (data) => {
          if (data.type !== 'agent_settled') return onEvent(data);
          this.unsettled = false;
          settled = true;
          finish(data.aborted ? new Error(INTERRUPTED_MESSAGE) : undefined);
        },
        fail: finish,
      };
      void this.request('prompt', { message }).then((data) => {
        accepted = data.disposition === 'started';
        if (!accepted) this.unsettled = false;
        finish(
          accepted ? undefined : new Error('Pi did not start a model turn'),
        );
      }, finish);
    });
  }

  private fail(error: Error): void {
    this.closed = true;
    for (const request of this.pending.values()) request.reject(error);
    this.turn?.fail(error);
  }

  async close(interrupt = false): Promise<void> {
    if (!this.closed) {
      if (interrupt && this.unsettled) {
        // Fibe owns the queue. Pi's abort resumes any pending native follow-ups.
        await this.request('clear_queue', {}, 1000).catch(() => undefined);
        await this.request('abort', {}, 2000).catch(() => undefined);
      }
      this.fail(
        new Error(interrupt ? INTERRUPTED_MESSAGE : 'Pi process stopped'),
      );
    }
    this.child.stdin.end();
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    try {
      await this.exited;
    } finally {
      clearTimeout(kill);
    }
  }
}
