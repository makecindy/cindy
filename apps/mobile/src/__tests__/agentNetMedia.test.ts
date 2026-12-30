import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { buildAgentNetMediaKey } from '@cindy/agent-net-protocol';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
const fake = vi.hoisted(() => ({
  open: vi.fn(),
  upload: vi.fn(),
  read: vi.fn(),
  api: null as any,
  identity: null as any,
  peer: null as any,
  allowStaging: false,
  stored: new Map<string, { uri: string; size: number }>(),
  onLookup: null as (() => void) | null,
  engine: { destroy: vi.fn(async () => {}) },
  release: vi.fn(async (_broken?: boolean) => {}),
  acquire: vi.fn(),
}));
vi.mock('expo-file-system', () => ({ Paths: { availableDiskSpace: 10 ** 12, cache: 'file:///app/cache' },
  File: class {
    uri: string;
    name: string;
    exists = false;
    size = 0;
    modificationTime: number | null = null;
    constructor(parent: string | { uri: string }, name: string) {
      if (!fake.allowStaging) throw new Error('VIDEO_MUST_NOT_DOWNLOAD_FIRST');
      this.name = name;
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`;
    }
    create() { this.exists = true; }
    open() {
      let currentOffset = 0;
      const self = this;
      return {
        get offset() { return currentOffset; },
        set offset(next: number) { currentOffset = next; },
        writeBytes(bytes: Uint8Array) { self.size = Math.max(self.size, currentOffset + bytes.length); },
        close() {},
      };
    }
    delete() { this.exists = false; }
  },
  Directory: class {
    uri: string;
    constructor(parent: string | { uri: string }, name: string) {
      if (name === 'agent-net-staging' && !fake.allowStaging) throw new Error('VIDEO_MUST_NOT_DOWNLOAD_FIRST');
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`;
    }
    create() {}
    list() { return []; }
  },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
vi.mock('@cindy/agent-net/portable', async original => ({
  ...await original<typeof import('@cindy/agent-net/portable')>(),
  openNativeMediaStream: fake.open,
  uploadNativeMedia: fake.upload,
  readNativeMedia: fake.read,
}));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global', getOfficialAgentNetApiBaseUrl: () => null }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => ({ relayId: '11111111-1111-4111-8111-111111111111' }), getSelfHostedRelayRouteGeneration: () => 0,
}));
vi.mock('@/device-link/agentNetIdentity', () => ({
  currentMobileAgentNetIdentity: () => fake.identity ?? ({
    scope: 'unit-scope',
    api: fake.api,
    signer: { assertCurrent() {} },
    newCryptoEngine: async () => fake.engine,
    acquireCryptoEngine: fake.acquire,
  }),
}));
vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => ({ ready: true, enabled: true, generation: 0 }),
  mobileAgentNetRequiresEncryption: () => true, subscribeMobileAgentNetPreferences: () => () => {},
}));
vi.mock('@/device-link/agentNetRuntime', () => ({ isMobileAgentNetActive: () => true, mobileAgentNetMediaPeer: () => fake.peer }));
vi.mock('@/device-link/agentNetSharing', () => ({ mobileAgentNetSharingMediaSource: () => null, mobileAgentNetSharingMediaTarget: () => null }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: {} }));
vi.mock('@/session/remoteMediaDiskCache', () => ({
  createRemoteMediaDiskCache: () => ({
    lookup: async (k: string) => {
      const hook = fake.onLookup;
      if (hook) {
        fake.onLookup = null;
        hook();
      }
      return fake.stored.get(k) ?? null;
    },
    prune: async () => true,
    store: async (k: string, uri: string, _mime: string, size: number) => {
      fake.stored.set(k, { uri, size });
    },
    protect: () => () => {},
  }),
}));
vi.mock('@/device-link/peerFileRegistry', () => ({ PEER_FILE_DISK_RESERVE_BYTES: 1 }));
import { openMobileAgentNetMedia, uploadMobileAgentNetMedia, type MobileAgentNetMediaReceipt } from '@/device-link/agentNetMedia';
const networkId = 'private:11111111-1111-4111-8111-111111111111';
const key = buildAgentNetMediaKey({ slot: '11111111-1111-4111-8111-111111111111', networkId,
  id: '22222222-2222-4222-8222-222222222222', headerSha256: 'a'.repeat(64), contentType: 'video/mp4' });
