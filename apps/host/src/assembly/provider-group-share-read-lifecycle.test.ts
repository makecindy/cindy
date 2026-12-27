import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createParityServer, PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import type { HostShareDirectoryDeps } from '../agent/provider-share-directory.ts';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostProviderShareCommand, type HostProviderShareCommandDeps } from './provider-share-command.ts';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.ts';
import { createHostGroupShareRead, type GroupShareReadLink, type HostGroupShareRead } from './provider-group-share-read.ts';

const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(resolve => setImmediate(resolve)); };
let ownerCounter = 0;

function createInFlightTracker() {
  const pending = new Set<Promise<unknown>>();
  return {
    track<T>(promise: Promise<T>): Promise<T> {
      pending.add(promise);
      const clear = () => { pending.delete(promise); };
      promise.then(clear, clear);
      return promise;
    },
    async drain() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}

async function waitForLifecycleBoundary(
  lifecycle: { start(): Promise<void> },
  waitReceived: () => Promise<void>,
) {
  await lifecycle.start();
  await settle();
  await waitReceived();
  await lifecycle.start();
  await settle();
}

interface TrackedTimer {
  readonly delay: number;
  readonly source: 'guest-poll' | 'owned-lifecycle' | 'other';
  readonly fn: () => void;
}

const GUEST_POLL_CALLER = /(?:^|[/\\])providerShareGuestCore\.[cm]?[jt]s\b/;
const OWNED_LIFECYCLE_CALLER = /(?:^|[/\\])providerShareLifecycleCore\.[cm]?[jt]s\b/;

function classifyTimerCaller(stack: string | undefined): TrackedTimer['source'] {
  const caller = stack?.split('\n').slice(1).find(line =>
    !line.includes('provider-group-share-read-lifecycle.test.') && !line.includes('node:internal/'));
  if (!caller) return 'other';
  if (GUEST_POLL_CALLER.test(caller)) return 'guest-poll';
  if (OWNED_LIFECYCLE_CALLER.test(caller)) return 'owned-lifecycle';
  return 'other';
}

function installGuestPollTimerTracker() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Map<ReturnType<typeof setTimeout>, TrackedTimer>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number' && delay >= 1000) {
      const source = classifyTimerCaller(new Error().stack);
      let handle!: ReturnType<typeof setTimeout>;
      handle = realSetTimeout(() => {
        activeTimers.delete(handle);
        fn(...args);
      }, delay);
      activeTimers.set(handle, { delay, source, fn: () => fn(...args) });
      return handle;
    }
    return realSetTimeout(fn, delay, ...args);
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined) activeTimers.delete(handle);
    return realClearTimeout(handle);
  }) as typeof globalThis.clearTimeout;
  const receivedPollTimers = () => [...activeTimers.entries()]
    .filter(([, timer]) => timer.source === 'guest-poll' && timer.delay === 60000);
  const ownedLifecycleTimers = () => [...activeTimers.entries()]
    .filter(([, timer]) => timer.source === 'owned-lifecycle' && timer.delay === 60000);
  const fireReceivedPollTimers = () => {
    for (const [handle, timer] of receivedPollTimers()) {
      realClearTimeout(handle);
      activeTimers.delete(handle);
      timer.fn();
    }
  };
  const restore = () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };
  return { receivedPollTimers, ownedLifecycleTimers, fireReceivedPollTimers, restore };
}

