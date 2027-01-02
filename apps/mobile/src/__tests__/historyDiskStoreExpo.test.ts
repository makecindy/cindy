import { startStallWork } from '@/debug/stallWork';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sha256 = async (text: string) => createHash('sha256').update(text).digest('hex');

const state = vi.hoisted(() => ({
  files: new Map<string, string>(),
  failMove: false,
  failWrite: false,
  nativeExclude: vi.fn(async (_uri: string) => true) as null | ReturnType<typeof vi.fn>,
}));
const createDirectory = vi.hoisted(() => vi.fn());
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) =>
    name === 'CindyHistoryStorage' && state.nativeExclude
      ? { excludeFromBackup: state.nativeExclude }
      : null,
}));
vi.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(parent: string, name: string) { this.uri = `${parent}/${name}`; }
    create() { createDirectory(); }
    get exists() { return [...state.files.keys()].some(key => key.startsWith(`${this.uri}/`)); }
    list() { return [...state.files.keys()].filter(key => key.startsWith(`${this.uri}/`)).map(key => new File(key)); }
  }
  class File {
    uri: string;
    constructor(parent: Directory | string, name?: string) {
      this.uri = name ? `${typeof parent === 'string' ? parent : parent.uri}/${name}` : String(parent);
    }
    get exists() { return state.files.has(this.uri); }
    get name() { return this.uri.split('/').at(-1)!; }
    text() { return Promise.resolve(state.files.get(this.uri)); }
    delete() { state.files.delete(this.uri); }
    moveSync(destination: File) {
      if (state.failMove) throw new Error('move failed');
      state.files.set(destination.uri, state.files.get(this.uri)!);
      state.files.delete(this.uri);
      this.uri = destination.uri;
    }
  }
  return { Directory, File, Paths: { cache: 'file:///cache', document: 'file:///documents' } };
});
const writeAsStringAsync = vi.hoisted(() => vi.fn());
vi.mock('expo-file-system/legacy', () => ({
  writeAsStringAsync: async (uri: string, text: string) => {
    writeAsStringAsync(uri, text);
    state.files.set(uri, text);
    if (state.failWrite) throw new Error('write failed');
  },
}));
import { createHistoryDiskIO } from '../session/historyDiskStoreExpo';
import { HistoryDiskStore } from '../session/historyDiskStore';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { observeCrashWork } from '../debug/androidCrashWork';

