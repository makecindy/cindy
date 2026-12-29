import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, TurnDispatchRejectedError, type AgentKind } from '@cindy/maker-core';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import {
  drainSessionActiveTurnWrites,
  markSessionTurnEndedDurable,
  markSessionTurnStartedDurable,
} from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { eq } from 'drizzle-orm';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { HostSameAccountPresence } from '../agent/hostNetworkSignalsCore.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createProviderGroupSend, type ProviderGroupSend } from '../agent/wave4/providerGroup/groupSendCore.ts';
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
const LIMIT = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await flush();
  }
  throw new Error('waitFor timed out');
}

function createFakeMaker(
  t: TestContext,
  hooks: {
    startSession?: (opts: { model?: string; providerId?: string }) => Promise<void> | void;
    send?: (handle: { sent: unknown[]; emit: (event: Record<string, unknown>) => void }, msg: unknown, sendOpts: unknown) => Promise<void>;
    abort?: () => Promise<void>;
  } = {},
) {
  const handles: Array<{ id: string; sent: unknown[]; closed: boolean; emit: (event: Record<string, unknown>) => void }> = [];
  const agent = {
    capabilities: {
      switchModel: { supported: false, reason: 'not-implemented' },
      effort: { supported: false, reason: 'not-implemented' },
      setPermissionModeMidSession: { supported: false, reason: 'not-implemented' },
      rewind: { supported: false, reason: 'not-implemented' },
      memory: { supported: false, reason: 'not-implemented' },
      permissionModes: [],
    },
    startSession: async (opts: { model?: string; providerId?: string }) => {
      if (hooks.startSession) await hooks.startSession(opts);
      const eventsQueue: Array<Record<string, unknown>> = [];
      let wake: (() => void) | null = null;
      const closed = Promise.withResolvers<void>();
      const push = (event: Record<string, unknown>) => {
        eventsQueue.push(event);
        wake?.();
        wake = null;
      };
      const handle = {
        id: `joint-native-${handles.length}`,
        agentKind: 'claude-code' as const,
        model: opts.model,
        closed: false,
        sent: [] as unknown[],
        send: async (msg: unknown, sendOpts: unknown) => {
          if (hooks.send) return hooks.send(handle, msg, sendOpts);
          handle.sent.push(msg);
        },
        steer: async () => {},
        abort: async () => { if (hooks.abort) return hooks.abort(); },
        close: async () => { handle.closed = true; closed.resolve(); wake?.(); },
        emit: (event: Record<string, unknown>) => push({ source: 'claude-code', ...event }),
        events: async function* () {
          while (!handle.closed) {
            if (eventsQueue.length > 0) { yield eventsQueue.shift()!; continue; }
            await Promise.race([new Promise<void>(resolve => { wake = resolve; }), closed.promise]);
          }
          while (eventsQueue.length > 0) yield eventsQueue.shift()!;
        },
        getUsageSnapshot: () => undefined,
        setInteractionResolver: () => {},
      };
      handles.push(handle);
      return handle;
    },
    dispose: async () => {},
  };
  const rows = new Map<string, Record<string, unknown>>();
  const storage = {
    create: async (meta: Record<string, unknown>) => {
      const row: Record<string, unknown> = { ...meta, createdAt: Date.now(), updatedAt: Date.now() };
      rows.set(String(row.id), row);
      return row;
    },
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id: string, patch: Record<string, unknown>) => {
      const next = { ...rows.get(id), ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return next;
    },
    compareAndClearSdkSessionId: async () => false,
    delete: async (id: string) => { rows.delete(id); },
  };
  const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
  const maker = new Maker({ agents: { 'claude-code': agent as never }, storage: storage as never, logger: silent as never });
  t.after(() => maker.shutdown());
  return { maker, handles };
}