function setupJoint(
  t: TestContext,
  options: {
    startReceived?: boolean;
    crossRegionConfirmed?: boolean;
    waitBeforeWriter?: () => Promise<void>;
    onWriterDone?: () => void;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-share-lifecycle-'));
  configureUserDataDir(root);
  const initialOwner = 'joint-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', initialOwner, true);

  const timers = installGuestPollTimerTracker();

  const server = createParityServer();
  const realBase = readAuthEndpoints('global').deviceLinkApiBaseUrl ?? '';
  const calls: string[] = [];
  const inFlightReceived = createInFlightTracker();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    const pathname = new URL(url).pathname;
    calls.push((request.method ?? 'GET') + ' ' + pathname);
    beforeDispatch?.();
    if (pathname.endsWith('/provider-shares')) {
      return Response.json({ shares: [] });
    }
    const task = server.fetch(realBase && url.startsWith(realBase) ? PARITY_ENDPOINT + url.slice(realBase.length) : url, request);
    return pathname.includes('/received') ? inFlightReceived.track(task) : task;
  });

  const boundaries = new Set<() => void>();
  const state = {
    owner: initialOwner,
    connected: true,
    authenticated: true,
    held: false,
    hold: 0,
    deviceId: 'joint-host-device',
    deviceReads: 0,
    warnings: [] as string[],
    link: null as GroupShareReadLink | null,
    catalogReply: { ok: true as const, result: { providers: [{ id: 'anthropic', label: 'Claude' }] } },
    catalogWait: null as null | (() => Promise<void>),
  };

  const makeLink = (): GroupShareReadLink => {
    const revocation: NonNullable<ReturnType<HostShareDirectoryDeps['revocation']>> = {
      capture(target) {
        return { state: 'current', target, stamp: 'current-stamp' };
      },
      assertCurrent() {},
    };
    return {
      settingsRevocation: revocation,
      async invokeGuardedDeviceRead(guarded) {
        state.deviceReads++;
        guarded.assertCurrent();
        if (state.catalogWait) await state.catalogWait();
        guarded.assertCurrent();
        return state.catalogReply;
      },
      readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
    };
  };
  state.link = makeLink();

  const serverApi = createHostServerApi({
    token: () => 'synthetic-joint-share-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });

  const effects: HostShareLifecycleSources['effects'] = {
    activeControllers: () => [],
    async forgetDirect() { return false; },
    async abortControllers() {},
    async purgeControllers() {},
    async pruneReshares() {},
    async reconcileLinked() {},
    async withWriter(work) {
      if (options.waitBeforeWriter) await options.waitBeforeWriter();
      try {
        await work(() => {});
      } finally {
        options.onWriterDone?.();
      }
    },
  };

  const lifecycle = createHostShareLifecycle({
    userDataDir: root,
    connected: () => state.connected,
    startReceived: options.startReceived ?? true,
    onBoundary(listener) {
      boundaries.add(listener);
      return () => { boundaries.delete(listener); };
    },
    onMembershipChange: () => () => {},
    effects,
    lists: {
      serverApi,
      endpoint: () => realBase,
      authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), state.owner, 'global', realBase, state.deviceId]),
      ownerLifetime: getDataOwnerLifetime,
      ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => 'cloud:' + state.owner,
      authRealm: () => 'global',
      isAuthenticated: () => state.authenticated,
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => state.held,
      encryptedSharing: () => state.link?.readDeviceLinkSettings?.().agentNetOnlyEncrypted === true,
      sharingPolicyGeneration: () => 0,
      ...(options.crossRegionConfirmed ? {
        crossRegion: {
          received: () => [],
          isShareListUnavailable: () => false,
          hasUnconfirmedReceivedList: () => false,
          membershipConfirmedRegions: () => ['cn'],
          unavailableShareIds: () => [],
          confirmedRegionBudgets: () => ({}),
          confirmedRegions: () => ['cn'],
          isReceivedComplete: () => true,
          isReceivedReady: () => true,
          ensureReceivedForFavorites: () => {},
          retryReceivedForShare: () => undefined,
          restoreReceivedForRemoteGroup: async () => {},
          waitForReceived: async () => true,
          start: () => {},
          stop: () => {},
        },
      } : {}),
    },
    owned: {
      selfDeviceId: () => state.deviceId,
      remoteControlEnabled: () => false,
      providerRemote: () => false,
      profileHoldGeneration: () => state.hold,
    },
    directory: {
      revocation: () => state.link?.settingsRevocation ?? null,
      read: guarded => {
        if (!state.link) throw new Error('device link unavailable');
        return state.link.invokeGuardedDeviceRead(guarded);
      },
    },
  });

  const views: HostGroupShareRead[] = [];
  const openGroupRead = (borrow: boolean) => {
    const view = createHostGroupShareRead({
      serverApi,
      account: () => ({ realm: 'global', authenticated: state.authenticated }),
      deviceId: () => state.deviceId,
      deviceLink: () => state.link,
      holdGeneration: () => state.hold,
      isProfileHeld: () => state.held,
      ...(borrow ? { borrowed: lifecycle } : {}),
      warn: code => state.warnings.push(code),
    });
    views.push(view);
    return view;
  };

  const receivedCalls = () => calls.filter(entry => entry.includes('/received')).length;
  const emitBoundary = () => {
    for (const listener of [...boundaries]) listener();
  };

  t.after(async () => {
    for (const view of views) view.close();
    await lifecycle.stop();
    timers.restore();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    server,
    calls,
    state,
    lifecycle,
    makeLink,
    openGroupRead,
    receivedCalls,
    receivedPollTimers: timers.receivedPollTimers,
    ownedLifecycleTimers: timers.ownedLifecycleTimers,
    fireReceivedPollTimers: timers.fireReceivedPollTimers,
    emitBoundary,
    waitBoundary: () => waitForLifecycleBoundary(lifecycle, inFlightReceived.drain),
  };
}

test('reproduction: without borrowing, lifecycle and group share read create two guest pollers, two timers and duplicate invalidation re-reads', async t => {
  const unborrowed = setupJoint(t, { startReceived: true });
  unborrowed.server.reply({ rows: ['s1'] });
  unborrowed.server.reply({ rows: ['s1'] });
  await unborrowed.lifecycle.start();
  const unborrowedGroup = unborrowed.openGroupRead(false);
  const unborrowedShares = unborrowedGroup.ports.receivedShares()!;
  const unborrowedRuntime = unborrowed.lifecycle.live()!;
  await settle();

  assert.equal(unborrowed.receivedCalls(), 2, 'reproduction: unborrowed creates two initial received-share fetches');
  assert.equal(unborrowed.receivedPollTimers().length, 2, 'reproduction: unborrowed registers two 60s received poll timers');

  unborrowed.server.reply({ rows: ['s1', 's2'] });
  unborrowed.server.reply({ rows: ['s1', 's2'] });
  unborrowed.fireReceivedPollTimers();
  await settle();
  assert.equal(unborrowed.receivedCalls(), 4, 'reproduction: one poll cycle fires two received fetches');

  unborrowed.server.reply({ rows: ['s2'] });
  unborrowed.server.reply({ rows: ['s2'] });
  await Promise.all([
    unborrowedRuntime.receivedShares.requests.refresh('invalidation'),
    unborrowedShares.requests().refresh('invalidation'),
  ]);
  await settle();
  assert.equal(unborrowed.receivedCalls(), 6, 'reproduction: concurrent invalidation re-reads fire twice across separate guests');
});

