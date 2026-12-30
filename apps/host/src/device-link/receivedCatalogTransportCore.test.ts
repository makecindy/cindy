import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderSharePeer,
  providerShareGuestPeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1,
  DeviceLinkRevocationError,
} from '@cindy/maker-shared/device-link-revocation';
import WebSocket, { WebSocketServer } from 'ws';

import {
  activeOwnerScopeKey,
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { receivedProviderCatalogs } from '../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import type { PeerCatalog } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../desktop/src/shared/providerShareInsights.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { captureDirIdentity } from './fsDomainKey.ts';
import {
  RECEIVED_CATALOG_SHARE_CHANNEL,
  adaptReceivedPeerCatalog,
  createReceivedCatalogInboundHandler,
  createReceivedCatalogOutboundInvoker,
  type ReceivedCatalogConnectionIdentity,
  type ReceivedCatalogInboundPorts,
  type ReceivedCatalogOutboundPorts,
} from './receivedCatalogTransportCore.ts';

const OWNER = 'synthetic-catalog-transport-owner';
const SHARE_A_PEER = providerShareHostPeer('share-a', 'peer-desk');
const SHARE_B_PEER = providerShareHostPeer('share-b', 'peer-desk');
const GUEST_PEER = providerShareGuestPeer('share-a', 'member-1', 'peer-desk');

const IDENTITIES: Record<string, string> = {
  host: 'host',
  desk: 'desk',
  other: 'other',
  'share-a': SHARE_A_PEER,
  'share-b': SHARE_B_PEER,
  guest: GUEST_PEER,
};

function makeShareRow(
  shareId: string,
  overrides: Partial<ProviderShareReceived> = {},
): ProviderShareReceived {
  return {
    shareId,
    memberId: 'member-1',
    providerId: 'anthropic',
    providerLabel: 'Claude',
    hostDeviceId: 'peer-desk',
    hostOnline: true,
    status: 'active',
    owner: {
      displayName: 'Peer Owner',
      avatarUrl: null,
      region: 'global',
    },
    ...overrides,
  } as ProviderShareReceived;
}

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    async wait() {
      entered.resolve();
      await release.promise;
    },
  };
}

function fingerprint(dir: string): string {
  const hash = createHash('sha256');
  const visit = (root: string) => {
    for (const child of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(root, child.name);
      hash.update(path.relative(dir, absolute));
      if (child.isDirectory()) visit(absolute);
      else hash.update(fs.readFileSync(absolute));
    }
  };
  visit(dir);
  return hash.digest('hex');
}

async function until(read: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for loopback state');
    await nextTurn();
  }
}

function makeManualTimer() {
  let scheduled: (() => void) | null = null;
  let cleared = false;
  return {
    schedule(callback: () => void, _ms: number) {
      scheduled = callback;
      cleared = false;
      return () => {
        cleared = true;
        if (scheduled === callback) scheduled = null;
      };
    },
    fire() {
      const fn = scheduled;
      scheduled = null;
      fn?.();
    },
    isCleared: () => cleared,
  };
}

function scopedFrame(src: string, frame: Envelope): Envelope {
  const peer = parseProviderSharePeer(src)!;
  return {
    ...frame,
    src: peer.deviceId,
    providerShare: {
      shareId: peer.shareId,
      target: { role: 'guest', memberId: 'member-1' },
      source: peer.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: peer.memberId },
    },
  };
}

async function startRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const sent: Array<{ src: string; frame: Envelope }> = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const id = IDENTITIES[/^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''];
    if (!id) {
      socket.close(1008);
      return;
    }
    sockets.set(id, socket);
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
        sent.push({ src: id, frame });
        const scope = frame.providerShare as { shareId: string } | undefined;
        const scoped = parseProviderSharePeer(id);
        if (scope) {
          sockets.get(providerShareHostPeer(scope.shareId, frame.dst))?.send(
            JSON.stringify({ ...frame, providerShare: undefined, src: id }),
          );
        } else if (scoped) {
          sockets.get(frame.dst)?.send(JSON.stringify(scopedFrame(id, frame)));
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
    fromHost: (kind: Envelope['kind']) => sent.filter(entry => entry.src === 'host' && entry.frame.kind === kind).map(entry => entry.frame),
    inject(src: string, kind: Envelope['kind'], payload: unknown, id?: string) {
      const target = sockets.get('host');
      if (!target) return;
      target.send(JSON.stringify(
        parseProviderSharePeer(src)
          ? scopedFrame(src, { v: PROTOCOL_VERSION, kind, payload, id, dst: 'host' } as Envelope)
          : { v: PROTOCOL_VERSION, kind, payload, id, src },
      ));
    },
  };
}

