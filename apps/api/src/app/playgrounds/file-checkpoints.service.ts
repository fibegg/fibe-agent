import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type {
  CheckpointPreview,
  CheckpointRequest,
  FileCheckpoint,
} from '@shared/file-checkpoints';
import {
  ConversationManagerService,
  INBOX_CONVERSATION_ID,
} from '../conversation/conversation-manager.service';
import { SessionRegistryService } from '../orchestrator/session-registry.service';
import { PlaygroundsService } from './playgrounds.service';
import {
  worktree,
  type FileChange,
  type Snapshot,
  type Version,
} from './checkpoint-worktree';

type Entry = ({ snapshot: Snapshot } | { changes: FileChange[] }) & {
  meta: FileCheckpoint;
  conversationId: string;
  root: string;
  identity: string;
  bytes: number;
};

function fingerprint(version: Version) {
  return version && version.hash + '/' + version.mode;
}

function versionAt(snapshot: Snapshot, path: string): Version {
  if (Object.hasOwn(snapshot.files, path)) return snapshot.files[path];
  return snapshot.ignored.some(
    (p) => p === path || (p.endsWith('/') && path.startsWith(p)),
  )
    ? false
    : null;
}

function changesBetween(before: Snapshot, after: Snapshot) {
  const changes: FileChange[] = [];
  const paths = new Set([
    ...Object.keys(before.files),
    ...Object.keys(after.files),
  ]);
  for (const path of paths) {
    const target = versionAt(before, path);
    const current = versionAt(after, path);
    if (
      target === false ||
      current === false ||
      fingerprint(target) === fingerprint(current)
    )
      continue;
    changes.push({ path, current, target });
  }
  return changes;
}

function preview(entry: Entry, now: Snapshot) {
  const changes =
    'snapshot' in entry ? changesBetween(entry.snapshot, now) : entry.changes;
  const files: CheckpointPreview['files'] = [];
  const available = new Map<string, FileChange>();
  const hash = createHash('sha256').update(entry.meta.id);
  for (const { path, current, target } of changes) {
    const actual = versionAt(now, path);
    if (fingerprint(actual) === fingerprint(target)) continue;
    hash.update(JSON.stringify([path, fingerprint(actual)]));
    if (fingerprint(actual) !== fingerprint(current)) {
      files.push({ path, action: 'blocked' });
      continue;
    }
    available.set(path, { path, current: actual, target });
    files.push({
      path,
      action: !target ? 'delete' : !actual ? 'recreate' : 'replace',
    });
  }
  return { available, result: { revision: hash.digest('hex'), files } };
}

@Injectable()
export class FileCheckpointsService {
  private history: Entry[] = [];
  private generation = 0;
  private mutations = 0;
  restoring = false;

  constructor(
    private readonly playgrounds: PlaygroundsService,
    private readonly conversations: ConversationManagerService,
    private readonly sessions: SessionRegistryService,
  ) {}

  clear(conversationId: string) {
    this.history = this.history.filter(
      (e) => e.conversationId !== conversationId,
    );
  }

  private remember(
    conversationId: string,
    root: string,
    identity: string,
    kind: FileCheckpoint['kind'],
    createdAt: string,
    content: { snapshot: Snapshot } | { changes: FileChange[] },
  ) {
    const meta = { id: randomUUID(), kind, createdAt };
    const bytes = Buffer.byteLength(JSON.stringify(content));
    this.history.unshift({
      conversationId,
      root,
      identity,
      meta,
      bytes,
      ...content,
    });
    let total = 0;
    this.history = this.history.slice(0, 20).filter((entry) => {
      total += entry.bytes;
      return (
        total <= 32 * 1024 * 1024 &&
        this.conversations.get(entry.conversationId)
      );
    });
  }

  // Never attribute another concurrent turn or an editor save to this turn.
  async mutation<T>(run: () => Promise<T>) {
    if (this.restoring) throw new ConflictException('AGENT_BUSY');
    this.generation++;
    this.mutations++;
    try {
      return await run();
    } finally {
      this.mutations--;
    }
  }

  private eligible(id: string) {
    const source = this.conversations.get(id);
    return (
      source &&
      !source.meta.readonly &&
      id !== INBOX_CONVERSATION_ID &&
      !this.conversations.isRetiring(id)
    );
  }