test('with optional borrowed lifecycle port, lifecycle and group share read share one guest, one timer, one invalidation re-read and confirmedIds', async t => {
  const borrowed = setupJoint(t, { startReceived: true, crossRegionConfirmed: true });
  borrowed.server.reply({ rows: ['s1'] });
  await borrowed.lifecycle.start();
  const borrowedGroup = borrowed.openGroupRead(true);
  const borrowedShares = borrowedGroup.ports.receivedShares()!;
  const borrowedRuntime = borrowed.lifecycle.live()!;
  await settle();

  assert.equal(borrowed.receivedCalls(), 1, 'borrowed performs only one initial received-share fetch');
  assert.equal(borrowed.receivedPollTimers().length, 1, 'borrowed keeps only one 60s received poll timer');
  assert.deepEqual(borrowedShares.list().map(row => row.shareId), ['s1']);
  assert.deepEqual(borrowedGroup.reshareReceived.list().map(row => row.shareId), ['s1']);
  assert.deepEqual([...borrowedGroup.reshareReceived.confirmedIds() ?? []], ['s1']);

  borrowed.server.reply({ rows: ['s1', 's2'] });
  borrowed.fireReceivedPollTimers();
  await settle();
  assert.equal(borrowed.receivedCalls(), 2, 'one poll cycle fires exactly one received fetch');
  assert.deepEqual(borrowedShares.list().map(row => row.shareId).sort(), ['s1', 's2']);

  borrowed.server.reply({ rows: ['s2'] });
  await Promise.all([
    borrowedRuntime.receivedShares.requests.refresh('invalidation'),
    borrowedShares.requests().refresh('invalidation'),
  ]);
  await settle();
  assert.equal(borrowed.receivedCalls(), 3, 'concurrent invalidation re-reads coalesce into one fetch on the single guest');
  assert.deepEqual(borrowedShares.list().map(row => row.shareId), ['s2']);
  assert.deepEqual([...borrowedGroup.reshareReceived.confirmedIds() ?? []], ['s2']);
  assert.deepEqual(borrowed.state.warnings, []);
});

test('closing an old borrowed view fails closed on old handles without stopping the single lifecycle owner or a successor view', async t => {
  const f = setupJoint(t, { startReceived: true });
  f.server.reply({ rows: ['s1'] });
  await f.lifecycle.start();
  const oldView = f.openGroupRead(true);
  const successorView = f.openGroupRead(true);
  let oldEvents = 0;
  let successorEvents = 0;
  oldView.ports.onReceivedChanged(() => { oldEvents++; });
  successorView.ports.onReceivedChanged(() => { successorEvents++; });

  const oldShares = oldView.ports.receivedShares()!;
  const oldRequests = oldShares.requests();
  const oldDir = oldView.ports.shareDirectory()!;
  const successorShares = successorView.ports.receivedShares()!;
  const successorDir = successorView.ports.shareDirectory()!;
  await settle();

  const oldAccess = oldDir.captureShareGuestAccess('s1');
  const activeEpoch = oldShares.accessEpoch('s1');
  assert.equal(Number.isFinite(activeEpoch), true);
  oldEvents = 0;
  successorEvents = 0;

  oldView.close();

  assert.equal(oldView.ports.receivedShares(), null);
  assert.equal(oldView.ports.shareDirectory(), null);
  assert.deepEqual(oldView.reshareReceived.list(), []);
  assert.equal(oldView.reshareReceived.confirmedIds(), null);
  assert.deepEqual(oldShares.list(), [], 'closed view handle cannot read received shares');
  assert.equal(oldShares.state(), 'unavailable');
  assert.equal(oldShares.removed?.('s1'), false);
  assert.equal(Number.isNaN(oldShares.accessEpoch('s1')), true);
  assert.throws(() => oldDir.captureShareGuestAccess('s1'), /PRECONDITION_FAILED/);
  assert.throws(() => oldAccess.assertCurrent(), /PRECONDITION_FAILED/);
  await assert.rejects(
    () => oldDir.readCatalog('s1', [{ capabilities: ['provider-group'] }], { signal: new AbortController().signal, assertCurrent: () => {} }),
    /PRECONDITION_FAILED/,
  );

  const callsBeforeStaleRefresh = f.receivedCalls();
  await oldShares.requests().refresh('stale-old-view');
  await oldRequests.refresh('stale-cached-requests');
  assert.equal(f.receivedCalls(), callsBeforeStaleRefresh, 'closed view never invokes guest refresh');

  assert.ok(f.lifecycle.live(), 'closing an old view never stops the single lifecycle owner');
  assert.equal(f.receivedPollTimers().length, 1, 'single poll timer stays active for lifecycle owner and successor');
  assert.deepEqual(successorShares.list().map(row => row.shareId), ['s1']);
  const successorAccess = successorDir.captureShareGuestAccess('s1');
  assert.doesNotThrow(() => successorAccess.assertCurrent());

  f.server.reply({ rows: ['s1', 's2'] });
  await successorShares.requests().refresh('successor-refresh');
  await settle();
  assert.equal(oldEvents, 0, 'closed view receives zero future notifications');
  assert.ok(successorEvents >= 1, 'successor view keeps receiving updates from the shared guest');
  assert.deepEqual(successorShares.list().map(row => row.shareId).sort(), ['s1', 's2']);
});

