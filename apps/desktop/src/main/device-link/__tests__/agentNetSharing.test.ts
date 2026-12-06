/** Test value: real Main sharing vault/API + real SDK request signatures.
 * Agent-Net independent/self-hosted parity and credential isolation; old API
 * tests mocked this boundary and SDK tests did not exercise OS-vault selection.
 * Minimal failures: a private relay receives a Bearer token; a conflicting root
 * retargets a saved resource; an account change publishes a late join.
 * Unit: memory filesystem/OS-vault/auth/network boundaries; no user data/I/O.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import { dialog } from 'electron';
import { createDelegation, generateIdentity, createPrivateNetwork, issueCertificate, signature, verifyRequestProof } from '@cindy/agent-net-relay';
import { agentNetSharingSubject, delegationPayload, type Delegation } from '@cindy/agent-net-protocol';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net';
import { RoutedDeviceLinkClient, providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareOwned } from '@cindy/device-link';
const state = vi.hoisted(() => ({ key: 'owner-a', pending: false, api: null as any,
  relay: null as any, config: null as any, allowLegacy: false, privateSharing: false,
  files: new Map<string, string>(), writes: [] as string[], http: vi.fn(), card: vi.fn(), agentNetEnabled: true, onlyEncrypted: false,
  relayConnected: true,
  sessionRoute: null as null | ((peer: string) => unknown),
  diagnostic: vi.fn(),
  scopedTarget: vi.fn(), selection: 'selected-private', listEndpoint: 'https://auth.example.test', generation: 0, projection: 0,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: state.diagnostic, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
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
  decryptString: (value: Buffer) => value.toString().slice('unit-vault:'.length),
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
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: (name: string) => name === 'deviceLinkApiBaseUrl' ? state.listEndpoint : 'https://auth.example.test' }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.card }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: state.http }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null }));
vi.mock('../../localDb/sharedTasks.js', () => ({ createSharedTaskJournal: () => ({ latest: async () => [] }) }));
vi.mock('../selfHostedRelayConfig.js', () => ({ secureStorageAvailable: () => true,
  readRelayConfig: () => state.config,
  relayDataPath: (area: string, file: string) => '/unit-only-vault/' + state.key + '/' + (area === 'agent-net' ? (file === 'sharing-v3.enc' ? file : 'sharing.enc') : area + '/' + file) }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => state.relay }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ agentNetEnabled: state.agentNetEnabled, remoteControlEnabled: true }) }));
vi.mock('../providerShareAvailability.js', () => ({ prepareShareAvailability: async () => null }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true }));
vi.mock('../../maker-host/pluginEngineRemoteUse.js', () => ({ isPluginEngineOfferedToGuests: () => true }));
// Production accessors refuse a pending account boundary; only the outgoing
// variants used by the handover close still resolve the old owner's client.
vi.mock('../agentNetRuntime.js', () => ({ supportsPrivateAgentNetSharing: () => state.privateSharing, currentAgentNetClient: () => state.pending ? null : state.api, isAgentNetActive: () => true,
  agentNetRelayConnected: () => state.relayConnected,
  currentAgentNetScopedTarget: state.scopedTarget,
  outgoingAgentNetClient: () => state.api, outgoingAgentNetClientForRelay: () => { throw new Error('AGENT_NET_IDENTITY_MISMATCH'); },
  agentNetAllowsLegacy: () => state.allowLegacy, agentNetOnlyEncryptedByUser: () => state.onlyEncrypted, agentNetSelectionKey: () => state.selection, agentNetClientForRelay: () => null,
  openScopedAgentNetAppSocket: vi.fn(), setAgentNetScopedSessionRoute: (route: (peer: string) => unknown) => { state.sessionRoute = route; } }));
import { selectedAgentNetSharingRoute, rememberAgentNetSharingService, requestAgentNetSharing,
  joinAgentNetSharedTask, agentNetSharingRoute, stopAgentNetSharing, captureAgentNetSharingBoundaryClose, bindAgentNetSharing,
  listAgentNetSharedTasks, rememberAgentNetSharingHost, retireAgentNetSharingGuest, forgetAgentNetSharingRelay,
  waitAgentNetProviderExecutorProof, checkAgentNetProviderExecutor, wakeAgentNetSharing } from '../agentNetSharing.js';
import { checkProviderShareDelegation, isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, resolveAgentNetProviderShareLink, providerShareApi, providerShareLinkFor, providerShareHiddenByEncryptedOnly } from '../providerShareApi.js';
import { openScopedAgentNetAppSocket } from '../agentNetRuntime.js';
import { exportProviderShareRoster } from '../providerShareRosterExport.js';
import { onProviderShareAuthorityObservation } from '../providerShareListContinuity.js';
import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import { remoteAgentLinkError } from '../../remote-agent/controller/runClient.js';
import { createInboundDispatch } from '../dispatch.js';
import { createBroadcastTap } from '../broadcastTapCore.js';
import * as broadcastTap from '../broadcast-tap.js';
import { MAX_SHARED_TASK_TOPICS } from '../sharedTaskDispatch.js';
import { TASK_TAG_CHANNEL } from '../../localDb/ipc/taskTagService.js';
import { RECOVERY_CHECKPOINT_MARKER } from '../../maker-ipc/recoveryCoordinator.js';
import { canRetrySharedTaskRecovery, sharedTaskFailureReason } from '../../../shared/sharedTaskRecovery.js';
import { startProviderShareHost, stopProviderShareHost, refreshProviderShareHost, providerShareGuestAccess,
  providerShareGuestDenial, providerShareMemberMatcher, getProviderShareHostCompleteSnapshot, getProviderShareHostLoadedSnapshot, applyLocalMemberChange, verifyProviderShareMemberGeneration } from '../providerShareHost.js';
/** Account-service identity card shape: a JWT whose iat/exp the client reads for its lifetime. */
const UNIT_CARD_SIGNATURE = 'unit-limited-identity-card';
function unitIdentityCard() {
  const iat = Math.floor(Date.now() / 1000), exp = iat + 300;
  return { card: ['e30', Buffer.from(JSON.stringify({ iat, exp })).toString('base64url'), UNIT_CARD_SIGNATURE].join('.'),
    expiresAt: new Date(exp * 1000).toISOString() };
}
beforeEach(() => {
  state.generation++; // Each unit case starts with a fresh account generation.
  state.projection = 0;
  state.key = 'owner-a'; state.pending = false; state.files.clear(); state.writes = [];
  state.relay = null; state.config = null; state.agentNetEnabled = true; state.onlyEncrypted = false; state.allowLegacy = false;
  state.relayConnected = true;
  state.privateSharing = false;
  state.selection = 'selected-private'; state.listEndpoint = 'https://auth.example.test';
  vi.mocked(dialog.showSaveDialog).mockReset().mockResolvedValue({ canceled: true, filePath: '' });
  state.http.mockReset(); state.card.mockReset();
  state.scopedTarget.mockReset();
  state.diagnostic.mockClear(); vi.mocked(openScopedAgentNetAppSocket).mockReset();
  const identity = generateIdentity('self-device'), { bootstrap } = createPrivateNetwork('Unit fixture', identity);
  state.api = new AgentNetClient('https://private.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  state.card.mockImplementation(async () => unitIdentityCard());
});
afterEach(() => { stopProviderShareHost(); stopAgentNetSharing(); vi.useRealTimers(); });

/** Test value: real Main guest admission, signed SDK leases and renewal timers.
 * The reported two-Agent-Net/30-minute outage had no automatic-renewal coverage.
 * Minimal input: one active guest, then a lease or socket replacement failure.
 * Unit: fake network/socket/clock; verifies successful renewals and original retry cadence. */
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

const sharingDiagnostics = () => state.diagnostic.mock.calls.map(([message]) => JSON.parse(String(message).slice('agent-net sharing diagnostic '.length)));

// Main guest admission, unit: failed open() may have no relay-close metadata.
// Preserve fixed hello/upgrade categories (including nested causes); arbitrary
// suffixes, whitespace and invalid HTTP statuses must never escape as codes.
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

// A new connection can be refused before replaceClient resolves. Its snapshot,
// not the old app credential, must supply the relay-close expiry (same grant id).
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

// Unit: the same factory rejects before returning a socket; no EventEmitter
// listener can exist yet. Its grant must still correlate with the 4410 record.
it('records an initial relay rejection with its resource and grant before open resolves', async () => {
  const h = await runningSharedTaskGuest('connect');
  try {
    const rows = sharingDiagnostics(), acquired = rows.find(row => row.stage === 'acquire' && row.outcome === 'ok');
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'relay-close', closeCode: 4410, serverReason: 'access unavailable',
      resource: acquired.resource, grant: acquired.grant }));
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'connect', outcome: 'failed', code: 'AGENT_NET_CLOSED_4410' }));
  } finally { h.connection.stop(); h.stop(); }
});

