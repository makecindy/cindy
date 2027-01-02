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
import { DEVICE_LINK_REVOCATION_COUNTS_V1 } from '@cindy/maker-shared/device-link-revocation';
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
import type { ProviderShareInsights } from '../../../desktop/src/shared/providerShareInsights.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createHostUsageService } from '../agent/usage-service.ts';
import type { HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.ts';
import { captureDirIdentity } from '../device-link/fsDomainKey.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { providerDirectoryFamily } from './provider-directory.ts';
import { createHostPartyUsageGrant } from './provider-share-attribution.ts';
import { wireHostShares } from './provider-share-command.ts';
import {
  createHostProviderShareDirectory,
  type HostProviderShareDirectory,
  type ProviderShareDirectoryDomain,
} from './provider-share-directory.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
import {
  createHostProviderShareLocalDomain,
  type HostProviderShareLocalDomain,
  type HostProviderShareLocalDomainSources,
} from './provider-share-local-domain.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostSubscriptionAccountFactsSource } from './subscription-account-facts.ts';
import type { HostOwnerLifecycle } from './provider-group/owner-lifecycle.ts';
import type { ProviderDirectoryServices } from './wiring/provider-directory.ts';

const OWNER_1 = 'synthetic-share-dir-owner-1';
const OWNER_2 = 'synthetic-share-dir-owner-2';
const DEVICE = 'host';
const SHARE_GLOBAL = 'share-global-a';
const SHARE_CN = 'share-cn-b';
const HOST_GLOBAL = 'owner-host-global';
const HOST_CN = 'owner-host-cn';
const PEER_GLOBAL = providerShareHostPeer(SHARE_GLOBAL, HOST_GLOBAL);
const PEER_CN = providerShareHostPeer(SHARE_CN, HOST_CN);
const CLAUDE = 'anthropic';
const GLOBAL_BASE = PARITY_ENDPOINT;
const CN_BASE = 'https://link.cn.fixture.invalid';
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

function shareRow(shareId: string, region: 'cn' | 'global', hostDeviceId: string): ProviderShareReceived {
  return {
    ...crossRegionParityShare(shareId, region),
    providerId: CLAUDE,
    hostDeviceId,
    status: 'active',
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
  const deadline = Date.now() + 8_000;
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
    const auth = request.headers.authorization ?? '';
    const id = /^Bearer synthetic-(.+)$/.exec(auth)?.[1]
      ?? (/^ProviderShareGuest .+$/.test(auth) ? DEVICE : undefined);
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
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
  };
}

async function startOwnerPeer(
  t: ReturnType<typeof lifoCleanup>,
  relayUrl: string,
  wirePeer: string,
  remainingPercent: number,
  providerLabel: string,
  contextWindowMax = 200_000,
) {
  const linkOpens: LinkOpenPayload[] = [];
  const invokes: InvokePayload[] = [];
  const peer = new DeviceLinkClient({
    getWsUrl: () => relayUrl,
    getToken: async () => `synthetic-${wirePeer}`,
    getHello: () => ({
      deviceName: wirePeer,
      platform: 'darwin',
      appVersion: 'fixture',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peer.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
      linkOpens.push(open);
      peer.sendLinkAccept(DEVICE, frame.id!, {
        appVersion: 'fixture',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
      return;
    }
    if (frame.kind === 'invoke') {
      const invoke = frame.payload as InvokePayload;
      invokes.push(invoke);
      const reply: InvokeResultPayload = invoke.channel === 'maker:provider:list'
        ? {
            ok: true,
            result: {
              providers: [{
                id: CLAUDE,
                name: providerLabel,
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['claude-code'],
                models: {
                  'claude-code': [{
                    id: 'opus',
                    name: 'Opus',
                    contextWindow: contextWindowMax,
                    contextWindowMax,
                    contextWindowVerified: true,
                  }],
                },
              }],
            },
          }
        : {
            ok: true,
            result: sampleInsights(remainingPercent, Boolean((invoke.args?.[0] as { includeUsage?: boolean } | undefined)?.includeUsage)),
          };
      peer.sendInvokeResult(DEVICE, frame.id!, reply);
    }
  });
  t.after(() => peer.stop());
  peer.start();
  await until(() => peer.getStatus() === 'online', `${wirePeer} online`);
  return { peer, linkOpens, invokes };
}

class CrossRegionPeerClient implements HostCrossRegionLinkClient {
  status = 'idle';
  readonly opened = new Set<string>();
  readonly statuses = new Set<(status: string) => void>();
  constructor(private readonly onInvoke: (peer: string, payload: unknown) => Promise<InvokeResultPayload>) {}
  start() { this.status = 'online'; }
  stop() {
    this.status = 'stopped';
    for (const listener of [...this.statuses]) listener('stopped');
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
    return this.onInvoke(peer, payload);
  }
  closeLink(peer: string) { this.opened.delete(peer); }
}

interface OwnerRuntimeHandle {
  readonly ownerId: string;
  readonly realm: 'cn' | 'global';
  readonly ownerDirectory: ReturnType<HostProviderShareDirectory['openOwner']>;
  readonly host: ReturnType<typeof createHostDeviceLink>;
  readonly domain: HostProviderShareLocalDomain;
  readonly service: ReturnType<typeof wireHostShares>;
  readonly sendShareInsights: (shareId: string, includeUsage?: boolean) => Promise<ProviderShareInsights>;
  readonly refreshReceived: (rows: ProviderShareReceived[]) => Promise<void>;
  readonly crossClients: CrossRegionPeerClient[];
  readonly stopAll: () => Promise<void>;
}

async function setupDirectoryHostFixture(tc: TestContext) {
  const t = lifoCleanup(tc);
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-directory-')));
  const previousEndpointDir = process.env.CINDY_HOST_ENDPOINT_DIR;
  const previousRegion = process.env.CINDY_REGION;
  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  process.env.CINDY_REGION = 'global';
  t.after(() => {
    if (previousEndpointDir === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = previousEndpointDir;
    if (previousRegion === undefined) delete process.env.CINDY_REGION;
    else process.env.CINDY_REGION = previousRegion;
  });

  for (const [file, api] of [
    ['endpoint.global.json', GLOBAL_BASE],
    ['endpoint.json', CN_BASE],
  ]) {
    fs.writeFileSync(
      path.join(profile, file),
      JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: api }),
    );
  }

  configureAppDataDir(profile);
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  t.after(() => configureProviderShareGuestPrefs({ resolvePath: null }));
  t.after(() => configureProviderShareApprovalWindows(null));

  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  t.after(() => occupancy.release());

  const relay = await startRelay(t);
  const ownerPeerGlobal = await startOwnerPeer(t, relay.url, PEER_GLOBAL, 77, 'Claude Global');
  const ownerPeerCn = await startOwnerPeer(t, relay.url, PEER_CN, 66, 'Claude CN');

  const peerRelay = await startRelay(t);
  const peerRegionOwnerCn = await startOwnerPeer(t, peerRelay.url, PEER_CN, 66, 'Claude Peer Region', 300_000);
  await startOwnerPeer(t, peerRelay.url, PEER_GLOBAL, 77, 'Claude Global Peer', 250_000);
  const peerDirectoryUrl = peerRelay.url;
  const peerDirectoryInvokes = peerRegionOwnerCn.invokes;

  const state = {
    ownerId: OWNER_1,
    realm: 'global' as 'cn' | 'global',
    authenticated: true,
    passportId: 'pass-owner-1' as string | null,
    held: false,
    hold: 0,
    receivedByRegion: {
      global: [shareRow(SHARE_GLOBAL, 'global', HOST_GLOBAL)] as ProviderShareReceived[],
      cn: [shareRow(SHARE_CN, 'cn', HOST_CN)] as ProviderShareReceived[],
    },
    crossInvokes: [] as string[],
    crossFail: null as Error | null,
    beforeLocalDirectoryRead: null as ((signal?: AbortSignal) => Promise<void>) | null,
  };

  const boundaryListeners = new Set<() => void>();
  const notifyBoundary = () => {
    for (const listener of [...boundaryListeners]) listener();
  };

  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });

  let activeDbClient: ReturnType<typeof createDbClientForHandle> | null = null;
  t.after(() => {
    if (activeDbClient) clearCurrentDbClient(activeDbClient);
  });

  async function activateAccount(ownerId: string, realm: 'cn' | 'global', passportId: string) {
    if (activeDbClient) {
      clearCurrentDbClient(activeDbClient);
      activeDbClient = null;
    }
    state.ownerId = ownerId;
    state.realm = realm;
    state.passportId = passportId;
    process.env.CINDY_REGION = realm;
    configureHostOwner({ userDataDir: profile, ownerId });
    commitVolatileAppSession('cloud', ownerId, true);
    await settings.writeDeviceLinkSetting('agentNetEnabled', false);
    await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
    await settings.writeDeviceLinkSetting('disabledControlDeviceIds', []);
    const sqlite = new Database(path.join(profile, `${ownerId}-${realm}.sqlite`));
    t.after(() => sqlite.close());
    const dbClient = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    activeDbClient = dbClient;
    setCurrentDbClient(dbClient, ownerId);
    configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
    notifyBoundary();
  }

  async function disableShareHost(hostDeviceId: string) {
    const currentDb = activeDbClient;
    if (currentDb) clearCurrentDbClient(currentDb);
    try {
      await settings.writeDeviceLinkSetting('disabledControlDeviceIds', [hostDeviceId]);
    } finally {
      if (currentDb) setCurrentDbClient(currentDb, state.ownerId);
    }
  }

  await activateAccount(OWNER_1, 'global', 'pass-owner-1');

  const serverApi = createHostServerApi({
    token: () => `synthetic-token-${state.ownerId}`,
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit = {}, check?: () => void) => {
    check?.();
    const target = String(url);
    const regionOfUrl: 'cn' | 'global' = target.startsWith(CN_BASE) ? 'cn' : 'global';
    if (target.endsWith('/api/device-link/provider-shares/received')) {
      if (regionOfUrl === state.realm && state.beforeLocalDirectoryRead) {
        await state.beforeLocalDirectoryRead(init.signal ?? undefined);
      }
      init.signal?.throwIfAborted();
      return Response.json({ shares: state.receivedByRegion[regionOfUrl] });
    }
    if (target.endsWith('/api/device-link/provider-shares')) {
      return Response.json({ shares: [] });
    }
    if (target.endsWith('/api/me/identity-card') || target.endsWith('/identity-card')) {
      return Response.json({ card: 'synthetic-card' });
    }
    if (target.includes('/provider-shares/x/') || (regionOfUrl !== state.realm && target.includes('/provider-shares/'))) {
      const shares = state.receivedByRegion[regionOfUrl];
      return Response.json({
        shares,
        credential: shares.length ? 'C'.repeat(43) : null,
        expiresAt: later(),
        directoryReadSupported: true,
      });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });

  const confirmations = createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId === state.ownerId,
  });
  t.after(confirmations.close);

  const services: ProviderDirectoryServices = {
    profileDir: profile,
    sessionControlAdmission: { profile, current: () => lease },
    taskWriteAdmission: { profileHoldGeneration: () => state.hold },
    get account() { return { authenticated: state.authenticated, realm: state.realm }; },
    get accountUser() { return { id: state.ownerId, passportId: state.passportId ?? '' }; },
    currentDeviceId: DEVICE,
    serverApi,
    hostWriteRefusal: () => (state.held ? 'profile-hold' : null),
    captureDocument: ctx => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
  };

  const shareDirectory = createHostProviderShareDirectory({
    services,
    peerSocket: (_target, headers) => new WebSocket(peerDirectoryUrl, { headers }) as never,
  });
  t.after(() => shareDirectory.close());

  const directoryBindings = providerDirectoryFamily.bind(shareDirectory.directory);
  const docRegistry = createHostDocumentRegistry();
  const docConnection = confirmations.connect('local', () => true);
  t.after(docConnection);

  let nextDocSeq = 0;

  async function readDirectoryIpc(args: readonly unknown[] = [{ includeCatalog: true }]) {
    const owner = getActiveDataOwnerPushStamp();
    const docSeq = ++nextDocSeq;
    const docStreamAbort = new AbortController();
    const docStream = {
      id: `stream-${owner.dataOwnerId}-${owner.ownerGeneration}-${docSeq}`,
      signal: docStreamAbort.signal,
      windowSignal: docStreamAbort.signal,
      current: (stamp: HostIpcOwnerStamp) => stamp.dataOwnerId === getActiveDataOwnerPushStamp().dataOwnerId
        && stamp.ownerGeneration === getActiveDataOwnerPushStamp().ownerGeneration,
      takeWindowBinding: () => ({ windowRole: 'main' as const, connectionGeneration: owner.ownerGeneration }),
    };
    const docBorn = Date.now();
    const docTs = docBorn.toString(16).padStart(12, '0');
    const suffix = docSeq.toString(16).padStart(12, '0');
    const docId = `${docTs.slice(0, 8)}-${docTs.slice(8)}-7000-8000-${suffix}`;
    const docScope = { stream: docStream, document: docId, instance: 'fixture', owner };
    const docTicket = docRegistry.control(docScope, 'open', docBorn, undefined, undefined);
    const registeredDoc = docConnection.registerDocument(docId, owner, () => true);
    assert.ok(registeredDoc);
    const replyChecks: Array<() => boolean> = [];
    const replyFinishers: Array<() => void> = [];
    const controller = new AbortController();
    const ctx: HostIpcHandlerContext = {
      caller: 'local',
      callerDocument: docId,
      nativeHostInstance: 'fixture',
      owner,
      signal: controller.signal,
      assertCallerAuthorized() {
        const live = getActiveDataOwnerPushStamp();
        if (live.dataOwnerId !== owner.dataOwnerId || live.ownerGeneration !== owner.ownerGeneration) {
          throw new Error('PERMISSION_DENIED');
        }
      },
      registerReplyCheck: check => { replyChecks.push(check); },
      onReplyFinished: cb => { replyFinishers.push(cb); },
    };
    docRegistry.bind(ctx, docScope, docTicket, () => {
      const live = getActiveDataOwnerPushStamp();
      return live.dataOwnerId === owner.dataOwnerId && live.ownerGeneration === owner.ownerGeneration;
    }, false, args as unknown[]);
    assert.equal(registeredDoc.bindAuthenticatedRequest(ctx), true);
    let finished = false;
    const finishReply = () => {
      if (finished) return;
      finished = true;
      for (const finish of replyFinishers) finish();
      docStreamAbort.abort();
    };
    t.after(finishReply);
    try {
      const result = await directoryBindings['maker:provider-share:received-catalogs'](args as unknown[], ctx);
      return { result, replyChecks, closeDoc: finishReply };
    } catch (error) {
      finishReply();
      throw error;
    }
  }

  async function openOwnerRuntime(options: {
    ownerId: string;
    realm: 'cn' | 'global';
    passportId: string;
    crossRegion?: boolean;
  }): Promise<OwnerRuntimeHandle> {
    await activateAccount(options.ownerId, options.realm, options.passportId);
    const endpoint = options.realm === 'cn' ? CN_BASE : GLOBAL_BASE;
    const peerRegion: 'cn' | 'global' = options.realm === 'cn' ? 'global' : 'cn';
    const peerEndpoint = peerRegion === 'cn' ? CN_BASE : GLOBAL_BASE;
    const codec = {
      encrypt: (value: string) => Buffer.from(value).toString('base64'),
      decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
    };
    const credentials = await createCredentialStore({ userDataDir: profile, codec });
    const providerConfig = createHostProviderConfig({
      profileDir: profile,
      ownerId: options.ownerId,
      openExternal: refuse,
      credentials,
      isProfileHeld: () => state.held,
      profileHoldGeneration: () => state.hold,
    });
    t.after(() => providerConfig.close());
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
    const facts = createHostSubscriptionAccountFactsSource({
      owner: () => options.ownerId,
      held: () => state.held,
      holdGeneration: () => state.hold,
      codexHome: () => path.join(profile, 'codex-home'),
      signingIn: () => false,
      claude: {
        async refreshClaudeCliLoginStatus() { return { loggedIn: false, email: null } as never; },
        async readClaudeCliPlanUsage() { return null; },
      },
      codexRateLimits: { readRateLimits: refuse },
    });
    t.after(() => facts.close());

    const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
    const domainRef: { current: HostProviderShareLocalDomain | null } = { current: null };
    const shareEvents = createHostProviderShareEvents({
      publish() {},
      ownerStamp: getActiveDataOwnerPushStamp,
      selfDeviceId: () => DEVICE,
    });
    const deliveryLease = {
      profile: lease.profile,
      assertCurrent: () => {
        if (state.held) throw new Error('profile held');
        if (getActiveDataOwnerPushStamp().dataOwnerId !== options.ownerId) throw new Error('owner changed');
        lease.assertCurrent();
      },
      assertDeliveryCurrent: () => {
        if (state.held) throw new Error('profile held');
        if (getActiveDataOwnerPushStamp().dataOwnerId !== options.ownerId) throw new Error('owner changed');
        lease.assertCurrent();
      },
    };
    const shareRelay = {
      online: () => hostRef.current?.state().status === 'online',
      onChanged: () => () => {},
    };
    const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
      userDataDir: profile,
      connected: () => shareRelay.online(),
      onMembershipChange: () => () => {},
      onBoundary: listener => {
        boundaryListeners.add(listener);
        return () => { boundaryListeners.delete(listener); };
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
        endpoint: () => endpoint,
        authRealm: () => options.realm,
        encryptedSharing: () => false,
        sharingPolicyGeneration: () => 1,
        isAuthenticated: () => state.authenticated && getActiveDataOwnerPushStamp().dataOwnerId === options.ownerId,
        isBoundaryPending: isAppSessionBoundaryPending,
        isProfileHeld: () => state.held,
        ownerScopeKey: activeOwnerScopeKey,
        authorityOwnerKey: () => options.ownerId,
        shareOwnerKey: () => `cloud:${options.ownerId}`,
        ownerLifetime: getDataOwnerLifetime,
        ownerPushStamp: getActiveDataOwnerPushStamp,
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

    const crossClients: CrossRegionPeerClient[] = [];
    const domain = createHostProviderShareLocalDomain({
      events: shareEvents,
      lifecycle,
      relay: shareRelay,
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
              authRealm: () => options.realm,
              userId: () => options.ownerId,
              device: () => ({ id: DEVICE, name: 'Host', platform: 'darwin' }),
              changed() {},
              appVersion: () => '1.0.0',
              endpoints: region => region === peerRegion
                ? { authApiBaseUrl: `https://auth.${peerRegion}.fixture.invalid`, deviceLinkApiBaseUrl: peerEndpoint }
                : { authApiBaseUrl: endpoint, deviceLinkApiBaseUrl: endpoint },
              createClient() {
                const client = new CrossRegionPeerClient(async peer => {
                  state.crossInvokes.push(peer);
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
        authApiBaseUrl: endpoint,
        deviceLinkApiBaseUrl: endpoint,
        modelAccessApiBaseUrl: endpoint,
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
      owner: () => options.ownerId,
      pushes: { providerChanged() {}, catalogChanged() {} },
    });
    domainRef.current = domain;
    t.after(() => domain.close());

    const ownerDirectory = shareDirectory.openOwner({
      realm: options.realm,
      link: () => hostRef.current,
      domain: () => domainRef.current,
      isHeld: () => state.held,
    });
    t.after(() => ownerDirectory.retire());

    const refuseWrite = () => { throw new Error('unexpected write'); };
    const host = createHostDeviceLink({
      profileDir: profile,
      worktree: createHostWorktreeLifecycle(profile),
      version: 'fixture',
      settingsAuthority: 'desktop',
      revocationEvidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} }),
      providerDirectory: ownerDirectory.providerDirectory,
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
    await until(() => host.state().status === 'online', `host device-link online (${options.ownerId})`);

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
              realm: options.realm,
              serverRoot: endpoint,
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
                baseUrl: endpoint,
                beforeDispatch,
              }),
            }),
            extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic-card' },
          },
          linked: {
            createLinked: createProviderShareLinkedHost,
            member: () => null,
            official: () => null,
            realm: () => options.realm,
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

    assert.equal(await service.start(), true);
    await until(() => domain.session()?.access.receivedShares()?.state() === 'confirmed', 'received shares confirmed');
    if (options.crossRegion) {
      await domain.crossRegion()?.live.refresh(peerRegion);
    }

    let cleaned = false;
    const stopAll = async () => {
      if (cleaned) return;
      cleaned = true;
      ownerDirectory.retire();
      await host.stop();
      await service.close();
      domain.close();
    };
    t.after(stopAll);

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
      state.receivedByRegion[options.realm] = rows;
      await domain.session()?.access.receivedShares()?.requests().refreshAfterCurrent('poll');
    }

    return {
      ownerId: options.ownerId,
      realm: options.realm,
      ownerDirectory,
      host,
      domain,
      service,
      sendShareInsights,
      refreshReceived,
      crossClients,
      stopAll,
    };
  }

  const trusted = captureDirIdentity(profile, { followSymlink: true }).kind === 'directory';

  return {
    profile,
    trusted,
    state,
    services,
    shareDirectory,
    ownerPeerGlobal,
    ownerPeerCn,
    peerDirectoryInvokes,
    openOwnerRuntime,
    readDirectoryIpc,
    disableShareHost,
    notifyBoundary,
  };
}

