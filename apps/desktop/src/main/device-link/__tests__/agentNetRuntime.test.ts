import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { AgentNetWorkerSocket, type AgentNetAppSocket } from '@cindy/agent-net';
import { DeviceLinkRegistrationRemovedError, providerShareHostPeer } from '@cindy/device-link';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, publicBytes } from '@cindy/agent-net-relay';
import { MAX_GRANT_LIFETIME_MS, type DelegationRequest } from '@cindy/agent-net-protocol';
import { AgentNetClient, createTransportModeProof } from '@cindy/agent-net-relay/client';
import { outboundFetch } from '../../maker-host/outbound-fetch.desktop.js';
const state = vi.hoisted(() => ({ owner: 'membership-a', generation: 0, pending: false, enabled: true, onlyEncrypted: false, removed: false, secrets: null as any, writes: [] as any[],
  official: false, officialBase: 'https://agent-net.example.test', officialSlot: 'unit-slot', officialApi: null as any, officialEnsure: vi.fn(), relayCredential: 'unit', diagnostics: vi.fn(), forgetOfficialKey: vi.fn(),
  retrySecrets: vi.fn(), officialSigning: null as any }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: state.diagnostics, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('electron', () => ({ app: { getAppPath: () => '/unit-only-app' } }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => state.owner, getDeviceId: () => 'device-a' }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => `${state.owner}:${state.generation}`, isAppSessionBoundaryPending: () => state.pending }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ agentNetEnabled: state.enabled, agentNetOnlyEncrypted: state.onlyEncrypted, agentNetRemoved: state.removed }) }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => state.official ? null : ({
  relayId: '11111111-1111-4111-8111-111111111111', name: 'unit relay', baseUrl: 'http://127.0.0.1:1', role: 'owner',
  credential: state.relayCredential, deviceId: 'device-a', ownerPublicKey: state.secrets?.agentNet?.rootPublicKey,
}), isAgentNetOnlyRelay: (relay: { credential?: string } | null) => relay !== null && relay.credential === '' }));
vi.mock('../selfHostedRelayConfig.js', () => ({
  readRelaySecrets: (id: string, options?: { retryMissingAgentNet?: boolean }) => {
    if (options?.retryMissingAgentNet && !state.secrets?.agentNet) state.retrySecrets(id);
    return state.secrets;
  },
  writeRelaySecrets: (_id: string, value: unknown) => { state.writes.push(value); state.secrets = value; },
  relayDataPath: () => '/unit-only-never-written',
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ createOutboundHttpAgent: vi.fn(), outboundFetch: vi.fn() }));
vi.mock('../agentNetOfficial.js', () => ({ officialAgentNetBase: () => state.official ? state.officialBase : '',
  currentOfficialAgentNetClient: () => state.officialApi, ensureOfficialAgentNetClient: state.officialEnsure, officialAgentNetSlot: () => state.officialSlot,
  officialAgentNetStatementIdentity: () => null, officialDeviceSigningSource: () => state.officialSigning, forgetOfficialDeviceSigningKey: state.forgetOfficialKey }));
vi.mock('../deviceName.js', () => ({ deviceName: () => 'Unit device' }));
import { ensureOwnerAgentNetBootstrap, currentAgentNetClient, agentNetAllowsLegacy, createAgentNetOrLegacySocket,
  createAgentNetAppSocket, agentNetDialEvidence, agentNetPeerSnapshot, agentNetDeviceAccepted, agentNetNoteDeviceLinkDevices, agentNetNoteDeviceRemoved,
  isAgentNetActive, agentNetIdentityRefused, agentNetIdentityRefusalReason, agentNetIdentityUnreadable, agentNetReenrollmentApprovalRequired, clearAgentNetLocalIdentityRefusal, onAgentNetIdentityRefusedChange,
  verifyAgentNetTransportAttestation, onAgentNetAttestationAccepted, onAgentNetColdStartAttestationFailed,
  agentNetTransportCapabilities, agentNetTransportAttestation, desktopDeviceSigner, exportedDesktopDeviceKey, forgetDeviceSigningKeys, agentNetListedPhones, officialAgentNetRemoved, onAgentNetRemoved, rejoinOfficialAgentNet,
  useDeviceLinkDeviceList, openScopedAgentNetAppSocket, connectAgentNetSessionPeer, agentNetPeerState,
  setAgentNetPendingScopedSocket, setAgentNetScopedSessionRoute, agentNetMediaTarget } from '../agentNetRuntime.js';
import { agentNetMediaFailureReason } from '../agentNetMediaFailure.js';
import { evaluateTransportStatement } from '../agentNetTransportStatement.js';
import { installAgentNetSharingPolicy } from '../agentNetSharingPolicy.js';
import { AGENT_NET_UDP_PORT_ENV, resetPeerOfficialStunCacheForTest } from '../agentNetStunDiscovery.js';
import { projectAgentNetDevice, readCurrentDeviceDirectory } from '../agentNetDeviceDirectory.js';

it('projects offline App labels without changing the device name or control flags', () => {
  const peer = projectAgentNetDevice({ certificate: { deviceId: 'friend' } as any, name: 'Mac', platform: 'darwin',
    app: 'cindy-friend', online: false, remoteControlEnabled: false, capabilities: [] }, 'self');
  expect(peer).toMatchObject({ deviceId: 'friend', name: 'Mac', platform: 'darwin', app: 'cindy-friend', online: false, remoteControlEnabled: false });
});
it('omits the V2 capability and proof while initial enrollment has no certificate', () => {
  state.official = true; state.enabled = true;
  state.secrets = { seed: 'unit-seed' }; state.officialApi = null;
  expect(isAgentNetActive()).toBe(true);
  expect(agentNetTransportCapabilities()).toEqual([]);
  expect(agentNetTransportAttestation('peer', 'request')).toBeUndefined();
});
it('reads a signing key that could not be read earlier before handing it to the background service', () => {
  const previous = { secrets: state.secrets, owner: state.owner, official: state.official };
  const identity = generateIdentity('device-a');
  state.official = true; state.secrets = null;
  try {
    expect(exportedDesktopDeviceKey()).toEqual({});
    state.retrySecrets.mockReset().mockImplementation((slot: string) => {
      state.secrets = { agentNet: {} };
      if (slot === state.officialSlot) state.officialSigning = { identity, base: state.officialBase };
    });
    expect(exportedDesktopDeviceKey()).toMatchObject({ deviceSigningKey: { deviceId: 'device-a', baseUrl: state.officialBase } });
    expect(state.retrySecrets).toHaveBeenCalledOnce();
  } finally { Object.assign(state, previous, { officialSigning: null }); state.retrySecrets.mockReset(); }
});
it('keeps the signing key of a self-hosted relay only while it may be used', () => {
  const previous = { secrets: state.secrets, owner: state.owner, official: state.official };
  const keys = generateIdentity('device-a');
  const pem = (key: typeof keys.signingPrivateKey) => String(key.export({ type: 'pkcs8', format: 'pem' }));
  let decoded = 0;
  state.official = false; state.owner = 'membership-a';
  state.secrets = { credential: 'unit', agentNet: { version: 2, get signingPrivateKey() { decoded++; return pem(keys.signingPrivateKey); },
    transportPrivateKey: pem(keys.transportPrivateKey), certificate: { deviceId: 'device-a', subject: 'membership-a' } } };
  const decodes = () => { const before = decoded; expect(desktopDeviceSigner.key()?.deviceId).toBe('device-a'); return decoded > before; };
  const unavailable = (begin: () => void, end: () => void) => { begin(); expect(desktopDeviceSigner.key()).toBeNull(); end(); };
  try {
    expect([decodes(), decodes()]).toEqual([true, false]);
    unavailable(() => { state.pending = true; }, () => { state.pending = false; });
    expect([decodes(), decodes()]).toEqual([true, false]);
    unavailable(() => { state.owner = 'membership-b'; }, () => { state.owner = 'membership-a'; });
    expect([decodes(), decodes()]).toEqual([true, false]);
    unavailable(() => { state.official = true; }, () => { state.official = false; });
    expect([decodes(), decodes()]).toEqual([true, false]);
    state.forgetOfficialKey.mockClear();
    forgetDeviceSigningKeys();
    expect(state.forgetOfficialKey).toHaveBeenCalledOnce();
    expect(decodes()).toBe(true);
  } finally { Object.assign(state, previous); }
});
it('runs on Device Link once Agent-Net refuses this identity, per account, and not with 「仅使用 Agent-Net」', async () => {
  state.official = true; state.enabled = true; state.onlyEncrypted = false; state.owner = 'refused-account';
  state.officialEnsure.mockReset();
  state.officialEnsure.mockRejectedValue(Object.assign(new Error('refused'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }));
  const legacy = vi.fn(async () => 'device-link-socket');
  const refusalChanges = vi.fn();
  const offRefusal = onAgentNetIdentityRefusedChange(refusalChanges);
  try {
  expect(isAgentNetActive()).toBe(true);
  expect(agentNetIdentityRefused()).toBe(false);
  expect(agentNetIdentityRefusalReason()).toBeNull();
  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
  expect(isAgentNetActive()).toBe(false);
  expect(agentNetIdentityRefused()).toBe(true);
  expect(agentNetIdentityRefusalReason()).toBe('DEVICE_REENROLLMENT_REQUIRES_APPROVAL');
  expect(refusalChanges).toHaveBeenCalledTimes(1);
  await expect(createAgentNetOrLegacySocket(legacy)).resolves.toBe('device-link-socket');
  expect(state.officialEnsure).toHaveBeenCalledTimes(1);
  state.generation += 1;
  expect(isAgentNetActive()).toBe(false);
  await expect(createAgentNetOrLegacySocket(legacy)).resolves.toBe('device-link-socket');
  expect(state.officialEnsure).toHaveBeenCalledTimes(1);
  state.owner = 'other-account';
  expect(isAgentNetActive()).toBe(true);
  expect(agentNetIdentityRefused()).toBe(false);
  expect(agentNetIdentityRefusalReason()).toBeNull();
  state.owner = 'refused-account';
  state.officialEnsure.mockResolvedValueOnce({ directory: vi.fn() });
  await expect(rejoinOfficialAgentNet()).resolves.toBe('rejoined');
  expect(agentNetIdentityRefused()).toBe(false);
  expect(agentNetIdentityRefusalReason()).toBeNull();
  expect(refusalChanges).toHaveBeenCalledTimes(2);
  state.owner = 'other-account';
  state.officialEnsure.mockRejectedValueOnce(new Error('NETWORK_DOWN'));
  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('NETWORK_DOWN');
  state.onlyEncrypted = true;
  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('refused');
  state.officialEnsure.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'DEVICE_REVOKED' }));
  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toBeInstanceOf(DeviceLinkRegistrationRemovedError);
  expect(isAgentNetActive()).toBe(true);
  expect(legacy).toHaveBeenCalledTimes(2);
  } finally {
    offRefusal();
  }
});

