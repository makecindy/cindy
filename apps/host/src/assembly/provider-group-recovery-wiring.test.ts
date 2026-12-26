import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { createUsageLimitRecoveryStore, type SavedUsageLimitWait } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { markSessionTurnEndedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostAutoResume } from '../agent/auto-resume.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWriteAdmission } from '../agent/profile-hold.ts';
import { createHostHeldTurnEnd } from '../agent/wave4/providerGroup/heldTurnEndCore.ts';
import type { SchedulerRecoveryPending } from '../agent/wave4/providerGroup/schedulerRecoveryRegistryCore.ts';
import { usageLimitSavedRoute } from '../agent/wave4/providerGroup/usageLimitWaitCore.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { hostHeldTurnMarkers } from './provider-group-held-turn-marker.ts';
import {
  createHostGroupRecoveryWiring,
  type HostGroupRecoveryBinding,
  type HostGroupRecoveryQueue,
  type HostGroupRecoveryRuntime,
} from './provider-group-recovery-wiring.ts';

const SESSION = 'held-task';
const OTHER = 'other-task';
const CAPACITY = 'Selected model is at capacity';
const LIMIT = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
const ROW = { status: 'active', agentKind: 'codex', providerId: null, model: 'fixture', agentDeviceId: null, remoteHostId: null };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const item = (clientId: string): AgentInputQueuedMessage => ({
  clientId, text: 'hello', persistedContent: 'hello', chatMessage: { role: 'user', content: 'hello', clientId },
  workingDir: '/p', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
  createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture' },
}) as AgentInputQueuedMessage;

const savedWait = (sessionId: string, now: number): SavedUsageLimitWait => ({
  id: `wait-${sessionId}`, sessionId, kind: 'queue-head', item: item(`input-${sessionId}`), error: LIMIT,
  route: usageLimitSavedRoute(ROW), savedAt: now - 1_000, resumeAt: now + 10_000, attempts: 0,
}) as SavedUsageLimitWait;

async function ownerDatabase() {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'group-recovery-wiring-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-wiring' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-wiring', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, 'owner-wiring');
  const addSession = (id: string) => {
    database.drizzle.insert(sessions).values({ id, source: 'desktop', status: 'active', agentKind: 'codex',
      model: 'fixture', workingDir: root, createdAt: 1, updatedAt: 1 }).run();
  };
  for (const id of [SESSION, OTHER]) addSession(id);
  const errorRows = () => opened.db.prepare("SELECT session_id, content FROM messages WHERE role = 'error' ORDER BY session_id")
    .all() as Array<{ session_id: string; content: string }>;
  const reinstall = () => setCurrentDbClient(database, 'owner-wiring');
  const markers = (id: string) => opened.db.prepare('SELECT active_turn_started_at AS started, last_turn_ended_at AS ended FROM sessions WHERE id = ?')
    .get(id) as { started: number | null; ended: number | null };
  const openTurn = (id: string, at: number) => { opened.db.prepare('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?').run(at, id); };
  return { root, profile, addSession, errorRows, reinstall, markers, openTurn, close: async () => {
    clearCurrentDbClient();
    await database.dispose();
    rmSync(root, { recursive: true, force: true });
    if (shared !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  } };
}

interface Options {
  failPersist?: string; failSurface?: boolean; failRelease?: boolean; failLand?: string;
  realMarkers?: boolean; group?: boolean; pending?: Set<string>;
}

async function build(t: TestContext, options: Options = {}) {
  const { root, errorRows, reinstall, markers, openTurn, close } = await ownerDatabase();
  const endWrites: string[] = [];
  const releases: Array<{ coordinator: unknown; sessionId: string; holdId?: number }> = [];
  const delivered: string[] = [];
  const markerRead = { gate: null as Promise<void> | null, started: null as PromiseWithResolvers<void> | null };
  const clock = { now: Date.now() };
  const timers: Array<{ fn: () => void; cleared: boolean }> = [];
  const armed = () => timers.filter(timer => !timer.cleared).length;
  const warnings: string[] = [];
  const surfaced: string[] = [];
  const reads = { gate: null as Promise<void> | null, started: null as PromiseWithResolvers<void> | null };
  const reset = { gate: null as Promise<void> | null, started: null as PromiseWithResolvers<void> | null };
  const eligible = { gate: null as Promise<void> | null, started: null as PromiseWithResolvers<void> | null };
  const armedAtFlush: number[] = [];
  const rowsAtFlush: number[] = [];
  const store = createUsageLimitRecoveryStore({ filePath: () => path.join(root, 'waits.json'), scopeKey: activeOwnerScopeKey,
    log: { info() {}, warn() {} } });
  let queue!: ReturnType<typeof createInputQueue>;
  const countedCoordinators = new WeakMap<object, AgentInputCoordinator>();
  const counted = (coordinator: AgentInputCoordinator) => {
    const known = countedCoordinators.get(coordinator);
    if (known) return known;
    const wrapped = new Proxy(coordinator, {
      get(target, key) {
        if (key === 'releaseProviderGroupSwitchHold') {
          return (sessionId: string, holdId?: number) => { releases.push({ coordinator: target, sessionId, holdId }); return target.releaseProviderGroupSwitchHold(sessionId, holdId); };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    countedCoordinators.set(coordinator, wrapped);
    return wrapped;
  };
  const pendingCoordinators = new WeakMap<object, AgentInputCoordinator>();
  const withPending = (coordinator: AgentInputCoordinator) => {
    const pending = options.pending;
    if (!pending) return coordinator;
    const known = pendingCoordinators.get(coordinator);
    if (known) return known;
    const wrapped = new Proxy(coordinator, {
      get(target, key) {
        if (key === 'isAutoResumePending') return (sessionId: string) => pending.has(sessionId) || target.isAutoResumePending(sessionId);
        return Reflect.get(target, key, target);
      },
    });
    pendingCoordinators.set(coordinator, wrapped);
    return wrapped;
  };
  const bindings: Array<{ runtime: HostGroupRecoveryRuntime; binding: HostGroupRecoveryBinding }> = [];
  const executorCalls: string[] = [];
  const realMarkers = hostHeldTurnMarkers();
  const queueView = (): HostGroupRecoveryQueue => ({
    ...(queue as unknown as HostGroupRecoveryQueue),
    orcaCoordinator: () => {
      const coordinator = withPending(queue.orcaCoordinator() as AgentInputCoordinator);
      if (!options.failRelease) return counted(coordinator);
      return Object.assign(Object.create(coordinator), { releaseProviderGroupSwitchHold: () => { throw new Error('coordinator closed'); } });
    },
    persistHeldTurnError: (sessionId, row) => {
      if (sessionId === options.failPersist) throw new Error('disk full');
      const persisted = (queue as unknown as HostGroupRecoveryQueue).persistHeldTurnError(sessionId, row);
      return sessionId === options.failLand ? { ...persisted, landed: Promise.resolve(false) } : persisted;
    },
  });
  const wiring = createHostGroupRecoveryWiring({
    queue: queueView,
    usage: {
      now: () => clock.now, random: () => 0,
      setTimer: fn => { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
      clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
      isEligible: async () => {
        const gate = eligible.gate;
        eligible.gate = null;
        eligible.started?.resolve();
        if (gate) await gate;
        return true;
      },
      resolveResetAt: async () => {
        reset.started?.resolve();
        if (reset.gate) await reset.gate;
        return clock.now + 10_000;
      },
      readRow: async () => {
        reads.started?.resolve();
        if (reads.gate) await reads.gate;
        return ROW;
      },
      isScheduleOriginCurrent: async () => true,
      store: { ...store, flush: () => { armedAtFlush.push(armed()); rowsAtFlush.push(errorRows().length); return store.flush(); } },
      settleTerminalChildTaskFailure() {}, log: { info() {}, warn() {} },
    },
    scheduler: { clearNetworkWait() {}, teardown() {}, failureDetail: message => message, log: { info() {} } },
    held: {
      surface: sessionId => { if (options.failSurface) throw new Error('island closed'); surfaced.push(sessionId); },
      settleFailure() {}, deliverTerminal: sessionId => { delivered.push(sessionId); },
      bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      noteUserAction() {}, log: { info() {} },
    },
    evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
    ...(options.group ? { group: {
      executor: () => ({
        mayHandleTurnError: (sessionId: string) => { executorCalls.push(`may ${sessionId}`); return true; },
        onTurnError: async (sessionId: string) => { executorCalls.push(`run ${sessionId}`); },
      }),
      guard: { isBudgetExhausted: () => false, claimExternalAutomaticRecovery: () => ({ action: 'allow' }),
        releaseExternalAutomaticRecovery() {} } as never,
    } } : {}),
    turnEnd: options.realMarkers ? {
      readMarker: realMarkers.readMarker,
      markEnded: (sessionId: string, endedAt: number, assertCurrent: () => void) => {
        endWrites.push(sessionId);
        return realMarkers.markEnded(sessionId, endedAt, assertCurrent);
      },
    } : {
      readMarker: async (sessionId: string) => {
        markerRead.started?.resolve();
        if (markerRead.gate) await markerRead.gate;
        const marker = markers(sessionId);
        return marker ? { activeTurnStartedAt: marker.started, lastTurnEndedAt: marker.ended } : null;
      },
      markEnded: async (sessionId: string, endedAt: number, assertCurrent: () => void) => {
      endWrites.push(sessionId);
      return markSessionTurnEndedDurable(sessionId, endedAt, assertCurrent);
      },
    },
    log: { warn: message => { warnings.push(message); } },
  });
  queue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    getOwner: getCurrentDbClientSnapshot,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    ...wiring.inputQueueHooks,
    groupRecovery: {
      bindRuntime: (runtime: HostGroupRecoveryRuntime) => {
        const viewed = { ...runtime, coordinator: () => counted(withPending(runtime.coordinator())) };
        const binding = wiring.bindRuntime(viewed);
        bindings.push({ runtime: viewed, binding });
        return binding;
      },
    },
  });
  const admission = createHostWriteAdmission(() => queue.profileHoldReason(), () => false);
  t.after(async () => {
    wiring.supply.dispose();
    await store.flush();
    await queue.dispose();
    await close();
  });
  const restoreSaved = async (sessionId = SESSION) => {
    await store.save(savedWait(sessionId, clock.now), () => true);
    assert.equal(await wiring.restoreAll(), true);
    assert.equal((queue.orcaCoordinator() as AgentInputCoordinator).hasUsageLimitRecovery(sessionId), true);
  };
  const settle = async () => {
    await queue.drainHistories();
    await wiring.drainTurnEnds();
    await flush();
  };
  const reopen = async () => {
    h.queue.holdForDesktop('Desktop is using the profile');
    assert.equal(await queue.releaseDesktopHold(), true);
    await settle();
  };
  const h = { queue, wiring, store, admission, errorRows, reinstall, markers, openTurn, endWrites, releases, delivered, markerRead, settle, timers, armed, armedAtFlush, rowsAtFlush, warnings, surfaced, reads, reset, eligible, clock, restoreSaved, bindings, executorCalls, reopen };
  return h;
}

test('a held error is written to the task history after the profile hold took effect, without being refused', async (t) => {
  const h = await build(t);
  assert.equal(h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY }), true);
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.throws(() => h.admission.assertWritable());
  assert.deepEqual(h.errorRows(), []);
  await h.queue.drainHistories();
  assert.equal(h.queue.isHeldForDesktop(), true);
  const rows = h.errorRows();
  assert.deepEqual(rows.map(row => row.session_id), [SESSION]);
  assert.equal(JSON.parse(rows[0]!.content).message, CAPACITY);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.errorRows().length, 1);
  assert.deepEqual(h.warnings, []);
});

test('a held port that throws for one task still settles the other task and suspends the usage-limit waits', async (t) => {
  const h = await build(t, { failPersist: SESSION });
  await h.restoreSaved(OTHER);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.errors.stash(OTHER, 2, { message: CAPACITY });
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(h.armed(), 0);
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
  await h.queue.drainHistories();
  assert.deepEqual(h.errorRows().map(row => row.session_id), [OTHER]);
  assert.deepEqual(h.warnings, ['provider group held persist failed']);
});

test('a held error settled after the database client changed is reported instead of silently dropped', async (t) => {
  const h = await build(t);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.queue.drainHistories();
  assert.deepEqual(h.errorRows().map(row => row.session_id), [SESSION]);
  h.wiring.supply.held.errors.stash(OTHER, 2, { message: CAPACITY });
  h.reinstall();
  h.queue.holdForDesktop('Desktop is using the profile');
  await h.queue.drainHistories();
  assert.deepEqual(h.errorRows().map(row => row.session_id), [SESSION]);
  assert.deepEqual(h.warnings, ['provider group held persist failed']);
});

test('a coordinator release that throws still writes every held error and suspends the usage-limit waits', async (t) => {
  const h = await build(t, { failRelease: true });
  await h.restoreSaved(OTHER);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.errors.stash(OTHER, 2, { message: CAPACITY });
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(h.queue.isHeldForDesktop(), true);
  assert.equal(h.armed(), 0);
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
  await h.queue.drainHistories();
  assert.deepEqual(h.errorRows().map(row => row.session_id).sort(), [SESSION, OTHER].sort());
  assert.deepEqual(h.warnings, ['provider group held release failed', 'provider group held release failed']);
  assert.deepEqual(h.surfaced, [], 'a failed release is not treated as a live hold');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY }), true);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.queue.drainHistories();
  assert.equal(h.errorRows().filter(row => row.session_id === SESSION).length, 2, 'a later hold with the same id is not swallowed');
});

