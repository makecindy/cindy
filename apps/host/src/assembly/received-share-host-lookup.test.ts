import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';

import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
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
  deviceLinkRevocationKey,
} from '@cindy/maker-shared/device-link-revocation';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket, { WebSocketServer } from 'ws';

import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  createDeviceLinkSettingsStore,
  getRemoteControlAccountForSession,
} from '../../../desktop/src/main/device-link/settings-store.js';
import { parityRow, PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import {
  PROVIDER_SHARE_INSIGHTS_CHANNEL,
  type ProviderShareInsights,
} from '../../../desktop/src/shared/providerShareInsights.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostShareDirectory } from '../agent/provider-share-directory.js';
import { createHostProviderShareGuest } from '../agent/provider-share-received.js';
import { createHostShareAccess, type ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { captureDirIdentity } from '../device-link/fsDomainKey.ts';
import { createHostConfirmations } from '../host-confirmations.js';
import { hostOutbound } from '../outbound.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { shareOutboundOwner, waitFor } from '../test-support/share-guest-outbound-owner.ts';
import { createHostGuestShareReads } from './provider-share-guest-read.js';
import { createHostShareGuestOutbound } from './provider-share-guest-outbound.js';
import {
  readHostRemoteContextWindowCatalog,
  wireProviderDirectory,
  type ProviderDirectoryServices,
} from './wiring/provider-directory.js';

const OWNER = 'synthetic-received-share-host-lookup-owner';
const OTHER_OWNER = 'synthetic-received-share-host-lookup-other';
const SHARE_ID = 'share-a';
const HOST_A = 'owner-mac-a';
const HOST_B = 'owner-mac-b';
const CROSS_SHARE_ID = 'share-away';
const CROSS_HOST = 'owner-mac-away';
const SESSION_ONLY_SHARE_ID = 'share-session-only';
const PEER_A = providerShareHostPeer(SHARE_ID, HOST_A);
const PEER_B = providerShareHostPeer(SHARE_ID, HOST_B);
const PEER_SESSION_ONLY = providerShareHostPeer(SESSION_ONLY_SHARE_ID, HOST_B);
const PEER_CROSS = providerShareHostPeer(CROSS_SHARE_ID, CROSS_HOST);

function shareRow(
  shareId: string,
  memberId: string,
  hostDeviceId: string,
  status: ProviderShareReceived['status'] = 'active',
  region: ProviderShareReceived['owner']['region'] = 'global',
): ProviderShareReceived {
  const base = parityRow(shareId, memberId);
  return {
    ...base,
    hostDeviceId,
    status,
    owner: { ...base.owner, region },
  };
}

function sampleInsights(includeUsage: boolean): ProviderShareInsights {
  return {
    version: 1,
    capabilities: { quota: true, usage: true },
    status: { quota: 'ready', usage: includeUsage ? 'ready' : 'not-requested' },
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: 1_760_000_000_000,
        windows: [{ kind: 'session', label: null, remainingPercent: 82, resetsAt: null, windowMinutes: 300 }],
        balance: null,
      }],
    },
    usage: includeUsage
      ? { todayKey: '2026-12-25', coverageStart: '2026-12-01', parties: [] }
      : null,
  };
}

async function until(read: () => boolean, label = 'loopback state'): Promise<void> {
  const deadline = Date.now() + 5_000;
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
    socket.on('message', (raw) => {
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
  remoteHandle?: (src: string, request: unknown) => Promise<unknown>,
) {
  const invokes: InvokePayload[] = [];
  const linkOpens: LinkOpenPayload[] = [];
  const remoteFrames: Array<{ op?: string; method?: string; runId?: string; callId?: string }> = [];
  let holdCatalog = false;
  const heldCatalogFrames: Envelope[] = [];
  let holdRemote = false;
  const heldRemoteResponders: Array<() => void> = [];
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
          client.sendInvokeResult(frame.src!, frame.id!, { ok: true, result: sampleInsights(Boolean(req.includeUsage)) });
        } catch { }
      });
      return;
    }
    if (payload.channel === REMOTE_AGENT_CHANNEL && remoteHandle) {
      const request = (payload.args?.[0] ?? {}) as (typeof remoteFrames)[number];
      remoteFrames.push(request);
      const respond = () => {
        scheduleDelayed(invokeDelayMs, () => {
          void (async () => {
            let reply: InvokeResultPayload;
            try {
              reply = { ok: true, result: await remoteHandle(frame.src ?? 'host', request) };
            } catch (error) {
              reply = { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
            }
            try { client.sendInvokeResult(frame.src!, frame.id!, reply); } catch { }
          })();
        });
      };
      if (holdRemote) heldRemoteResponders.push(respond);
      else respond();
      return;
    }
    if (holdCatalog) {
      heldCatalogFrames.push(frame);
      return;
    }
    scheduleDelayed(invokeDelayMs, () => {
      try {
        client.sendInvokeResult(frame.src!, frame.id!, {
          ok: true,
          result: { providers: [{ id: 'anthropic', name: 'Claude', connected: true }] },
        });
      } catch { }
    });
  });
  t.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(5_000);
  return {
    client,
    invokes,
    linkOpens,
    remoteFrames,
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
    setHoldCatalog(value: boolean) { holdCatalog = value; },
    heldCatalogCount: () => heldCatalogFrames.length,
    releaseCatalog() {
      const frame = heldCatalogFrames.shift();
      if (!frame) return;
      client.sendInvokeResult(frame.src!, frame.id!, {
        ok: true,
        result: { providers: [{ id: 'anthropic', name: 'Claude', connected: true }] },
      });
    },
    setHoldRemote(value: boolean) { holdRemote = value; },
    heldRemoteCount: () => heldRemoteResponders.length,
    releaseRemote() {
      const fn = heldRemoteResponders.shift();
      if (fn) fn();
    },
  };
}