async function buildJointHarness(
  t: TestContext,
  options: {
    maker?: Maker | null;
    fetchMode?: 'controlled' | 'auto';
    online?: boolean;
    providerGroupSend?: ProviderGroupSend;
    assertProviderExecutionSupported?: () => void;
    defaultProviderId?: string | null;
    onUsageReadRow?: (sessionId: string) => Promise<void> | void;
    onNetworkReadRow?: (sessionId: string) => Promise<void> | void;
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
  const openedDatabases: Array<{ dispose(): Promise<void> }> = [];
  const openDbForOwner = async (ownerId: string) => {
    const opened = await openOwnerDatabase({
      userDataDir: profile,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({
      db: opened.db,
      drizzle: opened.drizzle,
      dispose: async () => { opened.db.close(); },
    });
    openedDatabases.push(client);
    return client;
  };
  let database = await openDbForOwner('owner-joint');
  setCurrentDbClient(database, 'owner-joint');
  const addSessionTo = (targetDb: typeof database, id: string, agentDeviceId: string | null = null) => {
    targetDb.drizzle.insert(sessions).values({
      id,
      source: 'desktop',
      status: 'active',
      agentKind: 'claude-code',
      model: 'fixture',
      providerId: options.defaultProviderId ?? null,
      workingDir: root,
      agentDeviceId,
      createdAt: 1,
      updatedAt: 1,
    }).run();
  };
  const addSession = (id: string, agentDeviceId: string | null = null) => addSessionTo(database, id, agentDeviceId);
  for (const id of [S1, S2, S3]) addSession(id);

  const clock = manualClock();
  const quietLogger = { info() {}, warn() {}, error() {} };
  const usageStore = createUsageLimitRecoveryStore({
    filePath: () => path.join(root, `usage-waits-${activeOwnerScopeKey().replace(/[^a-zA-Z0-9_-]/g, '_')}.json`),
    scopeKey: activeOwnerScopeKey,
    log: quietLogger,
  });
  const networkStore = createNetworkRecoveryStore({
    filePath: () => path.join(root, `network-waits-${activeOwnerScopeKey().replace(/[^a-zA-Z0-9_-]/g, '_')}.json`),
    scopeKey: activeOwnerScopeKey,
    log: quietLogger,
  });
  const pendingProbes: Array<PromiseWithResolvers<{ status: number }>> = [];
  const netState = { online: options.online ?? false, probes: 0 };
  const invalidated = new Set<() => void>();
  const stable = new Set<() => void>();
  const holdListeners = new Set<() => void>();
  const link = { current: fakePresence() };
  let boundaryPending = false;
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
  const continuedUsage: string[] = [];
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
      readRow: async sessionId => {
        if (options.onUsageReadRow) await options.onUsageReadRow(sessionId);
        return getSessionRowSnapshotStrict(sessionId);
      },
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
      readRow: async sessionId => {
        if (options.onNetworkReadRow) await options.onNetworkReadRow(sessionId);
        return getSessionRowSnapshotStrict(sessionId);
      },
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
        if (prop === 'continueAfterNetworkRecovery' && !options.maker) {
          return async (sessionId: string, token: number) => {
            if (!target.isNetworkRecoveryWaitCurrent(sessionId, token)) return 'superseded';
            continuedNetwork.push(sessionId);
            target.cancelNetworkRecoveryWait(sessionId, token);
            return 'resumed';
          };
        }
        if (prop === 'continueAfterUsageLimitReset' && !options.maker) {
          return async (sessionId: string, token: number) => {
            if (!target.isUsageLimitWaitCurrent(sessionId, token)) return 'superseded';
            continuedUsage.push(sessionId);
            target.cancelUsageLimitWait(sessionId, token);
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
  const markEndedCounts = new Map<string, number>();
  const countedMarkEnded = (sessionId: string, at: number, _admission?: unknown, assertUndispatched?: () => void) => {
    markEndedCounts.set(sessionId, (markEndedCounts.get(sessionId) ?? 0) + 1);
    return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
  };
  queue = createInputQueue({
    getMaker: () => options.maker ?? null,
    hub: { publish() {} },
    getOwner: getCurrentDbClientSnapshot,
    readSession: (id: string) => getSessionRowSnapshotStrict(id),
    admitLocalRoute: async () => {},
    sent() {},
    ...(options.providerGroupSend ? { providerGroupSend: options.providerGroupSend } : {}),
    ...(options.assertProviderExecutionSupported ? { assertProviderExecutionSupported: options.assertProviderExecutionSupported } : {}),
    markStarted: (...args: Parameters<typeof markSessionTurnStartedDurable>) => markSessionTurnStartedDurable(...args),
    markEnded: countedMarkEnded,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    beforeProfileHold: () => {
      baseHooks.beforeProfileHold();
    },
    afterProfileReopen: async () => {
      try { await baseHooks.afterProfileReopen(); }
      finally { signals.sync(); }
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
    for (const dbClient of openedDatabases) await dbClient.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
    rmSync(root, { recursive: true, force: true });
    if (shared !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  });

  return {
    root,
    profile,
    get database() { return database; },
    clock,
    signals,
    wiring,
    queue,
    bindings,
    pendingProbes,
    netState,
    link,
    usageStore,
    networkStore,
    continuedNetwork,
    continuedUsage,
    warnings,
    markEndedCounts,
    settle,
    addSession,
    setProviderId(sessionId: string, providerId: string | null) {
      database.drizzle.update(sessions).set({ providerId }).where(eq(sessions.id, sessionId)).run();
    },
    setDevice(sessionId: string, deviceId: string | null) {
      database.drizzle.update(sessions).set({ agentDeviceId: deviceId }).where(eq(sessions.id, sessionId)).run();
    },
    messageRows(sessionId: string, targetDb = database) {
      return targetDb.drizzle.select().from(messages).where(eq(messages.sessionId, sessionId)).all();
    },
    currentCoordinator: () => viewCoordinator(queue.orcaCoordinator() as AgentInputCoordinator),
    async marker(sessionId: string) {
      await drainSessionActiveTurnWrites(sessionId);
      const row = await getSessionRowSnapshotStrict(sessionId);
      return { activeTurnStartedAt: row?.activeTurnStartedAt ?? null, lastTurnEndedAt: row?.lastTurnEndedAt ?? null };
    },
    holdForDesktop(reason = 'Desktop is using the profile') {
      queue.holdForDesktop(reason);
      for (const listener of [...holdListeners]) listener();
    },
    async reopenHold() {
      queue.holdForDesktop('Desktop is using the profile');
      for (const listener of [...holdListeners]) listener();
      assert.equal(await queue.releaseDesktopHold(), true);
      await settle();
    },
    async switchOwner(nextOwnerId: string) {
      const previousDb = database;
      boundaryPending = true;
      await wiring.beforeOwnerChange();
      for (const listener of [...invalidated]) listener();
      await queue.dispose();
      const nextDb = await openDbForOwner(nextOwnerId);
      database = nextDb;
      for (const id of [S1, S2, S3]) addSessionTo(nextDb, id);
      configureHostOwner({ userDataDir: profile, ownerId: nextOwnerId });
      commitVolatileAppSession('cloud', nextOwnerId, true);
      setCurrentDbClient(nextDb, nextOwnerId);
      link.current = fakePresence();
      boundaryPending = false;
      for (const listener of [...stable]) listener();
      assert.equal(await wiring.afterOwnerReady(), true);
      signals.sync();
      await settle();
      return { previousDb, nextDb };
    },
  };
}

test('joint-1: X9 309e92882a0 probe ordering wired into D7 wiring and real input-queue prevents stale probe overrides', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'controlled' });
  const init = { method: 'HEAD' as const, signal: new AbortController().signal, cache: 'no-store' as const };

  const probeA = h.signals.network.fetch('https://probe.invalid', init);
  const probeB = h.signals.network.fetch('https://probe.invalid', init);
  h.pendingProbes[0]!.resolve({ status: 204 });
  assert.equal((await probeA).status, 204);
  assert.equal(h.signals.network.isLocallyOffline(), false);
  h.clock.tick(10);
  h.pendingProbes[1]!.resolve({ status: 503 });
  assert.equal((await probeB).status, 503);
  assert.equal(h.signals.network.isLocallyOffline(), true, 'newer probe B 503 after older probe A 204 must mark Host offline');

  const probeC = h.signals.network.fetch('https://probe.invalid', init);
  const probeD = h.signals.network.fetch('https://probe.invalid', init);
  h.clock.tick(10);
  h.pendingProbes[3]!.resolve({ status: 204 });
  assert.equal((await probeD).status, 204);
  assert.equal(h.signals.network.isLocallyOffline(), false);
  h.clock.tick(10);
  h.pendingProbes[2]!.resolve({ status: 503 });
  assert.equal((await probeC).status, 503);
  assert.equal(h.signals.network.isLocallyOffline(), false, 'stale probe C 503 after newer probe D 204 must NOT mark Host offline');

  const probeE = h.signals.network.fetch('https://probe.invalid', init);
  const probeF = h.signals.network.fetch('https://probe.invalid', init);
  h.clock.tick(10);
  h.pendingProbes[5]!.resolve({ status: 503 });
  assert.equal((await probeF).status, 503);
  assert.equal(h.signals.network.isLocallyOffline(), true);
  h.clock.tick(10);
  h.pendingProbes[4]!.resolve({ status: 204 });
  assert.equal((await probeE).status, 204);
  assert.equal(h.signals.network.isLocallyOffline(), false, 'late probe E 204 after probe F 503 clears offline memory');
});

test('joint-2: offline -> recovery through X9 signals + D7 wiring + input-queue arms offline-only acp-request-failed and continues exactly once', async (t) => {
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

test('joint-3: scheduler retry settles once with zero leak, and hold rebuild preserves usage waits while fencing stale callbacks', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'auto', online: true });
  const registry = h.wiring.supply.scheduler;
  const binding1 = h.bindings[0]!.binding;
  const coord1 = h.currentCoordinator();

  const failedQuota: string[] = [];
  const quotaEvents: number[] = [];
  registry.openUsageLimit(S2, 'run-quota-2', 22, LIMIT);
  registry.onAutoResumeFailed(
    S2,
    'run-quota-2',
    msg => failedQuota.push(msg ?? ''),
    { start() { quotaEvents.push(1); }, resume() { quotaEvents.push(2); return true; } },
  );
  await h.usageStore.save({
    id: 'wait-s2',
    sessionId: S2,
    kind: 'queue-head',
    item: makeItem('sched-quota-2', { origin: { kind: 'scheduler', scheduleId: 'sched-2', scheduleName: 'Quota 2', runId: 'run-quota-2' } }),
    error: LIMIT,
    route: JSON.stringify(['claude-code', null, 'fixture', null, null]),
    savedAt: h.clock.now() - 1000,
    resumeAt: h.clock.now() + 10_000,
    attempts: 0,
  }, () => true);
  assert.equal(await h.wiring.restoreAll(), true);
  await h.settle();
  assert.equal(coord1.hasUsageLimitRecovery(S2), true);

  await h.reopenHold();
  const coord2 = h.currentCoordinator();
  assert.notEqual(coord2, coord1, 'reopenHold must rebuild coordinator');
  assert.equal(coord2.hasUsageLimitRecovery(S2), true, 'usage-limit wait on S2 survives hold rebuild intact');
  assert.equal(failedQuota.length, 0, 'usage-limit wait on S2 is not failed by R1 dispose');

  const binding2 = h.bindings.at(-1)!.binding;
  const freshFailed: string[] = [];
  binding2.recovery.scheduler!.begin(S3, 'run-fresh-3', 33, 'interrupted');
  registry.onAutoResumeFailed(S3, 'run-fresh-3', msg => freshFailed.push(msg ?? ''));

  binding1.recovery.scheduler!.failPending(S3);
  binding1.recovery.scheduler!.clear(S3, 'run-fresh-3', 33);
  binding1.recovery.scheduler!.notifyFailed(S3, 'run-fresh-3', 33);
  binding1.onSchedulerQueueHeadRetryClaim?.(S3, 'stale-client', 'run-fresh-3', 33);
  binding1.onAutoUiRetry?.(S3, 'stale-client');
  binding1.onDispatchedRetry?.(S3, makeItem('stale-client'));
  assert.equal(registry.get(S3)?.runId, 'run-fresh-3', 'all stale R1 callbacks are fenced and cannot touch R2 scheduler runs');
  assert.equal(freshFailed.length, 0);

  const retryItem = makeItem('retry-client-2', { origin: { kind: 'scheduler', scheduleId: 'sched-2', scheduleName: 'Quota 2', runId: 'run-quota-2' } });
  binding2.onAutoUiRetry?.(S2, retryItem.clientId);
  binding2.onDispatchedRetry?.(S2, retryItem);
  binding2.onDispatchedRetry?.(S2, retryItem);
  assert.equal(registry.get(S2), undefined, 'live R2 waiting retry dispatch clears the quota wait run once without double settlement');
  assert.equal(failedQuota.length, 0, 'cleared waiting retry run never fires failure');

  binding2.recovery.scheduler!.clear(S3, 'run-fresh-3', 33);
  binding2.recovery.scheduler!.clear(S3, 'run-fresh-3', 33);
  assert.equal(registry.get(S3), undefined, 'interrupted run settles cleanly once');
  assert.equal(freshFailed.length, 0);
});

test('joint-4: hold drops same-account device subscription, late online event wakes nothing, and post-release online event continues once', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'auto', online: true });
  h.setDevice(S1, 'peer-1');
  const coord1 = h.currentCoordinator();
  const queued = makeItem('remote-1');
  coord1.enqueue(S1, queued, { manualUiSend: true });
  await h.settle();
  const unreachable = { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE', message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] offline' };
  coord1.onTurnEvent(S1, 'error', unreachable.message);
  coord1.onTurnEvent(S1, 'done');
  coord1.resumeModelGroupNetworkWait(S1, queued, unreachable);
  await h.settle();
  assert.equal(coord1.hasNetworkRecoveryWait(S1), true);
  const preHoldListener = h.link.current.everListened.at(-1)!;

  h.holdForDesktop('Desktop is using the profile');
  assert.equal(h.link.current.listeners.size, 0, 'hold drops device subscription');
  h.link.current.online.add('peer-1');
  preHoldListener('peer-1');
  await h.clock.advance(60_000, h.settle);
  assert.deepEqual(h.continuedNetwork, [], 'late pre-hold online event wakes nothing');

  h.link.current.online.delete('peer-1');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.equal(h.link.current.listeners.size, 1, 'release re-subscribes');
  assert.equal(h.currentCoordinator().hasNetworkRecoveryWait(S1), true);

  h.link.current.comeOnline('peer-1');
  await h.clock.advance(2_000, h.settle);
  assert.deepEqual(h.continuedNetwork, [S1], 'peer online wakes saved wait exactly once');
  h.link.current.comeOnline('peer-1');
  await h.clock.advance(10_000, h.settle);
  assert.deepEqual(h.continuedNetwork, [S1]);
});

