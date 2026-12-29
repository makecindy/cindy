import '../boot-settings.ts';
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
  DeviceLinkError,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderSharePeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkOpenPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import WebSocket, { WebSocketServer } from 'ws';

import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import type { ProviderShareGuestInvoke } from '../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  PROVIDER_SHARE_INSIGHTS_CHANNEL,
  type ProviderShareInsights,
} from '../../../desktop/src/shared/providerShareInsights.js';
import {
  createHostCrossRegionLiveCore,
  type HostCrossRegionLiveCore,
} from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import {
  createCrossRegionShareInsightsInvoke,
  createRoutedShareInsightsInvoke,
} from '../agent/wave4/providerShareCrossRegionInsightsCore.js';
import { createProviderShareGuestReadLocal } from '../agent/wave4/providerShareGuestReadLocalCore.js';
import type { HostReceivedShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  createHostCrossRegionShareInsightsInvoke,
  HOST_CROSS_REGION_SHARE_INSIGHTS_NOTES,
} from './provider-share-cross-region-insights.js';

const CROSS_SHARE_ID = 'share-cn-insights-1';
const CROSS_HOST_A = 'owner-cn-mac-a';
const CROSS_HOST_B = 'owner-cn-mac-b';
const SAME_SHARE_ID = 'share-global-same-1';
const PEER_A = providerShareHostPeer(CROSS_SHARE_ID, CROSS_HOST_A);

function makeCrossShare(hostDeviceId = CROSS_HOST_A, status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived {
  return {
    ...crossRegionParityShare(CROSS_SHARE_ID, 'cn'),
    hostDeviceId,
    status,
  };
}

function makeInsightsPayload(includeUsage: boolean, remainingPercent = 77): ProviderShareInsights {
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
        windows: [{ kind: 'session', label: null, remainingPercent, resetsAt: null, windowMinutes: 300 }],
        balance: null,
      }],
    },
    usage: includeUsage
      ? { todayKey: '2026-12-25', coverageStart: '2026-12-01', parties: [] }
      : null,
  };
}

async function until(cond: () => boolean, label = 'loopback condition'): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!cond()) {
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
      target: { role: 'guest', memberId: 'member-cn-1' },
      source: { role: 'host' },
    },
  };
}

async function startCrossRelay(t: ReturnType<typeof lifoCleanup>) {
  const sockets = new Map<string, WebSocket>();
  let activeCredential = 'C'.repeat(43);
  let guestConnections = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const auth = request.headers.authorization ?? '';
    const guestCred = /^ProviderShareGuest\s+(.+)$/.exec(auth)?.[1];
    const ownerPeer = /^Bearer owner-(.+)$/.exec(auth)?.[1];
    if (guestCred) {
      if (guestCred !== activeCredential) {
        socket.close(4401, 'credential revoked');
        return;
      }
      guestConnections++;
      sockets.set('guest', socket);
      socket.on('close', () => {
        if (sockets.get('guest') === socket) sockets.delete('guest');
      });
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as Envelope;
        if (frame.kind === 'hello') {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: 'guest',
              userId: 'synthetic-guest',
              capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
            },
          }));
        } else if (frame.kind === 'ping') {
          socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        } else if (frame.dst) {
          const scope = frame.providerShare as { shareId: string } | undefined;
          if (scope) {
            sockets
              .get(providerShareHostPeer(scope.shareId, frame.dst))
              ?.send(JSON.stringify({ ...frame, providerShare: undefined, src: 'guest' }));
          }
        }
      });
      return;
    }
    if (ownerPeer) {
      sockets.set(ownerPeer, socket);
      socket.on('close', () => {
        if (sockets.get(ownerPeer) === socket) sockets.delete(ownerPeer);
      });
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as Envelope;
        if (frame.kind === 'hello') {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: ownerPeer,
              userId: 'synthetic-owner',
              capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
            },
          }));
        } else if (frame.kind === 'ping') {
          socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        } else if (frame.dst) {
          sockets.get(frame.dst)?.send(JSON.stringify(scopedToGuest(ownerPeer, frame)));
        }
      });
      return;
    }
    socket.close(1008);
  });
  await once(wss, 'listening');
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    get guestConnections() { return guestConnections; },
    setActiveCredential(next: string) { activeCredential = next; },
    kickGuest4401() {
      const sock = sockets.get('guest');
      if (sock) sock.close(4401, 'kicked');
    },
  };
}