test('a duplicate held error whose surface port throws only logs', async (t) => {
  const h = await build(t, { failSurface: true });
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  assert.equal(h.wiring.supply.held.errors.stash(SESSION, 1, { message: 'A different failure' }), false);
  assert.deepEqual(h.warnings, ['provider group held surface failed']);
});

test('the profile release restores the saved wait on the rebuilt coordinator', async (t) => {
  const h = await build(t);
  await h.restoreSaved();
  const old = h.queue.orcaCoordinator() as AgentInputCoordinator;
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(old.hasUsageLimitRecovery(SESSION), false);
  assert.equal(h.armed(), 0);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  const rebuilt = h.queue.orcaCoordinator() as AgentInputCoordinator;
  assert.notEqual(rebuilt, old);
  assert.equal(rebuilt.hasUsageLimitRecovery(SESSION), true);
  assert.equal(h.armed(), 1);
});

test('a restore still waiting for eligibility across a hold and rebuild keeps the new wait and its saved record', async (t) => {
  const h = await build(t);
  await h.store.save(savedWait(SESSION, h.clock.now), () => true);
  const gate = Promise.withResolvers<void>();
  h.eligible.gate = gate.promise;
  h.eligible.started = Promise.withResolvers<void>();
  const old = h.queue.orcaCoordinator() as AgentInputCoordinator;
  const restoring = h.wiring.restoreAll();
  await h.eligible.started.promise;
  h.eligible.started = null;
  assert.equal(old.hasUsageLimitRecovery(SESSION), true);
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await flush();
  const rebuilt = h.queue.orcaCoordinator() as AgentInputCoordinator;
  assert.notEqual(rebuilt, old);
  assert.equal(rebuilt.hasUsageLimitRecovery(SESSION), true);
  gate.resolve();
  assert.equal(await restoring, true);
  await flush();
  assert.equal(rebuilt.hasUsageLimitRecovery(SESSION), true, 'the old restore does not cancel the new wait');
  assert.deepEqual(h.store.readAll().map(record => record.sessionId), [SESSION], 'the saved record is kept');
  assert.equal(h.armed(), 1);
  assert.deepEqual(h.warnings, []);
});

test('a profile hold that returns while the release is restoring keeps the waits suspended', async (t) => {
  const h = await build(t);
  await h.restoreSaved();
  h.queue.holdForDesktop('Desktop is using the profile');
  const gate = Promise.withResolvers<void>();
  h.reads.gate = gate.promise;
  h.reads.started = Promise.withResolvers<void>();
  const releasing = h.queue.releaseDesktopHold();
  await h.reads.started.promise;
  h.queue.holdForDesktop('Desktop opened the profile again');
  gate.resolve();
  assert.equal(await releasing, false);
  assert.equal(h.armed(), 0);
  assert.equal(h.store.readAll().length, 1);
});

test('a usage-limit wait still being armed across a profile hold and release is not armed afterwards', async (t) => {
  const h = await build(t);
  const coordinator = h.queue.orcaCoordinator() as AgentInputCoordinator;
  const token = coordinator.restoreUsageLimitRecovery(OTHER, savedWait(OTHER, h.clock.now), coordinator.getGeneration(OTHER))!;
  assert.ok(token);
  const gate = Promise.withResolvers<void>();
  h.reset.gate = gate.promise;
  h.reset.started = Promise.withResolvers<void>();
  const waiting = h.wiring.supply.usageWait.waitForReset(OTHER, { message: LIMIT } as never, token);
  await h.reset.started.promise;
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  h.reset.gate = null;
  gate.resolve();
  assert.equal(await waiting, false);
  await h.store.flush();
  assert.equal(h.armed(), 0);
  assert.equal(h.store.readAll().some(record => record.sessionId === OTHER), false);
});

test('restoring outside the reopen hook refuses while the profile is held', async (t) => {
  const h = await build(t);
  await h.restoreSaved();
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.wiring.restoreAll(), false);
  assert.equal(await h.wiring.afterOwnerReady(), false);
  assert.equal(h.armed(), 0);
});

test('an owner change suspends and flushes the saved waits before it, and restores once the new owner is ready', async (t) => {
  const h = await build(t);
  await h.restoreSaved();
  const saving = h.store.save(savedWait(OTHER, h.clock.now), () => true);
  await h.wiring.beforeOwnerChange();
  assert.equal(h.armed(), 0);
  assert.deepEqual(h.armedAtFlush, [0], 'the waits are suspended before the flush');
  assert.deepEqual(h.store.readAll().map(record => record.sessionId).sort(), [SESSION, OTHER]);
  await saving;
  assert.equal(await h.wiring.afterOwnerReady(), true);
  await flush();
  assert.equal(h.armed(), 2);
});

test('an owner change writes the settled held errors under the old owner before it resolves', async (t) => {
  const h = await build(t);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  await h.wiring.beforeOwnerChange();
  assert.deepEqual(h.rowsAtFlush, [1], 'the held error is written before the waits are flushed');
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
  assert.deepEqual(h.errorRows().map(row => row.session_id), [SESSION]);
  h.reinstall();
  await h.queue.drainHistories();
  assert.equal(h.errorRows().length, 1);
  assert.deepEqual(h.warnings, []);
});

test('an owner change while the restore is reading leaves the saved wait unarmed', async (t) => {
  const h = await build(t);
  await h.store.save(savedWait(SESSION, h.clock.now), () => true);
  const gate = Promise.withResolvers<void>();
  h.reads.gate = gate.promise;
  h.reads.started = Promise.withResolvers<void>();
  const restoring = h.wiring.afterOwnerReady();
  await h.reads.started.promise;
  const stopping = h.wiring.beforeOwnerChange();
  gate.resolve();
  await restoring;
  await stopping;
  assert.equal(h.armed(), 0);
  assert.equal(h.store.readAll().length, 1);
});

test('exit settles held errors, suspends and flushes the waits, then disposes the supply', async (t) => {
  const h = await build(t);
  await h.restoreSaved();
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  const saving = h.store.save(savedWait(OTHER, h.clock.now), () => true);
  await h.wiring.beforeExit();
  assert.equal(h.armed(), 0);
  assert.deepEqual(h.armedAtFlush, [0], 'the waits are suspended before the flush');
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
  assert.equal(h.store.readAll().some(record => record.sessionId === OTHER), true);
  assert.deepEqual(h.rowsAtFlush, [1], 'exit writes the held error before the waits are flushed');
  assert.deepEqual(h.errorRows().map(row => row.session_id), [SESSION]);
  await saving;
  await h.wiring.restoreAll();
  await flush();
  assert.equal(h.armed(), 0, 'a disposed supply arms nothing');
});

const isClosed = (marker: { started: number | null; ended: number | null }) =>
  marker.started !== null && marker.ended !== null && marker.ended >= marker.started;

test('a held error that lands closes the open turn marker, so a restart does not resume the failed turn', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  const erroredBy = Date.now();
  t.mock.timers.tick(60_000);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.deepEqual(h.errorRows().map(row => row.session_id), [SESSION]);
  assert.equal(isClosed(h.markers(SESSION)), true);
  assert.ok(h.markers(SESSION).ended! <= erroredBy, 'the marker closes at the time of the error, not when it was written');
  assert.deepEqual(h.endWrites, [SESSION]);
  assert.deepEqual(h.warnings, []);
});

test('a held error that does not land leaves the turn marker open for the restart to recover', async (t) => {
  for (const options of [{ failPersist: SESSION }, { failLand: SESSION }]) {
    const h = await build(t, options);
    h.openTurn(SESSION, Date.now() - 5_000);
    h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
    h.wiring.supply.held.held.release(SESSION, 1);
    await h.settle();
    assert.equal(isClosed(h.markers(SESSION)), false, JSON.stringify(options));
    assert.deepEqual(h.endWrites, []);
    await h.queue.dispose();
  }
});

test('a held error that lands while a continuation is pending closes the marker only after the continuation fails', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  h.wiring.supply.held.held.discard(SESSION, 2);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.equal(h.errorRows().length, 1);
  assert.equal(isClosed(h.markers(SESSION)), false, 'the continuation still owns the turn');
  h.wiring.supply.held.settleContinuation(SESSION, false);
  await h.settle();
  assert.equal(isClosed(h.markers(SESSION)), true);
  assert.deepEqual(h.endWrites, [SESSION]);
});