it('evaluateTransportStatement classifies every rejection reason without weakening refusal', () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  const rootPublicKey = publicBytes(root);
  const peer = generateIdentity('peer-mac');
  const cert = issueCertificate(root, { networkId: 'account:test', subject: 'peer-mac', identity: peer, role: 'member' });

  expect(evaluateTransportStatement(rootPublicKey, undefined, 'peer-mac', 'req-1', undefined)).toEqual({
    accepted: false,
    reason: 'no-certificate',
  });
  expect(evaluateTransportStatement(rootPublicKey, cert, 'peer-mac', 'req-1', undefined)).toEqual({
    accepted: false,
    reason: 'missing-proof',
  });
  expect(evaluateTransportStatement(rootPublicKey, cert, 'peer-mac', 'req-1', { enabled: false, signature: 'bad' })).toEqual({
    accepted: false,
    reason: 'invalid-proof',
  });
  const offProof = createTransportModeProof(peer, 'peer-win', 'req-1', false);
  const onProof = createTransportModeProof(peer, 'peer-win', 'req-1', true);
  expect(evaluateTransportStatement(rootPublicKey, cert, 'peer-win', 'req-1', onProof, true, { offOnly: true })).toEqual({
    accepted: false,
    reason: 'expired-or-revoked-enabled',
  });
  expect(evaluateTransportStatement(rootPublicKey, cert, 'peer-win', 'req-1', offProof, false, { offOnly: true })).toEqual({
    accepted: false,
    reason: 'device-not-accepted',
  });
  const otherRoot = publicBytes(generateKeyPairSync('ed25519').privateKey);
  expect(evaluateTransportStatement(otherRoot, cert, 'peer-win', 'req-1', offProof)).toEqual({
    accepted: false,
    reason: 'certificate-invalid',
  });
  expect(evaluateTransportStatement(rootPublicKey, cert, 'peer-win', 'req-1', offProof)).toEqual({
    accepted: true,
  });
});

it('re-verifies cold-start legacy statements once Agent-Net directory loads, flagging only unattested known peers', async () => {
  state.official = true;
  state.enabled = true;
  state.onlyEncrypted = false;
  state.owner = 'cold-start-account';
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);

  const root = generateKeyPairSync('ed25519').privateKey;
  const rootPublicKey = publicBytes(root);
  const selfIdentity = generateIdentity('device-a');
  const selfCert = issueCertificate(root, { networkId: 'account:cold', subject: 'device-a', identity: selfIdentity, role: 'member' });
  const brokenPeer = generateIdentity('broken-mac');
  const brokenCert = issueCertificate(root, { networkId: 'account:cold', subject: 'broken-mac', identity: brokenPeer, role: 'member' });
  const legitOffPeer = generateIdentity('legit-off-mac');
  const legitOffCert = issueCertificate(root, { networkId: 'account:cold', subject: 'legit-off-mac', identity: legitOffPeer, role: 'member' });

  const officialClient = new AgentNetClient('https://agent-net.example.test', selfIdentity, selfCert, rootPublicKey);
  state.officialApi = officialClient;
  state.officialEnsure.mockResolvedValue(officialClient);
  vi.mocked(outboundFetch).mockResolvedValue(Response.json({ protocolVersion: 2, mode: 'official', features: [] }));

  const acceptedPeers: string[] = [];
  const offAccepted = onAgentNetAttestationAccepted((peer) => { acceptedPeers.push(peer); });
  const receivedAt = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(receivedAt - 80_000);
  const legitOffProof = createTransportModeProof(legitOffPeer, 'device-a', 'req-off', false);
  clock.mockReturnValue(receivedAt);
  expect(verifyAgentNetTransportAttestation('broken-mac', 'req-broken', undefined)).toBe(true);
  expect(verifyAgentNetTransportAttestation('legit-off-mac', 'req-off', legitOffProof)).toBe(true);
  expect(verifyAgentNetTransportAttestation('v1-only-phone', 'req-v1', undefined)).toBe(true);
  expect(acceptedPeers).toEqual([]);

  const failedPeers: Array<{ peer: string; reason: string | undefined }> = [];
  const offFailed = onAgentNetColdStartAttestationFailed((peer, detail) => {
    failedPeers.push({ peer, reason: detail?.reason });
  });

  const sock = Object.assign(new EventEmitter(), {
    deviceId: 'device-a',
    close: vi.fn(),
    relayConnected: () => true,
    knowsPeer: (peer: string) => peer === 'broken-mac' || peer === 'legit-off-mac',
    certificateFor: (peer: string) =>
      peer === 'broken-mac' ? brokenCert : peer === 'legit-off-mac' ? legitOffCert : undefined,
    restrictPeers: vi.fn(),
    setStunServers: vi.fn(),
  });
  sock.close.mockImplementation(() => sock.emit('close', 1000));
  const openSpy = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValueOnce(sock as unknown as AgentNetWorkerSocket);

  try {
    clock.mockReturnValue(receivedAt + 20_000);
    await createAgentNetAppSocket();
    expect(failedPeers).toEqual([{ peer: 'broken-mac', reason: 'missing-proof' }]);
    expect(acceptedPeers).toEqual(['legit-off-mac']);
    const recoveredProof = createTransportModeProof(brokenPeer, 'device-a', 'req-recovered', false);
    expect(verifyAgentNetTransportAttestation('broken-mac', 'req-recovered', recoveredProof)).toBe(true);
    expect(acceptedPeers).toEqual(['legit-off-mac', 'broken-mac']);
  } finally {
    offAccepted();
    offFailed();
    sock.close();
    openSpy.mockRestore();
    vi.mocked(outboundFetch).mockReset();
  }
});
it('asks the official services whether this computer was removed: missing from the account list, or a revoked identity', async () => {
  const previous = state.secrets;
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  let listed: ReturnType<typeof row>[] | null = null;
  useDeviceLinkDeviceList(async () => listed);
  try {
    state.official = true;
    const directory = vi.fn();
    state.officialEnsure.mockResolvedValue({ directory });
    state.secrets = null;
    listed = [row('desktop')];
    await expect(officialAgentNetRemoved()).resolves.toBe(true);
    listed = [row('desktop'), row('device-a')];
    await expect(officialAgentNetRemoved()).resolves.toBe(false);
    expect(state.officialEnsure).not.toHaveBeenCalled();
    state.secrets = { credential: 'agent-net-only', seed: 'A'.repeat(43), agentNet: {} };
    for (const [list, answer, removed] of [
      [[row('device-a')], Object.assign(new Error('DEVICE_REVOKED'), { status: 401, code: 'DEVICE_REVOKED' }), true],
      [null, Object.assign(new Error('DEVICE_REVOKED'), { status: 401, code: 'DEVICE_REVOKED' }), true],
      [null, Object.assign(new Error('AGENT_NET_NETWORK_ERROR'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' }), false],
      [[row('device-a')], null, false],
    ] as const) {
      listed = list ? [...list] : null;
      directory.mockReset();
      if (answer) directory.mockRejectedValueOnce(answer); else directory.mockResolvedValueOnce([]);
      await expect(officialAgentNetRemoved()).resolves.toBe(removed);
    }
    state.official = false; state.officialEnsure.mockClear(); listed = [row('desktop')];
    await expect(officialAgentNetRemoved()).resolves.toBe(false);
    expect(state.officialEnsure).not.toHaveBeenCalled();
  } finally { state.secrets = previous; useDeviceLinkDeviceList(async () => null); }
});

it('keeps dial evidence for the live socket only', async () => {
  state.official = true; state.enabled = true; state.owner = 'dial-evidence';
  state.officialEnsure.mockReset().mockResolvedValue({ base: 'https://agent-net.example.test', rootPublicKey: 'root',
    identity: { deviceId: 'device-a' }, certificate: { deviceId: 'device-a', subject: 'dial-evidence', expiresAt: Date.now() + 86_400_000 * 7 } });
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.mocked(outboundFetch).mockResolvedValue(Response.json({}));
  const fakeSocket = () => {
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), relayConnected: () => true, restrictPeers: vi.fn(),
      relayRoute: () => ({ via: 'udp' as const, rttMs: null }), peerRoutes: () => [] });
    socket.close.mockImplementation(() => socket.emit('close', 1000));
    return socket;
  };
  const first = fakeSocket(), second = fakeSocket();
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockReset()
    .mockResolvedValueOnce(first as unknown as AgentNetWorkerSocket).mockResolvedValueOnce(second as unknown as AgentNetWorkerSocket);
  const failed = { outcome: 'failed', route: 'relay', lanTried: false, elapsedMs: 10_000, timeoutMs: 10_000,
    timeoutBasis: 'default', rttMs: null, reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 2, listedOnline: true, relayConnected: true } as const;
  try {
    await createAgentNetAppSocket();
    open.mock.calls[0]![0].onPeerDial!('peer', failed);
    expect(agentNetDialEvidence('peer')).toEqual({ reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 2, relay: 'udp', otherPeerLinked: false });
    const callbacks = open.mock.calls[0]![0];
    callbacks.onPathChanged!('peer', null);
    expect(agentNetDialEvidence('peer')).toMatchObject({ reason: 'NATIVE_CONNECT_TIMEOUT' });
    callbacks.onPathChanged!('peer', 'relay');
    expect(agentNetDialEvidence('peer')).toMatchObject({ reason: null, attempt: null });
    const route = vi.spyOn(first, 'relayRoute').mockImplementation(() => { throw new Error('route unavailable'); });
    expect(() => callbacks.onPeerDial!('peer', failed)).not.toThrow();
    expect(agentNetDialEvidence('peer')).toMatchObject({ reason: 'NATIVE_CONNECT_TIMEOUT', relay: null });
    const unreadable = { get outcome(): 'failed' { throw new Error('report unavailable'); } } as unknown as typeof failed;
    expect(() => callbacks.onPeerDial!('peer', unreadable)).not.toThrow();
    expect(agentNetDialEvidence('peer')).toMatchObject({ reason: null, relay: null });
    route.mockRestore();
    await createAgentNetAppSocket();
    open.mock.calls[0]![0].onPeerDial!('peer', failed);
    expect(agentNetDialEvidence('peer')).toEqual({ reason: null, attempt: null, relay: 'udp', otherPeerLinked: false });
    second.close();
    expect(agentNetDialEvidence('peer')).toBeNull();
  } finally { first.close(); second.close(); open.mockRestore(); vi.mocked(outboundFetch).mockReset(); }
});