async function startOwnerPeer(t: ReturnType<typeof lifoCleanup>, url: string, peerId: string, name: string) {
  const linkOpens: LinkOpenPayload[] = [];
  const invokes: InvokePayload[] = [];
  const heldOpens: Envelope[] = [];
  const heldInvokes: Envelope[] = [];
  let holdOpens = false;
  let holdInvokes = false;
  let remainingPercent = 77;
  const client = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => `owner-${peerId}`,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const acceptOpen = (frame: Envelope) => {
    client.sendLinkAccept(frame.src!, frame.id!, {
      appVersion: 'fixture',
      allowlistHash: 'fixture',
      capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
    });
  };
  const answerInvoke = (frame: Envelope) => {
    const payload = frame.payload as InvokePayload;
    if (payload.channel !== PROVIDER_SHARE_INSIGHTS_CHANNEL) {
      client.sendInvokeResult(frame.src!, frame.id!, {
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: payload.channel },
      });
      return;
    }
    const req = (payload.args?.[0] ?? {}) as { includeUsage?: boolean };
    client.sendInvokeResult(frame.src!, frame.id!, {
      ok: true,
      result: makeInsightsPayload(Boolean(req.includeUsage), remainingPercent),
    });
  };
  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      linkOpens.push(frame.payload as LinkOpenPayload);
      if (holdOpens) heldOpens.push(frame);
      else acceptOpen(frame);
      return;
    }
    if (frame.kind === 'invoke') {
      invokes.push(frame.payload as InvokePayload);
      if (holdInvokes) heldInvokes.push(frame);
      else answerInvoke(frame);
    }
  });
  t.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(5_000);
  return {
    client,
    linkOpens,
    invokes,
    setHoldOpens(value: boolean) { holdOpens = value; },
    setHoldInvokes(value: boolean) { holdInvokes = value; },
    setRemainingPercent(value: number) { remainingPercent = value; },
    heldOpenCount: () => heldOpens.length,
    heldInvokeCount: () => heldInvokes.length,
    releaseOpen() {
      const frame = heldOpens.shift();
      if (frame) acceptOpen(frame);
    },
    releaseInvoke() {
      const frame = heldInvokes.shift();
      if (frame) answerInvoke(frame);
    },
  };
}

