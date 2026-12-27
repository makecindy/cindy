import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { safeStorage } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildAgentNetMediaKey, MAX_MEDIA_BINARY_CHUNK_BYTES } from '@cindy/agent-net-protocol';
import { generateIdentity, issueCertificate, publicBytes } from '@cindy/agent-net-relay';
import { AgentNetClient, uploadEncryptedMedia } from '@cindy/agent-net-relay/client';
import { buildAttachmentOssRef } from '@cindy/device-link';
import * as session from '../../appSessionState.js';
import { materializeDirectSendOssAttachments } from '../../maker-ipc/normalizeAttachments.desktop.js';
import { installAgentNetMediaRouting } from '../agentNetMedia.js';
import { installAgentNetMediaBackend, removeThroughAgentNet } from '../agentNetMediaRouting.js';
import { officialAgentNetSlot } from '../agentNetOfficial.js';
import { runDeviceLinkInvokeContext } from '../invoke-context.js';
import { activeSelfHostedRelay, installSelfHostedRelayRouting, invalidateRelayConfigCache, readRelayConfig, relayDataPath, writeRelayConfig, writeRelaySecrets } from '../selfHostedRelayConfig.js';
import { setSelfHostedRelaySource } from '../selfHostedRelayRouting.js';

vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  safeStorage: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString(),
  },
}));
vi.mock('../../authManager.js', () => ({
  getActiveAuthRealm: () => 'cn', getCurrentUserId: () => 'member', getDeviceId: () => 'desktop', getRetiredDeviceIds: () => [],
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://agent-net.example.test' }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ agentNetEnabled: true }) }));
vi.mock('../agentNetSharing.js', () => ({ agentNetSharingMediaClient: () => null }));
vi.mock('../agentNetLinkedShares.js', () => ({ linkedProviderShareMediaClient: () => null }));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-net-media-'));
  vi.spyOn(session, 'getActiveAppSession').mockReturnValue({ mode: 'cloud', dataOwnerId: 'member', generation: 1 });
  vi.spyOn(session, 'activeOwnerScopeKey').mockReturnValue('member:1');
  vi.spyOn(session, 'ownerScopedUserDataPath').mockImplementation((...parts) => path.join(dir, ...parts));
  installSelfHostedRelayRouting();
  installAgentNetMediaRouting();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  installAgentNetMediaBackend(null);
  setSelfHostedRelaySource(null);
  invalidateRelayConfigCache();
  await rm(dir, { recursive: true, force: true });
});

type Route = 'official' | 'host' | 'deployment' | 'active';
function prepareRelay(route: Route) {
  const slot = route === 'official' ? officialAgentNetSlot() : randomUUID();
  const networkId = route === 'official' ? 'account:test' : 'private:' + slot;
  const identity = generateIdentity('desktop'), root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, { networkId, subject: 'member', role: 'owner', identity });
  const relay = { relayId: slot, name: 'Relay', baseUrl: 'https://relay.example.test', ownerPublicKey: publicBytes(root) };
  const config = readRelayConfig();
  if (route === 'host') config.host = { ...config.host, enabled: true, relayId: slot };
  if (route === 'active') config.active = { ...relay, deviceId: identity.deviceId, role: 'owner', origin: 'server' };
  if (route === 'deployment') config.deployments.push({ ...relay, sshHostId: 'server', address: 'relay.example.test',
    relayVersion: '0.3.1', deployedAt: new Date().toISOString(), complete: true });
  if (route !== 'official') writeRelayConfig(config);
  const seed = randomBytes(32).toString('base64url');
  writeRelaySecrets(slot, { seed, credential: route === 'official' ? 'agent-net-only' : '', agentNet: {
    version: 2, certificate, rootPublicKey: publicBytes(root),
    signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
  } });
  invalidateRelayConfigCache();
  return { slot, networkId, identity, seed };
}

