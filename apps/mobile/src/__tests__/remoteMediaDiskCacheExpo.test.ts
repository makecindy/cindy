import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadRemoteMediaAsDataUri,
  downloadRemoteMediaShareTemp,
  withDownloadedRemoteMediaFile,
  retainRemoteFilePreview,
  createExpoRemoteMediaDiskCacheIO,
} from '@/session/remoteMediaDiskCacheExpo';
import { createCachedRemoteMediaQueue } from '@/session/cachedRemoteMediaQueue';
import { exportMessageFile } from '@/session/exportMessageFile';
import { createPeerFileCache } from '@/device-link/peerFileCache';
import { createRemoteMediaDiskCache } from '@/session/remoteMediaDiskCache';
import { clearPeerMedia, recordPeerMedia, canStagePeerMedia, peerFileDownloadResumeKey } from '@/device-link/peerFileRegistry';
import {
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
  __testing as authOwnerTesting,
} from '@/auth/authOwnerGeneration';

const io = vi.hoisted(() => ({
  os: 'android',
  freeBytes: 4 * 1024 ** 3,
  size: 5,
  sizes: new Map<string, number>(),
  contents: new Map<string, Uint8Array>(),
  missing: new Set<string>(),
  copying: new Set<string>(),
  copied: new Set<string>(),
  download: vi.fn(),
  remove: vi.fn(),
  move: vi.fn(),
  resumable: vi.fn(),
  createCalls: [] as Array<{ url: string; uri: string; options?: unknown }>,
  cancel: vi.fn(async () => undefined),
  deleteAsync: vi.fn(async (_uri: string, _options?: { idempotent?: boolean }) => undefined),
  writeBase64: vi.fn(async (uri: string, base64: string) => { io.sizes.set(uri, Math.floor(base64.length * 3 / 4)); }),
  progress: (_value: { totalBytesWritten: number; totalBytesExpectedToWrite?: number }) => {},
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return io.os; } } }));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: async () => 'e'.repeat(64),
  randomUUID: () => 'export-test-copy',
}));

vi.mock('expo-file-system/legacy', () => ({
  createDownloadResumable: (url: string, uri: string, options?: unknown, progress?: typeof io.progress) => {
    io.createCalls.push({ url, uri, options });
    io.progress = progress ?? (() => {});
    return {
      downloadAsync: () => io.resumable(url, uri),
      cancelAsync: io.cancel,
    };
  },
  deleteAsync: io.deleteAsync,
  writeAsStringAsync: io.writeBase64,
  EncodingType: { Base64: 'base64' },
}));

vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///app/cache', get availableDiskSpace() { return io.freeBytes; } },
  Directory: class {
    uri: string;
    constructor(parent: { uri: string } | string, name: string) {
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`;
    }
    create() {}
    list() { return []; }
  },
  File: class {
    uri: string;
    constructor(parent: { uri: string } | string, name?: string) {
      this.uri = typeof parent === 'string' ? parent : `${parent.uri}/${name}`;
    }
    create(options?: { overwrite?: boolean }) {
      if (io.sizes.has(this.uri) && !options?.overwrite) throw new Error('file already exists');
      io.sizes.set(this.uri, 0);
    }
    async copy(target: { uri: string }) {
      io.copying.add(target.uri);
      await new Promise((done) => setTimeout(done, 0));
      io.copying.delete(target.uri);
      io.copied.add(target.uri);
      io.sizes.set(target.uri, this.size);
      const contents = io.contents.get(this.uri);
      if (contents) io.contents.set(target.uri, contents.slice());
    }
    get size() {
      if (io.copying.has(this.uri)) return 0;
      const buf = io.contents.get(this.uri);
      if (buf !== undefined) return buf.byteLength;
      return io.sizes.get(this.uri) ?? io.size;
    }
    get exists() { return !io.missing.has(this.uri); }
    async base64() { return 'aGVsbG8='; }
    async text() { return ''; }
    open() {
      let offset = 0;
      const uri = this.uri;
      return {
        get offset() { return offset; },
        set offset(v: number) { offset = v; },
        async readBytes(length: number) {
          const buf = io.contents.get(uri) ?? new Uint8Array();
          const slice = buf.slice(offset, offset + length);
          offset += slice.byteLength;
          return slice;
        },
        writeBytesSync(bytes: Uint8Array) {
          const existing = io.contents.get(uri) ?? new Uint8Array();
          const next = new Uint8Array(Math.max(existing.byteLength, offset + bytes.byteLength));
          next.set(existing);
          next.set(bytes, offset);
          io.contents.set(uri, next);
          io.sizes.set(uri, next.byteLength);
          offset += bytes.byteLength;
        },
        close() {},
      };
    }
    writeSync(value: string | Uint8Array) {
      io.sizes.set(this.uri, value.length);
      if (value instanceof Uint8Array) io.contents.set(this.uri, new Uint8Array(value));
    }
    moveSync(target: { uri: string }) {
      io.sizes.set(target.uri, this.size);
      io.sizes.delete(this.uri);
      const buf = io.contents.get(this.uri);
      if (buf !== undefined) {
        io.contents.set(target.uri, buf);
        io.contents.delete(this.uri);
      }
      io.move(this.uri, target.uri);
    }
    delete() {
      io.sizes.delete(this.uri);
      io.contents.delete(this.uri);
      io.remove(this.uri);
    }
    static downloadFileAsync = io.download;
  },
}));

beforeEach(() => {
  vi.restoreAllMocks();
  io.os = 'android';
  io.freeBytes = 4 * 1024 ** 3;
  io.size = 5;
  io.sizes.clear();
  io.contents.clear();
  io.missing.clear();
  clearPeerMedia();
  authOwnerTesting.reset();
  io.copying.clear();
  io.copied.clear();
  io.remove.mockClear();
  io.move.mockClear();
  io.download.mockReset().mockImplementation(async (_url, target) => {
    io.sizes.set(target.uri, io.size);
    return target;
  });
  io.resumable.mockReset().mockResolvedValue({ status: 200 });
  io.createCalls.length = 0;
  io.cancel.mockClear();
  io.deleteAsync.mockReset().mockImplementation(async (uri: string) => {
    io.sizes.delete(uri);
    io.contents.delete(uri);
  });
  io.writeBase64.mockClear();
});

describe('versioned cache with the Expo adapter', () => {
  it.each([undefined, 'a'.repeat(64)])('preserves a good copy on truncated refresh (version %s)', async version => {
    const cache = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO());
    expect(await cache.store('resource', 'https://example.com/good', 'application/pdf', 5, version)).toBe(true);
    const old = await cache.lookup('resource');
    io.move.mockClear();
    io.remove.mockClear();
    io.size = 3;
    expect(await cache.store('resource', 'https://example.com/truncated', 'application/pdf', 5, version)).toBe(false);
    expect(io.move).not.toHaveBeenCalled();
    expect(io.remove.mock.calls.every(([uri]) => uri.endsWith('.dl.tmp'))).toBe(true);
    expect(await cache.lookup('resource')).toEqual(old);
    io.size = 7;
    expect(await cache.store('resource', 'https://example.com/complete', 'application/pdf', 7, version)).toBe(true);
    expect(await cache.lookup('resource')).toMatchObject({ size: 7 });
  });
  it.each(['data:text/css;base64,', 'file:///empty.css', 'https://example.com/empty.css'])(
    'retains a declared empty file from %s but rejects undeclared empty downloads', async source => {
      io.size = 0;
      const cache = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO());
      const version = 'a'.repeat(64);
      expect(await cache.store('resource', source, 'text/css', 0, version)).toBe(true);
      expect(await cache.lookup('resource', version)).toMatchObject({ size: 0, version, mimeType: 'text/css' });
      expect(io.remove).not.toHaveBeenCalled();
      expect(io.move).toHaveBeenCalled();
      expect(await cache.store('image', 'https://example.com/empty.png', 'image/png')).toBe(false);
      expect(await cache.lookup('image')).toBeNull();
    },
  );
});

describe('bounded temporary media downloads', () => {
  it('holds a large local preview until its own lifetime ends and removes it exactly once', async () => {
    io.size = 80 * 1024 ** 2;
    const lifetime = new AbortController();
    const uri = await withDownloadedRemoteMediaFile(
      'file:///remote.pdf', 'application/pdf', undefined, async file => file.uri,
      undefined, undefined, { retainUntil: () => lifetime.signal },
    );
    expect(uri).toContain('remote-media-share');
    expect(io.remove).not.toHaveBeenCalled();
    expect(io.copied.size).toBe(1);
    lifetime.abort();
    lifetime.abort();
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it('keeps the disk reserve without a fixed preview size limit', async () => {
    io.freeBytes = 256 * 1024 ** 2 + 4;
    const read = vi.fn();
    const full = vi.fn();
    const value = await withDownloadedRemoteMediaFile('file:///test.txt', 'text/plain', undefined, read, undefined, full);
    expect(value).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledOnce();
    expect(io.copied.size).toBe(0);
  });

  it('discards an unclaimed result when the request ends during the first page read', async () => {
    const abort = new AbortController();
    const retainUntil = vi.fn();
    const result = await withDownloadedRemoteMediaFile(
      'file:///test.txt', 'text/plain', undefined, async () => { abort.abort(); return 'late'; },
      abort.signal, undefined, { retainUntil },
    );
    expect(result).toBeNull();
    expect(retainUntil).not.toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it('rejects a short document download before rendering and does not retain the partial file', async () => {
    const consume = vi.fn();
    const retainUntil = vi.fn();
    const result = await withDownloadedRemoteMediaFile('https://example.com/report.txt', 'text/plain',
      undefined, consume, undefined, undefined, { expectedBytes: io.size + 1, retainUntil });
    expect(result).toBeNull();
    expect(consume).not.toHaveBeenCalled();
    expect(retainUntil).not.toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it('can stage a model beyond 50 MiB and protects free space on smaller devices', async () => {
    io.size = 52 * 1024 ** 2;
    const stage = () => downloadRemoteMediaShareTemp('file:///test.glb', 'model/gltf-binary', 'test.glb',
      new AbortController().signal, undefined, { preview: true });
    expect(await stage()).toMatch(/test\.glb$/);
    io.freeBytes = 256 * 1024 ** 2 + io.size - 1;
    expect(await stage()).toBeNull();
    expect(io.copied.size).toBe(1);
  });

  it('rejects a partial response to a request for a complete preview', async () => {
    io.resumable.mockResolvedValue({ status: 206 });
    const consume = vi.fn();
    expect(await withDownloadedRemoteMediaFile('https://example.com/file', 'text/plain', undefined, consume)).toBeNull();
    expect(consume).not.toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalledOnce();
  });

  it('saves a data-video larger than 1 MiB with native decoding', async () => {
    const encoded = 'AAAA'.repeat(400_000);
    const uri = await downloadRemoteMediaShareTemp(`data:video/mp4;base64,${encoded}`, 'video/mp4', 'clip.mp4');
    expect(uri).toMatch(/clip\.mp4$/);
    expect(io.writeBase64).toHaveBeenCalledExactlyOnceWith(uri, encoded, { encoding: 'base64' });
  });
  it('forwards native progress and cancels an unfinished video export', async () => {
    io.resumable.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const progress = vi.fn();
    const result = downloadRemoteMediaShareTemp('https://example.com/clip.mp4', 'video/mp4', 'video.mp4', controller.signal, progress);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledOnce());
    io.progress({ totalBytesWritten: 42, totalBytesExpectedToWrite: 100 });
    expect(progress).toHaveBeenCalledWith(42, 100);
    controller.abort();
    expect(await result).toBeNull();
    io.progress({ totalBytesWritten: 60, totalBytesExpectedToWrite: 100 });
    expect(progress).toHaveBeenCalledOnce();
    expect(io.cancel).toHaveBeenCalled(); expect(io.deleteAsync).toHaveBeenCalled();
  });
  it('reports an over-limit download after cancelling and cleaning its temporary file', async () => {
    io.resumable.mockReturnValue(new Promise(() => {}));
    const onTooLarge = vi.fn();
    const read = vi.fn(async () => 'unexpected');
    const result = withDownloadedRemoteMediaFile(
      'https://example.com/large.txt',
      'text/plain',
      8,
      read,
      new AbortController().signal,
      onTooLarge,
    );
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledOnce());
    io.progress({ totalBytesWritten: 9 });
    expect(await result).toBeNull();
    expect(onTooLarge).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it('keeps a preview copy alive after transport staging expires, until its owner releases it', async () => {
    const { recordPeerMedia, releasePeerMedia } = await import('@/device-link/peerFileRegistry');
    const dispose = vi.fn();
    recordPeerMedia({ ossKey: '', size: 5, mimeType: 'application/pdf' }, 'file:///peer/source', dispose);
    const retained = await retainRemoteFilePreview('file:///peer/source', 'application/pdf', 'preview.pdf');
    expect(io.copied.has(retained.uri)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
    releasePeerMedia('file:///peer/source');
    expect(io.remove).not.toHaveBeenCalled();
    retained.release();
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(retained.uri);
  });
  it('keeps the file until the asynchronous consumer finishes, then removes it', async () => {
    let finish!: (value: string) => void;
    const read = vi.fn(() => new Promise<string>((done) => { finish = done; }));
    const result = withDownloadedRemoteMediaFile('https://example.com/image', 'image/png', 8, read);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(io.remove).not.toHaveBeenCalled();
    finish('dimensions and embedded bytes');
    expect(await result).toBe('dimensions and embedded bytes');
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(io.resumable.mock.calls[0]![1]);
  });

  it.each(['cancel', 'oversize'] as const)('does not deliver preview bytes after %s', async reason => {
    const abort = new AbortController();
    io.resumable.mockReturnValue(new Promise(() => {}));
    const read = vi.fn();
    const result = withDownloadedRemoteMediaFile('https://example.com/text', 'text/plain', 8, read, abort.signal);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledOnce());
    if (reason === 'cancel') abort.abort();
    else io.progress({ totalBytesWritten: 9 });
    expect(await result).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalledOnce();
  });

  it('discards a text result cancelled while the file was being read', async () => {
    const abort = new AbortController();
    const result = await withDownloadedRemoteMediaFile('file:///peer/staged', 'text/plain', 8,
      async () => { abort.abort(); return 'late text'; }, abort.signal);
    expect(result).toBeNull();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it.each([0, 9])('removes a %s-byte download without exposing it to the consumer', async (size) => {
    io.size = size;
    const read = vi.fn();
    expect(await withDownloadedRemoteMediaFile('https://example.com/image', 'image/png', 8, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it('reads an empty text file when the caller explicitly allows it', async () => {
    io.size = 0;
    const read = vi.fn(async file => 'read-' + file.size);
    const result = await withDownloadedRemoteMediaFile(
      'https://example.com/empty.json',
      'application/json',
      8,
      read,
      undefined,
      undefined,
      { allowEmpty: true },
    );
    expect(result).toBe('read-0');
    expect(read).toHaveBeenCalledOnce();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it.each(['download', 'read'])('removes partial files after a %s failure', async (failure) => {
    const read = vi.fn(async () => { throw new Error('read failed'); });
    if (failure === 'download') io.resumable.mockRejectedValueOnce(new Error('interrupted'));
    expect(await withDownloadedRemoteMediaFile('https://example.com/image', 'image/png', 8, read)).toBeNull();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it.each([
    [`files-${'a'.repeat(64)}`, true],
    [`agent-net-${'b'.repeat(64)}`, true],
    ['../escape', false],
    ['agent-net-short', false],
    [`other-${'c'.repeat(64)}`, false],
  ])('validates disk cache namespace %s (allowed=%s)', (namespace, allowed) => {
    if (allowed) {
      const adapter = createExpoRemoteMediaDiskCacheIO(namespace);
      expect(adapter.fileUri('clip.mp4')).toBe(`file:///app/cache/remote-media/${namespace}/clip.mp4`);
    } else {
      expect(() => createExpoRemoteMediaDiskCacheIO(namespace)).toThrow('INVALID_CACHE_NAMESPACE');
    }
  });

  it('waits for a direct-transfer copy before sizing or reading the file', async () => {
    const read = vi.fn(async (file: { uri: string }) => (io.copied.has(file.uri) ? 'copied' : 'missing'));
    expect(await withDownloadedRemoteMediaFile('file:///peer/staged', 'image/png', 8, read)).toBe('copied');
    expect(read).toHaveBeenCalledOnce();
    expect(io.download).not.toHaveBeenCalled();
  });

  it('preserves the existing inline-resource download contract and stops on cancel or oversize', async () => {
    expect(await downloadRemoteMediaAsDataUri('https://example.com/image', 'image/png', 8))
      .toBe('data:image/png;base64,aGVsbG8=');
    expect(io.remove).toHaveBeenCalledOnce();

    io.resumable.mockReturnValueOnce(new Promise(() => {}));
    const abort = new AbortController();
    const cancelled = downloadRemoteMediaAsDataUri('https://example.com/slow.gif', 'image/gif', 100, abort.signal);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledTimes(2));
    abort.abort();
    expect(await cancelled).toBeNull();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalled();

    io.cancel.mockClear();
    io.resumable.mockReturnValueOnce(new Promise(() => {}));
    const oversize = downloadRemoteMediaAsDataUri('https://example.com/huge.gif', 'image/gif', 100);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledTimes(3));
    io.progress({ totalBytesWritten: 10, totalBytesExpectedToWrite: 500 });
    expect(await oversize).toBeNull();
    expect(io.cancel).toHaveBeenCalled();
  });
});

