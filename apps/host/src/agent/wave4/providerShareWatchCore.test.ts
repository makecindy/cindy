import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { ProviderShareRequestItem } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../../desktop/src/shared/providerShare.ts';
import {
  PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS,
  type ProviderShareApprovalWindows,
} from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import type { ProviderShareWatchedSnapshot } from '../../../../desktop/src/main/device-link/providerShareHost.ts';
import type { ProviderShareHostPush } from '../../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.ts';
import { createShareEvents } from './providerShareEventsCore.ts';
import { createProviderShareWatch, type ShareWatchPeerReaderPorts } from './providerShareWatchCore.ts';

const BASE_NOW = Date.parse('2026-12-25T10:00:00.000Z');
const LINK_1 = 'a'.repeat(64);
const LINK_2 = 'b'.repeat(64);
const OWNER_A = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const OWNER_B = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
const person = (displayName: string) => ({ displayName, avatarUrl: null, region: 'global' as const });

function reqItem(requestId: string, linkId?: string): ProviderShareRequestItem {
  return {
    ...person(`Guest ${requestId}`),
    requestId,
    pairingCode: '1234',
    createdAt: '2026-12-25T09:59:00.000Z',
    expiresAt: '2026-12-25T10:59:00.000Z',
    ...(linkId ? { linkId } : {}),
  };
}

function snap(shareId: string, providerId: string, requests: ProviderShareRequestItem[]): ProviderShareWatchedSnapshot {
  return { shareId, providerId, providerLabel: `Label ${providerId}`, requests };
}

type HarnessOptions = ShareWatchPeerReaderPorts & {
  windows?: () => ProviderShareApprovalWindows | null;
  onRefresh?: (listener: () => void) => () => void;
  autoStart?: boolean;
};

function harness(options: HarnessOptions = {}) {
  const state = {
    now: BASE_NOW,
    generation: 'share-runtime:1' as string | null,
    owner: OWNER_A as typeof OWNER_A | null,
    held: false,
    holdGen: 0,
    online: true,
    windows: { quietUntil: {}, watches: [] } as ProviderShareApprovalWindows,
  };
  const pushes: Array<{ channel: string; push: ProviderShareHostPush; owner: unknown }> = [];
  const warnings: Array<{ message: string; details?: Record<string, unknown> }> = [];
  const markedActive: number[] = [];
  const refreshListeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();

  const events = createShareEvents({
    generation: () => state.generation,
    ownerStamp: () => state.owner,
    owned: () => null,
    received: () => null,
    onOwnedChanged: () => () => {},
    onReceivedChanged: () => () => {},
    windows: () => state.windows,
    publish(channel, push, owner) {
      pushes.push({ channel, push: structuredClone(push), owner });
    },
    now: () => state.now,
    epoch: 'watch-epoch-1',
  });
  events.start();

  const peerReaderPorts: ShareWatchPeerReaderPorts = options.readWatchedShares
    ? {
        readWatchedShares: options.readWatchedShares,
        capturePeerAccess: options.capturePeerAccess,
      }
    : {
        capturePeerAccess: options.capturePeerAccess,
      };

  const watch = createProviderShareWatch({
    events,
    generation: () => state.generation,
    ownerStamp: () => state.owner,
    isProfileHeld: () => state.held,
    holdGeneration: () => state.holdGen,
    online: () => state.online,
    windows: options.windows ?? (() => state.windows),
    ...peerReaderPorts,
    markActive: ms => markedActive.push(ms),
    onRefresh(listener) {
      if (options.onRefresh) return options.onRefresh(listener);
      refreshListeners.add(listener);
      return () => { refreshListeners.delete(listener); };
    },
    onScopeChanged(listener) {
      scopeListeners.add(listener);
      return () => { scopeListeners.delete(listener); };
    },
    now: () => state.now,
    warn(message, details) {
      warnings.push({ message, details });
    },
  });
  if (options.autoStart !== false) watch.start();

  return {
    state,
    events,
    watch,
    pushes,
    warnings,
    markedActive,
    refreshListeners,
    scopeListeners,
    fireRefresh: () => { for (const fn of [...refreshListeners]) fn(); },
    fireScope: () => { for (const fn of [...scopeListeners]) fn(); },
    takeRequestIds: () => pushes.splice(0)
      .filter(entry => entry.channel === PROVIDER_SHARE_IPC.REQUESTED)
      .map(entry => ({
        requestId: (entry.push.event as { request: { requestId: string } }).request.requestId,
        hostDeviceId: (entry.push.event as { hostDeviceId: string }).hostDeviceId,
        owner: entry.owner,
        noticeKind: entry.push.notice?.kind ?? null,
      })),
  };
}

