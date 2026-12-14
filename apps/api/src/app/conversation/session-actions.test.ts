import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationsController } from './conversations.controller';
import { BadGatewayException, ConflictException } from '@nestjs/common';

describe('conversation session actions', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'session-actions-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  function fixture() {
    const history = [
      {
        id: 'm',
        body: 'question',
        imageUrls: ['image.png', 'symlink', '../escape'],
        apiRequest: { fingerprint: 'private' },
      },
      { id: 'r', body: 'reply', replyRequestId: 'm' },
    ];
    const source = {
      meta: { title: 'Review' },
      messageStore: { count: () => 2, all: () => history },
      activityStore: { all: () => [{ story: [] }] },
    };
    const target = {
      messageStore: { hydrate: mock(), flush: mock() },
      activityStore: { hydrate: mock(), flush: mock() },
    };
    const manager = {
      get: (id: string) => (id === 'source' ? source : target),
      getOrCreate: () => source,
      dataDirFor: (id: string) => join(dir, id),
      isRetiring: () => false,
      create: mock(() => ({ id: 'target' })),
      delete: mock(),
    };
    const strategy = {
      sessionReady: () => true,
      forkSession: mock(async () => 'forked'),
      adoptSession: mock(),
      compactSession: mock(async () => undefined),
    };
    const registry = {
      strategyFor: () => strategy,
      sessionActions: new Set<string>(),
      reservedForConversation: () => undefined,
      broadcast: mock(),
    };
    const orchestrator = {
      pendingPrompts: () => [],
      effectiveModel: () => 'example',
    };
    const controller = new ConversationsController(
      manager as never,
      registry as never,
      orchestrator as never,
      {} as never,
    );
    return { controller, manager, source, target, registry, strategy };
  }
  test('copies only referenced uploads and strips delivery metadata without mutating the source', async () => {
    const { controller, source, target, registry, strategy } = fixture();
    const files = join(dir, 'source', 'uploads');
    mkdirSync(files, { recursive: true });
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(files, 'image.png'), 'photo');
    writeFileSync(join(files, 'image.png.attachment.json'), '{}');
    writeFileSync(join(files, 'other'), 'unreferenced');
    symlinkSync(join(files, 'other'), join(files, 'symlink'));
    const fork = controller.fork('source');
    await expect(controller.compact('source')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(controller.delete('source')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await fork).toEqual({ id: 'target' });
    expect(strategy.adoptSession).toHaveBeenCalledWith('forked');
    const copy = target.messageStore.hydrate.mock.calls[0][0];
    expect(copy[0].apiRequest).toBeUndefined();
    expect(copy[1].replyRequestId).toBeUndefined();
    expect(source.messageStore.all()[0].apiRequest).toBeDefined();
    const copied = join(dir, 'target', 'uploads');
    expect(readFileSync(join(copied, 'image.png'), 'utf8')).toBe('photo');
    expect(existsSync(join(copied, 'image.png.attachment.json'))).toBe(true);
    expect(existsSync(join(copied, 'other'))).toBe(false);
    expect(existsSync(join(copied, 'symlink'))).toBe(false);
    expect(registry.sessionActions.size).toBe(0);
  });
  test('rejects Inbox and unsupported controls, cleans up failed forks and leaves history alone on compact', async () => {
    const { controller, manager, registry, target, strategy } = fixture();
    await expect(controller.fork('inbox')).rejects.toBeInstanceOf(
      ConflictException,
    );
    strategy.adoptSession.mockImplementation(() => {
      throw Error('failure');
    });
    await expect(controller.fork('source')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(manager.delete).toHaveBeenCalledTimes(1);
    expect(registry.sessionActions.size).toBe(0);
    expect(await controller.compact('source')).toEqual({ ok: true });
    expect(target.messageStore.hydrate).not.toHaveBeenCalled();
    strategy.sessionReady = () => false;
    expect(controller.sessionActions('source')).toEqual({
      fork: false,
      compact: false,
    });
    await expect(controller.compact('source')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
