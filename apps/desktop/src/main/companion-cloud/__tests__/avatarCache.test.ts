import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createIntegrationCache } from '../../cindy-media/integrationCacheCore.js';
import { remoteFileVersionCache } from '../../device-link/remoteFileVersionCache.js';
import { companionAvatarCache } from '../avatarCacheHost.js';
import { invalidateFilePeerScopes } from '../../device-link/filePeerScope.js';
import { fetchPublicImageBytes } from '../../im/publicImageFetch.js';
import { __testing as remoteMedia } from '../../device-link/remoteMediaProtocol.js';
import * as memory from '../../device-link/remoteMediaCacheStore.js';
import * as disk from '../../device-link/remoteMediaPersistentCache.js';
import * as peer from '../../device-link/fileAccess.js';
import * as ledger from '../../cindy-media/ledger.js';
import * as integration from '../../cindy-media/integrationCache.js';
import { describe, expect, it, vi } from 'vitest';
import { companionAvatarKey, createCompanionAvatarCache, type CompanionAvatarCacheDeps } from '../avatarCache.js';

const HASH = 'a'.repeat(64);
const BLOB = `cindy-media://blobs/${HASH}.png`;
const CLOUD = 'https://cdn.example.com/cindy/public/avatar/owner/793983c0.png';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function setup(overrides: Partial<CompanionAvatarCacheDeps> = {}) {
  const store = new Map<string, string>();
  let clock = 0;
  const account = { key: 'owner-a', current: true };
  const get = vi.fn(async (key: string) => store.get(key) ?? null);
  const put = vi.fn(async (key: string, _bytes: Uint8Array, _mimeType: string) => { const url = `cindy-media://blobs/${'b'.repeat(64)}.png`; store.set(key, url); return url; });
  const deps = {
    localBlob: vi.fn(async (_url: string): Promise<string | null> => null),
    get, put,
    scope: vi.fn(() => {
      const captured = account.key;
      const check = () => { if (account.key !== captured) throw new Error('OWNER_CHANGED'); };
      return { key: captured, get: async (key: string) => { check(); return get(key); },
        put: async (key: string, bytes: Uint8Array, mimeType: string) => { check(); return put(key, bytes, mimeType); } };
    }),
    fetchFromDevice: vi.fn(async () => ({ buffer: PNG })),
    fetchPublic: vi.fn(async () => ({ buffer: PNG })),
    sniff: vi.fn((bytes: Uint8Array) => (bytes[0] === 0x89 ? 'image/png' : null)),
    now: () => clock,
    ...overrides,
  };
  return { cache: createCompanionAvatarCache(deps), deps, store, account, tick: (ms: number) => { clock += ms; } };
}

