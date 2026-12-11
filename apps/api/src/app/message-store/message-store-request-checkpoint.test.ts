import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageStoreService, type StoredApiRequest } from './message-store.service';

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
    const writer = store['jsonWriter'] as unknown as { writeAtomically(data: string): Promise<void> };
    const writeAtomically = writer.writeAtomically.bind(writer);
    const published = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const write = spyOn(writer, 'writeAtomically').mockImplementationOnce(async (data) => {
      await writeAtomically(data);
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