it('reports a removal instead of opening a connection every computer of the account refuses', async () => {
  const removed = vi.fn();
  const off = onAgentNetRemoved(removed);
  const legacy = vi.fn(async () => 'device-link-socket');
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  try {
    state.official = true; state.enabled = true; state.owner = 'removed-revoked';
    state.officialEnsure.mockRejectedValue(Object.assign(new Error('revoked'), { code: 'DEVICE_REVOKED' }));
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
    expect(removed).toHaveBeenCalledTimes(1);

    state.owner = 'removed-unlisted'; removed.mockClear();
    useDeviceLinkDeviceList(async () => [row('desktop')]);
    state.officialEnsure.mockResolvedValue({ base: 'https://agent-net.example.test', rootPublicKey: 'root',
      identity: { deviceId: 'device-a' }, certificate: { deviceId: 'device-a', subject: 'removed-unlisted', expiresAt: Date.now() + 86_400_000 * 7 } });
    vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
    vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.mocked(outboundFetch).mockResolvedValue(Response.json({}));
    const open = vi.spyOn(AgentNetWorkerSocket, 'open');
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
    expect(open).not.toHaveBeenCalled();
    expect(removed).toHaveBeenCalledTimes(1);

    const previousSecrets = state.secrets;
    state.secrets = null; state.enabled = false; state.removed = false;
    await expect(rejoinOfficialAgentNet()).resolves.toBe('skipped');
    state.removed = true;
    await expect(rejoinOfficialAgentNet()).resolves.toBe('rejoined');
    expect(state.officialEnsure).toHaveBeenLastCalledWith('Unit device', { rejoin: true });
    state.removed = false;
    await expect(rejoinOfficialAgentNet({ force: true })).resolves.toBe('rejoined');
    expect(state.officialEnsure).toHaveBeenLastCalledWith('Unit device', { rejoin: true });
    state.secrets = previousSecrets; state.enabled = true; removed.mockClear();
    useDeviceLinkDeviceList(async () => [row('desktop'), row('device-a')]);
    const opened = { on: vi.fn(), once: vi.fn(), close: vi.fn(), relayConnected: () => true, restrictPeers: vi.fn() };
    open.mockResolvedValueOnce(opened as never);
    await expect(createAgentNetOrLegacySocket(legacy)).resolves.toBe(opened);
    expect(removed).not.toHaveBeenCalled();
    opened.close();

    state.owner = 'removed-only-encrypted-live'; state.onlyEncrypted = true; removed.mockClear();
    useDeviceLinkDeviceList(async () => [row('desktop'), row('device-a')]);
    const encryptedSocket = { on: vi.fn(), once: vi.fn(), close: vi.fn(), relayConnected: () => true, restrictPeers: vi.fn() };
    open.mockResolvedValueOnce(encryptedSocket as never);
    await expect(createAgentNetOrLegacySocket(legacy)).resolves.toBe(encryptedSocket);
    agentNetNoteDeviceLinkDevices([row('desktop')], Date.now() + 1);
    expect(encryptedSocket.close).toHaveBeenCalledWith(4410);
    expect(removed).not.toHaveBeenCalled();

    state.owner = 'removed-only-encrypted'; state.onlyEncrypted = true; removed.mockClear();
    state.officialEnsure.mockReset().mockRejectedValue(Object.assign(new Error('revoked'), { code: 'DEVICE_REVOKED' }));
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toBeInstanceOf(DeviceLinkRegistrationRemovedError);
    expect(removed).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  } finally { off(); useDeviceLinkDeviceList(async () => null); }
});
const relayId = '11111111-1111-4111-8111-111111111111';
beforeEach(() => { state.owner = 'membership-a'; state.generation = 0; state.pending = false; state.enabled = true; state.onlyEncrypted = false; state.removed = false; state.writes = [];
  state.diagnostics.mockClear();
  state.official = false; state.officialBase = 'https://agent-net.example.test'; state.officialSlot = 'unit-slot'; state.officialApi = null; state.officialEnsure.mockReset(); state.relayCredential = 'unit';
  resetPeerOfficialStunCacheForTest(); delete process.env[AGENT_NET_UDP_PORT_ENV]; });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); resetPeerOfficialStunCacheForTest(); delete process.env[AGENT_NET_UDP_PORT_ENV]; });

