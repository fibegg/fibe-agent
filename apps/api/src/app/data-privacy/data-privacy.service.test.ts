import { describe, test, expect, beforeEach, vi } from 'bun:test';
import { DataPrivacyService } from './data-privacy.service';
import { ConfigService } from '../config/config.service';
import { MessageStoreService, type StoredMessage } from '../message-store/message-store.service';
import { ActivityStoreService } from '../activity-store/activity-store.service';
import { ModelStoreService } from '../model-store/model-store.service';
import { EffortStoreService } from '../effort-store/effort-store.service';
import * as fs from 'node:fs';

describe('DataPrivacyService', () => {
  const requestId = 'aabbccdd-1111-4111-8111-111111111111';
  const created_at = '2026-12-09T00:00:00.000Z';
  const apiRequest = {
    fingerprint: 'fixture', text: 'prompt', busyPolicy: 'reject', state: 'completed',
  } as const;
  const user = { id: requestId, role: 'user', body: 'prompt', created_at, apiRequest } as const;
  const legacy = { id: 'legacy', role: 'assistant', body: 'older reply', created_at } as const;
  const linked = { id: 'linked', role: 'assistant', body: 'reply', created_at, model: 'mock' } as const;
  const history: StoredMessage[] = [
    { ...user, apiRequest: { ...apiRequest, replyMessageId: linked.id } },
    legacy,
    { ...linked, replyRequestId: requestId },
  ];

  let service: DataPrivacyService;
  let mockConfig: unknown;
  let mockMessageStore: unknown;
  let mockActivityStore: unknown;
  let mockModelStore: unknown;
  let mockEffortStore: unknown;

  beforeEach(() => {
    vi.clearAllMocks();

    mockConfig = {
      getConversationId: vi.fn().mockReturnValue('test-conv-id'),
      getConversationDataDir: vi.fn().mockReturnValue('/mock/data/dir'),
    };
    mockMessageStore = {
      all: vi.fn().mockReturnValue(history),
      hasAttributionMetadata: vi.fn().mockReturnValue(true),
      clear: vi.fn(),
    };
    mockActivityStore = {
      all: vi.fn().mockReturnValue([{ id: 'act1' }]),
      clear: vi.fn(),
    };
    mockModelStore = {
      get: vi.fn().mockReturnValue('mock-model'),
    };
    mockEffortStore = {
      get: vi.fn().mockReturnValue('high'),
    };

    service = new DataPrivacyService(
      mockConfig as ConfigService,
      mockMessageStore as MessageStoreService,
      mockActivityStore as ActivityStoreService,
      mockModelStore as ModelStoreService,
      mockEffortStore as EffortStoreService,
    );
  });

  test('exportData returns consolidated JSON state', () => {
    const data = service.exportData();
    expect(data.messages).toEqual([user, legacy, { ...linked, requestId }]);
    expect(history[0].apiRequest?.replyMessageId).toBe(linked.id);
    expect(history[2].replyRequestId).toBe(requestId);
    expect(data.activities).toEqual([{ id: 'act1' }]);
    expect(data.model).toBe('mock-model');
    expect(data.effort).toBe('high');
    expect(data.agent_id).toBe('test-conv-id');
    expect(data.exported_at).toBeDefined();
  });

  test('exportData returns the original array for plain history', () => {
    const plainHistory = [legacy, linked];
    const store = mockMessageStore as { all: ReturnType<typeof vi.fn>; hasAttributionMetadata: ReturnType<typeof vi.fn> };
    store.all.mockReturnValue(plainHistory);
    store.hasAttributionMetadata.mockReturnValue(false);
    expect(service.exportData().messages).toBe(plainHistory);
  });

  test('deleteData clears stores and removes directory', () => {
    const rmSyncSpy = vi
      .spyOn(fs, 'rmSync')
      .mockImplementation(() => undefined);

    service.deleteData();
    // @ts-expect-error mock
    expect(mockMessageStore.clear).toHaveBeenCalled();
    // @ts-expect-error mock
    expect(mockActivityStore.clear).toHaveBeenCalled();
    expect(rmSyncSpy).toHaveBeenCalledWith('/mock/data/dir', {
      recursive: true,
      force: true,
    });

    rmSyncSpy.mockRestore();
  });

  test('deleteData catches filesystem errors gracefully', () => {
    const rmSyncSpy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw new Error('Test error');
    });
    expect(() => service.deleteData()).not.toThrow();
    // @ts-expect-error mock
    expect(mockMessageStore.clear).toHaveBeenCalled();

    rmSyncSpy.mockRestore();
  });
});
