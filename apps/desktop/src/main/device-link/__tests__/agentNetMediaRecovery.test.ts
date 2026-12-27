import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
import { installAgentNetMediaBackend } from '../agentNetMediaRouting.js';
import { officialAgentNetSlot } from '../agentNetOfficial.js';
import { runDeviceLinkInvokeContext } from '../invoke-context.js';
import { invalidateRelayConfigCache, writeRelaySecrets } from '../selfHostedRelayConfig.js';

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
  installAgentNetMediaRouting();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  installAgentNetMediaBackend(null);
  invalidateRelayConfigCache();
  await rm(dir, { recursive: true, force: true });
});

it.each([1, 2])('materializes a phone attachment after %i failed official identity reads', async failures => {
  const slot = officialAgentNetSlot(), networkId = 'account:test';
  const identity = generateIdentity('desktop'), root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, { networkId, subject: 'member', role: 'owner', identity });
  writeRelaySecrets(slot, { seed: randomBytes(32).toString('base64url'), credential: 'agent-net-only', agentNet: {
    version: 2, certificate, rootPublicKey: publicBytes(root),
    signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
  } });
  invalidateRelayConfigCache();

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
    await vi.waitFor(() => expect(timer).toHaveBeenCalledWith(expect.any(Function), 250));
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
