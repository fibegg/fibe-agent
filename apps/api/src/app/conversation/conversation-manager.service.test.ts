import { describe, expect, test, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ConversationManagerService,
  DEFAULT_CONVERSATION_ID,
  DEFAULT_CONVERSATION_TITLE,
  INBOX_CONVERSATION_ID,
  INBOX_CONVERSATION_TITLE,
  INTERRUPTED_TURN_NOTICE,
  TURN_MARKER_FILE,
} from './conversation-manager.service';

describe('ConversationManagerService', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'conv-manager-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function createManager(): ConversationManagerService {
    return new ConversationManagerService({
      getDataDir: () => dataDir,
      getConversationDataDir: () => dataDir,
      getEncryptionKey: () => undefined,
    } as never);
  }

  test('always exposes the protected default conversation', () => {
    const manager = createManager();

    expect(manager.list()).toContainEqual(
      expect.objectContaining({
        id: DEFAULT_CONVERSATION_ID,
        title: DEFAULT_CONVERSATION_TITLE,
        readonly: false,
        system: false,
        hiddenWhenEmpty: false,
      }),
    );
    expect(manager.get(DEFAULT_CONVERSATION_ID)).toBeTruthy();
  });

  test('creates protected inbox conversation hidden while empty', () => {
    const manager = createManager();

    expect(
      manager.list().find((m) => m.id === INBOX_CONVERSATION_ID),
    ).toBeUndefined();
    expect(manager.get(INBOX_CONVERSATION_ID)?.meta).toEqual(
      expect.objectContaining({
        id: INBOX_CONVERSATION_ID,
        title: INBOX_CONVERSATION_TITLE,
        readonly: true,
        system: true,
        hiddenWhenEmpty: true,
      }),
    );
  });

  test('does not delete protected system conversations', async () => {
    const manager = createManager();

    expect(await manager.delete(DEFAULT_CONVERSATION_ID)).toBe(false);
    expect(await manager.delete(INBOX_CONVERSATION_ID)).toBe(false);
    expect(manager.get(DEFAULT_CONVERSATION_ID)).toBeTruthy();
    expect(manager.get(INBOX_CONVERSATION_ID)).toBeTruthy();
  });

  test('does not rename protected system conversations', () => {
    const manager = createManager();

    expect(manager.setTitle(DEFAULT_CONVERSATION_ID, 'Renamed')).toBe(false);
    expect(manager.setTitle(INBOX_CONVERSATION_ID, 'Renamed')).toBe(false);
    expect(manager.get(DEFAULT_CONVERSATION_ID)?.meta.title).toBe(
      DEFAULT_CONVERSATION_TITLE,
    );
    expect(manager.get(INBOX_CONVERSATION_ID)?.meta.title).toBe(
      INBOX_CONVERSATION_TITLE,
    );
  });

  test('createWithId is idempotent for safe external conversation ids', () => {
    const manager = createManager();

    const created = manager.createWithId('likeable-123', 'Likeable Project');
    const again = manager.createWithId('likeable-123', 'Updated Project');

    expect(created.id).toBe('likeable-123');
    expect(again.id).toBe('likeable-123');
    expect(again.title).toBe('Updated Project');
    expect(manager.get('likeable-123')).toBeTruthy();
  });

  test('createWithId rejects unsafe external conversation ids', () => {
    const manager = createManager();

    expect(() => manager.createWithId('../escape', 'bad')).toThrow(
      /conversation id/,
    );
  });

  test('delete() removes the conversation directory from disk', async () => {
    const manager = createManager();
    const meta = manager.create('To be deleted');
    const convDir = join(dataDir, 'conversations', meta.id);
    expect(existsSync(convDir)).toBe(true);

    const ok = await manager.delete(meta.id);
    expect(ok).toBe(true);
    expect(existsSync(convDir)).toBe(false);
    expect(manager.list().find((m) => m.id === meta.id)).toBeUndefined();
  });

  async function createLinkedConversation(manager: ConversationManagerService) {
    const id = 'linked-project';
    const requestId = 'c1111111-1111-4111-8111-111111111111';
    manager.createWithId(id);
    const bundle = manager.get(id)!;
    const store = bundle.messageStore;
    const generation = store.deliveryGeneration();
    const request = { state: 'running' as const, storeGeneration: generation, text: 'request', fingerprint: 'request', busyPolicy: 'reject' as const };
    store.add('user', request.text, undefined, undefined, undefined, { id: requestId, metadata: request });
    await store.flushRequestAdmission(generation);
    const reply = store.add('assistant', 'reply', undefined, undefined, undefined, undefined, undefined, undefined, requestId);
    await store.updateRequestState(requestId, 'completed', {
      request, message: reply, isCurrent: () => store.matchesGeneration(generation),
    });
    expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
    return { id, requestId, generation, bundle };
  }

  test('a recreated conversation cannot link a request from the deleted conversation', async () => {
    const manager = createManager();
    const { id, requestId, generation, bundle } = await createLinkedConversation(manager);
    try {
      expect(await manager.delete(id)).toBe(true);
      expect(manager.get(id)).toBeUndefined();
      expect(bundle.messageStore.getCommittedRequestState(requestId, generation)).toBeUndefined();

      manager.createWithId(id);
      const recreated = manager.get(id)!.messageStore;
      const newGeneration = recreated.deliveryGeneration();
      expect(newGeneration).not.toBe(generation);
      expect(recreated.all()).toEqual([]);
      expect(recreated.getCommittedRequestState(requestId, generation)).toBeUndefined();
      expect(recreated.getCommittedRequestState(requestId, newGeneration)).toBeUndefined();
    } finally {
      await bundle.messageStore.onModuleDestroy();
      await manager.onModuleDestroy();
    }
  });

  test('rejects aliases that would share history on a case-insensitive volume', async () => {
    const manager = createManager();
    try {
      manager.createWithId('Mixed-Case');
      expect(() => manager.createWithId('mixed-case')).toThrow('differs only by case');
      expect(manager.get('mixed-case')).toBeUndefined();
    } finally { await manager.onModuleDestroy(); }
  });

  test('durable registration survives a restart before the index is written', async () => {
    const manager = createManager();
    const { id, requestId, generation } = await createLinkedConversation(manager);
    try {
      const reopened = createManager();
      try {
        expect(reopened.get(id)?.messageStore.getCommittedRequestState(requestId, generation)?.replyMessageId).toBeString();
      } finally { await reopened.onModuleDestroy(); }
    } finally { await manager.onModuleDestroy(); }
  });

  test('failed cleanup can only retry the retired directory and a stale index cannot restore the old bundle', async () => {
    const manager = createManager();
    const { id, requestId, generation, bundle } = await createLinkedConversation(manager);
    await manager.onModuleDestroy();
    const index = join(dataDir, 'conversations', 'index.json');
    const staleIndex = readFileSync(index, 'utf8');
    const remove = fs.rmSync;
    const fault = spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (String(path).includes('.retired-conversation-')) throw new Error('injected cleanup failure');
      return remove(path, options);
    });
    try {
      expect(await manager.delete(id)).toBe(true);
      writeFileSync(index, staleIndex);
      const reopened = createManager();
      try {
        expect(reopened.get(id)).toBeUndefined();
        reopened.createWithId(id);
        const replacement = reopened.get(id)!.messageStore;
        expect(replacement.getCommittedRequestState(requestId, generation)).toBeUndefined();
        const row = replacement.add('user', 'replacement');
        await replacement.flush(true);
        fault.mockRestore();
        expect(reopened['retryTombstonedCleanup']()).toBe(0);
        expect(readFileSync(join(reopened.dataDirFor(id), 'messages.json'), 'utf8')).toContain(row.id);
      } finally { await reopened.onModuleDestroy(); }
    } finally {
      fault.mockRestore();
      await bundle.messageStore.onModuleDestroy();
      await manager.onModuleDestroy();
    }
  });

  test('delete returns false and retains the bundle if generation invalidation fails', async () => {
    const manager = createManager();
    const { id, requestId, generation, bundle } = await createLinkedConversation(manager);
    const directory = manager.dataDirFor(id);
    const history = readFileSync(join(directory, 'messages.json'), 'utf8');
    const generationPath = join(directory, 'message-store-generation.json');
    const savedGeneration = readFileSync(generationPath, 'utf8');
    const conversations = structuredClone(manager.list());
    const messages = structuredClone(bundle.messageStore.all());
    const open = fs.openSync;
    const invalidateFault = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (typeof path === 'string' && path.startsWith(`${generationPath}.`)) {
        throw new Error('generation invalidation failed');
      }
      return open(path, flags, mode);
    });
    try {
      expect(await manager.delete(id)).toBe(false);
      expect(manager.get(id)).toBe(bundle);
      expect(manager.list()).toEqual(conversations);
      expect(bundle.messageStore.all()).toEqual(messages);
      expect(bundle.messageStore.matchesGeneration(generation)).toBe(true);
      expect(readFileSync(join(directory, 'messages.json'), 'utf8')).toBe(history);
      expect(readFileSync(generationPath, 'utf8')).toBe(savedGeneration);
      expect(bundle.messageStore.getCommittedRequestState(requestId, generation)).toBeUndefined();
    } finally {
      invalidateFault.mockRestore();
      await bundle.messageStore.onModuleDestroy();
      await manager.onModuleDestroy();
    }
  });

  test('delete retains the bundle and closes lookup when generation directory sync fails after rename', async () => {
    const manager = createManager();
    const { id, requestId, generation, bundle } = await createLinkedConversation(manager);
    const directory = manager.dataDirFor(id);
    const generationPath = join(directory, 'message-store-generation.json');
    const historyPath = join(directory, 'messages.json');
    const history = readFileSync(historyPath, 'utf8');
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    let directoryFd: number | undefined;
    let failedGeneration: string | undefined;
    const trackDirectory = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = open(path, flags, mode);
      if (path === directory && flags === 'r') directoryFd = fd;
      return fd;
    });
    const failSync = spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fd === directoryFd) {
        failedGeneration = JSON.parse(readFileSync(generationPath, 'utf8')).generation;
        throw Object.assign(new Error('generation directory sync failed'), { code: 'EIO' });
      }
      sync(fd);
    });
    try {
      expect(await manager.delete(id)).toBe(false);
      expect(failedGeneration).toBeString();
      expect(failedGeneration).not.toBe(generation);
      expect(manager.get(id)).toBe(bundle);
      expect(manager.list()).toContainEqual(expect.objectContaining({ id }));
      expect(readFileSync(historyPath, 'utf8')).toBe(history);
      expect(bundle.messageStore.matchesGeneration(failedGeneration)).toBe(true);
      expect(bundle.messageStore.matchesReplyScope(failedGeneration!)).toBe(false);
      expect(bundle.messageStore.getCommittedRequestState(requestId, generation)).toBeUndefined();
      expect(bundle.messageStore.getCommittedRequestState(requestId, failedGeneration!)).toBeUndefined();
    } finally {
      failSync.mockRestore();
      trackDirectory.mockRestore();
      await bundle.messageStore.onModuleDestroy();
      await manager.onModuleDestroy();
    }
  });

  test('startup retry cleans tombstoned conversation directories', () => {
    const conversationsDir = join(dataDir, 'conversations');
    const staleDir = join(conversationsDir, 'stale-conversation');
    const tombstonesPath = join(conversationsDir, 'tombstones.json');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'leftover.txt'), 'stale', 'utf8');
    writeFileSync(
      tombstonesPath,
      JSON.stringify([
        {
          id: 'stale-conversation',
          dir: staleDir,
          tombstonedAt: new Date().toISOString(),
        },
      ]),
      'utf8',
    );

    createManager();

    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(tombstonesPath)).toBe(false);
  });

  test('getClaudeSessionMarker returns null when no marker exists', () => {
    const manager = createManager();
    const { id } = manager.create('claude-test');
    expect(manager.getClaudeSessionMarker(id)).toBeNull();
  });

  test('setClaudeSessionMarker writes marker and getClaudeSessionMarker reads it', () => {
    const manager = createManager();
    const { id } = manager.create('claude-test');
    const sessionId = 'abc-123-native-session';

    expect(manager.setClaudeSessionMarker(id, sessionId)).toBe(true);
    expect(manager.getClaudeSessionMarker(id)).toBe(sessionId);

    const markerPath = join(dataDir, 'conversations', id, '.claude_session');
    expect(existsSync(markerPath)).toBe(true);
    expect(readFileSync(markerPath, 'utf8').trim()).toBe(sessionId);
  });

  test('setClaudeSessionMarker(null) clears an existing marker', () => {
    const manager = createManager();
    const { id } = manager.create('claude-test');
    manager.setClaudeSessionMarker(id, 'some-session');
    manager.setClaudeSessionMarker(id, null);
    expect(manager.getClaudeSessionMarker(id)).toBeNull();
  });

  test('default conversation falls back to legacy workspace session marker', () => {
    const manager = createManager();
    const legacyWorkspaceDir = join(dataDir, 'claude_workspace');
    mkdirSync(legacyWorkspaceDir, { recursive: true });
    writeFileSync(
      join(legacyWorkspaceDir, '.claude_session'),
      'legacy-default-session',
      'utf8',
    );

    expect(manager.getClaudeSessionMarker(DEFAULT_CONVERSATION_ID)).toBe(
      'legacy-default-session',
    );

    manager.setClaudeSessionMarker(DEFAULT_CONVERSATION_ID, null);
    expect(manager.getClaudeSessionMarker(DEFAULT_CONVERSATION_ID)).toBeNull();
    expect(existsSync(join(legacyWorkspaceDir, '.claude_session'))).toBe(false);
  });

  test('turn marker round-trips and clears', () => {
    const manager = createManager();
    const id = manager.create('t').id;
    const file = join(manager.dataDirFor(id), TURN_MARKER_FILE);
    manager.markTurnStarted(id, 'm1');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ userMessageId: 'm1' });
    manager.clearTurnMarker(id);
    expect(existsSync(file)).toBe(false);
  });

  test('startup recovery appends exactly one notice and a second startup adds nothing', async () => {
    const first = createManager();
    const id = first.create('t').id;
    first.markTurnStarted(id);
    await new Promise((resolve) => setTimeout(resolve, 400)); // index write is debounced 300ms
    await first.onModuleDestroy();

    const second = createManager();
    expect(await second.recoverInterruptedTurns()).toEqual([id]);
    const notices = () =>
      second.messages(id).filter((m) => m.role === 'assistant' && m.body === INTERRUPTED_TURN_NOTICE);
    expect(notices()).toHaveLength(1);
    expect(existsSync(join(second.dataDirFor(id), TURN_MARKER_FILE))).toBe(false);
    await second.onModuleDestroy();

    const third = createManager();
    expect(await third.recoverInterruptedTurns()).toEqual([]);
    expect(third.messages(id).filter((m) => m.body === INTERRUPTED_TURN_NOTICE)).toHaveLength(1);
  });

  test('no marker means no change', async () => {
    const manager = createManager();
    const id = manager.create('t').id;
    expect(await manager.recoverInterruptedTurns()).toEqual([]);
    expect(manager.messages(id)).toHaveLength(0);
  });
});