// Unit, fake clock: a slow 250ms lease request must not inflate 20ms connect or
// 30ms replacement timings. Both success and failure use this stage boundary.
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
      // The relay renews the same grant id; the candidate's lifetime must still
      // be fresh, while the old active credential has only one minute left.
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


/** Real source/API/Host fixture; only auth, OS and HTTP boundaries are fake. */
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

// G8 / Codex 4758850514, unit: real Main API -> source receipts -> Host admission.
// A completed source receipt cannot undo a later resume. A source still pending
// during POST has ambiguous ordering and needs a fresh post-commit confirmation;
// other already active members keep their existing bounded continuity.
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

// The same committed-write fence must update only its native or legacy source,
// including pause/removal. Real API and Host admission with both sources offline
// distinguishes the cache update from a later successful server read (unit).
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

// G8 Sol review, unit: POST committed on the server but its response is held;
// a concurrent GET's hard refusal or another member's reduction must still stop
// admission. Earlier tests started the refusal GET only after POST completed.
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

// G8 Sol review, unit: a list observes J2 while the old J1 resume response is
// held. Public API/Host must preserve the J2 cache and keep J1 fenced until the
// ordinary fresh snapshot preparation runs; prior tests varied status only.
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

// A deny write fences only its exact old row in reads already pending. Let the
// same GET remove another member, and then exercise the retained cache via a
// transient read. Previous deny tests had no overlapping successful GET (unit).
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

// Sol G8 P2, unit: an external GET can observe the committed remove before its
// POST reply. It closes admission but does not run Host's durable preparation.
// A missing J1 must still get owner-local purge; a replacement J2 must not be
// removed by that old POST. Earlier overlap tests returned the old J1 row.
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

/** Platform boundaries for the real dispatch factory. Unrelated channels fail if reached. */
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

// Codex P1 / unit: a same-owner Ghost repair changes the request generation,
// not the data-owner lifetime. Real source/Host refresh must remain usable and
// retain its original lease; the existing true-owner-generation case stays closed.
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

// Greptile P1 / unit: one source confirms with five seconds left while the
// other hangs. Previous tests checked only completed aggregates, missing the
// old expiry timer killing a healthy source before aggregation finishes.
// Also cover an already expired peer whose timer has not run: renewal must
// deliver that withdrawal rather than cancel its only pending notification.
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
    // Simulate wall-clock advancement/event-loop delay without running the
    // pending expiry callback. A's confirmation must still withdraw B now.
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

// Codex 4763344207 / unit: a fresh source restores an already withdrawn
// incarnation before another origin settles; a changed member stays fenced.
// Previous early-renewal coverage never installed Host's unavailable marker.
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

// Codex 4763344214 / unit: wall correction or a monotonic jump exhausts
// authority while the original timer is still pending. Assert idle revocation,
// not an access read that would independently notice expiry.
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

// Test value / G8 production recurrence: real multi-source REST + Host admission +
// dispatch + remote run lifecycle, rather than only asserting a revoked callback.
// Minimal input: a confirmed V1 source fails once while Agent-Net returns [].
// 93 distinct admitted runs model the observed run count, not 93 users or 93
// active inference turns. Hold the actual local provider-start boundary before
// native startup, so this unit test needs neither sockets nor guest workspaces.
// The healthy source/member control and real 401/403, pause/removal and expiry
// protect immediate revocation and bounded fail-closed recovery respectively.
it.each(['401', '403', 'paused', 'removed', 'expired'] as const)(
  'keeps 93 admitted runs through transient list failure and fences owner recovery on %s', async verdict => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startup = Promise.withResolvers<string>();
    void startup.promise.catch(() => undefined);
    const finishes = vi.fn();
    const nativeStart = vi.fn<Parameters<typeof createRemoteAgentHost>[0]['startHosted']>();
    const remote = createRemoteAgentHost({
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
    // This fixture uses the memory OS boundary above. Disposal has no workspace
    // to remove: keep its harmless attachment cleanup inside the same boundary.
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
      // Authentication denial and expiry affect the entire legacy authority;
      // a confirmed member change must leave its other member's run intact.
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
      // Fail the held native preflight, then drain production teardown. No
      // suspended startup may survive this test or touch the real filesystem.
      startup.reject(new Error('Fixture disposed'));
      await remote.dispose();
      dispatch.__testing.reset();
      remove.mockRestore();
      vi.useRealTimers();
    }
  },
);

// GPT-6.1-Sol G8 review / unit: any actual list caller must propagate completed
// refusals to the live Host. Prior cases only applied the Host's own return value.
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

