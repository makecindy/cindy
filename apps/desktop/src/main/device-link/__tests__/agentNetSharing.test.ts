import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dialog } from 'electron';
import { createDelegation, generateIdentity, createPrivateNetwork, issueCertificate, signature, verifyDelegation, verifyRequestProof } from '@cindy/agent-net-relay';
import { agentNetSharingSubject, delegationPayload, type Delegation } from '@cindy/agent-net-protocol';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net';
import { RoutedDeviceLinkClient, providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer, type SharedTaskListing } from '@cindy/device-link';
import { PROVIDER_METADATA_TRUST_MS, PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareOwned } from '@cindy/device-link';
const state = vi.hoisted(() => ({ key: 'owner-a', pending: false, api: null as any,
  relay: null as any, config: null as any, allowLegacy: false, privateSharing: false,
  files: new Map<string, string>(), writes: [] as string[], http: vi.fn(), card: vi.fn(), agentNetEnabled: true, onlyEncrypted: false,
  relayConnected: true,
  sessionRoute: null as null | ((peer: string) => unknown),
  diagnostic: vi.fn(),
  scopedTarget: vi.fn(), selection: 'selected-private', listEndpoint: 'https://auth.example.test', officialBase: '', agentNetActive: true,
  generation: 0, projection: 0, relayBase: null as string | null,
  journal: [] as { sharedTaskId: string }[],
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: state.diagnostic, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => '/unit-only-vault' }));
vi.mock('node:fs', () => ({ default: {
  existsSync: (file: string) => state.files.has(file), statSync: (file: string) => {
    if (!state.files.has(file)) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
    return { size: state.files.get(file)!.length };
  },
  readFileSync: (file: string) => state.files.get(file), mkdirSync() {},
  writeFileSync(file: string, data: string) { state.files.set(file, data); state.writes.push(file); },
  renameSync(from: string, to: string) { state.files.set(to, state.files.get(from)!); state.files.delete(from); },
  rmSync: (file: string) => state.files.delete(file),
} }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showSaveDialog: vi.fn() }, safeStorage: {
  encryptString: (value: string) => Buffer.from('unit-vault:' + value),
  decryptString: (value: Buffer) => {
    const text = value.toString();
    if (!text.startsWith('unit-vault:')) throw new Error('DPAPI_DECRYPT_FAILED');
    return text.slice('unit-vault:'.length);
  },
} }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => state.key + ':' + state.generation + ':' + state.projection,
  getDataOwnerLifetime: () => state.generation, isAppSessionBoundaryPending: () => state.pending,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.key, ownerGeneration: 1 }),
  ownerScopedUserDataPath: (file: string) => '/unit-only-vault/' + state.key + '/' + file,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: state.key }) }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent() {} }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => () => {
  if (state.pending) throw new Error('owner changed');
} }));
vi.mock('../providerShareMemberNotes.js', () => ({ providerShareMemberNotes: { readStrict: async () => ({}) } }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => 'account-' + state.key, getDeviceId: () => 'self-device',
  getActiveAuthRealm: () => 'global',
  getAuthState: () => ({ isAuthenticated: true }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: (name: string) => name === 'deviceLinkApiBaseUrl' ? state.listEndpoint
  : name === 'agentNetApiBaseUrl' ? state.officialBase : 'https://auth.example.test' }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.card }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: state.http }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.journal.length ? { client: {} } : null }));
vi.mock('../../localDb/sharedTasks.js', () => ({ createSharedTaskJournal: () => ({ latest: async () => state.journal }) }));
vi.mock('../selfHostedRelayConfig.js', () => ({ secureStorageAvailable: () => true,
  readRelayConfig: () => state.config,
  relayDataPath: (area: string, file: string) => state.relayBase
    ? path.join(state.relayBase, area, file)
    : '/unit-only-vault/' + state.key + '/' + (area === 'agent-net' ? (file === 'sharing-v3.enc' ? file : 'sharing.enc') : area + '/' + file) }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => state.relay }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ agentNetEnabled: state.agentNetEnabled, remoteControlEnabled: true }) }));
vi.mock('../providerShareAvailability.js', () => ({ prepareShareAvailability: async () => null }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true,
  isProviderShareInvocationAllowed: () => true }));
vi.mock('../../maker-host/pluginEngineRemoteUse.js', () => ({ isPluginEngineOfferedToGuests: () => true }));
vi.mock('../agentNetRuntime.js', () => ({ supportsPrivateAgentNetSharing: () => state.privateSharing, currentAgentNetClient: () => state.pending || !state.agentNetActive ? null : state.api,
  isAgentNetActive: () => state.agentNetEnabled && state.agentNetActive,
  agentNetRelayConnected: () => state.relayConnected,
  currentAgentNetScopedTarget: state.scopedTarget,
  outgoingAgentNetClient: () => state.api, outgoingAgentNetClientForRelay: () => { throw new Error('AGENT_NET_IDENTITY_MISMATCH'); },
  agentNetAllowsLegacy: () => state.allowLegacy, agentNetOnlyEncryptedByUser: () => state.onlyEncrypted, agentNetSelectionKey: () => state.selection, agentNetClientForRelay: () => null,
  openScopedAgentNetAppSocket: vi.fn(), setAgentNetScopedSessionRoute: (route: (peer: string) => unknown) => { state.sessionRoute = route; } }));
import { selectedAgentNetSharingRoute, rememberAgentNetSharingService, requestAgentNetSharing,
  joinAgentNetSharedTask, agentNetSharingRoute, agentNetSharingInvitation, stopAgentNetSharing, captureAgentNetSharingBoundaryClose, bindAgentNetSharing,
  listAgentNetSharedTasks, rememberAgentNetSharingHost, rememberAgentNetSharingGuest, retireAgentNetSharingGuest, forgetAgentNetSharingRelay,
  forgetAgentNetProviderShareMember,
  agentNetProviderExecutorProof, waitAgentNetProviderExecutorProof, checkAgentNetProviderExecutor, wakeAgentNetSharing, onAgentNetProviderShareRecovered,
  agentNetSharingMediaTarget, agentNetSharingMediaClient, agentNetSharingVaultUnreadable, backupUnreadableAgentNetSharingVaults, takePendingAgentNetProviderShareDiscovery,
  registerAgentNetPoolHosts,
  legacyProviderShareSource, newProviderShareSource, ownedProviderShareSource, providerShareSourceConfirmed, reachableProviderShareSources } from '../agentNetSharing.js';
import { checkProviderShareDelegation, isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, resolveAgentNetProviderShareLink, providerShareApi, providerShareLinkFor, providerShareHiddenByEncryptedOnly } from '../providerShareApi.js';
import { forgetSharedTaskList, sharedTaskApi } from '../sharedTaskApi.js';
import { executeSharedTaskAccountCommand } from '../sharedTaskAccountCore.js';
import { openScopedAgentNetAppSocket } from '../agentNetRuntime.js';
import { exportProviderShareRoster } from '../providerShareRosterExport.js';
import { onProviderShareAuthorityObservation } from '../providerShareListContinuity.js';
import { installSleepAware, type SleepAwareDeps } from '../../sleepAware.js';
import { findReceivedShareForExecution, getReceivedShares, getReceivedSharesSnapshot, receivedShareRemoved, refreshReceivedShares, refreshReceivedSharesAfterCurrent, resolveRemoteAgentTarget, resolveRemoteAgentTargetWhenReady, startProviderShareGuest, stopProviderShareGuest } from '../providerShareGuest.js';
import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import { remoteAgentLinkError } from '../../remote-agent/controller/runClient.js';
import { createInboundDispatch } from '../dispatch.js';
import { createBroadcastTap } from '../broadcastTapCore.js';
import * as broadcastTap from '../broadcast-tap.js';
import { MAX_SHARED_TASK_TOPICS } from '../sharedTaskDispatch.js';
import { TASK_TAG_CHANNEL } from '../../localDb/ipc/taskTagService.js';
import { RECOVERY_CHECKPOINT_MARKER } from '../../maker-ipc/recoveryCoordinator.js';
import { canRetrySharedTaskRecovery, sharedTaskFailureReason } from '../../../shared/sharedTaskRecovery.js';
import { createProviderShareDeletionCleanup } from '../providerShareDeletionCleanupCore.js';
import { startProviderShareHost, stopProviderShareHost, refreshProviderShareHost, providerShareGuestAccess,
  providerShareGuestDenial, providerShareMemberMatcher, getProviderShareHostCompleteSnapshot, getProviderShareHostLoadedSnapshot, applyLocalMemberChange, verifyProviderShareMemberGeneration } from '../providerShareHost.js';
const UNIT_CARD_SIGNATURE = 'unit-limited-identity-card';
function unitIdentityCard() {
  const iat = Math.floor(Date.now() / 1000), exp = iat + 300;
  return { card: ['e30', Buffer.from(JSON.stringify({ iat, exp })).toString('base64url'), UNIT_CARD_SIGNATURE].join('.'),
    expiresAt: new Date(exp * 1000).toISOString() };
}
import { sharingVaultFiles } from '../agentNetSharingVaultCore.js';
import { agentNetMediaFailureReason } from '../agentNetMediaFailure.js';
beforeEach(() => {
  vi.spyOn(sharingVaultFiles, 'read').mockImplementation((_root, file) => state.files.get(file) ?? null);
  vi.spyOn(sharingVaultFiles, 'publish').mockImplementation((_root, file, cipher, check) => {
    check();
    state.files.set(file, cipher);
    state.writes.push(file);
  });
  state.generation++;
  state.projection = 0;
  state.relayBase = null;
  state.journal = [];
  state.key = 'owner-a'; state.pending = false; state.files.clear(); state.writes = [];
  state.relay = null; state.config = null; state.agentNetEnabled = true; state.onlyEncrypted = false; state.allowLegacy = false;
  state.relayConnected = true;
  state.privateSharing = false;
  state.selection = 'selected-private'; state.listEndpoint = 'https://auth.example.test'; state.officialBase = ''; state.agentNetActive = true;
  vi.mocked(dialog.showSaveDialog).mockReset().mockResolvedValue({ canceled: true, filePath: '' });
  state.http.mockReset(); state.card.mockReset();
  state.scopedTarget.mockReset();
  state.diagnostic.mockClear(); vi.mocked(openScopedAgentNetAppSocket).mockReset();
  const identity = generateIdentity('self-device'), { bootstrap } = createPrivateNetwork('Unit fixture', identity);
  state.api = new AgentNetClient('https://private.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  state.card.mockImplementation(async () => unitIdentityCard());
});
afterEach(() => { stopProviderShareHost(); stopAgentNetSharing(); vi.useRealTimers(); });

async function runningSharedTaskGuest(fail?: 'renew' | 'replace' | 'connect' | 'handshake' | Error, delay: { acquire?: number; connect?: number; replace?: number } = {}) {
  vi.useFakeTimers();
  const owner = generateIdentity('remote-host'), { bootstrap } = createPrivateNetwork('Remote test network', owner);
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'renewing-task', invitation: 'Q'.repeat(43),
    networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: owner.deviceId, region: 'global' as const };
  let requests = 0;
  const grants: Delegation[] = [];
  let relayClosed: Parameters<typeof openScopedAgentNetAppSocket>[2];
  const wait = async (ms = 0) => { if (ms) await new Promise(resolve => setTimeout(resolve, ms)); };
  state.http.mockImplementation(async (url: string, options: RequestInit) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'member', status: 'joined', created: true });
    if (!url.endsWith('/sharing/transport')) throw new Error('Unexpected test request');
    requests++;
    await wait(delay.acquire);
    if (requests === 2 && fail === 'renew') return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 });
    const body = JSON.parse(String(options.body));
    const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof owner;
    const delegation = createDelegation(owner, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: receipt.resourceId,
      id: grants[0]?.id, guest, scope: { memberId: 'member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 } });
    grants.push(delegation);
    return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
      certificate: bootstrap.ownerCertificate, delegation });
  });
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
    relayConnected: () => socket.readyState === 1,
    replaceClient: vi.fn(async (_next?: AgentNetClient) => { await wait(delay.replace); }),
    send(raw: string) {
      const frame = JSON.parse(raw);
      if (frame.kind === 'hello') queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'hello-ack',
        payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['shared-task-v1'] } })));
      if (frame.kind === 'ping') queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
    },
    close() { socket.readyState = 3; socket.emit('close', 1000); },
    terminate() { socket.close(); },
  });
  if (fail === 'replace') socket.replaceClient.mockImplementationOnce(async () => { await wait(delay.replace); throw new Error('AGENT_NET_RENEW_TIMEOUT'); });
  vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async (_api, _guard, onRelayClosed) => {
    relayClosed = onRelayClosed;
    await wait(delay.connect);
    if (fail instanceof Error) throw fail;
    if (fail === 'connect') { onRelayClosed?.(4410, 'access unavailable', undefined, _api.delegation); throw new Error('AGENT_NET_CLOSED_4410'); }
    if (fail === 'handshake') throw new Error('AGENT_NET_HANDSHAKE_TIMEOUT');
    setTimeout(() => socket.emit('open'), 0);
    return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
  });
  await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
  const options = { getWsUrl: () => 'wss://unused.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options), stop = bindAgentNetSharing(primary, options);
  const connection = primary.connectionFor(sharedTaskHostPeer(receipt.resourceId, owner.deviceId));
  connection.start();
  await vi.advanceTimersByTimeAsync((delay.acquire || delay.connect) ? (delay.acquire ?? 0) + (delay.connect ?? 0) + 1 : 0);
  expect(connection.getStatus()).toBe(fail === 'connect' || fail === 'handshake' || fail instanceof Error ? 'connecting' : 'online');
  return { socket, connection, stop, grants, relayClosed: (code: number, reason: string, grant = grants[0]) => relayClosed?.(code, reason, undefined, grant), requests: () => requests };
}

const mediaRefusal = (peer: string) => {
  try { agentNetSharingMediaTarget(peer); } catch (error) {
    return { message: (error as Error).message, reason: agentNetMediaFailureReason(error as Error) };
  }
  return null;
};
const mediaRefused = (reason: string) => ({ message: 'AGENT_NET_MEDIA_PEER_UNAVAILABLE', reason });

it('refuses shared-task media when the connected socket has no grant for the peer', async () => {
  const h = await runningSharedTaskGuest();
  const [grant] = h.grants, peer = sharedTaskHostPeer(grant.resourceId, grant.hostDeviceId);
  let delegation: Delegation | null = grant;
  Object.assign(h.socket, { scopedPeerTarget: () => delegation
    && { delegation, relayId: grant.hostDeviceId, transportKey: grant.issuerCertificate.transportKey } });
  try {
    expect(agentNetSharingMediaTarget(peer)).toMatchObject({ recipient: grant.hostDeviceId, grantId: grant.id });
    delegation = null;
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_TARGET_MISSING'));
  } finally { h.connection.stop(); h.stop(); }
});

it.each(['closed', 'closing'] as const)('reports a %s sharing connection as missing while its grant is still valid', async phase => {
  const h = await runningSharedTaskGuest();
  const [grant] = h.grants, peer = sharedTaskHostPeer(grant.resourceId, grant.hostDeviceId);
  let closing = false;
  Object.assign(h.socket, { closing: () => closing, scopedPeerTarget: () => closing || h.socket.readyState !== 1 ? null
    : { delegation: grant, relayId: grant.hostDeviceId, transportKey: grant.issuerCertificate.transportKey } });
  try {
    expect(agentNetSharingMediaTarget(peer)).toMatchObject({ grantId: grant.id });
    if (phase === 'closed') h.socket.close();
    else closing = true;
    expect(h.socket.relayConnected()).toBe(phase === 'closing');
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_SOCKET_MISSING'));
  } finally { h.connection.stop(); h.stop(); }
});

it('keeps the final check for shared-task targets that the socket would normally filter first', async () => {
  const h = await runningSharedTaskGuest();
  const [grant] = h.grants, peer = sharedTaskHostPeer(grant.resourceId, grant.hostDeviceId);
  let delegation: Delegation = { ...grant, resourceId: 'another-task' };
  Object.assign(h.socket, { scopedPeerTarget: () =>
    ({ delegation, relayId: grant.hostDeviceId, transportKey: grant.issuerCertificate.transportKey }) });
  try {
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_TARGET_MISMATCH'));
    delegation = { ...grant, guestDeviceId: 'another-device' };
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_GRANT_INVALID'));
  } finally { h.connection.stop(); h.stop(); }
});

it('reports an expired sharing grant even though the socket already hides expired targets', async () => {
  const h = await runningSharedTaskGuest();
  const [grant] = h.grants, peer = sharedTaskHostPeer(grant.resourceId, grant.hostDeviceId);
  const root = agentNetSharingRoute('shared-task', grant.resourceId)!.rootPublicKey;
  const scopedPeerTarget = vi.fn(() => verifyDelegation(root, grant)
    ? { delegation: grant, relayId: grant.hostDeviceId, transportKey: grant.issuerCertificate.transportKey } : null);
  Object.assign(h.socket, { scopedPeerTarget });
  state.http.mockImplementation(async () => Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 }));
  try {
    expect(agentNetSharingMediaTarget(peer)).toMatchObject({ grantId: grant.id });
    await vi.advanceTimersByTimeAsync(grant.expiresAt - Date.now() + 1);
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_GRANT_EXPIRED'));
    expect(scopedPeerTarget).toHaveLastReturnedWith(null);
  } finally { h.connection.stop(); h.stop(); }
});

it('separates a missing guest grant from a missing connection when a host sends over the primary connection', () => {
  rememberAgentNetSharingHost('shared-task', 'hosted-task', selectedAgentNetSharingRoute('shared-task')!);
  const options = { getWsUrl: () => 'wss://unused.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const stop = bindAgentNetSharing(new RoutedDeviceLinkClient(options), options);
  const peer = sharedTaskGuestPeer('hosted-task', 'member', 'guest-device');
  state.scopedTarget.mockReturnValue(null);
  try {
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_TARGET_MISSING'));
    state.relayConnected = false;
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_SOCKET_MISSING'));
    state.agentNetActive = false;
    expect(mediaRefusal(peer)).toEqual(mediaRefused('SHARE_CLIENT_MISSING'));
  } finally { stop(); }
});

const sharingDiagnostics = () => state.diagnostic.mock.calls.map(([message]) => JSON.parse(String(message).slice('agent-net sharing diagnostic '.length)));

it.each([
  ['hello timeout', new Error('AGENT_NET_HANDSHAKE_TIMEOUT'), 'AGENT_NET_HANDSHAKE_TIMEOUT', undefined],
  ['upgrade refusal', new Error('AGENT_NET_UPGRADE_401'), 'AGENT_NET_UPGRADE_401', 401],
  ['nested upgrade failure', Object.assign(new Error('PRIVATE_TEXT', { cause: new Error('AGENT_NET_UPGRADE_503') }), { status: 401 }), 'AGENT_NET_UPGRADE_503', 503],
  ['status below range', new Error('AGENT_NET_UPGRADE_099'), 'OTHER', undefined],
  ['status above range', new Error('AGENT_NET_UPGRADE_600'), 'OTHER', undefined],
  ['private suffix', new Error('AGENT_NET_UPGRADE_401_PRIVATE_TOKEN'), 'OTHER', undefined],
  ['trailing newline', new Error('AGENT_NET_UPGRADE_401\n'), 'OTHER', undefined],
] as const)('preserves only safe worker connection failure categories (%s)', async (_label, error, code, status) => {
  const h = await runningSharedTaskGuest(error);
  try {
    const rows = sharingDiagnostics(), acquired = rows.find(row => row.stage === 'acquire' && row.outcome === 'ok');
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'connect', outcome: 'failed',
      code, resource: acquired.resource, grant: acquired.grant }));
    expect(rows.find(row => row.stage === 'connect' && row.outcome === 'failed')?.status).toBe(status);
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    expect(rows.some(row => row.stage === 'relay-close')).toBe(false);
  } finally { h.connection.stop(); h.stop(); }
});

it('records the candidate connection credential when renewal is refused before commit', async () => {
  const h = await runningSharedTaskGuest();
  h.socket.replaceClient.mockImplementationOnce(async next => {
    h.relayClosed(4410, 'access unavailable', next!.delegation);
    throw new Error('AGENT_NET_CLOSED_4410');
  });
  try {
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'relay-close', closeCode: 4410, remainingMs: 30 * 60_000 }));
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'replace', outcome: 'failed',
      remainingMs: 30 * 60_000, activeRemainingMs: 60_000 }));
  } finally { h.connection.stop(); h.stop(); }
});

it('leaves the relay credential unknown when an older worker omits its snapshot', async () => {
  const h = await runningSharedTaskGuest();
  try {
    vi.mocked(openScopedAgentNetAppSocket).mock.calls[0][2]!(4410, 'access unavailable');
    expect(sharingDiagnostics().at(-1)).toMatchObject({ stage: 'relay-close', closeCode: 4410 });
    expect(sharingDiagnostics().at(-1)).not.toHaveProperty('grant');
  } finally { h.connection.stop(); h.stop(); }
});

it('records an initial relay rejection with its resource and grant before open resolves', async () => {
  const h = await runningSharedTaskGuest('connect');
  try {
    const rows = sharingDiagnostics(), acquired = rows.find(row => row.stage === 'acquire' && row.outcome === 'ok');
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'relay-close', closeCode: 4410, serverReason: 'access unavailable',
      resource: acquired.resource, grant: acquired.grant }));
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'connect', outcome: 'failed', code: 'AGENT_NET_CLOSED_4410' }));
  } finally { h.connection.stop(); h.stop(); }
});

it.each([undefined, 'replace'] as const)('times each sharing phase independently (failure=%s)', async failure => {
  const h = await runningSharedTaskGuest(failure, { acquire: 250, connect: 20, replace: 30 });
  try {
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'acquire', outcome: 'ok', elapsedMs: 250 }));
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'connect', outcome: 'ok', elapsedMs: 20 }));
    await vi.advanceTimersByTimeAsync(h.grants[0].expiresAt - Date.now() - 60_000 + 280);
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'renew', outcome: 'ok', elapsedMs: 250 }));
    expect(sharingDiagnostics()).toContainEqual(expect.objectContaining({ stage: 'replace', outcome: failure ? 'failed' : 'ok', elapsedMs: 30 }));
  } finally { h.connection.stop(); h.stop(); }
});

it('renews an Agent-Net shared task twice without closing its running socket', async () => {
  const h = await runningSharedTaskGuest();
  try {
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(2);
    expect(h.requests()).toBe(3);
    expect(h.connection.getStatus()).toBe('online');
    expect(h.connection.getConnectionIssue()).toBeNull();
  } finally { h.connection.stop(); h.stop(); }
});

it.each(['renew', 'replace'] as const)('records a %s failure and keeps the five-second shared-task retry', async stage => {
  const h = await runningSharedTaskGuest(stage);
  try {
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    const records = state.diagnostic.mock.calls.map(([message]) => String(message));
    expect(records.some(line => line.includes(`"stage":"${stage}"`) && line.includes('"outcome":"failed"') && line.includes('"retryMs":5000'))).toBe(true);
    if (stage === 'renew') expect(records.some(line => line.includes('"status":503'))).toBe(true);
    else {
      expect(records.some(line => line.includes('"code":"AGENT_NET_RENEW_TIMEOUT"'))).toBe(true);
      const rows = sharingDiagnostics(), acquired = rows.find(row => row.stage === 'acquire' && row.outcome === 'ok');
      const renewed = rows.find(row => row.stage === 'renew' && row.outcome === 'ok');
      expect(renewed.grant).toBe(acquired.grant);
      expect(rows).toContainEqual(expect.objectContaining({ stage: 'replace', outcome: 'failed', grant: renewed.grant,
        remainingMs: 30 * 60_000, activeGrant: acquired.grant, activeRemainingMs: 60_000 }));
      h.relayClosed(4410, 'access unavailable');
      expect(sharingDiagnostics().at(-1)).toMatchObject({ stage: 'relay-close', grant: acquired.grant });
    }
    const before = h.socket.replaceClient.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4999);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(before + 1);
    expect(h.connection.getStatus()).toBe('online');
    const text = JSON.stringify(state.diagnostic.mock.calls);
    expect(text).not.toMatch(/renewing-task|friend\.example|unit-limited-identity-card/);
  } finally { h.connection.stop(); h.stop(); }
});


async function authorityHostFixture(options: {
  prepareSnapshot?(shares: readonly ProviderShareOwned[]): Promise<void>;
  revoked?: Parameters<typeof startProviderShareHost>[0]['revoked'];
} = {}) {
  state.allowLegacy = true;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  const member = { memberId: 'member-a', displayName: 'Fixture', avatarUrl: null, region: 'global',
    status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' };
  const share = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: member.joinedAt, members: [member], requests: [] };
  const second = { ...share, shareId: 'second-share', members: [{ ...member, memberId: 'member-b' }] };
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [share, second] } : unitIdentityCard());
  const events = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
  startProviderShareHost({ ...events, ...options });
  await refreshProviderShareHost('loaded');
  return { share, second, events, peer: providerShareGuestPeer(share.shareId, member.memberId, 'guest-device') };
}

it.each([false, true])('fences pre-commit member lists across a local resume (source already completed: %s)', async completed => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { share, second, peer, events } = await authorityHostFixture();
  const paused = { ...share, members: [{ ...share.members[0], status: 'paused' }] };
  state.card.mockImplementation(async path => path.endsWith('/provider-shares') ? { shares: [paused, second] } : unitIdentityCard());
  await refreshProviderShareHost('paused');
  events.revoked.mockClear();
  const started = Promise.withResolvers<void>(), observed = Promise.withResolvers<void>();
  const legacy = Promise.withResolvers<{ shares: typeof paused[] }>();
  const native = Promise.withResolvers<void>();
  let committed = false, receipt: (() => boolean) | undefined;
  const stop = onProviderShareAuthorityObservation(event => {
    if (event.owned?.shares.some(row => row.shareId === share.shareId)) {
      receipt = event.isCurrent;
      observed.resolve();
    }
  });
  state.http.mockImplementation(async (url: string) => {
    if (!String(url).endsWith('/sharing-origins') && completed) await native.promise;
    return Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] });
  });
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/resume')) { committed = true; return { memberId: 'member-a', status: 'active' }; }
    if (!path.endsWith('/provider-shares')) return unitIdentityCard();
    if (committed) throw { code: 'NETWORK_ERROR', status: 0 };
    started.resolve();
    return completed ? { shares: [paused, second] } : legacy.promise;
  });
  const listing = providerShareApi.listOwned();
  try {
    await (completed ? observed.promise : started.promise);
    vi.setSystemTime(Date.now() + 45_000);
    const result = await providerShareApi.setMember('member-a', 'resume');
    applyLocalMemberChange('member-a', result.status, result.authorityCommit);
    if (completed) expect(receipt?.()).toBe(false);
    legacy.resolve({ shares: [paused, second] }); native.resolve();
    const old = await listing;
    expect(old.find(row => row.shareId === share.shareId)?.members[0].status).toBe(completed ? 'active' : 'paused');
    expect(old.authorityIncomplete).toBe(true);
    await refreshProviderShareHost('post-resume-transient');
    expect(providerShareGuestAccess(peer) !== null).toBe(completed);
    expect(providerShareGuestAccess(providerShareGuestPeer(second.shareId, 'member-b', 'guest-device'))).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    const retained = await providerShareApi.listOwned();
    expect(retained.shareBudgets?.find(row => row.shareId === share.shareId)?.remainingMs)
      .toBeLessThanOrEqual(PROVIDER_SHARE_AUTHORITY_GRACE_MS - 45_000);
    state.card.mockResolvedValue({ shares: [share, second] });
    await refreshProviderShareHost('fresh-post-commit-confirmation');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { status: 403 };
      return unitIdentityCard();
    });
    await refreshProviderShareHost('fresh-auth-refusal');
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledTimes(2);
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
    expect(events.revoked).toHaveBeenCalledWith({ shareId: second.shareId, memberId: 'member-b' }, false);
  } finally {
    stop(); legacy.resolve({ shares: [paused, second] }); native.resolve(); await listing;
    vi.useRealTimers();
  }
});

it.each([false, true].flatMap(native => (['pause', 'remove'] as const).flatMap(action =>
  (native ? [false, true] : [false]).map(colliding => ({ native, action, colliding })))))(
  'keeps committed $action isolated to its source cache (native: $native, same opaque member ID: $colliding)', async ({ native, action, colliding }) => {
    const { share, second, peer } = await authorityHostFixture();
    const nativeShare = { ...share, shareId: 'native-share', members: [{ ...share.members[0], memberId: colliding ? 'member-a' : 'native-member' }] };
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [nativeShare] }));
    await refreshProviderShareHost('both-sources-loaded');
    const target = native ? nativeShare : share, memberId = target.members[0].memberId;
    const status = action === 'pause' ? 'paused' : 'removed';
    state.http.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/' + action)) return Response.json({ memberId, status });
      if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
      throw new TypeError('network unavailable');
    });
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/' + action)) return { memberId, status };
      if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
      return unitIdentityCard();
    });
    const committed = await providerShareApi.setMember(memberId, action);
    applyLocalMemberChange(memberId, committed.status, committed.authorityCommit);
    const retained = await providerShareApi.listOwned();
    expect(retained.find(row => row.shareId === target.shareId)?.members.find(row => row.memberId === memberId)?.status)
      .toBe(action === 'pause' ? 'paused' : undefined);
    expect(retained.find(row => row.shareId === second.shareId)?.members[0].status).toBe('active');
    await refreshProviderShareHost('retain-committed-member');
    expect(providerShareGuestAccess(providerShareGuestPeer(target.shareId, memberId, 'guest-device'))).toBeNull();
    const unaffected = native ? peer : providerShareGuestPeer(nativeShare.shareId, 'native-member', 'guest-device');
    expect(providerShareGuestAccess(unaffected)).not.toBeNull();
  },
);

it.each([401, 403, 'paused', 'removed'] as const)('keeps authority evidence during an overlapping resume (%s)', async verdict => {
  const { share, second, events } = await authorityHostFixture();
  const post = Promise.withResolvers<void>(), postStarted = Promise.withResolvers<void>();
  const get = Promise.withResolvers<void>(), getStarted = Promise.withResolvers<void>();
  state.card.mockImplementation(async path => {
    if (path.endsWith('/resume')) { postStarted.resolve(); await post.promise; return { memberId: 'member-a', status: 'active' }; }
    if (!path.endsWith('/provider-shares')) return unitIdentityCard();
    getStarted.resolve(); await get.promise;
    if (typeof verdict === 'number') throw { status: verdict };
    return { shares: [share, { ...second, members: verdict === 'removed' ? [] : [{ ...second.members[0], status: verdict }] }] };
  });
  const mutation = providerShareApi.setMember('member-a', 'resume');
  await postStarted.promise;
  const listing = providerShareApi.listOwned();
  await getStarted.promise;
  post.resolve();
  const result = await mutation;
  applyLocalMemberChange('member-a', result.status, result.authorityCommit);
  get.resolve(); await listing;
  expect(providerShareGuestAccess(providerShareGuestPeer(second.shareId, 'member-b', 'guest-device'))).toBeNull();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: second.shareId, memberId: 'member-b' }, false);
});

it.each(['active', 'paused'] as const)('does not revive an earlier incarnation from a late resume response (replacement: %s)', async status => {
  const prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>().mockResolvedValue(undefined);
  const { share, second, peer } = await authorityHostFixture({ prepareSnapshot });
  const paused = { ...share, members: [{ ...share.members[0], status: 'paused' }] };
  state.card.mockResolvedValue({ shares: [paused, second] });
  await refreshProviderShareHost('paused');
  const post = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const replacement = { ...paused, members: [{ ...paused.members[0], status, joinedAt: '2026-12-02T00:00:00.000Z' }] };
  state.card.mockImplementation(async path => {
    if (path.endsWith('/resume')) { started.resolve(); await post.promise; return { memberId: 'member-a', status: 'active' }; }
    return { shares: [replacement, second] };
  });
  const mutation = providerShareApi.setMember('member-a', 'resume');
  await started.promise;
  await providerShareApi.listOwned();
  post.resolve();
  const result = await mutation;
  applyLocalMemberChange('member-a', result.status, result.authorityCommit);
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(prepareSnapshot).toHaveBeenCalledTimes(2);
  state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
  const latest = await providerShareApi.listOwned();
  expect(latest.find(row => row.shareId === share.shareId)?.members[0]).toMatchObject({ status, joinedAt: replacement.members[0].joinedAt });
  await refreshProviderShareHost('old-incarnation-retained');
  expect(providerShareGuestAccess(peer)).toBeNull();
  state.card.mockResolvedValue({ shares: [replacement, second] });
  await refreshProviderShareHost('prepare-new-incarnation');
  expect(prepareSnapshot).toHaveBeenLastCalledWith([replacement, second]);
  expect(getProviderShareHostLoadedSnapshot()?.find(row => row.shareId === share.shareId)?.members[0].joinedAt).toBe(replacement.members[0].joinedAt);
  expect(providerShareGuestAccess(peer) !== null).toBe(status === 'active');
});

it.each(['pause', 'remove'] as const)('preserves a local %s and another member removal across an older list', async action => {
  const { share, second, peer, events } = await authorityHostFixture();
  const post = Promise.withResolvers<void>(), postStarted = Promise.withResolvers<void>();
  const get = Promise.withResolvers<void>(), getStarted = Promise.withResolvers<void>();
  const status = action === 'pause' ? 'paused' : 'removed';
  state.card.mockImplementation(async path => {
    if (path.endsWith('/' + action)) { postStarted.resolve(); await post.promise; return { memberId: 'member-a', status }; }
    getStarted.resolve(); await get.promise;
    return { shares: [share, { ...second, members: [] }] };
  });
  const mutation = providerShareApi.setMember('member-a', action);
  await postStarted.promise;
  const listing = providerShareApi.listOwned(); await getStarted.promise;
  post.resolve(); const result = await mutation;
  applyLocalMemberChange('member-a', result.status, result.authorityCommit);
  get.resolve(); await listing;
  expect(events.revoked).toHaveBeenCalledWith({ shareId: second.shareId, memberId: 'member-b' }, false);
  state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
  const cached = await providerShareApi.listOwned();
  expect(cached.find(row => row.shareId === share.shareId)?.members[0]?.status).toBe(action === 'pause' ? 'paused' : undefined);
  await refreshProviderShareHost('retain-local-denial');
  expect(providerShareGuestAccess(peer)).toBeNull();
});

it.each([false, true])('cleans a committed removal observed before its reply without deleting a replacement (J2: %s)', async replacement => {
  const { share, second, peer, events } = await authorityHostFixture();
  const post = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const after = { ...share, members: replacement ? [{ ...share.members[0], joinedAt: '2026-12-02T00:00:00.000Z' }] : [] };
  state.card.mockImplementation(async path => {
    if (path.endsWith('/remove')) { started.resolve(); await post.promise; return { memberId: 'member-a', status: 'removed' }; }
    return { shares: [after, second] };
  });
  const mutation = providerShareApi.setMember('member-a', 'remove');
  await started.promise;
  await providerShareApi.listOwned();
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
  post.resolve(); const result = await mutation;
  applyLocalMemberChange('member-a', result.status, result.authorityCommit);
  const purge = events.revoked.mock.calls.some(([member, purged]) => member.shareId === share.shareId && purged);
  expect(purge).toBe(!replacement);
  const local = () => getProviderShareHostLoadedSnapshot()?.find(row => row.shareId === share.shareId)?.members;
  expect(local()?.length).toBe(replacement ? 1 : 0);
  state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
  await refreshProviderShareHost('removed-response-then-transient');
  expect(local()?.length).toBe(replacement ? 1 : 0);
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(providerShareGuestAccess(providerShareGuestPeer(second.shareId, 'member-b', 'guest-device'))).not.toBeNull();
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  const cache = await providerShareApi.listOwned();
  expect(cache.find(row => row.shareId === share.shareId)?.members).toEqual(after.members);
});