function switchOwner(t: TestContext) {
  const previous = getActiveAppSession();
  commitVolatileAppSession('cloud', `held-turn-owner-${Date.now()}`, true);
  t.after(() => { commitVolatileAppSession(previous.mode, previous.dataOwnerId, true); });
}

test('a held error settled before the owner changed does not close a marker under the new owner', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.held.release(SESSION, 1);
  switchOwner(t);
  await h.settle();
  assert.equal(isClosed(h.markers(SESSION)), false);
  assert.deepEqual(h.endWrites, []);
});

test('a held error dropped because the database client changed does not close the turn marker', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.held.release(SESSION, 1);
  h.reinstall();
  await h.settle();
  assert.equal(h.errorRows().length, 0);
  assert.equal(isClosed(h.markers(SESSION)), false);
  assert.deepEqual(h.endWrites, []);
});

test('a held error leaves a turn that started after it and a marker that is already closed untouched', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() + 60_000);
  const closedAt = Date.now() - 1_000;
  h.openTurn(OTHER, closedAt - 1_000);
  await markSessionTurnEndedDurable(OTHER, closedAt);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.wiring.supply.held.errors.stash(OTHER, 2, { message: CAPACITY });
  h.wiring.supply.held.held.release(SESSION, 1);
  h.wiring.supply.held.held.release(OTHER, 2);
  await h.settle();
  assert.equal(h.errorRows().length, 2);
  assert.equal(isClosed(h.markers(SESSION)), false, 'the newer turn stays open');
  assert.equal(h.markers(OTHER).ended, closedAt);
  assert.deepEqual(h.endWrites, []);
});

test('an owner change resolves only after the settled held error has closed its turn marker', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  const gate = Promise.withResolvers<void>();
  h.markerRead.gate = gate.promise;
  h.markerRead.started = Promise.withResolvers<void>();
  let resolved = false;
  const stopping = h.wiring.beforeOwnerChange().then(() => { resolved = true; });
  await h.markerRead.started.promise;
  await flush();
  assert.equal(resolved, false, 'the owner change waits for the marker write');
  gate.resolve();
  await stopping;
  assert.equal(isClosed(h.markers(SESSION)), true);
  assert.deepEqual(h.endWrites, [SESSION]);
});

test('an owner or database client change while the marker is being read leaves it open', async (t) => {
  for (const change of ['owner', 'client'] as const) {
    const h = await build(t);
    h.openTurn(SESSION, Date.now() - 5_000);
    const gate = Promise.withResolvers<void>();
    h.markerRead.gate = gate.promise;
    h.markerRead.started = Promise.withResolvers<void>();
    h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
    h.wiring.supply.held.held.release(SESSION, 1);
    await h.queue.drainHistories();
    await h.markerRead.started.promise;
    assert.equal(h.errorRows().length, 1, change);
    if (change === 'owner') switchOwner(t);
    else h.reinstall();
    gate.resolve();
    await h.settle();
    assert.equal(isClosed(h.markers(SESSION)), false, change);
    assert.deepEqual(h.endWrites, [], change);
    await h.queue.dispose();
  }
});

test('a continuation opened on the old coordinator during a hold is settled at reopen', async (t) => {
  const h = await build(t);
  h.queue.holdForDesktop('Desktop is using the profile');
  h.wiring.supply.held.held.discard(SESSION, 1);
  assert.equal(h.wiring.supply.held.hasPendingContinuation(SESSION), true);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.wiring.supply.held.hasPendingContinuation(SESSION), false);
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
});

test('settling the same held error again across a profile hold writes the turn marker once, before the release', async (t) => {
  const h = await build(t);
  h.openTurn(SESSION, Date.now() - 5_000);
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  h.queue.holdForDesktop('Desktop is using the profile');
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.equal(h.queue.isHeldForDesktop(), true);
  assert.equal(isClosed(h.markers(SESSION)), true, 'the marker lands with the row before Desktop gets the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.wiring.beforeOwnerChange();
  await h.settle();
  assert.deepEqual(h.endWrites, [SESSION]);
  assert.equal(h.errorRows().length, 1);
});

test('a held error stashed on the old coordinator during a hold is settled at reopen and does not take the new error of the same hold id', async (t) => {
  for (const second of [CAPACITY, 'A different failure']) {
    const h = await build(t);
    h.queue.holdForDesktop('Desktop is using the profile');
    const old = h.queue.orcaCoordinator();
    h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
    assert.equal(await h.queue.releaseDesktopHold(), true);
    assert.notEqual(h.queue.orcaCoordinator(), old);
    await h.settle();
    assert.equal(h.errorRows().length, 1, 'the old error is written at reopen');
    assert.equal(h.wiring.supply.held.pendingCount(), 0);
    assert.equal(h.releases.filter(release => release.coordinator !== old).length, 0, 'settling it does not release a hold on the new coordinator');
    assert.equal(h.wiring.supply.held.errors.stash(SESSION, 1, { message: second }), true);
    assert.deepEqual(h.surfaced, []);
    h.wiring.supply.held.held.release(SESSION, 1);
    await h.settle();
    const rows = h.errorRows().map(row => JSON.parse(row.content).message);
    assert.deepEqual(rows, [CAPACITY, second], second);
    await h.queue.dispose();
  }
});

test('a worker report stashed on the old coordinator during a hold is delivered at reopen and not seen by the new hold id', async (t) => {
  const h = await build(t);
  h.queue.holdForDesktop('Desktop is using the profile');
  h.wiring.supply.held.terminals.stash(SESSION, 1, { orcaTerminal: { report: 'old' }, groupTerminal: null });
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.deepEqual(h.delivered, [SESSION]);
  assert.equal(h.wiring.supply.held.held.hasWorkerTerminal(SESSION, 1), false);
  h.wiring.supply.held.terminals.stash(SESSION, 1, { orcaTerminal: { report: 'new' }, groupTerminal: null });
  assert.equal(h.wiring.supply.held.held.hasWorkerTerminal(SESSION, 1), true);
});

test('a held error stashed during a hold is dropped at reopen when the owner changed, and the new error of the same hold id is kept', async (t) => {
  const h = await build(t);
  h.queue.holdForDesktop('Desktop is using the profile');
  h.wiring.supply.held.errors.stash(SESSION, 1, { message: CAPACITY });
  switchOwner(t);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.equal(h.errorRows().length, 0);
  assert.equal(h.wiring.supply.held.errors.stash(SESSION, 1, { message: 'A different failure' }), true);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.deepEqual(h.errorRows().map(row => JSON.parse(row.content).message), ['A different failure']);
});

const stashErrorOn = (binding: HostGroupRecoveryBinding, sessionId: string, holdId: number, message: string) =>
  binding.recovery.held!.errors.stash(sessionId, holdId, { message });
const projectFrom = (coordinator: AgentInputCoordinator, sessionId: string) =>
  coordinator.restoreStoppedRemoteReadError(sessionId, coordinator.getGeneration(sessionId), 'remote read stopped');
const depsOf = (coordinator: unknown) => (coordinator as { deps: AgentInputCoordinatorDeps }).deps;
const messagesOf = (h: Awaited<ReturnType<typeof build>>, sessionId: string) =>
  h.errorRows().filter(row => row.session_id === sessionId).map(row => JSON.parse(row.content).message);

test('every runtime the queue builds is bound, and a held error from it closes the real turn marker without offering group switching', async (t) => {
  const h = await build(t, { realMarkers: true });
  assert.equal(h.bindings.length, 1);
  const [first] = h.bindings;
  assert.equal(first!.binding.providerGroupSwitchCandidate, undefined, 'without a group executor the coordinator gets no candidate');
  assert.equal(first!.binding.onUsageLimitedTurnError, undefined);
  h.openTurn(SESSION, Date.now() - 5_000);
  stashErrorOn(first!.binding, SESSION, 1, CAPACITY);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY]);
  assert.equal(isClosed(h.markers(SESSION)), true);
  assert.deepEqual(h.endWrites, [SESSION]);
  await h.reopen();
  assert.equal(h.bindings.length, 2);
  assert.notEqual(h.bindings[1]!.runtime.coordinator(), h.bindings[0]!.runtime.coordinator(), 'the rebuilt runtime is bound to its own coordinator');
});

test('a projection of the current coordinator closes a held turn marker once recovery is over, and one from a replaced coordinator does not', async (t) => {
  const pending = new Set([SESSION]);
  const h = await build(t, { realMarkers: true, pending });
  h.openTurn(SESSION, Date.now() - 5_000);
  stashErrorOn(h.bindings[0]!.binding, SESSION, 1, CAPACITY);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.equal(h.errorRows().length, 1);
  assert.equal(isClosed(h.markers(SESSION)), false, 'a pending recovery still owns the turn');
  const old = h.queue.orcaCoordinator() as AgentInputCoordinator;
  await h.reopen();
  pending.delete(SESSION);
  projectFrom(old, SESSION);
  await h.settle();
  assert.equal(isClosed(h.markers(SESSION)), false, 'the replaced coordinator reconciles nothing');
  projectFrom(h.queue.orcaCoordinator() as AgentInputCoordinator, SESSION);
  await h.settle();
  assert.equal(isClosed(h.markers(SESSION)), true);
  assert.deepEqual(h.endWrites, [SESSION]);
  assert.deepEqual(h.warnings, []);
});

test('a held error that arrives late from a replaced runtime lands once, releases nothing on the new coordinator and leaves its hold id free', async (t) => {
  const h = await build(t);
  const [first] = h.bindings;
  stashErrorOn(first!.binding, OTHER, 1, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 1);
  await h.settle();
  const old = first!.runtime.coordinator();
  await h.reopen();
  const released = h.releases.length;
  stashErrorOn(first!.binding, SESSION, 1, CAPACITY);
  assert.equal(h.wiring.supply.held.pendingCount(), 0, 'the late error is settled at once as a stale entry');
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY]);
  assert.equal(h.releases.slice(released).filter(release => release.coordinator !== old).length, 0);
  stashErrorOn(h.bindings[1]!.binding, SESSION, 1, CAPACITY);
  assert.equal(h.wiring.supply.held.pendingCount(), 1, 'the new error of the same hold id is stashed');
  assert.deepEqual(h.surfaced, []);
  h.wiring.supply.held.held.release(SESSION, 1);
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY, CAPACITY], 'the new error of the same hold id is not swallowed');
  await h.reopen();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY, CAPACITY], 'nothing is written a second time at the next reopen');
  assert.deepEqual(h.warnings, []);
});

