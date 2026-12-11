import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as asyncFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageStoreService, type StoredApiRequest } from './message-store.service';

const requestId = 'a1111111-1111-4111-8111-111111111111';

function openStore(dir: string): MessageStoreService {
  return new MessageStoreService({ getConversationDataDir: () => dir, getEncryptionKey: () => undefined } as never);
}

async function admit(store: MessageStoreService) {
  const generation = store.deliveryGeneration();
  const request: StoredApiRequest = {
    state: 'pending', storeGeneration: generation, text: 'request', fingerprint: 'request', busyPolicy: 'reject',
  };
  store.add('user', request.text, undefined, undefined, undefined, { id: requestId, metadata: request });
  expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
  await (store.flushRequestAdmission?.(generation) ?? store.flush(true));
  await store.updateRequestState(requestId, 'running');
  const reply = store.add('assistant', 'reply', undefined, undefined, undefined, undefined, undefined, undefined, requestId);
  const settle = () => store.updateRequestState(requestId, 'completed', {
    request, message: reply, isCurrent: () => store.matchesGeneration(generation),
  });
  return { generation, reply, settle };
}

async function withStore(run: (store: MessageStoreService, dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(join(tmpdir(), 'msg-publication-'));
  const store = openStore(dir);
  try { await run(store, dir); }
  finally {
    await store.onModuleDestroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function forgetProcessLatch(dir: string): void {
  MessageStoreService['unavailablePaths']?.delete(join(dir, 'messages.json'));
}

test('a proved reply must come from the row that the active history currently serves', () => withStore(async (store, dir) => {
  const { generation, reply, settle } = await admit(store);
  await settle();
  expect(store.getCommittedRequestState(requestId.toUpperCase(), generation)).toEqual({
    requestId, executionState: 'completed', replyMessageId: reply.id,
  });
  const reopened = openStore(dir);
  try {
    expect(reopened.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
  } finally { await reopened.onModuleDestroy(); }
  store.all().splice(store.all().indexOf(reply), 1);
  expect(store.getById(reply.id)).toBe(reply);
  expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBeNull();
}));

test('a sequential stale ordinary rewrite with failed directory sync cannot reuse a reply proof', () => withStore(async (store, dir) => {
  const { generation, reply, settle } = await admit(store);
  await settle();
  expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
  const filename = join(dir, 'messages.json');
  const certified = fs.readFileSync(filename, 'utf8');
  const other = openStore(dir);
  try {
    other.hydrate(other.all().filter(message => message.id !== reply.id));
    await other.flush(true);
    const removedHistory = JSON.parse(fs.readFileSync(filename, 'utf8'));
    expect(removedHistory.some((message: { id: string }) => message.id === reply.id)).toBe(false);
    const open = asyncFs.open;
    const fault = spyOn(asyncFs, 'open').mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (path === dir) spyOn(handle, 'sync').mockRejectedValueOnce(new Error('ordinary directory sync failed'));
      return handle;
    });
    try {
      store.hydrate(store.all());
      await store.flush(true);
    } finally { fault.mockRestore(); }
    expect(fs.readFileSync(filename, 'utf8')).toBe(certified);
    expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
    forgetProcessLatch(dir);
    const reopened = openStore(dir);
    try {
      expect(reopened.all().find(message => message.id === reply.id)?.replyRequestId).toBe(requestId);
      expect(reopened.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
    } finally { await reopened.onModuleDestroy(); }
  } finally { await other.onModuleDestroy(); }
}));

test('a guard open failure aborts before terminal mutation or history publication', () => withStore(async (store, dir) => {
  const { generation, settle } = await admit(store);
  const history = join(dir, 'messages.json');
  const before = fs.readFileSync(history, 'utf8');
  const open = fs.openSync;
  const fault = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
    if (typeof path === 'string' && path.startsWith(join(dir, 'message-store-generation.json.'))) {
      throw new Error('guard open failed');
    }
    return open(path, flags, mode);
  });
  try {
    await expect(settle()).rejects.toThrow('guard open failed');
    expect(store.getById(requestId)?.apiRequest?.state).toBe('running');
    expect(fs.readFileSync(history, 'utf8')).toBe(before);
    expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
  } finally { fault.mockRestore(); }
}));

test('a strict history directory-sync failure remains unavailable after reload', () => withStore(async (store, dir) => {
  const { generation, settle } = await admit(store);
  const write = store['writeDurably'].bind(store);
  const fault = spyOn(store as unknown as { writeDurably(path: string, value: string, identify?: boolean): string | undefined }, 'writeDurably')
    .mockImplementation((path, value, identify) => {
      if (!identify) return write(path, value, identify);
      const open = fs.openSync;
      const directory = spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
        if (target === dir) throw new Error('cannot sync history directory');
        return open(target, flags, mode);
      });
      try { return write(path, value, identify); }
      finally { directory.mockRestore(); }
    });
  try { await expect(settle()).rejects.toThrow('cannot sync history directory'); }
  finally { fault.mockRestore(); }
  expect(fs.readFileSync(join(dir, 'messages.json'), 'utf8')).toContain('"state": "completed"');
  expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
  forgetProcessLatch(dir);
  const reopened = openStore(dir);
  try { expect(reopened.getCommittedRequestState(requestId, generation)).toBeUndefined(); }
  finally { await reopened.onModuleDestroy(); }
}));