describe('share temp downloads', () => {
  it.each(['success', 'failure', 'cancel', 'cancel-before'] as const)('releases staging after a %s share copy', async outcome => {
    const source = 'file:///peer/share-source';
    const dispose = vi.fn();
    const size = 2 * 1024 * 1024 * 1024;
    recordPeerMedia({ ossKey: '', size: 1, mimeType: 'application/pdf' }, 'file:///peer/other', () => {});
    expect(recordPeerMedia({ ossKey: '', size, mimeType: 'application/pdf' }, source, dispose)).toBe(true);
    expect(canStagePeerMedia(size)).toBe(false);
    if (outcome === 'failure') {
      const { File } = await import('expo-file-system');
      vi.spyOn(File.prototype, 'copy').mockRejectedValueOnce(new Error('disk full'));
    }
    const abort = new AbortController();
    if (outcome === 'cancel-before') abort.abort();
    const copy = downloadRemoteMediaShareTemp(source, 'application/pdf', 'share.pdf', abort.signal);
    if (outcome !== 'cancel-before') expect(dispose).not.toHaveBeenCalled();
    if (outcome === 'cancel') abort.abort();
    const uri = await copy;
    expect(dispose).toHaveBeenCalledOnce();
    expect(canStagePeerMedia(size)).toBe(true);
    if (outcome === 'success') {
      expect(uri).toMatch(/\/share.pdf$/);
      expect(io.remove).not.toHaveBeenCalled();
    } else {
      expect(uri).toBeNull();
      if (outcome === 'cancel-before') expect(io.copied.size).toBe(0);
    }
    vi.restoreAllMocks();
  });
  it.each(['with a name', 'without a name'])('removes only the new file from a partial native download %s', async naming => {
    const name = naming === 'with a name' ? 'records.pdf' : undefined;
    const original = 'file:///original/records.pdf';
    io.sizes.set(original, 79);
    let partial = '';
    io.download.mockImplementationOnce(async (_url, target) => {
      partial = target.uri;
      io.sizes.set(partial, 17);
      throw new Error('response interrupted');
    });
    expect(await downloadRemoteMediaShareTemp('https://example.com/file', 'application/pdf', name)).toBeNull();
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(partial);
    expect(io.sizes.has(partial)).toBe(false);
    expect(io.sizes.get(original)).toBe(79);
    expect(io.resumable).not.toHaveBeenCalled();
  });

  it('does not overwrite or delete a pending or completed share copy if the generated path collides', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.125);
    let finish!: () => void;
    let staged = '';
    io.download.mockImplementationOnce((_url, target) => new Promise(resolve => {
      staged = target.uri;
      io.sizes.set(staged, 11);
      finish = () => { io.sizes.set(staged, 37); resolve(target); };
    }));
    const download = () => downloadRemoteMediaShareTemp('https://example.com/video', 'video/mp4', 'clip.mp4');
    const first = download();
    await vi.waitFor(() => expect(staged).not.toBe(''));
    expect(await download()).toBeNull();
    expect(io.sizes.get(staged)).toBe(11);
    finish();
    expect(await first).toBe(staged);
    expect(await download()).toBeNull();
    expect(io.sizes.get(staged)).toBe(37);
    expect(io.remove).not.toHaveBeenCalled();
    expect(io.download).toHaveBeenCalledOnce();
  });

  it('keeps a simultaneous cancellable copy even if both operation IDs collide', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.125);
    let fail!: () => void;
    let partial = '';
    io.download.mockImplementationOnce((_url, target) => new Promise((_resolve, reject) => {
      partial = target.uri;
      io.sizes.set(partial, 11);
      fail = () => reject(new Error('interrupted'));
    }));
    const source = 'https://example.com/video';
    const first = downloadRemoteMediaShareTemp(source, 'video/mp4', 'clip.mp4');
    await vi.waitFor(() => expect(partial).not.toBe(''));
    const retained = await downloadRemoteMediaShareTemp(source, 'video/mp4', 'clip.mp4', new AbortController().signal);
    expect(retained).toBeTruthy();
    expect(retained).not.toBe(partial);
    io.sizes.set(retained!, 59);
    fail();
    expect(await first).toBeNull();
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(partial);
    expect(io.sizes.get(retained!)).toBe(59);
  });

  it('keeps the existing failure result if the OS refuses to remove the partial copy', async () => {
    const { File } = await import('expo-file-system');
    let staged = '';
    io.download.mockImplementationOnce(async (_url, target) => {
      staged = target.uri;
      io.sizes.set(staged, 3);
      throw new Error('disk full');
    });
    const remove = vi.spyOn(File.prototype, 'delete').mockImplementationOnce(function (this: { uri: string }) {
      expect(this.uri).toBe(staged);
      throw new Error('permission denied');
    });
    expect(await downloadRemoteMediaShareTemp('https://example.com/video', 'video/mp4', 'clip.mp4')).toBeNull();
    expect(remove).toHaveBeenCalledOnce();
    expect(io.sizes.get(staged)).toBe(3);
    expect(io.download).toHaveBeenCalledOnce();
  });

  it('does not delete a replacement if the OS evicts a pending Android target', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.125);
    let fail!: () => void;
    let pending = '';
    io.download.mockImplementationOnce((_url, target) => new Promise((_resolve, reject) => {
      pending = target.uri;
      fail = () => reject(new Error('lost download'));
    }));
    const download = () => downloadRemoteMediaShareTemp('https://example.com/f', 'application/pdf', 'f.pdf');
    const first = download();
    await vi.waitFor(() => expect(pending).not.toBe(''));
    io.sizes.delete(pending);
    expect(await download()).toBeNull();
    expect(io.download).toHaveBeenCalledOnce();
    fail();
    expect(await first).toBeNull();
    expect(await download()).toBe(pending);
    expect(io.sizes.get(pending)).toBe(5);
  });

  it.each(['ios', 'web'])('preserves an overlapping successful native share on %s without claiming ownership', async os => {
    io.os = os;
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.125);
    const { File } = await import('expo-file-system');
    const create = vi.spyOn(File.prototype, 'create').mockImplementationOnce(() => {});
    let fail!: () => void;
    let pending = '';
    io.download.mockImplementationOnce((_url, target) => new Promise((_resolve, reject) => {
      pending = target.uri;
      fail = () => reject(new Error('lost download'));
    }));
    const download = () => downloadRemoteMediaShareTemp('https://example.com/f', 'application/pdf', 'f.pdf');
    const first = download();
    await vi.waitFor(() => expect(pending).not.toBe(''));
    expect(await download()).toBe(pending);
    fail();
    expect(await first).toBeNull();
    expect(io.sizes.get(pending)).toBe(5);
    expect(create).not.toHaveBeenCalled();
    expect(io.remove).not.toHaveBeenCalled();
    expect(pending).not.toContain('/direct-downloads/');
  });

  it('does not start or clean up an Android download when the exclusive create is denied', async () => {
    const { File } = await import('expo-file-system');
    const create = vi.spyOn(File.prototype, 'create').mockImplementationOnce(() => { throw new Error('permission denied'); });
    expect(await downloadRemoteMediaShareTemp('https://example.com/f', 'application/pdf', 'f.pdf')).toBeNull();
    expect(create).toHaveBeenCalledExactlyOnceWith({ overwrite: false });
    expect(io.download).not.toHaveBeenCalled();
    expect(io.remove).not.toHaveBeenCalled();
  });

  it('keeps the existing download path when no cancellation signal is given', async () => {
    expect(await downloadRemoteMediaShareTemp('https://example.com/a.pdf', 'application/pdf', 'a.pdf'))
      .toMatch(/\/a\.pdf$/);
    expect(io.download).toHaveBeenCalledOnce();
    expect(io.resumable).not.toHaveBeenCalled();
  });

  it('downloads through a cancellable task when a signal is given', async () => {
    const uri = await downloadRemoteMediaShareTemp(
      'https://example.com/a.pdf', 'application/pdf', 'a.pdf', new AbortController().signal,
    );
    expect(uri).toMatch(/\/a\.pdf$/);
    expect(io.resumable).toHaveBeenCalledExactlyOnceWith('https://example.com/a.pdf', uri);
    expect(io.download).not.toHaveBeenCalled();
  });

  it('stops the transfer and removes the partial file on cancel', async () => {
    io.resumable.mockReturnValue(new Promise(() => {}));
    const abort = new AbortController();
    const result = downloadRemoteMediaShareTemp('https://example.com/a.pdf', 'application/pdf', 'a.pdf', abort.signal);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledOnce());
    abort.abort();
    expect(await result).toBeNull();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalledExactlyOnceWith(io.resumable.mock.calls[0]![1], { idempotent: true });
    expect(io.cancel.mock.invocationCallOrder.at(-1)!).toBeLessThan(io.deleteAsync.mock.invocationCallOrder[0]!);
  });

  it('removes a direct-transfer copy that finished after cancel', async () => {
    const abort = new AbortController();
    const result = downloadRemoteMediaShareTemp('file:///peer/staged', 'application/pdf', 'a.pdf', abort.signal);
    abort.abort();
    expect(await result).toBeNull();
    expect(io.copied.size).toBe(1);
    expect(io.remove).toHaveBeenCalledExactlyOnceWith([...io.copied][0]);
  });

  it('treats a non-2xx response as a failed download', async () => {
    io.resumable.mockResolvedValue({ status: 403 });
    expect(await downloadRemoteMediaShareTemp(
      'https://example.com/a.pdf', 'application/pdf', 'a.pdf', new AbortController().signal,
    )).toBeNull();
    expect(io.deleteAsync).toHaveBeenCalledOnce();
  });
});

