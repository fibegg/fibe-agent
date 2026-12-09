const WORK_MODE_NAMES =
  'DIALOG(?:UE)?|SIDE[ _-]?EFFECTS?|GREENFIELD(?:ING)?|BROWNFIELD(?:ING)?|OVERSEER|OVERSEEING|EXPLORING|CASTING|BUILDING|BUILD';

/** `[MODE:DIALOG]` or `[MODE]Dialog[/MODE]`, optionally bold, at the start of a reply. */
const LEADING_MARKER = new RegExp(
  String.raw`^\s*(?:\*\*|__)?\[\s*MODE\s*(?::\s*(?:${WORK_MODE_NAMES})\s*\]|\]\s*(?:${WORK_MODE_NAMES})(?:\.\.\.|…)?\s*\[\s*/\s*MODE\s*\])(?:\*\*|__)?[ \t]*(?:\r?\n)*`,
  'i',
);

/** Removes the work-mode markers an agent announces at the start of a reply. */
export function stripLeadingModeMarkers(text: string): string {
  let rest = text;
  for (;;) {
    const next = rest.replace(LEADING_MARKER, '');
    if (next === rest) return rest;
    rest = next;
  }
}

/**
 * The mobile generative chat shows `text` of its display answer
 * (`{ version, text, a2uiMessages }`) as written, so a leading mode marker would be read
 * by the member. Any other structured answer is returned unchanged.
 */
export function withoutAnnouncedMode(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  const record = output as Record<string, unknown>;
  if (typeof record.version !== 'number' || typeof record.text !== 'string') return output;
  if (!Array.isArray(record.a2uiMessages)) return output;
  const text = stripLeadingModeMarkers(record.text);
  return text.trim() && text !== record.text ? { ...record, text } : output;
}