function authorityDispatch() {
  const tap = createBroadcastTap({ activeOwnerScopeKey: () => state.key + ':' + state.generation + ':' + state.projection,
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.key, ownerGeneration: 1 }),
    isAppSessionBoundaryPending: () => state.pending });
  const unsupported = (): never => { throw new Error('Unexpected platform operation'); };
  return createInboundDispatch({
    app: { getVersion: () => 'unit' },
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: false, keepAwake: false,
      revokedControllers: [], disabledControlDeviceIds: [], lastKnownDeviceNames: {} }),
    noteControllerAccessAllowed() {}, noteControllerAccessDenied() {}, syncRemoteControlAccessGeneration: () => 0,
    dispatchLocalInvoke: unsupported, assertRemoteBotInvocationAllowed: unsupported,
    projectRemoteSessionResult: unsupported, projectRemoteBotPush: unsupported,
    hasRemoteBotSessionLookup: () => false, setRemoteBotSessionLookup() {},
    captureSharedTaskPeer: () => null, captureSharedTaskPush: () => null, assertSharedTaskInvoke: unsupported,
    sharedTaskMetadataTopic: () => null, sharedTaskAccessFailure: unsupported, MAX_SHARED_TASK_TOPICS,
    refreshSharedTaskPeer: unsupported, releaseSharedTaskWatchesOnWorkdirChange() {}, admitSharedTaskFsWatchTopics: unsupported,
    setBroadcastTapListener: tap.setBroadcastTapListener, broadcastTap: { ...broadcastTap, ...tap },
    RECOVERY_CHECKPOINT_MARKER, sanitizeBotAuthorizationMetaForRemote: unsupported,
    projectInteractionDismissedForRemote: unsupported, projectInteractionRequestForRemote: unsupported,
    remoteWorkingDirRejectionToIpcError: unsupported, executeTaskTags: unsupported, TASK_TAG_CHANNEL,
  });
}

it('keeps a host snapshot through same-owner projection repair without renewing a failed source', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { peer, events } = await authorityHostFixture();
    const before = Date.now();
    state.pending = true;
    expect(providerShareGuestAccess(peer)).toBeNull();
    state.projection++;
    state.pending = false;
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
      return unitIdentityCard();
    });
    await refreshProviderShareHost('same-owner-projection-repair');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    vi.setSystemTime(before + 120_001);
    await refreshProviderShareHost('original-lease-expired');
    expect(providerShareGuestAccess(peer)).toBeNull();
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it.each([false, true])('renews a completed source and expires only its slow peer (old timer delayed: %s)', async delayed => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const pending = Promise.withResolvers<Response>(), confirmed = Promise.withResolvers<void>();
  let stop = () => {};
  let refreshing: Promise<void> | undefined;
  try {
    const { share, second, peer, events } = await authorityHostFixture();
    const native = { ...share, shareId: 'native-share', members: [{ ...share.members[0], memberId: 'native-member' }] };
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [native] }));
    await refreshProviderShareHost('both-origins-loaded');
    vi.setSystemTime(Date.now() + 115_000);
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
      return unitIdentityCard();
    });
    state.http.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
      throw new TypeError('offline');
    });
    await refreshProviderShareHost('near-original-expiry');
    events.revoked.mockClear();
    if (delayed) vi.setSystemTime(Date.now() + 5_001);
    state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [share, second] } : unitIdentityCard());
    state.http.mockImplementation((url: string) => String(url).endsWith('/sharing-origins') ? Promise.resolve(Response.json({ origins: [] })) : pending.promise);
    stop = onProviderShareAuthorityObservation(event => {
      if (event.owned?.shares.some(row => row.shareId === share.shareId)) confirmed.resolve();
    });
    refreshing = refreshProviderShareHost('one-source-recovered');
    await confirmed.promise;
    if (!delayed) await vi.advanceTimersByTimeAsync(5_001);
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, expect.anything());
    expect(providerShareGuestDenial(providerShareGuestPeer(native.shareId, 'native-member', 'native-guest'))).toBe('snapshot-not-loaded');
    expect(events.revoked).toHaveBeenCalledWith({ shareId: native.shareId, memberId: 'native-member' }, false);
    expect(events.revoked).toHaveBeenCalledTimes(1);
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  } finally {
    pending.reject(new TypeError('offline'));
    await refreshing;
    stop(); stopProviderShareHost(); vi.useRealTimers();
  }
});

it.each(['denied', 'expired'] as const)('recovers a withdrawn %s source before aggregation without reviving a paused member', async mode => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const pending = Promise.withResolvers<Response>(), observed = Promise.withResolvers<void>();
  let stop = () => {}, verifying: Promise<void> | undefined;
  try {
    const { share, second, peer } = await authorityHostFixture();
    if (mode === 'expired') vi.setSystemTime(Date.now() + 120_001);
    state.card.mockRejectedValue(mode === 'denied' ? { status: 403 } : new TypeError('offline'));
    await refreshProviderShareHost('withdrawn');
    expect(providerShareGuestAccess(peer)).toBeNull();
    const paused = { ...second, members: [{ ...second.members[0], status: 'paused' }] };
    state.card.mockImplementation(async path => path.endsWith('/provider-shares') ? { shares: [share, paused] } : unitIdentityCard());
    state.http.mockImplementation((url: string) => String(url).endsWith('/sharing-origins') ? Promise.resolve(Response.json({ origins: [] })) : pending.promise);
    stop = onProviderShareAuthorityObservation(event => { if (event.owned?.shares.some(row => row.shareId === share.shareId)) observed.resolve(); });
    verifying = verifyProviderShareMemberGeneration({ shareId: share.shareId, memberId: 'member-a', joinedAt: share.members[0].joinedAt });
    await observed.promise;
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(providerShareGuestAccess(providerShareGuestPeer(second.shareId, 'member-b', 'second-guest'))).toBeNull();
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  } finally {
    pending.reject(new TypeError('offline')); await verifying;
    stop(); stopProviderShareHost(); vi.useRealTimers();
  }
});

it.each(['wall', 'mono'] as const)('withdraws idle Host work after a %s clock jump', async clock => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let mono: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const { events } = await authorityHostFixture();
    events.revoked.mockClear();
    if (clock === 'wall') vi.setSystemTime(Date.now() + 120_001);
    else mono = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 120_001);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.revoked.mock.calls).toEqual([
      [{ shareId: 'legacy-share', memberId: 'member-a' }, false],
      [{ shareId: 'second-share', memberId: 'member-b' }, false],
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.revoked).toHaveBeenCalledTimes(2);
  } finally { mono?.mockRestore(); stopProviderShareHost(); vi.useRealTimers(); }
});

it.each(['401', '403', 'paused', 'removed', 'expired'] as const)(
  'keeps 93 admitted runs through transient list failure and fences owner recovery on %s', async verdict => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startup = Promise.withResolvers<string>();
    void startup.promise.catch(() => undefined);
    const finishes = vi.fn();
    const nativeStart = vi.fn<Parameters<typeof createRemoteAgentHost>[0]['startHosted']>();
    const remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true, startHosted: nativeStart,
      isControllerAuthorized: controller => providerShareGuestAccess(controller) !== null,
      controllerTrust: () => 'guest', captureOwner: () => state.generation,
      isOwnerCurrent: generation => generation === state.generation,
      readLimits: () => ({ perDevice: 100, total: 100, idleMinutes: 0 }),
      runsRoot: '/unit-only-vault/remote-runs',
      providerAccess: {
        resolve: async (_kind, _model, _provider, _controller, _session, options) => options?.groupRouting ? 'claude' : startup.promise,
        isAllowed: (_provider, controller) => providerShareGuestAccess(controller) !== null,
      },
      bindGuestProviderRoute: async () => { throw new Error('Native startup must remain pending'); },
      groupRelay: { plan: async () => ({ kind: 'local' }), connect: () => { throw new Error('Unexpected member connection'); },
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => undefined },
      log: { info: finishes, warn: vi.fn() },
    });
    const dispatch = authorityDispatch();
    const stops: Promise<void>[] = [];
    const remove = vi.spyOn(fsp, 'rm').mockResolvedValue(undefined);
    try {
      const { share, second, peer, events } = await authorityHostFixture({ revoked(member) {
        stops.push(remote.abortControllers(providerShareMemberMatcher(member)));
      } });
      const healthy = providerShareGuestPeer(second.shareId, 'member-b', 'healthy-device');
      dispatch.setProviderShareAccess({ guestAccess: providerShareGuestAccess, denial: providerShareGuestDenial,
        ensureKnown: async () => undefined, hasShares: () => true });
      dispatch.setRemoteAgentHandler(remote);
      const invoke = (controller: string, request: unknown) => dispatch.runInvoke(controller,
        { channel: 'maker:remote-agent:v1', args: [request] });
      const runIds: string[] = Array.from({ length: 93 }, () => randomUUID());
      for (const [index, runId] of [...runIds, randomUUID()].entries()) {
        const controller = index === runIds.length ? healthy : peer;
        expect(await invoke(controller, { op: 'open', runId, agentKind: 'claude-code', payload: { json: {
          sessionId: runId, virtualWorkspace: true, options: { model: 'claude-opus', providerId: 'claude' },
          workspace: { workingDir: '/guest/project', platform: 'linux', shell: 'bash' },
          projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
        } } })).toMatchObject({ ok: true });
      }
      expect(remote.runCount()).toBe(94);
      events.reconcile.mockClear();
      state.card.mockImplementation(async (path: string) => {
        if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
        return unitIdentityCard();
      });
      await refreshProviderShareHost('recurrence-network-error');
      await Promise.all(stops);
      expect(providerShareGuestDenial(peer)).toBeNull();
      expect(remote.runCount()).toBe(94);
      expect(finishes.mock.calls.filter(([message]) => message === 'remote agent run finished')).toEqual([]);
      expect(await invoke(peer, { op: 'caps' })).toMatchObject({ ok: true });
      expect(getProviderShareHostCompleteSnapshot()).toBeNull();
      expect(events.reconcile).not.toHaveBeenCalled();
      if (verdict === 'expired') {
        vi.setSystemTime(Date.now() + 120_001);
      } else {
        state.card.mockImplementation(async (path: string) => {
          if (!path.endsWith('/provider-shares')) return unitIdentityCard();
          if (verdict === '401' || verdict === '403') throw { status: Number(verdict) };
          return { shares: [{ ...share, members: verdict === 'removed' ? [] : [{ ...share.members[0], status: 'paused' }] }, second] };
        });
      }
      await refreshProviderShareHost('real-revocation-or-expiry');
      await Promise.all(stops);
      const closed = finishes.mock.calls.filter(([message]) => message === 'remote agent run finished')
        .map(([, details]) => details as { runId: string; reason: string });
      expect(closed.filter(row => runIds.includes(row.runId))).toHaveLength(93);
      expect(new Set(closed.filter(row => runIds.includes(row.runId)).map(row => row.runId)).size).toBe(93);
      expect(closed.every(row => row.reason === 'access-revoked')).toBe(true);
      const denied = await invoke(peer, { op: 'allocate', sessionId: randomUUID(), agentKind: 'claude-code', model: 'claude-opus' });
      if (verdict === 'expired' || verdict === '401' || verdict === '403') {
        expect(providerShareGuestDenial(peer)).toBe('snapshot-not-loaded');
        expect(denied).toMatchObject({ ok: false, error: { message: expect.stringContaining('[SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner]') } });
        if (!denied || denied.ok) throw new Error('Expected owner authorization failure');
        const error = remoteAgentLinkError(denied.error);
        expect(error.message).toContain('[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner]');
        expect(sharedTaskFailureReason(error)).toBe('authorization');
        expect(canRetrySharedTaskRecovery(error)).toBe(false);
      } else {
        expect(denied).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
      }
      if (verdict === 'paused' || verdict === 'removed') {
        expect(remote.activeControllers()).toEqual([healthy]);
        expect(await invoke(healthy, { op: 'caps' })).toMatchObject({ ok: true });
      } else expect(remote.runCount()).toBe(0);
      expect(nativeStart).not.toHaveBeenCalled();
    } finally {
      stopProviderShareHost();
      startup.reject(new Error('Fixture disposed'));
      await remote.dispose();
      dispatch.__testing.reset();
      remove.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])('withdraws host access when the roster export discovers a refusal (directory rebuilt: %s)', async rebuilt => {
  const { peer, share, events } = await authorityHostFixture();
  if (rebuilt) stopAgentNetSharing();
  state.card.mockRejectedValue({ status: 403 });
  await expect(exportProviderShareRoster({ sender: {} } as never, 'claude', {
    dataOwnerId: state.key, ownerGeneration: 1,
  })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
});

it.each([
  ['paused', false], ['removed', false], ['generation', false],
  ['paused', true], ['removed', true], ['generation', true], ['share-removed', true],
] as const)('withdraws only the affected member when export confirms %s (directory rebuilt: %s)', async (status, rebuilt) => {
  const { share, second, peer, events } = await authorityHostFixture();
  if (rebuilt) { state.pending = true; stopAgentNetSharing(); state.pending = false; }
  const changed = { ...share, members: status === 'removed' ? [] : [{ ...share.members[0],
    ...(status === 'paused' ? { status: 'paused' } : { joinedAt: '2026-12-02T00:00:00.000Z' }) }] };
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares')
    ? { shares: status === 'share-removed' ? [second] : [changed, second] } : unitIdentityCard());
  await exportProviderShareRoster({ sender: {} } as never, 'claude', { dataOwnerId: state.key, ownerGeneration: 1 });
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
  expect(providerShareGuestAccess(providerShareGuestPeer(second.shareId, 'member-b', 'guest-device'))).not.toBeNull();
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
});

it.each(['selection', 'endpoint', 'session'])('discards a retired source refusal after a %s boundary', async boundary => {
  const { share, peer } = await authorityHostFixture();
  const denied = Promise.withResolvers<unknown>(), started = Promise.withResolvers<void>();
  state.card.mockImplementationOnce(async () => { started.resolve(); return denied.promise; });
  const oldRead = providerShareApi.listOwned().catch(() => undefined);
  try {
    await started.promise;
    if (boundary === 'selection') state.selection = 'another-selection';
    if (boundary === 'endpoint') state.listEndpoint = 'https://another.example.test';
    stopAgentNetSharing();
    const events = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
    state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [share] } : unitIdentityCard());
    startProviderShareHost(events);
    await refreshProviderShareHost('new-scope');
    denied.reject({ status: 403 }); await oldRead;
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
  } finally { denied.resolve({ shares: [] }); await oldRead; }
});

it('reads once on its own first refusal and waits five seconds before retrying', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    await authorityHostFixture();
    const list = vi.spyOn(providerShareApi, 'listOwned');
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { status: 403 };
      return unitIdentityCard();
    });
    await refreshProviderShareHost('first-refusal');
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    list.mockRestore();
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it('backs off repeated source failures without delaying the original admission expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const { share, second, peer, events } = await authorityHostFixture();
    let offline = true, reads = 0;
    state.card.mockImplementation(async (path: string) => {
      if (!path.endsWith('/provider-shares')) return unitIdentityCard();
      reads++;
      if (offline) throw { code: 'NETWORK_ERROR', status: 0 };
      return { shares: [share, second] };
    });
    await refreshProviderShareHost('first-transient');
    expect(reads).toBe(1);
    for (const delay of [5_000, 10_000, 20_000, 40_000, 30_000, 5_000, 5_000]) {
      const before = reads;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(reads).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toBe(before + 1);
    }
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    const beforeExpiryRead = reads;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reads).toBe(beforeExpiryRead);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(beforeExpiryRead + 1);
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: share.members[0].memberId }, false);
    expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
    const postExpiryReads = reads;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reads).toBe(postExpiryReads);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(postExpiryReads + 1);
    state.http.mockImplementation(async (url: string) => String(url).endsWith('/sharing-origins')
      ? Response.json({ origins: [] }) : Response.json({}, { status: 503 }));
    await refreshProviderShareHost('second-origin-first-failure');
    const secondFailureReads = reads;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reads).toBe(secondFailureReads);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(secondFailureReads + 1);
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
    offline = false;
    await refreshProviderShareHost('recovered');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    offline = true;
    await refreshProviderShareHost('new-outage');
    const before = reads;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reads).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(before + 1);
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it('recovers a mid-grace Agent-Net retained outage before 120s authority expiry without revoking active guests', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const { share, second, peer, events } = await authorityHostFixture();
    let offline = false, reads = 0;
    state.card.mockImplementation(async (path: string) => {
      if (!path.endsWith('/provider-shares')) return unitIdentityCard();
      reads++;
      if (offline) throw { code: 'NETWORK_ERROR', status: 0 };
      return { shares: [share, second] };
    });
    events.revoked.mockClear();

    offline = true;
    await vi.advanceTimersByTimeAsync(96_000);
    expect(reads).toBe(4);
    expect(events.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(peer)).not.toBeNull();

    offline = false;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reads).toBe(5);
    expect(events.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(peer)).not.toBeNull();
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it('does not confirm the empty legacy list while the selected Agent-Net client is starting', async () => {
  state.allowLegacy = true;
  state.api = null;
  state.card.mockResolvedValue({ shares: [] });

  const received = await providerShareApi.listReceived();

  expect(received).toEqual([]);
  expect(received.authorityIncomplete).toBe(true);
});

it('uses the signed pool host only while the original host is offline and the route is current', async () => {
  const identity = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Pool', identity);
  const networkId = 'account:account-owner-a';
  const certificate = issueCertificate(root, { identity, networkId, subject: 'account-owner-a', role: 'owner' });
  state.api = new AgentNetClient('https://official.example.test', identity, certificate, bootstrap.rootPublicKey, undefined, { fetch: state.http });
  const host = generateIdentity('pool-owner');
  const issuer = issueCertificate(root, { identity: host, networkId, subject: 'account-owner-a', role: 'member' });
  const share = { shareId: 'downstream', memberId: 'member-c', providerId: 'group', providerLabel: 'Pool',
    hostDeviceId: host.deviceId, deviceName: 'Host', owner: { displayName: 'A', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: false, hostCapable: true };
  const source = { resourceId: 'pool-05d8fbf5-4026-48ce-b40f-9347304da50c', memberId: share.memberId,
    networkId: 'account:account-b', rootPublicKey: createPrivateNetwork('Source').bootstrap.rootPublicKey,
    hostDeviceId: 'source-host', providerId: 'actual-provider', hostDeviceOnline: true };
  const pin = { certificate: issuer, signature: signature(host.signingPrivateKey, JSON.stringify(['cindy-agent-net/pool-route/1',
    share.shareId, share.memberId, source.networkId, source.rootPublicKey, source.hostDeviceId, source.providerId])) };
  const candidate = { ...source, pin };
  state.http.mockImplementation(async (url: string) => String(url).endsWith('/sharing-origins')
    ? Response.json({ origins: [] }) : Response.json({ shares: [{ ...share, poolRoutes: [candidate] }] }));
  startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
  try {
    await refreshReceivedShares('pool-test');
    expect(findReceivedShareForExecution(share.shareId)).toMatchObject({ providerId: source.providerId, hostOnline: true });
    expect(resolveRemoteAgentTarget('share:downstream')).toBe(providerShareHostPeer(source.resourceId, source.hostDeviceId));
    candidate.hostDeviceId = 'unapproved';
    await refreshReceivedSharesAfterCurrent('pool-tampering');
    expect(resolveRemoteAgentTarget('share:downstream')).toBe(providerShareHostPeer(share.shareId, share.hostDeviceId));
    candidate.hostDeviceId = source.hostDeviceId;
    share.hostOnline = true;
    await refreshReceivedSharesAfterCurrent('host-return');
    expect(resolveRemoteAgentTarget('share:downstream')).toBe(providerShareHostPeer(share.shareId, share.hostDeviceId));
  } finally { stopProviderShareGuest(); }
});

it('keeps a verified pool route through directory refresh and transient failure', async () => {
  const identity = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Pool retain', identity);
  const networkId = 'account:account-owner-a';
  const certificate = issueCertificate(root, { identity, networkId, subject: 'account-owner-a', role: 'owner' });
  state.api = new AgentNetClient('https://official.example.test', identity, certificate, bootstrap.rootPublicKey, undefined, { fetch: state.http });
  const host = generateIdentity('pool-owner');
  const issuer = issueCertificate(root, { identity: host, networkId, subject: 'account-owner-a', role: 'member' });
  const share = { shareId: 'downstream', memberId: 'member-c', providerId: 'group', providerLabel: 'Pool',
    hostDeviceId: host.deviceId, deviceName: 'Host', owner: { displayName: 'A', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: false, hostCapable: true };
  const source = { resourceId: 'pool-05d8fbf5-4026-48ce-b40f-9347304da50c', memberId: share.memberId,
    networkId: 'account:account-b', rootPublicKey: createPrivateNetwork('Source').bootstrap.rootPublicKey,
    hostDeviceId: 'source-host', providerId: 'actual-provider', hostDeviceOnline: true };
  const pin = { certificate: issuer, signature: signature(host.signingPrivateKey, JSON.stringify(['cindy-agent-net/pool-route/1',
    share.shareId, share.memberId, source.networkId, source.rootPublicKey, source.hostDeviceId, source.providerId])) };
  const candidate = { ...source, pin };
  let fail = false;
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (fail) return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 });
    return Response.json({ shares: [{ ...share, poolRoutes: [candidate] }] });
  });
  startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
  try {
    await refreshReceivedShares('pool-first');
    expect(findReceivedShareForExecution(share.shareId)).toMatchObject({ hostDeviceId: source.hostDeviceId, providerId: source.providerId });
    await refreshReceivedSharesAfterCurrent('pool-refresh');
    expect(findReceivedShareForExecution(share.shareId)).toMatchObject({ hostDeviceId: source.hostDeviceId, providerId: source.providerId });
    expect(resolveRemoteAgentTarget('share:downstream')).toBe(providerShareHostPeer(source.resourceId, source.hostDeviceId));
    fail = true;
    await refreshReceivedSharesAfterCurrent('pool-transient');
    expect(findReceivedShareForExecution(share.shareId)).toMatchObject({ hostDeviceId: source.hostDeviceId, providerId: source.providerId });
    expect(resolveRemoteAgentTarget('share:downstream')).toBe(providerShareHostPeer(source.resourceId, source.hostDeviceId));
  } finally { stopProviderShareGuest(); }
});

it('resolves encrypted media for an ephemeral guest pool route', async () => {
  const identity = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Pool media', identity);
  const networkId = 'account:account-owner-a';
  const certificate = issueCertificate(root, { identity, networkId, subject: 'account-owner-a', role: 'owner' });
  state.api = new AgentNetClient('https://official.example.test', identity, certificate, bootstrap.rootPublicKey, undefined, { fetch: state.http });
  const host = generateIdentity('pool-owner');
  const issuer = issueCertificate(root, { identity: host, networkId, subject: 'account-owner-a', role: 'member' });
  const share = { shareId: 'downstream', memberId: 'member-c', providerId: 'group', providerLabel: 'Pool',
    hostDeviceId: host.deviceId, deviceName: 'Host', owner: { displayName: 'A', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: false, hostCapable: true };
  const sourceIdentity = generateIdentity('source-host');
  const sourceNet = createPrivateNetwork('Source', sourceIdentity);
  const sourceNetworkId = 'account:account-owner-b';
  const sourceCert = issueCertificate(sourceNet.root, { identity: sourceIdentity, networkId: sourceNetworkId, subject: 'account-owner-b', role: 'owner' });
  const resourceId = 'pool-05d8fbf5-4026-48ce-b40f-9347304da50c';
  const source = { resourceId, memberId: share.memberId, networkId: sourceNetworkId, rootPublicKey: sourceNet.bootstrap.rootPublicKey,
    hostDeviceId: sourceIdentity.deviceId, providerId: 'actual-provider', hostDeviceOnline: true };
  const pin = { certificate: issuer, signature: signature(host.signingPrivateKey, JSON.stringify(['cindy-agent-net/pool-route/1',
    share.shareId, share.memberId, source.networkId, source.rootPublicKey, source.hostDeviceId, source.providerId])) };
  const candidate = { ...source, pin };
  let delegation: Delegation | null = null;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (u.endsWith('/api/agent-net/sharing/transport')) {
      const body = JSON.parse(String(init?.body));
      delegation = createDelegation(sourceIdentity, sourceCert, { kind: 'provider-share', resourceId: body.resourceId,
        scope: { memberId: body.memberId, guestSubject: 'account-owner-a', memberVersion: 1 },
        guest: { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } });
      return Response.json({ id: delegation.id, status: 'ready', networkId: sourceNetworkId, rootPublicKey: source.rootPublicKey,
        certificate: sourceCert, delegation });
    }
    if (u.endsWith('/provider-shares/received')) return Response.json({ shares: [{ ...share, poolRoutes: [candidate] }] });
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });
  const peer = providerShareHostPeer(source.resourceId, source.hostDeviceId);
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
    relayConnected: () => true, closing: () => false, send() {},
    close() { socket.readyState = 3; socket.emit('close', 1000); }, terminate() { socket.close(); },
    replaceClient: vi.fn(async () => {}),
    scopedPeerTarget: (target: string) => delegation && target === peer
      ? { delegation, relayId: source.hostDeviceId, transportKey: sourceCert.transportKey } : null,
  });
  vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () =>
    socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>);
  const options = { getWsUrl: () => 'wss://unused.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options), stop = bindAgentNetSharing(primary, options);
  startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
  try {
    await refreshReceivedShares('pool-media');
    primary.connectionFor(peer).start();
    await vi.waitFor(() => expect(delegation).not.toBeNull());
    const media = agentNetSharingMediaTarget(peer);
    expect(media).toMatchObject({ recipient: source.hostDeviceId, grantId: delegation!.id });
    expect(agentNetSharingMediaClient(media!.slot, sourceNetworkId, peer)?.delegation?.id).toBe(delegation!.id);
    expect(agentNetSharingMediaClient(media!.slot, 'account:someone-else', peer)).toBeNull();
  } finally { stop(); stopProviderShareGuest(); }
});

it('resolves encrypted media for an ephemeral host pool route', () => {
  const identity = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Host pool media', identity);
  const networkId = 'account:account-owner-a';
  const certificate = issueCertificate(root, { identity, networkId, subject: 'account-owner-a', role: 'owner' });
  state.api = new AgentNetClient('https://official.example.test', identity, certificate, bootstrap.rootPublicKey, undefined, { fetch: state.http });
  rememberAgentNetSharingHost('provider-share', 'source-share', selectedAgentNetSharingRoute('provider-share')!);
  const options = { getWsUrl: () => 'wss://unused.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const stop = bindAgentNetSharing(new RoutedDeviceLinkClient(options), options);
  const resourceId = 'pool-00000000-0000-4000-8000-000000000009';
  const guestIdentity = generateIdentity('guest-device');
  const delegation = createDelegation(identity, certificate, { kind: 'provider-share', resourceId,
    scope: { memberId: 'member-c', guestSubject: 'account-owner-c', memberVersion: 1 },
    guest: { deviceId: guestIdentity.deviceId, signingKey: guestIdentity.signingKey, transportKey: guestIdentity.transportKey } });
  state.scopedTarget.mockReturnValue({ relayId: 'guest:grant', transportKey: guestIdentity.transportKey, delegation });
  try {
    registerAgentNetPoolHosts('source-share', [resourceId]);
    const peer = providerShareGuestPeer(resourceId, 'member-c', guestIdentity.deviceId);
    const media = agentNetSharingMediaTarget(peer);
    expect(media).toMatchObject({ recipient: 'guest:grant', grantId: delegation.id });
    expect(agentNetSharingMediaClient(media!.slot, networkId, peer)).toBe(state.api);
    expect(agentNetSharingMediaClient(media!.slot, 'account:someone-else', peer)).toBeNull();
  } finally { stop(); }
});

it.each([false, true])('refreshes after the startup read when Agent-Net becomes ready (runtime stopped: %s)', async stopped => {
  const identity = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Startup fixture', identity);
  const certificate = issueCertificate(root, { identity, networkId: 'account:account-owner-a', subject: 'account-owner-a', role: 'owner' });
  state.api = null;
  state.allowLegacy = true;
  const legacyResponse = Promise.withResolvers<{ shares: [] }>();
  const legacyStarted = Promise.withResolvers<void>();
  state.card.mockImplementation(async (requestPath: string) => requestPath.endsWith('/received') ? { shares: [] } : unitIdentityCard()).mockImplementationOnce(async () => {
    legacyStarted.resolve();
    return legacyResponse.promise;
  });
  const share = { shareId: 'startup-share', memberId: 'guest-member', providerId: 'openai', providerLabel: 'OpenAI',
    hostDeviceId: 'remote-host', deviceName: 'Host', owner: { displayName: 'Host', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.http.mockImplementation(async (url: string) => String(url).endsWith('/sharing-origins')
    ? Response.json({ origins: [] }) : Response.json({ shares: [share] }));

  startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
  const initial = refreshReceivedShares('test-startup');
  try {
    await legacyStarted.promise;
    state.api = new AgentNetClient('https://official.example.test', identity, certificate, bootstrap.rootPublicKey, undefined, { fetch: state.http });
    expect(takePendingAgentNetProviderShareDiscovery()).toBe(true);
    const refreshed = refreshReceivedSharesAfterCurrent('agent-net-ready');
    expect(takePendingAgentNetProviderShareDiscovery()).toBe(false);
    expect(state.http).not.toHaveBeenCalled();
    if (stopped) stopProviderShareGuest();
    legacyResponse.resolve({ shares: [] });
    await refreshed;
    const nativeReads = state.http.mock.calls.filter(([url]) => String(url).endsWith('/provider-shares/received'));
    const legacyReads = state.card.mock.calls.filter(([requestPath]) => String(requestPath).endsWith('/received'));
    expect(nativeReads).toHaveLength(stopped ? 0 : 1);
    expect(legacyReads).toHaveLength(stopped ? 1 : 2);
    expect(getReceivedShares().map(row => row.shareId)).toEqual(stopped ? [] : [share.shareId]);
  } finally {
    legacyResponse.resolve({ shares: [] });
    await initial;
    stopProviderShareGuest();
  }
});

it('backs off received-list failures and resets only after fresh confirmation', async () => {
  state.allowLegacy = true; state.api = null;
  state.agentNetEnabled = false;
  state.card.mockResolvedValue({ shares: [] });
  await providerShareApi.listReceived();
  state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
  for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
    const partial = await providerShareApi.listReceived();
    expect(partial.authorityIncomplete).toBe(true);
    expect(partial.retryAfterMs).toBe(delay);
  }
  state.card.mockResolvedValue({ shares: [] });
  expect((await providerShareApi.listReceived()).authorityIncomplete).toBeUndefined();
  state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
  expect((await providerShareApi.listReceived()).retryAfterMs).toBe(5_000);
});

function installShareTestSleep(platform: NodeJS.Platform) {
  const events = new EventEmitter();
  const subscribe: SleepAwareDeps['subscribe'] = (event, listener) => {
    events.on(event, listener);
    return () => { events.off(event, listener); };
  };
  const dispose = installSleepAware({
    platform, subscribe, now: Date.now, getSystemIdleTime: () => Infinity, log: vi.fn(),
    startSampling(sample, interval) {
      const timer = setInterval(sample, interval);
      return () => clearInterval(timer);
    },
  });
  return { events, dispose };
}

it.each(['none', 'short', 'long'])('routes a healthy share after %s sleep', async sleep => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const tracker = installShareTestSleep('darwin');
  const share = { shareId: 'wake-healthy', memberId: 'guest-member', providerId: 'openai', providerLabel: 'OpenAI',
    hostDeviceId: 'remote-host', deviceName: 'Host', owner: { displayName: 'Host', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  state.card.mockResolvedValue({ shares: [share] });
  try {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const reads = state.card.mock.calls.length;
    if (sleep !== 'none') {
      tracker.events.emit('suspend');
      if (sleep === 'long') {
        state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
      }
      await vi.advanceTimersByTimeAsync(sleep === 'short' ? 30_000 : 125_000);
      tracker.events.emit('resume');
    }
    if (sleep === 'long') {
      state.card.mockResolvedValue({ shares: [share] });
      expect(findReceivedShareForExecution(share.shareId)).toBeNull();
      await expect(resolveRemoteAgentTargetWhenReady('share:wake-healthy')).rejects.toThrow('shared provider service is unavailable');
      await expect(resolveRemoteAgentTargetWhenReady('share:wake-healthy', { retryDirectory: true }))
        .resolves.toBe(providerShareHostPeer(share.shareId, share.hostDeviceId));
    }
    expect(findReceivedShareForExecution(share.shareId)).toEqual(share);
    await expect(resolveRemoteAgentTargetWhenReady('share:wake-healthy'))
      .resolves.toBe(providerShareHostPeer(share.shareId, share.hostDeviceId));
    if (sleep !== 'long') expect(state.card).toHaveBeenCalledTimes(reads);
  } finally {
    tracker.dispose();
    stopProviderShareGuest();
    vi.unstubAllGlobals();
  }
});

it.each([
  { platform: 'darwin', error: { code: 'NETWORK_ERROR', status: 0 } },
  { platform: 'linux', error: { code: 'NETWORK_ERROR', status: 0 } },
  { platform: 'darwin', error: { status: 503 } },
  { platform: 'linux', error: { status: 503 } },
  { platform: 'darwin', error: { statusCode: 408 } },
  { platform: 'darwin', error: { httpStatus: 429 } },
  { platform: 'darwin', error: { status: 429 } },
  { platform: 'darwin', error: { code: 'RATE_LIMITED' } },
] as const)('keeps one received-list budget across suspend on $platform after $error', async ({ platform, error }) => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const share = { shareId: 'wake-share', memberId: 'guest-member', providerId: 'openai', providerLabel: 'OpenAI',
    hostDeviceId: 'remote-host', deviceName: 'Host', owner: { displayName: 'Host', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  state.card.mockResolvedValue({ shares: [share] });
  const tracker = installShareTestSleep(platform);
  try {
    const changed = vi.fn();
    startProviderShareGuest({ changed, settled: vi.fn() });
    await refreshReceivedShares('initial');
    expect(getReceivedShares()).toEqual([share]);
    await vi.advanceTimersByTimeAsync(15_000);
    tracker.events.emit('suspend');
    state.card.mockRejectedValue(error);
    await vi.advanceTimersByTimeAsync(180_000);
    tracker.events.emit('resume');
    const authority = await providerShareApi.listReceived();
    const expected = platform === 'darwin' ? 105_000 : 0;
    expect(authority.shareBudgets).toEqual([{ shareId: share.shareId, remainingMs: expected }]);
    expect(getReceivedShares()).toEqual(platform === 'darwin' ? [share] : []);
    expect(() => resolveRemoteAgentTarget('share:wake-share')).toThrow();
    if (expected) {
      vi.setSystemTime(Date.now() - 10_000);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(getReceivedShares()).toEqual([share]);
      await vi.advanceTimersByTimeAsync(1);
      expect(getReceivedShares()).toEqual([]);
    }
    tracker.events.emit('suspend');
    await vi.advanceTimersByTimeAsync(180_000);
    tracker.events.emit('resume');
    expect((await providerShareApi.listReceived()).shareBudgets).toEqual([{ shareId: share.shareId, remainingMs: 0 }]);
    expect(getReceivedShares()).toEqual([]);

    const rateLimited = ('code' in error && error.code === 'RATE_LIMITED') || ('status' in error && error.status === 429);
    if (rateLimited) {
      state.card.mockResolvedValue({ shares: [share] });
      const reads = state.card.mock.calls.length;
      await refreshReceivedShares('still-rate-limited');
      expect(state.card).toHaveBeenCalledTimes(reads);
      expect(getReceivedShares()).toEqual([]);
    }

    const recoveryResponse = Promise.withResolvers<{ shares: typeof share[] }>();
    state.card.mockReturnValue(recoveryResponse.promise);
    if (rateLimited) await vi.advanceTimersByTimeAsync(60_000);
    const refresh = refreshReceivedShares('network-recovered');
    recoveryResponse.resolve({ shares: [share] });
    await refresh;
    expect(getReceivedShares()).toEqual([share]);
    expect(resolveRemoteAgentTarget('share:wake-share')).toBe(providerShareHostPeer('wake-share', 'remote-host'));
    expect(changed).toHaveBeenLastCalledWith([share], true);
  } finally {
    tracker.dispose();
    stopProviderShareGuest();
    vi.unstubAllGlobals();
  }
});

it.each([
  { platform: 'darwin', expiredBeforeSleep: false },
  { platform: 'darwin', expiredBeforeSleep: true },
  { platform: 'linux', expiredBeforeSleep: false },
] as const)('keeps the received-share display budget on awake time on $platform (expired before sleep: $expiredBeforeSleep)', async ({ platform, expiredBeforeSleep }) => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const share = { shareId: 'wake-display', memberId: 'guest-member', providerId: 'openai', providerLabel: 'OpenAI',
    hostDeviceId: 'remote-host', deviceName: 'Host', owner: { displayName: 'Host', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  state.card.mockResolvedValue({ shares: [share] });
  const tracker = installShareTestSleep(platform);
  const awakeBeforeSleepMs = 60_000;
  const sleepMs = 33 * 60_000;
  const budget = () => getReceivedSharesSnapshot().regionBudget?.global;
  try {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const initial = budget()!;
    expect(initial.remainingMs).toBe(PROVIDER_METADATA_TRUST_MS);
    state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
    await vi.advanceTimersByTimeAsync(awakeBeforeSleepMs);
    if (expiredBeforeSleep) {
      const before = Date.now();
      vi.setSystemTime(before + PROVIDER_METADATA_TRUST_MS);
      expect(budget()).toMatchObject({ id: initial.id, remainingMs: 0 });
      vi.setSystemTime(before);
      expect(budget()).toMatchObject({ id: initial.id, remainingMs: 0 });
    }
    tracker.events.emit('suspend');
    await vi.advanceTimersByTimeAsync(sleepMs);
    const asleep = budget()!;
    tracker.events.emit('resume');
    await refreshReceivedShares('wake-offline');
    const woke = budget()!;

    if (expiredBeforeSleep) {
      expect(asleep.remainingMs).toBe(0);
      expect(woke).toMatchObject({ id: initial.id, order: initial.order, remainingMs: 0 });
      return;
    }
    if (platform === 'linux') {
      expect(asleep.remainingMs).toBe(0);
      expect(woke).toEqual({ ...asleep, generatedAt: Date.now() });
      return;
    }
    expect(asleep.id).toBe(initial.id);
    expect(asleep.remainingMs).toBe(PROVIDER_METADATA_TRUST_MS - awakeBeforeSleepMs);
    expect(getReceivedShares()).toEqual([share]);
    expect(findReceivedShareForExecution(share.shareId)).toBeNull();
    expect(() => resolveRemoteAgentTarget('share:wake-display')).toThrow();
    expect(woke.id).not.toBe(initial.id);
    expect(woke.order).toBeGreaterThan(initial.order!);
    expect(woke.remainingMs).toBe(PROVIDER_METADATA_TRUST_MS - awakeBeforeSleepMs);
    await refreshReceivedShares('wake-offline-again');
    expect(budget()).toEqual({ ...woke, generatedAt: Date.now() });

    const awakeLeftMs = PROVIDER_METADATA_TRUST_MS - awakeBeforeSleepMs;
    await vi.advanceTimersByTimeAsync(awakeLeftMs - 1);
    expect(budget()).toMatchObject({ id: woke.id, order: woke.order, remainingMs: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(budget()).toMatchObject({ id: woke.id, order: woke.order, remainingMs: 0 });

    tracker.events.emit('suspend');
    await vi.advanceTimersByTimeAsync(sleepMs);
    tracker.events.emit('resume');
    vi.setSystemTime(Date.now() - 2 * sleepMs);
    expect(budget()).toMatchObject({ id: woke.id, order: woke.order, remainingMs: 0 });
  } finally {
    tracker.dispose();
    stopProviderShareGuest();
    vi.unstubAllGlobals();
  }
});

it.each([403, 'paused', 'removed'])('applies %s immediately after a transport failure on wake', async outcome => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const share = { shareId: 'wake-denial', memberId: 'guest-member', providerId: 'openai', providerLabel: 'OpenAI',
    hostDeviceId: 'remote-host', deviceName: 'Host', owner: { displayName: 'Host', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  state.card.mockResolvedValue({ shares: [share] });
  const tracker = installShareTestSleep('darwin');
  try {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    expect(resolveRemoteAgentTarget('share:wake-denial')).toBe(providerShareHostPeer('wake-denial', 'remote-host'));
    tracker.events.emit('suspend');
    await vi.advanceTimersByTimeAsync(125_000);
    tracker.events.emit('resume');
    state.card.mockRejectedValue({ code: 'NETWORK_ERROR', status: 0 });
    await refreshReceivedShares('offline');
    expect(getReceivedShares()).toEqual([share]);

    if (typeof outcome === 'number') state.card.mockRejectedValue({ status: outcome });
    else state.card.mockResolvedValue({ shares: outcome === 'paused' ? [{ ...share, status: outcome }] : [] });
    await refreshReceivedShares('authoritative-response');
    expect(() => resolveRemoteAgentTarget('share:wake-denial')).toThrow();
    expect(getReceivedShares()).toEqual(outcome === 'paused' ? [{ ...share, status: 'paused' }] : []);
  } finally {
    tracker.dispose();
    stopProviderShareGuest();
    vi.unstubAllGlobals();
  }
});

it.each([401, 403])('retains an HTTP408 snapshot only to its deadline and obeys later%s', async status => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const { share, second, peer, events } = await authorityHostFixture();
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { status: 408, code: 'HTTP_408' };
      return unitIdentityCard();
    });
    await refreshProviderShareHost('http-timeout');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PROVIDER_SHARE_AUTHORITY_GRACE_MS - 1);
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: share.members[0].memberId }, false);
    expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
    state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [share, second] } : unitIdentityCard());
    await refreshProviderShareHost('fresh-after-timeout');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    events.revoked.mockClear();
    state.card.mockRejectedValue({ status });
    await refreshProviderShareHost('explicit-refusal');
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: share.members[0].memberId }, false);
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it.each(['AGENT_NET_SHARING_MEMBER_UNAVAILABLE', 'INVALID_SHARING_RESPONSE'])('keeps connected guests through a relay reconnect that fails the owned list with %s', async code => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const { share, peer, events } = await authorityHostFixture();
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw new Error(code);
      return unitIdentityCard();
    });
    await refreshProviderShareHost('relay-reconnect');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PROVIDER_SHARE_AUTHORITY_GRACE_MS - 1);
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: share.members[0].memberId }, false);
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it('propagates an external incomplete read even when its failed source has no cached shares', async () => {
  const { peer, events } = await authorityHostFixture();
  expect(getProviderShareHostCompleteSnapshot()).not.toBeNull();
  state.http.mockRejectedValue(new TypeError('offline'));
  expect((await providerShareApi.listOwned()).authorityIncomplete).toBe(true);
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  expect(providerShareGuestAccess(peer)).not.toBeNull();
  expect(events.revoked).not.toHaveBeenCalled();
});

