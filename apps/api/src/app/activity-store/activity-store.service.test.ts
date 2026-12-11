import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ActivityStoreService } from './activity-store.service';

function tmpDir(): string {
  // Keep small Linux filesystem fixtures off the host's overlay journal while
  // the full matrix performs builds and database writes. Persistence still
  // uses real files, atomic renames and the actual shutdown/flush lifecycle.
  if (process.platform === 'linux') {
    try {
      accessSync('/dev/shm', constants.W_OK);
      return mkdtempSync(join('/dev/shm', 'activity-store-'));
    } catch {
      // Platforms without writable shared memory use the ordinary temp root.
    }
  }
  return mkdtempSync(join(tmpdir(), 'activity-store-'));
}

function makeConfig(dataDir: string) {
  return {
    getDataDir: () => dataDir,
    getConversationDataDir: () => dataDir,
    getEncryptionKey: (): string | undefined => undefined,
  } as never; // cast because full ConfigService has additional methods not needed here
}

describe('ActivityStoreService', () => {
  let dataDir: string;
  let service: ActivityStoreService;
  let services: ActivityStoreService[];

  function makeService(): ActivityStoreService {
    const instance = new ActivityStoreService(makeConfig(dataDir));
    services.push(instance);
    return instance;
  }

  beforeEach(() => {
    dataDir = tmpDir();
    services = [];
    service = makeService();
  });

  afterEach(async () => {
    await Promise.all(services.map((instance) => instance.onModuleDestroy()));
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('all returns empty array initially', () => {
    expect(service.all()).toEqual([]);
  });

  test('append adds entry and returns it', () => {
    const story = [
      {
        id: '1',
        type: 'step',
        message: 'Thinking',
        timestamp: new Date().toISOString(),
      },
    ];
    const entry = service.append(story);
    expect(entry.id).toBeDefined();
    expect(entry.created_at).toBeDefined();
    expect(entry.story).toEqual(story);
    expect(service.all()).toHaveLength(1);
  });

  test('merges lagging hydrated activity without removing local-only entries or stories', async () => {
    const localStory = { id: 'local', type: 'step', message: 'current story', timestamp: '2025-01-01T00:00:00.000Z' };
    const remoteStory = { ...localStory, id: 'remote', message: 'remote story' };
    const current = service.append([localStory]);
    const localOnly = service.append([{ ...localStory, id: 'local-only' }]);
    service.mergeHydratedActivities([
      { ...current, story: [remoteStory, { ...localStory, message: 'stale copy' }] },
      { ...current, id: 'remote-only', story: [remoteStory] },
    ]);
    await service.flush();
    const reopened = makeService();
    expect(reopened.getById(current.id)?.story).toEqual([remoteStory, localStory]);
    expect(reopened.getById(localOnly.id)).toEqual(localOnly);
    expect(reopened.getById('remote-only')?.story).toEqual([remoteStory]);
  });

  test('append multiple grows array', () => {
    service.append([{ id: 'a', type: 'x', message: 'm', timestamp: '' }]);
    service.append([{ id: 'b', type: 'y', message: 'n', timestamp: '' }]);
    expect(service.all()).toHaveLength(2);
  });

  test('clear removes all activities', () => {
    service.append([{ id: '1', type: 'x', message: 'm', timestamp: '' }]);
    service.clear();
    expect(service.all()).toEqual([]);
  });

  test('createWithEntry creates activity with single story entry', () => {
    const first = {
      id: 'e1',
      type: 'stream_start',
      message: 'Started',
      timestamp: new Date().toISOString(),
    };
    const entry = service.createWithEntry(first);
    expect(entry.id).toBeDefined();
    expect(entry.created_at).toBeDefined();
    expect(entry.story).toEqual([first]);
    expect(service.all()).toHaveLength(1);
  });

  test('appendEntry adds story entry to existing activity', () => {
    const first = {
      id: 'e1',
      type: 'stream_start',
      message: 'Started',
      timestamp: '',
    };
    const created = service.createWithEntry(first);
    const second = { id: 'e2', type: 'step', message: 'Step', timestamp: '' };
    service.appendEntry(created.id, second);
    const updated = service.getById(created.id);
    expect(updated?.story).toHaveLength(2);
    expect(updated?.story).toEqual([first, second]);
  });

  test('appendEntry does nothing for unknown activity id', () => {
    const created = service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    service.appendEntry('unknown-id', {
      id: 'e2',
      type: 'y',
      message: 'n',
      timestamp: '',
    });
    expect(service.getById(created.id)?.story).toHaveLength(1);
  });

  test('replaceStory overwrites activity story', () => {
    const created = service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    service.appendEntry(created.id, {
      id: 'e2',
      type: 'y',
      message: 'n',
      timestamp: '',
    });
    const newStory = [
      { id: 'a', type: 'step', message: 'A', timestamp: '' },
      { id: 'b', type: 'step', message: 'B', timestamp: '' },
    ];
    service.replaceStory(created.id, newStory);
    expect(service.getById(created.id)?.story).toEqual(newStory);
  });

  test('replaceStory does nothing for unknown activity id', () => {
    const created = service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    service.replaceStory('unknown-id', []);
    expect(service.getById(created.id)?.story).toHaveLength(1);
  });

  test('setUsage stores token usage on activity', () => {
    const created = service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    expect(service.getById(created.id)?.usage).toBeUndefined();
    service.setUsage(created.id, { inputTokens: 100, outputTokens: 200 });
    expect(service.getById(created.id)?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 200,
    });
  });

  test('setUsage does nothing for unknown activity id', () => {
    service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    service.setUsage('unknown-id', { inputTokens: 1, outputTokens: 2 });
    expect(service.all().every((a) => a.usage === undefined)).toBe(true);
  });

  test('replaceStory deduplicates story by id', () => {
    const created = service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    const withDupes = [
      { id: 'a', type: 'step', message: 'A', timestamp: '' },
      { id: 'b', type: 'step', message: 'B', timestamp: '' },
      { id: 'a', type: 'step', message: 'A again', timestamp: '' },
    ];
    service.replaceStory(created.id, withDupes);
    const updated = service.getById(created.id);
    expect(updated?.story).toHaveLength(2);
    expect(updated?.story?.map((e) => e.id)).toEqual(['a', 'b']);
  });

  test('appendEntry does not add duplicate entry id', () => {
    const first = {
      id: 'e1',
      type: 'stream_start',
      message: 'Started',
      timestamp: '',
    };
    const created = service.createWithEntry(first);
    service.appendEntry(created.id, {
      id: 'e1',
      type: 'step',
      message: 'Duplicate id',
      timestamp: '',
    });
    const updated = service.getById(created.id);
    expect(updated?.story).toHaveLength(1);
    expect(updated?.story?.[0].message).toBe('Started');
  });

  test('getById returns undefined for unknown id', () => {
    expect(service.getById('unknown')).toBeUndefined();
  });

  test('findByStoryEntryId returns activity containing the story entry', () => {
    const created = service.createWithEntry({
      id: 's1',
      type: 'stream_start',
      message: 'Start',
      timestamp: '',
    });
    service.appendEntry(created.id, {
      id: 's2',
      type: 'step',
      message: 'Step',
      timestamp: '',
    });
    const found = service.findByStoryEntryId('s2');
    expect(found).toEqual(service.getById(created.id));
    expect(found?.id).toBe(created.id);
  });

  test('findByStoryEntryId returns undefined when entry not in any activity', () => {
    service.createWithEntry({
      id: 'e1',
      type: 'x',
      message: 'm',
      timestamp: '',
    });
    expect(service.findByStoryEntryId('other')).toBeUndefined();
  });

  test('loads activities from disk on construction with valid JSON', async () => {
    service.createWithEntry({
      id: 'e1',
      type: 'step',
      message: 'Loaded',
      timestamp: '2026-01-01T00:00:00Z',
    });
    await service.flush();
    const service2 = makeService();
    const activities = service2.all();
    expect(activities.length).toBeGreaterThanOrEqual(1);
    expect(activities[0].story[0].message).toBe('Loaded');
  });

  test('loads gracefully when activities file has corrupt JSON', () => {
    writeFileSync(join(dataDir, 'activity.json'), 'invalid-json-content');
    const svc = makeService();
    expect(svc.all()).toEqual([]);
  });

  test('loads gracefully when activities file has non-array JSON', () => {
    writeFileSync(join(dataDir, 'activity.json'), '{"not":"array"}');
    const svc = makeService();
    expect(svc.all()).toEqual([]);
  });

  test('load deduplicates story entries with same id from disk', async () => {
    writeFileSync(
      join(dataDir, 'activity.json'),
      JSON.stringify([
        {
          id: 'act1',
          created_at: '2026-01-01',
          story: [
            { id: 's1', type: 'step', message: 'First', timestamp: '' },
            { id: 's1', type: 'step', message: 'Duplicate', timestamp: '' },
            { id: 's2', type: 'step', message: 'Second', timestamp: '' },
          ],
        },
      ]),
    );
    const svc = makeService();
    const activities = svc.all();
    expect(activities).toHaveLength(1);
    expect(activities[0].story).toHaveLength(2);
    expect(activities[0].story.map((e: { id: string }) => e.id)).toEqual([
      's1',
      's2',
    ]);
  });

  test('onModuleDestroy flushes pending activity writes', async () => {
    service.createWithEntry({
      id: 'e1',
      type: 'step',
      message: 'Shutdown',
      timestamp: '',
    });
    await service.onModuleDestroy();

    const svc = makeService();
    expect(svc.all()[0].story[0].message).toBe('Shutdown');
  });

  test('hydrate overwrites activities and rebuilds index', async () => {
    service.hydrate([
      {
        id: 'act1',
        created_at: 'now',
        story: [{ id: 's1', type: 'step', message: 'hydrated', timestamp: '' }],
      },
    ]);
    expect(service.all()).toHaveLength(1);
    expect(service.getById('act1')).toBeDefined();
    expect(service.getById('act1')?.story[0].message).toBe('hydrated');

    await service.flush();
    const svc = makeService();
    expect(svc.getById('act1')).toBeDefined();
  });
});