async function setupCrossHarness(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd5-cross-insights-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const relay = await startCrossRelay(t);
  const ownerA = await startOwnerPeer(t, relay.url, PEER_A, CROSS_HOST_A);

  let credSeq = 1;
  let currentCredential = 'C'.repeat(43);
  relay.setActiveCredential(currentCredential);
  let shares: ProviderShareReceived[] = [makeCrossShare(CROSS_HOST_A, 'active')];
  let liveRunning = true;
  let writable = true;
  let ownerScope = 'cloud:guest-user:1';
  let holdGen = 1;
  const scopeListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();
  let sessionRequests = 0;

  const live: HostCrossRegionLiveCore = createHostCrossRegionLiveCore({
    account: () => 'global:guest-user',
    epoch: () => ownerScope,
    peerRegion: () => 'cn',
    isWritable: () => writable,
    assertWritable: () => { if (!writable) throw createIpcError('PRECONDITION_FAILED', 'profile held'); },
    onInvalidated: listener => {
      scopeListeners.add(listener);
      return () => scopeListeners.delete(listener);
    },
    peerBase: async () => 'https://link.cn.invalid',
    peerRequest: async (_base, reqPath) => {
      if (reqPath === '/session') {
        sessionRequests++;
        currentCredential = `C${credSeq++}`.padEnd(43, 'X');
        relay.setActiveCredential(currentCredential);
        return {
          shares,
          credential: shares.length > 0 ? currentCredential : null,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          directoryReadSupported: true,
        };
      }
      if (reqPath === '/directory') {
        return { shares };
      }
      return {};
    },
    identityCard: async () => 'card-synthetic',
    device: () => ({ id: 'guest', name: 'Guest Host', platform: 'darwin' }),
    appVersion: () => '1.0.0',
    sha256Hex: value => createHash('sha256').update(value).digest('hex'),
    markerFile: dir => (dir ? path.join(dir, 'cross-region-marker.json') : null),
    createWebSocket: (_target, headers) => new WebSocket(relay.url, { headers }) as never,
    timings: {
      onlineWaitMs: 4_000,
      failureBackoffBaseMs: 25,
      failureBackoffMaxMs: 100,
    },
  });
  t.after(() => live.guestCrossRegion.stop());

  live.guestCrossRegion.start(
    { changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} },
    { userDataDir: tmp },
  );
  await live.refresh('cn');
  await until(() => live.hasShare(CROSS_SHARE_ID) && live.activeClientCount() === 1, 'cross-region share loaded');
  await until(
    () => Boolean(live.inspectExecutorPeer(PEER_A)?.credentialUsable),
    'cross-region socket credential usable',
  );

  const insightsAssembly = createHostCrossRegionShareInsightsInvoke({
    live,
    current: () => liveRunning,
    assertWritable: () => { if (!writable) throw createIpcError('PRECONDITION_FAILED', 'profile held'); },
    ownerScopeKey: () => ownerScope,
    holdGeneration: () => holdGen,
    isSameRegionShare: id => id === SAME_SHARE_ID,
    timeoutMs: 8_000,
    extraChanges: [
      listener => {
        extraListeners.add(listener);
        return () => extraListeners.delete(listener);
      },
    ],
  });

  const sameRegionCalls: Array<{ peer: string; channel: string; args: unknown[] }> = [];
  const sameRegionInvoke: ProviderShareGuestInvoke = async (peer, channel, args, options) => {
    options?.preSend?.();
    sameRegionCalls.push({ peer, channel, args });
    if (peer !== `share:${SAME_SHARE_ID}`) {
      throw createIpcError('PERMISSION_DENIED', 'Approved received share host is required');
    }
    const req = (args[0] ?? {}) as { includeUsage?: boolean };
    return { ok: true, result: makeInsightsPayload(Boolean(req.includeUsage), 55) };
  };
  const routedInvoke = insightsAssembly.routed(() => sameRegionInvoke);

  const notifyExtra = () => {
    for (const listener of [...extraListeners]) listener();
  };

  return {
    relay,
    ownerA,
    live,
    insightsAssembly,
    routedInvoke,
    sameRegionCalls,
    get sessionRequests() { return sessionRequests; },
    async updateShares(next: ProviderShareReceived[]) {
      shares = next;
      await live.refresh('cn');
      notifyExtra();
    },
    setWritable(value: boolean) {
      writable = value;
      holdGen++;
      notifyExtra();
    },
    setOwnerScope(next: string) {
      ownerScope = next;
      for (const listener of [...scopeListeners]) listener();
      notifyExtra();
    },
    setRunning(value: boolean) {
      liveRunning = value;
      notifyExtra();
    },
  };
}

