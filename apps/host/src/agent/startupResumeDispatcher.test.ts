import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { eq } from 'drizzle-orm';
import { tryAcquireReviewSourceLease } from '../../../desktop/src/main/reviewer/reviewSourceLease.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { readCompanionFailoverSnapshot } from '../../../desktop/src/main/localDb/companionFailoverSnapshot.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { botProfiles, botSessionLinks, sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { AgentInputCoordinator, markManualSchedulerContinuation } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { createNetworkRecoveryStore, type SavedNetworkRecoveryWait } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.js';
import { STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS } from '../../../desktop/src/main/maker-ipc/startupAutoContinuePending.js';
import { startupContinueQueuedItem } from '../../../desktop/src/main/maker-ipc/startupResumeRules.js';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { goalOwnsAutomaticRecovery } from './goal-runtime.js';
import { createStartupResumeCore, hostStartupResumePorts } from './startupResumeCore.js';
import { createStartupResumeDispatcher, type StartupResumeDispatcherPorts } from './startupResumeDispatcher.js';

const quiet = { info() {}, warn() {} };
const STARTED = 5_000;

async function eventually(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function quiesce() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

const continuations = (sent: string[]) => sent.filter(wire => wire.includes(CONTINUE_AFTER_APP_EXIT_PROMPT)).length;

function queuedItem(clientId: string, text = 'follow-up input'): AgentInputQueuedMessage {
  return {
    clientId, text, persistedContent: text, model: 'gpt-5', effort: 'medium', permissionMode: 'default',
    workingDir: '/project', chatMessage: { role: 'user', content: text, clientId },
    createOpts: { agentKind: 'codex', model: 'gpt-5', workingDir: '/project' },
  };
}

function coordinatorFor(sent: string[] = [], sentSessions: string[] = []) {
  return new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    emitProjection: () => {},
    isTurnRunning: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex' as const,
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async () => undefined,
    sendToAgent: async (sessionId, wire) => {
      sentSessions.push(sessionId);
      sent.push(JSON.stringify(wire));
      return new Promise(() => {});
    },
    steerToAgent: async () => {},
    abortSession: async () => {},
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: sessionId => loadAgentInputQueueSnapshotState(sessionId),
    getPersistedClientIds: getPersistedInputClientIds,
  });
}

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-dispatcher-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: root, ownerId: 'owner', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  clearCurrentDbClient();
  setCurrentDbClient(client, 'owner');
  t.after(async () => {
    clearCurrentDbClient();
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const seed = (id: string, patch: Partial<typeof sessions.$inferInsert> = {}) => {
    client.drizzle.insert(sessions).values({
      id, source: 'desktop', status: 'active', title: id, workingDir: '/project', agentKind: 'codex', model: 'gpt-5',
      activeTurnStartedAt: STARTED, createdAt: 1, updatedAt: 1, ...patch,
    }).run();
  };
  const seedBot = (id: string, role: typeof botSessionLinks.$inferInsert['role'], profileStatus: 'active' | 'paused', hiddenAt: number | null = null) => {
    seed(id, { source: 'bot' });
    client.drizzle.insert(botProfiles).values({ id: `bot-${id}`, displayName: id, status: profileStatus, hiddenAt, createdAt: 1, updatedAt: 1 }).run();
    client.drizzle.insert(botSessionLinks).values({ id: `link-${id}`, botId: `bot-${id}`, sessionId: id, role, createdAt: 1 }).run();
  };
  const networkWaits = createNetworkRecoveryStore({ filePath: () => path.join(root, 'network-waits.json'), scopeKey: () => 'owner', log: quiet });
  const usageLimitWaits = createUsageLimitRecoveryStore({ filePath: () => path.join(root, 'usage-waits.json'), scopeKey: () => 'owner', log: quiet });
  const sent: string[] = [];
  const sentSessions: string[] = [];
  const coordinator = coordinatorFor(sent, sentSessions);
  const state = {
    coordinator: coordinator as AgentInputCoordinator | null,
    generationOffset: 0,
    turnRunning: new Set<string>(),
    shared: new Set<string>(),
    goal: new Set<string>(),
    shadowed: new Set<string>(),
    companionReady: true,
    scope: 'owner',
    boundaryPending: false,
    beforeEnqueue: (): void => {},
    onRestore: async (_id: string): Promise<void> => {},
    onGoalProbe: async (_id: string): Promise<void> => {},
    scheduled: null as null | ((item: AgentInputQueuedMessage, isCurrent: () => boolean,
      enqueue: (item: AgentInputQueuedMessage) => Promise<void>) => Promise<{ completion: Promise<unknown> } | null>),
    probeUrl: 'https://auth.example.test' as string | null,
    fetch: async (_url: string) => ({ status: 200 }),
    fetched: [] as string[],
  };
  const view = {
    canResumeStartupInterruptedTurn: (id: string) => state.coordinator!.canResumeStartupInterruptedTurn(id),
    getGeneration: (id: string) => state.coordinator!.getGeneration(id) + state.generationOffset,
  };
  const ports: StartupResumeDispatcherPorts = {
    coordinator: () => (state.coordinator ? view : null),
    ensureQueueRestored: async id => {
      await state.onRestore(id);
      await state.coordinator?.ensureQueueRestored(id);
    },
    isTurnRunning: id => state.turnRunning.has(id),
    readRow: id => getSessionRowSnapshot(id),
    networkWaits: () => networkWaits,
    usageLimitWaits: () => usageLimitWaits,
    isSharedTaskActive: id => state.shared.has(id),
    goalOwnsProbe: async id => {
      await state.onGoalProbe(id);
      return state.goal.has(id) || await goalOwnsAutomaticRecovery(() => client.drizzle, id);
    },
    companionShadow: () => (state.companionReady ? (botId: string) => state.shadowed.has(botId) : null),
    readCompanion: (id, isShadowed) => readCompanionFailoverSnapshot(id, isShadowed),
    readQueue: async id => (await loadAgentInputQueueSnapshotState(id, { repair: false })).items,
    scope: () => state.scope,
    isBoundaryPending: () => state.boundaryPending,
    resumeScheduled: async (_id, item, isCurrent, enqueue) => (state.scheduled ? state.scheduled(item, isCurrent, enqueue) : null),
    enqueue: async (id, item, isCurrent) => {
      state.beforeEnqueue();
      return isCurrent() && state.coordinator!.enqueueStartupInterruptedContinuation(id, item);
    },
    releaseRestored: async id => state.coordinator!.resumeRestoredQueueForStartup(id),
    probeUrl: () => state.probeUrl,
    fetch: async url => {
      state.fetched.push(url);
      return state.fetch(url);
    },
    log: () => {},
  };
  const dispatcher = createStartupResumeDispatcher(ports);
  const stoppedWait = (id: string, startupInterruptedAt: number): SavedNetworkRecoveryWait => ({
    id: `stopped-${id}`, sessionId: id, kind: 'queue-head', item: queuedItem(`wait-${id}`), error: 'offline',
    reason: 'network', firstFailedAt: 1, expiresAt: 2, onlineAttempts: 0, savedAt: 1, route: 'route',
    startupInterruptedAt, autoResumeStoppedAt: 3,
  });
  return { root, client, seed, seedBot, networkWaits, usageLimitWaits, coordinator, sent, sentSessions, state, dispatcher, stoppedWait };
}

test('the eligibility gate blocks exactly the sessions each Desktop startup rule blocks', async t => {
  const f = await fixture(t);
  f.seed('eligible');
  f.seed('no-coordinator');
  f.seed('in-turn');
  f.seed('user-stopped');
  f.seed('awaiting-permission');
  f.seed('usage-wait');
  f.seed('network-wait');
  f.seed('stopped-record');
  f.seed('turn-ended', { lastTurnEndedAt: STARTED });
  f.seed('archived', { status: 'archived' });
  f.seed('remote-lead', { orcaRemoteLead: JSON.stringify({ leadDeviceId: 'device-b', leadSessionId: 'lead-b', workerLabel: 'w1' }) });
  f.seed('shared');
  f.seed('goal');
  f.seed('worker', { orcaRole: 'worker' });
  f.seedBot('bot-failover', 'canonical', 'active');
  f.seedBot('bot-history', 'history', 'active');
  f.seedBot('bot-paused', 'canonical', 'paused');
  f.seedBot('bot-shadowed', 'canonical', 'active');
  f.seedBot('bot-hidden', 'canonical', 'active', 2);
  for (const role of ['delegation', 'channel', 'thread', 'routine', 'group', 'collab'] as const) f.seedBot(`bot-${role}`, role, 'active');
  f.seedBot('bot-routine-shadowed', 'routine', 'active');
  f.seedBot('bot-delegation-shadowed', 'delegation', 'active');
  f.seedBot('bot-thread-shadowed', 'thread', 'active');
  f.state.turnRunning.add('in-turn');
  f.state.shared.add('shared');
  f.state.goal.add('goal');
  for (const id of ['bot-shadowed', 'bot-routine-shadowed', 'bot-delegation-shadowed', 'bot-thread-shadowed']) f.state.shadowed.add(`bot-${id}`);
  await f.coordinator.ensureQueueRestored('user-stopped');
  f.coordinator.stop('user-stopped', { keepQueue: true, pauseQueue: true });
  await f.coordinator.ensureQueueRestored('awaiting-permission');
  f.coordinator.setInteractionLock('awaiting-permission', 'permission-1', true);
  assert.equal(await f.usageLimitWaits.save({
    id: 'usage-1', sessionId: 'usage-wait', kind: 'queue-head', item: queuedItem('usage-item'), error: 'limit',
    resumeAt: 10, attempts: 0, savedAt: 1, route: 'route',
  }), true);
  assert.equal(await f.networkWaits.save({
    id: 'network-1', sessionId: 'network-wait', kind: 'queue-head', item: queuedItem('network-item'), error: 'offline',
    reason: 'network', firstFailedAt: 1, expiresAt: 2, onlineAttempts: 0, savedAt: 1, route: 'route',
  }), true);
  assert.equal(await f.networkWaits.save(f.stoppedWait('stopped-record', STARTED)), true);

  const expected: Record<string, boolean> = {
    eligible: true, 'in-turn': false, 'user-stopped': false, 'awaiting-permission': false,
    'usage-wait': false, 'network-wait': false, 'stopped-record': true, 'turn-ended': false, archived: false,
    'remote-lead': false, shared: false, goal: false, worker: false,
    'bot-failover': true, 'bot-history': false, 'bot-paused': false, 'bot-shadowed': false, 'bot-hidden': false,
    'bot-delegation': true, 'bot-channel': true, 'bot-thread': true, 'bot-routine': true, 'bot-group': false, 'bot-collab': false,
    'bot-routine-shadowed': false, 'bot-delegation-shadowed': true, 'bot-thread-shadowed': true,
  };
  const actual: Record<string, boolean> = {};
  for (const id of Object.keys(expected)) actual[id] = await f.dispatcher.isEligible(id);
  assert.deepEqual(actual, expected);

  f.state.companionReady = false;
  assert.equal(await f.dispatcher.isEligible('bot-failover'), false);
  f.state.coordinator = null;
  assert.equal(await f.dispatcher.isEligible('no-coordinator'), false);
});

test('a stopped startup record only stops the interruption it was written for', async t => {
  const f = await fixture(t);
  f.seed('same-turn', { clearedAt: STARTED + 1 });
  f.seed('later-turn');
  f.seed('no-record');
  assert.equal(await f.networkWaits.save(f.stoppedWait('same-turn', STARTED)), true);
  assert.equal(await f.networkWaits.save(f.stoppedWait('later-turn', STARTED - 1)), true);
  assert.equal(await f.dispatcher.isStopped('same-turn'), true);
  assert.equal(await f.dispatcher.isStopped('later-turn'), false);
  assert.equal(await f.dispatcher.isStopped('no-record'), false);
});

test('resume queues one continuation and refuses once the task generation or the account boundary moves', async t => {
  const f = await fixture(t);
  f.seed('resumed');
  f.seed('generation-moved');
  f.seed('boundary-pending');
  f.seed('ineligible', { status: 'archived' });
  assert.equal(await f.dispatcher.resume('resumed', 'item-resumed', () => true), 'accepted');
  await eventually(() => continuations(f.sent) === 1, 'the resumed continuation to be sent');

  f.state.beforeEnqueue = () => { f.state.generationOffset = 1; };
  assert.equal(await f.dispatcher.resume('generation-moved', 'item-generation', () => true), 'rejected');
  f.state.generationOffset = 0;
  f.state.beforeEnqueue = () => {};
  assert.equal(f.coordinator.getProjection('generation-moved').pendingQueue.length, 0);

  let scheduledCurrent: (() => boolean) | null = null;
  f.state.scheduled = async (_item, isCurrent) => {
    scheduledCurrent = isCurrent;
    f.state.boundaryPending = true;
    return null;
  };
  assert.equal(await f.dispatcher.resume('boundary-pending', 'item-boundary', () => true), 'rejected');
  assert.equal(scheduledCurrent!(), false);
  assert.equal(f.coordinator.getProjection('boundary-pending').pendingQueue.length, 0);
  f.state.boundaryPending = false;
  f.state.scheduled = null;

  assert.equal(await f.dispatcher.resume('ineligible', 'item-ineligible', () => true), 'rejected');
  assert.equal(await f.dispatcher.resume('resumed', 'item-again', () => false), 'superseded');
  await quiesce();
  assert.equal(continuations(f.sent), 1);
});

test('a long-idle restored input is never sent by the startup continuation', async t => {
  const f = await fixture(t);
  f.seed('stale-input');
  await saveAgentInputQueueSnapshot('stale-input', [{
    ...queuedItem('stale', 'stale follow-up'), hostAcceptedAtMs: Date.now() - 90 * 24 * 60 * 60_000,
  }]);
  assert.equal(await f.dispatcher.resume('stale-input', 'item-stale', () => true), 'accepted');
  await eventually(() => continuations(f.sent) === 1, 'the continuation to be sent');
  await quiesce();
  assert.equal(f.sent.some(wire => wire.includes('stale follow-up')), false);
  const projection = f.coordinator.getProjection('stale-input');
  assert.equal(projection.queuePaused, true);
  assert.deepEqual(projection.pendingQueue.map(item => item.clientId), ['stale']);
});

test('resume checks eligibility again, so a task that became ineligible after the gate is not queued', async t => {
  const f = await fixture(t);
  for (const id of ['late-shared', 'late-worker', 'late-wait', 'late-bot']) f.seed(id);
  for (const id of ['late-shared', 'late-worker', 'late-wait', 'late-bot']) assert.equal(await f.dispatcher.isEligible(id), true);
  const changes: Record<string, () => Promise<void>> = {
    'late-shared': async () => { f.state.shared.add('late-shared'); },
    'late-worker': async () => {
      f.client.drizzle.update(sessions).set({ orcaRole: 'worker' }).where(eq(sessions.id, 'late-worker')).run();
    },
    'late-wait': async () => { assert.equal(await f.networkWaits.save({ ...f.stoppedWait('late-wait', STARTED), autoResumeStoppedAt: undefined }), true); },
    'late-bot': async () => { f.client.drizzle.update(sessions).set({ source: 'bot' }).where(eq(sessions.id, 'late-bot')).run(); },
  };
  for (const [id, change] of Object.entries(changes)) {
    f.state.onRestore = async restored => { if (restored === id) await change(); };
    assert.equal(await f.dispatcher.resume(id, `item-${id}`, () => true), 'rejected', id);
    assert.equal(f.coordinator.getProjection(id).pendingQueue.length, 0, id);
  }
  await quiesce();
  assert.equal(continuations(f.sent), 0);
});

test('the scheduler enqueue callback refuses once the task generation or the account boundary moves', async t => {
  const f = await fixture(t);
  f.seed('scheduled-generation');
  f.seed('scheduled-boundary');
  const moves: Record<string, () => void> = {
    'scheduled-generation': () => { f.state.generationOffset = 1; },
    'scheduled-boundary': () => { f.state.boundaryPending = true; },
  };
  for (const [id, move] of Object.entries(moves)) {
    f.state.scheduled = async (item, _isCurrent, enqueue) => {
      move();
      await assert.rejects(enqueue(item), /superseded/);
      return { completion: Promise.resolve() };
    };
    await f.dispatcher.resume(id, `item-${id}`, () => true);
    assert.equal(f.coordinator.getProjection(id).pendingQueue.length, 0, id);
    f.state.generationOffset = 0;
    f.state.boundaryPending = false;
  }
  await quiesce();
  assert.equal(continuations(f.sent), 0);
});

test('an unreadable wait file blocks the gate, because it is the only guard left for a stopped task', async t => {
  const f = await fixture(t);
  f.seed('network-corrupt');
  f.seed('usage-corrupt');
  assert.equal(await f.dispatcher.isEligible('network-corrupt'), true);
  fs.writeFileSync(path.join(f.root, 'network-waits.json'), '{ not json');
  assert.equal(await f.dispatcher.isEligible('network-corrupt'), false);
  fs.rmSync(path.join(f.root, 'network-waits.json'));
  fs.writeFileSync(path.join(f.root, 'usage-waits.json'), '{ not json');
  assert.equal(await f.dispatcher.isEligible('usage-corrupt'), false);
});

test('a scheduled task continuation goes through the scheduler with the same freshness check', async t => {
  const f = await fixture(t);
  f.seed('scheduled');
  let seen: AgentInputQueuedMessage | null = null;
  f.state.scheduled = async (item, isCurrent, enqueue) => {
    seen = item;
    assert.equal(isCurrent(), true);
    await enqueue(markManualSchedulerContinuation({ ...item, origin: { kind: 'scheduler', scheduleId: 's-1', runId: 'r-1' } as never }));
    return { completion: Promise.resolve() };
  };
  assert.equal(await f.dispatcher.resume('scheduled', 'item-scheduled', () => true), 'accepted');
  assert.equal(seen!.clientId, 'item-scheduled');
  await eventually(() => continuations(f.sent) === 1, 'the scheduled continuation to be sent');
});

test('a scheduled continuation the scheduler took but could not queue is reported back as abandoned', async t => {
  const f = await fixture(t);
  f.seed('scheduled-refused');
  f.seed('scheduled-ok');
  const abandoned: string[] = [];
  f.state.scheduled = async (item, _isCurrent, enqueue) => {
    f.state.generationOffset = 1;
    return { completion: enqueue(item) };
  };
  assert.equal(await f.dispatcher.resume('scheduled-refused', 'item-refused', () => true, () => abandoned.push('scheduled-refused')), 'accepted');
  await eventually(() => abandoned.length === 1, 'the refused scheduled continuation to be reported');
  f.state.generationOffset = 0;
  f.state.scheduled = async (item, _isCurrent, enqueue) => ({ completion: enqueue(item) });
  assert.equal(await f.dispatcher.resume('scheduled-ok', 'item-ok', () => true, () => abandoned.push('scheduled-ok')), 'accepted');
  await eventually(() => continuations(f.sent) === 1, 'the accepted scheduled continuation to be sent');
  await quiesce();
  assert.deepEqual(abandoned, ['scheduled-refused']);
  assert.equal(f.coordinator.getProjection('scheduled-refused').pendingQueue.length, 0);
});

test('a scheduler completion that defers without enqueueing abandons the startup continuation', async t => {
  const f = await fixture(t);
  f.seed('scheduled-deferred');
  const abandoned: string[] = [];
  f.state.scheduled = async () => ({ completion: Promise.resolve({ deferred: true }) });
  assert.equal(await f.dispatcher.resume('scheduled-deferred', 'item-deferred', () => true,
    () => abandoned.push('scheduled-deferred')), 'accepted');
  await eventually(() => abandoned.length === 1, 'the deferred continuation to be reported');
  assert.deepEqual(abandoned, ['scheduled-deferred']);
  assert.equal(f.coordinator.getProjection('scheduled-deferred').pendingQueue.length, 0);
  assert.equal(continuations(f.sent), 0);
});

test('a persisted startup continuation restores its queue before release and refuses a retired batch', async t => {
  const f = await fixture(t);
  for (const id of ['cold-start', 'retired-batch', 'retired-during-eligibility']) {
    f.seed(id);
    const row = (await getSessionRowSnapshot(id))!;
    await saveAgentInputQueueSnapshot(id, [{ ...startupContinueQueuedItem(row, `item-${id}`), hostAcceptedAtMs: Date.now() }]);
    assert.equal(f.coordinator.isQueueRestored(id), false);
    assert.deepEqual(await f.dispatcher.receipt(id), { kind: 'queued', id: `item-${id}` });
  }
  assert.equal(await f.dispatcher.releaseRestored('cold-start', () => true), 'released');
  await eventually(() => continuations(f.sent) === 1, 'the restored continuation to be sent');
  let current = true;
  f.state.onRestore = async () => { current = false; };
  assert.equal(await f.dispatcher.releaseRestored('retired-batch', () => current), 'superseded');
  f.state.onRestore = async () => {};
  current = true;
  const goalProbe = Promise.withResolvers<void>();
  const resumeGoalProbe = Promise.withResolvers<void>();
  f.state.onGoalProbe = async () => {
    goalProbe.resolve();
    await resumeGoalProbe.promise;
  };
  const pending = f.dispatcher.releaseRestored('retired-during-eligibility', () => current);
  await goalProbe.promise;
  current = false;
  resumeGoalProbe.resolve();
  assert.equal(await pending, 'superseded');
  await quiesce();
  assert.equal(continuations(f.sent), 1);
  assert.equal(f.coordinator.getProjection('retired-batch').queuePaused, true);
  assert.equal(f.coordinator.getProjection('retired-during-eligibility').queuePaused, true);
});

for (const timing of ['reconciliation', 'receipt recheck'] as const) {
  test('persisted startup eligibility keeps goal and worker queues paused during ' + timing, async t => {
    const f = await fixture(t);
    const protectedIds = ['active-goal', 'usage-goal', 'worker'];
    const sessionIds = [...protectedIds, 'ordinary'];
    for (const sessionId of sessionIds) {
      f.seed(sessionId, sessionId === 'worker' ? { orcaRole: 'worker' } : {});
      if (sessionId.endsWith('-goal')) {
        f.client.drizzle.insert(sessionGoals).values({
          sessionId, objective: 'finish the report', status: sessionId === 'active-goal' ? 'active' : 'usageLimited',
          agentKind: 'codex', startedAt: 1, updatedAt: 1,
        }).run();
      }
      const row = (await getSessionRowSnapshot(sessionId))!;
      await saveAgentInputQueueSnapshot(sessionId, [{
        ...startupContinueQueuedItem(row, 'saved-' + sessionId), hostAcceptedAtMs: Date.now(),
      }]);
      assert.equal(f.coordinator.isQueueRestored(sessionId), false);
    }
    const missing = new Set(timing === 'receipt recheck' ? sessionIds : []);
    const timers = new Map<() => void, number>();
    const releaseFinished = Promise.withResolvers<void>();
    let releaseAttempts = 0;
    const dispatcher = {
      ...f.dispatcher,
      receipt(sessionId: string) {
        if (missing.has(sessionId)) throw new Error('receipt temporarily unavailable');
        return f.dispatcher.receipt(sessionId);
      },
      async releaseRestored(sessionId: string, isCurrent: () => boolean) {
        const outcome = await f.dispatcher.releaseRestored(sessionId, isCurrent);
        releaseAttempts += 1;
        if (releaseAttempts === sessionIds.length) releaseFinished.resolve();
        return outcome;
      },
    };
    const core = createStartupResumeCore({
      ...hostStartupResumePorts({
        dispatcher, profileDir: f.root, version: '9.9.9', isHeld: () => false, holdGeneration: () => 0,
        isDeclared: () => true, isReady: () => true, hasDeviceLink: () => true, companionShadow: () => null,
        waitForCompanionShadow: async () => null, publish: () => {}, log: quiet,
      }),
      setTimer(callback, delayMs) { timers.set(callback, delayMs); return callback; },
      clearTimer(handle) { timers.delete(handle as () => void); },
    });
    t.after(() => core.cancel());
    assert.deepEqual((await core.candidates()).map(row => row.sessionId).sort(), sessionIds.toSorted());
    core.start();
    const summary = await core.summary();
    if (timing === 'receipt recheck') {
      assert.deepEqual(f.sentSessions, []);
      missing.clear();
      for (const [callback, delayMs] of [...timers]) {
        if (delayMs !== STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS) continue;
        timers.delete(callback);
        callback();
      }
    }
    await releaseFinished.promise;
    await eventually(() => f.sentSessions.includes('ordinary'), 'the ordinary continuation to be sent');
    for (const sessionId of protectedIds) {
      const projection = f.coordinator.getProjection(sessionId);
      assert.equal(projection.queuePaused, true, sessionId);
      assert.deepEqual(projection.pendingQueue.map(item => item.clientId), ['saved-' + sessionId]);
    }
    assert.deepEqual(f.sentSessions, ['ordinary']);
    assert.deepEqual((await core.candidates()).map(row => row.sessionId).sort(), protectedIds.toSorted());
    assert.equal(core.receiptId('ordinary'), 'saved-ordinary');
    for (const sessionId of protectedIds) assert.equal(core.receiptId(sessionId), null);
    if (timing === 'reconciliation') assert.deepEqual(summary, { mode: 'resumed', count: 1 });
  });
}

test('any continuation already in the saved queue counts as queued, whoever wrote it and however old it is', async t => {
  const f = await fixture(t);
  for (const id of ['window', 'legacy', 'older', 'scheduled-old', 'plain', 'empty']) f.seed(id);
  const firstRun = coordinatorFor();
  await firstRun.ensureQueueRestored('window');
  firstRun.setExecutionPaused('window', true);
  firstRun.enqueue('window', queuedItem('window-continue', CONTINUE_AFTER_APP_EXIT_PROMPT));
  await eventually(async () => (await loadAgentInputQueueSnapshotState('window', { repair: false }))
    .items.some(item => item.clientId === 'window-continue'), 'the window continuation to be saved');
  const row = (await getSessionRowSnapshot('legacy'))!;
  const { chatMessage, ...legacy } = startupContinueQueuedItem(row, 'legacy-continue');
  await saveAgentInputQueueSnapshot('legacy', [{ ...legacy, chatMessage: { role: chatMessage.role, content: chatMessage.content, clientId: chatMessage.clientId } }]);
  await saveAgentInputQueueSnapshot('older', [{ ...startupContinueQueuedItem(row, 'older-continue'), hostAcceptedAtMs: STARTED - 1 }]);
  await saveAgentInputQueueSnapshot('scheduled-old', [markManualSchedulerContinuation({
    ...startupContinueQueuedItem(row, 'scheduled-continue'), origin: { kind: 'scheduler', scheduleId: 's-1', runId: 'r-1' } as never,
  })]);
  await saveAgentInputQueueSnapshot('plain', [queuedItem('plain-input')]);
  f.seed('behind-input');
  await saveAgentInputQueueSnapshot('behind-input', [
    { ...queuedItem('stale-input'), hostAcceptedAtMs: STARTED - 90 * 24 * 60 * 60_000 },
    startupContinueQueuedItem(row, 'behind-continue'),
  ]);

  assert.deepEqual(await f.dispatcher.receipt('window'), { kind: 'queued', id: 'window-continue' });
  assert.deepEqual(await f.dispatcher.receipt('legacy'), { kind: 'queued', id: 'legacy-continue' });
  assert.deepEqual(await f.dispatcher.receipt('older'), { kind: 'queued', id: 'older-continue' });
  assert.deepEqual(await f.dispatcher.receipt('scheduled-old'), { kind: 'queued', id: 'scheduled-continue' });
  assert.deepEqual(await f.dispatcher.receipt('behind-input'), { kind: 'queued', id: 'behind-continue' });
  assert.equal(await f.dispatcher.receipt('plain'), null);
  assert.equal(await f.dispatcher.receipt('empty'), null);
});

test('the connectivity probe asks the auth origin once and treats gateway errors and failures as offline', async t => {
  const f = await fixture(t);
  assert.equal(await f.dispatcher.probeConnectivity(), true);
  f.state.fetch = async () => ({ status: 503 });
  assert.equal(await f.dispatcher.probeConnectivity(), false);
  f.state.fetch = async () => { throw new Error('offline'); };
  assert.equal(await f.dispatcher.probeConnectivity(), false);
  assert.deepEqual(f.state.fetched, ['https://auth.example.test', 'https://auth.example.test', 'https://auth.example.test']);
  f.state.probeUrl = null;
  assert.equal(await f.dispatcher.probeConnectivity(), true);
  assert.equal(f.state.fetched.length, 3);
  f.seed('offline');
  assert.equal(await f.dispatcher.park('offline', 'item-offline', () => true), 'rejected');
  assert.deepEqual(f.networkWaits.readAllStrict(), []);
});

test('production startup recovery leaves a Desktop review card and its live lease intact', async t => {
  const f = await fixture(t);
  f.seed('source', { activeTurnStartedAt: null });
  const owner = { instanceId: 'desktop', processId: process.pid };
  assert.ok(await tryAcquireReviewSourceLease(f.client, { sourceSessionId: 'source', runId: 'old', owner, createdAt: 1 }));
  const meta = { reviewRun: { version: 1, runId: 'old', sourceSessionId: 'source', startedAt: 1, targetKind: 'task', status: 'running', owner } };
  await f.client.exec("INSERT INTO messages(id,client_id,session_id,role,created_at,content,agent_meta) VALUES ('card','review:old','source','assistant',1,'',?)",
    [JSON.stringify(meta)]);
  const rows = () => f.client.query("SELECT * FROM messages WHERE session_id='source' ORDER BY id");
  const before = await rows();
  const core = createStartupResumeCore(hostStartupResumePorts({
    dispatcher: f.dispatcher, profileDir: f.root, version: '9.9.9', isHeld: () => false, holdGeneration: () => 0,
    isDeclared: () => true, isReady: () => true, hasDeviceLink: () => true, companionShadow: () => null,
    waitForCompanionShadow: async () => null, publish() {}, log: quiet,
  }));
  t.after(() => core.cancel());
  core.start();
  await core.summary();
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await f.client.query('SELECT * FROM review_start_receipts'), []);
  assert.deepEqual(f.sentSessions, []);
});