test('joint-5: D7 aligned wiring a2f55838494 fences stale R1 onNetworkRecoverableError so R2 offline memory is NOT poisoned and R2 offline-only acp-request-failed is NOT falsely armed', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'auto', online: true });
  assert.equal(h.signals.network.isLocallyOffline(), false);
  const binding1 = h.bindings[0]!.binding;
  const coord1 = h.currentCoordinator();

  await h.reopenHold();
  const coord2 = h.currentCoordinator();
  assert.notEqual(coord2, coord1);
  assert.equal(h.signals.network.isLocallyOffline(), false);

  binding1.onNetworkRecoverableError!(S1, { message: 'connect ENETUNREACH' }, makeItem('stale-net-1'), 1, false);
  await h.settle();
  assert.equal(coord2.hasNetworkRecoveryWait(S1), false, 'hostNetworkRecoveryCore rejects stale issuer');
  assert.equal(
    h.signals.network.isLocallyOffline(),
    false,
    'aligned D7 wiring must gate noteHardOffline() behind live() and takesOfflineEvidence()',
  );

  const queued = makeItem('r2-acp-1');
  coord2.enqueue(S2, queued, { manualUiSend: true });
  await h.settle();
  const acpFailure = { reason: 'acp-request-failed', message: 'provider request failed' };
  coord2.onTurnEvent(S2, 'error', acpFailure.message, acpFailure);
  coord2.onTurnEvent(S2, 'done');
  coord2.resumeModelGroupNetworkWait(S2, queued, acpFailure);
  await h.settle();
  assert.equal(
    coord2.hasNetworkRecoveryWait(S2),
    false,
    'clean R2 offline memory must NOT falsely arm an offline-only acp-request-failed wait',
  );
});