test('a late held error from a replaced runtime does not meet the hold of the same id on the new coordinator', async (t) => {
  for (const late of [CAPACITY, 'A different failure']) {
    const h = await build(t);
    const [first] = h.bindings;
    stashErrorOn(first!.binding, OTHER, 1, CAPACITY);
    h.wiring.supply.held.held.release(OTHER, 1);
    await h.settle();
    await h.reopen();
    stashErrorOn(h.bindings[1]!.binding, SESSION, 1, CAPACITY);
    stashErrorOn(first!.binding, SESSION, 1, late);
    await h.settle();
    assert.deepEqual(messagesOf(h, SESSION), [late], 'the late error lands on its own');
    assert.deepEqual(h.surfaced, [], 'and is not surfaced on the current task');
    assert.equal(h.wiring.supply.held.pendingCount(), 1, 'the new hold keeps its error');
    h.wiring.supply.held.held.release(SESSION, 1);
    await h.settle();
    assert.deepEqual([...messagesOf(h, SESSION)].sort(), [late, CAPACITY].sort(), late);
    await h.queue.dispose();
  }
});

test('a late held error that arrives while Desktop holds the profile waits for the reopen, and an owner change drops it', async (t) => {
  const h = await build(t);
  const [first] = h.bindings;
  stashErrorOn(first!.binding, OTHER, 1, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 1);
  await h.settle();
  await h.reopen();
  h.queue.holdForDesktop('Desktop is using the profile');
  stashErrorOn(first!.binding, SESSION, 1, CAPACITY);
  first!.binding.recovery.held!.terminals.stash(SESSION, 2, { orcaTerminal: { report: 'old' }, groupTerminal: null });
  await h.queue.drainHistories();
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [], 'nothing is written while Desktop has the profile');
  assert.deepEqual(h.delivered, []);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY]);
  assert.deepEqual(h.delivered, [SESSION]);
  h.queue.holdForDesktop('Desktop is using the profile');
  stashErrorOn(first!.binding, SESSION, 3, 'Still failing');
  await h.wiring.beforeOwnerChange();
  stashErrorOn(first!.binding, SESSION, 4, 'Failing after the owner change');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), [CAPACITY], 'late arrivals of a closed era are never written');
  assert.deepEqual(h.warnings, ['provider group held error from a replaced runtime dropped', 'provider group held error from a replaced runtime dropped']);
});

test('while the owner is changing no late arrival is written, even from a runtime a reopen built in the meantime', async (t) => {
  const h = await build(t);
  await h.wiring.beforeOwnerChange();
  await h.reopen();
  const during = h.bindings[1]!;
  stashErrorOn(during.binding, OTHER, 1, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 1);
  await h.settle();
  await h.reopen();
  stashErrorOn(during.binding, SESSION, 1, 'Late while the owner changes');
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), []);
  assert.deepEqual(h.warnings, ['provider group held error from a replaced runtime dropped']);
  assert.equal(await h.wiring.afterOwnerReady(), true);
  const ready = h.bindings[2]!;
  stashErrorOn(ready.binding, OTHER, 2, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 2);
  await h.settle();
  await h.reopen();
  stashErrorOn(ready.binding, SESSION, 1, 'Late after the owner is ready');
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), ['Late after the owner is ready']);
});

test('a held error that arrives late from a replaced runtime after the database client changed is dropped and logged', async (t) => {
  const h = await build(t);
  const [first] = h.bindings;
  stashErrorOn(first!.binding, OTHER, 1, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 1);
  await h.settle();
  await h.reopen();
  h.reinstall();
  stashErrorOn(first!.binding, SESSION, 1, CAPACITY);
  await h.settle();
  assert.deepEqual(messagesOf(h, SESSION), []);
  assert.equal(h.wiring.supply.held.pendingCount(), 0);
  assert.deepEqual(h.warnings, ['provider group held error from a replaced runtime dropped']);
});

test('a worker report that arrives late from a replaced runtime is delivered once and is not seen by the new hold id', async (t) => {
  const h = await build(t);
  const [first] = h.bindings;
  stashErrorOn(first!.binding, OTHER, 1, CAPACITY);
  h.wiring.supply.held.held.release(OTHER, 1);
  await h.settle();
  await h.reopen();
  first!.binding.recovery.held!.terminals.stash(SESSION, 1, { orcaTerminal: { report: 'old' }, groupTerminal: null });
  assert.deepEqual(h.delivered, [SESSION]);
  assert.equal(h.wiring.supply.held.held.hasWorkerTerminal(SESSION, 1), false);
  h.bindings[1]!.binding.recovery.held!.terminals.stash(SESSION, 1, { orcaTerminal: { report: 'new' }, groupTerminal: null });
  assert.equal(h.wiring.supply.held.held.hasWorkerTerminal(SESSION, 1), true);
  await h.reopen();
  assert.deepEqual(h.delivered, [SESSION, SESSION], 'the new report is delivered at the next reopen, the old one is not delivered again');
});

test('a continuation settlement that arrives late from a replaced runtime leaves the continuation of the new coordinator pending', async (t) => {
  const h = await build(t);
  await h.reopen();
  h.wiring.supply.held.held.discard(SESSION, 1);
  h.bindings[0]!.binding.recovery.held!.settleContinuation(SESSION, false);
  assert.equal(h.wiring.supply.held.hasPendingContinuation(SESSION), true);
  h.bindings[1]!.binding.recovery.held!.settleContinuation(SESSION, false);
  assert.equal(h.wiring.supply.held.hasPendingContinuation(SESSION), false);
});

test('group switching answers only for the current coordinator: a replaced one gets no candidate and its usage-limit error is ignored', async (t) => {
  const h = await build(t, { group: true });
  const signals = { message: CAPACITY } as never;
  const [first] = h.bindings;
  assert.notEqual(first!.binding.providerGroupSwitchCandidate!(SESSION, signals, item('first')), null);
  const old = h.queue.orcaCoordinator();
  await h.reopen();
  assert.equal(depsOf(old).providerGroupSwitchCandidate!(SESSION, signals, item('late')), null, 'the replaced coordinator asks its own binding');
  assert.notEqual(depsOf(h.queue.orcaCoordinator()).providerGroupSwitchCandidate!(SESSION, signals, item('current')), null);
  h.executorCalls.length = 0;
  assert.equal(first!.binding.providerGroupSwitchCandidate!(SESSION, signals, item('late')), null);
  first!.binding.onUsageLimitedTurnError!(SESSION, signals, item('late'), 3);
  await flush();
  assert.deepEqual(h.executorCalls, []);
  const second = h.bindings[1]!.binding;
  assert.notEqual(second.providerGroupSwitchCandidate!(SESSION, signals, item('current')), null);
  assert.deepEqual(h.executorCalls, [`may ${SESSION}`]);
});

test('a user action from a runtime a hold replaced leaves the usage-limit wait restored on the rebuilt one', async (t) => {
  const h = await build(t);
  await h.restoreSaved(SESSION);
  await h.reopen();
  assert.equal(h.armed(), 1);
  const [old] = h.bindings;
  const current = h.bindings.at(-1)!;
  assert.notEqual(current, old);
  old!.binding.recovery.usage!.noteUserAction(SESSION);
  assert.equal(h.armed(), 1, 'the replaced runtime reaches nothing');
  current.binding.recovery.usage!.noteUserAction(SESSION);
  assert.equal(h.armed(), 0, 'the current runtime still ends the wait');
});

test('a message the user sends through the coordinator ends the usage-limit wait of that task', async (t) => {
  const h = await build(t);
  await h.restoreSaved(SESSION);
  await h.restoreSaved(OTHER);
  assert.equal(h.armed(), 2);
  const created = depsOf(h.queue.orcaCoordinator()).createUserMessage(SESSION,
    { role: 'user', content: 'never mind, try again', clientId: 'typed' } as never);
  assert.equal(h.armed(), 1, 'only the wait of the task the user wrote to is cleared');
  await created;
  await h.settle();
});

const scheduled = (clientId: string, runId: string) =>
  ({ ...item(clientId), origin: { kind: 'scheduler', runId, scheduleId: 'schedule-1' } }) as AgentInputQueuedMessage;

test('a scheduler run waiting on a usage-limit reset is cleared once, by the client the queue head or an automatic retry claimed', async (t) => {
  const h = await build(t);
  const registry = h.wiring.supply.scheduler;
  const deps = depsOf(h.queue.orcaCoordinator());
  registry.openUsageLimit(SESSION, 'run-1', 7, LIMIT);
  deps.onSchedulerQueueHeadRetryClaim!(SESSION, 'head', 'run-other');
  assert.equal(registry.get(SESSION)?.retryClientId, undefined, 'a claim for another run is ignored');
  deps.onSchedulerQueueHeadRetryClaim!(SESSION, 'head', 'run-1');
  assert.equal(registry.get(SESSION)?.retryClientId, 'head');
  await deps.onDispatchedUserTurn!(SESSION, scheduled('typed', 'run-1'), 1, undefined);
  assert.equal(registry.get(SESSION)?.runId, 'run-1', 'a different client dispatching leaves the run waiting');
  await deps.onDispatchedUserTurn!(SESSION, scheduled('head', 'run-1'), 1, 3);
  assert.equal(registry.get(SESSION)?.runId, 'run-1', 'a dispatch with a queue-head token does not settle a waiting run');
  await deps.onDispatchedUserTurn!(SESSION, scheduled('head', 'run-1'), 1, undefined);
  assert.equal(registry.get(SESSION), undefined, 'the claimed dispatch clears the run');
  registry.begin(SESSION, 'run-2', 4);
  await deps.onDispatchedUserTurn!(SESSION, scheduled('head', 'run-1'), 1, undefined);
  assert.equal(registry.get(SESSION)?.runId, 'run-2', 'a repeated dispatch does not clear the next run');
  registry.clear(SESSION, 'run-2');
  registry.openUsageLimit(SESSION, 'run-3', 8, LIMIT);
  deps.onUiRetry!(SESSION, 'auto', 'auto');
  assert.equal(registry.get(SESSION)?.retryClientId, 'auto');
  await deps.onDispatchedUserTurn!(SESSION, scheduled('auto', 'run-3'), 1, undefined);
  assert.equal(registry.get(SESSION), undefined, 'the automatic retry dispatch clears the run');
});

test('a manual retry still fails the waiting scheduler run and records no retry client', async (t) => {
  const h = await build(t);
  const registry = h.wiring.supply.scheduler;
  const deps = depsOf(h.queue.orcaCoordinator());
  const failures: Array<string | undefined> = [];
  registry.begin(SESSION, 'run-1', 2, LIMIT);
  registry.onAutoResumeFailed(SESSION, 'run-1', error => { failures.push(error); }, { start() {}, resume: () => true });
  deps.onUiRetry!(SESSION, 'manual', 'manual');
  assert.equal(failures.length, 1, 'the run fails once');
  assert.equal(registry.get(SESSION), undefined);
});

