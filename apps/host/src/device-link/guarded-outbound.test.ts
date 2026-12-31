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
  DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, LINK_OPEN_LOST,
  PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, type Envelope, type InvokePayload,
} from '@cindy/device-link';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1, DeviceLinkRevocationError, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';
import WebSocket, { WebSocketServer } from 'ws';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostService } from '../service.mjs';
import { captureDirIdentity } from './fsDomainKey.ts';

const OWNER = 'synthetic-outbound-owner';
const CATALOG = { providers: [] };
const SHARE_A = providerShareHostPeer('share-a', 'desk');
const SHARE_B = providerShareHostPeer('share-b', 'desk');
const IDENTITIES: Record<string, string> = {
  host: 'host', desk: 'desk', old: 'old', odd: 'odd', next: 'next', ready: 'ready', plain: 'plain', d1: 'd1', d2: 'd2', d3: 'd3', d4: 'd4',
  'share-a': SHARE_A, 'share-b': SHARE_B, 'share-c': providerShareHostPeer('share-c', 'desk'),
  guest: providerShareGuestPeer('share-a', 'member', 'desk'),
};
const ACCEPT_CAPS: Record<string, unknown> = {
  plain: [],
  old: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  odd: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, { name: DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1 }],
  next: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, 'agent-status-binary-only-v2'],
};

function fingerprint(dir: string) {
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

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { entered: entered.promise, release: release.resolve, async wait() { entered.resolve(); await release.promise; } };
}

async function until(read: () => boolean) {
  const deadline = Date.now() + 4_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for the loopback state');
    await nextTurn();
  }
}

function startRequest() {
  const abort = new AbortController();
  let authorized = true;
  return {
    revoke: () => { authorized = false; },
    guard: { signal: abort.signal, assertCurrent: () => { if (!authorized) throw new Error('Test authorization revoked'); } },
  };
}

function scopedFrame(src: string, frame: Envelope) {
  const peer = parseProviderSharePeer(src)!;
  return { ...frame, src: peer.deviceId, providerShare: { shareId: peer.shareId, target: { role: 'guest', memberId: 'member' },
    source: peer.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: peer.memberId } } };
}

async function startRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const sent: Array<{ src: string; frame: Envelope }> = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const id = IDENTITIES[/^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst) {
        sent.push({ src: id, frame });
        const scope = frame.providerShare as { shareId: string; target: { role: string } } | undefined;
        const scoped = parseProviderSharePeer(id);
        if (scope) sockets.get(providerShareHostPeer(scope.shareId, frame.dst))?.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
        else if (scoped) sockets.get(frame.dst)?.send(JSON.stringify(scopedFrame(id, frame)));
        else sockets.get(frame.dst)?.send(JSON.stringify({ ...frame, src: id }));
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
    inject: (src: string, kind: Envelope['kind'], payload: unknown, id?: string) => sockets.get('host')!.send(JSON.stringify(
      parseProviderSharePeer(src) ? scopedFrame(src, { v: PROTOCOL_VERSION, kind, payload, id, dst: 'host' } as Envelope) : { v: PROTOCOL_VERSION, kind, payload, id, src })),
  };
}

