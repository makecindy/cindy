import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProjectIconCache,
  PROJECT_ICON_FAILURE_BACKOFF_MS,
  PROJECT_ICON_REMOTE_CONCURRENCY,
  type CachedRemoteAutoIconEntry,
} from '../projectIconCache.js';
import { PROJECT_AUTO_ICON_HIT_TTL_MS, PROJECT_AUTO_ICON_MISS_TTL_MS } from '../projectAutomaticIconExpiry.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const PNG_BYTES_2 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_DATA_URL_2 = `data:image/png;base64,${PNG_BYTES_2.toString('base64')}`;

function createHarness() {
  let nowMs = Date.parse('2026-12-07T00:00:00.000Z');
  let owner = 'cloud:user-a';
  const blobs = new Map<string, Uint8Array>();
  const cacheIndex = new Map<string, string>();
  const autoEntries = new Map<string, CachedRemoteAutoIconEntry>();
  const fetchRemoteImage = vi.fn();
  const fetchRemoteAutoIcon = vi.fn();
  const readLocalAutoEntry = vi.fn();
  const resolveLocalAutoIcon = vi.fn();

  const cache = createProjectIconCache({
    now: () => nowMs,
    localBlob: async (url) => (blobs.has(url) ? url : null),
    scope: () => {
      const capturedOwner = owner;
      const assertCurrent = () => {
        if (owner !== capturedOwner) throw new Error('OWNER_CHANGED');
      };
      return {
        key: capturedOwner,
        assertCurrent,
        getBlob: async (cacheKey) => {
          assertCurrent();
          const url = cacheIndex.get(`${capturedOwner}\n${cacheKey}`) ?? null;
          return url && blobs.has(url) ? url : null;
        },
        putBlob: async (cacheKey, bytes) => {
          assertCurrent();
          const hash = createHash('sha256').update(bytes).digest('hex');
          const url = `cindy-media://blobs/${hash}.png`;
          blobs.set(url, bytes);
          cacheIndex.set(`${capturedOwner}\n${cacheKey}`, url);
          return url;
        },
        readAutoEntry: (entryKey) => {
          assertCurrent();
          return autoEntries.get(`${capturedOwner}\n${entryKey}`) ?? null;
        },
        writeAutoEntry: async (entryKey, entry) => {
          assertCurrent();
          autoEntries.set(`${capturedOwner}\n${entryKey}`, entry);
        },
      };
    },
    fetchRemoteImage,
    fetchRemoteAutoIcon,
    readLocalAutoEntry,
    resolveLocalAutoIcon,
    clearRemoteAutoEntriesForDevice: async (deviceId) => {
      const prefix = `${owner}\n${deviceId}\n`;
      for (const key of autoEntries.keys()) {
        if (key.startsWith(prefix)) autoEntries.delete(key);
      }
    },
    clearAllRemoteAutoEntries: async () => {
      autoEntries.clear();
    },
    sniff: (bytes) => (bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : null),
  });

  return {
    cache,
    blobs,
    autoEntries,
    fetchRemoteImage,
    fetchRemoteAutoIcon,
    readLocalAutoEntry,
    resolveLocalAutoIcon,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setOwner: (next: string) => {
      owner = next;
    },
  };
}

