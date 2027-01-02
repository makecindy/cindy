import { describe, expect, it, vi } from 'vitest';
import {
  __testing,
  cacheKeyOf,
  createRemoteMediaDiskCache,
  imageMimeFromUrl,
  retainProtectedRemoteMediaFile,
  type RemoteMediaDiskCacheIO,
} from '@/session/remoteMediaDiskCache';

async function settle() {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

function memoryIO(overrides: Partial<RemoteMediaDiskCacheIO> = {}) {
  const files = new Map<string, number>();
  let indexText: string | null = null;
  const io: RemoteMediaDiskCacheIO = {
    ensureDir: vi.fn(),
    readIndexText: vi.fn(async () => indexText),
    writeIndexText: vi.fn((text: string) => {
      indexText = text;
    }),
    fileExists: (name) => files.has(name),
    fileUri: (name) => `file:///cache/remote-media/${name}`,
    deleteFile: vi.fn((name: string) => {
      files.delete(name);
    }),
    download: vi.fn(async (_url: string, name: string) => {
      files.set(name, 1000);
      return 1000;
    }),
    listFiles: () => [...files.keys()],
    ...overrides,
  };
  return { io, files, getIndexText: () => indexText, setIndexText: (t: string | null) => { indexText = t; } };
}

const URL_A = 'xdt-image://cache/a.png';
const URL_B = 'xdt-image://cache/b.png';
const URL_C = 'xdt-image://cache/c.png';

describe('remoteMediaDiskCache', () => {
  it('defers deletion of playing versions until their last consumer releases them', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    const store = (version: string) => cache.store(URL_A, 'file:///movie', 'video/mp4', 1000, version.repeat(64));
    await store('a');
    const old = (await cache.lookup(URL_A))!;
    const release = cache.protect(URL_A, old.uri);
    const releaseShare = cache.protect(URL_A, old.uri);
    await store('b');
    expect((await cache.lookup(URL_A))!.uri).not.toBe(old.uri);
    expect(() => cache.protect(URL_A, old.uri)).toThrow('MEDIA_SOURCE_CHANGED');
    expect(files.size).toBe(2);
    release();
    expect(files.size).toBe(2);
    releaseShare();
    expect(files.size).toBe(1);
    const close = cache.protect(URL_A);
    await cache.remove(URL_A);
    expect(await cache.lookup(URL_A)).toBeNull();
    expect(files.size).toBe(1);
    close();
    expect(files.size).toBe(0);
  });

  it('reclaims only idle videos under pressure and protects mounted players across cache handles', async () => {
    const h = memoryIO();
    let capacity = 10_000;
    const options = { reserveBytes: 500,
      availableBytes: () => capacity - [...h.files.values()].reduce((sum, n) => sum + n, 0),
      canEvict: (mime: string) => mime.startsWith('video/') };
    const cache = createRemoteMediaDiskCache(h.io, options);
    await cache.store(URL_A, 'https://image', 'image/png', 1000);
    await cache.store(URL_B, 'https://playing', 'video/mp4', 1000);
    await cache.store(URL_C, 'https://idle', 'video/mp4', 1000);
    const release = cache.protect(URL_B);
    const releaseSecondPlayer = cache.protect(URL_B);
    const reopened = createRemoteMediaDiskCache(h.io, options);
    capacity = 3500;
    expect(await reopened.prune(1000)).toBe(true);
    expect(await reopened.lookup(URL_A)).not.toBeNull();
    expect(await reopened.lookup(URL_B)).not.toBeNull();
    expect(await reopened.lookup(URL_C)).toBeNull();
    expect(await reopened.prune(2000)).toBe(false);
    release(); release();
    expect(await reopened.prune(2000)).toBe(false);
    releaseSecondPlayer();
    expect(await reopened.prune(2000)).toBe(true);
    expect(await reopened.lookup(URL_B)).toBeNull();
    expect(await reopened.lookup(URL_A)).not.toBeNull();
  });
  it.each([['video/mp4', 'mp4'], ['video/quicktime', 'mov'], ['video/webm', 'webm']])(
    'retains playable filenames for %s through history reopen', async (mimeType, ext) => {
      const { io } = memoryIO();
      const cache = createRemoteMediaDiskCache(io);
      await cache.store('video-history', 'file:///staging/video', mimeType, 1000);
      const reopened = createRemoteMediaDiskCache(io);
      const hit = await reopened.lookup('video-history');
      expect(hit?.uri.endsWith(`.${ext}`)).toBe(true);
      expect(hit).toMatchObject({ mimeType, size: 1000 });
    },
  );
  it('preserves the previous version when replacement storage is unavailable', async () => {
    const h = memoryIO();
    let available = 10_000;
    const cache = createRemoteMediaDiskCache(h.io, { availableBytes: () => available, reserveBytes: 500 });
    await cache.store(URL_A, 'https://old', 'text/html', 1000, 'a'.repeat(64));
    available = 1499;
    expect(await cache.store(URL_A, 'https://new', 'text/html', 1000, 'b'.repeat(64))).toBe(false);
    expect(h.io.download).toHaveBeenCalledTimes(1);
    expect(h.io.deleteFile).not.toHaveBeenCalled();
    expect(await cache.lookup(URL_A)).toMatchObject({ version: 'a'.repeat(64), size: 1000 });
  });
  it('keeps the previous version available until a changed download successfully commits', async () => {
    const { io } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://old', 'application/pdf', 1000, 'a'.repeat(64));
    expect(await cache.lookup(URL_A, 'b'.repeat(64))).toBeNull();
    vi.mocked(io.download).mockResolvedValueOnce(null);
    expect(await cache.store(URL_A, 'https://new', 'application/pdf', 1000, 'b'.repeat(64))).toBe(false);
    expect(await cache.lookup(URL_A)).toMatchObject({ version: 'a'.repeat(64), size: 1000 });
    await cache.store(URL_A, 'https://new', 'application/pdf', 1000, 'b'.repeat(64));
    expect(await cache.lookup(URL_A)).toMatchObject({ version: 'b'.repeat(64), size: 1000 });
  });

  it.each(['download', 'inline'] as const)('keeps a replacement committed during conditional removal (%s)', async (write) => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    const old = 'a'.repeat(64);
    const next = 'b'.repeat(64);
    await cache.store(URL_A, 'file:///old', 'image/png', 1000, old, old);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const replace = async (name: string) => {
      started.resolve();
      await finish.promise;
      files.set(name, 1000);
      return 1000;
    };
    io.download = (_, name) => replace(name);
    io.writeFileBase64 = replace;
    const version = write === 'download' ? next : old;
    const pending = write === 'download'
      ? cache.store(URL_A, 'file:///new', 'image/png', 1000, version, next)
      : cache.storeBytes(URL_A, 'aGVsbG8=', 'image/png', version, next);
    await started.promise;
    const observed = (await cache.lookup(URL_A))!;
    expect(observed.sourceVersion).toBe(old);
    const removal = cache.remove(URL_A, observed);
    finish.resolve();
    expect(await pending).toBe(true);
    await removal;
    const reopened = createRemoteMediaDiskCache(io);
    expect(await reopened.lookup(URL_A, version)).toMatchObject({ sourceVersion: next });
  });

  it.each(['download', 'inline'] as const)('rechecks the same revision after a concurrent %s write', async (write) => {
    const { io, files } = memoryIO();
    const version = 'a'.repeat(64);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const fileSize = vi.fn(async (name: string) => files.get(name) ?? -1);
    io.fileSize = fileSize;
    io.writeFileBase64 = (name, text) => {
      const size = Buffer.from(text, 'base64').length;
      files.set(name, size);
      return size;
    };
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'file:///first', 'image/png', 1000, version);
    if (write === 'download') {
      vi.spyOn(io, 'fileExists').mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return true;
      });
    } else {
      fileSize.mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return -1;
      });
    }
    const retain = vi.fn();
    const pending = cache.lookup(URL_A, version, retain);
    await started.promise;
    const stored = write === 'download'
      ? await cache.store(URL_A, 'file:///second', 'image/png', 1000, version)
      : await cache.storeBytes(URL_A, Buffer.alloc(1000).toString('base64'), 'image/png', version);
    finish.resolve();
    expect(stored).toBe(true);
    const uri = io.fileUri(`${cacheKeyOf(URL_A)}-${version}.png`);
    expect(await pending).toEqual({ uri, version, mimeType: 'image/png', size: 1000 });
    expect(retain).toHaveBeenCalledExactlyOnceWith(uri, expect.any(Function));
  });

  it.each(['replace', 'remove'] as const)('never retains an obsolete file after a concurrent %s', async (action) => {
    const { io } = memoryIO();
    const version = 'a'.repeat(64);
    const next = 'b'.repeat(64);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<number>();
    io.fileSize = vi.fn(async () => 1000).mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    });
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'file:///first', 'image/png', 1000, version);
    const retain = vi.fn();
    const pending = cache.lookup(URL_A, version, retain);
    await started.promise;
    if (action === 'remove') await cache.remove(URL_A);
    else await cache.store(URL_A, 'file:///second', 'image/png', 1000, next);
    finish.resolve(1000);
    expect(await pending).toBeNull();
    expect(retain).not.toHaveBeenCalled();
    if (action === 'replace') expect(await cache.lookup(URL_A, next)).toMatchObject({ version: next });
  });

  it('leaves a replaced revision readable for a file action after the chat lease ends', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    const oldVersion = 'a'.repeat(64);
    await cache.store(URL_A, 'https://old', 'image/png', 1000, oldVersion);
    const oldName = `${cacheKeyOf(URL_A)}-${oldVersion}.png`;
    const oldUri = io.fileUri(oldName);
    const releaseChat = cache.protect(URL_A);
    const releaseAction = retainProtectedRemoteMediaFile(oldUri);
    try {
      expect(releaseAction).toBeTypeOf('function');
      await cache.store(URL_A, 'https://new', 'image/png', 1000, 'b'.repeat(64));
      releaseChat();
      expect(files.has(oldName)).toBe(true);
      releaseAction?.();
      expect(files.has(oldName)).toBe(false);
      expect(retainProtectedRemoteMediaFile(oldUri)).toBeUndefined();
    } finally {
      releaseChat();
      releaseAction?.();
    }
  });
  it.each([true, false])('safely releases a retired revision during a rewrite (success: %s)', async (success) => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    const oldVersion = 'a'.repeat(64);
    const newVersion = 'b'.repeat(64);
    await cache.store(URL_A, 'https://old', 'image/png', 1000, oldVersion);
    const release = cache.protect(URL_A);
    try {
      await cache.store(URL_A, 'https://new', 'image/png', 1000, newVersion);
      const revise = Promise.withResolvers<() => void>();
      const oldFileName = `${cacheKeyOf(URL_A)}-${oldVersion}.png`;
      vi.mocked(io.download).mockImplementationOnce(async (_url, name) => {
        await new Promise<void>((resolve) => revise.resolve(resolve));
        if (!success) return null;
        files.set(name, 1000);
        return 1000;
      });
      const write = cache.store(URL_A, 'https://restored', 'image/png', 1000, oldVersion);
      const finishWrite = await revise.promise;
      release();
      expect(files.has(oldFileName)).toBe(true);
      finishWrite();
      expect(await write).toBe(success);
      expect(files.has(oldFileName)).toBe(success);
      expect(await cache.lookup(URL_A)).toMatchObject({ version: success ? oldVersion : newVersion });
    } finally {
      release();
    }
  });
  it('protects the source of a pending copy while reclaiming other entries', async () => {
    const h = memoryIO();
    let capacity = 10_000;
    const cache = createRemoteMediaDiskCache(h.io, {
      now: () => 1, reserveBytes: 500,
      availableBytes: () => capacity - [...h.files.values()].reduce((sum, n) => sum + n, 0),
    });
    await cache.store(URL_A, 'file:///a', 'text/html', 1000);
    await cache.store(URL_B, 'file:///b', 'text/html', 1000);
    capacity = 2500;
    expect(await cache.prune(1000, URL_A)).toBe(true);
    expect(await cache.lookup(URL_A)).not.toBeNull();
    expect(await cache.lookup(URL_B)).toBeNull();
    expect(await cache.prune(2000, URL_A)).toBe(false);
    expect(await cache.lookup(URL_A)).not.toBeNull();
  });
  it('recreates a removed cache directory on a later write and rejects invalid version paths', async () => {
    const h = memoryIO();
    let directoryExists = false;
    h.io.ensureDir = () => { directoryExists = true; };
    h.io.download = async (_url, name) => {
      if (!directoryExists) return null;
      h.files.set(name, 1000);
      return 1000;
    };
    const cache = createRemoteMediaDiskCache(h.io);
    expect(await cache.store(URL_A, 'file:///a', 'text/html', 1000, '../escape')).toBe(false);
    await cache.store(URL_A, 'file:///a', 'text/html', 1000);
    directoryExists = false; h.files.clear();
    expect(await cache.lookup(URL_A)).toBeNull();
    expect(await cache.store(URL_A, 'file:///a', 'text/html', 1000)).toBe(true);
    expect(await cache.lookup(URL_A)).not.toBeNull();
  });
  it('retains versioned files across restarts and invalidates only a changed source', async () => {
    const h = memoryIO();
    const a = 'a'.repeat(64), b = 'b'.repeat(64);
    const cache = createRemoteMediaDiskCache(h.io);
    await cache.store(URL_A, 'file:///received/a', 'text/html', 1000, a);
    await cache.store(URL_B, 'file:///received/b', 'image/png', 1000, a);
    const restarted = createRemoteMediaDiskCache(h.io, { now: () => Date.now() + 365 * 86400_000 });
    expect(await restarted.lookup(URL_A, a)).toMatchObject({ size: 1000 });
    expect(await restarted.lookup(URL_A, b)).toBeNull();
    expect(await restarted.lookup(URL_B, a)).toMatchObject({ size: 1000 });
    expect(h.io.download).toHaveBeenCalledTimes(2);
  });
  it('cleans the least recently used files only under real disk pressure and persists access order', async () => {
    const h = memoryIO();
    let time = 1, capacity = 10_000;
    const options = { now: () => time++, persistAccess: true, reserveBytes: 500,
      availableBytes: () => capacity - [...h.files.values()].reduce((sum, n) => sum + n, 0) };
    const cache = createRemoteMediaDiskCache(h.io, options);
    vi.useFakeTimers();
    try {
      await cache.store(URL_A, 'file:///a', 'text/html', 1000);
      await cache.store(URL_B, 'file:///b', 'text/html', 1000);
      await cache.lookup(URL_A);
      await vi.advanceTimersByTimeAsync(1_000);
      const restarted = createRemoteMediaDiskCache(h.io, options);
      expect(await restarted.prune()).toBe(true);
      expect(h.io.deleteFile).not.toHaveBeenCalled();
      capacity = 2500;
      expect(await restarted.prune(1000)).toBe(true);
      expect(await restarted.lookup(URL_B)).toBeNull();
      expect(await restarted.lookup(URL_A)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('coalesces access-order writes across repeated hits and keeps them off the hit path', async () => {
    const h = memoryIO();
    let time = 1;
    const cache = createRemoteMediaDiskCache(h.io, { now: () => time++, persistAccess: true });
    vi.useFakeTimers();
    try {
      await cache.store(URL_A, 'file:///a', 'text/html', 1000);
      await cache.store(URL_B, 'file:///b', 'text/html', 1000);
      const writes = vi.mocked(h.io.writeIndexText).mock.calls.length;
      for (let i = 0; i < 5; i += 1) {
        expect(await cache.lookup(i % 2 === 0 ? URL_A : URL_B)).not.toBeNull();
      }
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes);
      await vi.advanceTimersByTimeAsync(999);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      let persisted = __testing.parseIndex(h.getIndexText());
      expect(Object.keys(persisted).sort()).toEqual([cacheKeyOf(URL_A), cacheKeyOf(URL_B)].sort());
      expect(persisted[cacheKeyOf(URL_A)].lastUsedAt).toBeGreaterThan(persisted[cacheKeyOf(URL_B)].lastUsedAt);
      expect(await cache.lookup(URL_B)).not.toBeNull();
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 2);
      persisted = __testing.parseIndex(h.getIndexText());
      expect(persisted[cacheKeyOf(URL_B)].lastUsedAt).toBeGreaterThan(persisted[cacheKeyOf(URL_A)].lastUsedAt);
    } finally {
      vi.useRealTimers();
    }
  });
  it('flushes pending access bumps with the next structural write and drops the deferred one', async () => {
    const h = memoryIO();
    let time = 1;
    const cache = createRemoteMediaDiskCache(h.io, { now: () => time++, persistAccess: true });
    vi.useFakeTimers();
    try {
      await cache.store(URL_A, 'file:///a', 'text/html', 1000);
      await cache.store(URL_B, 'file:///b', 'text/html', 1000);
      const writes = vi.mocked(h.io.writeIndexText).mock.calls.length;
      expect(await cache.lookup(URL_A)).not.toBeNull();
      const bumpedAt = time - 1;
      await cache.remove(URL_B);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      let persisted = __testing.parseIndex(h.getIndexText());
      expect(Object.keys(persisted)).toEqual([cacheKeyOf(URL_A)]);
      expect(persisted[cacheKeyOf(URL_A)].lastUsedAt).toBe(bumpedAt);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      expect(await cache.lookup(URL_A)).not.toBeNull();
      const rebumpedAt = time - 1;
      await cache.store(URL_C, 'file:///c', 'text/html', 1000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 2);
      persisted = __testing.parseIndex(h.getIndexText());
      expect(Object.keys(persisted).sort()).toEqual([cacheKeyOf(URL_A), cacheKeyOf(URL_C)].sort());
      expect(persisted[cacheKeyOf(URL_A)].lastUsedAt).toBe(rebumpedAt);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps a budget eviction decided after a deferred hit durable across a restart', async () => {
    const h = memoryIO();
    let time = 1;
    const options = { maxBytes: 2500, now: () => time++, persistAccess: true };
    const cache = createRemoteMediaDiskCache(h.io, options);
    vi.useFakeTimers();
    try {
      await cache.store(URL_A, 'file:///a', 'text/html', 1000);
      await cache.store(URL_B, 'file:///b', 'text/html', 1000);
      const writes = vi.mocked(h.io.writeIndexText).mock.calls.length;
      expect(await cache.lookup(URL_A)).not.toBeNull();
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes);
      expect(await cache.store(URL_C, 'file:///c', 'text/html', 1000)).toBe(true);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(writes + 1);
      const restarted = createRemoteMediaDiskCache(h.io, options);
      expect(Object.keys(__testing.parseIndex(h.getIndexText())).sort())
        .toEqual([cacheKeyOf(URL_A), cacheKeyOf(URL_C)].sort());
      expect(h.files.has(`${cacheKeyOf(URL_B)}.html`)).toBe(false);
      expect(await restarted.lookup(URL_B)).toBeNull();
      expect(await restarted.lookup(URL_A)).not.toBeNull();
      expect(await restarted.lookup(URL_C)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('returns a hit while its access flush is in flight and never starts a second index write beside it', async () => {
    const h = memoryIO();
    const inFlight: Array<{ text: string; land: () => void }> = [];
    h.io.writeIndexText = vi.fn((text: string) => new Promise<void>((land) => {
      inFlight.push({ text, land });
    }));
    const cache = createRemoteMediaDiskCache(h.io, { persistAccess: true });
    const land = async () => {
      const write = inFlight.shift()!;
      h.setIndexText(write.text);
      write.land();
      await settle();
    };
    vi.useFakeTimers();
    try {
      const storingA = cache.store(URL_A, 'file:///a', 'text/html', 1000);
      await settle();
      expect(inFlight).toHaveLength(1);
      await land();
      await expect(storingA).resolves.toBe(true);
      const hitting = cache.lookup(URL_A);
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(inFlight).toHaveLength(1);
      let returned = false;
      void hitting.then(() => { returned = true; }, () => undefined);
      await settle();
      expect(returned).toBe(true);
      const storingB = cache.store(URL_B, 'file:///b', 'text/html', 1000);
      await settle();
      expect(inFlight).toHaveLength(1);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(2);
      await land();
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(3);
      await land();
      expect(inFlight).toHaveLength(0);
      expect(await Promise.all([hitting, storingB])).toEqual([expect.objectContaining({ size: 1000 }), true]);
      expect(Object.keys(__testing.parseIndex(h.getIndexText())).sort())
        .toEqual([cacheKeyOf(URL_A), cacheKeyOf(URL_B)].sort());
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps writing the index after a deferred access write fails', async () => {
    const h = memoryIO();
    let time = 1;
    const cache = createRemoteMediaDiskCache(h.io, { now: () => time++, persistAccess: true });
    vi.useFakeTimers();
    try {
      await cache.store(URL_A, 'file:///a', 'text/html', 1000);
      const stored = h.getIndexText();
      expect(await cache.lookup(URL_A)).not.toBeNull();
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(1);
      const bumpedAt = time - 1;
      vi.mocked(h.io.writeIndexText).mockRejectedValueOnce(new Error('disk full'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(2);
      expect(h.getIndexText()).toBe(stored);
      await cache.store(URL_B, 'file:///b', 'text/html', 1000);
      expect(h.io.writeIndexText).toHaveBeenCalledTimes(3);
      const persisted = __testing.parseIndex(h.getIndexText());
      expect(Object.keys(persisted).sort()).toEqual([cacheKeyOf(URL_A), cacheKeyOf(URL_B)].sort());
      expect(persisted[cacheKeyOf(URL_A)].lastUsedAt).toBe(bumpedAt);
    } finally {
      vi.useRealTimers();
    }
  });
  it('treats truncated bytes as a miss and cannot claim space freed when deletion fails', async () => {
    const h = memoryIO();
    const cache = createRemoteMediaDiskCache(h.io);
    await cache.store(URL_A, 'file:///a', 'text/html', 1000);
    h.io.fileSize = () => 1;
    expect(await cache.lookup(URL_A)).toBeNull();
    const pressured = createRemoteMediaDiskCache(h.io, { availableBytes: () => 0, reserveBytes: 500 });
    h.io.deleteFile = vi.fn(() => { throw new Error('busy'); });
    expect(await pressured.prune(1000)).toBe(false);
  });
  it('retains files above the old 150 MiB quota by default across restarts', async () => {
    const h = memoryIO();
    const size = 200 * 1024 * 1024;
    h.io.download = vi.fn(async (_url, name) => { h.files.set(name, size); return size; });
    const cache = createRemoteMediaDiskCache(h.io);
    expect(await cache.store(URL_A, 'https://example.com/a', 'image/png', size)).toBe(true);
    expect(await cache.store(URL_B, 'https://example.com/b', 'image/png', size)).toBe(true);
    const restarted = createRemoteMediaDiskCache(h.io);
    expect(await restarted.lookup(URL_A)).toMatchObject({ size });
    expect(await restarted.lookup(URL_B)).toMatchObject({ size });
    expect(h.io.deleteFile).not.toHaveBeenCalled();
  });
  it('misses before store, hits with file uri after store, and persists the index', async () => {
    const { io, getIndexText } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);

    expect(await cache.lookup(URL_A)).toBeNull();
    await cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png');
    const hit = await cache.lookup(URL_A);
    expect(hit).toEqual({
      uri: `file:///cache/remote-media/${cacheKeyOf(URL_A)}.png`,
      mimeType: 'image/png',
      size: 1000,
    });
    expect(io.download).toHaveBeenCalledTimes(1);
    expect(getIndexText()).toContain(cacheKeyOf(URL_A));
  });

  it('storeBytes writes inline bytes without network and lookup hits afterwards', async () => {
    const files = new Map<string, number>();
    const writeFileBase64 = vi.fn((name: string, base64: string) => {
      const size = Math.floor((base64.length * 3) / 4);
      files.set(name, size);
      return size;
    });
    const { io } = memoryIO({ writeFileBase64, fileExists: (name) => files.has(name) });
    const cache = createRemoteMediaDiskCache(io);

    await cache.storeBytes(URL_A, 'aGVsbG8sIHdvcmxk', 'image/webp');
    const hit = await cache.lookup(URL_A);
    expect(hit).toMatchObject({
      uri: `file:///cache/remote-media/${cacheKeyOf(URL_A)}.webp`,
      mimeType: 'image/webp',
    });
    expect(io.download).not.toHaveBeenCalled();
    expect(writeFileBase64).toHaveBeenCalledTimes(1);
  });

  it('storeBytes is a silent no-op when IO lacks writeFileBase64 or the write fails', async () => {
    const base = memoryIO();
    const cacheNoIo = createRemoteMediaDiskCache(base.io);
    await expect(cacheNoIo.storeBytes(URL_A, 'aGVsbG8=', 'image/webp')).resolves.toBe(false);
    expect(await cacheNoIo.lookup(URL_A)).toBeNull();

    const failing = memoryIO({ writeFileBase64: vi.fn(() => null) });
    const cacheFail = createRemoteMediaDiskCache(failing.io);
    await expect(cacheFail.storeBytes(URL_B, 'aGVsbG8=', 'image/webp')).resolves.toBe(false);
    expect(await cacheFail.lookup(URL_B)).toBeNull();
  });

  it('dedupes concurrent stores only for the identical download url', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => { release = res; });
    const files = new Map<string, number>();
    const { io } = memoryIO({
      download: vi.fn(async (_url: string, name: string) => {
        await gate;
        files.set(name, 500);
        return 500;
      }),
      fileExists: (name) => files.has(name),
    });
    const cache = createRemoteMediaDiskCache(io);

    const p1 = cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png');
    const p2 = cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png');
    release();
    await Promise.all([p1, p2]);
    expect(io.download).toHaveBeenCalledTimes(1);
  });

  it('queues a refreshed download url after a failing stale pending instead of coalescing', async () => {
    let failStale: (e: Error) => void = () => {};
    const staleGate = new Promise<number | null>((_res, rej) => { failStale = rej; });
    const files = new Map<string, number>();
    const download = vi.fn(async (url: string, name: string): Promise<number | null> => {
      if (url.includes('stale')) return staleGate.catch(() => null);
      files.set(name, 700);
      return 700;
    });
    const { io } = memoryIO({ download, fileExists: (name) => files.has(name) });
    const cache = createRemoteMediaDiskCache(io);

    const stale = cache.store(URL_A, 'https://oss.example/a?stale=1', 'image/png');
    const fresh = cache.store(URL_A, 'https://oss.example/a?fresh=1', 'image/png');
    failStale(new Error('403 expired'));
    await Promise.all([stale, fresh]);
    expect(download).toHaveBeenCalledTimes(2);
    expect(download.mock.calls[1]?.[0]).toBe('https://oss.example/a?fresh=1');
    expect(await cache.lookup(URL_A)).toMatchObject({ size: 700 });
  });

  it('evicts least-recently-used entries beyond maxBytes', async () => {
    let clock = 1;
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io, { maxBytes: 2500, now: () => clock++ });

    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    await cache.store(URL_B, 'https://oss.example/b', 'image/png');
    await cache.lookup(URL_A);
    await cache.store(URL_C, 'https://oss.example/c', 'image/png');

    expect(await cache.lookup(URL_B)).toBeNull();
    expect(await cache.lookup(URL_A)).not.toBeNull();
    expect(await cache.lookup(URL_C)).not.toBeNull();
    expect(files.has(`${cacheKeyOf(URL_B)}.png`)).toBe(false);
  });

  it('self-heals when the cached file disappears (OS purge)', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);

    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    files.delete(`${cacheKeyOf(URL_A)}.png`);
    expect(await cache.lookup(URL_A)).toBeNull();
    await cache.store(URL_A, 'https://oss.example/a?sig=2', 'image/png');
    expect(await cache.lookup(URL_A)).not.toBeNull();
  });

  it('treats a corrupt index as an empty cache', async () => {
    const { io, setIndexText } = memoryIO();
    setIndexText('{not json');
    const cache = createRemoteMediaDiskCache(io);
    expect(await cache.lookup(URL_A)).toBeNull();
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    expect(await cache.lookup(URL_A)).not.toBeNull();
  });

  it('records nothing when the download fails', async () => {
    const { io, getIndexText } = memoryIO({ download: vi.fn(async () => null) });
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    expect(await cache.lookup(URL_A)).toBeNull();
    expect(getIndexText()).toBeNull();
  });

  it('shares a failed index read without sweeping or replacing files and retries on the next lookup', async () => {
    const h = memoryIO({ writeFileBase64: vi.fn(() => 3) });
    const seed = createRemoteMediaDiskCache(h.io);
    await seed.store(URL_A, 'file:///a', 'image/png');
    await seed.store(URL_B, 'file:///b', 'image/png');
    const cache = createRemoteMediaDiskCache(h.io);
    h.io.listFiles = vi.fn(h.io.listFiles);
    vi.mocked(h.io.readIndexText).mockClear().mockRejectedValueOnce(Error('temporarily unavailable'));
    vi.mocked(h.io.writeIndexText).mockClear();
    vi.mocked(h.io.download).mockClear();
    expect(await Promise.all([
      cache.lookup(URL_A),
      cache.lookup(URL_B),
      cache.store(URL_C, 'file:///c', 'image/png'),
      cache.storeBytes(URL_C, 'YWJj', 'image/png'),
      cache.prune(),
    ])).toEqual([null, null, false, false, false]);
    expect(h.io.readIndexText).toHaveBeenCalledTimes(1);
    expect(h.io.listFiles).not.toHaveBeenCalled();
    expect(h.io.deleteFile).not.toHaveBeenCalled();
    expect(h.io.download).not.toHaveBeenCalled();
    expect(h.io.writeFileBase64).not.toHaveBeenCalled();
    expect(h.io.writeIndexText).not.toHaveBeenCalled();
    expect(await cache.lookup(URL_A)).toMatchObject({ size: 1000 });
    expect(await cache.lookup(URL_B)).toMatchObject({ size: 1000 });
    expect(h.io.readIndexText).toHaveBeenCalledTimes(2);
    expect(h.io.listFiles).toHaveBeenCalledTimes(1);
  });

  it.each([null, '{corrupted'])('reconciles orphan files on init with index %j', async index => {
    const { io, files, setIndexText } = memoryIO();
    files.set('orphan-a.png', 500);
    files.set('orphan-b.jpg', 600);
    setIndexText(index);
    const cache = createRemoteMediaDiskCache(io);
    await cache.lookup(URL_A);
    expect(files.size).toBe(0);
  });

  it('keeps indexed files during init reconciliation', async () => {
    const { io, files, getIndexText, setIndexText } = memoryIO();
    const seed = createRemoteMediaDiskCache(io);
    await seed.store(URL_A, 'https://oss.example/a', 'image/png');
    const indexText = getIndexText();
    files.set('orphan.png', 500);
    setIndexText(indexText);
    const cache = createRemoteMediaDiskCache(io);
    expect(await cache.lookup(URL_A)).not.toBeNull();
    expect(files.has('orphan.png')).toBe(false);
    expect(files.has(`${cacheKeyOf(URL_A)}.png`)).toBe(true);
  });

  it('deletes the half-written file when a download lands empty', async () => {
    const { io, files } = memoryIO();
    io.download = vi.fn(async (_url: string, name: string) => {
      files.set(name, 0);
      return 0;
    });
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    expect(files.size).toBe(0);
    expect(await cache.lookup(URL_A)).toBeNull();
  });

  it('deletes the old file when the same url re-stores with a different mime extension', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    expect(files.has(`${cacheKeyOf(URL_A)}.png`)).toBe(true);
    await cache.store(URL_A, 'https://oss.example/a?v=2', 'image/webp');
    expect(files.has(`${cacheKeyOf(URL_A)}.png`)).toBe(false);
    expect(files.has(`${cacheKeyOf(URL_A)}.webp`)).toBe(true);
    expect((await cache.lookup(URL_A))?.mimeType).toBe('image/webp');
  });

  it('skips storing objects larger than the cache budget instead of downloading them', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io, { maxBytes: 2500 });
    await cache.store(URL_A, 'https://oss.example/huge', 'image/png', 3000);
    expect(io.download).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
    await cache.store(URL_B, 'https://oss.example/ok', 'image/png', 1000);
    expect(io.download).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing good file and entry when a same-name refresh download fails', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    const name = `${cacheKeyOf(URL_A)}.png`;
    expect(files.has(name)).toBe(true);

    io.download = vi.fn(async () => null);
    await cache.store(URL_A, 'https://oss.example/a?refresh=1', 'image/png');
    expect(files.has(name)).toBe(true);
    expect(await cache.lookup(URL_A)).not.toBeNull();
  });

  it('drops both file and entry when a refresh lands a zero-byte file over the good one', async () => {
    const { io, files } = memoryIO();
    const cache = createRemoteMediaDiskCache(io);
    await cache.store(URL_A, 'https://oss.example/a', 'image/png');
    const name = `${cacheKeyOf(URL_A)}.png`;

    io.download = vi.fn(async (_url: string, n: string) => {
      files.set(n, 0);
      return 0;
    });
    await cache.store(URL_A, 'https://oss.example/a?refresh=1', 'image/png');
    expect(files.has(name)).toBe(false);
    expect(await cache.lookup(URL_A)).toBeNull();
  });

  it('infers image mime from url extension for direct shares', () => {
    expect(imageMimeFromUrl('https://oss.example/a.png?sig=1')).toBe('image/png');
    expect(imageMimeFromUrl('https://oss.example/b.JPEG')).toBe('image/jpeg');
    expect(imageMimeFromUrl('https://oss.example/c.webp#frag')).toBe('image/webp');
    expect(imageMimeFromUrl('https://oss.example/no-extension')).toBeNull();
    expect(imageMimeFromUrl('https://oss.example/d.tiff')).toBeNull();
  });

  it('derives stable distinct cache keys per url', () => {
    expect(cacheKeyOf(URL_A)).toBe(cacheKeyOf(URL_A));
    expect(cacheKeyOf(URL_A)).not.toBe(cacheKeyOf(URL_B));
    expect(cacheKeyOf(URL_A)).toMatch(/^[0-9a-f]{18}$/);
  });

  describe('store reports whether new bytes actually landed', () => {
    it('reports true only when the write is registered', async () => {
      const { io } = memoryIO();
      const cache = createRemoteMediaDiskCache(io);
      await expect(cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png')).resolves.toBe(true);
      await expect(cache.storeBytes(URL_B, 'YWJj', 'image/webp')).resolves.toBe(false);
    });

    it('reports false when the object alone exceeds the budget (nothing downloaded)', async () => {
      const { io } = memoryIO();
      const cache = createRemoteMediaDiskCache(io, { maxBytes: 100 });
      await expect(cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png', 1_000)).resolves.toBe(false);
      expect(io.download).not.toHaveBeenCalled();
    });

    it('reports false when the download fails and the existing good file is kept', async () => {
      let failNext = false;
      const { io, files } = memoryIO({
        download: vi.fn(async (_url: string, name: string) => {
          if (failNext) return null;
          files.set(name, 1000);
          return 1000;
        }),
      });
      const cache = createRemoteMediaDiskCache(io);
      await expect(cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png')).resolves.toBe(true);

      failNext = true;
      await expect(cache.store(URL_A, 'https://oss.example/a?sig=2', 'image/png')).resolves.toBe(false);
      expect(await cache.lookup(URL_A)).not.toBeNull();
    });

    it('reports false when the write lands as a zero-byte file', async () => {
      const { io } = memoryIO({
        download: vi.fn(async (_url: string, name: string) => 0),
      });
      const cache = createRemoteMediaDiskCache(io);
      await expect(cache.store(URL_A, 'https://oss.example/a?sig=1', 'image/png')).resolves.toBe(false);
      expect(await cache.lookup(URL_A)).toBeNull();
    });

    it('reports false when quota reclaim evicts the very entry just written', async () => {
      const { io } = memoryIO({
        download: vi.fn(async (_url: string, _name: string) => 1000),
      });
      const cache = createRemoteMediaDiskCache(io, { maxBytes: 500 });
      await expect(cache.store(URL_C, 'https://oss.example/c?sig=1', 'image/png')).resolves.toBe(false);
      expect(await cache.lookup(URL_C)).toBeNull();
    });

    it('persists optional sourceVersion and rejects invalid sourceVersion values', async () => {
      const version = 'a'.repeat(64);
      const sourceVersion = 'b'.repeat(64);
      const writeFileBase64 = vi.fn((name: string, _base64: string) => {
        files.set(name, 16);
        return 16;
      });
      const { io, files } = memoryIO({ writeFileBase64 });
      const cache = createRemoteMediaDiskCache(io);
      await expect(cache.store(URL_A, 'https://oss.example/a', 'image/webp', 1000, version, 'invalid')).resolves.toBe(false);
      await expect(cache.storeBytes(URL_B, 'aGVsbG8=', 'image/webp', version, 'invalid')).resolves.toBe(false);
      await expect(cache.store(URL_A, 'https://oss.example/a', 'image/webp', 1000, version, sourceVersion)).resolves.toBe(true);
      await expect(cache.storeBytes(URL_B, 'aGVsbG8=', 'image/webp', version, sourceVersion)).resolves.toBe(true);
      expect(await cache.lookup(URL_A, version)).toMatchObject({ version, sourceVersion });
      expect(await cache.lookup(URL_B, version)).toMatchObject({ version, sourceVersion });

      const reloaded = createRemoteMediaDiskCache(io);
      expect(await reloaded.lookup(URL_A, version)).toMatchObject({ version, sourceVersion });
      expect(__testing.parseIndex(await io.readIndexText())[cacheKeyOf(URL_A)]?.sourceVersion).toBe(sourceVersion);
      const badIndex = JSON.stringify({
        version: 1,
        entries: {
          [cacheKeyOf(URL_A)]: {
            name: `${cacheKeyOf(URL_A)}-${version}.webp`,
            mimeType: 'image/webp',
            size: 1000,
            lastUsedAt: 1,
            version,
            sourceVersion: 'not-hex',
          },
        },
      });
      expect(__testing.parseIndex(badIndex)).toEqual({});
    });

    it('persists optional versionKind for versionless entries and rejects invalid values', async () => {
      const version = 'a'.repeat(64);
      const sourceVersion = 'b'.repeat(64);
      const writeFileBase64 = vi.fn((name: string, _base64: string) => {
        files.set(name, 16);
        return 16;
      });
      const { io, files } = memoryIO({ writeFileBase64 });
      const cache = createRemoteMediaDiskCache(io);
      await expect(cache.store(URL_A, 'https://oss.example/a', 'image/webp', 1000, version, undefined, 'bad' as never)).resolves.toBe(false);
      await expect(cache.storeBytes(URL_B, 'aGVsbG8=', 'image/webp', version, undefined, 'bad' as never)).resolves.toBe(false);
      await expect(cache.store(URL_A, 'https://oss.example/a', 'image/webp', 1000, version, undefined, 'file')).resolves.toBe(true);
      await expect(cache.storeBytes(URL_B, 'aGVsbG8=', 'image/webp', version, undefined, 'inline')).resolves.toBe(true);
      await expect(cache.store(URL_C, 'https://oss.example/c', 'image/webp', 1000, version, sourceVersion, 'file')).resolves.toBe(true);
      expect(await cache.lookup(URL_A, version)).toMatchObject({ version, versionKind: 'file' });
      expect(await cache.lookup(URL_B, version)).toMatchObject({ version, versionKind: 'inline' });
      expect(await cache.lookup(URL_C, version)).not.toHaveProperty('versionKind');

      const reloaded = createRemoteMediaDiskCache(io);
      const inlineHit = (await reloaded.lookup(URL_B, version))!;
      expect(inlineHit).toMatchObject({ version, versionKind: 'inline' });
      await reloaded.remove(URL_B, { ...inlineHit, versionKind: 'file' });
      expect(await reloaded.lookup(URL_B, version)).not.toBeNull();
      await reloaded.remove(URL_B, inlineHit);
      expect(await reloaded.lookup(URL_B, version)).toBeNull();

      const badKindIndex = JSON.stringify({
        version: 1,
        entries: {
          [cacheKeyOf(URL_A)]: {
            name: `${cacheKeyOf(URL_A)}-${version}.webp`,
            mimeType: 'image/webp',
            size: 1000,
            lastUsedAt: 1,
            version,
            versionKind: 'unknown',
          },
        },
      });
      expect(__testing.parseIndex(badKindIndex)).toEqual({});
    });
  });

  it('rechecks protection before deleting subsequent entries during prune', async () => {
    let clock = 1;
    let available = 5000;
    let releaseB: (() => void) | undefined;
    const files = new Map<string, number>();
    let cache!: ReturnType<typeof createRemoteMediaDiskCache>;
    const { io } = memoryIO({
      download: vi.fn(async (_url: string, name: string) => {
        files.set(name, 1000);
        return 1000;
      }),
      fileExists: (name) => files.has(name),
      deleteFile: vi.fn(async (name: string) => {
        if (name.startsWith(cacheKeyOf(URL_A))) {
          releaseB = cache.protect(URL_B);
          await Promise.resolve();
        }
        const size = files.get(name) ?? 0;
        files.delete(name);
        available += size;
      }),
    });
    cache = createRemoteMediaDiskCache(io, {
      availableBytes: () => available,
      reserveBytes: 0,
      now: () => clock++,
    });

    await cache.store(URL_A, 'https://oss.example/a', 'image/png', 1000);
    await cache.store(URL_B, 'https://oss.example/b', 'image/png', 1000);
    available = 0;

    try {
      expect(await cache.prune(2000)).toBe(false);
      expect(await cache.lookup(URL_A)).toBeNull();
      expect(await cache.lookup(URL_B)).not.toBeNull();
    } finally {
      releaseB?.();
    }
  });
});