test('providerShareWatchCore and provider-share-watch are used only by the dormant session hooks and hold zero timers', () => {
  const hostSrc = path.join(import.meta.dirname, '..', '..');
  const own = new Set([
    path.join('agent', 'wave4', 'providerShareWatchCore.ts'),
    path.join('assembly', 'provider-share-watch.ts'),
  ]);
  const prodFiles = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.|__tests__/.test(file) && !file.startsWith('test-support'));
  const externalImporters = prodFiles
    .filter(file => !own.has(file))
    .filter(file => /providerShareWatchCore|provider-share-watch|createProviderShareWatch|createHostProviderShareWatch/.test(
      fs.readFileSync(path.join(hostSrc, file), 'utf8'),
    ));
  assert.deepEqual(externalImporters, [path.join('assembly', 'provider-share-session-hooks.ts')]);
  for (const file of own) {
    const source = fs.readFileSync(path.join(hostSrc, file), 'utf8');
    assert.doesNotMatch(source, /set(?:Interval|Timeout)\(|hostIpcEntries|ipcMain|from 'electron'/, file);
  }
});

test('coalesces multiple watches on the same hostDeviceId and deduplicates concurrent in-flight reads', async () => {
  const h = harness();
  const gate = Promise.withResolvers<void>();
  let readCalls = 0;
  let currentShares: ProviderShareWatchedSnapshot[] = [
    snap('s-1', 'anthropic', [reqItem('w-1', LINK_1)]),
    snap('s-2', 'openai', [reqItem('w-2', LINK_2)]),
  ];
  const readShares = async () => {
    readCalls++;
    await gate.promise;
    return currentShares;
  };
  const until = BASE_NOW + 60_000;
  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-1', providerId: 'openai', linkId: LINK_2, until },
    ],
  };
  assert.equal(h.watch.register({ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until, readShares }), true);
  assert.equal(h.watch.register({ hostDeviceId: 'desk-1', providerId: 'openai', linkId: LINK_2, until, readShares }), true);
  assert.equal(h.watch.watchingCount(), 2);
  assert.deepEqual(h.watch.activeHosts(), ['desk-1']);
  assert.equal(h.markedActive.length, 2);

  const p1 = h.watch.refresh('tick-1');
  const p2 = h.watch.refresh('tick-2');
  assert.equal(readCalls, 1, 'same-device multi-link and concurrent refreshes share one remote read');
  gate.resolve();
  await Promise.all([p1, p2]);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-1', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
    { requestId: 'w-2', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId).sort(), ['w-1', 'w-2']);

  currentShares = [snap('s-1', 'anthropic', [reqItem('w-1', LINK_1)]), snap('s-2', 'openai', [])];
  await h.watch.refresh('tick-3');
  assert.equal(readCalls, 2);
  assert.deepEqual(h.takeRequestIds(), []);
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-1'], 'disappeared request is removed');

  h.watch.forget('w-1');
  assert.deepEqual(h.events.watchedRequests(), [], 'explicit forget clears watched request immediately');
});

test('expired watches stop reading once no pending watched request remains, while pending requests drain cleanly', async () => {
  const h = harness();
  let reads = 0;
  let remoteRequests = [reqItem('w-exp', LINK_1)];
  const until = BASE_NOW + 10_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      reads++;
      return [snap('s-1', 'anthropic', remoteRequests)];
    },
  });
  await h.watch.refresh('active');
  assert.equal(reads, 1);
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-exp']);

  h.state.now = until + 1;
  remoteRequests = [reqItem('w-exp', LINK_1), reqItem('w-late', LINK_1)];
  await h.watch.refresh('drain-still-present');
  assert.equal(reads, 2, 'still drains pending watched host after expiry');
  assert.deepEqual(h.takeRequestIds().map(item => item.requestId), ['w-exp'], 'expired watch never announces new request w-late');
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-exp']);

  remoteRequests = [];
  await h.watch.refresh('drain-cleared');
  assert.equal(reads, 3);
  assert.deepEqual(h.events.watchedRequests(), []);
  assert.deepEqual(h.watch.activeHosts(), []);

  await h.watch.refresh('post-drain');
  assert.equal(reads, 3, 'stops reading completely once expired and drained');
});

