import { beforeAll, describe, expect, it, vi } from 'vitest';
import { VideoPrefetchDeferred } from '@/session/videoPrefetch';
import { i18n } from '@/i18n';
import {
  createRemoteMediaResolveQueue,
  type RemoteMediaRequest,
  type RemoteMediaResolveHooks,
} from '@/session/remoteMediaResolveQueue';
import type { MobileResolvedRemoteMedia } from '@/session/remoteMedia';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function resolvedMedia(url: string, overrides: Partial<MobileResolvedRemoteMedia> = {}): MobileResolvedRemoteMedia {
  return {
    url: `https://oss.example/${url}?sig=1`,
    ossKey: `key/${url}`,
    mimeType: 'image/png',
    size: 1024,
    expiresAt: '2999-01-01T00:00:00.000Z',
    previewable: true,
    ...overrides,
  };
}

function imageRequest(name: string): RemoteMediaRequest {
  return { kind: 'image', url: `xdt-image://cache/${name}` };
}

function manualResolver() {
  const pending: Array<{
    media: RemoteMediaRequest;
    resolve: (m: MobileResolvedRemoteMedia) => void;
    reject: (e: unknown) => void;
    hooks?: RemoteMediaResolveHooks;
  }> = [];
  const resolve = vi.fn((
    media: RemoteMediaRequest,
    _opts?: { skipCache?: boolean },
    hooks?: RemoteMediaResolveHooks,
  ) => new Promise<MobileResolvedRemoteMedia>((res, rej) => {
    pending.push({ media, resolve: res, reject: rej, hooks });
  }));
  return { pending, resolve };
}

async function flush(): Promise<void> {
  await new Promise<void>((res) => { setTimeout(res, 0); });
}

