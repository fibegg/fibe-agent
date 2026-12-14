import { ConflictException } from '@nestjs/common';
import { describe, test, expect, afterEach } from 'bun:test';
import { LocalMcpService } from './local-mcp.service';
import { WS_EVENT } from '@shared/ws-constants';
import { LOCAL_TOOL } from './local-mcp-types';

function makeService(askTimeoutMs = 500): {
  svc: LocalMcpService;
  events: Array<{ type: string; data: Record<string, unknown> }>;
} {
  process.env['ASK_USER_TIMEOUT_MS'] = String(askTimeoutMs);
  const svc = new LocalMcpService();
  (svc as unknown as { spawnServer(): void }).spawnServer = () => undefined;
  svc.onModuleInit();
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  svc.outbound$.subscribe((ev) => events.push(ev));
  return { svc, events };
}

describe('LocalMcpService', () => {
  afterEach(() => {
    delete process.env['ASK_USER_TIMEOUT_MS'];
  });

  test('show_image (url) emits SHOW_IMAGE and resolves { ok: true }', async () => {
    const { svc, events } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r1',
      tool: LOCAL_TOOL.SHOW_IMAGE,
      args: { url: 'https://example.com/img.png', caption: 'Hello' },
    });
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ok: true });
    const ev = events.find((e) => e.type === WS_EVENT.SHOW_IMAGE);
    expect(ev?.data['url']).toBe('https://example.com/img.png');
    expect(ev?.data['caption']).toBe('Hello');
  });

  test('show_image without url/base64 returns error', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r2',
      tool: LOCAL_TOOL.SHOW_IMAGE,
      args: {},
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/url or base64/);
  });

  test('show_image with base64 emits correct mimeType default', async () => {
    const { svc, events } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r3',
      tool: LOCAL_TOOL.SHOW_IMAGE,
      args: { base64: 'abc123' },
    });
    expect(res.ok).toBe(true);
    const ev = events.find((e) => e.type === WS_EVENT.SHOW_IMAGE);
    expect(ev?.data['mimeType']).toBe('image/png');
    expect(ev?.data['base64']).toBe('abc123');
  });

  test('notify emits NOTIFY event', async () => {
    const { svc, events } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r4',
      tool: LOCAL_TOOL.NOTIFY,
      args: { message: 'Deploy done', level: 'success' },
    });
    expect(res.ok).toBe(true);
    const ev = events.find((e) => e.type === WS_EVENT.NOTIFY);
    expect(ev?.data['message']).toBe('Deploy done');
    expect(ev?.data['level']).toBe('success');
  });

  test('notify defaults level to info', async () => {
    const { svc, events } = makeService();
    await svc.handleToolCall({
      requestId: 'r5',
      tool: LOCAL_TOOL.NOTIFY,
      args: { message: 'Hello' },
    });
    const ev = events.find((e) => e.type === WS_EVENT.NOTIFY);
    expect(ev?.data['level']).toBe('info');
  });

  test('set_title emits SET_TITLE event', async () => {
    const { svc, events } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r6',
      tool: LOCAL_TOOL.SET_TITLE,
      args: { title: 'My run' },
    });
    expect(res.ok).toBe(true);
    const ev = events.find((e) => e.type === WS_EVENT.SET_TITLE);
    expect(ev?.data['title']).toBe('My run');
  });

  test('get_mode returns mode from injected getter', async () => {
    const { svc } = makeService();
    svc.registerModeAccessors(
      () => 'Casting...',
      () => null,
    );
    const res = await svc.handleToolCall({
      requestId: 'r7',
      tool: LOCAL_TOOL.GET_MODE,
      args: {},
    });
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['mode']).toBe('Casting...');
  });

  test('get_mode falls back to default when no getter registered', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r8',
      tool: LOCAL_TOOL.GET_MODE,
      args: {},
    });
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['mode']).toBe(
      'Exploring...',
    );
  });

  test('set_mode calls the setter and returns resolved mode', async () => {
    const { svc } = makeService();
    svc.registerModeAccessors(
      () => 'Exploring...',
      () => 'Casting...',
    );
    const res = await svc.handleToolCall({
      requestId: 'r9',
      tool: LOCAL_TOOL.SET_MODE,
      args: { mode: 'casting' },
    });
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['mode']).toBe('Casting...');
  });

  test('set_mode accepts MODE:BUILD trigger values', async () => {
    const { svc } = makeService();
    svc.registerModeAccessors(
      () => 'Exploring...',
      () => 'Building...',
    );
    const res = await svc.handleToolCall({
      requestId: 'r9b',
      tool: LOCAL_TOOL.SET_MODE,
      args: { mode: 'MODE:BUILD' },
    });
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['mode']).toBe('Building...');
  });

  test('set_mode with invalid value returns error', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r10',
      tool: LOCAL_TOOL.SET_MODE,
      args: { mode: 'hacking' },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Invalid mode/);
  });

  test('set_mode returns error when setter returns null', async () => {
    const { svc } = makeService();
    svc.registerModeAccessors(
      () => 'Exploring...',
      () => null,
    );
    const res = await svc.handleToolCall({
      requestId: 'r11',
      tool: LOCAL_TOOL.SET_MODE,
      args: { mode: 'casting' },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Failed to resolve mode/);
  });

  test('unknown tool returns error', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'r12',
      tool: 'no_such_tool' as never,
      args: {},
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Unknown local tool/);
  });

  test('optional suggested replies survive reconnect and still accept arbitrary text', async () => {
    const { svc, events } = makeService();
    const waiting = svc.handleToolCall({
      requestId: 'choices', tool: LOCAL_TOOL.ASK_USER, conversationId: 'thread-a',
      args: { question: 'Which database?', suggestions: [' SQLite ', '', 'SQLite', 7, 'Postgres', 'a'.repeat(81), 'extra'] },
    });
    const [prompt] = svc.pendingPrompts('thread-a');
    expect(prompt).toMatchObject({ kind: 'question', question: 'Which database?', suggestions: ['SQLite', 'Postgres'] });
    expect(events[0].data).toEqual(prompt);
    svc.resolveQuestion(prompt.promptId, { answer: 'Use an in-memory store' }, 'thread-a');
    expect((await waiting).result).toEqual({ answer: 'Use an in-memory store' });
  });

  test('validates form answers per conversation and accepts legacy replies one at a time', async () => {
    const { svc, events } = makeService();
    const pending = svc.handleToolCall({requestId:'form', conversationId:'a', tool:LOCAL_TOOL.ASK_USER, args:{
      question:'Review',
      questions:[{prompt:'Database?', options:[{label:'SQLite'}]}, {prompt:'Checks?',multiSelect:true,allowCustomText:false,options:[{label:'Test'}]}]
    }});
    const first = svc.pendingPrompts('a')[0];
    expect(first).toMatchObject({kind:'question',question:'1. Database? (SQLite)\n2. Checks? (Test)'});
    expect(svc.pendingPrompts('b')).toHaveLength(0);
    expect(() => svc.resolveQuestion(first.promptId,{answers:[['X'],['Test']]},'b')).toThrow(ConflictException);
    expect(() => svc.resolveQuestion(first.promptId,{answers:[['X'],['Unknown']]},'a')).toThrow();
    expect(() => svc.resolveQuestion(first.promptId,{answers:[['X','Y'],['Test']]},'a')).toThrow();
    svc.resolveQuestion(first.promptId,{answer:'SQLite'},'a');
    await Promise.resolve();
    const next = svc.pendingPrompts('a')[0];
    expect(next).toMatchObject({question:'Checks? (Test)'});
    expect(() => svc.resolveQuestion(first.promptId,{answer:'stale'},'a')).toThrow(ConflictException);
    svc.resolveQuestion(next.promptId,{answer:'Test'},'a');
    expect(await pending).toMatchObject({ok:true,result:{answer:'SQLite\nTest',answers:[['SQLite'],['Test']]}});
    expect(events.filter(e=>e.type === WS_EVENT.PROMPT_CLOSED)).toHaveLength(2);
  });

  test('unattended, cancelled and timed-out forms never grant an answer', async () => {
    const {svc,events} = makeService(30);
    const questions = [{id:'x',prompt:'Pick',options:[],multiSelect:false,allowCustomText:true}];
    svc.hasListener = () => false;
    expect(await svc.askForm(questions,'chat')).toEqual({skipped:true,answer:''});
    expect(events).toHaveLength(0);
    svc.hasListener = () => true;
    const controller = new AbortController();
    const pending = svc.askForm(questions,'chat',controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({skipped:true});
    expect(await svc.askForm(questions,'chat')).toMatchObject({skipped:true});
    expect(svc.pendingPrompts('chat')).toHaveLength(0);
  });

  test('ask_user emits prompt and resolves when resolveQuestion is called', async () => {
    const { svc, events } = makeService(5000);
    const promise = svc.handleToolCall({
      requestId: 'rq1',
      tool: LOCAL_TOOL.ASK_USER,
      args: { question: 'What is your name?', placeholder: 'e.g. Alice' },
    });
    await new Promise((r) => setTimeout(r, 10));
    const ev = events.find((e) => e.type === WS_EVENT.ASK_USER_PROMPT);
    expect(ev?.data['question']).toBe('What is your name?');
    expect(ev?.data).not.toHaveProperty('suggestions');
    expect(ev?.data['placeholder']).toBe('e.g. Alice');
    if (!ev) throw new Error('Missing event');
    const questionId = ev.data['questionId'] as string;
    expect(ev.data).toMatchObject({ kind: 'question', promptId: questionId });
    svc.resolveQuestion(questionId, { answer: 'Bob' });
    const res = await promise;
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['answer']).toBe('Bob');
  });

  test('conversation-less prompts survive reconnect snapshots and accept answers from any conversation', async () => {
    const { svc } = makeService(5000);
    for (const tool of [LOCAL_TOOL.ASK_USER, LOCAL_TOOL.CONFIRM_ACTION]) {
      const waiting = svc.handleToolCall({ requestId: 'unscoped', tool, args: { question: 'Name?', message: 'Proceed?' } });
      const prompt = svc.pendingPrompts('thread-a')[0];
      expect(prompt.conversationId).toBeUndefined();
      expect(svc.pendingPrompts('thread-b')[0]).toEqual(prompt);
      const payload = tool === LOCAL_TOOL.ASK_USER ? { answer: 'Alice' } : { confirmed: true };
      svc.resolveQuestion(prompt.promptId, payload, 'thread-b');
      expect(await waiting).toMatchObject({ ok: true, result: payload });
      expect(svc.pendingPrompts('thread-a')).toEqual([]);
    }
  });

  test('pending prompts survive snapshot reads and reject wrong scope, kind, and duplicate answers', async () => {
    const { svc, events } = makeService(5000);
    const waiting = svc.handleToolCall({ requestId: 'fake-request', tool: LOCAL_TOOL.ASK_USER, args: { question: 'Name?' }, conversationId: 'thread-a' });
    const prompt = svc.pendingPrompts('thread-a')[0];
    expect(prompt).toMatchObject({ kind: 'question', question: 'Name?' });
    expect(prompt.promptId).toBe(prompt.questionId);
    expect(svc.pendingPrompts('thread-a')[0]).toEqual(prompt);
    expect(svc.pendingPrompts('thread-b')).toEqual([]);
    expect(() => svc.resolveQuestion(prompt.promptId, { answer: 'yes' }, 'thread-b')).toThrow(ConflictException);
    expect(() => svc.resolveQuestion(prompt.promptId, { confirmed: true }, 'thread-a')).toThrow(ConflictException);
    svc.resolveQuestion(prompt.promptId, { answer: 'Alice' }, 'thread-a');
    expect((await waiting).ok).toBe(true);
    expect(svc.pendingPrompts('thread-a')).toEqual([]);
    expect(() => svc.resolveQuestion(prompt.promptId, { answer: 'twice' }, 'thread-a')).toThrow(ConflictException);
    expect(events.filter(e => e.type === 'prompt_closed')).toEqual([
      { type: 'prompt_closed', data: { promptId: prompt.promptId, conversationId: 'thread-a' } },
    ]);
  });

  test('ask_user with empty question returns error immediately', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'rq2',
      tool: LOCAL_TOOL.ASK_USER,
      args: { question: '   ' },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/must not be empty/);
  });

  test('ask_user times out after askTimeoutMs', async () => {
    const { svc, events } = makeService(50);
    const waiting = svc.handleToolCall({
      requestId: 'rt1',
      tool: LOCAL_TOOL.ASK_USER,
      args: { question: 'Still there?' },
    });
    const [prompt] = svc.pendingPrompts('default');
    const res = await waiting;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Timed out/);
    expect(svc.pendingPrompts('default')).toEqual([]);
    expect(() => svc.resolveQuestion(prompt.promptId, { answer: 'Too late' })).toThrow(ConflictException);
    expect(events.at(-1)).toEqual({ type: 'prompt_closed', data: { promptId: prompt.promptId } });
  });

  test('shutdown drops pending prompts and a new runtime starts with none', async () => {
    const { svc } = makeService(5000);
    const waiting = svc.handleToolCall({
      requestId: 'shutdown', tool: LOCAL_TOOL.CONFIRM_ACTION, args: { message: 'Continue?' },
    });
    const [prompt] = svc.pendingPrompts('default');
    svc.onModuleDestroy();
    expect(await waiting).toMatchObject({ ok: false, error: 'Server shutting down' });
    expect(svc.pendingPrompts('default')).toEqual([]);
    const restarted = makeService().svc;
    expect(restarted.pendingPrompts('default')).toEqual([]);
    expect(() => restarted.resolveQuestion(prompt.promptId, { confirmed: true })).toThrow(ConflictException);
  });

  test('confirm_action emits prompt and resolves with confirmed=false', async () => {
    const { svc, events } = makeService(5000);
    const promise = svc.handleToolCall({
      requestId: 'rc1',
      tool: LOCAL_TOOL.CONFIRM_ACTION,
      args: {
        message: 'Delete all data?',
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel',
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const ev = events.find((e) => e.type === WS_EVENT.CONFIRM_ACTION_PROMPT);
    expect(ev?.data['message']).toBe('Delete all data?');
    expect(ev?.data['confirmLabel']).toBe('Delete');
    if (!ev) throw new Error('Missing event');
    const questionId = ev.data['questionId'] as string;
    expect(ev.data).toMatchObject({ kind: 'confirmation', promptId: questionId, cancelLabel: 'Cancel' });
    svc.resolveQuestion(questionId, { confirmed: false });
    const res = await promise;
    expect(res.ok).toBe(true);
    expect((res.result as Record<string, unknown>)['confirmed']).toBe(false);
  });

  test('confirm_action with empty message returns error immediately', async () => {
    const { svc } = makeService();
    const res = await svc.handleToolCall({
      requestId: 'rc2',
      tool: LOCAL_TOOL.CONFIRM_ACTION,
      args: { message: '' },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/must not be empty/);
  });

  test('confirm_action defaults confirmLabel/cancelLabel', async () => {
    const { svc, events } = makeService(5000);
    const promise = svc.handleToolCall({
      requestId: 'rc3',
      tool: LOCAL_TOOL.CONFIRM_ACTION,
      args: { message: 'Proceed?' },
    });
    await new Promise((r) => setTimeout(r, 10));
    const ev = events.find((e) => e.type === WS_EVENT.CONFIRM_ACTION_PROMPT);
    expect(ev?.data['confirmLabel']).toBe('Yes');
    expect(ev?.data['cancelLabel']).toBe('No');
    if (!ev) throw new Error('Missing event');
    const questionId = ev.data['questionId'] as string;
    svc.resolveQuestion(questionId, { confirmed: true });
    await promise;
  });

  test('resolveQuestion with unknown id rejects as stale', () => {
    const { svc } = makeService();
    try {
      svc.resolveQuestion('ghost-id', {});
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getStatus()).toBe(409);
      expect((error as ConflictException).getResponse()).toEqual({ error: 'stale_prompt' });
    }
  });
});
