import {
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  ProviderSessionUsage,
  ProviderUsageSnapshot,
} from '@shared/types';
import {
  detectProviderFailure,
  isProviderAuthFailureMessage,
} from '@shared/provider-auth-errors';
import { ConfigService } from '../config/config.service';
import { ModelStoreService } from '../model-store/model-store.service';
import {
  DEFAULT_PROVIDER,
  StrategyRegistryService,
} from '../strategies/strategy-registry.service';
import {
  addSessionUsage,
  applyWindowRollover,
  usageSnapshot,
} from './provider-usage.snapshot';

export { applyWindowRollover } from './provider-usage.snapshot';

function snapshotDigest(snapshot: ProviderUsageSnapshot | null): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

const REFRESH_COOLDOWN_MS = 15_000;
const REFRESH_TIMEOUT_MS = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

type Listener = (snapshot: ProviderUsageSnapshot | null) => void;

function credentialIdentity(files: string[]): string {
  const hash = createHash('sha256');
  const relevantEnv =
    /^(?:FIBE_AGENT_ID|AGENT_(?:PROVIDER|AUTH_MODE|CREDENTIALS_JSON|RUNTIME_FILES_JSON)|PROVIDER_ARGS|(?:CLAUDE|ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE|ANTIGRAVITY|AGY|CURSOR|OPENCODE|OPENROUTER|DEEPSEEK)_.+|.*_API_KEY|SESSION_DIR)$/;
  for (const key of Object.keys(process.env)
    .filter((key) => key !== 'OPENCODE_CONFIG_CONTENT' && relevantEnv.test(key))
    .sort()) {
    hash.update(JSON.stringify([key, process.env[key]]));
  }
  // OpenCode regenerates its MCP config independently of credentials.
  if (['opencode', 'opencodex'].includes(process.env.AGENT_PROVIDER ?? '')) {
    try {
      const providers =
        JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').provider ?? {};
      hash.update(JSON.stringify(providers));
    } catch {
      /* Invalid optional provider configuration. */
    }
  }
  for (const file of [...new Set(files)].sort()) {
    try {
      hash.update(file).update(readFileSync(file));
    } catch {
      /* Missing credential files are normal before login. */
    }
  }
  return hash.digest('hex');
}