it('retains the original source lease across a same-owner directory rebuild', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { peer, events } = await authorityHostFixture();
    stopAgentNetSharing();
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
      return unitIdentityCard();
    });
    await refreshProviderShareHost('directory-rebuilt');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    vi.setSystemTime(Date.now() + 120_001);
    await refreshProviderShareHost('original-lease-expired');
    expect(providerShareGuestAccess(peer)).toBeNull();
  } finally { stopProviderShareHost(); vi.useRealTimers(); }
});

it('does not carry a verified source lease into a new owner generation', async () => {
  const { peer } = await authorityHostFixture();
  state.generation++; stopAgentNetSharing();
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
    return unitIdentityCard();
  });
  await refreshProviderShareHost('new-owner-generation');
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
});

it.each([false, true])('withdraws a zero-source refresh even after its authority book is cleared (new generation: %s)', async newGeneration => {
  const prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>(async () => undefined);
  const { share, peer, events } = await authorityHostFixture({ prepareSnapshot });
  prepareSnapshot.mockClear(); events.revoked.mockClear(); events.reconcile.mockClear();
  if (newGeneration) { state.generation++; stopAgentNetSharing(); }
  else { state.pending = true; stopAgentNetSharing(); state.pending = false; }
  state.allowLegacy = false; state.api = null;
  const calls = state.card.mock.calls.length;
  if (newGeneration) expect(providerShareGuestAccess(peer)).toBeNull();
  await refreshProviderShareHost('zero-source-new-generation');
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(state.card).toHaveBeenCalledTimes(calls);
  expect(prepareSnapshot).not.toHaveBeenCalled();
  expect(events.reconcile).not.toHaveBeenCalled();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
  expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
});

it.each(['denied', 'paused', 'removed'])('withdraws %s evidence while another source is still pending', async mode => {
  const { share, second, peer, events } = await authorityHostFixture();
  const native = { ...share, shareId: 'native-healthy', members: [{ ...share.members[0], memberId: 'native-member' }] };
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [native] }));
  await refreshProviderShareHost('native-loaded');
  events.revoked.mockClear();
  const slow = Promise.withResolvers<void>();
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    await slow.promise;
    return Response.json({ shares: [native] });
  });
  state.card.mockImplementation(async (path: string) => {
    if (!path.endsWith('/provider-shares')) return unitIdentityCard();
    if (mode === 'denied') throw { status: 403 };
    return { shares: mode === 'removed' ? [second] : [{ ...share, members: [{ ...share.members[0], status: 'paused' }] }, second] };
  });
  let finished = false;
  const refreshing = refreshProviderShareHost('slow-other-source').then(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(providerShareGuestAccess(peer)).toBeNull());
    expect(finished).toBe(false);
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
    expect(providerShareGuestAccess(providerShareGuestPeer(native.shareId, 'native-member', 'guest-device'))).not.toBeNull();
  } finally { slow.resolve(); await refreshing; }
});

it.each(['paused', 'removed', 'removed-after-outage'])('publishes received %s evidence before another source completes', async status => {
  await authorityHostFixture();
  const row = { shareId: 'received-legacy', memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
    hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.card.mockImplementation(async (path: string) => path.endsWith('/received') ? { shares: [row] } : unitIdentityCard());
  startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
  await refreshReceivedShares('initial-membership');
  const target = 'share:' + row.shareId;
  expect(await resolveRemoteAgentTargetWhenReady(target)).toBe(providerShareHostPeer(row.shareId, row.hostDeviceId));
  if (status === 'removed-after-outage') {
    state.card.mockImplementation(async (path: string) => {
      if (path.endsWith('/received')) throw { status: 503 };
      return unitIdentityCard();
    });
    await refreshReceivedShares('directory-offline');
    expect(await resolveRemoteAgentTargetWhenReady(target)).toBe(providerShareHostPeer(row.shareId, row.hostDeviceId));
    expect(receivedShareRemoved(row.shareId)).toBe(false);
  }
  const slow = Promise.withResolvers<void>();
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    await slow.promise; return Response.json({ shares: [] });
  });
  state.card.mockImplementation(async (path: string) => path.endsWith('/received')
    ? { shares: status === 'paused' ? [{ ...row, status: 'paused' }] : [] } : unitIdentityCard());
  let observed = false, finished = false;
  const stop = onProviderShareAuthorityObservation(event => { if (event.receivedList) observed = true; });
  const reading = refreshReceivedShares('changed-membership').then(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(observed).toBe(true));
    expect(finished).toBe(false);
    expect(getReceivedShares({ retainUnavailable: true }).map(share => share.shareId)).toContain(row.shareId);
    expect(receivedShareRemoved(row.shareId)).toBe(status !== 'paused');
    if (status !== 'paused') {
      expect(() => resolveRemoteAgentTarget(target)).toThrow('REMOTE_AGENT_SHARE_REMOVED');
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
      await expect(resolveRemoteAgentTargetWhenReady(target, { retryDirectory: true })).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
    }
    slow.resolve(); await reading;
    await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow(status === 'paused' ? 'REMOTE_AGENT_SHARE_PAUSED' : 'REMOTE_AGENT_SHARE_REMOVED');
  } finally { slow.resolve(); await reading; stop(); stopProviderShareGuest(); }
});

it('keeps a completed source from restoring a leave while another source is pending', async () => {
  await authorityHostFixture();
  const row = { shareId: 'received-legacy', memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
    hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.card.mockImplementation(async (path: string) => path.endsWith('/received') ? { shares: [row] } : path.endsWith('/leave') ? {} : unitIdentityCard());
  await providerShareApi.listReceived();
  const slow = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>();
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    await slow.promise; return Response.json({ shares: [] });
  });
  const stop = onProviderShareAuthorityObservation(event => { if (event.receivedList) completed.resolve(); });
  const reading = providerShareApi.listReceived();
  try {
    await completed.promise;
    await providerShareApi.leave(row.memberId);
    slow.resolve();
    expect((await reading).map(share => share.shareId)).not.toContain(row.shareId);
  } finally { slow.resolve(); await reading; stop(); }
});

it.each([false, true])('withdraws invalid global authority before source reads (export: %s)', async exporting => {
  const prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>(async () => undefined);
  const { share, peer, events } = await authorityHostFixture({ prepareSnapshot });
  prepareSnapshot.mockClear(); events.revoked.mockClear(); events.reconcile.mockClear();
  stopAgentNetSharing();
  state.files.set('/unit-only-vault/owner-a/sharing.enc', 'not-a-valid-vault');
  const calls = state.card.mock.calls.length;
  if (exporting) await expect(exportProviderShareRoster({ sender: {} } as never, 'claude', {
    dataOwnerId: state.key, ownerGeneration: 1,
  })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  else await refreshProviderShareHost('invalid-vault');
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
  expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
  expect(prepareSnapshot).not.toHaveBeenCalled();
  expect(events.reconcile).not.toHaveBeenCalled();
  expect(state.card).toHaveBeenCalledTimes(calls);
  state.files.delete('/unit-only-vault/owner-a/sharing.enc');
  stopAgentNetSharing();
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
    return unitIdentityCard();
  });
  await refreshProviderShareHost('transient-after-invalid-authority');
  expect(providerShareGuestAccess(peer)).toBeNull();
});

it('rejects another source claiming a cached legacy ID after the Host restarts', async () => {
  const { share } = await authorityHostFixture();
  stopProviderShareHost(); state.allowLegacy = false;
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : {
    shares: [{ ...share, members: [{ ...share.members[0], memberId: 'other-member' }] }],
  }));
  startProviderShareHost({ changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() });
  await refreshProviderShareHost('different-source-claims-cached-id');
  expect(providerShareGuestAccess(providerShareGuestPeer(share.shareId, 'other-member', 'guest-device'))).toBeNull();
});

it.each(['endpoint', 'native-credential', 'no-source'])('keeps missing-source rows out of purge when its %s is unavailable', async kind => {
  const prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>(async () => undefined);
  const { share, peer, events } = await authorityHostFixture({ prepareSnapshot });
  const oldApi = state.api;
  const native = { ...share, shareId: 'native-share', members: [{ ...share.members[0], memberId: 'native-member' }] };
  if (kind !== 'endpoint') {
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [native] }));
    await refreshProviderShareHost('native-loaded');
  }
  prepareSnapshot.mockClear(); events.reconcile.mockClear(); events.revoked.mockClear();
  if (kind === 'endpoint') {
    state.listEndpoint = 'https://another.example.test'; stopAgentNetSharing();
    state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [] } : unitIdentityCard());
  } else {
    state.api = null;
    if (kind === 'no-source') {
      state.allowLegacy = false;
      state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [] } : unitIdentityCard());
    }
  }
  const calls = state.card.mock.calls.length;
  await refreshProviderShareHost('source-not-queried');
  const id = kind === 'endpoint' ? share.shareId : native.shareId;
  if (kind === 'no-source') {
    expect(state.card).toHaveBeenCalledTimes(calls);
    expect(prepareSnapshot).not.toHaveBeenCalled();
    expect(getProviderShareHostLoadedSnapshot()?.some(row => row.shareId === id)).toBe(true);
  } else expect(prepareSnapshot.mock.calls.at(-1)?.[0].some(row => row.shareId === id)).toBe(true);
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  expect(events.reconcile).not.toHaveBeenCalled();
  expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
  if (kind === 'native-credential') expect(providerShareGuestAccess(peer)).not.toBeNull();
  state.allowLegacy = true; state.api = oldApi; state.listEndpoint = 'https://auth.example.test'; stopAgentNetSharing();
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [] } : unitIdentityCard());
  await refreshProviderShareHost('original-source-confirms-empty');
  expect(prepareSnapshot.mock.calls.at(-1)?.[0].some(row => row.shareId === id)).toBe(false);
});

it('does not restore a completed old receipt after a repeated external refusal', async () => {
  const { peer, share } = await authorityHostFixture();
  const realList = providerShareApi.listOwned.bind(providerShareApi);
  const deny = () => state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { status: 403 };
    return unitIdentityCard();
  });
  deny(); await realList();
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [share] } : unitIdentityCard());
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const followup = Promise.withResolvers<Awaited<ReturnType<typeof realList>>>();
  const list = vi.spyOn(providerShareApi, 'listOwned');
  list.mockImplementationOnce(async () => { const value = await realList(); ready.resolve(); await release.promise; return value; })
    .mockImplementationOnce(() => followup.promise);
  const pending = refreshProviderShareHost('receipt-race');
  try {
    await ready.promise;
    deny(); await realList();
    release.resolve();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(providerShareGuestAccess(peer)).toBeNull();
  } finally { release.resolve(); followup.resolve(await realList()); await pending; list.mockRestore(); }
});

it('keeps the newest grant verification valid when an ignored old read finishes', async () => {
  const { share } = await authorityHostFixture();
  const old = Promise.withResolvers<unknown>(), started = Promise.withResolvers<void>();
  state.card.mockImplementationOnce(async () => { started.resolve(); return old.promise; });
  const pending = providerShareApi.listOwned();
  try {
    await started.promise;
    const newer = await providerShareApi.listOwned();
    old.resolve({ shares: [] }); await pending;
    const list = vi.spyOn(providerShareApi, 'listOwned').mockResolvedValueOnce(newer);
    await expect(verifyProviderShareMemberGeneration({ shareId: share.shareId, memberId: 'member-a',
      joinedAt: share.members[0].joinedAt })).resolves.toBeUndefined();
    list.mockRestore();
  } finally { old.resolve({ shares: [] }); await pending; }
});

it('keeps earlier FIFO verifyProviderShareMemberGeneration complete while a newer read is in flight, without weakening commit invalidation', async () => {
  const { share, second } = await authorityHostFixture();
  const firstLegacy = Promise.withResolvers<unknown>(), firstStarted = Promise.withResolvers<void>();
  const secondLegacy = Promise.withResolvers<unknown>(), secondLegacyStarted = Promise.withResolvers<void>();
  const secondNative = Promise.withResolvers<Response>(), secondNativeStarted = Promise.withResolvers<void>();
  let nativeCalls = 0;
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (++nativeCalls === 2) { secondNativeStarted.resolve(); return secondNative.promise; }
    return Response.json({ shares: [] });
  });
  state.card
    .mockImplementationOnce(async () => { firstStarted.resolve(); return firstLegacy.promise; })
    .mockImplementationOnce(async () => { secondLegacyStarted.resolve(); return secondLegacy.promise; });
  const firstVerify = verifyProviderShareMemberGeneration({
    shareId: share.shareId, memberId: 'member-a', joinedAt: share.members[0].joinedAt,
  });
  let secondList: ReturnType<typeof providerShareApi.listOwned> | undefined;
  try {
    await firstStarted.promise;
    secondList = providerShareApi.listOwned();
    await Promise.all([secondLegacyStarted.promise, secondNativeStarted.promise]);
    firstLegacy.resolve({ shares: [share, second] });
    await expect(firstVerify).resolves.toBeUndefined();
    expect(getProviderShareHostCompleteSnapshot()).not.toBeNull();
    secondNative.resolve(Response.json({ shares: [] }));
    secondLegacy.resolve({ shares: [share, second] });
    const secondSnapshot = await secondList;
    expect(secondSnapshot.authorityIncomplete).toBeUndefined();
    expect(secondSnapshot.retainedShareIds).toBeUndefined();
  } finally {
    firstLegacy.resolve({ shares: [share, second] });
    secondNative.resolve(Response.json({ shares: [] }));
    secondLegacy.resolve({ shares: [share, second] });
    await Promise.allSettled([firstVerify, secondList]);
  }
  state.http.mockImplementation(async (url: string) => Response.json(
    String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  const thirdLegacy = Promise.withResolvers<unknown>(), thirdStarted = Promise.withResolvers<void>();
  const fourthLegacy = Promise.withResolvers<unknown>(), fourthStarted = Promise.withResolvers<void>();
  state.card
    .mockImplementationOnce(async () => { thirdStarted.resolve(); return thirdLegacy.promise; })
    .mockImplementationOnce(async () => { fourthStarted.resolve(); return fourthLegacy.promise; });
  const thirdVerify = verifyProviderShareMemberGeneration({
    shareId: share.shareId, memberId: 'member-a', joinedAt: share.members[0].joinedAt,
  });
  let fourthList: ReturnType<typeof providerShareApi.listOwned> | undefined;
  try {
    await thirdStarted.promise;
    fourthList = providerShareApi.listOwned();
    await fourthStarted.promise;
    thirdLegacy.resolve({ shares: [share, second] });
    await expect(thirdVerify).resolves.toBeUndefined();
    fourthLegacy.resolve({ shares: [share, second] });
    await fourthList;
  } finally {
    thirdLegacy.resolve({ shares: [share, second] });
    fourthLegacy.resolve({ shares: [share, second] });
    await Promise.allSettled([thirdVerify, fourthList]);
  }
  const preCommit = Promise.withResolvers<unknown>(), preCommitStarted = Promise.withResolvers<void>();
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/pause')) return { memberId: 'member-b', status: 'paused' };
    if (path.endsWith('/provider-shares')) { preCommitStarted.resolve(); return preCommit.promise; }
    return unitIdentityCard();
  });
  const verifyDuringCommit = verifyProviderShareMemberGeneration({
    shareId: share.shareId, memberId: 'member-a', joinedAt: share.members[0].joinedAt,
  });
  try {
    await preCommitStarted.promise;
    const paused = await providerShareApi.setMember('member-b', 'pause');
    applyLocalMemberChange('member-b', paused.status, paused.authorityCommit);
    preCommit.resolve({ shares: [share, second] });
    await expect(verifyDuringCommit).rejects.toThrow('[SERVICE_UNAVAILABLE] Provider share authority unavailable');
  } finally {
    preCommit.resolve({ shares: [share, second] });
    await Promise.allSettled([verifyDuringCommit]);
  }
});

it('keeps a completed refusal when another local decision supersedes the pending host view', async () => {
  const { peer, share, events } = await authorityHostFixture();
  const denied = Promise.withResolvers<unknown>(), started = Promise.withResolvers<void>();
  const followup = Promise.withResolvers<unknown>(), following = Promise.withResolvers<void>();
  state.card.mockImplementationOnce(async () => { started.resolve(); return denied.promise; })
    .mockImplementationOnce(async () => { following.resolve(); return followup.promise; });
  const pending = refreshProviderShareHost('racing-refusal');
  try {
    await started.promise;
    applyLocalMemberChange('member-b', 'paused');
    denied.reject({ status: 403 });
    await following.promise;
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: 'member-a' }, false);
  } finally { followup.resolve({ shares: [share] }); await pending; }
});

it('preserves a source refusal across aggregate overflow and subsequent transient errors', async () => {
  const { peer, share } = await authorityHostFixture();
  rememberAgentNetSharingService({ ...selectedAgentNetSharingRoute('provider-share')!, server: 'https://second.example.test' });
  const many = Array.from({ length: 5_000 }, (_, i) => ({ ...share, shareId: 'other-' + i, hostDeviceId: 'other-device', members: [] }));
  let listing = 0;
  state.http.mockImplementation(async () => {
    const prefix = listing++ % 2;
    return Response.json({ shares: many.map(row => ({ ...row, shareId: prefix + '-' + row.shareId })) });
  });
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { status: 403 };
    return unitIdentityCard();
  });
  await expect(providerShareApi.listOwned()).rejects.toThrow('could not be validated');
  expect(providerShareGuestAccess(peer)).toBeNull();
  state.http.mockRejectedValue(new TypeError('offline'));
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { status: 503 };
    return unitIdentityCard();
  });
  await providerShareApi.listOwned().catch(() => undefined);
  await refreshProviderShareHost('after-overflow');
  expect(providerShareGuestAccess(peer)).toBeNull();
});

it('retains a verified legacy authority briefly without confirming partial reads or renewing its lease', async () => {
  state.allowLegacy = true;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  const row = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: new Date().toISOString(), members: [], requests: [] };
  let offline = false;
  state.card.mockImplementation(async (path: string) => {
    if (!path.endsWith('/provider-shares')) return unitIdentityCard();
    if (offline) throw Object.assign(new Error('network failed'), { code: 'NETWORK_ERROR', status: 0 });
    return { shares: [row] };
  });
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  try {
    clock.mockReturnValue(start);
    await providerShareApi.listOwned();
    offline = true;
    clock.mockReturnValue(start + 60_000);
    const partial = await providerShareApi.listOwned();
    expect(partial).toMatchObject([row]);
    expect(partial.authorityIncomplete).toBe(true);
    expect(partial.unavailableShareIds ?? []).not.toContain(row.shareId);
    clock.mockReturnValue(start + 120_001);
    expect((await providerShareApi.listOwned()).unavailableShareIds).toContain(row.shareId);
    clock.mockReturnValue(start);
    expect((await providerShareApi.listOwned()).unavailableShareIds).toContain(row.shareId);
    state.card.mockResolvedValue({ shares: [] });
    expect(await providerShareApi.listOwned()).toEqual([]);
  } finally { clock.mockRestore(); }
});

it.each([{ status: 401, conflicting: false }, { status: 403, conflicting: false }, { status: 403, conflicting: true }])(
  'keeps live admission bounded and obeys $status immediately (conflicting origin: $conflicting)', async ({ status, conflicting }) => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let release: (() => void) | undefined;
  let hanging: Promise<void> | undefined;
  try {
    state.allowLegacy = true;
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
    const member = { memberId: 'legacy-member', displayName: 'Fixture', avatarUrl: null, region: 'global',
      status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' };
    const share = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
      createdAt: member.joinedAt, members: [member], requests: [] };
    const healthy = { ...share, shareId: 'healthy-share' };
    let invalidOther = false;
    state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] }
      : { shares: invalidOther ? [healthy, { ...healthy, shareId: 'conflicting-share' }] : [healthy] }));
    let mode: 'live' | 'transient' | 'hanging' | 'denied' | 'removed' = 'live';
    state.card.mockImplementation(async (path: string) => {
      if (!path.endsWith('/provider-shares')) return unitIdentityCard();
      if (mode === 'hanging') await new Promise<void>(resolve => { release = resolve; });
      if (mode === 'denied') throw { status, code: 'RATE_LIMITED' };
      if (mode === 'transient' || mode === 'hanging') throw { code: 'NETWORK_ERROR', status: 0 };
      return { shares: mode === 'removed' ? [] : [share] };
    });
    const events = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
    const peer = providerShareGuestPeer(share.shareId, member.memberId, 'guest-device');
    startProviderShareHost(events);
    await refreshProviderShareHost('loaded');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    events.reconcile.mockClear();
    vi.setSystemTime(Date.now() + 90_000);
    mode = 'transient';
    await refreshProviderShareHost('network-error');
    expect(providerShareGuestDenial(peer)).toBeNull();
    expect(events.revoked).not.toHaveBeenCalled();
    expect(events.reconcile).not.toHaveBeenCalled();
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    await expect(verifyProviderShareMemberGeneration({ shareId: healthy.shareId, memberId: member.memberId,
      joinedAt: member.joinedAt })).resolves.toBeUndefined();
    await expect(verifyProviderShareMemberGeneration({ shareId: share.shareId, memberId: member.memberId,
      joinedAt: member.joinedAt })).rejects.toThrow('authority unavailable');
    mode = 'hanging';
    hanging = refreshProviderShareHost('slow-retry');
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(providerShareGuestDenial(peer)).toBe('snapshot-not-loaded');
    expect(providerShareGuestAccess(providerShareGuestPeer(healthy.shareId, member.memberId, 'guest-device'))).not.toBeNull();
    expect(events.revoked).toHaveBeenCalledExactlyOnceWith({ shareId: share.shareId, memberId: member.memberId }, false);
    mode = 'live'; release?.(); await hanging;
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    events.revoked.mockClear();
    if (conflicting) {
      rememberAgentNetSharingHost('provider-share', 'conflicting-share', { ...selectedAgentNetSharingRoute('provider-share')!,
        server: 'https://different.example.test', networkId: 'private:different-root' });
      invalidOther = true;
    }
    mode = 'denied';
    await refreshProviderShareHost('authentication-denial');
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: member.memberId }, false);
    expect(events.revoked.mock.calls.filter(([entry]) => entry.shareId === share.shareId)).toHaveLength(1);
    expect(events.revoked).toHaveBeenCalledTimes(conflicting ? 2 : 1);
    mode = 'transient';
    await refreshProviderShareHost('still-unconfirmed');
    expect(providerShareGuestAccess(peer)).toBeNull();
    invalidOther = false;
    mode = 'removed';
    await refreshProviderShareHost('confirmed-removal');
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: member.memberId }, true);
  } finally { release?.(); await hanging; stopProviderShareHost(); vi.useRealTimers(); }
});

it('keeps local revocation and fails closed after an owner change or a cold failed read', async () => {
  state.allowLegacy = true;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  const member = { memberId: 'legacy-member', displayName: 'Fixture', avatarUrl: null, region: 'global',
    status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' };
  const share = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: member.joinedAt, members: [member], requests: [] };
  let offline = true;
  state.card.mockImplementation(async (path: string) => {
    if (!path.endsWith('/provider-shares')) return unitIdentityCard();
    if (offline) throw { code: 'NETWORK_ERROR', status: 0 };
    return { shares: [share] };
  });
  const events = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
  const peer = providerShareGuestPeer(share.shareId, member.memberId, 'guest-device');
  startProviderShareHost(events);
  await refreshProviderShareHost('cold');
  expect(providerShareGuestDenial(peer)).toBe('snapshot-not-loaded');
  expect(events.reconcile).not.toHaveBeenCalled();
  offline = false; await refreshProviderShareHost('confirmed');
  expect(providerShareGuestAccess(peer)).not.toBeNull();
  applyLocalMemberChange(member.memberId, 'paused');
  offline = true; await refreshProviderShareHost('partial-after-pause');
  expect(providerShareGuestDenial(peer)).toBe('member-not-active');
  state.key = 'owner-b';
  startProviderShareHost(events);
  await refreshProviderShareHost('other-owner');
  expect(providerShareGuestDenial(peer)).toBe('snapshot-not-loaded');
});

it.each(['paused', 'removed'] as const)('applies a confirmed %s member while another origin has a route conflict', async status => {
  state.allowLegacy = true;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const member = { memberId: 'legacy-member', displayName: 'Fixture', avatarUrl: null, region: 'global',
    status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' };
  const share = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: member.joinedAt, members: [member], requests: [] };
  const privateShare = { ...share, shareId: 'private-share' };
  let changed = false;
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] }
    : { shares: changed ? [privateShare, { ...privateShare, shareId: 'conflicting-share' }] : [privateShare] }));
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares')
    ? { shares: [{ ...share, members: !changed ? [member] : status === 'paused' ? [{ ...member, status: 'paused' }] : [] }] }
    : unitIdentityCard());
  const callbacks = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
  startProviderShareHost(callbacks);
  await refreshProviderShareHost('loaded');
  const peer = providerShareGuestPeer(share.shareId, member.memberId, 'guest-device');
  expect(providerShareGuestAccess(peer)).not.toBeNull();
  rememberAgentNetSharingHost('provider-share', 'conflicting-share', { ...selectedAgentNetSharingRoute('provider-share')!,
    server: 'https://different.example.test', networkId: 'private:different-root' });
  changed = true;
  await refreshProviderShareHost('confirmed-revocation');
  expect(providerShareGuestAccess(peer)).toBeNull();
  expect(callbacks.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: member.memberId }, status === 'removed');
});

it('discards an old list response after a newer read revoked its authority', async () => {
  state.allowLegacy = true;
  state.api = null;
  const row = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: new Date().toISOString(), members: [], requests: [] };
  state.card.mockResolvedValue({ shares: [row] });
  await providerShareApi.listOwned();
  const response = Promise.withResolvers<{ shares: typeof row[] }>(), started = Promise.withResolvers<void>();
  state.card.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
  const old = providerShareApi.listOwned();
  try {
    await started.promise;
    state.card.mockRejectedValue({ status: 403 });
    expect((await providerShareApi.listOwned()).unavailableShareIds).toContain(row.shareId);
    response.resolve({ shares: [row] });
    expect((await old).unavailableShareIds).toContain(row.shareId);
    state.card.mockRejectedValue({ status: 503 });
    expect((await providerShareApi.listOwned()).unavailableShareIds).toContain(row.shareId);
  } finally { response.resolve({ shares: [row] }); await old.catch(() => undefined); }
});

it.each([false, true])('consumes a completed denial despite a newer in-flight or transient read (newer completed: %s)', async newerCompleted => {
  state.allowLegacy = true; state.api = null;
  const row = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: new Date().toISOString(), members: [], requests: [] };
  state.card.mockResolvedValue({ shares: [row] });
  await providerShareApi.listOwned();
  const first = Promise.withResolvers<unknown>(), second = Promise.withResolvers<unknown>();
  const startedFirst = Promise.withResolvers<void>(), startedSecond = Promise.withResolvers<void>();
  state.card.mockImplementationOnce(() => { startedFirst.resolve(); return first.promise; })
    .mockImplementationOnce(() => { startedSecond.resolve(); return second.promise; });
  const denied = providerShareApi.listOwned();
  await startedFirst.promise;
  const pending = providerShareApi.listOwned();
  await startedSecond.promise;
  try {
    if (newerCompleted) {
      second.reject({ status: 503 });
      expect((await pending).unavailableShareIds ?? []).toEqual([]);
    }
    first.reject({ status: 401 });
    expect((await denied).unavailableShareIds).toContain(row.shareId);
    if (!newerCompleted) {
      second.reject({ status: 503 });
      expect((await pending).unavailableShareIds).toContain(row.shareId);
    } else {
      state.card.mockRejectedValue({ status: 503 });
      expect((await providerShareApi.listOwned()).unavailableShareIds).toContain(row.shareId);
    }
  } finally { first.resolve({ shares: [] }); second.resolve({ shares: [] }); await Promise.allSettled([denied, pending]); }
});