async function setupHarness(
  context: TestContext,
  options: { handover?: boolean;
  injectSession?: boolean; initialPassportId?: string; prepareProfile?: (profile: string) => void } = {},
) {
  const t = lifoCleanup(context);
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const priorEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (priorEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = priorEndpoints;
  });

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd5-share-host-lookup-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });

  const occupancy = await admitHostProfile(
    profile,
    tmp,
    {
      target: profile,
      importSource,
      assertCurrent() {
        assert.equal(fs.realpathSync(profile), profile);
      },
      async verifyRetirement() {
        return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
      },
    },
    () => false,
  );
  const lease = occupancy.admission;
  assert.ok(lease);
  t.after(() => occupancy.release());

  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const db = new Database(path.join(profile, 'lookup.sqlite'));
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  t.after(() => {
    clearCurrentDbClient(dbClient);
    db.close();
  });

  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  for (const [file, api] of [
    ['endpoint.global.json', PARITY_ENDPOINT],
    ['endpoint.json', 'https://peer.invalid'],
  ]) {
    fs.writeFileSync(
      path.join(profile, file),
      JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: api }),
    );
  }

  let serverRows: ProviderShareReceived[] = [shareRow(SHARE_ID, 'member-1', HOST_A, 'active')];
  let directoryServerRows: ProviderShareReceived[] | null = null;
  let useDirectoryRowsOnce = false;
  let directoryHits = 0;
  const upstream = createHostServerApi({
    token: () => 'synthetic',
    refresh: async () => false,
    invalidate: async () => assert.fail(),
    locale: () => 'en',
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _init: RequestInit, check: () => void) => {
    check();
    const end = new URL(url).pathname.split('/').at(-1);
    if (end === 'received') {
      if (useDirectoryRowsOnce && directoryServerRows !== null) {
        useDirectoryRowsOnce = false;
        return Response.json({ shares: directoryServerRows });
      }
      return Response.json({ shares: serverRows });
    }
    if (end === 'identity-card') return Response.json({ card: 'synthetic' });
    directoryHits++;
    return Response.json({ shares: [], credential: null, expiresAt: new Date(Date.now() + 60_000).toISOString(), directoryReadSupported: true });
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

  async function writeSetting(
    key: 'disabledControlDeviceIds' | 'agentNetOnlyEncrypted',
    value: string[] | boolean,
  ) {
    clearCurrentDbClient(dbClient);
    try {
      if (key === 'disabledControlDeviceIds') {
        await settings.writeDeviceLinkSetting('disabledControlDeviceIds', value as string[]);
      } else {
        await settings.writeDeviceLinkSetting('agentNetOnlyEncrypted', value as boolean);
      }
    } finally {
      setCurrentDbClient(dbClient, OWNER);
    }
  }

  const relay = await startRelay(t);
  const remoteOwnerA = shareOutboundOwner(context, 'host');
  const ownerPeerA = await startOwnerPeer(t, relay.url, PEER_A, HOST_A, (src, req) => remoteOwnerA.host.handle(src, req));
  const ownerPeerB = await startOwnerPeer(t, relay.url, PEER_B, HOST_B);
  const ownerPeerSessionOnly = await startOwnerPeer(t, relay.url, PEER_SESSION_ONLY, HOST_B);
  const ownerPeerCross = await startOwnerPeer(t, relay.url, PEER_CROSS, CROSS_HOST);

  let heldReason: string | null = null;
  let holdGen = 0;
  let sessionStopped = false;
  let authorityValid = true;
  let overrideStamp: ReturnType<typeof getActiveDataOwnerPushStamp> | null = null;
  let extraRows: ProviderShareReceived[] = [];
  let forceRemoved = false;

  const receivedGuest = createHostProviderShareGuest({
    serverApi: upstream,
    endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: () => activeOwnerScopeKey(),
    ownerScopeKey: () => activeOwnerScopeKey(),
    ownerLifetime: () => getDataOwnerLifetime(),
    ownerPushStamp: () => getActiveDataOwnerPushStamp(),
    shareOwnerKey: () => OWNER,
    isAuthenticated: () => true,
    isBoundaryPending: () => isAppSessionBoundaryPending(),
    isProfileHeld: () => heldReason !== null,
    authRealm: () => 'global',
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => 1,
  });
  t.after(() => receivedGuest.stop());
  receivedGuest.start();
  await until(() => receivedGuest.state() === 'confirmed', 'received shares confirmed');

  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
  const directory = createHostShareDirectory({
    ownerKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    holdGeneration: () => holdGen,
    shares: receivedGuest,
    revocation: () => hostRef.current?.settingsRevocation ?? null,
    read: read => hostRef.current!.invokeGuardedDeviceRead(read),
  });

  const runtimeListeners = new Set<() => void>();
  const runtime: ScopedShareRuntime = {
    current: () => !sessionStopped && getActiveDataOwnerPushStamp().dataOwnerId === OWNER,
    receivedShares: {
      list: (opts?: { retainUnavailable: true }) => {
        const base = receivedGuest.list(opts);
        return extraRows.length ? [...base, ...extraRows] : base;
      },
      accessEpoch: id => receivedGuest.accessEpoch(id),
      onChanged: listener => receivedGuest.onChanged(listener),
      requests: receivedGuest.requests,
      snapshot: recovery => receivedGuest.snapshot(recovery),
      reads: receivedGuest.reads,
      removed: id => forceRemoved || receivedGuest.removed(id),
      state: () => receivedGuest.state(),
    },
    shareDirectory: directory,
    owned: { loaded: () => [], onChanged: () => () => {} },
  };
  const access = createHostShareAccess({
    live: () => (sessionStopped ? null : runtime),
    onRuntimeChanged: listener => {
      runtimeListeners.add(listener);
      return () => { runtimeListeners.delete(listener); };
    },
  });

  const shareSession = () => (sessionStopped
    ? null
    : {
        access,
        authority: { current: () => authorityValid && heldReason === null },
        ownerStamp: () => overrideStamp ?? getActiveDataOwnerPushStamp(),
      });

  const confirmations = createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId === OWNER,
  });
  t.after(confirmations.close);

  let passportId = options.initialPassportId ?? 'guest-passport';
  const services: ProviderDirectoryServices = {
    profileDir: profile,
    sessionControlAdmission: options.handover === false ? undefined : { profile, current: () => lease },
    taskWriteAdmission: { profileHoldGeneration: () => holdGen },
    account: { authenticated: true, realm: 'global' },
    get accountUser() { return { id: OWNER, passportId }; },
    currentDeviceId: 'host',
    serverApi: upstream,
    hostWriteRefusal: () => heldReason,
    captureDocument: ctx => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
  };

  const refuseWrite = () => { throw new Error('unexpected write'); };
  const evidenceCounts: Record<string, number> = {};
  options.prepareProfile?.(profile);
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'desktop',
    revocationEvidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { ...evidenceCounts } }),
    providerDirectory: {
      services,
      link: () => hostRef.current,
      realm: 'global',
      ...(options.injectSession !== false ? { shareSession } : {}),
    },
    profileHoldGeneration: () => holdGen,
    businessWriteHold: () => (heldReason ? { reason: heldReason } as never : null),
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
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

  const guestReads = createHostGuestShareReads({
    receivedShares: () => access.receivedShares(),
    invokeShare: () => host.createReceivedCatalogInvoke(undefined, 'insights'),
    writable: () => { if (heldReason || !authorityValid) throw new Error('PERMISSION_DENIED'); },
    assertCurrent: () => { if (sessionStopped || !authorityValid) throw new Error('PERMISSION_DENIED'); },
  });

  async function readInsights(shareId: string, includeUsage: boolean, signal?: AbortSignal): Promise<ProviderShareInsights> {
    const port = guestReads({
      owner: getActiveDataOwnerPushStamp(),
      windowId: 1,
      documentId: 'doc-1',
    } as never, 'insights');
    assert.ok(port);
    const prepared = await port.prepare(
      { action: 'insights', shareId, includeUsage },
      { signal: signal ?? AbortSignal.timeout(10_000), assertCurrent: () => {} } as never,
    );
    assert.ok('result' in prepared);
    return prepared.result as ProviderShareInsights;
  }

  const outboundLink = host.createShareGuestOutboundLink();
  const outbound = createHostShareGuestOutbound({
    writable: () => heldReason === null && authorityValid,
    shareDirectory: () => directory,
    link: () => outboundLink,
    changes: [
      listener => receivedGuest.onChanged(listener),
      listener => {
        const offs = outboundLink.changes.map(sub => sub(listener));
        return () => { for (const off of offs) off(); };
      },
    ],
  });
  t.after(() => outbound.dispose());

  return {
    profile,
    trusted,
    settings,
    writeSetting,
    host,
    services,
    receivedGuest,
    guestReads,
    readInsights,
    outbound,
    outboundLink,
    remoteOwnerA,
    ownerPeerA,
    ownerPeerB,
    ownerPeerSessionOnly,
    ownerPeerCross,
    wireDirectory: wireProviderDirectory(services),
    get directoryHits() { return directoryHits; },
    async refusesUntrusted() {
      assert.equal(trusted, false);
      assert.equal(outboundLink.connectionStamp(PEER_A), null);
      if (options.injectSession === false) {
        await assert.rejects(readInsights(SHARE_ID, false), /PERMISSION_DENIED|DEVICE_LINK_REVOCATION_UNKNOWN/);
      } else {
        await assert.rejects(readInsights(SHARE_ID, false), DeviceLinkRevocationError);
      }
      await assert.rejects(outbound.start(remoteOwnerA.input(SHARE_ID)), DeviceLinkRevocationError);
      await host.drainGuardedDeviceReads();
      assert.equal(ownerPeerA.linkOpens.length, 0);
      assert.equal(ownerPeerA.invokes.length, 0);
    },
    async setServerRows(rows: ProviderShareReceived[]) {
      serverRows = rows;
      await receivedGuest.requests.refreshAfterCurrent('poll');
    },
    bumpRevocation(target: readonly ['device', string] | readonly ['share', string]) {
      const key = deviceLinkRevocationKey(target);
      evidenceCounts[key] = (evidenceCounts[key] ?? 0) + 1;
    },
    setDirectoryServerRows(rows: ProviderShareReceived[] | null) {
      directoryServerRows = rows;
      useDirectoryRowsOnce = rows !== null;
    },
    setExtraRows(rows: ProviderShareReceived[]) { extraRows = rows; },
    setForceRemoved(value: boolean) { forceRemoved = value; },
    setHeld(reason: string | null) {
      heldReason = reason;
      holdGen++;
    },
    setAuthorityValid(value: boolean) { authorityValid = value; },
    setOverrideStamp(stamp: ReturnType<typeof getActiveDataOwnerPushStamp> | null) { overrideStamp = stamp; },
    setPassportId(value: string) { passportId = value; },
    stopSession() {
      sessionStopped = true;
      for (const listener of runtimeListeners) listener();
    },
  };
}