describe('companion avatar cache', () => {
  it('keys only avatars held elsewhere', () => {
    expect(companionAvatarKey(CLOUD)).toBe(`companion-avatar:${CLOUD}`);
    expect(companionAvatarKey(BLOB, 'laptop')).toBe(`companion-avatar:blob:${HASH}`);
    expect(companionAvatarKey(BLOB)).toBeNull();
    expect(companionAvatarKey('🦊')).toBeNull();
    expect(companionAvatarKey('http://insecure.example/a.png')).toBeNull();
  });

  it('only looks unless asked to fetch, then keeps the copy and answers from it', async () => {
    const t = setup();
    expect(await t.cache.resolve({ avatar: CLOUD })).toBeNull();
    expect(t.deps.fetchPublic).not.toHaveBeenCalled();
    const copy = await t.cache.resolve({ avatar: CLOUD, fetch: true });
    expect(copy).toMatch(/^cindy-media:\/\/blobs\//);
    expect(t.deps.put).toHaveBeenCalledWith(`companion-avatar:${CLOUD}`, PNG, 'image/png');
    vi.mocked(t.deps.fetchPublic).mockRejectedValue(new Error('offline'));
    expect(await t.cache.resolve({ avatar: CLOUD, fetch: true })).toBe(copy);
    expect(t.deps.fetchPublic).toHaveBeenCalledTimes(1);
  });

  it('uses content already in the local store before asking the other computer', async () => {
    const t = setup({ localBlob: vi.fn(async () => BLOB) });
    expect(await t.cache.resolve({ avatar: BLOB, deviceId: 'laptop', fetch: true })).toBe(BLOB);
    expect(t.deps.fetchFromDevice).not.toHaveBeenCalled();
  });

  it('copies another computer\'s avatar through device-link', async () => {
    const t = setup();
    expect(await t.cache.resolve({ avatar: BLOB, deviceId: 'laptop', fetch: true })).toMatch(/^cindy-media:/);
    expect(t.deps.fetchFromDevice).toHaveBeenCalledWith('laptop', BLOB);
  });

  it('keeps only image bytes and backs off after a failure', async () => {
    const t = setup({ fetchPublic: vi.fn(async () => ({ buffer: new Uint8Array([1, 2, 3]) })) });
    expect(await t.cache.resolve({ avatar: CLOUD, fetch: true })).toBeNull();
    expect(t.deps.put).not.toHaveBeenCalled();
    await t.cache.resolve({ avatar: CLOUD, fetch: true });
    expect(t.deps.fetchPublic).toHaveBeenCalledTimes(1);
    t.tick(61_000);
    await t.cache.resolve({ avatar: CLOUD, fetch: true });
    expect(t.deps.fetchPublic).toHaveBeenCalledTimes(2);
  });

  it('shares one download between concurrent requests', async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.cache.resolve({ avatar: CLOUD, fetch: true }), t.cache.resolve({ avatar: CLOUD, fetch: true })]);
    expect(a).toBe(b);
    expect(t.deps.fetchPublic).toHaveBeenCalledTimes(1);
  });

  it('never keeps a copy for the next account when the account changes during the download', async () => {
    const finish: Array<() => void> = [];
    const t = setup({ fetchPublic: vi.fn(() => new Promise<{ buffer: Uint8Array }>((resolve) => { finish.push(() => resolve({ buffer: PNG })); })) });
    const first = t.cache.resolve({ avatar: CLOUD, fetch: true });
    await vi.waitFor(() => expect(t.deps.fetchPublic).toHaveBeenCalledOnce());
    t.account.key = 'owner-b';
    const second = t.cache.resolve({ avatar: CLOUD, fetch: true });
    await vi.waitFor(() => expect(t.deps.fetchPublic).toHaveBeenCalledTimes(2));
    finish[0]!();
    expect(await first).toBeNull();
    finish[1]!();
    expect(await second).toMatch(/^cindy-media:\/\/blobs\//);
    expect(t.deps.put).toHaveBeenCalledOnce();
  });
});

it('discards a downloaded avatar when its device grant expires before publication', async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ buffer: Uint8Array }>();
  const put = vi.fn(async () => BLOB);
  let valid = true;
  const t = setup({
    scope: () => ({
      key: 'grant-1', get: async () => null, put,
      assertCurrent() { if (!valid) throw new Error('revoked'); },
    }),
    fetchFromDevice: () => { started.resolve(); return reply.promise; },
  });
  const pending = t.cache.resolve({ avatar: BLOB, deviceId: 'peer', fetch: true });
  await started.promise;
  valid = false;
  reply.resolve({ buffer: PNG });
  await expect(pending).rejects.toThrow('revoked');
  expect(put).not.toHaveBeenCalled();
});

vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: () => 'original-owner', onAppSessionInvalidated: () => () => {}, getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'test-owner' }) }));
vi.mock('../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}), isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../cindy-media/ledger', () => ({
  getIntegrationCacheHash: vi.fn(), getBlobInfo: vi.fn(), touchBlob: vi.fn(async () => {}),
}));
vi.mock('../../cindy-media/integrationCache', () => ({ integrationCacheGet: vi.fn(), integrationCachePut: vi.fn() }));

