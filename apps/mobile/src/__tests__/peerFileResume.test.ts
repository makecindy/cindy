import { describe, expect, it, vi } from 'vitest';
import { createPeerDownloadResumeStore, createPeerFileResumeStore } from '@/device-link/peerFileResume';

describe('createPeerFileResumeStore', () => {
  it('saves and hands off a partial download scoped by owner, device, and url', () => {
    let now = 10_000;
    const store = createPeerFileResumeStore({ now: () => now });
    const dispose = vi.fn();

    expect(store.save({
      owner: '["cn","u1"]',
      device: 'mac-1',
      url: '/tmp/report.pdf',
      uri: 'file:///cache/partial-1',
      received: 2_000_000,
      totalSize: 3_100_000,
      mimeType: 'application/pdf',
      version: 'v1',
      dispose,
    })).toBe(true);
    expect(store.size()).toBe(1);
    expect(store.bytes()).toBe(2_000_000);

    expect(store.take('["cn","u2"]', 'mac-1', '/tmp/report.pdf')).toBeNull();

    const taken = store.take('["cn","u1"]', 'mac-1', '/tmp/report.pdf');
    expect(taken).toMatchObject({ uri: 'file:///cache/partial-1', received: 2_000_000, totalSize: 3_100_000, version: 'v1' });
    expect(dispose).not.toHaveBeenCalled();
    expect(store.size()).toBe(0);
    expect(store.bytes()).toBe(0);
    expect(store.take('["cn","u1"]', 'mac-1', '/tmp/report.pdf')).toBeNull();
  });

  it('evicts oldest entries on entry-count and byte-budget limits and disposes evicted files', () => {
    let now = 1_000;
    const store = createPeerFileResumeStore({ maxEntries: 2, maxBytes: 1000, now: () => now });
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const disposeC = vi.fn();

    expect(store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u-a', received: 600, totalSize: 1200, mimeType: 'application/pdf', version: 'v1', dispose: disposeA })).toBe(true);
    now += 10;
    expect(store.save({ owner: 'o', device: 'd', url: '/b', uri: 'u-b', received: 500, totalSize: 1200, mimeType: 'application/pdf', version: 'v1', dispose: disposeB })).toBe(true);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(store.bytes()).toBe(500);

    now += 10;
    expect(store.save({ owner: 'o', device: 'd', url: '/c', uri: 'u-c', received: 400, totalSize: 1200, mimeType: 'application/pdf', version: 'v1', dispose: disposeC })).toBe(true);
    expect(store.size()).toBe(2);
    expect(store.bytes()).toBe(900);

    const disposeD = vi.fn();
    expect(store.save({ owner: 'o', device: 'd', url: '/d', uri: 'u-d', received: 100, totalSize: 1200, mimeType: 'application/pdf', version: 'v1', dispose: disposeD })).toBe(true);
    expect(disposeB).toHaveBeenCalledTimes(1);
    expect(disposeC).not.toHaveBeenCalled();
    expect(store.size()).toBe(2);
    expect(store.bytes()).toBe(500);
  });

  it('expires entries after TTL and clears cleanly on device reset or account switch', () => {
    let now = 5_000;
    const store = createPeerFileResumeStore({ ttlMs: 60_000, now: () => now });
    const dispose1 = vi.fn();
    const dispose2 = vi.fn();
    const dispose3 = vi.fn();

    store.save({ owner: 'o', device: 'mac-1', url: '/1', uri: 'u1', received: 100, totalSize: 500, mimeType: 'application/pdf', version: 'v1', dispose: dispose1 });
    store.save({ owner: 'o', device: 'mac-2', url: '/2', uri: 'u2', received: 100, totalSize: 500, mimeType: 'application/pdf', version: 'v1', dispose: dispose2 });

    store.clearForDevice('mac-1');
    expect(dispose1).toHaveBeenCalledTimes(1);
    expect(dispose2).not.toHaveBeenCalled();

    now += 60_001;
    expect(store.take('o', 'mac-2', '/2')).toBeNull();
    expect(dispose2).toHaveBeenCalledTimes(1);

    store.save({ owner: 'o', device: 'mac-3', url: '/3', uri: 'u3', received: 100, totalSize: 500, mimeType: 'application/pdf', version: 'v1', dispose: dispose3 });
    store.clearAll();
    expect(dispose3).toHaveBeenCalledTimes(1);
    expect(store.size()).toBe(0);
  });

  it('rejects invalid, empty, or already-complete downloads', () => {
    const store = createPeerFileResumeStore({ maxBytes: 1000 });
    const dispose = vi.fn();
    expect(store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u', received: 0, totalSize: 500, mimeType: 'text/plain', version: 'v1', dispose })).toBe(false);
    expect(store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u', received: 500, totalSize: 500, mimeType: 'text/plain', version: 'v1', dispose })).toBe(false);
    expect(store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u', received: 100, totalSize: 500, mimeType: 'text/plain', version: '   ', dispose })).toBe(false);
    expect(store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u', received: 1001, totalSize: 2000, mimeType: 'text/plain', version: 'v1', dispose })).toBe(false);
    expect(store.size()).toBe(0);
  });

  it('disposes an abandoned partial at expiry and cancels the timer when cleared', () => {
    vi.useFakeTimers();
    try {
      const store = createPeerFileResumeStore({ ttlMs: 60_000, now: () => Date.now() });
      const dispose = vi.fn();
      store.save({ owner: 'o', device: 'd', url: '/a', uri: 'u', received: 100, totalSize: 500,
        mimeType: 'text/plain', version: 'v1', dispose });
      vi.advanceTimersByTime(60_000);
      expect(dispose).toHaveBeenCalledOnce();
      expect(store.size()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      store.save({ owner: 'o', device: 'd', url: '/b', uri: 'u', received: 100, totalSize: 500,
        mimeType: 'text/plain', version: 'v1', dispose });
      store.clearAll();
      expect(vi.getTimerCount()).toBe(0);
      expect(dispose).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps larger interrupted videos longer without changing ordinary files and drops them on sign-out', () => {
  vi.useFakeTimers();
  const store = createPeerDownloadResumeStore();
  try {
    const video = { owner: 'o', device: 'mac', url: 'movie', uri: 'file:///movie', received: 90 * 1024 ** 2,
      totalSize: 200 * 1024 ** 2, version: 'v1', mimeType: 'video/mp4', dispose: vi.fn() };
    const doc = { ...video, url: 'doc', mimeType: 'application/pdf', dispose: vi.fn() };
    expect(store.save(video)).toBe(true);
    expect(store.save(doc)).toBe(false);
    expect(store.save({ ...doc, received: 300 })).toBe(true);
    vi.advanceTimersByTime(30 * 60_000);
    expect(doc.dispose).toHaveBeenCalledOnce();
    expect(video.dispose).not.toHaveBeenCalled();
    expect(store.take('o', 'mac', 'movie')?.received).toBe(video.received);
    store.save(video);
    vi.advanceTimersByTime(6 * 60 * 60_000);
    expect(video.dispose).toHaveBeenCalledOnce();
    store.save(video);
    store.clearAll();
    expect(video.dispose).toHaveBeenCalledTimes(2);
  } finally {
    store.clearAll();
    vi.useRealTimers();
  }
});
