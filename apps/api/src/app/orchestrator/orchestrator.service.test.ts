import * as fs from 'node:fs';
import { ConflictException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { ConversationsController } from '../conversation/conversations.controller';
import { ConversationManagerService, INTERRUPTED_TURN_NOTICE } from '../conversation/conversation-manager.service';
import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Subject } from 'rxjs';
import { OrchestratorService } from './orchestrator.service';
import { AgentController } from '../agent/agent.controller';
import { SessionContext } from './session-context';
import { SessionRegistryService } from './session-registry.service';
import { ActivityStoreService, type StoredActivityEntry } from '../activity-store/activity-store.service';
import { MessageStoreService, toPublicMessage, type StoredMessage } from '../message-store/message-store.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';
import { AgentModeStoreService } from '../agent-mode/agent-mode.store.service';
import { UploadsService } from '../uploads/uploads.service';
import type { GemmaRouterService } from '../gemma-router/gemma-router.service';
import { LocalMcpService } from '../local-mcp/local-mcp.service';
import {
  WS_ACTION,
  WS_EVENT,
  AUTH_STATUS,
  ERROR_CODE,
} from '@shared/ws-constants';
import type { ResponseFormat } from '@shared/response-format';
import { AGENT_MODES } from '@shared/agent-mode.constants';
import { INTERRUPTED_MESSAGE } from '../strategies/strategy.types';