test('unwatch drops matching watched requests, discards in-flight reads, stops polling and does not resurrect on reconnect', async () => {
  let fallbackReads = 0;
  const h = harness({
    capturePeerAccess: () => () => {},
    readWatchedShares: async () => {
      fallbackReads++;
      return [snap('s-1', 'anthropic', [reqItem('w-resurrect', LINK_1)])];
    },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const until = BASE_NOW + 60_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      reads++;
      if (reads === 1) return [snap('s-1', 'anthropic', [reqItem('w-1', LINK_1)])];
      entered.resolve();
      await release.promise;
      return [snap('s-1', 'anthropic', [reqItem('w-1', LINK_1), reqItem('w-inflight', LINK_1)])];
    },
  });

  await h.watch.refresh('initial');
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-1']);
  h.takeRequestIds();

  const inflight = h.watch.refresh('second');
  await entered.promise;
  h.watch.unwatch({ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1 });
  assert.deepEqual(h.events.watchedRequests(), []);
  assert.deepEqual(h.watch.activeHosts(), []);
  release.resolve();
  await inflight;
  assert.deepEqual(h.takeRequestIds(), [], 'in-flight result after unwatch is discarded');
  assert.deepEqual(h.events.watchedRequests(), []);

  h.state.generation = 'share-runtime:2';
  h.fireScope();
  await h.watch.refresh('after-reconnect');
  assert.equal(fallbackReads, 0, 'explicitly unwatched target does not resurrect from persisted windows on same-account reconnect');

  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-1', providerId: 'openai', linkId: LINK_2, until },
    ],
  };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => [snap('s-2', 'openai', [reqItem('w-link2', LINK_2)])],
  }), true);
  h.state.generation = 'share-runtime:3';
  h.fireScope();
  assert.equal(h.watch.watchingCount(), 1, 'registering LINK_2 on desk-1 does not resurrect previously cancelled LINK_1');

  let link2Snapshots: ProviderShareWatchedSnapshot[] = [
    snap('s-1', 'anthropic', [reqItem('w-cancelled-link1', LINK_1)]),
    snap('s-2', 'openai', [reqItem('w-active-link2', LINK_2)]),
  ];
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => link2Snapshots,
  });
  await h.watch.refresh('selective-unwatch-filter');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-active-link2', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ], 'unwatched LINK_1 request is filtered out even when desk-1 still has active LINK_2 and persisted windows still contain LINK_1');
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-active-link2']);
  link2Snapshots = [];
});

test('synchronous throw or immediate expiry before await never triggers TDZ or poisons inFlight', async () => {
  const h = harness();
  let syncThrowCount = 0;
  let shouldThrowSync = true;
  const until = BASE_NOW + 60_000;
  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-sync', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-ok', providerId: 'openai', linkId: LINK_2, until },
    ],
  };
  h.watch.register({
    hostDeviceId: 'desk-sync',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: () => {
      syncThrowCount++;
      if (shouldThrowSync) throw new Error('synchronous reader boom');
      return Promise.resolve([snap('s-1', 'anthropic', [reqItem('w-recovered', LINK_1)])]);
    },
  });
  h.watch.register({
    hostDeviceId: 'desk-ok',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => [snap('s-2', 'openai', [reqItem('w-sibling-ok', LINK_2)])],
  });

  await h.watch.refresh('first-sync-throw');
  assert.equal(syncThrowCount, 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-sibling-ok', hostDeviceId: 'desk-ok', owner: OWNER_A, noticeKind: 'watched-request' },
  ], 'synchronous throw in one device reader does not reject refresh or block sibling device');

  shouldThrowSync = false;
  await h.watch.refresh('second-after-sync-throw');
  assert.equal(syncThrowCount, 2, 'inFlight is not poisoned after synchronous throw');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-recovered', hostDeviceId: 'desk-sync', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('cold-start hydrates active persisted watches from approval windows without extra storage', async () => {
  let hydratedReads = 0;
  const until = BASE_NOW + 120_000;
  const h = harness({
    capturePeerAccess: () => () => {},
    readWatchedShares: async hostDeviceId => {
      hydratedReads++;
      assert.equal(hostDeviceId, 'desk-persisted');
      return [snap('s-p', 'anthropic', [reqItem('w-persisted', LINK_1)])];
    },
  });
  h.watch.stop();
  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-persisted', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-expired', providerId: 'openai', linkId: LINK_2, until: BASE_NOW - 1 },
    ],
  };
  h.watch.start();
  assert.deepEqual(h.watch.activeHosts(), ['desk-persisted']);
  assert.equal(h.watch.watchingCount(), 1);
  await h.watch.refresh('cold-start');
  assert.equal(hydratedReads, 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-persisted', hostDeviceId: 'desk-persisted', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('disconnect and reconnect drops late pre-disconnect results and resumes active watches via readWatchedShares', async () => {
  let reconnectReads = 0;
  const h = harness({
    capturePeerAccess: () => () => {},
    readWatchedShares: async hostDeviceId => {
      reconnectReads++;
      assert.equal(hostDeviceId, 'desk-1');
      return [snap('s-1', 'anthropic', [reqItem('w-after-reconnect', LINK_1)])];
    },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const until = BASE_NOW + 60_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      entered.resolve();
      await release.promise;
      return [snap('s-1', 'anthropic', [reqItem('w-stale-before-drop', LINK_1)])];
    },
  });

  const staleRead = h.watch.refresh('before-drop');
  await entered.promise;

  h.state.online = false;
  h.state.generation = null;
  h.fireScope();
  await h.watch.refresh('while-offline');
  assert.equal(reconnectReads, 0);

  release.resolve();
  await staleRead;
  assert.deepEqual(h.takeRequestIds(), [], 'late read from before disconnect is discarded');

  h.state.online = true;
  h.state.generation = 'share-runtime:2';
  h.fireScope();
  await h.watch.refresh('after-reconnect');
  assert.equal(reconnectReads, 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-after-reconnect', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('account switch wipes watches and never delivers a previous account late read to the new account', async () => {
  const h = harness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const until = BASE_NOW + 60_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      entered.resolve();
      await release.promise;
      return [snap('s-1', 'anthropic', [reqItem('w-old-owner', LINK_1)])];
    },
  });

  const stale = h.watch.refresh('owner-a-read');
  await entered.promise;

  h.state.owner = OWNER_B;
  h.state.generation = 'share-runtime:2';
  h.fireScope();
  assert.equal(h.watch.watchingCount(), 0);
  assert.deepEqual(h.watch.activeHosts(), []);

  release.resolve();
  await stale;
  assert.deepEqual(h.takeRequestIds(), [], 'old account late read never leaks into new account');
  assert.deepEqual(h.events.watchedRequests(), []);

  let ownerBReads = 0;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-2', providerId: 'openai', linkId: LINK_2, until }] };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-2',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => {
      ownerBReads++;
      return [snap('s-2', 'openai', [reqItem('w-owner-b', LINK_2)])];
    },
  }), true);
  await h.watch.refresh('owner-b-read');
  assert.equal(ownerBReads, 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-owner-b', hostDeviceId: 'desk-2', owner: OWNER_B, noticeKind: 'watched-request' },
  ]);
});

