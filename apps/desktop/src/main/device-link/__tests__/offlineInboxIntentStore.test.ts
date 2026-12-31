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

  async function seedCorruptStoreWithBackups(dir: string, filePath: string) {
    await fsp.mkdir(dir, { recursive: true });
    for (let index = 0; index < 4; index += 1) {
      await fsp.writeFile(`${filePath}.corrupt-000${index}.bak`, `old-${index}`);
    }
    await fsp.writeFile(filePath, '{broken');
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

  it('logs throttled read failures with a controlled code and recovery', async () => {
    const { dir, filePath, store } = makeStore('read-failure-log');
    await fsp.mkdir(dir, { recursive: true });
    const original = JSON.stringify({ schemaVersion: 1, intents: [makeIntent()] });
    await fsp.writeFile(filePath, original);
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw Object.assign(new Error(`read failed at ${filePath} secret-account secret-inbox`), { code: 'EBUSY' });
    });
    warn.mockClear();
    info.mockClear();
    try {
      await expect(store.upsert(makeIntent('dev-2', 'sess-2')))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.remove('dev-1', 'sess-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.clearDevice('dev-1'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(warn).toHaveBeenCalledExactlyOnceWith('offline inbox intent read failed code=EBUSY stage=read');
      const logged = warn.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(filePath);
      expect(logged).not.toContain('secret-account');
      expect(logged).not.toContain('secret-inbox');
      expect(await fsp.readFile(filePath, 'utf8')).toBe(original);
      expect(info).not.toHaveBeenCalled();
    } finally {
      reader.mockRestore();
    }
    expect(await store.list()).toHaveLength(1);
    expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent read recovered');
  });

  it('maps unlisted error codes to UNKNOWN while preserving allowlisted business codes', async () => {
    const unknown = makeStore('unlisted-code');
    await fsp.mkdir(unknown.dir, { recursive: true });
    await fsp.writeFile(unknown.filePath, JSON.stringify({ schemaVersion: 1, intents: [makeIntent()] }));
    warn.mockClear();
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw Object.assign(new Error('secret code detail'), { code: 'SECRET_CODE' });
    });
    try {
      await expect(unknown.store.upsert(makeIntent())).rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(warn).toHaveBeenCalledExactlyOnceWith('offline inbox intent read failed code=UNKNOWN stage=read');
      expect(warn.mock.calls.flat().map(String).join('\n')).not.toContain('SECRET_CODE');
    } finally {
      reader.mockRestore();
    }

    const atomic = makeStore('atomic-code');
    await fsp.mkdir(atomic.dir, { recursive: true });
    await fsp.writeFile(`${atomic.filePath}.bak`, JSON.stringify({ schemaVersion: 1, intents: [makeIntent()] }));
    warn.mockClear();
    const restoreReader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw new atomicFile.AtomicBackupUnrecoverableError(atomic.filePath);
    });
    try {
      await expect(atomic.store.upsert(makeIntent())).rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(warn).toHaveBeenCalledExactlyOnceWith('offline inbox intent read failed code=ATOMIC_BACKUP_UNRECOVERABLE stage=read');
    } finally {
      restoreReader.mockRestore();
    }
  });

  it('throttles and recovers each path and stage independently', async () => {
    const dirA = path.join(tmpDir, 'alternating-a');
    const dirB = path.join(tmpDir, 'alternating-b');
    const fileA = path.join(dirA, 'offline-inbox-intents.json');
    const fileB = path.join(dirB, 'offline-inbox-intents.json');
    await fsp.mkdir(dirA, { recursive: true });
    await fsp.mkdir(dirB, { recursive: true });
    let current = fileA;
    const failPaths = new Set([fileA, fileB]);
    const store = createOfflineInboxIntentStore(() => current);
    const originalRead = atomicFile.readAtomicFileSync;
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation((inputPath, options) => {
      if (failPaths.has(String(inputPath))) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return originalRead(inputPath, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      current = fileA;
      await expect(store.upsert(makeIntent('dev-a', 'sess-a'))).rejects.toThrow('[INTERNAL]');
      current = fileB;
      await expect(store.upsert(makeIntent('dev-b', 'sess-b'))).rejects.toThrow('[INTERNAL]');
      current = fileA;
      await expect(store.upsert(makeIntent('dev-a', 'sess-a'))).rejects.toThrow('[INTERNAL]');
      current = fileB;
      await expect(store.upsert(makeIntent('dev-b', 'sess-b'))).rejects.toThrow('[INTERNAL]');
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        'offline inbox intent read failed code=EBUSY stage=read',
        'offline inbox intent read failed code=EBUSY stage=read',
      ]);
      expect(info).not.toHaveBeenCalled();

      failPaths.delete(fileA);
      current = fileA;
      await store.upsert(makeIntent('dev-a', 'sess-a'));
      expect(info.mock.calls.map((call) => String(call[0]))).toEqual([
        'offline inbox intent read recovered',
      ]);

      current = fileB;
      await expect(store.upsert(makeIntent('dev-b', 'sess-b'))).rejects.toThrow('[INTERNAL]');
      expect(warn).toHaveBeenCalledTimes(2);

      failPaths.delete(fileB);
      current = fileB;
      await store.upsert(makeIntent('dev-b', 'sess-b'));
      expect(info.mock.calls.map((call) => String(call[0]))).toEqual([
        'offline inbox intent read recovered',
        'offline inbox intent read recovered',
      ]);
    } finally {
      reader.mockRestore();
    }
  });

  it('evicts the oldest tracked failure path once the bound is exceeded', async () => {
    const paths = Array.from({ length: 65 }, (_, index) => (
      path.join(tmpDir, `bound-${index}`, 'offline-inbox-intents.json')
    ));
    let current = paths[0]!;
    const store = createOfflineInboxIntentStore(() => current);
    const reader = vi.spyOn(atomicFile, 'readAtomicFileSync').mockImplementation(() => {
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    });
    warn.mockClear();
    try {
      for (const filePath of paths) {
        current = filePath;
        await expect(store.upsert(makeIntent())).rejects.toThrow('[INTERNAL]');
      }
      expect(warn).toHaveBeenCalledTimes(65);
      current = paths[0]!;
      await expect(store.upsert(makeIntent())).rejects.toThrow('[INTERNAL]');
      expect(warn).toHaveBeenCalledTimes(66);
      current = paths[2]!;
      await expect(store.upsert(makeIntent())).rejects.toThrow('[INTERNAL]');
      expect(warn).toHaveBeenCalledTimes(66);
    } finally {
      reader.mockRestore();
    }
  });

  it('records a collision code after eight duplicate backup names and leaves files untouched', async () => {
    const { dir, filePath, store } = makeStore('corrupt-backup-collision');
    await fsp.mkdir(dir, { recursive: true });
    const original = Buffer.from('{broken', 'utf8');
    await fsp.writeFile(filePath, original);
    const existingName = 'offline-inbox-intents.json.corrupt-existing.bak';
    await fsp.writeFile(path.join(dir, existingName), 'keep-existing');
    warn.mockClear();
    info.mockClear();
    const copier = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
    });
    try {
      await expect(store.upsert(makeIntent()))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(copier).toHaveBeenCalledTimes(8);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'offline inbox intent corrupt backup failed code=CORRUPT_BACKUP_NAME_COLLISION stage=backup',
      );
      expect(await fsp.readFile(filePath)).toEqual(original);
      expect(corruptBackups(dir)).toEqual([existingName]);
      expect(await fsp.readFile(path.join(dir, existingName), 'utf8')).toBe('keep-existing');
      await expect(store.upsert(makeIntent()))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(copier).toHaveBeenCalledTimes(16);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    } finally {
      copier.mockRestore();
    }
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

  it.each([
    ['EACCES', 'permission denied'],
    ['ENOSPC', 'no space left'],
  ])('logs a single throttled backup failure for %s without paths and leaves the corrupt file unchanged', async (code, description) => {
    const { dir, filePath, store } = makeStore(`corrupt-backup-log-${code}`);
    await fsp.mkdir(dir, { recursive: true });
    const original = Buffer.from('{broken', 'utf8');
    await fsp.writeFile(filePath, original);
    const errno = [...getSystemErrorMap()].find(([, [name]]) => name === code)?.[0];
    warn.mockClear();
    info.mockClear();
    const copier = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw Object.assign(new Error(`${description} at ${filePath} secret-account secret-inbox`), { code, errno });
    });
    try {
      await expect(store.upsert(makeIntent()))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      await expect(store.upsert(makeIntent()))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(warn).toHaveBeenCalledExactlyOnceWith(`offline inbox intent corrupt backup failed code=${code} stage=backup`);
      const logged = warn.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(filePath);
      expect(logged).not.toContain('secret-account');
      expect(logged).not.toContain('secret-inbox');
      expect(await fsp.readFile(filePath)).toEqual(original);
      expect(corruptBackups(dir)).toEqual([]);
      expect(info).not.toHaveBeenCalled();
    } finally {
      copier.mockRestore();
    }
    expect(await store.upsert(makeIntent())).toHaveLength(1);
    expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent corrupt backup recovered');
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

  it('lets remove shrink an oversized parseable store that stays over budget', async () => {
    const { dir, filePath, store } = makeStore('oversize-remove-over-budget');
    await fsp.mkdir(dir, { recursive: true });
    const raw = makeOversizeStore('dev-large', MAX_OFFLINE_INBOX_INTENTS);
    const before = Buffer.byteLength(raw, 'utf8');
    expect(before).toBeGreaterThan(256 * 1024);
    await fsp.writeFile(filePath, raw);
    expect(await store.list()).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);

    const afterOne = await store.remove('dev-large', 'sess-0000');
    expect(afterOne).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 1);
    const persistedOne = await fsp.readFile(filePath, 'utf8');
    expect(Buffer.byteLength(persistedOne, 'utf8')).toBeLessThan(before);
    expect(persistedOne).not.toContain('"sess-0000"');
    expect(Buffer.byteLength(persistedOne, 'utf8')).toBeGreaterThan(256 * 1024);

    const afterTwo = await store.remove('dev-large', 'sess-0001');
    expect(afterTwo).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 2);
    const persistedTwo = await fsp.readFile(filePath, 'utf8');
    expect(Buffer.byteLength(persistedTwo, 'utf8')).toBeLessThan(Buffer.byteLength(persistedOne, 'utf8'));
    expect(persistedTwo).not.toContain('"sess-0001"');
    expect(await store.list()).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 2);
  });

  it('lets clearDevice shrink an oversized parseable store while other devices keep it over budget', async () => {
    const { dir, filePath, store } = makeStore('oversize-clear-device-over-budget');
    await fsp.mkdir(dir, { recursive: true });
    const raw = makeOversizeStore('dev-large', MAX_OFFLINE_INBOX_INTENTS);
    const parsed = JSON.parse(raw) as { intents: Array<{ deviceId: string }> };
    for (const intent of parsed.intents.slice(0, 5)) intent.deviceId = 'dev-clear';
    const seeded = JSON.stringify(parsed);
    const before = Buffer.byteLength(seeded, 'utf8');
    expect(before).toBeGreaterThan(256 * 1024);
    await fsp.writeFile(filePath, seeded);
    expect(await store.list()).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);

    const after = await store.clearDevice('dev-clear');
    expect(after).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 5);
    const persisted = await fsp.readFile(filePath, 'utf8');
    expect(Buffer.byteLength(persisted, 'utf8')).toBeLessThan(before);
    expect(Buffer.byteLength(persisted, 'utf8')).toBeGreaterThan(256 * 1024);
    expect(persisted).not.toContain('dev-clear');
    expect(await store.list()).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 5);
  });

  it('keeps an oversized store intact when a size-reducing deletion write fails and allows retry', async () => {
    const { dir, filePath, store } = makeStore('oversize-remove-write-failure');
    await fsp.mkdir(dir, { recursive: true });
    const raw = makeOversizeStore('dev-large', MAX_OFFLINE_INBOX_INTENTS);
    await fsp.writeFile(filePath, raw);
    const errno = [...getSystemErrorMap()].find(([, [code]]) => code === 'ENOSPC')?.[0];
    const writeFile = fs.writeFileSync;
    const writer = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (typeof target === 'number') {
        if (typeof data === 'string') fs.writeSync(target, data.slice(0, 64));
        throw Object.assign(new Error('no space left'), { errno });
      }
      return writeFile(target, data, options);
    });
    try {
      await expect(store.remove('dev-large', 'sess-0000'))
        .rejects.toThrow('[INTERNAL] Failed to persist offline inbox intents');
      expect(await fsp.readFile(filePath, 'utf8')).toBe(raw);
      expect(fs.readdirSync(dir)).toEqual(['offline-inbox-intents.json']);
      expect(await store.list()).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);
    } finally {
      writer.mockRestore();
    }
    const after = await store.remove('dev-large', 'sess-0000');
    expect(after).toHaveLength(MAX_OFFLINE_INBOX_INTENTS - 1);
    expect(await fsp.readFile(filePath, 'utf8')).not.toContain('"sess-0000"');
  });

  it('does not rewrite an oversized store when a deletion matches nothing', async () => {
    const { dir, filePath, store } = makeStore('oversize-missing-delete');
    await fsp.mkdir(dir, { recursive: true });
    const raw = makeOversizeStore('dev-large', MAX_OFFLINE_INBOX_INTENTS);
    await fsp.writeFile(filePath, raw);
    const writer = vi.spyOn(atomicFile, 'atomicWriteFileSync');
    try {
      expect(await store.remove('dev-large', 'sess-missing')).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);
      expect(await store.clearDevice('dev-missing')).toHaveLength(MAX_OFFLINE_INBOX_INTENTS);
      expect(writer).not.toHaveBeenCalled();
      expect(await fsp.readFile(filePath, 'utf8')).toBe(raw);
    } finally {
      writer.mockRestore();
    }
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

  it('logs redacted cleanup failures with a controlled code without rejecting clearAll', async () => {
    const { dir, filePath, store } = makeStore('cleanup-failure');
    await fsp.mkdir(dir, { recursive: true });
    const target = `${filePath}.corrupt-1.bak`;
    await fsp.writeFile(target, 'keep');
    const originalRm = fsp.rm.bind(fsp);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (file, options) => {
      if (String(file) === target) {
        throw Object.assign(new Error(`EPERM ${target} secret-account secret-inbox`), { code: 'EPERM' });
      }
      return originalRm(file as string, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      await expect(store.clearAll()).resolves.toBeUndefined();
      expect(fs.existsSync(target)).toBe(true);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent cleanup failed code=EPERM path=...${path.sep}cleanup-failure${path.sep}${path.basename(target)}`,
      );
      const message = String(warn.mock.calls.at(-1)?.[0] ?? '');
      expect(message).not.toContain(tmpDir);
      expect(message).not.toContain('secret-account');
      expect(message).not.toContain('secret-inbox');
      expect(info).not.toHaveBeenCalled();
    } finally {
      rm.mockRestore();
    }
  });

  it('logs controlled codes for clearAll scan failures without rejecting', async () => {
    const { dir, store } = makeStore('cleanup-scan-failure');
    await fsp.mkdir(dir, { recursive: true });
    const readdir = vi.spyOn(fsp, 'readdir').mockImplementation(async () => {
      throw Object.assign(new Error(`EACCES ${dir} secret-account secret-inbox`), { code: 'EACCES' });
    });
    warn.mockClear();
    info.mockClear();
    try {
      await expect(store.clearAll()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent cleanup scan failed code=EACCES path=...${path.sep}${path.basename(tmpDir)}${path.sep}cleanup-scan-failure`,
      );
      const message = String(warn.mock.calls.at(-1)?.[0] ?? '');
      expect(message).not.toContain(tmpDir);
      expect(message).not.toContain('secret-account');
      expect(message).not.toContain('secret-inbox');
      expect(info).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
  });

  it('logs controlled codes for corrupt backup scan failures without leaking raw errors', async () => {
    const { dir, filePath, store } = makeStore('backup-scan-failure');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(filePath, '{broken');
    const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error(`EACCES ${dir} secret-account secret-inbox`), { code: 'EACCES' });
    });
    warn.mockClear();
    info.mockClear();
    try {
      expect(await store.upsert(makeIntent())).toHaveLength(1);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent backup scan failed code=EACCES path=...${path.sep}${path.basename(tmpDir)}${path.sep}backup-scan-failure`,
      );
      const message = String(warn.mock.calls.at(-1)?.[0] ?? '');
      expect(message).not.toContain(tmpDir);
      expect(message).not.toContain('secret-account');
      expect(message).not.toContain('secret-inbox');
      expect(info).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
  });

  it('throttles corrupt backup scan failures and records recovery before a new failure', async () => {
    const { dir, filePath, store } = makeStore('backup-scan-throttle');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(filePath, '{broken');
    warn.mockClear();
    info.mockClear();
    let readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error(`EACCES ${dir} secret-account`), { code: 'EACCES' });
    });
    try {
      await store.upsert(makeIntent('dev-1', 'sess-1'));
      await fsp.writeFile(filePath, '{broken-again');
      await store.upsert(makeIntent('dev-2', 'sess-2'));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent backup scan failed code=EACCES path=...${path.sep}${path.basename(tmpDir)}${path.sep}backup-scan-throttle`,
      );
      expect(info).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
    await fsp.writeFile(filePath, '{broken-recovered');
    await store.upsert(makeIntent('dev-3', 'sess-3'));
    expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent backup scan recovered');
    expect(warn).toHaveBeenCalledTimes(1);
    readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error(`EBUSY ${dir} secret-account`), { code: 'EBUSY' });
    });
    try {
      await fsp.writeFile(filePath, '{broken-after-recovery');
      await store.upsert(makeIntent('dev-4', 'sess-4'));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        `offline inbox intent backup scan failed code=EBUSY path=...${path.sep}${path.basename(tmpDir)}${path.sep}backup-scan-throttle`,
      );
      expect(info).toHaveBeenCalledTimes(1);
    } finally {
      readdir.mockRestore();
    }
  });

  it('logs controlled codes for prune cleanup failures, throttles repeats, and records recovery', async () => {
    const { dir, filePath, store } = makeStore('prune-cleanup-log');
    await seedCorruptStoreWithBackups(dir, filePath);
    const oldest = `${filePath}.corrupt-0000.bak`;
    const second = `${filePath}.corrupt-0001.bak`;
    let failPath: string | null = oldest;
    let failCode = 'EPERM';
    const originalRmSync = fs.rmSync.bind(fs);
    const rmSync = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (failPath !== null && String(file) === failPath) {
        throw Object.assign(new Error(`cleanup failed ${filePath} secret-account secret-inbox`), { code: failCode });
      }
      return originalRmSync(file as fs.PathLike, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      await store.upsert(makeIntent('dev-1', 'sess-1'));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent backup cleanup failed code=EPERM path=...${path.sep}prune-cleanup-log${path.sep}${path.basename(oldest)}`,
      );
      expect(fs.existsSync(oldest)).toBe(true);
      expect(fs.existsSync(second)).toBe(false);
      expect(info).not.toHaveBeenCalled();
      const logged = warn.mock.calls.flat().map(String).join('\n');
      expect(logged).not.toContain(tmpDir);
      expect(logged).not.toContain('secret-account');
      expect(logged).not.toContain('secret-inbox');

      failCode = 'EACCES';
      await fsp.writeFile(filePath, '{broken-again');
      await store.upsert(makeIntent('dev-2', 'sess-2'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();

      failPath = null;
      await fsp.writeFile(filePath, '{broken-recovered');
      await store.upsert(makeIntent('dev-3', 'sess-3'));
      expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent backup cleanup recovered');
      expect(fs.existsSync(oldest)).toBe(false);

      const nextOldest = path.join(dir, corruptBackups(dir).sort()[0]!);
      failPath = nextOldest;
      failCode = 'EACCES';
      await fsp.writeFile(filePath, '{broken-after-recovery');
      await store.upsert(makeIntent('dev-4', 'sess-4'));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        `offline inbox intent backup cleanup failed code=EACCES path=...${path.sep}prune-cleanup-log${path.sep}${path.basename(nextOldest)}`,
      );
      expect(info).toHaveBeenCalledTimes(1);
    } finally {
      rmSync.mockRestore();
    }
  });

  it('throttles prune cleanup per store file and only logs recovery after every excess backup is deleted', async () => {
    const { dir, filePath, store } = makeStore('prune-per-file');
    await seedCorruptStoreWithBackups(dir, filePath);
    const oldest = `${filePath}.corrupt-0000.bak`;
    const second = `${filePath}.corrupt-0001.bak`;
    let failPaths = new Set([oldest, second]);
    let failCode = 'EPERM';
    const originalRmSync = fs.rmSync.bind(fs);
    const rmSync = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (failPaths.has(String(file))) {
        throw Object.assign(new Error(`cleanup failed ${filePath} secret-account secret-inbox`), { code: failCode });
      }
      return originalRmSync(file as fs.PathLike, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      await store.upsert(makeIntent('dev-1', 'sess-1'));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent backup cleanup failed code=EPERM path=...${path.sep}prune-per-file${path.sep}${path.basename(oldest)}`,
      );
      expect(fs.existsSync(oldest)).toBe(true);
      expect(fs.existsSync(second)).toBe(true);
      expect(info).not.toHaveBeenCalled();

      failPaths = new Set([second]);
      failCode = 'EACCES';
      await fsp.writeFile(filePath, '{broken-partial');
      await store.upsert(makeIntent('dev-2', 'sess-2'));
      expect(fs.existsSync(oldest)).toBe(false);
      expect(fs.existsSync(second)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();

      failPaths = new Set();
      await fsp.writeFile(filePath, '{broken-all-deleted');
      await store.upsert(makeIntent('dev-3', 'sess-3'));
      expect(fs.existsSync(second)).toBe(false);
      expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent backup cleanup recovered');
      expect(warn).toHaveBeenCalledTimes(1);

      const nextOldest = path.join(dir, corruptBackups(dir).sort()[0]!);
      failPaths = new Set([nextOldest]);
      failCode = 'EACCES';
      await fsp.writeFile(filePath, '{broken-again');
      await store.upsert(makeIntent('dev-4', 'sess-4'));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        `offline inbox intent backup cleanup failed code=EACCES path=...${path.sep}prune-per-file${path.sep}${path.basename(nextOldest)}`,
      );
      expect(info).toHaveBeenCalledTimes(1);

      failPaths = new Set();
      const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        throw Object.assign(new Error(`EACCES ${dir} secret-account`), { code: 'EACCES' });
      });
      try {
        await fsp.writeFile(filePath, '{broken-scan-fails');
        await store.upsert(makeIntent('dev-5', 'sess-5'));
        expect(warn).toHaveBeenCalledTimes(3);
        expect(warn.mock.calls.at(-1)?.[0]).toBe(
          `offline inbox intent backup scan failed code=EACCES path=...${path.sep}${path.basename(tmpDir)}${path.sep}prune-per-file`,
        );
        expect(info).toHaveBeenCalledTimes(1);
        const logged = warn.mock.calls.flat().map(String).join('\n');
        expect(logged).not.toContain(tmpDir);
        expect(logged).not.toContain('secret-account');
        expect(logged).not.toContain('secret-inbox');
      } finally {
        readdir.mockRestore();
      }
    } finally {
      rmSync.mockRestore();
    }
  });

  it('throttles clearAll scan failures per directory and records recovery after a successful scan', async () => {
    const { dir, store } = makeStore('clear-scan-throttle');
    await fsp.mkdir(dir, { recursive: true });
    warn.mockClear();
    info.mockClear();
    const failing = (code: string) => vi.spyOn(fsp, 'readdir').mockImplementation(async () => {
      throw Object.assign(new Error('scan failed'), { code });
    });
    let readdir = failing('EACCES');
    try {
      await store.clearAll();
      await store.clearAll();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent cleanup scan failed code=EACCES path=...${path.sep}${path.basename(tmpDir)}${path.sep}clear-scan-throttle`,
      );
      expect(info).not.toHaveBeenCalled();
      readdir.mockRestore();
      readdir = failing('ENOENT');
      await store.clearAll();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
    await store.clearAll();
    await store.clearAll();
    expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent cleanup scan recovered');
    readdir = failing('EBUSY');
    try {
      await store.clearAll();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        `offline inbox intent cleanup scan failed code=EBUSY path=...${path.sep}${path.basename(tmpDir)}${path.sep}clear-scan-throttle`,
      );
    } finally {
      readdir.mockRestore();
    }
  });

  it('throttles clearAll delete failures per main file and recovers only after a complete success', async () => {
    const { dir, filePath, store } = makeStore('clear-delete-throttle');
    await fsp.mkdir(dir, { recursive: true });
    const target = `${filePath}.bak`;
    await fsp.writeFile(target, 'keep');
    const originalRm = fsp.rm.bind(fsp);
    let failTarget: string | null = target;
    let failCode = 'EPERM';
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (file, options) => {
      if (failTarget !== null && String(file) === failTarget) {
        throw Object.assign(new Error('delete failed'), { code: failCode });
      }
      return originalRm(file as string, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      await store.clearAll();
      await store.clearAll();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `offline inbox intent cleanup failed code=EPERM path=...${path.sep}clear-delete-throttle${path.sep}${path.basename(target)}`,
      );
      expect(info).not.toHaveBeenCalled();
      failTarget = null;
      await store.clearAll();
      await store.clearAll();
      expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent cleanup recovered');
      failTarget = filePath;
      failCode = 'EACCES';
      await store.clearAll();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        `offline inbox intent cleanup failed code=EACCES path=...${path.sep}clear-delete-throttle${path.sep}${path.basename(filePath)}`,
      );
      const readdir = vi.spyOn(fsp, 'readdir').mockImplementation(async () => {
        throw Object.assign(new Error('scan failed'), { code: 'EACCES' });
      });
      try {
        failTarget = null;
        await store.clearAll();
        expect(info).toHaveBeenCalledTimes(1);
      } finally {
        readdir.mockRestore();
      }
      await store.clearAll();
      expect(info).toHaveBeenCalledTimes(3);
      expect(info).toHaveBeenCalledWith('offline inbox intent cleanup scan recovered');
      expect(info).toHaveBeenCalledWith('offline inbox intent cleanup recovered');
    } finally {
      rm.mockRestore();
    }
  });

  it('logs one clearAll warning for multiple failed deletes and recovers only after all succeed', async () => {
    const { dir, filePath, store } = makeStore('clear-multi-delete');
    await fsp.mkdir(dir, { recursive: true });
    const second = `${filePath}.corrupt-1.bak`;
    await fsp.writeFile(filePath, 'main');
    await fsp.writeFile(`${filePath}.bak`, 'backup');
    await fsp.writeFile(second, 'keep');
    const failed = new Set([filePath, `${filePath}.bak`, second]);
    const originalRm = fsp.rm.bind(fsp);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (file, options) => {
      if (failed.has(String(file))) {
        throw Object.assign(new Error('delete failed'), { code: 'EPERM' });
      }
      return originalRm(file as string, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      await store.clearAll();
      expect(warn).toHaveBeenCalledTimes(1);
      failed.delete(filePath);
      failed.delete(`${filePath}.bak`);
      await store.clearAll();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
      failed.clear();
      await store.clearAll();
      await store.clearAll();
      expect(info).toHaveBeenCalledExactlyOnceWith('offline inbox intent cleanup recovered');
    } finally {
      rm.mockRestore();
    }
  });

  it('evicts the oldest tracked prune failure path once the bound is exceeded', async () => {
    const dirs = Array.from({ length: 65 }, (_, index) => path.join(tmpDir, `prune-bound-${index}`));
    const paths = dirs.map((dir) => path.join(dir, 'offline-inbox-intents.json'));
    const oldestPaths = new Set(paths.map((filePath) => `${filePath}.corrupt-0000.bak`));
    await Promise.all(dirs.map(async (dir, index) => {
      await seedCorruptStoreWithBackups(dir, paths[index]!);
    }));
    let current = paths[0]!;
    const store = createOfflineInboxIntentStore(() => current);
    const originalRmSync = fs.rmSync.bind(fs);
    const rmSync = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (oldestPaths.has(String(file))) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return originalRmSync(file as fs.PathLike, options);
    });
    warn.mockClear();
    info.mockClear();
    try {
      for (const filePath of paths) {
        current = filePath;
        await fsp.writeFile(filePath, '{broken');
        await expect(store.upsert(makeIntent())).resolves.toHaveLength(1);
      }
      expect(warn).toHaveBeenCalledTimes(65);
      current = paths[0]!;
      await fsp.writeFile(current, '{broken');
      await expect(store.upsert(makeIntent())).resolves.toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(66);
      current = paths[2]!;
      await fsp.writeFile(current, '{broken');
      await expect(store.upsert(makeIntent())).resolves.toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(66);
      expect(info).not.toHaveBeenCalled();
    } finally {
      rmSync.mockRestore();
    }
  });
});
