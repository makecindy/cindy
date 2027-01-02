import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  createProviderShareApi,
  parseProviderSharePeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkOpenPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1,
  DeviceLinkRevocationError,
} from '@cindy/maker-shared/device-link-revocation';
import {
  findHostIpcEntry,
  type HostIpcHandlerContext,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket, { WebSocketServer } from 'ws';

import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { configureProviderShareGuestPrefs } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.ts';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.ts';
import {
  createDeviceLinkSettingsStore,
  getRemoteControlAccountForSession,
} from '../../../desktop/src/main/device-link/settings-store.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  PROVIDER_SHARE_INSIGHTS_CHANNEL,
  type ProviderShareInsights,
} from '../../../desktop/src/shared/providerShareInsights.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createHostUsageService } from '../agent/usage-service.ts';
import type { HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { createReceivedDirectoryShareSessionAdapter } from '../agent/wave4/receivedDirectoryShareSessionCore.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostDeviceLink } from '../device-link.ts';
import { captureDirIdentity } from '../device-link/fsDomainKey.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.ts';
import { hostOutbound } from '../outbound.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { providerDirectoryFamily } from './provider-directory.ts';
import { createHostPartyUsageGrant } from './provider-share-attribution.ts';
import { wireHostShares } from './provider-share-command.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
import {
  createHostProviderShareLocalDomain,
  type HostProviderShareLocalDomainSources,
} from './provider-share-local-domain.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostReceivedDirectoryShareSession } from './received-directory-share-session.ts';
import { createHostSubscriptionAccountFactsSource } from './subscription-account-facts.ts';
import type { ProviderDirectoryServices } from './wiring/provider-directory.ts';

const OWNER = 'synthetic-received-dir-session-owner';
const OTHER_OWNER = 'synthetic-received-dir-session-other';
const DEVICE = 'host';
const SHARE_A = 'share-same-a';
const SHARE_CROSS = 'share-cross-cn';
const HOST_A = 'owner-host-a';
const HOST_B = 'owner-host-b';
const CROSS_HOST = 'owner-host-cn';
const PEER_A = providerShareHostPeer(SHARE_A, HOST_A);
const PEER_B = providerShareHostPeer(SHARE_A, HOST_B);
const PEER_CROSS = providerShareHostPeer(SHARE_CROSS, CROSS_HOST);
const CLAUDE = 'anthropic';
const BASE = `${PARITY_ENDPOINT}/api/device-link/provider-shares`;
const PEER_REGION = 'https://link.cn.fixture.invalid';
const HOUR = 3_600_000;
const later = () => new Date(Date.now() + HOUR).toISOString();
const refuse = async (): Promise<never> => { throw new Error('unexpected read'); };

function sampleInsights(remainingPercent: number, includeUsage: boolean): ProviderShareInsights {
  return {
    version: 1,
    capabilities: { quota: true, usage: includeUsage },
    status: { quota: 'ready', usage: includeUsage ? 'ready' : 'disabled' },
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: 1,
        balance: null,
        windows: [{ kind: 'session', label: null, remainingPercent, resetsAt: null, windowMinutes: 300 }],
      }],
    },
    usage: includeUsage ? { todayKey: '2026-12-26', coverageStart: '2026-12-01', parties: [] } : null,
  };
}

function sameRegionRow(hostDeviceId = HOST_A, status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived {
  return {
    ...crossRegionParityShare(SHARE_A, 'global'),
    providerId: CLAUDE,
    hostDeviceId,
    status,
  } as ProviderShareReceived;
}

function crossRegionRow(status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived {
  return {
    ...crossRegionParityShare(SHARE_CROSS, 'cn'),
    providerId: CLAUDE,
    hostDeviceId: CROSS_HOST,
    status,
  } as ProviderShareReceived;
}

function view(id: string, native: string): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    connected: true,
    agents: ['claude-code'],
    auth: { method: 'oauth', native },
    models: { chat: [{ id: 'opus', name: 'Opus' }] },
  } as unknown as ProviderView;
}

async function until(read: () => boolean, label = 'loopback state'): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await nextTurn();
  }
}

function scopedToGuest(src: string, frame: Envelope): Envelope {
  const peer = parseProviderSharePeer(src)!;
  return {
    ...frame,
    src: peer.deviceId,
    providerShare: {
      shareId: peer.shareId,
      target: { role: 'guest', memberId: 'member-1' },
      source: { role: 'host' },
    },
  };
}