describe('resumable signed-URL downloads', () => {
  const checkpoint = 8 * 1024 * 1024;
  const size = checkpoint + 4;
  const range = () => (io.createCalls.at(-1)?.options as { headers?: Record<string, string> })?.headers?.Range;

  it.each(['ios', 'android'])('resumes from a validated checkpoint after %s drops the response', async os => {
    io.os = os;
    const prefix = new Uint8Array(checkpoint).fill(7);
    const suffix = new Uint8Array([8, 9, 10, 11]);
    const progress: Array<[number, number]> = [];
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, prefix);
        io.progress({ totalBytesWritten: checkpoint, totalBytesExpectedToWrite: checkpoint });
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        if (os === 'android') io.contents.set(uri, new Uint8Array([5, 0, 3]));
        io.progress({ totalBytesWritten: 3, totalBytesExpectedToWrite: 4 });
        throw new Error('network reset');
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, suffix);
        io.progress({ totalBytesWritten: 4, totalBytesExpectedToWrite: 4 });
        return { status: 206, headers: { 'content-range': `bytes ${checkpoint}-${size - 1}/${size}` } };
      });
    const options = { resumeKey: `video-v1-${os}`, expectedSize: size, maxRetries: 0 };
    const download = (signature: string) => downloadRemoteMediaShareTemp(
      `https://oss.example/video.mp4?sig=${signature}`, 'video/mp4', 'video.mp4',
      new AbortController().signal, (...bytes) => progress.push(bytes), options,
    );
    expect(await download('old')).toBeNull();
    const uri = await download('new');
    expect(uri).toMatch(/\/video\.mp4$/);
    expect(io.createCalls.map(call => (call.options as { headers?: Record<string, string> })?.headers?.Range))
      .toEqual([`bytes=0-${checkpoint - 1}`, `bytes=${checkpoint}-${size - 1}`, `bytes=${checkpoint}-${size - 1}`]);
    expect(io.contents.get(uri!)?.subarray(0, checkpoint).every(byte => byte === 7)).toBe(true);
    expect(io.contents.get(uri!)?.slice(checkpoint)).toEqual(suffix);
    expect(progress).toContainEqual([size, size]);
  });

  it('retries from byte zero when the first failed response left an unverified body', async () => {
    const full = new Uint8Array([7, 8, 9, 10]);
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, new Uint8Array([5, 0, 3]));
        throw new Error('error response disconnected');
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        expect(range()).toBe('bytes=0-3');
        io.contents.set(uri, full);
        return { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } };
      });
    const uri = await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4', 'video/mp4', 'video.mp4',
      undefined, undefined, { resumeKey: 'video-unverified', expectedSize: 4 },
    );
    expect(uri).toMatch(/\/video\.mp4$/);
    expect(io.contents.get(uri!)).toEqual(full);
  });

  it.each([200, 416])('accepts a complete body when a Range request returns %s', async status => {
    const full = new Uint8Array([7, 8, 9, 10]);
    const complete = async (_url: string, uri: string) => {
      io.contents.set(uri, full);
      return { status: 200 };
    };
    io.resumable.mockImplementationOnce(async (url, uri) => {
      expect(range()).toBe('bytes=0-3');
      return status === 416 ? { status } : complete(url, uri);
    }).mockImplementationOnce(async (url, uri) => {
      expect(range()).toBeUndefined();
      return complete(url, uri);
    });
    const uri = await downloadRemoteMediaShareTemp(
      'https://oss.example/no-range.bin', 'application/octet-stream', 'no-range.bin',
      undefined, undefined, { resumeKey: `video-range-${status}`, expectedSize: 4 },
    );
    expect(uri).toMatch(/\/no-range\.bin$/);
    expect(io.contents.get(uri!)).toEqual(full);
    expect(io.resumable).toHaveBeenCalledTimes(status === 416 ? 2 : 1);
  });

  it('clears saved partial state and deletes the temp file when cancelled', async () => {
    const controller = new AbortController();
    io.resumable.mockImplementationOnce(async (_url: string, uri: string) => {
      io.sizes.set(uri, 50);
      io.progress({ totalBytesWritten: 50, totalBytesExpectedToWrite: 100 });
      controller.abort();
      throw new Error('aborted');
    });
    const result = await downloadRemoteMediaShareTemp(
      'https://oss.example/cancel.mp4',
      'video/mp4',
      'cancel.mp4',
      controller.signal,
      undefined,
      { resumeKey: 'device:cancel:1', expectedSize: 100, maxRetries: 2 },
    );
    expect(result).toBeNull();
    expect(io.resumable).toHaveBeenCalledOnce();
    expect(io.deleteAsync).toHaveBeenCalled();
  });

  it.each([401, 403])('preserves only a verified checkpoint on HTTP %s without retrying the rejected URL, then resumes with a refreshed signature', async status => {
    setMobileAuthOwner('acct-1');
    const prefix = new Uint8Array(checkpoint).fill(7);
    const suffix = new Uint8Array([8, 9, 10, 11]);
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, prefix);
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async () => ({ status }))
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, suffix);
        return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
      });
    const options = { resumeKey: `acct-1:video:v1-${status}`, expectedSize: size, maxRetries: 2 };
    expect(await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=expired', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, options,
    )).toBeNull();
    expect(io.resumable).toHaveBeenCalledTimes(2);
    const uri = await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=refreshed', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, options,
    );
    expect(uri).toMatch(/\/video\.mp4$/);
    expect(io.createCalls.map(call => (call.options as { headers?: Record<string, string> })?.headers?.Range))
      .toEqual([`bytes=0-${checkpoint - 1}`, `bytes=${checkpoint}-${size - 1}`, `bytes=${checkpoint}-${size - 1}`]);
    const finalBytes = io.contents.get(uri!);
    expect(finalBytes?.byteLength).toBe(size);
    expect(finalBytes?.subarray(0, checkpoint).every(byte => byte === 7)).toBe(true);
    expect(finalBytes?.slice(checkpoint)).toEqual(suffix);
  });

  it.each([401, 403])('does not retry or retain a checkpoint when HTTP %s happens at byte zero', async status => {
    setMobileAuthOwner('acct-1');
    io.resumable.mockResolvedValueOnce({ status });
    const result = await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=bad', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined,
      { resumeKey: `acct-1:zero-${status}`, expectedSize: size, maxRetries: 2 },
    );
    expect(result).toBeNull();
    expect(io.resumable).toHaveBeenCalledOnce();
    expect(io.deleteAsync).toHaveBeenCalled();
  });

  it.each(['missing', 'truncated', 'oversized', 'size-changed'] as const)(
    'restarts safely from byte zero when the saved checkpoint is %s', async fault => {
      setMobileAuthOwner('acct-1');
      const prefix = new Uint8Array(checkpoint).fill(3);
      const freshPrefix = new Uint8Array(checkpoint).fill(9);
      const suffix = new Uint8Array([1, 2, 3, 4]);
      const nextSize = fault === 'size-changed' ? size + 2 : size;
      const nextSuffix = fault === 'size-changed' ? new Uint8Array([1, 2, 3, 4, 5, 6]) : suffix;
      let savedTempUri = '';
      io.resumable
        .mockImplementationOnce(async (_url: string, uri: string) => {
          savedTempUri = uri.replace(/\.part$/, '');
          io.contents.set(uri, prefix);
          return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
        })
        .mockImplementationOnce(async () => ({ status: 403 }))
        .mockImplementationOnce(async (_url: string, uri: string) => {
          io.contents.set(uri, freshPrefix);
          return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${nextSize}` } };
        })
        .mockImplementationOnce(async (_url: string, uri: string) => {
          io.contents.set(uri, nextSuffix);
          return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${nextSize - 1}/${nextSize}` } };
        });
      const resumeKey = `acct-1:fault-${fault}`;
      expect(await downloadRemoteMediaShareTemp(
        'https://oss.example/video.mp4?sig=old', 'video/mp4', 'video.mp4',
        new AbortController().signal, undefined, { resumeKey, expectedSize: size, maxRetries: 0 },
      )).toBeNull();
      expect(savedTempUri).toBeTruthy();
      expect(io.contents.has(savedTempUri)).toBe(true);
      if (fault === 'missing') {
        io.contents.delete(savedTempUri);
        io.sizes.delete(savedTempUri);
        io.missing.add(savedTempUri);
      } else if (fault === 'truncated') {
        io.contents.set(savedTempUri, prefix.slice(0, 1024));
      } else if (fault === 'oversized') {
        io.contents.set(savedTempUri, new Uint8Array(checkpoint + 5).fill(3));
      }
      const uri = await downloadRemoteMediaShareTemp(
        'https://oss.example/video.mp4?sig=new', 'video/mp4', 'video.mp4',
        new AbortController().signal, undefined, { resumeKey, expectedSize: nextSize, maxRetries: 0 },
      );
      expect(uri).toMatch(/\/video\.mp4$/);
      expect(io.createCalls.map(call => (call.options as { headers?: Record<string, string> })?.headers?.Range))
        .toEqual([
          `bytes=0-${checkpoint - 1}`,
          `bytes=${checkpoint}-${size - 1}`,
          `bytes=0-${checkpoint - 1}`,
          `bytes=${checkpoint}-${nextSize - 1}`,
        ]);
      const finalBytes = io.contents.get(uri!);
      expect(finalBytes?.byteLength).toBe(nextSize);
      expect(finalBytes?.subarray(0, checkpoint).every(byte => byte === 9)).toBe(true);
      expect(finalBytes?.slice(checkpoint)).toEqual(nextSuffix);
    },
  );

  it('restarts safely from byte zero if the verified temp file is lost or truncated before appending', async () => {
    setMobileAuthOwner('acct-1');
    const prefix = new Uint8Array(checkpoint).fill(2);
    const freshPrefix = new Uint8Array(checkpoint).fill(6);
    const suffix = new Uint8Array([4, 5, 6, 7]);
    let savedTempUri = '';
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        savedTempUri = uri.replace(/\.part$/, '');
        io.contents.set(uri, prefix);
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async () => ({ status: 403 }))
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(savedTempUri, prefix.slice(0, 16));
        io.contents.set(uri, suffix);
        return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, freshPrefix);
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, suffix);
        return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
      });
    const options = { resumeKey: 'acct-1:mid-truncate', expectedSize: size, maxRetries: 0 };
    expect(await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=old', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, options,
    )).toBeNull();
    const uri = await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=new', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, options,
    );
    expect(uri).toMatch(/\/video\.mp4$/);
    const finalBytes = io.contents.get(uri!);
    expect(finalBytes?.byteLength).toBe(size);
    expect(finalBytes?.subarray(0, checkpoint).every(byte => byte === 6)).toBe(true);
    expect(finalBytes?.slice(checkpoint)).toEqual(suffix);
  });

  it.each(['switch-account', 'revoke', 'cancel-preaborted', 'cancel-midflight'] as const)(
    'clears saved checkpoint and temp file on %s', async reason => {
      setMobileAuthOwner('acct-1');
      const prefix = new Uint8Array(checkpoint).fill(4);
      const freshPrefix = new Uint8Array(checkpoint).fill(8);
      const suffix = new Uint8Array([10, 11, 12, 13]);
      let savedTempUri = '';
      io.resumable
        .mockImplementationOnce(async (_url: string, uri: string) => {
          savedTempUri = uri.replace(/\.part$/, '');
          io.contents.set(uri, prefix);
          return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
        })
        .mockImplementationOnce(async () => ({ status: 403 }));
      const resumeKey = `shared:cleanup-${reason}`;
      const options = { resumeKey, expectedSize: size, maxRetries: 0 };
      expect(await downloadRemoteMediaShareTemp(
        'https://oss.example/video.mp4?sig=old', 'video/mp4', 'video.mp4',
        new AbortController().signal, undefined, options,
      )).toBeNull();
      expect(io.contents.has(savedTempUri)).toBe(true);

      if (reason === 'switch-account') {
        setMobileAuthOwner('acct-2');
      } else if (reason === 'revoke') {
        invalidateMobileAuthOwnerForSwitch();
      } else if (reason === 'cancel-preaborted') {
        const aborted = new AbortController();
        aborted.abort();
        expect(await downloadRemoteMediaShareTemp(
          'https://oss.example/video.mp4?sig=new', 'video/mp4', 'video.mp4',
          aborted.signal, undefined, options,
        )).toBeNull();
      } else {
        const controller = new AbortController();
        io.resumable.mockImplementationOnce(async () => {
          controller.abort();
          throw new Error('aborted');
        });
        expect(await downloadRemoteMediaShareTemp(
          'https://oss.example/video.mp4?sig=new', 'video/mp4', 'video.mp4',
          controller.signal, undefined, options,
        )).toBeNull();
      }
      await vi.waitFor(() => expect(io.deleteAsync).toHaveBeenCalledWith(savedTempUri, { idempotent: true }));
      expect(io.contents.has(savedTempUri)).toBe(false);

      if (reason === 'revoke') setMobileAuthOwner('acct-1');
      io.resumable
        .mockImplementationOnce(async (_url: string, uri: string) => {
          io.contents.set(uri, freshPrefix);
          return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
        })
        .mockImplementationOnce(async (_url: string, uri: string) => {
          io.contents.set(uri, suffix);
          return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
        });
      const uri = await downloadRemoteMediaShareTemp(
        'https://oss.example/video.mp4?sig=fresh', 'video/mp4', 'video.mp4',
        new AbortController().signal, undefined, options,
      );
      expect(uri).toMatch(/\/video\.mp4$/);
      expect(range()).toBe(`bytes=${checkpoint}-${size - 1}`);
      expect(io.createCalls.filter(call => (call.options as { headers?: Record<string, string> })?.headers?.Range === `bytes=0-${checkpoint - 1}`)).toHaveLength(2);
      const finalBytes = io.contents.get(uri!);
      expect(finalBytes?.subarray(0, checkpoint).every(byte => byte === 8)).toBe(true);
      expect(finalBytes?.slice(checkpoint)).toEqual(suffix);
    },
  );
  it('does not reuse a checkpoint from one version for a different resumeKey', async () => {
    setMobileAuthOwner('acct-1');
    const v1Prefix = new Uint8Array(checkpoint).fill(1);
    const v2Prefix = new Uint8Array(checkpoint).fill(5);
    const v2Suffix = new Uint8Array([9, 8, 7, 6]);
    let savedV1Uri = '';
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        savedV1Uri = uri.replace(/\.part$/, '');
        io.contents.set(uri, v1Prefix);
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async () => ({ status: 403 }))
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, v2Prefix);
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, v2Suffix);
        return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
      });
    expect(await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=old', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, { resumeKey: 'acct-1:video:v1', expectedSize: size, maxRetries: 0 },
    )).toBeNull();
    expect(io.contents.has(savedV1Uri)).toBe(true);
    const uri = await downloadRemoteMediaShareTemp(
      'https://oss.example/video.mp4?sig=new', 'video/mp4', 'video.mp4',
      new AbortController().signal, undefined, { resumeKey: 'acct-1:video:v2', expectedSize: size, maxRetries: 0 },
    );
    expect(io.createCalls[2]?.options).toEqual({ headers: { Range: `bytes=0-${checkpoint - 1}` } });
    const finalBytes = io.contents.get(uri!);
    expect(finalBytes?.subarray(0, checkpoint).every(byte => byte === 5)).toBe(true);
    expect(finalBytes?.slice(checkpoint)).toEqual(v2Suffix);
  });
});


