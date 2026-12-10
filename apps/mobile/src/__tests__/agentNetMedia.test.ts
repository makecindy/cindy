import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { buildAgentNetMediaKey } from '@cindy/agent-net-protocol';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
const fake = vi.hoisted(() => ({
  open: vi.fn(),
  upload: vi.fn(),
  api: null as any,
  peer: null as any,
  engine: { destroy: vi.fn(async () => {}) },
  release: vi.fn(async (_broken?: boolean) => {}),
  acquire: vi.fn(),
}));
vi.mock('expo-file-system', () => ({ Paths: { availableDiskSpace: 10 ** 12, cache: 'file:///app/cache' },
  File: class { constructor() { throw new Error('VIDEO_MUST_NOT_DOWNLOAD_FIRST'); } },
  Directory: class {
    uri: string;
    constructor(parent: string | { uri: string }, name: string) {
      if (name === 'agent-net-staging') throw new Error('VIDEO_MUST_NOT_DOWNLOAD_FIRST');
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`;
    }
  },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
vi.mock('@cindy/agent-net/portable', async original => ({
  ...await original<typeof import('@cindy/agent-net/portable')>(),
  openNativeMediaStream: fake.open,
  uploadNativeMedia: fake.upload,
}));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global', getOfficialAgentNetApiBaseUrl: () => null }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => ({ relayId: '11111111-1111-4111-8111-111111111111' }), getSelfHostedRelayRouteGeneration: () => 0,
}));
vi.mock('@/device-link/agentNetIdentity', () => ({
  currentMobileAgentNetIdentity: () => ({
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
vi.mock('@/session/remoteMediaDiskCache', () => ({ createRemoteMediaDiskCache: () => ({ lookup: async () => null, protect: () => () => {} }) }));
vi.mock('@/device-link/peerFileRegistry', () => ({ PEER_FILE_DISK_RESERVE_BYTES: 1 }));
import { openMobileAgentNetMedia, uploadMobileAgentNetMedia } from '@/device-link/agentNetMedia';
const networkId = 'private:11111111-1111-4111-8111-111111111111';
const key = buildAgentNetMediaKey({ slot: '11111111-1111-4111-8111-111111111111', networkId,
  id: '22222222-2222-4222-8222-222222222222', headerSha256: 'a'.repeat(64), contentType: 'video/mp4' });
function stream() {
  let active = true;
  return { url: 'http://127.0.0.1:12345/' + 'Q'.repeat(43), size: 100_000_000,
    isOpen: () => active, close: async () => { active = false; } };
}
beforeEach(() => {
  setMobileAuthOwner('unit-video-owner'); fake.open.mockReset(); fake.upload.mockReset(); fake.engine.destroy.mockClear();
  fake.release.mockReset(); fake.acquire.mockReset();
  fake.acquire.mockImplementation(async () => ({ engine: fake.engine, release: fake.release }));
  fake.peer = null;
  fake.api = { base: 'https://private.example.test', rootPublicKey: 'Q'.repeat(43), certificate: { networkId } };
});
afterEach(() => setMobileAuthOwner(null));
it('starts video without whole-file I/O and uses renewed credentials after its request signal ends', async () => {
  const preview = stream(); fake.open.mockResolvedValue(preview);
  const controller = new AbortController();
  const value = await openMobileAgentNetMedia(key, { signal: controller.signal });
  expect(value.getUrl).toBe(preview.url); expect(value.size).toBe(preview.size);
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
});