// Public export + live Host: every successfully confirmed reduction is binding,
// including paused/removed membership and a new incarnation with the same ID.
it.each([
  ['paused', false], ['removed', false], ['generation', false],
  ['paused', true], ['removed', true], ['generation', true], ['share-removed', true],
] as const)('withdraws only the affected member when export confirms %s (directory rebuilt: %s)', async (status, rebuilt) => {
  const { share, second, peer, events } = await authorityHostFixture();
  if (rebuilt) { state.pending = true; stopAgentNetSharing(); state.pending = false; } // Clear actor cache without changing the Host's owner generation.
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

// Real scope capture, not a mocked Host result: a retired reader cannot publish
// denial into a new selection/session before the SDK rejects its late return.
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

// G8 / review 4761579962, unit: real API aggregation -> Host polling -> HTTP
// boundary counts. A confirmed V1 source failing beside healthy empty V2 must
// back off across polls; prior tests checked only the first five-second retry.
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
    for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000]) {
      const before = reads;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(reads).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toBe(before + 1);
    }
    expect(providerShareGuestAccess(peer)).toBeNull();
    expect(events.revoked).toHaveBeenCalledWith({ shareId: share.shareId, memberId: share.members[0].memberId }, false);
    expect(events.revoked.mock.calls.every(([, purge]) => !purge)).toBe(true);
    // The healthy origin now fails for the first time: its five-second retry
    // wins over the original origin's longstanding sixty-second backoff.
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

// Same shared aggregate, distinct received-list key: the public Guest API must
// expose increasing retry delays too. Existing Retry-After tests covered429
// throttling only, not consecutive transport errors after an empty confirmation.
it('backs off received-list failures and resets only after fresh confirmation', async () => {
  state.allowLegacy = true; state.api = null;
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

// G8 / review4761579968, unit: real Main API + Host admission/revocation.
// Bare HTTP408 is a timeout, not refusal; old timeout cases used Error.name.
// No timeout may renew the lease or hide a subsequent fresh401/403.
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

// A failed empty source has no share IDs to withdraw, but no external reader
// may leave a previously complete Host snapshot eligible for full cleanup.
it('propagates an external incomplete read even when its failed source has no cached shares', async () => {
  const { peer, events } = await authorityHostFixture();
  expect(getProviderShareHostCompleteSnapshot()).not.toBeNull();
  state.http.mockRejectedValue(new TypeError('offline'));
  expect((await providerShareApi.listOwned()).authorityIncomplete).toBe(true);
  expect(getProviderShareHostCompleteSnapshot()).toBeNull();
  expect(providerShareGuestAccess(peer)).not.toBeNull();
  expect(events.revoked).not.toHaveBeenCalled();
});

// A transport/directory rebuild is not an account boundary. A snapshot already
// verified in this process must keep its original bounded lease through it.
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

// Final G8 review / unit: a new account generation cannot borrow the old Host
// lease when all sources disappear. Exercise actual admission and non-purge stop.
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

// Real source completion -> live Host. A slow independent source must not delay
// completed refusals; existing tests released both sources before checking access.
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

// Real received API: publish a successful source's membership reduction while
// an independent source is hanging, rather than waiting for the combined list.
it.each(['paused', 'removed'])('publishes received %s evidence before another source completes', async status => {
  await authorityHostFixture();
  const row = { shareId: 'received-legacy', memberId: 'guest-member', providerId: 'claude', providerLabel: 'Remote',
    hostDeviceId: 'remote-host', deviceName: 'Owner', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true };
  state.card.mockImplementation(async (path: string) => path.endsWith('/received') ? { shares: [row] } : unitIdentityCard());
  await providerShareApi.listReceived();
  const slow = Promise.withResolvers<void>();
  state.http.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/sharing-origins')) return Response.json({ origins: [] });
    await slow.promise; return Response.json({ shares: [] });
  });
  state.card.mockImplementation(async (path: string) => path.endsWith('/received')
    ? { shares: status === 'removed' ? [] : [{ ...row, status: 'paused' }] } : unitIdentityCard());
  let observed = false, finished = false;
  const stop = onProviderShareAuthorityObservation(event => { if (event.receivedList) observed = true; });
  const reading = providerShareApi.listReceived().then(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(observed).toBe(true));
    expect(finished).toBe(false);
  } finally { slow.resolve(); await reading; stop(); }
});

// Source A may complete before a local leave while source B is still pending.
// The aggregate must read the updated cache, never resurrect A's earlier rows.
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

// Global local-authority validation can fail before any source is constructed.
// Every real API caller must withdraw old execution without interpreting deletion.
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
  // Fixing local parsing does not renew the authority which was just refused.
  state.files.delete('/unit-only-vault/owner-a/sharing.enc');
  stopAgentNetSharing();
  state.card.mockImplementation(async (path: string) => {
    if (path.endsWith('/provider-shares')) throw { code: 'NETWORK_ERROR', status: 0 };
    return unitIdentityCard();
  });
  await refreshProviderShareHost('transient-after-invalid-authority');
  expect(providerShareGuestAccess(peer)).toBeNull();
});

// Same owner, fresh Host runtime: an unqueried source still owns its cached IDs.
// A different origin cannot claim one before the Host has installed its own map.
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

// Empty E2 cannot authorize deletion of rows previously confirmed by E1. The
// durable preparation hook is the real pre-purge boundary, before reconcile.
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
  // Only the original source's own fresh empty response proves a deletion.
  state.allowLegacy = true; state.api = oldApi; state.listEndpoint = 'https://auth.example.test'; stopAgentNetSharing();
  state.http.mockImplementation(async (url: string) => Response.json(String(url).endsWith('/sharing-origins') ? { origins: [] } : { shares: [] }));
  state.card.mockImplementation(async (path: string) => path.endsWith('/provider-shares') ? { shares: [] } : unitIdentityCard());
  await refreshProviderShareHost('original-source-confirms-empty');
  expect(prepareSnapshot.mock.calls.at(-1)?.[0].some(row => row.shareId === id)).toBe(false);
});

// A refusal can arrive after the real SDK completed but before its consumer
// installs the result. Availability is already blocked, so set-delta guards
// alone see no change on the second refusal; the source receipt must fence it.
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

// Ignoring a stale response must be a no-op for the newer verified grant,
// including its receipt identity, rather than making a healthy rebind fail.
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