it('does not store a refusal from a connection attempt that crosses a session generation', async () => {
  state.official = true;
  state.owner = 'stale-refusal-account';
  let rejectEnsure!: (error: unknown) => void;
  state.officialEnsure.mockImplementation(() => new Promise((_resolve, reject) => { rejectEnsure = reject; }));
  const legacy = vi.fn(async () => 'device-link-socket');

  const attempt = createAgentNetOrLegacySocket(legacy);
  await Promise.resolve();
  state.generation += 1;
  rejectEnsure(new Error('AGENT_NET_IDENTITY_UNREADABLE'));

  await expect(attempt).rejects.toThrow('AGENT_NET_IDENTITY_UNREADABLE');
  expect(agentNetIdentityRefused()).toBe(false);
  expect(agentNetIdentityUnreadable()).toBe(false);
  expect(isAgentNetActive()).toBe(true);
  expect(legacy).not.toHaveBeenCalled();
});
it('does not carry an official refusal across auth realms sharing an Agent-Net base', async () => {
  state.official = true;
  state.owner = 'realm-refusal-account';
  state.officialEnsure.mockRejectedValueOnce(Object.assign(new Error('approval required'), {
    code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
  }));
  const legacy = vi.fn(async () => 'device-link-socket');

  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
  expect(agentNetIdentityRefused()).toBe(true);

  state.officialSlot = 'unit-slot-other-realm';
  expect(agentNetIdentityRefused()).toBe(false);
  expect(isAgentNetActive()).toBe(true);
});
it.each(['issued', 'denied', 'auth-failed', 'issue-denied', 'failed', 'network', 'timeout'] as const)('diagnoses host authorization and grant issuance (%s)', async outcome => {
  const host = generateIdentity('PRIVATE_HOST'), guest = generateIdentity('PRIVATE_GUEST');
  const { bootstrap } = createPrivateNetwork('Unit sharing diagnostics', host);
  const api = new AgentNetClient('https://unit.example.test', host, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: outboundFetch });
  const requestedAt = Date.now();
  const request: DelegationRequest = { id: randomUUID(), kind: 'shared-task', resourceId: 'PRIVATE_RESOURCE',
    networkId: bootstrap.networkId, hostDeviceId: host.deviceId, guestDeviceId: guest.deviceId,
    guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey,
    requestedAt, expiresAt: requestedAt + MAX_GRANT_LIFETIME_MS,
    scope: { memberId: 'PRIVATE_MEMBER', memberVersion: 2, guestSubject: 'PRIVATE_ACCOUNT' } };
  const grant = createDelegation(host, bootstrap.ownerCertificate, { ...request, guest, id: request.id });
  const commit = vi.spyOn(api, 'acceptDelegationRequest');
  if (outcome === 'network') vi.mocked(outboundFetch).mockRejectedValue(new TypeError('PRIVATE_URL'));
  else if (outcome === 'timeout') vi.mocked(outboundFetch).mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('PRIVATE_URL', 'AbortError')), { once: true });
  }));
  else if (outcome === 'failed') commit.mockRejectedValue(new TypeError('PRIVATE_URL', { cause: { code: 'ECONNRESET' } }));
  else if (outcome === 'issue-denied') commit.mockRejectedValue(new Error('SHARING_AUTHORIZATION_DENIED'));
  else commit.mockResolvedValue(grant);
  const uninstall = installAgentNetSharingPolicy(async () => {
    if (outcome === 'auth-failed') throw new Error('SHARING_AUTHORIZATION_FAILED');
    return outcome !== 'denied';
  });
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  vi.useFakeTimers();
  try {
    const closed = vi.fn();
    await openScopedAgentNetAppSocket(api, () => {}, closed);
    open.mock.calls[0][0].onRelayClosed!(4410, 'access unavailable');
    expect(closed).toHaveBeenCalledWith(4410, 'access unavailable');
    open.mock.calls[0][0].onDelegationRequests!([request]);
    await vi.advanceTimersByTimeAsync(outcome === 'timeout' ? 21_000 : 1000);
    const records = state.diagnostics.mock.calls.map(([line]) => String(line))
      .filter(line => line.startsWith('agent-net sharing diagnostic ')).map(line => JSON.parse(line.slice('agent-net sharing diagnostic '.length)));
    expect(records).toContainEqual(expect.objectContaining({ stage: 'authorize', outcome: outcome === 'denied' ? 'denied' : outcome === 'auth-failed' ? 'failed' : 'ok', memberVersion: 2 }));
    if (outcome === 'denied' || outcome === 'auth-failed') {
      expect(records.filter(row => row.stage === 'issue')).toEqual([]);
      expect(commit).not.toHaveBeenCalled();
    } else expect(records).toContainEqual(expect.objectContaining({ stage: 'issue', outcome: outcome === 'issued' ? 'ok' : 'failed',
      ...(outcome === 'failed' ? { code: 'ECONNRESET' } : outcome === 'network' ? { code: 'AGENT_NET_NETWORK_ERROR' }
        : outcome === 'timeout' ? { code: 'AGENT_NET_REQUEST_TIMEOUT' } : outcome === 'issue-denied' ? { code: 'SHARING_AUTHORIZATION_DENIED' } : {}) }));
    expect(records.some(row => 'failures' in row || 'suppressed' in row)).toBe(false);
    expect(JSON.stringify(records)).not.toContain('PRIVATE_');
    expect(JSON.stringify(records)).not.toContain(request.id);
    expect(new Set(records.map(row => row.request)).size).toBe(1);
  } finally { socket.close(); uninstall(); vi.mocked(outboundFetch).mockReset(); }
});
it('folds repeated host authorize denied diagnostics per resource over 60s and resets after approval', async () => {
  const host = generateIdentity('host-throttle'), guest = generateIdentity('guest-throttle');
  const { bootstrap } = createPrivateNetwork('Throttle', host);
  const api = new AgentNetClient('https://agent-net.example.test', host, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: outboundFetch });
  let allow = false;
  const commit = vi.spyOn(api, 'acceptDelegationRequest').mockImplementation(async (req) => createDelegation(host, bootstrap.ownerCertificate, {
    kind: req.kind, resourceId: req.resourceId, guest, scope: req.scope, id: req.id, now: Date.now(),
  }));
  const uninstall = installAgentNetSharingPolicy(async () => allow);
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  vi.useFakeTimers();
  try {
    await openScopedAgentNetAppSocket(api, () => {});
    const makeRequest = (): DelegationRequest => ({
      id: randomUUID(), kind: 'provider-share', resourceId: 'share-denied-storm',
      networkId: bootstrap.networkId, hostDeviceId: host.deviceId, guestDeviceId: guest.deviceId,
      guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey,
      requestedAt: Date.now(), expiresAt: Date.now() + MAX_GRANT_LIFETIME_MS,
      scope: { memberId: 'member-1', memberVersion: 1, guestSubject: 'guest-account' },
    });
    const readDiagnostics = () => state.diagnostics.mock.calls.map(([line]) => String(line))
      .filter(line => line.startsWith('agent-net sharing diagnostic '))
      .map(line => JSON.parse(line.slice('agent-net sharing diagnostic '.length)));

    open.mock.calls[0][0].onDelegationRequests!([makeRequest()]);
    await vi.advanceTimersByTimeAsync(10);
    expect(readDiagnostics().filter(r => r.stage === 'authorize' && r.outcome === 'denied')).toHaveLength(1);
    expect(readDiagnostics().filter(r => r.stage === 'authorize' && r.outcome === 'started')).toHaveLength(1);

    open.mock.calls[0][0].onDelegationRequests!([makeRequest(), makeRequest()]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readDiagnostics().filter(r => r.stage === 'authorize' && r.outcome === 'denied')).toHaveLength(1);
    expect(readDiagnostics().filter(r => r.stage === 'authorize' && r.outcome === 'started')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    open.mock.calls[0][0].onDelegationRequests!([makeRequest()]);
    await vi.advanceTimersByTimeAsync(10);
    const deniedAfterWindow = readDiagnostics().filter(r => r.stage === 'authorize' && r.outcome === 'denied');
    expect(deniedAfterWindow).toHaveLength(2);
    expect(deniedAfterWindow[1]).toMatchObject({ failures: expect.any(Number), suppressed: expect.any(Number) });
    expect(deniedAfterWindow[1].suppressed).toBeGreaterThanOrEqual(2);

    allow = true;
    open.mock.calls[0][0].onDelegationRequests!([makeRequest()]);
    await vi.advanceTimersByTimeAsync(10);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(readDiagnostics().some(r => r.stage === 'authorize' && r.outcome === 'ok')).toBe(true);
    expect(readDiagnostics().some(r => r.stage === 'issue' && r.outcome === 'ok')).toBe(true);
  } finally { socket.close(); uninstall(); vi.mocked(outboundFetch).mockReset(); }
});
it.each([true, false])('routes confirmed removal on a cached desktop identity (encrypted only=%s)', async (onlyEncrypted) => {
  state.official = true;
  state.onlyEncrypted = onlyEncrypted;
  state.owner = 'cached-removal-' + onlyEncrypted;
  const root = generateKeyPairSync('ed25519').privateKey;
  const identity = generateIdentity('device-a');
  const certificate = issueCertificate(root, { networkId: 'account:unit', subject: state.owner, identity, role: 'owner' });
  const api = new AgentNetClient('https://agent-net.example.test', identity, certificate, publicBytes(root));
  state.officialEnsure.mockResolvedValue(api);
  const directory = vi.spyOn(api, 'directory').mockRejectedValue(Object.assign(new Error('revoked'), { code: 'DEVICE_REVOKED' }));
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('unit-cache-absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), relayConnected: () => false });
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockRejectedValueOnce(new Error('AGENT_NET_UPGRADE_UNCONFIRMED'))
    .mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  const legacy = vi.fn(() => 'device-link');
  const removed = vi.fn();
  const unsubscribe = onAgentNetRemoved(removed);
  try {
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_UPGRADE_UNCONFIRMED');
    expect(open.mock.calls[0][0]).toMatchObject({ client: api, verifyUpgradeRefusal: true });
    expect(agentNetIdentityRefused()).toBe(false);
    expect(removed).not.toHaveBeenCalled();
  } finally { unsubscribe(); }
  if (onlyEncrypted) await expect(createAgentNetOrLegacySocket(legacy)).rejects.toBeInstanceOf(DeviceLinkRegistrationRemovedError);
  else {
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
    expect(await createAgentNetOrLegacySocket(legacy)).toBe('device-link');
  }
  expect(directory).toHaveBeenCalledOnce();
  expect(socket.close).toHaveBeenCalledOnce();
  expect(legacy).toHaveBeenCalledTimes(onlyEncrypted ? 0 : 1);
});

it('fails closed when encrypted-only is selected before a V2 identity is available', async () => {
  state.secrets = null; state.onlyEncrypted = true;
  const legacy = vi.fn(() => ({ legacy: true }));
  await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
  expect(agentNetAllowsLegacy()).toBe(false); expect(legacy).not.toHaveBeenCalled();
  state.enabled = false;
  expect(await createAgentNetOrLegacySocket(legacy)).toEqual({ legacy: true });
  state.onlyEncrypted = false;
});
it('keeps the V1 credential, stores private keys only through the existing vault and derives stable keys across first-start races', () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  const original = { credential: 'unit-test-not-a-real-credential', seed: root.export({ format: 'jwk' }).d! };
  state.secrets = original;
  const first = ensureOwnerAgentNetBootstrap(relayId, 'Private network');
  expect(first.rootPublicKey).toBe(publicBytes(root));
  expect(JSON.stringify(first)).not.toContain('PRIVATE KEY'); expect(JSON.stringify(first)).not.toContain('PrivateKey');
  expect(state.secrets.credential).toBe(original.credential); expect(state.secrets.seed).toBe(original.seed);
  expect(state.secrets.agentNet.signingPrivateKey).toContain('PRIVATE KEY');
  state.secrets = { ...original };
  const second = ensureOwnerAgentNetBootstrap(relayId, 'Private network');
  expect(second.ownerCertificate.signingKey).toBe(first.ownerCertificate.signingKey);
  expect(second.ownerCertificate.transportKey).toBe(first.ownerCertificate.transportKey);
  expect(currentAgentNetClient()?.identity.deviceId).toBe('device-a');
  state.onlyEncrypted = true; expect(agentNetAllowsLegacy()).toBe(false);
  state.enabled = false; expect(agentNetAllowsLegacy()).toBe(true);
  state.onlyEncrypted = false;
});
it('reuses the original owner certificate and rejects a different relay without changing the vault', () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  state.secrets = { credential: 'unit-test-only', seed: root.export({ format: 'jwk' }).d! };
  const first = ensureOwnerAgentNetBootstrap(relayId, 'Selected');
  state.writes = [];
  expect(ensureOwnerAgentNetBootstrap(relayId, 'Selected')).toEqual(first);
  expect(() => ensureOwnerAgentNetBootstrap('another-relay', 'Other')).toThrow('AGENT_NET_IDENTITY_MISMATCH');
  expect(state.writes).toHaveLength(0);
});
it('rejects account-boundary changes and corrupted keys without replacing existing identity', () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  state.secrets = { credential: 'unit-test-not-a-real-credential', seed: root.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'Private network'); state.writes = [];
  state.owner = 'another-membership';
  expect(() => ensureOwnerAgentNetBootstrap(relayId, 'Private network')).toThrow('AGENT_NET_IDENTITY_MISMATCH');
  state.owner = 'membership-a'; state.secrets.agentNet.signingPrivateKey = 'unit-only-invalid-pem';
  expect(() => ensureOwnerAgentNetBootstrap(relayId, 'Private network')).toThrow();
  expect(state.writes).toHaveLength(0);
  state.enabled = false; expect(currentAgentNetClient()).toBeNull();
});
it('keeps the newest completed transport when an older factory finishes late', async () => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  state.onlyEncrypted = false;
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('unit-cache-absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const make = (rttMs: number) => {
    const socket = new EventEmitter() as any;
    socket.peerSnapshot = () => ({ path: 'relay', rttMs });
    socket.close = vi.fn(() => socket.emit('close', 1000));
    return socket;
  };
  const old = make(1), newer = make(2);
  let release!: (value: any) => void;
  const open = vi.spyOn(AgentNetWorkerSocket, 'open')
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(newer);
  const first = createAgentNetAppSocket().catch(error => error);
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(await createAgentNetAppSocket()).toBe(newer);
  expect(agentNetTransportCapabilities()).toEqual(['agent-net-node-v2']);
  release(old);
  expect((await first).message).toBe('AGENT_NET_CONNECTION_SUPERSEDED');
  expect(old.close).toHaveBeenCalledOnce();
  expect(agentNetPeerSnapshot('peer')).toEqual({ path: 'relay', rttMs: 2 });
  newer.close();
  expect(agentNetTransportCapabilities()).toEqual([]);
});