it.each(['get', 'invalidate', 'persistent-image'] as const)('keeps last access unchanged for a retired %s hit', async operation => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-avatar-hit-'));
  const file = path.join(tmp, 'avatar.png');
  try {
    await fs.writeFile(file, PNG);
    vi.mocked(ledger.getIntegrationCacheHash).mockResolvedValue(HASH);
    vi.mocked(ledger.getBlobInfo).mockResolvedValue({ ext: 'png', bytes: PNG.length, mimeType: 'image/png' });
    vi.mocked(ledger.touchBlob).mockClear();
    const cache = createIntegrationCache({
      blobStore: { resolveHashRef: () => ({ hash: HASH, mimeType: 'image/png', absPath: file }), blobUrl: () => BLOB },
      ingestMedia: vi.fn(),
    });
    vi.mocked(integration.integrationCacheGet).mockImplementation(cache.integrationCacheGet);
    const access = fs.access.bind(fs);
    let current = true;
    const spy = vi.spyOn(fs, 'access').mockImplementation(async (...args) => {
      await access(...args);
      if (args[0] === file) current = false;
    });
    const guard = () => { if (!current) throw new Error('grant retired'); };
    try {
      const version = remoteFileVersionCache('peer', BLOB, {
        version: HASH, size: PNG.length, mimeType: 'image/png', assertCacheCurrent: guard,
      });
      const persistent = disk.remoteMediaPersistentCache('peer', BLOB, guard);
      const request = operation === 'persistent-image' ? persistent!.get(1024) : version![operation]();
      await expect(request).rejects.toThrow('grant retired');
      expect(ledger.touchBlob).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

vi.mock('../../device-link/index', () => ({ remoteInvoke: vi.fn() }));
vi.mock('../../device-link/fileAccess', () => ({ readRemoteDeviceFile: vi.fn() }));
vi.mock('../../device-link/mediaTransfer.desktop', () => ({ downloadToBuffer: vi.fn(), openMediaStream: vi.fn(), removeRemote: vi.fn() }));

it.each(['memory', 'disk'] as const)('rechecks the original grant before publishing a device avatar to %s', async destination => {
  const bytes = Buffer.from(PNG);
  let valid = true;
  const check = () => { if (!valid) throw new Error('device grant retired'); };
  const saved = { bytes, mimeType: 'image/png', url: BLOB };
  const write = vi.fn(async () => undefined);
  const open = vi.spyOn(disk, 'remoteMediaPersistentCache').mockReturnValue({
    get: async () => {
      if (destination === 'disk') return null;
      valid = false;
      return saved;
    },
    put: write,
  });
  vi.mocked(peer.readRemoteDeviceFile).mockResolvedValue({ ossKey: '', inlineBase64: bytes.toString('base64'), size: bytes.length, mimeType: 'image/png' });
  const publish = vi.spyOn(memory, 'recordLocal').mockImplementation(() => {
    valid = false;
    return { ...saved, kind: 'local', size: bytes.length, lastAccess: 0 };
  });
  try {
    await expect(remoteMedia.ensureEntry('peer', BLOB, check)).rejects.toThrow('device grant retired');
    expect(publish).toHaveBeenCalledTimes(destination === 'memory' ? 0 : 1);
    expect(write).not.toHaveBeenCalled();
  } finally {
    publish.mockRestore();
    open.mockRestore();
  }
});

vi.mock('../../im/publicImageFetch', () => ({ fetchPublicImageBytes: vi.fn() }));
vi.mock('../../cindy-media/blobStore.desktop', async () => {
  const { userDataPath } = await import('../../userDataPath.js');
  return { resolveSafe: vi.fn(), getBlobsRoot: () => userDataPath('cindy-media', 'blobs') };
});

it('rejects publication by the real avatar host when the captured peer is invalidated', async () => {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ buffer: Uint8Array }>();
  vi.mocked(integration.integrationCacheGet).mockResolvedValue(null);
  vi.mocked(integration.integrationCachePut).mockClear();
  vi.mocked(fetchPublicImageBytes).mockImplementationOnce(() => {
    entered.resolve();
    return response.promise;
  });
  const deviceId = 'avatar-host-test-peer';
  const pending = companionAvatarCache.resolve({ avatar: CLOUD, deviceId, fetch: true });
  await entered.promise;
  invalidateFilePeerScopes(deviceId);
  response.resolve({ buffer: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]) });
  await expect(pending).rejects.toThrow('AVATAR_DEVICE_CHANGED');
  expect(integration.integrationCachePut).not.toHaveBeenCalled();
});
