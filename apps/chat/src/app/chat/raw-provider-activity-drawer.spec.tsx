import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RawProviderActivityDrawerContent } from './raw-provider-activity-drawer';

const mockApiRequest = vi.fn();

vi.mock('../api-url', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
}));

describe('RawProviderActivityDrawerContent', () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it.each([
    [1, '1 request-response pair'],
    [2, '2 request-response pairs'],
  ] as const)(
    'labels %i captured traffic record(s) as %s',
    async (count, label) => {
      mockApiRequest.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () =>
          Array.from({ length: count }, (_, idx) => ({
            id: `req-${idx + 1}`,
            timestamp: '2026-12-20T18:40:12.000Z',
            provider: 'anthropic',
            request: {
              method: 'POST',
              url: `https://api.anthropic.com/v1/messages/${idx + 1}`,
            },
            response: { statusCode: 200 },
          })),
      });

      render(<RawProviderActivityDrawerContent open />);
      expect(await screen.findByText(label)).toBeTruthy();
    },
  );
});