test('cross-region insights reads quota and usage over the existing cross-region live link and routes same-region vs cross-region without fallback', { timeout: 60_000 }, async t => {
  const h = await setupCrossHarness(t);
  const connectionsBefore = h.relay.guestConnections;

  const receivedAccess: HostReceivedShareAccess = {
    list: () => [
      makeCrossShare(CROSS_HOST_A, 'active'),
      { ...makeCrossShare('same-mac', 'active'), shareId: SAME_SHARE_ID, owner: { displayName: 'Owner', avatarUrl: null, region: 'global' } },
    ],
    accessEpoch: () => 1,
    state: () => 'confirmed',
    removed: () => false,
    requests: () => ({
      notifies: () => false,
      session: () => { throw new Error('unused'); },
      refresh: async () => {},
      refreshAfterCurrent: async () => {},
      find: id => id === CROSS_SHARE_ID
        ? makeCrossShare(CROSS_HOST_A, 'active')
        : id === SAME_SHARE_ID
          ? { ...makeCrossShare('same-mac', 'active'), shareId: SAME_SHARE_ID, owner: { displayName: 'Owner', avatarUrl: null, region: 'global' } }
          : null,
      directoryRegion: s => s.owner.region,
    }),
    snapshot: () => { throw new Error('unused'); },
    reads: () => ({
      changeSequence: () => 0,
      resolveWhenReady: async id => id,
    }),
  };
  const sameRegionOnlyReads = createProviderShareGuestReadLocal({
    receivedShares: () => receivedAccess,
    invokeShare: () => async (peer, channel, args, opts) => {
      opts?.preSend?.();
      if (peer === `share:${CROSS_SHARE_ID}`) throw createIpcError('PERMISSION_DENIED', 'same-region only');
      const req = (args[0] ?? {}) as { includeUsage?: boolean };
      return { ok: true, result: makeInsightsPayload(Boolean(req.includeUsage), 55) };
    },
    writable: () => {},
    assertCurrent: () => {},
  });
  const docReg = { owner: { dataOwnerId: 'guest-user', ownerGeneration: 1 }, windowId: 1, documentId: 'doc-1' } as never;
  const scope = { signal: AbortSignal.timeout(10_000), assertCurrent: () => {} } as never;

  await assert.rejects(
    sameRegionOnlyReads(docReg, 'insights')!.prepare({ action: 'insights', shareId: CROSS_SHARE_ID, includeUsage: false }, scope),
    /PERMISSION_DENIED/,
  );

  const routedReads = createProviderShareGuestReadLocal({
    receivedShares: () => receivedAccess,
    invokeShare: () => h.routedInvoke,
    writable: () => {},
    assertCurrent: () => {},
  });

  const crossQuotaOnly = await routedReads(docReg, 'insights')!.prepare(
    { action: 'insights', shareId: CROSS_SHARE_ID, includeUsage: false },
    scope,
  );
  assert.ok('result' in crossQuotaOnly);
  const quotaOnlyResult = crossQuotaOnly.result as ProviderShareInsights;
  assert.equal(quotaOnlyResult.status.quota, 'ready');
  assert.equal(quotaOnlyResult.status.usage, 'not-requested');
  assert.equal(quotaOnlyResult.quota?.accounts[0]?.windows[0]?.remainingPercent, 77);

  h.ownerA.setRemainingPercent(64);
  const crossWithUsage = await routedReads(docReg, 'insights')!.prepare(
    { action: 'insights', shareId: CROSS_SHARE_ID, includeUsage: true },
    scope,
  );
  assert.ok('result' in crossWithUsage);
  const withUsageResult = crossWithUsage.result as ProviderShareInsights;
  assert.equal(withUsageResult.status.usage, 'ready');
  assert.equal(withUsageResult.quota?.accounts[0]?.windows[0]?.remainingPercent, 64);
  assert.equal(h.ownerA.linkOpens.length, 1);
  assert.equal(h.ownerA.invokes.length, 2);
  assert.equal(h.relay.guestConnections, connectionsBefore);
  assert.equal(h.sameRegionCalls.length, 0);

  const reshare = { version: 1, includeUsage: false, reshareKey: 'ab'.repeat(16) };
  const relayed = await h.routedInvoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [reshare]);
  assert.equal(relayed.ok, true);
  assert.deepEqual(h.ownerA.invokes[2]!.args, [reshare]);

  const sameResult = await routedReads(docReg, 'insights')!.prepare(
    { action: 'insights', shareId: SAME_SHARE_ID, includeUsage: false },
    scope,
  );
  assert.ok('result' in sameResult);
  assert.equal((sameResult.result as ProviderShareInsights).quota?.accounts[0]?.windows[0]?.remainingPercent, 55);
  assert.equal(h.sameRegionCalls.length, 1);

  h.setWritable(false);
  await assert.rejects(
    h.routedInvoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]),
    /PERMISSION_DENIED|PRECONDITION_FAILED/,
  );
  assert.equal(h.sameRegionCalls.length, 1);

  h.setWritable(true);
  h.live.guestCrossRegion.stop();
  await assert.rejects(
    h.routedInvoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.sameRegionCalls.length, 1);
  const sameAfterCrossStop = await h.routedInvoke(
    `share:${SAME_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: false }],
  );
  assert.equal(sameAfterCrossStop.ok, true);
  assert.equal(h.sameRegionCalls.length, 2);
});

test('strictly rejects non-insights channels, malformed args, and same-region shares with zero wire frames', { timeout: 30_000 }, async t => {
  const h = await setupCrossHarness(t);
  await assert.rejects(
    h.insightsAssembly.invoke(`share:${CROSS_SHARE_ID}`, 'maker:provider:list', [{}]),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    h.insightsAssembly.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 2, includeUsage: false }]),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    h.insightsAssembly.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false, extra: true }]),
    /INVALID_PARAMS/,
  );
  for (const invalid of [
    { version: 1, includeUsage: true, reshareKey: 'ab'.repeat(16) },
    { version: 1, includeUsage: false, reshareKey: 'AB'.repeat(16) },
  ]) {
    await assert.rejects(h.insightsAssembly.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [invalid]), /INVALID_PARAMS/);
  }
  await assert.rejects(
    h.insightsAssembly.invoke(`share:${SAME_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.ownerA.linkOpens.length, 0);
  assert.equal(h.ownerA.invokes.length, 0);
});

