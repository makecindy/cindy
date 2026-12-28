import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, type BaseAgent, type SessionStorage } from '@cindy/maker-core';
import { openAcpSession } from '../../../../packages/maker-core/src/agents/acp/session.js';
import type { AcpLineTransport } from '../../../../packages/maker-core/src/agents/acp/line-transport.js';
import { createConsoleLogger } from '../../../../packages/maker-core/src/interfaces/logger.js';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { ProviderGroupTurnErrorHooks } from '../../../desktop/src/main/provider-group/service.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import {
  drainSessionActiveTurnWrites,
  markSessionTurnEndedDurable,
  markSessionTurnStartedDurable,
} from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';
import type { HostGroupTurnExecutor } from '../agent/wave4/providerGroup/groupTurnRecoveryCore.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { hostHeldTurnMarkers } from './provider-group-held-turn-marker.ts';
import {
  createHostGroupRecoveryWiring,
  type HostGroupRecoveryBinding,
  type HostGroupRecoveryQueue,
  type HostGroupRecoveryRuntime,
} from './provider-group-recovery-wiring.ts';

const S1 = 'aligned-race-s1';
const S2 = 'aligned-race-s2';
const CAPACITY = 'Selected model is at capacity';
const LIMIT = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('waitFor timed out');
    await flush();
  }
}

interface StubHandle {
  id: string;
  closed: boolean;
  sent: unknown[];
  steered: unknown[];
  awaitingBackground: boolean;
  emit(event: Record<string, unknown>): void;
}