describe('OrchestratorService', () => {
  let dataDir: string;
  let lastActivityStore: ActivityStoreService | undefined;
  let fixtures: Array<{ dispose: () => Promise<void> }>;
  const envBackup = process.env.AGENT_PROVIDER;

  beforeEach(() => {
    lastActivityStore = undefined;
    fixtures = [];
    dataDir = mkdtempSync(join(tmpdir(), 'orch-'));
    process.env.AGENT_PROVIDER = 'mock';
  });

  afterEach(async () => {
    // A timed-out hook may resume after the next fixture starts: keep ownership
    // of this directory and never delete or reconfigure the following fixture.
    const fixtureDir = dataDir;
    const ownedFixtures = fixtures;
    await Promise.all(ownedFixtures.map((fixture) => fixture.dispose()));
    rmSync(fixtureDir, { recursive: true, force: true });
    if (dataDir === fixtureDir) {
      if (envBackup === undefined) delete process.env.AGENT_PROVIDER;
      else process.env.AGENT_PROVIDER = envBackup;
    }
  });

  function trackBackgroundTasks(orch: OrchestratorService): () => Promise<void> {
    const tasks = new Set<Promise<void>>();
    const background = orch as unknown as Record<
      'runAgentResponse' | 'drainQueuedTurns' | 'recoverPendingApiRequests',
      (...args: unknown[]) => Promise<void>
    >;
    for (const method of ['runAgentResponse', 'drainQueuedTurns', 'recoverPendingApiRequests'] as const) {
      const original = background[method].bind(orch);
      spyOn(background, method).mockImplementation((...args) => {
        const task = original(...args);
        tasks.add(task);
        void task.then(() => tasks.delete(task), () => tasks.delete(task));
        return task;
      });
    }
    return async () => {
      // Response settlement can schedule another queue/recovery task.
      do {
        await Promise.allSettled([...tasks]);
        await Promise.resolve();
      } while (tasks.size);
    };
  }

  function makeLocalMcpStub(): {
    service: LocalMcpService;
    resolved: Map<string, unknown>;
  } {
    const resolved = new Map<string, unknown>();
    const service = {
      outbound$: new Subject<{ type: string; data: Record<string, unknown> }>(),
      registerModeAccessors: () => undefined,
      resolveQuestion: (id: string, payload: unknown) => {
        resolved.set(id, payload);
      },
      getServerLaunch: () => ({
        command: process.execPath,
        args: ['/dev/null/local-mcp.server.js'],
        env: { PORT: '3000' },
      }),
      getServerScriptPath: () => '/dev/null/local-mcp.server.js',
    } as unknown as LocalMcpService;
    return { service, resolved };
  }

  type CreateOrchestratorOptions = {
    systemPrompt?: string;
    cachedSystemPromptFromFile?: string | null;
    nativeSessionSupport?: boolean;
    beforeStrategyResponse?: () => Promise<void>;
    realConversationManager?: boolean;
    hydratedMessages?: StoredMessage[];
    hydratedActivity?: StoredActivityEntry[];
  };

  async function createOrchestrator(
    localMcp?: LocalMcpService,
    options: CreateOrchestratorOptions = {},
  ): Promise<{
    orch: OrchestratorService;
    ctx: SessionContext;
    sessionRegistry: SessionRegistryService;
    promptBuilds: Array<{
      text: string;
      imageUrls: string[];
      audioFilename: string | null;
      attachmentFilenames?: string[];
      historyMessages?: Array<{ role: string; body: string }>;
    }>;
    strategyCalls: Array<{
      prompt: string;
      model: string;
      systemPrompt?: string;
      effort?: string;
    }>;
    syncActivityContents: string[];
    messageStore: MessageStoreService;
    conversationManager: ConversationManagerService;
    waitForBackgroundTasks: () => Promise<void>;
    dispose: () => Promise<void>;
  }> {
    const fixtureDir = dataDir;
    const config = {
      getDataDir: () => fixtureDir,
      getConversationDataDir: () => fixtureDir,
      getEncryptionKey: () => undefined,
      getSystemPrompt: () => options.systemPrompt,
      getModelOptions: () => [],
      getDefaultModel: () => '',
      getDefaultEffort: () => 'max',
      isGemmaRouterEnabled: () => false,
      isFibeHydrateEnabled: () => !!(options.hydratedMessages || options.hydratedActivity),
    };
    const activityStore = new ActivityStoreService(config as never);
    lastActivityStore = activityStore;
    const defaultStore = new MessageStoreService(config as never);
    const modelStore = new ModelStoreService(config as never);
    const effortStore = new EffortStoreService(config as never);
    const turnMarkers = new Set<string>();
    const markerLog: string[] = [];
    const realManager = options.realConversationManager ? new ConversationManagerService(config as never) : undefined;
    const messageStore = realManager?.get('default')?.messageStore ?? defaultStore;
    const conversationManager = realManager ?? {
      markTurnStarted: (id: string) => { turnMarkers.add(id); markerLog.push(`start:${id}`); },
      clearTurnMarker: (id: string) => { turnMarkers.delete(id); markerLog.push(`clear:${id}`); },
      recoverInterruptedTurns: async () => [] as string[],
      isRetiring: () => false,
      waitForRetirement: () => undefined,
      get: (_id: string) => ({ messageStore, activityStore }),
      getOrCreate: (_id: string) => ({ messageStore, activityStore }),
      dataDirProvider: (_id: string) => ({
        getConversationDataDir: () => fixtureDir,
      }),
      touch: (_id: string) => undefined,
      list: () => [],
      create: () => ({
        id: 'test',
        title: 'New chat',
        createdAt: '',
        lastMessageAt: '',
      }),
      setTitle: () => true,
      delete: () => true,
      getClaudeSessionMarker: (_id: string) => null,
      setClaudeSessionMarker: (_id: string, _sessionId: string | null) => true,
    } as unknown as import('../conversation/conversation-manager.service').ConversationManagerService;
    const strategyCalls: Array<{
      prompt: string;
      model: string;
      systemPrompt?: string;
      effort?: string;
    }> = [];
    const strategy = {
      checkAuthStatus: async () => true,
      executeAuth: () => undefined,
      submitAuthCode: () => undefined,
      cancelAuth: () => undefined,
      clearCredentials: () => undefined,
      executeLogout: () => undefined,
      executePromptStreaming: async (
        prompt: string,
        model: string,
        onChunk: (c: string) => void,
        _callbacks?: unknown,
        systemPrompt?: string,
        runtimeOptions?: { effort?: string },
      ) => {
        strategyCalls.push({
          prompt,
          model,
          systemPrompt,
          effort: runtimeOptions?.effort,
        });
        await options.beforeStrategyResponse?.();
        onChunk('test response');
      },
      ensureSettings: () => undefined,
      interruptAgent: () => undefined,
      hasNativeSessionSupport: () => options.nativeSessionSupport ?? true,
      steerAgent: undefined,
    };
    const strategyRegistry = {
      resolveStrategy: () => strategy,
      stopConversationRuntime: () => undefined,
    } as unknown as import('../strategies/strategy-registry.service').StrategyRegistryService;
    const sessionRegistry = new SessionRegistryService(
      strategyRegistry as never,
      conversationManager,
    );
    const uploadsService = new UploadsService(config as never);
    const syncMessageContents: string[] = [];
    const syncActivityContents: string[] = [];
    const fibeSync = {
      syncMessages: (getContent: () => string) => {
        syncMessageContents.push(getContent());
      },
      syncActivity: (getContent: () => string) => {
        syncActivityContents.push(getContent());
      },
      hydrate: async (key: string) => {
        const rows = key === 'messages' ? options.hydratedMessages : key === 'activity' ? options.hydratedActivity : undefined;
        return rows ? JSON.stringify(rows) : null;
      },
    } as unknown as import('../fibe-sync/fibe-sync.service').FibeSyncService;
    const promptBuilds: Array<{
      text: string;
      imageUrls: string[];
      audioFilename: string | null;
      attachmentFilenames?: string[];
      historyMessages?: Array<{ role: string; body: string }>;
    }> = [];
    const chatContext = {
      buildFullPrompt: async (
        text: string,
        imageUrls: string[],
        audioFilename: string | null,
        attachmentFilenames?: string[],
        historyMessages?: Array<{ role: string; body: string }>,
      ) => {
        promptBuilds.push({
          text,
          imageUrls,
          audioFilename,
          attachmentFilenames,
          historyMessages,
        });
        return text.trim();
      },
      injectToolHint: (text: string) => text,
      injectModeHint: (text: string) => text,
    } as unknown as import('./chat-prompt-context.service').ChatPromptContextService;
    const gemmaRouter = {
      analyze: async () => ({
        action: { type: 'DELEGATE_TO_AGENT', tools: [], confidence: 0 },
        skipped: true,
      }),
    } as unknown as GemmaRouterService;
    const gemmaMcpTools = {
      refresh: async () => undefined,
      getTools: () => [],
    } as unknown as import('../gemma-router/gemma-mcp-tools.service').GemmaMcpToolsService;
    const agentModeStore = new AgentModeStoreService(config as never);
    const stub = localMcp ?? makeLocalMcpStub().service;
    const orch = new OrchestratorService(
      modelStore,
      effortStore,
      config as never,
      sessionRegistry,
      uploadsService,
      fibeSync,
      chatContext,
      gemmaRouter,
      gemmaMcpTools,
      agentModeStore,
      stub,
      conversationManager,
    );
    const waitForBackgroundTasks = trackBackgroundTasks(orch);
    const dispose = async () => {
      await waitForBackgroundTasks();
      const bundles = realManager?.list().map(({ id }) => realManager.get(id)!) ?? [];
      await Promise.all([
        defaultStore, activityStore, modelStore, effortStore, agentModeStore,
        ...bundles.flatMap((bundle) => [bundle.messageStore, bundle.activityStore]),
        ...(realManager ? [realManager] : []),
      ]
        .map((store) => store.onModuleDestroy()));
    };
    fixtures.push({ dispose });
    await orch.onModuleInit();
    const ctx = sessionRegistry.create();
    if (options.cachedSystemPromptFromFile !== undefined) {
      ctx.cachedSystemPromptFromFile = options.cachedSystemPromptFromFile;
    }
    ctx.isAuthenticated = false;
    return {
      orch,
      ctx,
      sessionRegistry,
      promptBuilds,
      strategyCalls,
      syncMessageContents,
      syncActivityContents,
      messageStore,
      conversationManager,
      turnMarkers,
      markerLog,
      waitForBackgroundTasks,
      dispose,
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  async function waitForIdle(ctx: SessionContext): Promise<void> {
    for (let i = 0; i < 40; i += 1) {
      if (!ctx.isProcessing) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(ctx.isProcessing).toBe(false);
  }

  const responseFormat = { type: 'json_schema' as const, schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } };

  describe('committed request replies', () => {
    type Fixture = Awaited<ReturnType<typeof createOrchestrator>>;
    type Policy = 'reject' | 'queue' | 'steer';

    function sendIdentified(
      { orch }: Fixture,
      requestId: string,
      generation: string,
      text: string,
      policy: Policy = 'reject',
      conversationId = 'default',
    ) {
      return orch.sendMessageFromApi(text, conversationId, undefined, undefined, policy, requestId, generation);
    }

    function expectState(
      store: MessageStoreService,
      requestId: string,
      generation: string,
      executionState: 'pending' | 'running' | 'completed' | 'failed' | 'outcome_unknown',
    ) {
      expect(store.getCommittedRequestState(requestId, generation)).toEqual({
        requestId, executionState, replyMessageId: null,
      });
    }

    function expectUnlinked(store: MessageStoreService, requestId: string, generation: string) {
      expect(store.getCommittedRequestState(requestId, generation)?.replyMessageId ?? null).toBeNull();
      expect(store.getById(requestId)?.apiRequest?.replyMessageId).toBeUndefined();
    }

    function expectDurableReply(
      store: MessageStoreService,
      requestId: string,
      generation: string,
      answer: string | StoredMessage,
      ownerId: string | null = requestId,
      state: 'completed' | 'failed' = 'completed',
      directory = dataDir,
    ) {
      const reply = typeof answer === 'string'
        ? store.all().find((row) => row.role === 'assistant' && row.body === answer)
        : answer;
      if (!reply) throw new Error('Expected assistant answer is missing');
      expect(store.getCommittedRequestState(requestId, generation)).toEqual({
        requestId, executionState: state, replyMessageId: reply.id,
      });
      const durable: StoredMessage[] = JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8'));
      expect(durable.find((row) => row.id === requestId)?.apiRequest).toMatchObject({
        state, storeGeneration: generation, replyMessageId: reply.id,
      });
      expect(durable.find((row) => row.id === reply.id)).toEqual(reply);
      expect(reply.role).toBe('assistant');
      if (ownerId === null) expect(toPublicMessage(reply)).not.toHaveProperty('requestId');
      else expect(toPublicMessage(reply).requestId).toBe(ownerId);
      return reply;
    }

    function pauseTurn() {
      const started = deferred<void>();
      const finish = deferred<void>();
      return {
        started: started.promise,
        finish: () => finish.resolve(),
        async respond(chunk: (text: string) => void, answer: string) {
          started.resolve();
          await finish.promise;
          chunk(answer);
        },
      };
    }

    test('ordinary start selects the exact finalizer row and a same-ID retry keeps its link', async () => {
      const fixture = await createOrchestrator();
      const { ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const requestId = randomUUID();
      const generation = store.deliveryGeneration();
      const turn = pauseTurn();
      const execute = spyOn(ctx.strategy, 'executePromptStreaming')
        .mockImplementation(async (_prompt, _model, chunk) => turn.respond(chunk, 'same answer as the decoy'));
      let actualReply: StoredMessage | undefined;
      let decoyReply: StoredMessage | undefined;
      let atStreamEnd: ReturnType<MessageStoreService['getCommittedRequestState']>;
      const updateState = store.updateRequestState.bind(store);
      spyOn(store, 'updateRequestState').mockImplementation((id, state, link) => {
        if (id === requestId && state === 'completed') {
          actualReply = store.all().find((row) => row.role === 'assistant');
          decoyReply = store.add('assistant', 'same answer as the decoy');
        }
        return updateState(id, state, link);
      });
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      ctx.outbound$.subscribe((event) => {
        events.push(event);
        if (event.type === WS_EVENT.STREAM_END) {
          atStreamEnd = store.getCommittedRequestState(requestId, generation);
        }
      });

      try {
        const first = await sendIdentified(fixture, requestId.toUpperCase(), generation, 'ordinary turn');
        expect(first).toMatchObject({ accepted: true, resolution: 'started', messageId: requestId });
        await turn.started;
        expectState(store, requestId, generation, 'running');
        const retry = await sendIdentified(fixture, requestId, generation, 'ordinary turn');
        expect(retry).toEqual({ ...first, executionState: 'running' });
      } finally {
        turn.finish();
      }
      await waitForBackgroundTasks();
      if (!actualReply || !decoyReply) throw new Error('Expected both the finalizer reply and the decoy');
      expect(atStreamEnd).toEqual({ requestId, executionState: 'completed', replyMessageId: actualReply.id });
      expectDurableReply(store, requestId, generation, actualReply);
      expect(store.all().at(-1)?.id).toBe(decoyReply.id);
      expect(decoyReply.id).not.toBe(actualReply.id);
      expect(await sendIdentified(fixture, requestId, generation, 'ordinary turn')).toMatchObject({
        accepted: true, resolution: 'started', messageId: requestId, executionState: 'completed',
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store.all().filter((row) => row.role === 'user')).toHaveLength(1);
      const userEvent = events.find((event) => event.type === WS_EVENT.MESSAGE)?.data;
      expect(userEvent).toBeDefined();
      expect(userEvent).not.toHaveProperty('requestId');
      expect(userEvent?.apiRequest).not.toHaveProperty('replyMessageId');
      expect(events.find((event) => event.type === WS_EVENT.STREAM_END)?.data).not.toHaveProperty('replyMessageId');
    });

    for (const policy of ['queue', 'steer'] as const) {
      test(`a ${policy} request queued before provider handoff gets its own durable reply`, async () => {
        const fixture = await createOrchestrator();
        const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
        const owner = randomUUID();
        const queued = randomUUID();
        const generation = store.deliveryGeneration();
        const first = pauseTurn();
        const second = pauseTurn();
        spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
          if (prompt === 'first') return first.respond(chunk, 'first answer');
          return second.respond(chunk, 'queued answer');
        });
        try {
          await sendIdentified(fixture, owner, generation, 'first');
          await first.started;
          const result = await sendIdentified(fixture, queued, generation, 'queued', policy);
          expect(result).toMatchObject({
            accepted: true, resolution: 'queued', resolvedPolicy: 'queue', messageId: queued,
            ...(policy === 'steer' ? { fallbackReason: 'steer_unsupported' } : {}),
          });
          expectState(store, queued, generation, 'pending');
          const turnId = ctx.queuedTurns[0].id;
          first.finish();
          await second.started;
          expectState(store, queued, generation, 'running');
          expect((await orch.removeQueuedTurnFromApi('default', turnId)).removed).toBe(false);
          expectState(store, queued, generation, 'running');
          expectDurableReply(store, owner, generation, 'first answer');
        } finally {
          first.finish();
          second.finish();
        }
        await waitForBackgroundTasks();
        expectDurableReply(store, queued, generation, 'queued answer');
      });
    }

    for (const kind of ['structured', 'no visible output'] as const) {
      test(`an identified turn links to its ${kind} answer`, async () => {
        const { orch, ctx, messageStore: store, waitForBackgroundTasks } = await createOrchestrator();
        const requestId = randomUUID();
        const generation = store.deliveryGeneration();
        const output = { answer: 'validated answer' };
        ctx.strategy.supportsStructuredOutput = () => true;
        spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, _chunk, callbacks) => {
          if (kind === 'structured') callbacks?.onStructuredOutput?.(output);
        });
        expect((await orch.sendMessageFromApi('answer', 'default', undefined, undefined, 'reject', requestId,
          generation, kind === 'structured' ? responseFormat : undefined)).accepted).toBe(true);
        await waitForBackgroundTasks();
        const answer = kind === 'structured' ? JSON.stringify(output) : 'The agent produced no visible output.';
        const reply = expectDurableReply(store, requestId, generation, answer);
        if (kind === 'structured') expect(reply.structuredOutput).toEqual(output);
      });
    }

    for (const [command, output] of [
      ['printf cli-answer', 'cli-answer'],
      ['false', 'Error: Command failed: false'],
    ]) {
      test(`direct CLI settles with its saved answer for ${command}`, async () => {
        const fixture = await createOrchestrator();
        const { orch, messageStore: store, strategyCalls, waitForBackgroundTasks } = fixture;
        const requestId = randomUUID();
        const generation = store.deliveryGeneration();
        spyOn(orch['config'], 'isGemmaRouterEnabled').mockReturnValue(true);
        orch['gemmaMcpTools'].getTools = () => [{ name: 'local', description: 'test tool' }];
        orch['gemmaRouter'].analyze = async () => ({ skipped: false, action: { type: 'EXECUTE_CLI', command } });
        expect((await sendIdentified(fixture, requestId, generation, 'CLI turn')).accepted).toBe(true);
        await waitForBackgroundTasks();
        const reply = store.all().find((row) => row.role === 'assistant');
        expect(reply?.body).toStartWith(`> ${command}\n\n${output}`);
        expectDurableReply(store, requestId, generation, reply!);
        expect(strategyCalls).toHaveLength(0);
      });
    }

    test('a failed run with no saved answer does not borrow an existing assistant row', async () => {
      const fixture = await createOrchestrator();
      const { ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const requestId = randomUUID();
      const generation = store.deliveryGeneration();
      const oldReply = store.add('assistant', 'unrelated durable answer');
      await store.flush(true);
      spyOn(ctx.strategy, 'executePromptStreaming').mockRejectedValue(new Error('test provider failed'));
      expect((await sendIdentified(fixture, requestId, generation, 'will fail')).accepted).toBe(true);
      await waitForBackgroundTasks();
      expectState(store, requestId, generation, 'failed');
      expect(store.all().filter((row) => row.role === 'assistant')).toEqual([oldReply]);
    });

    test('Stop leaves the request running until it saves a partial and leaves the queue intact', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const requestId = randomUUID();
      const queued = randomUUID();
      const generation = store.deliveryGeneration();
      const partial = deferred<void>();
      const settle = deferred<void>();
      let interrupted = false;
      ctx.strategy.interruptAgent = () => { interrupted = true; };
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        if (prompt === 'stop this') {
          chunk('a saved partial');
          partial.resolve();
          await settle.promise;
          if (interrupted) throw new Error(INTERRUPTED_MESSAGE);
        } else {
          chunk('answer after Stop');
        }
      });
      try {
        await sendIdentified(fixture, requestId, generation, 'stop this');
        await partial.promise;
        expect((await sendIdentified(fixture, queued, generation, 'still queued', 'queue')).resolution).toBe('queued');
        expect(orch.interruptFromApi('default')).toEqual({
          accepted: true, action: 'interrupt', interrupted: true, conversationId: 'default',
        });
        expectState(store, requestId, generation, 'running');
        expectState(store, queued, generation, 'pending');
      } finally {
        settle.resolve();
      }
      await waitForBackgroundTasks();
      expectDurableReply(store, requestId, generation, 'a saved partial', requestId, 'failed');
      expectDurableReply(store, queued, generation, 'answer after Stop');
    });

    for (const path of ['initial', 'promotion'] as const) {
      for (const identified of [true, false]) {
        test(`handled ${path} steer settles without claiming the ${identified ? 'identified' : 'unidentified'} turn's reply`, async () => {
          const fixture = await createOrchestrator();
          const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
          const owner = randomUUID();
          const steer = randomUUID();
          const turn = pauseTurn();
          const generation = identified ? store.deliveryGeneration() : undefined;
          const execute = spyOn(ctx.strategy, 'executePromptStreaming')
            .mockImplementation(async (_prompt, _model, chunk) => turn.respond(chunk, 'absorbing reply'));
          let atDispatch: ReturnType<MessageStoreService['getCommittedRequestState']>;
          let steerGeneration = generation;
          ctx.strategy.steerAgent = () => {
            atDispatch = store.getCommittedRequestState(steer, steerGeneration!);
            return 'handled';
          };
          try {
            if (identified) expect((await sendIdentified(fixture, owner, generation!, 'absorbing turn')).accepted).toBe(true);
            else expect((await orch.sendMessageFromApi('absorbing turn', 'default')).accepted).toBe(true);
            await turn.started;
            if (!identified) expect(existsSync(join(dataDir, 'message-store-generation.json'))).toBe(false);
            steerGeneration = store.deliveryGeneration();
            if (path === 'promotion') {
              const queued = await sendIdentified(fixture, steer, steerGeneration, 'steer this', 'queue');
              expect(queued.resolution).toBe('queued');
              const promotion = await orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[0].id, { policy: 'steer' });
              expect(promotion).toMatchObject({ updated: true, queueCount: 0, messageId: steer });
            } else {
              const result = await sendIdentified(fixture, steer, steerGeneration, 'steer this', 'steer');
              expect(result).toMatchObject({ accepted: true, resolution: 'steered', messageId: steer });
            }
            expect(atDispatch!).toEqual({ requestId: steer, executionState: 'running', replyMessageId: null });
            expectState(store, steer, steerGeneration, 'running');
          } finally {
            turn.finish();
          }
          await waitForBackgroundTasks();
          expectState(store, steer, steerGeneration!, 'completed');
          const history: StoredMessage[] = JSON.parse(readFileSync(join(dataDir, 'messages.json'), 'utf8'));
          const receipt = history.find((row) => row.id === steer)?.apiRequest;
          expect(receipt?.state).toBe('completed');
          expect(receipt?.replyMessageId).toBeUndefined();
          const reply = store.all().find((row) => row.role === 'assistant' && row.body === 'absorbing reply');
          expect(reply).toBeDefined();
          expect(history.find((row) => row.id === reply!.id)).toEqual(reply);
          if (identified) expectDurableReply(store, owner, steerGeneration!, reply!);
          else expect(toPublicMessage(reply!)).not.toHaveProperty('requestId');
          expect(execute).toHaveBeenCalledTimes(1);
        });
      }

      test(`late ${path} steer acknowledgement never links to the old or the next turn`, async () => {
        const fixture = await createOrchestrator();
        const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
        const owner = randomUUID();
        const next = randomUUID();
        const steer = randomUUID();
        const generation = store.deliveryGeneration();
        const first = pauseTurn();
        const second = pauseTurn();
        const dispatched = deferred<void>();
        const ack = deferred<'handled'>();
        spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
          if (prompt === 'old turn') return first.respond(chunk, 'old reply');
          return second.respond(chunk, 'next reply');
        });
        ctx.strategy.steerAgent = () => {
          dispatched.resolve();
          return ack.promise;
        };
        let acknowledgement: Promise<unknown> | undefined;
        try {
          await sendIdentified(fixture, owner, generation, 'old turn');
          await first.started;
          expect((await sendIdentified(fixture, next, generation, 'next turn', 'queue')).resolution).toBe('queued');
          if (path === 'promotion') {
            expect((await sendIdentified(fixture, steer, generation, 'late steer', 'queue')).resolution).toBe('queued');
            acknowledgement = orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[1].id, { policy: 'steer' });
          } else {
            acknowledgement = sendIdentified(fixture, steer, generation, 'late steer', 'steer');
          }
          await dispatched.promise;
          expectState(store, steer, generation, 'running');
          first.finish();
          await second.started;
          expectDurableReply(store, owner, generation, 'old reply');
          expectUnlinked(store, steer, generation);
          ack.resolve('handled');
          if (path === 'promotion') expect(await acknowledgement).toMatchObject({ updated: true, queueCount: 0, messageId: steer });
          else expect(await acknowledgement).toMatchObject({ accepted: true, resolution: 'steered', messageId: steer });
        } finally {
          first.finish();
          ack.resolve('handled');
          second.finish();
          await acknowledgement;
        }
        await waitForBackgroundTasks();
        expectDurableReply(store, next, generation, 'next reply');
        expectUnlinked(store, steer, generation);
      });
    }

    test('cancelling an Agent-buffered steer fallback leaves a sibling eligible to run', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const owner = randomUUID();
      const cancelled = randomUUID();
      const sibling = randomUUID();
      const first = pauseTurn();
      const prompts: string[] = [];
      ctx.strategy.steerAgent = (_text, queueFallback) => {
        expect(queueFallback).toBe(false);
        return 'queued';
      };
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        prompts.push(prompt);
        if (prompt === 'first') return first.respond(chunk, 'first reply');
        chunk('sibling reply');
      });
      try {
        await sendIdentified(fixture, owner, generation, 'first');
        await first.started;
        expect(await sendIdentified(fixture, cancelled, generation, 'cancel me', 'steer')).toMatchObject({ resolution: 'queued', executionState: 'pending' });
        await sendIdentified(fixture, sibling, generation, 'sibling', 'queue');
        expect(await orch.removeQueuedTurnFromApi('default', ctx.queuedTurns[0].id)).toMatchObject({ removed: true, messageId: cancelled });
        expect(store.getCommittedRequestState(cancelled, generation)).toBeUndefined();
        expectState(store, sibling, generation, 'pending');
        expect(await sendIdentified(fixture, cancelled, generation, 'cancel me', 'steer')).toMatchObject({ accepted: false });
      } finally { first.finish(); }
      await waitForBackgroundTasks();
      expect(prompts).toEqual(['first', 'sibling']);
      expectDurableReply(store, sibling, generation, 'sibling reply');
    });

    test('recovered fallback uses its durable edited text and does not attempt another steer', async () => {
      const first = await createOrchestrator(undefined, { realConversationManager: true });
      const generation = first.messageStore.deliveryGeneration();
      const id = randomUUID();
      first.ctx.isProcessing = true;
      first.ctx.strategy.steerAgent = () => 'queued';
      expect(await sendIdentified(first, id, generation, 'original', 'steer')).toMatchObject({ executionState: 'pending' });
      expect(await first.orch.updateQueuedTurnFromApi('default', first.ctx.queuedTurns[0].id, { text: 'edited', policy: 'queue' })).toMatchObject({ updated: true });
      await first.dispose();
      const restarted = await createOrchestrator(undefined, { realConversationManager: true });
      await restarted.waitForBackgroundTasks();
      expect(restarted.strategyCalls.map(call => call.prompt)).toEqual(['edited']);
      expectState(restarted.messageStore, id, generation, 'completed');
    });

    test('a busy send finishing preparation after the active turn exits starts its own drain', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, sessionRegistry, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const first = pauseTurn();
      const blocked = deferred<void>();
      const resume = deferred<void>();
      const flush = store.flushRequestAdmission.bind(store);
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        if (prompt === 'active') return first.respond(chunk, 'active reply');
        chunk('late queue reply');
      });
      const late = randomUUID();
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await first.started;
        spyOn(store, 'flushRequestAdmission').mockImplementationOnce(async (scope) => {
          blocked.resolve();
          await resume.promise;
          await flush(scope);
        });
        const send = sendIdentified(fixture, late, generation, 'late', 'queue');
        await blocked.promise;
        first.finish();
        await waitForBackgroundTasks();
        expect(ctx.isProcessing).toBe(false);
        const other = sessionRegistry.create('default', true);
        other.isAuthenticated = true;
        const events: string[] = [];
        const subscription = other.outbound$.subscribe(event => events.push(event.type));
        try {
          await orch.handleClientMessage(other, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'do not overlap', busyPolicy: 'reject' });
          expect(events).toContain(WS_EVENT.ERROR);
          expect(store.all().some(row => row.body === 'do not overlap')).toBe(false);
        } finally { subscription.unsubscribe(); }
        resume.resolve();
        expect(await send).toMatchObject({ accepted: true, resolution: 'queued' });
      } finally { first.finish(); resume.resolve(); }
      await waitForBackgroundTasks();
      expectDurableReply(store, late, generation, 'late queue reply');
    });

    test('a detached busy session settles its active and queued identified replies before destruction', async () => {
      const fixture = await createOrchestrator();
      const { ctx, sessionRegistry, messageStore: store, waitForBackgroundTasks } = fixture;
      const active = pauseTurn();
      const owner = randomUUID();
      const queued = randomUUID();
      const generation = store.deliveryGeneration();
      const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        if (prompt === 'active') return active.respond(chunk, 'active reply');
        chunk('queued reply');
      });
      try {
        await sendIdentified(fixture, owner, generation, 'active');
        await active.started;
        expect(await sendIdentified(fixture, queued, generation, 'queued', 'queue')).toMatchObject({ resolution: 'queued' });
        sessionRegistry.detach(ctx.sessionId);
        expect(sessionRegistry.get(ctx.sessionId)).toBe(ctx);
        expect(ctx.isClientConnected).toBe(false);
        expectState(store, owner, generation, 'running');
        expectState(store, queued, generation, 'pending');
      } finally { active.finish(); }
      await waitForBackgroundTasks();
      expect(execute).toHaveBeenCalledTimes(2);
      expectDurableReply(store, owner, generation, 'active reply');
      expectDurableReply(store, queued, generation, 'queued reply');
      expect(sessionRegistry.get(ctx.sessionId)).toBeUndefined();
    });

    test('startup hydration preserves omitted local rows before recovering a pending send', async () => {
      const first = await createOrchestrator(undefined, { realConversationManager: true });
      const generation = first.messageStore.deliveryGeneration();
      const settled = randomUUID();
      await sendIdentified(first, settled, generation, 'already settled');
      await first.waitForBackgroundTasks();
      const localReply = expectDurableReply(first.messageStore, settled, generation, 'test response');
      const localActivity = first.conversationManager.activities('default')[0];
      expect(localActivity?.id).toBeString();
      first.ctx.isProcessing = true;
      const pending = randomUUID();
      await sendIdentified(first, pending, generation, 'locally pending', 'queue');
      await first.dispose();
      const remote: StoredMessage = { id: randomUUID(), role: 'user', body: 'remote historical row', created_at: '2020-01-01T00:00:00.000Z' };
      const remoteActivity = { id: randomUUID(), created_at: remote.created_at, story: [] };
      const restarted = await createOrchestrator(undefined, {
        realConversationManager: true, hydratedMessages: [remote], hydratedActivity: [remoteActivity],
      });
      await restarted.waitForBackgroundTasks();
      expect(restarted.strategyCalls.map(call => call.prompt)).toEqual(['locally pending']);
      expect(restarted.messageStore.getById(localReply.id)).toEqual(localReply);
      expect(restarted.messageStore.getById(remote.id)).toEqual(remote);
      expect(restarted.conversationManager.activities('default')).toContainEqual(localActivity);
      expect(restarted.conversationManager.activities('default')).toContainEqual(remoteActivity);
      const recoveredReply = restarted.messageStore.all().find(row => row.role === 'assistant' && row.replyRequestId === pending);
      if (!recoveredReply) throw new Error('Expected an attributed reply from the recovered turn');
      expect(recoveredReply.body).toBe(localReply.body);
      expect(recoveredReply.id).not.toBe(localReply.id);
      expectDurableReply(restarted.messageStore, pending, generation, recoveredReply);
    });

    test('recovery dispatches pending work in an idle explicit conversation while another is running', async () => {
      const fixture = await createOrchestrator(undefined, { realConversationManager: true });
      const { ctx, conversationManager, orch, waitForBackgroundTasks } = fixture;
      const first = pauseTurn();
      const named = conversationManager.createWithId('idle-recovery').id;
      const storeA = fixture.messageStore;
      const storeB = conversationManager.getOrCreate(named).messageStore;
      const generation = storeB.deliveryGeneration();
      const pending = randomUUID();
      const text = 'recover isolated queue';
      const fingerprint = createHash('sha256').update(JSON.stringify([text, named, [], [], 'queue'])).digest('hex');
      storeB.add('user', text, undefined, undefined, undefined, { id: pending, metadata: {
        storeGeneration: generation, fingerprint, text, conversationId: named, busyPolicy: 'queue', state: 'pending',
      } });
      await storeB.flushRequestAdmission(generation);
      const second = deferred<void>();
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        if (prompt === 'active') return first.respond(chunk, 'first reply');
        second.resolve();
        chunk('isolated reply');
      });
      try {
        await sendIdentified(fixture, randomUUID(), storeA.deliveryGeneration(), 'active');
        await first.started;
        await orch.recoverPendingApiRequests();
        await second.promise;
      } finally { first.finish(); }
      await waitForBackgroundTasks();
      expect(storeB.getCommittedRequestState(pending, generation)?.executionState).toBe('completed');
    });

    test('a repeated reorder ID dispatches its identified request only once', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const active = pauseTurn();
      const queued = randomUUID();
      const prompts: string[] = [];
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
        prompts.push(prompt);
        if (prompt === 'active') return active.respond(chunk, 'active reply');
        chunk('queued reply');
      });
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await active.started;
        await sendIdentified(fixture, queued, generation, 'queued', 'queue');
        const turnId = ctx.queuedTurns[0].id;
        expect(await orch.reorderQueuedTurnsFromApi('default', [turnId, turnId])).toMatchObject({ reordered: true, queueCount: 1 });
      } finally { active.finish(); }
      await waitForBackgroundTasks();
      expect(prompts).toEqual(['active', 'queued']);
      expectDurableReply(store, queued, generation, 'queued reply');
    });

    test('does not execute a queued identified turn after its receipt is gone', async () => {
      const fixture = await createOrchestrator();
      const { ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const active = pauseTurn();
      const queued = randomUUID();
      const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_prompt, _model, chunk) => {
        await active.respond(chunk, 'active reply');
      });
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await active.started;
        await sendIdentified(fixture, queued, generation, 'queued', 'queue');
        expect(await store.cancelQueuedRequest(queued)).toBe(true);
      } finally { active.finish(); }
      await waitForBackgroundTasks();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store.getCommittedRequestState(queued, generation)).toBeUndefined();
    });

    test.each(['send', 'promotion'] as const)('an inconclusive steer %s stays unknown without another provider effect', async path => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const active = pauseTurn();
      const steered = randomUUID();
      ctx.strategy.steerAgent = (_prompt, _buffer, reportUnknown) => {
        expect(reportUnknown).toBe(true);
        return 'outcome_unknown';
      };
      const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_prompt, _model, chunk) => {
        await active.respond(chunk, 'active reply');
      });
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await active.started;
        if (path === 'send') {
          expect(await sendIdentified(fixture, steered, generation, 'steer', 'steer')).toMatchObject({ accepted: false, error: 'REQUEST_OUTCOME_UNKNOWN' });
        } else {
          await sendIdentified(fixture, steered, generation, 'steer', 'queue');
          expect(await orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[0].id, { policy: 'steer' })).toMatchObject({ updated: true, queueCount: 0 });
        }
        expectState(store, steered, generation, 'outcome_unknown');
      } finally { active.finish(); }
      await waitForBackgroundTasks();
      expect(execute).toHaveBeenCalledTimes(1);
      expectState(store, steered, generation, 'outcome_unknown');
    });

    test('an identified structured promotion keeps the schema-bearing turn queued', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const active = pauseTurn();
      const queued = randomUUID();
      const schema: ResponseFormat = { type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } };
      ctx.strategy.supportsStructuredOutput = () => true;
      const steer = mock(() => 'handled' as const);
      ctx.strategy.steerAgent = steer;
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk, callbacks, _system, options) => {
        if (prompt === 'active') return active.respond(chunk, 'active reply');
        expect(options?.responseFormat).toEqual(schema);
        callbacks?.onStructuredOutput?.({ answer: 'schema answer' });
      });
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await active.started;
        await orch.sendMessageFromApi('structured', 'default', undefined, undefined, 'queue', queued, generation, schema);
        expect(await orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[0].id, { policy: 'steer' })).toMatchObject({ updated: true, queueCount: 1 });
        expect(steer).not.toHaveBeenCalled();
      } finally { active.finish(); }
      await waitForBackgroundTasks();
      expectDurableReply(store, queued, generation, '{"answer":"schema answer"}');
    });

    test('reset refuses an identified promotion that outlasts its active run', async () => {
      const fixture = await createOrchestrator();
      const { orch, ctx, messageStore: store, waitForBackgroundTasks } = fixture;
      const generation = store.deliveryGeneration();
      const active = pauseTurn();
      const started = deferred<void>();
      const acknowledge = deferred<'handled'>();
      ctx.strategy.steerAgent = () => { started.resolve(); return acknowledge.promise; };
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_prompt, _model, chunk) => active.respond(chunk, 'active reply'));
      let promotion: Promise<unknown> | undefined;
      try {
        await sendIdentified(fixture, randomUUID(), generation, 'active');
        await active.started;
        await sendIdentified(fixture, randomUUID(), generation, 'queued', 'queue');
        promotion = orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[0].id, { policy: 'steer' });
        await started.promise;
        active.finish();
        await waitForBackgroundTasks();
        expect(ctx.isProcessing).toBe(false);
        await orch.handleClientMessage(ctx, { action: WS_ACTION.RESET_CONVERSATION });
        expect(store.matchesGeneration(generation)).toBe(true);
        expect(ctx.queuedTurns).toHaveLength(1);
      } finally { active.finish(); acknowledge.resolve('handled'); await promotion; }
    });

    test('reserves one request UUID across concurrent admissions in different generations', async () => {
      const fixture = await createOrchestrator(undefined, { realConversationManager: true });
      const { conversationManager, waitForBackgroundTasks } = fixture;
      const named = conversationManager.createWithId('uuid-race').id;
      const store = conversationManager.getOrCreate(named).messageStore;
      const id = randomUUID();
      const first = sendIdentified(fixture, id, fixture.messageStore.deliveryGeneration(), 'first');
      const second = sendIdentified(fixture, id, store.deliveryGeneration(), 'second', 'reject', named);
      expect(await second).toMatchObject({ accepted: false, error: 'REQUEST_ID_CONFLICT' });
      expect(await first).toMatchObject({ accepted: true });
      await waitForBackgroundTasks();
      expect(await sendIdentified(fixture, id, store.deliveryGeneration(), 'first', 'reject', named))
        .toMatchObject({ accepted: false, error: 'REQUEST_ID_CONFLICT' });
      expect(store.getById(id)).toBeUndefined();
    });

    test('failed retirement preserves completion that arrived while writes were paused', async () => {
      const fixture = await createOrchestrator(undefined, { realConversationManager: true });
      const { conversationManager, ctx, waitForBackgroundTasks } = fixture;
      const id = conversationManager.createWithId('rollback-thread').id;
      const store = conversationManager.getOrCreate(id).messageStore;
      const generation = store.deliveryGeneration();
      const requestId = randomUUID();
      const active = pauseTurn();
      const paused = deferred<void>();
      const resume = deferred<void>();
      const quiesce = store.quiesce.bind(store);
      const storeSpy = spyOn(store, 'quiesce').mockImplementation(async () => {
        await quiesce();
        paused.resolve();
        await resume.promise;
      });
      const rename = fs.renameSync;
      const fault = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (from === conversationManager.dataDirFor(id)) throw new Error('injected retirement failure');
        rename(from, to);
      });
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_prompt, _model, chunk) => active.respond(chunk, 'finished while retiring'));
      let deletion: Promise<boolean> | undefined;
      try {
        await sendIdentified(fixture, requestId, generation, 'active', 'reject', id);
        await active.started;
        deletion = conversationManager.delete(id);
        await paused.promise;
        active.finish();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(store.getCommittedRequestState(requestId, generation)?.executionState).toBe('running');
        resume.resolve();
        expect(await deletion).toBe(false);
      } finally {
        active.finish();
        resume.resolve();
        await deletion;
        await waitForBackgroundTasks();
        fault.mockRestore();
        storeSpy.mockRestore();
      }
      expectDurableReply(store, requestId, generation, 'finished while retiring', requestId, 'completed', conversationManager.dataDirFor(id));
    });

    for (const invalidation of ['deletion and recreation', 'reset'] as const) {
      test(`stale completion after ${invalidation} cannot attribute a reply to a reused ID`, async () => {
        const fixture = await createOrchestrator(undefined, { realConversationManager: true });
        const { orch, ctx, conversationManager, sessionRegistry, waitForBackgroundTasks } = fixture;
        const controller = new ConversationsController(conversationManager, sessionRegistry, orch, {} as never);
        const conversationId = invalidation === 'reset' ? 'default' : 'recreated';
        const bundle = conversationManager.getOrCreate(conversationId);
        const requestId = randomUUID();
        const generation = bundle.messageStore.deliveryGeneration();
        const old = pauseTurn();
        const replacement = pauseTurn();
        const oldReturned = deferred<void>();
        spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (prompt, _model, chunk) => {
          if (prompt === 'old execution') {
            await old.respond(chunk, 'stale answer');
            oldReturned.resolve();
            return;
          }
          return replacement.respond(chunk, 'replacement answer');
        });
        let replacementStore: MessageStoreService;
        let replacementGeneration: string;
        let replacementReply: StoredMessage;
        const directory = conversationManager.dataDirFor(conversationId);
        try {
          expect((await sendIdentified(fixture, requestId, generation, 'old execution', 'reject', conversationId)).accepted).toBe(true);
          await old.started;
          expectState(bundle.messageStore, requestId, generation, 'running');
          if (invalidation === 'reset') {
            // The chat reset command refuses active sessions. Exercise the store reset boundary directly.
            bundle.messageStore.reset();
            await bundle.messageStore.flush(true);
            sessionRegistry.destroyConversation(conversationId);
          } else {
            await bundle.activityStore.flush();
            expect(await controller.delete(conversationId)).toEqual({ ok: true });
            expect(conversationManager.get(conversationId)).toBeUndefined();
            expect(controller.create({ id: conversationId }).id).toBe(conversationId);
          }
          replacementStore = conversationManager.get(conversationId)!.messageStore;
          replacementGeneration = replacementStore.deliveryGeneration();
          expect(replacementGeneration).not.toBe(generation);
          expect(replacementStore.getCommittedRequestState(requestId, generation)).toBeUndefined();
          const replacementFinished = deferred<void>();
          const updateRequestState = replacementStore.updateRequestState.bind(replacementStore);
          spyOn(replacementStore, 'updateRequestState').mockImplementation(async (...args) => {
            await updateRequestState(...args);
            if (args[0] === requestId && args[1] === 'completed') replacementFinished.resolve();
          });
          expect((await sendIdentified(fixture, requestId, replacementGeneration, 'new execution', 'reject', conversationId)).accepted).toBe(true);
          await replacement.started;
          old.finish();
          await oldReturned.promise;
          // Give the old finalizer its turn before the replacement can settle.
          await new Promise<void>(resolve => setImmediate(resolve));
          expectState(replacementStore, requestId, replacementGeneration, 'running');
          expect(replacementStore.all().some(row => row.body === 'stale answer')).toBe(false);
          replacement.finish();
          await replacementFinished.promise;
          replacementReply = expectDurableReply(replacementStore, requestId, replacementGeneration,
            'replacement answer', requestId, 'completed', directory);
        } finally {
          old.finish();
          replacement.finish();
          await waitForBackgroundTasks();
        }
        expect(replacementStore.getCommittedRequestState(requestId, generation)).toBeUndefined();
        const staleReply = replacementStore.all().find((row) => row.role === 'assistant' && row.body === 'stale answer');
        expect(staleReply).toBeUndefined();
        expectDurableReply(replacementStore, requestId, replacementGeneration, replacementReply, requestId, 'completed', directory);
      });
    }

    test.each([false, true])('restart marks running work unknown and re-admits pending work (restart notice: %s)', async (writeRestartNotice) => {
      const first = await createOrchestrator(undefined, { realConversationManager: true });
      const generation = first.messageStore.deliveryGeneration();
      const settled = randomUUID();
      const interrupted = randomUUID();
      const pending = randomUUID();
      spyOn(first.ctx.strategy, 'executePromptStreaming')
        .mockImplementation(async (_p, _m, chunk) => { chunk('settled before restart'); });
      expect((await sendIdentified(first, settled, generation, 'settled')).accepted).toBe(true);
      await first.waitForBackgroundTasks();
      const settledReply = expectDurableReply(first.messageStore, settled, generation, 'settled before restart');
      first.ctx.isAuthenticated = true;
      first.ctx.isProcessing = true;
      expect((await sendIdentified(first, interrupted, generation, 'interrupted', 'queue')).resolution).toBe('queued');
      expect((await sendIdentified(first, pending, generation, 'recoverable', 'queue')).resolution).toBe('queued');
      await first.messageStore.updateRequestState(interrupted, 'running');
      if (writeRestartNotice) first.conversationManager.markTurnStarted('default', interrupted);
      expectState(first.messageStore, interrupted, generation, 'running');
      expectState(first.messageStore, pending, generation, 'pending');
      await first.dispose();

      const restarted = await createOrchestrator(undefined, { realConversationManager: true });
      await restarted.waitForBackgroundTasks();
      expect(restarted.strategyCalls.map((call) => call.prompt)).toEqual(['recoverable']);
      expectState(restarted.messageStore, interrupted, generation, 'outcome_unknown');
      expect(await sendIdentified(restarted, interrupted, generation, 'interrupted', 'queue')).toMatchObject({
        accepted: false, error: 'REQUEST_OUTCOME_UNKNOWN',
      });
      const notice = restarted.messageStore.all().find((row) => row.body === INTERRUPTED_TURN_NOTICE);
      if (writeRestartNotice) {
        expectState(restarted.messageStore, settled, generation, 'completed');
        expect(restarted.messageStore.getById(settledReply.id)).toEqual(settledReply);
        expect(notice?.role).toBe('assistant');
        expect(toPublicMessage(notice!)).not.toHaveProperty('requestId');
      } else {
        expectDurableReply(restarted.messageStore, settled, generation, settledReply);
        expect(notice).toBeUndefined();
      }
      expectDurableReply(restarted.messageStore, pending, generation, 'test response');
      expect(restarted.strategyCalls).toHaveLength(1);
    });
  });

  test('retains the turn marker and defers stream_end until reply settlement commits', async () => {
    const fixture = await createOrchestrator();
    const { orch, ctx, messageStore, turnMarkers, waitForBackgroundTasks } = fixture;
    const checkpointReached = deferred<void>();
    const resume = deferred<void>();
    const ended = deferred<void>();
    const subscription = ctx.outbound$.subscribe(event => {
      if (event.type === WS_EVENT.STREAM_END) ended.resolve();
    });
    const update = messageStore.updateRequestState.bind(messageStore);
    spyOn(messageStore, 'updateRequestState').mockImplementation(async (...args) => {
      if (args[1] === 'completed') {
        checkpointReached.resolve();
        await resume.promise;
      }
      await update(...args);
    });
    const generation = messageStore.deliveryGeneration();
    const id = randomUUID();
    let streamEnded = false;
    void ended.promise.then(() => { streamEnded = true; });
    try {
      await orch.sendMessageFromApi('settlement boundary', 'default', undefined, undefined, 'reject', id, generation);
      await checkpointReached.promise;
      expect(turnMarkers.has('default')).toBe(true);
      expect(streamEnded).toBe(false);
      expect(messageStore.getCommittedRequestState(id, generation)).toEqual({ requestId: id, executionState: 'running', replyMessageId: null });
    } finally {
      resume.resolve();
      await waitForBackgroundTasks();
      subscription.unsubscribe();
    }
    expect(streamEnded).toBe(true);
    expect(turnMarkers.has('default')).toBe(false);
    expect(messageStore.getCommittedRequestState(id, generation)?.replyMessageId).toBeString();
  });

  test('turn marker is written at turn start and removed on success', async () => {
    const { orch, ctx, turnMarkers, markerLog } = await createOrchestrator();
    ctx.isAuthenticated = true;
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk) => {
      expect(turnMarkers.has(ctx.conversationId)).toBe(true);
      chunk('done');
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'hi' });
    expect(markerLog).toEqual([`start:${ctx.conversationId}`, `clear:${ctx.conversationId}`]);
    expect(turnMarkers.size).toBe(0);
  });

  test('turn marker is removed when the provider fails', async () => {
    const { orch, ctx, turnMarkers, markerLog } = await createOrchestrator();
    ctx.isAuthenticated = true;
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async () => {
      expect(turnMarkers.size).toBe(1);
      throw new Error('provider exploded');
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'hi' });
    expect(markerLog.filter((e) => e.startsWith('start:'))).toHaveLength(1);
    expect(turnMarkers.size).toBe(0);
  });

  test('turn marker is removed when the user interrupts', async () => {
    const { orch, ctx, turnMarkers } = await createOrchestrator();
    ctx.isAuthenticated = true;
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async () => {
      expect(turnMarkers.size).toBe(1);
      throw new Error(INTERRUPTED_MESSAGE);
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'hi' });
    expect(turnMarkers.size).toBe(0);
  });

  test('structured output is validated, streamed without prose or mode transformation, and persisted', async () => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    ctx.isAuthenticated = true;
    ctx.strategy.supportsStructuredOutput = () => true;
    const output = { answer: '[MODE]plan[/MODE] exact JSON value' };
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk, callbacks, _system, options) => {
      expect(options?.responseFormat).toEqual(responseFormat);
      chunk('Progress prose that must not enter the answer');
      callbacks?.onStructuredOutput?.(output);
    });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((event) => events.push(event));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'extract', responseFormat });
    expect(events.filter((e) => e.type === WS_EVENT.STREAM_CHUNK).map((e) => e.data.text)).toEqual([JSON.stringify(output)]);
    expect(events.find((e) => e.type === WS_EVENT.STRUCTURED_OUTPUT)?.data).toMatchObject({ output });
    expect(events.findIndex((e) => e.type === WS_EVENT.STRUCTURED_OUTPUT)).toBeLessThan(events.findIndex((e) => e.type === WS_EVENT.STREAM_END));
    expect(messageStore.all().at(-1)).toMatchObject({ role: 'assistant', body: JSON.stringify(output), structuredOutput: output });
    await messageStore.flush();
    const persisted = JSON.parse(readFileSync(join(dataDir, 'messages.json'), 'utf8'));
    expect(persisted.at(-1).structuredOutput).toEqual(output);
    expect(ctx.activeResponseFormat).toBeUndefined();
  });

  test.each([
    ['[MODE:DIA', 'LOG]\n\n'],
    ['**[MODE:BUILD', 'ING]**\n'],
    ['[MODE]Casting', '...[/MODE]\n'],
  ])('a plain text answer is finalized without the split announcement %s%s', async (...chunks) => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    ctx.isAuthenticated = true;
    const answer = 'Answer with a later [MODE:DIALOG] example.';
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk) => {
      for (const part of chunks) chunk(part);
      chunk(answer);
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'which' });
    expect(messageStore.all().at(-1)).toMatchObject({ role: 'assistant', body: answer });
    expect(ctx.lastStreamText).toBe(answer);
  });

  test('a generative chat answer is stored without its announced mode marker', async () => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    ctx.isAuthenticated = true;
    ctx.strategy.supportsStructuredOutput = () => true;
    const output = { version: 2, text: '[MODE:DIALOG]\n\nNo Playgrounds are running.', a2uiMessages: [] };
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, _chunk, callbacks) => {
      callbacks?.onStructuredOutput?.(output);
    });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((event) => events.push(event));
    const generativeFormat = { type: 'json_schema' as const, schema: { type: 'object' } };
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'which', responseFormat: generativeFormat });
    const clean = { ...output, text: 'No Playgrounds are running.' };
    expect(events.find((e) => e.type === WS_EVENT.STRUCTURED_OUTPUT)?.data).toMatchObject({ output: clean });
    expect(messageStore.all().at(-1)).toMatchObject({ body: JSON.stringify(clean), structuredOutput: clean });
  });

  test('structured stream metadata survives reconnect and completion then resets for an ordinary turn', async () => {
    const { orch, ctx, sessionRegistry, messageStore } = await createOrchestrator();
    ctx.isAuthenticated = true;
    ctx.strategy.supportsStructuredOutput = () => true;
    const started = deferred<void>();
    const finish = deferred<void>();
    const output = { answer: 'A structured answer' };
    const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk, callbacks) => {
      started.resolve();
      await finish.promise;
      chunk('unvalidated prose');
      callbacks?.onStructuredOutput?.(output);
    });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const streamEndSnapshots: ReturnType<SessionRegistryService['liveConversationState']>[] = [];
    const lifecycle = [WS_EVENT.STREAM_START, WS_EVENT.STREAM_CHUNK, WS_EVENT.STREAM_END];
    ctx.outbound$.subscribe((event) => {
      if (lifecycle.includes(event.type as typeof WS_EVENT.STREAM_START)) events.push(event);
      if (event.type === WS_EVENT.STREAM_END) {
        streamEndSnapshots.push(sessionRegistry.liveConversationState(ctx.conversationId));
      }
    });
    const turn = orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'extract', responseFormat });
    await started.promise;
    try {
      expect(sessionRegistry.liveConversationState(ctx.conversationId)).toMatchObject({
        isProcessing: true, structuredOutput: true, streamText: '',
      });
      sessionRegistry.detach(ctx.sessionId);
      expect(sessionRegistry.create(ctx.conversationId)).toBe(ctx);
      expect(sessionRegistry.liveConversationState(ctx.conversationId).structuredOutput).toBe(true);
    } finally {
      finish.resolve();
      await turn;
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual(lifecycle);
    expect(events.every((event) => event.data.structuredOutput === true)).toBe(true);
    expect(events.every((event) => typeof event.data.revision === 'number')).toBe(true);
    expect(streamEndSnapshots[0]).toMatchObject({
      isProcessing: true, structuredOutput: true, streamText: JSON.stringify(output),
    });
    expect(ctx.activeResponseFormat).toBeUndefined();
    expect(sessionRegistry.liveConversationState(ctx.conversationId)).toMatchObject({
      isProcessing: false, structuredOutput: true, streamText: JSON.stringify(output),
    });
    expect(messageStore.all().at(-1)?.structuredOutput).toEqual(output);

    events.length = 0;
    execute.mockImplementation(async (_p, _m, chunk, _callbacks, _system, options) => {
      expect(options?.responseFormat).toBeUndefined();
      expect(sessionRegistry.liveConversationState(ctx.conversationId).structuredOutput).toBe(false);
      chunk('Ordinary streamed answer');
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'plain' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.type)).toEqual(lifecycle);
    expect(events.every((event) => event.data.structuredOutput === false)).toBe(true);
    expect(sessionRegistry.liveConversationState(ctx.conversationId)).toMatchObject({
      isProcessing: false, structuredOutput: false, streamText: 'Ordinary streamed answer',
    });
  });

  for (const value of [undefined, { answer: 123 }, { answer: 'ok', extra: true }]) {
    test(`invalid structured answer never emits success: ${JSON.stringify(value)}`, async () => {
      const { orch, ctx, messageStore } = await createOrchestrator();
      ctx.isAuthenticated = true;
      ctx.strategy.supportsStructuredOutput = () => true;
      const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk, callbacks) => {
        chunk('not JSON');
        callbacks?.onStructuredOutput?.(value);
      });
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      ctx.outbound$.subscribe((event) => events.push(event));
      await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'extract', responseFormat });
      expect(events.find((e) => e.type === WS_EVENT.ERROR)?.data.code).toBe('STRUCTURED_OUTPUT_INVALID');
      expect(events.some((e) => [WS_EVENT.STREAM_END, WS_EVENT.STRUCTURED_OUTPUT, WS_EVENT.STREAM_CHUNK].includes(e.type as never))).toBe(false);
      expect(messageStore.all().filter((m) => m.role === 'assistant')).toHaveLength(0);
      expect(execute).toHaveBeenCalledTimes(1);
    });
  }

  test('REST and WebSocket reject unsupported providers and invalid schemas before storing a turn', async () => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    const execute = spyOn(ctx.strategy, 'executePromptStreaming');
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((event) => events.push(event));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'extract', responseFormat });
    expect(events.at(-1)?.data.code).toBe('STRUCTURED_OUTPUT_UNSUPPORTED');
    const controller = new AgentController(orch);
    for (const [format, code] of [[responseFormat, 'STRUCTURED_OUTPUT_UNSUPPORTED'], [null, 'INVALID_RESPONSE_FORMAT']] as const) {
      try {
        await controller.sendMessage({ text: 'extract', responseFormat: format as never });
        throw new Error('expected rejection');
      } catch (error) {
        expect((error as { getStatus(): number }).getStatus()).toBe(400);
        expect((error as { getResponse(): unknown }).getResponse()).toMatchObject({ code });
      }
    }
    expect(messageStore.all()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  test('structured queue requests retain schema and identity and never steer an active turn', async () => {
    const { orch, ctx, messageStore, waitForBackgroundTasks } = await createOrchestrator();
    ctx.isAuthenticated = true;
    ctx.isProcessing = true;
    ctx.strategy.supportsStructuredOutput = () => true;
    let steered = false;
    ctx.strategy.steerAgent = () => { steered = true; return 'handled'; };
    const id = '00000000-0000-4000-8000-000000000123';
    const generation = messageStore.deliveryGeneration();
    const result = await orch.sendMessageFromApi('extract', 'default', undefined, undefined, 'steer', id, generation, responseFormat);
    expect(result).toMatchObject({ accepted: true, resolution: 'queued', fallbackReason: 'structured_output_requires_new_turn' });
    expect(steered).toBe(false);
    expect(ctx.queuedTurns[0].responseFormat).toEqual(responseFormat);
    expect(messageStore.getById(id)?.apiRequest?.responseFormat).toEqual(responseFormat);
    expect(await orch.sendMessageFromApi('extract', 'default', undefined, undefined, 'steer', id, generation, responseFormat)).toMatchObject({ accepted: true });
    expect(ctx.queuedTurns).toHaveLength(1);
    expect(await orch.sendMessageFromApi('extract', 'default', undefined, undefined, 'steer', id, generation, { ...responseFormat, schema: { type: 'object' } })).toMatchObject({ error: 'REQUEST_ID_CONFLICT' });
    const { type, ...schemaWithoutType } = responseFormat.schema;
    const reorderedSchema = { ...schemaWithoutType, type };
    expect(reorderedSchema).toEqual(responseFormat.schema);
    expect(await orch.sendMessageFromApi('extract', 'default', undefined, undefined, 'steer', id, generation,
      { ...responseFormat, schema: reorderedSchema })).toMatchObject({ error: 'REQUEST_ID_CONFLICT' });
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, _chunk, callbacks, _system, options) => {
      expect(options?.responseFormat).toEqual(responseFormat);
      callbacks?.onStructuredOutput?.({ answer: 'queued' });
    });
    ctx.isProcessing = false;
    await (orch as unknown as { drainQueuedTurns(ctx: SessionContext): Promise<void> }).drainQueuedTurns(ctx);
    await waitForBackgroundTasks();
    expect(messageStore.getById(id)?.apiRequest?.state).toBe('completed');
  });

  test('pending caller request recovery preserves its schema', async () => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    ctx.isAuthenticated = true;
    ctx.isProcessing = true;
    ctx.strategy.supportsStructuredOutput = () => true;
    const id = '00000000-0000-4000-8000-000000000124';
    const generation = messageStore.deliveryGeneration();
    await orch.sendMessageFromApi('extract', 'default', undefined, undefined, 'queue', id, generation, responseFormat);
    ctx.queuedTurns = [];
    (orch as unknown as { acceptedRequestIds: Set<string> }).acceptedRequestIds.clear();
    await orch.recoverPendingApiRequests();
    expect(ctx.queuedTurns).toHaveLength(1);
    expect(ctx.queuedTurns[0].responseFormat).toEqual(responseFormat);
    expect(messageStore.all().filter((m) => m.id === id)).toHaveLength(1);
    ctx.queuedTurns = [];
    ctx.isProcessing = false;
  });

  test('conversation-scoped REST send forwards responseFormat', async () => {
    const { orch, sessionRegistry } = await createOrchestrator();
    const send = spyOn(orch, 'sendMessageFromApi').mockResolvedValue({ accepted: true, messageId: 'structured-id' });
    const controller = new ConversationsController({ get: () => ({}) } as never, sessionRegistry, orch, {} as never);
    await controller.sendMessage('structured-conversation', { text: 'extract', responseFormat });
    expect(send).toHaveBeenCalledWith('extract', 'structured-conversation', undefined, undefined, undefined, undefined, undefined, responseFormat);
  });

  for (const [message, code] of [[INTERRUPTED_MESSAGE, 'STRUCTURED_OUTPUT_INTERRUPTED'], ['structured output retries exhausted', 'STRUCTURED_OUTPUT_FAILED']]) {
    test(`structured runtime failure is terminal without a false success: ${code}`, async () => {
      const { orch, ctx, messageStore } = await createOrchestrator();
      ctx.isAuthenticated = true;
      ctx.strategy.supportsStructuredOutput = () => true;
      spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, _chunk, callbacks) => {
        callbacks?.onStructuredOutput?.({ answer: 'candidate that must be discarded' });
        throw new Error(message);
      });
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      ctx.outbound$.subscribe((event) => events.push(event));
      await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'extract', responseFormat });
      expect(events.find((e) => e.type === WS_EVENT.ERROR)?.data.code).toBe(code);
      expect(events.some((e) => e.type === WS_EVENT.STRUCTURED_OUTPUT || e.type === WS_EVENT.STREAM_END)).toBe(false);
      expect(messageStore.all().filter((m) => m.role === 'assistant')).toHaveLength(0);
    });
  }

  test('ordinary steering queues behind a structured turn and later ordinary turns do not inherit its schema', async () => {
    const { orch, ctx } = await createOrchestrator();
    const getReplyOwner = spyOn(orch['queuedReplies'], 'get');
    const deleteReplyOwner = spyOn(orch['queuedReplies'], 'delete');
    ctx.isAuthenticated = true;
    ctx.isProcessing = true;
    ctx.activeResponseFormat = responseFormat;
    ctx.strategy.supportsStructuredOutput = () => true;
    ctx.strategy.steerAgent = () => { throw new Error('must not steer'); };
    await orch.handleClientMessage(ctx, { action: WS_ACTION.SEND_CHAT_MESSAGE, text: 'ordinary', busyPolicy: 'steer' });
    expect(ctx.queuedTurns[0].responseFormat).toBeUndefined();
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(async (_p, _m, chunk, _callbacks, _system, options) => {
      expect(options?.responseFormat).toBeUndefined();
      chunk('ordinary answer');
    });
    ctx.isProcessing = false;
    await (orch as unknown as { drainQueuedTurns(ctx: SessionContext): Promise<void> }).drainQueuedTurns(ctx);
    expect(getReplyOwner).not.toHaveBeenCalled();
    expect(deleteReplyOwner).not.toHaveBeenCalled();
  });

  test('handleClientConnected sends auth_status, activity_snapshot, and agent_mode_updated', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    orch.handleClientConnected(ctx);
    expect(events.length).toBe(5);
    expect(events[0].type).toBe(WS_EVENT.AUTH_STATUS);
    expect(events[0].data.status).toBe(AUTH_STATUS.UNAUTHENTICATED);
    expect(events[1].type).toBe(WS_EVENT.ACTIVITY_SNAPSHOT);
    expect(events[1].data.activity).toBeDefined();
    expect(events[2].type).toBe(WS_EVENT.AGENT_MODE_UPDATED);
    expect(events[2].data.mode).toBeDefined();
    expect(events[3].type).toBe(WS_EVENT.MODEL_UPDATED);
    expect(events[4].type).toBe(WS_EVENT.EFFORT_UPDATED);
  });

  test('handleClientConnected skips activity_snapshot when the client opted out', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    ctx.sendActivitySnapshot = false;

    orch.handleClientConnected(ctx);

    expect(events.map((ev) => ev.type)).toEqual([
      WS_EVENT.AUTH_STATUS,
      WS_EVENT.AGENT_MODE_UPDATED,
      WS_EVENT.MODEL_UPDATED,
      WS_EVENT.EFFORT_UPDATED,
    ]);

    events.length = 0;
    ctx.sendActivitySnapshot = true;
    orch.handleClientConnected(ctx);
    expect(events.map((ev) => ev.type)).toContain(WS_EVENT.ACTIVITY_SNAPSHOT);
  });

  test('handleClientConnected includes the active turn start time', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.isProcessing = true;
    ctx.streamStartedAt = '2026-06-15T06:26:11.125Z';
    ctx.outbound$.subscribe((ev) => events.push(ev));

    orch.handleClientConnected(ctx);

    expect(events[0].type).toBe(WS_EVENT.AUTH_STATUS);
    expect(events[0].data.isProcessing).toBe(true);
    expect(events[0].data.startedAt).toBe('2026-06-15T06:26:11.125Z');
  });

  test('handleClientMessage get_model sends model_updated', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    orch.handleClientMessage(ctx, { action: WS_ACTION.GET_MODEL });
    expect(events.length).toBe(1);
    expect(events[0].type).toBe(WS_EVENT.MODEL_UPDATED);
    expect(events[0].data.model).toBeDefined();
  });

  test('handleClientMessage set_model sends model_updated with value', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SET_MODEL,
      model: 'gemini-2',
    });
    expect(events.length).toBe(1);
    expect(events[0].type).toBe(WS_EVENT.MODEL_UPDATED);
    expect(events[0].data.model).toBe('gemini-2');
  });

  test('handleClientMessage get_effort sends effort_updated', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    orch.handleClientMessage(ctx, { action: WS_ACTION.GET_EFFORT });
    expect(events.length).toBe(1);
    expect(events[0].type).toBe(WS_EVENT.EFFORT_UPDATED);
    expect(events[0].data.effort).toBe('max');
  });

  test('handleClientMessage set_effort sends effort_updated with value', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SET_EFFORT,
      effort: 'high',
    });
    expect(events.length).toBe(1);
    expect(events[0].type).toBe(WS_EVENT.EFFORT_UPDATED);
    expect(events[0].data.effort).toBe('high');
  });

  test('handleClientMessage send_chat_message without auth sends error NEED_AUTH', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = false;
    orch.isAuthenticated = false;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });
    expect(
      events.some(
        (e) => e.type === WS_EVENT.ERROR && e.data.message === 'NEED_AUTH',
      ),
    ).toBe(true);
  });

  test('handleClientMessage check_auth_status sends auth_status', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const second = sessionRegistry.create('thread-b');
    const secondEvents: Array<{ type: string; data: Record<string, unknown> }> =
      [];
    ctx.isProcessing = true;
    ctx.outbound$.subscribe((ev) => events.push(ev));
    second.outbound$.subscribe((ev) => secondEvents.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.CHECK_AUTH_STATUS,
    });
    expect(events.length).toBe(1);
    expect(events[0].type).toBe(WS_EVENT.AUTH_STATUS);
    expect(events[0].data.isProcessing).toBe(true);
    expect(events[0].data.anyProcessing).toBe(true);
    expect(events[0].data.startedAt).toBeNull();
    expect(secondEvents).toHaveLength(1);
    expect(secondEvents[0].data.isProcessing).toBe(false);
    expect(secondEvents[0].data.anyProcessing).toBe(true);
    expect(secondEvents[0].data.startedAt).toBeNull();
  });

  test('handleClientMessage send_chat_message with audioFilename streams response', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const uploads = new UploadsService({
      getDataDir: () => dataDir,
      getConversationDataDir: () => dataDir,
      getEncryptionKey: () => undefined,
      getEncryptionKey: () => undefined,
    } as never);
    const filename = await uploads.saveAudioFromBuffer(
      Buffer.from('audio'),
      'audio/webm',
    );
    const events: Array<{ type: string }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'Hello',
      audioFilename: filename,
    });
    expect(events.some((e) => e.type === WS_EVENT.STREAM_START)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.ERROR)).toBe(false);
  });

  test('handleClientMessage send_chat_message with audio base64 saves and streams', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const dataUrl =
      'data:audio/webm;base64,' + Buffer.from('voice').toString('base64');
    const events: Array<{ type: string }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'Hi',
      audio: dataUrl,
    });
    expect(events.some((e) => e.type === WS_EVENT.STREAM_START)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.ERROR)).toBe(false);
  });

  test('send_chat_message sends stream_start with model and synthetic thinking_step', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });
    const streamStart = events.find((e) => e.type === WS_EVENT.STREAM_START);
    expect(streamStart).toBeDefined();
    expect(streamStart?.data.model).toBeDefined();
    expect(typeof streamStart?.data.startedAt).toBe('string');
    expect(Number.isNaN(Date.parse(String(streamStart?.data.startedAt)))).toBe(
      false,
    );
    const thinkingStep = events.find((e) => e.type === WS_EVENT.THINKING_STEP);
    expect(thinkingStep).toBeDefined();
    expect(thinkingStep?.data.title).toBe('Generating response');
    expect(thinkingStep?.data.status).toBe('processing');
  });

  test('send_chat_message sends stream_end with model', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });
    const streamEnd = events.find((e) => e.type === WS_EVENT.STREAM_END);
    expect(streamEnd).toBeDefined();
    expect(streamEnd?.data.model).toBeDefined();
    expect(typeof streamEnd?.data.model).toBe('string');
  });

  test('provider authentication failures clear backend auth state and send clear error', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const message =
      'Authentication failed for Claude Code: the API key or token is invalid. Check the configured Claude Code credentials, then reconnect or re-authenticate.';
    (
      ctx.strategy as unknown as Record<string, unknown>
    ).executePromptStreaming = async () => {
      throw new Error(message);
    };

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });

    expect(orch.isAuthenticated).toBe(false);
    expect(
      events.some(
        (e) => e.type === WS_EVENT.ERROR && e.data.message === message,
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.THINKING_STEP &&
          e.data.status === 'complete' &&
          e.data.details === message,
      ),
    ).toBe(true);
  });

  test('provider turn failures persist error activity for sync', async () => {
    const { orch, ctx, syncActivityContents } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const message =
      'OpenCode provider quota/rate limit exhausted for provider=google model=gemini-2.5-flash-lite session=ses_test (RESOURCE_EXHAUSTED).';
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(
      async () => {
        throw new Error(message);
      },
    );

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });

    const activities = lastActivityStore?.all() ?? [];
    const errorEntry = activities
      .flatMap((activity) => activity.story)
      .find((entry) => entry.type === 'error');
    expect(errorEntry?.message).toBe('Provider turn failed');
    expect(errorEntry?.details).toBe(message);
    expect(ctx.lastError).toBe(message);
    expect(orch.lastError).toBe(message);
    expect(events.some((e) => e.type === WS_EVENT.ACTIVITY_UPDATED)).toBe(true);
    expect(syncActivityContents.at(-1)).toContain('RESOURCE_EXHAUSTED');
    expect(orch.messages.all().filter((m) => m.role === 'assistant')).toEqual(
      [],
    );
  });

  test('handleClientMessage interrupt_agent when not processing returns a control failure', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.INTERRUPT_AGENT });
    expect(
      events.some(
        (e) => e.type === WS_EVENT.CONTROL_RESULT && e.data.accepted === false,
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.ERROR)).toBe(true);
  });

  test('handleClientMessage interrupt_agent when processing sends stream_end with accumulated', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    const promise = orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });
    await orch.handleClientMessage(ctx, { action: WS_ACTION.INTERRUPT_AGENT });
    await promise;
    expect(events.some((e) => e.type === WS_EVENT.CONTROL_RESULT)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_START)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(true);
    expect(ctx.isProcessing).toBe(false);
  });

  test('interrupted run without accumulated output does not store no-output assistant', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(
      async () => {
        throw new Error(INTERRUPTED_MESSAGE);
      },
    );
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });

    expect(events.some((e) => e.type === WS_EVENT.STREAM_START)).toBe(true);
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.ERROR &&
          e.data.message === 'Interrupted before producing output.',
      ),
    ).toBe(true);
    expect(orch.messages.all().filter((m) => m.role === 'assistant')).toEqual(
      [],
    );
  });

  test('steer restart suppresses empty interrupt error and immediately drains steer turn', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(
      async (_prompt, _model, onChunk) => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          throw new Error(INTERRUPTED_MESSAGE);
        }
        onChunk('steered response');
      },
    );
    (ctx.strategy as unknown as { steerAgent: () => 'queued' }).steerAgent =
      () => 'queued';
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));

    const first = orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'first',
    });
    while (calls < 1) await new Promise((resolve) => setTimeout(resolve, 1));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.STEER_MESSAGE,
      text: 'change course',
    });
    releaseFirst?.();
    await first;

    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.ERROR &&
          e.data.message === 'Interrupted before producing output.',
      ),
    ).toBe(false);
    expect(calls).toBe(2);
    expect(
      orch.messages
        .all()
        .some((m) => m.role === 'assistant' && m.body === 'steered response'),
    ).toBe(true);
  });

  test('send_chat_message while processing queues the message instead of blocking', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    const promise = orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'first',
    });
    // While processing, send another message: should be queued
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'queued msg',
    });
    await promise;
    const msgEvents = events.filter((e) => e.type === WS_EVENT.MESSAGE);
    expect(
      msgEvents.some(
        (e) => (e.data as Record<string, unknown>).body === 'queued msg',
      ),
    ).toBe(true);
  });

  test('queue_message action queues and emits message', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.QUEUE_MESSAGE,
      text: 'steer this way',
    });
    expect(events.some((e) => e.type === WS_EVENT.MESSAGE)).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.CONTROL_RESULT &&
          e.data.accepted === true &&
          e.data.action === 'queue',
      ),
    ).toBe(true);
  });

  test('queue_message on the wrong conversation returns a clear control failure', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    ctx.conversationId = 'project-a';
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    const requester = sessionRegistry.create('project-b');
    requester.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    requester.outbound$.subscribe((ev) => events.push(ev));

    await orch.handleClientMessage(requester, {
      action: WS_ACTION.QUEUE_MESSAGE,
      text: 'wrong place',
    });

    expect(ctx.queuedTurns).toHaveLength(0);
    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.CONTROL_RESULT &&
          e.data.accepted === false &&
          String(e.data.reason).includes('project-b'),
      ),
    ).toBe(true);
  });

  test('sendMessageFromApi returns AGENT_BUSY when isProcessing', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    const result = await orch.sendMessageFromApi('hello', 'default');
    expect(result.accepted).toBe(false);
    expect(result.error).toBe(ERROR_CODE.AGENT_BUSY);
  });

  test('REST accepts uploaded attachment-only messages, rejects empty and unknown files', async () => {
    const { orch, ctx, messageStore, strategyCalls, waitForBackgroundTasks } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    writeFileSync(join(dataDir, 'uploads', 'notes.txt'), 'notes');
    writeFileSync(join(dataDir, 'uploads', 'photo.png'), 'image');
    const controller = new AgentController(orch);
    const first = await controller.sendMessage({ attachmentFilenames: ['notes.txt'], conversationId: 'default' });
    expect(first).toMatchObject({ accepted: true, resolution: 'started' });
    await waitForBackgroundTasks();
    await expect(controller.sendMessage({ text: ' ', conversationId: 'default' })).rejects.toThrow('text is required');
    await expect(controller.sendMessage({ text: ' ', conversationId: 'default', requestId: 'dceab946-4d81-489f-af64-b5c772267adc' })).rejects.toThrow('text is required');
    await expect(controller.sendMessage({ images: ['missing.png'], conversationId: 'default' })).rejects.toThrow('Uploaded file not found');
    const image = await controller.sendMessage({ images: ['photo.png'], conversationId: 'default' });
    expect(image).toMatchObject({ accepted: true, resolution: 'started' });
    await waitForBackgroundTasks();
    expect(messageStore.all().filter(m => m.role === 'user')).toHaveLength(2);
    expect(strategyCalls).toHaveLength(2);
  });

  test('identified sends retry transient rejections but retain permanent validation failures', async () => {
    const { orch, messageStore, strategyCalls, waitForBackgroundTasks } = await createOrchestrator();
    const generation = messageStore.deliveryGeneration();
    const send = spyOn(orch as unknown as { sendApiMessage: (...args: unknown[]) => Promise<{ accepted: boolean; error?: string }> }, 'sendApiMessage');
    for (const [index, error] of [ERROR_CODE.AGENT_BUSY, ERROR_CODE.NEED_AUTH, 'Conversation not found', 'Multiple active agent runs; provide conversationId.'].entries()) {
      const id = `e514ad73-8519-42e4-b268-${String(index).padStart(12, '0')}`;
      send.mockResolvedValueOnce({ accepted: false, error });
      expect(await orch.sendMessageFromApi('retry later', 'default', undefined, undefined, 'reject', id, generation)).toMatchObject({ accepted: false, error });
      expect(await orch.sendMessageFromApi('retry later', 'default', undefined, undefined, 'reject', id, generation)).toMatchObject({ accepted: true, messageId: id });
      await waitForBackgroundTasks();
    }
    const id = 'f514ad73-8519-42e4-b268-ce7e141cb9e9';
    expect(await orch.sendMessageFromApi('', 'default', undefined, ['missing.txt'], 'reject', id, generation)).toMatchObject({ accepted: false, error: 'Uploaded file not found' });
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    writeFileSync(join(dataDir, 'uploads', 'missing.txt'), 'now present');
    expect(await orch.sendMessageFromApi('', 'default', undefined, ['missing.txt'], 'reject', id, generation)).toMatchObject({ accepted: false, error: 'Uploaded file not found' });
    const emptyId = 'd514ad73-8519-42e4-b268-ce7e141cb9e9';
    expect(await orch.sendMessageFromApi('', 'default', undefined, undefined, 'reject', emptyId, generation)).toMatchObject({ accepted: false, error: 'text is required and must be non-empty' });
    expect(await orch.sendMessageFromApi('changed body', 'default', undefined, undefined, 'reject', emptyId, generation)).toMatchObject({ accepted: false, error: 'REQUEST_ID_CONFLICT' });
    expect(strategyCalls).toHaveLength(4);
  });

  test('image-only REST sends accept data URLs without an existing upload', async () => {
    const { orch, messageStore, promptBuilds, waitForBackgroundTasks } = await createOrchestrator();
    const response = await new AgentController(orch).sendMessage({ conversationId: 'default', images: ['data:image/png;base64,YWJj'] });
    expect(response).toMatchObject({ accepted: true, resolution: 'started' });
    await waitForBackgroundTasks();
    const message = messageStore.all().find(m => m.role === 'user');
    expect(message?.body).toBe('');
    expect(message?.imageUrls).toHaveLength(1);
    if (!message?.imageUrls?.[0]) throw new Error('Missing stored image');
    expect(readFileSync(join(dataDir, 'uploads', message.imageUrls[0]), 'utf8')).toBe('abc');
    expect(promptBuilds.at(-1)?.imageUrls).toEqual(message?.imageUrls);
  });

  test('retains the latest 1000 validation rejections in memory without admitting them', async () => {
    const { orch, messageStore } = await createOrchestrator();
    const generation = messageStore.deliveryGeneration();
    const oldest = randomUUID();
    const newest = randomUUID();
    const reject = (id: string, files = ['missing.txt']) =>
      orch.sendMessageFromApi('', 'default', undefined, files, 'reject', id, generation);
    const original = { accepted: false, error: 'Uploaded file not found' };
    const conflict = { accepted: false, error: 'REQUEST_ID_CONFLICT' };
    expect(await reject(oldest)).toEqual(original);
    for (let index = 0; index < 999; index += 1) await reject(randomUUID());
    expect(await reject(oldest, ['other.txt'])).toEqual(conflict);
    expect(await reject(newest)).toEqual(original);
    expect(await reject(oldest, ['other.txt'])).toEqual(original);
    expect(await reject(newest, ['other.txt'])).toEqual(conflict);
    expect(messageStore.getCommittedRequestState(oldest, generation)).toBeUndefined();
    expect(messageStore.getCommittedRequestState(newest, generation)).toBeUndefined();
  });

  test('queue insertion and cancellation advance live snapshot revisions', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    ctx.isProcessing = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe(event => events.push(event));
    const before = sessionRegistry.liveConversationState('default');
    await orch.sendMessageFromApi('queue me', 'default', undefined, undefined, 'queue');
    const queued = sessionRegistry.liveConversationState('default');
    expect(queued.revision).toBeGreaterThan(before.revision);
    expect(queued.queue).toHaveLength(1);
    expect(queued.queue[0].canSteer).toBeUndefined();
    ctx.strategy.supportsImmediateSteer = () => true;
    expect(sessionRegistry.liveConversationState('default').queue[0].canSteer).toBe(true);
    await orch.removeQueuedTurnFromApi('default', queued.queue[0].id!);
    const removed = sessionRegistry.liveConversationState('default');
    expect(removed.revision).toBeGreaterThan(queued.revision);
    expect(removed.queue).toEqual([]);
    expect(events.filter(e => e.type === 'queue_updated').at(-1)?.data.revision).toBe(removed.revision);
    expect(events.at(-1)?.data.removedMessageId).toBe(queued.queue[0].messageId);
  });

  test('caller identity replays response loss without repeating a message or provider turn', async () => {
    const { orch, messageStore, strategyCalls, waitForBackgroundTasks } = await createOrchestrator();
    const requestId = 'a514ad73-8519-42e4-b268-ce7e141cb9e9';
    const first = await orch.sendMessageFromApi('one occurrence', 'default', undefined, undefined, 'queue', requestId, messageStore.deliveryGeneration());
    const replay = await orch.sendMessageFromApi('one occurrence', 'default', undefined, undefined, 'queue', requestId, messageStore.deliveryGeneration());
    expect(first.accepted).toBe(true);
    expect(first.messageId).toBe(requestId);
    expect(replay.messageId).toBe(first.messageId);
    expect(replay.resolution).toBe(first.resolution);
    await waitForBackgroundTasks();
    expect(messageStore.all().filter((message) => message.role === 'user')).toHaveLength(1);
    expect(strategyCalls).toHaveLength(1);
    const completedReplay = await orch.sendMessageFromApi('one occurrence', 'default', undefined, undefined, 'queue', requestId, messageStore.deliveryGeneration());
    expect(completedReplay.executionState).toBe('completed');
    expect(completedReplay.resolution).toBe(first.resolution);
    const mismatch = await orch.sendMessageFromApi('different occurrence', 'default', undefined, undefined, 'queue', requestId, messageStore.deliveryGeneration());
    expect(mismatch).toMatchObject({ accepted: false, error: 'REQUEST_ID_CONFLICT' });
    // A restored record can retain its old generation under a fresh scope. A
    // changed target is still a content conflict, not an equal uncertain replay.
    writeFileSync(join(dataDir, 'message-store-generation.json'), JSON.stringify({ generation: '7514ad73-8519-42e4-b268-ce7e141cb9e9' }));
    const targetMismatch = await orch.sendMessageFromApi('one occurrence', 'project-b', undefined, undefined, 'queue', requestId, messageStore.deliveryGeneration());
    expect(targetMismatch).toMatchObject({ accepted: false, error: 'REQUEST_ID_CONFLICT' });
  });

  test('response loss followed by history reset refuses the old generation without recreating the turn', async () => {
    const { orch, ctx, messageStore, strategyCalls } = await createOrchestrator();
    ctx.isProcessing = true;
    ctx.isAuthenticated = true;
    const id = '1514ad73-8519-42e4-b268-ce7e141cb9e9';
    const generation = messageStore.deliveryGeneration();
    expect((await orch.sendMessageFromApi('queued occurrence', 'default', undefined, undefined, 'queue', id, generation)).accepted).toBe(true);
    messageStore.reset();
    const replay = await orch.sendMessageFromApi('queued occurrence', 'default', undefined, undefined, 'queue', id, generation);
    expect(replay).toMatchObject({ accepted: false, messageId: id, error: 'STORE_GENERATION_CHANGED' });
    expect(messageStore.all()).toEqual([]);
    expect(strategyCalls).toHaveLength(0);
  });

  test('reset during awaited preparation refuses admission and every provider effect', async () => {
    const { orch, messageStore, strategyCalls } = await createOrchestrator();
    const generation = messageStore.deliveryGeneration();
    const flush = messageStore.flush.bind(messageStore);
    const resetDuringFlush = spyOn(messageStore, 'flush').mockImplementationOnce(async (strict) => {
      messageStore.reset();
      return flush(strict);
    });
    try {
      const result = await orch.sendMessageFromApi('prepared occurrence', 'default', undefined, undefined, 'queue', '2514ad73-8519-42e4-b268-ce7e141cb9e9', generation);
      expect(result).toMatchObject({ accepted: false, error: 'STORE_GENERATION_CHANGED' });
      expect(strategyCalls).toHaveLength(0);
      expect(messageStore.all()).toEqual([]);
    } finally { resetDuringFlush.mockRestore(); }
  });

  test('reset during the strict running checkpoint prevents an accepted pending turn from executing', async () => {
    const { orch, messageStore, strategyCalls, waitForBackgroundTasks } = await createOrchestrator();
    const generation = messageStore.deliveryGeneration();
    const flush = messageStore.flush.bind(messageStore);
    let checkpoints = 0;
    const resetDuringRunning = spyOn(messageStore, 'flush').mockImplementation(async (strict) => {
      if (++checkpoints === 2) messageStore.reset();
      return flush(strict);
    });
    try {
      await orch.sendMessageFromApi('accepted pending', 'default', undefined, undefined, 'queue', '3514ad73-8519-42e4-b268-ce7e141cb9e9', generation);
      await waitForBackgroundTasks();
      expect(checkpoints).toBeGreaterThanOrEqual(2);
      expect(strategyCalls).toHaveLength(0);
      expect(messageStore.all()).toEqual([]);
    } finally { resetDuringRunning.mockRestore(); }
  });

  test('reset during asynchronous prompt preparation after the running checkpoint prevents the provider effect', async () => {
    const { orch, messageStore, strategyCalls, waitForBackgroundTasks } = await createOrchestrator();
    const generation = messageStore.deliveryGeneration();
    const context = (orch as unknown as { chatPromptContext: { buildFullPrompt: (...args: unknown[]) => Promise<string> } }).chatPromptContext;
    const resetDuringPrompt = spyOn(context, 'buildFullPrompt').mockImplementationOnce(async () => {
      expect(messageStore.all().find((message) => message.apiRequest)?.apiRequest?.state).toBe('running');
      messageStore.reset();
      await messageStore.flush(true);
      return 'prepared after reset';
    });
    try {
      await orch.sendMessageFromApi('prompt preparation', 'default', undefined, undefined, 'queue', '6514ad73-8519-42e4-b268-ce7e141cb9e9', generation);
      await waitForBackgroundTasks();
      expect(resetDuringPrompt).toHaveBeenCalledTimes(1);
      expect(strategyCalls).toHaveLength(0);
      expect(messageStore.all().filter((message) => message.role === 'user')).toEqual([]);
    } finally { resetDuringPrompt.mockRestore(); }
  });

  test('explicit delivery scope pins one target, accepts an idle explicit target, and rejects ambiguous active routing', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    expect(orch.resolveDeliveryScope('default')).toMatchObject({ accepted: true, conversationId: 'default' });
    ctx.isProcessing = true;
    expect(orch.resolveDeliveryScope()).toMatchObject({ accepted: true, conversationId: 'default' });
    sessionRegistry.create('project-b').isProcessing = true;
    expect(orch.resolveDeliveryScope()).toMatchObject({ accepted: false });
    expect(orch.resolveDeliveryScope('default')).toMatchObject({ accepted: true, conversationId: 'default' });
  });

  test('ordinary GET status leaves storage untouched; only explicit scope status persists a generation', async () => {
    const { orch } = await createOrchestrator();
    const controller = new AgentController(orch);
    const ordinary = controller.getStatus();
    expect(ordinary).not.toHaveProperty('deliveryScope');
    expect(existsSync(join(dataDir, 'message-store-generation.json'))).toBe(false);
    const explicit = controller.getStatus('true', 'default');
    expect(explicit.deliveryScope).toMatchObject({ accepted: true, conversationId: 'default' });
    expect(existsSync(join(dataDir, 'message-store-generation.json'))).toBe(true);
    expect(controller.getStatus()).toEqual(ordinary);
  });

  // Restart journeys flush real filesystem stores; allow for Docker CI I/O contention.
  test('restart recovers persisted pending queued identities in order without creating duplicate messages', async () => {
    const first = await createOrchestrator();
    first.ctx.isProcessing = true;
    first.ctx.isAuthenticated = true;
    const ids = ['b514ad73-8519-42e4-b268-ce7e141cb9e9', 'c514ad73-8519-42e4-b268-ce7e141cb9e9'];
    for (const [index, id] of ids.entries()) {
      await first.orch.sendMessageFromApi(`queued ${index}`, 'default', undefined, undefined, 'queue', id, first.messageStore.deliveryGeneration());
    }
    await first.orch.reorderQueuedTurnsFromApi('default', first.ctx.queuedTurns.map((turn) => turn.id).reverse());
    expect(first.strategyCalls).toHaveLength(0);
    await first.dispose();
    const responseStarted = deferred<void>();
    const providerResponse = deferred<void>();
    const restarted = await createOrchestrator(undefined, {
      beforeStrategyResponse: () => {
        responseStarted.resolve();
        return providerResponse.promise;
      },
    });
    try {
      await responseStarted.promise;
      expect(restarted.strategyCalls.map((call) => call.prompt)).toEqual(['queued 1']);
      expect(restarted.messageStore.getById(ids[1])?.apiRequest?.state).toBe('running');
      expect(restarted.messageStore.getById(ids[0])?.apiRequest?.state).toBe('pending');
    } finally { providerResponse.resolve(); }
    await restarted.waitForBackgroundTasks();
    expect(restarted.strategyCalls.map((call) => call.prompt)).toEqual(['queued 1', 'queued 0']);
    expect(restarted.messageStore.all().filter((message) => message.role === 'user').map((message) => message.id)).toEqual(ids);
    expect(restarted.messageStore.getById(ids[0])?.apiRequest?.state).toBe('completed');
    expect(restarted.messageStore.getById(ids[1])?.apiRequest?.state).toBe('completed');
  }, 15_000);

  test('restart exposes interrupted running identity as unknown and never repeats its provider effect', async () => {
    const first = await createOrchestrator();
    const id = 'd514ad73-8519-42e4-b268-ce7e141cb9e9';
    first.ctx.isProcessing = true;
    first.ctx.isAuthenticated = true;
    await first.orch.sendMessageFromApi('interrupted', 'default', undefined, undefined, 'queue', id, first.messageStore.deliveryGeneration());
    await first.messageStore.updateRequestState(id, 'running');
    await first.dispose();
    const restarted = await createOrchestrator();
    const replay = await restarted.orch.sendMessageFromApi('interrupted', 'default', undefined, undefined, 'queue', id, restarted.messageStore.deliveryGeneration());
    expect(replay).toMatchObject({ accepted: false, messageId: id, error: 'REQUEST_OUTCOME_UNKNOWN', executionState: 'outcome_unknown' });
    expect(restarted.strategyCalls).toHaveLength(0);
    expect(restarted.messageStore.all().filter((message) => message.role === 'user')).toHaveLength(1);
  });

  test('fixture disposal joins delayed provider settlement and every store before directory cleanup', async () => {
    const started = deferred<void>();
    const response = deferred<void>();
    const fixture = await createOrchestrator(undefined, {
      beforeStrategyResponse: () => {
        started.resolve();
        return response.promise;
      },
    });
    const id = '8514ad73-8519-42e4-b268-ce7e141cb9e9';
    await fixture.orch.sendMessageFromApi('slow fixture response', 'default', undefined, undefined, 'queue', id, fixture.messageStore.deliveryGeneration());
    await started.promise;
    fixture.orch.setAgentMode('casting');
    let disposed = false;
    const disposal = fixture.dispose().then(() => { disposed = true; });
    try {
      await Promise.resolve();
      expect(disposed).toBe(false);
      expect(existsSync(dataDir)).toBe(true);
      expect(fixture.messageStore.getById(id)?.apiRequest?.state).toBe('running');
    } finally { response.resolve(); }
    await disposal;
    const persisted = JSON.parse(readFileSync(join(dataDir, 'messages.json'), 'utf8'));
    expect(persisted.find((message: { id: string }) => message.id === id).apiRequest.state).toBe('completed');
    expect(JSON.parse(readFileSync(join(dataDir, 'mode.json'), 'utf8'))).toEqual({ mode: AGENT_MODES.casting });
  });

  test('caller admission prevents provider effects when the real message directory is unavailable', async () => {
    const { orch, ctx, messageStore, strategyCalls } = await createOrchestrator();
    const moved = `${dataDir}-unavailable`;
    const generation = messageStore.deliveryGeneration();
    const flush = messageStore.flush.bind(messageStore);
    const flushSpy = spyOn(messageStore, 'flush').mockImplementationOnce(async (strict) => {
      renameSync(dataDir, moved);
      return flush(strict);
    });
    try {
      await expect(orch.sendMessageFromApi('must persist first', 'default', undefined, undefined, 'queue',
        'e514ad73-8519-42e4-b268-ce7e141cb9e9', generation)).rejects.toThrow();
      expect(strategyCalls).toHaveLength(0);
      expect(ctx.isProcessing).toBe(false);
      expect(messageStore.all().filter((message) => message.role === 'user')).toHaveLength(0);
    } finally {
      flushSpy.mockRestore();
      renameSync(moved, dataDir);
      await messageStore.flush();
    }
  });

  test('simultaneous equal caller identities admit once, and queue edits remain recoverable after restart', async () => {
    const first = await createOrchestrator();
    first.ctx.isProcessing = true;
    first.ctx.isAuthenticated = true;
    const id = 'f514ad73-8519-42e4-b268-ce7e141cb9e9';
    const results = await Promise.all([1, 2].map(() => first.orch.sendMessageFromApi('original', 'default', undefined, undefined, 'queue', id, first.messageStore.deliveryGeneration())));
    expect(results.map((result) => result.messageId)).toEqual([id, id]);
    expect(first.ctx.queuedTurns).toHaveLength(1);
    await first.orch.updateQueuedTurnFromApi('default', first.ctx.queuedTurns[0].id, { text: 'operator edited' });
    await first.dispose();
    const restarted = await createOrchestrator();
    await restarted.waitForBackgroundTasks();
    expect(restarted.strategyCalls.map((call) => call.prompt)).toEqual(['operator edited']);
    expect(restarted.messageStore.all().filter((message) => message.role === 'user')).toHaveLength(1);
    const replay = await restarted.orch.sendMessageFromApi('original', 'default', undefined, undefined, 'queue', id, restarted.messageStore.deliveryGeneration());
    expect(replay).toMatchObject({ accepted: true, messageId: id });
  }, 15_000);

  for (const conversationId of [undefined, 'default']) {
    test(`sendMessageFromApi rejects the second simultaneous request after auth (${conversationId ?? 'inbox'})`, async () => {
      const { orch, ctx, sessionRegistry, messageStore } = await createOrchestrator();
      const auth = deferred<boolean>();
      const provider = deferred<void>();
      const authCheck = spyOn(ctx.strategy, 'checkAuthStatus').mockImplementation(() => auth.promise);
      const execute = spyOn(ctx.strategy, 'executePromptStreaming').mockImplementation(() => provider.promise);
      try {
        const first = orch.sendMessageFromApi('first', conversationId);
        const second = orch.sendMessageFromApi('second', conversationId);
        expect(authCheck).toHaveBeenCalledTimes(2);
        auth.resolve(true);
        const results = await Promise.all([first, second]);
        expect(results[0]?.accepted).toBe(true);
        expect(results[1]).toMatchObject({ accepted: false, error: ERROR_CODE.AGENT_BUSY });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(messageStore.all().filter((message) => message.role === 'user').map((message) => message.body)).toEqual(['first']);
      } finally {
        auth.resolve(true);
        provider.resolve();
        for (const session of sessionRegistry.all()) await waitForIdle(session);
        authCheck.mockRestore();
        execute.mockRestore();
      }
    });
  }

  for (const busyPolicy of ['queue', 'steer'] as const) {
    test(`sendMessageFromApi honors ${busyPolicy} when the target starts during auth`, async () => {
      const { orch, ctx, messageStore } = await createOrchestrator();
      const auth = deferred<boolean>();
      const authCheck = spyOn(ctx.strategy, 'checkAuthStatus').mockImplementation(() => auth.promise);
      const execute = spyOn(ctx.strategy, 'executePromptStreaming');
      const steered: string[] = [];
      if (busyPolicy === 'steer') {
        ctx.strategy.steerAgent = async (text) => { steered.push(text); return 'handled'; };
      }
      try {
        const request = orch.sendMessageFromApi('follow-up', 'default', undefined, undefined, busyPolicy);
        expect(authCheck).toHaveBeenCalledTimes(1);
        ctx.isProcessing = true; // Another request owns the turn while auth awaits.
        auth.resolve(true);
        const result = await request;
        expect(result).toMatchObject({ accepted: true, resolvedPolicy: busyPolicy, conversationId: 'default' });
        expect(execute).not.toHaveBeenCalled();
        expect(messageStore.all().filter((message) => message.role === 'user')).toHaveLength(1);
        if (busyPolicy === 'queue') {
          expect(ctx.queuedTurns.map((turn) => turn.text)).toEqual(['follow-up']);
        } else {
          expect(steered).toEqual(['follow-up']);
          expect(ctx.queuedTurns).toHaveLength(0);
        }
      } finally {
        ctx.isProcessing = false;
        authCheck.mockRestore();
        execute.mockRestore();
      }
    });
  }

  for (const authFailure of ['false', 'throw'] as const) {
    test(`sendMessageFromApi leaves no busy reservation when authentication returns ${authFailure}`, async () => {
      const { orch, ctx, messageStore } = await createOrchestrator();
      const auth = deferred<boolean>();
      const authCheck = spyOn(ctx.strategy, 'checkAuthStatus').mockImplementation(() => auth.promise);
      const execute = spyOn(ctx.strategy, 'executePromptStreaming');
      try {
        const request = orch.sendMessageFromApi('unauthorized', 'default');
        if (authFailure === 'false') {
          auth.resolve(false);
          expect(await request).toEqual({ accepted: false, error: ERROR_CODE.NEED_AUTH });
        } else {
          auth.reject(new Error('auth unavailable'));
          await expect(request).rejects.toThrow('auth unavailable');
        }
        expect(ctx.isProcessing).toBe(false);
        expect(messageStore.all()).toHaveLength(0);
        expect(execute).not.toHaveBeenCalled();
        authCheck.mockRestore();
        expect((await orch.sendMessageFromApi('retry', 'default')).accepted).toBe(true);
        await waitForIdle(ctx);
      } finally {
        authCheck.mockRestore();
        execute.mockRestore();
      }
    });
  }

  test('sendMessageFromApi releases its reservation after message persistence fails and allows retry', async () => {
    const { orch, ctx, messageStore } = await createOrchestrator();
    const flush = spyOn(messageStore, 'flush').mockRejectedValueOnce(new Error('storage unavailable'));
    const execute = spyOn(ctx.strategy, 'executePromptStreaming');
    try {
      await expect(orch.sendMessageFromApi('first', 'default')).rejects.toThrow('storage unavailable');
      expect(ctx.isProcessing).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      flush.mockRestore();
      expect((await orch.sendMessageFromApi('retry', 'default')).accepted).toBe(true);
      await waitForIdle(ctx);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      flush.mockRestore();
      execute.mockRestore();
    }
  });

  test('sendMessageFromApi runs an accepted queued follow-up after the first persistence failure', async () => {
    const { orch, ctx, messageStore, strategyCalls } = await createOrchestrator();
    const persistence = deferred<void>();
    const enteredPersistence = deferred<void>();
    const flush = spyOn(messageStore, 'flush').mockImplementationOnce(() => {
      enteredPersistence.resolve();
      return persistence.promise;
    });
    try {
      const failed = orch.sendMessageFromApi('failed first turn', 'default');
      await enteredPersistence.promise;
      const followUp = await orch.sendMessageFromApi('accepted follow-up', 'default', undefined, undefined, 'queue');
      expect(followUp).toMatchObject({ accepted: true, resolvedPolicy: 'queue' });
      expect(ctx.queuedTurns).toHaveLength(1);
      persistence.reject(new Error('storage unavailable'));
      await expect(failed).rejects.toThrow('storage unavailable');
      await waitForIdle(ctx);
      expect(ctx.queuedTurns).toHaveLength(0);
      expect(strategyCalls.map((call) => call.prompt)).toEqual(['accepted follow-up']);
    } finally {
      flush.mockRestore();
    }
  });

  test('sendMessageFromApi queue policy accepts same-conversation busy sends', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;

    const result = await orch.sendMessageFromApi(
      'queued',
      'default',
      undefined,
      undefined,
      'queue',
    );

    expect(result.accepted).toBe(true);
    expect(result.resolvedPolicy).toBe('queue');
    expect(ctx.queuedTurns).toHaveLength(1);
    expect(ctx.queuedTurns[0]?.text).toBe('queued');
  });

  test('sendMessageFromApi passes conversation, image, and attachment context into prompt build', async () => {
    const { orch, ctx, sessionRegistry, promptBuilds } =
      await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;

    const result = await orch.sendMessageFromApi(
      ' update the app ',
      'thread-a',
      ['data:image/png;base64,abc'],
      ['notes.txt'],
      'queue',
    );

    expect(result.accepted).toBe(true);
    expect(
      sessionRegistry.all().some((s) => s.conversationId === 'thread-a'),
    ).toBe(true);
    await waitForIdle(
      sessionRegistry.all().find((s) => s.conversationId === 'thread-a') ?? ctx,
    );
    const promptBuild = promptBuilds.at(-1);
    expect(promptBuild?.text).toBe(' update the app ');
    expect(promptBuild?.imageUrls).toHaveLength(1);
    expect(promptBuild?.imageUrls[0]).toMatch(/\.png$/);
    expect(promptBuild?.audioFilename).toBeNull();
    expect(promptBuild?.attachmentFilenames).toEqual(['notes.txt']);
  });

  test('sendMessageFromApi passes configured system prompt to the provider strategy', async () => {
    const { orch, ctx, strategyCalls } = await createOrchestrator(undefined, {
      systemPrompt: 'System prompt from fibe.yml',
      cachedSystemPromptFromFile: 'Built-in fallback prompt',
    });
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;

    const result = await orch.sendMessageFromApi('ship it', 'default');

    expect(result.accepted).toBe(true);
    await waitForIdle(ctx);
    expect(strategyCalls.at(-1)).toMatchObject({
      prompt: 'ship it',
      systemPrompt: 'System prompt from fibe.yml',
      effort: 'max',
    });
  });

  test('does not inject stored history for native-session strategies by default', async () => {
    const { orch, ctx, promptBuilds } = await createOrchestrator(undefined, {
      nativeSessionSupport: true,
    });
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'first',
    });
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'second',
    });

    expect(promptBuilds.at(-1)?.historyMessages).toBeUndefined();
  });

  test('sendMessageFromApi falls back to cached system prompt file when no configured prompt exists', async () => {
    const { orch, ctx, strategyCalls } = await createOrchestrator(undefined, {
      cachedSystemPromptFromFile: 'Built-in fallback prompt',
    });
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;

    const result = await orch.sendMessageFromApi('ship it', 'default');

    expect(result.accepted).toBe(true);
    await waitForIdle(ctx);
    expect(strategyCalls.at(-1)?.systemPrompt).toBe('Built-in fallback prompt');
  });

  test('attachment steering builds complete provider context for capable strategies', async () => {
    const { orch, ctx, promptBuilds } = await createOrchestrator();
    ctx.isProcessing = true;
    ctx.strategy.supportsSteerContent = true;
    let called = false;
    ctx.strategy.steerAgent = async () => { called = true; return 'handled'; };
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    writeFileSync(join(dataDir, 'uploads', 'photo.png'), 'image');
    writeFileSync(join(dataDir, 'uploads', 'notes.txt'), 'document');
    const result = await orch.sendMessageFromApi('', 'default', ['photo.png'], ['notes.txt'], 'steer');
    expect(result).toMatchObject({ accepted: true, resolution: 'steered' });
    expect(called).toBe(true);
    expect(promptBuilds.at(-1)).toMatchObject({ imageUrls: ['photo.png'], attachmentFilenames: ['notes.txt'] });
    expect(ctx.queuedTurns).toHaveLength(0);
  });

  test('unsupported attachment steering queues complete content without calling provider', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isProcessing = true;
    let called = false;
    ctx.strategy.steerAgent = () => { called = true; return 'handled'; };
    mkdirSync(join(dataDir, 'uploads'), { recursive: true });
    writeFileSync(join(dataDir, 'uploads', 'photo.png'), 'image');
    writeFileSync(join(dataDir, 'uploads', 'notes.txt'), 'document');
    const result = await orch.sendMessageFromApi('inspect', 'default', ['photo.png'], ['notes.txt'], 'steer');
    expect(result).toMatchObject({ accepted: true, resolution: 'queued', fallbackReason: 'steer_unsupported_content' });
    expect(called).toBe(false);
    expect(ctx.queuedTurns[0]).toMatchObject({ text: 'inspect', imageUrls: ['photo.png'], attachmentFilenames: ['notes.txt'], policy: 'queue' });
  });

  for (const path of ['send', 'policy update'] as const) {
    test(`provider-queued attachment steering avoids duplicate context on ${path}`, async () => {
      const { orch, ctx, messageStore, promptBuilds } = await createOrchestrator();
      ctx.isProcessing = true;
      ctx.strategy.supportsSteerContent = true;
      const retained: string[] = [];
      ctx.strategy.steerAgent = (prompt, queueFallback) => { if (queueFallback) retained.push(prompt); return 'queued'; };
      mkdirSync(join(dataDir, 'uploads'), { recursive: true });
      writeFileSync(join(dataDir, 'uploads', 'photo.png'), 'image');
      writeFileSync(join(dataDir, 'uploads', 'notes.txt'), 'document');
      await orch.sendMessageFromApi('inspect', 'default', ['photo.png'], ['notes.txt'], path === 'send' ? 'steer' : 'queue');
      if (path === 'policy update') await orch.updateQueuedTurnFromApi('default', ctx.queuedTurns[0].id, { policy: 'steer' });
      expect(retained).toEqual([]);
      expect(promptBuilds).toHaveLength(1);
      expect(promptBuilds[0]).toMatchObject({ imageUrls: ['photo.png'], attachmentFilenames: ['notes.txt'] });
      expect(ctx.queuedTurns[0]).toMatchObject({ text: 'inspect', imageUrls: ['photo.png'], attachmentFilenames: ['notes.txt'], audioFilename: null });
      expect(messageStore.all()[0]).toMatchObject({ imageUrls: ['photo.png'], attachmentFilenames: ['notes.txt'] });
    });
  }

  test('sendMessageFromApi queues the full steer when the provider does not handle it', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    let steered = '';
    (
      ctx.strategy as unknown as { steerAgent?: (message: string) => void }
    ).steerAgent = (message) => {
      steered = message;
    };

    const result = await orch.sendMessageFromApi(
      'steer me',
      'default',
      undefined,
      undefined,
      'steer',
    );

    expect(result.accepted).toBe(true);
    expect(result.resolvedPolicy).toBe('steer');
    expect(result.resolution).toBe('queued');
    expect(result.fallbackReason).toBe('steer_queued');
    expect(steered).toBe('steer me');
    expect(ctx.queuedTurns).toHaveLength(1);
    expect(ctx.queuedTurns[0]?.text).toBe('steer me');
  });

  test('sendMessageFromApi steer policy does not enqueue an empty turn when provider handled steering', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    let steered = '';
    (
      ctx.strategy as unknown as {
        steerAgent?: (message: string) => Promise<'handled'>;
      }
    ).steerAgent = async (message) => {
      steered = message;
      return 'handled';
    };

    const result = await orch.sendMessageFromApi(
      'steer native',
      'default',
      undefined,
      undefined,
      'steer',
    );

    expect(result.accepted).toBe(true);
    expect(result.resolvedPolicy).toBe('steer');
    expect(result.resolution).toBe('steered');
    expect(steered).toBe('steer native');
    expect(ctx.queuedTurns).toHaveLength(0);
  });

  test('sendMessageFromApi steer policy falls back to queue when provider cannot steer', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    (
      ctx.strategy as unknown as { steerAgent?: (message: string) => void }
    ).steerAgent = undefined;

    const result = await orch.sendMessageFromApi(
      'fallback',
      'default',
      undefined,
      undefined,
      'steer',
    );

    expect(result.accepted).toBe(true);
    expect(result.resolvedPolicy).toBe('queue');
    expect(ctx.queuedTurns).toHaveLength(1);
    expect(ctx.queuedTurns[0]?.text).toBe('fallback');
  });

  test('interruptFromApi interrupts active conversation only', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.conversationId = 'project-a';
    ctx.isProcessing = true;
    let interrupted = 0;
    ctx.strategy.interruptAgent = () => {
      interrupted += 1;
    };

    expect(orch.interruptFromApi('project-b')).toMatchObject({
      accepted: false,
      interrupted: false,
      action: 'interrupt',
      conversationId: 'project-b',
    });
    expect(interrupted).toBe(0);

    expect(orch.interruptFromApi('project-a')).toEqual({
      accepted: true,
      action: 'interrupt',
      interrupted: true,
      conversationId: 'project-a',
    });
    expect(interrupted).toBe(1);
  });

  test('interruptFromApi without conversation targets the only active processing session', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.conversationId = 'detached-project';
    ctx.isProcessing = true;
    ctx.isClientConnected = false;
    let interrupted = 0;
    ctx.strategy.interruptAgent = () => {
      interrupted += 1;
    };

    expect(orch.interruptFromApi()).toEqual({
      accepted: true,
      action: 'interrupt',
      interrupted: true,
      conversationId: 'detached-project',
    });
    expect(interrupted).toBe(1);
  });

  test('interruptFromApi without conversation rejects ambiguous active sessions', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    ctx.conversationId = 'project-a';
    ctx.isProcessing = true;
    const second = sessionRegistry.create('project-b');
    second.isProcessing = true;

    expect(orch.interruptFromApi()).toMatchObject({
      accepted: false,
      action: 'interrupt',
      interrupted: false,
      reason: 'Multiple active agent runs; provide conversationId.',
    });
  });

  test('sendMessageFromApi queue policy without conversation targets the only active session', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.conversationId = 'detached-project';
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;

    const result = await orch.sendMessageFromApi(
      'queued to only active',
      undefined,
      undefined,
      undefined,
      'queue',
    );

    expect(result.accepted).toBe(true);
    expect(result.conversationId).toBe('detached-project');
    expect(ctx.queuedTurns).toHaveLength(1);
  });

  test('sendMessageFromApi queue policy rejects ambiguous active sessions without conversation', async () => {
    const { orch, ctx, sessionRegistry } = await createOrchestrator();
    ctx.conversationId = 'project-a';
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    const second = sessionRegistry.create('project-b');
    second.isAuthenticated = true;
    second.isProcessing = true;

    const result = await orch.sendMessageFromApi(
      'ambiguous',
      undefined,
      undefined,
      undefined,
      'queue',
    );

    expect(result.accepted).toBe(false);
    expect(result.reason).toBe(
      'Multiple active agent runs; provide conversationId.',
    );
  });

  test('removeQueuedTurnFromApi removes a queued turn by id or index', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.conversationId = 'project-a';
    ctx.isProcessing = true;
    ctx.queuedTurns.push(
      {
        id: 'turn-a',
        messageId: 'msg-a',
        text: 'first',
        imageUrls: [],
        audioFilename: null,
        policy: 'queue',
        createdAt: '2026-05-07T20:00:01.000Z',
      },
      {
        id: 'turn-b',
        messageId: 'msg-b',
        text: 'second',
        imageUrls: [],
        audioFilename: null,
        policy: 'queue',
        createdAt: '2026-05-07T20:00:02.000Z',
      },
    );

    expect(await orch.removeQueuedTurnFromApi('project-a', 'turn-a')).toEqual({
      removed: true,
      conversationId: 'project-a',
      queueCount: 1,
      messageId: 'msg-a',
    });
    expect(ctx.queuedTurns.map((turn) => turn.text)).toEqual(['second']);

    expect(await orch.removeQueuedTurnFromApi('project-a', '0')).toEqual({
      removed: true,
      conversationId: 'project-a',
      queueCount: 0,
      messageId: 'msg-b',
    });
    expect(ctx.queuedTurns).toHaveLength(0);
  });

  test('sendMessageFromApi returns accepted and messageId when authenticated', async () => {
    const { orch, ctx, sessionRegistry, syncMessageContents } =
      await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const result = await orch.sendMessageFromApi('ping');
    expect(result.accepted).toBe(true);
    expect(result.messageId).toBeDefined();
    expect(typeof result.messageId).toBe('string');
    expect(
      sessionRegistry.all().some((s) => s.conversationId === 'inbox'),
    ).toBe(true);
    expect(syncMessageContents.length).toBeGreaterThan(0);
    expect(JSON.parse(syncMessageContents[0] ?? '[]')).toMatchObject([
      { role: 'user', body: 'ping' },
    ]);
    await waitForIdle(ctx);
  });

  test('sendMessageFromApi calls checkAndSendAuthStatus first', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = false;
    orch.isAuthenticated = false;
    const result = await orch.sendMessageFromApi('hello');
    // After checkAndSendAuthStatus, isAuthenticated becomes true
    expect(result.accepted).toBe(true);
    expect(orch.isAuthenticated).toBe(true);
    await waitForIdle(ctx);
  });

  test('handleClientMessage initiate_auth sends auth_success when already authenticated', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = false;
    orch.isAuthenticated = false;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.INITIATE_AUTH });
    const authSuccess = events.find((e) => e.type === WS_EVENT.AUTH_SUCCESS);
    expect(authSuccess).toBeDefined();
    expect(orch.isAuthenticated).toBe(true);
  });

  test('handleClientMessage cancel_auth sets isAuthenticated to false', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.CANCEL_AUTH });
    expect(orch.isAuthenticated).toBe(false);
    const authStatus = events.find((e) => e.type === WS_EVENT.AUTH_STATUS);
    expect(authStatus).toBeDefined();
    expect(authStatus?.data.status).toBe(AUTH_STATUS.UNAUTHENTICATED);
  });

  test('handleClientMessage reauthenticate clears credentials and re-initiates auth', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.REAUTHENTICATE });
    const authStatus = events.find((e) => e.type === WS_EVENT.AUTH_STATUS);
    expect(authStatus).toBeDefined();
    expect(authStatus?.data.status).toBe(AUTH_STATUS.UNAUTHENTICATED);
  });

  test('handleClientMessage logout sets isAuthenticated and isProcessing to false', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    ctx.isProcessing = true;
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.LOGOUT });
    expect(orch.isAuthenticated).toBe(false);
    expect(ctx.isProcessing).toBe(false);
    const authStatus = events.find((e) => e.type === WS_EVENT.AUTH_STATUS);
    expect(authStatus?.data.anyProcessing).toBe(false);
  });

  test('handleClientMessage submit_auth_code passes code to strategy', async () => {
    const { orch, ctx } = await createOrchestrator();
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SUBMIT_AUTH_CODE,
      code: 'test-code',
    });
  });

  test('handleClientMessage submit_story stores story for last assistant', async () => {
    const { orch, ctx } = await createOrchestrator();
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hi',
    });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    const story = [
      {
        id: 's1',
        type: 'step',
        message: 'Did something',
        timestamp: new Date().toISOString(),
      },
    ];
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SUBMIT_STORY,
      story,
    });
    const hasActivityEvent = events.some(
      (e) =>
        e.type === WS_EVENT.ACTIVITY_UPDATED ||
        e.type === WS_EVENT.ACTIVITY_APPENDED,
    );
    expect(hasActivityEvent).toBe(true);
  });

  test('handleClientMessage submit_story without prior activity is ignored', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe((ev) => events.push(ev));
    const story = [
      {
        id: 's1',
        type: 'step',
        message: 'New story',
        timestamp: new Date().toISOString(),
      },
    ];
    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SUBMIT_STORY,
      story,
    });
    expect(events.some((e) => e.type === WS_EVENT.ACTIVITY_APPENDED)).toBe(
      false,
    );
    expect(events.some((e) => e.type === WS_EVENT.ACTIVITY_UPDATED)).toBe(
      false,
    );
  });

  test('outbound stream exists on session context', async () => {
    const { ctx } = await createOrchestrator();
    expect(ctx.outbound$).toBeDefined();
    expect(typeof ctx.outbound$.subscribe).toBe('function');
  });

  test('messages getter returns message store', async () => {
    const { orch } = await createOrchestrator();
    expect(orch.messages).toBeDefined();
    expect(typeof orch.messages.all).toBe('function');
  });

  test('ensureStrategySettings calls strategy.ensureSettings', async () => {
    const { orch } = await createOrchestrator();
    orch.ensureStrategySettings(); // Should not throw
  });

  test('handleClientMessage unknown action warns but does not throw', async () => {
    const { orch, ctx } = await createOrchestrator();
    await orch.handleClientMessage(ctx, { action: 'nonexistent_action' });
  });

  test('setAgentMode emits AGENT_MODE_UPDATED event', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: { type: string; data: unknown }[] = [];
    ctx.outbound$.subscribe((e: { type: string; data: unknown }) =>
      events.push(e),
    );

    const result = orch.setAgentMode('exploring');
    expect(result).toBe(AGENT_MODES.exploring);

    const modeEvent = events.find(
      (e) => e.type === WS_EVENT.AGENT_MODE_UPDATED,
    );
    expect(modeEvent).toBeDefined();
    expect((modeEvent?.data as { mode: string })?.mode).toBe(
      AGENT_MODES.exploring,
    );
  });

  test('setAgentMode with display string is accepted', async () => {
    const { orch } = await createOrchestrator();
    const result = orch.setAgentMode('Casting...');
    expect(result).toBe(AGENT_MODES.casting);
  });

  test('setAgentMode accepts MODE:BUILD and rejects retired mode triggers', async () => {
    const { orch } = await createOrchestrator();
    expect(orch.setAgentMode('MODE:BUILD')).toBe(AGENT_MODES.build);
    expect(orch.setAgentMode('MODE:BROWNFIELD')).toBeNull();
  });

  test('setAgentMode with unknown mode returns null and does not emit', async () => {
    const { orch, ctx } = await createOrchestrator();
    const events: { type: string; data: unknown }[] = [];
    ctx.outbound$.subscribe((e: { type: string; data: unknown }) =>
      events.push(e),
    );

    const result = orch.setAgentMode('hacking');
    expect(result).toBeNull();
    expect(
      events.find((e) => e.type === WS_EVENT.AGENT_MODE_UPDATED),
    ).toBeUndefined();
  });

  test('handleClientConnected sends agent_mode_updated with current mode', async () => {
    const { orch, ctx } = await createOrchestrator();
    orch.setAgentMode('casting');

    const events: { type: string; data: unknown }[] = [];
    ctx.outbound$.subscribe((e: { type: string; data: unknown }) =>
      events.push(e),
    );
    await orch.handleClientConnected(ctx);

    const modeEvent = events.find(
      (e) => e.type === WS_EVENT.AGENT_MODE_UPDATED,
    );
    expect(modeEvent).toBeDefined();
    expect((modeEvent?.data as { mode: string })?.mode).toBe(
      AGENT_MODES.casting,
    );
  });

  test('non-prompt conflicts propagate without being relabeled stale_prompt', async () => {
    const { orch, ctx } = await createOrchestrator();
    const conflict = new ConflictException({ error: 'model_conflict' });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe(event => events.push(event));
    spyOn(orch['modelStore'], 'set').mockImplementation(() => { throw conflict; });
    await expect(orch.handleClientMessage(ctx, { action: WS_ACTION.SET_MODEL, model: 'fake-model' })).rejects.toBe(conflict);
    expect(events).toEqual([]);
  });

  test('reconnected live snapshots recover prompts and REST and sockets reject stale answers', async () => {
    const localMcp = new LocalMcpService();
    const { orch, ctx, sessionRegistry } = await createOrchestrator(localMcp);
    const controller = new ConversationsController({ get: () => ({}) } as never, sessionRegistry, orch, {} as never);
    const waiting = localMcp.handleToolCall({ requestId: 'fake', tool: 'ask_user', args: { question: 'Proceed?' }, conversationId: 'thread-a' });
    const first = controller.live('thread-a').pendingPrompts[0];
    const reconnected = sessionRegistry.create('thread-a');
    expect(controller.live('thread-a').pendingPrompts[0]).toEqual(first);
    expect(controller.answerPrompt('thread-a', first.promptId, { answer: 'yes' })).toEqual({ accepted: true });
    expect((await waiting).ok).toBe(true);
    expect(() => controller.answerPrompt('thread-a', first.promptId, { answer: 'again' })).toThrow(ConflictException);
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    ctx.outbound$.subscribe(event => events.push(event));
    await orch.handleClientMessage(ctx, { action: WS_ACTION.ANSWER_USER_QUESTION, promptId: first.promptId, answer: 'again' } as never);
    expect(events.at(-1)).toMatchObject({ type: 'error', data: { error: 'stale_prompt', statusCode: 409 } });
    sessionRegistry.destroy(reconnected.sessionId);
  });

  test('answer_user_question resolves a pending LocalMcp question', async () => {
    const { service: localMcp, resolved } = makeLocalMcpStub();
    const { orch, ctx } = await createOrchestrator(localMcp);

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.ANSWER_USER_QUESTION,
      questionId: 'q-abc',
      answer: 'Paris',
    } as never);

    expect(resolved.get('q-abc')).toEqual({ answer: 'Paris' });
  });

  test('confirm_action_response resolves a pending LocalMcp confirm (confirmed=true)', async () => {
    const { service: localMcp, resolved } = makeLocalMcpStub();
    const { orch, ctx } = await createOrchestrator(localMcp);

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.CONFIRM_ACTION_RESPONSE,
      questionId: 'q-xyz',
      confirmed: true,
    } as never);

    expect(resolved.get('q-xyz')).toEqual({ confirmed: true });
  });

  test('confirm_action_response with confirmed=false passes false', async () => {
    const { service: localMcp, resolved } = makeLocalMcpStub();
    const { orch, ctx } = await createOrchestrator(localMcp);

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.CONFIRM_ACTION_RESPONSE,
      questionId: 'q-no',
      confirmed: false,
    } as never);

    expect(resolved.get('q-no')).toEqual({ confirmed: false });
  });

  test('LocalMcp outbound$ events are forwarded to orchestrator outbound', async () => {
    const { service: localMcp } = makeLocalMcpStub();
    const { ctx } = await createOrchestrator(localMcp);

    const events: { type: string; data: unknown }[] = [];
    ctx.outbound$.subscribe((e) => events.push(e));

    (
      localMcp as unknown as {
        outbound$: Subject<{ type: string; data: Record<string, unknown> }>;
      }
    ).outbound$.next({
      type: 'ask_user_prompt',
      data: { questionId: 'q1', question: 'Name?' },
    });

    const fwdEvent = events.find((e) => e.type === 'ask_user_prompt');
    expect(fwdEvent).toBeDefined();
    expect((fwdEvent?.data as Record<string, unknown>)['questionId']).toBe(
      'q1',
    );
  });

  test('send_chat_message with EXECUTE_CLI from GemmaRouter short-circuits to CLI execution', async () => {
    const { service: localMcp } = makeLocalMcpStub();
    const { orch, ctx } = await createOrchestrator(localMcp);
    ctx.isAuthenticated = true;
    orch.isAuthenticated = true;

    const configSpy = spyOn(
      orch['config'],
      'isGemmaRouterEnabled',
    ).mockReturnValue(true);
    orch['gemmaMcpTools'].getTools = () => [
      { name: 'fibe', description: 'desc' },
    ];
    orch['gemmaRouter'].analyze = async () => ({
      skipped: false,
      action: { type: 'EXECUTE_CLI', command: 'echo hello_from_cli' },
    });

    const observer = orch['sessionRegistry'].create('default');
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const snapshots: Array<{ revision: number; streamId: string; streamText: string }> = [];
    observer.outbound$.subscribe(e => {
      events.push(e);
      if ([WS_EVENT.STREAM_START, WS_EVENT.STREAM_CHUNK, WS_EVENT.STREAM_END].includes(e.type as typeof WS_EVENT.STREAM_START)) {
        snapshots.push(orch['sessionRegistry'].liveConversationState('default'));
      }
    });

    await orch.handleClientMessage(ctx, {
      action: WS_ACTION.SEND_CHAT_MESSAGE,
      text: 'hello CLI',
    });

    expect(
      events.some(
        (e) =>
          e.type === WS_EVENT.STREAM_START && e.data.model === 'CLI Router',
      ),
    ).toBe(true);
    const chunkEvents = events.filter((e) => e.type === WS_EVENT.STREAM_CHUNK);
    expect(chunkEvents.length).toBeGreaterThan(0);
    const allChunks = chunkEvents.map((e) => String(e.data.text)).join('');
    expect(allChunks).toContain('hello_from_cli');
    expect(events.some((e) => e.type === WS_EVENT.STREAM_END)).toBe(true);
    const lifecycle = events.filter(e => [WS_EVENT.STREAM_START, WS_EVENT.STREAM_CHUNK, WS_EVENT.STREAM_END].includes(e.type as typeof WS_EVENT.STREAM_START));
    expect(lifecycle.map(e => e.data.revision)).toEqual([1, 2, 3, 4]);
    expect(lifecycle.every((event, index) => event.data.streamId === snapshots[index].streamId && event.data.revision === snapshots[index].revision)).toBe(true);
    expect(snapshots[2].streamText).toContain('hello_from_cli');

    configSpy.mockRestore();
  });
});