it.each([
  [{ udpPort: 3479, stunHost: 'agent-net-stun.example.test' }, 'agent-net-stun.example.test:3479'],
  [{ udpPort: 3479 }, 'api'],
  [{ udpPort: 3479, stunHost: 'agent-net-stun.example.test:9' }, 'api'],
  [{ stunHost: 'agent-net-stun.example.test' }, null],
])('queries STUN at the host advertised by /info: %j', async (info, expected) => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  const base = currentAgentNetClient()!.base;
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('unit-cache-absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.mocked(outboundFetch).mockImplementation(async (url) => Response.json(String(url) === base + '/api/agent-net/info' ? info : {}));
  const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open')
    .mockResolvedValue(socket as unknown as Awaited<ReturnType<typeof AgentNetWorkerSocket.open>>);
  try {
    expect(await createAgentNetAppSocket()).toBe(socket);
    const server = expected === 'api' ? new URL(base).hostname + ':3479' : expected;
    expect(open.mock.calls[0][0].stunServers).toEqual(server ? [server] : []);
  } finally { socket.close(); vi.mocked(outboundFetch).mockReset(); }
});

it('keeps the last UDP server of the service when /info cannot be read, and drops it once the service says there is none', async () => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  const base = currentAgentNetClient()!.base;
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('unit-cache-absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const open = vi.spyOn(AgentNetWorkerSocket, 'open');
  const connect = async (info: () => Promise<Response>) => {
    vi.mocked(outboundFetch).mockImplementation(async (url) => (String(url) === base + '/api/agent-net/info' ? info() : Response.json({})));
    const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
    socket.close.mockImplementation(() => socket.emit('close', 1000));
    open.mockResolvedValueOnce(socket as unknown as Awaited<ReturnType<typeof AgentNetWorkerSocket.open>>);
    try { await createAgentNetAppSocket(); return open.mock.lastCall![0]; } finally { socket.close(); vi.mocked(outboundFetch).mockReset(); }
  };
  const udp = 'agent-net-stun.example.test:3479';
  expect((await connect(async () => Response.json({ udpPort: 3479, stunHost: 'agent-net-stun.example.test' }))).stunServers).toEqual([udp]);
  const afterWake = await connect(async () => { throw new TypeError('fetch failed'); });
  expect([afterWake.stunServers, afterWake.relayUdpServer]).toEqual([[udp], udp]);
  expect((await connect(async () => Response.json({}))).stunServers).toEqual([]);
  expect((await connect(async () => { throw new TypeError('fetch failed'); })).stunServers).toEqual([]);
});

it('retains the live V1 directory when Node Fetch fails, except in encrypted-only mode', async () => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  const legacy = { devices: [{ deviceId: 'old', name: 'Old computer', platform: null, appVersion: null,
    lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }] };
  vi.mocked(outboundFetch).mockRejectedValueOnce(new TypeError('fetch failed')).mockRejectedValueOnce(new TypeError('fetch failed'));
  expect(await readCurrentDeviceDirectory(async () => legacy, () => {})).toEqual({ ...legacy, partial: true });
  state.onlyEncrypted = true;
  await expect(readCurrentDeviceDirectory(async () => legacy, () => {})).rejects.toMatchObject({ status: 0 });
});

it('retains offline V2 App identity when V1 still reports the node online', async () => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  vi.spyOn(AgentNetClient.prototype, 'directory').mockResolvedValueOnce([{ certificate: { deviceId: 'friend' } as any,
    name: 'Mac', platform: 'darwin', app: 'cindy-friend', online: false, remoteControlEnabled: false, capabilities: [] }]);
  const legacy = { devices: [{ deviceId: 'friend', name: 'Mac', platform: 'darwin', appVersion: '1',
    lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }] };
  expect(await readCurrentDeviceDirectory(async () => legacy, () => {})).toMatchObject({ devices: [
    { deviceId: 'friend', online: true, remoteControlEnabled: true, app: 'cindy-friend' },
  ] });
});