function createStubMaker() {
  const handles: StubHandle[] = [];
  const agent = {
    capabilities: {
      sameTurnSteer: { supported: true },
      switchModel: { supported: false, reason: 'not-implemented' },
      effort: { supported: false, reason: 'not-implemented' },
      setPermissionModeMidSession: { supported: false, reason: 'not-implemented' },
      rewind: { supported: false, reason: 'not-implemented' },
      memory: { supported: false, reason: 'not-implemented' },
      permissionModes: [],
    },
    startSession: async (opts: { model?: string }) => {
      const eventsQueue: Array<Record<string, unknown>> = [];
      let wake: (() => void) | null = null;
      const closed = Promise.withResolvers<void>();
      const push = (event: Record<string, unknown>) => {
        eventsQueue.push(event);
        wake?.();
        wake = null;
      };
      const handle = {
        id: `aligned-native-${handles.length}`,
        agentKind: 'claude-code' as const,
        model: opts.model,
        closed: false,
        turnRunning: false,
        sent: [] as unknown[],
        steered: [] as unknown[],
        awaitingBackground: false,
        isTurnRunning: () => !handle.closed && handle.turnRunning,
        isAwaitingBackgroundTasks: () => handle.awaitingBackground,
        beginTurnContinuationWait: () => (handle.awaitingBackground ? ('awaiting' as const) : null),
        send: async (msg: unknown) => { handle.turnRunning = true; handle.sent.push(msg); },
        steer: async (msg: unknown) => { handle.awaitingBackground = false; handle.steered.push(msg); },
        abort: async () => { handle.turnRunning = false; },
        close: async () => { handle.turnRunning = false; handle.closed = true; closed.resolve(); wake?.(); },
        emit: (event: Record<string, unknown>) => {
          if (event.type === 'done' && event.turnContinuationId === undefined) handle.turnRunning = false;
          if (event.type === 'error') handle.turnRunning = false;
          push({ source: 'claude-code', ...event });
        },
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
  return { maker, handles, seedMeta: (id: string, workingDir: string) => storage.create({ id, agentKind: 'claude-code', model: 'fixture', workingDir }) };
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
    workingDir: '/tmp',
    model: 'fixture',
    effort: 'medium',
    permissionMode: 'default',
    persistedUserMessage: true,
    createOpts: { workingDir: '/tmp', model: 'fixture', agentKind: 'claude-code' },
    ...overrides,
  } as AgentInputQueuedMessage;
}

function makeScheduledItem(clientId: string, runId: string): AgentInputQueuedMessage {
  return makeItem(clientId, {
    origin: { kind: 'scheduler', scheduleId: 'sched-1', scheduleName: 'Sched 1', runId },
  });
}

interface ActiveTurnCall {
  sessionId: string;
  token: number;
  hooks: ProviderGroupTurnErrorHooks;
  gate: PromiseWithResolvers<void>;
}

async function buildAlignedHarness(t: TestContext, options: {
  usageReadGate?: () => Promise<void> | undefined;
} = {}) {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'pkgc-aligned-races-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  configureAppDataDir(path.join(root, 'app-data'));
  const previousSession = getActiveAppSession();
  commitVolatileAppSession('cloud', 'owner-a', true);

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
  let database = await openDbForOwner('owner-a');
  setCurrentDbClient(database, 'owner-a');
  const { maker, handles, seedMeta } = createStubMaker();
  const addSessionTo = async (targetDb: typeof database, id: string) => {
    targetDb.drizzle.insert(sessions).values({
      id,
      source: 'desktop',
      status: 'active',
      agentKind: 'claude-code',
      model: 'fixture',
      providerId: null,
      workingDir: root,
      agentDeviceId: null,
      createdAt: 1,
      updatedAt: 1,
    }).run();
    await seedMeta(id, root);
  };
  await addSessionTo(database, S1);
  await addSessionTo(database, S2);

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

  const activeCalls: ActiveTurnCall[] = [];
  const lastUsageTokens = new Map<string, number>();
  let executorMode: 'hold-pending' | 'fallback-quota' = 'hold-pending';
  const executor: HostGroupTurnExecutor = {
    mayHandleTurnError: () => true,
    onTurnError(sessionId, _signals, token, hooks) {
      lastUsageTokens.set(sessionId, token);
      if (executorMode === 'fallback-quota') {
        hooks.fallback?.(token);
        return Promise.resolve();
      }
      const gate = Promise.withResolvers<void>();
      activeCalls.push({ sessionId, token, hooks, gate });
      return gate.promise;
    },
  };

  let boundaryPending = false;
  const warnings: string[] = [];
  const bindings: Array<{ runtime: HostGroupRecoveryRuntime; binding: HostGroupRecoveryBinding }> = [];
  const continuedUsage: Array<{ sessionId: string; token: number; coordinator: AgentInputCoordinator }> = [];
  const declinedResumes: Array<{ sessionId: string; token: number; coordinator: AgentInputCoordinator }> = [];
  const rearmedContinues: Array<{ sessionId: string; coordinator: AgentInputCoordinator }> = [];
  const holdProgressCalls: Array<{ sessionId: string; holdId: number; coordinator: AgentInputCoordinator }> = [];
  const realMarkers = hostHeldTurnMarkers();
  let queue!: ReturnType<typeof createInputQueue>;

  const viewedCoordinators = new WeakMap<AgentInputCoordinator, AgentInputCoordinator>();
  const viewCoordinator = (coordinator: AgentInputCoordinator): AgentInputCoordinator => {
    const existing = viewedCoordinators.get(coordinator);
    if (existing) return existing;
    const proxy = new Proxy(coordinator, {
      get(target, prop) {
        if (prop === 'continueAfterUsageLimitReset') {
          return async (sessionId: string, token: number, info: unknown) => {
            const outcome = await target.continueAfterUsageLimitReset(sessionId, token, info as never);
            if (outcome === 'resumed') continuedUsage.push({ sessionId, token, coordinator: target });
            return outcome;
          };
        }
        if (prop === 'resumeAfterProviderGroupDeclined') {
          return (sessionId: string, token: number, signals: unknown, adopt: (attemptToken: number) => void) => {
            const done = target.resumeAfterProviderGroupDeclined(sessionId, token, signals as never, adopt);
            if (done) declinedResumes.push({ sessionId, token, coordinator: target });
            return done;
          };
        }
        if (prop === 'rearmUsageLimitWait') {
          return (sessionId: string, lease: unknown, resumeAt: number | null) => {
            const token = target.rearmUsageLimitWait(sessionId, lease as never, resumeAt);
            if (token !== null) rearmedContinues.push({ sessionId, coordinator: target });
            return token;
          };
        }
        if (prop === 'setProviderGroupSwitchHoldProgress') {
          return (sessionId: string, holdId: number, progress: unknown) => {
            holdProgressCalls.push({ sessionId, holdId, coordinator: target });
            return target.setProviderGroupSwitchHoldProgress(sessionId, holdId, progress as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    viewedCoordinators.set(coordinator, proxy);
    return proxy;
  };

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
        const gate = options.usageReadGate?.();
        if (gate) await gate;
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
    group: {
      executor: () => executor,
      guard: {
        isBudgetExhausted: () => false,
        claimExternalAutomaticRecovery: () => ({ action: 'allow' as const, attempt: 1, maxAttempts: 3, episodeAttempt: 1, maxEpisodeAttempts: 3 }),
        releaseExternalAutomaticRecovery: () => true,
      },
    },
    network: {
      probeUrl: () => 'https://probe.invalid',
      fetch: async () => ({ status: 204 }),
      store: () => networkStore,
      readRow: async sessionId => {
        const gate = options.usageReadGate?.();
        if (gate) await gate;
        return getSessionRowSnapshotStrict(sessionId);
      },
      isSharedTaskActive: () => false,
      goalOwnsProbe: async () => false,
      companionShadow: () => null,
      readCompanion: async () => null,
      userDataDir: () => profile,
      ownerScope: activeOwnerScopeKey,
      isBoundaryPending: () => boundaryPending,
      onSessionInvalidated: () => () => {},
      onSessionStable: () => () => {},
      clock,
      log: message => { warnings.push(message); },
    },
    log: { warn: message => { warnings.push(message); } },
  });

  const baseHooks = wiring.inputQueueHooks;
  queue = createInputQueue({
    getMaker: () => maker,
    hub: { publish() {} },
    getOwner: getCurrentDbClientSnapshot,
    readSession: (id: string) => getSessionRowSnapshotStrict(id),
    admitLocalRoute: async () => {},
    hasAssistantProgressAfter: async () => false,
    sent() {},
    markStarted: (...args: Parameters<typeof markSessionTurnStartedDurable>) => markSessionTurnStartedDurable(...args),
    markEnded: (...args: Parameters<typeof markSessionTurnEndedDurable>) => markSessionTurnEndedDurable(...args),
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    beforeProfileHold: () => { baseHooks.beforeProfileHold(); },
    afterProfileReopen: async () => { await baseHooks.afterProfileReopen(); },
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
    await queue.drainHistories();
    await wiring.drainTurnEnds();
    await wiring.supply.usageWait.flush();
    await drainSessionActiveTurnWrites(S1);
    await drainSessionActiveTurnWrites(S2);
    await flush();
  };

  t.after(async () => {
    for (const call of activeCalls) call.gate.resolve();
    try { await wiring.beforeExit(); } catch {}
    try { await queue.dispose(); } catch {}
    try { await maker.shutdown(); } catch {}
    try { await drainSessionActiveTurnWrites(S1); } catch {}
    try { await drainSessionActiveTurnWrites(S2); } catch {}
    clearCurrentDbClient();
    for (const client of openedDatabases) {
      try { await client.dispose(); } catch {}
    }
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
    if (shared === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
    else process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
    rmSync(root, { recursive: true, force: true });
  });

  const findUsageToken = (coord: AgentInputCoordinator, sessionId: string): number | null => {
    for (let token = 1; token <= 20; token++) {
      if (coord.hasUsageLimitRecovery(sessionId, token)) return token;
    }
    return null;
  };
  const openUsageCandidate = async (sessionId: string, item: AgentInputQueuedMessage, errorText: string): Promise<number> => {
    lastUsageTokens.delete(sessionId);
    const coord = queue.orcaCoordinator() as AgentInputCoordinator;
    const sentBefore = new Map(handles.map(handle => [handle, handle.sent.length]));
    if (item.origin?.kind === 'scheduler') {
      const queued = await queue.schedulerQueue().enqueuePrompt({
        sessionId,
        text: item.text,
        persistedContent: item.text,
        origin: item.origin,
        onAccepted() {},
      });
      assert.equal('clientId' in queued, true, `expected scheduler prompt enqueue for ${sessionId}`);
    } else {
      await queue.enqueue(sessionId, item);
    }
    await waitFor(() => handles.some(handle => handle.sent.length > (sentBefore.get(handle) ?? 0)));
    const liveHandle = handles.find(handle => handle.sent.length > (sentBefore.get(handle) ?? 0))!;
    liveHandle.emit({ type: 'error', data: { message: errorText } });
    liveHandle.emit({ type: 'done', data: {} });
    await waitFor(() => !queue.hasRunningTurns() && (lastUsageTokens.has(sessionId) || findUsageToken(coord, sessionId) !== null));
    await settle();
    const token = lastUsageTokens.get(sessionId) ?? findUsageToken(coord, sessionId);
    assert.notEqual(token, null, `expected usage-limit candidate token for ${sessionId}`);
    return token!;
  };

  return {
    root,
    maker,
    handles,
    queue,
    wiring,
    clock,
    usageStore,
    bindings,
    activeCalls,
    warnings,
    continuedUsage,
    declinedResumes,
    rearmedContinues,
    holdProgressCalls,
    settle,
    setExecutorMode: (mode: 'hold-pending' | 'fallback-quota') => { executorMode = mode; },
    currentCoordinator: () => queue.orcaCoordinator() as AgentInputCoordinator,
    openUsageCandidate,
    switchOwner: async (nextOwnerId: string) => {
      boundaryPending = true;
      await wiring.beforeOwnerChange();
      await queue.dispose();
      const nextDb = await openDbForOwner(nextOwnerId);
      await addSessionTo(nextDb, S1);
      await addSessionTo(nextDb, S2);
      database = nextDb;
      configureHostOwner({ userDataDir: profile, ownerId: nextOwnerId });
      commitVolatileAppSession('cloud', nextOwnerId, true);
      setCurrentDbClient(nextDb, nextOwnerId);
      boundaryPending = false;
      assert.equal(await wiring.afterOwnerReady(), true);
      await settle();
    },
  };
}

test('aligned-race-1: beforeOwnerChange fences in-flight group turn recovery before owner key changes and blocks new work on reopen bindings while ownerChanging', async (t) => {
  const h = await buildAlignedHarness(t);
  const coord1 = h.currentCoordinator();
  const token = await h.openUsageCandidate(S1, makeItem('u-owner-1'), CAPACITY);
  await h.settle();
  assert.equal(h.activeCalls.length, 1);
  const call = h.activeCalls[0]!;
  const lease = h.wiring.groupLease!.leaseRecovery(S1, token);
  assert.notEqual(lease, null);

  await h.wiring.beforeOwnerChange();

  assert.equal(h.wiring.groupLease!.isLeaseCurrent(S1, lease!), false, 'beforeOwnerChange must fence existing group lease even before owner key changes');
  assert.equal(h.wiring.groupLease!.rearmContinue(S1, lease!, null), null, 'rearmContinue must refuse after beforeOwnerChange');
  assert.equal(call.hooks.notHandled?.(token), false, 'notHandled must refuse after beforeOwnerChange');
  call.hooks.reconnecting?.(1, 3);
  call.hooks.fallback?.(token);
  call.gate.resolve();
  await h.settle();

  assert.equal(h.rearmedContinues.length, 0, 'closed era must never rearm continuation');
  assert.equal(h.declinedResumes.length, 0, 'closed era must never resurrect declined turn');
  assert.equal(h.holdProgressCalls.length, 0, 'closed era must never mutate hold progress');
  assert.equal(coord1.hasUsageLimitRecovery(S1), false, 'fallback after beforeOwnerChange must not arm a usage wait');

  h.queue.holdForDesktop('hold during owner change');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  const duringBinding = h.bindings.at(-1)!.binding;
  assert.equal(
    duringBinding.providerGroupSwitchCandidate!(S1, { message: CAPACITY } as never, makeItem('during-owner-change')),
    null,
    'runtime rebuilt while ownerChanging must refuse new group switch candidates',
  );
  duringBinding.recovery.scheduler!.begin(S2, 'run-during-owner', 1, 'interrupted');
  assert.equal(h.wiring.supply.scheduler.get(S2), undefined, 'runtime rebuilt while ownerChanging must not register new scheduler runs');
  assert.equal(await h.wiring.afterOwnerReady(), true);
});

test('aligned-race-2: direct inputQueue.beginStop and same-owner dispose fence in-flight group turns, settle owned interrupted runs, and symmetrically resume usage and network recovery on R2', async (t) => {
  const h = await buildAlignedHarness(t);
  const token1 = await h.openUsageCandidate(S1, makeItem('u-stop-1'), CAPACITY);
  await h.settle();
  assert.equal(h.activeCalls.length, 1);
  const call1 = h.activeCalls[0]!;
  const lease1 = h.wiring.groupLease!.leaseRecovery(S1, token1);
  assert.notEqual(lease1, null);

  const interruptedFailures: Array<string | undefined> = [];
  h.wiring.supply.scheduler.onAutoResumeFailed('aligned-race-s3', 'run-interrupted-stop', err => { interruptedFailures.push(err); });
  h.bindings[0]!.binding.recovery.scheduler!.begin('aligned-race-s3', 'run-interrupted-stop', 1, 'interrupted before stop');

  await h.usageStore.save({
    id: 'wait-stop-s2',
    sessionId: S2,
    kind: 'queue-head',
    item: makeItem('u-wait-s2'),
    error: LIMIT,
    route: JSON.stringify(['claude-code', null, 'fixture', null, null]),
    savedAt: h.clock.now() - 1000,
    resumeAt: h.clock.now() + 20_000,
    attempts: 0,
  }, () => true);
  assert.equal(await h.wiring.restoreAll(), true);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S2), true);

  h.queue.beginStop();
  assert.equal(h.wiring.groupLease!.rearmContinue(S1, lease1!, null), null, 'beginStop must fence rearmContinue immediately');
  assert.equal(call1.hooks.notHandled?.(token1), false, 'beginStop must fence notHandled immediately');
  assert.deepEqual(interruptedFailures, ['interrupted before stop'], 'beginStop must settle owned interrupted-turn scheduler runs once');
  assert.equal(h.wiring.supply.scheduler.get('aligned-race-s3'), undefined);
  await h.clock.advance(25_000, h.settle);
  assert.equal(h.continuedUsage.length, 0, 'beginStop must suspend usage-limit timers');

  await h.queue.dispose();
  await h.settle();
  assert.equal(h.queue.profileHoldGeneration(), 0, 'same-owner dispose keeps profileHoldGeneration unchanged');
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S2), true, 'same-owner dispose symmetrically restores persisted waits on R2');
  assert.deepEqual(interruptedFailures, ['interrupted before stop'], 'dispose after beginStop never double-settles owned interrupted run');

  const netToken = h.currentCoordinator().promoteUsageLimitCandidateToNetworkRecovery(S2, 1);
  assert.equal(netToken, null, 'armed usage wait is not promoted as candidate');
  h.wiring.supply.usageWait.cancel(S2);
  await h.settle();
  await h.queue.dispose();
  await h.settle();
  const coord2 = h.currentCoordinator();

  const viewedCoord2 = h.bindings.at(-1)!.runtime.coordinator();
  const netCandidate = viewedCoord2.restoreUsageLimitRecovery(S2, {
    kind: 'queue-head',
    item: makeItem('u-net-after-dispose'),
    error: 'network error: ECONNRESET',
  }, viewedCoord2.getGeneration(S2));
  assert.notEqual(netCandidate, null);
  const promotedNet = viewedCoord2.promoteUsageLimitCandidateToNetworkRecovery(S2, netCandidate!);
  assert.notEqual(promotedNet, null);
  const armedNet = await h.wiring.network!.onRecoverableError(S2, { message: 'network error: ECONNRESET' }, promotedNet!, viewedCoord2 as never);
  assert.equal(armedNet, true, 'network recovery must be symmetrically resumed after same-owner dispose');
  h.wiring.network!.noteUserAction(S2);
  await h.settle();

  await h.queue.dispose();
  await h.settle();
  const coord3 = h.currentCoordinator();
  h.setExecutorMode('fallback-quota');
  const token2 = await h.openUsageCandidate(S1, makeItem('u-after-dispose'), LIMIT);
  await h.settle();
  assert.equal(token2, 1, 'rebuilt coordinator restarts usage-limit tokens at 1');
  assert.equal(coord3.hasUsageLimitRecovery(S1, 1), true, 'rebuilt coordinator holds a fresh usage-limit wait on token 1');

  assert.equal(call1.hooks.notHandled?.(1), false, 'R1 stale executor must not resume rebuilt token 1');
  call1.hooks.fallback?.(1);
  h.wiring.groupLease!.cancelContinue(S1, 1);
  call1.hooks.resumed?.();
  call1.gate.resolve();
  await h.settle();

  assert.equal(h.declinedResumes.length, 0, 'R1 stale executor must never resurrect a turn on rebuilt coordinator');
  assert.equal(h.rearmedContinues.length, 0);
  assert.equal(coord3.hasUsageLimitRecovery(S1, 1), true, 'R1 stale executor must not cancel rebuilt usage wait on token 1');
  await h.clock.advance(75_000, h.settle);
  assert.equal(h.continuedUsage.length, 1, 'only rebuilt fresh wait resumes on schedule');
  assert.equal(h.continuedUsage[0]!.sessionId, S1);
  assert.equal(h.continuedUsage[0]!.token, 1);
  assert.equal(h.continuedUsage[0]!.coordinator, coord3);
});

test('aligned-race-3: hung group recovery for a scheduler run settles once on hold or owner change and never blocks post-recovery user waits', async (t) => {
  const h = await buildAlignedHarness(t);
  const failures: Array<string | undefined> = [];
  h.wiring.supply.scheduler.onAutoResumeFailed(S1, 'run-hung-hold', error => { failures.push(error); });

  await h.openUsageCandidate(S1, makeScheduledItem('sched-hung-1', 'run-hung-hold'), LIMIT);
  await h.settle();
  assert.equal(h.activeCalls.length, 1);
  assert.equal(h.wiring.supply.scheduler.get(S1)?.providerGroupPending, true);

  h.queue.holdForDesktop('Desktop took profile while group switch hung');
  assert.deepEqual(failures, [LIMIT], 'hold must immediately settle hung providerGroupPending scheduler run once');
  assert.equal(h.wiring.supply.scheduler.get(S1), undefined, 'hung scheduler run must not remain pending after hold');

  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();

  h.setExecutorMode('fallback-quota');
  await h.openUsageCandidate(S1, makeItem('user-after-hung-hold'), LIMIT);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'post-hold user turn wait must not be blocked by hung pre-hold scheduler run');

  h.activeCalls[0]!.gate.resolve();
  await h.settle();
  assert.deepEqual(failures, [LIMIT], 'late settlement of hung pre-hold executor must never double-fail scheduler run');
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'late settlement of hung pre-hold executor must not disturb post-hold user wait');
});

test('aligned-race-4: real scheduler usage-limit wait survives profile hold with token shift, enforces quotaWait capacity, and dispatches once', async (t) => {
  const h = await buildAlignedHarness(t);
  h.setExecutorMode('fallback-quota');

  const userToken = await h.openUsageCandidate(S1, makeItem('u-occupy-token-1'), LIMIT);
  await h.settle();
  assert.equal(userToken, 1);

  const schedFailures: Array<string | undefined> = [];
  const quotaStarts: number[] = [];
  let allowResume = false;
  let resumeChecks = 0;
  h.wiring.supply.scheduler.onAutoResumeFailed(
    S2,
    'run-sched-shift',
    error => { schedFailures.push(error); },
    {
      start() { quotaStarts.push(1); },
      resume() {
        resumeChecks += 1;
        return allowResume;
      },
    },
  );

  const schedToken = await h.openUsageCandidate(S2, makeScheduledItem('sched-shift-2', 'run-sched-shift'), LIMIT);
  await h.settle();
  assert.equal(schedToken, 2, 'scheduler wait starts on token 2 on R1');
  assert.equal(h.wiring.supply.scheduler.get(S2)?.usageLimitToken, 2);
  assert.equal(h.wiring.supply.scheduler.get(S2)?.providerGroupPending, false);
  assert.equal(quotaStarts.length, 1);

  h.wiring.supply.usageWait.cancel(S1);
  await h.settle();

  h.queue.holdForDesktop('Desktop took profile');
  await h.settle();
  assert.deepEqual(schedFailures, [], 'profile hold unload projection must not kill scheduler usage-limit wait');
  assert.equal(h.wiring.supply.scheduler.get(S2)?.runId, 'run-sched-shift');

  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  const coord2 = h.currentCoordinator();
  assert.equal(coord2.hasUsageLimitRecovery(S2, 1), true, 'rebuilt coordinator assigns shifted token 1 to S2');
  assert.equal(h.wiring.supply.scheduler.get(S2)?.usageLimitToken, 1, 'scheduler registry must rebind usageLimitToken to shifted R2 token');
  assert.deepEqual(schedFailures, [], 'reopen restore must not fail scheduler run');

  await h.clock.advance(75_000, h.settle);
  assert.equal(resumeChecks > 0, true, 'quotaWait.resume capacity check must fire for rebound token');
  assert.equal(h.continuedUsage.length, 0, 'capacity-wait must hold dispatch while quotaWait.resume returns false');

  allowResume = true;
  await h.clock.advance(60_000, h.settle);
  assert.equal(h.continuedUsage.length, 1, 'scheduler wait dispatches exactly once after capacity opens');
  assert.equal(h.continuedUsage[0]!.sessionId, S2);
  assert.equal(h.continuedUsage[0]!.token, 1);
  await waitFor(() => h.wiring.supply.scheduler.get(S2) === undefined);
  assert.equal(h.wiring.supply.scheduler.get(S2), undefined, 'dispatched scheduler retry clears registry cleanly');
  assert.deepEqual(schedFailures, [], 'successful single dispatch never reports failure');
});

test('aligned-race-5: cross-owner switch settles previous owner scheduler usage-limit wait without touching new owner waits', async (t) => {
  const h = await buildAlignedHarness(t);
  h.setExecutorMode('fallback-quota');

  const ownerAFailures: Array<string | undefined> = [];
  h.wiring.supply.scheduler.onAutoResumeFailed(S1, 'run-owner-a', error => { ownerAFailures.push(error); });
  await h.openUsageCandidate(S1, makeScheduledItem('sched-owner-a', 'run-owner-a'), LIMIT);
  await h.settle();
  assert.equal(h.wiring.supply.scheduler.get(S1)?.runId, 'run-owner-a');
  assert.equal(h.wiring.supply.scheduler.get(S1)?.providerGroupPending, false);

  const ownerASavedBefore = h.usageStore.readAll().filter(wait => wait.sessionId === S1);
  assert.equal(ownerASavedBefore.length, 1, 'owner-a scheduler wait must be persisted before cross-owner switch');

  await h.switchOwner('owner-b');

  assert.deepEqual(ownerAFailures, [LIMIT], 'cross-owner switch settles previous owner scheduler wait once');
  assert.equal(h.wiring.supply.scheduler.get(S1), undefined, 'previous owner scheduler wait must not leak into owner-b');
  assert.equal(h.usageStore.readAll().length, 0, 'owner-b store stays isolated from owner-a');

  await h.openUsageCandidate(S1, makeItem('user-owner-b'), LIMIT);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'owner-b user turn can arm usage-limit wait on S1 cleanly');
});

test('aligned-race-6: dispose awaiting onRuntimeReady exits cleanly and keeps recovery fenced when interrupted by a second dispose, profile hold, or owner change', async (t) => {
  let activeGate: PromiseWithResolvers<void> | null = null;
  let gateStarted: PromiseWithResolvers<void> | null = null;
  const armGate = () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    activeGate = gate;
    gateStarted = started;
    return {
      started: started.promise,
      release: () => {
        if (activeGate === gate) activeGate = null;
        gate.resolve();
      },
    };
  };
  const h = await buildAlignedHarness(t, {
    usageReadGate: () => {
      if (!activeGate) return undefined;
      const p = activeGate.promise;
      activeGate = null;
      gateStarted?.resolve();
      return p;
    },
  });

  const saveWaitFor = async (sessionId: string, id: string) => {
    await h.usageStore.save({
      id,
      sessionId,
      kind: 'queue-head',
      item: makeItem(`item-${id}`),
      error: LIMIT,
      route: JSON.stringify(['claude-code', null, 'fixture', null, null]),
      savedAt: h.clock.now() - 1000,
      resumeAt: h.clock.now() + 20_000,
      attempts: 0,
    }, () => true);
  };

  await saveWaitFor(S1, 'wait-dispose-reenter');
  const gate1 = armGate();
  const dispose1 = h.queue.dispose();
  await gate1.started;

  h.queue.beginStop();
  const viewedR2 = h.bindings.at(-1)!.runtime.coordinator();
  const candWhileStopped = viewedR2.restoreUsageLimitRecovery(S2, {
    kind: 'queue-head',
    item: makeItem('net-while-stopped'),
    error: 'network error: ECONNRESET',
  }, viewedR2.getGeneration(S2));
  assert.notEqual(candWhileStopped, null);
  const netWhileStopped = viewedR2.promoteUsageLimitCandidateToNetworkRecovery(S2, candWhileStopped!);
  assert.notEqual(netWhileStopped, null);
  gate1.release();
  await dispose1;
  assert.equal(
    await h.wiring.network!.onRecoverableError(S2, { message: 'network error: ECONNRESET' }, netWhileStopped!, viewedR2 as never),
    false,
    'stale dispose1 onRuntimeReady must not resume network recovery after beginStop',
  );

  await h.queue.dispose();
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'second dispose cleanly rebuilds and restores saved wait');

  const gate2 = armGate();
  const dispose2 = h.queue.dispose();
  await gate2.started;
  h.queue.holdForDesktop('hold mid-dispose restore');
  gate2.release();
  await dispose2;
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), false, 'hold mid-dispose keeps usage wait suspended');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'release after hold mid-dispose restores usage wait cleanly');

  const gate3 = armGate();
  const dispose3 = h.queue.dispose();
  await gate3.started;
  const ownerChange = h.wiring.beforeOwnerChange();
  gate3.release();
  await Promise.all([dispose3, ownerChange]);
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), false, 'owner change mid-dispose keeps usage wait suspended');
  await h.switchOwner('owner-b');
  h.setExecutorMode('fallback-quota');
  await h.openUsageCandidate(S1, makeItem('user-after-owner-change-mid-dispose'), LIMIT);
  await h.settle();
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), true, 'new owner works cleanly after owner change interrupted dispose restore');
});