describe('message file export', () => {
  const checkpoint = 8 * 1024 * 1024;
  const size = checkpoint + 4;
  const oldUrl = 'https://oss.example/export?sig=original';
  const newUrl = 'https://oss.example/export?sig=refreshed';
  const payload = { kind: 'file' as const, title: 'archive.zip', sourcePath: '/files/archive.zip', body: '' };
  const metadata = { size, mimeType: 'application/zip', version: 'a'.repeat(64) };
  const firstRange = `bytes=0-${checkpoint - 1}`;
  const secondRange = `bytes=${checkpoint}-${size - 1}`;
  const requests = () => io.createCalls.map(({ url, options }) => [
    url, (options as { headers?: Record<string, string> })?.headers?.Range,
  ]);

  async function setup() {
    setMobileAuthOwner('export-account');
    const device = 'export-test-device';
    const cache = await createPeerFileCache('export-account');
    const cacheDownload = vi.fn((url: string, signed: string, signal?: AbortSignal) =>
      cache.download(device, url, metadata, signed, () => !signal?.aborted, signal));
    const fetchRemoteMedia = vi.fn(async (url: string, opts?: { signal?: AbortSignal; skipCache?: boolean }) => ({
      ...metadata,
      ossKey: opts?.skipCache ? 'oss/refreshed-archive' : 'oss/archive',
      downloadResumeKey: peerFileDownloadResumeKey('export-account', device, url, metadata),
      invalidateDownloadCache: () => cache.invalidate(device, url),
      cacheDownload: (signed: string) => cacheDownload(url, signed, opts?.signal),
    }));
    const sign = vi.fn()
      .mockResolvedValueOnce({ getUrl: oldUrl, expiresAt: '2099-01-01T00:00:00Z' })
      .mockResolvedValue({ getUrl: newUrl, expiresAt: '2099-01-01T00:00:00Z' });
    const { queue } = createCachedRemoteMediaQueue(() => ({
      fetchRemoteMedia,
      apiFetch: (path, options) => path === '/api/device-link/media'
        ? Promise.resolve(undefined)
        : sign(path, options),
      diskSource: url => url,
    }));
    const share = vi.fn(async (_uri: string, _mimeType: string | undefined) => {});
    const click = (signal = new AbortController().signal) =>
      exportMessageFile(payload, (media, opts) => queue.request(media, opts), signal, () => !signal.aborted, share);
    return { click, fetchRemoteMedia, sign, share, cacheDownload };
  }

  function rejectSecondRange(status: number) {
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, new Uint8Array(checkpoint).fill(42));
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockResolvedValueOnce({ status })
      .mockResolvedValue({ status });
  }

  it.each([401, 403])('refreshes a rejected %s download on the next export and resumes the verified bytes', async status => {
    const { click, fetchRemoteMedia, sign, share, cacheDownload } = await setup();
    rejectSecondRange(status);
    await expect(click()).rejects.toThrow();
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]);
    expect(share).not.toHaveBeenCalled();
    if (status === 403) cacheDownload.mockResolvedValueOnce(null);
    io.resumable.mockImplementationOnce(async (_url: string, uri: string) => {
      io.contents.set(uri, new Uint8Array([1, 2, 3, 4]));
      return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
    });
    let bytes: Uint8Array | undefined;
    share.mockImplementationOnce(async file => { bytes = io.contents.get(file); });
    await click();
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange], [newUrl, secondRange]]);
    expect(fetchRemoteMedia.mock.lastCall?.[1]).toMatchObject({ skipCache: true });
    expect(sign).toHaveBeenCalledTimes(2);
    expect(sign).toHaveBeenLastCalledWith('/api/device-link/media/presign-get',
      expect.objectContaining({ body: { key: 'oss/refreshed-archive' } }));
    expect(share).toHaveBeenCalledOnce();
    const [uri, mime] = share.mock.calls[0]!;
    expect(uri).toMatch(/\/archive\.zip$/);
    expect(mime).toBe(metadata.mimeType);
    expect(bytes?.length).toBe(size);
    expect(bytes?.subarray(0, checkpoint).every(byte => byte === 42)).toBe(true);
    expect(bytes?.subarray(checkpoint)).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('does not download after failed authorization or if authorization repeats the rejected URL', async () => {
    const { click, sign, share } = await setup();
    rejectSecondRange(403);
    await expect(click()).rejects.toThrow('DOWNLOAD_AUTHORIZATION_FAILED');
    sign
      .mockRejectedValueOnce(new Error('presign unavailable'))
      .mockResolvedValueOnce({ getUrl: oldUrl, expiresAt: '2099-01-01T00:00:00Z' });
    await expect(click()).rejects.toThrow('presign unavailable');
    await expect(click()).rejects.toThrow('DOWNLOAD_AUTHORIZATION_FAILED');
    expect(sign).toHaveBeenCalledTimes(3);
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]);
    expect(share).not.toHaveBeenCalled();
  });

  it('cancels the download in the resolver and discards the verified prefix', async () => {
    const { click, share } = await setup();
    const controller = new AbortController();
    io.resumable
      .mockImplementationOnce(async (_url: string, uri: string) => {
        io.contents.set(uri, new Uint8Array(checkpoint));
        return { status: 206, headers: { 'Content-Range': `bytes 0-${checkpoint - 1}/${size}` } };
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    const exporting = click(controller.signal);
    await vi.waitFor(() => expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]));
    controller.abort();
    await expect(exporting).rejects.toThrow();
    await vi.waitFor(() => expect(io.contents.size).toBe(0));
    expect(io.cancel).toHaveBeenCalledOnce();
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]);
    expect(share).not.toHaveBeenCalled();
  });

  it('clears the saved checkpoint when cancelled during reauthorization', async () => {
    const { click, sign, share } = await setup();
    rejectSecondRange(403);
    await expect(click()).rejects.toThrow('DOWNLOAD_AUTHORIZATION_FAILED');
    expect(io.contents.size).toBe(1);
    sign.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const exporting = click(controller.signal);
    await vi.waitFor(() => expect(sign).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(exporting).rejects.toThrow();
    await vi.waitFor(() => expect(io.contents.size).toBe(0));
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]);
    expect(share).not.toHaveBeenCalled();
  });

  it('keeps the signed download fallback on a cache miss and refreshes after a fallback denial', async () => {
    const { click, sign, share, cacheDownload } = await setup();
    cacheDownload.mockResolvedValue(null);
    rejectSecondRange(401);
    await expect(click()).rejects.toThrow('DOWNLOAD_AUTHORIZATION_FAILED');
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange]]);
    expect(share).not.toHaveBeenCalled();
    io.resumable.mockImplementationOnce(async (_url: string, uri: string) => {
      io.contents.set(uri, new Uint8Array([1, 2, 3, 4]));
      return { status: 206, headers: { 'Content-Range': `bytes ${checkpoint}-${size - 1}/${size}` } };
    });
    await click();
    expect(requests()).toEqual([[oldUrl, firstRange], [oldUrl, secondRange], [newUrl, secondRange]]);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenCalledWith(expect.stringMatching(/\/archive\.zip$/), metadata.mimeType);
  });
});