const invoked: Array<[string, InvokePayload]> = [];
async function startPeer(t: TestContext, url: string, name: string) {
  const replies = new Map<string, Envelope>();
  const peer = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => 'synthetic-' + name,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const state = { accept: true, hold: false };
  peer.onFrame(frame => {
    if (frame.kind === 'link-open' && state.accept) peer.sendLinkAccept('host', frame.id!, { appVersion: 'fixture', allowlistHash: 'fixture',
      capabilities: (ACCEPT_CAPS[name] ?? [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1]) as string[] });
    if (frame.kind === 'invoke') {
      invoked.push([name, frame.payload as InvokePayload]);
      if (state.hold) replies.set(frame.id!, frame);
      else peer.sendInvokeResult('host', frame.id!, { ok: true, result: CATALOG });
    }
  });
  t.after(() => peer.stop());
  peer.start();
  await peer.waitUntilOnline(4_000);
  return { state, replies, finish: (frame: Envelope) => peer.sendInvokeResult('host', frame.id!, { ok: true, result: CATALOG }),
    openToHost: () => peer.openLink('host', { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture' }) };
}

async function fixture(t: TestContext, names: string[], settingsAuthority: 'desktop' | 'host' = 'desktop', prepareProfile?: (profile: string) => void) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-guarded-outbound-'));
  invoked.length = 0;
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  const desktop = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  await desktop.writeDeviceLinkSetting('agentNetEnabled', false);
  await desktop.writeDeviceLinkSetting('remoteControlEnabled', true);
  const evidence: { format: unknown; counts: unknown } = { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} };
  const received = new Map([['share-a', 'desk'], ['share-b', 'desk']]);
  const relay = await startRelay(t);
  const peers = Object.fromEntries(await Promise.all(names.map(async name => [name, await startPeer(t, relay.url, name)] as const)));
  const noWrite = () => { assert.fail('An outbound read attempted a write'); };
  prepareProfile?.(profile);
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture', settingsAuthority,
    revocationEvidence: () => evidence.format === undefined ? undefined : { ...evidence },
    receivedShareHost: shareId => received.get(shareId) ?? null,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    disableShareAvailability: noWrite, send: noWrite, preparePiSkillRuntime: noWrite, createRuntimeSession: noWrite, publish: noWrite,
    closeRuntimeSession: noWrite, atContext: noWrite, abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite, assertRemoteInputControlBoundary: noWrite, setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await until(() => host.state().status === 'online');
  const revocation = host.settingsRevocation;
  const trusted = captureDirIdentity(profile, { followSymlink: true }).kind === 'directory';
  return {
    host, relay, peers, evidence, received, profile, trusted, before: fingerprint(profile),
    bump(key: string) { evidence.counts = { ...(evidence.counts as object), [key]: ((evidence.counts as Record<string, number>)[key] ?? 0) + 1 }; },
    capture: (target: DeviceLinkReadTarget) => revocation!.capture(target),
    alive(capture: DeviceLinkRevocationCapture) {
      try { revocation!.assertCurrent(capture); return true; } catch { return false; }
    },
    catalog: (peer: string, request = startRequest()) => host.invokeGuardedProviderCatalog(peer, [], request.guard),
    shareRead(shareId: string, request = startRequest()) {
      const capture = revocation!.capture(['share-peer', shareId, 'desk']);
      assert.equal(capture.state, 'current');
      return host.invokeGuardedDeviceRead({
        peer: providerShareHostPeer(shareId, 'desk'), channel: 'maker:provider:list', args: [], signal: request.guard.signal,
        flightKey: JSON.stringify([shareId, 'member', 'desk', 0]), revocationStamp: capture.stamp,
        assertCurrent: () => { request.guard.assertCurrent(); revocation!.assertCurrent(capture); },
      });
    },
    async settle() {
      await host.drainGuardedDeviceReads();
      await nextTurn();
      assert.equal(fingerprint(profile), this.before);
    },
    async refusesUntrusted() {
      for (const name of names) {
        const share = parseProviderSharePeer(IDENTITIES[name]!);
        if (share) {
          assert.deepEqual(revocation!.capture(['share-peer', share.shareId, share.deviceId]),
            { state: 'unknown', target: ['share-peer', share.shareId, share.deviceId], reason: 'settings-unavailable' });
          continue;
        }
        await assert.rejects(host.invokeGuardedProviderCatalog(name, [], startRequest().guard), DeviceLinkRevocationError);
        await assert.rejects(host.invokeGuardedAgentStatus(name, 'codex', startRequest().guard), DeviceLinkRevocationError);
      }
      await this.settle();
      assert.equal(relay.fromHost('link-open').length, 0);
      assert.deepEqual(invoked, []);
    },
  };
}

function gateOpenLink(t: TestContext) {
  const open = gate();
  const original = DeviceLinkClient.prototype.openLink;
  t.mock.method(DeviceLinkClient.prototype, 'openLink', async function (this: DeviceLinkClient, ...args: Parameters<typeof original>) {
    await open.wait();
    return original.apply(this, args);
  });
  return open;
}

test('same-account reads keep the old flight key bytes and split flights by permission generation', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['desk']);
  if (!f.trusted) return f.refusesUntrusted();
  const open = gateOpenLink(t);
  const stale = assert.rejects(f.catalog('desk'), /PERMISSION_DENIED/);
  await open.entered;
  f.bump('["owner"]');
  const fresh = f.catalog('desk');
  const partitions = f.host.guardedReadPartitions().map(entry => JSON.parse(entry) as unknown[]);
  const legacyKey = '["desk",null,0,0]';
  assert.equal(partitions.length, 2);
  assert.deepEqual(partitions.map(entry => entry.at(-1)), [legacyKey, legacyKey]);
  assert.notEqual(partitions[0]![3], partitions[1]![3]);
  open.release();
  await stale;
  assert.deepEqual(await fresh, { ok: true, result: CATALOG });
  await f.settle();
  assert.deepEqual(invoked.map(([name, payload]) => [name, payload.channel]), [['desk', 'maker:provider:list']]);
});

