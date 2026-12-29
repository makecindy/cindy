import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as appSessionState from '../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import {
  clearRemoteWorkerCompanionCacheForTests,
  readRemoteWorkerCompanion,
  removeRemoteWorkerCompanion,
  saveRemoteWorkerCompanion,
  type StoredRemoteWorkerCompanion,
} from '../orcaRemoteCompanionStore.js';

const loggerWarn = vi.hoisted(() => vi.fn());

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerWarn,
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

const FILE_NAME = 'orca-remote-companions.v1.json';

function makeCompanion(index: number, overrides: Partial<StoredRemoteWorkerCompanion> = {}): StoredRemoteWorkerCompanion {
  return {
    id: `bot-${index}`,
    name: `Companion ${index}`,
    deviceId: `dev-${index % 3}`,
    avatar: '🤖',
    avatarColor: '#2563eb',
    ...overrides,
  };
}

function seedEntries(count: number, prefix = 'proxy'): Record<string, StoredRemoteWorkerCompanion> {
  const entries: Record<string, StoredRemoteWorkerCompanion> = {};
  for (let i = 1; i <= count; i += 1) {
    entries[`${prefix}-${i}`] = makeCompanion(i);
  }
  return entries;
}

function writeV1File(filePath: string, entries: Record<string, StoredRemoteWorkerCompanion>): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const raw = JSON.stringify({ version: 1, entries });
  fs.writeFileSync(filePath, raw, 'utf8');
  return raw;
}

function listTmpFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.includes('.tmp.'));
}

