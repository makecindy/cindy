import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { REMOTE_RUN_ENDED_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { NETWORK_RECOVERY_MAX_WAIT_MS } from '../../../desktop/src/main/maker-ipc/networkRecoveryAutoResume.js';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostNetworkRecovery, savedWaitRoute, type HostNetworkRecovery } from './hostNetworkRecoveryCore.js';

const SID = 'session-1';
const quiet = { info() {}, warn() {} };
const NETWORK_ERROR = 'fetch failed: ECONNRESET';

function item(clientId: string, text: string): AgentInputQueuedMessage {
  return {
    clientId, text, persistedContent: text, model: 'gpt-5', effort: 'medium', permissionMode: 'default',
    workingDir: '/project', chatMessage: { role: 'user', content: text, clientId },
    createOpts: { agentKind: 'codex', model: 'gpt-5', workingDir: '/project' },
  };
}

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
    pending: () => timers.size,
    async advance(ms: number, settle: () => Promise<void>) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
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

async function fixture(t: TestContext, options: { wireProjection?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-network-recovery-')));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: root, ownerId: 'owner', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  clearCurrentDbClient();
  setCurrentDbClient(client, 'owner');
  const clock = manualClock(1_000_000);
  const waitsFile = (scope: string) => path.join(root, scope, 'network-waits.json');
  const ownerStore = createNetworkRecoveryStore({ filePath: () => waitsFile('owner'), scopeKey: () => 'owner', log: quiet });
  const store = createNetworkRecoveryStore({
    filePath: () => waitsFile(state.scope ?? 'none'), scopeKey: () => state.scope ?? 'none', log: quiet,
  });
  const state = {
    scope: 'owner' as string | null, held: false, online: false, probes: 0, sent: [] as string[], running: false,
    autoResume: true, recovery: null as HostNetworkRecovery | null, failSends: 0, eligibilityFault: null as null | 'throw' | 'reject', duringGoalProbe: null as null | (() => void), goalGate: null as Promise<void> | null, goalRejectAfterTicks: [] as number[],
    persistBeforeFailure: false, duringRowRead: null as null | (() => void | 'missing'),
  };
  client.drizzle.insert(sessions).values({
    id: SID, source: 'desktop', status: 'active', title: SID, workingDir: '/project', agentKind: 'codex', model: 'gpt-5',
    createdAt: 1, updatedAt: 1,
  }).run();

  const coordinator = (): AgentInputCoordinator => {
    const created: AgentInputCoordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    emitProjection: projection => { if (options.wireProjection !== false) state.recovery?.noteProjection(projection.sessionId); },
    isTurnRunning: () => state.running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex' as const,
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async (sessionId: string) => {
      client.drizzle.update(sessions).set({ userSendAt: clock.now() }).where(eq(sessions.id, sessionId)).run();
    },
    sendToAgent: async (sessionId, wire, _create, sendOpts) => {
      state.sent.push(JSON.stringify(wire));
      client.drizzle.update(sessions).set({ activeTurnStartedAt: clock.now() }).where(eq(sessions.id, sessionId)).run();
      const persist = sendOpts.persistUserMessage as { clientId?: string; onPersisting?: () => void; onPersisted?: () => unknown } | undefined;
      if (state.failSends > 0) {
        state.failSends--;
        if (state.persistBeforeFailure && persist?.clientId) {
          client.drizzle.insert(messages).values({
            id: `persisted-${persist.clientId}`, clientId: persist.clientId, sessionId, role: 'user', content: 'persisted before the failure', createdAt: clock.now(),
          }).run();
        }
        throw new Error(NETWORK_ERROR);
      }
      persist?.onPersisting?.();
      await persist?.onPersisted?.();
      state.running = true;
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    steerToAgent: async () => {},
    abortSession: async () => {},
    onUserAction: id => state.recovery?.noteUserAction(id),
    hasAssistantProgressAfter: async () => false,
    onNetworkRecoverableError: (...args) => state.recovery?.networkRecoverableErrorFor(created)(...args),
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: sessionId => loadAgentInputQueueSnapshotState(sessionId),
    getPersistedClientIds: getPersistedInputClientIds,
    });
    return created;
  };
  let live = coordinator();
  const settle = async () => {
    for (let turn = 0; turn < 6; turn += 1) {
      for (let tick = 0; tick < 10; tick += 1) await new Promise(resolve => setImmediate(resolve));
      await store.flush();
    }
  };
  const recovery = () => createHostNetworkRecovery({
    coordinator: () => live,
    store: () => store,
    scope: () => state.scope,
    held: () => state.held,
    readRow: async (sessionId: string) => {
      const hook = state.duringRowRead;
      if (hook) {
        state.duringRowRead = null;
        if (hook() === 'missing') return null;
      }
      return getSessionRowSnapshotStrict(sessionId);
    },
    autoResumeEnabled: () => state.autoResume,
    isSharedTaskActive: () => {
      if (state.eligibilityFault === 'throw') throw new Error('database is closed');
      return false;
    },
    goalOwnsProbe: async () => {
      if (state.eligibilityFault === 'reject') throw new Error('goal store unavailable');
      const rejectAfterTicks = state.goalRejectAfterTicks.shift();
      const gate = state.goalGate;
      if (gate) await gate;
      if (rejectAfterTicks !== undefined) {
        for (let tick = 0; tick < rejectAfterTicks; tick += 1) await Promise.resolve();
        throw new Error('goal store unavailable');
      }
      state.duringGoalProbe?.();
      return false;
    },
    companionShadow: () => null,
    readCompanion: async () => null,
    probeConnectivity: async () => { state.probes++; return state.online; },
    clock,
    newId: () => `wait-${state.probes}-${clock.now()}`,
    log() {},
  });
  state.recovery = recovery();
  t.after(async () => {
    state.recovery?.dispose();
    await store.flush();
    clearCurrentDbClient();
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    state, liveStore: store, store: ownerStore, clock, settle, waitsFile: waitsFile('owner'), scopeFile: waitsFile,
    get coordinator() { return live; },
    rebuild() { live = coordinator(); return live; },
    async send(text = 'build the report') {
      live.enqueue(SID, item(`input-${state.sent.length}`, text), { manualUiSend: true });
      await settle();
    },
    async dropSend(text = 'build the report') {
      state.failSends = 1;
      live.enqueue(SID, item(`input-${state.sent.length}`, text), { manualUiSend: true });
      await settle();
    },
    async fail(message: string, signals: Record<string, unknown> = {}) {
      live.onTurnEvent(SID, 'error', message, signals);
      state.running = false;
      live.onTurnEvent(SID, 'done');
      await settle();
    },
    async restart() {
      state.recovery?.dispose();
      await store.flush();
      state.running = false;
      live = coordinator();
      state.recovery = recovery();
      await state.recovery.restore();
      await settle();
    },
    advance: (ms: number) => clock.advance(ms, settle),
    saved: () => ownerStore.readAll().filter(wait => wait.sessionId === SID),
    waiting: () => live.hasNetworkRecoveryWait(SID),
  };
}

test('a dropped network turn waits, probes with backoff while offline and continues exactly once when the network returns', async t => {
  const f = await fixture(t);
  await f.dropSend();
  assert.equal(f.state.sent.length, 1);
  assert.equal(f.waiting(), true, 'the coordinator holds a network recovery wait');
  assert.equal(f.saved().length, 1, 'the wait is on disk before it counts, so startup resume skips this session');
  assert.equal(f.store.blocksStartupQueueResume(SID), true);

  await f.advance(20_000);
  assert.ok(f.state.probes >= 1, 'offline probing started');
  assert.equal(f.state.sent.length, 1, 'nothing is resent while offline');

  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(5_000);
  assert.equal(f.state.sent.length, 2, 'one continuation after the network returns');
  assert.equal(f.saved().length, 0, 'the saved wait is taken before continuing');
  assert.equal(f.state.recovery!.hasSavedOrActiveWait(SID), false);

  f.state.recovery!.notifyNetworkChanged();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 2, 'repeated wake signals never continue twice');
});