test('unknown evidence, old ends and malformed capabilities send zero status queries', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['old', 'odd', 'next', 'ready']);
  if (!f.trusted) return f.refusesUntrusted();
  f.evidence.format = undefined;
  await assert.rejects(f.catalog('ready'), DeviceLinkRevocationError);
  f.evidence.format = DEVICE_LINK_REVOCATION_COUNTS_V1;
  f.evidence.counts = { '["device","ready"]': -1 };
  await assert.rejects(f.host.invokeGuardedAgentStatus('ready', 'codex', startRequest().guard), DeviceLinkRevocationError);
  assert.equal(f.relay.fromHost('link-open').length, 0);
  f.evidence.counts = {};
  for (const name of ['old', 'odd', 'next']) {
    await assert.rejects(f.host.invokeGuardedAgentStatus(name, 'codex', startRequest().guard), /UNSUPPORTED_CAPABILITY/);
  }
  assert.deepEqual(await f.host.invokeGuardedAgentStatus('ready', 'codex', startRequest().guard), { ok: true, result: CATALOG });
  await f.settle();
  assert.deepEqual(invoked.map(([name, payload]) => [name, payload.channel, payload.args]), [['ready', 'maker:agent:status', ['codex', { binaryOnly: true }]]]);
});

test('reports an unsupported background link and spares openings that are not sent yet', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['plain']);
  if (!f.trusted) return f.refusesUntrusted();
  const close = t.mock.method(DeviceLinkClient.prototype, 'closeLink');
  await assert.rejects(f.catalog('plain'), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(close.mock.calls.map(call => call.arguments), [['plain', 'user', 'outbound', undefined, { keepUnsentOpenings: true }]]);
  await f.settle();
});

test('an untrusted profile keeps every Desktop-owned outbound read closed with zero frames', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['desk', 'ready', 'share-a'], 'desktop', profile => {
    const physicalProfile = fs.realpathSync.native(profile);
    const realStatfs = fs.statfsSync;
    t.mock.method(fs, 'statfsSync', (...args: Parameters<typeof fs.statfsSync>) => {
      const stats = realStatfs(...args);
      return args[0] === physicalProfile ? { ...stats, type: args[1]?.bigint ? 0n : 0 } : stats;
    });
  });
  assert.equal(f.trusted, false);
  await f.refusesUntrusted();
});

test('default assembly keeps status closed with zero frames', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['ready'], 'host');
  assert.equal(f.host.settingsRevocation, null);
  await assert.rejects(f.host.invokeGuardedAgentStatus('ready', 'codex', startRequest().guard), DeviceLinkRevocationError);
  const open = gateOpenLink(t);
  const read = f.catalog('ready');
  await open.entered;
  const stamps = f.host.guardedReadPartitions().map(entry => (JSON.parse(entry) as unknown[])[3]);
  open.release();
  assert.deepEqual(stamps, ['']);
  assert.deepEqual(await read, { ok: true, result: CATALOG });
  await f.settle();
  assert.deepEqual(invoked.map(([name, payload]) => [name, payload.channel]), [['ready', 'maker:provider:list']]);
});