test('joint-6: real send transaction via input-queue + turn-executor + X3 + X9 + D7 never recovers undispatched messages while preserving unknown delivery and dispatched turns', async (t) => {
  let mode: 'reject-before-dispatch' | 'unknown-after-dispatch' | 'dispatch-and-hold' = 'reject-before-dispatch';
  let dispatchedNow = false;
  const aborted = Promise.withResolvers<void>();
  const { maker } = createFakeMaker(t, {
    send: async (handle, msg) => {
      if (mode === 'reject-before-dispatch') throw new TurnDispatchRejectedError('provider rejected before dispatch');
      if (mode === 'unknown-after-dispatch') throw new Error('connect ENETUNREACH after provider dispatch');
      handle.sent.push(msg);
      dispatchedNow = true;
      await aborted.promise;
    },
    abort: async () => { aborted.resolve(); },
  });
  const h = await buildJointHarness(t, { maker, fetchMode: 'auto', online: false });

  await h.queue.enqueue(S1, { clientId: 'undispatched-reject', text: 'do not auto-resume 1' });
  await waitFor(() => Boolean(h.queue.projection(S1).error));
  assert.match(h.queue.projection(S1).error ?? '', /provider-rejected-before-dispatch/);
  await h.settle();
  const m1 = await h.marker(S1);
  assert.equal(
    m1.activeTurnStartedAt === null || (m1.lastTurnEndedAt !== null && m1.lastTurnEndedAt >= m1.activeTurnStartedAt),
    true,
    `provider-rejected-before-dispatch must close turn marker so cold restart never resumes it: ${JSON.stringify(m1)}`,
  );

  mode = 'unknown-after-dispatch';
  await h.queue.enqueue(S2, { clientId: 'unknown-delivery', text: 'unknown delivery stays open' });
  await waitFor(() => Boolean(h.queue.projection(S2).error));
  assert.match(h.queue.projection(S2).error ?? '', /ENETUNREACH after provider dispatch/);
  await h.settle();
  const m2 = await h.marker(S2);
  assert.equal(
    m2.activeTurnStartedAt !== null && (m2.lastTurnEndedAt === null || m2.lastTurnEndedAt < m2.activeTurnStartedAt),
    true,
    `unknown delivery failure inside handle.send preserves open marker per #24305: ${JSON.stringify(m2)}`,
  );

  mode = 'dispatch-and-hold';
  await h.queue.enqueue(S3, { clientId: 'dispatched-turn', text: 'real dispatched turn' });
  await waitFor(() => {
    if (dispatchedNow) return true;
    const err = h.queue.projection(S3).error;
    if (err) throw new Error(`S3 unexpected error: ${err}`);
    return false;
  });
  await h.settle();
  const m3Running = await h.marker(S3);
  assert.equal(
    m3Running.activeTurnStartedAt !== null && (m3Running.lastTurnEndedAt === null || m3Running.lastTurnEndedAt < m3Running.activeTurnStartedAt),
    true,
    `real dispatched turn keeps marker open while running: ${JSON.stringify(m3Running)}`,
  );

  await h.queue.stop(S3);
  await h.settle();
  const m3Stopped = await h.marker(S3);
  assert.equal(
    m3Stopped.lastTurnEndedAt !== null && m3Stopped.activeTurnStartedAt !== null && m3Stopped.lastTurnEndedAt >= m3Stopped.activeTurnStartedAt,
    true,
    `explicit user stop closes turn marker so it is not auto-resumed: ${JSON.stringify(m3Stopped)}`,
  );
});