test('aligned-race-7 (#23129): plugin-target authorization rejection never arms group recovery and hold/owner fences block late plugin-target steers', async (t) => {
  const h = await buildAlignedHarness(t);
  h.setExecutorMode('fallback-quota');

  await h.queue.enqueue(S1, makeItem('plugin-target:unreceipted', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  await waitFor(() => Boolean(h.queue.projection(S1).error) && h.queue.projection(S1).pendingQueue.length === 0);
  await h.settle();
  assert.equal(h.handles.reduce((sum, handle) => sum + handle.sent.length, 0), 0);
  assert.equal(h.activeCalls.length, 0);
  assert.equal(h.currentCoordinator().hasUsageLimitRecovery(S1), false);
  assert.equal(h.currentCoordinator().hasNetworkRecoveryWait(S1), false);

  const acceptedTargets: Array<[string, string]> = [];
  const steeredTurns: Array<unknown> = [];
  h.queue.bindPluginTaskLifecycle({
    onAccepted: async () => {},
    onDiscarded() {},
    onSettled() {},
    onTargetAccepted: async (id: string, item: AgentInputQueuedMessage) => {
      acceptedTargets.push([id, item.clientId]);
    },
  });

  await h.queue.enqueue(S1, makeItem('plugin-target:first-turn', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  await waitFor(() => h.handles.length === 1 && h.handles[0]!.sent.length === 1);
  assert.deepEqual(acceptedTargets, [[S1, 'plugin-target:first-turn']]);

  const steerRes = await h.queue.enqueue(
    S1,
    makeItem('plugin-target:steer-live', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }),
    {
      delivery: 'steer',
      revalidatesOnAccept: true,
      validateTarget: async () => ({ ok: true }),
      taskActionDeliveryGuard: async () => {},
      onSteerAccepted: (turn: unknown) => { steeredTurns.push(turn); },
    },
  );
  assert.equal(steerRes.ok, true);
  assert.equal(steerRes.wakeKind, 'steered');
  assert.equal(steeredTurns.length, 1);
  assert.notEqual(steeredTurns[0], null);

  h.queue.holdForDesktop('hold blocks plugin-target steer');
  await assert.rejects(
    h.queue.enqueue(
      S1,
      makeItem('plugin-target:steer-during-hold', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }),
      {
        delivery: 'steer',
        revalidatesOnAccept: true,
        validateTarget: async () => ({ ok: true }),
        taskActionDeliveryGuard: async () => {},
        onSteerAccepted: (turn: unknown) => { steeredTurns.push(turn); },
      },
    ),
    /hold blocks plugin-target steer/,
  );
  assert.equal(steeredTurns.length, 1);
  h.handles[0]!.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.hasRunningTurns());
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();

  await h.wiring.beforeOwnerChange();
  h.queue.beginStop();
  await assert.rejects(
    h.queue.enqueue(
      S1,
      makeItem('plugin-target:steer-during-owner-change', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }),
      {
        delivery: 'steer',
        revalidatesOnAccept: true,
        validateTarget: async () => ({ ok: true }),
        taskActionDeliveryGuard: async () => {},
        onSteerAccepted: (turn: unknown) => { steeredTurns.push(turn); },
      },
    ),
    /session is closed|stopping|account changed|not accepting/i,
  );
  assert.equal(steeredTurns.length, 1);
});

