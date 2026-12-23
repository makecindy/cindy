import { beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
  values: new Map<string, string>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      disk.values.set(key, value);
    }),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import {
  DEFAULT_FILE_BROWSER_PREFS,
  readFileBrowserPrefs,
  readFileBrowserPrefsSync,
  saveFileBrowserPrefs,
} from '@/session/fileBrowserPrefs';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('fileBrowserPrefs', () => {
  beforeEach(() => {
    disk.values.clear();
    vi.clearAllMocks();
  });

  it('keeps a newer save when a slow disk read resolves with older preferences', async () => {
    const workdir = '/work/stale-read-with-stored';
    const slowRead = deferred<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(slowRead.promise);

    const pendingRead = readFileBrowserPrefs(workdir);
    saveFileBrowserPrefs(workdir, { view: 'list', sort: 'size' });
    slowRead.resolve(JSON.stringify({ view: 'grid', sort: 'name' }));

    await expect(pendingRead).resolves.toEqual({ view: 'list', sort: 'size' });
    expect(readFileBrowserPrefsSync(workdir)).toEqual({ view: 'list', sort: 'size' });
    await expect(readFileBrowserPrefs(workdir)).resolves.toEqual({ view: 'list', sort: 'size' });
  });

  it('keeps a newer save when a slow disk read resolves with no stored value', async () => {
    const workdir = '/work/stale-read-empty';
    const slowRead = deferred<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(slowRead.promise);

    const pendingRead = readFileBrowserPrefs(workdir);
    saveFileBrowserPrefs(workdir, { view: 'list', sort: 'mtime' });
    slowRead.resolve(null);

    await expect(pendingRead).resolves.toEqual({ view: 'list', sort: 'mtime' });
    expect(readFileBrowserPrefsSync(workdir)).toEqual({ view: 'list', sort: 'mtime' });
  });

  it('serializes rapid writes for the same workdir so an older write cannot land last', async () => {
    const workdir = '/work/rapid-writes';
    const firstWrite = deferred<void>();
    const written: string[] = [];

    vi.mocked(AsyncStorage.setItem)
      .mockImplementationOnce(async (key, value) => {
        await firstWrite.promise;
        written.push(value);
        disk.values.set(key, value);
      })
      .mockImplementationOnce(async (key, value) => {
        written.push(value);
        disk.values.set(key, value);
      });

    saveFileBrowserPrefs(workdir, { view: 'list', sort: 'name' });
    saveFileBrowserPrefs(workdir, { view: 'list', sort: 'size' });

    await vi.waitFor(() => {
      expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
    firstWrite.resolve();
    await vi.waitFor(() => {
      expect(written).toHaveLength(2);
    });
    expect(JSON.parse(disk.values.get(`xdt.fileBrowserPrefs.v1.${encodeURIComponent(workdir)}`)!)).toEqual({
      view: 'list',
      sort: 'size',
    });
  });

  it('loads stored preferences when unchanged and returns defaults for an empty workdir', async () => {
    const workdir = '/work/normal-load';
    disk.values.set(
      `xdt.fileBrowserPrefs.v1.${encodeURIComponent(workdir)}`,
      JSON.stringify({ view: 'list', sort: 'mtime' }),
    );

    await expect(readFileBrowserPrefs(workdir)).resolves.toEqual({ view: 'list', sort: 'mtime' });
    expect(readFileBrowserPrefsSync(workdir)).toEqual({ view: 'list', sort: 'mtime' });
    await expect(readFileBrowserPrefs('')).resolves.toEqual(DEFAULT_FILE_BROWSER_PREFS);
  });

  it('logs read and write persistence failures instead of silently swallowing them', async () => {
    const events: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      events.push({ level, scope, args });
    });
    try {
      const readErr = new Error('read denied');
      const writeErr = new Error('disk full');
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readErr);
      vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(writeErr);

      await expect(readFileBrowserPrefs('/work/error-read')).resolves.toEqual(DEFAULT_FILE_BROWSER_PREFS);
      saveFileBrowserPrefs('/work/error-write', { view: 'list', sort: 'size' });
      await vi.waitFor(() => {
        expect(events).toHaveLength(2);
      });
      expect(events[0]).toEqual({
        level: 'warn',
        scope: 'files',
        args: ['file browser prefs read failed', readErr],
      });
      expect(events[1]).toEqual({
        level: 'warn',
        scope: 'files',
        args: ['file browser prefs write failed', writeErr],
      });
    } finally {
      setMobileDebugSink(undefined);
    }
  });
});