test('after a restart the saved wait is restored and continues once, and a second restore does not resend', async t => {
  const f = await fixture(t);
  await f.dropSend();
  assert.equal(f.saved().length, 1);

  await f.restart();
  assert.equal(f.waiting(), true, 'the new coordinator holds the restored wait');
  assert.equal(f.store.blocksStartupQueueResume(SID), true, 'startup resume still sees the wait and stays out');
  await f.state.recovery!.restore();

  f.state.online = true;
  await f.advance(5_000);
  assert.equal(f.state.sent.length, 2, 'exactly one continuation after the restart');
  assert.equal(f.saved().length, 0);
  await f.state.recovery!.restore();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 2);
});

for (const wireProjection of [true, false]) test(`a manual send during the wait cancels the automatic continuation and only the user message goes out (projection hook ${wireProjection ? 'wired' : 'absent'})`, async t => {
  const f = await fixture(t, { wireProjection });
  await f.dropSend();
  assert.equal(f.saved().length, 1);

  await f.send('actually, do this instead');
  assert.equal(f.saved().length, 0, 'the user action drops the saved wait');
  assert.equal(f.state.recovery!.hasSavedOrActiveWait(SID), false);
  const sentAfterManual = f.state.sent.length;
  assert.ok(f.state.sent.at(-1)!.includes('actually, do this instead'));

  f.state.online = true;
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, sentAfterManual, 'no automatic continuation follows the manual send');
});

test('an owner switch suspends the wait without continuing the old owner session, and refuses new waits until resumed', async t => {
  const f = await fixture(t);
  await f.dropSend();
  assert.equal(f.saved().length, 1);

  f.state.scope = 'owner-2';
  f.state.online = true;
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(5_000);
  assert.equal(f.state.sent.length, 1, 'a scope change seen before the suspend never continues');
  assert.equal(f.waiting(), true, 'the old owner wait is left for the suspend, not cancelled as an error');
  f.state.recovery!.suspend();
  assert.equal(f.waiting(), false, 'the coordinator wait is unloaded');
  assert.equal(f.saved().length, 1, 'the saved wait stays for the original owner');
  assert.equal(await f.state.recovery!.onRecoverableError(SID, { message: NETWORK_ERROR }, 99, f.coordinator), false,
    'the D2 entry refuses while suspended');

  f.state.online = true;
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'the old owner session is never continued');
  await f.state.recovery!.resume();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'resuming under another owner does not pick up the old wait');
});

test('a hold pauses the wait, nothing runs or writes while held, and release judges the saved wait again', async t => {
  const f = await fixture(t);
  await f.dropSend();
  const before = fs.readFileSync(f.waitsFile, 'utf8');

  f.state.held = true;
  f.state.recovery!.suspend();
  f.state.online = true;
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'no continuation while held');
  assert.equal(f.saved().length, 1, 'the saved wait survives the hold');
  f.state.recovery!.noteUserAction(SID);
  assert.equal(fs.readFileSync(f.waitsFile, 'utf8'), before, 'the waits file is not written while held');

  f.state.held = false;
  await f.state.recovery!.resume();
  assert.equal(f.waiting(), true, 'release restores the wait from disk');
  await f.advance(5_000);
  assert.equal(f.state.sent.length, 2, 'one continuation after the hold is released');
  assert.equal(f.saved().length, 0);
});

test('a remote turn that already ended is not resent: no wait is saved and the error stays visible', async t => {
  const f = await fixture(t);
  await f.send();
  await f.fail('remote run ended', { reason: REMOTE_RUN_ENDED_REASON });
  assert.equal(f.saved().length, 0);
  assert.equal(f.waiting(), false);
  assert.ok(f.coordinator.getProjection(SID).error, 'the error is shown');
  f.state.online = true;
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1);
});