test('without shareSession injected, production behavior stays unchanged (insights and guest outbound fail before directory read)', { timeout: 30_000 }, async t => {
  const h = await setupHarness(t, { injectSession: false });
  if (!h.trusted) return h.refusesUntrusted();
  await assert.rejects(
    h.readInsights(SHARE_ID, false),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  await assert.rejects(
    h.outbound.start(h.remoteOwnerA.input(SHARE_ID)),
    /PERMISSION_DENIED|PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|REMOTE_AGENT_UNAVAILABLE/,
  );
  assert.equal(h.ownerPeerA.invokes.length, 0);
});

test('with shareSession injected and without pre-reading directory, direct insights and guest conversation succeed over real two-peer loopback', { timeout: 60_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true });
  if (!h.trusted) return h.refusesUntrusted();
  assert.equal(h.directoryHits, 0);

  const insights = await h.readInsights(SHARE_ID, true);
  assert.equal(insights.version, 1);
  assert.equal(insights.status.quota, 'ready');
  assert.equal(insights.status.usage, 'ready');
  assert.equal(h.ownerPeerA.invokes.filter(item => item.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL).length, 1);

  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);
  const run = await h.outbound.start(h.remoteOwnerA.input(SHARE_ID));
  assert.equal(h.remoteOwnerA.state.starts, 1);
  await h.outbound.send('guest-session', [{ type: 'user', content: 'hello direct share' }], { runId: run.runId });
  await waitFor(() => h.remoteOwnerA.state.sends.length === 1, 'owner received direct guest message');
  assert.equal(await h.outbound.stop('guest-session'), 'stopped');
  await waitFor(() => h.remoteOwnerA.state.aborts === 1, 'owner aborted direct guest run');
  await h.outbound.close('guest-session');
  assert.equal(h.directoryHits, 0);
});

