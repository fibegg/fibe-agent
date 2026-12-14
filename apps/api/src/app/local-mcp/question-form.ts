import type { FormQuestion, PromptAnswer } from '@shared/types';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

// Normalize Claude, OpenCode, Codex and local MCP questions. Never silently
// drop an item: provider answers are positional or keyed by the original ID.
export function formQuestions(input: unknown): FormQuestion[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 8) return null;
  const questions: FormQuestion[] = [];
  for (const raw of input) {
    const item = object(raw);
    const prompt = text(item.question ?? item.prompt);
    if (!prompt || prompt.length > 4000 || item.isSecret || item.secret)
      return null;
    const id = text(item.id) || String(questions.length + 1);
    if (questions.some((q) => q.id === id)) return null;
    const options: FormQuestion['options'] = [];
    const choices = item.options ?? [];
    if (!Array.isArray(choices) || choices.length > 16) return null;
    for (const choice of choices) {
      const option = object(choice);
      const label = text(option.label);
      if (
        !label ||
        label.length > 500 ||
        options.some((o) => o.label === label)
      )
        return null;
      const description = text(option.description).slice(0, 1000);
      options.push({ label, ...(description ? { description } : {}) });
    }
    const header = text(item.header).slice(0, 150);
    questions.push({
      id,
      prompt,
      ...(header ? { header } : {}),
      options,
      multiSelect: item.multiSelect === true || item.multiple === true,
      allowCustomText:
        !options.length ||
        (item.allowCustomText ?? item.custom ?? item.isOther) !== false,
    });
  }
  return questions;
}

export function flatQuestion(questions: FormQuestion[]) {
  return questions
    .map(
      (q, i) =>
        (questions.length > 1 ? i + 1 + '. ' : '') +
        q.prompt +
        (q.options.length
          ? ' (' + q.options.map((o) => o.label).join(', ') + ')'
          : ''),
    )
    .join('\n');
}

export function formReply(questions: FormQuestion[], body: PromptAnswer) {
  if (body.skipped === true) return { skipped: true, answer: '' };
  const legacy = body.answers === undefined && typeof body.answer === 'string';
  const lines = legacy ? body.answer?.trim().split(/\r?\n/) : undefined;
  const values =
    lines && questions.length === 1
      ? [[lines.join('\n')]]
      : (lines?.map((line) => [line.replace(/^\d+[.)]\s*/, '')]) ??
        body.answers);
  if (legacy && lines?.length === 1 && questions.length > 1 && lines[0]) {
    // Older single-line clients can complete the form one prompt at a time.
    return formReply([questions[0]], body);
  }
  if (!Array.isArray(values) || values.length !== questions.length) return null;
  const answers: string[][] = [];
  for (const [i, q] of questions.entries()) {
    const row = values[i];
    if (
      !Array.isArray(row) ||
      !row.length ||
      row.length > (q.multiSelect ? q.options.length + 1 : 1)
    )
      return null;
    const selected = row.map(text);
    if (
      new Set(selected).size !== selected.length ||
      selected.some((s) => !s || s.length > 8000)
    )
      return null;
    const custom = selected.filter(
      (s) => !q.options.some((o) => o.label === s),
    );
    if (custom.length > (q.allowCustomText || legacy ? 1 : 0)) return null;
    answers.push(selected);
  }
  return { answers, answer: answers.map((row) => row.join(', ')).join('\n') };
}