for (const wireProjection of [true, false]) test(`after the maximum wait the recovery stops, drops the saved wait and leaves the error visible (projection hook ${wireProjection ? 'wired' : 'absent'})`, async t => {
  const f = await fixture(t, { wireProjection });
  await f.dropSend();
  assert.equal(f.saved().length, 1);

  await f.advance(NETWORK_RECOVERY_MAX_WAIT_MS + 10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'never resent while offline');
  assert.equal(f.waiting(), false, 'the wait ended');
  assert.equal(f.saved().length, 0, 'the saved wait is removed');
  const projection = f.coordinator.getProjection(SID);
  assert.ok(projection.error, 'the original error is shown');
  assert.equal(projection.networkRecoveryWait ?? null, null);
  assert.equal(f.clock.pending(), 0, 'no probe timer remains');
});

for (const order of ['close-then-coordinator', 'coordinator-then-close'] as const) test(`closing the session drops the saved wait so a later restart does not continue a closed turn (${order})`, async t => {
  const f = await fixture(t, { wireProjection: order === 'close-then-coordinator' });
  await f.dropSend();
  assert.equal(f.saved().length, 1);
  if (order === 'close-then-coordinator') {
    f.state.recovery!.noteSessionClosed(SID);
    f.coordinator.onSessionClosed(SID);
  } else {
    f.coordinator.onSessionClosed(SID);
    f.state.recovery!.noteSessionClosed(SID);
  }
  await f.settle();
  assert.equal(f.saved().length, 0, 'the closed session no longer blocks startup resume');
  assert.equal(f.store.blocksStartupQueueResume(SID), false);

  f.state.online = true;
  await f.restart();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'the closed turn is never continued after a restart');
});

for (const fault of ['throw', 'reject'] as const) test(`a failing eligibility read keeps the saved wait without crashing, and the next restore continues once (${fault})`, async t => {
  const f = await fixture(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  await f.dropSend();
  assert.equal(f.saved().length, 1);

  f.state.eligibilityFault = fault;
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(10 * 60_000);
  assert.deepEqual(unhandled, [], 'the eligibility failure is contained');
  assert.equal(f.state.sent.length, 1, 'nothing is continued while eligibility cannot be read');
  assert.equal(f.saved().length, 1, 'the saved wait survives a transient read failure');

  await f.restart();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 1, 'restore during the fault leaves the record for later');
  assert.equal(f.saved().length, 1, 'an ineligible restore only cancels, it does not erase the record');

  f.state.eligibilityFault = null;
  await f.restart();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 2, 'once eligibility reads again the turn continues exactly once');
  assert.equal(f.saved().length, 0);
  assert.deepEqual(unhandled, []);
});

test('a hold that lands during the eligibility check pauses the wait instead of cancelling it, and release continues once', async t => {
  const f = await fixture(t);
  await f.dropSend();
  const before = fs.readFileSync(f.waitsFile, 'utf8');
  f.state.duringGoalProbe = () => { f.state.held = true; };
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(5_000);
  f.state.duringGoalProbe = null;
  assert.equal(f.state.sent.length, 1, 'nothing continues once the hold lands');
  assert.equal(f.waiting(), true, 'the coordinator wait is not cancelled as an error');
  assert.equal(fs.readFileSync(f.waitsFile, 'utf8'), before, 'the saved wait is untouched while held');

  f.state.recovery!.suspend();
  f.state.held = false;
  f.state.recovery!.resume();
  await f.settle();
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.length, 2, 'after release the turn continues exactly once');
  assert.equal(f.saved().length, 0);
});

async function takeThenHold(f: Awaited<ReturnType<typeof fixture>>) {
  const original = f.liveStore.take.bind(f.liveStore);
  let interrupted = 0;
  f.liveStore.take = async (...args) => {
    const taken = await original(...args);
    if (taken && interrupted++ === 0) {
      f.state.held = true;
      f.state.recovery!.suspend();
    }
    return taken;
  };
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(5_000);
  f.liveStore.take = original;
  assert.equal(interrupted, 1, 'the hold lands right after the wait was taken');
  assert.equal(f.state.sent.length, 1, 'nothing is continued once the hold lands');
  assert.equal(f.saved().length, 0, 'the taken record is not written back while held');
}

async function release(f: Awaited<ReturnType<typeof fixture>>, online: boolean) {
  f.state.online = online;
  f.state.held = false;
  f.state.recovery!.resume();
  await f.settle();
}

test('a newer desktop wait saved during the hold wins over the taken Host wait on release, and the old input is not resent', async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  const old = f.saved()[0]!;
  await takeThenHold(f);
  const newer = { ...old, id: 'new-desktop-wait', savedAt: f.clock.now(), item: item('desktop-new', 'newer desktop input') };
  assert.equal(await f.store.save(newer), true);

  await release(f, false);
  assert.deepEqual(f.saved().map(wait => wait.id), ['new-desktop-wait'], 'Host must not overwrite a newer saved desktop wait on release');
  await release(f, true);
  await f.advance(10 * 60_000);
  assert.equal(f.state.sent.filter(wire => wire.includes('host input before handoff')).length, 1, 'the old Host input is never resent');
});

const fileState = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<missing>');
const sentCount = (f: Awaited<ReturnType<typeof fixture>>, text: string) => f.state.sent.filter(wire => wire.includes(text)).length;

test('a stopped desktop record written during the hold is kept on release and the taken Host wait is not revived', async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  const old = f.saved()[0]!;
  await takeThenHold(f);
  const stopped = { ...old, id: 'desktop-stopped', savedAt: f.clock.now(), autoResumeStoppedAt: f.clock.now() };
  assert.equal(await f.store.save(stopped), true);
  assert.equal(f.saved()[0]?.id, 'desktop-stopped', 'the fixture wrote a real stopped record');

  await release(f, true);
  await f.advance(10 * 60_000);
  assert.deepEqual(f.saved().map(wait => [wait.id, wait.autoResumeStoppedAt !== undefined]), [['desktop-stopped', true]]);
  assert.equal(sentCount(f, 'host input before handoff'), 1, 'the stopped turn is not revived');
});