test('a Host started on its own, with no profile handed over from Desktop, reaches a received share', { timeout: 60_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true, handover: false });
  if (!h.trusted) return h.refusesUntrusted();
  assert.equal((await h.readInsights(SHARE_ID, false)).status.quota, 'ready');
  await h.outbound.start(h.remoteOwnerA.input(SHARE_ID));
  assert.equal(h.remoteOwnerA.state.starts, 1);
  await h.outbound.close('guest-session');
});

test('session fallback filters out cross-region, non-active, policy-disabled rows and immediately invalidates on account, hold, leave, host swap, and session stop', { timeout: 90_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true });
  if (!h.trusted) return h.refusesUntrusted();
  const initialInsights = await h.readInsights(SHARE_ID, false);
  assert.equal(initialInsights.status.quota, 'ready');
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  const crossRow = shareRow(CROSS_SHARE_ID, 'member-cross', CROSS_HOST, 'active', 'cn');
  h.setExtraRows([crossRow]);
  await assert.rejects(
    h.host.createReceivedCatalogInvoke(undefined, 'insights')(
      `share:${CROSS_SHARE_ID}`,
      PROVIDER_SHARE_INSIGHTS_CHANNEL,
      [{ version: 1, includeUsage: false }],
    ),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.ownerPeerCross.invokes.length, 0);
  h.setExtraRows([]);

  await h.setServerRows([shareRow(SHARE_ID, 'member-1', HOST_A, 'paused')]);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);

  await h.setServerRows([shareRow(SHARE_ID, 'member-1', HOST_A, 'active')]);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  await h.writeSetting('disabledControlDeviceIds', [`share:${SHARE_ID}`]);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  await assert.rejects(
    h.readInsights(SHARE_ID, false),
    /PERMISSION_DENIED/,
  );

  await h.writeSetting('disabledControlDeviceIds', [HOST_A]);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  await assert.rejects(
    h.readInsights(SHARE_ID, false),
    /PERMISSION_DENIED/,
  );

  await h.writeSetting('disabledControlDeviceIds', []);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setExtraRows([shareRow(SHARE_ID, 'member-dup', HOST_B, 'active')]);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  h.setExtraRows([]);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  await h.writeSetting('agentNetOnlyEncrypted', true);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  await h.writeSetting('agentNetOnlyEncrypted', false);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setHeld('desktop-takeover');
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  h.setHeld(null);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setAuthorityValid(false);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  h.setAuthorityValid(true);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setForceRemoved(true);
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  h.setForceRemoved(false);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  await h.setServerRows([shareRow(SHARE_ID, 'member-1', HOST_B, 'active')]);
  const ownerAInvokesBeforeSwap = h.ownerPeerA.invokes.length;
  await assert.rejects(
    h.outboundLink.send(PEER_A, [{ op: 'call', runId: 'run-old', callId: 'c-old', method: 'send', payload: {} }], {
      preSend: () => {},
      beforeDispatch: () => {},
      cancelBeforeWrite: new AbortController().signal,
      onRequestWritten: () => {},
    }),
    /PERMISSION_DENIED|changed|closed|revoked/i,
  );
  const swappedInsights = await h.readInsights(SHARE_ID, false);
  assert.equal(swappedInsights.status.quota, 'ready');
  assert.equal(h.ownerPeerA.invokes.length, ownerAInvokesBeforeSwap);
  assert.equal(h.ownerPeerB.invokes.filter(item => item.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL).length, 1);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_B), null);

  h.setOverrideStamp({ dataOwnerId: OWNER, ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration + 99 });
  assert.equal(h.outboundLink.connectionStamp(PEER_B), null);
  h.setOverrideStamp(null);
  assert.notEqual(h.outboundLink.connectionStamp(PEER_B), null);

  h.setPassportId('guest-passport-drifted');
  assert.equal(h.outboundLink.connectionStamp(PEER_B), null);
  h.setPassportId('');
  assert.equal(h.outboundLink.connectionStamp(PEER_B), null);
  h.setPassportId('guest-passport');
  assert.notEqual(h.outboundLink.connectionStamp(PEER_B), null);

  commitVolatileAppSession('cloud', OTHER_OWNER, true);
  assert.equal(h.outboundLink.connectionStamp(PEER_B), null);
  commitVolatileAppSession('cloud', OWNER, true);

  h.stopSession();
  assert.equal(h.outboundLink.connectionStamp(PEER_B), null);
});

