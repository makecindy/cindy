import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { format } from 'node:util';
import { safeStorage } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildAgentNetMediaKey, MAX_MEDIA_BINARY_CHUNK_BYTES } from '@cindy/agent-net-protocol';
import { generateIdentity, issueCertificate, publicBytes } from '@cindy/agent-net-relay';
import { AgentNetClient, uploadEncryptedMedia } from '@cindy/agent-net-relay/client';
import { buildAttachmentOssRef } from '@cindy/device-link';
import * as session from '../../appSessionState.js';
import * as auth from '../../authManager.js';
import { parseMainLogText } from '../../log-upload/mainLogReader.js';
import { materializeDirectSendOssAttachments } from '../../maker-ipc/normalizeAttachments.desktop.js';
import { installAgentNetMediaRouting } from '../agentNetMedia.js';
import { installAgentNetMediaBackend, removeThroughAgentNet } from '../agentNetMediaRouting.js';
import { officialAgentNetSlot } from '../agentNetOfficial.js';
import * as runtime from '../agentNetRuntime.js';
import { agentNetSharingMediaClient } from '../agentNetSharing.js';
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
vi.mock('../agentNetSharing.js', () => ({ agentNetSharingMediaClient: vi.fn(() => null) }));
vi.mock('../agentNetLinkedShares.js', () => ({ linkedProviderShareMediaClient: () => null }));
const transferWarning = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async importOriginal => {
  const logger = await importOriginal<typeof import('../../logger.js')>();
  return { ...logger, createLogger: (scope: string) => scope === 'device-link-transfer'
    ? { ...logger.createLogger(scope), warn: transferWarning } : logger.createLogger(scope) };
});

let dir: string;
let monotonicTime = 0;
beforeEach(async () => {
  transferWarning.mockClear();
  monotonicTime += 60_000;
  vi.spyOn(performance, 'now').mockReturnValue(monotonicTime);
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
function prepareRelay(route: Route, expired = false) {
  const slot = route === 'official' ? officialAgentNetSlot() : randomUUID();
  const networkId = route === 'official' ? 'account:test' : 'private:' + slot;
  const identity = generateIdentity('desktop'), root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, { networkId, subject: 'member', role: 'owner', identity,
    ...(expired ? { now: Date.now() - 60_000, lifetimeMs: 60_000 } : {}) });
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

function expectTransferWarning(reason: string) {
  expect(transferWarning.mock.calls).toEqual([['media_backend_unavailable', reason]]);
  const head = '[2026-01-01T00:00:00.000+00:00] [WARN ]';
  const lines = transferWarning.mock.calls.map(args => `${head} [device-link-transfer] ${format(...args)}`);
  lines.push(`${head} [maker-ipc/normalize] PRIVATE_PAYLOAD`);
  const { records } = parseMainLogText(lines.join('\n'), { fromFileStart: true, escapedFormat: true });
  expect(records.map(row => row.msg)).toEqual([`media_backend_unavailable ${reason}`]);
}

it.each([
  'backend_missing', 'session_boundary', 'owner_changed', 'selection_changed', 'slot_or_relay_mismatch',
  'cert_expired', 'client_unavailable', 'network_mismatch', 'grant_mismatch', 'scope_changed', 'owner_check_failed',
])('reports only %s for a failed phone attachment without changing the IPC failure', async reason => {
  const { slot, networkId, seed } = prepareRelay('official', reason === 'cert_expired' || reason === 'client_unavailable');
  const grantId = randomUUID();
  const ossKey = buildAgentNetMediaKey({
    slot: reason === 'slot_or_relay_mismatch' ? randomUUID() : slot,
    networkId: reason === 'network_mismatch' ? 'account:private' : networkId,
    id: randomUUID(), headerSha256: 'a'.repeat(64), contentType: 'image/png',
    ...(reason === 'grant_mismatch' ? { grantId } : {}),
  });
  const ref = buildAttachmentOssRef({ ossKey, originalName: 'private.png', mimeType: 'image/png', size: 1, sha256: 'b'.repeat(64) });
  if (reason === 'backend_missing') installAgentNetMediaBackend(null);
  if (reason === 'session_boundary') vi.spyOn(session, 'isAppSessionBoundaryPending').mockReturnValue(true);
  if (reason === 'client_unavailable') vi.spyOn(auth, 'getRetiredDeviceIds').mockReturnValue(['desktop']);
  if (reason === 'owner_check_failed') vi.mocked(agentNetSharingMediaClient).mockImplementationOnce(() => {
    throw Object.assign(new Error('AGENT_NET_OWNER_CHANGED'), { reason: seed, detail: ossKey });
  });
  if (reason === 'grant_mismatch') vi.mocked(agentNetSharingMediaClient).mockReturnValueOnce({
    delegation: { id: randomUUID() },
  } as AgentNetClient);
  const duringWait = ['owner_changed', 'selection_changed', 'scope_changed'].includes(reason);
  if (duringWait) writeRelaySecrets(slot, { seed, credential: 'agent-net-only' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const failure = expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'android', channel: 'maker:send' },
    () => materializeDirectSendOssAttachments(randomUUID(), { type: 'user', content: [{ type: 'image', path: ref }] }, undefined, 'phone')))
    .rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (media_backend_unavailable)',
    });
  if (!['backend_missing', 'session_boundary', 'grant_mismatch', 'owner_check_failed'].includes(reason)) {
    await vi.waitFor(() => expect(timer).toHaveBeenCalledWith(expect.any(Function), 250));
    expect(transferWarning).not.toHaveBeenCalled();
    if (reason === 'owner_changed') vi.mocked(session.activeOwnerScopeKey).mockReturnValue('another-owner');
    if (reason === 'selection_changed') vi.spyOn(runtime, 'agentNetSelectionKey').mockReturnValue('another-selection');
    if (reason === 'scope_changed') vi.mocked(agentNetSharingMediaClient).mockReturnValueOnce({} as AgentNetClient);
    vi.advanceTimersByTime(250);
  }
  await failure;
  expectTransferWarning(reason);
  const logged = JSON.stringify(transferWarning.mock.calls);
  for (const value of [slot, seed, networkId, grantId, ossKey, 'phone', 'member', 'example.test', 'private.png']) {
    expect(logged).not.toContain(value);
  }
});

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

const routes: Route[] = ['official', 'host', 'deployment', 'active'];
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
    expectTransferWarning('identity_unavailable');
    transferWarning.mockClear();
  }
  const result = await send();
  try {
    const message = result.message as { content: { path: string }[] };
    expect(await readFile(message.content[0].path)).toEqual(file);
    expect(decrypt).toHaveBeenCalledTimes(failures + 1);
    expect(download).toHaveBeenCalledOnce();
    expect(transferWarning).not.toHaveBeenCalled();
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
