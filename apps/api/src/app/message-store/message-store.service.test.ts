import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MessageStoreService, toPublicMessage, type StoredApiRequest, type StoredMessage } from './message-store.service';
import { DataPrivacyService } from '../data-privacy/data-privacy.service';

describe('MessageStoreService', () => {
  let dataDir: string;
  let services: MessageStoreService[];

  function makeService(directory = dataDir) {
    const config = {
      getConversationDataDir: () => directory,
      getEncryptionKey: () => undefined,
    };
    const service = new MessageStoreService(config as never);
    services.push(service);
    return service;
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'msg-store-'));
    services = [];
  });

  afterEach(async () => {
    await Promise.all(services.map((service) => service.onModuleDestroy()));
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('committed request state', () => {
    function admit(store: MessageStoreService, generation: string, text: string) {
      const id = randomUUID();
      const metadata: StoredApiRequest = {
        storeGeneration: generation, text, fingerprint: text, busyPolicy: 'queue', state: 'pending',
      };
      store.add('user', text, undefined, undefined, undefined, { id, metadata });
      return { id, metadata };
    }

    function expectState(
      store: MessageStoreService,
      id: string,
      generation: string,
      executionState: StoredApiRequest['state'],
      replyMessageId: string | null = null,
    ) {
      expect(store.getCommittedRequestState(id, generation)).toEqual({
        requestId: id.toLowerCase(), executionState, replyMessageId,
      });
    }

    function durableHistory(directory = dataDir): StoredMessage[] {
      return JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8'));
    }

    function expectCompleted(
      store: MessageStoreService,
      generation: string,
      id: string,
      reply: StoredMessage,
      directory = dataDir,
    ) {
      expectState(store, id, generation, 'completed', reply.id);
      const history = durableHistory(directory);
      expect(history.find((row) => row.id === id.toLowerCase())?.apiRequest).toMatchObject({
        state: 'completed', storeGeneration: generation, replyMessageId: reply.id,
      });
      expect(reply.role).toBe('assistant');
      expect(history.find((row) => row.id === reply.id)).toEqual(reply);
    }

    function pauseWrite(store: MessageStoreService, afterRename: boolean, failure?: Error) {
      const writer = store['jsonWriter'] as unknown as { writeAtomically(data: string): Promise<void> };
      const write = writer.writeAtomically.bind(writer);
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const spy = spyOn(writer, 'writeAtomically').mockImplementationOnce(async (data) => {
        if (afterRename) await write(data);
        paused.resolve();
        await release.promise;
        if (failure) throw failure;
        if (!afterRename) await write(data);
      });
      return { paused: paused.promise, release: release.resolve, restore: () => spy.mockRestore() };
    }

    test('an admission is invisible until its initial write is acknowledged', async () => {
      const store = makeService();
      expect(store.getCommittedRequestState(randomUUID(), randomUUID())).toBeUndefined();
      expect(existsSync(join(dataDir, 'messages.json'))).toBe(false);
      expect(existsSync(join(dataDir, 'message-store-generation.json'))).toBe(false);
      const generation = store.deliveryGeneration();
      const request = admit(store, generation, 'first admission');
      const hold = pauseWrite(store, true);
      const admission = store.flush(true);
      try {
        await hold.paused;
        expect(durableHistory().some((row) => row.id === request.id)).toBe(true);
        expect(store.getById(request.id)?.apiRequest).toBe(request.metadata);
        expect(store.getCommittedRequestState(request.id, generation)).toBeUndefined();
      } finally {
        hold.release();
        await admission;
        hold.restore();
      }
      expectState(store, request.id.toUpperCase(), generation, 'pending');
      expect(store.getCommittedRequestState(request.id, randomUUID())).toBeUndefined();
    });

    for (const outcome of ['commit', 'fail'] as const) {
      test(`a paused settlement exposes only the previous checkpoint until ${outcome}`, async () => {
        const store = makeService();
        const generation = store.deliveryGeneration();
        const request = admit(store, generation, 'one execution');
        await store.flush(true);
        await store.updateRequestState(request.id, 'running');
        const reply = store.add('assistant', 'exact reply', undefined, undefined, undefined, undefined, undefined, undefined, request.id);
        const failure = outcome === 'fail' ? new Error('injected publication failure') : undefined;
        const hold = pauseWrite(store, true, failure);
        const settlement = store.updateRequestState(request.id, 'completed', {
          request: request.metadata, message: reply, isCurrent: () => store.matchesGeneration(generation),
        }).then(() => undefined, (error: unknown) => error);
        try {
          await hold.paused;
          expect(durableHistory().find((row) => row.id === request.id)?.apiRequest?.replyMessageId).toBe(reply.id);
          expectState(store, request.id, generation, 'running');
        } finally {
          hold.release();
          await settlement;
          hold.restore();
        }
        expect(await settlement).toBe(failure);
        if (failure) {
          expectState(store, request.id, generation, 'running');
          expect(request.metadata.state).toBe('running');
          expect(request.metadata.replyMessageId).toBeUndefined();
          store.add('assistant', 'unrelated flush');
          await store.flush(true);
          expectState(store, request.id, generation, 'running');
          expect(durableHistory().find((row) => row.id === request.id)?.apiRequest?.replyMessageId).toBeUndefined();
        } else {
          expectCompleted(store, generation, request.id, reply);
        }
      });
    }

    test('an unrelated strict flush cannot acknowledge a still-paused settlement', async () => {
      const store = makeService();
      const generation = store.deliveryGeneration();
      const request = admit(store, generation, 'exact execution');
      await store.flush(true);
      await store.updateRequestState(request.id, 'running');
      const otherWriter = makeService();
      const reply = store.add('assistant', 'exact answer', undefined, undefined, undefined, undefined, undefined, undefined, request.id);
      const hold = pauseWrite(store, false);
      const settlement = store.updateRequestState(request.id, 'completed', {
        request: request.metadata, message: reply, isCurrent: () => store.matchesGeneration(generation),
      });
      try {
        await hold.paused;
        const unrelated = otherWriter.add('assistant', 'another writer’s answer');
        await otherWriter.flush(true);
        const history = durableHistory();
        expect(history.find((row) => row.id === unrelated.id)).toEqual(unrelated);
        expect(history.some((row) => row.id === reply.id)).toBe(false);
        expectState(store, request.id, generation, 'running');
        expectState(otherWriter, request.id, generation, 'running');
      } finally {
        hold.release();
        await settlement;
        hold.restore();
      }
      expectCompleted(store, generation, request.id, reply);
    });

    test('a crash snapshot between shared-turn settlements keeps only acknowledged associations', async () => {
      const store = makeService();
      const generation = store.deliveryGeneration();
      const owner = admit(store, generation, 'owner');
      const firstSteer = admit(store, generation, 'first steer');
      const secondSteer = admit(store, generation, 'second steer');
      const requests = [owner, firstSteer, secondSteer];
      await store.flush(true);
      for (const request of requests) await store.updateRequestState(request.id, 'running');
      const reply = store.add('assistant', 'shared answer', undefined, undefined, undefined, undefined, undefined, undefined, owner.id);
      const settle = ({ id, metadata }: typeof owner) => store.updateRequestState(id, 'completed', {
        request: metadata, message: reply, isCurrent: () => store.matchesGeneration(generation),
      });
      await settle(owner);
      expectCompleted(store, generation, owner.id, reply);
      const hold = pauseWrite(store, false);
      const firstSettlement = settle(firstSteer);
      try {
        await hold.paused;
        const crashDirectory = join(dataDir, 'crash-snapshot');
        mkdirSync(crashDirectory);
        for (const file of ['messages.json', 'message-store-generation.json']) {
          copyFileSync(join(dataDir, file), join(crashDirectory, file));
        }
        const reopened = makeService(crashDirectory);
        expectCompleted(reopened, generation, owner.id, reply, crashDirectory);
        for (const steer of [firstSteer, secondSteer]) {
          expectState(store, steer.id, generation, 'running');
          expectState(reopened, steer.id, generation, 'running');
          expect(reopened.getById(steer.id)?.apiRequest?.replyMessageId).toBeUndefined();
        }
      } finally {
        hold.release();
        await firstSettlement;
        hold.restore();
      }
      expectCompleted(store, generation, firstSteer.id, reply);
      expectState(store, secondSteer.id, generation, 'running');
      await settle(secondSteer);
      for (const request of requests) expectCompleted(store, generation, request.id, reply);
      expect(toPublicMessage(reply).requestId).toBe(owner.id);
    });

    // Contract: "A failed write never makes its proposed state or reply ID visible through this read."
    test.failing('a settlement is not acknowledged after its directory fsync fails with EIO', async () => {
      const store = makeService();
      const generation = store.deliveryGeneration();
      const request = admit(store, generation, 'directory failure');
      await store.flush(true);
      await store.updateRequestState(request.id, 'running');
      const reply = store.add('assistant', 'reply with failed directory sync');
      const syncError = Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' });
      const open = fsPromises.open;
      let failedSyncs = 0;
      const directorySync = spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === dataDir && args[1] === 'r') {
          spyOn(handle, 'sync').mockImplementationOnce(async () => {
            failedSyncs += 1;
            throw syncError;
          });
        }
        return handle;
      });
      try {
        await Promise.allSettled([store.updateRequestState(request.id, 'completed', {
          request: request.metadata, message: reply, isCurrent: () => store.matchesGeneration(generation),
        })]);
        expect(failedSyncs).toBe(1);
        expectState(store, request.id, generation, 'running');
      } finally {
        directorySync.mockRestore();
      }
    });

    test('hydration can retain a receipt without its exact reply even if another answer has the same body', async () => {
      const store = makeService();
      const generation = store.deliveryGeneration();
      const request = admit(store, generation, 'hydrate this');
      await store.flush(true);
      await store.updateRequestState(request.id, 'running');
      const reply = store.add('assistant', 'same text', undefined, undefined, undefined, undefined, undefined, undefined, request.id);
      await store.updateRequestState(request.id, 'completed', {
        request: request.metadata, message: reply, isCurrent: () => store.matchesGeneration(generation),
      });
      expectCompleted(store, generation, request.id, reply);

      const hydratingWriter = makeService();
      const decoy: StoredMessage = { ...reply, id: randomUUID(), replyRequestId: randomUUID() };
      hydratingWriter.hydrate([decoy]);
      await hydratingWriter.flush(true);
      const reopened = makeService();
      expect(store.getById(reply.id)).toBe(reply);
      expect(reopened.getById(reply.id)).toBeUndefined();
      expect(reopened.getById(decoy.id)).toEqual(decoy);
      for (const reader of [store, hydratingWriter, reopened]) {
        expect(reader.getById(request.id)?.apiRequest?.replyMessageId).toBe(reply.id);
        expectState(reader, request.id, generation, 'completed');
      }
    });

    test('legacy terminal receipts and unattributed rows remain readable without inventing a link', async () => {
      const store = makeService();
      const generation = store.deliveryGeneration();
      const request = admit(store, generation, 'legacy request');
      request.metadata.state = 'completed';
      const legacy = store.add('assistant', 'legacy answer');
      await store.flush(true);
      const reopened = makeService();
      expectState(reopened, request.id, generation, 'completed');
      expect(toPublicMessage(reopened.getById(legacy.id)!)).toEqual(legacy);
    });
  });

  test('attachment metadata survives history reload without synthesizing metadata for legacy records', async () => {
    const store = makeService();
    store.add('user', '', ['opaque.png'], undefined, ['opaque.pdf'], undefined, [
      { storedFilename: 'opaque.png', originalFilename: 'Photo.png', mediaType: 'image/png', size: 3, kind: 'image' },
      { storedFilename: 'opaque.pdf', originalFilename: 'Report.pdf', mediaType: 'application/pdf', size: 4, kind: 'document' },
    ]);
    store.add('user', '', undefined, undefined, ['legacy.txt']);
    await store.flush();
    const persisted = readFileSync(join(dataDir, 'messages.json'), 'utf8');
    const reloaded = makeService();
    expect(reloaded.all()[0].attachments).toEqual(store.all()[0].attachments);
    expect(reloaded.all()[1].attachments).toBeUndefined();
    expect(reloaded.all()[1].attachmentFilenames).toEqual(['legacy.txt']);
    await reloaded.flush();
    expect(readFileSync(join(dataDir, 'messages.json'), 'utf8')).toBe(persisted);
  });

  test('all returns empty array initially', () => {
    expect(makeService().all()).toEqual([]);
  });

  test('ordinary legacy arrays and archives remain arrays; explicit generation persists with restrictive permissions', async () => {
    writeFileSync(join(dataDir, 'messages.json'), JSON.stringify([{ id: 'legacy', role: 'user', body: 'history', created_at: 'old' }]));
    const service = makeService();
    expect(existsSync(join(dataDir, 'message-store-generation.json'))).toBe(false);
    const generation = service.deliveryGeneration();
    expect(makeService().deliveryGeneration()).toBe(generation);
    expect(statSync(join(dataDir, 'message-store-generation.json')).mode & 0o777).toBe(0o600);
    service.reset();
    await service.flush(true);
    expect(Array.isArray(JSON.parse(readFileSync(join(dataDir, 'messages.previous.json'), 'utf8')))).toBe(true);
    expect(Array.isArray(JSON.parse(readFileSync(join(dataDir, 'messages.json'), 'utf8')))).toBe(true);
    expect(service.matchesGeneration(generation)).toBe(false);
  });

  test('a separate legacy writer rotates shared generation on clear and privacy deletion rejects old scope', () => {
    const service = makeService();
    const legacyWriter = makeService();
    const generation = service.deliveryGeneration();
    legacyWriter.clear();
    expect(service.matchesGeneration(generation)).toBe(false);
    const next = service.deliveryGeneration();
    rmSync(dataDir, { recursive: true, force: true });
    expect(service.matchesGeneration(next)).toBe(false);
    expect(makeService().deliveryGeneration()).not.toBe(next);
  });

  test('actual privacy export keeps the array contract and actual delete invalidates the shared delivery scope', () => {
    const service = makeService();
    const legacyWriter = makeService();
    const generation = service.deliveryGeneration();
    service.add('user', 'manual history');
    const privacy = new DataPrivacyService(
      { getConversationDataDir: () => dataDir, getConversationId: () => 'default' } as never,
      legacyWriter,
      { all: () => [], clear: () => undefined } as never,
      { get: () => 'model' } as never,
      { get: () => 'effort' } as never,
    );
    expect(Array.isArray(privacy.exportData().messages)).toBe(true);
    privacy.deleteData();
    expect(service.matchesGeneration(generation)).toBe(false);
    expect(makeService().deliveryGeneration()).not.toBe(generation);
  });

  test('restoring array history without its sidecar cannot cross the running boundary; complete restore retains identity', async () => {
    const service = makeService();
    const generation = service.deliveryGeneration();
    const id = '4514ad73-8519-42e4-b268-ce7e141cb9e9';
    service.add('user', 'pending', undefined, undefined, undefined, { id, metadata: { storeGeneration: generation, fingerprint: 'binding', text: 'pending', busyPolicy: 'queue', state: 'pending' } });
    await service.flush(true);
    copyFileSync(join(dataDir, 'message-store-generation.json'), join(dataDir, 'generation-backup.json'));
    rmSync(join(dataDir, 'message-store-generation.json'));
    const restored = makeService();
    await expect(restored.updateRequestState(id, 'running')).rejects.toThrow('STORE_GENERATION_CHANGED');
    copyFileSync(join(dataDir, 'generation-backup.json'), join(dataDir, 'message-store-generation.json'));
    await restored.updateRequestState(id, 'running');
    expect(restored.getById(id)?.apiRequest?.state).toBe('running');
  });

  test('deleting an intentional caller receipt rotates generation, but ordinary message deletion retains it', () => {
    const service = makeService();
    const generation = service.deliveryGeneration();
    const ordinary = service.add('user', 'manual');
    service.removeById(ordinary.id);
    expect(service.matchesGeneration(generation)).toBe(true);
    const id = '5514ad73-8519-42e4-b268-ce7e141cb9e9';
    service.add('user', 'caller', undefined, undefined, undefined, { id, metadata: { storeGeneration: generation, fingerprint: 'binding', text: 'caller', busyPolicy: 'queue', state: 'pending' } });
    service.removeById(id);
    expect(service.matchesGeneration(generation)).toBe(false);
  });

  test('a restored sidecar without history gets a fresh scope and corrupt history fails closed until explicit reset', async () => {
    const service = makeService();
    const original = service.deliveryGeneration();
    rmSync(join(dataDir, 'messages.json'));
    expect(service.matchesGeneration(original)).toBe(false);
    expect(makeService().deliveryGeneration()).not.toBe(original);
    writeFileSync(join(dataDir, 'messages.json'), '{broken');
    const corrupt = makeService();
    expect(() => corrupt.deliveryGeneration()).toThrow('corrupt message history');
    corrupt.clear();
    await corrupt.flush(true);
    expect(corrupt.deliveryGeneration()).toBeDefined();
  });

  test('add appends message and returns it', () => {
    const service = makeService();
    const msg = service.add('user', 'hello');
    expect(msg.role).toBe('user');
    expect(msg.body).toBe('hello');
    expect(msg.id).toBeDefined();
    expect(msg.created_at).toBeDefined();
    expect(service.all().length).toBe(1);
  });

  test('add persists attachment filenames', () => {
    const service = makeService();
    const msg = service.add('user', 'review files', undefined, undefined, [
      'notes.zip',
    ]);
    expect(msg.attachmentFilenames).toEqual(['notes.zip']);
    expect(service.all()[0].attachmentFilenames).toEqual(['notes.zip']);
  });

  test('clear removes all messages', () => {
    const service = makeService();
    service.add('user', 'a');
    service.clear();
    expect(service.all()).toEqual([]);
  });

  test('finalizeLastAssistant attaches story to last assistant message', () => {
    const service = makeService();
    service.add('user', 'hi');
    service.add('assistant', 'hello');
    const story = [
      {
        id: '1',
        type: 'step',
        message: 'Thinking',
        timestamp: new Date().toISOString(),
      },
    ];
    service.finalizeLastAssistant(story);
    const all = service.all();
    expect(all).toHaveLength(2);
    expect(all[1].story).toEqual(story);
  });

  test('finalizeLastAssistant does nothing when last message is not assistant', () => {
    const service = makeService();
    service.add('user', 'hi');
    service.finalizeLastAssistant([
      { id: '1', type: 'x', message: 'm', timestamp: '' },
    ]);
    expect(service.all()[0].story).toBeUndefined();
  });

  test('add with model stores model on message', () => {
    const service = makeService();
    const msg = service.add('assistant', 'hi', undefined, 'gpt-4o');
    expect(msg.model).toBe('gpt-4o');
    expect(service.all()[0].model).toBe('gpt-4o');
  });

  test('finalizeLastAssistant does nothing when messages is empty', () => {
    const service = makeService();
    service.finalizeLastAssistant([
      { id: '1', type: 'x', message: 'm', timestamp: '' },
    ]);
    expect(service.all()).toHaveLength(0);
  });

  test('flush persists messages.json immediately', async () => {
    const service = makeService();
    service.add('user', 'durable');
    await service.flush();

    const raw = readFileSync(join(dataDir, 'messages.json'), 'utf8');
    expect(JSON.parse(raw)[0].body).toBe('durable');
  });

  test('onModuleDestroy flushes pending messages.json writes', async () => {
    const service = makeService();
    service.add('assistant', 'shutdown-safe');
    await service.onModuleDestroy();

    expect(existsSync(join(dataDir, 'messages.json'))).toBe(true);
    const raw = readFileSync(join(dataDir, 'messages.json'), 'utf8');
    expect(JSON.parse(raw)[0].body).toBe('shutdown-safe');
  });

  test('reset clears the active message list', () => {
    const service = makeService();
    service.add('user', 'msg-1');
    service.add('assistant', 'msg-2');
    service.reset();
    expect(service.all()).toEqual([]);
  });

  test('reset archives current messages to messages.previous.json', async () => {
    const service = makeService();
    service.add('user', 'archived');
    service.reset();
    await service.flush();
    const prevPath = join(dataDir, 'messages.previous.json');
    expect(existsSync(prevPath)).toBe(true);
    const prev = JSON.parse(readFileSync(prevPath, 'utf8'));
    expect(prev).toHaveLength(1);
    expect(prev[0].body).toBe('archived');
  });

  test('reset on empty store does not create messages.previous.json', () => {
    const service = makeService();
    service.reset();
    expect(existsSync(join(dataDir, 'messages.previous.json'))).toBe(false);
  });

  test('reset overwrites previous archive on second reset', async () => {
    const service = makeService();
    service.add('user', 'first');
    service.reset();
    service.add('user', 'second');
    service.reset();
    await service.flush();
    const prev = JSON.parse(
      readFileSync(join(dataDir, 'messages.previous.json'), 'utf8'),
    );
    expect(prev).toHaveLength(1);
    expect(prev[0].body).toBe('second');
  });

  test('messages.json is cleared after reset and flush', async () => {
    const service = makeService();
    service.add('user', 'x');
    service.reset();
    await service.flush();
    const raw = readFileSync(join(dataDir, 'messages.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual([]);
  });

  test('hydrate overwrites messages and schedules write', async () => {
    const service = makeService();

    service.hydrate([
      { id: '1', role: 'user', body: 'hydrated', created_at: 'now' },
    ]);
    expect(service.all()).toHaveLength(1);
    expect(service.all()[0].body).toBe('hydrated');

    await service.flush();
    const raw = readFileSync(join(dataDir, 'messages.json'), 'utf8');
    expect(JSON.parse(raw)[0].body).toBe('hydrated');
  });

  test('lagging hydrated history cannot erase or rewind local caller execution receipts', async () => {
    const service = makeService();
    const id = 'a514ad73-8519-42e4-b268-ce7e141cb9e9';
    service.add('user', 'local occurrence', undefined, undefined, undefined, {
      id, metadata: { storeGeneration: service.deliveryGeneration(), fingerprint: 'binding', text: 'local occurrence', busyPolicy: 'queue', state: 'pending' },
    });
    await service.updateRequestState(id, 'running');
    service.hydrate([{ id, role: 'user', body: 'stale remote', created_at: 'old',
      apiRequest: { fingerprint: 'binding', text: 'local occurrence', busyPolicy: 'queue', state: 'pending' } }]);
    expect(service.getById(id)?.apiRequest?.state).toBe('running');
    expect(service.getById(id)?.body).toBe('local occurrence');
    service.hydrate([{ id: 'another', role: 'user', body: 'other history', created_at: 'old' }]);
    await service.flush(true);
    const persisted = makeService();
    expect(persisted.getById(id)?.apiRequest?.state).toBe('running');
    expect(persisted.getById('another')?.body).toBe('other history');
  });
});