test('late passportId arrival (empty to real value) stays valid while real-to-different drift still fails closed', { timeout: 60_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true, initialPassportId: '' });
  if (!h.trusted) return h.refusesUntrusted();
  const beforeArrival = await h.readInsights(SHARE_ID, false);
  assert.equal(beforeArrival.status.quota, 'ready');
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setPassportId('guest-passport-late');
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);
  const afterArrival = await h.readInsights(SHARE_ID, false);
  assert.equal(afterArrival.status.quota, 'ready');

  h.setPassportId('guest-passport-other');
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
  await assert.rejects(h.readInsights(SHARE_ID, false), /PERMISSION_DENIED/);

  h.setPassportId('');
  assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
});

test('when shareSession is injected, directory read snapshot stays isolated from ongoing conversation and insights (new share, directory abort, leave/host swap)', { timeout: 90_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true });
  if (!h.trusted) return h.refusesUntrusted();
  const rowA = shareRow(SHARE_ID, 'member-1', HOST_A, 'active');
  const rowSessionOnly = shareRow(SESSION_ONLY_SHARE_ID, 'member-2', HOST_B, 'active');
  await h.setServerRows([rowA]);
  assert.equal((await h.readInsights(SHARE_ID, false)).status.quota, 'ready');
  assert.notEqual(h.outboundLink.connectionStamp(PEER_A), null);

  h.setDirectoryServerRows([rowA]);
  h.ownerPeerA.setHoldCatalog(true);
  const catalogRead = readHostRemoteContextWindowCatalog(h.services, h.host, `share:${SHARE_ID}`);
  let catalog: Awaited<typeof catalogRead>;
  try {
    try {
      await until(() => h.ownerPeerA.heldCatalogCount() === 1, 'catalog read entered ownerPeerA');

      await h.setServerRows([rowA, rowSessionOnly]);
      const newShareInsights = await h.readInsights(SESSION_ONLY_SHARE_ID, false);
      assert.equal(newShareInsights.status.quota, 'ready');
      const stampBeforeClose = h.outboundLink.connectionStamp(PEER_SESSION_ONLY);
      assert.notEqual(stampBeforeClose, null);

      let changeNotified = false;
      const offChange = h.outboundLink.changes.map(sub => sub(() => { changeNotified = true; }));
      try {
        h.ownerPeerSessionOnly.client.closeLink('host', 'revoked', 'inbound');
        await until(() => changeNotified && h.outboundLink.connectionStamp(PEER_SESSION_ONLY) === null, 'noteSharePeerClose invalidated PEER_SESSION_ONLY');
      } finally {
        for (const off of offChange) off();
      }
      assert.equal((await h.readInsights(SESSION_ONLY_SHARE_ID, false)).status.quota, 'ready');
      const stampAfterReopen = h.outboundLink.connectionStamp(PEER_SESSION_ONLY);
      assert.notEqual(stampAfterReopen, null);
      assert.notEqual(stampAfterReopen, stampBeforeClose);

      h.setForceRemoved(true);
      assert.equal(h.outboundLink.connectionStamp(PEER_A), null);
      await assert.rejects(h.readInsights(SHARE_ID, false), /PERMISSION_DENIED/);
      h.setForceRemoved(false);

      await h.setServerRows([shareRow(SHARE_ID, 'member-1', HOST_B, 'active'), rowSessionOnly]);
      const swappedDuringRead = await h.readInsights(SHARE_ID, false);
      assert.equal(swappedDuringRead.status.quota, 'ready');
      assert.equal(h.ownerPeerB.invokes.filter(item => item.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL).length, 1);
      await assert.rejects(
        h.outboundLink.send(PEER_A, [{ op: 'call', runId: 'run-stale-during-read', callId: 'c-stale', method: 'send', payload: {} }], {
          preSend: () => {},
          beforeDispatch: () => {},
          cancelBeforeWrite: new AbortController().signal,
          onRequestWritten: () => {},
        }),
        /PERMISSION_DENIED|changed|closed|revoked/i,
      );
      await h.setServerRows([rowA, rowSessionOnly]);
      h.setDirectoryServerRows([rowA]);
    } finally {
      h.ownerPeerA.setHoldCatalog(false);
      h.ownerPeerA.releaseCatalog();
    }
    catalog = await catalogRead;
  } finally {
    h.setDirectoryServerRows(null);
    await catalogRead.catch(() => undefined);
  }
  assert.ok(catalog);

  const run = await h.outbound.start(h.remoteOwnerA.input(SHARE_ID));
  h.setDirectoryServerRows([rowA]);
  h.ownerPeerA.setHoldCatalog(true);
  const abortedRead = readHostRemoteContextWindowCatalog(h.services, h.host, `share:${SHARE_ID}`);
  void abortedRead.catch(() => undefined);
  try {
    await until(() => h.ownerPeerA.heldCatalogCount() === 1, 'second catalog read entered ownerPeerA');
    h.ownerPeerA.setHoldRemote(true);
    const inflightSend = h.outbound.send('guest-session', [{ type: 'user', content: 'survives directory read failure' }], { runId: run.runId });
    await until(() => h.ownerPeerA.heldRemoteCount() === 1, 'conversation send held while directory read fails');

    h.setDirectoryServerRows([]);
    h.ownerPeerA.setHoldCatalog(false);
    h.ownerPeerA.releaseCatalog();
    await assert.rejects(abortedRead, /SHARE_CATALOG_UNAVAILABLE|PERMISSION_DENIED|changed/);

    h.ownerPeerA.setHoldRemote(false);
    h.ownerPeerA.releaseRemote();
    await inflightSend;
    await waitFor(() => h.remoteOwnerA.state.sends.length === 1, 'owner received message after directory failure');
    assert.equal(await h.outbound.stop('guest-session'), 'stopped');
    await h.outbound.close('guest-session');
    const afterFailureInsights = await h.readInsights(SESSION_ONLY_SHARE_ID, false);
    assert.equal(afterFailureInsights.status.quota, 'ready');
  } finally {
    h.setDirectoryServerRows(null);
    h.ownerPeerA.setHoldCatalog(false);
    h.ownerPeerA.releaseCatalog();
    h.ownerPeerA.setHoldRemote(false);
    h.ownerPeerA.releaseRemote();
    await abortedRead.catch(() => undefined);
  }
});

