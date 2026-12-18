import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { finishAgentStream, type FinishAgentStreamDeps } from './finish-agent-stream';
import { toPublicMessage, type StoredMessage } from '../message-store/message-store.service';
import { WS_EVENT } from '@shared/ws-constants';

describe('finishAgentStream', () => {
  let sent: Array<{ type: string; data?: Record<string, unknown> }>;
  let addedMessages: Array<{ role: string; text: string }>;
  let syncedMessages: string[];
  let syncedActivity: string[];
  let usageSet: Array<{ id: string; usage: unknown }>;
  let currentActivityId: string | null;
  let activityById: Record<string, Record<string, unknown>>;
  let lastStreamUsageCleared: boolean;
  let reasoningCleared: boolean;

  let deps: FinishAgentStreamDeps;

  beforeEach(() => {
    sent = [];
    addedMessages = [];
    syncedMessages = [];
    syncedActivity = [];
    usageSet = [];
    currentActivityId = 'act-1';
    activityById = {
      'act-1': { id: 'act-1', story: [] },
    };
    lastStreamUsageCleared = false;
    reasoningCleared = false;

    deps = {
      messageStore: {
        add: (role: string, text: string) => addedMessages.push({ role, text }),
        all: () => [],
      } as never,
      modelStore: {
        get: () => '',
      } as never,
      activityStore: {
        setUsage: (id: string, usage: unknown) => usageSet.push({ id, usage }),
        getById: (id: string) => activityById[id] ?? null,
        all: () => Object.values(activityById),
      } as never,
      fibeSync: {
        syncMessages: (getContent: () => string) => { syncedMessages.push(getContent()); },
        syncActivity: (getContent: () => string) => { syncedActivity.push(getContent()); },
      } as never,
      send: (type, data) => sent.push({ type, data }),
      getCurrentActivityId: () => currentActivityId,
      clearLastStreamUsage: () => { lastStreamUsageCleared = true; },
      clearReasoningText: () => { reasoningCleared = true; },
    };
  });

  test('adds assistant message and sends stream_end', () => {
    const step = { id: 's1', title: 'Generating', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'response text', 's1', step);
    expect(addedMessages).toHaveLength(1);
    expect(addedMessages[0].role).toBe('assistant');
    expect(addedMessages[0].text).toBe('response text');
    const streamEnd = sent.find((e) => e.type === WS_EVENT.STREAM_END);
    expect(streamEnd).toBeDefined();
  });

  test('returns the saved attributed row and keeps the existing stream_end payload', () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const saved: StoredMessage = {
      id: 'reply-id', role: 'assistant', body: 'response text', created_at: 'now', model: 'test-model', replyRequestId: requestId,
    };
    const add = mock(() => saved);
    const linkedDeps: FinishAgentStreamDeps = {
      ...deps,
      messageStore: { add, all: () => [saved, { id: 'later-user-id', role: 'user' }] } as never,
      modelStore: { get: () => 'test-model' } as never,
      replyRequestId: requestId,
    };
    const step = { id: 's1', title: 'Generating', status: 'processing' as const, timestamp: new Date() };
    const usage = { inputTokens: 10, outputTokens: 5 };
    const reply = finishAgentStream(linkedDeps, saved.body, 's1', step, usage);

    expect(add).toHaveBeenCalledWith('assistant', saved.body, undefined, saved.model, undefined, undefined, undefined, undefined, requestId);
    expect(reply).toBe(saved);
    expect(JSON.stringify(toPublicMessage(reply))).toBe(
      '{"id":"reply-id","role":"assistant","body":"response text","created_at":"now","model":"test-model","requestId":"11111111-1111-4111-8111-111111111111"}',
    );
    const streamEnd = sent.find((event) => event.type === WS_EVENT.STREAM_END);
    expect(JSON.stringify(streamEnd?.data)).toBe('{"usage":{"inputTokens":10,"outputTokens":5},"model":"test-model"}');
  });

  test('uses fallback when accumulated is empty', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, '', 's1', step);
    expect(addedMessages[0].text).toBe('The agent produced no visible output.');
  });

  test('saved and live replies reference the same files, including file-only replies', () => {
    const files = [
      { storedFilename: 'a.glb', originalFilename: 'horse.glb', kind: 'document' as const, mediaType: 'model/gltf-binary' },
      { storedFilename: 'b.png', originalFilename: 'side.png', kind: 'image' as const },
    ];
    const add = mock(() => ({id:'saved'}));
    deps.messageStore.add = add as never;
    const step = {id:'s', title:'Files', status:'processing' as const, timestamp:new Date()};
    finishAgentStream({...deps,attachments:files}, '', 's', step);
    expect(add).toHaveBeenCalledWith('assistant', 'Attached horse.glb, side.png', ['b.png'], expect.any(String), ['a.glb'], undefined, files, undefined, undefined);
    expect(sent.find(event => event.type === WS_EVENT.STREAM_END)?.data).toMatchObject({
      messageId:'saved', attachments:files, body:'Attached horse.glb, side.png',
    });
  });

  test('sends complete thinking step', () => {
    const step = { id: 's1', title: 'Working', status: 'processing' as const, timestamp: new Date(), details: 'info' };
    finishAgentStream(deps, 'ok', 's1', step);
    const thinkingStep = sent.find((e) => e.type === WS_EVENT.THINKING_STEP);
    expect(thinkingStep).toBeDefined();
    expect(thinkingStep?.data?.status).toBe('complete');
    expect(thinkingStep?.data?.details).toBe('info');
  });

  test('includes usage in stream_end when provided', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    const usage = { inputTokens: 100, outputTokens: 50 };
    finishAgentStream(deps, 'text', 's1', step, usage);
    const streamEnd = sent.find((e) => e.type === WS_EVENT.STREAM_END);
    expect(streamEnd?.data?.usage).toEqual(usage);
  });

  test('sets usage on activity store and sends update when activityId + usage present', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    const usage = { inputTokens: 10, outputTokens: 5 };
    finishAgentStream(deps, 'text', 's1', step, usage);
    expect(usageSet).toHaveLength(1);
    expect(usageSet[0].id).toBe('act-1');
    const activityUpdated = sent.find((e) => e.type === WS_EVENT.ACTIVITY_UPDATED);
    expect(activityUpdated).toBeDefined();
  });

  test('does not set usage when activityId is null', () => {
    currentActivityId = null;
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'text', 's1', step, { inputTokens: 1, outputTokens: 1 });
    expect(usageSet).toHaveLength(0);
  });

  test('does not send activity_updated when getById returns null', () => {
    activityById = {};
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'text', 's1', step, { inputTokens: 1, outputTokens: 1 });
    expect(sent.find((e) => e.type === WS_EVENT.ACTIVITY_UPDATED)).toBeUndefined();
  });

  test('clears lastStreamUsage', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'ok', 's1', step);
    expect(lastStreamUsageCleared).toBe(true);
  });

  test('clears transient reasoning state', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'ok', 's1', step);
    expect(reasoningCleared).toBe(true);
  });

  test('syncs messages after adding', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'ok', 's1', step);
    expect(syncedMessages).toHaveLength(1);
  });

  test('syncs activity after finishing', () => {
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(deps, 'ok', 's1', step);
    expect(syncedActivity).toHaveLength(1);
  });

  test('passes conversationId to syncMessages and syncActivity for namespace isolation', () => {
    const convSyncedMessages: string[] = [];
    const convSyncedActivity: string[] = [];
    const convDeps: FinishAgentStreamDeps = {
      ...deps,
      fibeSync: {
        syncMessages: (_getContent: () => string, conversationId?: string) => {
          convSyncedMessages.push(conversationId ?? '');
        },
        syncActivity: (_getContent: () => string, conversationId?: string) => {
          convSyncedActivity.push(conversationId ?? '');
        },
      } as never,
      conversationId: 'conv-xyz',
    };
    const step = { id: 's1', title: 'Gen', status: 'processing' as const, timestamp: new Date() };
    finishAgentStream(convDeps, 'hello', 's1', step);
    expect(convSyncedMessages).toEqual(['conv-xyz']);
    expect(convSyncedActivity).toEqual(['conv-xyz']);
  });
});