test('a taken wait survives an owner switch during the hold, never lands in the new owner store, and continues once back under its owner', async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  await takeThenHold(f);
  f.state.scope = 'owner-2';
  await release(f, true);
  await f.advance(10 * 60_000);
  assert.equal(fs.existsSync(f.scopeFile('owner-2')) && fs.readFileSync(f.scopeFile('owner-2'), 'utf8').includes('host input before handoff'), false,
    'the old owner wait is never written into the new owner store');
  assert.equal(f.saved().length, 0, 'nothing is written to the old owner store while another owner is active');
  assert.equal(sentCount(f, 'host input before handoff'), 1);

  f.state.recovery!.suspend();
  f.state.scope = 'owner';
  f.state.recovery!.resume();
  await f.settle();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'host input before handoff'), 2, 'back under its owner the wait continues exactly once');
  assert.equal(f.saved().length, 0);
});

for (const fault of ['write-fails', 'held-again'] as const) test(`a reinstate that cannot write (${fault}) keeps the taken wait for the next release, which continues it once`, async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  await takeThenHold(f);
  const original = f.liveStore.saveUnless.bind(f.liveStore);
  let calls = 0;
  f.liveStore.saveUnless = async (...args) => {
    if (calls++ === 0) {
      if (fault === 'write-fails') throw new Error('network-recovery settings are busy in another process');
      f.state.held = true;
    }
    return original(...args);
  };
  const before = fileState(f.waitsFile);
  await release(f, true);
  if (fault === 'held-again') {
    await f.advance(10 * 60_000);
    assert.equal(fileState(f.waitsFile), before, 'the store is not written while held again');
    f.state.recovery!.suspend();
    await release(f, true);
  } else {
    assert.equal(f.saved().length, 0, 'the failed write left the store as it was');
    f.state.recovery!.suspend();
    await release(f, true);
  }
  await f.advance(10 * 60_000);
  assert.ok(calls >= 2, 'the reinstate was retried');
  assert.equal(sentCount(f, 'host input before handoff'), 2, 'the kept wait continues exactly once');
  assert.equal(f.saved().length, 0);
});

test('disposing during the hold writes nothing and a restart never resends the taken input', async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  await takeThenHold(f);
  const before = fileState(f.waitsFile);
  f.state.recovery!.dispose();
  await f.settle();
  assert.equal(fileState(f.waitsFile), before, 'dispose does not write the store while held');
  f.state.held = false;
  f.state.online = true;
  await f.restart();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'host input before handoff'), 1, 'the taken input is never resent');
});

test('a user action during the hold drops the taken wait so release neither writes nor resends it', async t => {
  const f = await fixture(t);
  await f.dropSend('host input before handoff');
  await takeThenHold(f);
  f.state.recovery!.noteUserAction(SID);
  await release(f, true);
  await f.advance(10 * 60_000);
  assert.equal(f.saved().length, 0);
  assert.equal(sentCount(f, 'host input before handoff'), 1);
});

test('a saved wait the Host cannot continue is left untouched: a new Host failure does not overwrite it and nothing is resent', async t => {
  const f = await fixture(t);
  const row = await getSessionRowSnapshot(SID);
  const sleeping = {
    id: 'desktop-sleep-held', sessionId: SID, kind: 'queue-head' as const, item: item('desktop-first', 'first input'),
    error: NETWORK_ERROR, reason: 'network' as const, agentDeviceId: null, firstFailedAt: f.clock.now(),
    expiresAt: f.clock.now() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, savedAt: f.clock.now(),
    route: savedWaitRoute(row), sleepHeld: true,
  };
  assert.equal(await f.store.save(sleeping), true);
  f.state.online = true;
  await f.state.recovery!.restore();
  await f.advance(10 * 60_000);
  assert.deepEqual(f.saved().map(wait => [wait.id, wait.sleepHeld]), [['desktop-sleep-held', true]], 'restore leaves it as it is');

  f.state.online = false;
  await f.dropSend('second input');
  assert.equal(f.state.sent.length, 1, 'the Host send failed');
  assert.equal(f.waiting(), false, 'the Host does not arm a wait it cannot save');
  assert.equal(f.coordinator.getProjection(SID).error, NETWORK_ERROR, 'the failure stays visible');
  assert.deepEqual(f.saved().map(wait => [wait.id, wait.sleepHeld]), [['desktop-sleep-held', true]], 'a new Host wait does not overwrite it');
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'first input'), 0, 'the stored input is not sent by the Host');
  assert.equal(sentCount(f, 'second input'), 1, 'the failed Host input is not resent automatically');
  assert.deepEqual(f.saved().map(wait => wait.id), ['desktop-sleep-held']);
});

test('saveUnless decides against the record on disk under the store lock: a newer record written by another store wins, and nothing is written once the save is no longer current', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-network-recovery-store-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'network-waits.json');
  const host = createNetworkRecoveryStore({ filePath: () => file, scopeKey: () => 'owner', log: quiet });
  const desktop = createNetworkRecoveryStore({ filePath: () => file, scopeKey: () => 'owner', log: quiet });
  const base = {
    sessionId: SID, kind: 'queue-head' as const, error: NETWORK_ERROR, reason: 'network' as const, agentDeviceId: null,
    firstFailedAt: 1, expiresAt: 10_000, onlineAttempts: 0, route: 'route',
  };
  const older = { ...base, id: 'host-old', savedAt: 1, item: item('host-old', 'old input') };
  const newer = { ...base, id: 'desktop-new', savedAt: 2, item: item('desktop-new', 'new input') };

  assert.equal(await host.saveUnless(older, () => true), 'saved', 'an absent session is written');
  assert.equal(await desktop.save(newer), true);
  assert.equal(host.readAll()[0]?.id, 'desktop-new', 'the Host store sees the other writer');
  assert.equal(await host.saveUnless(older, stored => stored.savedAt >= older.savedAt), 'kept', 'the newer record on disk is kept');
  assert.equal(desktop.readAll()[0]?.id, 'desktop-new');

  const before = fileState(file);
  assert.equal(await host.saveUnless(older, () => false, () => false).catch(() => 'rejected'), 'rejected', 'a save that is no longer current is refused');
  assert.equal(fileState(file), before, 'and leaves the file untouched');
  assert.equal(await host.saveUnless({ ...older, savedAt: 3 }, () => false), 'saved', 'a caller may still replace what it does not keep');
  assert.equal(desktop.readAll()[0]?.id, 'host-old');
});


