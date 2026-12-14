import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ChildProcess, spawn } from 'node:child_process';
import {
  setManagedFibeMcpOverride,
  type McpServerEntry,
} from '../config/mcp-config-writer';
import { writeMcpConfig } from '../config/mcp-config-writer';

const LISTENING_PATTERN = /fibe-mcp listening on (http:\/\/127\.0\.0\.1:(\d+)\/mcp)/;
const STARTUP_TIMEOUT_MS = 4000;
const RESTART_DELAY_MS = 1000;
const MAX_CONSECUTIVE_RESTARTS = 5;

export interface FibeMcpDaemonSpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

/**
 * Extracts a built-in stdio `fibe mcp serve` entry from MCP_CONFIG_JSON.
 * Returns null if `fibe` is absent, already URL-backed, or not `fibe mcp serve`.
 */
export function extractStdioFibeMcpEntry(
  rawJson: string | undefined,
): McpServerEntry | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson);
    const entry = parsed?.mcpServers?.fibe as McpServerEntry | undefined;
    if (!entry || typeof entry.command !== 'string' || entry.serverUrl) {
      return null;
    }
    const base = entry.command.split(/[\\/]/).pop() ?? '';
    if (base !== 'fibe') return null;
    const args = Array.isArray(entry.args) ? entry.args : [];
    if (args[0] !== 'mcp' || args[1] !== 'serve') return null;
    return entry;
  } catch {
    return null;
  }
}

export function buildStreamableHttpDaemonArgs(
  stdioArgs: string[],
  listenAddr: string,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < stdioArgs.length; i++) {
    const arg = stdioArgs[i];
    if (arg === '--http') {
      i++;
      continue;
    }
    if (
      arg.startsWith('--http=') ||
      arg === '--streamable' ||
      arg === '--allow-local-access'
    ) {
      continue;
    }
    out.push(arg);
  }
  out.push('--http', listenAddr, '--streamable', '--allow-local-access');
  return out;
}

/**
 * Supervises one persistent loopback Streamable HTTP `fibe mcp serve` daemon
 * inside the Agent container so provider CLIs share warm caches and avoid
 * per-turn stdio cold starts. Falls back silently to stdio if startup fails.
 */
@Injectable()
export class FibeMcpDaemonService implements OnModuleDestroy {
  private readonly logger = new Logger(FibeMcpDaemonService.name);
  private child: ChildProcess | null = null;
  private boundUrl: string | null = null;
  private boundPort: number | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private stopping = false;
  private startPromise: Promise<string | null> | null = null;
  private sourceEntry: McpServerEntry | null = null;

  get url(): string | null {
    return this.boundUrl;
  }