test('concurrent cold-start insights share a single link-open and isolate one caller preSend refusal from another valid caller', { timeout: 60_000 }, async t => {
  const h = await setupCrossHarness(t);
  h.ownerA.setHoldOpens(true);
  let failFirst = false;

  const first = h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: false }],
    { preSend: () => { if (failFirst) throw createIpcError('PERMISSION_DENIED', 'first caller cancelled'); } },
  );
  void first.catch(() => undefined);
  await until(() => h.ownerA.heldOpenCount() === 1, 'first insights opened link');

  const second = h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: true }],
  );

  failFirst = true;
  h.ownerA.setHoldOpens(false);
  h.ownerA.releaseOpen();

  await assert.rejects(first, /PERMISSION_DENIED/);
  const secondResult = await second;
  assert.equal(secondResult.ok, true);
  assert.equal(h.ownerA.linkOpens.length, 1);
  assert.equal(h.ownerA.invokes.length, 1);
});

test('non-guard waitUntilOnline timeout propagates once without infinite retry', { timeout: 15_000 }, async t => {
  let renewAttempts = 0;
  const fakeClient = {
    start() {},
    stop() {},
    getStatus: () => 'connecting',
    onFrame: () => () => {},
    onPeerStreamAccepted: () => () => {},
    isLinkReady: () => false,
    needsLinkRecovery: () => true,
    hasOfflineDirectPath: () => false,
    waitUntilOnline: async () => { throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'); },
    openLink: async () => ({ accepted: true }),
    invoke: async () => ({ ok: true as const, result: makeInsightsPayload(false) }),
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    isOutboundExplicitlyClosed: () => false,
    onStatusChange: () => () => {},
  };
  const port = createCrossRegionShareInsightsInvoke({
    session: {
      hasShare: id => id === CROSS_SHARE_ID,
      inspectExecutorPeer: peerKey => ({
        peerKey,
        shareId: CROSS_SHARE_ID,
        hostDeviceId: CROSS_HOST_A,
        permissionEpoch: 1,
        credentialGeneration: 1,
        credentialUsable: false,
        client: fakeClient,
      }),
    },
    invokePorts: {
      isCrossRegionShare: id => id === CROSS_SHARE_ID,
      crossRegionInvoke: async () => ({ ok: true, result: makeInsightsPayload(false) }),
      renewCrossRegionProviderShareLink: async () => {
        renewAttempts++;
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out waiting for socket');
      },
    },
    current: () => true,
    assertWritable: () => {},
    ownerScopeKey: () => 'cloud:u1:1',
    holdGeneration: () => 1,
  });

  await assert.rejects(
    port.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]),
    /INVOKE_TIMEOUT|timed out/,
  );
  assert.equal(renewAttempts, 1);
});