test('concurrent cold starts across directory, insights, and conversation share a single handshake with zero link-generation collision', { timeout: 90_000 }, async t => {
  const combinations: Array<{
    name: string;
    run: (h: Awaited<ReturnType<typeof setupHarness>>) => Promise<void>;
  }> = [
    {
      name: 'directory + conversation',
      async run(h) {
        const results = await Promise.allSettled([
          readHostRemoteContextWindowCatalog(h.services, h.host, `share:${SHARE_ID}`),
          h.outbound.start(h.remoteOwnerA.input(SHARE_ID)),
        ]);
        assert.equal(results[0].status, 'fulfilled', `directory failed: ${results[0].status === 'rejected' ? String(results[0].reason) : ''}`);
        assert.equal(results[1].status, 'fulfilled', `conversation failed: ${results[1].status === 'rejected' ? String(results[1].reason) : ''}`);
        assert.equal(h.ownerPeerA.linkOpens.length, 1);
        await h.outbound.close('guest-session');
      },
    },
    {
      name: 'directory + insights',
      async run(h) {
        const results = await Promise.allSettled([
          readHostRemoteContextWindowCatalog(h.services, h.host, `share:${SHARE_ID}`),
          h.readInsights(SHARE_ID, false),
        ]);
        assert.equal(results[0].status, 'fulfilled', `directory failed: ${results[0].status === 'rejected' ? String(results[0].reason) : ''}`);
        assert.equal(results[1].status, 'fulfilled', `insights failed: ${results[1].status === 'rejected' ? String(results[1].reason) : ''}`);
        assert.equal(h.ownerPeerA.linkOpens.length, 1);
      },
    },
    {
      name: 'insights + conversation',
      async run(h) {
        const results = await Promise.allSettled([
          h.readInsights(SHARE_ID, true),
          h.outbound.start(h.remoteOwnerA.input(SHARE_ID)),
        ]);
        assert.equal(results[0].status, 'fulfilled', `insights failed: ${results[0].status === 'rejected' ? String(results[0].reason) : ''}`);
        assert.equal(results[1].status, 'fulfilled', `conversation failed: ${results[1].status === 'rejected' ? String(results[1].reason) : ''}`);
        assert.equal(h.ownerPeerA.linkOpens.length, 1);
        await h.outbound.close('guest-session');
      },
    },
    {
      name: 'directory + insights + conversation all together',
      async run(h) {
        const results = await Promise.allSettled([
          readHostRemoteContextWindowCatalog(h.services, h.host, `share:${SHARE_ID}`),
          h.readInsights(SHARE_ID, false),
          h.outbound.start(h.remoteOwnerA.input(SHARE_ID)),
        ]);
        for (const [idx, res] of results.entries()) {
          assert.equal(res.status, 'fulfilled', `caller ${idx} failed: ${res.status === 'rejected' ? String(res.reason) : ''}`);
        }
        assert.equal(h.ownerPeerA.linkOpens.length, 1);
        await h.outbound.close('guest-session');
      },
    },
  ];

  for (const combo of combinations) {
    await t.test(combo.name, async sub => {
      const h = await setupHarness(sub, { injectSession: true });
      if (!h.trusted) return h.refusesUntrusted();
      h.ownerPeerA.setLinkAcceptDelay(index => (index === 1 ? 300 : 320));
      h.ownerPeerA.setInvokeDelay(100);
      await combo.run(h);
    });
  }
});