test('hold blocks new reads and discards in-flight reads while same-account resume restores watching', async () => {
  const h = harness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const until = BASE_NOW + 60_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      reads++;
      if (reads === 1) {
        entered.resolve();
        await release.promise;
        return [snap('s-1', 'anthropic', [reqItem('w-during-hold', LINK_1)])];
      }
      return [snap('s-1', 'anthropic', [reqItem('w-after-hold', LINK_1)])];
    },
  });

  const pending = h.watch.refresh('before-hold');
  await entered.promise;
  h.state.held = true;
  h.state.holdGen++;
  h.fireScope();
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-2',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => [],
  }), false, 'refuses new registrations while held');

  await h.watch.refresh('while-held');
  assert.equal(reads, 1, 'does not start new remote reads while held');

  release.resolve();
  await pending;
  assert.deepEqual(h.takeRequestIds(), [], 'in-flight read finishing after hold began is discarded');

  h.state.held = false;
  h.fireScope();
  await h.watch.refresh('after-hold');
  assert.equal(reads, 2);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-after-hold', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('peer revocation and per-device failure stay isolated and never borrow another device snapshot', async () => {
  const allowed = new Set(['desk-a', 'desk-b', 'desk-c']);
  const h = harness({
    capturePeerAccess: hostDeviceId => {
      if (!allowed.has(hostDeviceId)) return null;
      return () => {
        if (!allowed.has(hostDeviceId)) throw new Error('peer revoked');
      };
    },
  });
  const until = BASE_NOW + 60_000;
  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-a', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-b', providerId: 'openai', linkId: LINK_2, until },
      { hostDeviceId: 'desk-c', providerId: 'anthropic', linkId: LINK_1, until },
    ],
  };

  let readsA = 0;
  let readsB = 0;
  const enteredC = Promise.withResolvers<void>();
  const releaseC = Promise.withResolvers<void>();
  h.watch.register({
    hostDeviceId: 'desk-a',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      readsA++;
      throw new Error('remote error with secret-token-xyz');
    },
  });
  h.watch.register({
    hostDeviceId: 'desk-b',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => {
      readsB++;
      return [snap('s-b', 'openai', [reqItem('w-from-b', LINK_2)])];
    },
  });
  h.watch.register({
    hostDeviceId: 'desk-c',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      enteredC.resolve();
      await releaseC.promise;
      return [snap('s-c', 'anthropic', [reqItem('w-from-c-revoked', LINK_1)])];
    },
  });

  const running = h.watch.refresh('multi-device');
  await enteredC.promise;
  allowed.delete('desk-c');
  releaseC.resolve();
  await running;

  assert.equal(readsA, 1);
  assert.equal(readsB, 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-from-b', hostDeviceId: 'desk-b', owner: OWNER_A, noticeKind: 'watched-request' },
  ], 'only healthy desk-b delivers; failed desk-a and mid-flight revoked desk-c never borrow snapshots or deliver');
  assert.deepEqual(h.events.watchedRequests().map(item => [item.hostDeviceId, item.request.requestId]), [['desk-b', 'w-from-b']]);
  assert.equal(JSON.stringify(h.warnings).includes('secret-token-xyz'), false, 'warning logs never leak raw error secrets');

  allowed.delete('desk-a');
  await h.watch.refresh('post-revoke');
  assert.equal(readsA, 1, 'pre-send peer authorization blocks revoked desk-a before invoking readShares');
});