// Production 2026-12-03 (#14545 regression on host-a 0.1.157-beta), unit:
// two overlapping healthy listOwned/verifyProviderShareMemberGeneration calls
// finishing in FIFO order previously triggered `health.revision > evidenceRevision`
// on the first call, falsely flagging every share as retained/incomplete and
// throwing `[SERVICE_UNAVAILABLE] Provider share authority unavailable`.
// Existing out-of-order test above only settled the newer call first.
it('keeps earlier FIFO verifyProviderShareMemberGeneration complete while a newer read is in flight, without weakening commit invalidation', async () => {
  const { share, second } = await authorityHostFixture();
  // Subcase 1: both sources of Call 2 are still in flight when Call 1 settles
  // (reproduces host-a's `[SERVICE_UNAVAILABLE] Provider share authority unavailable`).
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
    // Call 1 finishes first while Call 2 is still in flight on both sources.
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
  // Subcase 2: Call 2's unrelated native source settles while Call 1's legacy
  // verify is finishing (must not falsely throw `Provider share authority superseded`).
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
  // Security control: a local member commit during an in-flight read must still
  // fence that pre-commit read until a fresh post-commit server read confirms.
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
  // Each physical response stays below the real SDK's 1 MiB limit; only the
  // combined independently valid sources exceed the 10,000-row aggregate cap.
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

// G8 / unit: real Main API + multi-origin aggregation. Existing partial-list
// cases used unknown errors and never checked a verified V1 snapshot's lease.
// Minimal failure: legacy NETWORK_ERROR plus a healthy empty Agent-Net list.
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

// G8 / unit: real multi-source API -> owner runtime -> admission and revocation
// callback used by production run cleanup. Previously only mocked merged lists
// reached the host tests. No sockets, disk or native Agent process are needed.
// Minimal incident: V1 has one active member, V2 is empty, one V1 read fails.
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
      if (mode === 'denied') throw { status, code: 'RATE_LIMITED' }; // HTTP refusal wins over a contradictory code.
      if (mode === 'transient' || mode === 'hanging') throw { code: 'NETWORK_ERROR', status: 0 };
      return { shares: mode === 'removed' ? [] : [share] };
    });
    const events = { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
    const peer = providerShareGuestPeer(share.shareId, member.memberId, 'guest-device');
    startProviderShareHost(events);
    await refreshProviderShareHost('loaded');
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    events.reconcile.mockClear();
    // The failed source has 30 seconds left; the healthy source gets its own
    // fresh 120 seconds and must survive the first source's expiry.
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

// G8 / unit: local pause wins over retained source rows; cold/account-switched
// hosts may never borrow a previous authority. Existing guest-scope tests only
// covered late join responses, not cached member snapshots.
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

// GPT-6.1-Sol G8 review / unit: real independent-source refresh. Existing auth
// denial cases could not detect a valid pause/removal discarded by another
// source's route error. Stop only on confirmed permission facts; no real I/O.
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

// G8 / unit: concurrent public list reads (host poll and grant verification).
// An older successful read must not undo a newer denial or renew its lease.
it('discards an old list response after a newer read revoked its authority', async () => {
  state.allowLegacy = true;
  state.api = null; // Pure Device Link uses the same bounded source semantics.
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

// GPT-6.1-Sol G8 review / unit: a newer request in flight is not evidence that
// an already completed 401 is obsolete. Old race coverage finished the newer
// request first, so it could not catch a denial dropped before state handling.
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

// G8 / unit: a loaded single source follows the same grace boundary even when
// every source fails. Existing tests exercised only a healthy second origin.
it.each([
  { label: 'network', error: { status: 0 } }, { label: 'gateway', error: { status: 503 } },
  { label: 'limited', error: { status: 429 } },
  { label: 'http-timeout', error: { status: 408, code: 'HTTP_408' } },
  { label: 'timeout', error: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) },
  { label: 'fetch', error: new TypeError('offline') },
])('bounds single-source continuity for a transient failure ($label)', async ({ label, error }) => {
  state.key = 'single-source-' + label; // Each case owns its Retry-After namespace.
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

// Unit / production proof wait, fake time. #14319 review: a complete account,
// endpoint or relay switch fits between two ticks; a healthy new session must
// never have its proof inspected by the old operation (even if it returns null).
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
      // Cancel the pre-fix loop too, so a failing regression leaves no timer.
      state.relayConnected = false;
      await vi.advanceTimersByTimeAsync(25);
      expect(await pending).toMatchObject([{ status: 'rejected', reason: { message: 'AGENT_NET_OWNER_CHANGED' } }]);
      expect(state.scopedTarget).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  },
);

// Unit: the production authorization entry consumes one owner signature
// from the authenticated socket during a business API outage.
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

// Production 2026-11-30 (`cooker02` -> `profiling`), unit: LAN `delegate: grant`
// can reach M ahead of the cloud relay's rotated directory push. Wait briefly for
// shares known to use Agent-Net while keeping pure V1 legacy checks synchronous.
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

    // Pure legacy share (unpinned, no existing proof, legacy allowed): returns null synchronously.
    state.allowLegacy = true;
    state.scopedTarget.mockReturnValue(null);
    expect(waitAgentNetProviderExecutorProof(input, randomUUID())).toBeNull();

    // Existing Agent-Net share carrying an older generation: waits for the rotated generation push.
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

    // When the Agent-Net relay itself is disconnected, do not stall 1500ms waiting for a push.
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

// Production 2026-12-03 (`cooker02` -> 8 executors), unit: when Agent-Net is enabled
// on an executor and an unpinned V1 share returns HTTP 200 `{ active: false }` or an
// unrelated generation on the Agent-Net check endpoint, `checkAgentNetProviderExecutor`
// must not short-circuit V1 fallback or pin the V1 share into `sharing-v2.enc`, while
// pinned native V2 shares and encrypted-only mode must still fail closed.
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

// #11276: a second paired desktop must see the relay owner's task as its own.
// Unit, real directory routing with one same-subject row from the other host.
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

// #11276: the real secure-vault writer must leave the rollback-readable v2 file intact.
// Unit, one saved old route plus one new route, with only the OS vault replaced.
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

// shared-task-mode: own paired tasks use same-account control, never a guest pin.
// Unit, one verified matching member authority and an invitation to its other host.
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

// #11276: an absent preview alias is not a reason to fetch or forward an official card.
// Unit through the real invitation API, with one failed preview and a retry to the pinned relay.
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

// #11276: the same capability choice must drive both the card and the creation endpoint.
// Unit through the public createLink API, with one selected self-hosted relay advertising v3.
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
// The SDK accepts loopback for local development, so its invitation tests did
// not catch the App publishing its own loopback address to another computer.
// Real Main route + request entry, fake OS/network boundaries; unit.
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
// The existing shared-task vault cases cannot catch Provider's opaque request
// IDs being sent to the official API or a retired admission reusing its key.
// Public Main facade + SDK signatures, memory OS/network boundaries; unit.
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

// Unit: both complete and partial Agent-Net received lists must carry 429 backoff
// across reads. The real SDK sees the HTTP header and the unaffected origin still loads.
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
// Review #10578: a partial outage returns cached rows rather than throwing. Unit,
// real Main API + aggregation + SDK; previous leave tests never populated that
// cache. An older read must not refill it, and a later admission must still work.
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
// Bug (real owner, 2026-11-10): origin sync had saved a placeholder service for
// the owner's own relay; the host listing reused it as each share's route, so
// every snapshot poll failed with ROUTE_CONFLICT and a new share was pinned to a
// placeholder host. Real Main listing over that persisted vault shape; unit.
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
/** Admit this device as a guest of another account's private provider share, through the
 * public facade, then bind the routed client the way Main does after login. */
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
// Bug (real guest, 2026-11-10): a pause bumps the member's admission version, so the relay closes
// the member socket with 4410 and that scoped client stops for good; after resume the share stayed
// "client stopped" until restart. Real Main listing + routed client, 4410 state set on that client; unit.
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
// Bug (real guest, 2026-11-10): with 「新版连接」off the guest could join, be approved and see the
// share as active, yet every use failed with DEVICE_LINK_NOT_CONNECTED because the admission's own
// connection was gated by this device's network toggle. Real routed client start; unit.
it('connects a joined guest admission even when this device has its own Agent-Net network off', async () => {
  state.agentNetEnabled = false;
  const { primary, stop } = await admitPrivateGuest('toggle-off-provider');
  state.http.mockClear();
  primary.start();
  await vi.waitFor(() => expect(state.http.mock.calls.some(([url]) => String(url) === 'https://friend.example.test/api/agent-net/sharing/transport')).toBe(true));
  primary.stop(); stop();
});
// Bug (2026-11-10): with 「仅使用 Agent-Net」on, V1 shares never reach the received list and a task
// using one said the owner removed it. Only a share never pinned to V2 is attributed to the switch.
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
  state.api = null; // No official enrollment is available on this guest.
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
// Rule (2026-11-16, cross-account on the Agent-Net session layer): a session is used only where the routed client
// accepts that resource's scoped frames (`acceptsScopedEvent`). A guest who left keeps a retired pin and must get no
// session either; a resource this computer never installed is accepted on the main connection only, as Device Link does.
// Real Main vault, routed client and pins; unit.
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
  // This computer's own task on its main network, and one whose network it cannot reach (registered blocked).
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
  // Stopping leaves those pins retired on the routed client: no session until they are registered again.
  stop();
  expect(state.sessionRoute!(visitor('own-task'))).toBeNull();
});
// Bug (2026-11-23): after the owner closed a joined task or removed this guest, only an explicit leave retired its
// pin, so the scoped connection requested a transport every few seconds and the relay answered NOT_FOUND forever.
// Gap: provider shares retired on absence from the received list; shared tasks did not. Minimal failure: a joined
// task missing from its origin's successful list stays active. A failed list read must not retire anything.
// Unit: real Main vault and list merge; HTTP boundary mocked.
it('retires a joined task its origin no longer lists, but not when the list read fails', async () => {
  const receipt = (resourceId: string) => ({ v: 2 as const, kind: 'shared-task' as const, resourceId, invitation: randomBytes(32).toString('base64url'),
    networkId: 'private:remote', rootPublicKey: state.api.rootPublicKey, hostDeviceId: 'remote-host', region: 'global' as const });
  for (const id of ['removed-task', 'kept-task']) {
    state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: id, memberId: id + '-member', status: 'joined', created: true }));
    await joinAgentNetSharedTask(buildAgentNetSharingInvitation(receipt(id), 'https://friend.example.test'), 'Guest');
  }
  const friendList = 'https://friend.example.test/api/agent-net/sharing/shared-tasks';
  let friendUp = false;
  state.http.mockImplementation(async (url: string) => {
    if (String(url) !== friendList) return Response.json({ sharedTasks: [] });
    if (!friendUp) throw new TypeError('offline');
    return Response.json({ sharedTasks: [{ sharedTaskId: 'kept-task', sessionId: 's', hostDeviceId: 'remote-host',
      ownerAccountId: 'host-account', title: 'Kept', revision: 1 }] });
  });
  await listAgentNetSharedTasks(async () => null);
  expect(agentNetSharingRoute('shared-task', 'removed-task')?.retired).toBeFalsy();
  friendUp = true;
  await listAgentNetSharedTasks(async () => null);
  expect(agentNetSharingRoute('shared-task', 'removed-task')?.retired).toBe(true);
  expect(agentNetSharingRoute('shared-task', 'kept-task')?.retired).toBeFalsy();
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
  // Bug #10092: teardown always runs with the boundary pending. Capture went
  // through owner() and threw, aborting every switch after its services were
  // torn down; resolving the host authority with the ordinary accessors would
  // instead capture no member and silently leave the Agent-Net share open.
  const route = selectedAgentNetSharingRoute('shared-task')!;
  rememberAgentNetSharingHost('shared-task', 'hosted-task', route);
  state.pending = true;
  const close = captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test');
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'hosted-task', status: 'closed' }));
  await expect(close('hosted-task')).resolves.toMatchObject({ status: 'closed' });
  expect(state.http.mock.calls.at(-1)?.[0]).toBe(route.server + '/api/agent-net/sharing/shared-tasks/hosted-task/close');
  expect(state.card.mock.calls.at(-1)?.[1]).toMatchObject({ token: 'unit-outgoing-access', skipAutoRefresh: true });
  // The vault on disk is still the outgoing owner's after the session stops.
  stopAgentNetSharing();
  state.http.mockResolvedValueOnce(Response.json({ sharedTaskId: 'hosted-task', status: 'closed' }));
  await expect(captureAgentNetSharingBoundaryClose('unit-outgoing-access', 'https://auth.example.test')('hosted-task'))
    .resolves.toMatchObject({ status: 'closed' });
  expect(state.writes.every(file => file.startsWith('/unit-only-vault/owner-a/'))).toBe(true);
  // Cold vault holding a self-hosted LAN (non-loopback http) host route: its
  // validation must use the outgoing authority too, or the whole vault is
  // rejected and the share is skipped.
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