for (const acts of [false, true]) {
  test(`queue-head: the Host takes the wait and is held, the desktop ${acts ? 'resumes the queue and runs the input' : 'does nothing'}; after release the input has run exactly once`, async t => {
    const f = await fixture(t);
    await f.coordinator.ensureQueueRestored(SID);
    await f.dropSend('only once');
    const old = f.saved()[0];
    assert.ok(old);
    const original = f.liveStore.take.bind(f.liveStore);
    let interrupted = 0;
    f.liveStore.take = async (...args) => {
      const taken = await original(...args);
      if (taken && interrupted++ === 0) {
        f.state.held = true;
        f.state.recovery!.suspend();
      }
      return taken;
    };
    f.state.online = true;
    f.state.recovery!.notifyConnectivityConfirmed();
    f.state.recovery!.notifyNetworkChanged();
    await f.advance(5000);
    assert.equal(interrupted, 1);
    assert.equal(f.saved().length, 0);
    assert.equal(f.state.sent.length, 1, 'only the failed attempt so far');

    const recovery = f.state.recovery;
    let desktopSends = 0;
    if (acts) {
      f.state.recovery = null;
      const desktop = f.rebuild();
      await desktop.ensureQueueRestored(SID);
      await f.settle();
      const queued = desktop.getProjection(SID).pendingQueue.map(entry => entry.clientId);
      assert.deepEqual(queued, [old.item.clientId], 'the desktop restored the input from the queue snapshot');
      desktop.resume(SID);
      await f.settle();
      desktopSends = f.state.sent.length - 1;
      if (desktopSends > 0) {
        getCurrentDbClientSnapshot()!.client.drizzle.insert(messages).values({
          id: 'desktop-sent', clientId: old.item.clientId, sessionId: SID, role: 'user', content: 'only once', createdAt: f.clock.now(),
        }).run();
        f.state.running = false;
        desktop.onTurnEvent(SID, 'done');
        await f.settle();
      }
      f.state.recovery = recovery;
    }
    f.rebuild();
    f.state.held = false;
    await f.state.recovery!.resume();
    await f.settle();
    f.state.recovery!.notifyConnectivityConfirmed();
    f.state.recovery!.notifyNetworkChanged();
    await f.advance(60_000);
    const row = await getSessionRowSnapshot(SID);
    assert.equal(old.kind, 'queue-head');
    assert.equal(row?.userSendAt, old.savedAt, 'resuming the queue does not touch userSendAt, so it cannot tell the run apart');
    if (acts) assert.equal(desktopSends, 1, 'scenario check: desktop must have sent it');
    assert.equal(f.state.sent.length, 2, 'one failed attempt plus exactly one real run');
  });
}

for (const acts of [false, true]) {
  test(`active-turn: the Host takes the wait and is held, the desktop ${acts ? 'retries the failed turn' : 'does nothing'}; after release the input has run exactly once`, async t => {
    const f = await fixture(t);
    await f.send('only once');
    await f.fail(NETWORK_ERROR);
    const failed = f.coordinator.getProjection(SID);
    const failedItem = item('input-0', 'only once');
    f.coordinator.resumeModelGroupNetworkWait(SID, failedItem, { message: NETWORK_ERROR });
    await f.settle();
    const old = f.saved()[0];
    assert.ok(old, `an active-turn wait is saved (error: ${failed.error})`);
    assert.equal(old.kind, 'active-turn');
    assert.equal(f.state.sent.length, 1);

    await takeThenHold(f);
    const recovery = f.state.recovery;
    if (acts) {
      f.state.recovery = null;
      const desktop = f.rebuild();
      await desktop.ensureQueueRestored(SID);
      const shown = desktop.restoreNetworkRecovery(SID, old, desktop.getGeneration(SID));
      assert.notEqual(shown, null, 'the desktop shows the same failed turn');
      desktop.cancelNetworkRecoveryWait(SID, shown!);
      await desktop.retryLastError(SID);
      await f.settle();
      assert.equal(f.state.sent.length, 2, 'scenario check: the desktop retry ran the input');
      f.state.running = false;
      desktop.onTurnEvent(SID, 'done');
      await f.settle();
      f.state.recovery = recovery;
    }
    f.rebuild();
    f.state.held = false;
    await f.state.recovery!.resume();
    await f.settle();
    f.state.recovery!.notifyConnectivityConfirmed();
    await f.advance(60_000);
    assert.equal(f.state.sent.length, 2, 'one failed attempt plus exactly one real run');
    assert.equal(f.saved().length, 0);
  });
}

test('a queue-head send that persisted the user message before failing is still a normal wait and continues exactly once', async t => {
  const f = await fixture(t);
  await f.coordinator.ensureQueueRestored(SID);
  f.state.persistBeforeFailure = true;
  await f.dropSend('persisted first');
  const old = f.saved()[0]!;
  assert.equal(old.kind, 'queue-head');
  const persisted = getCurrentDbClientSnapshot()!.client.drizzle.select().from(messages).where(eq(messages.clientId, old.item.clientId)).all();
  assert.equal(persisted.length, 1, 'the user message is already in the database');

  await takeThenHold(f);
  f.rebuild();
  await release(f, true);
  await f.advance(60_000);
  assert.equal(sentCount(f, 'persisted first'), 2, 'one failed attempt plus exactly one continuation');
  assert.equal(f.saved().length, 0);

  await f.restart();
  await f.advance(60_000);
  assert.equal(sentCount(f, 'persisted first'), 2);
});

