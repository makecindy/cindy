import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadRemoteMediaAsDataUri,
  downloadRemoteMediaShareTemp,
  withDownloadedRemoteMediaFile,
  retainRemoteFilePreview,
  createExpoRemoteMediaDiskCacheIO,
} from '@/session/remoteMediaDiskCacheExpo';
import { createRemoteMediaDiskCache } from '@/session/remoteMediaDiskCache';
import { clearPeerMedia, recordPeerMedia, canStagePeerMedia } from '@/device-link/peerFileRegistry';

const io = vi.hoisted(() => ({
  size: 5,
  sizes: new Map<string, number>(),
  copying: new Set<string>(),
  copied: new Set<string>(),
  download: vi.fn(),
  remove: vi.fn(),
  move: vi.fn(),
  resumable: vi.fn(),
  cancel: vi.fn(async () => undefined),
  deleteAsync: vi.fn(async () => undefined),
  writeBase64: vi.fn(async (uri: string, base64: string) => { io.sizes.set(uri, Math.floor(base64.length * 3 / 4)); }),
  progress: (_value: { totalBytesWritten: number; totalBytesExpectedToWrite?: number }) => {},
}));

vi.mock('expo-file-system/legacy', () => ({
  createDownloadResumable: (url: string, uri: string, _options?: unknown, progress?: typeof io.progress) => {
    io.progress = progress ?? (() => {});
    return { downloadAsync: () => io.resumable(url, uri), cancelAsync: io.cancel };
  },
  deleteAsync: io.deleteAsync,
  writeAsStringAsync: io.writeBase64,
  EncodingType: { Base64: 'base64' },
}));

vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///app/cache' },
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
    // expo-file-system's File.copy is asynchronous; the destination is empty until it settles.
    async copy(target: { uri: string }) {
      io.copying.add(target.uri);
      await new Promise((done) => setTimeout(done, 0));
      io.copying.delete(target.uri);
      io.copied.add(target.uri);
      io.sizes.set(target.uri, this.size);
    }
    get size() { return io.copying.has(this.uri) ? 0 : (io.sizes.get(this.uri) ?? io.size); }
    get exists() { return true; }
    async base64() { return 'aGVsbG8='; }
    async text() { return ''; }
    writeSync(value: string | Uint8Array) { io.sizes.set(this.uri, value.length); }
    moveSync(target: { uri: string }) {
      io.sizes.set(target.uri, this.size);
      io.sizes.delete(this.uri);
      io.move(this.uri, target.uri);
    }
    delete() { io.sizes.delete(this.uri); io.remove(this.uri); }
    static downloadFileAsync = io.download;
  },
}));

beforeEach(() => {
  vi.restoreAllMocks();
  io.size = 5;
  io.sizes.clear();
  clearPeerMedia();
  io.copying.clear();
  io.copied.clear();
  io.remove.mockClear();
  io.move.mockClear();
  io.download.mockReset().mockImplementation(async (_url, target) => {
    io.sizes.set(target.uri, io.size);
    return target;
  });
  io.resumable.mockReset().mockResolvedValue({ status: 200 });
  io.cancel.mockClear();
  io.deleteAsync.mockClear();
  io.writeBase64.mockClear();
});

describe('versioned cache with the Expo adapter', () => {
  // #6292: IO used to overwrite good bytes before store checked the length.
  // Existing tests only covered a new version/name. Unit: same-name refresh
  // through the real cache and Expo adapter must preserve old bytes and index.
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
  // Unit regression #8085: playable data-video payloads above the small inline
  // file limit must be saved through native Base64 IO, without a JS byte copy.
  it('saves a data-video larger than 1 MiB with native decoding', async () => {
    const encoded = 'AAAA'.repeat(400_000);
    const uri = await downloadRemoteMediaShareTemp(`data:video/mp4;base64,${encoded}`, 'video/mp4', 'clip.mp4');
    expect(uri).toMatch(/clip\.mp4$/);
    expect(io.writeBase64).toHaveBeenCalledExactlyOnceWith(uri, encoded, { encoding: 'base64' });
  });
  // Tier 1: video export uses the existing cancellable transfer, including its
  // native byte counts; mocked button tests cannot verify the adapter wiring.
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

  // Unit: large text fallback must stop a slow/oversized OSS download and clean
  // its partial file. Existing cases covered cancellation only for sharing.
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

  /** 测试价值
   * - 生产入口与可观察结果：`createExpoRemoteMediaDiskCacheIO(namespace)` 在文件直连缓存（`files-<sha256>`）与
   *   Agent-Net 加密媒体缓存（`agent-net-<sha256>`）两个隔离命名空间下正常构造目录，非法或路径穿越命名空间仍抛 `INVALID_CACHE_NAMESPACE`。
   * - Bug／规则依据：2026-12-06 手机真机日志，`agentNetMedia.ts` 传入 `agent-net-<64位hex>` 被只认 `files-` 的正则拒掉，导致视频/大文件导出上传后必报 `INVALID_CACHE_NAMESPACE`。
   * - 现有覆盖缺口：本文件原有用例全部不传 `namespace`；`agentNetMedia.test.ts` 此前 mock 掉了 `createExpoRemoteMediaDiskCacheIO`。
   * - 最小失败输入：`agent-net-${'a'.repeat(64)}`（合法，旧版抛错）与越界输入 `../escape` / `other-${'a'.repeat(64)}`（非法，仍须拒掉）。
   * - tier：unit（内存 fake `expo-file-system`）。
   */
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

    // Signal aborts an in-flight downloadRemoteMediaAsDataUri fallback cleanly.
    io.resumable.mockReturnValueOnce(new Promise(() => {}));
    const abort = new AbortController();
    const cancelled = downloadRemoteMediaAsDataUri('https://example.com/slow.gif', 'image/gif', 100, abort.signal);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledTimes(2));
    abort.abort();
    expect(await cancelled).toBeNull();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalled();

    // Expected Content-Length over maxBytes aborts immediately before finishing download.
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
  // #6292: file/browser/preview/chat exports copy a staged URI but previously
  // left the source and its budget alive for five minutes. Exercise the shared
  // production copy entry for success/failure/cancel; existing preview-only
  // ownership coverage missed the download/share path. Unit, no real files.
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
    io.resumable.mockReturnValue(new Promise(() => {})); // native download never settles after cancel
    const abort = new AbortController();
    const result = downloadRemoteMediaShareTemp('https://example.com/a.pdf', 'application/pdf', 'a.pdf', abort.signal);
    await vi.waitFor(() => expect(io.resumable).toHaveBeenCalledOnce());
    abort.abort();
    expect(await result).toBeNull();
    expect(io.cancel).toHaveBeenCalled();
    expect(io.deleteAsync).toHaveBeenCalledExactlyOnceWith(io.resumable.mock.calls[0]![1], { idempotent: true });
    // The partial file is removed only after the native task has confirmed it stopped.
    expect(io.cancel.mock.invocationCallOrder.at(-1)!).toBeLessThan(io.deleteAsync.mock.invocationCallOrder[0]!);
  });

  it('removes a direct-transfer copy that finished after cancel', async () => {
    const abort = new AbortController();
    const result = downloadRemoteMediaShareTemp('file:///peer/staged', 'application/pdf', 'a.pdf', abort.signal);
    abort.abort(); // local File.copy cannot be interrupted; the copy settles afterwards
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