test('aligned-race-8 (#24108): background-wait auto-steer works live with wired groupRecovery and is fenced during hold or after beginStop', async (t) => {
  const h = await buildAlignedHarness(t);
  h.setExecutorMode('fallback-quota');

  await h.queue.enqueue(S1, makeItem('bg-first', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  await waitFor(() => h.handles.length === 1 && h.handles[0]!.sent.length === 1);
  const firstHandle = h.handles[0]!;

  await h.queue.enqueue(S1, makeItem('bg-second', { text: 'second-live', persistedContent: 'second-live', workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  await flush();
  assert.equal(firstHandle.steered.length, 0);
  firstHandle.awaitingBackground = true;
  firstHandle.emit({ type: 'done', data: {}, turnContinuationId: 0 });
  await waitFor(() => firstHandle.steered.length === 1);
  assert.match(String((firstHandle.steered[0] as { content?: string })?.content ?? firstHandle.steered[0]), /second-live/);

  await h.queue.enqueue(S1, makeItem('bg-third-fenced', { text: 'third-fenced', persistedContent: 'third-fenced', workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  firstHandle.awaitingBackground = true;
  h.queue.holdForDesktop('hold blocks background steer');
  firstHandle.emit({ type: 'done', data: {}, turnContinuationId: 0 });
  await flush();
  await flush();
  assert.equal(firstHandle.steered.length, 1);

  firstHandle.awaitingBackground = false;
  firstHandle.emit({ type: 'done', data: {} });
  await waitFor(() => !h.queue.hasRunningTurns());
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();

  await h.queue.enqueue(S2, makeItem('bg-s2-first', { workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  await waitFor(() => h.handles.length >= 2 && h.handles.at(-1)!.sent.length === 1);
  const s2Handle = h.handles.at(-1)!;
  await h.queue.enqueue(S2, makeItem('bg-s2-after-stop', { text: 'stop-fenced', persistedContent: 'stop-fenced', workingDir: h.root, createOpts: { workingDir: h.root, model: 'fixture', agentKind: 'claude-code' } }));
  s2Handle.awaitingBackground = true;
  await h.wiring.beforeOwnerChange();
  h.queue.beginStop();
  s2Handle.emit({ type: 'done', data: {}, turnContinuationId: 0 });
  await flush();
  await flush();
  assert.equal(s2Handle.steered.length, 0);
});

test('aligned-race-9 (#25580): ACP manual compaction retries failed runtime-refresh close cleanly with wired groupRecovery and is fenced under hold', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pkgc-acp-compact-'));
  const fixture = openForkDatabase(root);
  fixture.raw.prepare("UPDATE sessions SET agent_kind='acp', status='active', sdk_session_id='existing'").run();

  let receive: (line: string) => void = () => {};
  let closeFailures = 1;
  let closeAttempts = 0;
  const transport: AcpLineTransport = {
    onLine(listener: (line: string) => void) { receive = listener; return () => {}; },
    onClose() { return () => {}; },
    async close() {
      closeAttempts += 1;
      if (closeFailures > 0) {
        closeFailures -= 1;
        throw new Error('endpoint did not exit');
      }
    },
    write(line: string) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string };
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
        : { sessionId: 'existing' };
      queueMicrotask(() => receive(JSON.stringify({ jsonrpc: '2.0', id, result })));
    },
  };
  const rows = new Map<string, { id: string; [key: string]: unknown }>();
  const storage = {
    create: async (meta: { id: string; [key: string]: unknown }) => {
      const row = { ...meta, createdAt: 1, updatedAt: 1 };
      rows.set(meta.id, row);
      return row;
    },
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id: string, patch: Record<string, unknown>) => {
      const row = { ...rows.get(id)!, ...patch };
      rows.set(id, row);
      return row;
    },
    delete: async (id: string) => { rows.delete(id); },
    compareAndClearSdkSessionId: async () => false,
  } as unknown as SessionStorage;
  const agent = {
    kind: 'acp', capabilities: {}, dispose: async () => {},
    startSession: () => openAcpSession({
      transport, cwd: root, resumeSessionId: 'existing', clientInfo: { name: 'fixture', version: '1' },
    }),
  } as unknown as BaseAgent;
  const maker = new Maker({ agents: { acp: agent }, storage, logger: createConsoleLogger('test') });

  const usageStore = createUsageLimitRecoveryStore({
    filePath: () => path.join(root, 'acp-usage-waits.json'),
    scopeKey: activeOwnerScopeKey,
    log: { info() {}, warn() {} },
  });
  let queue!: ReturnType<typeof createInputQueue>;
  const wiring = createHostGroupRecoveryWiring({
    queue: () => queue as unknown as HostGroupRecoveryQueue,
    usage: {
      now: () => Date.now(),
      random: () => 0,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      isEligible: async () => true,
      resolveResetAt: async () => null,
      readRow: async () => ({ status: 'active', agentKind: 'acp', providerId: null, model: 'm', agentDeviceId: null, remoteHostId: null }),
      isScheduleOriginCurrent: async () => true,
      store: usageStore,
      settleTerminalChildTaskFailure() {},
      log: { info() {}, warn() {} },
    },
    scheduler: {
      clearNetworkWait() {},
      teardown() {},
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
    turnEnd: hostHeldTurnMarkers(),
    log: { warn() {} },
  });
  const baseHooks = wiring.inputQueueHooks;
  queue = createInputQueue({
    getOwner: getCurrentDbClientSnapshot,
    getMaker: () => maker,
    readSession: async () => ({ id: 'source', agentKind: 'acp', workingDir: root, model: 'm' }),
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    hub: { publish() {} },
    pendingHandoff: { readGeneration: () => 0, set: () => true },
    beforeProfileHold: () => { baseHooks.beforeProfileHold(); },
    afterProfileReopen: async () => { await baseHooks.afterProfileReopen(); },
    groupRecovery: { bindRuntime: (runtime: HostGroupRecoveryRuntime) => wiring.bindRuntime(runtime) },
  });
  t.after(async () => {
    try { await wiring.beforeExit(); } catch {}
    try { await queue.dispose(); } catch {}
    try { await maker.shutdown(); } catch {}
    try { await fixture.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  const live = await maker.createSession({ id: 'source', agentKind: 'acp', workingDir: root, model: 'm' });
  await assert.rejects(
    maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true }),
    /endpoint did not exit/,
  );
  assert.equal(live.getStatus(), 'error');
  assert.equal(maker.getSessionCloseReason(live), 'runtime-refresh');

  queue.holdForDesktop('hold blocks compact retry');
  await assert.rejects(
    queue.compactControl('source', undefined, async () => {}, async () => {}, () => {}),
    /hold blocks compact retry/,
  );
  assert.equal(closeAttempts, 1);
  assert.equal(await queue.releaseDesktopHold(), true);

  closeFailures = 1;
  const liveAfterReopen = await maker.createSession({
    id: 'source',
    agentKind: 'acp',
    workingDir: root,
    model: 'm',
    resumeSessionId: 'existing',
  });
  await assert.rejects(
    maker.closeSessionIfCurrent(liveAfterReopen, 'runtime-refresh', { onlyIfIdle: true }),
    /endpoint did not exit/,
  );
  assert.equal(liveAfterReopen.getStatus(), 'error');
  assert.equal(maker.getSessionCloseReason(liveAfterReopen), 'runtime-refresh');
  const attemptsBeforeCompact = closeAttempts;

  const result = await queue.compactControl('source', undefined, async () => {}, async () => {}, () => {});
  assert.equal(closeAttempts, attemptsBeforeCompact + 1);
  assert.equal(maker.getSession('source'), undefined);
  assert.ok(result && typeof result === 'object' && 'estimatedTokensAfter' in result);
  assert.equal(
    fixture.raw.prepare("SELECT COUNT(*) FROM messages WHERE session_id='source' AND role='context_rebuild'").pluck().get(),
    1,
  );
  assert.equal((queue.orcaCoordinator() as AgentInputCoordinator).hasUsageLimitRecovery('source'), false);
});