describe('createProjectIconCache', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caches remote manual project icons permanently by blob hash without TTL re-fetches', async () => {
    const h = createHarness();
    const remoteBlob = `cindy-media://blobs/${createHash('sha256').update(PNG_BYTES).digest('hex')}.png`;
    h.fetchRemoteImage.mockResolvedValue(PNG_DATA_URL);

    const [first, second] = await Promise.all([
      h.cache.resolveImage({ deviceId: 'mac-1', projectKey: 'local:/repo', icon: remoteBlob, fetch: true }),
      h.cache.resolveImage({ deviceId: 'mac-1', projectKey: 'local:/repo', icon: remoteBlob, fetch: true }),
    ]);
    expect(first).toMatch(/^cindy-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    expect(second).toBe(first);
    expect(h.fetchRemoteImage).toHaveBeenCalledTimes(1);

    h.advance(7 * 24 * 60 * 60_000);
    const cached = await h.cache.resolveImage({
      deviceId: 'mac-1',
      projectKey: 'local:/repo',
      icon: remoteBlob,
      fetch: false,
    });
    expect(cached).toBe(first);
    expect(h.fetchRemoteImage).toHaveBeenCalledTimes(1);

    const nextBlob = `cindy-media://blobs/${createHash('sha256').update(PNG_BYTES_2).digest('hex')}.png`;
    const nextRequest = { deviceId: 'mac-1', projectKey: 'local:/repo', icon: nextBlob, fetch: true };
    expect(await h.cache.resolveImage(nextRequest)).toBeNull();
    expect(await h.cache.resolveImage({ ...nextRequest, fetch: false })).toBeNull();
    h.advance(PROJECT_ICON_FAILURE_BACKOFF_MS + 1);
    h.fetchRemoteImage.mockResolvedValue(PNG_DATA_URL_2);
    const updated = await h.cache.resolveImage({
      deviceId: 'mac-1',
      projectKey: 'local:/repo',
      icon: nextBlob,
      fetch: true,
    });
    expect(updated).toBe(nextBlob);
    expect(h.fetchRemoteImage).toHaveBeenCalledTimes(3);
  });

  it.each([
    { kind: 'local', ttl: PROJECT_AUTO_ICON_HIT_TTL_MS },
    { kind: 'none', ttl: PROJECT_AUTO_ICON_MISS_TTL_MS },
  ] as const)('preserves the original expiry of a persisted $kind local icon on read and refresh', async ({ kind, ttl }) => {
    const h = createHarness();
    const projectKey = 'local:/app';
    const icon = kind === 'local' ? 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' : null;
    if (icon) h.blobs.set(icon, PNG_BYTES);
    const checkedAt = h.now();
    const entry = { icon, source: '', kind, candidate: false, checkedAt };
    const assertCurrent = vi.fn();
    h.readLocalAutoEntry.mockReturnValue({ entry, assertCurrent });
    h.advance(ttl - 1);
    expect(await h.cache.resolveAutoIcon({ projectKey })).toEqual({
      image: icon, source: '', kind, candidate: false, cacheExpiresAt: checkedAt + ttl,
    });
    expect(h.resolveLocalAutoIcon).not.toHaveBeenCalled();

    h.advance(1);
    expect(await h.cache.resolveAutoIcon({ projectKey, fetch: false })).toBeNull();
    expect(h.resolveLocalAutoIcon).not.toHaveBeenCalled();
    h.resolveLocalAutoIcon.mockResolvedValue({ entry: { ...entry, checkedAt: h.now() }, assertCurrent });
    expect(await h.cache.resolveAutoIcon({ projectKey })).toEqual({
      image: icon, source: '', kind, candidate: false, cacheExpiresAt: h.now() + ttl,
    });
    expect(h.resolveLocalAutoIcon).toHaveBeenCalledExactlyOnceWith(projectKey);
  });

  it('returns an expired icon only if the local resolver explicitly selected it', async () => {
    const h = createHarness();
    const projectKey = 'local:/app';
    const icon = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
    h.blobs.set(icon, PNG_BYTES);
    const checkedAt = h.now() - PROJECT_AUTO_ICON_HIT_TTL_MS;
    const previous = { entry: { icon, source: 'icon.png', kind: 'local', candidate: false, checkedAt }, assertCurrent: vi.fn() };
    h.readLocalAutoEntry.mockReturnValue(previous);
    h.resolveLocalAutoIcon.mockResolvedValueOnce(null).mockResolvedValueOnce(previous);

    expect(await h.cache.resolveAutoIcon({ projectKey })).toBeNull();
    expect(await h.cache.resolveAutoIcon({ projectKey })).toEqual({
      image: icon, source: 'icon.png', kind: 'local', candidate: false, cacheExpiresAt: h.now(),
    });
    expect(h.readLocalAutoEntry).toHaveBeenCalledTimes(2);
    expect(previous.assertCurrent).toHaveBeenCalledTimes(2);
  });

  it('persists remote automatic icons for 24h and uses SWR while retaining old art on offline refresh', async () => {
    const h = createHarness();
    h.fetchRemoteAutoIcon.mockResolvedValueOnce({
      image: PNG_DATA_URL,
      source: 'local',
      kind: 'local',
      candidate: false,
    });

    const first = await h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/app',
      fetch: true,
    });
    expect(first?.image).toMatch(/^cindy-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    expect(first?.cacheExpiresAt).toBe(h.now() + PROJECT_AUTO_ICON_HIT_TTL_MS);
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(1);

    h.advance(23 * 60 * 60_000);
    const warm = await h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/app',
      fetch: true,
    });
    expect(warm).toEqual(first);
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(1);

    h.advance(PROJECT_AUTO_ICON_HIT_TTL_MS);
    h.fetchRemoteAutoIcon.mockRejectedValueOnce(new Error('offline'));
    const staleWhileOffline = await h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/app',
      fetch: false,
    });
    expect(staleWhileOffline).toEqual(first);
    expect(await h.cache.resolveAutoIcon({ deviceId: 'mac-1', projectKey: 'local:/app' })).toBeNull();
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(2);

    const duringBackoff = await h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/app',
      fetch: true,
    });
    expect(duringBackoff).toBeNull();
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(2);

    h.advance(PROJECT_ICON_FAILURE_BACKOFF_MS + 1);
    h.fetchRemoteAutoIcon.mockResolvedValueOnce({
      image: PNG_DATA_URL_2,
      source: 'website',
      kind: 'website',
      candidate: false,
    });
    const refreshed = await h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/app',
      fetch: true,
    });
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(3);
    expect(refreshed?.image).not.toBe(first?.image);
    expect(refreshed?.source).toBe('website');
  });

  it('fences late writes across account switches and clears per-device entries', async () => {
    const h = createHarness();
    let release!: (value: unknown) => void;
    h.fetchRemoteAutoIcon.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }),
    );
    const pending = h.cache.resolveAutoIcon({
      deviceId: 'mac-1',
      projectKey: 'local:/secret',
      fetch: true,
    });
    h.setOwner('cloud:user-b');
    release({ image: PNG_DATA_URL, source: 'local', kind: 'local', candidate: false });
    expect(await pending).toBeNull();
    expect(h.autoEntries.size).toBe(0);

    h.fetchRemoteAutoIcon.mockResolvedValue({
      image: PNG_DATA_URL,
      source: 'local',
      kind: 'local',
      candidate: false,
    });
    await h.cache.resolveAutoIcon({ deviceId: 'mac-1', projectKey: 'local:/a', fetch: true });
    await h.cache.resolveAutoIcon({ deviceId: 'mac-2', projectKey: 'local:/b', fetch: true });
    await h.cache.clearDevice('mac-1');
    expect(await h.cache.resolveAutoIcon({ deviceId: 'mac-1', projectKey: 'local:/a', fetch: false })).toBeNull();
    expect((await h.cache.resolveAutoIcon({ deviceId: 'mac-2', projectKey: 'local:/b', fetch: false }))?.image).toBeTruthy();
  });

  it('limits remote reads per device and lets other devices proceed', async () => {
    const h = createHarness();
    const releases: (() => void)[] = [];
    const active = new Map<string, number>();
    let peak = 0;
    h.fetchRemoteAutoIcon.mockImplementation((deviceId: string) => new Promise((resolve, reject) => {
      active.set(deviceId, (active.get(deviceId) ?? 0) + 1);
      peak = Math.max(peak, active.get(deviceId)!);
      const index = releases.length;
      releases.push(() => {
        active.set(deviceId, active.get(deviceId)! - 1);
        if (index % 2) reject(new Error('BACKPRESSURE'));
        else resolve({ image: PNG_DATA_URL, source: 'local', kind: 'local', candidate: false });
      });
    }));
    const reads = Array.from({ length: 7 }, (_, index) =>
      h.cache.resolveAutoIcon({ deviceId: 'mac-1', projectKey: `local:/${index}`, fetch: true }));
    await vi.waitFor(() => expect(releases).toHaveLength(PROJECT_ICON_REMOTE_CONCURRENCY));
    const other = h.cache.resolveAutoIcon({ deviceId: 'mac-2', projectKey: 'local:/other', fetch: true });
    await vi.waitFor(() => expect(h.fetchRemoteAutoIcon.mock.calls.at(-1)?.[0]).toBe('mac-2'));
    for (let index = 0; index < 8; index += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(index));
      releases[index]!();
    }
    await Promise.all([...reads, other]);
    expect(peak).toBe(PROJECT_ICON_REMOTE_CONCURRENCY);
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(8);
  });

  it('drops queued remote reads after the device is cleared', async () => {
    const h = createHarness();
    const releases: (() => void)[] = [];
    h.fetchRemoteAutoIcon.mockImplementation(() => new Promise((resolve) => {
      releases.push(() => resolve({ image: PNG_DATA_URL, source: 'local', kind: 'local', candidate: false }));
    }));
    const reads = Array.from({ length: 5 }, (_, index) =>
      h.cache.resolveAutoIcon({ deviceId: 'mac-1', projectKey: `local:/${index}`, fetch: true }));
    await vi.waitFor(() => expect(releases).toHaveLength(PROJECT_ICON_REMOTE_CONCURRENCY));
    await h.cache.clearDevice('mac-1');
    releases.forEach((release) => release());
    expect(await Promise.all(reads)).toEqual([null, null, null, null, null]);
    expect(h.fetchRemoteAutoIcon).toHaveBeenCalledTimes(PROJECT_ICON_REMOTE_CONCURRENCY);
  });
});