it.each([
  { label: 'network', error: { status: 0 } }, { label: 'gateway', error: { status: 503 } },
  { label: 'limited', error: { status: 429 } },
  { label: 'http-timeout', error: { status: 408, code: 'HTTP_408' } },
  { label: 'timeout', error: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) },
  { label: 'fetch', error: new TypeError('offline') },
])('bounds single-source continuity for a transient failure ($label)', async ({ label, error }) => {
  state.key = 'single-source-' + label;
  state.allowLegacy = true;
  state.api = null;
  const row = { shareId: 'legacy-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: new Date().toISOString(), members: [], requests: [] };
  state.card.mockResolvedValue({ shares: [row] });
  await providerShareApi.listOwned();
  state.card.mockRejectedValue(error);
  const partial = await providerShareApi.listOwned();
  expect(partial.authorityIncomplete).toBe(true);
  expect(partial.unavailableShareIds ?? []).toEqual([]);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001);
  try { expect((await providerShareApi.listOwned()).unavailableShareIds).toEqual([row.shareId]); }
  finally { clock.mockRestore(); }
});

it.each(['account', 'endpoint', 'selection'] as const)(
  'does not read another scope after a complete %s switch between proof ticks', async change => {
    vi.useFakeTimers();
    try {
      state.scopedTarget.mockReturnValue(null);
      const pending = Promise.allSettled([waitAgentNetProviderExecutorProof({
        shareId: 'rotating-share', memberId: 'member', guestDeviceId: 'guest', executorDeviceId: 'self-device',
      }, randomUUID())]);
      const reads = state.scopedTarget.mock.calls.length;
      if (change === 'account') state.key = 'owner-b';
      else if (change === 'endpoint') state.listEndpoint = 'https://other.example.test';
      else state.selection = 'other-relay';
      await vi.advanceTimersByTimeAsync(25);
      state.relayConnected = false;
      await vi.advanceTimersByTimeAsync(25);
      expect(await pending).toMatchObject([{ status: 'rejected', reason: { message: 'AGENT_NET_OWNER_CHANGED' } }]);
      expect(state.scopedTarget).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('confirms the signed executor scope without an HTTP authorization request', async () => {
  const owner = generateIdentity('other-owner'), guest = generateIdentity('guest');
  const { root, bootstrap } = createPrivateNetwork('Signature fixture', owner);
  const executor = state.api.identity;
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: executor, role: 'member' });
  state.api = new AgentNetClient(state.api.base, executor, certificate, bootstrap.rootPublicKey);
  const generation = randomUUID(), expiresAt = Date.now() + 25_000;
  const value = createDelegation(owner, bootstrap.ownerCertificate, { kind: 'provider-share', resourceId: 'share',
    guest, scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 } });
  const plain = { ...value, executors: [{ generation, expiresAt, certificate }] };
  const signed: Delegation = { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
  state.scopedTarget.mockReturnValue({ delegation: signed });
  state.http.mockRejectedValue(new TypeError('offline'));
  const input = { shareId: 'share', memberId: 'member', guestDeviceId: guest.deviceId, executorDeviceId: executor.deviceId };
  await expect(checkProviderShareDelegation(input, generation)).resolves.toEqual({
    active: true, ownerDeviceId: owner.deviceId, expiresAt, generation, proofId: signed.id,
  });
  expect(state.scopedTarget).toHaveBeenCalledWith(providerShareGuestPeer('share', 'member', guest.deviceId));
  expect(state.card).not.toHaveBeenCalled();
  expect(state.http).not.toHaveBeenCalled();
});

it('waits briefly for a rotated signed executor proof on Agent-Net without delaying pure V1 shares', async () => {
  vi.useFakeTimers();
  try {
    const owner = generateIdentity('other-owner'), guest = generateIdentity('guest');
    const { root, bootstrap } = createPrivateNetwork('Rotation fixture', owner);
    const executor = state.api.identity;
    const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
      identity: executor, role: 'member' });
    state.api = new AgentNetClient(state.api.base, executor, certificate, bootstrap.rootPublicKey);
    const input = { shareId: 'share-rotate', memberId: 'member', guestDeviceId: guest.deviceId, executorDeviceId: executor.deviceId };

    state.allowLegacy = true;
    state.scopedTarget.mockReturnValue(null);
    expect(waitAgentNetProviderExecutorProof(input, randomUUID())).toBeNull();

    const oldGen = randomUUID(), newGen = randomUUID(), expiresAt = Date.now() + 25_000;
    const base = createDelegation(owner, bootstrap.ownerCertificate, { kind: 'provider-share', resourceId: 'share-rotate',
      guest, scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 } });
    const signGen = (gen: string): Delegation => {
      const plain = { ...base, executors: [{ generation: gen, expiresAt, certificate }] };
      return { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
    };
    let currentDelegation = signGen(oldGen);
    state.scopedTarget.mockImplementation(() => ({ delegation: currentDelegation }));
    state.http.mockRejectedValue(new TypeError('offline'));

    state.relayConnected = false;
    expect(waitAgentNetProviderExecutorProof(input, newGen)).toBeNull();
    state.relayConnected = true;

    const pending = checkProviderShareDelegation(input, newGen);
    setTimeout(() => { currentDelegation = signGen(newGen); }, 50);
    await vi.advanceTimersByTimeAsync(75);
    await expect(pending).resolves.toEqual({
      active: true, ownerDeviceId: owner.deviceId, expiresAt, generation: newGen, proofId: currentDelegation.id,
    });
    expect(state.http).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { label: 'unpinned V1 share with Agent-Net active:false', pinned: false, allowLegacy: true, agentNetResponse: 'inactive' as const, expectV1Fallback: true },
  { label: 'unpinned V1 share with mismatched Agent-Net generation', pinned: false, allowLegacy: true, agentNetResponse: 'other-generation' as const, expectV1Fallback: true },
  { label: 'pinned native V2 share with Agent-Net active:false', pinned: true, allowLegacy: true, agentNetResponse: 'inactive' as const, expectV1Fallback: false },
  { label: 'unpinned share in encrypted-only mode with Agent-Net active:false', pinned: false, allowLegacy: false, agentNetResponse: 'inactive' as const, expectV1Fallback: false },
])('handles $label during checkProviderShareDelegation without breaking V1 fallback or V2 pinning', async ({
  pinned, allowLegacy, agentNetResponse, expectV1Fallback,
}) => {
  const owner = generateIdentity('owner-host'), guest = generateIdentity('guest-pc');
  const { root, bootstrap } = createPrivateNetwork('Delegation fallback fixture', owner);
  const executor = state.api.identity;
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: executor, role: 'member' });
  state.api = new AgentNetClient(state.api.base, executor, certificate, bootstrap.rootPublicKey);
  state.allowLegacy = allowLegacy;
  state.scopedTarget.mockReturnValue(null);

  const shareId = `share-${pinned ? 'pinned' : 'unpinned'}-${agentNetResponse}-${allowLegacy}`;
  state.listEndpoint = `https://${shareId}.example.test`;
  const v1Gen = randomUUID();
  const otherGen = randomUUID();
  const expiresAt = Date.now() + 60_000;
  const input = { shareId, memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: executor.deviceId };

  if (pinned) {
    rememberAgentNetSharingHost('provider-share', shareId, {
      ...selectedAgentNetSharingRoute('provider-share')!,
      hostDeviceId: owner.deviceId,
    });
  }

  state.http.mockImplementation(async (url: string) => {
    if (!String(url).endsWith('/api/agent-net/sharing/provider-shares/delegations/check')) {
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    }
    if (agentNetResponse === 'inactive') {
      return Response.json({ active: false });
    }
    const base = createDelegation(owner, bootstrap.ownerCertificate, {
      kind: 'provider-share', resourceId: shareId, guest,
      scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 },
    });
    const plain = { ...base, executors: [{ generation: otherGen, expiresAt, certificate }] };
    const signed: Delegation = { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
    return Response.json({
      active: true, ownerDeviceId: owner.deviceId, generation: otherGen, expiresAt,
      delegation: signed, executorCertificate: certificate,
    });
  });

  let v1Checks = 0;
  state.card.mockImplementation(async (url: string) => {
    if (url === '/api/device-link/provider-shares/delegations/check') {
      v1Checks++;
      return { active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt };
    }
    return unitIdentityCard();
  });

  vi.useFakeTimers();
  try {
    const pending = checkProviderShareDelegation(input, v1Gen);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    if (expectV1Fallback) {
      expect(result).toEqual({ active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt });
      expect(v1Checks).toBe(1);
      expect(agentNetSharingRoute('provider-share', shareId)).toBeNull();
    } else {
      expect(result).toEqual({ active: false });
      expect(v1Checks).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});

it('keeps another paired desktop’s private task in the owner’s list', async () => {
  const route = { ...selectedAgentNetSharingRoute('shared-task')!, v: 3 as const };
  rememberAgentNetSharingService(route);
  state.http.mockImplementation(async (url: string, options: RequestInit) => {
    if (!url.endsWith('/private-sharing/shared-tasks')) return Response.json({ sharedTasks: [] });
    expect(new Headers(options.headers).get('x-agent-net-authorization')).toMatch(/^AgentNet /);
    return Response.json({ sharedTasks: [{
      sharedTaskId: 'other-task', hostDeviceId: 'other-device', ownerAccountId: state.api.certificate.subject,
    }] });
  });
  await expect(listAgentNetSharedTasks(vi.fn())).resolves.toMatchObject({
    sharedTasks: [{ sharedTaskId: 'other-task', hostDeviceId: 'other-device', ownerAccountId: 'account-owner-a' }],
  });
  expect(agentNetSharingRoute('shared-task', 'other-task')).toBeNull();
});

it('stores private routes outside the old sharing vault', () => {
  const route = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'old-task', route);
  const legacyFile = '/unit-only-vault/owner-a/sharing.enc';
  const before = state.files.get(legacyFile);
  rememberAgentNetSharingHost('shared-task', 'private-task', { ...route, v: 3 });
  expect(state.files.get(legacyFile)).toBe(before);
  stopAgentNetSharing();
  expect(agentNetSharingRoute('shared-task', 'old-task')).toMatchObject({ v: 2 });
  expect(agentNetSharingRoute('shared-task', 'private-task')).toMatchObject({ v: 3 });
});

it('rejects a private invitation to the current member network', async () => {
  const { server, ...route } = selectedAgentNetSharingRoute('shared-task')!;
  const link = buildAgentNetSharingInvitation({
    ...route, v: 3, resourceId: 'other-task', hostDeviceId: 'other-device', invitation: 'Q'.repeat(43),
  }, server);
  state.http.mockResolvedValueOnce(Response.json({
    sharedTaskId: 'other-task', status: 'joined', memberId: 'guest-member', created: true,
  }));
  await expect(joinAgentNetSharedTask(link, 'Owner')).rejects.toThrow('SHARED_TASK_SELF_JOIN');
  expect(state.http).not.toHaveBeenCalled();
  expect(agentNetSharingRoute('shared-task', 'other-task')).toBeNull();
});

it('keeps a private provider request independent of the first preview', async () => {
  const invitation = buildAgentNetSharingInvitation({
    v: 3, kind: 'provider-share', resourceId: 'provider-share', invitation: 'Q'.repeat(43),
    networkId: 'private:friend', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'other-device', region: 'global',
  }, 'https://friend.example.test');
  const link = resolveAgentNetProviderShareLink(invitation)!;
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  state.http.mockResolvedValueOnce(Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 }));
  await expect(link.api.preview(link.invitation)).rejects.toThrow();
  expect(link.identityCard).toBe('private-device');
  state.http.mockImplementation(async (url: string, options: RequestInit) => {
    if (url.endsWith('/preview')) return Response.json({ shareId: 'provider-share', providerId: 'claude', providerLabel: 'Remote',
      deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, state: 'unused', expiresAt });
    expect(url).toBe('https://friend.example.test/api/agent-net/private-sharing/provider-shares/requests');
    expect(JSON.parse(String(options.body)).identityCard).toBe('private-device');
    return Response.json({ requestId: 'request', status: 'pending', pairingCode: '1234', expiresAt });
  });
  await expect(link.api.sendRequest(link.invitation, 'unit-official-card')).resolves.toMatchObject({ status: 'pending' });
  expect(state.card).not.toHaveBeenCalled();
});