it('keeps directory certificate denial and late owner changes terminal even with a live V1 result', async () => {
  state.secrets = { credential: 'unit', seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  vi.mocked(outboundFetch).mockResolvedValueOnce(Response.json({ error: { code: 'CERTIFICATE_INVALID' } }, { status: 403 }));
  await expect(readCurrentDeviceDirectory(async () => ({ devices: [] }), () => {})).rejects.toMatchObject({ status: 403 });
  vi.mocked(outboundFetch).mockImplementationOnce(async () => { state.owner = 'another-membership'; throw new TypeError('fetch failed'); });
  await expect(readCurrentDeviceDirectory(async () => ({ devices: [] }), () => {})).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
});

it.each([0, 1])('neither lists nor accepts an official Agent-Net member missing from the Device Link list until the list has it again (read takes %ims)', async (lag) => {
  vi.useFakeTimers();
  state.owner = `first-membership-read-${lag}`;
  state.official = true;
  const view = (deviceId: string) => ({ certificate: { deviceId }, name: deviceId, online: true, remoteControlEnabled: true, capabilities: [] });
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => {
    vi.advanceTimersByTime(lag);
    return [view('device-a'), view('kept'), view('removed')];
  } };
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  const ids = (value: { devices: Array<{ deviceId: string }> }) => value.devices.map(device => device.deviceId).sort();
  expect(ids(await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a'), row('kept')] }), () => {})))
    .toEqual(['device-a', 'kept']);
  expect(agentNetDeviceAccepted('removed')).toBe(false);
  expect(agentNetDeviceAccepted('kept')).toBe(true);
  agentNetNoteDeviceRemoved('kept');
  expect(agentNetDeviceAccepted('kept')).toBe(false);
  vi.advanceTimersByTime(5);
  expect(ids(await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a'), row('kept'), row('removed')] }), () => {})))
    .toEqual(['device-a', 'kept', 'removed']);
  expect(agentNetDeviceAccepted('removed')).toBe(true);
  expect(agentNetDeviceAccepted('kept')).toBe(true);
});

it('keeps a device deleted elsewhere out of a partial directory that fills in the last complete one', async () => {
  vi.useFakeTimers();
  state.official = true;
  const view = (deviceId: string) => ({ certificate: { deviceId }, name: deviceId, online: true, remoteControlEnabled: true, capabilities: [] });
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  const ids = (value: { devices: Array<{ deviceId: string }> }) => value.devices.map(device => device.deviceId).sort();
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => [view('device-a'), view('gone')] };
  expect(ids(await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a'), row('gone')] }), () => {}))).toEqual(['device-a', 'gone']);
  vi.advanceTimersByTime(5);
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => { throw Object.assign(new Error('relay busy'), { status: 503 }); } };
  const partial = await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a')] }), () => {});
  expect([ids(partial), (partial as { partial?: boolean }).partial]).toEqual([['device-a'], true]);
});

it.each(['owner', 'network'] as const)('rejects a late directory after changing %s and keeps the new scope membership', async (change) => {
  vi.useFakeTimers();
  state.official = true;
  state.owner = `late-directory-${change}`;
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: 'ios', appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => [] };
  let release!: (value: { devices: ReturnType<typeof row>[] }) => void;
  const old = readCurrentDeviceDirectory(() => new Promise(resolve => { release = resolve; }), () => {});
  const rejected = expect(old).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
  vi.advanceTimersByTime(1);
  if (change === 'owner') state.owner += '-new';
  else state.officialBase = 'https://another-agent-net.example.test';
  await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a'), row('new-phone')] }), () => {});
  release({ devices: [row('device-a'), row('old-phone')] });
  await rejected;
  expect(agentNetDeviceAccepted('new-phone')).toBe(true);
  expect(agentNetDeviceAccepted('old-phone')).toBe(false);
  expect(agentNetListedPhones()).toEqual(['device-a', 'new-phone']);
});

it.each(['legacy', 'encrypted', 'both'] as const)('keeps membership authoritative when the %s directory fails', async (failure) => {
  vi.useFakeTimers();
  state.official = true;
  state.owner = `directory-failure-${failure}`;
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  const directory = vi.fn(async () => {
    vi.advanceTimersByTime(1);
    return ['device-a', 'kept', 'removed'].map(deviceId => ({ certificate: { deviceId }, name: deviceId,
      online: true, remoteControlEnabled: true, capabilities: [] }));
  });
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory };
  await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a'), row('kept')] }), () => {});
  vi.advanceTimersByTime(1);
  const offline = Object.assign(new Error('offline'), { status: 503 });
  if (failure !== 'legacy') directory.mockRejectedValueOnce(offline);
  const result = readCurrentDeviceDirectory(async () => {
    if (failure !== 'encrypted') throw offline;
    return { devices: [row('device-a')] };
  }, () => {});
  if (failure === 'both') await expect(result).rejects.toBe(offline);
  else {
    const partial = await result;
    expect(partial.partial).toBe(true);
    expect(partial.devices.map(device => device.deviceId).sort()).toEqual(failure === 'legacy' ? ['device-a', 'kept'] : ['device-a']);
  }
  expect(agentNetDeviceAccepted('removed')).toBe(false);
  expect(agentNetDeviceAccepted('kept')).toBe(failure !== 'encrypted');
});

it('rejects an in-flight official device list while an account boundary is pending', async () => {
  state.official = true;
  state.owner = 'pending-directory-boundary';
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => [] };
  let finish!: (value: { devices: [] }) => void;
  const reading = readCurrentDeviceDirectory(() => new Promise(resolve => { finish = resolve; }), () => {});
  state.pending = true;
  const rejected = expect(reading).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
  finish({ devices: [] });
  await rejected;
  state.pending = false;
  expect(agentNetDeviceAccepted('kept')).toBe(true);
});

it('keeps the newer membership decision when an older official directory read finishes last', async () => {
  vi.useFakeTimers();
  state.official = true;
  state.owner = 'reverse-directory-completion';
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => [] };
  const row = (deviceId: string) => ({ deviceId, name: deviceId, platform: null, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  let finish!: (value: { devices: ReturnType<typeof row>[] }) => void;
  const older = readCurrentDeviceDirectory(() => new Promise(resolve => { finish = resolve; }), () => {});
  vi.setSystemTime(Date.now() + 1);
  await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a')] }), () => {});
  finish({ devices: [row('device-a'), row('removed')] });
  await older;
  expect(agentNetDeviceAccepted('removed')).toBe(false);
});

it('knows the account phones from the Device Link list, offline ones too, for the push fallback', async () => {
  state.official = true;
  state.officialApi = { certificate: { deviceId: 'device-a' }, directory: async () => [] };
  const row = (deviceId: string, platform: string, online: boolean) => ({ deviceId, name: deviceId, platform, appVersion: null,
    lastSeenAt: null, online, busy: false, remoteControlEnabled: true, isSelf: deviceId === 'device-a' });
  await readCurrentDeviceDirectory(async () => ({ devices: [row('device-a', 'darwin', true), row('phone-asleep', 'ios', false),
    row('tablet', 'android', true)] }), () => {});
  expect([...agentNetListedPhones()].sort()).toEqual(['phone-asleep', 'tablet']);
});

it('keeps a healthy socket when early renewal returns the unchanged valid certificate', async () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  state.secrets = { credential: 'unit', seed: root.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  const previous = currentAgentNetClient()!;
  const certificate = issueCertificate(root, { networkId: 'account:unit-network', subject: previous.certificate.subject,
    identity: previous.identity, role: 'owner', now: Date.now() - 13.5 * 24 * 60 * 60_000 });
  state.officialApi = new AgentNetClient(previous.base, previous.identity, certificate, previous.rootPublicKey);
  state.official = true; state.officialEnsure.mockResolvedValue(state.officialApi);
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.mocked(outboundFetch).mockResolvedValue(Response.json({}));
  const socket = new EventEmitter() as any;
  socket.close = vi.fn(() => socket.emit('close', 1000)); socket.replaceClient = vi.fn(async () => {});
  socket.relayConnected = () => true;
  vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket);
  vi.useFakeTimers();
  try {
    expect(await createAgentNetAppSocket()).toBe(socket);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.officialEnsure).toHaveBeenCalledTimes(2);
    expect(socket.replaceClient).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  } finally { socket.close(); }
});

it.each([
  ['https://agent-net.cindy.com.cn', 'agent-net-stun.cindy.com.cn', 'https://agent-net.cindy.app', 'agent-net-stun.cindy.app'],
  ['https://agent-net.cindy.app', 'agent-net-stun.cindy.app', 'https://agent-net.cindy.com.cn', 'agent-net-stun.cindy.com.cn'],
])('adds the peer official region STUN on official network (%s -> %s) while keeping relayUdpServer on primary', async (primaryBase, primaryHost, peerBase, peerHost) => {
  state.official = true;
  state.officialBase = primaryBase;
  state.owner = 'dual-stun-' + primaryHost;
  const root = generateKeyPairSync('ed25519').privateKey;
  const identity = generateIdentity('device-a');
  const certificate = issueCertificate(root, { networkId: 'account:dual', subject: state.owner, identity, role: 'owner' });
  state.officialApi = new AgentNetClient(primaryBase, identity, certificate, publicBytes(root));
  state.officialEnsure.mockResolvedValue(state.officialApi);
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.mocked(outboundFetch).mockImplementation(async (url) => {
    if (String(url) === primaryBase + '/api/agent-net/info') return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: primaryHost, features: [] });
    if (String(url) === peerBase + '/api/agent-net/info') return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: peerHost, features: [] });
    return Response.json({});
  });
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), relayConnected: () => true, setStunServers: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  try {
    await createAgentNetAppSocket();
    const opts = open.mock.calls[0][0];
    expect(opts.relayUdpServer).toBe(`${primaryHost}:3479`);
    expect(opts.stunServers).toEqual([`${primaryHost}:3479`, `${peerHost}:3479`]);
  } finally { socket.close(); vi.mocked(outboundFetch).mockReset(); }
});

