import { expect, spyOn, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageStoreService, type StoredApiRequest } from './message-store.service';
import { SequentialJsonWriter } from '../persistence/sequential-json-writer';

test('a request reads its own committed settlement and requires the exact durable reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'msg-request-checkpoint-'));
  const config = { getConversationDataDir: () => dir, getEncryptionKey: () => undefined };
  const store = new MessageStoreService(config as never);
  const requestId = 'a1111111-1111-4111-8111-111111111111';
  const generation = store.deliveryGeneration();
  const request: StoredApiRequest = {
    state: 'pending', storeGeneration: generation, text: 'request', fingerprint: 'request', busyPolicy: 'reject',
  };

  try {
    store.add('user', request.text, undefined, undefined, undefined, { id: requestId, metadata: request });
    expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
    await store.flush(true);
    expect(store.getCommittedRequestState(requestId, generation)).toEqual({
      requestId, executionState: 'pending', replyMessageId: null,
    });
    await store.updateRequestState(requestId, 'running');

    const reply = store.add('assistant', 'reply');
    const writer = store['jsonWriter'] as unknown as { writeAtomically(data: string, strict?: boolean): Promise<void> };
    const writeAtomically = writer.writeAtomically.bind(writer);
    const published = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const write = spyOn(writer, 'writeAtomically').mockImplementationOnce(async (data, strict) => {
      await writeAtomically(data, strict);
      published.resolve();
      await acknowledge.promise;
    });
    const settlement = store.updateRequestState(requestId, 'completed', {
      request, message: reply, isCurrent: () => store.matchesGeneration(generation),
    });
    try {
      await published.promise;
      expect(store.getCommittedRequestState(requestId, generation)).toEqual({
        requestId, executionState: 'running', replyMessageId: null,
      });
    } finally {
      acknowledge.resolve();
      await settlement;
      write.mockRestore();
    }
    expect(store.getCommittedRequestState(requestId.toUpperCase(), generation)).toEqual({
      requestId, executionState: 'completed', replyMessageId: reply.id,
    });

    const otherWriter = new MessageStoreService(config as never);
    try {
      otherWriter.removeById(reply.id);
      await otherWriter.flush(true);
      expect(store.getById(reply.id)).toBe(reply);
      expect(store.getCommittedRequestState(requestId, generation)).toEqual({
        requestId, executionState: 'completed', replyMessageId: null,
      });
    } finally {
      await otherWriter.onModuleDestroy();
    }
  } finally {
    await store.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

const requestId = 'a1111111-1111-4111-8111-111111111111';

function reopenStore(dir: string): MessageStoreService {
  return new MessageStoreService({ getConversationDataDir: () => dir, getEncryptionKey: () => undefined } as never);
}

async function admit(store: MessageStoreService) {
  const generation = store.deliveryGeneration();
  const request: StoredApiRequest = {
    state: 'pending', storeGeneration: generation, text: 'request', fingerprint: 'request', busyPolicy: 'reject',
  };
  store.add('user', request.text, undefined, undefined, undefined, { id: requestId, metadata: request });
  await store.flush(true);
  await store.updateRequestState(requestId, 'running');
  const reply = store.add('assistant', 'reply');
  const settle = () => store.updateRequestState(requestId, 'completed', {
    request, message: reply, isCurrent: () => store.matchesGeneration(generation),
  });
  return { generation, reply, settle };
}

function pausePublication(store: MessageStoreService, failure?: Error) {
  const writer = store['jsonWriter'] as unknown as { writeAtomically(data: string, strict?: boolean): Promise<void> };
  const writeAtomically = writer.writeAtomically.bind(writer);
  const published = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const write = spyOn(writer, 'writeAtomically').mockImplementationOnce(async (data, strict) => {
    await writeAtomically(data, strict);
    published.resolve();
    await resume.promise;
    if (failure) throw failure;
  });
  return { published: published.promise, resume: resume.resolve, restore: () => write.mockRestore() };
}

test('overlapping writers cannot revive an earlier link while the restoring snapshot is unconfirmed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'msg-overlap-'));
  const scoped = reopenStore(dir);
  let replacing: MessageStoreService | undefined;
  try {
    const { generation, reply, settle } = await admit(scoped);
    await settle();
    expect(scoped.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
    replacing = reopenStore(dir);
    const removal = pausePublication(replacing);
    const stale = pausePublication(scoped, new Error('restoration failed after rename'));
    replacing.removeById(reply.id);
    const removed = replacing.flush(true);
    let restored: Promise<unknown> | undefined;
    try {
      await removal.published;
      scoped.add('user', 'ordinary write from the still-linked store');
      restored = scoped.flush(true).catch((error: unknown) => error);
      await stale.published;
      removal.resume();
      await removed;
      expect(scoped.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
      stale.resume();
      expect(await restored).toMatchObject({ message: 'restoration failed after rename' });
      expect(scoped.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
      SequentialJsonWriter['publications'].delete(join(dir, 'messages.json'));
      const restarted = reopenStore(dir);
      try {
        expect(restarted.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
      } finally {
        await restarted.onModuleDestroy();
      }
    } finally {
      removal.resume();
      stale.resume();
      await Promise.all([removed, restored]);
      removal.restore();
      stale.restore();
    }
  } finally {
    await replacing?.onModuleDestroy();
    await scoped.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['post-rename rejection', 'directory sync failure'])(
  '%s leaves the association unavailable after process-local state is lost', async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), 'msg-checkpoint-failure-'));
    const filename = join(dir, 'messages.json');
    const store = reopenStore(dir);
    try {
      const { generation, reply, settle } = await admit(store);
      let settlement: Promise<unknown>;
      if (failure === 'post-rename rejection') {
        const writing = pausePublication(store, new Error(failure));
        settlement = settle().catch((error: unknown) => error);
        await writing.published;
        writing.resume();
        await settlement;
        writing.restore();
      } else {
        const open = fsPromises.open;
        const directory = spyOn(fsPromises, 'open').mockImplementation(async (path, flags, mode) => {
          const handle = await open(path, flags, mode);
          if (path === dir) spyOn(handle, 'sync').mockRejectedValueOnce(new Error(failure));
          return handle;
        });
        try {
          settlement = settle().catch((error: unknown) => error);
          await settlement;
        } finally {
          directory.mockRestore();
        }
      }
      expect(JSON.parse(readFileSync(filename, 'utf8'))[0].apiRequest.replyMessageId).toBe(reply.id);
      SequentialJsonWriter['publications'].delete(filename);
      const restarted = reopenStore(dir);
      try {
        expect(restarted.getCommittedRequestState(requestId, generation)).toBeUndefined();
        expect(await settlement).toMatchObject({ message: failure });
      } finally {
        await restarted.onModuleDestroy();
      }
    } finally {
      await store.onModuleDestroy();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('ordinary flushes do not capture history before or after an identified settlement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'msg-ordinary-flush-'));
  const filename = join(dir, 'messages.json');
  const store = reopenStore(dir);
  const read = spyOn(fsPromises, 'readFile');
  const capturedHistory = () => read.mock.calls.some(([path]) => path === filename);
  try {
    store.add('user', 'ordinary user');
    store.add('assistant', 'ordinary reply');
    await store.flush(true);
    expect(capturedHistory()).toBe(false);

    const { settle } = await admit(store);
    await settle();
    expect(capturedHistory()).toBe(true);
    read.mockClear();

    store.add('user', 'next ordinary user');
    store.add('assistant', 'next ordinary reply');
    await store.flush(true);
    expect(capturedHistory()).toBe(false);
  } finally {
    read.mockRestore();
    await store.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['tombstoned', 'recreated'])(
  'a %s directory cannot replay a retained delivery', async (condition) => {
    const root = mkdtempSync(join(tmpdir(), 'msg-directory-scope-'));
    const parent = join(root, 'conversations');
    const dir = join(parent, 'project');
    mkdirSync(dir, { recursive: true });
    const original = reopenStore(dir);
    try {
      const { generation, reply, settle } = await admit(original);
      await settle();
      expect(original.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
      if (condition === 'tombstoned') {
        writeFileSync(join(parent, 'tombstones.json'), JSON.stringify([
          { id: 'project', dir, tombstonedAt: new Date().toISOString() },
        ]));
      } else {
        const retired = join(parent, 'retired');
        renameSync(dir, retired);
        mkdirSync(dir);
        for (const filename of ['message-store-generation.json', 'messages.json']) {
          copyFileSync(join(retired, filename), join(dir, filename));
        }
      }
      const replacement = reopenStore(dir);
      try {
        expect(replacement.matchesGeneration(generation)).toBe(true);
        expect(replacement.getById(reply.id)).toBeDefined();
        expect(replacement.getCommittedRequestState(requestId, generation)).toBeUndefined();
      } finally {
        await replacement.onModuleDestroy();
      }
    } finally {
      await original.onModuleDestroy();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
