import type { ProviderSessionUsage } from '@shared/types';
import {
  addSessionUsage,
  asRecord,
  sessionUsage,
  usageSnapshot,
} from '../provider-usage/provider-usage.snapshot';
import { piError } from './pi-rpc-process';
import { INTERRUPTED_MESSAGE, type StreamingCallbacks } from './strategy.types';

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function contentText(content: unknown): string {
  return Array.isArray(content)
    ? content.map((part) => text(asRecord(part).text)).join('')
    : '';
}

export class PiTurn {
  private thinking = false;
  private streamed = '';
  private final?: Record<string, unknown>;
  private usage: ProviderSessionUsage | null = null;

  constructor(
    private readonly onChunk: (chunk: string) => void,
    private readonly callbacks: StreamingCallbacks = {},
  ) {}

  private reasoning(active: boolean): void {
    if (active === this.thinking) return;
    this.thinking = active;
    if (active) this.callbacks.onReasoningStart?.();
    else this.callbacks.onReasoningEnd?.();
  }

  event = (event: Record<string, unknown>): void => {
    const message = asRecord(event.message);
    switch (event.type) {
      case 'message_start':
        if (message.role === 'assistant') {
          this.streamed = '';
          this.final = undefined;
        }
        break;
      case 'message_update': {
        const update = asRecord(event.assistantMessageEvent);
        if (update.type === 'text_delta') {
          this.reasoning(false);
          const delta = text(update.delta);
          this.streamed += delta;
          if (delta) this.onChunk(delta);
        } else if (
          update.type === 'thinking_start' ||
          update.type === 'thinking_delta'
        ) {
          this.reasoning(true);
          if (update.type === 'thinking_delta')
            this.callbacks.onReasoningChunk?.(text(update.delta));
        } else if (update.type === 'thinking_end') this.reasoning(false);
        break;
      }
      case 'message_end':
        if (message.role === 'assistant') {
          this.reasoning(false);
          this.final = message;
          // Completed blocks repeat the deltas. Only emit a missing suffix.
          const complete = contentText(message.content);
          if (
            complete.startsWith(this.streamed) &&
            complete.length > this.streamed.length
          ) {
            this.onChunk(complete.slice(this.streamed.length));
          }
        }
        if (message.role === 'assistant' || message.role === 'toolResult')
          this.count(message.usage);
        break;
      case 'compaction_end':
        this.count(asRecord(event.result).usage);
        break;
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const args = asRecord(event.args);
        const name = text(event.toolName);
        const id = text(event.toolCallId);
        const path = text(args.path) || undefined;
        const command = text(args.command) || undefined;
        const ended = event.type === 'tool_execution_end';
        if (!id || !name) return;
        if (event.type === 'tool_execution_start') {
          this.callbacks.onTool?.({ kind: 'tool_call', name, path, command });
        }
        if (ended && !event.isError && name === 'write' && path) {
          this.callbacks.onTool?.({ kind: 'file_created', name, path });
        }
        this.callbacks.onToolProgress?.({
          id,
          name,
          path,
          command,
          query: text(args.pattern) || undefined,
          status: !ended ? 'running' : event.isError ? 'failed' : 'completed',
          durationMs:
            typeof event.durationMs === 'number' ? event.durationMs : undefined,
          output:
            contentText(
              asRecord(event.result ?? event.partialResult).content,
            ).slice(-4096) || undefined,
        });
        break;
      }
    }
  };

  private count(value: unknown): void {
    const usage = asRecord(value);
    if (!Object.keys(usage).length) return;
    this.usage = addSessionUsage(
      this.usage,
      sessionUsage(
        usage.input,
        usage.output,
        usage.cacheRead,
        asRecord(usage.cost).total,
      ),
    );
  }

  endReasoning(): void {
    this.reasoning(false);
  }

  finish(): void {
    const message = this.final;
    if (message?.stopReason === 'aborted') throw new Error(INTERRUPTED_MESSAGE);
    if (message?.stopReason === 'error') throw piError(message.errorMessage);
    if (message?.stopReason !== 'stop' || !contentText(message.content).trim())
      throw new Error('Pi did not return a complete response');
    if (this.usage) {
      this.callbacks.onUsage?.({
        inputTokens: this.usage.input_tokens,
        outputTokens: this.usage.output_tokens,
      });
      this.callbacks.onProviderUsage?.(
        usageSnapshot('pi', 'api_key', {
          subprovider: text(message.provider) || null,
          session_usage: this.usage,
          refreshable: false,
        }),
      );
    }
  }
}
