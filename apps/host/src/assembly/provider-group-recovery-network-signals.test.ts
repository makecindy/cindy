import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import {
  markSessionTurnEndedDurable,
  markSessionTurnStartedDurable,
} from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { HostSameAccountPresence } from '../agent/hostNetworkSignalsCore.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostNetworkSignalsAssembly } from './host-network-signals.ts';
import { hostHeldTurnMarkers } from './provider-group-held-turn-marker.ts';
import {
  createHostGroupRecoveryWiring,
  type HostGroupRecoveryBinding,
  type HostGroupRecoveryQueue,
  type HostGroupRecoveryRuntime,
} from './provider-group-recovery-wiring.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const S1 = 'joint-s1';
const S2 = 'joint-s2';
const S3 = 'joint-s3';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function fakePresence() {
  const online = new Set<string>();
  const listeners = new Set<(deviceId: string) => void>();
  const everListened: Array<(deviceId: string) => void> = [];
  const presence: HostSameAccountPresence = Object.freeze({
    isOnline: (deviceId: string) => online.has(deviceId),
    onPeerOnline: (listener: (deviceId: string) => void) => {
      listeners.add(listener);
      everListened.push(listener);
      return () => { listeners.delete(listener); };
    },
  });
  return {
    presence,
    online,
    listeners,
    everListened,
    comeOnline(deviceId: string) {
      const was = online.has(deviceId);
      online.add(deviceId);
      if (!was) for (const listener of [...listeners]) listener(deviceId);
    },
  };
}

interface TimerEntry {
  at: number;
  fn: () => void;
  cleared: boolean;
}