test('an isolated settlement leaves the prior state readable before history is replaced', () => withStore(async (store, dir) => {
  const { generation, reply, settle } = await admit(store);
  const published = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const readFile = asyncFs.readFile;
  const capture = spyOn(asyncFs, 'readFile').mockImplementation(async (path, options) => {
    if (path === join(dir, 'messages.json')) {
      published.resolve();
      await resume.promise;
    }
    return readFile(path, options as BufferEncoding);
  });
  const settlement = settle();
  try {
    const running = { requestId, executionState: 'running', replyMessageId: null };
    expect(store.getCommittedRequestState(requestId, generation)).toEqual(running);
    if (await Promise.race([published.promise.then(() => true), settlement.then(() => false)])) {
      expect(store.getCommittedRequestState(requestId, generation)).toEqual(running);
    }
  } finally {
    resume.resolve();
    await settlement;
    capture.mockRestore();
  }
  expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
}));

test('ordinary overlapping flushes perform exactly the original atomic file operations', () => withStore(async (store, dir) => {
  const { settle } = await admit(store);
  await settle();
  const other = openStore(dir);
  const firstRenamed = Promise.withResolvers<void>();
  const resumeFirst = Promise.withResolvers<void>();
  const calls: string[] = [];
  const open = asyncFs.open;
  const rename = asyncFs.rename;
  const openSpy = spyOn(asyncFs, 'open').mockImplementation(async (path, flags, mode) => {
    calls.push(`open ${flags}`);
    const handle = await open(path, flags, mode);
    const writeFile = handle.writeFile.bind(handle);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    spyOn(handle, 'writeFile').mockImplementation((...args) => { calls.push('write'); return writeFile(...args); });
    spyOn(handle, 'sync').mockImplementation(() => { calls.push(`sync ${flags}`); return sync(); });
    spyOn(handle, 'close').mockImplementation(() => { calls.push(`close ${flags}`); return close(); });
    return handle;
  });
  let first = true;
  const renameSpy = spyOn(asyncFs, 'rename').mockImplementation(async (source, destination) => {
    calls.push('rename');
    await rename(source, destination);
    if (first) {
      first = false;
      firstRenamed.resolve();
      await resumeFirst.promise;
    }
  });
  const asyncRead = spyOn(asyncFs, 'readFile');
  const syncRead = spyOn(fs, 'readFileSync');
  const syncOpen = spyOn(fs, 'openSync');
  const syncStat = spyOn(fs, 'statSync');
  store.add('user', 'ordinary first');
  const writing = store.flush(true);
  try {
    await firstRenamed.promise;
    other.add('user', 'ordinary second');
    await other.flush(true);
    resumeFirst.resolve();
    await writing;
    expect(calls).toEqual([
      'open wx', 'write', 'sync wx', 'close wx', 'rename',
      'open wx', 'write', 'sync wx', 'close wx', 'rename', 'open r', 'sync r', 'close r',
      'open r', 'sync r', 'close r',
    ]);
    for (const spy of [asyncRead, syncRead, syncOpen, syncStat]) expect(spy).not.toHaveBeenCalled();
  } finally {
    resumeFirst.resolve();
    await writing;
    for (const spy of [openSpy, renameSpy, asyncRead, syncRead, syncOpen, syncStat]) spy.mockRestore();
    await other.onModuleDestroy();
  }
}));