  async ensureStarted(opts?: {
    force?: boolean;
    startupTimeoutMs?: number;
  }): Promise<string | null> {
    if (this.boundUrl) return this.boundUrl;
    if (this.startPromise) return this.startPromise;
    if (!opts?.force && this.isDisabled()) return null;

    const entry = extractStdioFibeMcpEntry(process.env.MCP_CONFIG_JSON);
    if (!entry) return null;
    this.sourceEntry = entry;
    this.stopping = false;

    this.startPromise = this.spawnAndWait(
      entry,
      '127.0.0.1:0',
      opts?.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
    ).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  onModuleDestroy(): void {
    this.stop();
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    setManagedFibeMcpOverride(null);
    this.boundUrl = null;
    this.boundPort = null;
    const proc = this.child;
    this.child = null;
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // best-effort shutdown
      }
    }
  }

  private isDisabled(): boolean {
    const flag = process.env.FIBE_MCP_HTTP_DAEMON?.trim().toLowerCase();
    if (flag === '0' || flag === 'false' || flag === 'no') return true;
    if (process.env.NODE_ENV === 'test' && flag !== '1' && flag !== 'true') {
      return true;
    }
    return false;
  }

  private buildSpawnSpec(
    entry: McpServerEntry,
    listenAddr: string,
  ): FibeMcpDaemonSpawnSpec {
    const dataDir = process.env.DATA_DIR || '/app/data';
    const currentPath = process.env.PATH || '';
    const fibeBin = `${dataDir}/.fibe/bin`;
    const mergedPath = currentPath.includes(fibeBin)
      ? currentPath
      : `${fibeBin}:/usr/local/bin:${currentPath}`;
    return {
      command: entry.command || 'fibe',
      args: buildStreamableHttpDaemonArgs(entry.args ?? ['mcp', 'serve'], listenAddr),
      env: {
        ...process.env,
        ...(entry.env ?? {}),
        PATH: mergedPath,
        FIBE_MCP_ALLOW_LOCAL_ACCESS: '1',
      },
    };
  }

  private spawnAndWait(
    entry: McpServerEntry,
    listenAddr: string,
    timeoutMs: number,
  ): Promise<string | null> {
    const spec = this.buildSpawnSpec(entry, listenAddr);
    return new Promise((resolve) => {
      let settled = false;
      let stderrBuf = '';
      const finish = (url: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(url);
      };

      let proc: ChildProcess;
      try {
        proc = spawn(spec.command, spec.args, {
          env: spec.env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch (err) {
        this.logger.warn(
          `Failed to spawn persistent Fibe MCP HTTP daemon; falling back to stdio: ${err instanceof Error ? err.message : String(err)}`,
        );
        finish(null);
        return;
      }

      this.child = proc;

      const timer = setTimeout(() => {
        if (!settled) {
          this.logger.warn(
            `Timed out waiting for persistent Fibe MCP HTTP daemon; falling back to stdio`,
          );
          if (this.child === proc) this.child = null;
          try {
            proc.kill('SIGTERM');
          } catch {
            // ignore
          }
          finish(null);
        }
      }, timeoutMs);

      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (!settled) {
          stderrBuf += text;
          const match = stderrBuf.match(LISTENING_PATTERN);
          if (match) {
            const url = match[1];
            const port = Number.parseInt(match[2], 10);
            this.boundUrl = url;
            this.boundPort = Number.isFinite(port) ? port : null;
            this.consecutiveFailures = 0;
            setManagedFibeMcpOverride({ serverUrl: url, type: 'http' });
            this.logger.log(
              `Persistent Fibe MCP Streamable HTTP daemon listening on ${url} (PID ${proc.pid ?? '?'})`,
            );
            finish(url);
          }
        } else {
          const line = text.trim();
          if (line) this.logger.debug(`[fibe-mcp-daemon] ${line}`);
        }
      });

      proc.on('error', (err) => {
        this.logger.warn(
          `Persistent Fibe MCP HTTP daemon error: ${err.message}`,
        );
        if (this.child === proc) this.child = null;
        if (!settled) finish(null);
      });

      proc.on('exit', (code, signal) => {
        if (this.child === proc) this.child = null;
        if (!settled) {
          this.logger.warn(
            `Persistent Fibe MCP HTTP daemon exited before listening (code=${code}, signal=${signal}); falling back to stdio`,
          );
          finish(null);
          return;
        }
        if (this.stopping) return;
        this.logger.warn(
          `Persistent Fibe MCP HTTP daemon exited unexpectedly (code=${code}, signal=${signal})`,
        );
        this.scheduleRestart();
      });
    });
  }

  private scheduleRestart(): void {
    if (this.stopping || !this.sourceEntry) return;
    this.consecutiveFailures++;
    if (this.consecutiveFailures > MAX_CONSECUTIVE_RESTARTS) {
      this.logger.error(
        `Persistent Fibe MCP HTTP daemon exceeded ${MAX_CONSECUTIVE_RESTARTS} consecutive restarts; reverting to stdio`,
      );
      this.boundUrl = null;
      this.boundPort = null;
      setManagedFibeMcpOverride(null);
      writeMcpConfig();
      return;
    }
    const entry = this.sourceEntry;
    const preferredAddr = this.boundPort ? `127.0.0.1:${this.boundPort}` : '127.0.0.1:0';
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      if (this.stopping) return;
      const previousUrl = this.boundUrl;
      let nextUrl = await this.spawnAndWait(entry, preferredAddr, STARTUP_TIMEOUT_MS);
      if (!nextUrl && !this.stopping && preferredAddr !== '127.0.0.1:0') {
        nextUrl = await this.spawnAndWait(entry, '127.0.0.1:0', STARTUP_TIMEOUT_MS);
      }
      if (!nextUrl && !this.stopping) {
        this.boundUrl = null;
        this.boundPort = null;
        setManagedFibeMcpOverride(null);
        writeMcpConfig();
      } else if (nextUrl && nextUrl !== previousUrl) {
        writeMcpConfig();
      }
    }, RESTART_DELAY_MS);
  }
}