function stream() {
  let active = true;
  return { url: 'http://127.0.0.1:12345/' + 'Q'.repeat(43), size: 100_000_000,
    isOpen: () => active, close: async () => { active = false; } };
}
beforeEach(() => {
  setMobileAuthOwner('unit-video-owner'); fake.open.mockReset(); fake.upload.mockReset(); fake.read.mockReset();
  fake.engine.destroy.mockClear(); fake.release.mockReset(); fake.acquire.mockReset();
  fake.acquire.mockImplementation(async () => ({ engine: fake.engine, release: fake.release }));
  fake.peer = null; fake.identity = null; fake.allowStaging = false; fake.stored.clear(); fake.onLookup = null;
  fake.api = { base: 'https://private.example.test', rootPublicKey: 'Q'.repeat(43), certificate: { networkId } };
});
afterEach(() => setMobileAuthOwner(null));
it('starts video without whole-file I/O and uses renewed credentials after its request signal ends', async () => {
  const release = vi.fn();
  const preview = { ...stream(), retain: vi.fn(() => release) };
  fake.open.mockResolvedValue(preview);
  const controller = new AbortController();
  const value = await openMobileAgentNetMedia(key, { signal: controller.signal });
  expect(value.getUrl).toBe(preview.url); expect(value.size).toBe(preview.size);
  const held = value.protectLocalFile?.();
  expect(preview.retain).toHaveBeenCalledOnce();
  held?.();
  expect(release).toHaveBeenCalledOnce();
  const [getApi, , , , , options] = fake.open.mock.calls[0];
  controller.abort(); expect(() => options.assertCurrent()).not.toThrow();
  const renewed = { ...fake.api, renewal: 2 }; fake.api = renewed;
  expect(getApi()).toBe(renewed);
  fake.api = { ...renewed, rootPublicKey: 'R'.repeat(43) };
  expect(getApi).toThrow('AGENT_NET_MEDIA_SCOPE_MISMATCH');
});
it('closes a late native player URL instead of publishing it into a new account', async () => {
  let resolve!: (value: ReturnType<typeof stream>) => void, started!: () => void;
  const sent = new Promise<void>(done => { started = done; });
  fake.open.mockImplementation(() => { started(); return new Promise(done => { resolve = done; }); });
  const pending = openMobileAgentNetMedia(key), rejected = expect(pending).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  await sent; setMobileAuthOwner('unit-other-owner');
  const preview = stream(); resolve(preview); await rejected;
  expect(preview.isOpen()).toBe(false);
});

it('reuses the persistent crypto engine for uploads and only marks broken on engine-level failures', async () => {
  fake.peer = { certificate: { transportKey: 'K'.repeat(43) } };
  fake.upload.mockResolvedValueOnce({
    id: '33333333-3333-4333-8333-333333333333',
    sha256: 'b'.repeat(64),
    headerSha256: 'c'.repeat(64),
  });
  const read = async () => new Uint8Array([1, 2, 3]);
  const uploaded = await uploadMobileAgentNetMedia('peer-1', 3, 'image/png', read);
  expect(uploaded?.sha256).toBe('b'.repeat(64));
  expect(fake.acquire).toHaveBeenCalledTimes(1);
  expect(fake.release).toHaveBeenLastCalledWith(false);
  expect(fake.engine.destroy).not.toHaveBeenCalled();

  fake.upload.mockRejectedValueOnce(new Error('MEDIA_CANCELLED'));
  await expect(uploadMobileAgentNetMedia('peer-1', 3, 'image/png', read)).rejects.toThrow('MEDIA_CANCELLED');
  expect(fake.release).toHaveBeenLastCalledWith(false);

  fake.upload.mockRejectedValueOnce(new Error('AGENT_NET_ENGINE_CLOSED'));
  await expect(uploadMobileAgentNetMedia('peer-1', 3, 'image/png', read)).rejects.toThrow('AGENT_NET_ENGINE_CLOSED');
  expect(fake.release).toHaveBeenLastCalledWith(true);

  fake.upload.mockRejectedValueOnce(new Error('NATIVE_ENGINE_FAILURE'));
  await expect(uploadMobileAgentNetMedia('peer-1', 3, 'image/png', read)).rejects.toThrow('NATIVE_ENGINE_FAILURE');
  expect(fake.release).toHaveBeenLastCalledWith(true);

  fake.allowStaging = true;
  const imageKey = buildAgentNetMediaKey({
    slot: '11111111-1111-4111-8111-111111111111',
    networkId,
    id: '55555555-5555-4555-8555-555555555555',
    headerSha256: 'e'.repeat(64),
    contentType: 'image/png',
  });
  fake.read.mockRejectedValueOnce(new Error('NATIVE_ENGINE_FAILURE'));
  await expect(openMobileAgentNetMedia(imageKey)).rejects.toThrow('NATIVE_ENGINE_FAILURE');
  expect(fake.release).toHaveBeenLastCalledWith(true);
});