// Bug (0.1.157-beta, removed self-hosted relay): a removed self-hosted private relay left its
// hosted route/service in sharing-v3.enc. listOwned skipped it from origins
// (hostClient=null) yet kept it in expectedSourceKeys -> permanent
// authorityIncomplete blocking Approve/Decline, while listReceived queried it
// every 60s and threw AGENT_NET_SHARING_MEMBER_UNAVAILABLE. Still-configured
// relays (in config or with secrets/<relayId>.enc) and guest routes stay strict.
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

  // 1) Removed private relay must not poison listOwned completeness or host snapshot (Approve/Decline).
  const owned = await providerShareApi.listOwned();
  expect(owned.authorityIncomplete).toBeUndefined();
  expect(owned.map(row => row.shareId)).toEqual(['legacy-share']);
  startProviderShareHost({ changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() });
  await refreshProviderShareHost('after-private-relay-removed');
  expect(getProviderShareHostCompleteSnapshot()?.map(row => row.shareId)).toEqual(['legacy-share']);

  // 2) listReceived must not query the removed private relay, while still querying guest routes.
  const received = await providerShareApi.listReceived();
  expect(received.authorityIncomplete).toBeUndefined();
  expect(requestedUrls.some(url => url.startsWith('https://removed-relay.example.test'))).toBe(false);
  expect(requestedUrls.some(url => url.startsWith('https://friend-relay.example.test'))).toBe(true);

  // 3) A private relay that still has a secrets file or deployment entry stays fail-closed.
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

  // 4) Explicitly forgetting a removed relay strips its hosted routes & services from sharing-v3.enc while keeping guest & other routes.
  forgetAgentNetSharingRelay(removedRelayId);
  expect(agentNetSharingRoute('provider-share', 'removed-share')).toBeNull();
  expect(agentNetSharingRoute('provider-share', 'configured-share')).not.toBeNull();
  expect(agentNetSharingRoute('provider-share', 'friend-share')).not.toBeNull();
  const persisted = JSON.parse(Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing-v3.enc')!, 'base64').toString().slice('unit-vault:'.length));
  expect(persisted.routes.map((r: { resourceId: string }) => r.resourceId)).toEqual(['configured-share', 'friend-share']);
  expect(persisted.services).toEqual([]);
});