  async beforeTurn(id: string) {
    const generation = ++this.generation;
    if (
      !this.eligible(id) ||
      this.mutations ||
      this.sessions.all().filter((s) => s.isProcessing).length > 1
    )
      return;
    const createdAt = new Date().toISOString();
    const repos = await this.playgrounds.getRepos(1500);
    if (generation !== this.generation) return;
    const roots = [...new Set(repos.map((r) => r.repo_root))].slice(0, 4);
    const snapshots = await Promise.all(
      roots.map((root) => worktree(root).catch(() => null)),
    );
    return async () => {
      if (generation !== this.generation || !this.eligible(id)) return;
      await Promise.all(
        snapshots.map(async (before, i) => {
          if (!before) return;
          const after = await worktree(roots[i]).catch(() => null);
          if (
            !after ||
            after.identity !== before.identity ||
            generation !== this.generation ||
            !this.eligible(id)
          )
            return;
          const changes = changesBetween(before, after);
          if (changes.length) {
            // Store the post-turn fingerprint only. Undo uses a fresh verified read.
            for (const { current } of changes) if (current) delete current.data;
            this.remember(id, roots[i], before.identity, 'turn', createdAt, {
              changes,
            });
          }
        }),
      );
    };
  }

  async handle(request: CheckpointRequest) {
    if (!request) throw new BadRequestException();
    const { conversationId: id, repo, action } = request;
    if (
      typeof id !== 'string' ||
      typeof repo !== 'string' ||
      !repo.trim() ||
      !this.eligible(id)
    ) {
      throw new NotFoundException('Checkpoint unavailable');
    }
    const root = await this.playgrounds.requireRepoDir(repo).catch(() => null);
    if (!root || !this.eligible(id))
      throw new NotFoundException('Checkpoint unavailable');
    const entries = () =>
      this.history.filter((e) => e.conversationId === id && e.root === root);
    if (action === 'list') return entries().map((e) => e.meta);
    if (action !== 'preview' && action !== 'save' && action !== 'restore')
      throw new BadRequestException();
    const exclusive = action !== 'preview';
    if (
      this.restoring ||
      (exclusive &&
        (this.mutations ||
          this.sessions.sessionActions.size ||
          this.sessions
            .all()
            .some(
              (s) =>
                s.isProcessing || s.queuePreparations || s.queuedTurns.length,
            )))
    ) {
      throw new ConflictException('AGENT_BUSY');
    }
    if (exclusive) {
      this.restoring = true;
      this.sessions.sessionActions.add(id);
    }
    try {
      const now = await worktree(root).catch(() => null);
      if (!now) throw new BadRequestException('Checkpoint unavailable');
      if (action === 'save') {
        this.remember(
          id,
          root,
          now.identity,
          'manual',
          new Date().toISOString(),
          { snapshot: now },
        );
      } else {
        const entry = entries().find((e) => e.meta.id === request.id);
        if (!entry || entry.identity !== now.identity)
          throw new ConflictException('Checkpoint expired');
        const { result, available } = preview(entry, now);
        if (action === 'preview') return result;
        if (
          request.confirm !== true ||
          !Array.isArray(request.files) ||
          !request.files.length ||
          request.files.length > 100 ||
          new Set(request.files).size !== request.files.length
        ) {
          throw new BadRequestException('Select up to 100 files');
        }
        if (request.revision !== result.revision)
          throw new ConflictException('Preview changed');
        const changes = request.files.map((path) => {
          const change = available.get(path);
          if (!change) throw new ConflictException('Preview changed');
          return change;
        });
        // Keep recovery data even if the filesystem fails halfway through.
        const undo = changes.map(({ path, current, target }) => ({
          path,
          target: current,
          current: target,
        }));
        this.remember(
          id,
          root,
          now.identity,
          'restore',
          new Date().toISOString(),
          { changes: undo },
        );
        await worktree(root, { identity: now.identity, changes }).catch(() => {
          throw new ConflictException('Check files and refresh the preview');
        });
      }
      return entries().map((e) => e.meta);
    } finally {
      if (exclusive) {
        this.sessions.sessionActions.delete(id);
        this.restoring = false;
      }
    }
  }
}