test('first send, resend and consume latches drop a reopened or downgraded permission', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['d1', 'd2', 'd3', 'd4']);
  if (!f.trusted) return f.refusesUntrusted();
  const open = gateOpenLink(t);
  const first = assert.rejects(f.catalog('d1'), /PERMISSION_DENIED/);
  await open.entered;
  f.bump('["device","d1"]');
  open.release();
  await first;
  assert.equal(f.relay.fromHost('link-open').length, 0);
  t.mock.restoreAll();

  f.peers.d2!.state.accept = false;
  const resend = assert.rejects(f.catalog('d2'), /PERMISSION_DENIED/);
  await until(() => f.relay.fromHost('link-open').length === 1);
  f.bump('["device","d2"]');
  f.relay.inject('d2', 'relay-error', { code: LINK_OPEN_LOST, message: 'Synthetic lost link', dst: 'd2' }, f.relay.fromHost('link-open')[0]!.id);
  f.relay.inject('d2', 'link-accept', { capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1], appVersion: 'fixture', allowlistHash: 'fixture' },
    f.relay.fromHost('link-open')[0]!.id);
  await resend;
  assert.equal(f.relay.fromHost('link-open').length, 1);

  for (const [name, change] of [['d3', () => f.bump('["device","d3"]')], ['d4', () => { f.evidence.format = undefined; }]] as const) {
    f.peers[name]!.state.hold = true;
    const consumed = assert.rejects(f.catalog(name), DeviceLinkRevocationError);
    await until(() => f.peers[name]!.replies.size === 1);
    change();
    f.peers[name]!.finish([...f.peers[name]!.replies.values()][0]!);
    await consumed;
  }
  await f.settle();
  assert.deepEqual(invoked.map(([name]) => name), ['d3', 'd4']);
});

test('two shares on one device: global, physical, single-share, authenticated scoped close and transport timeout', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['share-a', 'share-b', 'share-c', 'guest']);
  if (!f.trusted) return f.refusesUntrusted();
  assert.deepEqual(await f.shareRead('share-a'), { ok: true, result: CATALOG });
  assert.deepEqual(await f.shareRead('share-b'), { ok: true, result: CATALOG });
  const both = () => [f.capture(['share-peer', 'share-a', 'desk']), f.capture(['share-peer', 'share-b', 'desk'])];
  const survives = (event: () => void) => {
    const captures = both();
    event();
    return captures.map(capture => f.alive(capture));
  };
  const close = (src: string, reason: string) => f.relay.inject(src, 'link-close', { reason });
  const closedPeers: string[] = [], pushes: string[] = [];
  t.after(f.host.onRemoteLinkClosed(peer => { closedPeers.push(peer); }));
  t.after(f.host.onRemotePushChannel((peer, channel) => { pushes.push(peer + ' ' + channel); }));
  let barriers = 0;
  const processed = async (inject: () => void) => {
    const barrier = `barrier-${++barriers}`;
    const seen = new Promise<void>(resolve => {
      const off = f.host.onRemoteLinkClosed(peer => { if (peer === barrier) { off(); resolve(); } });
    });
    inject();
    close(barrier, 'peer-closed');
    await seen;
  };
  const closed = async (src: string, reason: string) => {
    const captures = both();
    await processed(() => close(src, reason));
    return captures.map(capture => f.alive(capture));
  };
  assert.deepEqual(await closed(SHARE_A, 'transport-timeout'), [true, true]);
  assert.deepEqual(await closed(IDENTITIES.guest!, 'peer-closed'), [true, true]);
  assert.deepEqual(await closed(IDENTITIES['share-c']!, 'peer-closed'), [true, true]);
  f.received.delete('share-b');
  assert.deepEqual(await closed(SHARE_B, 'peer-closed'), [true, true]);
  f.received.set('share-b', 'mini');
  assert.deepEqual(await closed(SHARE_B, 'peer-closed'), [true, true]);
  f.received.set('share-b', 'desk');
  assert.deepEqual(await closed(SHARE_B, 'peer-closed'), [true, false]);
  assert.deepEqual(await closed(SHARE_B, 'peer-closed'), [true, true]);

  f.peers['share-a']!.state.hold = true;
  const stale = assert.rejects(f.shareRead('share-a'));
  await until(() => f.peers['share-a']!.replies.size === 1);
  assert.deepEqual(await closed(SHARE_A, 'peer-closed'), [false, true]);
  f.peers['share-a']!.finish([...f.peers['share-a']!.replies.values()][0]!);
  await stale;
  assert.deepEqual(await closed(SHARE_A, 'peer-closed'), [true, true], 'a repeated close has no accepted link left to match');

  assert.deepEqual(survives(() => f.bump('["share","share-b"]')), [true, false]);
  assert.deepEqual(survives(() => f.bump('["device","desk"]')), [false, false]);
  assert.deepEqual(survives(() => f.bump('["owner"]')), [false, false]);
  f.peers['share-a']!.state.hold = false;
  assert.deepEqual(await f.shareRead('share-b'), { ok: true, result: CATALOG });
  await processed(() => {
    f.relay.inject(SHARE_A, 'push', { channel: 'subscription-accounts:changed', payload: { providerId: 'openai' } });
    f.relay.inject(IDENTITIES.guest!, 'push', { channel: 'subscription-accounts:changed', payload: { providerId: 'openai' } });
  });
  assert.ok(closedPeers.length > 0 && closedPeers.every(peer => peer.startsWith('barrier-')), 'scoped closes never reach same-account listeners');
  assert.deepEqual(pushes, [], 'scoped pushes are not dispatched');
  assert.deepEqual([SHARE_A, SHARE_B, IDENTITIES.guest!].map(peer => f.host.getRemoteLinkCloseEpoch(peer)), [0, 0, 0]);
  await f.settle();
});