test('provider-share-directory is loaded only by the share activation and matches cutover contracts structurally', () => {
  const root = path.join(import.meta.dirname, '..');
  const nonTestFiles = fs.readdirSync(root, { recursive: true })
    .map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.'));
  const hits = nonTestFiles.filter(file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    return /providerShareDirectoryCore|createHostProviderShareDirectory|createProviderShareDirectoryCore|assembly\/provider-share-directory/.test(text);
  }).sort();
  const own = ['agent/wave4/providerShareDirectoryCore.ts', 'assembly/provider-share-directory.ts'].map(item => path.normalize(item));
  assert.deepEqual(hits, [own[0], path.normalize('assembly/provider-share-activation.ts'), own[1]]);
  for (const file of own) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|provider-share-local-domain|createHostProviderShareLocalDomain/,
    );
  }
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);

  const lazyDir = createHostProviderShareDirectory({ services: {} as ProviderDirectoryServices });
  const _directoryContract: Parameters<typeof providerDirectoryFamily.bind>[0] = lazyDir.directory;
  const _lifecycleContract: HostOwnerLifecycle = lazyDir.lifecycle;
  assert.ok(_directoryContract && _lifecycleContract);

  const lazyOwner = lazyDir.openOwner({
    realm: 'global',
    link: () => { throw new Error('eager link read'); },
    domain: () => { throw new Error('eager domain read'); },
  });
  const _deviceLinkContract: NonNullable<HostDeviceLinkPorts['providerDirectory']> = lazyOwner.providerDirectory;
  assert.ok(_deviceLinkContract);

  const verifyDomainAssignable = (domain: HostProviderShareLocalDomain): ProviderShareDirectoryDomain => domain;
  assert.equal(typeof verifyDomainAssignable, 'function');
  lazyDir.close();
});