it('uses the selected relay’s private authorization for new provider links', async () => {
  state.relay = { relayId: state.api.certificate.networkId.slice('private:'.length) };
  state.config = {};
  expect(selectedAgentNetSharingRoute('provider-share')?.v).toBe(2);
  state.privateSharing = true;
  state.http.mockImplementation(async (url: string, options: RequestInit) => {
    expect(url).toBe(state.api.base + '/api/agent-net/private-sharing/provider-shares/links');
    expect(JSON.parse(String(options.body)).identityCard).toBe('private-device');
    return Response.json({
      shareId: 'private-owned', linkId: 'a'.repeat(64), invitation: 'Q'.repeat(43),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  const result = await providerShareApi.createLink({ providerId: 'claude', providerLabel: 'Claude', deviceName: 'Cindy' });
  expect(parseAgentNetSharingInvitation(providerShareLinkFor(result.invitation), 'provider-share')?.receipt.v).toBe(3);
  expect(state.card).not.toHaveBeenCalled();
});
it('publishes the local relay external address while the owner uses its loopback member API', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey);
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { listenAll: false, port: 3348, externalUrl: 'https://home.example.test' } };
  const route = selectedAgentNetSharingRoute('provider-share')!;
  expect(route.server).toBe('https://home.example.test');
  const { server, ...receipt } = route;
  expect(parseAgentNetSharingInvitation(buildAgentNetSharingInvitation({ ...receipt, invitation: 'Q'.repeat(43) }, server))?.server)
    .toBe('https://home.example.test');
  state.http.mockResolvedValueOnce(Response.json({ shares: [] }));
  await requestAgentNetSharing(route, '/api/device-link/provider-shares', { method: 'GET' });
  expect(state.http.mock.calls[0][0]).toBe('http://127.0.0.1:3348/api/agent-net/sharing/provider-shares');
  state.config.host.externalUrl = null;
  expect(() => selectedAgentNetSharingRoute('shared-task')).toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
});
it('reads friend and official shares when the local self-hosted relay uses default loopback-only settings without persisting loopback URLs', async () => {
  const peerOwner = generateIdentity('other-owner-device');
  const localNet = createPrivateNetwork('Local self-hosted relay', peerOwner);
  const selfIdentity = generateIdentity('self-device');
  const selfCert = issueCertificate(localNet.root, {
    networkId: localNet.bootstrap.networkId,
    subject: localNet.bootstrap.ownerCertificate.subject,
    identity: selfIdentity,
    role: 'member',
  });
  state.api = new AgentNetClient('http://127.0.0.1:3348', selfIdentity, selfCert, localNet.bootstrap.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: localNet.bootstrap.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = true;

  const friendOwner = generateIdentity('friend-host');
  const friendNet = createPrivateNetwork('Friend relay', friendOwner).bootstrap;
  rememberAgentNetSharingGuest({
    v: 2, kind: 'provider-share', resourceId: 'friend-provider-share',
    server: 'https://friend.example.test', networkId: friendNet.networkId,
    rootPublicKey: friendNet.rootPublicKey, hostDeviceId: friendOwner.deviceId, region: 'global',
  }, 'friend-member-1');
  rememberAgentNetSharingGuest({
    v: 2, kind: 'shared-task', resourceId: 'friend-shared-task',
    server: 'https://friend.example.test', networkId: friendNet.networkId,
    rootPublicKey: friendNet.rootPublicKey, hostDeviceId: friendOwner.deviceId, region: 'global',
  }, 'friend-task-member-1');

  const friendProviderRow = {
    shareId: 'friend-provider-share', memberId: 'friend-member-1', providerId: 'claude', providerLabel: 'Friend Claude',
    hostDeviceId: friendOwner.deviceId, deviceName: 'Friend Mac',
    owner: { displayName: 'Friend', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true,
  };
  const legacyProviderRow = {
    shareId: 'official-provider-share', memberId: 'official-member-1', providerId: 'openai', providerLabel: 'Official OpenAI',
    hostDeviceId: 'official-host', deviceName: 'Official Mac',
    owner: { displayName: 'Colleague', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true,
  };
  const localOwnedProviderRow = {
    shareId: 'local-relay-owned-share', providerId: 'claude', providerLabel: 'Local Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };
  const friendTaskRow = {
    sharedTaskId: 'friend-shared-task', sessionId: 'sess-friend-1', title: 'Friend Task', hostDeviceId: friendOwner.deviceId,
    ownerAccountId: 'account-friend', role: 'guest', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const legacyTaskRow = {
    sharedTaskId: 'official-shared-task', sessionId: 'sess-official-1', title: 'Official Task', hostDeviceId: 'official-host',
    ownerAccountId: 'account-colleague', role: 'guest', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const localOwnedTaskRow = {
    sharedTaskId: 'local-relay-owned-task', sessionId: 'sess-local-1', title: 'Local Task', hostDeviceId: 'self-device',
    ownerAccountId: agentNetSharingSubject('account-owner-a', 'global', 'global'), role: 'host', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const guestIdentity = generateIdentity('guest-device');
  const execExpiresAt = Date.now() + 60_000;
  const checkGeneration = '11111111-1111-4111-8111-111111111111';
  const checkBase = createDelegation(peerOwner, localNet.bootstrap.ownerCertificate, {
    kind: 'provider-share',
    resourceId: 'local-relay-unpinned-exec',
    guest: guestIdentity,
    scope: { memberId: 'exec-member', guestSubject: 'guest:subject', memberVersion: 1 },
  });
  const checkPlain = { ...checkBase, executors: [{ generation: checkGeneration, expiresAt: execExpiresAt, certificate: selfCert }] };
  const checkSigned: Delegation = { ...checkPlain, signature: signature(peerOwner.signingPrivateKey, delegationPayload(checkPlain)) };
  const execGeneration = '22222222-2222-4222-8222-222222222222';
  const proofBase = createDelegation(peerOwner, localNet.bootstrap.ownerCertificate, {
    kind: 'provider-share',
    resourceId: 'local-relay-proof-share',
    guest: guestIdentity,
    scope: { memberId: 'proof-member', guestSubject: 'guest:subject', memberVersion: 1 },
  });
  const proofPlain = { ...proofBase, executors: [{ generation: execGeneration, expiresAt: execExpiresAt, certificate: selfCert }] };
  const execProof: Delegation = { ...proofPlain, signature: signature(peerOwner.signingPrivateKey, delegationPayload(proofPlain)) };

  state.card.mockImplementation(async (path: string) => {
    if (path === '/api/device-link/provider-shares/received') return { shares: [legacyProviderRow] };
    if (path === '/api/device-link/provider-shares') return { shares: [] };
    if (path === '/api/device-link/shared-tasks') return { sharedTasks: [legacyTaskRow] };
    return unitIdentityCard();
  });
  state.http.mockImplementation(async (url: string) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === 'friend.example.test') {
      if (parsed.pathname.endsWith('/provider-shares/received')) return Response.json({ shares: [friendProviderRow] });
      if (parsed.pathname.endsWith('/shared-tasks')) return Response.json({ sharedTasks: [friendTaskRow] });
    }
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname.endsWith('/provider-shares/received')) return Response.json({ shares: [] });
      if (parsed.pathname.endsWith('/provider-shares')) return Response.json({ shares: [localOwnedProviderRow] });
      if (parsed.pathname.endsWith('/shared-tasks')) return Response.json({ sharedTasks: [localOwnedTaskRow] });
      if (parsed.pathname.endsWith('/provider-shares/delegations/check')) {
        return Response.json({
          active: true,
          ownerDeviceId: peerOwner.deviceId,
          generation: checkGeneration,
          expiresAt: execExpiresAt,
          delegation: checkSigned,
          executorCertificate: selfCert,
        });
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const received = await providerShareApi.listReceived();
  expect(received.map(row => row.shareId)).toEqual(expect.arrayContaining(['friend-provider-share', 'official-provider-share']));

  const owned = await providerShareApi.listOwned();
  expect(owned.map(row => row.shareId)).toContain('local-relay-owned-share');
  expect(agentNetSharingRoute('provider-share', 'local-relay-owned-share')?.server).toBe('http://127.0.0.1:3348');

  forgetSharedTaskList();
  const tasks = await sharedTaskApi.list();
  expect(tasks.map(row => row.sharedTaskId)).toEqual(expect.arrayContaining([
    'friend-shared-task', 'official-shared-task', 'local-relay-owned-task',
  ]));
  expect(agentNetSharingRoute('shared-task', 'local-relay-owned-task')?.server).toBe('http://127.0.0.1:3348');

  const source = newProviderShareSource();
  expect(reachableProviderShareSources()).toContain(source);
  expect(providerShareSourceConfirmed(source, key => owned.authorityConfirmed?.(key) === true)).toBe(true);

  const executorInput = {
    shareId: 'local-relay-unpinned-exec',
    memberId: 'exec-member',
    guestDeviceId: 'guest-device',
    executorDeviceId: 'self-device',
  };
  const checked = await checkAgentNetProviderExecutor(executorInput);
  expect(checked?.active).toBe(true);
  expect(agentNetSharingRoute('provider-share', executorInput.shareId)).toMatchObject({
    server: 'http://127.0.0.1:3348',
    hostDeviceId: peerOwner.deviceId,
  });
  const checkGuestPeer = providerShareGuestPeer(executorInput.shareId, executorInput.memberId, executorInput.guestDeviceId);
  state.scopedTarget.mockReturnValue({ relayId: 'guest-relay-check', transportKey: guestIdentity.transportKey, delegation: checkSigned });
  const checkMediaTarget = agentNetSharingMediaTarget(checkGuestPeer);
  expect(checkMediaTarget?.api).toBe(state.api);
  expect(agentNetSharingMediaClient(checkMediaTarget!.slot, localNet.bootstrap.networkId, checkGuestPeer)).toBe(state.api);

  state.scopedTarget.mockReturnValue({ relayId: 'guest-relay-proof', transportKey: guestIdentity.transportKey, delegation: execProof });
  const proofInput = {
    shareId: 'local-relay-proof-share',
    memberId: 'proof-member',
    guestDeviceId: 'guest-device',
    executorDeviceId: 'self-device',
  };
  expect(agentNetProviderExecutorProof(proofInput, execGeneration)?.active).toBe(true);
  expect(agentNetSharingRoute('provider-share', proofInput.shareId)).toMatchObject({
    server: 'http://127.0.0.1:3348',
    hostDeviceId: peerOwner.deviceId,
  });
  const proofGuestPeer = providerShareGuestPeer(proofInput.shareId, proofInput.memberId, proofInput.guestDeviceId);
  const proofMediaTarget = agentNetSharingMediaTarget(proofGuestPeer);
  expect(proofMediaTarget?.api).toBe(state.api);
  expect(agentNetSharingMediaClient(proofMediaTarget!.slot, localNet.bootstrap.networkId, proofGuestPeer)).toBe(state.api);
  expect(() => agentNetSharingInvitation('provider-share', proofInput.shareId, 'Q'.repeat(43), 'cindy'))
    .toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  state.scopedTarget.mockReturnValue(undefined);
  expect(waitAgentNetProviderExecutorProof({ ...proofInput, shareId: 'unpinned-unknown-share' }, execGeneration)).toBeNull();

  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
    expect(cipher).not.toContain('localhost');
    expect(cipher).not.toContain('local-relay-owned-task');
    expect(cipher).not.toContain('local-relay-owned-share');
    expect(cipher).not.toContain('local-relay-unpinned-exec');
    expect(cipher).not.toContain('local-relay-proof-share');
  }

  await expect(providerShareApi.createLink({
    providerId: 'claude', providerLabel: 'Claude', deviceName: 'Cindy',
  })).rejects.toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  await expect(sharedTaskApi.create('sess-local-only', 'Local Task'))
    .rejects.toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  expect(() => selectedAgentNetSharingRoute('provider-share')).toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  expect(() => selectedAgentNetSharingRoute('shared-task')).toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
});
it('keeps memory-only routes for locally listed shares so follow-up reads stay on the local relay without persisting loopback URLs', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = false;
  state.onlyEncrypted = true;

  const ownerSubject = agentNetSharingSubject('account-owner-a', 'global', 'global');
  const linkId = 'e'.repeat(64);
  let listedTasks = [{
    sharedTaskId: 'local-ephemeral-task', sessionId: 'sess-ephemeral-1', title: 'Local Ephemeral Task', hostDeviceId: 'self-device',
    ownerAccountId: ownerSubject, role: 'host', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  }];
  let listedShares = [{
    shareId: 'local-ephemeral-share', providerId: 'claude', providerLabel: 'Local Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], members: [],
    links: [{ linkId, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }],
  }];
  const inviteCalls: string[] = [];
  const legacyCalls: string[] = [];

  state.card.mockImplementation(async (path: string) => {
    if (path === '/api/device-link/shared-tasks') return { sharedTasks: [] };
    if (path === '/api/device-link/provider-shares') return { shares: [] };
    if (path !== '/api/me/identity-card') legacyCalls.push(path);
    return unitIdentityCard();
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname.endsWith('/shared-tasks') && (!init?.method || init.method === 'GET')) {
        return Response.json({ sharedTasks: listedTasks });
      }
      if (parsed.pathname.endsWith('/shared-tasks/local-ephemeral-task') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sharedTaskId: 'local-ephemeral-task', sessionId: 'sess-ephemeral-1', title: 'Local Ephemeral Task',
          ownerAccountId: ownerSubject, hostDeviceId: 'self-device', status: 'active', revision: 1, guests: [],
        });
      }
      if (parsed.pathname.endsWith('/shared-tasks/local-ephemeral-task/invites') && init?.method === 'POST') {
        inviteCalls.push(String(url));
        return Response.json({ sharedTaskId: 'local-ephemeral-task', invitation: 'Q'.repeat(43) });
      }
      if (parsed.pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
        return Response.json({ shares: listedShares });
      }
      if (parsed.pathname.endsWith(`/provider-shares/links/${linkId}/revoke`) && init?.method === 'POST') {
        return Response.json({ linkId, status: 'withdrawn' });
      }
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  forgetSharedTaskList();
  const tasks = await sharedTaskApi.list();
  expect(tasks.map(row => row.sharedTaskId)).toEqual(['local-ephemeral-task']);

  const detailEncryptedOnly = await sharedTaskApi.get('local-ephemeral-task');
  expect(detailEncryptedOnly.sharedTaskId).toBe('local-ephemeral-task');
  expect(detailEncryptedOnly.title).toBe('Local Ephemeral Task');

  state.allowLegacy = true;
  const detailLegacyAllowed = await sharedTaskApi.get('local-ephemeral-task');
  expect(detailLegacyAllowed.sharedTaskId).toBe('local-ephemeral-task');
  expect(legacyCalls).toEqual([]);

  await expect(sharedTaskApi.invite('local-ephemeral-task')).rejects.toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');
  expect(inviteCalls).toEqual([]);
  expect(() => agentNetSharingInvitation('shared-task', 'local-ephemeral-task', 'Q'.repeat(43), 'cindy'))
    .toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');

  const owned = await providerShareApi.listOwned();
  expect(owned.map(row => row.shareId)).toEqual(['local-ephemeral-share']);
  expect(ownedProviderShareSource('local-ephemeral-share')).toBe(newProviderShareSource());
  expect(providerShareHiddenByEncryptedOnly('local-ephemeral-share')).toBe(false);
  expect(isAgentNetProviderShare('local-ephemeral-share')).toBe(true);
  await providerShareApi.revokeLink(linkId);
  expect(() => agentNetSharingInvitation('provider-share', 'local-ephemeral-share', 'Q'.repeat(43), 'cindy'))
    .toThrow('AGENT_NET_PUBLIC_SHARING_URL_REQUIRED');

  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
    expect(cipher).not.toContain('localhost');
    expect(cipher).not.toContain('local-ephemeral-task');
    expect(cipher).not.toContain('local-ephemeral-share');
  }

  listedTasks = [];
  listedShares = [];
  forgetSharedTaskList();
  await sharedTaskApi.list();
  expect(agentNetSharingRoute('shared-task', 'local-ephemeral-task')).toBeNull();
  await providerShareApi.listOwned();
  expect(agentNetSharingRoute('provider-share', 'local-ephemeral-share')).toBeNull();

  listedTasks = [{
    sharedTaskId: 'local-ephemeral-task', sessionId: 'sess-ephemeral-1', title: 'Local Ephemeral Task', hostDeviceId: 'self-device',
    ownerAccountId: ownerSubject, role: 'host', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  }];
  forgetSharedTaskList();
  await sharedTaskApi.list();
  expect(agentNetSharingRoute('shared-task', 'local-ephemeral-task')?.server).toBe('http://127.0.0.1:3348');

  state.config.host.externalUrl = 'https://home.example.test';
  forgetSharedTaskList();
  await sharedTaskApi.list();
  expect(agentNetSharingRoute('shared-task', 'local-ephemeral-task')?.server).toBe('https://home.example.test');
  const invited = await sharedTaskApi.invite('local-ephemeral-task');
  expect(parseAgentNetSharingInvitation(invited.invitationLink, 'shared-task')?.server).toBe('https://home.example.test');
  expect(inviteCalls).toHaveLength(1);
  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
  }
});
it('resolves encrypted-media clients and captures outgoing boundary close for ephemeral loopback host tasks', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = false;

  const ownerSubject = agentNetSharingSubject('account-owner-a', 'global', 'global');
  const closeCalls: string[] = [];
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname.endsWith('/shared-tasks') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sharedTasks: [{
            sharedTaskId: 'local-media-and-close-task', sessionId: 'sess-media-1', title: 'Local Media Task', hostDeviceId: 'self-device',
            ownerAccountId: ownerSubject, role: 'host', status: 'active', revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
          }],
        });
      }
      if (parsed.pathname.endsWith('/shared-tasks/local-media-and-close-task/close') && init?.method === 'POST') {
        closeCalls.push(String(url));
        return Response.json({ sharedTaskId: 'local-media-and-close-task', status: 'closed' });
      }
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  forgetSharedTaskList();
  await sharedTaskApi.list();

  const guest = generateIdentity('guest-media-device');
  const guestPeer = sharedTaskGuestPeer('local-media-and-close-task', 'guest-member-1', guest.deviceId);
  const delegation = createDelegation(old.identity, old.certificate, {
    kind: 'shared-task',
    resourceId: 'local-media-and-close-task',
    guest,
    scope: { memberId: 'guest-member-1', guestSubject: 'guest:subject', memberVersion: 1 },
  });
  state.scopedTarget.mockReturnValue({ relayId: 'guest-relay-id', transportKey: guest.transportKey, delegation });

  const target = agentNetSharingMediaTarget(guestPeer);
  expect(target?.api).toBe(state.api);
  const mediaClient = agentNetSharingMediaClient(target!.slot, old.certificate.networkId, guestPeer, 'local-media-and-close-task');
  expect(mediaClient).toBe(state.api);
  expect(() => agentNetSharingMediaClient(target!.slot, old.certificate.networkId, guestPeer, 'other-task'))
    .toThrow('AGENT_NET_MEDIA_SCOPE_MISMATCH');

  state.pending = true;
  const close = captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test');
  state.key = 'owner-b';
  stopAgentNetSharing();
  await expect(close('local-media-and-close-task')).resolves.toMatchObject({ status: 'closed' });
  expect(closeCalls).toEqual(['http://127.0.0.1:3348/api/agent-net/sharing/shared-tasks/local-media-and-close-task/close']);

  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
    expect(cipher).not.toContain('localhost');
    expect(cipher).not.toContain('local-media-and-close-task');
  }
});
it('migrates loopback provider-share list cache without route conflicts when publishing an external URL even across relay restart', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = false;

  const ownedRow = {
    shareId: 'local-upgrade-share', providerId: 'claude', providerLabel: 'Local Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1' && parsed.pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
      return Response.json({ shares: [ownedRow] });
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  const beforePublish = await providerShareApi.listOwned();
  expect(beforePublish.map(row => row.shareId)).toEqual(['local-upgrade-share']);
  expect(agentNetSharingRoute('provider-share', 'local-upgrade-share')?.server).toBe('http://127.0.0.1:3348');

  stopAgentNetSharing();
  state.config.host.externalUrl = 'https://published.example.test';
  const afterRestartPublish = await providerShareApi.listOwned();
  expect(afterRestartPublish.map(row => row.shareId)).toEqual(['local-upgrade-share']);
  expect(agentNetSharingRoute('provider-share', 'local-upgrade-share')?.server).toBe('https://published.example.test');
  expect(providerShareSourceConfirmed(newProviderShareSource(), key => afterRestartPublish.authorityConfirmed?.(key) === true)).toBe(true);

  state.config.host.externalUrl = 'https://republished.example.test';
  const afterRepublish = await providerShareApi.listOwned();
  expect(afterRepublish.map(row => row.shareId)).toEqual(['local-upgrade-share']);
  expect(agentNetSharingRoute('provider-share', 'local-upgrade-share')?.server).toBe('https://republished.example.test');
  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
  }
});
it('marks ephemeral loopback host tasks unavailable when the local relay transiently fails alongside an empty legacy list', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = true;

  const ownerSubject = agentNetSharingSubject('account-owner-a', 'global', 'global');
  let localMode: 'ok' | 'outage' | 'incomplete' | 'empty' = 'ok';
  state.card.mockImplementation(async (path: string) => {
    if (path === '/api/device-link/shared-tasks') return { sharedTasks: [] };
    return unitIdentityCard();
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1' && parsed.pathname.endsWith('/shared-tasks') && (!init?.method || init.method === 'GET')) {
      if (localMode === 'outage') return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 });
      if (localMode === 'incomplete') return Response.json({ sharedTasks: [], authorityIncomplete: true });
      if (localMode === 'empty') return Response.json({ sharedTasks: [] });
      return Response.json({
        sharedTasks: [{
          sharedTaskId: 'local-transient-task', sessionId: 'sess-transient-1', title: 'Local Transient Task', hostDeviceId: 'self-device',
          ownerAccountId: ownerSubject, role: 'host', status: 'active', revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        }],
      });
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  forgetSharedTaskList();
  const initial = await sharedTaskApi.list();
  expect(initial.map(row => row.sharedTaskId)).toEqual(['local-transient-task']);
  expect(agentNetSharingRoute('shared-task', 'local-transient-task')?.server).toBe('http://127.0.0.1:3348');

  localMode = 'outage';
  forgetSharedTaskList();
  const duringOutage = await sharedTaskApi.list() as SharedTaskListing;
  expect(duringOutage.authorityIncomplete).toBe(true);
  expect(duringOutage.unavailableSharedTaskIds).toContain('local-transient-task');

  localMode = 'incomplete';
  forgetSharedTaskList();
  const duringIncomplete = await sharedTaskApi.list() as SharedTaskListing;
  expect(duringIncomplete.authorityIncomplete).toBe(true);
  expect(duringIncomplete.unavailableSharedTaskIds).toContain('local-transient-task');
  expect(agentNetSharingRoute('shared-task', 'local-transient-task')?.server).toBe('http://127.0.0.1:3348');

  state.journal = [];
  stopAgentNetSharing();
  localMode = 'outage';
  forgetSharedTaskList();
  const afterRestartNoJournalOutage = await sharedTaskApi.list() as SharedTaskListing;
  expect(afterRestartNoJournalOutage.authorityIncomplete).toBe(true);
  expect(afterRestartNoJournalOutage.unavailableSharedTaskIds).toContain('local-transient-task');

  state.journal = [{ sharedTaskId: 'local-transient-task' }];
  stopAgentNetSharing();
  localMode = 'outage';
  forgetSharedTaskList();
  const afterRestartOutage = await sharedTaskApi.list() as SharedTaskListing;
  expect(afterRestartOutage.authorityIncomplete).toBe(true);
  expect(afterRestartOutage.unavailableSharedTaskIds).toContain('local-transient-task');

  state.generation++;
  stopAgentNetSharing();
  state.journal = [{ sharedTaskId: 'cold-restored-local-task' }];
  forgetSharedTaskList();
  const afterColdRestartOutage = await sharedTaskApi.list() as SharedTaskListing;
  expect(afterColdRestartOutage.authorityIncomplete).toBe(true);
  expect(afterColdRestartOutage.unavailableSharedTaskIds).toContain('cold-restored-local-task');

  localMode = 'incomplete';
  forgetSharedTaskList();
  const afterColdRestartIncomplete = await sharedTaskApi.list() as SharedTaskListing;
  expect(afterColdRestartIncomplete.authorityIncomplete).toBe(true);
  expect(afterColdRestartIncomplete.unavailableSharedTaskIds).toContain('cold-restored-local-task');

  localMode = 'empty';
  forgetSharedTaskList();
  const afterCompleteEmpty = await sharedTaskApi.list() as SharedTaskListing;
  expect(afterCompleteEmpty.authorityIncomplete).not.toBe(true);
  expect(afterCompleteEmpty.unavailableSharedTaskIds ?? []).not.toContain('cold-restored-local-task');

  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
    expect(cipher).not.toContain('localhost');
    expect(cipher).not.toContain('local-transient-task');
  }
});
it('promotes ephemeral shared-task routes instead of deleting them when a public or LAN address appears during a provider read', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: true, port: 3348, externalUrl: null } };
  state.allowLegacy = false;

  const ownerSubject = agentNetSharingSubject('account-owner-a', 'global', 'global');
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1') {
      if (parsed.pathname.endsWith('/shared-tasks') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sharedTasks: [{
            sharedTaskId: 'local-promoted-task', sessionId: 'sess-promoted-1', title: 'Local Promoted Task', hostDeviceId: 'self-device',
            ownerAccountId: ownerSubject, role: 'host', status: 'active', revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
          }],
        });
      }
      if (parsed.pathname.endsWith('/shared-tasks/local-promoted-task') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          sharedTaskId: 'local-promoted-task', sessionId: 'sess-promoted-1', title: 'Local Promoted Task',
          ownerAccountId: ownerSubject, hostDeviceId: 'self-device', status: 'active', revision: 1, guests: [],
        });
      }
      if (parsed.pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
        return Response.json({ shares: [] });
      }
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  const interfacesSpy = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
  try {
    forgetSharedTaskList();
    await sharedTaskApi.list();
    expect(agentNetSharingRoute('shared-task', 'local-promoted-task')?.server).toBe('http://127.0.0.1:3348');

    interfacesSpy.mockReturnValue({
      en0: [{
        address: '192.168.1.20',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '192.168.1.20/24',
      }],
    });
    await providerShareApi.listOwned();

    expect(agentNetSharingRoute('shared-task', 'local-promoted-task')?.server).toBe('http://192.168.1.20:3348');
    const detail = await sharedTaskApi.get('local-promoted-task');
    expect(detail.sharedTaskId).toBe('local-promoted-task');
    expect(detail.title).toBe('Local Promoted Task');
    for (const cipher of state.files.values()) {
      expect(cipher).not.toContain('127.0.0.1');
      expect(cipher).not.toContain('localhost');
    }
  } finally {
    interfacesSpy.mockRestore();
  }
});
it.each([true, false])('clears nonpersistent loopback list caches when switching away so healthy shares keep complete authority (stopFirst: %s)', async (stopFirst) => {
  const localIdentity = state.api.identity;
  const localNet = createPrivateNetwork('Loopback relay', localIdentity).bootstrap;
  const loopbackClient = new AgentNetClient('http://127.0.0.1:3348', localIdentity, localNet.ownerCertificate, localNet.rootPublicKey, undefined, { fetch: state.http });
  const targetNet = createPrivateNetwork('Target relay', localIdentity).bootstrap;
  const targetClient = new AgentNetClient('https://target.example.test', localIdentity, targetNet.ownerCertificate, targetNet.rootPublicKey, undefined, { fetch: state.http });

  state.api = loopbackClient;
  state.relay = { relayId: localNet.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: null } };
  state.allowLegacy = true;

  const loopbackOwnedRow = {
    shareId: 'loopback-only-share', providerId: 'claude', providerLabel: 'Loopback Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };
  const legacyOwnedRow = {
    shareId: 'official-legacy-share', providerId: 'openai', providerLabel: 'Legacy OpenAI', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };
  const targetOwnedRow = {
    shareId: 'target-agent-net-share', providerId: 'claude', providerLabel: 'Target Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };

  state.card.mockImplementation(async (path: string) => {
    if (path === '/api/device-link/provider-shares') return { shares: [legacyOwnedRow] };
    return unitIdentityCard();
  });
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1' && parsed.pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
      return Response.json({ shares: [loopbackOwnedRow] });
    }
    if (parsed.hostname === 'target.example.test' && parsed.pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
      return Response.json({ shares: [targetOwnedRow] });
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });

  const onLoopback = await providerShareApi.listOwned();
  expect(onLoopback.map(row => row.shareId)).toEqual(expect.arrayContaining(['loopback-only-share', 'official-legacy-share']));
  expect(onLoopback.authorityIncomplete).toBeUndefined();

  if (stopFirst) stopAgentNetSharing();
  state.relay = stopFirst ? null : { relayId: targetNet.networkId.slice('private:'.length) };
  state.config = { active: stopFirst ? null : { origin: 'join' }, host: { enabled: false, listenAll: false, port: 3348, externalUrl: null } };
  state.api = targetClient;
  state.selection = stopFirst ? 'official' : 'other-relay';

  const afterSwitch = await providerShareApi.listOwned();
  expect(afterSwitch.map(row => row.shareId)).toEqual(expect.arrayContaining(['target-agent-net-share', 'official-legacy-share']));
  expect(afterSwitch.map(row => row.shareId)).not.toContain('loopback-only-share');
  expect(afterSwitch.authorityIncomplete).toBeUndefined();
});
it('avoids duplicate origin conflicts when a previously published local relay clears its external address', async () => {
  const old = state.api;
  state.api = new AgentNetClient('http://127.0.0.1:3348', old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.relay = { relayId: old.certificate.networkId.slice('private:'.length) };
  state.config = { active: { origin: 'host' }, host: { enabled: true, listenAll: false, port: 3348, externalUrl: 'https://home.example.test' } };

  const publishedProviderRoute = selectedAgentNetSharingRoute('provider-share')!;
  rememberAgentNetSharingService(publishedProviderRoute);
  rememberAgentNetSharingHost('provider-share', 'published-local-share', publishedProviderRoute);
  const publishedTaskRoute = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'published-local-task', publishedTaskRoute);

  state.config.host.externalUrl = null;
  const ownedRow = {
    shareId: 'published-local-share', providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00.000Z', requests: [], links: [], members: [],
  };
  const taskRow = {
    sharedTaskId: 'published-local-task', sessionId: 'sess-published-1', title: 'Published Local Task', hostDeviceId: 'self-device',
    ownerAccountId: agentNetSharingSubject('account-owner-a', 'global', 'global'), role: 'host', status: 'active', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  let providerListHits = 0;
  let taskListHits = 0;
  state.http.mockImplementation(async (url: string) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (parsed.hostname === '127.0.0.1' && parsed.pathname.endsWith('/provider-shares')) {
      providerListHits++;
      return Response.json({ shares: [ownedRow] });
    }
    if (parsed.hostname === '127.0.0.1' && parsed.pathname.endsWith('/shared-tasks')) {
      taskListHits++;
      return Response.json({ sharedTasks: [taskRow] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const owned = await providerShareApi.listOwned();
  expect(owned.map(row => row.shareId)).toEqual(['published-local-share']);
  expect(providerListHits).toBe(1);

  forgetSharedTaskList();
  const tasks = await sharedTaskApi.list();
  expect(tasks.map(row => row.sharedTaskId)).toEqual(['published-local-task']);
  expect(taskListHits).toBe(1);
  expect(agentNetSharingRoute('provider-share', 'published-local-share')?.server).toBe('https://home.example.test');
  expect(agentNetSharingRoute('shared-task', 'published-local-task')?.server).toBe('https://home.example.test');
  for (const cipher of state.files.values()) {
    expect(cipher).not.toContain('127.0.0.1');
  }
});
it('keeps a provider application, approval, transport identity and leave on its invited private root', async () => {
  const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId: 'private-provider', invitation: 'Q'.repeat(43),
    networkId: state.api.certificate.networkId, rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const link = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  const resolved = resolveAgentNetProviderShareLink(link)!;
  state.http.mockResolvedValueOnce(Response.json({ shareId: receipt.resourceId, providerId: 'claude', providerLabel: 'Remote', deviceName: 'Owner',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, state: 'unused', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  await resolved.api.preview(resolved.invitation);
  state.http.mockResolvedValueOnce(Response.json({ requestId: 'private-request', status: 'pending', pairingCode: '1234', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  await providerShareApi.sendRequest(receipt.invitation, 'unit-display-card');
  state.http.mockResolvedValueOnce(Response.json({ requestId: 'private-request', status: 'approved', pairingCode: '1234',
    expiresAt: new Date(Date.now() + 60_000).toISOString(), shareId: receipt.resourceId, memberId: 'private-member' }));
  await providerShareApi.getRequest('private-request');
  const admitted = agentNetSharingRoute('provider-share', receipt.resourceId)!;
  expect(admitted.memberId).toBe('private-member'); expect(admitted.seed).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(parseAgentNetSharingInvitation(providerShareLinkFor(receipt.invitation))?.receipt).toEqual(receipt);
  state.http.mockResolvedValueOnce(Response.json({})); await providerShareApi.leave('private-member');
  expect(agentNetSharingRoute('provider-share', receipt.resourceId)?.retired).toBe(true);
  for (const [url, init] of state.http.mock.calls) {
    expect(url.startsWith('https://friend.example.test/api/agent-net/sharing/provider-shares')).toBe(true);
    expect(new Headers(init.headers).get('authorization')).toMatch(/^AgentNetIdentity /);
  }
  expect(state.card.mock.calls.every(([, opts]) => opts.body.audience === 'cindy-agent-net-sharing')).toBe(true);
});

it('registers the guest route immediately when direct-join sendRequest returns approved without getRequest', async () => {
  const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId: 'direct-private-provider', invitation: 'R'.repeat(43),
    networkId: state.api.certificate.networkId, rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const link = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  const resolved = resolveAgentNetProviderShareLink(link)!;
  state.http.mockResolvedValueOnce(Response.json({ shareId: receipt.resourceId, providerId: 'claude', providerLabel: 'Remote', deviceName: 'Owner',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, state: 'unused', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
  await resolved.api.preview(resolved.invitation);
  state.http.mockResolvedValueOnce(Response.json({
    requestId: 'direct-request', status: 'approved', pairingCode: '0000',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shareId: receipt.resourceId, memberId: 'direct-member',
  }));
  const joined = await providerShareApi.sendRequest(receipt.invitation, 'unit-display-card');
  expect(joined.status).toBe('approved');
  const admitted = agentNetSharingRoute('provider-share', receipt.resourceId)!;
  expect(admitted.memberId).toBe('direct-member');
  expect(admitted.seed).toMatch(/^[A-Za-z0-9_-]{43}$/);
  state.http.mockResolvedValueOnce(Response.json({}));
  await providerShareApi.leave('direct-member');
  expect(agentNetSharingRoute('provider-share', receipt.resourceId)?.retired).toBe(true);
});

it('indexes unused link ids from listOwned so revokeLink routes to the private relay', async () => {
  const linkId = 'd'.repeat(64);
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/provider-shares') && (!init?.method || init.method === 'GET')) {
      return Response.json({
        shares: [{
          shareId: 'private-host-share',
          providerId: 'claude',
          providerLabel: 'Claude',
          hostDeviceId: 'self-device',
          createdAt: '2026-10-01T00:00:00.000Z',
          requests: [],
          members: [],
          links: [{ linkId, createdAt: '2026-10-01T00:00:00.000Z', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }],
        }],
      });
    }
    if (pathname.endsWith(`/provider-shares/links/${linkId}/revoke`) && init?.method === 'POST') {
      return Response.json({ linkId, status: 'withdrawn' });
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
  });
  const owned = await providerShareApi.listOwned();
  expect(owned[0]?.links?.map(item => item.linkId)).toEqual([linkId]);
  await providerShareApi.revokeLink(linkId);
  expect(state.http.mock.calls.some(([url]) => String(url).endsWith(`/provider-shares/links/${linkId}/revoke`))).toBe(true);
});

it.each([false, true])('waits for Retry-After in received lists (healthy second origin: %s)', async (partial) => {
  const current = state.api;
  state.api = new AgentNetClient(current.base, current.identity, current.certificate, current.rootPublicKey, undefined, { fetch: state.http });
  if (partial) {
    rememberAgentNetSharingService({ ...selectedAgentNetSharingRoute('provider-share')!,
      server: 'https://friend.example.test', networkId: 'private:friend' });
  }
  const startedAt = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  const healthyShare = {
    shareId: 'healthy-share', memberId: 'healthy-member', providerId: 'claude', providerLabel: 'Remote',
    hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true,
  };
  let restrictedReads = 0, healthyReads = 0;
  state.http.mockImplementation(async (url: string) => {
    const { hostname, pathname } = new URL(String(url));
    if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (hostname === 'friend.example.test') {
      healthyReads++;
      return Response.json({ shares: [healthyShare] });
    }
    restrictedReads++;
    return restrictedReads === 1
      ? new Response('Too many requests', { status: 429, headers: { 'Retry-After': '90' } })
      : Response.json({ shares: [] });
  });
  const readWhileThrottled = async () => {
    if (partial) {
      const result = await providerShareApi.listReceived();
      expect(result.authorityIncomplete).toBe(true);
      expect(result.map(share => share.shareId)).toEqual(['healthy-share']);
    } else {
      await expect(providerShareApi.listReceived()).rejects.toThrow('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    }
  };
  try {
    await readWhileThrottled();
    clock.mockReturnValue(startedAt + 61_000);
    await readWhileThrottled();
    expect(restrictedReads).toBe(1);
    expect(healthyReads).toBe(partial ? 2 : 0);
    clock.mockReturnValue(startedAt + 91_000);
    expect((await providerShareApi.listReceived()).authorityIncomplete).toBeUndefined();
    expect(restrictedReads).toBe(2);
  } finally {
    clock.mockRestore();
  }
});
function accountJoinedShare(shareId: string, memberId: string) {
  return { shareId, memberId, providerId: 'claude', providerLabel: 'Remote', hostDeviceId: 'remote-host', deviceName: 'Owner',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true };
}
function officialAccountServer(network: { networkId: string; rootPublicKey: string }, options: { memberships?: () => Response } = {}) {
  const reads: string[] = [];
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    const { origin, pathname } = new URL(String(url));
    expect(origin).toBe('https://official.example.test');
    reads.push(pathname);
    const authorization = new Headers(init?.headers).get('authorization');
    if (pathname === '/api/agent-net/info') return Response.json({ features: ['provider-share-memberships-v1'] });
    if (pathname === '/api/agent-net/sharing/provider-shares/memberships') {
      expect(authorization).toMatch(/^AgentNetAccount /);
      return options.memberships?.() ?? Response.json({ memberships: [{ shareId: 'account-share', ...network }] });
    }
    expect(pathname).toBe('/api/agent-net/sharing/provider-shares/received');
    expect(authorization).toMatch(/^AgentNetIdentity /);
    return Response.json({ shares: [accountJoinedShare('account-share', 'account-member')] });
  });
  return { count: (suffix: string) => reads.filter(pathname => pathname.endsWith(suffix)).length };
}
it('lets a computer with Agent-Net off find and keep a provider share its account joined on another computer', async () => {
  state.agentNetActive = false; state.agentNetEnabled = false; state.officialBase = 'https://official.example.test/';
  const { bootstrap } = createPrivateNetwork('Account host network', generateIdentity('remote-host'));
  const server = officialAccountServer(bootstrap);
  expect((await providerShareApi.listReceived()).map(share => share.shareId)).toEqual(['account-share']);
  expect(agentNetSharingRoute('provider-share', 'account-share')).toMatchObject({ server: 'https://official.example.test',
    networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, region: 'global', memberId: 'account-member', guest: true });
  expect((await providerShareApi.listReceived()).map(share => share.shareId)).toEqual(['account-share']);
  expect([server.count('/info'), server.count('/memberships'), server.count('/received')]).toEqual([1, 1, 2]);
  expect(state.card.mock.calls.every(([, opts]) => opts.body.audience === 'cindy-agent-net-sharing')).toBe(true);
  stopAgentNetSharing();
  expect((await providerShareApi.listReceived()).map(share => share.shareId)).toEqual(['account-share']);
  expect(server.count('/memberships')).toBe(2);
});
it('backs off a failed official membership lookup and retries it right after a network wake', async () => {
  state.agentNetActive = false; state.officialBase = 'https://official.example.test';
  const { bootstrap } = createPrivateNetwork('Account host network', generateIdentity('remote-host'));
  const startedAt = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  let unavailable = true;
  const server = officialAccountServer(bootstrap, { memberships: () => unavailable
    ? Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 }) : Response.json({ memberships: [{ shareId: 'account-share', ...bootstrap }] }) });
  try {
    await expect(providerShareApi.listReceived()).rejects.toThrow('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    clock.mockReturnValue(startedAt + 5_000);
    await expect(providerShareApi.listReceived()).rejects.toThrow('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    expect(server.count('/memberships')).toBe(1);
    unavailable = false;
    wakeAgentNetSharing();
    expect((await providerShareApi.listReceived()).map(share => share.shareId)).toEqual(['account-share']);
    expect(server.count('/memberships')).toBe(2);
  } finally {
    clock.mockRestore();
  }
});
it('remembers a provider share link this account already joined on another computer so the share can be listed here', async () => {
  const { bootstrap } = createPrivateNetwork('Account host network', generateIdentity('remote-host'));
  const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId: 'account-share', invitation: 'Q'.repeat(43),
    networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://official.example.test'))!;
  state.http.mockResolvedValueOnce(Response.json({ error: { code: 'PROVIDER_SHARE_ALREADY_MEMBER' } }, { status: 409 }));
  await expect(resolved.api.preview(resolved.invitation)).rejects.toMatchObject({ code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
  expect(agentNetSharingRoute('provider-share', 'account-share')).toMatchObject({ server: 'https://official.example.test', guest: true });
  state.agentNetActive = false;
  officialAccountServer(bootstrap);
  expect((await providerShareApi.listReceived()).map(share => share.shareId)).toEqual(['account-share']);
  expect(agentNetSharingRoute('provider-share', 'account-share')?.memberId).toBe('account-member');
});
it.each([
  { legacy: false, late: false },
  { legacy: false, late: true },
  { legacy: true, late: true },
])('forgets a successful leave from a failed origin cache (legacy=$legacy, late=$late)', async ({ legacy, late }) => {
  state.allowLegacy = legacy;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  if (!legacy) rememberAgentNetSharingService({ ...selectedAgentNetSharingRoute('provider-share')!,
    server: 'https://friend.example.test', networkId: 'private:friend' });
  const row = (shareId: string, memberId: string) => ({ shareId, memberId, providerId: 'claude', providerLabel: 'Remote',
    hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true });
  const departed = row('left-share', 'left-member'), neighbour = row('neighbour-share', 'neighbour-member');
  const healthy = row('healthy-share', 'healthy-member');
  let mode: 'live' | 'pending' | 'failed' = 'live', reads = 0;
  const response = Promise.withResolvers<{ shares: typeof departed[] }>(), started = Promise.withResolvers<void>();
  const readSource = async () => {
    reads++;
    if (mode === 'failed') throw new Error('source unavailable');
    if (mode === 'pending') { started.resolve(); return response.promise; }
    return { shares: [departed, neighbour] };
  };
  state.http.mockImplementation(async (url: string) => {
    const { hostname, pathname } = new URL(String(url));
    if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (pathname.endsWith('/leave')) return Response.json({});
    return Response.json(hostname === 'friend.example.test' ? await readSource() : { shares: [healthy] });
  });
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/received')) return readSource();
    if (path.endsWith('/leave')) return {};
    return unitIdentityCard();
  });
  await providerShareApi.listReceived();
  const neighbourSeed = agentNetSharingRoute('provider-share', 'neighbour-share')?.seed;
  let polling: ReturnType<typeof providerShareApi.listReceived> | undefined;
  try {
    if (late) { mode = 'pending'; polling = providerShareApi.listReceived(); await started.promise; }
    await providerShareApi.leave('left-member');
    mode = 'failed'; response.resolve({ shares: [departed, neighbour] });
    if (polling) expect((await polling).map(share => share.shareId)).not.toContain('left-share');
    const partial = await providerShareApi.listReceived();
    expect(partial.map(share => share.shareId).sort()).toEqual(['healthy-share', 'neighbour-share']);
    expect(partial.authorityIncomplete).toBe(true);
    expect(partial.unavailableShareIds).toContain('neighbour-share');
    if (!legacy) {
      expect(agentNetSharingRoute('provider-share', 'left-share')?.retired).toBe(true);
      expect(agentNetSharingRoute('provider-share', 'neighbour-share')).toMatchObject({ seed: neighbourSeed, retired: false });
    }
    mode = 'live';
    expect((await providerShareApi.listReceived()).map(share => share.shareId)).toContain('left-share');
    if (!legacy) expect(agentNetSharingRoute('provider-share', 'left-share')?.retired).toBe(false);
    expect(reads).toBe(late ? 4 : 3);
  } finally { response.resolve({ shares: [departed, neighbour] }); await polling; }
});
it('lists owned shares whose origin is also saved as a discovered service', async () => {
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const route = selectedAgentNetSharingRoute('provider-share')!;
  const placeholder = { ...route, kind: 'shared-task', resourceId: 'origin-discovery', hostDeviceId: 'origin-discovery' };
  const vault = { version: 2, seed: randomBytes(32).toString('base64url'),
    routes: [{ ...route, resourceId: 'owned-share', aliases: { invitations: ['a'.repeat(64)] } }], services: [placeholder] };
  state.files.set('/unit-only-vault/owner-a/sharing.enc', Buffer.from('unit-vault:' + JSON.stringify(vault)).toString('base64'));
  const share = (shareId: string) => ({ shareId, providerId: 'claude', providerLabel: 'Claude', hostDeviceId: 'self-device',
    createdAt: new Date().toISOString(), members: [], requests: [] });
  state.http.mockImplementation(async (url: string) => String(url).includes('/sharing-origins')
    ? Response.json({ origins: [] }) : Response.json({ shares: [share('owned-share'), share('second-share')] }));
  await expect(providerShareApi.listOwned()).resolves.toMatchObject([{ shareId: 'owned-share' }, { shareId: 'second-share' }]);
  expect(agentNetSharingRoute('provider-share', 'owned-share')).toMatchObject({ hostDeviceId: 'self-device', aliases: { invitations: ['a'.repeat(64)] } });
  expect(agentNetSharingRoute('provider-share', 'second-share')).toMatchObject({ hostDeviceId: 'self-device', server: route.server });
  expect(agentNetSharingRoute('provider-share', 'second-share')?.aliases?.invitations ?? []).toEqual([]);
});
async function admitPrivateGuest(resourceId: string) {
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId, invitation: 'Q'.repeat(43),
    networkId: 'private:friend', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'))!;
  const later = new Date(Date.now() + 60_000).toISOString(), owner = { displayName: 'Owner', avatarUrl: null, region: 'global' };
  const guest = { status: 'active' };
  state.http.mockImplementation(async (url: string) => {
    const { host, pathname: path } = new URL(String(url));
    if (path.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (path.endsWith('/provider-shares/preview')) return Response.json({ shareId: resourceId, providerId: 'claude', providerLabel: 'Remote',
      deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
    if (path.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'guest-request', status: 'pending', pairingCode: '1234', expiresAt: later });
    if (path.includes('/provider-shares/requests/')) return Response.json({ requestId: 'guest-request', status: 'approved', pairingCode: '1234',
      expiresAt: later, shareId: resourceId, memberId: 'guest-member' });
    if (path.includes('/sharing/transport')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    if (host !== 'friend.example.test') return Response.json({ shares: [] });
    return Response.json({ shares: [{ shareId: resourceId, memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
      hostDeviceId: 'remote-host', deviceName: 'Owner', owner, status: guest.status, hostOnline: true, hostCapable: true }] });
  });
  await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
  await providerShareApi.getRequest('guest-request');
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options), stop = bindAgentNetSharing(primary, options);
  return { primary, stop, guest, peer: providerShareHostPeer(resourceId, receipt.hostDeviceId) };
}
it('rebuilds a member connection the relay closed once the owner lists the share active again', async () => {
  const { primary, stop, guest, peer } = await admitPrivateGuest('paused-provider');
  const dead = primary.connectionFor(peer);
  expect(dead).not.toBe(primary);
  (dead as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });
  guest.status = 'paused'; await providerShareApi.listReceived();
  expect(primary.connectionFor(peer)).toBe(dead);
  guest.status = 'active'; await providerShareApi.listReceived();
  const rebuilt = primary.connectionFor(peer);
  expect(rebuilt).not.toBe(dead); expect(rebuilt).not.toBe(primary); expect(rebuilt.getConnectionIssue()).toBeNull();
  stop();
});
it('connects a joined guest admission even when this device has its own Agent-Net network off', async () => {
  state.agentNetEnabled = false;
  const { primary, stop } = await admitPrivateGuest('toggle-off-provider');
  state.http.mockClear();
  primary.start();
  await vi.waitFor(() => expect(state.http.mock.calls.some(([url]) => String(url) === 'https://friend.example.test/api/agent-net/sharing/transport')).toBe(true));
  primary.stop(); stop();
});
it('attributes a missing share to the encrypted-only switch only when it was never a V2 share', async () => {
  const { stop } = await admitPrivateGuest('v2-provider');
  state.onlyEncrypted = true;
  expect(providerShareHiddenByEncryptedOnly('legacy-provider')).toBe(true);
  expect(providerShareHiddenByEncryptedOnly('v2-provider')).toBe(false);
  state.onlyEncrypted = false;
  expect(providerShareHiddenByEncryptedOnly('legacy-provider')).toBe(false);
  stop();
});
it('sends a key-bound short-lived card to the private service and persists only via the secure vault', async () => {
  const route = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingService(route);
  state.http.mockImplementation(async (url: string, options: RequestInit) => {
    expect(url).toBe(route.server + '/api/agent-net/sharing/shared-tasks');
    const headers = new Headers(options.headers), auth = headers.get('authorization')!;
    expect(auth.startsWith('AgentNetIdentity ')).toBe(true); expect(auth.includes('Bearer')).toBe(false);
    const envelope = JSON.parse(Buffer.from(auth.slice('AgentNetIdentity '.length), 'base64url').toString());
    expect(envelope.card.endsWith('.' + UNIT_CARD_SIGNATURE)).toBe(true);
    expect(verifyRequestProof(envelope.signingKey, envelope.proof, 'POST', '/api/agent-net/sharing/shared-tasks',
      Buffer.from(String(options.body)), Date.now())).toBe(true);
    expect(headers.get('x-agent-net-authorization')?.startsWith('AgentNet ')).toBe(true);
    return Response.json({ sharedTaskId: 'created-task', revision: 1 }, { status: 201 });
  });
  await expect(requestAgentNetSharing(route, '/api/device-link/shared-tasks', { method: 'POST', body: { sessionId: 'session', title: 'Unit' } }))
    .resolves.toMatchObject({ sharedTaskId: 'created-task' });
  expect(state.card).toHaveBeenCalledWith('/api/me/identity-card', expect.objectContaining({
    body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce: expect.stringMatching(/^[a-f0-9]{64}$/) },
  }));
  expect(state.files.size).toBe(1);
  expect([...state.files.values()][0]).not.toContain(UNIT_CARD_SIGNATURE);
  expect(state.writes.every(file => file.startsWith('/unit-only-vault/owner-a/'))).toBe(true);
});
it('pins an explicit guest invitation and rejects a conflicting root before any second join', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'guest-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  state.http.mockResolvedValue(Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true }));
  const link = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  await expect(joinAgentNetSharedTask(link, 'Guest')).resolves.toMatchObject({ memberId: 'guest-member' });
  const route = agentNetSharingRoute('shared-task', receipt.resourceId)!;
  expect(route.server).toBe('https://friend.example.test'); expect(route.rootPublicKey).toBe(receipt.rootPublicKey);
  state.api = null;
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options);
  const stop = bindAgentNetSharing(primary, options);
  expect(primary.connectionFor(sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId))).not.toBe(primary);
  stop();
  const { bootstrap } = createPrivateNetwork('Other fixture', generateIdentity('different-host'));
  const conflict = buildAgentNetSharingInvitation({ ...receipt, rootPublicKey: bootstrap.rootPublicKey }, 'https://friend.example.test');
  await expect(joinAgentNetSharedTask(conflict, 'Guest')).rejects.toThrow('ROUTE_CONFLICT');
  expect(state.http).toHaveBeenCalledOnce();
});
const FRIEND_SHARING_ORIGIN = 'https://friend.example.test';

function isFriendSharingOrigin(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed?.protocol === 'https:' && parsed.origin === FRIEND_SHARING_ORIGIN;
}

it('routes fixture requests only to the exact HTTPS sharing origin', () => {
  expect(isFriendSharingOrigin(`${FRIEND_SHARING_ORIGIN}/api/device-link/shared-tasks`)).toBe(true);
  expect(isFriendSharingOrigin('https://friend.example.test:443/shared-tasks')).toBe(true);
  expect(isFriendSharingOrigin('https://friend.example.test:8443/shared-tasks')).toBe(false);
  expect(isFriendSharingOrigin('https://friend.example.test.local/shared-tasks')).toBe(false);
  expect(isFriendSharingOrigin('http://friend.example.test/shared-tasks')).toBe(false);
  expect(isFriendSharingOrigin(`blob:${FRIEND_SHARING_ORIGIN}/fixture`)).toBe(false);
  expect(isFriendSharingOrigin('/shared-tasks')).toBe(false);
});

it('does not reuse a previous guest listing after departure and readmission to the same task', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'readmitted-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'previous-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Previous', revision: 1 };
  const invitation = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  let page: Record<string, unknown> = { sharedTasks: [guestRow] };
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
    return Response.json(isFriendSharingOrigin(url) ? page : { sharedTasks: [] });
  });
  await joinAgentNetSharedTask(invitation, 'Guest');
  await expect(listAgentNetSharedTasks(vi.fn())).resolves.toMatchObject({ sharedTasks: [guestRow] });
  retireAgentNetSharingGuest('shared-task', receipt.resourceId);
  await joinAgentNetSharedTask(invitation, 'Guest');
  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(listAgentNetSharedTasks(vi.fn())).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] });
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(false);
});
it.each([
  { late: 'the previous listing', lists: true },
  { late: 'a listing without the task', lists: false },
])('ignores $late that arrives after a quick departure and readmission to the same task', async ({ lists }) => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'quick-readmit-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'previous-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Previous', revision: 1 };
  const invitation = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  let page: Record<string, unknown> = { sharedTasks: [guestRow] };
  let held: PromiseWithResolvers<Response> | null = null;
  const started = Promise.withResolvers<void>();
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
    if (!isFriendSharingOrigin(url)) return Response.json({ sharedTasks: [] });
    if (held && url.endsWith('/shared-tasks')) { const pending = held; held = null; started.resolve(); return pending.promise; }
    return Response.json(page);
  });
  const list = () => listAgentNetSharedTasks(vi.fn()) as Promise<{ sharedTasks: unknown[]; unavailableSharedTaskIds: string[] }>;
  await joinAgentNetSharedTask(invitation, 'Guest');
  await expect(list()).resolves.toMatchObject({ sharedTasks: [guestRow] });
  const response = Promise.withResolvers<Response>();
  held = response;
  const late = list();
  await started.promise;
  retireAgentNetSharingGuest('shared-task', receipt.resourceId);
  await joinAgentNetSharedTask(invitation, 'Guest');
  const readmitted = agentNetSharingRoute('shared-task', receipt.resourceId);
  expect(readmitted).toMatchObject({ memberId: 'guest-member', retired: false });
  response.resolve(Response.json({ sharedTasks: lists ? [guestRow] : [] }));
  await late;
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)).toEqual(readmitted);

  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [receipt.resourceId] });

  const current = { ...guestRow, sessionId: 'current-session', title: 'Current' };
  page = { sharedTasks: [current] };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [current] });
  page = { sharedTasks: [], authorityIncomplete: true };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [current], unavailableSharedTaskIds: [receipt.resourceId] });
  page = { sharedTasks: [] };
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [] });
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(true);
});
it('identifies only the current guest host before the origin has ever listed the joined task', async () => {
  const receipt = { v: 3 as const, kind: 'shared-task' as const, resourceId: 'new-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const invitation = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
  let incomplete = true;
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'member', status: 'joined', created: true });
    if (isFriendSharingOrigin(url)) return Response.json({ sharedTasks: [], authorityIncomplete: incomplete });
    return Response.json({ sharedTasks: [], authorityIncomplete: true, unavailableSharedTaskIds: [receipt.resourceId] });
  });
  const list = () => listAgentNetSharedTasks(vi.fn());
  await joinAgentNetSharedTask(invitation, 'Guest');
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], pendingGuestPeers: new Set([peer]) });
  incomplete = false;
  const confirmed = await list();
  expect(confirmed).not.toHaveProperty('pendingGuestPeers');
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(true);
  incomplete = true;
  await expect(list()).resolves.not.toHaveProperty('pendingGuestPeers');
  await joinAgentNetSharedTask(invitation, 'Guest');
  await expect(list()).resolves.toMatchObject({ sharedTasks: [], pendingGuestPeers: new Set([peer]) });
  retireAgentNetSharingGuest('shared-task', receipt.resourceId);
  await expect(list()).resolves.not.toHaveProperty('pendingGuestPeers');
});

it('keeps only the guest flagged unavailable by its own origin across refresh and restart', async () => {
  const row = { sharedTaskId: 'pending-task', sessionId: 'remote-session', hostDeviceId: 'remote-host',
    ownerAccountId: 'remote-owner', title: 'Pending', revision: 1 };
  const peer = sharedTaskHostPeer(row.sharedTaskId, row.hostDeviceId);
  const missing = { sharedTasks: [], unavailableSharedTaskIds: [row.sharedTaskId] };
  let page: Record<string, unknown> = missing;
  const joins = [row.sharedTaskId, 'removed-task'];
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: joins.shift(), memberId: 'member', status: 'joined', created: true });
    if (url.endsWith('/leave')) return Response.json({ memberId: 'member', status: 'left' });
    return Response.json(isFriendSharingOrigin(url) ? page : { sharedTasks: [], unavailableSharedTaskIds: ['removed-task'] });
  });
  for (const resourceId of [...joins]) {
    const invitation = buildAgentNetSharingInvitation({ v: 3, kind: 'shared-task', resourceId, invitation: randomBytes(32).toString('base64url'),
      networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: row.hostDeviceId, region: 'global' }, FRIEND_SHARING_ORIGIN);
    await sharedTaskApi.join(invitation, 'Guest');
  }
  const list = () => {
    forgetSharedTaskList();
    return executeSharedTaskAccountCommand({ action: 'list', includePendingGuests: true }, sharedTaskApi, 'account-owner-a');
  };
  const pending = await list();
  expect(agentNetSharingRoute('shared-task', 'removed-task')?.retired).toBe(true);
  expect(agentNetSharingRoute('shared-task', row.sharedTaskId)?.retired).toBe(false);
  expect(pending).toEqual({ sharedTasks: [], pendingGuestPeers: [peer] });
  page = { sharedTasks: [row] };
  await expect(list()).resolves.toEqual({ sharedTasks: [row], pendingGuestPeers: [] });
  page = missing;
  await expect(list()).resolves.toEqual({ sharedTasks: [row], pendingGuestPeers: [] });
  stopAgentNetSharing();
  await expect(list()).resolves.toEqual({ sharedTasks: [], pendingGuestPeers: [peer] });
  await sharedTaskApi.leave(row.sharedTaskId);
  await expect(list()).resolves.toEqual({ sharedTasks: [], pendingGuestPeers: [] });
  expect(agentNetSharingRoute('shared-task', row.sharedTaskId)?.retired).toBe(true);
  expect(state.http.mock.calls.filter(([url]) => url.endsWith('/join'))).toHaveLength(2);
});