test('after a hold rebuilds the coordinator, the replaced binding neither claims, begins nor clears a scheduler run', async (t) => {
  const h = await build(t);
  const registry = h.wiring.supply.scheduler;
  const old = depsOf(h.queue.orcaCoordinator());
  const [first] = h.bindings;
  await h.reopen();
  registry.openUsageLimit(SESSION, 'run-1', 7, LIMIT);
  old.onSchedulerQueueHeadRetryClaim!(SESSION, 'late', 'run-1');
  old.onUiRetry!(SESSION, 'late', 'auto');
  assert.equal(registry.get(SESSION)?.retryClientId, undefined, 'the replaced coordinator records no retry client');
  first!.binding.recovery.scheduler!.begin(OTHER, 'run-old', 1);
  assert.equal(registry.get(OTHER), undefined, 'the replaced binding begins no run');
  first!.binding.recovery.scheduler!.clear!(SESSION, 'run-1');
  assert.equal(registry.get(SESSION)?.runId, 'run-1', 'the replaced binding clears nothing');
  const current = depsOf(h.queue.orcaCoordinator());
  current.onSchedulerQueueHeadRetryClaim!(SESSION, 'head', 'run-1');
  await old.onDispatchedUserTurn!(SESSION, scheduled('head', 'run-1'), 1, undefined);
  assert.equal(registry.get(SESSION)?.runId, 'run-1', 'a late dispatch on the replaced coordinator leaves the new claim');
  await current.onDispatchedUserTurn!(SESSION, scheduled('head', 'run-1'), 1, undefined);
  assert.equal(registry.get(SESSION), undefined);
});

const NETWORK = 'fetch failed: ECONNRESET';
const quietLog = { info() {}, warn() {} };

function manualClock(start: number) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    random: () => 0,
    setTimer(fn: () => void, delayMs: number) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, delayMs), fn });
      return id;
    },
    clearTimer(handle: unknown) { timers.delete(handle as number); },
    async advance(ms: number, settle: () => Promise<void>) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

async function networkBuild(t: TestContext, options: { network?: boolean } = {}) {
  const db = await ownerDatabase();
  const clock = manualClock(Date.now());
  const net = { online: false, probes: 0, rowFaults: 0, hardOffline: 0, localOffline: false, memory: false };
  const continued: Array<{ coordinator: unknown; sessionId: string }> = [];
  const warnings: string[] = [];
  const failed: string[] = [];
  const invalidated = new Set<() => void>();
  const stable = new Set<() => void>();
  const usageStore = createUsageLimitRecoveryStore({ filePath: () => path.join(db.root, 'waits.json'), scopeKey: activeOwnerScopeKey, log: quietLog });
  const networkFile = () => path.join(db.root, 'network', `${encodeURIComponent(activeOwnerScopeKey())}.json`);
  const networkStore = createNetworkRecoveryStore({ filePath: networkFile, scopeKey: activeOwnerScopeKey, log: quietLog });
  const start = () => {
    let queue!: ReturnType<typeof createInputQueue>;
    const views = new WeakMap<object, AgentInputCoordinator>();
    const view = (coordinator: AgentInputCoordinator) => {
      const known = views.get(coordinator);
      if (known) return known;
      const wrapped = new Proxy(coordinator, {
        get(target, key) {
          if (key === 'continueAfterNetworkRecovery') {
            return (...args: Parameters<AgentInputCoordinator['continueAfterNetworkRecovery']>) => {
              continued.push({ coordinator: wrapped, sessionId: args[0] });
              return target.continueAfterNetworkRecovery(...args);
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      views.set(coordinator, wrapped);
      return wrapped;
    };
    const bindings: Array<{ runtime: HostGroupRecoveryRuntime; binding: HostGroupRecoveryBinding }> = [];
    const wiring = createHostGroupRecoveryWiring({
      queue: () => ({ ...(queue as unknown as HostGroupRecoveryQueue), orcaCoordinator: () => view(queue.orcaCoordinator() as AgentInputCoordinator) }),
      usage: {
        now: clock.now, random: () => 0, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
        isEligible: async () => true, resolveResetAt: async () => clock.now() + 10_000, readRow: async () => ROW,
        isScheduleOriginCurrent: async () => true, store: usageStore, settleTerminalChildTaskFailure() {}, log: quietLog,
      },
      scheduler: { clearNetworkWait() {}, teardown() {}, failureDetail: message => message, log: { info() {} } },
      held: {
        surface() {}, settleFailure() {}, deliverTerminal() {},
        bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
        noteUserAction() {}, log: { info() {} },
      },
      evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
      turnEnd: { readMarker: async () => null, markEnded: async () => false },
      ...(options.network === false ? {} : { network: {
        store: () => networkStore,
        readRow: async (sessionId: string) => {
          if (net.rowFaults > 0) { net.rowFaults--; throw new Error('database is busy'); }
          return getSessionRowSnapshotStrict(sessionId);
        },
        isSharedTaskActive: () => false, goalOwnsProbe: async () => false, companionShadow: () => null, readCompanion: async () => null,
        probeUrl: () => 'https://probe.invalid',
        fetch: async () => { net.probes++; if (!net.online) throw new Error('offline'); return { status: 204 }; },
        userDataDir: () => db.profile,
        ownerScope: activeOwnerScopeKey,
        isBoundaryPending: () => false,
        onSessionInvalidated: (listener: () => void) => { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
        onSessionStable: (listener: () => void) => { stable.add(listener); return () => { stable.delete(listener); }; },
        noteHardOffline: () => { net.hardOffline++; if (net.memory) net.localOffline = true; },
        isLocallyOffline: () => net.localOffline,
        clock,
        log: (message: string) => { warnings.push(message); },
      } }),
      log: { warn: message => { warnings.push(message); } },
    });
    queue = createInputQueue({
      getMaker: () => null,
      hub: { publish() {} },
      getOwner: getCurrentDbClientSnapshot,
      persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
      ...wiring.inputQueueHooks,
      groupRecovery: {
        bindRuntime: (runtime: HostGroupRecoveryRuntime) => {
          const viewed = { ...runtime, coordinator: () => view(runtime.coordinator()) };
          const binding = wiring.bindRuntime(viewed);
          bindings.push({ runtime: viewed, binding });
          return binding;
        },
      },
    });
    const current = () => view(queue.orcaCoordinator() as AgentInputCoordinator);
    return { queue, wiring, bindings, current };
  };
  let app = start();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.wiring.beforeExit();
    await app.queue.dispose();
  };
  t.after(async () => {
    await stop();
    await usageStore.flush();
    await networkStore.flush();
    await db.close();
  });
  const settle = async () => {
    for (let turn = 0; turn < 6; turn += 1) {
      for (let tick = 0; tick < 10; tick += 1) await flush();
      await networkStore.flush();
    }
  };
  const usageCandidate = (sessionId = SESSION, origin?: AgentInputQueuedMessage['origin']) => {
    const coordinator = app.current();
    const snapshot = { ...savedWait(sessionId, clock.now()), item: { ...item(`input-${sessionId}`), ...(origin ? { origin } : {}) } };
    const token = coordinator.restoreUsageLimitRecovery(sessionId, snapshot, coordinator.getGeneration(sessionId));
    assert.notEqual(token, null);
    return token!;
  };
  const h = {
    get app() { return app; }, db, clock, net, continued, warnings, failed, invalidated, stable, networkStore, networkFile, settle,
    usageCandidate,
    toNetwork: async (sessionId = SESSION, signals: Record<string, unknown> = {}, pending?: SchedulerRecoveryPending) => {
      const token = usageCandidate(sessionId);
      const armed = await app.wiring.supply.usageWait.waitForReset(sessionId, { message: NETWORK, ...signals } as never, token, undefined, pending);
      await settle();
      return armed;
    },
    saved: (sessionId = SESSION) => networkStore.readAll().filter(wait => wait.sessionId === sessionId),
    advance: (ms: number) => clock.advance(ms, settle),
    online: async () => {
      net.online = true;
      if (net.memory) net.localOffline = false;
      app.wiring.network!.notifyConnectivityConfirmed();
      app.wiring.network!.notifyNetworkChanged();
      await clock.advance(5_000, settle);
    },
    reopen: async () => {
      app.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(await app.queue.releaseDesktopHold(), true);
      await settle();
    },
    restart: async () => {
      await stop();
      stopped = false;
      app = start();
      assert.equal(await app.wiring.restoreAll(), true);
      await settle();
    },
  };
  return h;
}

test('without network sources the coordinator gets no network callback and a network failure in a usage-limit wait is not promoted', async (t) => {
  const h = await networkBuild(t, { network: false });
  const [first] = h.app.bindings;
  assert.equal(first!.binding.onNetworkRecoverableError, undefined);
  assert.equal(first!.binding.onUserAction, undefined);
  assert.equal(first!.binding.onSessionClosed, undefined);
  assert.equal(depsOf(h.app.current()).onNetworkRecoverableError, undefined);
  assert.equal(h.app.wiring.network, null);
  assert.equal(await h.toNetwork(), false);
  assert.equal(h.app.current().hasNetworkRecoveryCandidate(SESSION), false, 'the candidate is not promoted');
  assert.equal(h.app.current().hasUsageLimitRecovery(SESSION), true, 'the usage-limit candidate is left as it was');
});

test('a network failure in a usage-limit wait waits for the network on the issuing coordinator and continues exactly once', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(SESSION, { isOffline: true }), true);
  assert.equal(h.net.hardOffline, 1, 'a hard-offline failure is remembered');
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), true);
  assert.equal(h.saved().length, 1, 'the wait is on disk before it counts');
  await h.advance(20_000);
  assert.ok(h.net.probes >= 1);
  assert.equal(h.continued.length, 0, 'nothing continues while offline');
  await h.online();
  assert.deepEqual(h.continued.map(entry => [entry.coordinator === h.app.current(), entry.sessionId]), [[true, SESSION]]);
  assert.equal(h.saved().length, 0, 'the saved wait is taken before continuing');
  h.app.wiring.network!.notifyNetworkChanged();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 1, 'repeated wake signals never continue twice');
});

test('a usage-limit failure that only counts as a network failure while offline is promoted only when the Host is locally offline', async (t) => {
  const h = await networkBuild(t);
  const unavailable = { message: 'Selected model is not available', code: 'MODEL_SELECTION_UNAVAILABLE' };
  assert.equal(await h.toNetwork(SESSION, unavailable), false);
  assert.equal(h.app.current().hasNetworkRecoveryCandidate(SESSION), false);
  h.net.localOffline = true;
  assert.equal(await h.toNetwork(OTHER, unavailable), true);
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), true);
});

test('a scheduler run whose usage-limit wait meets a network failure fails visibly once instead of waiting for the network', async (t) => {
  const h = await networkBuild(t);
  const token = h.usageCandidate(SESSION, { kind: 'scheduler', runId: 'run-1', scheduleId: 'schedule-1' } as never);
  const scheduler = h.app.wiring.supply.scheduler;
  const pending = scheduler.openUsageLimit(SESSION, 'run-1', token, LIMIT);
  const failures: Array<string | undefined> = [];
  scheduler.onAutoResumeFailed(SESSION, 'run-1', error => { failures.push(error); }, { start() {}, resume: () => true });
  assert.equal(await h.app.wiring.supply.usageWait.waitForReset(SESSION, { message: NETWORK } as never, token, undefined, pending), false);
  await h.settle();
  assert.deepEqual(failures, [LIMIT], 'the scheduler run fails once with its error');
  assert.equal(scheduler.get(SESSION), undefined);
  assert.equal(h.app.current().hasNetworkRecoveryCandidate(SESSION), false, 'the promoted token is cancelled on its coordinator');
  assert.deepEqual(h.saved(), [], 'no network wait is saved for the scheduler run');
  await h.online();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 0);
  assert.deepEqual(failures, [LIMIT]);
});