test('cutover directory assembly wires same-region and cross-region directory reads, context catalog, and insights through one host directory', { timeout: 60_000 }, async t => {
  const h = await setupDirectoryHostFixture(t);

  const preOwner = await h.readDirectoryIpc();
  assert.deepEqual(preOwner.result, { ready: false, shares: [] });
  preOwner.closeDoc();
  await assert.rejects(h.readDirectoryIpc([{ unsupportedOption: true }]), /PERMISSION_DENIED/);
  await assert.rejects(h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`), /SHARE_CATALOG_UNAVAILABLE/);

  const owner1 = await h.openOwnerRuntime({
    ownerId: OWNER_1,
    realm: 'global',
    passportId: 'pass-owner-1',
    crossRegion: true,
  });

  if (!h.trusted) {
    await assert.rejects(owner1.sendShareInsights(SHARE_GLOBAL, false));
    await assert.rejects(h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`));
    assert.equal(h.ownerPeerGlobal.linkOpens.length, 0);
    return;
  }

  const sameRegionInsights = await owner1.sendShareInsights(SHARE_GLOBAL, false);
  assert.equal(sameRegionInsights.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);
  assert.equal(h.ownerPeerGlobal.linkOpens.length, 1);

  const dirRead = await h.readDirectoryIpc();
  assert.equal(dirRead.result.ready, true);
  const byId = new Map(dirRead.result.shares.map(row => [row.shareId, row]));
  const catalogProviderName = (catalog: unknown) =>
    (catalog as { providers?: Array<{ name?: string }> } | undefined)?.providers?.[0]?.name;
  assert.equal(byId.get(SHARE_GLOBAL)?.status, 'active');
  assert.equal(catalogProviderName(byId.get(SHARE_GLOBAL)?.catalog), 'Claude Global');
  assert.equal(byId.get(SHARE_CN)?.status, 'active');
  assert.equal(catalogProviderName(byId.get(SHARE_CN)?.catalog), 'Claude Peer Region');
  assert.equal(dirRead.replyChecks.length > 0 && dirRead.replyChecks.every(check => check()), true);
  assert.ok(h.peerDirectoryInvokes.length >= 1, 'cross-region peer directory invoke must run through peerSocket');
  dirRead.closeDoc();

  const sameCtx = await h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`);
  assert.equal(sameCtx.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 200_000);
  const crossCtx = await h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_CN}`);
  assert.equal(crossCtx.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 300_000);

  const sameOpensBeforeCross = h.ownerPeerGlobal.linkOpens.length;
  const cnOpensBeforeCross = h.ownerPeerCn.linkOpens.length;
  const crossInsights = await owner1.sendShareInsights(SHARE_CN, false);
  assert.equal(crossInsights.quota?.accounts[0]?.windows[0]?.remainingPercent, 41);
  assert.equal(h.state.crossInvokes.length, 1);
  assert.equal(h.ownerPeerGlobal.linkOpens.length, sameOpensBeforeCross);
  assert.equal(h.ownerPeerCn.linkOpens.length, cnOpensBeforeCross);

  h.state.crossFail = new Error('cross-region relay unavailable');
  await assert.rejects(owner1.sendShareInsights(SHARE_CN, false));
  assert.equal(h.ownerPeerGlobal.linkOpens.length, sameOpensBeforeCross);
  assert.equal(h.ownerPeerCn.linkOpens.length, cnOpensBeforeCross);
  h.state.crossFail = null;
});