for (const race of ['read-fails', 'held-again', 'owner-switch', 'owner-switch-reads-other-db'] as const) test(`the reinstate check reads the session first; when that read ${race === 'read-fails' ? 'fails' : race === 'held-again' ? 'is overtaken by a new hold' : race === 'owner-switch' ? 'is overtaken by an owner switch' : 'lands in the next owner database'} nothing is written or sent, and a later release continues once`, async t => {
  const f = await fixture(t);
  await f.coordinator.ensureQueueRestored(SID);
  await f.dropSend('checked input');
  await takeThenHold(f);
  const before = fileState(f.waitsFile);
  f.state.duringRowRead = () => {
    if (race === 'read-fails') throw new Error('database is locked');
    if (race === 'held-again') f.state.held = true;
    else f.state.scope = 'owner-2';
    return race === 'owner-switch-reads-other-db' ? 'missing' : undefined;
  };
  f.rebuild();
  await release(f, true);
  await f.advance(60_000);
  assert.equal(f.state.duringRowRead, null, 'the check read the session');
  assert.equal(fileState(f.waitsFile), before, 'nothing is written back');
  assert.equal(fileState(f.scopeFile('owner-2')).includes('checked input'), false, 'nothing lands in another owner store');
  assert.equal(sentCount(f, 'checked input'), 1, 'nothing is continued');

  f.state.recovery!.suspend();
  f.state.scope = 'owner';
  await release(f, true);
  await f.advance(60_000);
  assert.equal(sentCount(f, 'checked input'), 2, 'the kept wait continues exactly once');
  assert.equal(f.saved().length, 0);
});

test('a session read that fails during the restart restore keeps the saved wait without continuing, and the next restore continues once', async t => {
  const f = await fixture(t);
  await f.dropSend('restored input');
  f.state.online = true;
  f.state.duringRowRead = () => { throw new Error('database is locked'); };
  await f.restart();
  await f.advance(60_000);
  assert.equal(f.state.duringRowRead, null);
  assert.equal(sentCount(f, 'restored input'), 1, 'nothing is continued on a failed read');
  assert.equal(f.saved().length, 1, 'the saved wait is kept');

  await f.restart();
  await f.advance(60_000);
  assert.equal(sentCount(f, 'restored input'), 2, 'the next restore continues exactly once');
  assert.equal(f.saved().length, 0);
});

test('a stopped startup record from an earlier turn does not block a new Host wait: the new failure replaces it and continues once', async t => {
  const f = await fixture(t);
  const interruptedAt = f.clock.now() - 60_000;
  getCurrentDbClientSnapshot()!.client.drizzle.update(sessions).set({ activeTurnStartedAt: interruptedAt }).where(eq(sessions.id, SID)).run();
  const row = await getSessionRowSnapshot(SID);
  const stopped = {
    id: 'startup-stopped', sessionId: SID, kind: 'queue-head' as const, item: item('startup-input', 'interrupted at startup'),
    error: NETWORK_ERROR, reason: 'network' as const, agentDeviceId: null, firstFailedAt: interruptedAt,
    expiresAt: f.clock.now() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, savedAt: interruptedAt,
    route: savedWaitRoute(row), startupInterruptedAt: interruptedAt, autoResumeStoppedAt: interruptedAt,
  };
  assert.equal(await f.store.save(stopped), true);
  assert.equal(f.saved()[0]?.autoResumeStoppedAt, interruptedAt, 'the fixture wrote a real stopped startup record');

  await f.advance(1_000);
  await f.dropSend('later input');
  assert.equal(f.waiting(), true, 'the new failure waits');
  assert.deepEqual(f.saved().map(wait => wait.item.clientId), [f.saved()[0]!.item.clientId]);
  assert.notEqual(f.saved()[0]?.id, 'startup-stopped', 'the stale stopped record was replaced');
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'later input'), 2, 'one failed attempt plus exactly one continuation');
  assert.equal(sentCount(f, 'interrupted at startup'), 0, 'the stopped startup input is not revived');
  assert.equal(f.saved().length, 0);
});

async function anotherDesktopTurnDuringHold(f: Awaited<ReturnType<typeof fixture>>) {
  await f.advance(1_000);
  getCurrentDbClientSnapshot()!.client.drizzle.update(sessions).set({ activeTurnStartedAt: f.clock.now() }).where(eq(sessions.id, SID)).run();
  f.rebuild();
  await release(f, true);
  f.state.recovery!.notifyConnectivityConfirmed();
  f.state.recovery!.notifyNetworkChanged();
  await f.advance(60_000);
}

test('queue-head: a wait dropped because the desktop ran another turn during the hold leaves the input queued and visible, and the user continues it by hand exactly once', async t => {
  const f = await fixture(t);
  await f.coordinator.ensureQueueRestored(SID);
  await f.dropSend('continue by hand');
  const old = f.saved()[0];
  assert.equal(old?.kind, 'queue-head');
  await takeThenHold(f);
  await anotherDesktopTurnDuringHold(f);
  assert.equal(sentCount(f, 'continue by hand'), 1, 'the dropped wait is not continued automatically');
  assert.equal(f.saved().length, 0);
  assert.equal(f.waiting(), false);

  await f.coordinator.ensureQueueRestored(SID);
  const shown = f.coordinator.getProjection(SID);
  assert.deepEqual(shown.pendingQueue.map(entry => entry.clientId), [old.item.clientId], 'the input is still in the queue the user sees');
  assert.equal(shown.queuePaused, true, 'the queue waits for the user instead of draining by itself');
  assert.equal(shown.networkRecoveryWait ?? null, null, 'nothing claims to be waiting for the network');

  f.coordinator.resume(SID);
  await f.settle();
  assert.equal(sentCount(f, 'continue by hand'), 2, 'continuing by hand sends it once');
  assert.deepEqual(f.coordinator.getProjection(SID).pendingQueue, []);
  f.coordinator.resume(SID);
  await f.settle();
  assert.equal(sentCount(f, 'continue by hand'), 2, 'and only once');
  assert.equal(f.saved().length, 0);
});