test('joint-7: late offline signals after owner switch never write to new owner DB/stores or trigger duplicate resume/settlement', async (t) => {
  const h = await buildJointHarness(t, { fetchMode: 'controlled' });
  const init = { method: 'HEAD' as const, signal: new AbortController().signal, cache: 'no-store' as const };

  const bindingA = h.bindings[0]!.binding;
  const coordA = h.currentCoordinator();
  const oldPresence = h.link.current;
  h.setDevice(S2, 'dev-owner-a');

  const queuedA = makeItem('owner-a-net-1');
  coordA.enqueue(S1, queuedA, { manualUiSend: true });
  await h.settle();
  const offlineErr = { message: 'connect ENETUNREACH' };
  coordA.onTurnEvent(S1, 'error', offlineErr.message);
  coordA.onTurnEvent(S1, 'done');
  coordA.resumeModelGroupNetworkWait(S1, queuedA, offlineErr);
  await h.settle();
  assert.equal(coordA.hasNetworkRecoveryWait(S1), true);
  assert.equal(h.networkStore.readAll().length, 1);

  const probeA = h.signals.network.fetch('https://probe.invalid', init);
  assert.equal(h.pendingProbes.length, 1);

  const { nextDb: ownerBDb } = await h.switchOwner('owner-joint-b');
  const coordB = h.currentCoordinator();
  assert.notEqual(coordB, coordA);
  assert.equal(h.networkStore.readAll().length, 0, 'new owner network store starts clean');
  assert.equal(h.usageStore.readAll().length, 0, 'new owner usage store starts clean');
  assert.equal(coordB.hasNetworkRecoveryWait(S1), false, 'old owner wait must not restore onto new owner coordinator');

  h.signals.connectivityConfirmed();
  assert.equal(h.signals.network.isLocallyOffline(), false);

  h.clock.tick(10);
  h.pendingProbes[0]!.reject(new Error('late owner-a probe ENETUNREACH'));
  await assert.rejects(probeA, /late owner-a probe ENETUNREACH/);
  assert.equal(h.signals.network.isLocallyOffline(), false, 'stale owner-A probe rejection after owner-B confirmation must not poison offline memory');

  bindingA.onNetworkRecoverableError!(S1, { message: 'connect ENETUNREACH' }, makeItem('late-owner-a-err'), 1, false);
  bindingA.recovery.held!.errors.stash(S1, 1, { message: 'late owner-a held error', occurredAtMs: h.clock.now() });
  bindingA.recovery.usage!.noteProgress!(S1);
  for (const listener of [...oldPresence.everListened]) listener('dev-owner-a');
  await h.settle();

  assert.equal(h.signals.network.isLocallyOffline(), false, 'late owner-A onNetworkRecoverableError must not mark owner-B offline');
  assert.equal(coordB.hasNetworkRecoveryWait(S1), false, 'late owner-A error must not arm wait on owner-B');
  assert.equal(h.networkStore.readAll().length, 0, 'late owner-A signal must never write to owner-B network store');
  assert.equal(h.messageRows(S1, ownerBDb).length, 0, 'late owner-A held error must never write to owner-B SQLite messages');
  assert.deepEqual(h.continuedNetwork, [], 'late owner-A signals must never trigger owner-B continuation');
  assert.deepEqual(h.continuedUsage, []);

  const queuedB = makeItem('owner-b-acp-1');
  coordB.enqueue(S2, queuedB, { manualUiSend: true });
  await h.settle();
  const acpFailure = { reason: 'acp-request-failed', message: 'provider request failed' };
  coordB.onTurnEvent(S2, 'error', acpFailure.message, acpFailure);
  coordB.onTurnEvent(S2, 'done');
  coordB.resumeModelGroupNetworkWait(S2, queuedB, acpFailure);
  await h.settle();
  assert.equal(coordB.hasNetworkRecoveryWait(S2), false, 'owner-B offline-only acp-request-failed must not be falsely armed');
  assert.equal(h.networkStore.readAll().length, 0);
});

