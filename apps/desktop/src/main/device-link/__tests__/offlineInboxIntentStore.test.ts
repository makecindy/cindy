import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_OFFLINE_INBOX_INTENTS } from '@cindy/maker-shared/offline-inbox-intent';
import * as atomicFile from '../../utils/atomicWriteFile';
import { createOfflineInboxIntentStore } from '../offlineInboxIntentStore';

const { info, warn } = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../logger.js', async (importOriginal) => {
  const logger = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...logger, createLogger: (scope: string) => scope === 'device-link:offline-inbox'
      ? { ...logger.createLogger(scope), info, warn }
      : logger.createLogger(scope),
  };
});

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

  it('logs write failure and recovery once each and keeps a missing queue quiet', async () => {
    const filePath = path.join(tmpDir, 'offline-inbox', 'intents.json');
    const store = createOfflineInboxIntentStore(() => filePath);
    warn.mockClear();
    info.mockClear();
    expect(await store.list()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    const queued = {
      deviceId: 'dev-1', sessionId: 'sess-1', kind: 'complete', createdAt: '2026-11-26T10:00:00.000Z',
    };
    const errno = [...getSystemErrorMap()].find(([, [code]]) => code === 'ENOSPC')?.[0];
    const writer = vi.spyOn(atomicFile, 'atomicWriteFileSync').mockImplementation(() => {
      throw Object.assign(new Error(`no space left at ${filePath}\nprivate write details`), { errno });
    });
    try {
      await expect(store.upsert(queued)).rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.upsert(queued)).rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent write failed code=ENOSPC path=...${path.sep}offline-inbox${path.sep}intents.json`,
      );
      expect(info).not.toHaveBeenCalled();
    } finally {
      writer.mockRestore();
    }
    await store.upsert(queued);
    await store.upsert(queued);
    expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent write recovered');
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

  function makeStore(name: string) {
    const dir = path.join(tmpDir, name);
    const filePath = path.join(dir, 'offline-inbox-intents.json');
    return { dir, filePath, store: createOfflineInboxIntentStore(() => filePath) };
  }

  function makeIntent(deviceId = 'dev-1', sessionId = 'sess-1') {
    return {
      deviceId,
      sessionId,
      kind: 'complete' as const,
      createdAt: '2026-11-26T10:00:00.000Z',
      basedOnActivityAt: null,
      basedOnUserSendAt: null,
    };
  }

  function corruptBackups(dir: string) {
    return fs.readdirSync(dir).filter((name) => name.startsWith('offline-inbox-intents.json.corrupt-'));
  }

  function makeOversizeStore(deviceId: string, count = MAX_OFFLINE_INBOX_INTENTS) {
    const cjk = '字'.repeat(200);
    const intents = Array.from({ length: count }, (_, index) => ({
      ...makeIntent(deviceId, `sess-${String(index).padStart(4, '0')}`),
      sessionTitle: cjk,
      deviceName: cjk,
      expectedCompletionToken: 't'.repeat(128),
    }));
    return JSON.stringify({ schemaVersion: 1, intents });
  }

  it('fails all write entry points on read errors without writing and succeeds after recovery', async () => {
    const { dir, filePath, store } = makeStore('read-failure');
    await fsp.mkdir(dir, { recursive: true });
    await store.upsert(makeIntent('dev-1', 'sess-1'));
    const bytes = await fsp.readFile(filePath);
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    });
    try {
      expect(await store.list()).toEqual([]);
      await expect(store.upsert(makeIntent('dev-2', 'sess-2')))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.remove('dev-1', 'sess-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.clearDevice('dev-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(await fsp.readFile(filePath)).toEqual(bytes);
      expect(corruptBackups(dir)).toEqual([]);
    } finally {
      reader.mockRestore();
    }
    expect(await store.upsert(makeIntent('dev-2', 'sess-2'))).toHaveLength(2);
    expect(await store.remove('dev-1', 'sess-1')).toHaveLength(1);
    expect(await store.clearDevice('dev-2')).toEqual([]);
  });

  it('treats backup restore failures as read failures for all write entry points', async () => {
    const { dir, filePath, store } = makeStore('restore-failure');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(`${filePath}.bak`, JSON.stringify({ schemaVersion: 1, intents: [makeIntent()] }));
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw new atomicFile.AtomicBackupUnrecoverableError(filePath);
    });
    try {
      await expect(store.upsert(makeIntent('dev-2', 'sess-2')))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.remove('dev-1', 'sess-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.clearDevice('dev-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(await fsp.readFile(`${filePath}.bak`, 'utf8')).toContain('dev-1');
      expect(await fsp.readFile(filePath, 'utf8').catch(() => 'missing')).toBe('missing');
      expect(corruptBackups(dir)).toEqual([]);
    } finally {
      reader.mockRestore();
    }
    expect(await store.upsert(makeIntent('dev-2', 'sess-2'))).toHaveLength(2);
  });

  it('reads and merges stores written by a higher schema version without refusing writes', async () => {
    const { dir, filePath, store } = makeStore('higher-version');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      filePath,
      JSON.stringify({ schemaVersion: 2, intents: [makeIntent('dev-old', 'sess-old')] }),
    );
    expect(await store.list()).toEqual([expect.objectContaining({ deviceId: 'dev-old' })]);
    const merged = await store.upsert(makeIntent('dev-new', 'sess-new'));
    expect(merged.map((intent) => intent.deviceId).sort()).toEqual(['dev-new', 'dev-old']);
    expect(corruptBackups(dir)).toEqual([]);
  });

  it('treats an empty store file as an empty queue without a corrupt backup', async () => {
    const { dir, filePath, store } = makeStore('empty-file');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(filePath, '');
    expect(await store.list()).toEqual([]);
    const saved = await store.upsert(makeIntent());
    expect(saved).toHaveLength(1);
    expect(corruptBackups(dir)).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });

  const corruptPayloads = [
    { name: 'bad-json', content: '{"schemaVersion":1,' },
    { name: 'array-root', content: '[]' },
    { name: 'intents-not-array', content: '{"schemaVersion":1,"intents":{}}' },
  ];

  for (const payload of corruptPayloads) {
    it(`backs up corrupt stores and rebuilds with only the new action (${payload.name})`, async () => {
      const { dir, filePath, store } = makeStore(`corrupt-upsert-${payload.name}`);
      await fsp.mkdir(dir, { recursive: true });
      const original = Buffer.from(payload.content, 'utf8');
      await fsp.writeFile(filePath, original);
      expect(await store.list()).toEqual([]);
      const result = await store.upsert(makeIntent('dev-new', 'sess-new'));
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ deviceId: 'dev-new', sessionId: 'sess-new' });
      const backups = corruptBackups(dir);
      expect(backups).toHaveLength(1);
      expect(await fsp.readFile(path.join(dir, backups[0]))).toEqual(original);
      const stored = JSON.parse(await fsp.readFile(filePath, 'utf8')) as { intents: unknown[] };
      expect(stored.intents).toHaveLength(1);
      expect(stored.intents[0]).toMatchObject({ deviceId: 'dev-new', sessionId: 'sess-new' });
    });

    it(`leaves corrupt stores untouched on remove and clearDevice (${payload.name})`, async () => {
      const { dir, filePath, store } = makeStore(`corrupt-no-write-${payload.name}`);
      await fsp.mkdir(dir, { recursive: true });
      const original = Buffer.from(payload.content, 'utf8');
      await fsp.writeFile(filePath, original);
      expect(await store.remove('dev-1', 'sess-1')).toEqual([]);
      expect(await store.clearDevice('dev-1')).toEqual([]);
      expect(await fsp.readFile(filePath)).toEqual(original);
      expect(corruptBackups(dir)).toEqual([]);
    });
  }

  it('keeps corrupt main in place and does not restore old actions when rebuild write fails', async () => {
    const { dir, filePath, store } = makeStore('corrupt-old-bak-fails');
    await fsp.mkdir(dir, { recursive: true });
    const corrupt = Buffer.from('{broken', 'utf8');
    await fsp.writeFile(filePath, corrupt);
    await fsp.writeFile(
      `${filePath}.bak`,
      JSON.stringify({ schemaVersion: 1, intents: [makeIntent('dev-old', 'sess-old')] }),
    );
    const writer = vi.spyOn(atomicFile, 'atomicWriteFileSync').mockImplementation(() => {
      throw new Error('write failed');
    });
    try {
      await expect(store.upsert(makeIntent('dev-new', 'sess-new')))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(await fsp.readFile(filePath)).toEqual(corrupt);
      expect(await store.list()).toEqual([]);
      const backups = corruptBackups(dir);
      expect(backups).toHaveLength(1);
      expect(await fsp.readFile(path.join(dir, backups[0]))).toEqual(corrupt);
    } finally {
      writer.mockRestore();
    }
    const rebuilt = await store.upsert(makeIntent('dev-new', 'sess-new'));
    expect(rebuilt.map((intent) => intent.deviceId)).toEqual(['dev-new']);
    expect(await store.list()).toEqual([expect.objectContaining({ deviceId: 'dev-new' })]);
  });

  it('reports backup failure and leaves corrupt file unchanged without writing new content', async () => {
    const { dir, filePath, store } = makeStore('corrupt-backup-fails');
    await fsp.mkdir(dir, { recursive: true });
    const original = Buffer.from('{broken', 'utf8');
    await fsp.writeFile(filePath, original);
    const copier = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    try {
      await expect(store.upsert(makeIntent()))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(await fsp.readFile(filePath)).toEqual(original);
      expect(corruptBackups(dir)).toEqual([]);
    } finally {
      copier.mockRestore();
    }
    expect(await store.upsert(makeIntent())).toHaveLength(1);
  });

  it('lists oversized parseable stores and lets clearDevice shrink them while upsert still enforces the budget', async () => {
    const { dir, filePath, store } = makeStore('oversize-valid');
    await fsp.mkdir(dir, { recursive: true });
    const raw = makeOversizeStore('dev-large', MAX_OFFLINE_INBOX_INTENTS - 1);
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(256 * 1024);
    await fsp.writeFile(filePath, raw);
    const listed = await store.list();
    expect(listed).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 1);
    expect(listed[0]?.deviceId).toBe('dev-large');
    const before = await fsp.readFile(filePath);
    await expect(store.upsert(makeIntent('dev-extra', 'sess-extra')))
      .rejects.toThrow('[INVALID_PARAMS] Offline inbox intent store exceeds size budget');
    expect(await fsp.readFile(filePath)).toEqual(before);
    expect(corruptBackups(dir)).toEqual([]);
    expect(await store.clearDevice('dev-large')).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it('lets remove shrink an oversized parseable store', async () => {
    const { dir, filePath, store } = makeStore('oversize-remove');
    await fsp.mkdir(dir, { recursive: true });
    const payload = JSON.stringify({
      schemaVersion: 1,
      intents: [makeIntent('dev-1', 'sess-1'), makeIntent('dev-2', 'sess-2')],
    });
    await fsp.writeFile(filePath, `${' '.repeat(300 * 1024)}${payload}`);
    expect(await store.list()).toHaveLength(2);
    const after = await store.remove('dev-1', 'sess-1');
    expect(after.map((intent) => intent.deviceId)).toEqual(['dev-2']);
    expect((await store.list()).map((intent) => intent.deviceId)).toEqual(['dev-2']);
  });

  it('caps corrupt backup retention and keeps the newest backups', async () => {
    const { dir, filePath, store } = makeStore('corrupt-cap');
    await fsp.mkdir(dir, { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      await fsp.writeFile(filePath, `{broken-${index}`);
      await store.upsert(makeIntent('dev-new', `sess-${index}`));
    }
    const backups = corruptBackups(dir);
    expect(backups.length).toBeGreaterThan(0);
    expect(backups.length).toBeLessThanOrEqual(3);
    const contents = await Promise.all(
      backups.map((name) => fsp.readFile(path.join(dir, name), 'utf8')),
    );
    expect(contents).toContain('{broken-4');
  });

  it('clears only current account backups on clearAll without touching other accounts or similar names', async () => {
    const dirA = path.join(tmpDir, 'switch-account-a');
    const dirB = path.join(tmpDir, 'switch-account-b');
    const fileA = path.join(dirA, 'offline-inbox-intents.json');
    const fileB = path.join(dirB, 'offline-inbox-intents.json');
    await fsp.mkdir(dirA, { recursive: true });
    await fsp.mkdir(dirB, { recursive: true });
    const storeA = createOfflineInboxIntentStore(() => fileA);
    const storeB = createOfflineInboxIntentStore(() => fileB);
    await fsp.writeFile(fileA, '{a1');
    await storeA.upsert(makeIntent('dev-a', 'sess-a1'));
    await fsp.writeFile(fileA, '{a2');
    await storeA.upsert(makeIntent('dev-a', 'sess-a2'));
    await fsp.writeFile(fileB, '{b1');
    await storeB.upsert(makeIntent('dev-b', 'sess-b1'));
    await fsp.writeFile(`${fileA}.bak`, 'main-backup');
    const similarA = [
      'offline-inbox-intents.json.corrupt',
      'offline-inbox-intents.json.backup.corrupt-1.bak',
      'offline-inbox-intents.json2.corrupt-1.bak',
      'offline-inbox-intents-copy.json.corrupt-1.bak',
    ];
    for (const name of similarA) {
      await fsp.writeFile(path.join(dirA, name), 'keep');
    }
    expect(corruptBackups(dirA)).toHaveLength(2);
    expect(corruptBackups(dirB)).toHaveLength(1);
    await storeA.clearAll();
    expect(fs.readdirSync(dirA).sort()).toEqual([...similarA].sort());
    expect(corruptBackups(dirB)).toHaveLength(1);
    expect(await storeB.list()).toEqual([expect.objectContaining({ deviceId: 'dev-b' })]);
    expect(await fsp.readFile(fileB, 'utf8')).toContain('dev-b');
  });

  it('logs redacted cleanup failures without rejecting clearAll', async () => {
    const { dir, filePath, store } = makeStore('cleanup-failure');
    await fsp.mkdir(dir, { recursive: true });
    const target = `${filePath}.corrupt-1.bak`;
    await fsp.writeFile(target, 'keep');
    const originalRm = fsp.rm.bind(fsp);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (file) => {
      if (String(file) === target) throw new Error(`EPERM ${target}`);
      return originalRm(file as string);
    });
    warn.mockClear();
    try {
      await expect(store.clearAll()).resolves.toBeUndefined();
      expect(fs.existsSync(target)).toBe(true);
      expect(warn).toHaveBeenCalled();
      const message = String(warn.mock.calls.at(-1)?.[0] ?? '');
      expect(message).toContain('cleanup failed');
      expect(message).not.toContain(tmpDir);
    } finally {
      rm.mockRestore();
    }
  });
});
