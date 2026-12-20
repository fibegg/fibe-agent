import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { diffLines, type DiffComment } from './diff-comments';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DiffPanel } from './diff-panel';
import { API_PATHS } from '@shared/api-paths';

const mockApiRequest = vi.fn();

vi.mock('../api-url', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
}));

describe('DiffPanel', () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it('counts old and new sides separately across hunks, including header-like code', () => {
    const lines = diffLines(
      [
        '--- a/old file',
        '+++ b/new file',
        '@@ -4,3 +6,2 @@',
        ' context',
        '---gone',
        '-removed',
        '+++added',
        '\\ No newline at end of file',
        '@@ -22,0 +24 @@',
        '+added',
      ].join('\n'),
    );
    expect(lines.flatMap((row) => (row.anchor ? [row.anchor] : []))).toEqual([
      { path: 'new file', number: 6, side: 'new' },
      { path: 'old file', number: 5, side: 'old' },
      { path: 'old file', number: 6, side: 'old' },
      { path: 'new file', number: 7, side: 'new' },
      { path: 'new file', number: 24, side: 'new' },
    ]);
  });

  it('collects comments by line, keeping their original references after a refresh', async () => {
    const onReview = vi.fn();
    function Panel() {
      const [comments, setComments] = useState<DiffComment[]>([]);
      return (
        <DiffPanel
          comments={comments}
          onComments={setComments}
          onReview={onReview}
        />
      );
    }
    const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -3 +3 @@\n-old\n+new';
    const snapshot = { files: [], isGitRepo: true, hasDiff: true, diff };
    mockApiRequest
      .mockResolvedValueOnce(Response.json({ repos: [{ service: 'api' }] }))
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(
        Response.json({
          ...snapshot,
          diff: diff.replace('+new', '+different'),
        }),
      );
    render(<Panel />);
    for (const [suffix, text] of [
      [' (removed)', 'Keep this'],
      ['', 'Rename it'],
    ]) {
      const name = 'Comment on api · file.ts:3' + suffix;
      fireEvent.click(await screen.findByRole('button', { name }));
      fireEvent.change(screen.getByRole('textbox', { name }), {
        target: { value: text },
      });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh diff' }));
    await screen.findByText('+different');
    expect(screen.getByDisplayValue('Rename it')).toBeTruthy();
    fireEvent.click(screen.getByText('Add comments to draft (2)'));
    expect(onReview).toHaveBeenCalledWith(
      'Diff review\n- api · file.ts:3 (removed) — Keep this\n- api · file.ts:3 — Rename it',
    );
    expect(mockApiRequest).toHaveBeenCalledTimes(3);
  });

  it('does not request a repo-less diff before a multi-repo selection', async () => {
    mockApiRequest.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        repos: [
          {
            id: 'backend',
            service: 'api',
            repository: 'backend',
            link_path: '/app/playground/backend',
            target: '/opt/fibe/playgrounds/alice/backend',
            repo_root: '/opt/fibe/playgrounds/alice/backend',
          },
          {
            id: 'frontend',
            service: 'frontend',
            repository: 'frontend',
            link_path: '/app/playground/frontend',
            target: '/opt/fibe/playgrounds/alice/frontend',
            repo_root: '/opt/fibe/playgrounds/alice/frontend',
          },
        ],
      }),
    });

    render(<DiffPanel />);

    await waitFor(() => {
      expect(
        screen.getByText('Select a repository to view changes.'),
      ).toBeTruthy();
    });

    expect(mockApiRequest).toHaveBeenCalledWith(API_PATHS.PLAYGROUNDS_REPOS);
    expect(
      mockApiRequest.mock.calls.some(
        ([path]) => path === API_PATHS.PLAYGROUNDS_DIFF,
      ),
    ).toBe(false);
  });

  it('wraps the git subheader cleanly without splitting branch or file-count labels', async () => {
    const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new';
    mockApiRequest
      .mockResolvedValueOnce(Response.json({ repos: [{ service: 'api' }] }))
      .mockResolvedValueOnce(
        Response.json({
          files: [
            { path: 'src/invoices.ts', index: ' ', worktree: 'M' },
            { path: 'src/retry-policy.ts', index: '?', worktree: '?' },
          ],
          isGitRepo: true,
          hasDiff: true,
          branch: 'main',
          counts: { staged: 0, unstaged: 2, untracked: 1 },
          diff,
        }),
      );

    render(<DiffPanel />);

    const branchLabel = await screen.findByText('git · main');
    const countsLabel = screen.getByText(/2 file\(s\) changed · 0\/2\/1/);
    const leftGroup = branchLabel.parentElement;
    const subheader = leftGroup?.parentElement;

    expect(branchLabel.className).toContain('whitespace-nowrap');
    expect(countsLabel.className).toContain('whitespace-nowrap');
    expect(leftGroup?.className).toContain('flex-wrap');
    expect(subheader?.className).toContain('flex-wrap');
  });

  it('auto-grows inline diff comment textareas to fit multi-line text up to the max height', async () => {
    function Panel() {
      const [comments, setComments] = useState<DiffComment[]>([]);
      return <DiffPanel comments={comments} onComments={setComments} />;
    }
    const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new';
    mockApiRequest
      .mockResolvedValueOnce(Response.json({ repos: [{ service: 'api' }] }))
      .mockResolvedValueOnce(
        Response.json({ files: [], isGitRepo: true, hasDiff: true, diff }),
      );

    render(<Panel />);

    const name = 'Comment on api · file.ts:1';
    fireEvent.click(await screen.findByRole('button', { name }));
    const field = screen.getByRole('textbox', { name }) as HTMLTextAreaElement;

    Object.defineProperty(field, 'offsetHeight', {
      configurable: true,
      value: 54,
    });
    Object.defineProperty(field, 'clientHeight', {
      configurable: true,
      value: 52,
    });
    let currentScrollHeight = 84;
    Object.defineProperty(field, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });
    field.scrollTop = 20;

    fireEvent.change(field, {
      target: {
        value:
          'Set PRAGMA busy_timeout = 250 before acquiring webhook_locks so burst retries wait cleanly.',
      },
    });
    expect(field.style.height).toBe('86px');
    expect(field.scrollTop).toBe(0);

    currentScrollHeight = 360;
    fireEvent.change(field, { target: { value: 'Very long comment\n'.repeat(20) } });
    expect(field.style.height).toBe('240px');
  });
});