test('initiator abort during shared handshake does not affect other valid waiters and pre-send abort writes zero link-open frames', { timeout: 30_000 }, async t => {
  const h = await setupHarness(t, { injectSession: true });
  if (!h.trusted) return h.refusesUntrusted();
  h.ownerPeerA.setHoldLinkAccept(true);
  try {
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled before write'));
    const preInvoke = h.host.createReceivedCatalogInvoke({ signal: preAborted.signal }, 'insights');
    await assert.rejects(
      preInvoke(`share:${SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]),
      /cancelled before write|aborted/i,
    );
    await h.host.drainGuardedDeviceReads();
    assert.equal(h.ownerPeerA.linkOpens.length, 0);

    const initiatorAbort = new AbortController();
    const initiatorInvoke = h.host.createReceivedCatalogInvoke({ signal: initiatorAbort.signal }, 'insights');
    const initiator = initiatorInvoke(`share:${SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]);
    const survivor = h.outbound.start(h.remoteOwnerA.input(SHARE_ID));
    void initiator.catch(() => undefined);

    await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'shared cold link-open reached owner');
    assert.equal(h.ownerPeerA.linkOpens.length, 1);

    initiatorAbort.abort(new Error('initiator stopped'));
    await assert.rejects(initiator, /initiator stopped|aborted/i);

    h.ownerPeerA.setHoldLinkAccept(false);
    h.ownerPeerA.releaseAllLinkAccepts();

    const started = await survivor;
    assert.ok(started.runId);
    assert.equal(h.ownerPeerA.linkOpens.length, 1);
    await h.outbound.close('guest-session');
  } finally {
    h.ownerPeerA.setHoldLinkAccept(false);
    h.ownerPeerA.releaseAllLinkAccepts();
  }
});