test('4401 credential kick mid-flight drops late reply without resending on old credential, and next call succeeds after renewal', { timeout: 60_000 }, async t => {
  const h = await setupCrossHarness(t);
  const warm = await h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: false }],
  );
  assert.equal(warm.ok, true);

  h.ownerA.setHoldInvokes(true);
  const pending = h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: true }],
  );
  void pending.catch(() => undefined);
  await until(() => h.ownerA.heldInvokeCount() === 1, 'insights held on ownerA');

  const genBefore = h.live.inspectExecutorPeer(PEER_A)!.credentialGeneration;
  h.relay.kickGuest4401();

  await assert.rejects(pending, /PERMISSION_DENIED|ACCESS_REVOKED|closed|lost|changed|aborted/i);
  h.ownerA.setHoldInvokes(false);
  h.ownerA.releaseInvoke();

  await until(
    () => {
      const inspected = h.live.inspectExecutorPeer(PEER_A);
      return Boolean(inspected && inspected.credentialGeneration > genBefore && inspected.credentialUsable);
    },
    'renewed cross-region credential usable',
  );

  const afterRenew = await h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: true }],
  );
  assert.equal(afterRenew.ok, true);
});

test('hold, revocation, host swap, account switch, and stop fail closed and drop late insights replies', { timeout: 90_000 }, async t => {
  const cases: Array<[string, (h: Awaited<ReturnType<typeof setupCrossHarness>>) => Promise<void> | void]> = [
    ['hold', h => { h.setWritable(false); }],
    ['revoked share', async h => { await h.updateShares([]); }],
    ['host device swap', async h => { await h.updateShares([makeCrossShare(CROSS_HOST_B, 'active')]); }],
    ['account switch', h => { h.setOwnerScope('cloud:other-user:2'); }],
    ['session stop', h => { h.setRunning(false); }],
  ];
  for (const [label, mutate] of cases) {
    await t.test(label, async sub => {
      const h = await setupCrossHarness(sub);
      const warm = await h.insightsAssembly.invoke(
        `share:${CROSS_SHARE_ID}`,
        PROVIDER_SHARE_INSIGHTS_CHANNEL,
        [{ version: 1, includeUsage: false }],
      );
      assert.equal(warm.ok, true);

      h.ownerA.setHoldInvokes(true);
      const inflight = h.insightsAssembly.invoke(
        `share:${CROSS_SHARE_ID}`,
        PROVIDER_SHARE_INSIGHTS_CHANNEL,
        [{ version: 1, includeUsage: true }],
      );
      void inflight.catch(() => undefined);
      await until(() => h.ownerA.heldInvokeCount() === 1, `${label}: invoke held`);

      const countBefore = h.ownerA.invokes.length;
      await mutate(h);
      h.ownerA.setHoldInvokes(false);
      h.ownerA.releaseInvoke();

      await assert.rejects(inflight, /PERMISSION_DENIED|PRECONDITION_FAILED|ACCESS_REVOKED|changed|aborted|unavailable/i);
      assert.equal(h.ownerA.invokes.length, countBefore);
    });
  }
});