test('rejects malformed remote snapshot payloads without corrupting other devices or throwing', async () => {
  const h = harness();
  const until = BASE_NOW + 60_000;
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'desk-bad', providerId: 'anthropic', linkId: LINK_1, until }] };
  h.watch.register({
    hostDeviceId: 'desk-bad',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => ({ notAnArray: true }) as unknown as ProviderShareWatchedSnapshot[],
  });
  await h.watch.refresh('malformed');
  assert.deepEqual(h.takeRequestIds(), []);
  assert.deepEqual(h.events.watchedRequests(), []);
  assert.ok(h.warnings.some(entry => entry.message === 'provider share watched snapshot invalid'));
});

test('missing capturePeerAccess disables cold-start hydration and post-reconnect fallback while keeping registered readShares in original generation', async () => {
  let fallbackReads = 0;
  let registeredReads = 0;
  const until = BASE_NOW + 120_000;
  const h = harness({
    autoStart: false,
    readWatchedShares: async () => {
      fallbackReads++;
      return [snap('s-fallback', 'anthropic', [reqItem('w-fallback', LINK_1)])];
    },
  } as unknown as HarnessOptions);
  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-persisted', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-reg', providerId: 'openai', linkId: LINK_2, until },
    ],
  };

  h.watch.start();
  assert.equal(h.watch.watchingCount(), 0, 'cold-start does not hydrate persisted watches without capturePeerAccess');
  assert.deepEqual(h.watch.activeHosts(), []);
  await h.watch.refresh('cold-start-missing-peer-auth');
  assert.equal(fallbackReads, 0);
  assert.deepEqual(h.takeRequestIds(), []);
  assert.deepEqual(h.events.watchedRequests(), []);
  assert.equal(
    h.warnings.filter(entry => entry.message === 'provider share watched fallback disabled without peer access check').length,
    1,
    'warns once when readWatchedShares is wired without capturePeerAccess',
  );

  assert.equal(h.watch.register({
    hostDeviceId: 'desk-reg',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => {
      registeredReads++;
      return [snap('s-reg', 'openai', [reqItem('w-reg', LINK_2)])];
    },
  }), true);
  await h.watch.refresh('registered-in-original-generation');
  assert.equal(registeredReads, 1, 'registered create-link readShares still works in original generation');
  assert.equal(fallbackReads, 0);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-reg', hostDeviceId: 'desk-reg', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);

  h.state.online = false;
  h.state.generation = null;
  h.fireScope();
  h.state.online = true;
  h.state.generation = 'share-runtime:2';
  h.fireScope();
  assert.equal(h.watch.watchingCount(), 1, 'reconnect still does not hydrate persisted watches without capturePeerAccess');
  await h.watch.refresh('after-reconnect-missing-peer-auth');
  assert.equal(fallbackReads, 0, 'post-reconnect never runs readWatchedShares without capturePeerAccess');
  assert.equal(registeredReads, 1, 'post-reconnect does not reuse stale generation readShares');
  assert.deepEqual(h.takeRequestIds(), []);
  assert.equal(
    h.warnings.filter(entry => entry.message === 'provider share watched fallback disabled without peer access check').length,
    1,
    'missing peer auth warning is emitted only once across cold-start and reconnect',
  );
});

test('start rolls back earlier subscriptions and restores stopped state when a later subscription throws', () => {
  let failOnRefresh = true;
  const until = BASE_NOW + 120_000;
  const h = harness({
    autoStart: false,
    capturePeerAccess: () => () => {},
    readWatchedShares: async () => [],
    onRefresh(listener) {
      if (failOnRefresh) throw new Error('refresh subscribe boom');
      h.refreshListeners.add(listener);
      return () => { h.refreshListeners.delete(listener); };
    },
  });
  h.state.windows = {
    quietUntil: {},
    watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }],
  };

  assert.throws(() => h.watch.start(), /refresh subscribe boom/);
  assert.equal(h.scopeListeners.size, 0, 'earlier onScopeChanged subscription is detached on start failure');
  assert.equal(h.refreshListeners.size, 0);
  assert.equal(h.watch.watchingCount(), 0);
  assert.deepEqual(h.watch.activeHosts(), []);
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => [],
  }), false, 'watch returns to stopped state after failed start');

  failOnRefresh = false;
  h.watch.start();
  assert.equal(h.scopeListeners.size, 1);
  assert.equal(h.refreshListeners.size, 1);
  assert.equal(h.watch.watchingCount(), 1);
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-2',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => [],
  }), true);
});