// Bug (0.1.157-beta, ALB polling storm): when expectedSources has an unqueried
// source and failedSources is empty, retryAfterMs must back off 5s/10s/20s/40s/60s
// instead of looping every 5s forever, and reset once queried again.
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

// PR #15077 review (Greptile P2): forgetting an inactive private relay while a
// multi-source listOwned is in flight must invalidate that source's read and
// skip it safely in both completeSource and final aggregation without breaking
// healthy sibling sources or re-persisting the forgotten route.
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

// PR #15077 independent deep review (P1): a removed self-hosted LAN HTTP relay
// (e.g. http://192.168.1.8:47820) left in sharing-v2/v3.enc previously failed
// routeValid inside readVault() (hostClient === null) and threw
// AGENT_NET_SHARING_VAULT_UNREADABLE on cold start, poisoning every healthy
// share in the same vault and blocking forgetAgentNetSharingRelay(). Guest and
// still-configured non-loopback HTTP routes must remain strictly rejected.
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

  // 1) Cold start with leftover removed LAN HTTP route + service must not throw VAULT_UNREADABLE
  //    or poison healthy shares in the same vault.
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

  // 2) Explicitly forgetting the removed relay persists the pruned vault to disk.
  forgetAgentNetSharingRelay(removedRelayId);
  const persistedAfterForget = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing-v3.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterForget.routes.map((r: { resourceId: string }) => r.resourceId)).toEqual(['healthy-friend-share']);
  expect(persistedAfterForget.services).toEqual([]);

  // 3) Cold-start forgetAgentNetSharingRelay right after deleteRelaySecrets (while config still lists relayId).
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

  // 4) Security controls: non-loopback HTTP guest route or still-configured private host route MUST still fail closed.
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