function atomicJson(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sameScope(
  a: ProviderUsageSnapshot,
  b: ProviderUsageSnapshot,
): boolean {
  return (
    a.provider === b.provider &&
    a.subprovider === b.subprovider &&
    (a.auth_mode === b.auth_mode ||
      a.auth_mode === 'unknown' ||
      b.auth_mode === 'unknown')
  );
}

@Injectable()
export class ProviderUsageService implements OnModuleDestroy {
  private readonly logger = new Logger(ProviderUsageService.name);
  private readonly directory: string;
  private readonly snapshotFile: string;
  private readonly identityFile: string;
  private readonly listeners = new Set<Listener>();
  private snapshot: ProviderUsageSnapshot | null = null;
  private identity: string;
  private notBeforeMs = 0;
  private generation = 0;
  private lastRefreshAt = -Infinity;
  private inFlight: Promise<ProviderUsageSnapshot | null> | null = null;
  private rolloverTimer?: ReturnType<typeof setTimeout>;
  private persistencePending = false;
  private credentialChangeInProgress = false;

  constructor(
    config: ConfigService,
    private readonly strategies: StrategyRegistryService,
    @Optional() private readonly modelStore?: ModelStoreService,
  ) {
    this.directory = config.getDataDir();
    this.snapshotFile = join(this.directory, 'provider-usage.json');
    this.identityFile = join(this.directory, '.provider-usage-identity.json');
    this.identity = this.currentIdentity();
    let identity:
      | { credential: string; notBeforeMs: number; snapshotDigest: string }
      | undefined;
    try {
      identity = JSON.parse(readFileSync(this.identityFile, 'utf8'));
      if (identity?.credential === this.identity) {
        this.notBeforeMs = Number.isFinite(identity.notBeforeMs)
          ? identity.notBeforeMs
          : 0;
        const cached: ProviderUsageSnapshot | null = JSON.parse(
          readFileSync(this.snapshotFile, 'utf8'),
        );
        if (
          cached?.schema_version === 1 &&
          Array.isArray(cached.windows) &&
          identity.snapshotDigest === snapshotDigest(cached)
        )
          this.snapshot = cached;
      }
    } catch {
      /* A missing or unreadable cache can be rebuilt. */
    }
    if (identity?.credential !== this.identity) {
      this.notBeforeMs =
        identity || existsSync(this.snapshotFile) ? Date.now() : 0;
      this.persist();
    }
    this.getSnapshot();
  }

  onModuleDestroy(): void {
    clearTimeout(this.rolloverTimer);
    this.listeners.clear();
    this.generation += 1;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getGeneration(): number {
    this.checkCredentials();
    return this.generation;
  }

  getSnapshot(): ProviderUsageSnapshot | null {
    this.checkCredentials();
    if (this.snapshot)
      this.publish(applyWindowRollover(this.snapshot, Date.now()));
    if (this.persistencePending) this.persist();
    return this.snapshot;
  }

  recordPassiveUpdate(
    update: ProviderUsageSnapshot,
    generation = this.getGeneration(),
  ): void {
    if (generation !== this.getGeneration() || this.credentialChangeInProgress)
      return;
    const current = this.getSnapshot();
    const previous = current && sameScope(current, update) ? current : null;
    const windows = new Map(
      previous?.windows.map((window) => [window.id, window]),
    );
    for (const window of update.windows) windows.set(window.id, window);
    const kind =
      update.kind === 'status_only' && previous ? previous.kind : update.kind;
    const quotaError =
      update.quota_error ??
      (update.windows.length || update.status === 'healthy'
        ? null
        : (previous?.quota_error ?? null));
    this.publish(
      applyWindowRollover(
        {
          ...update,
          kind,
          auth_mode:
            update.auth_mode === 'unknown'
              ? (previous?.auth_mode ?? 'unknown')
              : update.auth_mode,
          windows: [...windows.values()],
          plan_label: update.plan_label ?? previous?.plan_label ?? null,
          overage_status:
            update.overage_status ?? previous?.overage_status ?? null,
          using_overage:
            update.kind !== 'subscription'
              ? (previous?.using_overage ?? update.using_overage)
              : update.using_overage,
          status: quotaError ? 'exhausted' : update.status,
          quota_error: quotaError,
          balance: update.balance ?? previous?.balance ?? null,
          session_usage: addSessionUsage(
            previous?.session_usage ?? null,
            update.session_usage,
          ),
        },
        Date.now(),
      ),
    );
  }

  accumulateSessionUsage(
    usage: ProviderSessionUsage,
    generation = this.getGeneration(),
  ): void {
    const current = this.getSnapshot();
    this.recordPassiveUpdate(
      usageSnapshot(
        current?.provider ?? process.env.AGENT_PROVIDER ?? DEFAULT_PROVIDER,
        current?.auth_mode ?? 'unknown',
        {
          subprovider: current?.subprovider ?? null,
          session_usage: usage,
          status: 'healthy',
        },
      ),
      generation,
    );
  }

  recordQuotaFailure(output: string, generation = this.getGeneration()): void {
    if (generation !== this.getGeneration() || this.credentialChangeInProgress)
      return;
    const failure = detectProviderFailure(output);
    const auth =
      failure?.kind === 'auth' ||
      failure?.kind === 'missing_credentials' ||
      isProviderAuthFailureMessage(output);
    const quotaError =
      failure?.kind === 'quota'
        ? 'quota exhausted'
        : failure?.kind === 'rate_limit'
          ? 'rate limit reached'
          : null;
    if (!auth && !quotaError) return;
    const current =
      this.getSnapshot() ??
      usageSnapshot(process.env.AGENT_PROVIDER ?? DEFAULT_PROVIDER, 'unknown');
    const status = auth
      ? 'auth_required'
      : current.overage_status === 'allowed' && current.using_overage
        ? 'warning'
        : 'exhausted';
    if (current.quota_error === quotaError && current.status === status) return;
    this.publish({
      ...current,
      quota_error: quotaError,
      status,
      source: 'quota_failure',
      observed_at: new Date().toISOString(),
    });
  }

  beginCredentialChange(): void {
    this.credentialChangeInProgress = true;
    this.clear();
  }

  finishCredentialChange(): void {
    this.credentialChangeInProgress = false;
  }

  clear(): void {
    this.generation += 1;
    this.inFlight = null;
    this.lastRefreshAt = -Infinity;
    this.notBeforeMs = Date.now();
    this.publish(null, true);
  }

  refresh({
    force = false,
  }: { force?: boolean } = {}): Promise<ProviderUsageSnapshot | null> {
    const cached = this.getSnapshot();
    if (this.credentialChangeInProgress) return Promise.resolve(null);
    if (this.inFlight) return this.inFlight;
    if (!force && Date.now() - this.lastRefreshAt < REFRESH_COOLDOWN_MS)
      return Promise.resolve(cached);
    const generation = this.generation;
    this.lastRefreshAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REFRESH_TIMEOUT_MS);
    });
    const pending = Promise.resolve()
      .then(async () => {
        if (generation !== this.getGeneration()) return this.getSnapshot();
        const strategy = this.strategies.resolveStrategy();
        const update = await Promise.race([
          strategy.refreshProviderUsage?.(cached, {
            notBeforeMs: this.notBeforeMs,
            model: this.modelStore?.get(),
          }),
          timedOut,
        ]);
        if (generation !== this.getGeneration() || !update)
          return this.getSnapshot();
        const latest = this.getSnapshot();
        const previous = latest && sameScope(latest, update) ? latest : null;
        if (latest && latest !== cached && !previous) return latest;
        const windows = new Map(
          update.windows.map((window) => [window.id, window]),
        );
        if (
          previous &&
          latest !== cached &&
          update.status !== 'auth_required'
        ) {
          for (const window of previous.windows) {
            const before = cached?.windows.find(
              (entry) => entry.id === window.id,
            );
            if (
              !windows.has(window.id) ||
              JSON.stringify(before) !== JSON.stringify(window)
            )
              windows.set(window.id, window);
          }
        }
        const quotaError =
          !update.windows.length &&
          !update.balance &&
          update.status !== 'auth_required'
            ? (previous?.quota_error ?? update.quota_error)
            : update.quota_error;
        this.publish(
          applyWindowRollover(
            {
              ...update,
              windows: [...windows.values()],
              session_usage: previous?.session_usage ?? update.session_usage,
              quota_error: quotaError,
              source: 'manual_refresh',
            },
            Date.now(),
          ),
        );
        return this.snapshot;
      })
      .catch(() => this.getSnapshot())
      .finally(() => {
        clearTimeout(timer);
        if (this.inFlight === pending) this.inFlight = null;
      });
    this.inFlight = pending;
    return pending;
  }

  private currentIdentity(): string {
    let files: string[] = [];
    try {
      files =
        this.strategies.resolveStrategy().providerUsageCredentialFiles?.() ??
        [];
    } catch {
      /* Unknown or unavailable provider. */
    }
    return credentialIdentity(files);
  }

  private checkCredentials(): void {
    const identity = this.currentIdentity();
    if (identity !== this.identity) {
      this.identity = identity;
      this.clear();
    }
  }

  private publish(snapshot: ProviderUsageSnapshot | null, force = false): void {
    const changed = JSON.stringify(this.snapshot) !== JSON.stringify(snapshot);
    if (!changed && !force) {
      if (!this.rolloverTimer) this.scheduleRollover();
      return;
    }
    this.snapshot = snapshot;
    this.persist();
    this.scheduleRollover();
    for (const listener of this.listeners) listener(snapshot);
  }

  private persist(): void {
    try {
      mkdirSync(this.directory, { recursive: true });
      // With a changed credential, clear the old data before binding the new identity.
      atomicJson(this.snapshotFile, this.snapshot);
      atomicJson(this.identityFile, {
        credential: this.identity,
        notBeforeMs: this.notBeforeMs,
        snapshotDigest: snapshotDigest(this.snapshot),
      });
      this.persistencePending = false;
    } catch {
      this.persistencePending = true;
      this.logger.warn('Could not persist provider usage');
    }
  }

  private scheduleRollover(): void {
    clearTimeout(this.rolloverTimer);
    this.rolloverTimer = undefined;
    const resets =
      this.snapshot?.windows.flatMap((window) => {
        const reset = Date.parse(window.resets_at ?? '');
        return Number.isFinite(reset) ? [reset] : [];
      }) ?? [];
    if (!resets.length) return;
    this.rolloverTimer = setTimeout(
      () => {
        this.rolloverTimer = undefined;
        this.getSnapshot();
      },
      Math.max(1, Math.min(MAX_TIMER_MS, Math.min(...resets) - Date.now())),
    );
    this.rolloverTimer.unref();
  }
}
