import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CheckpointPreview,
  FileCheckpoint,
} from '@shared/file-checkpoints';
import { FileCheckpointsService } from './file-checkpoints.service';

let root: string;
let service: FileCheckpointsService;
const sessions = {
  sessionActions: new Set<string>(),
  all: () => [] as { isProcessing: boolean }[],
};
const scope = { repo: 'app', conversationId: 'default' };
const file = (name: string) => join(root, name);
const put = (name: string, value: string) => writeFileSync(file(name), value);
const read = (name: string) => readFileSync(file(name), 'utf8');
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: root }).toString().trim();
const list = (action: 'list' | 'save' = 'list') =>
  service.handle({ ...scope, action }) as Promise<FileCheckpoint[]>;
const preview = (id: string) =>
  service.handle({
    ...scope,
    action: 'preview',
    id,
  }) as Promise<CheckpointPreview>;
const restore = (id: string, revision: string, files: string[]) =>
  service.handle({
    ...scope,
    action: 'restore',
    id,
    revision,
    files,
    confirm: true,
  }) as Promise<FileCheckpoint[]>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'checkpoint-'));
  git('init', '-q', '-b', 'main');
  put('.gitignore', 'private/\nignored\n');
  put('dirty', 'original');
  put('removed', 'old');
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'initial',
  );
  put('dirty', 'staged');
  git('add', 'dirty');
  put('dirty', 'my draft');
  sessions.all = () => [];
  service = new FileCheckpointsService(
    {
      getRepos: async () => [{ repo_root: root }],
      requireRepoDir: async (name: string) =>
        name === scope.repo ? root : null,
    } as never,
    {
      get: (id: string) =>
        id === 'missing' ? undefined : { meta: { readonly: id === 'locked' } },
      isRetiring: () => false,
    } as never,
    sessions as never,
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('turn restores selected working files, including deleted and new files, and can undo without staging', async () => {
  const end = await service.beforeTurn('default');
  put('dirty', 'result');
  put('new file', 'new');
  put('later', 'created');
  rmSync(file('removed'));
  if (!end) throw new Error('Missing turn capture');
  await end();
  put('later', 'edited by me');
  const [entry] = await list();
  expect(entry.kind).toBe('turn');
  const { files, revision } = await preview(entry.id);
  expect(files).toContainEqual({ path: 'later', action: 'blocked' });
  expect(files).toContainEqual({ path: 'removed', action: 'recreate' });
  expect(files).toContainEqual({ path: 'new file', action: 'delete' });
  expect(JSON.stringify(files)).not.toContain('my draft');
  await expect(restore(entry.id, revision, ['later'])).rejects.toThrow();
  const [undo] = await restore(entry.id, revision, [
    'new file',
    'removed',
    'dirty',
  ]);
  expect(undo.kind).toBe('restore');
  expect(read('dirty')).toBe('my draft');
  expect(git('show', ':dirty')).toBe('staged');
  expect(read('removed')).toBe('old');
  expect(existsSync(file('new file'))).toBe(false);
  expect(read('later')).toBe('edited by me');
  await restore(undo.id, (await preview(undo.id)).revision, [
    'new file',
    'dirty',
  ]);
  expect(read('dirty')).toBe('result');
  expect(read('new file')).toBe('new');
  expect(read('removed')).toBe('old');
});

test('manual previews are bound to live content, branch, index and server-admitted paths', async () => {
  put('untracked', 'hello');
  chmodSync(file('untracked'), 0o755);
  const [{ id }] = await list('save');
  chmodSync(file('untracked'), 0o644);
  put('dirty', 'edit');
  const { revision } = await preview(id);
  await expect(restore(id, revision, ['../other'])).rejects.toThrow();
  await expect(restore(id, revision, ['.git/config'])).rejects.toThrow();
  put('dirty', 'changed after preview');
  await expect(restore(id, revision, ['dirty', 'untracked'])).rejects.toThrow();
  expect(read('dirty')).toBe('changed after preview');
  expect(statSync(file('untracked')).mode & 0o777).toBe(0o644);
  await restore(id, (await preview(id)).revision, ['untracked']);
  expect(statSync(file('untracked')).mode & 0o777).toBe(0o755);
  git('checkout', '-qb', 'other');
  await expect(preview(id)).rejects.toThrow();
  git('checkout', '-q', 'main');
  git('add', 'dirty');
  await expect(preview(id)).rejects.toThrow();
});

test('skips secrets, ignored, oversized, binary and linked files', async () => {
  put('ignored', 'before');
  const [{ id }] = await list('save');
  put('ignored', 'value');
  put('.env.local', 'value');
  put('big', 'x'.repeat(1024 * 1024 + 1));
  put('binary', 'a\0b');
  symlinkSync('dirty', file('alias'));
  linkSync(file('dirty'), file('hard'));
  expect((await preview(id)).files).toEqual([]);
  rmSync(file('hard'));
  put('dirty', 'new');
  const { revision } = await preview(id);
  rmSync(file('dirty'));
  symlinkSync('removed', file('dirty'));
  await expect(restore(id, revision, ['dirty'])).rejects.toThrow();
  expect(read('removed')).toBe('old');
});

test('scope, confirmation, busy sessions, overlapping turns and reset', async () => {
  const end = await service.beforeTurn('default');
  const other = await service.beforeTurn('other');
  put('dirty', 'changed');
  if (!end) throw new Error('Missing turn capture');
  await end();
  if (!other) throw new Error('Missing overlapping turn capture');
  await other();
  expect(await list()).toEqual([]);
  const [{ id }] = await list('save');
  for (const conversationId of ['other', 'locked', 'missing', 'inbox']) {
    await expect(
      service.handle({ ...scope, conversationId, action: 'preview', id }),
    ).rejects.toThrow();
  }
  await expect(
    service.handle({ ...scope, repo: '../foo', action: 'list' }),
  ).rejects.toThrow();
  put('dirty', 'new');
  const { revision } = await preview(id);
  await expect(
    service.handle({
      ...scope,
      action: 'restore',
      id,
      revision,
      files: ['dirty'],
      confirm: false as true,
    }),
  ).rejects.toThrow();
  sessions.all = () => [{ isProcessing: true }];
  await expect(restore(id, revision, ['dirty'])).rejects.toThrow('AGENT_BUSY');
  expect(read('dirty')).toBe('new');
  service.clear('default');
  expect(await list()).toEqual([]);
});