async function startRelay(t: ReturnType<typeof lifoCleanup>) {
  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) {
      socket.close(1008);
      return;
    }
    sockets.set(id, socket);
    socket.on('close', () => {
      if (sockets.get(id) === socket) sockets.delete(id);
    });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        const scope = frame.providerShare as { shareId: string } | undefined;
        const scoped = parseProviderSharePeer(id);
        if (scope) {
          sockets
            .get(providerShareHostPeer(scope.shareId, frame.dst))
            ?.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        } else if (scoped) {
          sockets.get(frame.dst)?.send(JSON.stringify(scopedToGuest(id, frame)));
        } else {
          sockets.get(frame.dst)?.send(JSON.stringify({ ...frame, src: id }));
        }
      }
    });
  });
  await once(wss, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` };
}

async function startOwnerPeer(
  t: ReturnType<typeof lifoCleanup>,
  url: string,
  peerId: string,
  name: string,
  remainingPercent: number,
) {
  const invokes: InvokePayload[] = [];
  const linkOpens: LinkOpenPayload[] = [];
  const seenLinkOpenIds = new Set<string>();
  let holdLinkAccept = false;
  const heldLinkAccepts: Array<() => void> = [];
  let linkAcceptDelayMs: ((index: number) => number) | null = null;
  let invokeDelayMs = 0;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const scheduleDelayed = (ms: number, fn: () => void) => {
    if (ms <= 0) {
      fn();
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      fn();
    }, ms);
    pendingTimers.add(timer);
  };
  t.after(() => {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  });
  const client = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => `synthetic-${peerId}`,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
      if (typeof frame.id === 'string' && seenLinkOpenIds.has(frame.id)) return;
      if (typeof frame.id === 'string') seenLinkOpenIds.add(frame.id);
      linkOpens.push(open);
      const openIndex = linkOpens.length;
      if (!open.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
        client.closeLink(frame.src!, 'revoked', 'inbound');
        return;
      }
      const sendAccept = () => {
        try {
          client.sendLinkAccept(frame.src!, frame.id!, {
            appVersion: 'fixture',
            allowlistHash: 'fixture',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
          });
        } catch { }
      };
      if (holdLinkAccept) {
        heldLinkAccepts.push(sendAccept);
        return;
      }
      const delay = linkAcceptDelayMs ? linkAcceptDelayMs(openIndex) : 0;
      scheduleDelayed(delay, sendAccept);
      return;
    }
    if (frame.kind !== 'invoke') return;
    const payload = frame.payload as InvokePayload;
    invokes.push(payload);
    if (payload.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL) {
      const req = (payload.args?.[0] ?? {}) as { includeUsage?: boolean };
      scheduleDelayed(invokeDelayMs, () => {
        try {
          client.sendInvokeResult(frame.src!, frame.id!, {
            ok: true,
            result: sampleInsights(remainingPercent, Boolean(req.includeUsage)),
          });
        } catch { }
      });
      return;
    }
    scheduleDelayed(invokeDelayMs, () => {
      try {
        client.sendInvokeResult(frame.src!, frame.id!, {
          ok: true,
          result: {
            providers: [{
              id: CLAUDE,
              name: 'Claude',
              connected: true,
              remoteInvocationEnabled: true,
              agents: ['claude-code'],
              models: {
                'claude-code': [{
                  id: 'shared-claude',
                  contextWindow: 400_000,
                  contextWindowMax: 1_000_000,
                  contextWindowVerified: true,
                }],
              },
            }],
          },
        });
      } catch { }
    });
  });
  t.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(15_000);
  return {
    client,
    invokes,
    linkOpens,
    setLinkAcceptDelay(fn: ((index: number) => number) | null) { linkAcceptDelayMs = fn; },
    setHoldLinkAccept(value: boolean) { holdLinkAccept = value; },
    heldLinkAcceptCount: () => heldLinkAccepts.length,
    releaseLinkAccept() {
      const fn = heldLinkAccepts.shift();
      if (fn) fn();
    },
    releaseAllLinkAccepts() {
      for (const fn of heldLinkAccepts.splice(0)) fn();
    },
    setInvokeDelay(ms: number) { invokeDelayMs = ms; },
  };
}

class CrossRegionPeerClient implements HostCrossRegionLinkClient {
  status = 'idle';
  readonly opened = new Set<string>();
  readonly statuses = new Set<(status: string) => void>();
  constructor(private readonly answer: (peer: string, payload: unknown) => Promise<InvokeResultPayload>) {}
  start() { this.status = 'online'; }
  stop() { this.drop('stopped'); }
  drop(status: string) {
    this.status = status;
    for (const listener of [...this.statuses]) listener(status);
  }
  getStatus() { return this.status; }
  getConnectionEpoch() { return 1; }
  getPeerLinkGeneration() { return 1; }
  isOutboundExplicitlyClosed() { return false; }
  onStatusChange(listener: (status: string) => void) {
    this.statuses.add(listener);
    return () => { this.statuses.delete(listener); };
  }
  onFrame() { return () => {}; }
  onPeerStreamAccepted() { return () => {}; }
  isLinkReady(peer: string) { return this.status === 'online' && this.opened.has(peer); }
  needsLinkRecovery() { return false; }
  hasOfflineDirectPath() { return false; }
  async waitUntilOnline() {
    if (this.status !== 'online') throw new Error('cross-region client offline');
  }
  async openLink(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }) {
    options?.preSend?.();
    if (this.status !== 'online') throw new Error('cross-region link unavailable');
    this.opened.add(peer);
    return {};
  }
  async invoke(
    peer: string,
    payload: unknown,
    _timeoutMs?: number,
    options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void },
  ) {
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    return this.answer(peer, payload);
  }
  closeLink(peer: string) { this.opened.delete(peer); }
}

interface FixtureOptions {
  readonly crossRegion?: boolean;
  readonly autoStartService?: boolean;
  readonly initialPassportId?: string;
  readonly prepareProfile?: (profile: string) => void;
}

async function setupJointFixture(context: TestContext, options: FixtureOptions = {}) {
  const t = lifoCleanup(context);
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const priorEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (priorEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = priorEndpoints;
  });

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd5-dir-share-session-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });

  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  t.after(() => occupancy.release());
  const deliveryLease = {
    profile: lease.profile,
    assertCurrent: () => lease.assertCurrent(),
    assertDeliveryCurrent: () => lease.assertCurrent(),
  };

  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const db = new Database(path.join(profile, 'dir-session.sqlite'));
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  t.after(() => {
    clearCurrentDbClient(dbClient);
    db.close();
  });

  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  for (const [file, api] of [
    ['endpoint.global.json', PARITY_ENDPOINT],
    ['endpoint.json', PEER_REGION],
  ]) {
    fs.writeFileSync(
      path.join(profile, file),
      JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: api }),
    );
  }

  const state = {
    held: false,
    hold: 0,
    policy: 1,
    passportId: options.initialPassportId ?? 'guest-passport',
    sessionPassportOverride: undefined as string | null | undefined,
    throwSessionPassport: false,
    received: [sameRegionRow(HOST_A, 'active')] as ProviderShareReceived[],
    cross: (options.crossRegion ? [crossRegionRow('active')] : []) as ProviderShareReceived[],
    crossFail: null as Error | null,
    beforeCrossReply: async () => {},
    directoryHits: 0,
    crossInvokes: [] as string[],
    stopped: false,
  };

  const serverApi = createHostServerApi({
    token: () => 'synthetic',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit = {}, check?: () => void) => {
    check?.();
    const target = String(url);
    if (target.startsWith(BASE)) {
      const route = target.slice(BASE.length);
      if (route === '/received') return Response.json({ shares: state.received });
      if (route === '') return Response.json({ shares: [] });
      return Response.json({});
    }
    if (target.startsWith(PEER_REGION)) {
      if (target.includes('/provider-shares/x/directory')) state.directoryHits++;
      return Response.json({
        shares: state.cross,
        credential: state.cross.length ? 'C'.repeat(43) : null,
        expiresAt: later(),
        directoryReadSupported: true,
      });
    }
    if (target.endsWith('/api/me/identity-card') || target.endsWith('/identity-card')) {
      return Response.json({ card: 'synthetic-card' });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });

  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await settings.writeDeviceLinkSetting('agentNetEnabled', false);
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
  setCurrentDbClient(dbClient, OWNER);

  async function writeSetting(key: 'disabledControlDeviceIds', value: string[]) {
    clearCurrentDbClient(dbClient);
    try {
      await settings.writeDeviceLinkSetting(key, value);
    } finally {
      setCurrentDbClient(dbClient, OWNER);
    }
  }

  const relay = await startRelay(t);
  const ownerPeerA = await startOwnerPeer(t, relay.url, PEER_A, HOST_A, 77);
  const ownerPeerB = await startOwnerPeer(t, relay.url, PEER_B, HOST_B, 88);
  const ownerPeerCross = await startOwnerPeer(t, relay.url, PEER_CROSS, CROSS_HOST, 99);

  const codec = {
    encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  };
  const credentials = await createCredentialStore({ userDataDir: profile, codec });
  const providerConfig = createHostProviderConfig({
    profileDir: profile,
    ownerId: OWNER,
    openExternal: refuse,
    credentials,
    isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.hold,
  });
  t.after(() => providerConfig.close());
  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => OWNER,
    held: () => state.held,
    holdGeneration: () => state.hold,
    codexHome: () => path.join(profile, 'codex-home'),
    signingIn: () => false,
    claude: { async refreshClaudeCliLoginStatus() { return { loggedIn: false, email: null } as never; }, async readClaudeCliPlanUsage() { return null; } },
    codexRateLimits: { readRateLimits: refuse },
  });
  t.after(() => facts.close());
  const usageService = createHostUsageService({
    current: () => true,
    assertCurrent() {},
    refuseWhileHeld() {},
    isProfileHeld: () => state.held,
    emitScoped() {},
    usage: {
      readClaudeSubscriptionUsageSnapshot: refuse,
      codexRateLimits: {
        readRateLimits: refuse,
        consumeResetCredit: refuse,
        readAccountIdentity: async () => ({ email: null, accountId: null }) as never,
      },
      readXaiSubscriptionUsageSnapshot: refuse,
    },
  });

  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const crossClients: CrossRegionPeerClient[] = [];
  const notifyBoundary = () => { for (const listener of [...boundaries]) listener(); };

  const events = createHostProviderShareEvents({
    publish() {},
    ownerStamp: getActiveDataOwnerPushStamp,
    selfDeviceId: () => DEVICE,
  });

  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profile,
    connected: () => hostRef.current?.state().status === 'online',
    onMembershipChange: () => () => {},
    onBoundary(listener) {
      boundaries.add(listener);
      return () => boundaries.delete(listener);
    },
    effects: {
      activeControllers: () => [],
      async abortControllers() {},
      async forgetDirect(_target, check) { check(); return false; },
      async purgeControllers(_match, _strict, check) { check(); },
      async pruneReshares(_match, check) { check(); },
      async reconcileLinked() { assert.fail('must use vault'); },
      async withWriter() { assert.fail('must use ledger'); },
    },
    lists: {
      serverApi,
      endpoint: () => PARITY_ENDPOINT,
      authorityOwnerKey: () => OWNER,
      ownerLifetime: getDataOwnerLifetime,
      ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => `cloud:${OWNER}`,
      authRealm: () => 'global',
      isAuthenticated: () => true,
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => state.held,
      encryptedSharing: () => false,
      sharingPolicyGeneration: () => state.policy,
    },
    owned: {
      selfDeviceId: () => DEVICE,
      remoteControlEnabled: () => true,
      providerRemote: () => true,
      profileHoldGeneration: () => state.hold,
    },
    directory: {
      revocation: () => hostRef.current?.settingsRevocation ?? null,
      read: read => hostRef.current!.invokeGuardedDeviceRead(read),
    },
  };
  const shareRelay = {
    online: () => hostRef.current?.state().status === 'online',
    onChanged(listener: () => void) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  };

  const domain = createHostProviderShareLocalDomain({
    events,
    relay: shareRelay,
    lifecycle,
    deviceLink: () => {
      const live = hostRef.current;
      if (!live) return null;
      return {
        state: live.state,
        getKnownDeviceName: live.getKnownDeviceName,
        createReceivedCatalogInvoke: live.createReceivedCatalogInvoke,
        providerShareRuns: live.providerShareRuns,
        abortProviderShareReshare: live.abortProviderShareReshare,
        invokeRemote: async () => ({ ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } }),
      };
    },
    remoteManage: () => ({ captureConnection: () => () => {} }),
    groupOwner: () => null,
    ...(options.crossRegion
      ? {
          crossRegion: input => createHostProviderShareGuestCrossRegionLive({
            ...input,
            authRealm: () => 'global',
            userId: () => OWNER,
            device: () => ({ id: DEVICE, name: 'Host', platform: 'darwin' }),
            changed() {},
            appVersion: () => '1.0.0',
            endpoints: region => region === 'cn'
              ? { authApiBaseUrl: 'https://auth.cn.fixture.invalid', deviceLinkApiBaseUrl: PEER_REGION }
              : { authApiBaseUrl: PARITY_ENDPOINT, deviceLinkApiBaseUrl: PARITY_ENDPOINT },
            createClient() {
              const client = new CrossRegionPeerClient(async peer => {
                state.crossInvokes.push(peer);
                await state.beforeCrossReply();
                if (state.crossFail) throw state.crossFail;
                return { ok: true, result: sampleInsights(41, false) };
              });
              crossClients.push(client);
              return client;
            },
          }),
        }
      : {}),
    lastKnownDeviceNames: () => ({}),
    selfDeviceId: () => DEVICE,
    endpoints: () => ({
      authApiBaseUrl: PARITY_ENDPOINT,
      deviceLinkApiBaseUrl: PARITY_ENDPOINT,
      modelAccessApiBaseUrl: PARITY_ENDPOINT,
    }),
    invitationApp: () => 'cindy',
    listProviders: async () => [view(CLAUDE, 'claude')],
    catalog: () => ({ providers: [{ id: CLAUDE, models: { chat: [{ id: 'opus' }] } }] }),
    pluginEngines: {
      list: () => [],
      listForAdmission: async () => [],
      remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: createRemoteModelAccessStore({
        filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
        scopeKey: activeOwnerScopeKey,
      }),
    },
    remoteInvocationAllowed: () => true,
    pricing: { getGatewayModelPricing: async () => null },
    usageService: () => usageService,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => 'personal',
    serverApi,
    accountFacts: facts,
    providerConfig: () => providerConfig,
    readProviderGroup: () => null,
    owner: () => OWNER,
    pushes: { providerChanged() {}, catalogChanged() {} },
  });
  t.after(() => domain.close());

  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
  t.after(() => configureProviderShareGuestPrefs({ resolvePath: null }));
  t.after(() => configureProviderShareApprovalWindows(null));

  const confirmations = createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId === OWNER,
  });
  t.after(confirmations.close);

  const services: ProviderDirectoryServices = {
    profileDir: profile,
    sessionControlAdmission: { profile, current: () => lease },
    taskWriteAdmission: { profileHoldGeneration: () => state.hold },
    account: { authenticated: true, realm: 'global' },
    get accountUser() { return { id: OWNER, passportId: state.passportId }; },
    currentDeviceId: DEVICE,
    serverApi,
    hostWriteRefusal: () => (state.held ? 'profile-hold' : null),
    captureDocument: ctx => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
  };

  const combo = createHostReceivedDirectoryShareSession({
    services,
    link: () => hostRef.current,
    realm: 'global',
    session: domain.session,
    passportId: () => {
      if (state.throwSessionPassport) throw new Error('session-passport-unavailable');
      return state.sessionPassportOverride !== undefined ? state.sessionPassportOverride : state.passportId;
    },
    isCurrent: () => !state.stopped,
    isHeld: () => state.held,
  });
  t.after(() => combo.close());

  options.prepareProfile?.(profile);
  const refuseWrite = () => { throw new Error('unexpected write'); };
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'desktop',
    revocationEvidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} }),
    providerDirectory: combo.providerDirectory,
    profileHoldGeneration: () => state.hold,
    businessWriteHold: () => (state.held ? { reason: 'profile-hold' } as never : null),
    getWsUrl: () => relay.url,
    getToken: async () => `synthetic-${DEVICE}`,
    canRegister: () => true,
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    atContext: refuseWrite,
    disableShareAvailability: refuseWrite,
    send: refuseWrite,
    preparePiSkillRuntime: refuseWrite,
    createRuntimeSession: refuseWrite,
    publish: refuseWrite,
    closeRuntimeSession: refuseWrite,
    abortRuntimeSession: refuseWrite,
    onProjectTaskStatus: refuseWrite,
    assertRemoteInputControlBoundary: refuseWrite,
    setExtraDirs: refuseWrite,
    piSubagent: { control: refuseWrite, stopDetachedTask: refuseWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  hostRef.current = host;
  t.after(() => host.stop());
  await until(() => host.state().status === 'online', 'host device-link online');
  const trusted = captureDirIdentity(profile, { followSymlink: true }).kind === 'directory';

  const service = wireHostShares(
    {
      lifecycle,
      relay: shareRelay,
      authority: { lease: () => deliveryLease, leaseProfile: () => profile },
      ...domain.share,
    },
    {
      admission: () => lease,
      deliveryScope: shareDeliveryScope,
      partyGrant: createHostPartyUsageGrant,
      writer: createHostShareWriter,
      ...domain.inputs,
      attribution: domain.attribution({
        selfDeviceId: () => DEVICE,
        session: { providerOf: () => CLAUDE, bindingOf: () => null },
        recordFailed(error) { throw error; },
      }),
      vault: {
        codec: () => codec,
        linkedSharesFile,
        routes: {
          network: {
            service: () => null,
            encryptedActive: () => false,
            allowLegacy: () => true,
            member: () => null,
            realm: 'global',
            serverRoot: PARITY_ENDPOINT,
            app: 'cindy',
            displayName: () => null,
            fetch: refuse,
            createWebSocket: () => assert.fail('unexpected socket'),
            identityCard: refuse,
          },
          legacy: beforeDispatch => createProviderShareApi({
            captureScope: () => ({ isCurrent: () => true }),
            request: (route, init) => serverApi(route, {
              method: init.method,
              body: init.body,
              baseUrl: PARITY_ENDPOINT,
              beforeDispatch,
            }),
          }),
          extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic-card' },
        },
        linked: {
          createLinked: createProviderShareLinkedHost,
          member: () => null,
          official: () => null,
          realm: () => 'global',
          supportsLinked: () => false,
          now: Date.now,
          schedule: () => assert.fail('unexpected timer'),
          retryFailed: () => assert.fail(),
          executors: { invalidate() {} },
          business: () => assert.fail('unexpected call'),
        },
      },
    },
  );
  t.after(() => service.close());

  async function startShareService() {
    assert.equal(await service.start(), true);
    await until(() => domain.session()?.access.receivedShares()?.state() === 'confirmed', 'received shares confirmed');
    if (options.crossRegion) {
      await domain.crossRegion()?.live.refresh('cn');
    }
  }

  if (options.autoStartService !== false) {
    await startShareService();
  }

  const directoryBindings = providerDirectoryFamily.bind(combo.directory);
  const docRegistry = createHostDocumentRegistry();
  const docStreamAbort = new AbortController();
  t.after(() => docStreamAbort.abort());
  const docStream = {
    id: 'stream-dir-1',
    signal: docStreamAbort.signal,
    windowSignal: docStreamAbort.signal,
    current: (stamp: HostIpcOwnerStamp) => stamp.dataOwnerId === getActiveDataOwnerPushStamp().dataOwnerId
      && stamp.ownerGeneration === getActiveDataOwnerPushStamp().ownerGeneration,
    takeWindowBinding: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
  };
  const docConnection = confirmations.connect('local', () => true);
  t.after(docConnection);
  const docBorn = Date.now();
  const docTs = docBorn.toString(16).padStart(12, '0');
  const docId = `${docTs.slice(0, 8)}-${docTs.slice(8)}-7000-8000-000000000001`;
  const docOwner = getActiveDataOwnerPushStamp();
  const docScope = { stream: docStream, document: docId, instance: 'fixture', owner: docOwner };
  const docTicket = docRegistry.control(docScope, 'open', docBorn, undefined, undefined);
  const registeredDoc = docConnection.registerDocument(docId, docOwner, () => true);
  assert.ok(registeredDoc, 'document registration failed');
  const docHandle = registeredDoc;

  async function readDirectoryIpc(args: readonly unknown[] = [{ includeCatalog: true }]) {
    const replyChecks: Array<() => boolean> = [];
    const replyFinishers: Array<() => void> = [];
    const controller = new AbortController();
    const owner = getActiveDataOwnerPushStamp();
    const ctx: HostIpcHandlerContext = {
      caller: 'local',
      callerDocument: docId,
      nativeHostInstance: 'fixture',
      owner,
      signal: controller.signal,
      assertCallerAuthorized() {
        const liveOwner = getActiveDataOwnerPushStamp();
        if (liveOwner.dataOwnerId !== owner.dataOwnerId || liveOwner.ownerGeneration !== owner.ownerGeneration) {
          throw new Error('PERMISSION_DENIED');
        }
      },
      registerReplyCheck: check => { replyChecks.push(check); },
      onReplyFinished: cb => { replyFinishers.push(cb); },
    };
    docRegistry.bind(
      ctx,
      docScope,
      docTicket,
      () => {
        const liveOwner = getActiveDataOwnerPushStamp();
        return liveOwner.dataOwnerId === docOwner.dataOwnerId && liveOwner.ownerGeneration === docOwner.ownerGeneration;
      },
      false,
      args as unknown[],
    );
    assert.equal(docHandle.bindAuthenticatedRequest(ctx), true);
    try {
      const result = await directoryBindings['maker:provider-share:received-catalogs'](args as unknown[], ctx);
      assert.equal(replyChecks.length > 0 && replyChecks.every(check => check() === true), true);
      return { result, replyChecks };
    } finally {
      for (const finish of replyFinishers) finish();
    }
  }

  async function sendShareInsights(shareId: string, includeUsage = false): Promise<ProviderShareInsights> {
    const controller = new AbortController();
    const registration = {
      connection: Symbol('insights'),
      document: 'main',
      owner: getActiveDataOwnerPushStamp(),
      signal: controller.signal,
    };
    const liveCommand = service.current()?.command;
    assert.ok(liveCommand, 'share service command is not running');
    const port = liveCommand.local(registration, 'insights');
    assert.ok(port, 'missing insights local port');
    const prepared = await port.prepare(
      { action: 'insights', shareId, includeUsage },
      { registration, signal: controller.signal, assertCurrent() {} },
    );
    const result = 'commit' in prepared ? await prepared.commit(() => {}) : prepared.result;
    port.assertCurrent();
    return result as ProviderShareInsights;
  }

  async function refreshReceived(rows: ProviderShareReceived[]) {
    state.received = rows;
    await domain.session()?.access.receivedShares()?.requests().refreshAfterCurrent('poll');
  }

  return {
    profile,
    trusted,
    state,
    host,
    services,
    domain,
    service,
    combo,
    ownerPeerA,
    ownerPeerB,
    ownerPeerCross,
    crossClients,
    startShareService,
    readDirectoryIpc,
    sendShareInsights,
    refreshReceived,
    writeSetting,
    hold() {
      state.held = true;
      state.hold++;
      notifyBoundary();
    },
    async release() {
      state.held = false;
      state.hold++;
      notifyBoundary();
      if (service.current()) {
        assert.equal(await service.current()!.settled(), true);
      }
    },
    async refusesUntrusted() {
      assert.equal(trusted, false);
      if (service.current()) {
        await assert.rejects(sendShareInsights(SHARE_A, false), DeviceLinkRevocationError);
      } else {
        await assert.rejects(
          host.createReceivedCatalogInvoke(undefined, 'insights')(
            `share:${SHARE_A}`,
            PROVIDER_SHARE_INSIGHTS_CHANNEL,
            [{ version: 1, includeUsage: false }],
          ),
          /PERMISSION_DENIED|DEVICE_LINK_REVOCATION_UNKNOWN/,
        );
      }
      await assert.rejects(
        combo.readRemoteContextWindowCatalog(host, `share:${SHARE_A}`),
        /SHARE_CATALOG_UNAVAILABLE|DEVICE_LINK_REVOCATION_UNKNOWN|PERMISSION_DENIED/,
      );
      await host.drainGuardedDeviceReads();
      assert.equal(ownerPeerA.linkOpens.length, 0);
      assert.equal(ownerPeerA.invokes.length, 0);
    },
  };
}

test('received directory share session composition stays dormant with zero production importers and lazy construction', () => {
  const root = path.join(import.meta.dirname, '..');
  const nonTestFiles = fs.readdirSync(root, { recursive: true })
    .map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.'));
  const hits = nonTestFiles.filter(file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    return /received-directory-share-session|receivedDirectoryShareSessionCore|createHostReceivedDirectoryShareSession|createReceivedDirectoryShareSessionAdapter/.test(text);
  }).sort();
  assert.deepEqual(
    hits,
    [
      'agent/wave4/receivedDirectoryShareSessionCore.ts',
      'assembly/provider-share-directory.ts',
      'assembly/received-directory-share-session.ts',
    ].map(item => path.normalize(item)),
  );
  for (const file of hits) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|provider-share-local-domain|createHostProviderShareLocalDomain/,
    );
  }
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);
  assert.doesNotThrow(() => createHostReceivedDirectoryShareSession({
    services: {} as ProviderDirectoryServices,
    link: () => { throw new Error('eager link read'); },
    realm: 'global',
    session: () => { throw new Error('eager session read'); },
  }));
});

test('late session arrival connects domain.session to receivedCatalogCore for direct same-region insights and share agent preflight', { timeout: 60_000 }, async t => {
  const h = await setupJointFixture(t, { autoStartService: false, crossRegion: false });
  if (!h.trusted) return h.refusesUntrusted();

  assert.equal(h.combo.active(), false);
  assert.equal(h.combo.shareSession(), null);
  await assert.rejects(
    h.host.createReceivedCatalogInvoke(undefined, 'insights')(
      `share:${SHARE_A}`,
      PROVIDER_SHARE_INSIGHTS_CHANNEL,
      [{ version: 1, includeUsage: false }],
    ),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.ownerPeerA.linkOpens.length, 0);

  await h.startShareService();
  assert.equal(h.combo.active(), true);
  assert.equal(h.state.directoryHits, 0);

  const insights = await h.sendShareInsights(SHARE_A, true);
  assert.equal(insights.status.quota, 'ready');
  assert.equal(insights.status.usage, 'ready');
  assert.equal(insights.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
  assert.equal(h.state.directoryHits, 0);
  assert.equal(h.ownerPeerA.linkOpens.length, 1);

  const preflightCatalog = await h.combo.readRemoteContextWindowCatalog(h.host, `share:${SHARE_A}`);
  assert.equal(preflightCatalog.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 1_000_000);

  const ipcDirectory = await h.readDirectoryIpc([{ includeCatalog: true }]);
  assert.equal(ipcDirectory.result.ready, true);
  assert.equal(ipcDirectory.result.shares.some(row => row.shareId === SHARE_A && row.status === 'active'), true);
});

test('concurrent cold starts across wireProviderDirectory, share agent preflight, and real domain same-region insights share one handshake', { timeout: 60_000 }, async t => {
  await t.test('wireProviderDirectory and real domain same-region insights share one cold-start handshake', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: false });
    if (!h.trusted) return h.refusesUntrusted();

    h.ownerPeerA.setLinkAcceptDelay(index => (index === 1 ? 300 : 320));
    h.ownerPeerA.setInvokeDelay(100);

    const [dirRes, insightsRes] = await Promise.allSettled([
      h.readDirectoryIpc([{ includeCatalog: true }]),
      h.sendShareInsights(SHARE_A, true),
    ]);

    assert.equal(dirRes.status, 'fulfilled', `directory failed: ${dirRes.status === 'rejected' ? String(dirRes.reason) : ''}`);
    assert.equal(insightsRes.status, 'fulfilled', `insights failed: ${insightsRes.status === 'rejected' ? String(insightsRes.reason) : ''}`);
    assert.equal(dirRes.value.result.ready, true);
    assert.equal(dirRes.value.result.shares.some(row => row.shareId === SHARE_A && row.status === 'active'), true);
    assert.equal(insightsRes.value.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
    assert.equal(h.ownerPeerA.linkOpens.length, 1);
  });

  await t.test('share agent preflight and real domain same-region insights share one cold-start handshake', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: false });
    if (!h.trusted) return h.refusesUntrusted();

    h.ownerPeerA.setLinkAcceptDelay(index => (index === 1 ? 300 : 320));
    h.ownerPeerA.setInvokeDelay(100);

    const [preflightRes, insightsRes] = await Promise.allSettled([
      h.combo.readRemoteContextWindowCatalog(h.host, `share:${SHARE_A}`),
      h.sendShareInsights(SHARE_A, true),
    ]);

    assert.equal(preflightRes.status, 'fulfilled', `preflight failed: ${preflightRes.status === 'rejected' ? String(preflightRes.reason) : ''}`);
    assert.equal(insightsRes.status, 'fulfilled', `insights failed: ${insightsRes.status === 'rejected' ? String(insightsRes.reason) : ''}`);
    assert.equal(preflightRes.value.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 1_000_000);
    assert.equal(insightsRes.value.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
    assert.equal(h.ownerPeerA.linkOpens.length, 1);
  });
});

test('cross-region rejection never falls back to same-region (both without crossRegion and when crossRegion fails or stops)', { timeout: 60_000 }, async t => {
  await t.test('without crossRegion configured', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: false });
    if (!h.trusted) return h.refusesUntrusted();

    await h.refreshReceived([sameRegionRow(HOST_A, 'active'), crossRegionRow('active')]);
    await assert.rejects(
      h.sendShareInsights(SHARE_CROSS, false),
      /PERMISSION_DENIED|PRECONDITION_FAILED|unavailable/i,
    );
    assert.equal(h.ownerPeerA.linkOpens.length, 0);
    assert.equal(h.ownerPeerCross.linkOpens.length, 0);
    assert.equal(h.ownerPeerCross.invokes.length, 0);
  });

  await t.test('with crossRegion live failing or stopped, never falls back to same-region', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: true });
    if (!h.trusted) return h.refusesUntrusted();

    const okCross = await h.sendShareInsights(SHARE_CROSS, false);
    assert.equal(okCross.quota?.accounts[0]?.windows[0]?.remainingPercent, 41);
    assert.equal(h.state.crossInvokes.length, 1);
    assert.equal(h.ownerPeerA.linkOpens.length, 0);
    assert.equal(h.ownerPeerCross.linkOpens.length, 0);

    h.state.crossFail = new Error('cross-region remote rejected');
    await assert.rejects(h.sendShareInsights(SHARE_CROSS, false), /cross-region remote rejected|PERMISSION_DENIED|PRECONDITION_FAILED/i);
    assert.equal(h.ownerPeerA.linkOpens.length, 0);
    assert.equal(h.ownerPeerCross.linkOpens.length, 0);
    h.state.crossFail = null;

    for (const client of h.crossClients) client.stop();
    await assert.rejects(h.sendShareInsights(SHARE_CROSS, false), /PERMISSION_DENIED|PRECONDITION_FAILED|offline|unavailable/i);
    assert.equal(h.ownerPeerA.linkOpens.length, 0);
    assert.equal(h.ownerPeerCross.linkOpens.length, 0);

    const sameStillWorks = await h.sendShareInsights(SHARE_A, false);
    assert.equal(sameStillWorks.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
    assert.equal(h.ownerPeerA.linkOpens.length, 1);
  });
});

test('hold, account switch, late passportId, late replies/accepts, revocation, host swap, and close all fail closed cleanly', { timeout: 90_000 }, async t => {
  await t.test('hold blocks same-region, cross-region, and preflight, supersedes in-flight handshake, and discards late cross-region reply', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: true });
    if (!h.trusted) return h.refusesUntrusted();

    const crossGate = Promise.withResolvers<void>();
    const crossEntered = Promise.withResolvers<void>();
    h.state.beforeCrossReply = async () => {
      crossEntered.resolve();
      await crossGate.promise;
    };
    h.ownerPeerA.setHoldLinkAccept(true);
    try {
      const staleCross = h.sendShareInsights(SHARE_CROSS, false);
      void staleCross.catch(() => undefined);
      await crossEntered.promise;

      const staleSame = h.sendShareInsights(SHARE_A, false);
      let staleSameSettled = false;
      const staleSameOutcome = staleSame.then(
        () => { staleSameSettled = true; },
        () => { staleSameSettled = true; },
      );
      void staleSame.catch(() => undefined);

      await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'same-region link-open held before hold');

      h.hold();
      assert.equal(h.combo.active(), false);
      assert.equal(h.combo.shareSession(), null);
      await assert.rejects(h.sendShareInsights(SHARE_A, false), /PRECONDITION_FAILED|PERMISSION_DENIED|hold|unavailable/i);
      await assert.rejects(h.combo.readRemoteContextWindowCatalog(h.host, `share:${SHARE_A}`), /SHARE_CATALOG_UNAVAILABLE|PERMISSION_DENIED/);

      crossGate.resolve();
      await assert.rejects(staleCross, /PRECONDITION_FAILED|PERMISSION_DENIED|changed|hold|aborted/i);
      h.state.beforeCrossReply = async () => {};

      await h.release();
      assert.equal(h.combo.active(), true);

      const freshSame = h.sendShareInsights(SHARE_A, false);
      void freshSame.catch(() => undefined);
      for (let i = 0; i < 5; i++) await nextTurn();
      if (!staleSameSettled) {
        assert.equal(h.ownerPeerA.linkOpens.length, 1);
        h.ownerPeerA.releaseLinkAccept();
      } else {
        await staleSameOutcome;
      }
      await assert.rejects(staleSame, /PERMISSION_DENIED|PRECONDITION_FAILED|scope changed|aborted/i);

      await until(() => h.ownerPeerA.linkOpens.length === 2, 'fresh link-open after hold release');
      assert.equal(h.ownerPeerA.linkOpens.length, 2);

      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
      const recovered = await freshSame;
      assert.equal(recovered.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
      assert.equal(h.ownerPeerA.invokes.length, 1);
    } finally {
      crossGate.resolve();
      h.state.beforeCrossReply = async () => {};
      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
    }
  });

  await t.test('late passportId arrival upgrades cleanly while real-to-different drift, revocation, host swap, account switch, and close fail closed', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: false, initialPassportId: '' });
    if (!h.trusted) return h.refusesUntrusted();

    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
    h.state.passportId = 'guest-passport-late';
    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

    h.state.passportId = 'guest-passport-drifted';
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    h.state.passportId = '';
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    h.state.passportId = 'guest-passport-late';
    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

    const invokesBeforeSessionPassportFault = h.ownerPeerA.invokes.length;
    h.state.sessionPassportOverride = 'guest-passport-session-mismatch';
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    h.state.sessionPassportOverride = undefined;
    h.state.throwSessionPassport = true;
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    assert.equal(h.ownerPeerA.invokes.length, invokesBeforeSessionPassportFault);
    h.state.throwSessionPassport = false;
    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

    const invokesBeforeRevoke = h.ownerPeerA.invokes.length;
    await h.writeSetting('disabledControlDeviceIds', [`share:${SHARE_A}`]);
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    assert.equal(h.ownerPeerA.invokes.length, invokesBeforeRevoke);
    await h.writeSetting('disabledControlDeviceIds', []);
    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

    const invokesBeforePausedAndRemoved = h.ownerPeerA.invokes.length;
    await h.refreshReceived([sameRegionRow(HOST_A, 'paused')]);
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED|PRECONDITION_FAILED|unavailable/i);

    await h.refreshReceived([]);
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED|PRECONDITION_FAILED|unavailable/i);
    assert.equal(h.ownerPeerA.invokes.length, invokesBeforePausedAndRemoved);

    await h.refreshReceived([sameRegionRow(HOST_B, 'active')]);
    const swapped = await h.sendShareInsights(SHARE_A, false);
    assert.equal(swapped.quota?.accounts[0]?.windows[0]?.remainingPercent, 88);
    assert.equal(h.ownerPeerB.linkOpens.length, 1);

    const capturedBeforeSwitch = h.combo.shareSession();
    assert.ok(capturedBeforeSwitch);
    assert.equal(capturedBeforeSwitch.authority.current(), true);

    const invokesBeforeSwitch = h.ownerPeerA.invokes.length + h.ownerPeerB.invokes.length;
    commitVolatileAppSession('cloud', OTHER_OWNER, true);
    assert.equal(h.combo.active(), false);
    assert.equal(h.combo.shareSession(), null);
    assert.equal(capturedBeforeSwitch.authority.current(), false);
    assert.equal(capturedBeforeSwitch.access.receivedShares(), null);
    assert.throws(() => capturedBeforeSwitch.ownerStamp());
    assert.throws(() => capturedBeforeSwitch.passportId?.());
    await assert.rejects(
      h.host.createReceivedCatalogInvoke(undefined, 'insights')(
        `share:${SHARE_A}`,
        PROVIDER_SHARE_INSIGHTS_CHANNEL,
        [{ version: 1, includeUsage: false }],
      ),
      /PRECONDITION_FAILED|PERMISSION_DENIED/,
    );
    await assert.rejects(
      h.sendShareInsights(SHARE_A, false),
      /PRECONDITION_FAILED|PERMISSION_DENIED|unavailable/i,
    );
    assert.equal(h.ownerPeerA.invokes.length + h.ownerPeerB.invokes.length, invokesBeforeSwitch);

    commitVolatileAppSession('cloud', OWNER, true);
    assert.equal(h.combo.active(), false);
    assert.equal(h.combo.shareSession(), null);
    assert.equal(capturedBeforeSwitch.authority.current(), false);
  });

  await t.test('closing the dormant composition immediately invalidates live session views and blocks direct insights', async sub => {
    const h = await setupJointFixture(sub, { crossRegion: false });
    if (!h.trusted) return h.refusesUntrusted();

    assert.equal((await h.sendShareInsights(SHARE_A, false)).quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
    const capturedView = h.combo.shareSession();
    assert.ok(capturedView);
    assert.equal(capturedView.authority.current(), true);
    const invokesBeforeClose = h.ownerPeerA.invokes.length;

    h.combo.close();
    assert.equal(h.combo.active(), false);
    assert.equal(h.combo.shareSession(), null);
    assert.equal(capturedView.authority.current(), false);
    assert.equal(capturedView.access.receivedShares(), null);
    assert.throws(() => capturedView.ownerStamp());
    assert.throws(() => capturedView.passportId?.());
    await assert.rejects(h.sendShareInsights(SHARE_A, false), /PERMISSION_DENIED/);
    assert.equal(h.ownerPeerA.invokes.length, invokesBeforeClose);
  });
});

test('receivedDirectoryShareSessionCore fails closed on throwing getters, passport conflicts, session replacement, and close', () => {
  const stamp = { dataOwnerId: OWNER, ownerGeneration: 1 };
  const makeSession = (id: string, sessionPassport?: string | null) => ({
    access: { receivedShares: () => ({ list: () => [sameRegionRow(id, 'active')], removed: () => false }) },
    authority: { current: () => true },
    ownerStamp: () => stamp,
    ...(sessionPassport !== undefined ? { passportId: () => sessionPassport } : {}),
  });
  let live: ReturnType<typeof makeSession> | null = makeSession(HOST_A, `passport-${HOST_A}`);
  let throwSession = false;
  let throwCurrent = false;
  let throwHeld = false;
  let outerPassport: string | null | undefined;
  let throwOuterPassport = false;
  const adapter = createReceivedDirectoryShareSessionAdapter({
    session: () => {
      if (throwSession) throw new Error('session-boom');
      return live;
    },
    passportId: () => {
      if (throwOuterPassport) throw new Error('passport-boom');
      return outerPassport;
    },
    isCurrent: () => {
      if (throwCurrent) throw new Error('current-boom');
      return true;
    },
    isHeld: () => {
      if (throwHeld) throw new Error('held-boom');
      return false;
    },
  });

  const firstView = adapter.shareSession();
  assert.ok(firstView);
  assert.equal(firstView.authority.current(), true);
  assert.deepEqual(firstView.ownerStamp(), stamp);
  assert.equal(firstView.passportId?.(), `passport-${HOST_A}`);
  assert.equal(firstView.access.receivedShares()?.list()[0]?.hostDeviceId, HOST_A);

  throwOuterPassport = true;
  assert.throws(() => firstView.passportId?.(), /passport-boom/);
  throwOuterPassport = false;

  outerPassport = 'passport-conflicting';
  assert.throws(() => firstView.passportId?.(), /mismatch/);
  outerPassport = `passport-${HOST_A}`;
  assert.equal(firstView.passportId?.(), `passport-${HOST_A}`);
  outerPassport = undefined;

  throwSession = true;
  assert.equal(adapter.active(), false);
  assert.equal(adapter.shareSession(), null);
  assert.equal(firstView.authority.current(), false);
  assert.equal(firstView.access.receivedShares(), null);
  assert.throws(() => firstView.ownerStamp());
  assert.throws(() => firstView.passportId?.());
  throwSession = false;

  throwCurrent = true;
  assert.equal(adapter.active(), false);
  assert.equal(adapter.shareSession(), null);
  throwCurrent = false;

  throwHeld = true;
  assert.equal(adapter.active(), false);
  assert.equal(adapter.shareSession(), null);
  throwHeld = false;

  live = makeSession(HOST_B, `passport-${HOST_B}`);
  assert.equal(firstView.authority.current(), false);
  assert.equal(firstView.access.receivedShares(), null);
  assert.throws(() => firstView.ownerStamp());
  assert.throws(() => firstView.passportId?.());
  const secondView = adapter.shareSession();
  assert.ok(secondView);
  assert.equal(secondView.authority.current(), true);
  assert.equal(secondView.access.receivedShares()?.list()[0]?.hostDeviceId, HOST_B);

  adapter.close();
  assert.equal(adapter.active(), false);
  assert.equal(adapter.shareSession(), null);
  assert.equal(secondView.authority.current(), false);
  assert.equal(secondView.access.receivedShares(), null);
  assert.throws(() => secondView.ownerStamp());
  assert.throws(() => secondView.passportId?.());
});

test('an untrusted profile directory fails closed across domain insights and preflight with zero link-open frames', { timeout: 30_000 }, async t => {
  const h = await setupJointFixture(t, {
    crossRegion: false,
    prepareProfile(profile) {
      const physicalProfile = fs.realpathSync.native(profile);
      const realStatfs = fs.statfsSync;
      t.mock.method(fs, 'statfsSync', (...args: Parameters<typeof fs.statfsSync>) => {
        const stats = realStatfs(...args);
        return args[0] === physicalProfile ? { ...stats, type: args[1]?.bigint ? 0n : 0 } : stats;
      });
    },
  });
  assert.equal(h.trusted, false);
  await h.refusesUntrusted();
});