it('keeps a joined guest task listed as unavailable while its origin returns an incomplete list, and retires it once a complete list omits it', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'partial-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Partial', revision: 1 };
  const hosted = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'hosted-task', { ...hosted, server: 'https://friend.example.test', networkId: receipt.networkId });
  let page: Record<string, unknown> = { sharedTasks: [guestRow] };
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
    if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) return Response.json(page);
    return Response.json({ sharedTasks: [] });
  });
  await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
  await expect(listAgentNetSharedTasks(vi.fn())).resolves.toMatchObject({ sharedTasks: [guestRow] });

  page = { sharedTasks: [], unavailableSharedTaskIds: ['elsewhere-task'], authorityIncomplete: true };
  const partial = await listAgentNetSharedTasks(vi.fn()) as { sharedTasks: unknown[]; unavailableSharedTaskIds: string[]; authorityIncomplete?: true };
  expect(partial.authorityIncomplete).toBe(true);
  expect(partial.sharedTasks).toEqual([guestRow]);
  expect(new Set(partial.unavailableSharedTaskIds)).toEqual(new Set([receipt.resourceId, 'hosted-task', 'elsewhere-task']));
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)).toMatchObject({ memberId: 'guest-member', retired: false });

  page = { sharedTasks: [guestRow] };
  const recovered = await listAgentNetSharedTasks(vi.fn()) as { sharedTasks: unknown[]; authorityIncomplete?: true };
  expect(recovered).toMatchObject({ sharedTasks: [guestRow], unavailableSharedTaskIds: [] });
  expect(recovered.authorityIncomplete).toBeUndefined();

  page = { sharedTasks: [] };
  const complete = await listAgentNetSharedTasks(vi.fn()) as { sharedTasks: unknown[]; authorityIncomplete?: true };
  expect(complete).toMatchObject({ sharedTasks: [], unavailableSharedTaskIds: [] });
  expect(complete.authorityIncomplete).toBeUndefined();
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(true);

  page = { sharedTasks: [], authorityIncomplete: true };
  const afterRetire = await listAgentNetSharedTasks(vi.fn()) as { sharedTasks: unknown[] };
  expect(afterRetire.sharedTasks).toEqual([]);
});
it('rebuilds a shared-task guest connection closed with 4410 once listed active and retires without reviving once omitted', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'revive-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Revive', revision: 1 };
  let page: Record<string, unknown> = { sharedTasks: [guestRow] };
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
    if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) return Response.json(page);
    return Response.json({ sharedTasks: [] });
  });
  await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options), stop = bindAgentNetSharing(primary, options);
  const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
  try {
    const dead = primary.connectionFor(peer);
    expect(dead).not.toBe(primary);
    (dead as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });

    page = { sharedTasks: [], authorityIncomplete: true };
    await listAgentNetSharedTasks(vi.fn());
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(false);

    page = { sharedTasks: [guestRow] };
    await listAgentNetSharedTasks(vi.fn());
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(dead);
    expect(rebuilt).not.toBe(primary);
    expect(rebuilt.getConnectionIssue()).toBeNull();

    (rebuilt as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });
    page = { sharedTasks: [] };
    await listAgentNetSharedTasks(vi.fn());
    expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(true);
    const blocked = primary.connectionFor(peer);
    expect(blocked).not.toBe(rebuilt);
    expect(blocked).not.toBe(primary);
    expect(blocked.getStatus()).toBe('stopped');
  } finally {
    stop();
  }
});
it('defers reviving a 4410 shared-task guest connection until an active server Retry-After expires', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'revive-429-task', invitation: randomBytes(32).toString('base64url'),
      networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
    const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Revive 429', revision: 1 };
    state.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
      if (url.endsWith('/sharing/transport')) return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
      if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) return Response.json({ sharedTasks: [guestRow] });
      return Response.json({ sharedTasks: [] });
    });
    await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    state.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);

    const dead = primary.connectionFor(peer);
    expect(dead).not.toBe(primary);
    dead.stop();
    (dead as unknown as { setConnectionIssue(issue: unknown): void }).setConnectionIssue({ kind: 'device-removed', closeCode: 4410, at: Date.now() });

    await vi.advanceTimersByTimeAsync(30_000);
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(160_000);
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    const rebuilt = primary.connectionFor(peer);
    expect(rebuilt).not.toBe(dead);
    expect(rebuilt).not.toBe(primary);
    expect(rebuilt.getConnectionIssue()).toBeNull();
    expect(transportCalls()).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});
it('lets a cross-account session through only where the routed client accepts that resource', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'left-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  state.http.mockResolvedValue(Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true }));
  await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options), stop = bindAgentNetSharing(primary, options);
  const host = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
  const selected = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'own-task', selected);
  rememberAgentNetSharingHost('shared-task', 'unreachable-task', { ...selected, networkId: 'private:other-relay' });
  const visitor = (task: string) => sharedTaskGuestPeer(task, 'guest-member', 'guest-device');
  expect(state.sessionRoute!(visitor('own-task'))).toBe('primary');
  expect(state.sessionRoute!(visitor('unreachable-task'))).toBeNull();
  expect(state.sessionRoute!(visitor('never-installed'))).toBe('primary');
  retireAgentNetSharingGuest('shared-task', receipt.resourceId);
  expect(primary.connectionFor(host)).not.toBe(primary);
  expect(state.sessionRoute!(host)).toBeNull();
  stop();
  expect(state.sessionRoute!(visitor('own-task'))).toBeNull();
});
it('discards a late join after an account boundary without writing into the next owner vault', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'late-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  state.http.mockImplementation(async () => {
    state.key = 'owner-b';
    return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
  });
  await expect(joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest'))
    .rejects.toThrow('OWNER_CHANGED');
  expect(state.writes.every(file => file.startsWith('/unit-only-vault/owner-a/'))).toBe(true);
  expect([...state.files.keys()].some(file => file.includes('owner-b'))).toBe(false);
});
it('closes an already-hosted task through the old owner authority while the account boundary is pending', async () => {
  const route = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'hosted-task', route);
  state.pending = true;
  const close = captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test');
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'hosted-task', status: 'closed' }));
  await expect(close('hosted-task')).resolves.toMatchObject({ status: 'closed' });
  expect(state.http.mock.calls.at(-1)?.[0]).toBe(route.server + '/api/agent-net/sharing/shared-tasks/hosted-task/close');
  expect(state.card.mock.calls.at(-1)?.[1]).toMatchObject({ token: 'unit-outgoing-access', skipAutoRefresh: true });
  stopAgentNetSharing();
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'hosted-task', status: 'closed' }));
  await expect(captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test')('hosted-task'))
    .resolves.toMatchObject({ status: 'closed' });
  expect(state.writes.every(file => file.startsWith('/unit-only-vault/owner-a/'))).toBe(true);
  const lan = { ...route, server: 'http://192.168.1.20:3348', resourceId: 'lan-task' };
  state.files.set('/unit-only-vault/owner-a/sharing.enc', Buffer.from('unit-vault:' + JSON.stringify(
    { version: 2, seed: randomBytes(32).toString('base64url'), routes: [lan] })).toString('base64'));
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'lan-task', status: 'closed' }));
  await expect(captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test')('lan-task'))
    .resolves.toMatchObject({ status: 'closed' });
  expect(state.http.mock.calls.at(-1)?.[0]).toBe(state.api.base + '/api/agent-net/sharing/shared-tasks/lan-task/close');
});
it('observes an outgoing committed create and closes it with captured credentials after the account changes', async () => {
  const route = selectedAgentNetSharingRoute('shared-task')!; rememberAgentNetSharingService(route);
  const close = captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test');
  let started!: () => void, finish!: (response: Response) => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  state.http.mockImplementationOnce(() => { started(); return new Promise<Response>(resolve => { finish = resolve; }); });
  const observed = vi.fn();
  const create = requestAgentNetSharing(route, '/api/device-link/shared-tasks', { method: 'POST',
    body: { sessionId: 'session', title: 'Unit' }, observeResponse: observed });
  const rejected = expect(create).rejects.toThrow('OWNER_CHANGED');
  await sent; state.key = 'owner-b'; stopAgentNetSharing();
  finish(Response.json({ sharedTaskId: 'late-created', revision: 1 })); await rejected;
  expect(observed).toHaveBeenCalledWith({ sharedTaskId: 'late-created', revision: 1 });
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'late-created', status: 'closed' }));
  await expect(close('late-created')).resolves.toMatchObject({ status: 'closed' });
  expect(state.http.mock.calls.at(-1)?.[0]).toBe(route.server + '/api/agent-net/sharing/shared-tasks/late-created/close');
  expect(state.card.mock.calls.at(-1)?.[1]).toMatchObject({ token: 'unit-outgoing-access',
    baseUrl: 'https://auth.example.test', skipAutoRefresh: true, skipSessionInvalidation: true });
  expect(state.writes.every(file => file.startsWith('/unit-only-vault/owner-a/'))).toBe(true);
});

it('ignores removed private relay host routes in sharing-v3.enc while keeping configured relays fail-closed and guest routes intact', async () => {
  const removedRelayId = '11111111-1111-4111-8111-111111111111';
  const configuredRelayId = '22222222-2222-4222-8222-222222222222';
  const friendRelayId = '33333333-3333-4333-8333-333333333333';
  const removedOwner = generateIdentity('self-device'), removedNet = createPrivateNetwork('Removed', removedOwner).bootstrap;
  const configuredOwner = generateIdentity('self-device'), configuredNet = createPrivateNetwork('Configured', configuredOwner).bootstrap;
  const friendOwner = generateIdentity('friend-host'), friendNet = createPrivateNetwork('Friend', friendOwner).bootstrap;
  const removedRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'removed-share',
    server: 'https://removed-relay.example.test', networkId: 'private:' + removedRelayId,
    rootPublicKey: removedNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  const removedService = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'pending-resource',
    server: 'https://removed-relay.example.test', networkId: 'private:' + removedRelayId,
    rootPublicKey: removedNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  const guestRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'friend-share',
    server: 'https://friend-relay.example.test', networkId: 'private:' + friendRelayId,
    rootPublicKey: friendNet.rootPublicKey, hostDeviceId: 'friend-host', region: 'global' as const,
    guest: true as const, memberId: 'guest-member-1', seed: randomBytes(32).toString('base64url'),
  };
  const writeV3 = (routes: unknown[], services: unknown[]) => {
    state.files.set('/unit-only-vault/owner-a/sharing-v3.enc', Buffer.from('unit-vault:' + JSON.stringify({
      version: 3, seed: randomBytes(32).toString('base64url'), routes, services,
    })).toString('base64'));
  };
  writeV3([removedRoute, guestRoute], [removedService]);
  state.config = {
    version: 2, active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  };
  state.allowLegacy = true;
  state.api = null;
  state.agentNetEnabled = false;
  const legacyShare: ProviderShareOwned = {
    shareId: 'legacy-share', providerId: 'p1', providerLabel: 'OpenAI',
    hostDeviceId: 'self-device', createdAt: '2026-12-03T00:00:00Z',
    requests: [], members: [],
  };
  state.card.mockImplementation(async (url: string) => {
    if (url.endsWith('/provider-shares')) return { shares: [legacyShare] };
    if (url.endsWith('/provider-shares/received')) return { shares: [] };
    return unitIdentityCard();
  });
  const requestedUrls: string[] = [];
  state.http.mockImplementation(async (url: string) => {
    requestedUrls.push(String(url));
    if (String(url).startsWith('https://friend-relay.example.test')) return Response.json({ shares: [] });
    throw new Error('Unexpected request to ' + String(url));
  });

  const owned = await providerShareApi.listOwned();
  expect(owned.authorityIncomplete).toBeUndefined();
  expect(owned.map(row => row.shareId)).toEqual(['legacy-share']);
  startProviderShareHost({ changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() });
  await refreshProviderShareHost('after-private-relay-removed');
  expect(getProviderShareHostCompleteSnapshot()?.map(row => row.shareId)).toEqual(['legacy-share']);

  const received = await providerShareApi.listReceived();
  expect(received.authorityIncomplete).toBeUndefined();
  expect(requestedUrls.some(url => url.startsWith('https://removed-relay.example.test'))).toBe(false);
  expect(requestedUrls.some(url => url.startsWith('https://friend-relay.example.test'))).toBe(true);

  const configuredRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'configured-share',
    server: 'https://configured-relay.example.test', networkId: 'private:' + configuredRelayId,
    rootPublicKey: configuredNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  stopAgentNetSharing();
  writeV3([removedRoute, configuredRoute, guestRoute], [removedService]);
  state.files.set('/unit-only-vault/owner-a/secrets/' + configuredRelayId + '.enc', 'encrypted-secret');
  const blocked = await providerShareApi.listOwned();
  expect(blocked.authorityIncomplete).toBe(true);
  await refreshProviderShareHost('configured-relay-unavailable');
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();

  forgetAgentNetSharingRelay(removedRelayId);
  expect(agentNetSharingRoute('provider-share', 'removed-share')).toBeNull();
  expect(agentNetSharingRoute('provider-share', 'configured-share')).not.toBeNull();
  expect(agentNetSharingRoute('provider-share', 'friend-share')).not.toBeNull();
  const persisted = JSON.parse(Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing-v3.enc')!, 'base64').toString().slice('unit-vault:'.length));
  expect(persisted.routes.map((r: { resourceId: string }) => r.resourceId)).toEqual(['configured-share', 'friend-share']);
  expect(persisted.services).toEqual([]);
});

it('backs off retryAfterMs exponentially for unqueried expected sources and resets after recovery', async () => {
  const { share } = await authorityHostFixture();
  const oldApi = state.api;
  const native = { ...share, shareId: 'native-share', members: [{ ...share.members[0], memberId: 'native-member' }] };
  state.http.mockImplementation(async (url: string) => Response.json(
    String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [native] },
  ));
  await providerShareApi.listOwned();

  state.api = null;
  const ladder: Array<number | undefined> = [];
  for (let i = 0; i < 6; i++) {
    const partial = await providerShareApi.listOwned();
    expect(partial.authorityIncomplete).toBe(true);
    ladder.push(partial.retryAfterMs);
  }
  expect(ladder).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);

  state.api = oldApi;
  const recovered = await providerShareApi.listOwned();
  expect(recovered.authorityIncomplete).toBeUndefined();

  state.api = null;
  const fresh = await providerShareApi.listOwned();
  expect(fresh.authorityIncomplete).toBe(true);
  expect(fresh.retryAfterMs).toBe(5_000);
});

it.each(['during-source-fetch', 'after-source-complete'] as const)(
  'skips a private relay forgotten mid-listOwned (%s) without crashing healthy sibling sources',
  async (timing) => {
    const { share } = await authorityHostFixture();
    const selected = selectedAgentNetSharingRoute('provider-share')!;
    const relayId = selected.networkId.slice('private:'.length);
    const nativeShare = {
      ...share, shareId: 'forgotten-relay-share',
      members: [{ ...share.members[0], memberId: 'forgotten-member' }],
    };
    rememberAgentNetSharingHost('provider-share', nativeShare.shareId, selected);

    const legacyGate = Promise.withResolvers<unknown>(), legacyStarted = Promise.withResolvers<void>();
    const nativeGate = Promise.withResolvers<Response>(), nativeStarted = Promise.withResolvers<void>();
    const nativeCompleted = Promise.withResolvers<void>();
    const unsub = onProviderShareAuthorityObservation((obs) => {
      if (obs.owned?.shares.some(row => row.shareId === nativeShare.shareId)) nativeCompleted.resolve();
    });
    state.card.mockImplementation(async (url: string) => {
      if (url.endsWith('/provider-shares')) { legacyStarted.resolve(); return legacyGate.promise; }
      return unitIdentityCard();
    });
    state.http.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
      nativeStarted.resolve();
      return nativeGate.promise;
    });

    try {
      const listed = providerShareApi.listOwned();
      await Promise.all([legacyStarted.promise, nativeStarted.promise]);
      if (timing === 'during-source-fetch') {
        forgetAgentNetSharingRelay(relayId);
        nativeGate.resolve(Response.json({ shares: [nativeShare] }));
        legacyGate.resolve({ shares: [share] });
      } else {
        nativeGate.resolve(Response.json({ shares: [nativeShare] }));
        await nativeCompleted.promise;
        forgetAgentNetSharingRelay(relayId);
        legacyGate.resolve({ shares: [share] });
      }

      const result = await listed;
      expect(result.authorityIncomplete).toBeUndefined();
      expect(result.map(row => row.shareId)).toEqual([share.shareId]);
      expect(agentNetSharingRoute('provider-share', nativeShare.shareId)).toBeNull();
    } finally {
      unsub();
    }
  },
);

it('prunes structurally valid removed private LAN HTTP host routes on cold vault load while keeping strict validation for guest and configured HTTP routes', async () => {
  const removedRelayId = '44444444-4444-4444-8444-444444444444';
  const configuredRelayId = '55555555-5555-4555-8555-555555555555';
  const friendRelayId = '66666666-6666-4666-8666-666666666666';
  const removedOwner = generateIdentity('self-device'), removedNet = createPrivateNetwork('Removed LAN', removedOwner).bootstrap;
  const configuredOwner = generateIdentity('self-device'), configuredNet = createPrivateNetwork('Configured LAN', configuredOwner).bootstrap;
  const friendOwner = generateIdentity('friend-host'), friendNet = createPrivateNetwork('Friend HTTPS', friendOwner).bootstrap;

  const removedLanRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'removed-lan-share',
    server: 'http://192.168.1.8:47820', networkId: 'private:' + removedRelayId,
    rootPublicKey: removedNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  const removedLanService = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'pending-resource',
    server: 'http://192.168.1.8:47820', networkId: 'private:' + removedRelayId,
    rootPublicKey: removedNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  const healthyGuestRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'healthy-friend-share',
    server: 'https://friend-relay.example.test', networkId: 'private:' + friendRelayId,
    rootPublicKey: friendNet.rootPublicKey, hostDeviceId: 'friend-host', region: 'global' as const,
    guest: true as const, memberId: 'guest-member-2', seed: randomBytes(32).toString('base64url'),
  };
  const writeV3 = (routes: unknown[], services: unknown[] = []) => {
    state.files.set('/unit-only-vault/owner-a/sharing-v3.enc', Buffer.from('unit-vault:' + JSON.stringify({
      version: 3, seed: randomBytes(32).toString('base64url'), routes, services,
    })).toString('base64'));
  };

  state.config = {
    version: 2, active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  };
  state.allowLegacy = true;
  state.api = null;
  state.agentNetEnabled = false;
  const legacyShare: ProviderShareOwned = {
    shareId: 'legacy-healthy-share', providerId: 'p1', providerLabel: 'OpenAI',
    hostDeviceId: 'self-device', createdAt: '2026-12-03T00:00:00Z',
    requests: [], members: [],
  };
  state.card.mockImplementation(async (url: string) => {
    if (url.endsWith('/provider-shares')) return { shares: [legacyShare] };
    if (url.endsWith('/provider-shares/received')) return { shares: [] };
    return unitIdentityCard();
  });
  const requestedUrls: string[] = [];
  state.http.mockImplementation(async (url: string) => {
    requestedUrls.push(String(url));
    if (String(url).startsWith('https://friend-relay.example.test')) return Response.json({ shares: [] });
    throw new Error('Unexpected request to ' + String(url));
  });

  writeV3([removedLanRoute, healthyGuestRoute], [removedLanService]);
  const owned = await providerShareApi.listOwned();
  expect(owned.authorityIncomplete).toBeUndefined();
  expect(owned.map(row => row.shareId)).toEqual(['legacy-healthy-share']);
  expect(agentNetSharingRoute('provider-share', 'healthy-friend-share')).not.toBeNull();
  expect(agentNetSharingRoute('provider-share', 'removed-lan-share')).toBeNull();
  startProviderShareHost({ changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() });
  await refreshProviderShareHost('cold-start-after-lan-relay-removed');
  expect(getProviderShareHostCompleteSnapshot()?.map(row => row.shareId)).toEqual(['legacy-healthy-share']);

  const received = await providerShareApi.listReceived();
  expect(received.authorityIncomplete).toBeUndefined();
  expect(requestedUrls.some(url => url.startsWith('http://192.168.1.8:47820'))).toBe(false);
  expect(requestedUrls.some(url => url.startsWith('https://friend-relay.example.test'))).toBe(true);

  forgetAgentNetSharingRelay(removedRelayId);
  const persistedAfterForget = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing-v3.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterForget.routes.map((r: { resourceId: string }) => r.resourceId)).toEqual(['healthy-friend-share']);
  expect(persistedAfterForget.services).toEqual([]);

  stopAgentNetSharing();
  writeV3([removedLanRoute, healthyGuestRoute], [removedLanService]);
  state.config = {
    version: 2, active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: removedRelayId },
    deployments: [],
  };
  forgetAgentNetSharingRelay(removedRelayId);
  const persistedOnRemove = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing-v3.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedOnRemove.routes.map((r: { resourceId: string }) => r.resourceId)).toEqual(['healthy-friend-share']);
  expect(persistedOnRemove.services).toEqual([]);

  stopAgentNetSharing();
  state.config = {
    version: 2, active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  };
  writeV3([{ ...healthyGuestRoute, server: 'http://192.168.1.8:47820' }]);
  expect(() => agentNetSharingRoute('provider-share', 'healthy-friend-share')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');

  stopAgentNetSharing();
  const configuredLanRoute = {
    v: 3 as const, kind: 'provider-share' as const, resourceId: 'configured-lan-share',
    server: 'http://192.168.1.9:47820', networkId: 'private:' + configuredRelayId,
    rootPublicKey: configuredNet.rootPublicKey, hostDeviceId: 'self-device', region: 'global' as const,
  };
  state.files.set('/unit-only-vault/owner-a/secrets/' + configuredRelayId + '.enc', 'encrypted-secret');
  writeV3([configuredLanRoute, healthyGuestRoute]);
  expect(() => agentNetSharingRoute('provider-share', 'healthy-friend-share')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
});

it('fences an in-flight syncOrigins when forgetAgentNetSharingRelay removes an inactive relay', async () => {
  const removedRelayId = '77777777-7777-4777-8777-777777777777';
  const removedOwner = generateIdentity('self-device'), removedNet = createPrivateNetwork('Removed V2', removedOwner).bootstrap;
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  state.config = {
    version: 2, active: null,
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  };
  const removedV2Service = {
    v: 2 as const, kind: 'shared-task' as const, resourceId: 'origin-discovery',
    server: 'https://removed-v2.example.test', networkId: 'private:' + removedRelayId,
    rootPublicKey: removedNet.rootPublicKey, hostDeviceId: 'origin-discovery', region: 'global' as const,
  };
  rememberAgentNetSharingService(removedV2Service);

  const postedDocs: unknown[] = [];
  const getStarted = Promise.withResolvers<void>();
  const getRelease = Promise.withResolvers<Response>();
  let getCount = 0;
  state.http.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/sharing-origins')) {
      if ((init?.method ?? 'GET') === 'POST') {
        postedDocs.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ ok: true });
      }
      if (++getCount === 1) {
        getStarted.resolve();
        return getRelease.promise;
      }
      return Response.json({ origins: [postedDocs[0]] });
    }
    return Response.json({ shares: [] });
  });

  const firstList = providerShareApi.listOwned();
  await getStarted.promise;
  forgetAgentNetSharingRelay(removedRelayId);
  getRelease.resolve(Response.json({ origins: [postedDocs[0]] }));
  await firstList;

  const persistedAfterFirst = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterFirst.services ?? []).toEqual([]);

  await providerShareApi.listOwned();
  expect(postedDocs).toHaveLength(2);
  expect((postedDocs[1] as { origins: Array<{ networkId: string }> }).origins.some(o => o.networkId === 'private:' + removedRelayId)).toBe(false);
  const persistedAfterSecond = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterSecond.services ?? []).toEqual([]);
});

it('backs off sharing-origins sync exponentially on 400 and wakes immediately on origin change or network recovery', async () => {
  vi.useFakeTimers();
  try {
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    let originStatus = 400;
    const originPosts = () => state.http.mock.calls.filter(([url, init]) =>
      String(url).endsWith('/sharing-origins') && (init?.method ?? 'GET') === 'POST').length;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sharing-origins')) {
        if ((init?.method ?? 'GET') === 'POST' && originStatus !== 200) {
          return Response.json({ error: { code: 'INVALID_SHARING_ORIGINS' } }, { status: originStatus });
        }
        return Response.json({ origins: [] });
      }
      return Response.json({ shares: [] });
    });

    await providerShareApi.listOwned();
    expect(originPosts()).toBe(1);
    vi.advanceTimersByTime(59_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(1);

    vi.advanceTimersByTime(1_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(2);
    vi.advanceTimersByTime(60_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(2);

    const extra = { ...selectedAgentNetSharingRoute('provider-share')!, server: 'https://extra.example.test', networkId: 'private:extra' };
    rememberAgentNetSharingService(extra);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(3);

    originStatus = 200;
    vi.advanceTimersByTime(10_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(3);
    wakeAgentNetSharing();
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves server 429 Retry-After deadline on sharing-origins sync across wakeAgentNetSharing and resumes after expiry', async () => {
  vi.useFakeTimers();
  try {
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    let rateLimited = true;
    const postTimes: number[] = [];
    const t0 = Date.now();
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sharing-origins')) {
        if ((init?.method ?? 'GET') === 'POST') {
          postTimes.push(Date.now() - t0);
          if (rateLimited) {
            return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'Retry-After': '180' } });
          }
        }
        return Response.json({ origins: [] });
      }
      return Response.json({ shares: [] });
    });

    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    rateLimited = false;

    vi.advanceTimersByTime(10_000);
    wakeAgentNetSharing();
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    const extra = { ...selectedAgentNetSharingRoute('provider-share')!, server: 'https://extra-429.example.test', networkId: 'private:extra-429' };
    rememberAgentNetSharingService(extra);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    vi.advanceTimersByTime(169_000);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    vi.advanceTimersByTime(1_000);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0, 180_000]);
  } finally {
    vi.useRealTimers();
  }
});

it('backs off 404s on delegations/check exponentially without permanently blacklisting self-healing shares', async () => {
  vi.useFakeTimers();
  try {
    const input = { shareId: 'legacy-v1-share', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'self-device' };
    let checkStatus = 404;
    const checkCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/provider-shares/delegations/check')).length;
    state.http.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/provider-shares/delegations/check')) {
        if (checkStatus === 404) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        return Response.json({ active: false });
      }
      return Response.json({ shares: [] });
    });

    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(1);
    vi.advanceTimersByTime(59_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(1);

    vi.advanceTimersByTime(1_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(2);
    vi.advanceTimersByTime(60_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(2);

    checkStatus = 200;
    vi.advanceTimersByTime(60_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(3);

    const route = selectedAgentNetSharingRoute('provider-share')!;
    rememberAgentNetSharingHost('provider-share', 'pinned-v2-share', route);
    const pinnedInput = { ...input, shareId: 'pinned-v2-share' };
    checkStatus = 404;
    const before = Date.now();
    await expect(checkAgentNetProviderExecutor(pinnedInput)).rejects.toMatchObject({ status: 404, retryAt: before + 60_000 });
    expect(checkCalls()).toBe(4);
    rememberAgentNetSharingHost('provider-share', 'pinned-v2-share', route);
    vi.advanceTimersByTime(10_000);
    await expect(checkAgentNetProviderExecutor(pinnedInput)).rejects.toMatchObject({ status: 404, retryAt: before + 60_000 });
    expect(checkCalls()).toBe(4);
    checkStatus = 200;
    wakeAgentNetSharing();
    await expect(checkAgentNetProviderExecutor(pinnedInput)).resolves.toEqual({ active: false });
    expect(checkCalls()).toBe(5);
  } finally {
    vi.useRealTimers();
  }
});

it('backs off guest sharing/transport 404s exponentially and wakes on state change without bypassing server 429 Retry-After', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const admitted = await admitPrivateGuest('backoff-provider');
    primary = admitted.primary;
    stop = admitted.stop;
    let transportResponse: () => Response = () => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const baseImpl = state.http.getMockImplementation()!;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sharing/transport')) return transportResponse();
      return baseImpl(url, init);
    });
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    state.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(55_000);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(transportCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(transportCalls()).toBe(2);

    transportResponse = () => Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transportCalls()).toBe(3);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it('parks guest sharing/transport after 3 consecutive 404s or paused status until listReceived confirms active again', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const admitted = await admitPrivateGuest('parked-404-provider');
    primary = admitted.primary;
    stop = admitted.stop;
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    state.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(65_000);
    expect(transportCalls()).toBe(2);

    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(transportCalls()).toBe(3);

    admitted.guest.status = 'paused';
    await providerShareApi.listReceived();
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    admitted.guest.status = 'active';
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(4);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it('wakes a backed-off guest transport as soon as a paused share is listed active again', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const admitted = await admitPrivateGuest('paused-resume-provider');
    primary = admitted.primary;
    stop = admitted.stop;
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    state.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(1);

    admitted.guest.status = 'paused';
    await providerShareApi.listReceived();
    admitted.guest.status = 'active';
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it('bounds transient renewal backoff by remaining lease lifetime so recovery before expiry still renews in time', async () => {
  const h = await runningSharedTaskGuest();
  try {
    const baseImpl = state.http.getMockImplementation()!;
    let failUntil = 0;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sharing/transport') && Date.now() < failUntil) {
        return Response.json({ error: { code: 'TEMPORARY_UNAVAILABLE' } }, { status: 503 });
      }
      return baseImpl(url, init);
    });

    const expiresAt = h.grants[0].expiresAt;
    const renewAt = expiresAt - 60_000;
    failUntil = renewAt + 46_000;
    await vi.advanceTimersByTimeAsync(renewAt - Date.now());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBeLessThan(expiresAt);
  } finally {
    h.connection.stop();
    h.stop();
  }
});

it('recognizes non-host Agent-Net provider shares via cached origin lists and live executor proofs', async () => {
  state.allowLegacy = true;
  expect(isLegacyProviderShareAvailabilityAllowed()).toBe(true);
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const route = selectedAgentNetSharingRoute('provider-share')!;
  rememberAgentNetSharingService(route);
  const createdAt = new Date().toISOString();
  state.http.mockImplementation(async (url: string) => {
    if (String(url).includes('/sharing-origins')) return Response.json({ origins: [] });
    return Response.json({
      shares: [{
        shareId: 'agent-net-other-host', hostDeviceId: 'owner-pc', providerId: 'group-1', providerLabel: 'Group',
        createdAt, members: [], requests: [],
      }],
    });
  });
  state.card.mockImplementation(async (reqPath: string) => {
    if (reqPath === '/api/me/identity-card') return unitIdentityCard();
    if (reqPath === '/api/device-link/provider-shares') {
      return { shares: [{ shareId: 'legacy-v1-share', hostDeviceId: 'owner-pc', providerId: 'group-2', providerLabel: 'Legacy', createdAt, members: [], requests: [] }] };
    }
    throw new Error(`unexpected ${reqPath}`);
  });
  await providerShareApi.listOwned();
  expect(agentNetSharingRoute('provider-share', 'agent-net-other-host')).toBeNull();
  expect(isAgentNetProviderShare('agent-net-other-host')).toBe(true);
  expect(isAgentNetProviderShare('legacy-v1-share')).toBe(false);

  const owner = generateIdentity('owner-pc'), guest = generateIdentity('guest-pc');
  const { root, bootstrap } = createPrivateNetwork('Executor proof fixture', owner);
  const executor = state.api.identity;
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: executor, role: 'member' });
  state.api = new AgentNetClient(state.api.base, executor, certificate, bootstrap.rootPublicKey);
  const guestPeer = providerShareGuestPeer('proof-only-share', 'm2', 'guest-pc');
  const value = createDelegation(owner, bootstrap.ownerCertificate, { kind: 'provider-share', resourceId: 'proof-only-share',
    guest, scope: { memberId: 'm2', guestSubject: 'guest-account', memberVersion: 1 } });
  const plain = { ...value, executors: [{ generation: randomUUID(), expiresAt: Date.now() + 60_000, certificate }] };
  const delegation: Delegation = { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
  state.scopedTarget.mockImplementation((peer: string) => peer === guestPeer ? { delegation } : null);
  expect(isAgentNetProviderShare('proof-only-share')).toBe(false);
  expect(isAgentNetProviderShare('proof-only-share', guestPeer)).toBe(true);

  state.allowLegacy = false;
  expect(isLegacyProviderShareAvailabilityAllowed()).toBe(false);
});

