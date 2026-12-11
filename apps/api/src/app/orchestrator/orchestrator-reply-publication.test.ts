import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filter, firstValueFrom, timeout } from 'rxjs';
import { WS_ACTION, WS_EVENT } from '@shared/ws-constants';
import { AgentModeStoreService } from '../agent-mode/agent-mode.store.service';
import { ConversationManagerService } from '../conversation/conversation-manager.service';
import { EffortStoreService } from '../effort-store/effort-store.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { OrchestratorService } from './orchestrator.service';
import { SessionRegistryService } from './session-registry.service';

function startRuntime(dir: string) {
  const config = {
    getDataDir: () => dir,
    getConversationDataDir: () => dir,
    getEncryptionKey: () => undefined,
    getDefaultModel: () => 'test-model',
    getSystemPrompt: () => '',
    isGemmaRouterEnabled: () => false,
  } as never;
  const conversations = new ConversationManagerService(config);
  const { messageStore, activityStore } = conversations.get('default')!;
  const model = new ModelStoreService(config);
  const effort = new EffortStoreService(config);
  const mode = new AgentModeStoreService(config);
  const sessions = new SessionRegistryService({
    resolveStrategy: () => ({
      checkAuthStatus: async () => true,
      hasNativeSessionSupport: () => true,
      executePromptStreaming: async (prompt: string, _model: string, chunk: (text: string) => void) => chunk(`reply to ${prompt}`),
    }),
  } as never, conversations);
  const orchestrator = new OrchestratorService(
    model, effort, config, sessions,
    {} as never,
    { syncMessages: () => undefined, syncActivity: () => undefined } as never,
    { injectModeHint: (text: string) => text, buildFullPrompt: async (text: string) => text } as never,
    {} as never, {} as never, mode, {} as never, conversations,
  );
  const context = sessions.create('default');
  return {
    messageStore,
    async send(requestId: string, generation: string, text: string) {
      const finished = firstValueFrom(context.outbound$.pipe(
        filter(event => event.type === WS_EVENT.SESSIONS_UPDATED && event.data.anyProcessing === false),
        timeout(2000),
      ));
      const [receipt] = await Promise.all([
        orchestrator.sendMessageFromApi(text, 'default', undefined, undefined, 'reject', requestId, generation),
        finished,
      ]);
      expect(receipt.accepted).toBe(true);
      const reply = messageStore.all().find(message => message.role === 'assistant' && message.body === `reply to ${text}`);
      expect(reply?.replyRequestId).toBe(requestId);
      expect(messageStore.getCommittedRequestState(requestId, generation)).toEqual({
        requestId, executionState: 'completed', replyMessageId: reply!.id,
      });
      return reply!.id;
    },
    async sendWeb(text: string) {
      await orchestrator.handleClientMessage(context, { action: WS_ACTION.SEND_CHAT_MESSAGE, text });
      const reply = messageStore.all().find(message => message.role === 'assistant' && message.body === `reply to ${text}`);
      expect(reply).toBeDefined();
      expect(reply?.replyRequestId).toBeUndefined();
    },
    async submitStory() {
      await orchestrator.handleClientMessage(context, { action: WS_ACTION.SUBMIT_STORY,
        story: [{ id: 'web-story', type: 'browser', message: 'settled', timestamp: new Date().toISOString() }],
      });
    },
    async close() {
      await Promise.all([conversations, messageStore, activityStore, model, effort, mode].map(store => store.onModuleDestroy()));
    },
  };
}

test('production turns link their exact reply before and after reopening the history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-reply-publication-'));
  const firstRequest = 'ab111111-1111-4111-8111-111111111111';
  const secondRequest = 'ab222222-2222-4222-8222-222222222222';
  let runtime = startRuntime(dir);
  try {
    const generation = runtime.messageStore.deliveryGeneration();
    const firstReply = await runtime.send(firstRequest, generation, 'first');
    await runtime.close();
    runtime = startRuntime(dir);
    expect(runtime.messageStore.getCommittedRequestState(firstRequest, generation)).toEqual({
      requestId: firstRequest, executionState: 'completed', replyMessageId: firstReply,
    });
    const secondReply = await runtime.send(secondRequest, generation, 'second');
    expect(secondReply).not.toBe(firstReply);
    expect(runtime.messageStore.getCommittedRequestState(firstRequest, generation)?.replyMessageId).toBe(firstReply);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['live', 'reopened'])('an identified turn gets a fresh reply proof after a web turn in a %s store', async scope => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-mixed-publication-'));
  const firstRequest = 'ab111111-1111-4111-8111-111111111111';
  const secondRequest = 'ab222222-2222-4222-8222-222222222222';
  let runtime = startRuntime(dir);
  try {
    const generation = runtime.messageStore.deliveryGeneration();
    await runtime.send(firstRequest, generation, 'identified first');
    await runtime.sendWeb('web');
    const firstWithoutLink = { requestId: firstRequest, executionState: 'completed', replyMessageId: null };
    if (scope === 'reopened') {
      await runtime.close();
      runtime = startRuntime(dir);
    }
    expect(runtime.messageStore.getCommittedRequestState(firstRequest, generation)).toEqual(firstWithoutLink);
    const secondReply = await runtime.send(secondRequest, generation, 'identified second');
    expect(runtime.messageStore.getCommittedRequestState(firstRequest, generation)).toEqual(firstWithoutLink);
    await runtime.close();
    runtime = startRuntime(dir);
    expect(runtime.messageStore.getCommittedRequestState(secondRequest, generation)).toEqual({
      requestId: secondRequest, executionState: 'completed', replyMessageId: secondReply,
    });
    expect(runtime.messageStore.getCommittedRequestState(firstRequest, generation)).toEqual(firstWithoutLink);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('a browser story submitted after stream completion preserves the reply link on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-story-publication-'));
  const requestId = 'ab111111-1111-4111-8111-111111111111';
  let runtime = startRuntime(dir);
  try {
    const generation = runtime.messageStore.deliveryGeneration();
    const reply = await runtime.send(requestId, generation, 'story reply');
    await runtime.submitStory();
    expect(runtime.messageStore.getById(reply)?.story).toBeDefined();
    expect(runtime.messageStore.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply);
    await runtime.close();
    runtime = startRuntime(dir);
    expect(runtime.messageStore.getCommittedRequestState(requestId, generation)?.replyMessageId).toBe(reply);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
