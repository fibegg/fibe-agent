import { formQuestions } from '../local-mcp/question-form';
import type { StreamingCallbacks } from './strategy.types';

type Ask = StreamingCallbacks['askQuestions'];

export async function codexAnswers(input: unknown, ask: Ask) {
  const questions = formQuestions(input);
  const values = questions && (await ask?.(questions));
  if (!questions || !values) return { answers: {} };
  return {
    answers: Object.fromEntries(
      questions.map((q, i) => [q.id, { answers: values[i] }]),
    ),
  };
}

export async function claudeAnswers(
  input: Record<string, unknown>,
  ask: Ask,
  signal: AbortSignal,
) {
  const questions = formQuestions(input.questions);
  const values = questions && (await ask?.(questions, signal));
  if (!questions || !values)
    return {
      behavior: 'deny' as const,
      message:
        'No answer provided. Use your judgment without assuming consent.',
    };
  const answers = Object.fromEntries(
    questions.map((q, i) => [q.prompt, values[i].join(', ')]),
  );
  return { behavior: 'allow' as const, updatedInput: { ...input, answers } };
}

// Only collect ordinary string fields. URL, secret and unsupported schema
// requests keep the non-interactive cancellation response.
export async function elicit(
  request: { mode?: unknown; message?: unknown; requestedSchema?: unknown },
  ask: Ask,
  signal?: AbortSignal,
) {
  const cancel = { action: 'cancel' as const };
  const schema = request.requestedSchema as
    | { type?: string; properties?: Record<string, Record<string, unknown>> }
    | undefined;
  if (
    !ask ||
    (request.mode && request.mode !== 'form') ||
    schema?.type !== 'object' ||
    !schema.properties
  )
    return cancel;
  const fields = Object.entries(schema.properties);
  const questions = formQuestions(
    fields.map(([id, field]) => {
      if (
        field?.type !== 'string' ||
        field.format ||
        field.writeOnly ||
        field.pattern ||
        /password|secret|token|api.?key/i.test(
          [id, field.title, field.description].join(' '),
        )
      )
        return null;
      if (field.enum !== undefined && !Array.isArray(field.enum)) return null;
      return {
        id,
        header: request.message,
        prompt: field.title || field.description || id,
        options: Array.isArray(field.enum)
          ? field.enum.map((label) => ({ label }))
          : [],
        allowCustomText: !field.enum,
      };
    }),
  );
  if (!questions) return cancel;
  const values = await ask(questions, signal);
  if (!values) return cancel;
  for (const [i, [, field]] of fields.entries()) {
    const value = values[i][0];
    if (
      (Array.isArray(field.enum) && !field.enum.includes(value)) ||
      value.length < Number(field.minLength ?? 0) ||
      value.length > Number(field.maxLength ?? Infinity)
    )
      return cancel;
  }
  return {
    action: 'accept' as const,
    content: Object.fromEntries(fields.map(([id], i) => [id, values[i][0]])),
  };
}