test('joint-8: concurrent Desktop hold release and auto-recovery arrival continue each wait once with zero stale writes or double settlement', async (t) => {
  let pauseNetworkRestore = false;
  const netRestoreEntered = Promise.withResolvers<void>();
  const netRestoreRelease = Promise.withResolvers<void>();
  let pauseUsageRestore = false;
  const usageRestoreEntered = Promise.withResolvers<void>();
  const usageRestoreRelease = Promise.withResolvers<void>();
  const h = await buildJointHarness(t, {
    fetchMode: 'auto',
    online: false,
    onNetworkReadRow: async () => {
      if (!pauseNetworkRestore) return;
      pauseNetworkRestore = false;
      netRestoreEntered.resolve();
      await netRestoreRelease.promise;
    },
    onUsageReadRow: async () => {
      if (!pauseUsageRestore) return;
      pauseUsageRestore = false;
      usageRestoreEntered.resolve();
      await usageRestoreRelease.promise;
    },
  });
  const binding1 = h.bindings[0]!.binding;
  const coord1 = h.currentCoordinator();
  h.setDevice(S2, 'dev-race');

  const q1 = makeItem('net-race-1');
  coord1.enqueue(S1, q1, { manualUiSend: true });
  await h.settle();
  coord1.onTurnEvent(S1, 'error', 'connect ENETUNREACH');
  coord1.onTurnEvent(S1, 'done');
  coord1.resumeModelGroupNetworkWait(S1, q1, { message: 'connect ENETUNREACH' });

  const q2 = makeItem('net-race-2');
  coord1.enqueue(S2, q2, { manualUiSend: true });
  await h.settle();
  coord1.onTurnEvent(S2, 'error', 'remote_agent_lost', { reason: 'remote_agent_lost' });
  coord1.onTurnEvent(S2, 'done');
  coord1.resumeModelGroupNetworkWait(S2, q2, { reason: 'remote_agent_lost', message: 'remote device lost' });
  await h.settle();

  assert.equal(coord1.hasNetworkRecoveryWait(S1), true);
  assert.equal(coord1.hasNetworkRecoveryWait(S2), true);
  assert.equal(h.networkStore.readAll().length, 2);

  h.holdForDesktop('Desktop took the profile');
  await h.settle();
  h.netState.online = true;

  pauseNetworkRestore = true;
  const releasing = h.queue.releaseDesktopHold();
  await netRestoreEntered.promise;
  assert.equal(h.queue.isHeldForDesktop(), false, 'profileHold has cleared while afterProfileReopen is mid-network-restore');
  const concurrentRestore = h.wiring.restoreAll();
  h.signals.connectivityConfirmed();
  h.link.current.comeOnline('dev-race');
  h.signals.sync();
  binding1.onNetworkRecoverableError!(S3, { message: 'connect ENETUNREACH' }, makeItem('stale-during-release'), 1, false);
  netRestoreRelease.resolve();

  const [released, concurrentOk] = await Promise.all([releasing, concurrentRestore]);
  assert.equal(released, true);
  assert.equal(concurrentOk, true, 'concurrent restoreAll overlapping mid-reopen must run while unheld');
  assert.equal(
    h.currentCoordinator().hasNetworkRecoveryWait(S1),
    true,
    'afterProfileReopen must await network recovery resume so S1 is restored before releaseDesktopHold resolves',
  );
  assert.equal(
    h.currentCoordinator().hasNetworkRecoveryWait(S2),
    true,
    'afterProfileReopen must await network recovery resume so S2 is restored before releaseDesktopHold resolves',
  );
  await h.clock.advance(20_000, h.settle);

  assert.deepEqual([...h.continuedNetwork].sort(), [S1, S2], 'concurrent hold release + auto-recovery must continue S1 and S2 exactly once each');
  assert.equal(h.networkStore.readAll().length, 0, 'all continued network waits must be consumed cleanly from store');
  assert.equal(h.currentCoordinator().hasNetworkRecoveryWait(S3), false, 'stale R1 callback during release must not arm S3');

  const S_USAGE = 'joint-s4-usage';
  h.addSession(S_USAGE);
  await h.usageStore.save({
    id: 'wait-usage-race-s4',
    sessionId: S_USAGE,
    kind: 'queue-head',
    item: makeItem('usage-race-1'),
    error: LIMIT,
    route: JSON.stringify(['claude-code', null, 'fixture', null, null]),
    savedAt: h.clock.now() - 1000,
    resumeAt: h.clock.now() + 10_000,
    attempts: 0,
  }, () => true);
  assert.equal(await h.wiring.restoreAll(), true);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S_USAGE), true);
  assert.equal(h.usageStore.readAll().length, 1);

  await markSessionTurnStartedDurable(S3);
  const binding2 = h.bindings.at(-1)!.binding;
  h.holdForDesktop('Desktop took the profile again');
  binding2.recovery.held!.errors.stash(S3, 7, { message: 'held failure during second hold', occurredAtMs: Date.now() + 5 });

  pauseUsageRestore = true;
  const releasing2 = h.queue.releaseDesktopHold();
  await usageRestoreEntered.promise;
  assert.equal(h.queue.isHeldForDesktop(), false, 'profileHold has cleared while afterProfileReopen is mid-usage-restore');
  const concurrentRestore2 = h.wiring.restoreAll();
  usageRestoreRelease.resolve();
  const [released2, concurrentOk2] = await Promise.all([releasing2, concurrentRestore2]);
  assert.equal(released2, true);
  assert.equal(concurrentOk2, true, 'concurrent restoreAll overlapping mid-usage-restore must run while unheld');
  await h.clock.advance(120_000, h.settle);

  assert.deepEqual(h.continuedUsage, [S_USAGE], 'usage wait restored alongside concurrent restoreAll must continue exactly once');
  assert.equal(h.usageStore.readAll().length, 0);
  const s3Errors = h.messageRows(S3).filter(row => row.role === 'error');
  assert.equal(s3Errors.length, 1, 'held error stashed during hold must persist exactly once on reopen');
  const s3Marker = await h.marker(S3);
  assert.equal(
    s3Marker.lastTurnEndedAt !== null && s3Marker.activeTurnStartedAt !== null && s3Marker.lastTurnEndedAt >= s3Marker.activeTurnStartedAt,
    true,
    `held error landing on reopen must close turn marker once: ${JSON.stringify(s3Marker)}`,
  );
});