const routes: Route[] = ['official', 'host', 'deployment', 'active'];
it.each(['send', 'remove'])('keeps the active legacy relay when a media identity recheck fails during %s', async action => {
  const { slot, networkId, seed } = prepareRelay('active');
  writeRelaySecrets(slot, { seed, credential: 'legacy' });
  const relay = activeSelfHostedRelay();
  expect(relay).toMatchObject({ relayId: slot, credential: 'legacy', signingSeed: seed });
  const ossKey = buildAgentNetMediaKey({ slot, networkId, id: randomUUID(), headerSha256: 'a'.repeat(64), contentType: 'text/plain' });
  const ref = buildAttachmentOssRef({ ossKey, originalName: 'file.txt', mimeType: 'text/plain', size: 1, sha256: 'b'.repeat(64) });
  const decrypt = vi.spyOn(safeStorage, 'decryptString').mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const failure = action === 'send'
    ? expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'android', channel: 'maker:send' },
      () => materializeDirectSendOssAttachments(randomUUID(), { type: 'user', content: [{ type: 'file', path: ref }] }, undefined, 'phone')))
      .rejects.toThrow('media_backend_unavailable')
    : expect(removeThroughAgentNet(ossKey)).rejects.toThrow('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE');
  await vi.waitFor(() => expect(timer).toHaveBeenCalledWith(expect.any(Function), 250));
  vi.advanceTimersByTime(250);
  await failure;
  expect(decrypt).toHaveBeenCalledOnce();
  expect(activeSelfHostedRelay()).toEqual(relay);
  expect(decrypt).toHaveBeenCalledOnce();
  invalidateRelayConfigCache();
  expect(activeSelfHostedRelay()).toEqual(relay);
});

it.each([...routes.flatMap(route => [1, 2].map(failures => ({ route, failures }))),
  { route: 'official' as const, failures: 0 },
])('materializes a phone attachment on $route after $failures failed reads or an unenrolled cache', async ({ route, failures }) => {
  const { slot, networkId, identity, seed } = prepareRelay(route);
  if (!failures) {
    const file = relayDataPath('secrets', slot + '.enc');
    const enrolled = await readFile(file);
    writeRelaySecrets(slot, { seed, credential: 'agent-net-only' });
    await writeFile(file, enrolled);
  }

  const file = Buffer.from('phone attachment');
  const download = vi.spyOn(AgentNetClient.prototype, 'mediaResponse');
  const phone = {
    identity: generateIdentity('phone'),
    createMedia: async () => ({ id: randomUUID(), chunkBytes: MAX_MEDIA_BINARY_CHUNK_BYTES }),
    putMediaChunk: async (_id: string, _offset: number, body: Buffer) => {
      download.mockResolvedValue(new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } }));
      return { received: body.length };
    },
  } as unknown as AgentNetClient;
  const uploaded = await uploadEncryptedMedia(phone, identity.deviceId, identity.transportKey, file.length, async () => file);
  const ossKey = buildAgentNetMediaKey({ slot, networkId, id: uploaded.id, headerSha256: uploaded.headerSha256, contentType: 'text/plain' });
  const ref = buildAttachmentOssRef({ ossKey, originalName: 'file.txt', mimeType: 'text/plain', size: file.length, sha256: uploaded.sha256 });
  const sessionId = randomUUID();
  const decrypt = vi.spyOn(safeStorage, 'decryptString');
  for (let i = 0; i < failures; i++) {
    decrypt.mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const send = async () => {
    timer.mockClear();
    const pending = runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'android', channel: 'maker:send' },
      () => materializeDirectSendOssAttachments(sessionId, { type: 'user', content: [{ type: 'file', path: ref }] }, undefined, 'phone'));
    const waiting = vi.waitFor(() => expect(timer).toHaveBeenCalledWith(expect.any(Function), 250));
    await Promise.race([pending, waiting]);
    await waiting;
    expect(download).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    return pending;
  };
  if (failures === 2) {
    await expect(send()).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (media_backend_unavailable)',
    });
    expect(download).not.toHaveBeenCalled();
  }
  const result = await send();
  try {
    const message = result.message as { content: { path: string }[] };
    expect(await readFile(message.content[0].path)).toEqual(file);
    expect(decrypt).toHaveBeenCalledTimes(failures + 1);
    expect(download).toHaveBeenCalledOnce();
  } finally {
    await result.cleanupBeforeAcceptance?.();
  }
});

it.each(routes)('removes each attachment once on %s after a transient identity read failure', async route => {
  const { slot, networkId } = prepareRelay(route);
  const ids = [randomUUID(), randomUUID()];
  const keys = ids.map(id => buildAgentNetMediaKey({ slot, networkId, id, headerSha256: 'a'.repeat(64), contentType: 'text/plain' }));
  const decrypt = vi.spyOn(safeStorage, 'decryptString').mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
  const request = vi.spyOn(AgentNetClient.prototype, 'request').mockResolvedValue(undefined);
  vi.useFakeTimers();
  const pending = Promise.all(keys.map(removeThroughAgentNet));
  expect(request).not.toHaveBeenCalled();
  vi.advanceTimersByTime(250);
  await pending;
  expect(decrypt).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(ids.length);
  for (const id of ids) expect(request).toHaveBeenCalledWith('DELETE', '/media/' + id, undefined, { signal: expect.any(AbortSignal) });
});