// PR #15077 Codex review (P1): forgetting an inactive relay while listOwned() is
// awaiting syncOrigins() must fence the in-flight origin sync so its stale
// response cannot re-save the removed origin into sharing-v2.enc or stamp the
// pre-removal originDigest and suppress subsequent syncs.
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
  // Remove the inactive relay while the pre-removal GET /sharing-origins is still in flight.
  forgetAgentNetSharingRelay(removedRelayId);
  getRelease.resolve(Response.json({ origins: [postedDocs[0]] }));
  await firstList;

  const persistedAfterFirst = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterFirst.services ?? []).toEqual([]);

  // Because the stale pre-removal sync was fenced, the next listOwned triggers a fresh POST
  // without the removed relay, and even if the server echoes the removed relay it is not re-saved.
  await providerShareApi.listOwned();
  expect(postedDocs).toHaveLength(2);
  expect((postedDocs[1] as { origins: Array<{ networkId: string }> }).origins.some(o => o.networkId === 'private:' + removedRelayId)).toBe(false);
  const persistedAfterSecond = JSON.parse(
    Buffer.from(state.files.get('/unit-only-vault/owner-a/sharing.enc')!, 'base64').toString().slice('unit-vault:'.length),
  );
  expect(persistedAfterSecond.services ?? []).toEqual([]);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`providerShareApi.listOwned()`（经 `syncOrigins`）在 `POST /sharing-origins` 持续 400 时
 *   按 1m → 2m 指数退避；新增本地 origin 或收到 `wakeAgentNetSharing('network-changed')` 时立即清除退避并重新同步。
 * - Bug／规则依据：sh-prod 15 小时 ~1,702 次 `/sharing-origins` 400 无退避死循环；`server-channel-review.md`。
 * - 现有覆盖缺口：已有测试仅覆盖 `/sharing-origins` 200 成功后的 5 分钟节流，未覆盖 4xx 退避与变更/网络唤醒。
 * - 最小失败输入：连续每 60s 调用 `listOwned()` 时 `POST /sharing-origins` 返回 400。
 * - tier：unit（fake timers + 内存 mock HTTP，无真实网络）。
 */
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

    // Attempt 1 -> 400 -> 1m backoff. Within 59s, repeated list polls do not hit /sharing-origins again.
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(1);
    vi.advanceTimersByTime(59_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(1);

    // At 60s -> Attempt 2 -> 400 -> 2m backoff. At +60s (120s total) it is still skipped.
    vi.advanceTimersByTime(1_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(2);
    vi.advanceTimersByTime(60_000);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(2);

    // Local origin change resets backoff immediately without waiting for 2m.
    const extra = { ...selectedAgentNetSharingRoute('provider-share')!, server: 'https://extra.example.test', networkId: 'private:extra' };
    rememberAgentNetSharingService(extra);
    await providerShareApi.listOwned();
    expect(originPosts()).toBe(3);

    // Still backed off for 1m on new digest, then network recovery wakes it immediately and recovers when server accepts.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：`providerShareApi.listOwned()`（经 `syncOrigins`）在 `POST /sharing-origins` 返回 429 + `Retry-After: 180`
 *   时不阻塞列表读取，且在 180s 期限内即便收到 `wakeAgentNetSharing()` 或新增本地 origin 也不提前重发 POST；到期后恢复同步。
 * - Bug／规则依据：PR #14803 / Issue #15002 维护者确认门复核点；`server-channel-review.md`（不得绕过服务端限流期限）。
 * - 现有覆盖缺口：已有 `/sharing-origins` 退避用例仅覆盖普通 400 的本地退避与唤醒，未覆盖 429 `Retry-After` 期限穿透 `AgentNetClient.request()` 与 `wakeAgentNetSharing()`。
 * - 最小失败输入：首次 `POST /sharing-origins` 返回 429 + `Retry-After: 180`，随后切回 200；t=10s 触发 `wakeAgentNetSharing()` + `listOwned()`，t=180s 再次 `listOwned()`。
 * - tier：unit（fake timers + 内存 mock HTTP，无真实网络）。
 */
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

    // t = 0s: first POST hits 429 Retry-After: 180; listOwned() still resolves without blocking.
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    // Server recovers immediately, but client must honor the 180s Retry-After window.
    rateLimited = false;

    // t = 10s: wakeAgentNetSharing() + listOwned() must NOT bypass server 429 Retry-After.
    vi.advanceTimersByTime(10_000);
    wakeAgentNetSharing();
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    // Adding a local origin during the same relay's 429 window also respects Retry-After.
    const extra = { ...selectedAgentNetSharingRoute('provider-share')!, server: 'https://extra-429.example.test', networkId: 'private:extra-429' };
    rememberAgentNetSharingService(extra);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    // t = 179s: still inside Retry-After window.
    vi.advanceTimersByTime(169_000);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0]);

    // t = 180s: Retry-After elapsed; listOwned() syncs origins again.
    vi.advanceTimersByTime(1_000);
    await expect(providerShareApi.listOwned()).resolves.toEqual([]);
    expect(postTimes).toEqual([0, 180_000]);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`checkAgentNetProviderExecutor()` 对连续 404 的未登记 V1 分享执行 1m → 2m 指数退避
 *   （退避期内直接返回 null 交由旧链路检查而不重复打 404），到期或 `wakeAgentNetSharing` 后可正常自愈；对已钉住的 V2
 *   分享在 404 退避期内抛出带递增 `retryAt` 的错误供 `startProviderShareDelegationRechecks` 延后轮询。
 * - Bug／规则依据：sh-prod 15 小时 ~8,779 次 `/provider-shares/delegations/check` 60.0s 固定 404 轮询；
 *   `docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md`（服务端补齐后必须自愈，不永久拉黑）。
 * - 现有覆盖缺口：已有 executor 测试只覆盖 200 目录/HTTP 放行，未覆盖 404 退避、自愈与 pinned `retryAt`。
 * - 最小失败输入：同一 `shareId` 连续调用 `checkAgentNetProviderExecutor` 返回 404，随后在退避窗口到期或唤醒后返回 200。
 * - tier：unit（fake timers + 内存 mock HTTP，无真实网络）。
 */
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

    // Unpinned V1 share: 1st 404 -> 1m backoff; immediate repeat skips HTTP.
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(1);
    vi.advanceTimersByTime(59_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(1);

    // After 1m -> 2nd 404 -> 2m backoff; skipped at +60s.
    vi.advanceTimersByTime(1_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(2);
    vi.advanceTimersByTime(60_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(2);

    // After server upgrades and backoff expires (another 60s = 2m total), probe self-heals:
    // HTTP is probed again and unpinned { active: false } returns null so V1 fallback still runs.
    checkStatus = 200;
    vi.advanceTimersByTime(60_000);
    await expect(checkAgentNetProviderExecutor(input)).resolves.toBeNull();
    expect(checkCalls()).toBe(3);

    // Pinned V2 share: 404 throws with retryAt and suppresses network hits until retryAt or wakeAgentNetSharing.
    const route = selectedAgentNetSharingRoute('provider-share')!;
    rememberAgentNetSharingHost('provider-share', 'pinned-v2-share', route);
    const pinnedInput = { ...input, shareId: 'pinned-v2-share' };
    checkStatus = 404;
    const before = Date.now();
    await expect(checkAgentNetProviderExecutor(pinnedInput)).rejects.toMatchObject({ status: 404, retryAt: before + 60_000 });
    expect(checkCalls()).toBe(4);
    // Routine unchanged list refreshes call rememberAgentNetSharingHost() again; they must NOT reset 404 backoff.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：V2 受邀者 `bindAgentNetSharing` 建连遇 `/sharing/transport` 404 时按 1m → 2m 指数退避，
 *   不再每 30s 反复打 404；收到 `wakeAgentNetSharing('network-changed')` 时立即重探，但服务端 429 `Retry-After` 冷却
 *   绝不被本地唤醒绕过。
 * - Bug／规则依据：sh-prod 15 小时 ~15,403 次 `/sharing/transport` 404；`remote-and-mobile-adaptation.md` 建连限流与退避规则。
 * - 现有覆盖缺口：已有测试只验证首次发起 `/sharing/transport` 请求，未覆盖连续 404 指数退避、网络唤醒与 429 边界。
 * - 最小失败输入：`admitPrivateGuest` 建连 `/sharing/transport` 连续返回 404（随后切 429 + Retry-After）。
 * - tier：unit（fake timers + 内存 mock HTTP，无真实网络）。
 */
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

    // 1st 404 -> 1m backoff (previously DeviceLinkClient retried at 1s/2s/4s/8s/16s/30s).
    await vi.advanceTimersByTimeAsync(55_000);
    expect(transportCalls()).toBe(1);

    // After 1m + jitter -> 2nd 404 -> 2m backoff.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transportCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(transportCalls()).toBe(2);

    // Network recovery wakes the 404 backoff immediately.
    transportResponse = () => Response.json({ error: { code: 'TOO_MANY_REQUESTS' } }, { status: 429, headers: { 'retry-after': '180' } });
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(10);
    expect(transportCalls()).toBe(3);

    // Server-issued 429 Retry-After (180s) must NOT be bypassed by wakeAgentNetSharing.
    wakeAgentNetSharing();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transportCalls()).toBe(3);
  } finally {
    primary?.stop();
    stop?.();
    vi.useRealTimers();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：活跃受邀连接在到期前 60s 续租窗口内遇到连续瞬态失败时，退避按剩余有效期折半封顶
 *   （下限 5s），确保宿主机在到期前第 46s 恢复时仍能在租约过期前完成 `replaceClient` 续租；遇服务端 429 `Retry-After`
 *   仍严格遵守服务端期限。
 * - Bug／规则依据：PR #14803 Greptile review P1（原 5s→10s→30s→60s 瞬态退避在第 45s 失败后会跳到第 105s，
 *   越过 60s 剩余有效期导致正在使用的分享中断）。
 * - 现有覆盖缺口：已有续租测试未覆盖 60s 续租窗口内连续多次瞬态失败与到期前恢复的边界。
 * - 最小失败输入：`runningSharedTaskGuest()` 进入 29m 续租点后连续 3 次 503，随后在第 46s 恢复为 200。
 * - tier：unit（fake timers + 内存 mock HTTP，无真实网络）。
 */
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

    // Advance to the 29m renewal mark (60s left before grant expiry).
    const expiresAt = h.grants[0].expiresAt;
    const renewAt = expiresAt - 60_000;
    failUntil = renewAt + 46_000;
    await vi.advanceTimersByTimeAsync(renewAt - Date.now());
    // Host is down until +46s; with bounded backoff retries happen before +60s and renew succeeds before expiry.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.socket.replaceClient).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBeLessThan(expiresAt);
  } finally {
    h.connection.stop();
    h.stop();
  }
});