test('hold change and revocation mid-handshake supersede stale flight without late accept breaking the fresh handshake', { timeout: 30_000 }, async t => {
  await t.test('hold change mid-handshake', async sub => {
    const h = await setupHarness(sub, { injectSession: true });
    if (!h.trusted) return h.refusesUntrusted();
    h.ownerPeerA.setHoldLinkAccept(true);
    try {
      const stale = h.readInsights(SHARE_ID, false);
      void stale.catch(() => undefined);
      await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'stale link-open held before hold change');

      h.setHeld('profile-hold');
      h.setHeld(null);

      const fresh = h.readInsights(SHARE_ID, false);
      void fresh.catch(() => undefined);
      for (let i = 0; i < 5; i++) await nextTurn();
      assert.equal(h.ownerPeerA.linkOpens.length, 1);

      h.ownerPeerA.releaseLinkAccept();
      await assert.rejects(stale, /PERMISSION_DENIED|scope changed|aborted/i);

      await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'fresh link-open sent after stale settled');
      assert.equal(h.ownerPeerA.linkOpens.length, 2);

      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
      const insights = await fresh;
      assert.equal(insights.status.quota, 'ready');
    } finally {
      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
    }
  });

  await t.test('revocation mid-handshake', async sub => {
    const h = await setupHarness(sub, { injectSession: true });
    if (!h.trusted) return h.refusesUntrusted();
    h.ownerPeerA.setHoldLinkAccept(true);
    try {
      const stale = h.readInsights(SHARE_ID, false);
      void stale.catch(() => undefined);
      await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'stale link-open held before revocation');

      h.bumpRevocation(['share', SHARE_ID]);

      const fresh = h.readInsights(SHARE_ID, false);
      void fresh.catch(() => undefined);
      for (let i = 0; i < 5; i++) await nextTurn();
      assert.equal(h.ownerPeerA.linkOpens.length, 1);

      h.ownerPeerA.releaseLinkAccept();
      await assert.rejects(stale, /PERMISSION_DENIED|revocation|changed|aborted/i);

      await until(() => h.ownerPeerA.heldLinkAcceptCount() === 1, 'fresh link-open after revocation bump');
      assert.equal(h.ownerPeerA.linkOpens.length, 2);

      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
      const insights = await fresh;
      assert.equal(insights.status.quota, 'ready');
    } finally {
      h.ownerPeerA.setHoldLinkAccept(false);
      h.ownerPeerA.releaseAllLinkAccepts();
    }
  });
});

test('an untrusted profile directory refuses insights and guest conversation with zero link-open frames', { timeout: 30_000 }, async t => {
  for (const injectSession of [true, false]) {
    await t.test(`injectSession=${String(injectSession)}`, async sub => {
      const h = await setupHarness(sub, {
        injectSession,
        prepareProfile(profile) {
          const physicalProfile = fs.realpathSync.native(profile);
          const realStatfs = fs.statfsSync;
          sub.mock.method(fs, 'statfsSync', (...args: Parameters<typeof fs.statfsSync>) => {
            const stats = realStatfs(...args);
            return args[0] === physicalProfile ? { ...stats, type: args[1]?.bigint ? 0n : 0 } : stats;
          });
        },
      });
      assert.equal(h.trusted, false);
      await h.refusesUntrusted();
    });
  }
});
