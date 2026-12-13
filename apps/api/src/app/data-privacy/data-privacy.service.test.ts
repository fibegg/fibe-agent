import { describe, test, expect, beforeEach, vi } from 'bun:test';
import { DataPrivacyService } from './data-privacy.service';
import { ConfigService } from '../config/config.service';
import { type StoredMessage } from '../message-store/message-store.service';
import { ConversationManagerService } from '../conversation/conversation-manager.service';
import { SessionRegistryService } from '../orchestrator/session-registry.service';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';
import * as fs from 'node:fs';

describe('DataPrivacyService', () => {
  const requestId = 'aabbccdd-1111-4111-8111-111111111111';
  const created_at = '2026-12-09T00:00:00.000Z';
  const apiRequest = {
    fingerprint: 'fixture', text: 'prompt', busyPolicy: 'reject', state: 'completed',
  } as const;
  const user = { id: requestId, role: 'user', body: 'prompt', created_at, apiRequest } as const;
  const legacy = { id: 'legacy', role: 'assistant', body: 'older reply', created_at } as const;
  const linked = { id: 'linked', role: 'assistant', body: 'reply', created_at, model: 'mock' } as const;
  const history: StoredMessage[] = [
    { ...user, apiRequest: { ...apiRequest, replyMessageId: linked.id } },
    legacy,
    { ...linked, replyRequestId: requestId },
  ];

  let service: DataPrivacyService;
  let mockConfig: unknown;
  let mockMessageStore: unknown;
  let mockActivityStore: unknown;
  let mockModelStore: unknown;
  let mockEffortStore: unknown;

  beforeEach(() => {
    vi.clearAllMocks();

    mockConfig = {
      getConversationId: vi.fn().mockReturnValue('test-conv-id'),
      getConversationDataDir: vi.fn().mockReturnValue('/mock/data/dir'),
    };
    mockMessageStore = {
      all: vi.fn().mockReturnValue(history),
      hasAttributionMetadata: vi.fn().mockReturnValue(true),
      clear: vi.fn(),
    };
    mockActivityStore = {
      all: vi.fn().mockReturnValue([{ id: 'act1' }]),
      clear: vi.fn(),
    };
    mockModelStore = {
      get: vi.fn().mockReturnValue('mock-model'),
    };
    mockEffortStore = {
      get: vi.fn().mockReturnValue('high'),
    };

    service = new DataPrivacyService(
      mockConfig as ConfigService,
      { getOrCreate: () => ({ messageStore: mockMessageStore, activityStore: mockActivityStore }) } as unknown as ConversationManagerService,
      {} as SessionRegistryService,
      mockModelStore as ModelStoreService,
      mockEffortStore as EffortStoreService,
    );
  });

  test('exportData returns consolidated JSON state', () => {
    const data = service.exportData();
    expect(data.messages).toEqual([user, legacy, { ...linked, requestId }]);
    expect(history[0].apiRequest?.replyMessageId).toBe(linked.id);
    expect(history[2].replyRequestId).toBe(requestId);
    expect(data.activities).toEqual([{ id: 'act1' }]);
    expect(data.model).toBe('mock-model');
    expect(data.effort).toBe('high');
    expect(data.agent_id).toBe('test-conv-id');
    expect(data.exported_at).toBeDefined();
  });

  test('exportData returns the original array for plain history', () => {
    const plainHistory = [legacy, linked];
    const store = mockMessageStore as { all: ReturnType<typeof vi.fn>; hasAttributionMetadata: ReturnType<typeof vi.fn> };
    store.all.mockReturnValue(plainHistory);
    store.hasAttributionMetadata.mockReturnValue(false);
    expect(service.exportData().messages).toBe(plainHistory);
  });

  function createErasable() {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'privacy-bundle-')));
    const config = {
      getDataDir: () => dir, getConversationDataDir: () => join(dir, 'default'),
      getEncryptionKey: () => undefined, getConversationId: () => 'default',
    } as ConfigService;
    const manager = new ConversationManagerService(config);
    const destroyConversation = vi.fn();
    const privacy = new DataPrivacyService(config, manager, { destroyConversation } as unknown as SessionRegistryService,
      mockModelStore as ModelStoreService, mockEffortStore as EffortStoreService);
    const store = manager.getOrCreate('default').messageStore;
    const generation = store.deliveryGeneration();
    store.add('assistant', 'live reply', undefined, undefined, undefined, undefined, undefined, undefined, requestId);
    const write = (path: string, body: string) => {
      fs.mkdirSync(join(dir, 'default', path, '..'), { recursive: true });
      fs.writeFileSync(join(dir, 'default', path), body);
    };
    const close = async () => {
      await manager.onModuleDestroy();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, manager, privacy, destroyConversation, generation, write, close };
  }

  test('erasure retires the canonical default bundle and propagates cleanup failure', async () => {
    const { dir, manager, privacy, destroyConversation, generation, write, close } = createErasable();
    write('uploads/stuck.bin', 'upload');
    expect(privacy.exportData().messages).toEqual([expect.objectContaining({ requestId })]);
    const unlink = fs.unlinkSync;
    const fault = vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (String(path).endsWith('stuck.bin')) throw new Error('injected removal failure');
      return unlink(path);
    });
    try {
      await expect(privacy.deleteData()).rejects.toThrow('Failed to delete conversation data');
      expect(destroyConversation).toHaveBeenCalledWith('default');
      expect(privacy.exportData().messages).toEqual([]);
      expect(manager.getOrCreate('default').messageStore.deliveryGeneration()).not.toBe(generation);
      expect(JSON.parse(fs.readFileSync(join(dir, 'default', 'messages.json'), 'utf8'))).toEqual([]);
    } finally {
      fault.mockRestore();
      await close();
    }
  });

  test('erasure keeps the data directory in place with everything mounted into or out of it', async () => {
    const { dir, manager, privacy, write, close } = createErasable();
    const root = join(dir, 'default');
    // The platform mounts a delivered file into the directory and mounts a part of it as the provider home.
    write('workspace/main file.md', 'delivered instructions');
    write('workspace/notes.txt', 'agent notes');
    write('native-home/node/.credentials', 'provider login');
    write('uploads/a.bin', 'upload');
    const home = join(dir, 'home-node');
    fs.symlinkSync(join(root, 'native-home', 'node'), home);
    const mountInfo = [
      `36 25 0:38 /volume ${dir} rw - ext4 /dev/vda1 rw`,
      `37 36 0:37 /delivered ${join(root, 'workspace', 'main file.md').replaceAll(' ', '\\040')} ro - ext4 /dev/vda1 ro`,
      `38 25 0:38 /volume/default/native-home/node ${home} rw - ext4 /dev/vda1 rw`,
    ].join('\n');
    const read = fs.readFileSync;
    const table = vi.spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) =>
      path === '/proc/self/mountinfo' ? mountInfo : read(path, options as BufferEncoding)) as typeof fs.readFileSync);
    const inode = fs.statSync(root).ino;
    try {
      await privacy.deleteData();
      expect(privacy.exportData().messages).toEqual([]);
      expect(fs.statSync(root).ino).toBe(inode);
      expect(fs.readdirSync(dir).filter(name => name.startsWith('.retired-conversation-'))).toEqual([]);
      expect(read(join(root, 'workspace', 'main file.md'), 'utf8')).toBe('delivered instructions');
      expect(fs.readdirSync(join(root, 'workspace'))).toEqual(['main file.md']);
      expect(fs.readdirSync(home)).toEqual([]);
      expect(fs.existsSync(join(root, 'uploads'))).toBe(false);
      // The fresh store writes its file on first use; the erased history is not on disk either way.
      const history = join(root, 'messages.json');
      expect(fs.existsSync(history) ? read(history, 'utf8') : '').not.toContain('live reply');
      expect(manager.getOrCreate('default').messageStore.all()).toEqual([]);
    } finally {
      table.mockRestore();
      await close();
    }
  });

  test('erasure succeeds when the kernel reports a file as a busy mount point', async () => {
    const { dir, privacy, write, close } = createErasable();
    write('workspace/main.md', 'delivered instructions');
    const unlink = fs.unlinkSync;
    const busy = vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (String(path).endsWith('main.md')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return unlink(path);
    });
    try {
      await privacy.deleteData();
      expect(fs.readFileSync(join(dir, 'default', 'workspace', 'main.md'), 'utf8')).toBe('delivered instructions');
    } finally {
      busy.mockRestore();
      await close();
    }
  });

  test('erasure finishes the retired copies an earlier release left behind', async () => {
    const { dir, privacy, close } = createErasable();
    const retired = join(dir, `.retired-conversation-${Buffer.from('default').toString('base64url')}.11111111-1111-4111-8111-111111111111`);
    fs.mkdirSync(join(retired, 'workspace'), { recursive: true });
    fs.writeFileSync(join(retired, 'messages.json'), '[{"body":"erased earlier"}]');
    try {
      await privacy.deleteData();
      expect(fs.existsSync(retired)).toBe(false);
    } finally {
      await close();
    }
  });
});