test('joint-9: first-turn undispatched failover across real input-queue, turn-executor, providerGroupSend, and recovery wiring preserves single marker settlement and fences hold/stop', async (t) => {
  const S4 = 'joint-s4';
  const S5 = 'joint-s5';
  type RouteMode = 'failover-success' | 'hold-mid-failover' | 'stop-mid-failover' | 'both-start-failed' | 'second-rejected-in-send';
  let mode: RouteMode = 'failover-success';
  const attemptsBySession = new Map<string, string[]>();
  const sentBySession = new Map<string, Record<string, boolean>>();
  let member2DispatchedDuringBarrier = 0;
  let barrierEntered = Promise.withResolvers<void>();
  let releaseBarrier = Promise.withResolvers<void>();
  let harness!: Awaited<ReturnType<typeof buildJointHarness>>;

  const { maker, handles } = createFakeMaker(t, {
    startSession: async (opts) => {
      if (opts.providerId === 'first') {
        throw Object.assign(new Error('first member rate limited before reservation'), { sdkError: 'rate_limit' });
      }
      if (mode === 'both-start-failed' && opts.providerId === 'second') {
        throw Object.assign(new Error('second member unavailable before reservation'), { sdkError: 'rate_limit' });
      }
    },
    send: async (handle, msg) => {
      if (mode === 'second-rejected-in-send') {
        throw new TurnDispatchRejectedError('second member rejected before vendor dispatch');
      }
      handle.sent.push(msg);
    },
  });

  const executor = {
    async execute(
      turn: { sessionId: string; assertSessionCurrent(): void },
      dispatch: (
        route: { providerId: string; agentDeviceId: string | null; memberKey: string },
        beforeSend: () => void,
      ) => Promise<{ kind: 'completed'; result: unknown } | { kind: 'not-started'; error: unknown }>,
    ) {
      const attempts = attemptsBySession.get(turn.sessionId) ?? [];
      attemptsBySession.set(turn.sessionId, attempts);
      const sentMap = sentBySession.get(turn.sessionId) ?? {};
      sentBySession.set(turn.sessionId, sentMap);

      const routes = [
        { providerId: 'first', agentDeviceId: null, memberKey: 'local' },
        { providerId: 'second', agentDeviceId: null, memberKey: 'local' },
      ];
      let lastError: unknown;
      for (const route of routes) {
        attempts.push(route.providerId);
        harness.setProviderId(turn.sessionId, route.providerId);
        let sent = false;
        const result = await dispatch(route, () => {
          if (sent) throw new Error('executionCore forbids duplicate beforeSend');
          sent = true;
          if ((mode === 'hold-mid-failover' || mode === 'stop-mid-failover') && route.providerId === 'second') {
            member2DispatchedDuringBarrier += 1;
          }
        });
        sentMap[route.providerId] = sent;
        if (result.kind === 'completed') {
          if (!sent) throw new Error('executionCore requires beforeSend before completion');
          return result.result;
        }
        if (sent) throw result.error;
        lastError = result.error;
        if (route.providerId === 'first' && (mode === 'hold-mid-failover' || mode === 'stop-mid-failover')) {
          barrierEntered.resolve();
          await releaseBarrier.promise;
          turn.assertSessionCurrent();
        }
      }
      throw lastError;
    },
  };

  const providerGroupSend = createProviderGroupSend({
    executor: () => executor as never,
    isGroupSession: () => true,
    readRow: async sessionId => {
      const row = await getSessionRowSnapshotStrict(sessionId);
      return {
        id: sessionId,
        agentKind: (row?.agentKind ?? 'claude-code') as AgentKind,
        model: row?.model ?? 'fixture',
        providerId: row?.providerId ?? 'group-1',
        agentDeviceId: row?.agentDeviceId ?? null,
        remoteHostId: row?.remoteHostId ?? null,
        sdkSessionId: row?.sdkSessionId ?? null,
        workingDir: row?.workingDir ?? '',
      };
    },
    runReserved: (_id, fn) => fn(),
  });

  harness = await buildJointHarness(t, {
    maker,
    fetchMode: 'auto',
    online: true,
    providerGroupSend,
    defaultProviderId: 'group-1',
    assertProviderExecutionSupported: () => {
      throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend');
    },
  });
  harness.addSession(S4);
  harness.addSession(S5);

  mode = 'failover-success';
  await harness.queue.enqueue(S1, { clientId: 'first-failover-ok', text: 'first turn failover' });
  await waitFor(() => handles.some(handle => handle.sent.length === 1));
  await harness.settle();
  assert.deepEqual(attemptsBySession.get(S1), ['first', 'second']);
  assert.deepEqual(sentBySession.get(S1), { first: false, second: true });
  assert.equal(harness.markEndedCounts.get(S1) ?? 0, 0, 'first member failure must not close turn marker while second member runs');
  const s1RunningMarker = await harness.marker(S1);
  assert.equal(s1RunningMarker.activeTurnStartedAt !== null && s1RunningMarker.lastTurnEndedAt === null, true);

  handles.find(handle => handle.sent.length === 1)!.emit({ type: 'done', data: {} });
  await waitFor(() => !harness.queue.projection(S1).turnInProgress && (harness.markEndedCounts.get(S1) ?? 0) === 1);
  await harness.settle();
  assert.equal(harness.markEndedCounts.get(S1), 1, 'failover turn closes turn marker exactly once on completion');
  assert.equal(harness.messageRows(S1).filter(row => row.role === 'error').length, 0);

  mode = 'both-start-failed';
  await harness.queue.enqueue(S4, { clientId: 'first-both-start-failed', text: 'both startSession failed' });
  await waitFor(() => Boolean(harness.queue.projection(S4).error) && !harness.queue.hasRunningTurns());
  await harness.settle();
  assert.deepEqual(attemptsBySession.get(S4), ['first', 'second']);
  assert.deepEqual(sentBySession.get(S4), { first: false, second: false });
  assert.equal(harness.markEndedCounts.get(S4) ?? 0, 0, 'when neither member opens a turn marker, zero marker-end writes occur');
  const s4Marker = await harness.marker(S4);
  assert.equal(s4Marker.activeTurnStartedAt, null, `pre-reservation failure never opens turn marker: ${JSON.stringify(s4Marker)}`);

  mode = 'second-rejected-in-send';
  await harness.queue.enqueue(S5, { clientId: 'first-second-rejected', text: 'second rejected in send' });
  await waitFor(() => Boolean(harness.queue.projection(S5).error) && !harness.queue.hasRunningTurns());
  await harness.settle();
  assert.deepEqual(attemptsBySession.get(S5), ['first', 'second']);
  assert.deepEqual(sentBySession.get(S5), { first: false, second: true });
  assert.equal(harness.markEndedCounts.get(S5), 1, 'second-member TurnDispatchRejectedError after marker open closes turn marker exactly once');
  const s5Marker = await harness.marker(S5);
  assert.equal(
    s5Marker.activeTurnStartedAt !== null && s5Marker.lastTurnEndedAt !== null && s5Marker.lastTurnEndedAt >= s5Marker.activeTurnStartedAt,
    true,
    `rejected-in-send failover must close turn marker: ${JSON.stringify(s5Marker)}`,
  );

  mode = 'hold-mid-failover';
  barrierEntered = Promise.withResolvers<void>();
  releaseBarrier = Promise.withResolvers<void>();
  member2DispatchedDuringBarrier = 0;
  await harness.queue.enqueue(S2, { clientId: 'first-hold-mid', text: 'hold before second member' });
  await barrierEntered.promise;
  await harness.settle();
  assert.equal(harness.queue.hasRunningTurns(), true);

  harness.holdForDesktop('Desktop took the profile mid-failover');
  assert.equal(await harness.queue.releaseDesktopHold(), false, 'release waits while mid-failover turn is still active');
  const writesBeforeRelease = harness.markEndedCounts.get(S2) ?? 0;
  releaseBarrier.resolve();
  await waitFor(() => !harness.queue.hasRunningTurns());
  await harness.settle();
  assert.equal(member2DispatchedDuringBarrier, 0, 'Desktop hold mid-failover must block member 2');
  assert.equal(harness.markEndedCounts.get(S2) ?? 0, writesBeforeRelease, 'held mid-failover failure must not write marker while Desktop holds profile');
  assert.equal(await harness.queue.releaseDesktopHold(), true, 'Desktop hold releases cleanly once mid-failover exits');
  await harness.settle();
  assert.equal(member2DispatchedDuringBarrier, 0, 'hold release must not replay member 2');
  const s2AfterRelease = await harness.marker(S2);
  assert.equal(
    s2AfterRelease.activeTurnStartedAt === null || (s2AfterRelease.lastTurnEndedAt !== null && s2AfterRelease.lastTurnEndedAt >= s2AfterRelease.activeTurnStartedAt),
    true,
    `undispatched first turn held mid-failover must leave no open turn marker after reopen: ${JSON.stringify(s2AfterRelease)}`,
  );

  mode = 'stop-mid-failover';
  barrierEntered = Promise.withResolvers<void>();
  releaseBarrier = Promise.withResolvers<void>();
  member2DispatchedDuringBarrier = 0;
  await harness.queue.enqueue(S3, { clientId: 'first-stop-mid', text: 'stop before second member' });
  await barrierEntered.promise;
  await harness.settle();
  assert.equal(harness.queue.hasRunningTurns(), true);

  harness.queue.beginStop();
  releaseBarrier.resolve();
  await waitFor(() => !harness.queue.hasRunningTurns());
  await harness.settle();
  assert.equal(member2DispatchedDuringBarrier, 0, 'Host beginStop mid-failover must refuse member 2');
  const s3AfterStop = await harness.marker(S3);
  assert.equal(
    s3AfterStop.activeTurnStartedAt === null || (s3AfterStop.lastTurnEndedAt !== null && s3AfterStop.lastTurnEndedAt >= s3AfterStop.activeTurnStartedAt),
    true,
    `stop mid-failover leaves no open undispatched turn marker: ${JSON.stringify(s3AfterStop)}`,
  );
});