function manualClock(start = 10_000_000) {
  let now = start;
  const timers: TimerEntry[] = [];
  return {
    now: () => now,
    random: () => 0,
    setTimer(fn: () => void, delayMs: number) {
      const entry: TimerEntry = { at: now + Math.max(0, delayMs), fn, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer(handle: unknown) {
      (handle as TimerEntry).cleared = true;
    },
    tick(ms: number) { now += ms; },
    async advance(ms: number, settle: () => Promise<void>) {
      const target = now + ms;
      for (;;) {
        const ready = timers
          .filter(entry => !entry.cleared && entry.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!ready) break;
        now = ready.at;
        ready.cleared = true;
        ready.fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

function makeItem(clientId: string, overrides: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage {
  return {
    clientId,
    text: 'hello',
    persistedContent: 'hello',
    chatMessage: { role: 'user', content: 'hello', clientId },
    workingDir: '/p',
    model: 'fixture',
    effort: 'medium',
    permissionMode: 'default',
    hostAcceptedAtMs: 1,
    createOpts: { agentKind: 'claude-code', workingDir: '/p', model: 'fixture' },
    ...overrides,
  } as AgentInputQueuedMessage;
}

async function buildJointHarness(
  t: TestContext,
  options: {
    fetchMode?: 'controlled' | 'auto';
    online?: boolean;
  } = {},
) {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'x3-x9-joint-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-joint' });
  configureAppDataDir(path.join(root, 'app-data'));
  const previousSession = getActiveAppSession();
  commitVolatileAppSession('cloud', 'owner-joint', true);

  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-joint',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  setCurrentDbClient(database, 'owner-joint');
  const addSession = (id: string, agentDeviceId: string | null = null) => {
    database.drizzle.insert(sessions).values({
      id,
      source: 'desktop',
      status: 'active',
      agentKind: 'claude-code',
      model: 'fixture',
      workingDir: root,
      agentDeviceId,
      createdAt: 1,
      updatedAt: 1,
    }).run();
  };
  for (const id of [S1, S2, S3]) addSession(id);

  const clock = manualClock();
  const quietLogger = { info() {}, warn() {}, error() {} };
  const usageStore = createUsageLimitRecoveryStore({
    filePath: () => path.join(root, 'usage-waits.json'),
    scopeKey: activeOwnerScopeKey,
    log: quietLogger,
  });
  const networkStore = createNetworkRecoveryStore({
    filePath: () => path.join(root, 'network-waits.json'),
    scopeKey: activeOwnerScopeKey,
    log: quietLogger,
  });
  const pendingProbes: Array<PromiseWithResolvers<{ status: number }>> = [];
  const netState = { online: options.online ?? false, probes: 0 };
  const invalidated = new Set<() => void>();
  const stable = new Set<() => void>();
  const holdListeners = new Set<() => void>();
  const link = { current: fakePresence() };
  const boundaryPending = false;
  let queue!: ReturnType<typeof createInputQueue>;

  const signals = createHostNetworkSignalsAssembly({
    probeUrl: () => 'https://probe.invalid',
    fetch: async () => {
      netState.probes += 1;
      if (options.fetchMode === 'controlled') {
        const next = Promise.withResolvers<{ status: number }>();
        pendingProbes.push(next);
        return next.promise;
      }
      if (!netState.online) return { status: 503 };
      return { status: 204 };
    },
    presence: () => link.current.presence,
    ownerScope: activeOwnerScopeKey,
    isBoundaryPending: () => boundaryPending,
    profileHeld: () => queue ? queue.isHeldForDesktop() : false,
    onProfileHold: listener => { holdListeners.add(listener); return () => { holdListeners.delete(listener); }; },
    onSessionInvalidated: listener => { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
    onSessionStable: listener => { stable.add(listener); return () => { stable.delete(listener); }; },
    now: clock.now,
  });

  const warnings: string[] = [];
  const bindings: Array<{ runtime: HostGroupRecoveryRuntime; binding: HostGroupRecoveryBinding }> = [];
  const continuedNetwork: string[] = [];
  const realMarkers = hostHeldTurnMarkers();

  const wiring = createHostGroupRecoveryWiring({
    queue: () => ({
      ...(queue as unknown as HostGroupRecoveryQueue),
      orcaCoordinator: () => viewCoordinator(queue.orcaCoordinator() as AgentInputCoordinator),
    }),
    usage: {
      now: clock.now,
      random: clock.random,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isEligible: async () => true,
      resolveResetAt: async () => clock.now() + 10_000,
      readRow: async sessionId => getSessionRowSnapshotStrict(sessionId),
      isScheduleOriginCurrent: async () => true,
      store: usageStore,
      settleTerminalChildTaskFailure() {},
      log: { info() {}, warn() {} },
    },
    scheduler: {
      clearNetworkWait: sessionId => { (queue.orcaCoordinator() as AgentInputCoordinator).cancelNetworkRecoveryWait(sessionId); },
      teardown: sessionId => { (queue.orcaCoordinator() as AgentInputCoordinator).clearSession(sessionId); },
      failureDetail: message => message,
      log: { info() {} },
    },
    held: {
      surface() {},
      settleFailure() {},
      deliverTerminal() {},
      bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      noteUserAction() {},
      log: { info() {} },
    },
    evidence: {
      getSession: () => undefined,
      isLocalAccountPoolTurn: () => false,
      hasLocalAccountGroupBinding: () => false,
      isTerminalError: () => true,
    },
    turnEnd: {
      readMarker: realMarkers.readMarker,
      markEnded: realMarkers.markEnded,
    },
    network: {
      ...signals.network,
      store: () => networkStore,
      readRow: async sessionId => getSessionRowSnapshotStrict(sessionId),
      isSharedTaskActive: () => false,
      goalOwnsProbe: async () => false,
      companionShadow: () => null,
      readCompanion: async () => null,
      userDataDir: () => profile,
      ownerScope: activeOwnerScopeKey,
      isBoundaryPending: () => boundaryPending,
      onSessionInvalidated: listener => { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
      onSessionStable: listener => { stable.add(listener); return () => { stable.delete(listener); }; },
      clock,
      log: message => { warnings.push(message); },
    },
    log: { warn: message => { warnings.push(message); } },
  });
  signals.attach(wiring.network);

  const viewedCoordinators = new WeakMap<AgentInputCoordinator, AgentInputCoordinator>();
  const viewCoordinator = (coordinator: AgentInputCoordinator): AgentInputCoordinator => {
    const existing = viewedCoordinators.get(coordinator);
    if (existing) return existing;
    const proxy = new Proxy(coordinator, {
      get(target, prop) {
        if (prop === 'continueAfterNetworkRecovery') {
          return async (sessionId: string, token: number) => {
            if (!target.isNetworkRecoveryWaitCurrent(sessionId, token)) return 'superseded';
            continuedNetwork.push(sessionId);
            target.cancelNetworkRecoveryWait(sessionId, token);
            return 'resumed';
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    viewedCoordinators.set(coordinator, proxy);
    return proxy;
  };

  const baseHooks = wiring.inputQueueHooks;
  queue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    getOwner: getCurrentDbClientSnapshot,
    readSession: (id: string) => getSessionRowSnapshotStrict(id),
    admitLocalRoute: async () => {},
    sent() {},
    markStarted: (...args: Parameters<typeof markSessionTurnStartedDurable>) => markSessionTurnStartedDurable(...args),
    markEnded: (sessionId: string, at: number, _admission?: unknown, assertUndispatched?: () => void) =>
      markSessionTurnEndedDurable(sessionId, at, assertUndispatched),
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    beforeProfileHold: () => {
      baseHooks.beforeProfileHold();
    },
    afterProfileReopen: async () => {
      await baseHooks.afterProfileReopen();
      signals.sync();
    },
    groupRecovery: {
      bindRuntime: (runtime: HostGroupRecoveryRuntime) => {
        const viewed: HostGroupRecoveryRuntime = {
          ...runtime,
          coordinator: () => viewCoordinator(runtime.coordinator()),
        };
        const binding = wiring.bindRuntime(viewed);
        bindings.push({ runtime: viewed, binding });
        return binding;
      },
    },
  });

  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 8; j += 1) await flush();
      await queue.drainHistories();
      await wiring.drainTurnEnds();
      await usageStore.flush();
      await networkStore.flush();
    }
  };

  t.after(async () => {
    signals.close();
    await wiring.beforeExit();
    await queue.dispose();
    await usageStore.flush();
    await networkStore.flush();
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
    rmSync(root, { recursive: true, force: true });
    if (shared !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  });

  return {
    root,
    profile,
    database,
    clock,
    signals,
    wiring,
    queue,
    bindings,
    pendingProbes,
    netState,
    usageStore,
    networkStore,
    continuedNetwork,
    warnings,
    settle,
    currentCoordinator: () => viewCoordinator(queue.orcaCoordinator() as AgentInputCoordinator),
    async reopenHold() {
      queue.holdForDesktop('Desktop is using the profile');
      for (const listener of [...holdListeners]) listener();
      assert.equal(await queue.releaseDesktopHold(), true);
      await settle();
    },
  };
}

test('an offline-only failure waits for the network once the latest probe failed, continues exactly once after connectivity is confirmed, and is not taken for a network failure afterwards', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'controlled' });
  const init = { method: 'HEAD' as const, signal: new AbortController().signal, cache: 'no-store' as const };

  const pA = h.signals.network.fetch('https://probe.invalid', init);
  const pB = h.signals.network.fetch('https://probe.invalid', init);
  h.pendingProbes[0]!.resolve({ status: 204 });
  await pA;
  h.clock.tick(10);
  h.pendingProbes[1]!.reject(new Error('ENETUNREACH'));
  await assert.rejects(pB, /ENETUNREACH/);
  assert.equal(h.signals.network.isLocallyOffline(), true);

  const coord = h.currentCoordinator();
  const queued = makeItem('acp-offline-1');
  coord.enqueue(S1, queued, { manualUiSend: true });
  await h.settle();
  const acpFailure = { reason: 'acp-request-failed', message: 'provider request failed' };
  coord.onTurnEvent(S1, 'error', acpFailure.message, acpFailure);
  coord.onTurnEvent(S1, 'done');
  coord.resumeModelGroupNetworkWait(S1, queued, acpFailure);
  await h.settle();
  assert.equal(h.currentCoordinator().hasNetworkRecoveryWait(S1), true, 'offline-only acp-request-failed must arm wait when newer probe B failed');
  assert.equal(h.netState.probes, 2, 'arming offline-only wait spends 0 extra probes');

  h.signals.connectivityConfirmed();
  await h.clock.advance(5_000, h.settle);
  assert.deepEqual(h.continuedNetwork, [S1], 'connectivityConfirmed wakes and continues the wait exactly once');
  assert.equal(h.signals.network.isLocallyOffline(), false);

  h.signals.connectivityConfirmed();
  await h.clock.advance(10_000, h.settle);
  assert.deepEqual(h.continuedNetwork, [S1], 'repeated connectivityConfirmed never double-continues');

  const queued2 = makeItem('acp-online-2');
  coord.enqueue(S2, queued2, { manualUiSend: true });
  await h.settle();
  coord.onTurnEvent(S2, 'error', acpFailure.message, acpFailure);
  coord.onTurnEvent(S2, 'done');
  coord.resumeModelGroupNetworkWait(S2, queued2, acpFailure);
  await h.settle();
  assert.equal(h.currentCoordinator().hasNetworkRecoveryWait(S2), false, 'after connectivityConfirmed cleared offline memory, acp-request-failed does not falsely arm wait');
});

test('a hard-offline failure that arrives late from a runtime a hold replaced does not mark the Host offline, so an offline-only failure on the rebuilt runtime is not taken for a network failure', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'auto', online: true });
  assert.equal(h.signals.network.isLocallyOffline(), false);
  const binding1 = h.bindings[0]!.binding;
  const coord1 = h.currentCoordinator();

  await h.reopenHold();
  const coord2 = h.currentCoordinator();
  assert.notEqual(coord2, coord1);
  assert.equal(h.signals.network.isLocallyOffline(), false);

  h.clock.tick(10);
  binding1.onNetworkRecoverableError!(S1, { message: 'connect ENETUNREACH' }, makeItem('stale-net-1'), 1, false);
  await h.settle();
  assert.equal(coord2.hasNetworkRecoveryWait(S1), false, 'the network recovery refuses the replaced issuer');
  assert.equal(h.signals.network.isLocallyOffline(), false, 'the late failure of the replaced runtime is not remembered');

  const queued = makeItem('r2-acp-1');
  coord2.enqueue(S2, queued, { manualUiSend: true });
  await h.settle();
  const acpFailure = { reason: 'acp-request-failed', message: 'provider request failed' };
  coord2.onTurnEvent(S2, 'error', acpFailure.message, acpFailure);
  coord2.onTurnEvent(S2, 'done');
  coord2.resumeModelGroupNetworkWait(S2, queued, acpFailure);
  await h.settle();
  assert.equal(coord2.hasNetworkRecoveryWait(S2), false, 'an offline-only failure on the rebuilt runtime does not wait for the network');
});