test('active-turn: a wait dropped because the desktop ran another turn during the hold does not leave the session waiting for the network', async t => {
  const f = await fixture(t);
  await f.send('active turn');
  await f.fail(NETWORK_ERROR);
  f.coordinator.resumeModelGroupNetworkWait(SID, item('input-0', 'active turn'), { message: NETWORK_ERROR });
  await f.settle();
  assert.equal(f.saved()[0]?.kind, 'active-turn');
  await takeThenHold(f);
  await anotherDesktopTurnDuringHold(f);
  assert.equal(sentCount(f, 'active turn'), 1, 'the dropped wait is not continued automatically');
  assert.equal(f.saved().length, 0, 'no saved wait is left for a restart to show as waiting');
  assert.equal(f.waiting(), false);
  await f.coordinator.ensureQueueRestored(SID);
  const shown = f.coordinator.getProjection(SID);
  assert.equal(shown.networkRecoveryWait ?? null, null, 'the session does not keep showing a network wait');
  assert.equal(shown.queuePaused, false, 'the composer is free for the next message');
  await f.send('next message');
  assert.equal(sentCount(f, 'next message'), 1, 'the user can send the next message right away');
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Refusal = 'suspended' | 'held' | 'out of scope' | 'disposed';

function refuse(f: Fixture, why: Refusal): void {
  if (why === 'suspended') f.state.recovery!.suspend();
  else if (why === 'held') f.state.held = true;
  else if (why === 'out of scope') f.state.scope = null;
  else f.state.recovery!.dispose();
}

async function recoverFrom(f: Fixture, why: Refusal): Promise<void> {
  if (why === 'suspended') await f.state.recovery!.resume();
  else if (why === 'held') f.state.held = false;
  else if (why === 'out of scope') f.state.scope = 'owner';
  else await f.restart();
  await f.settle();
}

async function dropsAgainAndContinuesOnce(f: Fixture, why: Refusal, label: string): Promise<void> {
  await f.dropSend('second drop');
  assert.equal(f.waiting(), true, `${label}: a network drop after recovering from "${why}" waits again`);
  assert.equal(f.saved().length, 1, `${label}: and saves that new wait`);
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'second drop'), 2, `${label}: the new wait continues exactly once`);
  assert.equal(f.saved().length, 0);
}

for (const why of ['suspended', 'held', 'out of scope', 'disposed'] as const) {
  for (const entry of ['callback', 'direct'] as const) {
    test(`the ${entry} entry refuses while ${why}, cancels only its own token, and a later drop waits again`, async t => {
      const f = await fixture(t);
      const c = f.coordinator;
      const real = f.state.recovery!;
      let issued: number | null = null;
      if (entry === 'direct') {
        f.state.recovery = Object.assign(Object.create(null) as HostNetworkRecovery, real, {
          networkRecoverableErrorFor: () => (_sessionId: string, _signals: unknown, _item: unknown, token: number) => { issued = token; },
        });
      }
      refuse(f, why);
      await f.dropSend();
      if (entry === 'direct') {
        assert.ok(issued !== null && c.hasNetworkRecoveryCandidate(SID, issued), 'the coordinator handed out a candidate');
        assert.equal(await real.onRecoverableError(SID, { message: NETWORK_ERROR }, issued!, c), false);
        f.state.recovery = real;
      }
      assert.equal(c.hasNetworkRecoveryCandidate(SID), false, 'the refused token is released on the coordinator that issued it');
      assert.equal(f.waiting(), false);
      assert.equal(f.saved().length, 0, 'nothing is saved while refused');
      await recoverFrom(f, why);
      await dropsAgainAndContinuesOnce(f, why, `${entry}/${why}`);
    });
  }
}

for (const why of ['suspended', 'held', 'disposed'] as const) {
  test(`a wait handed to recovery that fails after it became ${why} releases its own unsaved token`, async t => {
    const f = await fixture(t);
    const c = f.coordinator;
    let open!: () => void;
    f.state.goalGate = new Promise(resolve => { open = resolve; });
    await f.dropSend();
    assert.equal(c.hasNetworkRecoveryCandidate(SID), true, 'the arming is still in flight');
    refuse(f, why);
    f.state.goalGate = null;
    open();
    await f.settle();
    assert.equal(c.hasNetworkRecoveryCandidate(SID), false, 'the late refusal cancels the original token');
    assert.equal(f.saved().length, 0);
    await recoverFrom(f, why);
    await dropsAgainAndContinuesOnce(f, why, `late/${why}`);
  });
}

test('a late failure from the coordinator replaced during a hold leaves the rebuilt coordinator wait with the same token number alone', async t => {
  const f = await fixture(t);
  const old = f.coordinator;
  let open!: () => void;
  f.state.goalGate = new Promise(resolve => { open = resolve; });
  await f.dropSend('before the hold');
  assert.equal(old.hasNetworkRecoveryCandidate(SID, 1), true, 'the old coordinator issued token 1 and is still arming it');

  f.state.held = true;
  f.state.recovery!.suspend();
  const rebuilt = f.rebuild();
  f.state.held = false;
  f.state.goalGate = null;
  await f.state.recovery!.resume();
  await f.settle();
  await f.dropSend('after the hold');
  assert.equal(rebuilt.hasNetworkRecoveryWait(SID, 1), true, 'the rebuilt coordinator numbers its own wait 1 again');
  assert.equal(f.saved().length, 1);

  open();
  await f.settle();
  assert.equal(rebuilt.hasNetworkRecoveryWait(SID, 1), true, 'the new wait with the same number is untouched');
  assert.equal(f.saved().length, 1, 'and its saved record stays');
  assert.equal(old.hasNetworkRecoveryCandidate(SID, 1), false, 'the late failure releases the old coordinator token');

  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'after the hold'), 2, 'the new wait continues exactly once');
  assert.equal(sentCount(f, 'before the hold'), 1, 'the old input is never resent');
});