test('after a hold rebuilds the coordinator, a late network callback or promotion of the old one leaves the same-numbered wait of the new one alone', async (t) => {
  const h = await networkBuild(t);
  const old = h.app.current();
  const oldToken = old.promoteUsageLimitCandidateToNetworkRecovery(SESSION, h.usageCandidate(SESSION));
  assert.notEqual(oldToken, null);
  const late = h.app.wiring.supply.usageWait.waitForReset(OTHER, { message: NETWORK } as never, h.usageCandidate(OTHER));
  await h.reopen();
  assert.equal(await late, false, 'a promotion in flight across the hold is dropped');
  const current = h.app.current();
  assert.notEqual(current, old);
  assert.equal(await h.toNetwork(SESSION), true);
  assert.equal(current.hasNetworkRecoveryWait(SESSION, oldToken!), true, 'the rebuilt coordinator numbers its wait the same');
  const before = h.saved();
  assert.equal(before.length, 1);
  depsOf(old).onNetworkRecoverableError!(SESSION, { message: NETWORK }, item('late'), oldToken!);
  await h.settle();
  assert.equal(old.hasNetworkRecoveryCandidate(SESSION, oldToken!), false, 'the late callback only cancels its own token on the old coordinator');
  assert.equal(current.hasNetworkRecoveryWait(SESSION, oldToken!), true, 'the new wait with the same number is untouched');
  assert.deepEqual(h.saved(), before);
  assert.deepEqual(h.saved(OTHER), []);
  await h.online();
  assert.deepEqual(h.continued.map(entry => [entry.coordinator === current, entry.sessionId]), [[true, SESSION]]);
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 1);
});

test('a network wait across a profile hold is restored on the rebuilt coordinator and continues once', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(), true);
  const old = h.app.current();
  h.app.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(old.hasNetworkRecoveryWait(SESSION), false, 'the hold unloads the wait from the coordinator');
  assert.equal(h.saved().length, 1, 'and keeps it on disk');
  h.net.online = true;
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 0, 'nothing continues while Desktop holds the profile');
  assert.equal(await h.app.queue.releaseDesktopHold(), true);
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), true);
  await h.online();
  assert.deepEqual(h.continued.map(entry => [entry.coordinator === h.app.current(), entry.sessionId]), [[true, SESSION]]);
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 1);
});

test('a network wait whose turn Desktop already ran during a hold is not continued after the release or a restart', async (t) => {
  for (const desktopTook of [true, false]) {
    const h = await networkBuild(t);
    assert.equal(await h.toNetwork(), true);
    const [record] = h.saved();
    h.app.queue.holdForDesktop('Desktop is using the profile');
    if (desktopTook) {
      const desktop = createNetworkRecoveryStore({ filePath: h.networkFile, scopeKey: activeOwnerScopeKey, log: quietLog });
      assert.equal(await desktop.take(SESSION, record!.id), true);
    }
    h.db.openTurn(SESSION, h.clock.now() + 1);
    assert.equal(await h.app.queue.releaseDesktopHold(), true);
    await h.settle();
    await h.online();
    await h.advance(10 * 60_000);
    assert.equal(h.continued.length, 0, `desktop took the wait: ${desktopTook}`);
    assert.deepEqual(h.saved(), [], 'the stale wait is dropped, not continued');
    await h.restart();
    await h.online();
    assert.equal(h.continued.length, 0);
  }
});

test('an owner change suspends network recovery: the old owner keeps its saved wait, nothing continues and a new failure is refused', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(), true);
  const oldFile = h.networkFile();
  await h.app.wiring.beforeOwnerChange();
  switchOwner(t);
  const current = h.app.current();
  const refused = current.promoteUsageLimitCandidateToNetworkRecovery(OTHER, h.usageCandidate(OTHER));
  depsOf(current).onNetworkRecoverableError!(OTHER, { message: NETWORK, isOffline: true }, item('during'), refused!);
  await h.settle();
  assert.equal(h.net.hardOffline, 0, 'a hard-offline failure while the owner changes is not remembered');
  assert.equal(current.hasNetworkRecoveryCandidate(OTHER), false, 'a failure while the owner changes is cancelled on its coordinator');
  await h.online();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 0);
  assert.notEqual(JSON.parse(readFileSync(oldFile, 'utf8')).waits[SESSION], undefined, 'the old owner keeps its saved wait');
  assert.deepEqual(h.saved(OTHER), []);
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  await h.settle();
  assert.equal(h.continued.length, 0, 'the new owner does not continue the old owner wait');
  h.db.addSession('third-task');
  h.net.online = false;
  assert.equal(await h.toNetwork('third-task'), true, 'once the new owner is ready a new failure waits again, without a stable-session event');
  assert.equal(h.saved('third-task').length, 1);
  await h.restart();
  assert.equal(h.app.current().hasNetworkRecoveryWait('third-task'), true, 'the new owner restores its own saved wait');
  await h.online();
  assert.deepEqual(h.continued.map(entry => entry.sessionId), ['third-task']);
  await h.app.wiring.beforeOwnerChange();
  h.db.addSession('fourth-task');
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  h.net.online = false;
  assert.equal(await h.toNetwork('fourth-task'), true, 'a second owner round trip resumes it again');
});

test('a restore while the saved waits or the task row cannot be read keeps the wait, and a later restore continues it once', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(), true);
  const file = h.networkFile();
  const target = path.resolve(file);
  const stat = fs.statSync;
  let deniedReads = 0;
  const statMock = t.mock.method(fs, 'statSync', (...args: Parameters<typeof stat>) => {
    const [candidate] = args;
    if (typeof candidate === 'string' && path.resolve(candidate) === target) {
      deniedReads += 1;
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return stat(...args);
  });
  try {
    await h.restart();
  } finally {
    statMock.mock.restore();
  }
  assert.ok(deniedReads >= 1, 'the unreadable-store fault intercepted the saved waits read');
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), false, 'an unreadable store restores nothing');
  assert.equal(h.saved().length, 1, 'and is left as it was');
  h.net.rowFaults = 1;
  assert.equal(await h.app.wiring.restoreAll(), true);
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), false, 'a failed task read restores nothing');
  assert.equal(h.saved().length, 1, 'and deletes nothing');
  assert.equal(await h.app.wiring.restoreAll(), true);
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), true);
  await h.online();
  assert.equal(h.continued.length, 1);
  await h.restart();
  await h.online();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 1, 'a later restart does not continue it again');
});

test('after a restart the saved network wait is restored on the new coordinator and continues exactly once', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(), true);
  await h.restart();
  assert.deepEqual([h.invalidated.size, h.stable.size], [1, 1], 'exit closed the old assembly and its owner subscriptions');
  assert.equal(h.app.current().hasNetworkRecoveryWait(SESSION), true);
  assert.equal(await h.app.wiring.restoreAll(), true);
  await h.online();
  assert.deepEqual(h.continued.map(entry => [entry.coordinator === h.app.current(), entry.sessionId]), [[true, SESSION]]);
  assert.deepEqual(h.saved(), []);
  assert.equal(await h.app.wiring.restoreAll(), true);
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 1);
});

test('a user action, a projection without the candidate or a closed task on the current coordinator drops the network wait, and a replaced coordinator reaches nothing', async (t) => {
  const h = await networkBuild(t);
  const old = h.app.current();
  await h.reopen();
  const current = h.app.current();
  for (const sessionId of [SESSION, OTHER, 'third-task']) {
    if (sessionId === 'third-task') h.db.addSession(sessionId);
    assert.equal(await h.toNetwork(sessionId), true);
  }
  depsOf(old).onUserAction!(SESSION);
  await h.settle();
  assert.equal(h.saved(SESSION).length, 1, 'a user action on the replaced coordinator reaches nothing');
  depsOf(current).onUserAction!(SESSION);
  current.cancelNetworkRecoveryWait(OTHER);
  await h.app.queue.disposeSession('third-task');
  await h.settle();
  assert.deepEqual([h.saved(SESSION), h.saved(OTHER), h.saved('third-task')], [[], [], []]);
  await h.online();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 0);
});

test('an owner change and the restore after it run the network step even when the usage-limit wait fails, and throw every failure at the end', async (t) => {
  const h = await networkBuild(t);
  const { usageWait } = h.app.wiring.supply;
  const recovery = h.app.wiring.network!;
  const calls: string[] = [];
  const original = { flush: recovery.flush, resume: recovery.resume, usageFlush: usageWait.flush, usageRestore: usageWait.restoreAll };
  t.after(() => Object.assign(recovery, { flush: original.flush, resume: original.resume }));
  recovery.flush = async () => { calls.push('network flush'); return original.flush.call(recovery); };
  recovery.resume = async () => { calls.push('network resume'); return original.resume.call(recovery); };
  usageWait.flush = async () => { calls.push('usage flush'); throw new Error('usage flush failed'); };
  await assert.rejects(h.app.wiring.beforeOwnerChange(), /usage flush failed/);
  assert.deepEqual(calls, ['usage flush', 'network flush'], 'a failed usage-limit flush does not skip the network flush');
  usageWait.flush = original.usageFlush;
  usageWait.restoreAll = async () => { calls.push('usage restore'); throw new Error('usage restore failed'); };
  await assert.rejects(h.app.wiring.afterOwnerReady(), /usage restore failed/);
  assert.deepEqual(calls.slice(2), ['usage restore', 'network resume'], 'a failed usage-limit restore does not skip the network resume');
  usageWait.restoreAll = original.usageRestore;
  h.db.addSession('after-failure');
  const current = h.app.current();
  const token = current.promoteUsageLimitCandidateToNetworkRecovery('after-failure', h.usageCandidate('after-failure'));
  depsOf(current).onNetworkRecoverableError!('after-failure', { message: NETWORK }, item('after'), token!);
  await h.settle();
  assert.equal(h.saved('after-failure').length, 1, 'network recovery is live again although the usage-limit restore failed');

  calls.length = 0;
  usageWait.flush = async () => { calls.push('usage flush'); throw new Error('usage flush failed'); };
  recovery.flush = async () => { calls.push('network flush'); throw new Error('network flush failed'); };
  await assert.rejects(h.app.wiring.beforeOwnerChange(), (error: unknown) => error instanceof AggregateError
    && error.errors.map(entry => (entry as Error).message).join() === 'usage flush failed,network flush failed');
  usageWait.flush = original.usageFlush;
  recovery.flush = async () => { calls.push('network flush'); return original.flush.call(recovery); };
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  assert.deepEqual(calls, ['usage flush', 'network flush', 'network resume']);
  assert.equal(h.warnings.filter(message => /provider group flush step failed/.test(message)).length, 3, 'each failed step is logged');
});