async function startSharePeer(t: TestContext, url: string, name: string) {
  const invoked: InvokePayload[] = [];
  const held: Envelope[] = [];
  const state: {
    accept: boolean;
    hold: boolean;
    reply: InvokeResultPayload;
  } = {
    accept: true,
    hold: false,
    reply: {
      ok: true,
      result: {
        providers: [{
          id: 'anthropic',
          name: 'Claude',
          connected: true,
          subscriptionAccount: { email: `private@${name}.invalid` },
        }],
      },
    },
  };
  const peer = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-' + name,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peer.onFrame(frame => {
    if (frame.kind === 'link-open' && state.accept) {
      peer.sendLinkAccept('host', frame.id!, {
        appVersion: 'fixture',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
    }
    if (frame.kind === 'invoke') {
      invoked.push(frame.payload as InvokePayload);
      if (state.hold) held.push(frame);
      else peer.sendInvokeResult('host', frame.id!, state.reply);
    }
  });
  t.after(() => peer.stop());
  peer.start();
  await peer.waitUntilOnline(4_000);
  return {
    state,
    invoked,
    held,
    finish(reply: InvokeResultPayload = state.reply) {
      const frame = held.shift()!;
      peer.sendInvokeResult('host', frame.id!, reply);
    },
  };
}

async function startController(t: TestContext, url: string, name: string) {
  const controller = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-' + name,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  t.after(() => controller.stop());
  controller.start();
  await controller.waitUntilOnline(4_000);
  await controller.openLink('host', { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture' });
  return controller;
}

test('inbound received-catalog handler enforces same-account controller, 3-arg callback boundary, pre-query/delivery checks, and signal invalidation across revocation, account/region switch, stale link, timeout, and stop', async () => {
  const accessListeners = new Set<(scope: RemoteControlAccessScope) => void>();
  const releasedListeners = new Set<(peer: string) => void>();
  const closeListeners = new Set<(peer: string) => void>();
  const offlineListeners = new Set<(peer: string) => void>();
  const statusListeners = new Set<() => void>();
  const stopListeners = new Set<() => void>();

  const state = {
    authorized: true,
    offline: false,
    region: 'global\0wss://global.invalid',
    conn: {
      connection: {},
      connectionEpoch: 1,
      peerLinkGeneration: 1,
      inboundLinkEpoch: 1,
      closeEpoch: 0,
    } as ReceivedCatalogConnectionIdentity,
  };
  let callbackCount = 0;
  let receivedArgCount = -1;
  let lastSignal: AbortSignal | null = null;
  let lastAssert: (() => void) | null = null;
  let timer = makeManualTimer();
  let callbackImpl: (args: unknown[], assertAuthorized: () => void, signal: AbortSignal) => Promise<unknown> =
    async (args, assertAuthorized, signal) => {
      assertAuthorized();
      return { ready: true, shares: [], echo: args };
    };

  const makeHandler = (timeoutMs?: number) => createReceivedCatalogInboundHandler({
    invoke(...allArgs: unknown[]) {
      callbackCount += 1;
      receivedArgCount = allArgs.length;
      const [args, assertAuthorized, signal] = allArgs as [unknown[], () => void, AbortSignal];
      lastAssert = assertAuthorized;
      lastSignal = signal;
      return callbackImpl(args, assertAuthorized, signal);
    },
    remoteResourceContext: () => ({ controllerDeviceId: 'desk' }),
    captureResourceAccess: () => () => {
      if (!state.authorized) throw createIpcError('PERMISSION_DENIED', 'revoked');
    },
    isOffline: () => state.offline,
    connectionIdentity: () => state.conn,
    readRegionScope: () => state.region,
    onAccessChanged: listener => { accessListeners.add(listener); return () => accessListeners.delete(listener); },
    onInboundPeerReleased: listener => { releasedListeners.add(listener); return () => releasedListeners.delete(listener); },
    onLinkClosed: listener => { closeListeners.add(listener); return () => closeListeners.delete(listener); },
    onPeerRouteOffline: listener => { offlineListeners.add(listener); return () => offlineListeners.delete(listener); },
    onStatusNotOnline: listener => { statusListeners.add(listener); return () => statusListeners.delete(listener); },
    registerStop: (abort: () => void) => { stopListeners.add(abort); return () => stopListeners.delete(abort); },
    timeoutMs,
    scheduleTimeout: (cb, ms) => timer.schedule(cb, ms),
  });

  const handler = makeHandler(500);

  await assert.rejects(handler([]), /PERMISSION_DENIED/);
  await assert.rejects(
    runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: 'maker:provider:list' }, () => handler([])),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    runDeviceLinkInvokeContext({
      controllerDeviceId: 'desk',
      channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
      sharedTask: { sharedTaskId: 't1', sessionId: 's1', memberId: 'm1', isCurrent: () => true } as never,
    }, () => handler([])),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    runDeviceLinkInvokeContext({ controllerDeviceId: GUEST_PEER, channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL }, () => handler([])),
    /PERMISSION_DENIED/,
  );
  state.offline = true;
  await assert.rejects(
    runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL }, () => handler([])),
    /PERMISSION_DENIED/,
  );
  state.offline = false;
  assert.equal(callbackCount, 0);

  const okResult = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'desk', channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL },
    () => handler([{ includeCatalog: true }]),
  );
  assert.deepEqual(okResult, { ready: true, shares: [], echo: [{ includeCatalog: true }] });
  assert.equal(callbackCount, 1);
  assert.equal(receivedArgCount, 3);
  assert.equal(timer.isCleared(), true);
  assert.equal(accessListeners.size, 0);

  const runInvalidated = async (trigger: () => void, expected: RegExp) => {
    const g = gate();
    timer = makeManualTimer();
    callbackImpl = async (_args, _assertAuthorized, _signal) => {
      await g.wait();
      return { ready: true, shares: ['stale'] };
    };
    const pending = runDeviceLinkInvokeContext(
      { controllerDeviceId: 'desk', channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL },
      () => makeHandler(500)([]),
    );
    await g.entered;
    trigger();
    const outcome = assert.rejects(pending, expected);
    g.release();
    await outcome;
    assert.equal(lastSignal!.aborted, true);
    assert.throws(() => lastAssert!(), expected);
    assert.equal(accessListeners.size, 0);
    assert.equal(releasedListeners.size, 0);
    assert.equal(closeListeners.size, 0);
    assert.equal(offlineListeners.size, 0);
    assert.equal(statusListeners.size, 0);
    assert.equal(stopListeners.size, 0);
  };

  await runInvalidated(() => {
    for (const listener of accessListeners) listener({ deviceId: 'desk' });
  }, /PERMISSION_DENIED/);

  await runInvalidated(() => {
    for (const listener of closeListeners) listener('desk');
  }, /PERMISSION_DENIED/);

  await runInvalidated(() => {
    for (const listener of releasedListeners) listener('desk');
  }, /PERMISSION_DENIED/);

  await runInvalidated(() => {
    state.region = 'cn\0wss://cn.invalid';
  }, /PERMISSION_DENIED/);
  state.region = 'global\0wss://global.invalid';

  await runInvalidated(() => {
    state.authorized = false;
  }, /PERMISSION_DENIED/);
  state.authorized = true;

  await runInvalidated(() => {
    state.conn = { ...state.conn, peerLinkGeneration: state.conn.peerLinkGeneration + 1 };
  }, /PERMISSION_DENIED/);

  await runInvalidated(() => {
    timer.fire();
  }, /TIMEOUT/);

  await runInvalidated(() => {
    for (const stop of stopListeners) stop();
  }, /PERMISSION_DENIED/);
});