beforeEach(() => {
  state.files.clear();
  state.failMove = false;
  state.failWrite = false;
  state.nativeExclude = vi.fn(async () => true);
  createDirectory.mockClear();
  writeAsStringAsync.mockClear();
});
describe('Expo history disk IO', () => {
  it('keeps writes and original disk errors independent of a failing diagnostic clock', async () => {
    const io = createHistoryDiskIO();
    observeCrashWork(() => undefined);
    const work = startStallWork(() => performance.now());
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => { throw new Error('clock unavailable'); });
    try {
      await io.write('view-clock.json', 'first');
      expect(await io.read('view-clock.json')).toBe('first');
      expect(work.take()).toBeUndefined();
      state.failWrite = true;
      await expect(io.write('view-clock.json', 'second')).rejects.toThrow('write failed');
      expect(await io.read('view-clock.json')).toBe('first');
      expect([...state.files.keys()].some(path => path.endsWith('.tmp'))).toBe(false);
    } finally {
      work.stop();
      clock.mockRestore();
      observeCrashWork();
    }
  });

  it('preserves queued writes and disk failures when the diagnostic observer throws', async () => {
    const notify = vi.fn(() => { throw new Error('diagnostics unavailable'); });
    observeCrashWork(notify);
    try {
      const io = createHistoryDiskIO();
      const store = new HistoryDiskStore(io, sha256);
      expect(await Promise.all([
        store.write('task', 'first', () => true),
        store.write('task', 'second', () => true),
      ])).toEqual([true, true]);
      expect(await store.read('task', () => true)).toBe('second');
      expect(notify).toHaveBeenCalled();
      state.failWrite = true;
      await expect(io.write('view-failed.json', 'failed')).rejects.toThrow('write failed');
      expect([...state.files.keys()].some(path => path.endsWith('.tmp'))).toBe(false);
      state.failWrite = false;
      expect(await store.write('task', 'recovered', () => true)).toBe(true);
      expect(await store.read('task', () => true)).toBe('recovered');
    } finally {
      observeCrashWork();
    }
  });
  it('enumerates missing and existing primary/legacy directories without creating anything', async () => {
    const io = createHistoryDiskIO('session-messages-v1');
    expect(await io.files()).toEqual([]);
    state.files.set('file:///cache/session-messages-v1/a.json', 'old');
    expect(await io.files()).toEqual(['a.json']);
    expect(await io.read('a.json')).toBe('old');
    expect(createDirectory).not.toHaveBeenCalled();
  });
  it('writes snapshots to persistent document storage and cleans superseded legacy cache files', async () => {
    const io = createHistoryDiskIO();
    state.files.set('file:///cache/history-views-v1/view-a.json', 'legacy');
    expect(await io.read('view-a.json')).toBe('legacy');
    await io.write('view-a.json', 'updated');
    expect(state.files.get('file:///documents/history-views-v1/view-a.json')).toBe('updated');
    expect(state.files.has('file:///cache/history-views-v1/view-a.json')).toBe(false);
    expect(await io.read('view-a.json')).toBe('updated');
  });
  it('reads a legacy hit before the backup probe finishes, then promotes unchanged history and its index', async () => {
    const cached = 'file:///cache/history-views-v1/';
    const persistent = 'file:///documents/history-views-v1/';
    const body = '{"cached":true}';
    state.files.set(cached + 'view-a.json', body);
    state.files.set(cached + 'index.json', JSON.stringify({ task: {
      file: 'view-a.json', bytes: body.length, accessed: Date.now(),
    } }));
    let allowBackupExclusion!: (excluded: boolean) => void;
    const exclusion = new Promise<boolean>(resolve => { allowBackupExclusion = resolve; });
    const io = createHistoryDiskIO('history-views-v1', { excludeFromBackup: () => exclusion });
    const store = new HistoryDiskStore(io, sha256);
    expect(await store.read('task', () => true)).toBe(body);
    expect(state.files.has(persistent + 'view-a.json')).toBe(false);
    allowBackupExclusion(true);
    expect(await store.write('task', body, () => true)).toBe(true);
    expect(state.files.get(persistent + 'view-a.json')).toBe(body);
    expect(state.files.has(cached + 'view-a.json')).toBe(false);
    const reopened = new HistoryDiskStore(io, sha256);
    expect(await reopened.read('task', () => true)).toBe(body);
  });
  it('removes files from both document and legacy cache directories', async () => {
    const io = createHistoryDiskIO('chat-history-v1');
    state.files.set('file:///documents/chat-history-v1/room.json', 'doc');
    state.files.set('file:///cache/chat-history-v1/room.json', 'legacy');
    await io.remove('room.json');
    expect(state.files.size).toBe(0);
    expect(await io.read('room.json')).toBeNull();
  });
  it('keeps committed snapshots and the index after moving the staging file', async () => {
    const io = createHistoryDiskIO();
    await io.write('view-a.json', 'first');
    await io.write('view-a.json', 'updated');
    await io.write('index.json', '{}');
    expect(await io.read('view-a.json')).toBe('updated');
    expect(await io.read('index.json')).toBe('{}');
    expect(state.files.size).toBe(2);
    expect([...state.files.keys()].every(key => key.startsWith('file:///documents/'))).toBe(true);
    expect([...state.files.keys()].some(key => key.endsWith('.tmp'))).toBe(false);
  });
  it.each(['failMove', 'failWrite'] as const)('cleans staging files after %s without deleting the previous snapshot', async failure => {
    const io = createHistoryDiskIO();
    await io.write('view-a.json', 'original');
    state[failure] = true;
    await expect(io.write('view-a.json', 'replacement')).rejects.toThrow();
    expect(await io.read('view-a.json')).toBe('original');
    expect(state.files.size).toBe(1);
  });
  it('writes strictly to Paths.cache when storage is cache so unbounded stores stay out of Documents', async () => {
    const io = createHistoryDiskIO('session-messages-v1', { storage: 'cache' });
    await io.write('entry.json', 'cached');
    expect(state.files.get('file:///cache/session-messages-v1/entry.json')).toBe('cached');
    expect([...state.files.keys()].some(key => key.startsWith('file:///documents/'))).toBe(false);
    expect(state.nativeExclude).not.toHaveBeenCalled();
    expect(await io.read('entry.json')).toBe('cached');
    expect(await io.files()).toEqual(['entry.json']);
    await io.remove('entry.json');
    expect(state.files.size).toBe(0);
  });
  it('stays on Paths.cache when native backup exclusion is absent (old binary OTA) or fails, guaranteeing zero backup exposure', async () => {
    state.nativeExclude = null;
    const oldBinaryIo = createHistoryDiskIO('history-views-v1', { storage: 'document' });
    await oldBinaryIo.write('view-old.json', 'cached-only');
    expect(state.files.get('file:///cache/history-views-v1/view-old.json')).toBe('cached-only');
    expect([...state.files.keys()].some(key => key.startsWith('file:///documents/'))).toBe(false);
    expect(await oldBinaryIo.read('view-old.json')).toBe('cached-only');

    const refusingIo = createHistoryDiskIO('history-views-v1', {
      storage: 'document',
      excludeFromBackup: async () => false,
    });
    await refusingIo.write('view-refused.json', 'still-cache');
    expect(state.files.get('file:///cache/history-views-v1/view-refused.json')).toBe('still-cache');
    expect([...state.files.keys()].some(key => key.startsWith('file:///documents/'))).toBe(false);

    const throwingIo = createHistoryDiskIO('history-views-v1', {
      storage: 'document',
      excludeFromBackup: async () => { throw new Error('fs busy'); },
    });
    await throwingIo.write('view-err.json', 'err-cache');
    expect(state.files.get('file:///cache/history-views-v1/view-err.json')).toBe('err-cache');
    expect([...state.files.keys()].some(key => key.startsWith('file:///documents/'))).toBe(false);
  });
  it('clears stale Documents shadow files on cache fallback writes and logs storage layer selection once', async () => {
    const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
    try {
      state.files.set('file:///documents/history-views-v1/index.json', '{"old":"stale"}');
      const excludeSpy = vi.fn(async () => false);
      const fallbackIo = createHistoryDiskIO('history-views-v1', {
        storage: 'document',
        excludeFromBackup: excludeSpy,
      });
      await fallbackIo.write('index.json', '{"new":"fresh"}');
      await fallbackIo.write('view-1.json', 'payload');
      expect(excludeSpy).toHaveBeenCalledTimes(1);
      expect(state.files.has('file:///documents/history-views-v1/index.json')).toBe(false);
      expect(state.files.get('file:///cache/history-views-v1/index.json')).toBe('{"new":"fresh"}');
      expect(await fallbackIo.read('index.json')).toBe('{"new":"fresh"}');

      const layerLogs = logs.filter(l => l.args[0] === 'history disk storage layer');
      expect(layerLogs).toHaveLength(1);
      expect(layerLogs[0].args[1]).toEqual({
        dir: 'history-views-v1',
        layer: 'cache',
        reason: 'exclude-refused',
      });
    } finally {
      setMobileDebugSink(undefined);
    }
  });
  it('checks both document and legacy cache layers in exists() and supports HistoryDiskStore peek()/has() across both layers', async () => {
    const { HistoryDiskStore } = await import('../session/historyDiskStore');
    const io = createHistoryDiskIO('history-views-v1', { storage: 'document' });
    state.files.set('file:///cache/history-views-v1/view-legacy.json', 'legacy-body');
    state.files.set('file:///documents/history-views-v1/view-doc.json', 'doc-body');
    state.files.set('file:///documents/history-views-v1/index.json', JSON.stringify({
      legacyKey: { file: 'view-legacy.json', bytes: 11, accessed: 1 },
      docKey: { file: 'view-doc.json', bytes: 8, accessed: 2 },
    }));

    expect(await io.exists('view-doc.json')).toBe(true);
    expect(await io.exists('view-legacy.json')).toBe(true);
    expect(await io.exists('view-missing.json')).toBe(false);

    const store = new HistoryDiskStore(io, sha256);
    expect(store.peek('docKey')).toBeNull();
    await store.warm();
    expect(store.peek('docKey')).toBe(true);
    expect(store.peek('legacyKey')).toBe(true);
    expect(store.peek('missingKey')).toBe(false);
    expect(await store.has('docKey', () => true)).toBe(true);
    expect(await store.has('legacyKey', () => true)).toBe(true);
    expect(await store.has('missingKey', () => true)).toBe(false);
  });
  it('skips redundant disk writes when writing identical content while target still exists', async () => {
    const io = createHistoryDiskIO('session-messages-v1', { storage: 'cache' });
    await io.write('entry.json', '{"items":[1,2]}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(1);

    await io.write('entry.json', '{"items":[1,2]}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(1);

    await io.write('entry.json', '{"items":[1,2,3]}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(2);

    state.files.delete('file:///cache/session-messages-v1/entry.json');
    await io.write('entry.json', '{"items":[1,2,3]}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(3);

    await io.remove('entry.json');
    await io.write('entry.json', '{"items":[1,2,3]}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(4);
  });
  it('writes every time for a store that already skips unchanged content itself', async () => {
    const io = createHistoryDiskIO('chat-history-v1', { storage: 'cache', skipIdenticalWrites: false });
    await io.write('room.json', '{"version":1}');
    await io.write('room.json', '{"version":1}');
    expect(writeAsStringAsync).toHaveBeenCalledTimes(2);
    expect(await io.read('room.json')).toBe('{"version":1}');
  });
});

it('counts synchronous file operations but excludes time in the asynchronous write', async () => {
  let now = 0;
  const io = createHistoryDiskIO();
  const work = startStallWork(() => ++now);
  writeAsStringAsync.mockImplementationOnce(() => { now += 5000; });
  try {
    await io.write('view-timing.json', 'text');
    expect(await io.files()).toContain('view-timing.json');
    expect(await io.read('view-timing.json')).toBe('text');
    const elapsed = work.take()?.history_fs;
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(5000);
  } finally {
    work.stop();
  }
});