test('a restore still waiting on the usage-limit waits when the next owner change begins leaves network recovery suspended', async (t) => {
  const h = await networkBuild(t);
  const { usageWait } = h.app.wiring.supply;
  const recovery = h.app.wiring.network!;
  const resumed: string[] = [];
  const original = { resume: recovery.resume, usageRestore: usageWait.restoreAll };
  t.after(() => { recovery.resume = original.resume; });
  recovery.resume = async () => { resumed.push('resume'); return original.resume.call(recovery); };
  await h.app.wiring.beforeOwnerChange();
  const gate = Promise.withResolvers<void>();
  usageWait.restoreAll = async () => { await gate.promise; return original.usageRestore.call(usageWait); };
  const restoring = h.app.wiring.afterOwnerReady();
  await h.settle();
  const changing = h.app.wiring.beforeOwnerChange();
  gate.resolve();
  assert.equal(await restoring, true);
  await changing;
  assert.deepEqual(resumed, [], 'the late restore does not undo the suspension of the newer owner change');
  usageWait.restoreAll = original.usageRestore;
  const current = h.app.current();
  h.db.addSession('during-change');
  const refused = current.promoteUsageLimitCandidateToNetworkRecovery('during-change', h.usageCandidate('during-change'));
  depsOf(current).onNetworkRecoverableError!('during-change', { message: NETWORK }, item('during'), refused!);
  await h.settle();
  assert.equal(current.hasNetworkRecoveryCandidate('during-change'), false, 'a failure during the newer owner change is still refused');
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  assert.deepEqual(resumed, ['resume']);
});

const HARD_OFFLINE = 'connect ENETUNREACH 203.0.113.1:443';
const OFFLINE_ONLY = { message: 'Selected model is not available', code: 'MODEL_SELECTION_UNAVAILABLE' };

test('a hard-offline failure that arrives during a hold or late from the coordinator it replaced is not remembered, so an unrelated failure on the rebuilt one does not wait for the network', async (t) => {
  const h = await networkBuild(t);
  h.net.memory = true;
  const old = h.app.current();
  const oldToken = old.promoteUsageLimitCandidateToNetworkRecovery(SESSION, h.usageCandidate(SESSION));
  assert.notEqual(oldToken, null);
  h.app.queue.holdForDesktop('Desktop is using the profile');
  depsOf(old).onNetworkRecoverableError!(SESSION, { message: HARD_OFFLINE }, item('held'), oldToken!);
  await h.settle();
  assert.equal(h.net.hardOffline, 0, 'a failure while Desktop holds the profile is not remembered');
  assert.equal(await h.app.queue.releaseDesktopHold(), true);
  await h.settle();
  const current = h.app.current();
  assert.notEqual(current, old);
  depsOf(old).onNetworkRecoverableError!(SESSION, { message: HARD_OFFLINE }, item('late'), oldToken!);
  await h.settle();
  assert.equal(h.net.hardOffline, 0, 'a late failure from the replaced coordinator is not remembered');
  assert.equal(h.net.localOffline, false);
  assert.equal(current.hasNetworkRecoveryWait(SESSION), false);
  assert.equal(await h.toNetwork(OTHER, OFFLINE_ONLY), false, 'an unrelated failure on the rebuilt coordinator is not taken for a network failure');
  assert.equal(current.hasNetworkRecoveryCandidate(OTHER), false);
  assert.deepEqual(h.saved(OTHER), []);
});

test('a hard-offline failure during an owner change, or late from the coordinator the change replaced, is not remembered for the new owner', async (t) => {
  const h = await networkBuild(t);
  h.net.memory = true;
  const before = h.app.current();
  const token = before.promoteUsageLimitCandidateToNetworkRecovery(SESSION, h.usageCandidate(SESSION));
  assert.notEqual(token, null);
  await h.app.wiring.beforeOwnerChange();
  switchOwner(t);
  depsOf(before).onNetworkRecoverableError!(SESSION, { message: HARD_OFFLINE }, item('during'), token!);
  await h.settle();
  assert.equal(h.net.hardOffline, 0, 'a failure while the owner changes is not remembered');
  await h.reopen();
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  await h.settle();
  const current = h.app.current();
  assert.notEqual(current, before);
  depsOf(before).onNetworkRecoverableError!(SESSION, { message: HARD_OFFLINE }, item('late'), token!);
  await h.settle();
  assert.equal(h.net.hardOffline, 0, 'a late failure from the coordinator of the old owner is not remembered');
  assert.equal(h.net.localOffline, false);
  h.db.addSession('new-owner-task');
  assert.equal(await h.toNetwork('new-owner-task', OFFLINE_ONLY), false, 'an unrelated failure for the new owner is not taken for a network failure');
  assert.deepEqual(h.saved('new-owner-task'), []);
});

test('a hard-offline failure on the current coordinator is still remembered, and its wait continues exactly once', async (t) => {
  const h = await networkBuild(t);
  h.net.memory = true;
  await h.reopen();
  const current = h.app.current();
  const token = current.promoteUsageLimitCandidateToNetworkRecovery(SESSION, h.usageCandidate(SESSION));
  assert.notEqual(token, null);
  depsOf(current).onNetworkRecoverableError!(SESSION, { message: HARD_OFFLINE }, item('current'), token!);
  await h.settle();
  assert.equal(h.net.hardOffline, 1, 'the current coordinator remembers a hard-offline failure');
  assert.equal(current.hasNetworkRecoveryWait(SESSION), true);
  assert.equal(h.saved().length, 1);
  assert.equal(await h.toNetwork(OTHER, OFFLINE_ONLY), true, 'while offline, an offline-only failure waits for the network too');
  await h.advance(20_000);
  assert.equal(h.continued.length, 0, 'nothing continues while offline');
  await h.online();
  assert.deepEqual(h.continued.map(entry => [entry.coordinator === current, entry.sessionId]).sort(), [[true, SESSION], [true, OTHER]]);
  h.app.wiring.network!.notifyNetworkChanged();
  await h.advance(10 * 60_000);
  assert.equal(h.continued.length, 2, 'repeated wake signals never continue twice');
});

test('a profile reopen while the owner is changing keeps network recovery suspended until the new owner is ready', async (t) => {
  const h = await networkBuild(t);
  await h.app.wiring.beforeOwnerChange();
  await h.reopen();
  const current = h.app.current();
  h.db.addSession('reopened-task');
  const token = current.promoteUsageLimitCandidateToNetworkRecovery('reopened-task', h.usageCandidate('reopened-task'));
  assert.notEqual(token, null);
  depsOf(current).onNetworkRecoverableError!('reopened-task', { message: NETWORK }, item('reopened'), token!);
  await h.settle();
  assert.equal(current.hasNetworkRecoveryCandidate('reopened-task'), false, 'a failure after the reopen is still refused while the owner changes');
  assert.deepEqual(h.saved('reopened-task'), []);
  assert.equal(await h.toNetwork('reopened-usage', { isOffline: true }), false, 'a usage-limit wait restored by the reopen does not wait for the network either');
  assert.equal(h.net.hardOffline, 0, 'nor does it remember a hard-offline failure while the owner changes');
  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  await h.settle();
  h.db.addSession('ready-task');
  assert.equal(await h.toNetwork('ready-task'), true, 'once the new owner is ready a new failure waits again');
});

test('a profile reopen while the owner is changing keeps usage-limit waits suspended and intact until the new owner is ready', async (t) => {
  const h = await build(t);
  await h.store.save(savedWait(SESSION, h.clock.now), () => true);
  await h.wiring.beforeOwnerChange();
  await h.reopen();
  assert.equal(h.armed(), 0, 'profile reopen during owner change must not arm usage-limit waits');
  assert.deepEqual(h.store.readAll().map(record => record.sessionId), [SESSION], 'saved waits stay intact instead of being deleted while owner is changing');
  assert.equal(await h.wiring.afterOwnerReady(), true);
  await flush();
  assert.equal(h.armed(), 1, 'afterOwnerReady restores the saved usage-limit wait once');
});

test('a binding from a closed era is no longer live once beforeOwnerChange closes the era', async (t) => {
  const h = await build(t);
  const oldBinding = h.bindings[0]!.binding;
  await h.wiring.beforeOwnerChange();
  oldBinding.recovery.held!.errors.stash(SESSION, 1, { message: CAPACITY });
  assert.equal(h.wiring.supply.held.pendingCount(), 0, 'closed-era stash must not enter the held store');
  oldBinding.recovery.scheduler!.begin(SESSION, 'run-old', 1);
  assert.equal(h.wiring.supply.scheduler.get(SESSION), undefined, 'closed-era scheduler begin must not register');
  assert.deepEqual(h.errorRows(), [], 'closed-era stash must not persist under the closed era');
});

test('turn progress from a runtime a hold replaced leaves the rebuilt usage wait untouched', async (t) => {
  const h = await build(t);
  await h.restoreSaved(SESSION);
  await h.reopen();
  const [old] = h.bindings;
  const current = h.bindings.at(-1)!;
  assert.notEqual(current, old);
  const progress = t.mock.method(h.wiring.supply.usageWait.usage, 'noteProgress');
  old!.binding.recovery.usage!.noteProgress!(SESSION);
  assert.equal(progress.mock.callCount(), 0, 'the replaced runtime must not call noteProgress');
  current.binding.recovery.usage!.noteProgress!(SESSION);
  assert.equal(progress.mock.callCount(), 1, 'the current runtime still calls noteProgress');
});

test('held turn end preserves the newer note isCurrent on out-of-order landing and skips reading when stale', async () => {
  let pending = true;
  let reads = 0;
  let ended = 0;
  const turnEnd = createHostHeldTurnEnd({
    coordinator: () => ({
      hasActiveDispatchedTurn: () => false,
      isExecutionPaused: () => false,
      isAutoResumePending: () => pending,
      isAutoResumeDeferred: () => false,
      hasQueuedInMemoryAutoResume: () => false,
      getProviderGroupSwitchHoldId: () => null,
    }),
    hasPendingContinuation: () => false,
    ownerKey: () => 'owner-a',
    readMarker: async () => {
      reads++;
      return { activeTurnStartedAt: 150, lastTurnEndedAt: null };
    },
    markEnded: async (_sessionId, _endedAt, assertCurrent) => {
      assertCurrent();
      ended++;
    },
    log: { warn() {} },
  });
  const earlier = Promise.withResolvers<boolean>();
  const later = Promise.withResolvers<boolean>();
  turnEnd.noteLanded(SESSION, earlier.promise, 100, () => true);
  turnEnd.noteLanded(SESSION, later.promise, 200, () => false);
  later.resolve(true);
  await flush();
  earlier.resolve(true);
  await flush();
  pending = false;
  turnEnd.reconcile(SESSION);
  await turnEnd.drain();
  assert.equal(reads, 0, 'stale prior note must skip reading the marker');
  assert.equal(ended, 0, 'earlier out-of-order landing must not override prior isCurrent and close the marker');
});

