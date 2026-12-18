import type { PendingPrompt, FormQuestion, PromptAnswer } from '@shared/types';
import { flatQuestion, formQuestions, formReply } from './question-form';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';

import {
  DEFAULT_ASK_TIMEOUT_MS,
  LOCAL_TOOL,
  type LocalToolCallRequest,
  type LocalToolCallResponse,
  type LocalToolName,
} from './local-mcp-types';
import {
  AGENT_MODE_KEYS,
  resolveAgentMode,
} from '@shared/agent-mode.constants';
import { WS_EVENT } from '@shared/ws-constants';
import { resolveLocalMcpLaunch, type LocalMcpLaunch } from './local-mcp-launch';

export interface OutboundEvent {
  type: string;
  data: Record<string, unknown>;
}

/** Runs the stdio MCP child; interactive calls wait for a WebSocket reply or timeout. */
@Injectable()
export class LocalMcpService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LocalMcpService.name);

  readonly outbound$ = new Subject<OutboundEvent>();

  private readonly pending = new Map<
    string,
    {
      prompt: PendingPrompt;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private modeGetter: (() => string) | null = null;
  private modeSetter: ((mode: string) => string | null) | null = null;

  private child: ChildProcess | null = null;
  private readonly askTimeoutMs: number;

  constructor() {
    this.askTimeoutMs =
      parseInt(process.env['ASK_USER_TIMEOUT_MS'] ?? '0', 10) ||
      DEFAULT_ASK_TIMEOUT_MS;
  }

  onModuleInit(): void {
    this.spawnServer();
  }

  onModuleDestroy(): void {
    this.cleanup();
  }

  registerModeAccessors(
    getter: () => string,
    setter: (mode: string) => string | null,
  ): void {
    this.modeGetter = getter;
    this.modeSetter = setter;
  }

  private spawnServer(): void {
    const launch = this.getServerLaunch();
    try {
      this.child = spawn(launch.command, launch.args, {
        env: { ...process.env, ...launch.env },
        stdio: 'pipe',
      });
      this.child.on('error', (err) =>
        this.logger.error(`Local MCP server error: ${err.message}`),
      );
      this.child.on('exit', (code, signal) => {
        this.logger.warn(
          `Local MCP server exited (code=${code}, signal=${signal})`,
        );
        this.child = null;
      });
      this.child.stdout?.on('data', () => {
        /* consumed by MCP client */
      });
      this.child.stderr?.on('data', (d: Buffer) => {
        const msg = d.toString().trim();
        if (msg) this.logger.debug(`[local-mcp] ${msg}`);
      });
      this.logger.log(
        `Local MCP server spawned (PID ${this.child.pid ?? '?'})`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to spawn local MCP server: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private cleanup(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Server shutting down'));
    }
    this.pending.clear();
    this.child?.kill();
    this.child = null;
  }

  async handleToolCall(
    req: LocalToolCallRequest,
  ): Promise<LocalToolCallResponse> {
    const { requestId, tool, args, conversationId } = req;
    try {
      const result = await this.dispatch(
        tool as LocalToolName,
        args,
        conversationId,
      );
      return { requestId, ok: true, result };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Local tool '${tool}' failed: ${error}`);
      return { requestId, ok: false, error };
    }
  }

  private async dispatch(
    tool: LocalToolName,
    args: Record<string, unknown>,
    conversationId?: string,
  ): Promise<unknown> {
    const str = (key: string) =>
      args[key] !== undefined ? String(args[key]) : undefined;

    switch (tool) {
      case LOCAL_TOOL.ASK_USER:
        if (args.questions !== undefined) {
          const questions = formQuestions(args.questions);
          if (!questions || !conversationId) throw new Error('Invalid or unscoped form');
          return this.askForm(questions, conversationId);
        }
        return this.askUser(
          str('question') ?? '',
          str('placeholder'),
          conversationId,
          args['suggestions'],
        );

      case LOCAL_TOOL.CONFIRM_ACTION:
        return this.confirmAction(
          str('message') ?? '',
          str('confirmLabel'),
          str('cancelLabel'),
          conversationId,
        );

      case LOCAL_TOOL.ATTACH_FILE: {
        const attach = conversationId && this.attachmentTurns.get(conversationId);
        if (!attach) throw new Error('No active reply for this conversation');
        if (typeof args.path !== 'string' || (args.caption !== undefined && typeof args.caption !== 'string')) {
          throw new Error('Expected a workspace path and an optional caption');
        }
        return attach(args.path, args.caption);
      }

      case LOCAL_TOOL.NOTIFY:
        return this.emit(
          WS_EVENT.NOTIFY,
          { message: str('message') ?? '', level: str('level') ?? 'info' },
          conversationId,
        );

      case LOCAL_TOOL.SET_TITLE:
        return this.emit(
          WS_EVENT.SET_TITLE,
          { title: str('title') ?? '' },
          conversationId,
        );

      case LOCAL_TOOL.GET_MODE:
        return { mode: this.modeGetter ? this.modeGetter() : 'Exploring...' };

      case LOCAL_TOOL.SET_MODE: {
        const raw = str('mode') ?? '';
        if (!resolveAgentMode(raw)) {
          throw new Error(
            `Invalid mode "${raw}". Valid values: ${AGENT_MODE_KEYS.join(', ')}`,
          );
        }
        const resolved = this.modeSetter
          ? this.modeSetter(raw)
          : resolveAgentMode(raw);
        if (!resolved) throw new Error(`Failed to resolve mode "${raw}"`);
        return { ok: true, mode: resolved };
      }

      default:
        throw new Error(`Unknown local tool: ${String(tool)}`);
    }
  }

  async askForm(questions: FormQuestion[], conversationId: string, signal?: AbortSignal): Promise<PromptAnswer> {
    if (signal?.aborted || (this.hasListener && !this.hasListener(conversationId))) return { skipped: true, answer: '' };
    const questionId = randomUUID();
    const prompt: PendingPrompt = {
      questionId, promptId: questionId, conversationId, kind: 'question',
      question: flatQuestion(questions), questions, placeholder: '',
    };
    const reply = this.waitForReply<PromptAnswer>(prompt);
    const cancel = () => {
      if (this.pending.has(questionId)) this.resolveQuestion(questionId, { skipped: true }, conversationId);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      this.outbound$.next({ type: WS_EVENT.ASK_USER_PROMPT, data: { ...prompt } });
      const result = await reply;
      if (result.answers && result.answers.length < questions.length) {
        const rest = await this.askForm(questions.slice(result.answers.length), conversationId, signal);
        if (!rest.answers) return rest;
        return {answers: [...result.answers, ...rest.answers], answer: result.answer + '\n' + rest.answer};
      }
      return result;
    } catch {
      return { skipped: true, answer: '' };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  hasListener?: (conversationId: string) => boolean;

  private askUser(
    question: string,
    placeholder?: string,
    conversationId?: string,
    suggestions?: unknown,
  ): Promise<{ answer: string }> {
    if (!question.trim()) {
      return Promise.reject(new Error('ask_user: question must not be empty'));
    }
    const questionId = randomUUID();
    const replies = new Set<string>();
    if (Array.isArray(suggestions)) {
      for (const value of suggestions.slice(0, 6)) {
        if (typeof value === 'string' && value.trim() && value.length <= 80) replies.add(value.trim());
      }
    }
    const prompt: PendingPrompt = {
      promptId: questionId, questionId, kind: 'question', question, placeholder: placeholder ?? '',
      ...(conversationId ? { conversationId } : {}),
      ...(replies.size ? { suggestions: [...replies] } : {}),
    };
    const reply = this.waitForReply<{ answer: string }>(prompt);
    this.outbound$.next({ type: WS_EVENT.ASK_USER_PROMPT, data: { ...prompt } });
    return reply;
  }

  private confirmAction(
    message: string,
    confirmLabel?: string,
    cancelLabel?: string,
    conversationId?: string,
  ): Promise<{ confirmed: boolean }> {
    if (!message.trim()) {
      return Promise.reject(
        new Error('confirm_action: message must not be empty'),
      );
    }
    const questionId = randomUUID();
    const prompt: PendingPrompt = { promptId: questionId, questionId, kind: 'confirmation', message,
      confirmLabel: confirmLabel ?? 'Yes', cancelLabel: cancelLabel ?? 'No', ...(conversationId ? { conversationId } : {}) };
    const reply = this.waitForReply<{ confirmed: boolean }>(prompt);
    this.outbound$.next({ type: WS_EVENT.CONFIRM_ACTION_PROMPT, data: { ...prompt } });
    return reply;
  }

  private readonly attachmentTurns = new Map<string, (path: string, caption?: string) => Promise<unknown>>();

  bindAttachments(id: string, attach: (path: string, caption?: string) => Promise<unknown>) {
    if (this.attachmentTurns.has(id)) throw new Error('A reply is already running');
    this.attachmentTurns.set(id, attach);
    return () => {
      if (this.attachmentTurns.get(id) === attach) this.attachmentTurns.delete(id);
    };
  }

  /** Fire-and-forget: emit an event and immediately resolve { ok: true }. */
  private emit(
    type: string,
    data: Record<string, unknown>,
    conversationId?: string,
  ): Promise<{ ok: true }> {
    this.outbound$.next({
      type,
      data: { ...data, ...(conversationId ? { conversationId } : {}) },
    });
    return Promise.resolve({ ok: true });
  }

  private waitForReply<T>(prompt: PendingPrompt): Promise<T> {
    const questionId = prompt.promptId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.closePrompt(prompt);
        reject(
          new Error(
            `Timed out waiting for operator reply (questionId=${questionId})`,
          ),
        );
      }, this.askTimeoutMs);
      this.pending.set(questionId, {
        prompt,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
    });
  }

  private closePrompt({ promptId, conversationId }: PendingPrompt): void {
    this.pending.delete(promptId);
    this.outbound$.next({
      type: WS_EVENT.PROMPT_CLOSED,
      data: { promptId, ...(conversationId ? { conversationId } : {}) },
    });
  }

  waitingConversationIds(): Set<string> {
    const ids = new Set<string>();
    for (const { prompt } of this.pending.values()) {
      if (prompt.conversationId) ids.add(prompt.conversationId);
    }
    return ids;
  }

  pendingPrompts(conversationId: string): PendingPrompt[] {
    return [...this.pending.values()].filter(p => !p.prompt.conversationId || p.prompt.conversationId === conversationId).map(p => ({ ...p.prompt }));
  }

  resolveQuestion(questionId: string, payload: unknown, conversationId?: string): void {
    const p = this.pending.get(questionId);
    const body = payload as PromptAnswer | null;
    if (!p || (conversationId !== undefined && p.prompt.conversationId && p.prompt.conversationId !== conversationId)) {
      throw new ConflictException({ error: 'stale_prompt' });
    }
    if (p.prompt.kind === 'question' && p.prompt.questions) {
      const result = body && formReply(p.prompt.questions, body);
      if (!result) throw new BadRequestException({ error: 'invalid_answers' });
      payload = result;
    } else if (p.prompt.kind === 'question' ? typeof body?.answer !== 'string' : typeof body?.confirmed !== 'boolean') {
      throw new ConflictException({ error: 'stale_prompt' });
    }
    clearTimeout(p.timer);
    this.closePrompt(p.prompt);
    p.resolve(payload);
  }

  /** Launch command for the stdio MCP server (used by OrchestratorService). */
  getServerLaunch(): LocalMcpLaunch {
    return resolveLocalMcpLaunch();
  }

  /** Path to the compiled stdio server script. Kept for older tests/stubs. */
  getServerScriptPath(): string {
    return this.getServerLaunch().args.at(-1) ?? '';
  }
}
