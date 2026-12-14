import type { PlanStep, ToolActivity, TurnProgress } from '@shared/types';
import type { StreamingCallbacks } from '../strategies/strategy.types';
import { sanitizeLogValue } from '../strategies/sanitize-log-value';

function preview(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(value)) return '[redacted]';
  return sanitizeLogValue(value.trim().slice(0, 2048));
}

function planSteps(value: unknown): PlanStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: PlanStep[] = [];
  for (const raw of value.slice(0, 50)) {
    if (!raw || typeof raw !== 'object') continue;
    const text = preview(raw.step ?? raw.content ?? raw.text ?? raw.description);
    if (!text) continue;
    const status = String(raw.status ?? '')
      .replace(/_/g, '')
      .toLowerCase();
    steps.push({
      text,
      status:
        status === 'completed' || status === 'done'
          ? 'completed'
          : status === 'inprogress' || status === 'running'
            ? 'in_progress'
            : status === 'cancelled' || status === 'canceled'
              ? 'cancelled'
              : 'pending',
    });
  }
  return value.length && !steps.length ? undefined : steps;
}

// One instance per provider turn. Only keep presentation fields, never full
// provider payloads. Complete snapshots make dropped intermediate updates safe.
export function createProgressCallbacks(
  publish: (progress: TurnProgress) => void,
): Pick<StreamingCallbacks, 'onPlan' | 'onToolProgress'> {
  let plan: PlanStep[] = [];
  const tools = new Map<string, ToolActivity>();
  const started = new Map<string, number>();
  const emit = () => publish({ plan, tools: [...tools.values()] });
  return {
    onPlan(value) {
      const next = planSteps(value);
      if (!next || JSON.stringify(next) === JSON.stringify(plan)) return;
      plan = next;
      emit();
    },
    onToolProgress(update) {
      const { id, status } = update;
      if (typeof id !== 'string' || !id || id.length > 200) return;
      const previous = tools.get(id);
      const name = preview(update.name) ?? previous?.name;
      if (
        !name ||
        (previous && previous.status !== 'running' && status === 'running')
      )
        return;
      const tool: ToolActivity = { ...previous, id, name, status };
      for (const key of ['path', 'command', 'query', 'parentId', 'role', 'model'] as const) {
        const value = preview(update[key]);
        if (value) tool[key] = value;
      }
      if (status === 'running') {
        if (!started.has(id)) started.set(id, Date.now());
      } else {
        const start = started.get(id);
        started.delete(id);
        if (
          typeof update.durationMs === 'number' &&
          Number.isFinite(update.durationMs) &&
          update.durationMs >= 0
        )
          tool.durationMs = update.durationMs;
        else if (start !== undefined)
          tool.durationMs = Math.max(0, Date.now() - start);
        if (Number.isInteger(update.exitCode)) tool.exitCode = update.exitCode;
        if (tool.command && update.output) tool.output = preview(update.output);
        if (tool.path && update.diff) tool.diff = preview(update.diff);
      }
      if (JSON.stringify(previous) === JSON.stringify(tool)) return;
      tools.set(id, tool);
      if (tools.size > 24) {
        const oldest = tools.keys().next().value;
        if (oldest !== undefined) {
          tools.delete(oldest);
          started.delete(oldest);
        }
      }
      emit();
    },
  };
}