test('hold, revocation, detach, link swap and owner switch fail closed on old views and never start a second poll', async t => {
  const f = setupJoint(t, { startReceived: true, crossRegionConfirmed: true });
  f.server.reply({ rows: ['a', 'b'] });
  await f.lifecycle.start();
  const group = f.openGroupRead(true);
  let changes = 0;
  group.ports.onReceivedChanged(() => { changes++; });
  const beforeHoldShares = group.ports.receivedShares()!;
  const beforeHoldDir = group.ports.shareDirectory()!;
  await settle();
  const beforeHoldAccess = beforeHoldDir.captureShareGuestAccess('a');
  assert.equal(f.receivedCalls(), 1);
  assert.equal(f.receivedPollTimers().length, 1);

  f.state.held = true;
  f.state.hold++;
  assert.deepEqual(beforeHoldShares.list(), [], 'hold synchronously blocks old share handles before boundary fires');
  assert.equal(Number.isNaN(beforeHoldShares.accessEpoch('a')), true);
  assert.throws(() => beforeHoldAccess.assertCurrent(), /PRECONDITION_FAILED/);
  assert.throws(() => beforeHoldDir.captureShareGuestAccess('a'), /PRECONDITION_FAILED/);
  assert.equal(group.ports.receivedShares(), null);
  assert.equal(group.ports.shareDirectory(), null);
  f.emitBoundary();
  await f.waitBoundary();
  assert.equal(f.receivedPollTimers().length, 0, 'lifecycle stops polling during hold');

  f.server.reply({ rows: ['a', 'b'] });
  f.state.held = false;
  f.emitBoundary();
  await f.waitBoundary();
  assert.equal(f.receivedCalls(), 2, 'post-hold release starts exactly one received guest fetch');
  assert.equal(f.receivedPollTimers().length, 1, 'post-hold release keeps exactly one poll timer');
  assert.deepEqual(beforeHoldShares.list(), [], 'pre-hold handle remains dead after hold release');
  assert.throws(() => beforeHoldAccess.assertCurrent(), /PRECONDITION_FAILED/);

  const afterHoldShares = group.ports.receivedShares()!;
  const afterHoldDir = group.ports.shareDirectory()!;
  const activeAccess = afterHoldDir.captureShareGuestAccess('a');
  f.server.reply({ rows: ['b'] });
  await afterHoldShares.requests().refresh('revocation');
  await settle();
  assert.equal(f.receivedCalls(), 3);
  assert.deepEqual(afterHoldShares.list().map(row => row.shareId), ['b']);
  assert.equal(afterHoldShares.removed?.('a'), true);
  assert.deepEqual([...group.reshareReceived.confirmedIds() ?? []], ['b']);
  assert.throws(() => activeAccess.assertCurrent(), { code: 'ACCESS_REVOKED', message: /REMOTE_AGENT_SHARE_UNAVAILABLE/ });
  assert.throws(() => afterHoldDir.captureShareGuestAccess('a'), { code: 'ACCESS_REVOKED', message: /REMOTE_AGENT_SHARE_UNAVAILABLE/ });

  const preSwapShares = group.ports.receivedShares()!;
  const preSwapDir = group.ports.shareDirectory()!;
  const preSwapAccess = preSwapDir.captureShareGuestAccess('b');
  f.state.link = f.makeLink();
  assert.deepEqual(preSwapShares.list(), [], 'in-place link swap synchronously fails closed on previous link handles');
  assert.throws(() => preSwapAccess.assertCurrent(), /PRECONDITION_FAILED/);
  const postSwapShares = group.ports.receivedShares()!;
  assert.deepEqual(postSwapShares.list().map(row => row.shareId), ['b']);
  assert.equal(f.receivedCalls(), 3, 'in-place link swap reuses the single borrowed guest without extra polling');
  assert.equal(f.receivedPollTimers().length, 1);

  const savedLink = f.state.link;
  f.state.link = null;
  assert.equal(group.ports.receivedShares(), null, 'detaching device link hides shares from group view');
  assert.deepEqual(postSwapShares.list(), []);
  assert.ok(f.lifecycle.live(), 'detaching group deviceLink does not stop the lifecycle owner');
  f.state.link = savedLink;

  const owner1Shares = group.ports.receivedShares()!;
  const owner1Dir = group.ports.shareDirectory()!;
  f.state.owner = 'joint-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', f.state.owner, true);
  assert.deepEqual(owner1Shares.list(), [], 'owner switch synchronously blocks previous owner handles');
  assert.throws(() => owner1Dir.captureShareGuestAccess('b'), /PRECONDITION_FAILED/);
  f.server.reply({ rows: ['owner-two-share'] });
  f.emitBoundary();
  await f.waitBoundary();
  assert.equal(f.receivedCalls(), 4, 'owner switch starts exactly one received fetch for the new owner');
  assert.equal(f.receivedPollTimers().length, 1);
  assert.deepEqual(group.ports.receivedShares()!.list().map(row => row.shareId), ['owner-two-share']);
  assert.deepEqual(owner1Shares.list(), [], 'old owner handle never reads new owner shares');

  changes = 0;
  f.state.authenticated = false;
  assert.equal(group.ports.receivedShares(), null, 'revoked auth immediately fails closed');
  f.emitBoundary();
  await f.waitBoundary();
  assert.equal(f.receivedPollTimers().length, 0);
  assert.ok(changes >= 1, 'auth revocation notifies group change listeners');
});

