import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_OFFLINE_INBOX_INTENTS } from '@cindy/maker-shared/offline-inbox-intent';
import { createOfflineInboxIntentStore } from '../offlineInboxIntentStore';

describe('createOfflineInboxIntentStore', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-offline-inbox-'));
  });

  afterAll(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('persists, replaces by (deviceId, sessionId), removes, clears device, and clears all', async () => {
    const filePath = path.join(tmpDir, 'owner-a', 'offline-inbox-intents.json');
    const store = createOfflineInboxIntentStore(() => filePath);

    expect(await store.list()).toEqual([]);

    const snooze = {
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      kind: 'snooze' as const,
      snoozedUntil: '2026-11-27T09:00:00.000Z',
      createdAt: '2026-11-26T10:00:00.000Z',
      basedOnActivityAt: '2026-11-26T09:50:00.000Z',
      basedOnUserSendAt: '2026-11-26T09:50:00.000Z',
      sessionTitle: 'Release notes',
    };
    await store.upsert(snooze);
    await store.upsert({
      deviceId: 'dev-2',
      sessionId: 'sess-2',
      kind: 'complete' as const,
      createdAt: '2026-11-26T10:01:00.000Z',
      basedOnActivityAt: '2026-11-26T09:00:00.000Z',
      basedOnUserSendAt: null,
    });

    const complete = {
      deviceId: 'dev-1',
      sessionId: 'sess-1',
      kind: 'complete' as const,
      createdAt: '2026-11-26T10:05:00.000Z',
      basedOnActivityAt: '2026-11-26T09:50:00.000Z',
      basedOnUserSendAt: '2026-11-26T09:50:00.000Z',
    };
    const afterReplace = await store.upsert(complete);
    expect(afterReplace).toHaveLength(2);
    expect(afterReplace.find((i) => i.sessionId === 'sess-1')?.kind).toBe('complete');

    const reopened = createOfflineInboxIntentStore(() => filePath);
    expect(await reopened.list()).toHaveLength(2);

    const afterRemove = await reopened.remove('dev-1', 'sess-1');
    expect(afterRemove.map((i) => i.sessionId)).toEqual(['sess-2']);

    const afterClearDevice = await reopened.clearDevice('dev-2');
    expect(afterClearDevice).toEqual([]);

    await reopened.upsert(snooze);
    await reopened.clearAll();
    expect(await reopened.list()).toEqual([]);
  });

  it('preserves queued actions at capacity and still allows replacement', async () => {
    const filePath = path.join(tmpDir, 'full-queue.json');
    const store = createOfflineInboxIntentStore(() => filePath);
    const archive = {
      deviceId: 'dev-1',
      sessionId: 'sess-0',
      kind: 'archive',
      createdAt: '2026-11-26T10:00:00.000Z',
    };
    const intents = Array.from({ length: MAX_OFFLINE_INBOX_INTENTS }, (_, index) => ({
      ...archive,
      sessionId: `sess-${index}`,
    }));
    await fsp.writeFile(filePath, JSON.stringify({ schemaVersion: 1, intents }));
    const before = await store.list();

    await expect(
      store.upsert({ ...archive, sessionId: 'overflow', createdAt: '2026-11-27T10:00:00.000Z' }),
    ).rejects.toThrow('Offline inbox intent queue is full');
    expect(await store.list()).toEqual(before);

    const updated = await store.upsert({ ...archive, kind: 'complete' });
    expect(updated).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);
    expect(updated.find((intent) => intent.sessionId === archive.sessionId)?.kind).toBe('complete');
  });

  it('rejects malformed payloads with INVALID_PARAMS', async () => {
    const filePath = path.join(tmpDir, 'owner-b', 'offline-inbox-intents.json');
    const store = createOfflineInboxIntentStore(() => filePath);

    await expect(
      store.upsert({ deviceId: '', sessionId: 'sess-1', kind: 'complete', createdAt: '2026-11-26T10:00:00.000Z' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      store.upsert({
        deviceId: 'dev-1',
        sessionId: 'sess-1',
        kind: 'snooze',
        snoozedUntil: 'bad-date',
        createdAt: '2026-11-26T10:00:00.000Z',
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(store.remove('', 'sess-1')).rejects.toThrow(/INVALID_PARAMS/);
    await expect(store.clearDevice('   ')).rejects.toThrow(/INVALID_PARAMS/);
  });
});
