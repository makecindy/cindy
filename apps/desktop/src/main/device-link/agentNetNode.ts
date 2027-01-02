import { createHash, createPrivateKey, randomBytes } from 'node:crypto';
import { AgentNetWorkerSocket, type AgentNetAppSocket, type AgentNetSocketOptions, type SessionConfig, type SessionHandle } from '@cindy/agent-net';
import { identityFromSeed, publicBytes, verifyCertificate, type DeviceCertificate, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient, acceptEnrollment, createDelegationApprover, createDeviceSigner, createEnrollmentRequest, createTransportModeProof, exportDeviceSigningKey, type DeviceSigningSource } from '@cindy/agent-net-relay/client';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { evaluateTransportStatement } from './agentNetTransportStatement.js';
import { DirectMediaRouteState, agentNetStunServer, extractDateHeader, stripTrailingSlashes } from '@cindy/agent-net-protocol';
import { AgentNetMembership } from '@cindy/agent-net';
import { normalizeAgentNetReportedName } from '@cindy/device-link';
import { scheduleUnrefTimeout } from '../utils/scheduleDeadline';
import { readAgentNetDirectoryCache, writeAgentNetDirectoryCache } from './agentNetDirectoryCache.js';
import {
  getCachedPeerOfficialStunServer,
  getOfficialAgentNetPeerBase,
  mergeStunServers,
  readPeerOfficialStunServer,
} from './agentNetStunDiscovery.js';

interface StoredIdentity {
  version: 1;
  seed: string;
  agentNet?: { certificate: DeviceCertificate; rootPublicKey: string; signingPrivateKey: string; transportPrivateKey: string };
}

export interface AgentNetStoredIdentity {
  seed: string;
  seedContext: string;
  agentNet?: {
    certificate: DeviceCertificate;
    rootPublicKey: string;
    signingPrivateKey: string;
    transportPrivateKey: string;
  };
}

export interface AgentNetNodeIdentityStore {
  read(input: { base: string; subject: string; deviceId: string }): Promise<AgentNetStoredIdentity | null>;
  ensureSeed(input: { base: string; subject: string; deviceId: string }): Promise<AgentNetStoredIdentity>;
  saveEnrollment(input: {
    base: string;
    subject: string;
    deviceId: string;
    expectedSeed: string;
    agentNet: NonNullable<AgentNetStoredIdentity['agentNet']>;
  }): Promise<AgentNetStoredIdentity>;
}

export interface AgentNetNodePorts {
  base(): string | null;
  subject(): string | null;
  deviceId(): string | null;
  deviceName(): string;
  enabled(): boolean;
  current(): boolean;
  readSecret(key: string): Promise<string | null>;
  writeSecret(key: string, value: string): Promise<void>;
  identityStore?: AgentNetNodeIdentityStore;
  enroll(base: string, body: unknown): Promise<unknown>;
  fetch: typeof fetch;
  createWebSocket(url: string, options: { headers?: Record<string, string> }): Promise<unknown>;
  workerFile(): string | URL | null;
  coreModule(): Promise<WebAssembly.Module>;
  deviceLinkDeviceIds?(): Promise<readonly string[] | null>;
  directoryCacheFile?(): string | null;
  bindPort?(): number | undefined;
  authorizeDelegation?(request: DelegationRequest): Promise<boolean>;
  log: { info(message: string): void; warn(message: string): void };
}

const RENEWAL_MARGIN_MS = 24 * 60 * 60_000;
const SIGNING_IDENTITY_RETRY_MS = 30_000;

interface SigningState {
  held: { slot: string; identity: Identity } | null;
  reading: { slot: string; done: Promise<void> } | null;
  unavailable: { slot: string; at: number; failed: boolean } | null;
}

function slotFor(base: string, subject: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['cindy-agent-net/node-identity/1', base, subject])).digest('hex').slice(0, 32);
  return `agent-net-${bytes}`;
}

const lastUdpServer = new Map<string, string>();
const lastRelayMode = new Map<string, unknown>();
const lastNoUdpInfoAt = new Map<string, number>();
const linkedShareRoots = new Map<string, string>();
const scopedInfoInFlight = new Map<string, Promise<void>>();
const SCOPED_NO_UDP_CACHE_TTL_MS = 60_000;
function noteLinkedShareFeature(base: string, rootPublicKey: string, info: unknown): void {
  const features = info && typeof info === 'object' ? (info as { features?: unknown }).features : null;
  if (Array.isArray(features) && features.includes('linked-provider-shares-v1')) linkedShareRoots.set(base, rootPublicKey);
  else linkedShareRoots.delete(base);
}
export function resetAgentNetNodeRelayCacheForTest(): void {
  lastUdpServer.clear(); lastRelayMode.clear(); lastNoUdpInfoAt.clear(); linkedShareRoots.clear(); scopedInfoInFlight.clear();
}
type DelegationApprover = ReturnType<typeof createDelegationApprover>;
type RelayClosed = AgentNetSocketOptions['onRelayClosed'];