test('a link the peer opened afterwards is not covered by the capability its earlier accept declared', { timeout: 8_000 }, async t => {
  const f = await fixture(t, ['ready']);
  if (!f.trusted) return f.refusesUntrusted();
  assert.deepEqual(await f.host.invokeGuardedAgentStatus('ready', 'codex', startRequest().guard), { ok: true, result: CATALOG });
  await f.peers.ready!.openToHost();
  await assert.rejects(f.host.invokeGuardedAgentStatus('ready', 'codex', startRequest().guard), /UNSUPPORTED_CAPABILITY/);
  await f.settle();
  assert.deepEqual(invoked.map(([name, payload]) => [name, payload.channel]), [['ready', 'maker:agent:status']]);
});

test('a Node Host declares read-only status and maps only an explicit binaryOnly, also during hold', { timeout: 8_000 }, async context => {
  const t = lifoCleanup(context);
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-status-node-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-status-node-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: dbDir, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  t.after(() => database.dispose());
  setCurrentDbClient(database, OWNER);
  t.after(() => clearCurrentDbClient());
  const relay = await startRelay(t);
  let held = false;
  const calls: Array<[unknown, unknown]> = [];
  const service = createHostService({
    profileHold: () => (held ? { reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' } : null),
    agentStatus: async (kind: unknown, binaryOnly: unknown) => { calls.push([kind, binaryOnly]); return { binaryReady: true, binaryPath: '/bin/codex', authReady: false }; },
  });
  const host = createHostDeviceLink({
    profileDir: profile, version: 'fixture', worktree: createHostWorktreeLifecycle(profile), sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    profileHold: () => (held ? 'Synthetic profile hold' : null),
    invoke: (pathname: string, body: unknown) => service(pathname, body as Record<string, unknown>),
    subscribe: () => () => {}, createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
  } as never);
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-desk',
    getHello: () => ({ deviceName: 'desk', platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  t.after(() => controller.stop());
  controller.start();
  await controller.waitUntilOnline(4_000);
  const accepted = await controller.openLink('host', { controllerName: 'desk', protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture' });
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1));
  const status = (...args: unknown[]) => controller.invoke('host', { channel: 'maker:agent:status', args });
  assert.partialDeepStrictEqual(await status('codex', { binaryOnly: true }), { ok: true, result: { binaryReady: true, binaryPath: '/bin/codex', authReady: false } });
  await status('codex');
  await status('codex', { binaryOnly: 'true' });
  const before = fingerprint(profile);
  held = true;
  await status('codex', { binaryOnly: true }).catch(() => null);
  assert.equal(fingerprint(profile), before);
  assert.deepEqual(calls.slice(0, 3), [['codex', true], ['codex', false], ['codex', false]]);
  assert.ok(calls.slice(3).every(([, binaryOnly]) => binaryOnly === true));
});