test('synchronous preWait failure aborts opening cleanly without unhandledRejection and partitioned opening isolates credential generations', { timeout: 15_000 }, async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });

  let ready = false;
  let credGen = 1;
  let renewCalls = 0;
  let releaseFirstRenew!: (err: Error) => void;
  const firstRenew = new Promise<void>((_resolve, reject) => { releaseFirstRenew = reject; });
  let firstAbortSignal: AbortSignal | undefined;

  const makeClient = () => ({
    start() {},
    stop() {},
    getStatus: () => 'online',
    onFrame: () => () => {},
    onPeerStreamAccepted: () => () => {},
    isLinkReady: () => ready,
    needsLinkRecovery: () => !ready,
    hasOfflineDirectPath: () => false,
    waitUntilOnline: async () => {},
    openLink: async () => ({ accepted: true }),
    invoke: async () => ({ ok: true as const, result: makeInsightsPayload(false) }),
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    isOutboundExplicitlyClosed: () => false,
    onStatusChange: () => () => {},
  });
  const client = makeClient();

  const port = createCrossRegionShareInsightsInvoke({
    session: {
      hasShare: id => id === CROSS_SHARE_ID,
      inspectExecutorPeer: peerKey => ({
        peerKey,
        shareId: CROSS_SHARE_ID,
        hostDeviceId: CROSS_HOST_A,
        permissionEpoch: 1,
        credentialGeneration: credGen,
        credentialUsable: ready,
        client,
      }),
    },
    invokePorts: {
      isCrossRegionShare: id => id === CROSS_SHARE_ID,
      crossRegionInvoke: async () => ({ ok: true, result: makeInsightsPayload(false) }),
      renewCrossRegionProviderShareLink: async (_peer, options) => {
        renewCalls++;
        if (renewCalls === 1) {
          options?.preWait?.();
          return;
        }
        if (renewCalls === 2) {
          firstAbortSignal = options?.signal;
          await firstRenew;
          return;
        }
        ready = true;
      },
    },
    current: () => true,
    assertWritable: () => {},
    ownerScopeKey: () => 'cloud:u1:1',
    holdGeneration: () => 1,
  });

  let preSendCalls = 0;
  await assert.rejects(
    port.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }], {
      preSend: () => {
        preSendCalls++;
        if (preSendCalls >= 4) throw createIpcError('PERMISSION_DENIED', 'sync preWait refusal');
      },
    }),
    /PERMISSION_DENIED/,
  );
  await nextTurn();
  assert.equal(unhandled.length, 0);

  const staleCall = port.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]);
  void staleCall.catch(() => undefined);
  await nextTurn();
  assert.ok(firstAbortSignal);

  credGen = 2;
  const freshCall = port.invoke(`share:${CROSS_SHARE_ID}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]);
  const freshResult = await freshCall;
  assert.equal(freshResult.ok, true);
  assert.equal(renewCalls, 3);

  releaseFirstRenew(new DeviceLinkError('ACCESS_REVOKED', 'stale credential generation'));
  await assert.rejects(staleCall, (err: unknown) => err instanceof DeviceLinkError && err.code === 'ACCESS_REVOKED');
  await nextTurn();
  assert.equal(unhandled.length, 0);
});

test('assembly notes stay dormant and consecutive insights reads are never cached or replayed', { timeout: 30_000 }, async t => {
  assert.ok(HOST_CROSS_REGION_SHARE_INSIGHTS_NOTES.dormant.length > 0);
  const h = await setupCrossHarness(t);
  h.ownerA.setRemainingPercent(91);
  const first = await h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: false }],
  );
  assert.equal(first.ok, true);
  assert.equal((first.result as ProviderShareInsights).quota?.accounts[0]?.windows[0]?.remainingPercent, 91);

  h.ownerA.setRemainingPercent(42);
  const second = await h.insightsAssembly.invoke(
    `share:${CROSS_SHARE_ID}`,
    PROVIDER_SHARE_INSIGHTS_CHANNEL,
    [{ version: 1, includeUsage: false }],
  );
  assert.equal(second.ok, true);
  assert.equal((second.result as ProviderShareInsights).quota?.accounts[0]?.windows[0]?.remainingPercent, 42);
  assert.equal(h.ownerA.invokes.length, 2);
});