test('outbound catalog invoker and PeerCatalog adapter confine reads strictly to approved share catalogs and reject stale links, region/owner changes, late sends, and malformed replies', async () => {
  let current = true;
  let realm: 'cn' | 'global' | undefined = 'global';
  let regionScope = 'global\0wss://global.invalid';
  let ownerKey = 'cloud:owner-a';
  let ownerLifetime = 1;
  let holdGen = 0;
  let hostMap = new Map<string, string>([['share-a', 'peer-desk']]);
  let revAlive = true;
  let linkReady = true;
  let explicitlyClosed = false;
  let conn: ReceivedCatalogConnectionIdentity = {
    connection: {},
    connectionEpoch: 1,
    peerLinkGeneration: 1,
    closeEpoch: 0,
  };
  const closeListeners = new Set<(wirePeer: string) => void>();
  const accessListeners = new Set<(scope: RemoteControlAccessScope) => void>();
  const stopListeners = new Set<() => void>();
  let readCalls = 0;
  let nextReply: InvokeResultPayload = { ok: true, result: { providers: [{ id: 'anthropic' }] } };
  let readHook: ((read: Parameters<ReceivedCatalogOutboundPorts['invokeGuardedDeviceRead']>[0], requireLink?: () => void) => Promise<InvokeResultPayload>) | null = null;
  const manualTimer = makeManualTimer();

  const outboundPorts: ReceivedCatalogOutboundPorts = {
    current: () => current,
    canRegister: () => true,
    ownerScopeKey: () => ownerKey,
    ownerLifetime: () => ownerLifetime,
    authRealm: () => realm,
    readRegionScope: () => regionScope,
    profileHoldGeneration: () => holdGen,
    receivedShareHost: shareId => hostMap.get(shareId) ?? null,
    isLinkReady: () => linkReady,
    isOutboundExplicitlyClosed: () => explicitlyClosed,
    connectionIdentity: () => conn,
    readCloseEpoch: () => conn.closeEpoch,
    captureShareRevocation: () => ({
      stamp: 'stamp-1',
      assertCurrent() {
        if (!revAlive) throw createIpcError('PERMISSION_DENIED', 'revocation changed');
      },
    }),
    async invokeGuardedDeviceRead(read, requireLink) {
      readCalls += 1;
      if (readHook) return readHook(read, requireLink);
      read.assertCurrent();
      requireLink?.();
      return nextReply;
    },
    onAccessChanged: listener => { accessListeners.add(listener); return () => accessListeners.delete(listener); },
    onSharePeerClosed: listener => { closeListeners.add(listener); return () => closeListeners.delete(listener); },
    registerStop: (abort: () => void) => { stopListeners.add(abort); return () => stopListeners.delete(abort); },
    scheduleTimeout: (cb, ms) => manualTimer.schedule(cb, ms),
  };

  const invoke = createReceivedCatalogOutboundInvoker(outboundPorts);

  await assert.rejects(invoke('share:share-a', 'maker:send-message', []), /PERMISSION_DENIED/);
  await assert.rejects(invoke('share:share-a', 'maker:agent:status', ['codex']), /PERMISSION_DENIED/);
  await assert.rejects(invoke('peer-desk', RECEIVED_CATALOG_SHARE_CHANNEL, []), /PERMISSION_DENIED/);
  await assert.rejects(invoke(SHARE_A_PEER, RECEIVED_CATALOG_SHARE_CHANNEL, []), /PERMISSION_DENIED/);
  await assert.rejects(invoke('share:unknown', RECEIVED_CATALOG_SHARE_CHANNEL, []), /PERMISSION_DENIED/);
  await assert.rejects(invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [{ badKey: 1 }]), /INVALID_PARAMS/);
  await assert.rejects(invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [{}, {}]), /INVALID_PARAMS/);
  await assert.rejects(invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [{ includeCatalog: 'yes' }]), /INVALID_PARAMS/);
  await assert.rejects(invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [{ capabilities: [42] }]), /INVALID_PARAMS/);
  assert.equal(readCalls, 0);

  const ok = await invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [{ includeCatalog: true }]);
  assert.deepEqual(ok, nextReply);
  assert.equal(readCalls, 1);

  nextReply = { ok: true, result: { notProviders: true } };
  await assert.rejects(invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []), /INTERNAL/);
  nextReply = { ok: true, result: { providers: [] } };

  const g = gate();
  let wireInvoked = false;
  readHook = async (read, requireLink) => {
    await g.wait();
    read.assertCurrent();
    requireLink?.();
    wireInvoked = true;
    return nextReply;
  };
  let active = true;
  const lateSendPromise = invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, [], {
    preSend() {
      if (!active) throw createIpcError('PERMISSION_DENIED', 'query timed out');
    },
  });
  await g.entered;
  active = false;
  g.release();
  await assert.rejects(lateSendPromise, /PERMISSION_DENIED/);
  assert.equal(wireInvoked, false);

  const gTimeout = gate();
  const timedInvoke = createReceivedCatalogOutboundInvoker(outboundPorts, { timeoutMs: 200 });
  readHook = async (read, requireLink) => {
    await gTimeout.wait();
    read.assertCurrent();
    requireLink?.();
    wireInvoked = true;
    return nextReply;
  };
  const timeoutPromise = timedInvoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  await gTimeout.entered;
  manualTimer.fire();
  const timeoutAssert = assert.rejects(timeoutPromise, /TIMEOUT/);
  gTimeout.release();
  await timeoutAssert;
  assert.equal(wireInvoked, false);

  const gConn = gate();
  readHook = async (read, requireLink) => {
    await gConn.wait();
    read.assertCurrent();
    requireLink?.();
    return nextReply;
  };
  const staleConnPromise = invoke('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  await gConn.entered;
  conn = { ...conn, connectionEpoch: conn.connectionEpoch + 1 };
  gConn.release();
  await assert.rejects(staleConnPromise, /PERMISSION_DENIED/);
  readHook = null;

  const peerShare = makeShareRow('share-cn', { hostDeviceId: 'cn-desk', owner: { displayName: 'CN', avatarUrl: null, region: 'cn' } });
  let peerAlive = true;
  let peerSent = 0;
  const rawPeer = (overrides: Partial<PeerCatalog> = {}): PeerCatalog => ({
    region: 'cn',
    ownerKey,
    ownerLifetime,
    shares: [peerShare],
    async invoke(target, channel, _args, options) {
      options?.preSend?.();
      peerSent += 1;
      assert.equal(target, 'share:share-cn');
      assert.equal(channel, RECEIVED_CATALOG_SHARE_CHANNEL);
      return { ok: true, result: { providers: [{ id: 'anthropic', name: 'PeerClaude' }] } };
    },
    assertCurrent() {
      if (!peerAlive) throw createIpcError('PERMISSION_DENIED', 'peer stale');
    },
    ...overrides,
  });

  const adapterPorts = (extra: { signal?: AbortSignal; timeoutMs?: number } = {}) => ({
    current: () => current,
    canRegister: () => true,
    ownerScopeKey: () => ownerKey,
    ownerLifetime: () => ownerLifetime,
    authRealm: () => realm,
    readRegionScope: () => regionScope,
    profileHoldGeneration: () => holdGen,
    registerStop: (abort: () => void) => { stopListeners.add(abort); return () => stopListeners.delete(abort); },
    scheduleTimeout: (cb: () => void, ms: number) => manualTimer.schedule(cb, ms),
    ...extra,
  });

  assert.equal(adaptReceivedPeerCatalog(null, adapterPorts()), null);
  assert.equal(adaptReceivedPeerCatalog(rawPeer({ region: 'global' }), adapterPorts()), null);
  assert.equal(adaptReceivedPeerCatalog(rawPeer({ ownerKey: 'cloud:other' }), adapterPorts()), null);
  assert.equal(adaptReceivedPeerCatalog(rawPeer({ ownerLifetime: 999 }), adapterPorts()), null);
  assert.equal(adaptReceivedPeerCatalog(rawPeer({ shares: [makeShareRow('share-cn', { owner: { displayName: 'Wrong', avatarUrl: null, region: 'global' } })] }), adapterPorts()), null);
  assert.equal(adaptReceivedPeerCatalog(rawPeer({ shares: [peerShare, peerShare] }), adapterPorts()), null);

  const emptyAdapted = adaptReceivedPeerCatalog(rawPeer({ shares: [] }), adapterPorts());
  assert.ok(emptyAdapted);
  assert.equal(emptyAdapted.invoke, null);

  const adapted = adaptReceivedPeerCatalog(rawPeer(), adapterPorts());
  assert.ok(adapted && adapted.invoke);
  await assert.rejects(adapted.invoke('share:share-cn', 'maker:send-message', []), /PERMISSION_DENIED/);
  await assert.rejects(adapted.invoke('share:not-in-peer', RECEIVED_CATALOG_SHARE_CHANNEL, []), /PERMISSION_DENIED/);
  await assert.rejects(adapted.invoke('share:share-cn', RECEIVED_CATALOG_SHARE_CHANNEL, [{ extra: 1 }]), /INVALID_PARAMS/);
  assert.equal(peerSent, 0);

  const peerOk = await adapted.invoke('share:share-cn', RECEIVED_CATALOG_SHARE_CHANNEL, [{ includeCatalog: true }]);
  assert.deepEqual(peerOk, { ok: true, result: { providers: [{ id: 'anthropic', name: 'PeerClaude' }] } });
  assert.equal(peerSent, 1);

  realm = 'cn';
  assert.throws(() => adapted.assertCurrent(), /PERMISSION_DENIED/);
  await assert.rejects(adapted.invoke('share:share-cn', RECEIVED_CATALOG_SHARE_CHANNEL, []), /PERMISSION_DENIED/);
  realm = 'global';

  peerAlive = false;
  assert.throws(() => adapted.assertCurrent(), /PERMISSION_DENIED/);
  peerAlive = true;

  const badReplyPeer = adaptReceivedPeerCatalog(rawPeer({
    invoke: async () => ({ ok: true, result: 'not-an-object' }),
  }), adapterPorts());
  assert.ok(badReplyPeer?.invoke);
  await assert.rejects(badReplyPeer.invoke('share:share-cn', RECEIVED_CATALOG_SHARE_CHANNEL, []), /INTERNAL/);

  let peerMemberEpoch = 4;
  const crossRegionReplyGate = gate();
  const epochPeer = adaptReceivedPeerCatalog({
    ...rawPeer({
      invoke: async (_target, _channel, _args, options) => {
        options?.preSend?.();
        await crossRegionReplyGate.wait();
        return { ok: true, result: { providers: [{ id: 'anthropic', name: 'LateCrossRegion' }] } };
      },
    }),
    accessEpoch: (id: string) => {
      assert.equal(id, 'share-cn');
      return peerMemberEpoch;
    },
  }, adapterPorts());
  assert.ok(epochPeer?.invoke && epochPeer.accessEpoch);
  assert.equal(epochPeer.accessEpoch('share-cn'), 4);
  const crossRegionLate = epochPeer.invoke('share:share-cn', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  await crossRegionReplyGate.entered;
  peerMemberEpoch = 5;
  crossRegionReplyGate.release();
  await assert.rejects(crossRegionLate, /PERMISSION_DENIED/);

  assert.equal(hostMap.size, 1);
  assert.equal(revAlive, true);
  assert.equal(explicitlyClosed, false);
  assert.equal(linkReady, true);
  assert.equal(holdGen, 0);
  assert.equal(current, true);
});