test('forget suppresses in-flight pre-approval read for that request without losing sibling requests on the same host', async () => {
  const h = harness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const until = BASE_NOW + 60_000;
  h.state.windows = {
    quietUntil: {},
    watches: [{ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until }],
  };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-1',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => {
      reads++;
      if (reads === 1) {
        entered.resolve();
        await release.promise;
        return [snap('s-1', 'anthropic', [reqItem('w-approved', LINK_1), reqItem('w-sibling', LINK_1)])];
      }
      return [snap('s-1', 'anthropic', [reqItem('w-sibling', LINK_1), reqItem('w-next', LINK_1)])];
    },
  }), true);

  const pending = h.watch.refresh('before-approve');
  await entered.promise;
  h.watch.forget('w-approved');
  release.resolve();
  await pending;

  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-sibling', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ], 'forgotten request never reappears from late pre-approval read while sibling request stays intact');
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId), ['w-sibling']);

  await h.watch.refresh('after-forget');
  assert.equal(reads, 2);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-next', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
  assert.deepEqual(h.events.watchedRequests().map(item => item.request.requestId).sort(), ['w-next', 'w-sibling']);
});

test('retries persisted watch hydration on subsequent refreshes when windows() initially throws or returns null', async () => {
  const until = BASE_NOW + 120_000;
  let windowsCalls = 0;
  let hydratedReads = 0;
  const readyWindows: ProviderShareApprovalWindows = {
    quietUntil: {},
    watches: [{ hostDeviceId: 'desk-retry', providerId: 'anthropic', linkId: LINK_1, until }],
  };
  const h = harness({
    autoStart: false,
    capturePeerAccess: () => () => {},
    readWatchedShares: async hostDeviceId => {
      hydratedReads++;
      assert.equal(hostDeviceId, 'desk-retry');
      return [snap('s-retry', 'anthropic', [reqItem('w-retry', LINK_1)])];
    },
    windows() {
      windowsCalls++;
      if (windowsCalls === 1) throw new Error('approval windows temporarily unreadable');
      if (windowsCalls === 2) return null;
      return readyWindows;
    },
  });
  h.state.windows = readyWindows;

  h.watch.start();
  assert.equal(windowsCalls, 1);
  assert.equal(h.watch.watchingCount(), 0);
  assert.deepEqual(h.watch.activeHosts(), []);

  await h.watch.refresh('retry-when-null');
  assert.equal(windowsCalls, 2);
  assert.equal(hydratedReads, 0);
  assert.equal(h.watch.watchingCount(), 0);

  await h.watch.refresh('retry-when-ready');
  assert.equal(windowsCalls, 3);
  assert.equal(hydratedReads, 1);
  assert.equal(h.watch.watchingCount(), 1);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-retry', hostDeviceId: 'desk-retry', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);

  await h.watch.refresh('steady-after-hydrated');
  assert.equal(windowsCalls, 3, 'does not re-read windows() once hydration succeeded for current scope');
  assert.equal(hydratedReads, 2);
});