test.each(['tombstone', 'directory replacement', 'delivery invalidation'])(
  '%s refuses a linked receipt even when the old history bytes remain', async (condition) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'msg-scope-'));
    const parent = join(root, 'conversations');
    const dir = join(parent, 'project');
    fs.mkdirSync(dir, { recursive: true });
    const store = openStore(dir);
    try {
      const { generation, reply, settle } = await admit(store);
      await settle();
      expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
      if (condition === 'tombstone') {
        fs.writeFileSync(join(parent, 'tombstones.json'), JSON.stringify([{ id: 'project', dir, tombstonedAt: 'now' }]));
      } else if (condition === 'directory replacement') {
        const retired = join(parent, 'retired');
        fs.renameSync(dir, retired);
        fs.mkdirSync(dir);
        for (const name of ['message-store-generation.json', 'messages.json']) fs.copyFileSync(join(retired, name), join(dir, name));
      } else {
        store.invalidateDeliveryGeneration();
      }
      const reused = openStore(dir);
      try {
        expect(reused.all().find(message => message.id === reply.id)?.replyRequestId).toBe(requestId);
        expect(reused.getCommittedRequestState(requestId, generation)).toBeUndefined();
      } finally { await reused.onModuleDestroy(); }
    } finally {
      await store.onModuleDestroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('a settlement cannot link an assistant row with a different public owner', () => withStore(async store => {
  const { generation, reply, settle } = await admit(store);
  reply.replyRequestId = 'c1111111-1111-4111-8111-111111111111';
  await settle();
  expect(store.getCommittedRequestState(requestId, generation)).toEqual({
    requestId, executionState: 'completed', replyMessageId: null,
  });
}));

test('an aborting checkpoint preserves an independently scheduled web history write', () => withStore(async (store, dir) => {
  const { settle } = await admit(store);
  const webMessage = store.add('user', 'independent web chat message');
  const open = fs.openSync;
  const fault = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
    if (typeof path === 'string' && path.startsWith(join(dir, 'message-store-generation.json.'))) {
      throw new Error('guard open failed');
    }
    return open(path, flags, mode);
  });
  try { await expect(settle()).rejects.toThrow('guard open failed'); }
  finally { fault.mockRestore(); }
  await store.flush(true);
  const reopened = openStore(dir);
  try {
    expect(reopened.getById(webMessage.id)?.body).toBe(webMessage.body);
    expect(reopened.getById(requestId)?.apiRequest?.state).toBe('running');
  } finally { await reopened.onModuleDestroy(); }
}));

test('a proof is published after all directory operations that could reject the settlement', () => withStore(async (store, dir) => {
  const { generation, reply, settle } = await admit(store);
  const sidecar = join(dir, 'message-store-generation.json');
  const priorProof = fs.readFileSync(sidecar, 'utf8');
  const priorPublication = JSON.parse(priorProof).publication;
  const open = fs.openSync;
  let recoveryGuardSeen = false;
  let proofExposed = false;
  const fault = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
    if (path === dir) {
      const sidecarContents = fs.readFileSync(sidecar, 'utf8');
      const current = JSON.parse(sidecarContents);
      if (current.unconfirmed === true) {
        expect(current.publication).toEqual(priorPublication);
        recoveryGuardSeen = true;
      } else if (sidecarContents !== priorProof && current.publication) {
        proofExposed = true;
        throw new Error('directory open failed after proof rename');
      }
    }
    if (proofExposed && typeof path === 'string' && path.startsWith(`${sidecar}.`)) {
      throw new Error('could not restore the guard');
    }
    return open(path, flags, mode);
  });
  try { await settle(); }
  finally { fault.mockRestore(); }
  expect(recoveryGuardSeen).toBe(true);
  expect(proofExposed).toBe(false);
  expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
  const reopened = openStore(dir);
  try {
    expect(reopened.getCommittedRequestState(requestId, generation)).toEqual({
      requestId, executionState: 'completed', replyMessageId: reply.id,
    });
  } finally { await reopened.onModuleDestroy(); }
}));

test('a failed ordinary removal publication latches the path for another live store', () => withStore(async (store, dir) => {
  const { generation, reply, settle } = await admit(store);
  await settle();
  expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply.id);
  const other = openStore(dir);
  try {
    other.hydrate(other.all().filter(message => message.id !== reply.id));
    const open = asyncFs.open;
    const unlink = asyncFs.unlink;
    const cleanupStarted = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    const fault = spyOn(asyncFs, 'open').mockImplementation((path, flags, mode) => {
      if (typeof path === 'string' && path.startsWith(join(dir, '.messages.json.'))) {
        return Promise.reject(new Error('ordinary temp open failed'));
      }
      return open(path, flags, mode);
    });
    const cleanup = spyOn(asyncFs, 'unlink').mockImplementation(async path => {
      if (typeof path === 'string' && path.startsWith(join(dir, '.messages.json.'))) {
        cleanupStarted.resolve();
        await finishCleanup.promise;
      }
      await unlink(path);
    });
    const result = other.flush(true).catch((error: unknown) => error);
    try {
      await cleanupStarted.promise;
      expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
    } finally {
      finishCleanup.resolve();
      await result;
      cleanup.mockRestore();
      fault.mockRestore();
    }
    expect(await result).toMatchObject({ message: 'ordinary temp open failed' });
    expect(store.getById(reply.id)).toBe(reply);
    expect(JSON.parse(fs.readFileSync(join(dir, 'messages.json'), 'utf8')).some((message: { id: string }) => message.id === reply.id)).toBe(true);
    expect(store.getCommittedRequestState(requestId, generation)).toBeUndefined();
    const sameProcess = openStore(dir);
    try { expect(sameProcess.getCommittedRequestState(requestId, generation)).toBeUndefined(); }
    finally { await sameProcess.onModuleDestroy(); }
  } finally { await other.onModuleDestroy(); }
}));