it('does not block startup on slow peer official STUN discovery and updates the live socket once it resolves', async () => {
  state.official = true;
  state.officialBase = 'https://agent-net.cindy.com.cn';
  state.owner = 'late-peer-stun';
  const root = generateKeyPairSync('ed25519').privateKey;
  const identity = generateIdentity('device-a');
  const certificate = issueCertificate(root, { networkId: 'account:late', subject: state.owner, identity, role: 'owner' });
  state.officialApi = new AgentNetClient('https://agent-net.cindy.com.cn', identity, certificate, publicBytes(root));
  state.officialEnsure.mockResolvedValue(state.officialApi);
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  let resolvePeer!: (res: Response) => void;
  vi.mocked(outboundFetch).mockImplementation(async (url) => {
    if (String(url) === 'https://agent-net.cindy.com.cn/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.com.cn', features: [] });
    }
    if (String(url) === 'https://agent-net.cindy.app/api/agent-net/info') {
      return new Promise<Response>((resolve) => { resolvePeer = resolve; });
    }
    return Response.json({});
  });
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), relayConnected: () => true, setStunServers: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  try {
    expect(await createAgentNetAppSocket()).toBe(socket);
    expect(open.mock.calls[0][0].stunServers).toEqual(['agent-net-stun.cindy.com.cn:3479']);
    expect(socket.setStunServers).not.toHaveBeenCalled();
    resolvePeer(Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.app', features: [] }));
    await vi.waitFor(() => expect(socket.setStunServers).toHaveBeenCalledWith([
      'agent-net-stun.cindy.com.cn:3479',
      'agent-net-stun.cindy.app:3479',
    ]));
  } finally { socket.close(); vi.mocked(outboundFetch).mockReset(); }
});

it.each(['unit', ''])('never queries official STUN endpoints on a self-hosted relay (credential=%j) and forwards valid CINDY_AGENT_NET_UDP_PORT', async (credential) => {
  state.official = false;
  state.relayCredential = credential;
  state.secrets = { credential, seed: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d! };
  ensureOwnerAgentNetBootstrap(relayId, 'unit');
  const base = currentAgentNetClient()!.base;
  const requestedUrls: string[] = [];
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.mocked(outboundFetch).mockImplementation(async (url) => {
    requestedUrls.push(String(url));
    if (String(url) === base + '/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3479, stunHost: 'self-hosted.example.test', features: [] });
    }
    return Response.json({});
  });
  process.env[AGENT_NET_UDP_PORT_ENV] = credential === 'unit' ? '41641' : '99999';
  const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValue(socket as unknown as AgentNetWorkerSocket);
  try {
    await createAgentNetAppSocket();
    expect(requestedUrls).toEqual([base + '/api/agent-net/info']);
    expect(requestedUrls.some((url) => url.includes('cindy.app') || url.includes('cindy.com.cn'))).toBe(false);
    expect(open.mock.calls[0][0].stunServers).toEqual(['self-hosted.example.test:3479']);
    expect(open.mock.calls[0][0].verifyUpgradeRefusal).toBe(false);
    expect(open.mock.calls[0][0].bindPort).toBe(credential === 'unit' ? 41641 : undefined);
  } finally { socket.close(); vi.mocked(outboundFetch).mockReset(); }
});

it('wakes connectAgentNetSessionPeer via pending-socket and delegation events, refreshes after 400ms, and fails fast on primary-routed scoped peers', async () => {
  vi.useFakeTimers();
  state.official = true; state.enabled = true; state.onlyEncrypted = false; state.owner = 'scoped-connect-account';
  const scopedPeer = providerShareHostPeer('share-1', 'builder13');
  const legacyPeer = providerShareHostPeer('share-legacy', 'old-exec');
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);

  let targetReady = false;
  const scopedFake = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    scopedPeerTarget: vi.fn((peer: string) => (peer === scopedPeer && targetReady ? { relayId: 'builder13', transportKey: 'k', delegation: {} } : null)),
    connectSession: vi.fn(async () => true),
    refreshDirectory: vi.fn(),
  });
  scopedFake.close.mockImplementation(() => scopedFake.emit('close', 1000));
  const openSpy = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValueOnce(scopedFake as unknown as AgentNetWorkerSocket);
  const fakeApi = { delegation: { id: 'grant-1' } } as unknown as AgentNetClient;

  let liveScoped: AgentNetAppSocket | null = null;
  let pending = true;
  let settlePending!: (socket: AgentNetAppSocket | null) => void;
  const wait = (_peer: string, maxWaitMs: number) => new Promise<AgentNetAppSocket | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), maxWaitMs);
    settlePending = (socket) => { clearTimeout(timer); resolve(socket); };
  });
  setAgentNetScopedSessionRoute((peer) => (peer === scopedPeer ? liveScoped : peer === legacyPeer ? 'primary' : null));
  setAgentNetPendingScopedSocket({
    isConnecting: (peer) => peer === scopedPeer && pending && !liveScoped,
    wait,
  });

  try {
    expect(agentNetPeerState(legacyPeer)).toBeNull();
    await expect(connectAgentNetSessionPeer(legacyPeer)).resolves.toBe(false);

    expect(agentNetPeerState(scopedPeer)).toBe('online');
    const connecting = connectAgentNetSessionPeer(scopedPeer);
    await vi.advanceTimersByTimeAsync(2_000);
    liveScoped = await openScopedAgentNetAppSocket(fakeApi, () => {});
    settlePending(liveScoped);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(399);
    expect(scopedFake.refreshDirectory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(scopedFake.refreshDirectory).toHaveBeenCalledTimes(1);
    targetReady = true;
    scopedFake.emit('delegations', []);
    await expect(connecting).resolves.toBe(true);
    expect(scopedFake.connectSession).toHaveBeenCalledWith(scopedPeer);

    scopedFake.close();
    liveScoped = null;
    pending = true;
    const failedConnect = connectAgentNetSessionPeer(scopedPeer);
    pending = false;
    settlePending(null);
    await expect(failedConnect).resolves.toBe(false);
  } finally {
    scopedFake.close();
    setAgentNetScopedSessionRoute(() => null);
    setAgentNetPendingScopedSocket(null);
    openSpy.mockRestore();
    vi.useRealTimers();
  }
});

it('configures relayUdpServer and stunServers on openScopedAgentNetAppSocket while isolating self-hosted relays from official endpoints', async () => {
  resetPeerOfficialStunCacheForTest();
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);

  const root = generateKeyPairSync('ed25519').privateKey;
  const identity = generateIdentity('scoped-guest');
  const certificate = issueCertificate(root, { networkId: 'share:1', subject: 'guest', identity, role: 'member' });

  const requestedUrls: string[] = [];
  vi.mocked(outboundFetch).mockImplementation(async (url) => {
    const href = String(url);
    requestedUrls.push(href);
    if (href === 'https://agent-net.cindy.com.cn/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.com.cn', features: [] });
    }
    if (href === 'https://agent-net.cindy.app/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.app', features: [] });
    }
    if (href === 'https://relay.selfhosted.example/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3480, stunHost: 'stun.selfhosted.example', features: [] });
    }
    return Response.json({});
  });

  const makeSocket = () => {
    const sock = Object.assign(new EventEmitter(), { close: vi.fn(), setStunServers: vi.fn() });
    sock.close.mockImplementation(() => sock.emit('close', 1000));
    return sock;
  };
  const officialSock = makeSocket();
  const selfHostedSock = makeSocket();
  const open = vi.spyOn(AgentNetWorkerSocket, 'open')
    .mockResolvedValueOnce(officialSock as unknown as AgentNetWorkerSocket)
    .mockResolvedValueOnce(selfHostedSock as unknown as AgentNetWorkerSocket);

  try {
    const officialClient = new AgentNetClient('https://agent-net.cindy.com.cn', identity, certificate, publicBytes(root));
    await openScopedAgentNetAppSocket(officialClient, () => undefined);
    expect(open.mock.calls[0][0].relayUdpServer).toBe('agent-net-stun.cindy.com.cn:3479');
    expect(open.mock.calls[0][0].stunServers).toEqual(['agent-net-stun.cindy.com.cn:3479']);

    requestedUrls.length = 0;
    const selfHostedClient = new AgentNetClient('https://relay.selfhosted.example', identity, certificate, publicBytes(root));
    await openScopedAgentNetAppSocket(selfHostedClient, () => undefined);
    expect(requestedUrls).toEqual(['https://relay.selfhosted.example/api/agent-net/info']);
    expect(open.mock.calls[1][0].relayUdpServer).toBe('stun.selfhosted.example:3480');
    expect(open.mock.calls[1][0].stunServers).toEqual(['stun.selfhosted.example:3480']);
    expect(open.mock.calls[1][0].webrtcRuntime).toBeUndefined();

    let nowMs = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    let noUdpHits = 0;
    let udpEnabledLater = false;
    const upgradeSock1 = makeSocket();
    const upgradeSock2 = makeSocket();
    const upgradeSock3 = makeSocket();
    open.mockResolvedValueOnce(upgradeSock1 as unknown as AgentNetWorkerSocket)
      .mockResolvedValueOnce(upgradeSock2 as unknown as AgentNetWorkerSocket)
      .mockResolvedValueOnce(upgradeSock3 as unknown as AgentNetWorkerSocket);
    vi.mocked(outboundFetch).mockImplementation(async (url) => {
      if (String(url) === 'https://upgrade.selfhosted.example/api/agent-net/info') {
        noUdpHits += 1;
        return Response.json(udpEnabledLater
          ? { protocolVersion: 2, mode: 'self-hosted', udpPort: 3481, stunHost: 'udp.upgrade.selfhosted.example', features: [] }
          : { protocolVersion: 2, mode: 'self-hosted', features: [] });
      }
      return Response.json({});
    });
    try {
      const upgradeClient = new AgentNetClient('https://upgrade.selfhosted.example', identity, certificate, publicBytes(root));
      await openScopedAgentNetAppSocket(upgradeClient, () => undefined);
      expect(noUdpHits).toBe(1);
      expect(open.mock.calls[2][0].relayUdpServer).toBeUndefined();

      nowMs += 30_000;
      await openScopedAgentNetAppSocket(upgradeClient, () => undefined);
      expect(noUdpHits).toBe(1);

      udpEnabledLater = true;
      nowMs += 31_000;
      await openScopedAgentNetAppSocket(upgradeClient, () => undefined);
      expect(noUdpHits).toBe(2);
      expect(open.mock.calls[4][0].relayUdpServer).toBe('udp.upgrade.selfhosted.example:3481');
      expect(open.mock.calls[4][0].stunServers).toEqual(['udp.upgrade.selfhosted.example:3481']);
      expect(open.mock.calls[4][0].webrtcRuntime).toBeUndefined();

      let failHits = 0;
      let shouldFail = true;
      const failSock1 = makeSocket();
      const failSock2 = makeSocket();
      const failSock3 = makeSocket();
      open.mockResolvedValueOnce(failSock1 as unknown as AgentNetWorkerSocket)
        .mockResolvedValueOnce(failSock2 as unknown as AgentNetWorkerSocket)
        .mockResolvedValueOnce(failSock3 as unknown as AgentNetWorkerSocket);
      vi.mocked(outboundFetch).mockImplementation(async (url) => {
        if (String(url) === 'https://flaky.selfhosted.example/api/agent-net/info') {
          failHits += 1;
          if (shouldFail) throw new Error('network timeout');
          return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3482, stunHost: 'udp.flaky.selfhosted.example', features: [] });
        }
        return Response.json({});
      });
      try {
        const flakyClient = new AgentNetClient('https://flaky.selfhosted.example', identity, certificate, publicBytes(root));
        await openScopedAgentNetAppSocket(flakyClient, () => undefined);
        expect(failHits).toBe(1);
        nowMs += 20_000;
        await openScopedAgentNetAppSocket(flakyClient, () => undefined);
        expect(failHits).toBe(1);
        shouldFail = false;
        nowMs += 45_000;
        await openScopedAgentNetAppSocket(flakyClient, () => undefined);
        expect(failHits).toBe(2);
        expect(open.mock.calls[7][0].relayUdpServer).toBe('udp.flaky.selfhosted.example:3482');
      } finally {
        failSock1.close();
        failSock2.close();
        failSock3.close();
      }
    } finally {
      dateNowSpy.mockRestore();
      upgradeSock1.close();
      upgradeSock2.close();
      upgradeSock3.close();
    }
  } finally {
    officialSock.close();
    selfHostedSock.close();
    vi.mocked(outboundFetch).mockReset();
  }
});