test('borrowed mode stays dormant when lifecycle has startReceived disabled or is not running, without falling back to a second guest', async t => {
  const f = setupJoint(t, { startReceived: false });
  const group = f.openGroupRead(true);
  assert.equal(group.ports.receivedShares(), null, 'unstarted lifecycle fails closed instead of falling back to open()');
  assert.equal(group.ports.shareDirectory(), null);
  assert.equal(f.receivedCalls(), 0);
  assert.equal(f.receivedPollTimers().length, 0);

  await f.lifecycle.start();
  await settle();
  const shares = group.ports.receivedShares();
  assert.ok(shares, 'borrows the live lifecycle runtime without starting received polling');
  assert.equal(shares.state(), 'unavailable');
  assert.deepEqual(shares.list(), []);
  assert.equal(f.receivedCalls(), 0, 'dormant lifecycle with startReceived=false triggers zero received-share fetches');
  assert.equal(f.receivedPollTimers().length, 0, 'dormant lifecycle triggers zero received-share poll timers');
});

test('B13/H3 real same-instance borrow on createHostProviderShareCommand covers revocation, old view close and reopen, hold, owner switch, and post-stop non-restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-share-b13h3-'));
  configureUserDataDir(root);
  const initialOwner = 'b13h3-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', initialOwner, true);

  const timers = installGuestPollTimerTracker();

  const server = createParityServer();
  const realBase = readAuthEndpoints('global').deviceLinkApiBaseUrl ?? '';
  const calls: string[] = [];
  const inFlightReceived = createInFlightTracker();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    const pathname = new URL(url).pathname;
    calls.push((request.method ?? 'GET') + ' ' + pathname);
    beforeDispatch?.();
    if (pathname.endsWith('/provider-shares')) {
      return Response.json({ shares: [] });
    }
    const task = server.fetch(realBase && url.startsWith(realBase) ? PARITY_ENDPOINT + url.slice(realBase.length) : url, request);
    return pathname.includes('/received') ? inFlightReceived.track(task) : task;
  });

  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const state = {
    owner: initialOwner,
    connected: true,
    authenticated: true,
    held: false,
    hold: 0,
    online: true,
    deviceId: 'b13h3-host-device',
    warnings: [] as string[],
    link: null as GroupShareReadLink | null,
  };
  const makeLink = (): GroupShareReadLink => {
    const revocation: NonNullable<ReturnType<HostShareDirectoryDeps['revocation']>> = {
      capture(target) {
        return { state: 'current', target, stamp: 'b13h3-stamp' };
      },
      assertCurrent() {},
    };
    return {
      settingsRevocation: revocation,
      async invokeGuardedDeviceRead(guarded) {
        guarded.assertCurrent();
        return { ok: true, result: { providers: [{ id: 'anthropic', label: 'Claude' }] } };
      },
      readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
    };
  };
  state.link = makeLink();

  const serverApi = createHostServerApi({
    token: () => 'synthetic-b13h3-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });

  const lease = { profile: 'b13h3-p1', assertCurrent() {} };
  const command = createHostProviderShareCommand({
    lifecycle: {
      userDataDir: root,
      connected: () => state.connected,
      onBoundary(listener) {
        boundaries.add(listener);
        return () => { boundaries.delete(listener); };
      },
      onMembershipChange: () => () => {},
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked(_roster, check) { check(); },
        async withWriter(work) { await work(() => {}); },
      },
      lists: {
        serverApi,
        endpoint: () => realBase,
        authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), state.owner, 'global', realBase, state.deviceId]),
        ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey,
        ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => 'cloud:' + state.owner,
        authRealm: () => 'global',
        isAuthenticated: () => state.authenticated,
        isBoundaryPending: isAppSessionBoundaryPending,
        isProfileHeld: () => state.held,
        encryptedSharing: () => state.link?.readDeviceLinkSettings?.().agentNetOnlyEncrypted === true,
        sharingPolicyGeneration: () => 0,
        crossRegion: {
          received: () => [],
          isShareListUnavailable: () => false,
          hasUnconfirmedReceivedList: () => false,
          membershipConfirmedRegions: () => ['cn'],
          unavailableShareIds: () => [],
          confirmedRegionBudgets: () => ({}),
          confirmedRegions: () => ['cn'],
          isReceivedComplete: () => true,
          isReceivedReady: () => true,
          ensureReceivedForFavorites: () => {},
          retryReceivedForShare: () => undefined,
          restoreReceivedForRemoteGroup: async () => {},
          waitForReceived: async () => true,
          start: () => {},
          stop: () => {},
        },
      },
      owned: {
        selfDeviceId: () => state.deviceId,
        remoteControlEnabled: () => false,
        providerRemote: () => false,
        profileHoldGeneration: () => state.hold,
      },
      directory: {
        revocation: () => state.link?.settingsRevocation ?? null,
        read: guarded => {
          if (!state.link) throw new Error('device link unavailable');
          return state.link.invokeGuardedDeviceRead(guarded);
        },
      },
    },
    authority: { lease: () => lease, leaseProfile: () => 'b13h3-p1' },
    relay: {
      online: () => state.online,
      onChanged(listener) {
        relayListeners.add(listener);
        return () => { relayListeners.delete(listener); };
      },
    },
  } as HostProviderShareCommandDeps);

  const views: HostGroupShareRead[] = [];
  const openBorrowed = () => {
    const view = createHostGroupShareRead({
      serverApi,
      account: () => ({ realm: 'global', authenticated: state.authenticated }),
      deviceId: () => state.deviceId,
      deviceLink: () => state.link,
      holdGeneration: () => state.hold,
      isProfileHeld: () => state.held,
      borrowed: command.lifecycle,
      warn: code => state.warnings.push(code),
    });
    views.push(view);
    return view;
  };
  const receivedCalls = () => calls.filter(entry => entry.includes('/received')).length;
  const receivedPollTimers = timers.receivedPollTimers;
  const emitBoundary = () => { for (const listener of [...boundaries]) listener(); };
  const waitBoundary = () => waitForLifecycleBoundary(command, inFlightReceived.drain);

  t.after(async () => {
    for (const view of views) view.close();
    await command.stop();
    timers.restore();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  server.reply({ rows: ['s1', 's2'] });
  await command.start();
  const view1 = openBorrowed();
  let view1Events = 0;
  view1.ports.onReceivedChanged(() => { view1Events++; });
  const view1Shares = view1.ports.receivedShares()!;
  const view1Dir = view1.ports.shareDirectory()!;
  await waitBoundary();

  assert.equal(receivedCalls(), 1, 'B13/H3 command and borrowed group share read perform one initial received fetch');
  assert.equal(receivedPollTimers().length, 1, 'B13/H3 command and borrowed group share read keep one 60s poll timer');
  assert.deepEqual(command.group.receivedShares()!.list().map(row => row.shareId).sort(), ['s1', 's2']);
  assert.deepEqual(view1Shares.list().map(row => row.shareId).sort(), ['s1', 's2']);
  assert.deepEqual([...view1.reshareReceived.confirmedIds() ?? []].sort(), ['s1', 's2']);

  server.reply({ rows: ['s2'] });
  await Promise.all([
    command.access.receivedShares()!.requests().refresh('b13h3-revocation'),
    view1Shares.requests().refresh('b13h3-revocation'),
  ]);
  await settle();
  assert.equal(receivedCalls(), 2, 'concurrent invalidation across command.access and borrowed group view coalesces into one fetch');
  assert.deepEqual(command.group.receivedShares()!.list().map(row => row.shareId), ['s2']);
  assert.deepEqual(view1Shares.list().map(row => row.shareId), ['s2']);
  assert.equal(view1Shares.removed?.('s1'), true);
  assert.throws(() => view1Dir.captureShareGuestAccess('s1'), { code: 'ACCESS_REVOKED', message: /REMOTE_AGENT_SHARE_UNAVAILABLE/ });

  const view1Access = view1Dir.captureShareGuestAccess('s2');
  const runtimeKeyBeforeClose = command.lifecycle.runtimeKey();
  assert.ok(runtimeKeyBeforeClose);
  view1Events = 0;
  view1.close();

  assert.equal(command.lifecycle.runtimeKey(), runtimeKeyBeforeClose, 'closing old view never takes over or restarts H3 lifecycle');
  assert.equal(receivedPollTimers().length, 1);
  assert.deepEqual(view1Shares.list(), []);
  assert.equal(Number.isNaN(view1Shares.accessEpoch('s2')), true);
  assert.throws(() => view1Access.assertCurrent(), /PRECONDITION_FAILED/);
  assert.throws(() => view1Dir.captureShareGuestAccess('s2'), /PRECONDITION_FAILED/);
  await view1Shares.requests().refresh('stale-after-close');
  assert.equal(receivedCalls(), 2);

  const view2 = openBorrowed();
  let view2Events = 0;
  view2.ports.onReceivedChanged(() => { view2Events++; });
  const view2Shares = view2.ports.receivedShares()!;
  const view2Dir = view2.ports.shareDirectory()!;
  await settle();
  assert.equal(receivedCalls(), 2, 'reopening a fresh borrowed view reuses the live H3 guest with zero extra fetches');
  assert.equal(receivedPollTimers().length, 1);
  assert.deepEqual(view2Shares.list().map(row => row.shareId), ['s2']);
  assert.doesNotThrow(() => view2Dir.captureShareGuestAccess('s2').assertCurrent());

  view2Events = 0;
  server.reply({ rows: ['s2', 's3'] });
  await view2Shares.requests().refresh('reopened-refresh');
  await settle();
  assert.equal(receivedCalls(), 3);
  assert.equal(view1Events, 0, 'closed old view remains silent after reopen');
  assert.ok(view2Events >= 1, 'reopened view receives subsequent updates');
  assert.deepEqual(view2Shares.list().map(row => row.shareId).sort(), ['s2', 's3']);

  const preHoldAccess = view2Dir.captureShareGuestAccess('s2');
  state.held = true;
  state.hold++;
  assert.deepEqual(view2Shares.list(), [], 'hold synchronously blocks borrowed group handles');
  assert.throws(() => preHoldAccess.assertCurrent(), /PRECONDITION_FAILED/);
  assert.equal(view2.ports.receivedShares(), null);
  emitBoundary();
  await waitBoundary();
  assert.equal(receivedPollTimers().length, 0);
  view2.sync();
  assert.equal(view2.ports.receivedShares(), null);
  assert.equal(receivedCalls(), 3, 'borrower never restarts polling while H3 lifecycle is held');

  server.reply({ rows: ['s2', 's3'] });
  state.held = false;
  emitBoundary();
  await waitBoundary();
  assert.equal(receivedCalls(), 4, 'hold release starts one received fetch under H3 lifecycle');
  assert.equal(receivedPollTimers().length, 1);
  assert.deepEqual(view2Shares.list(), [], 'pre-hold handle stays permanently retired');
  const postHoldShares = view2.ports.receivedShares()!;
  assert.deepEqual(postHoldShares.list().map(row => row.shareId).sort(), ['s2', 's3']);

  state.owner = 'b13h3-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', state.owner, true);
  assert.deepEqual(postHoldShares.list(), [], 'owner switch synchronously blocks prior owner handles');
  server.reply({ rows: ['s-owner-2'] });
  emitBoundary();
  await waitBoundary();
  assert.equal(receivedCalls(), 5, 'owner switch starts one received fetch for the new owner');
  assert.equal(receivedPollTimers().length, 1);
  const owner2Shares = view2.ports.receivedShares()!;
  assert.deepEqual(owner2Shares.list().map(row => row.shareId), ['s-owner-2']);

  await command.stop();
  await settle();
  assert.equal(receivedPollTimers().length, 0, 'stopping H3 command stops the single poll timer');
  assert.deepEqual(owner2Shares.list(), [], 'stopping H3 command fails closed on borrowed handles');
  assert.equal(view2.ports.receivedShares(), null);
  assert.equal(view2.ports.shareDirectory(), null);
  view2.sync();
  await owner2Shares.requests().refresh('after-command-stop');

  const view3 = openBorrowed();
  assert.equal(view3.ports.receivedShares(), null, 'reopening a borrowed view after H3 stop fails closed');
  assert.equal(view3.ports.shareDirectory(), null);
  view3.sync();
  assert.equal(receivedCalls(), 5, 'borrower never starts polling after H3 lifecycle stops');
  assert.equal(receivedPollTimers().length, 0);
  assert.deepEqual(state.warnings, []);
});