it('does not pin unconfirmed account-network linked V1 shares while cold-start native V2 shares confirm and pin before accepting', async () => {
  state.allowLegacy = true;
  const owner = generateIdentity('cooker02'), guest = generateIdentity('guest-pc');
  const executor = generateIdentity('self-device');
  const { root, bootstrap } = createPrivateNetwork('Account executor fixture', owner);
  const networkId = 'account:account-owner-a';
  const ownerCert = issueCertificate(root, { networkId, subject: 'account-owner-a', identity: owner, role: 'owner' });
  const execCert = issueCertificate(root, { networkId, subject: 'account-owner-a', identity: executor, role: 'member' });
  state.api = new AgentNetClient('https://official.example.test', executor, execCert, bootstrap.rootPublicKey, undefined, { fetch: state.http });

  const makeSigned = (shareId: string, gen: string, expiresAt: number): Delegation => {
    const base = createDelegation(owner, ownerCert, {
      kind: 'provider-share', resourceId: shareId, guest,
      scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 },
    });
    const plain = { ...base, executors: [{ generation: gen, expiresAt, certificate: execCert }] };
    return { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
  };

  const expiresAt = Date.now() + 60_000;
  const createdAt = new Date().toISOString();
  const nativeProofShareId = 'native-v2-cold-proof';
  const nativeHttpShareId = 'native-v2-cold-http';
  let nativeShares: unknown[] = [
    { shareId: nativeProofShareId, hostDeviceId: owner.deviceId, providerId: 'group-1', providerLabel: 'Native Proof', createdAt, members: [], requests: [] },
    { shareId: nativeHttpShareId, hostDeviceId: owner.deviceId, providerId: 'group-2', providerLabel: 'Native HTTP', createdAt, members: [], requests: [] },
  ];
  const registerScopedConnection = vi.fn(() => () => undefined);
  const fakeClient = {
    preferPrimaryScopedConnection: vi.fn(() => () => undefined),
    registerScopedConnection,
    releaseScopedConnectionPin: vi.fn(),
  } as unknown as RoutedDeviceLinkClient;
  const unbind = bindAgentNetSharing(fakeClient, {
    getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: vi.fn() as never,
  });

  try {
    let listFetches = 0;
    const httpGen = randomUUID();
    const nativeHttpGen = randomUUID();
    const httpShareId = '4d304999-http-unconfirmed';
    const httpDelegation = makeSigned(httpShareId, httpGen, expiresAt);
    const nativeHttpDelegation = makeSigned(nativeHttpShareId, nativeHttpGen, expiresAt);
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/agent-net/sharing/provider-shares')) {
        listFetches++;
        return Response.json({ shares: nativeShares });
      }
      if (u.endsWith('/api/agent-net/sharing/provider-shares/delegations/check')) {
        const body = JSON.parse(String(init?.body)) as { shareId: string };
        if (body.shareId === httpShareId) {
          return Response.json({
            active: true, ownerDeviceId: owner.deviceId, generation: httpGen, expiresAt,
            delegation: httpDelegation, executorCertificate: execCert,
          });
        }
        if (body.shareId === nativeHttpShareId) {
          return Response.json({
            active: true, ownerDeviceId: owner.deviceId, generation: nativeHttpGen, expiresAt,
            delegation: nativeHttpDelegation, executorCertificate: execCert,
          });
        }
      }
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    });

    const baseInput = { memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'self-device' };

    const linkedGen = randomUUID();
    const linkedShareId = '4d304999-linked-v1';
    const linkedDelegation = makeSigned(linkedShareId, linkedGen, expiresAt);
    state.scopedTarget.mockReturnValue({ delegation: linkedDelegation });
    await expect(checkProviderShareDelegation({ ...baseInput, shareId: linkedShareId }, linkedGen)).resolves.toEqual({
      active: true, ownerDeviceId: owner.deviceId, expiresAt, generation: linkedGen, proofId: linkedDelegation.id,
    });
    expect(agentNetSharingRoute('provider-share', linkedShareId)).toBeNull();
    expect(listFetches).toBe(1);

    state.scopedTarget.mockReturnValue(null);
    await expect(checkAgentNetProviderExecutor({ ...baseInput, shareId: httpShareId }, undefined, httpGen))
      .resolves.toMatchObject({ active: true, generation: httpGen, ownerDeviceId: owner.deviceId });
    expect(agentNetSharingRoute('provider-share', httpShareId)).toBeNull();
    expect(listFetches).toBe(1);

    const nativeProofGen = randomUUID();
    const nativeProofDelegation = makeSigned(nativeProofShareId, nativeProofGen, expiresAt);
    state.scopedTarget.mockReturnValue({ delegation: nativeProofDelegation });
    await expect(checkProviderShareDelegation({ ...baseInput, shareId: nativeProofShareId }, nativeProofGen))
      .resolves.toMatchObject({ active: true, generation: nativeProofGen, ownerDeviceId: owner.deviceId });
    expect(agentNetSharingRoute('provider-share', nativeProofShareId)).toMatchObject({
      v: 2, resourceId: nativeProofShareId, hostDeviceId: owner.deviceId, networkId,
    });
    expect(registerScopedConnection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'provider-share', resourceId: nativeProofShareId }),
      'primary',
    );

    state.scopedTarget.mockReturnValue(null);
    await expect(checkAgentNetProviderExecutor({ ...baseInput, shareId: nativeHttpShareId }, undefined, nativeHttpGen))
      .resolves.toMatchObject({ active: true, generation: nativeHttpGen, ownerDeviceId: owner.deviceId });
    expect(agentNetSharingRoute('provider-share', nativeHttpShareId)).toMatchObject({
      v: 2, resourceId: nativeHttpShareId, hostDeviceId: owner.deviceId, networkId,
    });
    expect(registerScopedConnection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'provider-share', resourceId: nativeHttpShareId }),
      'primary',
    );
    expect(listFetches).toBe(1);
    nativeShares = [];
  } finally {
    unbind();
  }
});

it.each([
  { label: 'mis-pinned V1 share with Agent-Net active:false', selfHosted: false, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'absent' as const, staleDirProof: false, expectHeal: true },
  { label: 'mis-pinned V1 share with stale directory proof and Agent-Net active:false', selfHosted: false, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'absent' as const, staleDirProof: true, expectHeal: true },
  { label: 'mis-pinned V1 share with Agent-Net 404', selfHosted: false, allowLegacy: true, agentNetCheck: '404' as const, nativeList: 'absent' as const, staleDirProof: false, expectHeal: true },
  { label: 'mis-pinned V1 share with mismatched Agent-Net generation', selfHosted: false, allowLegacy: true, agentNetCheck: 'other-generation' as const, nativeList: 'absent' as const, staleDirProof: false, expectHeal: true },
  { label: 'genuine native V2 share on account network with active:false', selfHosted: false, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'present' as const, staleDirProof: false, expectHeal: false },
  { label: 'mis-pinned route when native list payload is malformed', selfHosted: false, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'malformed' as const, staleDirProof: false, expectHeal: false },
  { label: 'mis-pinned route when native list verification fails (503)', selfHosted: false, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'error' as const, staleDirProof: false, expectHeal: false },
  { label: 'mis-pinned route in encrypted-only mode', selfHosted: false, allowLegacy: false, agentNetCheck: 'inactive' as const, nativeList: 'absent' as const, staleDirProof: false, expectHeal: false },
  { label: 'own-hosted account V2 share with active:false', selfHosted: true, allowLegacy: true, agentNetCheck: 'inactive' as const, nativeList: 'absent' as const, staleDirProof: false, expectHeal: false },
])('self-heals or fails closed for $label', async ({
  selfHosted, allowLegacy, agentNetCheck, nativeList, staleDirProof, expectHeal,
}) => {
  vi.useFakeTimers();
  try {
    const owner = generateIdentity(selfHosted ? 'self-device' : 'cooker02');
    const guest = generateIdentity('guest-pc');
    const executor = generateIdentity('self-device');
    const { root, bootstrap } = createPrivateNetwork('Self-heal fixture', owner);
    const networkId = 'account:account-owner-a';
    const ownerCert = issueCertificate(root, { networkId, subject: 'account-owner-a', identity: owner, role: 'owner' });
    const execCert = issueCertificate(root, { networkId, subject: 'account-owner-a', identity: executor, role: 'member' });
    state.api = new AgentNetClient('https://official.example.test', executor, execCert, bootstrap.rootPublicKey, undefined, { fetch: state.http });
    state.allowLegacy = allowLegacy;

    const shareId = `heal-${selfHosted}-${allowLegacy}-${agentNetCheck}-${nativeList}-${staleDirProof}`;
    state.listEndpoint = `https://${shareId}.example.test`;
    const v1Gen = randomUUID();
    const otherGen = randomUUID();
    const expiresAt = Date.now() + 60_000;
    const input = { shareId, memberId: 'member-1', guestDeviceId: guest.deviceId, executorDeviceId: 'self-device' };

    const makeOtherSigned = (): Delegation => {
      const base = createDelegation(owner, ownerCert, {
        kind: 'provider-share', resourceId: shareId, guest,
        scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 },
      });
      const plain = { ...base, executors: [{ generation: otherGen, expiresAt, certificate: execCert }] };
      return { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
    };
    state.scopedTarget.mockReturnValue(staleDirProof ? { delegation: makeOtherSigned() } : null);

    rememberAgentNetSharingHost('provider-share', shareId, {
      ...selectedAgentNetSharingRoute('provider-share')!,
      hostDeviceId: owner.deviceId,
    });
    const fakeClient = {
      preferPrimaryScopedConnection: vi.fn(() => () => undefined),
      registerScopedConnection: vi.fn(() => () => undefined),
      releaseScopedConnectionPin: vi.fn(),
    } as unknown as RoutedDeviceLinkClient;
    const unbind = bindAgentNetSharing(fakeClient, {
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: vi.fn() as never,
    });

    try {
      if (!selfHosted && allowLegacy) {
        expect(waitAgentNetProviderExecutorProof(input, v1Gen)).toBeNull();
      } else {
        const abortWait = new AbortController();
        const waited = waitAgentNetProviderExecutorProof(input, v1Gen, abortWait.signal);
        expect(waited).not.toBeNull();
        abortWait.abort();
        await waited?.catch(() => undefined);
      }

      let nativeListCalls = 0;
      state.http.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.endsWith('/api/agent-net/sharing/provider-shares/delegations/check')) {
          if (agentNetCheck === '404') return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
          if (agentNetCheck === 'other-generation') {
            return Response.json({
              active: true, ownerDeviceId: owner.deviceId, generation: otherGen, expiresAt,
              delegation: makeOtherSigned(), executorCertificate: execCert,
            });
          }
          return Response.json({ active: false });
        }
        if (u.endsWith('/api/agent-net/sharing/provider-shares')) {
          nativeListCalls++;
          if (nativeList === 'error') return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 });
          if (nativeList === 'malformed') {
            return Response.json({ shares: [{ shareId: 'broken-row-without-required-fields' }] });
          }
          if (nativeList === 'present') {
            return Response.json({
              shares: [{
                shareId, hostDeviceId: owner.deviceId, providerId: 'group-1',
                providerLabel: 'Native', createdAt: new Date().toISOString(), members: [], requests: [],
              }],
            });
          }
          return Response.json({ shares: [] });
        }
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      });

      let v1Checks = 0;
      state.card.mockImplementation(async (reqPath: string) => {
        if (reqPath === '/api/device-link/provider-shares/delegations/check') {
          v1Checks++;
          return { active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt };
        }
        return unitIdentityCard();
      });

      const pending = checkProviderShareDelegation(input, v1Gen);
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;

      if (expectHeal) {
        expect(result).toEqual({ active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt });
        expect(v1Checks).toBe(1);
        expect(nativeListCalls).toBe(1);
        expect(agentNetSharingRoute('provider-share', shareId)).toBeNull();
        expect((fakeClient as unknown as { releaseScopedConnectionPin: ReturnType<typeof vi.fn> }).releaseScopedConnectionPin)
          .toHaveBeenCalledWith({ kind: 'provider-share', resourceId: shareId });
        const second = checkProviderShareDelegation(input, v1Gen);
        await vi.advanceTimersByTimeAsync(0);
        await expect(second).resolves.toEqual({ active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt });
        expect(nativeListCalls).toBe(1);
      } else {
        expect(result).toEqual({ active: false });
        expect(v1Checks).toBe(0);
        expect(agentNetSharingRoute('provider-share', shareId)).not.toBeNull();
        expect((fakeClient as unknown as { releaseScopedConnectionPin: ReturnType<typeof vi.fn> }).releaseScopedConnectionPin)
          .not.toHaveBeenCalled();
        if (selfHosted || !allowLegacy) expect(nativeListCalls).toBe(0);
      }
    } finally {
      unbind();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('keeps listOwned write-free, reuses cached empty/owned lists across sibling stale pins, and releases retiredVia pins', async () => {
  vi.useFakeTimers();
  try {
    state.allowLegacy = true;
    const owner = generateIdentity('cooker02');
    const executor = generateIdentity('self-device');
    const { root, bootstrap } = createPrivateNetwork('List heal fixture', owner);
    const networkId = 'account:account-owner-a';
    const execCert = issueCertificate(root, { networkId, subject: 'account-owner-a', identity: executor, role: 'member' });
    state.api = new AgentNetClient('https://official.example.test', executor, execCert, bootstrap.rootPublicKey, undefined, { fetch: state.http });

    const baseRoute = { ...selectedAgentNetSharingRoute('provider-share')!, hostDeviceId: owner.deviceId };
    rememberAgentNetSharingHost('provider-share', 'poisoned-sibling-a', baseRoute);
    rememberAgentNetSharingHost('provider-share', 'poisoned-sibling-b', baseRoute);
    rememberAgentNetSharingHost('provider-share', 'genuine-v2-share', baseRoute);

    const releaseScopedConnectionPin = vi.fn();
    const fakeClient = {
      preferPrimaryScopedConnection: vi.fn(() => () => undefined),
      registerScopedConnection: vi.fn(() => () => undefined),
      releaseScopedConnectionPin,
    } as unknown as RoutedDeviceLinkClient;
    const unbind = bindAgentNetSharing(fakeClient, {
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: vi.fn() as never,
    });
    unbind();

    let listFetches = 0;
    const v1Gen = randomUUID();
    const expiresAt = Date.now() + 60_000;
    state.http.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/api/agent-net/sharing/provider-shares/delegations/check')) {
        return Response.json({ active: false });
      }
      if (u.endsWith('/api/agent-net/sharing/provider-shares')) {
        listFetches++;
        return Response.json({
          shares: [{
            shareId: 'genuine-v2-share', hostDeviceId: owner.deviceId, providerId: 'group-v2',
            providerLabel: 'Genuine V2', createdAt: new Date().toISOString(), members: [], requests: [],
          }],
        });
      }
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    });
    state.card.mockImplementation(async (reqPath: string) => {
      if (reqPath === '/api/device-link/provider-shares/delegations/check') {
        return { active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt };
      }
      return unitIdentityCard();
    });

    const inputA = { shareId: 'poisoned-sibling-a', memberId: 'm1', guestDeviceId: 'guest-a', executorDeviceId: 'self-device' };
    const inputB = { shareId: 'poisoned-sibling-b', memberId: 'm1', guestDeviceId: 'guest-b', executorDeviceId: 'self-device' };
    const checkA = checkProviderShareDelegation(inputA, v1Gen);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(checkA).resolves.toMatchObject({ active: true, generation: v1Gen });
    const checkB = checkProviderShareDelegation(inputB, v1Gen);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(checkB).resolves.toMatchObject({ active: true, generation: v1Gen });
    expect(listFetches).toBe(1);
    expect(agentNetSharingRoute('provider-share', 'poisoned-sibling-a')).toBeNull();
    expect(agentNetSharingRoute('provider-share', 'poisoned-sibling-b')).toBeNull();
    expect(agentNetSharingRoute('provider-share', 'genuine-v2-share')).not.toBeNull();
    expect(releaseScopedConnectionPin).toHaveBeenCalledWith({ kind: 'provider-share', resourceId: 'poisoned-sibling-a' });
    expect(releaseScopedConnectionPin).toHaveBeenCalledWith({ kind: 'provider-share', resourceId: 'poisoned-sibling-b' });

    rememberAgentNetSharingHost('provider-share', 'poisoned-v1-off', baseRoute);
    state.http.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (u.endsWith('/api/agent-net/sharing/provider-shares')) {
        listFetches++;
        return Response.json({ shares: [] });
      }
      return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    });
    state.card.mockImplementation(async (reqPath: string) => {
      if (reqPath === '/api/device-link/provider-shares') {
        return {
          shares: [{
            shareId: 'poisoned-v1-off', hostDeviceId: owner.deviceId, providerId: 'group-v1',
            providerLabel: 'V1 Share Off', createdAt: new Date().toISOString(), members: [], requests: [],
          }],
        };
      }
      if (reqPath === '/api/device-link/provider-shares/delegations/check') {
        return { active: true, ownerDeviceId: owner.deviceId, generation: v1Gen, expiresAt };
      }
      return unitIdentityCard();
    });
    const writesBeforeList = state.writes.length;
    await providerShareApi.listOwned();
    expect(state.writes.length).toBe(writesBeforeList);
    expect(agentNetSharingRoute('provider-share', 'poisoned-v1-off')).not.toBeNull();

    const listFetchesAfterListOwned = listFetches;
    state.agentNetEnabled = false;
    const checkOff = checkProviderShareDelegation({ ...inputA, shareId: 'poisoned-v1-off' }, v1Gen);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(checkOff).resolves.toMatchObject({ active: true, generation: v1Gen });
    expect(agentNetSharingRoute('provider-share', 'poisoned-v1-off')).toBeNull();
    expect(listFetches).toBe(listFetchesAfterListOwned);
  } finally {
    vi.useRealTimers();
  }
});

it('serves healthy legacy shared providers with authorityIncomplete when the local sharing vault cannot be decrypted in legacy-allowed mode, stays fail-closed in encrypted-only mode, and recovers via backup rename', async () => {
  state.allowLegacy = true;
  state.onlyEncrypted = false;
  const legacyReceivedShare = {
    shareId: '4d304999-legacy-share',
    memberId: 'legacy-member-1',
    providerId: 'claude',
    providerLabel: 'Team Claude',
    hostDeviceId: 'host-device-1',
    deviceName: 'Sharer Host',
    owner: { displayName: 'Sharer', avatarUrl: null, region: 'global' as const },
    status: 'active' as const,
    hostOnline: true,
    hostCapable: true,
  };
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const privateShare = {
    ...legacyReceivedShare,
    shareId: 'private-agent-net-share',
    memberId: 'private-member-1',
  };
  state.http.mockImplementation(async (url: string) => {
    const { pathname } = new URL(String(url));
    if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (pathname.endsWith('/received')) return Response.json({ shares: [privateShare] });
    return Response.json({ shares: [] });
  });
  state.card.mockImplementation(async (reqPath: string) => {
    if (reqPath.endsWith('/received')) return { shares: [legacyReceivedShare] };
    if (reqPath.endsWith('/preview')) {
      return {
        shareId: legacyReceivedShare.shareId,
        providerId: legacyReceivedShare.providerId,
        providerLabel: legacyReceivedShare.providerLabel,
        owner: legacyReceivedShare.owner,
        deviceName: legacyReceivedShare.deviceName,
        state: 'unused',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    }
    return unitIdentityCard();
  });

  const initial = await providerShareApi.listReceived();
  expect(initial.map(share => share.shareId).sort()).toEqual(['4d304999-legacy-share', 'private-agent-net-share']);
  expect(agentNetSharingVaultUnreadable()).toBe(false);

  stopAgentNetSharing();
  const v2Path = '/unit-only-vault/owner-a/sharing.enc';
  const v3Path = '/unit-only-vault/owner-a/sharing-v3.enc';
  const corruptPayload = Buffer.from('corrupt-dpapi-ciphertext').toString('base64');
  const validV3Payload = Buffer.from('unit-vault:' + JSON.stringify({
    version: 3,
    seed: randomBytes(32).toString('base64url'),
    routes: [],
  })).toString('base64');
  state.files.set(v2Path, corruptPayload);
  state.files.set(v3Path, validV3Payload);

  const degradedReceived = await providerShareApi.listReceived();
  expect(degradedReceived.map(share => share.shareId)).toEqual(['4d304999-legacy-share']);
  expect(degradedReceived.authorityIncomplete).toBe(true);
  expect(degradedReceived.unavailableShareIds).toContain('private-agent-net-share');
  expect(degradedReceived.unavailableShareIds).not.toContain('4d304999-legacy-share');
  expect(degradedReceived.shareBudgets?.find(item => item.shareId === '4d304999-legacy-share')?.remainingMs).toBeGreaterThan(0);
  expect(agentNetSharingVaultUnreadable()).toBe(true);
  expect(state.files.get(v2Path)).toBe(corruptPayload);
  expect(() => agentNetSharingRoute('provider-share', '4d304999-legacy-share')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');

  const cardCallsBeforeOwned = state.card.mock.calls.length;
  await expect(providerShareApi.listOwned()).rejects.toThrow();
  await expect(providerShareApi.approve('req-1')).rejects.toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  expect(() => providerShareApi.reject('req-1')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  await expect(providerShareApi.setMember('member-1', 'pause')).rejects.toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  expect(() => providerShareLinkFor('L'.repeat(43))).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  await expect(listAgentNetSharedTasks(async () => ({ sharedTasks: [] }))).rejects.toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  expect(state.card).toHaveBeenCalledTimes(cardCallsBeforeOwned);

  await expect(providerShareApi.preview('L'.repeat(43))).resolves.toMatchObject({
    shareId: '4d304999-legacy-share',
  });

  state.allowLegacy = false;
  state.onlyEncrypted = true;
  state.card.mockClear();
  await expect(providerShareApi.listReceived()).rejects.toThrow();
  expect(state.card).not.toHaveBeenCalled();
  expect(providerShareHiddenByEncryptedOnly('4d304999-legacy-share')).toBe(true);

  state.allowLegacy = true;
  state.onlyEncrypted = false;
  const backedUp = backupUnreadableAgentNetSharingVaults();
  expect(backedUp).toBe(1);
  expect(agentNetSharingVaultUnreadable()).toBe(false);
  expect(state.files.has(v2Path)).toBe(false);
  expect(state.files.get(v3Path)).toBe(validV3Payload);
  const backupKeys = [...state.files.keys()].filter(file => file.startsWith(v2Path + '.unreadable-') && file.endsWith('.bak'));
  expect(backupKeys).toHaveLength(1);
  expect(state.files.get(backupKeys[0])).toBe(corruptPayload);

  const recovered = await providerShareApi.listReceived();
  expect(recovered.authorityIncomplete).toBeUndefined();
  expect(recovered.map(share => share.shareId).sort()).toEqual(['4d304999-legacy-share', 'private-agent-net-share']);
});

it('does not flag or back up a decryptable sharing vault when runtime route validation fails', () => {
  stopAgentNetSharing();
  const v3Path = '/unit-only-vault/owner-a/sharing-v3.enc';
  const decryptableInvalidRoutePayload = Buffer.from('unit-vault:' + JSON.stringify({
    version: 3,
    seed: randomBytes(32).toString('base64url'),
    routes: [{
      role: 'host',
      category: 'provider-share',
      resourceId: 'lan-host-share',
      server: 'http://192.0.2.10:47820',
      networkId: 'private:lan-net',
      rootPublicKey: 'root-key',
      hostDeviceId: 'self-device',
      slot: 'inactive-host-slot',
      updatedAt: Date.now(),
    }],
  })).toString('base64');
  state.files.set(v3Path, decryptableInvalidRoutePayload);

  expect(() => agentNetSharingRoute('provider-share', 'lan-host-share')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
  expect(agentNetSharingVaultUnreadable()).toBe(false);
  expect(backupUnreadableAgentNetSharingVaults()).toBe(0);
  expect(state.files.get(v3Path)).toBe(decryptableInvalidRoutePayload);
});

it('roots no-owner temp fallback vault reads under os.tmpdir() instead of getUserDataDir()', () => {
  stopAgentNetSharing();
  const tmpRoot = path.resolve(os.tmpdir());
  state.relayBase = path.join(tmpRoot, 'cindy-no-session', String(process.pid), 'self-hosted-relay');
  const readSpy = vi.spyOn(sharingVaultFiles, 'read');
  readSpy.mockClear();

  expect(agentNetSharingRoute('provider-share', 'missing-share')).toBeNull();
  expect(readSpy).toHaveBeenCalledWith(tmpRoot, path.join(state.relayBase, 'agent-net', 'sharing-v2.enc'));
  expect(readSpy).toHaveBeenCalledWith(tmpRoot, path.join(state.relayBase, 'agent-net', 'sharing-v3.enc'));
});

it('invalidates cached guest grant on 4408/401, parks after 3 auth rejections, and accounts for post-close renewal 401', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const owner = generateIdentity('auth-host'), { bootstrap } = createPrivateNetwork('Auth reject network', owner);
    const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'auth-reject-task', invitation: 'A'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: owner.deviceId, region: 'global' as const };
    let transportCalls = 0;
    const grants: Delegation[] = [];
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'member-auth', status: 'joined', created: true });
      if (url.endsWith('/sharing/transport')) {
        transportCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof owner;
        const delegation = createDelegation(owner, bootstrap.ownerCertificate, {
          kind: 'shared-task', resourceId: receipt.resourceId, guest,
          scope: { memberId: 'member-auth', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
          now: Date.now(), lifetimeMs: 300_000,
        });
        grants.push(delegation);
        return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
          certificate: bootstrap.ownerCertificate, delegation });
      }
      return Response.json({ sharedTasks: [] });
    });
    let openCalls = 0;
    type TestSocket = EventEmitter & { readyState: number; bufferedAmount: number; close: () => void; terminate: () => void; send: (raw: string) => void; replaceClient: ReturnType<typeof vi.fn> };
    let firstSocket: TestSocket | null = null;
    let firstRelayClosed: Parameters<typeof openScopedAgentNetAppSocket>[2];
    let secondRelayClosed: Parameters<typeof openScopedAgentNetAppSocket>[2];
    let secondSocket: TestSocket | null = null;
    let rejectPendingReplace: ((err: Error) => void) | null = null;
    const makeFakeSocket = () => {
      const s = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        replaceClient: vi.fn(async () => undefined),
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') queueMicrotask(() => s.emit('message', JSON.stringify({
            v: 1, kind: 'hello-ack',
            payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['shared-task-v1'] },
          })));
          if (frame.kind === 'ping') queueMicrotask(() => s.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
        },
        close() { if (s.readyState === 3) return; s.readyState = 3; s.emit('close', 1000); },
        terminate() { s.close(); },
      });
      return s;
    };
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async (api, _guard, onRelayClosed) => {
      openCalls += 1;
      if (openCalls === 1) {
        firstRelayClosed = onRelayClosed;
        firstSocket = makeFakeSocket();
        setTimeout(() => firstSocket!.emit('open'), 0);
        return firstSocket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
      }
      if (openCalls === 2) {
        secondRelayClosed = onRelayClosed;
        secondSocket = makeFakeSocket();
        secondSocket.replaceClient.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectPendingReplace = rej; }));
        setTimeout(() => secondSocket!.emit('open'), 0);
        return secondSocket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
      }
      onRelayClosed?.(4401, 'access revoked', 'AGENT_NET_UPGRADE_401', { id: api.delegation!.id, expiresAt: api.delegation!.expiresAt });
      throw new Error('AGENT_NET_UPGRADE_401');
    });

    await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportCalls).toBe(1);
    expect(openCalls).toBe(1);

    firstRelayClosed?.(4408, 'credential expired', undefined, { id: grants[0]!.id, expiresAt: grants[0]!.expiresAt });
    firstSocket!.readyState = 3;
    firstSocket!.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transportCalls).toBe(2);
    expect(openCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(241_000);
    expect(transportCalls).toBe(3);
    expect(rejectPendingReplace).not.toBeNull();
    secondSocket!.readyState = 3;
    secondSocket!.emit('close', 1006);
    rejectPendingReplace!(new Error('AGENT_NET_UPGRADE_401'));
    await vi.advanceTimersByTimeAsync(20);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(openCalls).toBe(3);
    expect(transportCalls).toBe(4);

    await vi.advanceTimersByTimeAsync(80_000);
    expect(openCalls).toBe(4);
    expect(transportCalls).toBe(5);

    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(openCalls).toBe(4);
    expect(transportCalls).toBe(5);
    void secondRelayClosed;
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it('fences listAgentNetSharedTasks and listAgentNetProviderShares omission retirement with admissionEpoch during concurrent same-memberId re-join', async () => {
  const taskReceipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'epoch-shared-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  let releaseStaleTaskList!: () => void;
  let staleTaskListStarted!: () => void;
  const staleTaskListReady = new Promise<void>(resolve => { staleTaskListStarted = resolve; });
  const staleTaskListGate = new Promise<void>(resolve => { releaseStaleTaskList = resolve; });
  let taskListCount = 0;
  let joinCount = 0;
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) {
      joinCount += 1;
      return Response.json({ sharedTaskId: taskReceipt.resourceId, memberId: 'same-member', status: 'joined', created: joinCount === 1 });
    }
    if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) {
      taskListCount += 1;
      if (taskListCount === 1) {
        staleTaskListStarted();
        await staleTaskListGate;
      }
      return Response.json({ sharedTasks: [] });
    }
    if (url.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    return Response.json({ sharedTasks: [] });
  });

  const oldTaskApi = state.api;
  state.api = new AgentNetClient(oldTaskApi.base, oldTaskApi.identity, oldTaskApi.certificate, oldTaskApi.rootPublicKey, undefined, { fetch: state.http });
  const taskLink = buildAgentNetSharingInvitation(taskReceipt, 'https://friend.example.test');
  await joinAgentNetSharedTask(taskLink, 'Guest');
  const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options);
  const stop = bindAgentNetSharing(primary, options);
  const peer = sharedTaskHostPeer(taskReceipt.resourceId, taskReceipt.hostDeviceId);
  try {
    primary.start();
    const initialConn = primary.connectionFor(peer);
    expect(initialConn).not.toBe(primary);
    expect(initialConn.getStatus()).not.toBe('stopped');

    const staleList = listAgentNetSharedTasks(vi.fn());
    await staleTaskListReady;

    await joinAgentNetSharedTask(taskLink, 'Guest');
    expect(joinCount).toBe(2);

    releaseStaleTaskList();
    await staleList;

    expect(agentNetSharingRoute('shared-task', taskReceipt.resourceId)?.retired).toBe(false);
    expect(primary.connectionFor(peer)).toBe(initialConn);
    expect(primary.connectionFor(peer).getStatus()).not.toBe('stopped');

    await listAgentNetSharedTasks(vi.fn());
    expect(agentNetSharingRoute('shared-task', taskReceipt.resourceId)?.retired).toBe(true);
    expect(primary.connectionFor(peer).getStatus()).toBe('stopped');
  } finally {
    primary.stop();
    stop();
  }

  const oldApi = state.api;
  state.api = new AgentNetClient(oldApi.base, oldApi.identity, oldApi.certificate, oldApi.rootPublicKey, undefined, { fetch: state.http });
  const shareReceipt = { v: 2 as const, kind: 'provider-share' as const, resourceId: 'epoch-provider-share', invitation: 'P'.repeat(43),
    networkId: 'private:friend', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(shareReceipt, 'https://friend.example.test'))!;
  const later = new Date(Date.now() + 60_000).toISOString();
  const owner = { displayName: 'Owner', avatarUrl: null, region: 'global' as const };
  let releaseStaleProviderList!: () => void;
  let staleProviderListStarted!: () => void;
  const staleProviderListReady = new Promise<void>(resolve => { staleProviderListStarted = resolve; });
  const staleProviderListGate = new Promise<void>(resolve => { releaseStaleProviderList = resolve; });
  let providerListCount = 0;
  state.http.mockImplementation(async (url: string) => {
    const { host, pathname } = new URL(String(url));
    if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
    if (pathname.endsWith('/provider-shares/preview')) return Response.json({ shareId: shareReceipt.resourceId, providerId: 'claude', providerLabel: 'Remote',
      deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
    if (pathname.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'epoch-req', status: 'pending', pairingCode: '1234', expiresAt: later });
    if (pathname.includes('/provider-shares/requests/')) return Response.json({ requestId: 'epoch-req', status: 'approved', pairingCode: '1234',
      expiresAt: later, shareId: shareReceipt.resourceId, memberId: 'same-share-member' });
    if (host === 'friend.example.test' && pathname.endsWith('/received')) {
      providerListCount += 1;
      if (providerListCount === 1) {
        staleProviderListStarted();
        await staleProviderListGate;
      }
      return Response.json({ shares: [] });
    }
    return Response.json({ shares: [], owner });
  });
  await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
  await providerShareApi.getRequest('epoch-req');
  expect(agentNetSharingRoute('provider-share', shareReceipt.resourceId)?.retired).toBe(false);

  const staleProviderList = providerShareApi.listReceived();
  await staleProviderListReady;
  await providerShareApi.getRequest('epoch-req');
  releaseStaleProviderList();
  await staleProviderList;
  expect(agentNetSharingRoute('provider-share', shareReceipt.resourceId)?.retired).toBe(false);

  await providerShareApi.listReceived();
  expect(agentNetSharingRoute('provider-share', shareReceipt.resourceId)?.retired).toBe(true);
});