export function createAgentNetNode(ports: AgentNetNodePorts) {
  let socket: AgentNetAppSocket | null = null;
  let client: AgentNetClient | null = null;
  let sessionConfig: SessionConfig | null = null;
  let enrolling: Promise<AgentNetClient> | null = null;
  let rejoining: Promise<AgentNetClient> | null = null;
  let member: AgentNetClient | null = null;
  let statement: { identity: Identity; certificate: DeviceCertificate } | null = null;
  let signing: SigningState = { held: null, reading: null, unavailable: null };
  let openAttempt = 0;
  const delegationListeners = new Set<(socket: AgentNetAppSocket | null) => void>();
  const delegationsChanged = (changed: AgentNetAppSocket | null): void => {
    for (const listener of [...delegationListeners]) {
      try { listener(changed); } catch (error) { ports.log.warn(`agent-net delegation listener threw: ${String(error)}`); }
    }
  };
  const approverFor = (api: AgentNetClient, guard: () => void): DelegationApprover | null => {
    const authorize = ports.authorizeDelegation;
    return authorize && !api.delegation ? createDelegationApprover(api, guard, request => authorize(request),
      (code, _request, _error, phase) => ports.log.warn(`agent-net delegation ${phase} failed: ${code}`)) : null;
  };
  let primaryApprover: DelegationApprover | null = null;
  const connectedAt = new Map<string, number>();
  const attestationLogAt = new Map<string, number>();
  const mediaRoutes = new Map<string, DirectMediaRouteState>();
  const mediaRouteFor = (base: string): DirectMediaRouteState => {
    const key = `${ports.subject() ?? ''}\0${stripTrailingSlashes(base.trim())}`;
    const existing = mediaRoutes.get(key);
    if (existing) return existing;
    const route = new DirectMediaRouteState();
    mediaRoutes.set(key, route);
    return route;
  };
  const assertCurrent = () => { if (!ports.current()) throw new Error('AGENT_NET_OWNER_CHANGED'); };
  let membershipKey: string | null = null;
  const membership = ports.deviceLinkDeviceIds ? new AgentNetMembership({
    readDeviceLinkDeviceIds: async () => {
      const key = membershipKey;
      const ids = await ports.deviceLinkDeviceIds!();
      return key === membershipKey && ports.current() ? ids : null;
    },
    apply: (rule) => socket?.restrictPeers?.(rule),
    active: () => socket !== null && ports.current() && ports.enabled(),
    log: ports.log,
  }) : null;
  const currentMembership = (): AgentNetMembership | null => {
    if (!membership) return null;
    const key = JSON.stringify([ports.base(), ports.subject(), ports.deviceId()]);
    if (key !== membershipKey) { membership.reset(); membershipKey = key; }
    return membership;
  };

  const read = async (slot: string): Promise<StoredIdentity | null> => {
    const raw = await ports.readSecret(slot);
    if (!raw) return null;
    const value = JSON.parse(raw) as StoredIdentity;
    if (value?.version !== 1 || typeof value.seed !== 'string') throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
    return value;
  };
  const readStoredIdentity = async (base: string, subject: string, deviceId: string): Promise<AgentNetStoredIdentity | null> => {
    if (ports.identityStore) return ports.identityStore.read({ base, subject, deviceId });
    const slot = slotFor(base, subject);
    const stored = await read(slot);
    return stored ? { seed: stored.seed, seedContext: slot, ...(stored.agentNet ? { agentNet: stored.agentNet } : {}) } : null;
  };
  const identity = (stored: AgentNetStoredIdentity): Identity => {
    const enrolled = stored.agentNet, deviceId = ports.deviceId();
    if (!deviceId) throw new Error('AGENT_NET_DEVICE_ID_REQUIRED');
    if (!enrolled) return identityFromSeed(stored.seedContext, stored.seed, deviceId);
    const signingPrivateKey = createPrivateKey(enrolled.signingPrivateKey), transportPrivateKey = createPrivateKey(enrolled.transportPrivateKey);
    const c = enrolled.certificate;
    if (!verifyCertificate(enrolled.rootPublicKey, c, c.issuedAt) || c.subject !== ports.subject() || c.deviceId !== deviceId
      || c.signingKey !== publicBytes(signingPrivateKey) || c.transportKey !== publicBytes(transportPrivateKey)) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
    return { deviceId: c.deviceId, signingPrivateKey, transportPrivateKey, signingKey: c.signingKey, transportKey: c.transportKey };
  };
  const toClient = (base: string, stored: AgentNetStoredIdentity): AgentNetClient | null => {
    const enrolled = stored.agentNet;
    if (!enrolled || enrolled.certificate.expiresAt <= Date.now()) return null;
    return new AgentNetClient(base, identity(stored), enrolled.certificate, enrolled.rootPublicKey, undefined, {
      fetch: ports.fetch, createWebSocket: (url, options) => ports.createWebSocket(url, options) as never,
      mediaRoute: mediaRouteFor(base) });
  };

  function ensureClient(options: { rejoin?: boolean } = {}): Promise<AgentNetClient> {
    const rejoin = options.rejoin === true;
    const inFlight = rejoining ?? (!rejoin ? enrolling : null);
    if (inFlight) return inFlight;
    const pendingRenewal = rejoin ? enrolling : null;
    const since = signing;
    const work = (async () => {
      assertCurrent();
      const base = ports.base(), subject = ports.subject();
      if (!base || !subject) throw new Error('AGENT_NET_UNAVAILABLE');
      const slot = slotFor(base, subject);
      if (pendingRenewal) {
        await pendingRenewal.catch(() => undefined);
        assertCurrent();
        if (ports.base() !== base || ports.subject() !== subject) throw new Error('AGENT_NET_OWNER_CHANGED');
      }
      const deviceId = ports.deviceId();
      if (!deviceId) throw new Error('AGENT_NET_DEVICE_ID_REQUIRED');
      let stored: AgentNetStoredIdentity;
      if (ports.identityStore) {
        stored = await ports.identityStore.ensureSeed({ base, subject, deviceId });
        assertCurrent();
      } else {
        let legacy = await read(slot); assertCurrent();
        if (!legacy) { legacy = { version: 1, seed: randomBytes(32).toString('base64url') }; await ports.writeSecret(slot, JSON.stringify(legacy)); }
        stored = { seed: legacy.seed, seedContext: slot, ...(legacy.agentNet ? { agentNet: legacy.agentNet } : {}) };
      }
      const ready = rejoin ? null : toClient(base, stored);
      if (ready && ready.certificate.expiresAt - Date.now() > RENEWAL_MARGIN_MS) return ready;
      const keys = identity(stored);
      const request = createEnrollmentRequest(keys, normalizeAgentNetReportedName(ports.deviceName(), 'Cindy'));
      let response: unknown;
      try { response = await ports.enroll(base, rejoin ? { ...request, rejoin: true } : request); }
      catch (error) { assertCurrent(); if (ready) return ready; throw error; }
      assertCurrent();
      const enrolled = acceptEnrollment(keys, response, subject, stored.agentNet?.rootPublicKey);
      const nextAgentNet = {
        ...enrolled,
        signingPrivateKey: String(keys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
        transportPrivateKey: String(keys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      };
      let next: AgentNetStoredIdentity;
      if (ports.identityStore) {
        next = await ports.identityStore.saveEnrollment({
          base,
          subject,
          deviceId,
          expectedSeed: stored.seed,
          agentNet: nextAgentNet,
        });
      } else {
        const legacyNext: StoredIdentity = { version: 1, seed: stored.seed, agentNet: nextAgentNet };
        await ports.writeSecret(slot, JSON.stringify(legacyNext));
        next = { seed: stored.seed, seedContext: slot, agentNet: nextAgentNet };
      }
      assertCurrent();
      return toClient(base, next)!;
    })();
    if (rejoin) rejoining = work; else enrolling = work;
    void work.then((api) => { if (ports.current()) member = api; noteEnrolled(api, since); }, () => undefined);
    void work.finally(() => {
      if (enrolling === work) enrolling = null;
      if (rejoining === work) rejoining = null;
    }).catch(() => undefined);
    return work;
  }

  const identitySlot = (base = ports.base(), subject = ports.subject(), deviceId = ports.deviceId()): string =>
    JSON.stringify([base && stripTrailingSlashes(base.trim()), subject, deviceId]);
  function heldIdentity(): Identity | null {
    return signing.held && ports.current() && signing.held.slot === identitySlot() ? signing.held.identity : null;
  }
  function forgetSigningIdentity(): void {
    signing = { held: null, reading: null, unavailable: null };
  }
  function noteEnrolled(api: AgentNetClient, since: SigningState): void {
    const slot = identitySlot(api.base, api.certificate.subject, api.certificate.deviceId);
    if (signing.reading?.slot === slot) signing.reading = null;
    if (signing.unavailable?.slot === slot) signing.unavailable = null;
    if (signing.held?.slot === slot) {
      if (signing.held.identity.signingKey === api.identity.signingKey) return;
      signing.held = null;
    } else if (signing === since && ports.current() && slot === identitySlot()) {
      signing.held = { slot, identity: api.identity };
      return;
    }
    if (slot === identitySlot()) void loadMember();
  }

  function loadMember(retryFailedNow = true): Promise<void> {
    const base = ports.base(), subject = ports.subject(), deviceId = ports.deviceId();
    if (!base || !subject || !deviceId || !ports.current()) return Promise.resolve();
    const own = signing, slot = identitySlot(), held = heldIdentity();
    if (held && held === statement?.identity) return Promise.resolve();
    if (own.reading?.slot === slot) return own.reading.done;
    if (own.unavailable?.slot === slot && !(own.unavailable.failed && retryFailedNow)
      && Math.abs(Date.now() - own.unavailable.at) < SIGNING_IDENTITY_RETRY_MS) return Promise.resolve();
    const attempt: { slot: string; done: Promise<void> } = { slot, done: Promise.resolve() };
    attempt.done = (async () => {
      let found: Identity | null = null, failed = false;
      try {
        const stored = await readStoredIdentity(base, subject, deviceId);
        const api = stored && ports.current() ? toClient(base, stored) : null;
        if (api && !member && ports.subject() === subject) member = api;
        if (stored?.agentNet && ports.current() && ports.subject() === subject) {
          found = identity(stored);
          statement = { identity: found, certificate: stored.agentNet.certificate };
        }
      } catch { failed = true; }
      if (own.reading !== attempt) return;
      own.reading = null;
      if (!ports.current() || slot !== identitySlot()) return;
      if (found) { own.held = { slot, identity: found }; own.unavailable = null; return; }
      if (failed && !(own.unavailable?.slot === slot && own.unavailable.failed)) ports.log.warn('agent-net identity unavailable for the transport statement');
      own.unavailable = { slot, at: Date.now(), failed };
    })();
    own.reading = attempt;
    return attempt.done;
  }

  let refusedFor: string | null = null;
  const identityRefused = () => refusedFor !== null && refusedFor === identitySlot();
  function noteIdentityRefused(reason: string): void {
    if (!identityRefused()) ports.log.warn(`agent-net refused this device (${reason}); running on Device Link until the account changes`);
    refusedFor = identitySlot();
    forgetSigningIdentity();
  }
  function active(): boolean {
    return ports.enabled() && ports.current() && !!ports.base() && !!ports.subject() && !!ports.deviceId() && !identityRefused();
  }

  async function openSocket(userId: string): Promise<AgentNetAppSocket | null> {
    try { return await openNodeSocket(userId); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 'DEVICE_REVOKED' && code !== 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL') throw error;
      noteIdentityRefused(error instanceof Error && error.message ? error.message : code);
      throw new Error('AGENT_NET_IDENTITY_REFUSED');
    }
  }
  async function openNodeSocket(userId: string): Promise<AgentNetAppSocket | null> {
    if (!active()) return null;
    const attempt = ++openAttempt;
    const assertLatest = () => { assertCurrent(); if (attempt !== openAttempt) throw new Error('AGENT_NET_CONNECTION_SUPERSEDED'); };
    const api = await ensureClient(); assertLatest();
    const workerFile = ports.workerFile();
    if (!workerFile) throw new Error('AGENT_NET_WORKER_BUNDLE_MISSING');
    const members = currentMembership();
    const openedKey = membershipKey;
    const liveMembers = () => { const now = currentMembership(); return now && membershipKey === openedKey && ports.current() ? now : null; };
    const listing = members && !members.hasDeviceList()
      ? Promise.race([members.prime(), new Promise<void>((resolve) => { (setTimeout(resolve, 3000) as { unref?: () => void }).unref?.(); })]) : null;
    const peerOfficialBase = getOfficialAgentNetPeerBase(api.base);
    const peerStunLookup = peerOfficialBase ? readPeerOfficialStunServer(peerOfficialBase, ports.fetch) : null;
    const module = await ports.coreModule(); assertLatest();
    const cacheFile = ports.directoryCacheFile?.() ?? null;
    const cache = cacheFile ? await readAgentNetDirectoryCache(cacheFile, assertLatest) : { devices: [], expiresAt: 0 };
    if (!cache.devices.some((entry) => entry?.certificate?.deviceId === api.identity.deviceId)) {
      cache.devices.push({ certificate: api.certificate, name: '', online: false, remoteControlEnabled: false, capabilities: [] });
    }
    members?.noteDirectory(cache.devices.filter((view) => view?.certificate?.deviceId).map((view) => ({ deviceId: view.certificate.deviceId, online: false })));
    let primaryStun: string | null = null;
    let primaryMode: unknown;
    let primaryInfo: unknown = null;
    let relayUdpServer: string | undefined;
    let answered = false;
    try {
      const response = await ports.fetch(api.base + '/api/agent-net/info', { redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.redirected) api.syncClockOffsetFromDate(extractDateHeader(response.headers));
      const info: unknown = response.ok ? await response.json() : null;
      const server = response.ok ? agentNetStunServer(api.base, info) : null;
      answered = response.ok;
      if (answered) primaryInfo = info;
      if (answered && info && typeof info === 'object') primaryMode = (info as { mode?: unknown }).mode;
      if (answered) lastRelayMode.set(api.base, primaryMode);
      if (server) { primaryStun = server; relayUdpServer = server; lastUdpServer.set(api.base, server); }
      else if (answered) lastUdpServer.delete(api.base);
    } catch { }
    assertLatest();
    if (answered && !api.delegation) noteLinkedShareFeature(api.base, api.rootPublicKey, primaryInfo);
    const remembered = answered ? undefined : lastUdpServer.get(api.base);
    if (remembered) { primaryStun = remembered; relayUdpServer = remembered; }
    if (listing) { await listing; assertLatest(); }
    const allowPeerStun = peerOfficialBase !== null && primaryMode !== 'self-hosted';
    const initialPeerStun = allowPeerStun ? getCachedPeerOfficialStunServer(peerOfficialBase) : null;
    const stunServers = mergeStunServers(primaryStun, initialPeerStun);
    const bindPort = ports.bindPort?.();
    let approver = approverFor(api, assertLatest);
    let requested: DelegationRequest[] = [];
    let opened: AgentNetAppSocket;
    try { opened = await AgentNetWorkerSocket.open({ workerFile, client: api, assertCurrent: assertLatest, module, userId, stunServers, relayUdpServer,
      ...(bindPort !== undefined ? { bindPort } : {}),
      ...(approver ? { scoped: true, onDelegationRequests: (requests: DelegationRequest[]) => { requested = requests; approver?.update(requests); } } : {}),
      cachedDirectory: cache.devices, directoryExpiresAt: cache.expiresAt, verifyUpgradeRefusal: true,
      ...(members ? { peerRule: members.rule() } : {}),
      onDirectory(directory) {
        liveMembers()?.noteDirectory(directory.map((view) => ({ deviceId: view.certificate.deviceId, online: view.online })));
        if (cacheFile && ports.current()) writeAgentNetDirectoryCache(cacheFile, directory);
      },
      log: ports.log, onPathChanged(deviceId, route) { if (route) connectedAt.set(deviceId, performance.now()); else connectedAt.delete(deviceId); } }); }
    catch (error) { approver?.close(); throw error; }
    if (approver) opened.once('close', () => approver?.close());
    try { assertLatest(); } catch (error) { opened.close(); throw error; }
    const previous = socket; socket = opened; client = api; previous?.close();
    primaryApprover = approver;
    opened.on('delegations', () => { if (socket === opened) delegationsChanged(opened); });
    delegationsChanged(opened);
    if (allowPeerStun && peerStunLookup?.pending) {
      void peerStunLookup.pending.then((peerStun) => {
        if (socket !== opened) return;
        try { assertLatest(); } catch { return; }
        const updated = mergeStunServers(primaryStun, peerStun);
        if (updated.length !== stunServers.length || updated.some((server, index) => server !== stunServers[index])) {
          opened.setStunServers?.(updated);
        }
      });
    }
    const live = liveMembers();
    if (live) opened.restrictPeers?.(live.rule());
    if (sessionConfig) opened.useSessions?.(sessionConfig);
    let renewal: (() => void) | undefined;
    const scheduleRenewal = (expiresAt: number, retry = false) => {
      renewal = scheduleUnrefTimeout(() => {
        if (socket !== opened) return;
        void ensureClient().then(async (next) => {
          assertCurrent(); if (socket !== opened) return;
          if (next.certificate.signature !== client?.certificate.signature) {
            await opened.replaceClient(next);
            if (socket !== opened) return;
            client = next;
            if (approver) {
              approver.close(); approver = approverFor(next, assertLatest);
              if (socket === opened) primaryApprover = approver;
              try { approver?.update(requested); } catch (error) { ports.log.warn(`agent-net delegation handoff skipped: ${String(error)}`); }
            }
          }
          scheduleRenewal(next.certificate.expiresAt);
        }).catch(() => { if (socket === opened) scheduleRenewal(expiresAt, true); });
      }, retry ? 60_000 : Math.max(60_000, expiresAt - Date.now() - RENEWAL_MARGIN_MS));
    };
    scheduleRenewal(api.certificate.expiresAt);
    opened.once('close', () => {
      renewal?.();
      renewal = undefined;
      if (socket === opened) { socket = null; connectedAt.clear(); delegationsChanged(null); }
    });
    return opened;
  }

  async function openScopedSocket(api: AgentNetClient, assertScope: () => void,
    options: { onRelayClosed?: RelayClosed } = {}): Promise<AgentNetAppSocket> {
    const guard = () => { assertScope(); assertCurrent(); };
    guard();
    const module = await ports.coreModule(); guard();
    let primaryStun: string | null = lastUdpServer.get(api.base) ?? null;
    let mode: unknown = lastRelayMode.get(api.base);
    const lastNoUdpAt = lastNoUdpInfoAt.get(api.base);
    const known = primaryStun !== null && lastRelayMode.has(api.base);
    if (!known && !(lastNoUdpAt !== undefined && Date.now() - lastNoUdpAt < SCOPED_NO_UDP_CACHE_TTL_MS)) {
      let probe = scopedInfoInFlight.get(api.base);
      if (!probe) {
        const running: { probe?: Promise<void> } = {};
        running.probe = (async () => {
          await Promise.resolve();
          try {
            const response = await ports.fetch(api.base + '/api/agent-net/info', { redirect: 'error', signal: AbortSignal.timeout(3_000) });
            if (!response.redirected) api.syncClockOffsetFromDate(extractDateHeader(response.headers));
            const info: unknown = await response.json();
            if (!response.ok) { lastNoUdpInfoAt.set(api.base, Date.now()); return; }
            if (info && typeof info === 'object') lastRelayMode.set(api.base, (info as { mode?: unknown }).mode);
            const server = agentNetStunServer(api.base, info);
            if (server) { lastUdpServer.set(api.base, server); lastNoUdpInfoAt.delete(api.base); }
            else { lastUdpServer.delete(api.base); lastNoUdpInfoAt.set(api.base, Date.now()); }
          } catch {
            if (!lastUdpServer.has(api.base)) lastNoUdpInfoAt.set(api.base, Date.now());
          } finally {
            if (scopedInfoInFlight.get(api.base) === running.probe) scopedInfoInFlight.delete(api.base);
          }
        })();
        probe = running.probe;
        scopedInfoInFlight.set(api.base, probe);
      }
      await probe; guard();
      primaryStun = lastUdpServer.get(api.base) ?? null;
      mode = lastRelayMode.get(api.base);
    }
    const base = ports.base();
    const official = !!base && api.base === stripTrailingSlashes(base.trim()) && mode !== undefined && mode !== 'self-hosted';
    const peerOfficialBase = official ? getOfficialAgentNetPeerBase(api.base) : null;
    const stunServers = mergeStunServers(primaryStun, peerOfficialBase ? getCachedPeerOfficialStunServer(peerOfficialBase) : null);
    const workerFile = ports.workerFile();
    if (!workerFile) throw new Error('AGENT_NET_WORKER_BUNDLE_MISSING');
    const approver = approverFor(api, guard);
    let opened: AgentNetAppSocket;
    try {
      opened = await AgentNetWorkerSocket.open({ workerFile, client: api, assertCurrent: guard, module, log: ports.log,
        ...(stunServers.length ? { stunServers } : {}),
        ...(primaryStun ? { relayUdpServer: primaryStun } : {}),
        userId: ports.subject() ?? '', scoped: true,
        ...(options.onRelayClosed ? { onRelayClosed: options.onRelayClosed } : {}),
        onDelegationRequests: (requests: DelegationRequest[]) => approver?.update(requests) });
    } catch (error) { approver?.close(); throw error; }
    try { guard(); } catch (error) { approver?.close(); opened.close(); throw error; }
    opened.on('delegations', () => delegationsChanged(opened));
    opened.once('close', () => { approver?.close(); delegationsChanged(opened); });
    delegationsChanged(opened);
    return opened;
  }

  function signingSource(): DeviceSigningSource | null {
    const base = ports.base();
    if (!ports.current() || !base) return null;
    const held = heldIdentity();
    if (held) return { identity: held, base };
    void loadMember(false);
    return null;
  }

  return {
    active,
    currentMember(): AgentNetClient | null {
      if (!active()) return null;
      const api = client ?? member;
      if (!api || api.certificate.subject !== ports.subject() || api.certificate.deviceId !== ports.deviceId()
        || api.certificate.expiresAt <= Date.now()) return null;
      return api;
    },
    member: (): Promise<AgentNetClient> => ensureClient(),
    async rejoin(options?: { force?: boolean }): Promise<'rejoined' | 'skipped'> {
      const base = ports.base(), subject = ports.subject(), deviceId = ports.deviceId();
      if (!base || !subject || !deviceId) { membership?.reset(); return 'skipped'; }
      if (options?.force !== true && !ports.enabled() && !(await readStoredIdentity(base, subject, deviceId))?.agentNet) {
        membership?.reset();
        return 'skipped';
      }
      await ensureClient({ rejoin: true });
      refusedFor = null;
      membership?.reset();
      return 'rejoined';
    },
    async removedFromAccount(): Promise<boolean> {
      const base = ports.base(), subject = ports.subject(), self = ports.deviceId();
      if (!base || !subject || !self) return false;
      const listed = await Promise.race([(ports.deviceLinkDeviceIds?.() ?? Promise.resolve(null)).catch(() => null),
        new Promise<null>((resolve) => { setTimeout(() => resolve(null), 3_000).unref?.(); })]);
      if (listed && !listed.includes(self)) return true;
      if (!(await readStoredIdentity(base, subject, self))?.agentNet) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          (async () => {
            try { await (await ensureClient()).directory(AbortSignal.timeout(3_000)); return false; }
            catch (error) { return (error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED'; }
          })(),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 3_000); (timer as { unref?: () => void }).unref?.(); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    },
    openSocket,
    useSessions(config: SessionConfig) { sessionConfig = config; socket?.useSessions?.(config); },
    session(peer: string): SessionHandle | null { return socket?.session?.(peer) ?? null; },
    connectedAt(peer: string): number | null { return connectedAt.get(peer) ?? null; },
    agentNetPeer(peer: string): 'online' | 'offline' | null {
      if (!active() || !socket?.knowsPeer(peer)) return null;
      return socket.supports(peer) ? 'online' : 'offline';
    },
    connect(peer: string): Promise<boolean> { return socket?.connectSession?.(peer) ?? Promise.resolve(false); },
    route(peer: string) { return { path: socket?.pathTo(peer) ?? null, rttMs: socket?.peerSnapshot(peer)?.rttMs ?? null }; },
    relayStalled(peer: string): void { socket?.relayStalled?.(peer); },
    directStalled(peer: string): void { socket?.directStalled?.(peer); },
    shouldUseLegacyPeer(peer: string): boolean { return socket?.knowsPeer(peer) === false; },
    shouldProbeLegacyPeer(peer: string): boolean { return !!socket?.knowsPeer(peer) && !socket.supports(peer); },
    prepareTransportStatement: () => loadMember(),
    forgetSigningIdentity,
    transportAttestation(peer: string, requestId: string): unknown {
      if (!ports.current()) return undefined;
      const own = (c: DeviceCertificate) => c.subject === ports.subject() && c.deviceId === ports.deviceId();
      const api = client ?? member;
      try {
        if (api && own(api.certificate) && api.certificate.expiresAt > Date.now())
          return createTransportModeProof(api.identity, peer, requestId, active());
        const expired = api && own(api.certificate) ? api : statement && own(statement.certificate) ? statement : null;
        return expired && !active() ? createTransportModeProof(expired.identity, peer, requestId, false) : undefined;
      } catch { return undefined; }
    },
    deviceSigner: createDeviceSigner(signingSource),
    exportedDeviceKey: () => exportDeviceSigningKey(signingSource),
    verifyTransportAttestation(peer: string, requestId: string, proof: unknown): boolean {
      if (!socket?.knowsPeer(peer)) return true;
      const logRejection = (reason: string, hasCert: boolean, offOnly: boolean) => {
        const now = Date.now();
        const last = attestationLogAt.get(peer) ?? 0;
        if (now - last < 30_000) return;
        attestationLogAt.set(peer, now);
        ports.log.warn(
          `agent-net transport attestation rejected peer=${peer.slice(0, 8)} reason=${reason}`
          + ` hasCert=${hasCert} offOnly=${offOnly} hasProof=${proof != null}`,
        );
      };
      try {
        const rule = membership?.rule();
        const accepted = !rule || (!rule.refused.includes(peer) && (rule.allowed === null || rule.allowed.includes(peer)));
        if (!client) { logRejection('no-client', false, false); return false; }
        const listed = socket.certificateFor(peer);
        const offOnly = !listed;
        const cert = listed ?? socket.lastKnownCertificateFor?.(peer);
        const result = evaluateTransportStatement(client.rootPublicKey, cert, socket.deviceId, requestId, proof,
          accepted, offOnly ? { offOnly: true } : undefined);
        if (result.accepted) { attestationLogAt.delete(peer); return true; }
        logRejection(result.reason, Boolean(cert), offOnly);
        return false;
      } catch {
        logRejection('exception', false, false);
        return false;
      }
    },
    identityRefused, noteIdentityRefused,
    prefersPrimary(payload: unknown): boolean {
      const value = payload as { capabilities?: string[]; transportAttestation?: { enabled?: unknown } } | null;
      const mode = value?.transportAttestation?.enabled;
      return typeof mode === 'boolean' ? mode : value?.capabilities?.includes('agent-net-node-v2') === true;
    },
    async exportEnrolledIdentity(renew = true): Promise<{
      relayUrl: string;
      certificate: DeviceCertificate;
      rootPublicKey: string;
      signingPrivateKey: string;
      transportPrivateKey: string;
    } | null> {
      if (!active() || !ports.current()) return null;
      const base = ports.base(), subject = ports.subject();
      if (!base || !subject) return null;
      const deviceId = ports.deviceId();
      if (!deviceId) return null;
      const isCurrent = () => active() && base === ports.base() && subject === ports.subject() && deviceId === ports.deviceId();
      const stored = await readStoredIdentity(base, subject, deviceId).catch(() => null);
      const enrolled = stored?.agentNet;
      if (!enrolled || !isCurrent()) return null;
      if (renew && enrolled.certificate.expiresAt - Date.now() <= RENEWAL_MARGIN_MS) {
        const renewed = await ensureClient();
        if (!isCurrent() || renewed.base !== base.replace(/\/+$/, '') || renewed.certificate.subject !== subject ||
            renewed.certificate.deviceId !== deviceId || renewed.certificate.expiresAt <= Date.now()) return null;
        return {
          relayUrl: base,
          certificate: renewed.certificate,
          rootPublicKey: renewed.rootPublicKey,
          signingPrivateKey: String(renewed.identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
          transportPrivateKey: String(renewed.identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
        };
      }
      if (enrolled.certificate.expiresAt <= Date.now()) return null;
      try { identity(stored); } catch { return null; }
      return {
        relayUrl: base,
        certificate: enrolled.certificate,
        rootPublicKey: enrolled.rootPublicKey,
        signingPrivateKey: enrolled.signingPrivateKey,
        transportPrivateKey: enrolled.transportPrivateKey,
      };
    },
    close() {
      const closing = socket;
      primaryApprover?.close(); primaryApprover = null;
      socket?.close(); socket = null; client = null; forgetSigningIdentity(); connectedAt.clear(); attestationLogAt.clear(); membership?.reset();
      if (closing) delegationsChanged(null);
    },
    scopedPeerTarget(peer: string): ReturnType<AgentNetAppSocket['scopedPeerTarget']> {
      if (!active() || !socket) return null;
      try { return socket.scopedPeerTarget(peer); } catch { return null; }
    },
    certificateFor(deviceId: string): DeviceCertificate | null {
      if (!active() || !socket?.supports(deviceId)) return null;
      const certificate = socket.certificateFor(deviceId), api = client;
      return certificate && api && !api.delegation && certificate.deviceId === deviceId
        && certificate.deviceId !== api.identity.deviceId && certificate.networkId === api.certificate.networkId
        && certificate.subject === api.certificate.subject && verifyCertificate(api.rootPublicKey, certificate)
        ? certificate : null;
    },
    relayConnected(): boolean { return active() && !!socket && socket.relayConnected?.() !== false; },
    onDelegationsChange(listener: (socket: AgentNetAppSocket | null) => void): () => void {
      delegationListeners.add(listener);
      return () => { delegationListeners.delete(listener); };
    },
    refreshDirectory(): void { socket?.refreshDirectory?.(); },
    supportsLinkedProviderShares(base: string, rootPublicKey: string): boolean {
      if (!active() || !base || !rootPublicKey) return false;
      return linkedShareRoots.get(stripTrailingSlashes(base.trim())) === rootPublicKey;
    },
    openScopedSocket,
  };
}
export type AgentNetNode = ReturnType<typeof createAgentNetNode>;
export type AgentNetNodeSharingView = Pick<AgentNetNode, 'active' | 'currentMember' | 'scopedPeerTarget' | 'certificateFor'
  | 'relayConnected' | 'onDelegationsChange' | 'refreshDirectory' | 'supportsLinkedProviderShares' | 'openScopedSocket'>;
export function agentNetNodeSharingView(node: AgentNetNode): AgentNetNodeSharingView {
  return Object.freeze({
    active: () => node.active(),
    currentMember: () => node.currentMember(),
    scopedPeerTarget: (peer: string) => node.scopedPeerTarget(peer),
    certificateFor: (deviceId: string) => node.certificateFor(deviceId),
    relayConnected: () => node.relayConnected(),
    onDelegationsChange: (listener: (socket: AgentNetAppSocket | null) => void) => node.onDelegationsChange(listener),
    refreshDirectory: () => node.refreshDirectory(),
    supportsLinkedProviderShares: (base: string, rootPublicKey: string) => node.supportsLinkedProviderShares(base, rootPublicKey),
    openScopedSocket: (...args: Parameters<AgentNetNode['openScopedSocket']>) => node.openScopedSocket(...args),
  });
}