describe('remoteMediaResolveQueue', () => {
  it('keeps adaptive playback out of original exports and evicts both versions together', async () => {
    const url = 'xdt-video://local/movie.mp4';
    const resolve = vi.fn(async (media: RemoteMediaRequest) => resolvedMedia(
      media.adaptivePlayback ? 'preview' : 'original',
      { mimeType: 'video/mp4', ...(media.adaptivePlayback ? { playbackPreview: 'mobile' as const } : {}) },
    ));
    const queue = createRemoteMediaResolveQueue({ resolve });
    const media = { kind: 'video' as const, url };
    const adaptive = { ...media, adaptivePlayback: true as const };
    const stalled = { ...media, adaptivePlayback: 'stalled' as const };
    const [preview, original] = await Promise.all([queue.request(adaptive), queue.request(media)]);
    expect(preview.playbackPreview).toBe('mobile');
    expect(original.playbackPreview).toBeUndefined();
    expect(queue.peekFresh(url)).toEqual(original);
    await queue.request(adaptive);
    expect(resolve).toHaveBeenCalledTimes(2);
    await queue.request(stalled);
    await queue.request(stalled);
    expect(resolve).toHaveBeenCalledTimes(3);
    queue.evict(url);
    await queue.request(adaptive);
    await queue.request(stalled);
    expect(resolve).toHaveBeenCalledTimes(5);
  });

  it.each(['tap', 'join', 'aborted', 'idle', 'race'])('tracks demand through in-flight video preparation (%s)', async mode => {
    const { resolve, pending } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });
    const media = { kind: 'video' as const, url: 'xdt-video://local/movie.mp4' };
    const controller = new AbortController();
    let promote!: () => void;
    const first = queue.request(media, { prefetch: true, signal: controller.signal, onQueued: fn => { promote = fn; } });
    const demand = pending[0].hooks?.videoUploadRequested;
    expect(demand?.()).toBe(false);
    const extra = mode === 'join' ? queue.request(media, { front: true }) : undefined;
    if (mode === 'tap' || mode === 'aborted') promote();
    if (mode === 'aborted') controller.abort();
    if (mode === 'tap' || mode === 'join') {
      expect(demand?.()).toBe(true);
      pending[0].resolve(resolvedMedia(media.url));
      await Promise.all([first, extra]);
      expect(resolve).toHaveBeenCalledOnce();
      return;
    }
    expect(demand?.()).toBe(false);
    pending[0].reject(new VideoPrefetchDeferred());
    if (mode === 'race') promote();
    else await expect(first).rejects.toThrow('VIDEO_PREFETCH_DEFERRED');
    await vi.waitFor(() => expect(queue.stats().inFlight).toBe(mode === 'race' ? 1 : 0));
    const next = mode === 'race' ? first : queue.request(media, { front: true });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1].hooks?.videoUploadRequested?.()).toBe(true);
    pending[1].resolve(resolvedMedia(media.url));
    await expect(next).resolves.toMatchObject({ previewable: true });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('uses the reserved slot for an existing video preview on tap without duplicate work', async () => {
    const { resolve, pending } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });
    const video = (url: string) => ({ kind: 'video' as const, url });
    const first = queue.request(video('a'), { prefetch: true });
    const next = queue.request(video('b'), { prefetch: true });
    let promote!: () => void;
    const tapped = queue.request(video('c'), { prefetch: true, onQueued: fn => { promote = fn; } });
    expect(queue.stats()).toEqual({ queued: 2, inFlight: 1 });
    promote();
    promote();
    expect(pending.map(entry => entry.media.url)).toEqual(['a', 'c']);
    pending[1].resolve(resolvedMedia('c'));
    pending[0].resolve(resolvedMedia('a'));
    await Promise.all([first, tapped]);
    await flush();
    expect(pending.map(entry => entry.media.url)).toEqual(['a', 'c', 'b']);
    pending[2].resolve(resolvedMedia('b'));
    await next;
  });

  it.each([true, false])('releases a late stream only after all viewers leave (shared=%s)', async shared => {
    const { resolve, pending } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });
    const controller = new AbortController();
    const media = { kind: 'video' as const, url: 'xdt-video://cache/clip.mp4' };
    const preview = queue.request(media, { prefetch: true, signal: controller.signal });
    const viewer = shared ? queue.request(media, { front: true }) : undefined;
    const result = resolvedMedia('clip', { ossKey: '', mimeType: 'video/mp4', closeUnusedStream: vi.fn() });
    controller.abort();
    pending[0].resolve(result);
    await Promise.all([preview, viewer]);
    expect(result.closeUnusedStream).toHaveBeenCalledTimes(shared ? 0 : 1);
    expect(queue.peekFresh(media.url)).toBe(shared ? result : null);
  });

  it('keys thumbnail and full-image requests for the same url separately', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });

    const thumb = queue.request({ ...imageRequest('a.png'), thumbnail: true });
    const full = queue.request(imageRequest('a.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(pending[0]?.media.thumbnail).toBe(true);
    expect(pending[1]?.media.thumbnail).toBeUndefined();

    pending[0]?.resolve(resolvedMedia('a-thumb.webp', { ossKey: '', mimeType: 'image/webp' }));
    pending[1]?.resolve(resolvedMedia('a.png'));
    const [thumbResolved, fullResolved] = await Promise.all([thumb, full]);
    expect(thumbResolved.mimeType).toBe('image/webp');
    expect(fullResolved.mimeType).toBe('image/png');

    await expect(queue.request({ ...imageRequest('a.png'), thumbnail: true })).resolves.toBe(thumbResolved);
    await expect(queue.request(imageRequest('a.png'))).resolves.toBe(fullResolved);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(queue.peekFresh(imageRequest('a.png').url)).toBe(fullResolved);
  });

  it('cachedOnly only consumes fresh cache: hit returns, miss rejects without enqueue or negative cache', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });

    await expect(queue.request(imageRequest('a.png'), { cachedOnly: true })).rejects.toThrow('这个媒体还没有缓存到手机上');
    expect(resolve).not.toHaveBeenCalled();

    const p1 = queue.request(imageRequest('a.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(1);
    pending[0]?.resolve(resolvedMedia('a.png'));
    const full = await p1;

    await expect(queue.request(imageRequest('a.png'), { cachedOnly: true })).resolves.toBe(full);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('bounds resolved cache bytes without deleting an LRU entry still held by mounted rows', async () => {
    const { pending, resolve } = manualResolver();
    const orphaned: MobileResolvedRemoteMedia[] = [];
    const queue = createRemoteMediaResolveQueue(
      { resolve, onOrphanResolved: (media) => orphaned.push(media) },
      { maxConcurrent: 1, maxCacheBytes: 2_000 },
    );
    const resolveOne = async (name: string): Promise<MobileResolvedRemoteMedia> => {
      const promise = queue.request(imageRequest(name));
      await flush();
      pending.at(-1)?.resolve(resolvedMedia(name, { size: 1_000 }));
      return promise;
    };

    await resolveOne('a.png');
    await resolveOne('b.png');
    expect(queue.peekFresh(imageRequest('a.png').url)).not.toBeNull();
    await resolveOne('c.png');

    expect(queue.peekFresh(imageRequest('a.png').url)).not.toBeNull();
    expect(queue.peekFresh(imageRequest('b.png').url)).toBeNull();
    expect(queue.peekFresh(imageRequest('c.png').url)).not.toBeNull();
    expect(orphaned).toEqual([]);
    expect(queue.releaseAll().map((media) => media.ossKey).sort()).toEqual([
      'key/a.png',
      'key/b.png',
      'key/c.png',
    ]);
  });

  it('dedupes concurrent requests for the same url into one resolve call', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });

    const p1 = queue.request(imageRequest('a.png'));
    const p2 = queue.request(imageRequest('a.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(1);

    pending[0]?.resolve(resolvedMedia('a.png'));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
  });

  it('caps in-flight resolves at maxConcurrent and drains the queue afterwards', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve }, { maxConcurrent: 2 });

    const p1 = queue.request(imageRequest('a.png'));
    const p2 = queue.request(imageRequest('b.png'));
    const p3 = queue.request(imageRequest('c.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(queue.stats()).toEqual({ inFlight: 2, queued: 1 });

    pending[0]?.resolve(resolvedMedia('a.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(3);

    pending[1]?.resolve(resolvedMedia('b.png'));
    pending[2]?.resolve(resolvedMedia('c.png'));
    await Promise.all([p1, p2, p3]);
    await flush();
    expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 });
  });

  it('front requests jump ahead of queued thumbnails', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve }, { maxConcurrent: 1 });

    void queue.request(imageRequest('a.png')).catch(() => undefined);
    void queue.request(imageRequest('b.png')).catch(() => undefined);
    const viewer = queue.request(imageRequest('viewer.png'), { front: true });
    await flush();

    pending[0]?.resolve(resolvedMedia('a.png'));
    await flush();
    expect(resolve.mock.calls[1]?.[0]?.url).toBe('xdt-image://cache/viewer.png');
    pending[1]?.resolve(resolvedMedia('viewer.png'));
    await viewer;
  });

  it.each([false, true])('promotes an already queued url on a front request (cachedOnly: %s)', async (cachedOnly) => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve }, { maxConcurrent: 1 });

    void queue.request(imageRequest('a.png')).catch(() => undefined);
    void queue.request(imageRequest('b.png')).catch(() => undefined);
    const promoted = queue.request(imageRequest('c.png'));
    const viewer = queue.request(imageRequest('c.png'), { front: true, cachedOnly });
    if (cachedOnly) await expect(viewer).rejects.toThrow('这个媒体还没有缓存到手机上');
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 2 });
    await flush();

    pending[0]?.resolve(resolvedMedia('a.png'));
    await flush();
    expect(resolve.mock.calls[1]?.[0]?.url).toBe('xdt-image://cache/c.png');
    pending[1]?.resolve(resolvedMedia('c.png'));
    await promoted;
    if (!cachedOnly) await viewer;
  });

  it('serves fresh cache hits without re-resolving, and re-resolves stale entries', async () => {
    const resolve = vi.fn(async (media: RemoteMediaRequest) => resolvedMedia(media.url));
    let fresh = true;
    const queue = createRemoteMediaResolveQueue({ resolve, isFresh: () => fresh });

    await queue.request(imageRequest('a.png'));
    await queue.request(imageRequest('a.png'));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(queue.peekFresh('xdt-image://cache/a.png')).not.toBeNull();

    fresh = false;
    expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
    await queue.request(imageRequest('a.png'));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('rejects all waiters on failure and negative-caches within errorTtlMs', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const resolve = vi.fn(async (media: RemoteMediaRequest) => {
        if (fail) throw new Error('desktop offline');
        return resolvedMedia(media.url);
      });
      const queue = createRemoteMediaResolveQueue({ resolve }, { errorTtlMs: 20_000 });

      const p1 = queue.request(imageRequest('a.png'));
      const p2 = queue.request(imageRequest('a.png'));
      await expect(p1).rejects.toThrow('desktop offline');
      await expect(p2).rejects.toThrow('desktop offline');
      expect(resolve).toHaveBeenCalledTimes(1);

      await expect(queue.request(imageRequest('a.png'))).rejects.toThrow('desktop offline');
      expect(resolve).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(20_001);
      fail = false;
      await expect(queue.request(imageRequest('a.png'))).resolves.toMatchObject({ previewable: true });
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort removes a queued url with no other waiters but leaves in-flight resolves running', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve }, { maxConcurrent: 1 });

    const inflightCtl = new AbortController();
    const queuedCtl = new AbortController();
    const inflight = queue.request(imageRequest('a.png'), { signal: inflightCtl.signal });
    const queued = queue.request(imageRequest('b.png'), { signal: queuedCtl.signal });
    await flush();
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 1 });

    queuedCtl.abort();
    await expect(queued).rejects.toThrow('取消');
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 0 });

    inflightCtl.abort();
    pending[0]?.resolve(resolvedMedia('a.png'));
    await expect(inflight).resolves.toMatchObject({ ossKey: 'key/a.png' });
    expect(queue.peekFresh('xdt-image://cache/a.png')).not.toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('detaches cancelled thumbnail waiters before a shared in-flight resolve finishes', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });
    const thumb = { ...imageRequest('shared.png'), thumbnail: true };
    const visible = queue.request(thumb);
    const delivered = vi.fn();
    const cancelled = vi.fn();
    for (let i = 0; i < 8; i++) {
      const controller = new AbortController();
      void queue.request(thumb, { signal: controller.signal }).then(delivered, cancelled);
      controller.abort();
    }
    await Promise.resolve();
    expect(cancelled).toHaveBeenCalledTimes(8);
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('取消') }));
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 0 });

    const result = resolvedMedia('shared.png');
    pending[0]!.resolve(result);
    await expect(visible).resolves.toBe(result);
    expect(delivered).not.toHaveBeenCalled();
    await expect(queue.request(thumb, { cachedOnly: true })).resolves.toBe(result);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('lets a returning row rejoin the same thumbnail after its last waiter leaves', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });
    const thumb = { ...imageRequest('return.png'), thumbnail: true };
    const controller = new AbortController();
    const first = queue.request(thumb, { signal: controller.signal });
    controller.abort();
    const returning = queue.request(thumb);
    expect(resolve).toHaveBeenCalledTimes(1);
    const result = resolvedMedia('return.png');
    pending[0]!.resolve(result);
    await expect(first).rejects.toThrow('取消');
    await expect(returning).resolves.toBe(result);
  });

  it('keeps a queued url alive when only one of multiple waiters aborts', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve }, { maxConcurrent: 1 });

    void queue.request(imageRequest('a.png')).catch(() => undefined);
    const ctl = new AbortController();
    const aborting = queue.request(imageRequest('b.png'), { signal: ctl.signal });
    const surviving = queue.request(imageRequest('b.png'));
    await flush();

    ctl.abort();
    await expect(aborting).rejects.toThrow('取消');

    pending[0]?.resolve(resolvedMedia('a.png'));
    await flush();
    pending[1]?.resolve(resolvedMedia('b.png'));
    await expect(surviving).resolves.toMatchObject({ ossKey: 'key/b.png' });
  });

  it('forceRefresh bypasses a fresh cache entry, overwrites it, and passes skipCache downstream', async () => {
    let seq = 0;
    const resolve = vi.fn(async (media: RemoteMediaRequest) => {
      seq += 1;
      return resolvedMedia(media.url, { url: `https://oss.example/v${seq}` });
    });
    const queue = createRemoteMediaResolveQueue({ resolve });

    const first = await queue.request(imageRequest('a.png'));
    expect(first.url).toBe('https://oss.example/v1');
    const localCopyHooks = expect.objectContaining({ onLocalCopy: expect.any(Function) });
    expect(resolve).toHaveBeenNthCalledWith(1, expect.objectContaining({ url: 'xdt-image://cache/a.png' }), undefined, localCopyHooks);
    const refreshed = await queue.request(imageRequest('a.png'), { forceRefresh: true });
    expect(refreshed.url).toBe('https://oss.example/v2');
    expect(resolve).toHaveBeenNthCalledWith(2, expect.objectContaining({ url: 'xdt-image://cache/a.png' }), { skipCache: true }, localCopyHooks);
    expect(queue.peekFresh('xdt-image://cache/a.png')?.url).toBe('https://oss.example/v2');
  });

  it('evict drops a cached entry so the next request re-resolves', async () => {
    const resolve = vi.fn(async (media: RemoteMediaRequest) => resolvedMedia(media.url));
    const queue = createRemoteMediaResolveQueue({ resolve });

    await queue.request(imageRequest('a.png'));
    const evicted = queue.evict('xdt-image://cache/a.png');
    expect(evicted?.ossKey).toBe('key/xdt-image://cache/a.png');
    expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();

    await queue.request(imageRequest('a.png'));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps only a small cleanup record after evicting inline bytes', async () => {
    const resolve = vi.fn(async (media: RemoteMediaRequest) => resolvedMedia(media.url, {
      ossKey: 'key/inline',
      inlineBase64: 'large-inline-payload',
    }));
    const onOrphanResolved = vi.fn();
    const queue = createRemoteMediaResolveQueue({ resolve, onOrphanResolved });

    await queue.request(imageRequest('a.png'));
    queue.evict('xdt-image://cache/a.png');

    expect(onOrphanResolved).not.toHaveBeenCalled();
    const released = queue.releaseAll();
    expect(released).toEqual([
      expect.objectContaining({ ossKey: 'key/inline', url: '' }),
    ]);
    expect(released[0]).not.toHaveProperty('inlineBase64');
    expect(queue.releaseAll()).toEqual([]);
  });

  it('releaseAll empties the cache and returns every resolved entry', async () => {
    const resolve = vi.fn(async (media: RemoteMediaRequest) => resolvedMedia(media.url));
    const queue = createRemoteMediaResolveQueue({ resolve });

    await queue.request(imageRequest('a.png'));
    await queue.request(imageRequest('b.png'));
    const released = queue.releaseAll();
    expect(released.map((m) => m.ossKey).sort()).toEqual([
      'key/xdt-image://cache/a.png',
      'key/xdt-image://cache/b.png',
    ]);
    expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
    expect(queue.releaseAll()).toEqual([]);
  });

  it('lets forceRefresh punch through and clear the negative cache (explicit user retry)', async () => {
    const { pending, resolve } = manualResolver();
    let clock = 1_000;
    const queue = createRemoteMediaResolveQueue({ resolve, now: () => clock }, { errorTtlMs: 20_000 });

    const p1 = queue.request(imageRequest('a.png'));
    await flush();
    pending[0]?.reject(new Error('desktop offline'));
    await expect(p1).rejects.toThrow('desktop offline');

    clock += 1_000;
    await expect(queue.request(imageRequest('a.png'))).rejects.toThrow('desktop offline');

    const p2 = queue.request(imageRequest('a.png'), { forceRefresh: true });
    await flush();
    expect(resolve).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(resolvedMedia('a.png'));
    await expect(p2).resolves.toMatchObject({ ossKey: 'key/a.png' });

    const p3 = queue.request(imageRequest('a.png'));
    await expect(p3).resolves.toMatchObject({ ossKey: 'key/a.png' });
  });

  it('rejects queued (not in-flight) requests on releaseAll instead of uploading them post-exit', async () => {
    const { pending, resolve } = manualResolver();
    const onOrphanResolved = vi.fn();
    const queue = createRemoteMediaResolveQueue({ resolve, onOrphanResolved }, { maxConcurrent: 1 });

    const p1 = queue.request(imageRequest('a.png'));
    const p2 = queue.request(imageRequest('b.png'));
    await flush();
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 1 });

    queue.releaseAll();
    await expect(p2).rejects.toThrow('已取消取回远程媒体');
    pending[0]?.resolve(resolvedMedia('a.png'));
    await expect(p1).resolves.toMatchObject({ ossKey: 'key/a.png' });
    await flush();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(onOrphanResolved).toHaveBeenCalledTimes(1);
  });

  it('defers cleanup of a refresh-replaced entry until final releaseAll', async () => {
    const { pending, resolve } = manualResolver();
    const onOrphanResolved = vi.fn();
    const queue = createRemoteMediaResolveQueue({ resolve, onOrphanResolved });

    const p1 = queue.request(imageRequest('a.png'));
    await flush();
    pending[0]?.resolve(resolvedMedia('a.png', { ossKey: 'key/old' }));
    await p1;

    const p2 = queue.request(imageRequest('a.png'), { forceRefresh: true });
    await flush();
    pending[1]?.resolve(resolvedMedia('a.png', { ossKey: 'key/new' }));
    await p2;
    expect(onOrphanResolved).not.toHaveBeenCalled();

    const p3 = queue.request(imageRequest('a.png'), { forceRefresh: true });
    await flush();
    pending[2]?.resolve(resolvedMedia('a.png', { ossKey: 'key/new' }));
    await p3;
    expect(onOrphanResolved).not.toHaveBeenCalled();

    expect(queue.releaseAll().map((m) => m.ossKey).sort()).toEqual(['key/new', 'key/old']);
  });

  it('re-flies forceRefresh with skipCache instead of joining an in-flight plain resolve', async () => {
    const { pending, resolve } = manualResolver();
    const queue = createRemoteMediaResolveQueue({ resolve });

    const plain = queue.request(imageRequest('a.png'));
    await flush();
    const forced = queue.request(imageRequest('a.png'), { forceRefresh: true, front: true });
    await flush();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0]?.[1]).toBeUndefined();

    pending[0]?.resolve(resolvedMedia('a.png', { ossKey: 'key/stale' }));
    await expect(plain).resolves.toMatchObject({ ossKey: 'key/stale' });

    await flush();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[1]?.[1]).toEqual({ skipCache: true });
    pending[1]?.resolve(resolvedMedia('a.png', { ossKey: 'key/fresh' }));
    await expect(forced).resolves.toMatchObject({ ossKey: 'key/fresh' });
    expect(queue.peekFresh('xdt-image://cache/a.png')?.ossKey).toBe('key/fresh');
  });

  it('evicts a proven-bad cache entry but defers its OSS cleanup until final release', async () => {
    const { pending, resolve } = manualResolver();
    const onOrphanResolved = vi.fn();
    let clock = 1_000;
    const queue = createRemoteMediaResolveQueue({ resolve, now: () => clock, onOrphanResolved });

    const p1 = queue.request(imageRequest('a.png'));
    await flush();
    pending[0]?.resolve(resolvedMedia('a.png', { ossKey: 'key/bad' }));
    await p1;

    const p2 = queue.request(imageRequest('a.png'), { forceRefresh: true });
    await flush();
    pending[1]?.reject(new Error('desktop offline'));
    await expect(p2).rejects.toThrow('desktop offline');
    expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
    expect(onOrphanResolved).not.toHaveBeenCalled();

    clock += 30_000;
    const p3 = queue.request(imageRequest('a.png'));
    await flush();
    expect(resolve).toHaveBeenCalledTimes(3);
    pending[2]?.resolve(resolvedMedia('a.png', { ossKey: 'key/new' }));
    await expect(p3).resolves.toMatchObject({ ossKey: 'key/new' });
    expect(queue.releaseAll().map((media) => media.ossKey).sort()).toEqual(['key/bad', 'key/new']);
  });

  it('routes in-flight resolves that complete after releaseAll to onOrphanResolved', async () => {
    const { pending, resolve } = manualResolver();
    const onOrphanResolved = vi.fn();
    const queue = createRemoteMediaResolveQueue({ resolve, onOrphanResolved });

    const p1 = queue.request(imageRequest('a.png'));
    await flush();
    expect(queue.stats().inFlight).toBe(1);

    const released = queue.releaseAll();
    expect(released).toEqual([]);

    pending[0]?.resolve(resolvedMedia('a.png'));
    await expect(p1).resolves.toMatchObject({ ossKey: 'key/a.png' });
    expect(onOrphanResolved).toHaveBeenCalledTimes(1);
    expect(onOrphanResolved).toHaveBeenCalledWith(expect.objectContaining({ ossKey: 'key/a.png' }));
    expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
  });

  describe('local-copy upgrade', () => {
    const localCopy = (ossKey: string): MobileResolvedRemoteMedia => ({
      url: 'file:///cache/a.png',
      ossKey,
      mimeType: 'image/png',
      size: 1024,
      expiresAt: '9999-12-31T00:00:00.000Z',
      previewable: true,
    });

    it('serves the local file to later requests without re-resolving', async () => {
      const { pending, resolve } = manualResolver();
      const queue = createRemoteMediaResolveQueue({ resolve });

      const p1 = queue.request(imageRequest('a.png'));
      await flush();
      pending[0]?.resolve(resolvedMedia('a.png'));
      await expect(p1).resolves.toMatchObject({ url: 'https://oss.example/a.png?sig=1' });

      pending[0]?.hooks?.onLocalCopy(localCopy('key/a.png'));

      await expect(queue.request(imageRequest('a.png'))).resolves.toMatchObject({
        url: 'file:///cache/a.png',
      });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(queue.peekFresh('xdt-image://cache/a.png')?.url).toBe('file:///cache/a.png');
    });

    it('keeps the oss key so leaving the screen still deletes the object', async () => {
      const { pending, resolve } = manualResolver();
      const queue = createRemoteMediaResolveQueue({ resolve });

      const p1 = queue.request(imageRequest('a.png'));
      await flush();
      pending[0]?.resolve(resolvedMedia('a.png'));
      await p1;
      pending[0]?.hooks?.onLocalCopy(localCopy('key/a.png'));

      expect(queue.releaseAll()).toEqual([
        expect.objectContaining({ url: 'file:///cache/a.png', ossKey: 'key/a.png' }),
      ]);
    });

    it('drops an upgrade whose object was already replaced by a forced refresh', async () => {
      const { pending, resolve } = manualResolver();
      const queue = createRemoteMediaResolveQueue({ resolve });

      const p1 = queue.request(imageRequest('a.png'));
      await flush();
      pending[0]?.resolve(resolvedMedia('a.png', { ossKey: 'key/old' }));
      await p1;

      const p2 = queue.request(imageRequest('a.png'), { forceRefresh: true });
      await flush();
      pending[1]?.resolve(resolvedMedia('a.png', { ossKey: 'key/new' }));
      await p2;

      pending[0]?.hooks?.onLocalCopy(localCopy('key/old'));
      expect(queue.peekFresh('xdt-image://cache/a.png')).toMatchObject({
        ossKey: 'key/new',
        url: 'https://oss.example/a.png?sig=1',
      });
    });

    it('drops an upgrade that lands after releaseAll instead of reviving the entry', async () => {
      const { pending, resolve } = manualResolver();
      const queue = createRemoteMediaResolveQueue({ resolve });

      const p1 = queue.request(imageRequest('a.png'));
      await flush();
      pending[0]?.resolve(resolvedMedia('a.png'));
      await p1;
      queue.releaseAll();

      pending[0]?.hooks?.onLocalCopy(localCopy('key/a.png'));
      expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
    });

    it('does not create a cache entry when the key was never cached', async () => {
      const { pending, resolve } = manualResolver();
      const queue = createRemoteMediaResolveQueue({ resolve });

      const p1 = queue.request(imageRequest('a.png'));
      await flush();
      pending[0]?.reject(new Error('boom'));
      await expect(p1).rejects.toThrow('boom');

      pending[0]?.hooks?.onLocalCopy(localCopy('key/a.png'));
      expect(queue.peekFresh('xdt-image://cache/a.png')).toBeNull();
    });
  });
});