test('real loopback positive path wires controller -> Host Device Link -> invokeReceivedCatalogs -> outbound guarded share catalog read and preserves #21426/#21593 ports', { timeout: 12_000 }, async context => {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-received-catalog-loopback-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const desktopSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await desktopSettings.writeDeviceLinkSetting('agentNetEnabled', false);
  await desktopSettings.writeDeviceLinkSetting('remoteControlEnabled', true);

  const relay = await startRelay(t);
  const sharePeer = await startSharePeer(t, relay.url, 'share-a');
  const evidence: { format: unknown; counts: Record<string, number> } = {
    format: DEVICE_LINK_REVOCATION_COUNTS_V1,
    counts: {},
  };
  const receivedHosts = new Map<string, string>([['share-a', 'peer-desk']]);
  let realm: 'cn' | 'global' = 'global';
  let wsUrl = relay.url;
  let holdGen = 0;
  let inboundArgCounts: number[] = [];
  let callbackGate: ReturnType<typeof gate> | null = null;
  let capturedSignal: AbortSignal | null = null;
  let capturedAssert: (() => void) | null = null;

  const noWrite = () => { assert.fail('Read-only received-catalog flow must never write'); };
  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'desktop',
    revocationEvidence: () => evidence.format === undefined ? undefined : { format: evidence.format, counts: { ...evidence.counts } },
    receivedShareHost: shareId => receivedHosts.get(shareId) ?? null,
    profileHoldGeneration: () => holdGen,
    authRealm: () => realm,
    getWsUrl: () => wsUrl,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    invokeReceivedCatalogs: async (...rawArgs: unknown[]) => {
      inboundArgCounts.push(rawArgs.length);
      const [args, assertAuthorized, signal] = rawArgs as [unknown[], () => void, AbortSignal];
      capturedSignal = signal;
      capturedAssert = assertAuthorized;
      assertAuthorized();
      if (callbackGate) await callbackGate.wait();
      assertAuthorized();
      const shareRow = makeShareRow('share-a', { hostDeviceId: 'peer-desk' });
      const invokeShare = hostRef.current!.createReceivedCatalogInvoke({ assertAuthorized, signal });
      const emptyPeer = hostRef.current!.adaptReceivedPeerCatalog({
        region: 'cn',
        ownerKey: activeOwnerScopeKey(),
        ownerLifetime: getDataOwnerLifetime(),
        shares: [],
        invoke: null,
        assertCurrent() {},
      }, { assertAuthorized, signal });
      assert.ok(emptyPeer);
      return receivedProviderCatalogs(args, {
        running: true,
        ready: true,
        shares: [shareRow],
        invoke: invokeShare,
        assertOwner() {
          assertAuthorized();
          emptyPeer.assertCurrent();
        },
        epoch: () => 1,
        find: id => (id === 'share-a' && receivedHosts.get('share-a') === 'peer-desk' ? shareRow : undefined),
      });
    },
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  hostRef.current = host;
  t.after(() => host.stop());

  await until(() => host.state().status === 'online');
  const trusted = captureDirIdentity(profile, { followSymlink: true }).kind === 'directory';
  const before = fingerprint(profile);

  assert.equal(typeof host.captureLocalSshAccess, 'function');
  assert.equal(typeof host.sshDeviceControlDisabled, 'function');
  assert.equal(typeof host.sshAccess, 'function');
  assert.equal(typeof host.sshAccessSignedOut, 'function');
  assert.equal(typeof host.invokeGuardedDeviceRead, 'function');
  assert.equal(typeof host.createReceivedCatalogInvoke, 'function');
  assert.equal(typeof host.adaptReceivedPeerCatalog, 'function');

  const controller = await startController(t, relay.url, 'desk');

  if (!trusted) {
    await assert.rejects(
      host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []),
      DeviceLinkRevocationError,
    );
    return;
  }

  const positive = await controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: true }],
  });
  assert.equal(positive.ok, true, JSON.stringify(positive));
  assert.deepEqual(inboundArgCounts, [3]);
  const payload = positive.result as { ready: boolean; shares: Array<{ shareId: string; catalog: { providers: Array<Record<string, unknown>> } }> };
  assert.equal(payload.ready, true);
  assert.equal(payload.shares.length, 1);
  assert.equal(payload.shares[0]!.shareId, 'share-a');
  assert.equal(payload.shares[0]!.catalog.providers[0]!.id, 'anthropic');
  assert.equal('subscriptionAccount' in payload.shares[0]!.catalog.providers[0]!, false);
  assert.equal(sharePeer.invoked.length, 1);
  assert.equal(sharePeer.invoked[0]!.channel, RECEIVED_CATALOG_SHARE_CHANNEL);

  const catalogReply = sharePeer.state.reply;
  const readInsights = host.createReceivedCatalogInvoke(undefined, 'insights');
  const insightsRequest = [{ version: 1, includeUsage: true }];
  sharePeer.state.reply = { ok: true, result: { version: 1 } };
  assert.deepEqual(await readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, insightsRequest), sharePeer.state.reply);
  assert.deepEqual([sharePeer.invoked.length, sharePeer.invoked[1]!.channel, sharePeer.invoked[1]!.args], [2, PROVIDER_SHARE_INSIGHTS_CHANNEL, insightsRequest]);
  await assert.rejects(host.createReceivedCatalogInvoke()('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, insightsRequest), /PERMISSION_DENIED/);
  for (const channel of [RECEIVED_CATALOG_SHARE_CHANNEL, 'maker:send-message']) {
    await assert.rejects(readInsights('share:share-a', channel, []), /PERMISSION_DENIED/);
  }
  for (const args of [[], [null], [{ version: 2, includeUsage: true }], [{ version: 1 }], [{ version: 1, includeUsage: true, extra: 1 }], [...insightsRequest, 1]]) {
    await assert.rejects(readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, args), /INVALID_PARAMS/);
  }
  receivedHosts.delete('share-a');
  await assert.rejects(readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, insightsRequest), /PERMISSION_DENIED/);
  receivedHosts.set('share-a', 'peer-desk');
  assert.equal(sharePeer.invoked.length, 2);
  const reshare = { version: 1, includeUsage: false, reshareKey: 'ab'.repeat(16) };
  for (const invalid of [{ ...reshare, includeUsage: true }, { ...reshare, reshareKey: 'not-a-key' }, { ...reshare, extra: true }]) {
    await assert.rejects(readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, [invalid]), /INVALID_PARAMS/);
  }
  assert.equal(sharePeer.invoked.length, 2);
  assert.deepEqual(await readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, [reshare]), sharePeer.state.reply);
  assert.deepEqual(sharePeer.invoked[2]!.args, [reshare]);
  sharePeer.state.hold = true;
  const revokedInsights = readInsights('share:share-a', PROVIDER_SHARE_INSIGHTS_CHANNEL, insightsRequest);
  await until(() => sharePeer.held.length === 1);
  receivedHosts.delete('share-a');
  sharePeer.finish();
  await assert.rejects(revokedInsights, /PERMISSION_DENIED/);
  receivedHosts.set('share-a', 'peer-desk');
  sharePeer.state.hold = false;
  sharePeer.state.reply = catalogReply;

  callbackGate = gate();
  const regionSwitchCall = controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: true }],
  });
  await callbackGate.entered;
  realm = 'cn';
  callbackGate.release();
  const regionRes = await regionSwitchCall;
  assert.equal(regionRes.ok, false);
  assert.equal(capturedSignal!.aborted, true);
  assert.throws(() => capturedAssert!(), /PERMISSION_DENIED/);
  realm = 'global';
  callbackGate = null;

  const closedPeers: string[] = [];
  t.after(host.onRemoteLinkClosed(peer => { closedPeers.push(peer); }));
  sharePeer.state.hold = true;
  const outboundShareRead = host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  await until(() => sharePeer.held.length === 1);
  relay.inject(SHARE_A_PEER, 'link-close', { reason: 'peer-closed' });
  await assert.rejects(outboundShareRead, /PERMISSION_DENIED|DEVICE_LINK_REVOCATION|ACCESS_REVOKED/);
  sharePeer.finish();
  await host.drainGuardedDeviceReads();
  assert.equal(closedPeers.includes(SHARE_A_PEER), false);
  sharePeer.state.hold = false;

  const shareCountBefore = sharePeer.invoked.length;
  receivedHosts.delete('share-a');
  await assert.rejects(
    host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []),
    /PERMISSION_DENIED/,
  );
  receivedHosts.set('share-a', 'peer-desk');
  evidence.format = undefined;
  await assert.rejects(
    host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []),
    DeviceLinkRevocationError,
  );
  evidence.format = DEVICE_LINK_REVOCATION_COUNTS_V1;
  assert.equal(sharePeer.invoked.length, shareCountBefore);

  sharePeer.state.hold = true;
  const midFlightRevoke = host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  await until(() => sharePeer.held.length === 1);
  evidence.counts = { '["share","share-a"]': 2 };
  sharePeer.finish();
  await assert.rejects(midFlightRevoke, DeviceLinkRevocationError);
  sharePeer.state.hold = false;
  assert.equal(sharePeer.invoked.length, shareCountBefore + 1);

  sharePeer.state.reply = { ok: true, result: { bogus: true } };
  await assert.rejects(
    host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []),
    /INTERNAL/,
  );
  sharePeer.state.reply = {
    ok: true,
    result: { providers: [{ id: 'anthropic', name: 'Claude', connected: true }] },
  };

  const repliesBeforeClose = relay.fromHost('invoke-result').length;
  callbackGate = gate();
  const linkCloseRejected = assert.rejects(controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: false }],
  }, 250));
  await callbackGate.entered;
  relay.inject('desk', 'link-close', { reason: 'peer-closed' });
  await until(() => capturedSignal!.aborted);
  callbackGate.release();
  await linkCloseRejected;
  assert.equal(capturedSignal!.aborted, true);
  assert.equal(
    relay.fromHost('invoke-result').slice(repliesBeforeClose).some(frame => (frame.payload as InvokeResultPayload | undefined)?.ok === true),
    false,
  );
  callbackGate = null;

  const controller2 = await startController(t, relay.url, 'other');
  const repliesBeforeBoundary = relay.fromHost('invoke-result').length;
  callbackGate = gate();
  const boundaryCall = controller2.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: false }],
  }, 250).catch(() => ({ ok: false as const }));
  await callbackGate.entered;
  const endBoundary = beginAppSessionBoundary();
  try {
    callbackGate.release();
    const boundaryOutcome = await boundaryCall;
    assert.equal(boundaryOutcome.ok, false);
    await until(() => capturedSignal!.aborted);
    assert.equal(
      relay.fromHost('invoke-result').slice(repliesBeforeBoundary).some(frame => (frame.payload as InvokeResultPayload | undefined)?.ok === true),
      false,
    );
  } finally {
    endBoundary();
  }
  callbackGate = null;

  await host.drainGuardedDeviceReads();
  await nextTurn();
  assert.equal(fingerprint(profile), before);
});