test('receivedPollTimers counts only guest poll timers while owned lifecycle prepareSnapshot holds a transient 60s timer after hold release', async t => {
  let writerGate: PromiseWithResolvers<void> | null = null;
  let writerDone: PromiseWithResolvers<void> | null = null;
  const releaseWriterGate = () => {
    const gate = writerGate;
    writerGate = null;
    gate?.resolve();
  };
  const f = setupJoint(t, {
    startReceived: true,
    waitBeforeWriter: () => writerGate?.promise ?? Promise.resolve(),
    onWriterDone: () => { writerDone?.resolve(); },
  });
  try {
    f.server.reply({ rows: ['s1'] });
    await f.lifecycle.start();
    const view = f.openGroupRead(true);
    await settle();
    assert.equal(f.receivedCalls(), 1);
    assert.equal(f.receivedPollTimers().length, 1);
    assert.equal(f.ownedLifecycleTimers().length, 0);

    f.state.held = true;
    f.state.hold++;
    f.emitBoundary();
    await f.waitBoundary();
    assert.equal(f.receivedPollTimers().length, 0);

    writerGate = Promise.withResolvers<void>();
    writerDone = Promise.withResolvers<void>();
    f.server.reply({ rows: ['s1', 's2'] });
    f.state.held = false;
    f.emitBoundary();
    await settle();
    assert.equal(f.receivedCalls(), 2);
    assert.equal(f.ownedLifecycleTimers().length, 1, 'owned lifecycle transiently holds its own 60s timer while prepareSnapshot is in flight');
    assert.equal(f.receivedPollTimers().length, 1, 'guest received-share poll timer count excludes owned lifecycle 60s timer');

    releaseWriterGate();
    await writerDone.promise;
    await f.waitBoundary();
    assert.equal(f.ownedLifecycleTimers().length, 0);
    assert.equal(f.receivedPollTimers().length, 1);
    assert.deepEqual(view.ports.receivedShares()!.list().map(row => row.shareId).sort(), ['s1', 's2']);
  } finally {
    releaseWriterGate();
  }
});