it('blocks concurrent parked shared-task detail responses from bypassing the 30m cooldown, enforces 30m->60m probing, and heals rotated memberId', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const oldApi = state.api;
    state.api = new AgentNetClient(oldApi.base, oldApi.identity, oldApi.certificate, oldApi.rootPublicKey, undefined, { fetch: state.http });
    const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'concurrent-detail-task', invitation: randomBytes(32).toString('base64url'),
      networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
    const guestSubject = agentNetSharingSubject('account-owner-a', 'global', 'global');
    const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Concurrent Detail', status: 'active', revision: 1 };
    let transportCalls = 0;
    const detailGates: Array<PromiseWithResolvers<Response>> = [];
    let detailMemberId = 'guest-member';
    let holdDetails = false;
    state.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
      if (url.endsWith('/sharing/transport')) {
        transportCalls += 1;
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) return Response.json({ sharedTasks: [guestRow] });
      if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks/' + receipt.resourceId)) {
        const response = Response.json({
          ...guestRow,
          guests: [{ accountId: guestSubject, memberId: detailMemberId, version: 1, deviceIds: ['self-device'], displayName: 'Guest', joinedAt: 1 }],
        });
        if (holdDetails) {
          const gate = Promise.withResolvers<Response>();
          detailGates.push(gate);
          return gate.promise;
        }
        return response;
      }
      return Response.json({ sharedTasks: [] });
    });

    await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    primary.start();

    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(transportCalls).toBe(2);
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(3);

    holdDetails = true;
    const listA = listAgentNetSharedTasks(vi.fn());
    const listB = listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(detailGates).toHaveLength(2);

    const makeDetailResponse = () => Response.json({
      ...guestRow,
      guests: [{ accountId: guestSubject, memberId: detailMemberId, version: 1, deviceIds: ['self-device'], displayName: 'Guest', joinedAt: 1 }],
    });
    detailGates[0]!.resolve(makeDetailResponse());
    await listA;
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(3);

    detailGates[1]!.resolve(makeDetailResponse());
    await listB;
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(3);

    holdDetails = false;
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    const detailCallsBefore = state.http.mock.calls.filter(([url]) => String(url).endsWith('/shared-tasks/' + receipt.resourceId)).length;
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(state.http.mock.calls.filter(([url]) => String(url).endsWith('/shared-tasks/' + receipt.resourceId)).length).toBe(detailCallsBefore);
    expect(transportCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(4);

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(4);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    detailMemberId = 'guest-member-healed';
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.memberId).toBe('guest-member-healed');
    expect(transportCalls).toBe(5);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it('keeps parked provider shares in 30m->60m cooldown across hostOnline flicker and lets explicit same-memberId re-join clear local park while honoring Retry-After', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const admitted = await admitPrivateGuest('parked-cooldown-provider');
    primary = admitted.primary;
    stop = admitted.stop;
    const baseImpl = state.http.getMockImplementation()!;
    let hostOnline = true;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(String(url));
      if (host === 'friend.example.test' && pathname.endsWith('/received')) {
        return Response.json({
          shares: [{
            shareId: 'parked-cooldown-provider', memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
            hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
            status: admitted.guest.status, hostOnline, hostCapable: true,
          }],
        });
      }
      return baseImpl(url, init);
    });
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    state.http.mockClear();
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(65_000);
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    hostOnline = false;
    await providerShareApi.listReceived();
    hostOnline = true;
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1_000);
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(4);

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(4);

    primary.stop();
    stop();
    primary = undefined;
    stop = undefined;
    stopAgentNetSharing();
    state.files.clear();

    const taskReceipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'rejoin-retry-after-task', invitation: randomBytes(32).toString('base64url'),
      networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
    let taskTransportCalls = 0;
    let taskTransportMode: '404' | '429' = '429';
    state.http.mockImplementation(async (url: string) => {
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: taskReceipt.resourceId, memberId: 'member-rejoin', status: 'joined', created: false });
      if (url.endsWith('/sharing/transport')) {
        taskTransportCalls += 1;
        if (taskTransportMode === '429') return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      return Response.json({ sharedTasks: [] });
    });
    const taskLink = buildAgentNetSharingInvitation(taskReceipt, 'https://friend.example.test');
    await joinAgentNetSharedTask(taskLink, 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(taskTransportCalls).toBe(1);

    taskTransportMode = '404';
    await joinAgentNetSharedTask(taskLink, 'Guest');
    await vi.advanceTimersByTimeAsync(10);
    expect(taskTransportCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(179_000);
    expect(taskTransportCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(taskTransportCalls).toBe(2);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

it.each([
  { scenario: 'same member', memberId: 'first', wait: true },
  { scenario: 'new member', memberId: 'second', wait: true },
  { scenario: 'one hour Retry-After', memberId: 'second', wait: true },
  { scenario: 'clock rollback before rejoin', memberId: 'first', wait: true },
  { scenario: 'clock rollback after rejoin', memberId: 'first', wait: true },
  { scenario: 'wall clock reached deadline', memberId: 'first', wait: false },
  { scenario: 'expired deadline', memberId: 'first', wait: false },
  { scenario: 'no Retry-After', memberId: 'first', wait: false },
  { scenario: 'local backoff', memberId: 'first', wait: false },
  { scenario: 'different account', memberId: 'first', wait: false },
])('honors only active server deadlines after leaving and rejoining a shared task ($scenario)', async ({ scenario, memberId, wait }) => {
  vi.useFakeTimers();
  const owner = generateIdentity('task-host'), { bootstrap } = createPrivateNetwork('Shared tasks', owner);
  vi.setSystemTime(Date.now() + 3_600_000);
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'task', invitation: 'Q'.repeat(43),
    networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: owner.deviceId, region: 'global' as const };
  const link = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
  const peer = sharedTaskHostPeer(receipt.resourceId, owner.deviceId);
  const history = [{ id: 'previous-message', sessionId: 'session', content: 'Before leaving' }];
  const longWait = scenario === 'one hour Retry-After';
  const deadline = performance.now() + (longWait ? 600_000 : 180_000);
  let admitted = 'first';
  const attempts: string[] = [];
  state.http.mockImplementation(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: body.invitation === receipt.invitation ? 'task' : 'other',
      memberId: admitted, status: 'joined', created: true });
    if (url.endsWith('/leave')) return Response.json({ memberId: admitted, status: 'left' });
    if (!url.endsWith('/sharing/transport')) throw new Error('Unexpected request');
    attempts.push(body.resourceId);
    if (attempts.length === 1 && scenario !== 'local backoff') {
      const headers = scenario === 'no Retry-After' ? undefined : { 'Retry-After': longWait ? '3600' : '180' };
      return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers });
    }
    if (attempts.length === 1 || body.resourceId === 'other') return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof owner;
    const delegation = createDelegation(owner, bootstrap.ownerCertificate, { kind: 'shared-task', resourceId: receipt.resourceId, guest,
      scope: { memberId, guestSubject: agentNetSharingSubject('account-' + state.key, 'global', 'global'), memberVersion: 1 } });
    return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
      certificate: bootstrap.ownerCertificate, delegation });
  });
  vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
    const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
      send(raw: string) {
        const frame = JSON.parse(raw);
        const reply = (value: object) => queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, ...value })));
        if (frame.kind === 'hello') reply({ kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: 'self-device',
          userId: 'account-' + state.key, capabilities: ['shared-task-v2'] } });
        if (frame.kind === 'invoke' && frame.dst === owner.deviceId && frame.sharedTask?.sharedTaskId === receipt.resourceId
          && frame.payload.channel === 'local-db:messages:list' && frame.payload.args[0] === 'session') {
          reply({ kind: 'invoke-result', src: owner.deviceId, dst: 'self-device', id: frame.id, payload: { ok: true, result: history },
            sharedTask: { sharedTaskId: receipt.resourceId, source: { role: 'host' }, target: { role: 'guest', memberId } } });
        }
      },
      close() { socket.readyState = 3; socket.emit('close', 1000); },
      terminate() { socket.close(); },
    });
    setTimeout(() => socket.emit('open'), 0);
    return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
  });
  const options = { getWsUrl: () => 'wss://unused.example.test', getToken: async () => null,
    getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
  const primary = new RoutedDeviceLinkClient(options);
  let stop = bindAgentNetSharing(primary, options);
  try {
    await sharedTaskApi.join(link, 'Guest');
    const previous = primary.connectionFor(peer);
    const seed = agentNetSharingRoute('shared-task', 'task')!.seed;
    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(attempts).toEqual(['task']);
    await sharedTaskApi.leave('task');
    expect(agentNetSharingRoute('shared-task', 'task')?.retired).toBe(true);
    expect(previous.getStatus()).toBe('stopped');
    expect(primary.connectionFor(peer)).not.toBe(previous);
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(scenario === 'expired deadline' ? 180_000 : 10_000);
    expect(attempts).toEqual(['task']);
    if (scenario === 'different account') {
      state.key = 'owner-b';
      stop = bindAgentNetSharing(primary, options);
    }
    admitted = memberId;
    if (scenario === 'clock rollback before rejoin') vi.setSystemTime(Date.now() - 3_600_000);
    if (scenario === 'wall clock reached deadline') vi.setSystemTime(Date.now() + 180_000);
    await sharedTaskApi.join(link, 'Guest');
    const current = agentNetSharingRoute('shared-task', 'task')!;
    expect(current).toMatchObject({ memberId, retired: false });
    expect(current.seed).not.toBe(seed);
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    if (wait) {
      expect(attempts).toEqual(['task']);
      if (scenario === 'clock rollback after rejoin') vi.setSystemTime(Date.now() - 3_600_000);
      await sharedTaskApi.join(buildAgentNetSharingInvitation({ ...receipt, resourceId: 'other', invitation: 'A'.repeat(43) },
        'https://friend.example.test'), 'Guest');
      await vi.advanceTimersByTimeAsync(10);
      expect(attempts).toEqual(['task', 'other']);
      await sharedTaskApi.leave('other');
      await vi.advanceTimersByTimeAsync(deadline - performance.now() - 1);
      expect(attempts).toEqual(['task', 'other']);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(attempts.filter(id => id === 'task')).toHaveLength(2);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    await expect(primary.invoke(peer, { channel: 'local-db:messages:list', args: ['session', {}] }))
      .resolves.toEqual({ ok: true, result: history });
  } finally {
    primary.stop();
    stop();
  }
});

it.each([false, true])('preserves a renewal Retry-After after 4410 across list revival and re-join (leave first: %s)', async leaveFirst => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const oldApi = state.api;
    state.api = new AgentNetClient(oldApi.base, oldApi.identity, oldApi.certificate, oldApi.rootPublicKey, undefined, { fetch: state.http });
    const owner = generateIdentity('renew-429-host'), { bootstrap } = createPrivateNetwork('Renew 429 network', owner);
    const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'renew-429-post-close', invitation: 'R'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: owner.deviceId, region: 'global' as const };
    const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
      ownerAccountId: 'remote-owner', title: 'Renew 429 Post Close', status: 'active', revision: 1 };
    let transportCalls = 0;
    let pendingRenew: PromiseWithResolvers<Response> | null = null;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'member-renew', status: 'joined', created: false });
      if (url.endsWith('/leave')) return Response.json({ memberId: 'member-renew', status: 'left' });
      if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) return Response.json({ sharedTasks: [guestRow] });
      if (url.endsWith('/sharing/transport')) {
        transportCalls += 1;
        if (transportCalls === 1) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof owner;
          const delegation = createDelegation(owner, bootstrap.ownerCertificate, {
            kind: 'shared-task', resourceId: receipt.resourceId, guest,
            scope: { memberId: 'member-renew', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
            now: Date.now(), lifetimeMs: 65_000,
          });
          return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
            certificate: bootstrap.ownerCertificate, delegation });
        }
        if (transportCalls === 2) {
          pendingRenew = Promise.withResolvers<Response>();
          return pendingRenew.promise;
        }
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      return Response.json({ sharedTasks: [] });
    });
    const sockets: Array<EventEmitter & { readyState: number; bufferedAmount: number; close: () => void; terminate: () => void; send: (raw: string) => void; replaceClient: ReturnType<typeof vi.fn> }> = [];
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      const s = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        replaceClient: vi.fn(async () => undefined),
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') queueMicrotask(() => s.emit('message', JSON.stringify({
            v: 1, kind: 'hello-ack',
            payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-owner-a', capabilities: ['shared-task-v1'] },
          })));
          if (frame.kind === 'ping') queueMicrotask(() => s.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
        },
        close() { if (s.readyState === 3) return; s.readyState = 3; s.emit('close', 1000); },
        terminate() { s.close(); },
      });
      sockets.push(s);
      setTimeout(() => s.emit('open'), 0);
      return s as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    const taskLink = buildAgentNetSharingInvitation(receipt, 'https://friend.example.test');
    await joinAgentNetSharedTask(taskLink, 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId);
    primary.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(transportCalls).toBe(1);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_500);
    expect(transportCalls).toBe(2);
    expect(pendingRenew).not.toBeNull();

    const dead = primary.connectionFor(peer);
    sockets[0]!.readyState = 3;
    sockets[0]!.emit('close', 4410);
    await vi.advanceTimersByTimeAsync(10);
    expect(dead.getConnectionIssue()?.kind).toBe('device-removed');

    pendingRenew!.resolve(Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } }));
    await vi.advanceTimersByTimeAsync(10);

    await vi.advanceTimersByTimeAsync(30_000);
    await listAgentNetSharedTasks(vi.fn());
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.connectionFor(peer)).toBe(dead);
    expect(transportCalls).toBe(2);

    if (leaveFirst) await sharedTaskApi.leave(receipt.resourceId);
    await joinAgentNetSharedTask(taskLink, 'Guest');
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(155_000);
    expect(transportCalls).toBe(3);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});
it('keeps a joined guest task listed while its origin list request fails and falls back to the pending peer after restart', async () => {
  const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId: 'rejected-origin-task', invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const };
  const guestRow = { sharedTaskId: receipt.resourceId, sessionId: 'remote-session', hostDeviceId: receipt.hostDeviceId,
    ownerAccountId: 'remote-owner', title: 'Rejected origin', revision: 1 };
  let fail = false;
  state.http.mockImplementation(async (url: string) => {
    if (url.endsWith('/join')) return Response.json({ sharedTaskId: receipt.resourceId, memberId: 'guest-member', status: 'joined', created: true });
    if (isFriendSharingOrigin(url) && url.endsWith('/shared-tasks')) {
      if (fail) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
      return Response.json({ sharedTasks: [guestRow] });
    }
    return Response.json({ sharedTasks: [] });
  });
  await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, FRIEND_SHARING_ORIGIN), 'Guest');
  const list = () => listAgentNetSharedTasks(vi.fn()) as Promise<{ sharedTasks: unknown[]; unavailableSharedTaskIds: string[]; authorityIncomplete?: true; pendingGuestPeers?: Set<string> }>;
  await expect(list()).resolves.toMatchObject({ sharedTasks: [guestRow] });
  fail = true;
  const retained = await list();
  expect(retained.authorityIncomplete).toBe(true);
  expect(retained.sharedTasks).toEqual([guestRow]);
  expect(retained.unavailableSharedTaskIds).toContain(receipt.resourceId);
  expect(retained.pendingGuestPeers).toBeUndefined();
  expect(agentNetSharingRoute('shared-task', receipt.resourceId)?.retired).toBe(false);
  stopAgentNetSharing();
  const pending = await list();
  expect(pending.authorityIncomplete).toBe(true);
  expect(pending.sharedTasks).toEqual([]);
  expect(pending.pendingGuestPeers).toEqual(new Set([sharedTaskHostPeer(receipt.resourceId, receipt.hostDeviceId)]));
});

it('preserves remaining cached invitations after forgetting one declined invitation when the next refresh fails', async () => {
  const invitedAt = '2026-12-28T00:00:00.000Z';
  const invA = {
    shareId: 'share-inv-a',
    memberId: 'mem-inv-a',
    providerId: 'anthropic',
    providerLabel: 'Claude A',
    hostDeviceId: 'host-a',
    deviceName: 'Cindy',
    owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' as const },
    invitedAt,
    ownerPaused: false,
  };
  const invB = {
    shareId: 'share-inv-b',
    memberId: 'mem-inv-b',
    providerId: 'openai',
    providerLabel: 'OpenAI B',
    hostDeviceId: 'host-b',
    deviceName: 'Cindy',
    owner: { displayName: 'Bob', avatarUrl: null, region: 'cn' as const },
    invitedAt,
    ownerPaused: false,
  };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  let failLegacy = false;
  state.card.mockImplementation(async (endpoint: string) => {
    if (endpoint === '/api/device-link/provider-shares/received') {
      if (failLegacy) throw Object.assign(new Error('network down'), { status: 503 });
      return { shares: [], invitations: [invA, invB] };
    }
    return { shares: [] };
  });

  const initial = await providerShareApi.listReceived();
  expect(initial.invitations?.map((item) => item.memberId)).toEqual(['mem-inv-a', 'mem-inv-b']);

  forgetAgentNetProviderShareMember('mem-inv-a', null);
  failLegacy = true;
  const fallback = await providerShareApi.listReceived();
  expect(fallback.invitations?.map((item) => item.memberId)).toEqual(['mem-inv-b']);
});

it('omits invitations when offline past the 120s authority grace window and restores authoritative empty lists on reconnect', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const invA = {
    shareId: 'share-offline-a',
    memberId: 'mem-offline-a',
    providerId: 'anthropic',
    providerLabel: 'Claude A',
    hostDeviceId: 'host-a',
    deviceName: 'Cindy',
    owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' as const },
    invitedAt: '2026-12-28T00:00:00.000Z',
    ownerPaused: false,
  };
  state.allowLegacy = true;
  state.agentNetEnabled = false;
  let mode: 'initial' | 'offline' | 'old-server-empty' = 'initial';
  state.card.mockImplementation(async (endpoint: string) => {
    if (endpoint === '/api/device-link/provider-shares/received') {
      if (mode === 'offline') throw Object.assign(new Error('network down'), { status: 503 });
      if (mode === 'old-server-empty') return { shares: [] };
      return { shares: [], invitations: [invA] };
    }
    return { shares: [] };
  });
  try {
    const initial = await providerShareApi.listReceived();
    expect(initial.invitations?.map((item) => item.memberId)).toEqual(['mem-offline-a']);

    mode = 'offline';
    await vi.advanceTimersByTimeAsync(150_000);
    const expired = await providerShareApi.listReceived();
    expect(expired.invitations).toBeUndefined();

    mode = 'old-server-empty';
    const recovered = await providerShareApi.listReceived();
    expect(recovered.invitations).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

describe('sharing of a deleted connection across sharing networks', () => {
  const old = { shareId: 'old-share', providerId: 'team-api', providerLabel: 'Team API', hostDeviceId: 'self-device',
    createdAt: '2026-12-01T00:00:00Z', requests: [], links: [],
    members: [{ memberId: 'old-member', displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: '2026-12-01T00:00:00Z' }] };

  function setup() {
    let legacyShares = [structuredClone(old)];
    const legacyReads = vi.fn();
    state.http.mockImplementation(async (url: string) =>
      Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
    state.card.mockImplementation(async (path: string) => {
      if (!path.endsWith('/provider-shares')) return unitIdentityCard();
      legacyReads();
      return { shares: legacyShares };
    });
    state.api = new AgentNetClient(state.api.base, state.api.identity, state.api.certificate, state.api.rootPublicKey, undefined, { fetch: state.http });
    const withdrawn = new Set<string>();
    const cleanup = createProviderShareDeletionCleanup({
      captureCurrent: () => () => undefined,
      afterPolicyChanges: work => work(),
      blocked: () => reachableProviderShareSources().filter(source => !withdrawn.has(source))
        .map(source => ({ providerId: 'team-api', source })),
      deviceId: () => 'self-device',
      async listOwned() {
        const shares = await providerShareApi.listOwned();
        return { shares, sourceOf: ownedProviderShareSource,
          confirmed: source => providerShareSourceConfirmed(source, key => shares.authorityConfirmed?.(key) === true) };
      },
      revokeLink: async () => undefined,
      rejectRequest: async () => undefined,
      removeMember: async () => { legacyShares = []; },
      confirm: async (_providerId, sources) => { sources.forEach(source => withdrawn.add(source)); },
      warn: () => undefined,
    });
    return { withdrawn, cleanup, legacyReads, legacyShares: () => legacyShares };
  }

  it('opens encrypted sharing without vouching for the source that encrypted-only mode does not read', async () => {
    const f = setup();
    await f.cleanup.run();
    expect(f.legacyReads).not.toHaveBeenCalled();
    expect(f.withdrawn.has(newProviderShareSource())).toBe(true);
    expect(f.withdrawn.has(legacyProviderShareSource())).toBe(false);
    expect(ownedProviderShareSource(old.shareId)).toBe(legacyProviderShareSource());

    state.allowLegacy = true;
    expect(f.withdrawn.has(ownedProviderShareSource(old.shareId))).toBe(false);
    await f.cleanup.run();
    expect(f.legacyShares()).toEqual([]);
    expect(f.withdrawn.has(legacyProviderShareSource())).toBe(true);
  });

  it('does not vouch for an encrypted network this computer cannot reach right now', async () => {
    const encrypted = newProviderShareSource();
    const f = setup();
    state.allowLegacy = true;
    state.agentNetActive = false;
    await f.cleanup.run();
    expect(f.withdrawn.has(legacyProviderShareSource())).toBe(true);
    expect(f.withdrawn.has(encrypted)).toBe(false);
    state.agentNetActive = true;
    expect(reachableProviderShareSources()).toContain(encrypted);
  });

  it('recognizes the same sharing services after their addresses change', () => {
    const before = newProviderShareSource(), legacy = legacyProviderShareSource();
    state.listEndpoint = 'https://moved-list.example.test';
    expect(legacyProviderShareSource()).toBe(legacy);
    state.api = new AgentNetClient('https://moved.example.test', state.api.identity, state.api.certificate, state.api.rootPublicKey);
    expect(newProviderShareSource()).toBe(before);
  });
});

it('backs off and parks provider shares on repeated AGENT_NET_SHARING_HOST_UNAVAILABLE, fails waitUntilOnline fast, single-probes on hostOnline recovery, and notifies catalog recovery', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  const recovered: string[] = [];
  const offRecovered = onAgentNetProviderShareRecovered((shareId) => { recovered.push(shareId); });
  try {
    const hostOwner = generateIdentity('remote-host');
    const { bootstrap } = createPrivateNetwork('Host Unavailable Park', hostOwner);
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    const resourceId = 'host-unavailable-park-share';
    const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId, invitation: 'U'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: hostOwner.deviceId, region: 'global' as const };
    const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'))!;
    const later = new Date(Date.now() + 60_000).toISOString();
    const owner = { displayName: 'Owner', avatarUrl: null, region: 'global' };
    let hostOnline = true;
    let hostReady = false;
    let requestCounter = 0;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(String(url));
      if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (pathname.endsWith('/provider-shares/preview')) return Response.json({ shareId: resourceId, providerId: 'claude', providerLabel: 'Remote',
        deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
      if (pathname.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'guest-req', status: 'pending', pairingCode: '1234', expiresAt: later });
      if (pathname.includes('/provider-shares/requests/')) return Response.json({ requestId: 'guest-req', status: 'approved', pairingCode: '1234',
        expiresAt: later, shareId: resourceId, memberId: 'guest-member' });
      if (pathname.endsWith('/sharing/transport')) {
        requestCounter += 1;
        if (hostReady) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof hostOwner;
          const delegation = createDelegation(hostOwner, bootstrap.ownerCertificate, {
            kind: 'provider-share', resourceId, guest,
            scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
            now: Date.now(), lifetimeMs: 600_000,
          });
          return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
            certificate: bootstrap.ownerCertificate, delegation });
        }
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
        });
      }
      if (pathname.endsWith('/sharing/transport/status')) {
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
        });
      }
      if (host !== 'friend.example.test') return Response.json({ shares: [] });
      return Response.json({
        shares: [{
          shareId: resourceId, memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
          hostDeviceId: hostOwner.deviceId, deviceName: 'Owner', owner, status: 'active', hostOnline, hostCapable: true,
        }],
      });
    });
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-' + state.key, capabilities: ['provider-share-v1'] },
            })));
          }
        },
        close() { socket.readyState = 3; socket.emit('close', 1000); },
        terminate() { socket.close(); },
        replaceClient: vi.fn(),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
    await providerShareApi.getRequest('guest-req');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = providerShareHostPeer(resourceId, hostOwner.deviceId);
    const transportCalls = () => state.http.mock.calls.filter(([url]) => String(url).endsWith('/sharing/transport')).length;

    primary.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(transportCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(transportCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transportCalls()).toBe(2);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(transportCalls()).toBe(3);

    await vi.advanceTimersByTimeAsync(160_000);
    expect(transportCalls()).toBe(4);

    await vi.advanceTimersByTimeAsync(340_000);
    expect(transportCalls()).toBe(5);

    await vi.advanceTimersByTimeAsync(940_000);
    expect(transportCalls()).toBe(6);

    await expect(primary.connectionFor(peer).waitUntilOnline(5_000)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(transportCalls()).toBe(6);

    hostOnline = false;
    await providerShareApi.listReceived();
    hostOnline = true;
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transportCalls()).toBe(7);

    hostOnline = false;
    await providerShareApi.listReceived();
    hostOnline = true;
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transportCalls()).toBe(7);

    await vi.advanceTimersByTimeAsync(65_000);
    hostReady = true;
    hostOnline = false;
    await providerShareApi.listReceived();
    hostOnline = true;
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transportCalls()).toBe(8);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    expect(recovered).toEqual([resourceId]);
  } finally {
    offRecovered();
    primary?.stop();
    stop?.();
  }
});

it('keeps standby carrier alive and allows cached-grant reconnect on resume while hostOnline is false', async () => {
  vi.useFakeTimers();
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const hostOwner = generateIdentity('host-cached-grant-resume');
    const { bootstrap } = createPrivateNetwork('Cached Grant Resume', hostOwner);
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    const resourceId = 'cached-grant-resume-provider';
    const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId, invitation: 'C'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: hostOwner.deviceId, region: 'global' as const };
    const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'))!;
    const later = new Date(Date.now() + 60_000).toISOString();
    const owner = { displayName: 'Owner', avatarUrl: null, region: 'global' };
    let hostOnline = true;
    let pings = 0;
    let transportCalls = 0;
    const createdSockets: Array<EventEmitter & { readyState: number; close: () => void }> = [];
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(String(url));
      if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (pathname.endsWith('/provider-shares/preview')) return Response.json({ shareId: resourceId, providerId: 'claude', providerLabel: 'Remote',
        deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
      if (pathname.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'guest-req', status: 'pending', pairingCode: '1234', expiresAt: later });
      if (pathname.includes('/provider-shares/requests/')) return Response.json({ requestId: 'guest-req', status: 'approved', pairingCode: '1234',
        expiresAt: later, shareId: resourceId, memberId: 'guest-member' });
      if (pathname.endsWith('/sharing/transport')) {
        transportCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof hostOwner;
        const delegation = createDelegation(hostOwner, bootstrap.ownerCertificate, {
          kind: 'provider-share', resourceId, guest,
          scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
          now: Date.now(), lifetimeMs: 600_000,
        });
        return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
          certificate: bootstrap.ownerCertificate, delegation });
      }
      if (host !== 'friend.example.test') return Response.json({ shares: [] });
      return Response.json({
        shares: [{
          shareId: resourceId, memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
          hostDeviceId: hostOwner.deviceId, deviceName: 'Owner', owner, status: 'active', hostOnline, hostCapable: true,
        }],
      });
    });
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      const socket: EventEmitter & { readyState: number; bufferedAmount: number; send: (raw: string) => void; close: () => void; terminate: () => void; replaceClient: ReturnType<typeof vi.fn>; relayConnected: ReturnType<typeof vi.fn>; closing: ReturnType<typeof vi.fn> } = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-' + state.key, capabilities: ['provider-share-v1'] },
            })));
          } else if (frame.kind === 'ping') {
            pings += 1;
            queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
          }
        },
        close() { socket.readyState = 3; socket.emit('close', 1000); },
        terminate() { socket.close(); },
        replaceClient: vi.fn(),
        relayConnected: vi.fn(() => socket.readyState === 1),
        closing: vi.fn(() => socket.readyState !== 1),
      });
      createdSockets.push(socket);
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
    await providerShareApi.getRequest('guest-req');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = providerShareHostPeer(resourceId, hostOwner.deviceId);

    await providerShareApi.listReceived();
    primary.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    expect(transportCalls).toBe(1);

    const pingsBefore = pings;
    hostOnline = false;
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    expect(pings).toBeGreaterThan(pingsBefore);

    primary.connectionFor(peer).restartConnection('system-resume');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createdSockets).toHaveLength(2);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    expect(transportCalls).toBe(1);
  } finally {
    primary?.stop();
    stop?.();
  }
});

it('preserves provider-share recovery notification across a socket handshake failure after timed host-unavailable retry', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  const recovered: string[] = [];
  const offRecovered = onAgentNetProviderShareRecovered((shareId) => { recovered.push(shareId); });
  try {
    const hostOwner = generateIdentity('remote-host-handshake-fail');
    const { bootstrap } = createPrivateNetwork('Handshake Fail Recovery', hostOwner);
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    const resourceId = 'handshake-fail-recovery-share';
    const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId, invitation: 'W'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: hostOwner.deviceId, region: 'global' as const };
    const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'))!;
    const later = new Date(Date.now() + 60_000).toISOString();
    const owner = { displayName: 'Owner', avatarUrl: null, region: 'global' };
    let transportCalls = 0;
    let socketAttempts = 0;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(String(url));
      if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (pathname.endsWith('/provider-shares/preview')) return Response.json({ shareId: resourceId, providerId: 'claude', providerLabel: 'Remote',
        deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
      if (pathname.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'guest-req', status: 'pending', pairingCode: '1234', expiresAt: later });
      if (pathname.includes('/provider-shares/requests/')) return Response.json({ requestId: 'guest-req', status: 'approved', pairingCode: '1234',
        expiresAt: later, shareId: resourceId, memberId: 'guest-member' });
      if (pathname.endsWith('/sharing/transport')) {
        transportCalls += 1;
        if (transportCalls === 1) {
          return Response.json({
            id: 'pending-1', status: 'pending', networkId: receipt.networkId,
            rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof hostOwner;
        const delegation = createDelegation(hostOwner, bootstrap.ownerCertificate, {
          kind: 'provider-share', resourceId, guest,
          scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
          now: Date.now(), lifetimeMs: 600_000,
        });
        return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
          certificate: bootstrap.ownerCertificate, delegation });
      }
      if (pathname.endsWith('/sharing/transport/status')) {
        return Response.json({
          id: 'pending-1', status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
        });
      }
      if (host !== 'friend.example.test') return Response.json({ shares: [] });
      return Response.json({
        shares: [{
          shareId: resourceId, memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
          hostDeviceId: hostOwner.deviceId, deviceName: 'Owner', owner, status: 'active', hostOnline: true, hostCapable: true,
        }],
      });
    });
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      socketAttempts += 1;
      if (socketAttempts === 1) throw new Error('TRANSIENT_SOCKET_HANDSHAKE_FAILURE');
      const socket: EventEmitter & { readyState: number; bufferedAmount: number; send: (raw: string) => void; close: () => void; terminate: () => void; replaceClient: ReturnType<typeof vi.fn>; relayConnected: ReturnType<typeof vi.fn>; closing: ReturnType<typeof vi.fn> } = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-' + state.key, capabilities: ['provider-share-v1'] },
            })));
          } else if (frame.kind === 'ping') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
          }
        },
        close() { socket.readyState = 3; socket.emit('close', 1000); },
        terminate() { socket.close(); },
        replaceClient: vi.fn(),
        relayConnected: vi.fn(() => socket.readyState === 1),
        closing: vi.fn(() => socket.readyState !== 1),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
    await providerShareApi.getRequest('guest-req');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = providerShareHostPeer(resourceId, hostOwner.deviceId);

    primary.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(transportCalls).toBe(1);
    expect(socketAttempts).toBe(0);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(transportCalls).toBe(2);
    expect(socketAttempts).toBe(2);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
    expect(recovered).toEqual([resourceId]);
  } finally {
    offRecovered();
    primary?.stop();
    stop?.();
  }
});

it('keeps Desktop shared-task half-open probes running on repeated AGENT_NET_SHARING_HOST_UNAVAILABLE while primary is offline', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const hostOwner = generateIdentity('remote-shared-task-host');
    const { bootstrap } = createPrivateNetwork('Shared Task Half Open', hostOwner);
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    const resourceId = 'shared-task-half-open-offline-primary';
    const receipt = { v: 2 as const, kind: 'shared-task' as const, resourceId, invitation: 'X'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: hostOwner.deviceId, region: 'global' as const };
    let transportCalls = 0;
    let requestCounter = 0;
    let hostAvailable = false;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith('/join')) return Response.json({ sharedTaskId: resourceId, memberId: 'guest-member', status: 'joined', created: true });
      if (pathname.endsWith('/sharing/transport')) {
        transportCalls += 1;
        requestCounter += 1;
        if (hostAvailable) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof hostOwner;
          const delegation = createDelegation(hostOwner, bootstrap.ownerCertificate, {
            kind: 'shared-task', resourceId, guest,
            scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
            now: Date.now(),
          });
          return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
            certificate: bootstrap.ownerCertificate, delegation });
        }
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
        });
      }
      if (pathname.endsWith('/sharing/transport/status')) {
        return Response.json({
          id: `pending-${requestCounter}`, status: 'pending', networkId: receipt.networkId,
          rootPublicKey: receipt.rootPublicKey, certificate: bootstrap.ownerCertificate,
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      const socket: EventEmitter & { readyState: number; bufferedAmount: number; send: (raw: string) => void; close: () => void; terminate: () => void; replaceClient: ReturnType<typeof vi.fn>; relayConnected: ReturnType<typeof vi.fn>; closing: ReturnType<typeof vi.fn> } = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-' + state.key, capabilities: ['shared-task-v1'] },
            })));
          } else if (frame.kind === 'ping') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
          }
        },
        close() { socket.readyState = 3; socket.emit('close', 1000); },
        terminate() { socket.close(); },
        replaceClient: vi.fn(),
        relayConnected: vi.fn(() => socket.readyState === 1),
        closing: vi.fn(() => socket.readyState !== 1),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'), 'Guest');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = sharedTaskHostPeer(resourceId, hostOwner.deviceId);

    primary.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(transportCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(transportCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transportCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(transportCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(160_000);
    expect(transportCalls).toBe(4);

    await vi.advanceTimersByTimeAsync(340_000);
    expect(transportCalls).toBe(5);

    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(transportCalls).toBe(6);

    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(transportCalls).toBe(6);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(transportCalls).toBe(7);

    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(transportCalls).toBe(7);

    hostAvailable = true;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(transportCalls).toBe(8);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
  } finally {
    primary?.stop();
    stop?.();
  }
});

it('reconnects after a 429 Retry-After when a paused provider share resumes active before the server deadline', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  let primary: RoutedDeviceLinkClient | undefined;
  let stop: (() => void) | undefined;
  try {
    const hostOwner = generateIdentity('remote-host-paused-429');
    const { bootstrap } = createPrivateNetwork('Paused 429 Resume', hostOwner);
    const old = state.api;
    state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
    const resourceId = 'paused-429-resume-share';
    const receipt = { v: 2 as const, kind: 'provider-share' as const, resourceId, invitation: 'Y'.repeat(43),
      networkId: bootstrap.networkId, rootPublicKey: bootstrap.rootPublicKey, hostDeviceId: hostOwner.deviceId, region: 'global' as const };
    const resolved = resolveAgentNetProviderShareLink(buildAgentNetSharingInvitation(receipt, 'https://friend.example.test'))!;
    const later = new Date(Date.now() + 60_000).toISOString();
    const owner = { displayName: 'Owner', avatarUrl: null, region: 'global' };
    let shareStatus: 'active' | 'paused' = 'active';
    let transportCalls = 0;
    let releaseFirstTransport: (() => void) | undefined;
    state.http.mockImplementation(async (url: string, init?: RequestInit) => {
      const { host, pathname } = new URL(String(url));
      if (pathname.endsWith('/sharing-origins')) return Response.json({ origins: [] });
      if (pathname.endsWith('/provider-shares/preview')) return Response.json({ shareId: resourceId, providerId: 'claude', providerLabel: 'Remote',
        deviceName: 'Owner', owner, state: 'unused', expiresAt: later });
      if (pathname.endsWith('/provider-shares/requests')) return Response.json({ requestId: 'guest-req', status: 'pending', pairingCode: '1234', expiresAt: later });
      if (pathname.includes('/provider-shares/requests/')) return Response.json({ requestId: 'guest-req', status: 'approved', pairingCode: '1234',
        expiresAt: later, shareId: resourceId, memberId: 'guest-member' });
      if (pathname.endsWith('/sharing/transport')) {
        transportCalls += 1;
        if (transportCalls === 1) {
          await new Promise<void>((resolve) => { releaseFirstTransport = resolve; });
          return Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '120' } });
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const guest = { deviceId: 'self-device', signingKey: body.signingKey, transportKey: body.transportKey } as typeof hostOwner;
        const delegation = createDelegation(hostOwner, bootstrap.ownerCertificate, {
          kind: 'provider-share', resourceId, guest,
          scope: { memberId: 'guest-member', guestSubject: agentNetSharingSubject('account-owner-a', 'global', 'global'), memberVersion: 1 },
          now: Date.now(),
        });
        return Response.json({ id: delegation.id, status: 'ready', networkId: receipt.networkId, rootPublicKey: receipt.rootPublicKey,
          certificate: bootstrap.ownerCertificate, delegation });
      }
      if (host !== 'friend.example.test') return Response.json({ shares: [] });
      return Response.json({
        shares: [{
          shareId: resourceId, memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
          hostDeviceId: hostOwner.deviceId, deviceName: 'Owner', owner, status: shareStatus, hostOnline: true, hostCapable: true,
        }],
      });
    });
    vi.mocked(openScopedAgentNetAppSocket).mockImplementation(async () => {
      const socket: EventEmitter & { readyState: number; bufferedAmount: number; send: (raw: string) => void; close: () => void; terminate: () => void; replaceClient: ReturnType<typeof vi.fn>; relayConnected: ReturnType<typeof vi.fn>; closing: ReturnType<typeof vi.fn> } = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send(raw: string) {
          const frame = JSON.parse(raw);
          if (frame.kind === 'hello') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'self-device', userId: 'account-' + state.key, capabilities: ['provider-share-v1'] },
            })));
          } else if (frame.kind === 'ping') {
            queueMicrotask(() => socket.emit('message', JSON.stringify({ v: 1, kind: 'pong' })));
          }
        },
        close() { socket.readyState = 3; socket.emit('close', 1000); },
        terminate() { socket.close(); },
        replaceClient: vi.fn(),
        relayConnected: vi.fn(() => socket.readyState === 1),
        closing: vi.fn(() => socket.readyState !== 1),
      });
      setTimeout(() => socket.emit('open'), 0);
      return socket as unknown as Awaited<ReturnType<typeof openScopedAgentNetAppSocket>>;
    });

    await resolved.api.sendRequest(resolved.invitation, 'unit-display-card');
    await providerShareApi.getRequest('guest-req');
    const options = { getWsUrl: () => 'wss://unavailable.example.test', getToken: async () => null,
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => { throw new Error('PRIMARY_MUST_NOT_BE_REQUIRED'); } };
    primary = new RoutedDeviceLinkClient(options);
    stop = bindAgentNetSharing(primary, options);
    const peer = providerShareHostPeer(resourceId, hostOwner.deviceId);

    primary.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls).toBe(1);

    shareStatus = 'paused';
    await providerShareApi.listReceived();
    releaseFirstTransport?.();
    await vi.advanceTimersByTimeAsync(10);

    shareStatus = 'active';
    await providerShareApi.listReceived();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transportCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(transportCalls).toBe(2);
    expect(primary.connectionFor(peer).getStatus()).toBe('online');
  } finally {
    primary?.stop();
    stop?.();
  }
});