describe('orcaRemoteCompanionStore', () => {
  let prevUserDataDir: string;
  let tempRoot: string;

  beforeEach(() => {
    prevUserDataDir = getUserDataDir();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-orca-companion-store-'));
    configureUserDataDir(tempRoot);
    appSessionState.commitVolatileAppSession('cloud', 'owner-a', true);
    clearRemoteWorkerCompanionCacheForTests();
    loggerWarn.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearRemoteWorkerCompanionCacheForTests();
    configureUserDataDir(prevUserDataDir);
    appSessionState.commitVolatileAppSession('local', null, true);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('recovers all 500 entries after cold EIO without caching empty map or overwriting disk', () => {
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    const originalRaw = writeV1File(filePath, seedEntries(500));

    let failRead = true;
    const origReadFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (failRead && target === filePath) {
        throw Object.assign(new Error('transient eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(() => saveRemoteWorkerCompanion('proxy-501', makeCompanion(501))).not.toThrow();
    expect(() => removeRemoteWorkerCompanion('proxy-1')).not.toThrow();
    expect(origReadFileSync(filePath, 'utf8')).toBe(originalRaw);
    failRead = false;
    expect(fs.readFileSync(filePath, 'utf8')).toBe(originalRaw);

    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));
    expect(readRemoteWorkerCompanion('proxy-1', 'dev-1')).toEqual(makeCompanion(1));
    expect(readRemoteWorkerCompanion('proxy-1', 'wrong-device')).toBeUndefined();
    expect(readRemoteWorkerCompanion('proxy-500')).toEqual(makeCompanion(500));

    saveRemoteWorkerCompanion('proxy-501', makeCompanion(501));
    const afterSave = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      version: number;
      entries: Record<string, StoredRemoteWorkerCompanion>;
    };
    expect(Object.keys(afterSave.entries)).toHaveLength(500);
    expect(afterSave.entries['proxy-1']).toBeUndefined();
    expect(afterSave.entries['proxy-2']).toEqual(makeCompanion(2));
    expect(afterSave.entries['proxy-501']).toEqual(makeCompanion(501));
  });

  it('bypasses warm cache before writes to preserve corrupt, v2, EIO, and newer v1 disk states and allows ENOENT creation', () => {
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    const seed500 = writeV1File(filePath, seedEntries(500));
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));

    const corruptBytes = '{not-valid-json';
    fs.writeFileSync(filePath, corruptBytes, 'utf8');
    saveRemoteWorkerCompanion('proxy-501', makeCompanion(501));
    removeRemoteWorkerCompanion('proxy-1');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(corruptBytes);
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();

    writeV1File(filePath, { 'proxy-repaired': makeCompanion(900) });
    expect(readRemoteWorkerCompanion('proxy-repaired')).toEqual(makeCompanion(900));

    const v2Bytes = JSON.stringify({ version: 2, entries: { 'proxy-v2': makeCompanion(901) } });
    fs.writeFileSync(filePath, v2Bytes, 'utf8');
    saveRemoteWorkerCompanion('proxy-502', makeCompanion(502));
    removeRemoteWorkerCompanion('proxy-repaired');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(v2Bytes);
    expect(readRemoteWorkerCompanion('proxy-repaired')).toBeUndefined();

    fs.writeFileSync(filePath, seed500, 'utf8');
    expect(readRemoteWorkerCompanion('proxy-500')).toEqual(makeCompanion(500));

    let failRead = true;
    const origReadFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (failRead && target === filePath) {
        throw Object.assign(new Error('warm eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    saveRemoteWorkerCompanion('proxy-503', makeCompanion(503));
    removeRemoteWorkerCompanion('proxy-500');
    failRead = false;
    expect(fs.readFileSync(filePath, 'utf8')).toBe(seed500);
    expect(readRemoteWorkerCompanion('proxy-500')).toEqual(makeCompanion(500));

    writeV1File(filePath, { 'proxy-external': makeCompanion(777) });
    saveRemoteWorkerCompanion('proxy-merged', makeCompanion(778));
    const merged = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      entries: Record<string, StoredRemoteWorkerCompanion>;
    };
    expect(Object.keys(merged.entries)).toEqual(['proxy-external', 'proxy-merged']);
    expect(readRemoteWorkerCompanion('proxy-500')).toBeUndefined();
    expect(readRemoteWorkerCompanion('proxy-external')).toEqual(makeCompanion(777));
    expect(readRemoteWorkerCompanion('proxy-merged')).toEqual(makeCompanion(778));

    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    saveRemoteWorkerCompanion('proxy-fresh', makeCompanion(888));
    expect(fs.existsSync(filePath)).toBe(true);
    expect(readRemoteWorkerCompanion('proxy-fresh')).toEqual(makeCompanion(888));
  });

  it('rolls back cache and cleans only owned tmp files on ENOSPC, EBUSY, partial writes, and EEXIST', () => {
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    const dir = path.dirname(filePath);
    const originalRaw = writeV1File(filePath, seedEntries(500));
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));

    const siblingTmp = path.join(dir, 'unrelated.tmp.keep');
    fs.writeFileSync(siblingTmp, 'external-sibling', 'utf8');

    const origWriteFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      if (typeof target === 'number' && typeof data === 'string') {
        origWriteFileSync(target, data.slice(0, 16), 'utf8');
      }
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    }) as typeof fs.writeFileSync);

    expect(() => saveRemoteWorkerCompanion('proxy-501', makeCompanion(501))).not.toThrow();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(originalRaw);
    expect(listTmpFiles(dir)).toEqual(['unrelated.tmp.keep']);
    expect(fs.readFileSync(siblingTmp, 'utf8')).toBe('external-sibling');
    expect(readRemoteWorkerCompanion('proxy-501')).toBeUndefined();
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));

    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(() => saveRemoteWorkerCompanion('proxy-501', makeCompanion(501))).not.toThrow();
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(originalRaw);
    expect(listTmpFiles(dir)).toEqual(['unrelated.tmp.keep']);
    expect(readRemoteWorkerCompanion('proxy-501')).toBeUndefined();
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));

    saveRemoteWorkerCompanion('proxy-501', makeCompanion(501));
    expect(readRemoteWorkerCompanion('proxy-501')).toEqual(makeCompanion(501));
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    const after501Raw = fs.readFileSync(filePath, 'utf8');

    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    });
    expect(() => removeRemoteWorkerCompanion('proxy-2')).not.toThrow();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(after501Raw);
    expect(listTmpFiles(dir)).toEqual(['unrelated.tmp.keep']);
    expect(readRemoteWorkerCompanion('proxy-2')).toEqual(makeCompanion(2));

    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(() => removeRemoteWorkerCompanion('proxy-2')).not.toThrow();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(after501Raw);
    expect(listTmpFiles(dir)).toEqual(['unrelated.tmp.keep']);
    expect(readRemoteWorkerCompanion('proxy-2')).toEqual(makeCompanion(2));

    removeRemoteWorkerCompanion('proxy-2');
    expect(readRemoteWorkerCompanion('proxy-2')).toBeUndefined();

    const fixedNow = 1700000000000;
    const fixedUuid = '00000000-0000-4000-8000-000000000001';
    const collidingTmp = `${filePath}.tmp.${process.pid}.${fixedNow}.${fixedUuid}`;
    fs.writeFileSync(collidingTmp, 'external-owner-content', 'utf8');
    const beforeCollideRaw = fs.readFileSync(filePath, 'utf8');
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(fixedUuid);

    expect(() => saveRemoteWorkerCompanion('proxy-502', makeCompanion(502))).not.toThrow();
    expect(fs.existsSync(collidingTmp)).toBe(true);
    expect(fs.readFileSync(collidingTmp, 'utf8')).toBe('external-owner-content');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(beforeCollideRaw);
    expect(readRemoteWorkerCompanion('proxy-502')).toBeUndefined();
  });

  it('isolates accounts across path unavailability, unknown identity, A-B-A switches, and mid-write invalidation', () => {
    const fileA = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    const compA1 = makeCompanion(1, { name: 'A-disk-1', deviceId: 'dev-a' });
    const compA2 = makeCompanion(2, { name: 'A-disk-2', deviceId: 'dev-a' });
    const compTempA = makeCompanion(3, { name: 'A-temp', deviceId: 'dev-a' });
    const compB1 = makeCompanion(4, { name: 'B-disk-1', deviceId: 'dev-b' });
    writeV1File(fileA, { 'shared-proxy': compA1 });

    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compA1);

    let blockPath = true;
    const origOwnerPath = appSessionState.ownerScopedUserDataPath.bind(appSessionState);
    const pathSpy = vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockImplementation((...parts: string[]) => {
      if (blockPath) throw new Error('store path temporarily unavailable');
      return origOwnerPath(...parts);
    });

    expect(readRemoteWorkerCompanion('shared-proxy')).toBeUndefined();
    saveRemoteWorkerCompanion('shared-proxy', compTempA);
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compTempA);

    writeV1File(fileA, { 'shared-proxy': compA2 });
    blockPath = false;
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compA2);

    blockPath = true;
    saveRemoteWorkerCompanion('shared-proxy', compTempA);
    appSessionState.commitVolatileAppSession('cloud', 'owner-b', true);
    expect(readRemoteWorkerCompanion('shared-proxy')).toBeUndefined();

    blockPath = false;
    const fileB = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    const rawB = writeV1File(fileB, { 'shared-proxy': compB1 });
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compB1);

    const compA3 = makeCompanion(5, { name: 'A-disk-3', deviceId: 'dev-a' });
    writeV1File(fileA, { 'shared-proxy': compA3 });
    appSessionState.commitVolatileAppSession('cloud', 'owner-a', true);
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compA3);

    const scopeSpy = vi.spyOn(appSessionState, 'activeOwnerScopeKey').mockImplementation(() => {
      throw new Error('owner identity unknown');
    });
    saveRemoteWorkerCompanion('shared-proxy', makeCompanion(6, { name: 'unknown-scope' }));
    expect(readRemoteWorkerCompanion('shared-proxy')).toBeUndefined();
    scopeSpy.mockRestore();
    pathSpy.mockRestore();

    const rawABeforeInvalidation = fs.readFileSync(fileA, 'utf8');
    const origWriteFileSync = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      const result = (origWriteFileSync as (...args: unknown[]) => unknown)(target, data, ...rest);
      appSessionState.commitVolatileAppSession('cloud', 'owner-b', true);
      return result;
    }) as typeof fs.writeFileSync);

    saveRemoteWorkerCompanion('shared-proxy', makeCompanion(7, { name: 'stale-A-write', deviceId: 'dev-a' }));
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawABeforeInvalidation);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(rawB);
    expect(listTmpFiles(path.dirname(fileA))).toEqual([]);
    expect(listTmpFiles(path.dirname(fileB))).toEqual([]);
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compB1);

    let releaseBoundary: (() => void) | null = null;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      const result = (origWriteFileSync as (...args: unknown[]) => unknown)(target, data, ...rest);
      releaseBoundary = appSessionState.beginAppSessionBoundary();
      releaseBoundary();
      return result;
    }) as typeof fs.writeFileSync);

    saveRemoteWorkerCompanion('shared-proxy', makeCompanion(8, { name: 'invalidated-B-write', deviceId: 'dev-b' }));
    expect(fs.readFileSync(fileB, 'utf8')).toBe(rawB);
    expect(listTmpFiles(path.dirname(fileB))).toEqual([]);
    expect(readRemoteWorkerCompanion('shared-proxy')).toEqual(compB1);
  });

  it('throttles repeated unreadable-store warnings while still retrying every read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{not-json', 'utf8');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    for (let i = 0; i < 20; i += 1) {
      expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    }
    expect(readSpy).toHaveBeenCalledTimes(20);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenLastCalledWith('remote worker companion store is unreadable', { code: 'INVALID_JSON' });

    vi.advanceTimersByTime(29_999);
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(2);
  });

  it('clears read throttling after a successful re-read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{not-json', 'utf8');

    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(1);

    writeV1File(filePath, { 'proxy-1': makeCompanion(1) });
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));

    const releaseBoundary = appSessionState.beginAppSessionBoundary();
    releaseBoundary();
    fs.writeFileSync(filePath, JSON.stringify({ version: 2, entries: {} }), 'utf8');
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(2);
    expect(loggerWarn).toHaveBeenLastCalledWith('remote worker companion store is unreadable', { code: 'UNSUPPORTED_VERSION' });
  });

  it('tracks separate warning phases and logs only whitelisted error codes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    writeV1File(filePath, { 'proxy-1': makeCompanion(1) });
    const origReadFileSync = fs.readFileSync.bind(fs);

    let thrown: unknown = Object.assign(new Error('io failure'), { code: 'EIO' });
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (target === filePath) throw thrown;
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenLastCalledWith('failed to read remote worker companion store', { code: 'EIO' });

    readSpy.mockRestore();
    fs.writeFileSync(filePath, '{not-json', 'utf8');
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(2);
    expect(loggerWarn).toHaveBeenLastCalledWith('remote worker companion store is unreadable', { code: 'INVALID_JSON' });

    vi.advanceTimersByTime(30_000);
    thrown = Object.assign(new Error('nonstandard failure'), { code: 'CUSTOM_FAILURE' });
    const readSpy2 = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (target === filePath) throw thrown;
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(3);
    expect(loggerWarn).toHaveBeenLastCalledWith('failed to read remote worker companion store', { code: 'UNKNOWN' });
    readSpy2.mockRestore();
  });

  it('keeps results unchanged when reading the error code throws', () => {
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    writeV1File(filePath, { 'proxy-1': makeCompanion(1) });
    const errorWithThrowingCode = new Error('broken error');
    Object.defineProperty(errorWithThrowingCode, 'code', {
      get() {
        throw new Error('code lookup failed');
      },
    });
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      throw errorWithThrowingCode;
    }) as typeof fs.readFileSync);

    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenLastCalledWith('failed to read remote worker companion store', { code: 'UNKNOWN' });
  });

  it('does not propagate errors thrown while writing warnings', () => {
    const filePath = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    writeV1File(filePath, { 'proxy-1': makeCompanion(1) });
    loggerWarn.mockImplementation(() => {
      throw new Error('warn failed');
    });

    fs.writeFileSync(filePath, '{not-json', 'utf8');
    expect(readRemoteWorkerCompanion('proxy-1')).toBeUndefined();
    expect(() => saveRemoteWorkerCompanion('proxy-501', makeCompanion(501))).not.toThrow();
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{not-json');

    const raw = writeV1File(filePath, { 'proxy-1': makeCompanion(1) });
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    });
    expect(() => saveRemoteWorkerCompanion('proxy-502', makeCompanion(502))).not.toThrow();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(raw);
    expect(readRemoteWorkerCompanion('proxy-1')).toEqual(makeCompanion(1));
  });
});