test('hold, revocation, passport drift, account switch, and global-to-cn realm switch invalidate stale views and stale links while keeping the host directory reusable', { timeout: 90_000 }, async t => {
  const h = await setupDirectoryHostFixture(t);
  const owner1 = await h.openOwnerRuntime({
    ownerId: OWNER_1,
    realm: 'global',
    passportId: 'pass-owner-1',
    crossRegion: false,
  });
  const view1 = owner1.ownerDirectory.shareSession();
  assert.ok(view1);
  assert.equal(view1.authority.current(), true);

  if (!h.trusted) {
    await assert.rejects(owner1.sendShareInsights(SHARE_GLOBAL, false));
    h.shareDirectory.retireOwner();
    assert.equal(view1.authority.current(), false);
    assert.equal(view1.access.receivedShares(), null);
    assert.throws(() => view1.ownerStamp());
    assert.throws(() => view1.passportId?.());
    return;
  }

  const dir1 = await h.readDirectoryIpc();
  assert.equal(dir1.result.ready, true);
  assert.equal(dir1.replyChecks.every(check => check()), true);
  const dir1OwnerCheck = dir1.replyChecks[0]!;

  h.state.held = true;
  h.state.hold++;
  h.notifyBoundary();
  assert.equal(view1.authority.current(), false);
  assert.equal(owner1.ownerDirectory.shareSession(), null);
  await assert.rejects(h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`), /SHARE_CATALOG_UNAVAILABLE/);
  assert.equal(dir1OwnerCheck(), false);
  assert.equal(dir1.replyChecks.every(check => check()), false);
  dir1.closeDoc();

  h.state.held = false;
  h.state.hold++;
  h.notifyBoundary();
  assert.equal(await owner1.service.current()!.settled(), true);
  assert.equal(owner1.ownerDirectory.active(), true);
  assert.equal(dir1OwnerCheck(), false, 'replyCheck from before a hold cycle must remain invalidated after hold release');
  const dir1AfterHold = await h.readDirectoryIpc();
  assert.equal(dir1AfterHold.result.ready, true);
  assert.equal(dir1AfterHold.replyChecks.every(check => check()), true);
  const dir1AfterHoldOwnerCheck = dir1AfterHold.replyChecks[0]!;
  dir1AfterHold.closeDoc();
  const afterHoldInsights = await owner1.sendShareInsights(SHARE_GLOBAL, false);
  assert.equal(afterHoldInsights.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

  const opensBeforeRevoke = h.ownerPeerGlobal.linkOpens.length;
  const invokesBeforeRevoke = h.ownerPeerGlobal.invokes.length;
  await h.disableShareHost(HOST_GLOBAL);
  await assert.rejects(owner1.sendShareInsights(SHARE_GLOBAL, false));
  assert.equal(h.ownerPeerGlobal.linkOpens.length, opensBeforeRevoke);
  assert.equal(h.ownerPeerGlobal.invokes.length, invokesBeforeRevoke);

  const dirEntered = Promise.withResolvers<AbortSignal | undefined>();
  const dirRelease = Promise.withResolvers<void>();
  h.state.beforeLocalDirectoryRead = async signal => {
    dirEntered.resolve(signal);
    await dirRelease.promise;
  };
  const inFlightDir = h.readDirectoryIpc();
  void inFlightDir.catch(() => undefined);
  const inFlightSignal = await dirEntered.promise;
  h.state.beforeLocalDirectoryRead = null;

  h.shareDirectory.retireOwner();
  assert.equal(inFlightSignal?.aborted, true, 'retireOwner must immediately abort in-flight directory reads');
  dirRelease.resolve();
  await assert.rejects(inFlightDir);

  assert.equal(view1.authority.current(), false);
  assert.equal(view1.access.receivedShares(), null);
  assert.throws(() => view1.ownerStamp());
  assert.throws(() => view1.passportId?.());
  assert.equal(owner1.ownerDirectory.providerDirectory.link(), null);
  assert.equal(dir1AfterHoldOwnerCheck(), false);

  const betweenOwners = await h.readDirectoryIpc();
  assert.deepEqual(betweenOwners.result, { ready: false, shares: [] });
  betweenOwners.closeDoc();
  await assert.rejects(h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`), /SHARE_CATALOG_UNAVAILABLE/);

  await owner1.stopAll();

  const owner2 = await h.openOwnerRuntime({
    ownerId: OWNER_2,
    realm: 'cn',
    passportId: 'pass-owner-2',
    crossRegion: false,
  });
  assert.equal(h.shareDirectory.activeRealm(), 'cn');
  assert.equal(view1.authority.current(), false, 'old owner view must stay permanently invalid after successor opens');
  assert.equal(owner1.ownerDirectory.providerDirectory.link(), null);

  owner1.ownerDirectory.retire();
  assert.equal(owner2.ownerDirectory.active(), true);

  await assert.rejects(
    h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_CN}`, owner1.host),
    /SHARE_CATALOG_UNAVAILABLE/,
  );

  const owner2Insights = await owner2.sendShareInsights(SHARE_CN, false);
  assert.equal(owner2Insights.quota?.accounts[0]?.windows[0]?.remainingPercent, 66);
  const dir2 = await h.readDirectoryIpc();
  assert.equal(dir2.result.ready, true);
  const cnCatalog = dir2.result.shares.find(row => row.shareId === SHARE_CN)?.catalog as
    { providers?: Array<{ name?: string }> } | undefined;
  assert.equal(cnCatalog?.providers?.[0]?.name, 'Claude CN');
  dir2.closeDoc();

  const cnInvokesBeforeDrift = h.ownerPeerCn.invokes.length;
  h.state.passportId = 'pass-owner-2-drifted';
  assert.equal(owner2.ownerDirectory.shareSession(), null);
  await assert.rejects(owner2.sendShareInsights(SHARE_CN, false));
  assert.equal(h.ownerPeerCn.invokes.length, cnInvokesBeforeDrift);
});

test('shutdown orders remain idempotent and fail-closed whether retiring directory first, stopping device-link first, stopping service/domain first, or closing directory mid-flight', { timeout: 90_000 }, async t => {
  await t.test('recommended order: retireOwner -> deviceLink.stop -> service.close -> domain.close -> close', async sub => {
    const h = await setupDirectoryHostFixture(sub);
    const owner = await h.openOwnerRuntime({ ownerId: OWNER_1, realm: 'global', passportId: 'pass-1' });
    const view = owner.ownerDirectory.shareSession();
    assert.ok(view);
    h.shareDirectory.retireOwner();
    assert.equal(view.authority.current(), false);
    assert.equal(owner.ownerDirectory.providerDirectory.link(), null);
    await owner.host.stop();
    await owner.service.close();
    owner.domain.close();
    h.shareDirectory.close();
    h.shareDirectory.close();
    assert.deepEqual((await h.readDirectoryIpc()).result, { ready: false, shares: [] });
  });

  await t.test('device-link-first order: deviceLink.stop -> service.close -> domain.close -> close', async sub => {
    const h = await setupDirectoryHostFixture(sub);
    const owner = await h.openOwnerRuntime({ ownerId: OWNER_1, realm: 'global', passportId: 'pass-1' });
    const view = owner.ownerDirectory.shareSession();
    assert.ok(view);
    await owner.host.stop();
    await owner.service.close();
    owner.domain.close();
    assert.equal(view.authority.current(), false);
    h.shareDirectory.close();
    await assert.rejects(h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`), /SHARE_CATALOG_UNAVAILABLE/);
  });

  await t.test('service-and-domain-first order: service.close -> domain.close -> deviceLink.stop -> close', async sub => {
    const h = await setupDirectoryHostFixture(sub);
    const owner = await h.openOwnerRuntime({ ownerId: OWNER_1, realm: 'global', passportId: 'pass-1' });
    const view = owner.ownerDirectory.shareSession();
    assert.ok(view);
    await owner.service.close();
    owner.domain.close();
    assert.equal(view.authority.current(), false);
    assert.equal(owner.ownerDirectory.shareSession(), null);
    await owner.host.stop();
    h.shareDirectory.close();
    assert.deepEqual((await h.readDirectoryIpc()).result, { ready: false, shares: [] });
  });

  await t.test('close-first while device-link and share service are live aborts in-flight catalog read and seals openOwner', async sub => {
    const h = await setupDirectoryHostFixture(sub);
    const owner = await h.openOwnerRuntime({ ownerId: OWNER_1, realm: 'global', passportId: 'pass-1' });
    const view = owner.ownerDirectory.shareSession();
    assert.ok(view);

    if (h.trusted) {
      const entered = Promise.withResolvers<AbortSignal | undefined>();
      const release = Promise.withResolvers<void>();
      h.state.beforeLocalDirectoryRead = async signal => {
        entered.resolve(signal);
        await release.promise;
      };
      const inFlightCtx = h.shareDirectory.readRemoteContextWindowCatalog(`share:${SHARE_GLOBAL}`);
      void inFlightCtx.catch(() => undefined);
      const signal = await entered.promise;
      h.state.beforeLocalDirectoryRead = null;

      h.shareDirectory.close();
      assert.equal(signal?.aborted, true, 'close() must abort in-flight readRemoteContextWindowCatalog serverApi signal');
      await assert.rejects(inFlightCtx, /SHARE_CATALOG_UNAVAILABLE/);
      release.resolve();
    } else {
      h.shareDirectory.close();
    }

    assert.equal(view.authority.current(), false);
    assert.equal(view.access.receivedShares(), null);
    assert.equal(owner.ownerDirectory.providerDirectory.link(), null);
    assert.deepEqual((await h.readDirectoryIpc()).result, { ready: false, shares: [] });
    assert.throws(
      () => h.shareDirectory.openOwner({ realm: 'global', link: () => owner.host, domain: () => owner.domain }),
      /PRECONDITION_FAILED/,
    );

    await owner.host.stop();
    await owner.service.close();
    owner.domain.close();
  });
});