test('B13/H3 owner switch waits for prior owner in-flight withWriter retirement before opening new owner received fetch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-share-b13h3-wait-'));
  configureUserDataDir(root);
  const initialOwner = 'b13h3-wait-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', initialOwner, true);

  const timers = installGuestPollTimerTracker();
  const server = createParityServer();
  const realBase = readAuthEndpoints('global').deviceLinkApiBaseUrl ?? '';
  const calls: string[] = [];
  const inFlightReceived = createInFlightTracker();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    const pathname = new URL(url).pathname;
    calls.push((request.method ?? 'GET') + ' ' + pathname);
    beforeDispatch?.();
    if (pathname.endsWith('/provider-shares')) {
      return Response.json({ shares: [] });
    }
    const task = server.fetch(realBase && url.startsWith(realBase) ? PARITY_ENDPOINT + url.slice(realBase.length) : url, request);
    return pathname.includes('/received') ? inFlightReceived.track(task) : task;
  });

  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const state = {
    owner: initialOwner,
    connected: true,
    authenticated: true,
    held: false,
    hold: 0,
    online: true,
    deviceId: 'b13h3-wait-device',
    warnings: [] as string[],
    link: {
      settingsRevocation: {
        capture(target) {
          return { state: 'current', target, stamp: 'b13h3-wait-stamp' };
        },
        assertCurrent() {},
      },
      async invokeGuardedDeviceRead(guarded) {
        guarded.assertCurrent();
        return { ok: true, result: { providers: [{ id: 'anthropic', label: 'Claude' }] } };
      },
      readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
    } as GroupShareReadLink,
  };

  const serverApi = createHostServerApi({
    token: () => 'synthetic-b13h3-wait-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });

  const writerGate = Promise.withResolvers<void>();
  let writerWaiting = false;
  const lease = { profile: 'b13h3-wait-p1', assertCurrent() {} };
  const command = createHostProviderShareCommand({
    lifecycle: {
      userDataDir: root,
      connected: () => state.connected,
      onBoundary(listener) {
        boundaries.add(listener);
        return () => { boundaries.delete(listener); };
      },
      onMembershipChange: () => () => {},
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked(_roster, check) { check(); },
        async withWriter(work) {
          if (state.hold > 0 && state.owner === initialOwner && !state.held) {
            writerWaiting = true;
            await writerGate.promise;
          }
          await work(() => {});
        },
      },
      lists: {
        serverApi,
        endpoint: () => realBase,
        authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), state.owner, 'global', realBase, state.deviceId]),
        ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey,
        ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => 'cloud:' + state.owner,
        authRealm: () => 'global',
        isAuthenticated: () => state.authenticated,
        isBoundaryPending: isAppSessionBoundaryPending,
        isProfileHeld: () => state.held,
        encryptedSharing: () => false,
        sharingPolicyGeneration: () => 0,
      },
      owned: {
        selfDeviceId: () => state.deviceId,
        remoteControlEnabled: () => false,
        providerRemote: () => false,
        profileHoldGeneration: () => state.hold,
      },
      directory: {
        revocation: () => state.link.settingsRevocation ?? null,
        read: guarded => state.link.invokeGuardedDeviceRead(guarded),
      },
    },
    authority: { lease: () => lease, leaseProfile: () => 'b13h3-wait-p1' },
    relay: {
      online: () => state.online,
      onChanged(listener) {
        relayListeners.add(listener);
        return () => { relayListeners.delete(listener); };
      },
    },
  } as HostProviderShareCommandDeps);

  const view = createHostGroupShareRead({
    serverApi,
    account: () => ({ realm: 'global', authenticated: state.authenticated }),
    deviceId: () => state.deviceId,
    deviceLink: () => state.link,
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    borrowed: command.lifecycle,
    warn: code => state.warnings.push(code),
  });
  const receivedCalls = () => calls.filter(entry => entry.includes('/received')).length;
  const receivedPollTimers = timers.receivedPollTimers;
  const emitBoundary = () => { for (const listener of [...boundaries]) listener(); };
  const waitBoundary = () => waitForLifecycleBoundary(command, inFlightReceived.drain);

  t.after(async () => {
    writerGate.resolve();
    view.close();
    await command.stop();
    timers.restore();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  server.reply({ rows: ['s1'] });
  await command.start();
  await waitBoundary();
  assert.equal(receivedCalls(), 1);
  assert.equal(receivedPollTimers().length, 1);

  state.held = true;
  state.hold++;
  emitBoundary();
  await waitBoundary();
  assert.equal(receivedPollTimers().length, 0);

  server.reply({ rows: ['s1', 's2'] });
  state.held = false;
  emitBoundary();
  await settle();
  assert.equal(writerWaiting, true, 'prior owner withWriter is still in flight after hold release');
  assert.equal(receivedCalls(), 2);
  assert.equal(receivedPollTimers().length, 1);
  const postHoldShares = view.ports.receivedShares()!;
  assert.deepEqual(postHoldShares.list().map(row => row.shareId).sort(), ['s1', 's2']);

  state.owner = 'b13h3-wait-owner-' + ++ownerCounter;
  commitVolatileAppSession('cloud', state.owner, true);
  assert.deepEqual(postHoldShares.list(), [], 'owner switch synchronously invalidates prior owner handles');
  server.reply({ rows: ['s-owner-2'] });
  emitBoundary();
  await settle();
  assert.equal(receivedCalls(), 2, '60 setImmediate turns cannot pass the in-flight withWriter retirement boundary');
  assert.equal(receivedPollTimers().length, 0, 'prior owner poll timer stopped while waiting for retirement');

  let boundarySettled = false;
  const switchBoundary = waitBoundary().then(() => { boundarySettled = true; });
  await settle();
  assert.equal(boundarySettled, false, 'waitBoundary remains pending until prior owner withWriter retires');

  writerGate.resolve();
  await switchBoundary;
  assert.equal(boundarySettled, true);
  assert.equal(receivedCalls(), 3, 'new owner starts one received fetch once in-flight retirement completes');
  assert.equal(receivedPollTimers().length, 1);
  const owner2Shares = view.ports.receivedShares()!;
  assert.deepEqual(owner2Shares.list().map(row => row.shareId), ['s-owner-2']);
  assert.deepEqual(postHoldShares.list(), [], 'prior owner handle stays permanently dead');

  await command.stop();
  await settle();
  assert.equal(receivedPollTimers().length, 0);
  assert.equal(view.ports.receivedShares(), null);
  view.sync();
  assert.equal(receivedCalls(), 3, 'stopped command never restarts polling');
  assert.deepEqual(state.warnings, []);
});