it('forwards upload byte progress from the native media writer', async () => {
  fake.peer = { certificate: { transportKey: 'K'.repeat(43) } };
  const progress = vi.fn();
  fake.upload.mockImplementationOnce(async (
    _api: unknown, _engine: unknown, _recipient: string, _key: string, _size: number,
    _read: unknown, options: { onProgress?: (loaded: number, total: number) => void },
  ) => {
    options.onProgress?.(1, 3);
    return { id: '33333333-3333-4333-8333-333333333333', sha256: 'b'.repeat(64), headerSha256: 'c'.repeat(64) };
  });
  await uploadMobileAgentNetMedia('peer-1', 3, 'image/png', async () => new Uint8Array([1, 2, 3]), { onProgress: progress });
  expect(progress).toHaveBeenCalledExactlyOnceWith(1, 3);
});

it('refreshes to a renewed matching-scope identity before acquiring a cache-miss lease and rejects mismatched root keys', async () => {
  fake.allowStaging = true;
  const imageKey = buildAgentNetMediaKey({
    slot: '11111111-1111-4111-8111-111111111111',
    networkId,
    id: '44444444-4444-4444-8444-444444444444',
    headerSha256: 'd'.repeat(64),
    contentType: 'image/png',
  });
  const renewedEngine = { destroy: vi.fn(async () => {}) };
  const renewedRelease = vi.fn(async () => {});
  const renewedAcquire = vi.fn(async () => ({ engine: renewedEngine, release: renewedRelease }));
  const renewedApi = { ...fake.api, renewal: 2 };
  const retiredAcquire = vi.fn(async () => { throw new Error('AGENT_NET_OWNER_CHANGED'); });
  const retiredIdentity = {
    scope: 'same-scope',
    api: fake.api,
    signer: { assertCurrent() {} },
    newCryptoEngine: async () => fake.engine,
    acquireCryptoEngine: retiredAcquire,
  };
  const renewedIdentity = {
    scope: 'same-scope',
    api: renewedApi,
    signer: { assertCurrent() {} },
    newCryptoEngine: async () => renewedEngine,
    acquireCryptoEngine: renewedAcquire,
  };
  fake.identity = retiredIdentity;
  fake.onLookup = () => { fake.identity = renewedIdentity; };
  fake.read.mockImplementationOnce(async (api: unknown, engine: unknown, _id: string, _hash: string, write: (bytes: Uint8Array, offset: number) => Promise<void>) => {
    expect(api).toBe(renewedApi);
    expect(engine).toBe(renewedEngine);
    await write(new Uint8Array([1, 2, 3, 4]), 0);
    return { size: 4, start: 0, end: 3 };
  });

  const opened = await openMobileAgentNetMedia(imageKey);
  expect(opened.size).toBe(4);
  expect(retiredAcquire).not.toHaveBeenCalled();
  expect(renewedAcquire).toHaveBeenCalledTimes(1);
  expect(renewedRelease).toHaveBeenCalledWith(false);

  fake.stored.clear();
  fake.identity = retiredIdentity;
  fake.onLookup = () => {
    fake.identity = {
      ...renewedIdentity,
      api: { ...fake.api, rootPublicKey: 'R'.repeat(43) },
    };
  };
  await expect(openMobileAgentNetMedia(imageKey)).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  expect(retiredAcquire).toHaveBeenCalledTimes(1);
});

function videoKey(index: number): string {
  const digit = String(index);
  return buildAgentNetMediaKey({
    slot: '11111111-1111-4111-8111-111111111111',
    networkId,
    id: `${digit}0000000-0000-4000-8000-00000000000${digit}`,
    headerSha256: digit.repeat(64),
    contentType: 'video/mp4',
  });
}

function trackedStream(index: number) {
  let active = true;
  const release = vi.fn();
  const close = vi.fn(async () => { active = false; });
  const retain = vi.fn(() => release);
  return {
    url: `http://127.0.0.1:${12340 + index}/${'Q'.repeat(42)}${index}`,
    size: 100_000_000,
    isOpen: () => active,
    close,
    retain,
    release,
  };
}