test('owned interrupted-turn scheduler runs settle once even when beforeOwnerChange or beforeExit closes the era before runtime stop, while profile hold still fences replaced runtimes', async (t) => {
  const makeAutoResume = (binding: HostGroupRecoveryBinding, coordinator: () => AgentInputCoordinator, isCurrent: () => boolean) =>
    createHostAutoResume({
      userDataDir: () => path.join(tmpdir(), 'cindy-wiring-scheduler-test'),
      coordinator,
      history: () => ({
        onTurnErrorEvent() {},
        markAutoResumeOutcome: async () => true,
        saveTurnStartedAtForDeferred() {},
        getLastAssistantTranscriptUuid: () => undefined,
        getSessionDbAgentKind: () => undefined,
        enqueueDurableWrite: async (_label, fn) => fn(undefined as never),
      }),
      getSession: () => null,
      createDbMessage: (async () => ({})) as never,
      rearmScheduledModelPreparation: (() => {}) as never,
      isCurrent,
      isProfileHeld: () => false,
      recovery: binding.recovery,
      log: { debug() {}, info() {}, warn() {} },
    });

  {
    const h = await build(t);
    const [bound] = h.bindings;
    const autoResume = makeAutoResume(bound!.binding, () => bound!.runtime.coordinator(), () => true);
    const failures: Array<string | undefined> = [];
    const usageFailures: Array<string | undefined> = [];
    autoResume.schedulerAutoResume.onFailed(SESSION, 'run-owner', error => { failures.push(error); });
    autoResume.schedulerAutoResume.onFailed(OTHER, 'run-usage', error => { usageFailures.push(error); });
    autoResume.schedulerAutoResume.begin(SESSION, 'run-owner', 1, 'interrupted before owner change');
    h.wiring.supply.scheduler.openUsageLimit(OTHER, 'run-usage', 77, 'quota');

    await h.wiring.beforeOwnerChange();
    h.queue.beginStop();
    autoResume.disposeOwnedSchedulerRuns();
    await h.queue.dispose();

    assert.deepEqual(failures, ['interrupted before owner change'], 'beforeOwnerChange must settle owned interrupted-turn scheduler run once before era closes');
    assert.equal(h.wiring.supply.scheduler.get(SESSION), undefined, 'settled interrupted run must not leak across owner change');
    assert.equal(h.wiring.supply.scheduler.get(OTHER)?.usageLimitToken, 77, 'usage-limit wait on another session stays intact');
    assert.deepEqual(usageFailures, [], 'usage-limit wait must not receive interrupted-turn failure');
  }

  {
    const h = await build(t);
    const [bound] = h.bindings;
    const autoResume = makeAutoResume(bound!.binding, () => bound!.runtime.coordinator(), () => true);
    const failures: Array<string | undefined> = [];
    const usageFailures: Array<string | undefined> = [];
    autoResume.schedulerAutoResume.onFailed(SESSION, 'run-exit', error => { failures.push(error); });
    autoResume.schedulerAutoResume.onFailed(OTHER, 'run-usage-exit', error => { usageFailures.push(error); });
    autoResume.schedulerAutoResume.begin(SESSION, 'run-exit', 1, 'interrupted before exit');
    h.wiring.supply.scheduler.openUsageLimit(OTHER, 'run-usage-exit', 88, 'quota');

    await h.wiring.beforeExit();
    h.queue.beginStop();
    autoResume.disposeOwnedSchedulerRuns();
    await h.queue.dispose();

    assert.deepEqual(failures, ['interrupted before exit'], 'beforeExit must settle owned interrupted-turn scheduler run once before disposing supply');
    assert.deepEqual(usageFailures, [], 'beforeExit must not fail usage-limit wait as interrupted');
  }

  {
    const h = await build(t);
    const [bound] = h.bindings;
    const autoResume = makeAutoResume(bound!.binding, () => bound!.runtime.coordinator(), () => true);
    const failures: Array<string | undefined> = [];
    autoResume.schedulerAutoResume.onFailed(SESSION, 'run-stop-first', error => { failures.push(error); });
    autoResume.schedulerAutoResume.begin(SESSION, 'run-stop-first', 1, 'interrupted before stop');

    autoResume.disposeOwnedSchedulerRuns();
    h.queue.beginStop();
    await h.wiring.beforeOwnerChange();
    await h.queue.dispose();

    assert.deepEqual(failures, ['interrupted before stop'], 'stop-first order also settles owned interrupted-turn scheduler run exactly once');
    assert.equal(h.wiring.supply.scheduler.get(SESSION), undefined);
  }

  {
    const h = await build(t);
    const [first] = h.bindings;
    const autoResume1 = makeAutoResume(first!.binding, () => first!.runtime.coordinator(), () => true);
    const holdFailures: Array<string | undefined> = [];
    autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-hold', error => { holdFailures.push(error); });
    autoResume1.schedulerAutoResume.begin(SESSION, 'run-hold', 1, 'interrupted before hold');

    h.queue.holdForDesktop('Desktop is using the profile');
    autoResume1.disposeOwnedSchedulerRuns();
    assert.equal(await h.queue.releaseDesktopHold(), true);
    assert.deepEqual(holdFailures, ['interrupted before hold'], 'profile hold disposal settles owned interrupted run once while still live');
    assert.equal(h.wiring.supply.scheduler.get(SESSION), undefined);

    const rebuilt = h.bindings.at(-1)!;
    assert.notEqual(rebuilt, first);
    const autoResume2 = makeAutoResume(rebuilt.binding, () => rebuilt.runtime.coordinator(), () => true);
    const postHoldFailures: Array<string | undefined> = [];
    autoResume2.schedulerAutoResume.onFailed(SESSION, 'run-post-hold', error => { postHoldFailures.push(error); });
    autoResume2.schedulerAutoResume.begin(SESSION, 'run-post-hold', 1, 'fresh post-hold');

    autoResume1.schedulerAutoResume.fail(SESSION, 1);
    first!.binding.recovery.scheduler!.notifyFailed(SESSION, 'run-post-hold', 1);
    assert.deepEqual(holdFailures, ['interrupted before hold'], 'old run never settles twice');
    assert.deepEqual(postHoldFailures, [], 'replaced runtime stays fenced from post-hold run with same attempt token');
    assert.equal(h.wiring.supply.scheduler.get(SESSION)?.runId, 'run-post-hold');
  }
});

test('scheduler runs never hold a persistent networkRecoveryToken on Host, and settle visibly even when beforeOwnerChange or beforeExit races with promotion', async (t) => {
  for (const boundary of ['none', 'owner-change', 'exit'] as const) {
    const h = await networkBuild(t);
    const current = h.app.current();
    const scheduler = h.app.wiring.supply.scheduler;
    const directToken = current.promoteUsageLimitCandidateToNetworkRecovery(
      OTHER,
      h.usageCandidate(OTHER, { kind: 'scheduler', runId: 'run-direct', scheduleId: 'schedule-direct' } as never),
    );
    assert.notEqual(directToken, null);
    depsOf(current).onNetworkRecoverableError!(
      OTHER,
      { message: NETWORK },
      { ...item('direct-net'), origin: { kind: 'scheduler', runId: 'run-direct', scheduleId: 'schedule-direct' } as never },
      directToken!,
    );
    await h.settle();
    assert.equal(current.hasNetworkRecoveryWait(OTHER), false, 'direct scheduler network failure never arms a network wait');
    assert.deepEqual(h.saved(OTHER), [], 'direct scheduler network failure never persists to networkRecoveryStore');
    assert.equal(scheduler.get(OTHER)?.networkRecoveryToken, undefined, 'direct scheduler network failure leaves no networkRecoveryToken');

    const usageToken = h.usageCandidate(SESSION, { kind: 'scheduler', runId: `run-${boundary}`, scheduleId: 'schedule-1' } as never);
    const pending = scheduler.openUsageLimit(SESSION, `run-${boundary}`, usageToken, LIMIT);
    const failures: Array<string | undefined> = [];
    scheduler.onAutoResumeFailed(SESSION, `run-${boundary}`, error => { failures.push(error); }, { start() {}, resume: () => true });
    const promoting = h.app.wiring.supply.usageWait.waitForReset(SESSION, { message: NETWORK } as never, usageToken, undefined, pending);
    if (boundary === 'owner-change') await h.app.wiring.beforeOwnerChange();
    else if (boundary === 'exit') await h.app.wiring.beforeExit();
    assert.equal(await promoting, false, `boundary=${boundary}: scheduler promotion must not arm a network wait`);
    await h.settle();
    assert.deepEqual(failures, [LIMIT], `boundary=${boundary}: scheduler run fails visibly once`);
    assert.equal(scheduler.get(SESSION), undefined, `boundary=${boundary}: no pending networkRecoveryToken remains in registry`);
    assert.deepEqual(h.saved(SESSION), [], `boundary=${boundary}: nothing is persisted to networkRecoveryStore for a scheduler run`);
  }
});

test('restoreAll refuses while ownerChanging is true, and afterOwnerReady restores both usage-limit and network waits', async (t) => {
  const h = await networkBuild(t);
  const usageToken = h.usageCandidate(SESSION);
  assert.equal(
    await h.app.wiring.supply.usageWait.waitForReset(
      SESSION,
      { isUsageLimit: true, isFiveHourLimit: true, message: LIMIT } as never,
      usageToken,
    ),
    true,
  );
  assert.equal(await h.toNetwork(OTHER), true);
  await h.settle();
  assert.equal(h.app.current().hasUsageLimitRecovery(SESSION), true);
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), true);

  await h.app.wiring.beforeOwnerChange();
  assert.equal(h.app.current().hasUsageLimitRecovery(SESSION), false);
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), false);

  const restoredWhileChanging = await h.app.wiring.restoreAll();
  await h.settle();
  assert.equal(restoredWhileChanging, false, 'restoreAll must refuse while ownerChanging is true');
  assert.equal(h.app.current().hasUsageLimitRecovery(SESSION), false, 'restoreAll during ownerChanging must not restore usage-limit waits');
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), false, 'restoreAll during ownerChanging must not resume network waits');

  assert.equal(await h.app.wiring.afterOwnerReady(), true, 'afterOwnerReady clears ownerChanging and restores waits');
  await h.settle();
  assert.equal(h.app.current().hasUsageLimitRecovery(SESSION), true, 'afterOwnerReady restores usage-limit wait');
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), true, 'afterOwnerReady resumes network wait');
});

test('premature onSessionStable while ownerChanging is true does not resume network waits before afterOwnerReady', async (t) => {
  const h = await networkBuild(t);
  assert.equal(await h.toNetwork(OTHER), true);
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), true);

  await h.app.wiring.beforeOwnerChange();
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), false);

  for (const listener of h.stable) listener();
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), false, 'premature onSessionStable during ownerChanging must not resume network waits');

  assert.equal(await h.app.wiring.afterOwnerReady(), true);
  await h.settle();
  assert.equal(h.app.current().hasNetworkRecoveryWait(OTHER), true, 'afterOwnerReady resumes network wait');
});