it.each([false, true])('reports untrusted enrollment without changing the connection policy (encrypted only: %s)', async (onlyEncrypted) => {
  state.official = true;
  state.onlyEncrypted = onlyEncrypted;
  const changes = vi.fn();
  const off = onAgentNetIdentityRefusedChange(changes);
  const legacy = vi.fn();
  state.officialEnsure.mockRejectedValue(new Error('UNTRUSTED_ENROLLMENT'));
  try {
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('UNTRUSTED_ENROLLMENT');
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('UNTRUSTED_ENROLLMENT');
    expect(changes).toHaveBeenCalledTimes(1);
    expect(agentNetIdentityRefusalReason()).toBe('UNTRUSTED_ENROLLMENT');
    expect(agentNetIdentityRefused()).toBe(false);
    expect(legacy).not.toHaveBeenCalled();

    state.owner = 'another-account';
    expect(agentNetIdentityRefusalReason()).toBeNull();
    state.owner = 'membership-a';

    state.officialEnsure.mockResolvedValueOnce(state.officialApi);
    await expect(rejoinOfficialAgentNet({ force: true })).resolves.toBe('rejoined');
    expect(agentNetIdentityRefusalReason()).toBeNull();
  } finally {
    clearAgentNetLocalIdentityRefusal();
    off();
  }
});

it('falls back cleanly to Device Link on AGENT_NET_IDENTITY_UNREADABLE when legacy is allowed, and stays fail-closed when encrypted-only is required', async () => {
  const changes = vi.fn();
  const off = onAgentNetIdentityRefusedChange(changes);
  const legacy = vi.fn(async () => 'device-link-socket');
  try {
    state.official = true;
    state.enabled = true;
    state.onlyEncrypted = false;
    state.owner = 'unreadable-legacy-allowed';
    state.officialEnsure.mockRejectedValue(new Error('AGENT_NET_IDENTITY_UNREADABLE'));

    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
    expect(agentNetIdentityUnreadable()).toBe(true);
    expect(agentNetIdentityRefused()).toBe(true);
    expect(agentNetIdentityRefusalReason()).toBe('AGENT_NET_IDENTITY_UNREADABLE');
    expect(isAgentNetActive()).toBe(false);
    expect(changes).toHaveBeenCalled();

    await expect(createAgentNetOrLegacySocket(legacy)).resolves.toBe('device-link-socket');
    expect(legacy).toHaveBeenCalledTimes(1);

    clearAgentNetLocalIdentityRefusal();
    expect(agentNetIdentityUnreadable()).toBe(false);
    expect(agentNetIdentityRefused()).toBe(false);

    state.onlyEncrypted = true;
    state.owner = 'unreadable-only-encrypted';
    legacy.mockClear();
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('AGENT_NET_IDENTITY_UNREADABLE');
    expect(agentNetIdentityUnreadable()).toBe(true);
    expect(agentNetIdentityRefused()).toBe(false);
    expect(legacy).not.toHaveBeenCalled();

    state.owner = 'reenrollment-only-encrypted';
    state.officialEnsure.mockRejectedValueOnce(
      Object.assign(new Error('approval required'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }),
    );
    await expect(createAgentNetOrLegacySocket(legacy)).rejects.toThrow('approval required');
    expect(agentNetReenrollmentApprovalRequired()).toBe(true);
    expect(agentNetIdentityRefused()).toBe(false);
    expect(isAgentNetActive()).toBe(true);
    expect(legacy).not.toHaveBeenCalled();
    clearAgentNetLocalIdentityRefusal();
    expect(agentNetReenrollmentApprovalRequired()).toBe(false);
  } finally {
    clearAgentNetLocalIdentityRefusal();
    off();
  }
});

it('keeps refusing encrypted media for a known peer without a usable certificate and separates why', async () => {
  state.official = true; state.enabled = true; state.onlyEncrypted = false; state.owner = 'media-target-reasons';
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const root = generateKeyPairSync('ed25519').privateKey, self = generateIdentity('device-a');
  const issue = (identity: ReturnType<typeof generateIdentity>, key = root, lifetimeMs?: number) =>
    issueCertificate(key, { networkId: 'account:media', subject: state.owner, identity, role: 'member', lifetimeMs });
  const api = new AgentNetClient(state.officialBase, self, issue(self), publicBytes(root));
  state.officialApi = api; state.officialEnsure.mockResolvedValue(api);
  vi.mocked(outboundFetch).mockResolvedValue(Response.json({ protocolVersion: 2, mode: 'official', features: [] }));
  const peer = generateIdentity('peer'), listed = issue(peer, root, 60_000);
  let certificate: ReturnType<typeof issue> | undefined = listed;
  const socket = Object.assign(new EventEmitter(), { deviceId: 'device-a', close: vi.fn(), relayConnected: () => true,
    knowsPeer: (id: string) => id === 'peer', certificateFor: () => certificate, restrictPeers: vi.fn(), setStunServers: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockResolvedValueOnce(socket as unknown as AgentNetWorkerSocket);
  const refusal = () => {
    try { agentNetMediaTarget('peer'); } catch (error) {
      return { message: (error as Error).message, reason: agentNetMediaFailureReason(error as Error) };
    }
    return null;
  };
  const refused = (reason: string) => ({ message: 'AGENT_NET_MEDIA_PEER_UNAVAILABLE', reason });
  try {
    await createAgentNetAppSocket();
    expect(agentNetMediaTarget('stranger')).toBeNull();
    expect(agentNetMediaTarget('peer')).toMatchObject({ recipient: 'peer', transportKey: listed.transportKey });
    certificate = undefined;
    expect(refusal()).toEqual(refused('PEER_CERT_MISSING'));
    certificate = listed;
    const replacementRoot = generateKeyPairSync('ed25519').privateKey;
    state.officialApi = new AgentNetClient(state.officialBase, self, issue(self, replacementRoot), publicBytes(replacementRoot));
    expect(refusal()).toEqual(refused('PEER_CERT_INVALID'));
    state.officialApi = api;
    expect(agentNetMediaTarget('peer')).toMatchObject({ recipient: 'peer' });
    vi.useFakeTimers({ toFake: ['Date'], now: listed.expiresAt });
    expect(refusal()).toEqual(refused('PEER_CERT_EXPIRED'));
    state.officialApi = null;
    expect(refusal()).toEqual(refused('PEER_CLIENT_MISSING'));
  } finally {
    vi.useRealTimers();
    socket.close();
    open.mockRestore();
    vi.mocked(outboundFetch).mockReset();
  }
});
