import { describe, expect, test } from 'bun:test';
import { stripLeadingModeMarkers, withoutAnnouncedMode } from './announced-mode-marker';

describe('stripLeadingModeMarkers', () => {
  test.each([
    ['[MODE:DIALOG]\n\nHello', 'Hello'],
    ['[MODE:DIALOG] Hello', 'Hello'],
    ['**[MODE:SIDEEFFECTS]** Hello', 'Hello'],
    ['[MODE: SIDE_EFFECTS]\nHello', 'Hello'],
    ['[MODE]Brownfield[/MODE] Hello', 'Hello'],
    ['[MODE:GREENFIELD][MODE:BROWNFIELD] Hello', 'Hello'],
    ['[mode:overseer]\nHello', 'Hello'],
  ])('%j', (input, expected) => {
    expect(stripLeadingModeMarkers(input)).toBe(expected);
  });

  test.each(['Hello [MODE:DIALOG]', '[MODE:UNKNOWN] Hello', '[x] done', 'MODE:DIALOG Hello', '`[MODE:DIALOG]`'])(
    'leaves %j',
    (input) => {
      expect(stripLeadingModeMarkers(input)).toBe(input);
    },
  );
});

describe('withoutAnnouncedMode', () => {
  test('cleans the text of a generative chat answer and keeps the other fields', () => {
    const output = { version: 2, text: '[MODE:DIALOG]\n\nAnswer', a2uiMessages: [{ a: 1 }] };
    expect(withoutAnnouncedMode(output)).toEqual({ version: 2, text: 'Answer', a2uiMessages: [{ a: 1 }] });
    expect(output.text).toBe('[MODE:DIALOG]\n\nAnswer');
  });

  test('returns any other structured answer unchanged', () => {
    for (const value of [
      { answer: '[MODE:DIALOG] x' },
      { version: 2, text: '[MODE:DIALOG] x' },
      { version: 2, text: '[MODE:DIALOG]', a2uiMessages: [] },
      ['[MODE:DIALOG] x'],
      null,
      'x',
    ]) {
      expect(withoutAnnouncedMode(value)).toBe(value);
    }
  });
});