test('real loopback standalone Host enforces receivedCatalogTimeoutMs, blocks late outbound sends after timeout, and enforces host-owned disabledControlDeviceIds revocation', { timeout: 12_000 }, async context => {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-received-catalog-standalone-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const relay = await startRelay(t);
  const sharePeer = await startSharePeer(t, relay.url, 'share-a');
  const receivedHosts = new Map<string, string>([['share-a', 'peer-desk']]);
  const cbGate = gate();
  let lateSendError: unknown = null;
  let capturedSignal: AbortSignal | null = null;
  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };

  const noWrite = () => { assert.fail('unexpected write'); };
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'host',
    receivedShareHost: shareId => receivedHosts.get(shareId) ?? null,
    authRealm: () => 'global',
    receivedCatalogTimeoutMs: 1,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    invokeReceivedCatalogs: async (_args, assertAuthorized, signal) => {
      capturedSignal = signal;
      await cbGate.wait();
      try {
        await hostRef.current!.createReceivedCatalogInvoke({ assertAuthorized, signal })(
          'share:share-a',
          RECEIVED_CATALOG_SHARE_CHANNEL,
          [],
        );
      } catch (error) {
        lateSendError = error;
      }
      return { ready: true, shares: [] };
    },
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  hostRef.current = host;
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  const controller = await startController(t, relay.url, 'desk');
  const timedCall = controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: true }],
  });
  await cbGate.entered;
  await until(() => capturedSignal!.aborted);
  const timedRes = await timedCall;
  assert.equal(timedRes.ok, false);
  assert.match(timedRes.error?.message ?? '', /TIMEOUT/);

  cbGate.release();
  await until(() => lateSendError !== null);
  assert.match(String(lateSendError), /TIMEOUT/);
  assert.equal(sharePeer.invoked.length, 0);

  const okDirect = await host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []);
  assert.equal(okDirect.ok, true);
  assert.equal(sharePeer.invoked.length, 1);

  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await settingsStore.writeDeviceLinkSetting('disabledControlDeviceIds', ['share:share-a']);
  await assert.rejects(
    host.createReceivedCatalogInvoke()('share:share-a', RECEIVED_CATALOG_SHARE_CHANNEL, []),
    /PERMISSION_DENIED/,
  );
  assert.equal(sharePeer.invoked.length, 1);

  await host.revoke('desk');
  await until(() => host.state().controllers.length === 0);
});