test('rehydrates persisted watches after hold release and offline-to-online within the same generation without resurrecting unwatched or expired entries', async () => {
  const until = BASE_NOW + 120_000;
  const readHosts: string[] = [];
  const h = harness({
    capturePeerAccess: () => () => {},
    readWatchedShares: async hostDeviceId => {
      readHosts.push(hostDeviceId);
      if (hostDeviceId === 'desk-held') return [snap('s-held', 'anthropic', [reqItem('w-held', LINK_1)])];
      if (hostDeviceId === 'desk-offline') return [snap('s-offline', 'openai', [reqItem('w-offline', LINK_2)])];
      return [snap('s-bad', 'anthropic', [reqItem('w-should-not-resurrect', LINK_1)])];
    },
  });

  h.state.windows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-unwatched', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-expired', providerId: 'openai', linkId: LINK_2, until: BASE_NOW - 1 },
    ],
  };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-unwatched',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => [],
  }), true);
  h.watch.unwatch({ hostDeviceId: 'desk-unwatched', providerId: 'anthropic', linkId: LINK_1 });

  h.state.held = true;
  h.state.holdGen++;
  h.fireScope();
  h.state.windows = {
    quietUntil: {},
    watches: [
      ...h.state.windows.watches,
      { hostDeviceId: 'desk-held', providerId: 'anthropic', linkId: LINK_1, until },
    ],
  };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-held',
    providerId: 'anthropic',
    linkId: LINK_1,
    until,
    readShares: async () => [],
  }), false);

  h.state.held = false;
  h.fireScope();
  assert.deepEqual(h.watch.activeHosts(), ['desk-held'], 'hold release within same generation restores held watch without resurrecting unwatched or expired');
  await h.watch.refresh('after-hold-same-gen');
  assert.deepEqual(readHosts, ['desk-held']);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-held', hostDeviceId: 'desk-held', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);

  h.state.online = false;
  h.fireScope();
  h.state.windows = {
    quietUntil: {},
    watches: [
      ...h.state.windows.watches,
      { hostDeviceId: 'desk-offline', providerId: 'openai', linkId: LINK_2, until },
    ],
  };
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-offline',
    providerId: 'openai',
    linkId: LINK_2,
    until,
    readShares: async () => [],
  }), false);

  h.state.online = true;
  h.fireScope();
  assert.deepEqual(h.watch.activeHosts(), ['desk-held', 'desk-offline'], 'offline-to-online within same generation restores persisted watch without resurrecting unwatched or expired');
  readHosts.length = 0;
  await h.watch.refresh('after-online-same-gen');
  assert.deepEqual(readHosts.sort(), ['desk-held', 'desk-offline']);
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-offline', hostDeviceId: 'desk-offline', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('unwatch while windows() is unreadable prevents resurrection on cold-start hydration, hold release, and offline-to-online without blocking newer or same-ms links', async () => {
  const LINK_3 = 'c'.repeat(64);
  const readHosts: string[] = [];
  let readable = false;
  let throwOnRead = true;
  const untilBefore = BASE_NOW + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  const persisted: ProviderShareApprovalWindows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-cold', providerId: 'anthropic', linkId: LINK_1, until: untilBefore },
      { hostDeviceId: 'desk-hold', providerId: 'anthropic', linkId: LINK_1, until: untilBefore },
      { hostDeviceId: 'desk-off', providerId: 'openai', linkId: LINK_2, until: untilBefore },
    ],
  };
  const h = harness({
    autoStart: false,
    capturePeerAccess: () => () => {},
    readWatchedShares: async hostDeviceId => {
      readHosts.push(hostDeviceId);
      if (hostDeviceId === 'desk-hold') return [snap('s-hold', 'anthropic', [reqItem('w-hold-new', LINK_2)])];
      return [snap('s-unexpected', 'anthropic', [reqItem('w-unexpected', LINK_1)])];
    },
    windows() {
      if (!readable) {
        if (throwOnRead) throw new Error('windows temporarily unreadable');
        return null;
      }
      return persisted;
    },
  });
  h.state.windows = persisted;

  h.watch.start();
  assert.equal(h.watch.watchingCount(), 0);
  h.watch.unwatch({ hostDeviceId: 'desk-cold' });

  throwOnRead = false;
  h.state.held = true;
  h.state.holdGen++;
  h.fireScope();
  h.watch.unwatch({ hostDeviceId: 'desk-hold', providerId: 'anthropic' });

  h.state.now = BASE_NOW + 1;
  const newerUntil = h.state.now + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  persisted.watches.push({ hostDeviceId: 'desk-hold', providerId: 'anthropic', linkId: LINK_2, until: newerUntil });
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-hold',
    providerId: 'anthropic',
    linkId: LINK_2,
    until: newerUntil,
    readShares: async () => [],
  }), false, 'new link created during hold is refused by register and lives only in persisted windows');

  h.state.held = false;
  h.state.online = false;
  h.fireScope();
  h.watch.unwatch({ hostDeviceId: 'desk-off' });

  let sameMsReads = 0;
  h.state.online = true;
  h.fireScope();
  h.watch.unwatch({ hostDeviceId: 'desk-same-ms', providerId: 'anthropic' });
  const sameMsUntil = h.state.now + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  persisted.watches.push(
    { hostDeviceId: 'desk-same-ms', providerId: 'anthropic', linkId: LINK_1, until: sameMsUntil - 1000 },
    { hostDeviceId: 'desk-same-ms', providerId: 'anthropic', linkId: LINK_3, until: sameMsUntil },
  );
  assert.equal(h.watch.register({
    hostDeviceId: 'desk-same-ms',
    providerId: 'anthropic',
    linkId: LINK_3,
    until: sameMsUntil,
    readShares: async () => {
      sameMsReads++;
      return [snap('s-same', 'anthropic', [reqItem('w-old-cancelled', LINK_1), reqItem('w-same-ms', LINK_3)])];
    },
  }), true, 'explicit register at exact same millisecond succeeds even while windows() is still unreadable');

  readable = true;
  await h.watch.refresh('windows-now-readable');

  assert.deepEqual(h.watch.activeHosts(), ['desk-hold', 'desk-same-ms']);
  assert.deepEqual(readHosts, ['desk-hold'], 'cancelled desk-cold, desk-off, and old desk-hold link never trigger remote reads');
  assert.equal(sameMsReads, 1, 'same-ms explicitly registered watch survives hydration and reads normally');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-same-ms', hostDeviceId: 'desk-same-ms', owner: OWNER_A, noticeKind: 'watched-request' },
    { requestId: 'w-hold-new', hostDeviceId: 'desk-hold', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('scoped unwatch while windows() is unreadable only cancels the matching providerId or linkId on the same host', async () => {
  const LINK_3 = 'c'.repeat(64);
  let readable = false;
  const until = BASE_NOW + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  const persisted: ProviderShareApprovalWindows = {
    quietUntil: {},
    watches: [
      { hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1, until },
      { hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_2, until },
      { hostDeviceId: 'desk-1', providerId: 'openai', linkId: LINK_3, until },
    ],
  };
  let readCount = 0;
  const h = harness({
    autoStart: false,
    capturePeerAccess: () => () => {},
    readWatchedShares: async () => {
      readCount++;
      return [
        snap('s-1', 'anthropic', [reqItem('w-link1-cancelled', LINK_1), reqItem('w-link2-active', LINK_2)]),
        snap('s-2', 'openai', [reqItem('w-openai-cancelled', LINK_3)]),
      ];
    },
    windows: () => (readable ? persisted : null),
  });
  h.state.windows = persisted;

  h.watch.start();
  h.watch.unwatch({ hostDeviceId: 'desk-1', providerId: 'anthropic', linkId: LINK_1 });
  h.watch.unwatch({ hostDeviceId: 'desk-1', providerId: 'openai' });

  readable = true;
  await h.watch.refresh('scoped-unwatch-hydration');
  assert.equal(readCount, 1);
  assert.equal(h.watch.watchingCount(), 1, 'only anthropic/LINK_2 hydrates on desk-1');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-link2-active', hostDeviceId: 'desk-1', owner: OWNER_A, noticeKind: 'watched-request' },
  ]);
});