// Unit (server-channel-review / sh-prod executor /prepare 404): a non-host executor
// device never pins another host's Agent-Net share in vault.routes during listOwned(),
// so isAgentNetProviderShare used to return false and leak /prepare to legacy server.
it('recognizes non-host Agent-Net provider shares via cached origin lists and live executor proofs', async () => {
  state.allowLegacy = true;
  expect(isLegacyProviderShareAvailabilityAllowed()).toBe(true);
  const old = state.api;
  state.api = new AgentNetClient(old.base, old.identity, old.certificate, old.rootPublicKey, undefined, { fetch: state.http });
  const route = selectedAgentNetSharingRoute('provider-share')!;
  rememberAgentNetSharingService(route);
  const createdAt = new Date().toISOString();
  // Executor device ('self-device') lists owned shares hosted on another device ('owner-pc') from Agent-Net origin.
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

  // Even without a cached list or vault route, a live relay-signed executor proof identifies a native Agent-Net share.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：执行机在官方 `account:` 网络上经 `checkProviderShareDelegation` 核验
 *   目录中的 V1 linked-share 委托证明或 `/delegations/check` 响应时，不会把非原生 V1 分享钉入
 *   `sharing-v2.enc`；而原生 V2 分享即使在冷启动尚未运行 `listOwned()` 时，也会先核对官方列表并
 *   安装 `sharing-v2.enc` 与 `RoutedDeviceLinkClient` scoped pin，再返回授权成功（避免帧回复误走兼容连接）。
 * - Bug／规则依据：2026-12-04 生产 `profiling`/`ios11` 37 次 `delegation_not_active` 拒收；
 *   `docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md`（不把旧 V1 分享钉入原生 V2 路由表）。
 * - 现有覆盖缺口：已有 executor proof 测试仅覆盖私有网络，未覆盖官方 `account:` 网络冷启动原生确认与 linked V1 隔离。
 * - 最小失败输入：`account:` 网络冷启动执行机分别收到 linked V1 与原生 V2 委托，检查返回结果与 scoped pin / 路由表状态。
 * - tier：unit（内存 vault/HTTP，无真实网络）。
 */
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

    // 1. Cold-start linked V1 share proof in scopedTarget verifies without pinning into sharing-v2.enc.
    const linkedGen = randomUUID();
    const linkedShareId = '4d304999-linked-v1';
    const linkedDelegation = makeSigned(linkedShareId, linkedGen, expiresAt);
    state.scopedTarget.mockReturnValue({ delegation: linkedDelegation });
    await expect(checkProviderShareDelegation({ ...baseInput, shareId: linkedShareId }, linkedGen)).resolves.toEqual({
      active: true, ownerDeviceId: owner.deviceId, expiresAt, generation: linkedGen, proofId: linkedDelegation.id,
    });
    expect(agentNetSharingRoute('provider-share', linkedShareId)).toBeNull();
    expect(listFetches).toBe(1);

    // 2. Unconfirmed account-network HTTP /delegations/check for a non-native share reuses cached list & never pins.
    state.scopedTarget.mockReturnValue(null);
    await expect(checkAgentNetProviderExecutor({ ...baseInput, shareId: httpShareId }, undefined, httpGen))
      .resolves.toMatchObject({ active: true, generation: httpGen, ownerDeviceId: owner.deviceId });
    expect(agentNetSharingRoute('provider-share', httpShareId)).toBeNull();
    expect(listFetches).toBe(1);

    // 3. Cold-start genuine native V2 share via directory proof confirms native list & installs scoped pin before resolving.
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

    // 4. Cold-start genuine native V2 share via HTTP /delegations/check also confirms & installs scoped pin before resolving.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：存量被误钉入 `sharing-v2.enc` 的非本机官方 `account:` 执行机路由在收到 V1 `delegate: grant`
 *   时，即使目录已有旧代证明也不空等 1.5s，经严格解析的官方 `/provider-shares` 确认为非原生后自动清除持久化路由并释放
 *   `RoutedDeviceLinkClient` scoped pin（包括无活跃 binding 时的 `retiredVia.client`），复用同源空列表快照避免 N 次重复下载；
 *   而原生 V2 分享、本机托管分享、仅加密模式、畸形列表响应及验证接口故障均严格 fail-closed 不降级 V1。
 * - Bug／规则依据：2026-12-04 生产 `profiling`/`ios11` 37 次 `1571~1651ms` + `delegation_not_active` 死锁；
 *   `docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md` 与 `docs/product-rules/agent-net.md` fail-closed 红线。
 * - 现有覆盖缺口：已有测试只覆盖私有网络 pinned fail-closed 与未钉入 V1 回退，未覆盖存量误钉官方 `account:` 路由的自愈、畸形列表拒拆与 `retiredVia` 释放。
 * - 最小失败输入：预置 `sharing-v2.enc` 中非本机 `account:` 路由，调用 `waitAgentNetProviderExecutorProof` 与 `checkProviderShareDelegation`。
 * - tier：unit（fake timers + 内存 vault/HTTP，无真实网络或等待）。
 */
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
      // Unconfirmed non-host account route with allowLegacy must not stall 1.5s, even with a stale directory proof.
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
        // Subsequent check does not re-probe native list because the bad pin is gone.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：(1) `providerShareApi.listOwned()` 保持纯读不落盘写 `sharing-v2.enc`，但缓存官方与 V1
 *   owned 列表供首次核验零额外网络请求完成自愈（包括关闭 Agent-Net 时复用 V1 owned 缓存）；(2) 同源多条误钉 V1 路由
 *   复用单次空列表校验结果而不重复下载；(3) 无活跃 `binding`（`stopAgentNetSharing` 后）自愈时同步释放 `retiredVia.client` pin。
 * - Bug／规则依据：PR #15637 Greptile/Codex 评审回归与 `engineering-conventions.md` §8（list/轮询只读不写盘）及 `server-channel-review.md`。
 * - 现有覆盖缺口：已有测试未覆盖 `listOwned` 无写盘、多条误钉复用空列表缓存及 `retiredVia.client` pin 释放。
 * - 最小失败输入：预置同源 2 条误钉路由 + 1 条原生路由，分别验证 `listOwned` 写盘次数、复用下载次数及 unbind 后释放 pin。
 * - tier：unit（内存 vault/HTTP，无真实网络）。
 */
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
    // Unbind leaves `binding === null` and `retiredVia = { client: fakeClient, via }`.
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

    // 1. Healing both sibling stale pins fetches the origin list ONCE and releases pins on retiredVia.client too.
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

    // 2. listOwned() itself performs zero persistent repair writes even when a stale pin exists, and its cached lists
    // let first-use checkProviderShareDelegation self-heal with 0 extra list fetches (including with Agent-Net off).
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

    // First-use check with Agent-Net turned off repairs the stale pin using the cached V1 owned list.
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