test('real loopback standalone Host revokes mid-flight inbound controller signal on host.revoke and leaves received-catalogs unregistered when callback is omitted', { timeout: 12_000 }, async context => {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-received-catalog-revoke-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const relay = await startRelay(t);
  const cbGate = gate();
  let capturedSignal: AbortSignal | null = null;

  const noWrite = () => { assert.fail('unexpected write'); };
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'host',
    authRealm: () => 'global',
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    invokeReceivedCatalogs: async (_args, _assertAuthorized, signal) => {
      capturedSignal = signal;
      await cbGate.wait();
      return { ready: true, shares: [] };
    },
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  const controller = await startController(t, relay.url, 'desk');
  const repliesBefore = relay.fromHost('invoke-result').length;
  const call = controller.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: false }],
  }, 250).catch(() => ({ ok: false as const }));
  await cbGate.entered;
  await host.revoke('desk');
  await until(() => capturedSignal!.aborted);
  cbGate.release();
  const outcome = await call;
  assert.equal(outcome.ok, false);
  assert.equal(
    relay.fromHost('invoke-result').slice(repliesBefore).some(frame => (frame.payload as InvokeResultPayload | undefined)?.ok === true),
    false,
  );
  await host.stop();

  const profileUnwired = fs.mkdtempSync(path.join(os.tmpdir(), 'host-received-catalog-unwired-'));
  t.after(() => fs.rmSync(profileUnwired, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profileUnwired, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  const relay2 = await startRelay(t);
  const unwired = createHostDeviceLink({
    profileDir: profileUnwired,
    worktree: createHostWorktreeLifecycle(profileUnwired),
    version: 'fixture',
    settingsAuthority: 'host',
    getWsUrl: () => relay2.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(() => unwired.stop());
  await unwired.setEnabled(true);
  await until(() => unwired.state().status === 'online');
  const controllerUnwired = await startController(t, relay2.url, 'desk');
  const unwiredRes = await controllerUnwired.invoke('host', {
    channel: PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
    args: [{ includeCatalog: false }],
  });
  assert.equal(unwiredRes.ok, false);
});