it('joins an in-flight thumbnail for a preview without starting another request', async () => {
  const { pending, resolve } = manualResolver();
  const queue = createRemoteMediaResolveQueue({ resolve });
  const thumb = { ...imageRequest('already-loading.png'), thumbnail: true };
  const controller = new AbortController();
  const row = queue.request(thumb, { signal: controller.signal }).catch(() => null);
  const preview = queue.request(thumb, { cachedOnly: true });
  controller.abort();
  const hit = resolvedMedia('small.webp');
  pending[0]!.resolve(hit);
  await expect(preview).resolves.toBe(hit);
  expect(await row).toBeNull();
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('returns an already queued thumbnail to both row and viewer without taking another transfer slot', async () => {
  const { pending, resolve } = manualResolver();
  const hit = resolvedMedia('cached-thumb.webp');
  const lookupDiskImage = vi.fn(async () => hit);
  const queue = createRemoteMediaResolveQueue({ resolve, lookupDiskImage }, { maxConcurrent: 1 });
  const blocker = queue.request(imageRequest('busy.png'));
  const thumb = { ...imageRequest('row.png'), thumbnail: true };
  const row = queue.request(thumb);
  const first = queue.request(thumb, { cachedOnly: true });
  const second = queue.request(thumb, { cachedOnly: true });
  await expect(Promise.all([first, second, row])).resolves.toEqual([hit, hit, hit]);
  await expect(queue.request(thumb, { cachedOnly: true })).resolves.toBe(hit);
  expect(lookupDiskImage).toHaveBeenCalledTimes(1);
  pending[0]!.resolve(resolvedMedia('busy.png'));
  await blocker;
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('discards preview-only disk reads after a source switch without resolving the original', async () => {
  const { resolve } = manualResolver();
  let source = 'first';
  const queue = createRemoteMediaResolveQueue({
    resolve, sourceKey: url => source + url, shouldRevalidate: () => true,
    lookupCachedPreview: async () => resolvedMedia('stale'),
  });
  const thumb = { ...imageRequest('switched'), thumbnail: true };
  const preview = queue.request(thumb, { cachedOnly: true });
  source = 'second';
  await expect(preview).rejects.toThrow('取消');
  expect(queue.peekFresh(thumb.url)).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
});

it('keeps a slot available while prefetching the two neighbors and promotes the selected one', async () => {
  const { pending, resolve } = manualResolver();
  const queue = createRemoteMediaResolveQueue({ resolve });
  const left = queue.request(imageRequest('left.png'), { prefetch: true });
  const right = queue.request(imageRequest('right.png'), { prefetch: true });
  expect(pending[0].hooks?.prefetch).toBe(true);
  expect(queue.stats()).toEqual({ inFlight: 1, queued: 1 });
  await queue.request(imageRequest('right.png'), { front: true, cachedOnly: true }).catch(() => undefined);
  expect(pending[1].hooks?.prefetch).toBe(false);
  expect(pending.map(item => item.media.url)).toEqual([imageRequest('left.png').url, imageRequest('right.png').url]);
  pending[0]!.resolve(resolvedMedia('left.png'));
  pending[1]!.resolve(resolvedMedia('right.png'));
  await Promise.all([left, right]);
});

it('keeps the last tap ahead of a slow disk miss and shares a probe on immediate reopen', async () => {
  const { pending, resolve } = manualResolver();
  const late = Promise.withResolvers<null>();
  const lookupDiskImage = vi.fn(async (media: RemoteMediaRequest) => media.url.endsWith('old.png') ? late.promise : null);
  const queue = createRemoteMediaResolveQueue({ resolve, lookupDiskImage }, { maxConcurrent: 1 });
  const first = queue.request(imageRequest('block.png'));
  const old = queue.request(imageRequest('old.png'), { front: true });
  const current = queue.request(imageRequest('new.png'), { front: true });
  const reopened = queue.request(imageRequest('new.png'), { front: true });
  late.resolve(null);
  await flush();
  expect(lookupDiskImage).toHaveBeenCalledTimes(2);
  pending[0]!.resolve(resolvedMedia('block.png'));
  await first;
  await flush();
  expect(pending[1]!.media.url).toBe(imageRequest('new.png').url);
  pending[1]!.resolve(resolvedMedia('new.png'));
  await Promise.all([current, reopened]);
  await flush();
  pending[2]!.resolve(resolvedMedia('old.png'));
  await old;
});

it('does not deliver the previous account’s pending disk or transfer result after switching accounts', async () => {
  const { pending, resolve } = manualResolver();
  const hit = Promise.withResolvers<MobileResolvedRemoteMedia>();
  let owner = 'a';
  const queue = createRemoteMediaResolveQueue({
    resolve, sourceKey: url => owner + url, lookupDiskImage: () => hit.promise,
  }, { maxConcurrent: 1 });
  const image = imageRequest('first.png');
  const network = queue.request(image);
  const disk = queue.request({ ...image, thumbnail: true }, { cachedOnly: true });
  owner = 'b';
  const current = queue.request(image);
  const stale = resolvedMedia('stale.png');
  hit.resolve(stale);
  pending[0]!.resolve(stale);
  expect((await Promise.allSettled([network, disk])).map(result => result.status)).toEqual(['rejected', 'rejected']);
  await flush();
  expect(queue.peekFresh(image.url)).toBeNull();
  const fresh = resolvedMedia('fresh.png');
  pending[1]!.resolve(fresh);
  await expect(current).resolves.toBe(fresh);
});

it.each(['abort', 'release', 'cached'])('keeps a shared stream until its last recipient is done (%s)', async mode => {
  const { recordPeerMediaPlayback } = await import('@/device-link/peerFileRegistry');
  const { resolveMobileRemoteMedia } = await import('@/session/remoteMedia');
  const fetched = { ossKey: '', size: 2_000_000, mimeType: 'video/mp4' };
  const close = vi.fn(async () => {});
  recordPeerMediaPlayback(fetched, { url: 'http://127.0.0.1:10000/opaque', isOpen: () => !close.mock.calls.length, close });
  const media = { kind: 'video' as const, url: 'xdt-file://open?path=/movie.mp4' };
  const resolve = vi.fn(() => resolveMobileRemoteMedia(media,
    { fetchRemoteMedia: async () => fetched, presignGet: vi.fn() }));
  const queue = createRemoteMediaResolveQueue({ resolve });
  const first = queue.request(media);
  if (mode === 'cached') await first;
  const [left, right] = await Promise.all([first, queue.request(media)]);
  expect(resolve).toHaveBeenCalledOnce();
  if (mode === 'release') left.protectLocalFile!()();
  else left.closeUnusedStream!();
  left.closeUnusedStream!();
  expect(close).not.toHaveBeenCalled();
  expect(right.isAvailable!()).toBe(true);
  const release = right.protectLocalFile!();
  release();
  release();
  expect(close).toHaveBeenCalledOnce();
});

it('revalidates every file request, reports progress to live waiters, and never hands files to media viewers', async () => {
  const { pending, resolve } = manualResolver();
  const queue = createRemoteMediaResolveQueue({ resolve, shouldRevalidate: media => media.kind === 'file' });
  const file = { kind: 'file' as const, url: 'xdt-file://open?path=/clip.mp4' };
  const left = new AbortController();
  const cancelled = vi.fn();
  const progress = vi.fn();
  void queue.request(file, { signal: left.signal, onProgress: cancelled }).catch(cancelled);
  await flush();
  left.abort();
  await flush();
  expect(cancelled).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  const returned = queue.request(file, { onProgress: progress });
  pending[0]!.hooks!.onProgress(5, 10);
  expect(progress).toHaveBeenCalledExactlyOnceWith(5, 10);
  expect(cancelled).toHaveBeenCalledOnce();
  pending[0]!.resolve(resolvedMedia('clip.mp4', { url: 'file:///staged/1' }));
  await returned;
  expect(resolve).toHaveBeenCalledTimes(1);

  const video = queue.request({ kind: 'video', url: file.url });
  const again = queue.request(file);
  await flush();
  expect(resolve).toHaveBeenCalledTimes(3);
  pending[1]!.resolve(resolvedMedia('clip.mp4', { url: 'http://127.0.0.1/clip' }));
  pending[2]!.resolve(resolvedMedia('clip.mp4', { url: 'file:///staged/2' }));
  expect((await video).url).toBe('http://127.0.0.1/clip');
  expect((await again).url).toBe('file:///staged/2');
});
