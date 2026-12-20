import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { TypewriterText } from './typewriter-text';

describe('TypewriterText', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-ui-effects');
  });

  it('renders full text immediately when UI effects are disabled', () => {
    localStorage.setItem('chat-ui-effects-enabled', 'false');
    render(<TypewriterText text="hello" />);
    expect(screen.getByText('hello')).toBeTruthy();
  });

  it('renders the whole text with UI effects and never restarts mid-word', () => {
    vi.useFakeTimers();
    try {
      render(<TypewriterText text="Reading files" />);
      expect(screen.getByText('Reading files')).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByText('Reading files')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