async function waitOnRebuiltCoordinator(f: Fixture, text: string) {
  const old = f.coordinator;
  f.state.held = true;
  f.state.recovery!.suspend();
  const rebuilt = f.rebuild();
  f.state.held = false;
  await f.state.recovery!.resume();
  await f.settle();
  await f.dropSend(text);
  assert.equal(rebuilt.hasNetworkRecoveryWait(SID, 1), true, 'the rebuilt coordinator numbers its wait 1');
  const record = f.saved()[0];
  assert.ok(record, 'and saves it');
  return { old, rebuilt, record };
}

for (const entry of ['callback', 'direct'] as const) {
  for (const state of ['refusing', 'accepting'] as const) {
    test(`a late ${entry} entry from the coordinator replaced by a hold rebuild, while recovery is ${state}, releases only the old token`, async t => {
      const f = await fixture(t);
      const { old, rebuilt, record } = await waitOnRebuiltCoordinator(f, 'after the rebuild');
      const real = f.state.recovery!;
      let issued: number | null = null;
      if (entry === 'direct') {
        f.state.recovery = Object.assign(Object.create(null) as HostNetworkRecovery, real, {
          networkRecoverableErrorFor: () => (_sessionId: string, _signals: unknown, _item: unknown, token: number) => { issued = token; },
        });
      }
      if (state === 'refusing') f.state.held = true;
      f.state.failSends = 1;
      old.enqueue(SID, { ...item('input-late', 'late on the old coordinator'), silent: true });
      await f.settle();
      if (entry === 'direct') {
        assert.equal(issued, 1, 'the old coordinator handed out the same token number');
        assert.equal(await real.onRecoverableError(SID, { message: NETWORK_ERROR }, issued!, old), false, 'the old coordinator is not taken over');
        f.state.recovery = real;
        await f.settle();
      }
      assert.equal(old.hasNetworkRecoveryCandidate(SID), false, 'the old coordinator token is released');
      assert.equal(rebuilt.hasNetworkRecoveryWait(SID, 1), true, 'the rebuilt coordinator wait with the same number is untouched');
      assert.deepEqual(f.saved().map(wait => wait.id), [record.id], 'its saved record is untouched');
      if (state === 'refusing') f.state.held = false;

      f.state.online = true;
      f.state.recovery!.notifyConnectivityConfirmed();
      await f.advance(10 * 60_000);
      assert.equal(sentCount(f, 'after the rebuild'), 2, 'the rebuilt wait continues exactly once');
      assert.equal(sentCount(f, 'late on the old coordinator'), 1, 'the late old input is never resent');
      assert.equal(f.saved().length, 0);
    });
  }
}

for (const lag of [0, 1, 2, 3, 4, 5]) test(`a late cancel from the replaced coordinator never consumes the transient-failure mark of the rebuilt coordinator wait (lag ${lag})`, async t => {
  const f = await fixture(t);
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  f.state.goalGate = gate;
  await f.dropSend('before the hold');
  f.state.goalGate = null;
  const { rebuilt, record } = await waitOnRebuiltCoordinator(f, 'after the rebuild');

  f.state.goalGate = gate;
  f.state.goalRejectAfterTicks = [lag];
  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  await f.advance(5_000);
  f.state.goalGate = null;
  open();
  await f.settle();
  assert.equal(sentCount(f, 'after the rebuild'), 1, 'nothing continues after the transient read failure');
  assert.equal(rebuilt.hasNetworkRecoveryWait(SID), false, 'the in-memory wait is cancelled');
  assert.deepEqual(f.saved().map(wait => wait.id), [record.id], 'the transient failure keeps the saved record');

  await f.restart();
  await f.advance(10 * 60_000);
  assert.equal(sentCount(f, 'after the rebuild'), 2, 'the kept record continues exactly once on the next restore');
  assert.equal(sentCount(f, 'before the hold'), 1);
  assert.equal(f.saved().length, 0);
});

test('a resumed recovery releases its lease immediately even under slow-disk take so replaced coordinators are not retained', async t => {
  const f = await fixture(t);
  const old = f.coordinator;
  await f.dropSend('recover before hold');
  assert.equal(f.saved().length, 1);

  let releaseTake!: () => void;
  const slowTake = new Promise<void>(resolve => { releaseTake = resolve; });
  const originalTake = f.liveStore.take.bind(f.liveStore);
  f.liveStore.take = async (...args) => {
    await slowTake;
    return originalTake(...args);
  };

  f.state.online = true;
  f.state.recovery!.notifyConnectivityConfirmed();
  const advancing = f.advance(5_000);
  await new Promise(resolve => setImmediate(resolve));
  releaseTake();
  await advancing;
  assert.equal(sentCount(f, 'recover before hold'), 2);
  assert.equal(f.saved().length, 0);
  f.liveStore.take = originalTake;

  let oldLeaseProbes = 0;
  const origCandidate = old.hasNetworkRecoveryCandidate.bind(old);
  old.hasNetworkRecoveryCandidate = (...args) => {
    oldLeaseProbes++;
    return origCandidate(...args);
  };

  f.state.running = false;
  f.state.online = false;
  await waitOnRebuiltCoordinator(f, 'after the hold');
  assert.equal(oldLeaseProbes, 0);
});