it('keeps retained video streams open when a fifth stream opens and evicts the oldest idle stream', async () => {
  const streams = [1, 2, 3, 4, 5].map(trackedStream);
  for (const s of streams) fake.open.mockResolvedValueOnce(s);

  const receipts: MobileAgentNetMediaReceipt[] = [];
  let releaseFirst: (() => void) | undefined;
  for (let i = 0; i < 5; i += 1) {
    const opened = await openMobileAgentNetMedia(videoKey(i + 1));
    receipts.push(opened);
    if (i === 0) releaseFirst = opened.protectLocalFile();
  }

  expect(streams[0].isOpen()).toBe(true);
  expect(streams[0].close).not.toHaveBeenCalled();
  expect(receipts[0].isAvailable?.()).toBe(true);
  expect(streams[1].isOpen()).toBe(false);
  expect(streams[1].close).toHaveBeenCalledOnce();
  expect(receipts[1].isAvailable?.()).toBe(false);
  expect(streams[2].isOpen()).toBe(true);
  expect(streams[3].isOpen()).toBe(true);
  expect(streams[4].isOpen()).toBe(true);

  releaseFirst?.();
  expect(streams[0].release).toHaveBeenCalledOnce();
});

it('temporarily exceeds four streams when all are retained and reclaims released ones on the next open', async () => {
  const streams = [1, 2, 3, 4, 5, 6].map(trackedStream);
  for (const s of streams) fake.open.mockResolvedValueOnce(s);

  const releases: Array<() => void> = [];
  const receipts: MobileAgentNetMediaReceipt[] = [];
  for (let i = 0; i < 5; i += 1) {
    const opened = await openMobileAgentNetMedia(videoKey(i + 1));
    receipts.push(opened);
    releases.push(opened.protectLocalFile());
  }

  expect(streams.slice(0, 5).every((s) => s.isOpen())).toBe(true);
  expect(receipts.every((r) => r.isAvailable?.() === true)).toBe(true);

  const extraHoldOnThird = receipts[2].protectLocalFile();
  releases[2]();
  releases[2]();
  releases[0]();
  releases[1]();

  const sixth = await openMobileAgentNetMedia(videoKey(6));
  expect(sixth.isAvailable?.()).toBe(true);
  expect(streams[0].isOpen()).toBe(false);
  expect(streams[1].isOpen()).toBe(false);
  expect(streams[2].isOpen()).toBe(true);
  expect(streams[3].isOpen()).toBe(true);
  expect(streams[4].isOpen()).toBe(true);
  expect(streams[5].isOpen()).toBe(true);

  extraHoldOnThird();
  releases[3]();
  releases[4]();
});

it('still closes the oldest unused video stream when opening a fifth stream', async () => {
  const streams = [1, 2, 3, 4, 5].map(trackedStream);
  for (const s of streams) fake.open.mockResolvedValueOnce(s);

  const receipts: MobileAgentNetMediaReceipt[] = [];
  for (let i = 0; i < 5; i += 1) {
    receipts.push(await openMobileAgentNetMedia(videoKey(i + 1)));
  }

  expect(streams[0].isOpen()).toBe(false);
  expect(streams[0].close).toHaveBeenCalledOnce();
  expect(receipts[0].isAvailable?.()).toBe(false);
  expect(streams.slice(1).every((s) => s.isOpen())).toBe(true);
});

it('bounds retained preview overflow to reserve native-engine headroom and recovers after close or release', async () => {
  const streams = [1, 2, 3, 4, 5, 6, 7, 8].map(trackedStream);
  for (const s of streams) fake.open.mockResolvedValueOnce(s);

  const releases: Array<() => void> = [];
  for (let i = 0; i < 6; i += 1) {
    const opened = await openMobileAgentNetMedia(videoKey(i + 1));
    releases.push(opened.protectLocalFile());
  }

  expect(fake.open).toHaveBeenCalledTimes(6);
  await expect(openMobileAgentNetMedia(videoKey(7))).rejects.toThrow('MEDIA_SESSION_LIMIT');
  expect(fake.open).toHaveBeenCalledTimes(6);
  expect(streams.slice(0, 6).every((s) => s.isOpen())).toBe(true);

  const reusedFirst = await openMobileAgentNetMedia(videoKey(1));
  expect(reusedFirst.getUrl).toBe(streams[0].url);
  expect(fake.open).toHaveBeenCalledTimes(6);

  await streams[0].close();
  const seventh = await openMobileAgentNetMedia(videoKey(7));
  expect(seventh.getUrl).toBe(streams[6].url);
  expect(fake.open).toHaveBeenCalledTimes(7);
  releases.push(seventh.protectLocalFile());

  releases[1]();
  const eighth = await openMobileAgentNetMedia(videoKey(8));
  expect(eighth.getUrl).toBe(streams[7].url);
  expect(streams[1].isOpen()).toBe(false);
  expect(streams.slice(2, 8).every((s) => s.isOpen())).toBe(true);

  for (const release of releases) release();
});