test('cancelled lines clear on account switch and expire cleanly without affecting the new account', async () => {
  let readable = false;
  const untilA = BASE_NOW + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  let persisted: ProviderShareApprovalWindows = {
    quietUntil: {},
    watches: [{ hostDeviceId: 'desk-shared', providerId: 'anthropic', linkId: LINK_1, until: untilA }],
  };
  let reads = 0;
  const h = harness({
    autoStart: false,
    capturePeerAccess: () => () => {},
    readWatchedShares: async () => {
      reads++;
      return [snap('s-shared', 'anthropic', [reqItem(`w-read-${reads}`, LINK_1)])];
    },
    windows: () => (readable ? persisted : null),
  });
  h.state.windows = persisted;

  h.watch.start();
  h.watch.unwatch({ hostDeviceId: 'desk-shared', providerId: 'anthropic' });
  readable = true;
  await h.watch.refresh('owner-a-blocked-by-cancelled-line');
  assert.equal(reads, 0, 'owner-a cancelled line blocks desk-shared before account switch');

  h.state.owner = OWNER_B;
  h.state.generation = 'share-runtime:2';
  h.fireScope();
  await h.watch.refresh('owner-b-not-blocked-by-owner-a-cancelled-line');
  assert.equal(reads, 1, 'account switch clears previous account cancelled lines');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-read-1', hostDeviceId: 'desk-shared', owner: OWNER_B, noticeKind: 'watched-request' },
  ]);

  readable = false;
  h.watch.unwatch({ hostDeviceId: 'desk-shared', providerId: 'anthropic' });
  h.watch.stop();
  readable = true;
  h.state.generation = 'share-runtime:3';
  h.watch.start();
  await h.watch.refresh('stop-clears-cancelled-lines');
  assert.equal(reads, 2, 'stop() clears cancelled lines for next lifecycle');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-read-2', hostDeviceId: 'desk-shared', owner: OWNER_B, noticeKind: 'watched-request' },
  ]);

  readable = false;
  h.watch.unwatch({ hostDeviceId: 'desk-shared', providerId: 'anthropic' });
  h.state.now = BASE_NOW + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1000;
  const afterExpiryUntil = h.state.now + 60_000;
  persisted = {
    quietUntil: {},
    watches: [{ hostDeviceId: 'desk-shared', providerId: 'anthropic', linkId: LINK_1, until: afterExpiryUntil }],
  };
  h.state.windows = persisted;
  h.state.generation = 'share-runtime:4';
  readable = true;
  h.fireScope();
  await h.watch.refresh('after-cancelled-line-expiry');
  assert.equal(reads, 3, 'expired cancelled line is cleaned up and does not block later watches');
  assert.deepEqual(h.takeRequestIds(), [
    { requestId: 'w-read-3', hostDeviceId: 'desk-shared', owner: OWNER_B, noticeKind: 'watched-request' },
  ]);
});
