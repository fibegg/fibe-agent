import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHttpAdapter } from '../../http-adapter';
import { Test } from '@nestjs/testing';
import { WS_EVENT } from '@shared/ws-constants';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { ConfigService } from '../config/config.service';
import { GlobalHttpExceptionFilter } from '../http-exception.filter';
import type { StoredApiRequest } from '../message-store/message-store.service';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { SessionRegistryService } from '../orchestrator/session-registry.service';
import { ProviderTrafficStoreService } from '../provider-traffic/provider-traffic-store.service';
import { ConversationManagerService } from './conversation-manager.service';
import { ConversationsController } from './conversations.controller';

const requestId = 'aabbccdd-1111-8111-8111-111111111111';
const legacyRequestId = 'aabbccdd-2222-4222-8222-222222222222';
const obsoleteRequestId = 'aabbccdd-3333-4333-8333-333333333333';
const unknownRequestId = 'aabbccdd-4444-4444-8444-444444444444';
const runningRequestId = 'aabbccdd-5555-4555-8555-555555555555';
const password = 'fixture-agent-password';

describe('Conversation delivery HTTP routes', () => {
  let app: NestFastifyApplication;
  let dataDir: string;
  let manager: ConversationManagerService;
  let storeGeneration: string;
  let otherGeneration: string;
  let replyMessageId: string;
  const deletionEffects: unknown[][] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'conversation-request-state-'));
    const config = {
      getAgentPassword: () => password,
      getDataDir: () => dataDir,
      getConversationDataDir: () => join(dataDir, 'default'),
      getEncryptionKey: () => undefined,
    };
    manager = new ConversationManagerService(config as ConfigService);
    const { messageStore } = manager.getOrCreate('thread-a');
    storeGeneration = messageStore.deliveryGeneration();
    otherGeneration = manager.getOrCreate('thread-b').messageStore.deliveryGeneration();

    const addReceipt = (id: string, generation: string, state: StoredApiRequest['state']) => {
      const metadata: StoredApiRequest = {
        storeGeneration: generation,
        state,
        fingerprint: id,
        text: 'Prompt',
        busyPolicy: 'reject',
      };
      messageStore.add('user', metadata.text, undefined, undefined, undefined, { id, metadata });
      return metadata;
    };
    const request = addReceipt(requestId, storeGeneration, 'running');
    addReceipt(legacyRequestId, storeGeneration, 'completed');
    addReceipt(obsoleteRequestId, otherGeneration, 'completed');
    addReceipt(runningRequestId, storeGeneration, 'pending');
    await messageStore.flushRequestAdmission(storeGeneration);
    await messageStore.updateRequestState(runningRequestId, 'running');
    const reply = messageStore.add('assistant', 'Saved reply', undefined, undefined, undefined, undefined, undefined, undefined, requestId);
    replyMessageId = reply.id;
    await messageStore.updateRequestState(requestId, 'completed', {
      request,
      message: reply,
      isCurrent: () => messageStore.matchesGeneration(storeGeneration),
    });

    // Load the throttled wildcard controller after Nest's test imports have initialized core.
    const { AppController } = await import('../app.controller');
    const module = await Test.createTestingModule({
      controllers: [ConversationsController, AppController],
      providers: [
        AgentAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: ConversationManagerService, useValue: manager },
        {
          provide: SessionRegistryService,
          useValue: {
            broadcast: (event: string, payload: unknown) => deletionEffects.push(['broadcast', event, payload]),
            destroyConversation: (id: string) => deletionEffects.push(['destroyConversation', id]),
          },
        },
        { provide: OrchestratorService, useValue: {} },
        { provide: ProviderTrafficStoreService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(createHttpAdapter());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new GlobalHttpExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  function get(
    id = requestId,
    query = `?storeGeneration=${storeGeneration}`,
    conversation = 'thread-a',
    headers: Record<string, string> = { authorization: `Bearer ${password}` },
  ) {
    return app.getHttpAdapter().getInstance().inject({
      method: 'GET',
      url: `/api/conversations/${conversation}/requests/${id}${query}`,
      headers,
    });
  }

  test.each([{}, { authorization: 'Bearer invalid' }])(
    'requires the existing agent credential',
    async (headers) => {
      const res = await get(undefined, undefined, undefined, headers);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        statusCode: 401, message: 'Unauthorized', error: 'UnauthorizedException',
      });
    },
  );

  test.each([
    ['missing', () => ''],
    ['repeated', () => `?storeGeneration=${storeGeneration}&storeGeneration=${storeGeneration}`],
    ['empty', () => '?storeGeneration='],
    ['malformed', () => '?storeGeneration=malformed'],
    ['non-v4', () => `?storeGeneration=${requestId}`],
    ['uppercase', () => '?storeGeneration=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'],
  ])('rejects a %s generation', async (_label, query) => {
    const res = await get(requestId, query());
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      statusCode: 400, message: 'storeGeneration must be a UUID', error: 'BadRequestException',
    });
  });

  test.each(['malformed', 'aabbccdd-1111-9111-8111-111111111111', 'aabbccdd-1111-4111-7111-111111111111'])(
    'rejects an invalid request ID %s',
    async (id) => {
      const res = await get(id);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        statusCode: 400, message: 'Invalid requestId', error: 'BadRequestException',
      });
    },
  );

  test('serves admitted receipts for the longest supported conversation ID', async () => {
    const conversation = 'x'.repeat(128);
    manager.createWithId(conversation);
    const { messageStore } = manager.getOrCreate(conversation);
    const generation = messageStore.deliveryGeneration();
    const metadata: StoredApiRequest = { storeGeneration: generation, conversationId: conversation,
      state: 'pending', text: 'request', fingerprint: 'fixture', busyPolicy: 'queue' };
    messageStore.add('user', metadata.text, undefined, undefined, undefined, { id: requestId, metadata });
    await messageStore.flushRequestAdmission(generation);
    expect((await get(requestId, `?storeGeneration=${generation}`, conversation)).json()).toEqual({
      requestId, executionState: 'pending', replyMessageId: null,
    });
  });

  test('uses fixed errors before routing and omits the request target', async () => {
    const tooLong = await get('x'.repeat(129));
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toEqual({ statusCode: 400, message: 'Invalid requestId', error: 'BadRequestException' });
    const malformed = await get('%zz', '?token=fixture-only-value');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ statusCode: 400, message: 'Invalid URL', error: 'BadRequestException' });
  });

  test.each([
    ['unknown request', 'thread-a', unknownRequestId, () => storeGeneration],
    ['missing conversation', 'missing', requestId, () => storeGeneration],
    ['wrong conversation', 'thread-b', requestId, () => otherGeneration],
    ['wrong generation', 'thread-a', requestId, () => otherGeneration],
    ['obsolete receipt generation', 'thread-a', obsoleteRequestId, () => storeGeneration],
    ['no generation or admission', 'inbox', requestId, () => storeGeneration],
  ])('returns the same 404 for %s', async (_label, conversation, id, generation) => {
    const res = await get(id, `?storeGeneration=${generation()}`, conversation);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      statusCode: 404, message: 'Request not found', error: 'NotFoundException',
    });
    expect(manager.get('missing')).toBeUndefined();
    expect(manager.get('inbox')?.messageStore.all()).toEqual([]);
    expect(existsSync(join(manager.dataDirFor('inbox'), 'message-store-generation.json'))).toBe(false);
    expect(existsSync(join(manager.dataDirFor('inbox'), 'messages.json'))).toBe(false);
  });

  test('returns an explicit null link for a committed legacy receipt', async () => {
    const res = await get(legacyRequestId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      requestId: legacyRequestId, executionState: 'completed', replyMessageId: null,
    });
  });

  test('returns exactly the committed running state and a null reply link', async () => {
    const res = await get(runningRequestId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      requestId: runningRequestId,
      executionState: 'running',
      replyMessageId: null,
    });
  });

  test('canonicalizes a mixed-case v8 request ID and returns its exact reply ID', async () => {
    const res = await get('AAbbCCdd-1111-8111-8111-111111111111');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ requestId, executionState: 'completed', replyMessageId });
  });

  describe('DELETE /api/conversations/:id', () => {
    function deleteConversation(conversationId: string) {
      return app.getHttpAdapter().getInstance().inject({
        method: 'DELETE',
        url: `/api/conversations/${conversationId}`,
        headers: { authorization: `Bearer ${password}` },
      });
    }

    test('retires deliveries before broadcasting and ending the session, then cleans up', async () => {
      const { id } = manager.createWithId('delete-success');
      const { messageStore } = manager.get(id)!;
      const generation = messageStore.deliveryGeneration();
      const directory = manager.dataDirFor(id);
      deletionEffects.length = 0;
      const rename = fs.renameSync;
      const retire = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (from === directory) deletionEffects.push(['generation retired', messageStore.matchesGeneration(generation)]);
      });
      const remove = fs.rmSync;
      const cleanup = spyOn(fs, 'rmSync').mockImplementation((path, options) => {
        if (typeof path === 'string' && path.includes('.retired-conversation-')) deletionEffects.push(['cleanup', directory]);
        return remove(path, options);
      });
      try {
        const res = await deleteConversation(id);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: true });
        expect(manager.get(id)).toBeUndefined();
        expect(existsSync(directory)).toBe(false);
        expect(deletionEffects).toEqual([
          ['generation retired', false],
          ['broadcast', WS_EVENT.CONVERSATION_DELETED, { id }],
          ['destroyConversation', id],
          ['cleanup', directory],
        ]);
      } finally {
        retire.mockRestore();
        cleanup.mockRestore();
      }
    });

    test('returns failure with the same generation and session if retirement fails', async () => {
      const { id } = manager.createWithId('delete-failure');
      const bundle = manager.get(id)!;
      const generation = bundle.messageStore.deliveryGeneration();
      const directory = manager.dataDirFor(id);
      deletionEffects.length = 0;
      const rename = fs.renameSync;
      const retire = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (from === directory) throw new Error('injected retirement failure');
        rename(from, to);
      });
      try {
        const res = await deleteConversation(id);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: false });
        expect(manager.get(id)).toBe(bundle);
        expect(bundle.messageStore.matchesGeneration(generation)).toBe(true);
        expect(deletionEffects).toEqual([]);
      } finally {
        retire.mockRestore();
      }
    });
  });
});
