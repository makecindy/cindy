import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DeviceLinkClient,
  PROTOCOL_VERSION,
  SESSION_ACTIVITY_CHANNEL,
  SHARED_TASK_CAPABILITY,
  SHARED_TASK_RELAY_CAPABILITY,
  sharedTaskGuestPeer,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import {
  ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX,
  RESTORED_QUESTION_ALREADY_ANSWERED,
} from '@cindy/maker-shared/interaction';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import {
  takeUnreadHandoff,
  writeCompletedUnreadHandoff,
} from '../../../desktop/src/main/agent-island/completedUnreadHandoff.js';
import { emitRestoredQuestionOwnerInputAccepted } from '../../../desktop/src/main/agent-island/restoredQuestionEvents.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL } from '../../../desktop/src/shared/agentIsland.js';
import { createEventHub } from '../events.mjs';
import { createHostService } from '../service.mjs';
import { listRunningSessions } from '../sessions.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostSessionActivityTracker } from '../agent/session-status-activity.js';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createUserInputEnqueue } from '../agent/user-input.js';
import { createHostAsyncQuestionController } from '../agent/asyncUserQuestionsCore.js';
import { createHostDeviceLink } from '../device-link.js';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostRestoredQuestions } from './restored-questions.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function setupRestoredDb(
  t: import('node:test').TestContext,
  sessionIds: string[],
  ownerId = 'owner-1',
  options: { autoCleanup?: boolean } = {},
) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    schema.sessions,
    schema.messages,
    schema.taskTags,
    schema.sessionTaskTags,
    schema.orcaWorkers,
    schema.orcaTeams,
    schema.botSessionLinks,
    schema.botProfiles,
    schema.botProfileVersions,
    schema.botDelegations,
    schema.botDirectMessageThreads,
    schema.botDirectMessages,
    schema.recentWorkdirs,
    schema.projectAliases,
    schema.schedules,
    schema.scheduleRuns,
    schema.scheduleSessionLatestRuns,
    schema.agentInputQueueSnapshots,
    schema.pluginTaskRequests,
  ]) {
    const columns = Object.values(getTableColumns(table)).map((column) => `"${column.name}" ${column.getSQLType()}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.exec(`
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    CREATE UNIQUE INDEX uniq_agent_input_queue_snapshots_session ON agent_input_queue_snapshots(session_id);
    CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE TABLE shared_task_events (
      shared_task_id TEXT,
      session_id TEXT,
      revision INTEGER,
      kind TEXT,
      terminal INTEGER,
      snapshot TEXT,
      recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision)
    );
  `);
  for (const sid of sessionIds) {
    sqlite.prepare(
      "INSERT INTO sessions (id, source, status, agent_kind, model, working_dir, title, created_at, updated_at) VALUES (?, 'desktop', 'active', 'cc', 'test-model', '/tmp', ?, 1, 1)",
    ).run(sid, `Task ${sid}`);
  }
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, ownerId);
  const cleanup = () => {
    clearCurrentDbClient(client);
    sqlite.close();
  };
  if (options.autoCleanup !== false) t.after(cleanup);
  return { sqlite, client, cleanup };
}

function insertAsyncQuestionRow(
  sqlite: Database.Database,
  sessionId: string,
  clientId: string,
  requestId: string,
  options: { status?: string; withdrawalReason?: string | null; createdAt?: number; rewindAt?: number | null } = {},
) {
  const content = JSON.stringify({
    requestId,
    delivery: 'async',
    status: options.status ?? 'cancelled',
    ...(options.withdrawalReason !== undefined ? { withdrawalReason: options.withdrawalReason } : {}),
    questions: [{ question: `Question ${requestId}?`, header: 'Confirm', options: [{ label: 'Yes' }] }],
  });
  sqlite.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(clientId, clientId, sessionId, 'ask_user', content, options.createdAt ?? 10_000, options.rewindAt ?? null);
}

function createPersistMessageFn(sqlite: Database.Database) {
  return async (sessionId: string, body: {
    clientId: string;
    role: string;
    content: unknown;
    agentMeta?: unknown;
    createdAt?: number;
  }) => {
    const content = typeof body.content === 'string' ? body.content : JSON.stringify(body.content);
    const agentMeta = body.agentMeta === undefined || body.agentMeta === null
      ? null
      : (typeof body.agentMeta === 'string' ? body.agentMeta : JSON.stringify(body.agentMeta));
    const createdAt = body.createdAt ?? Date.now();
    sqlite.prepare(
      'INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(body.clientId, body.clientId, sessionId, body.role, content, agentMeta, createdAt);
    return {
      id: body.clientId,
      clientId: body.clientId,
      sessionId,
      role: body.role,
      content,
      agentMeta,
      createdAt: new Date(createdAt).toISOString(),
    };
  };
}

function createPendingQuestionStubSession(id: string, pendingRequestIds: string[]) {
  return {
    id,
    agentKind: 'claude-code' as const,
    remoteHostId: null,
    agentDeviceId: null,
    getStatus: () => 'active' as const,
    manageAsyncUserQuestions: (input: { action: string }) =>
      input.action === 'list'
        ? { questions: pendingRequestIds.map((request_id) => ({ request_id, question: `Question ${request_id}?`, status: 'pending' as const })) }
        : { results: [] },
  };
}

test('Host shutdown handoff restores unanswered questions for Desktop and Mobile, preserves TTL across restart, and clears on dismiss', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-restored-q-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const { sqlite } = setupRestoredDb(t, ['s1', 'w1', 'a1']);
  sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'a1'").run();

  let clock = 1_700_000_000_000;
  const ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const hub1 = createEventHub();
  const s1 = createPendingQuestionStubSession('s1', ['req-1', 'req-2']);
  const w1 = createPendingQuestionStubSession('w1', ['req-worker']);
  const a1 = createPendingQuestionStubSession('a1', ['req-archived']);
  const persistIds = new Map<string, string>([
    ['s1:req-1', 'card-1'],
    ['s1:req-2', 'card-2'],
    ['w1:req-worker', 'card-worker'],
    ['a1:req-archived', 'card-archived'],
  ]);
  insertAsyncQuestionRow(sqlite, 's1', 'card-1', 'req-1', { status: 'cancelled', createdAt: clock - 1_000 });
  insertAsyncQuestionRow(sqlite, 's1', 'card-2', 'req-2', { status: 'cancelled', createdAt: clock - 500 });
  insertAsyncQuestionRow(sqlite, 'w1', 'card-worker', 'req-worker', { status: 'cancelled', createdAt: clock - 500 });
  insertAsyncQuestionRow(sqlite, 'a1', 'card-archived', 'req-archived', { status: 'cancelled', createdAt: clock - 500 });

  const host1 = createHostRestoredQuestions({
    getMaker: () => ({ listActiveSessions: () => [s1, w1, a1] }),
    pendingAsyncQuestionPersistId: (sid, reqId) => persistIds.get(`${sid}:${reqId}`),
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ownerStamp,
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub1.publish(event),
    onProjectionChanged: () => {},
    onActivityChanged: () => {},
    isOrcaWorker: (sid) => sid === 'w1',
    now: () => clock,
  });
  t.after(() => host1.dispose());
  hub1.subscribe(host1.handleEvent);
  host1.hydrateForOwner(profileDir, 'owner-1');
  hub1.publish({ type: 'interaction_request', sessionId: 's1', request: { requestId: 'req-1', kind: 'ask_user_question', delivery: 'async' } });
  hub1.publish({ type: 'interaction_request', sessionId: 'w1', request: { requestId: 'req-worker', kind: 'ask_user_question', delivery: 'async' } });
  hub1.publish({ type: 'interaction_request', sessionId: 'a1', request: { requestId: 'req-archived', kind: 'ask_user_question', delivery: 'async' } });
  host1.handOffOnShutdown();
  host1.reset();

  clock += 60_000;
  const hub2 = createEventHub();
  const pushes: Array<Record<string, unknown>> = [];
  const emittedActivity: Array<Record<string, unknown>> = [];
  const projectionPushes: string[] = [];
  hub2.subscribe((event: unknown) => pushes.push(event as Record<string, unknown>));

  let tracker2!: ReturnType<typeof createHostSessionActivityTracker>;
  const host2 = createHostRestoredQuestions({
    getMaker: () => ({ listActiveSessions: () => [] }),
    pendingAsyncQuestionPersistId: () => undefined,
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ownerStamp,
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub2.publish(event),
    onProjectionChanged: (sid) => { projectionPushes.push(sid); },
    onActivityChanged: (sid, details) => tracker2.onRestoredQuestionsChanged(sid, details),
    isOrcaWorker: (sid) => sid === 'w1',
    now: () => clock,
  });
  t.after(() => host2.dispose());
  tracker2 = createHostSessionActivityTracker({
    emit: (payload) => emittedActivity.push(payload as unknown as Record<string, unknown>),
    minIntervalMs: 0,
    isOrcaWorker: (sid) => sid === 'w1',
    restoredQuestions: host2,
    now: () => clock,
  });
  t.after(() => tracker2.dispose());

  host2.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => host2.listAwaiting().length === 1);

  assert.deepEqual(host2.listAwaiting(), ['s1']);
  assert.deepEqual(projectionPushes, ['s1']);
  const awaitingPush = pushes.find((event) => event.type === 'plugin_push'
    && event.channel === AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL);
  assert.ok(awaitingPush);
  assert.deepEqual(awaitingPush.ownerStamp, ownerStamp);
  assert.equal(requiresNativeOwnerEvent(awaitingPush as any), true);

  const service = createHostService({
    restoredQuestions: host2,
    input: {
      projection: async (sid: string) => ({ sessionId: sid, pendingQueue: [], ...host2.projection(sid) }),
    },
  });
  await assert.rejects(
    service('/api/agent-island/restored-awaiting-questions', {}, { caller: 'web:test' }),
    { code: 'PERMISSION_DENIED' },
  );
  const desktopAwaiting = await service('/api/agent-island/restored-awaiting-questions', {}, { trustedNativeClient: true });
  assert.deepEqual(desktopAwaiting, { status: 200, body: ['s1'] });

  const desktopCards = await service(
    '/api/agent-island/restored-question-cards',
    { sessionId: 's1', options: { verify: true } },
    { trustedNativeClient: true },
  );
  assert.equal(desktopCards.status, 200);
  const batch = (desktopCards.body as { batch: string; cards: Array<{ clientId: string; requestId: string; until: number }> }).batch;
  const originalUntil = (desktopCards.body as { cards: Array<{ until: number }> }).cards[1].until;
  assert.deepEqual(
    (desktopCards.body as { cards: Array<{ clientId: string; requestId: string }> }).cards.map((c) => [c.clientId, c.requestId]),
    [['card-1', 'req-1'], ['card-2', 'req-2']],
  );

  const mobileProjection = await service('/api/input/projection', { sessionId: 's1' }, { caller: 'device:mobile' });
  assert.deepEqual(mobileProjection.body, {
    sessionId: 's1',
    pendingQueue: [],
    restoredQuestionClientIds: ['card-1', 'card-2'],
    restoredQuestionBatch: batch,
  });

  const replayed: Array<Record<string, unknown>> = [];
  tracker2.replay((payload) => replayed.push(payload as unknown as Record<string, unknown>));
  assert.deepEqual(replayed.map((r) => ({ id: r.sessionId, phase: r.phase, attention: r.attention, isTurnRunning: r.isTurnRunning })), [
    { id: 's1', phase: 'needs-interaction', attention: true, isTurnRunning: false },
  ]);
  assert.equal(tracker2.getSessionActivityMap(['s1']).get('s1')?.phase, 'needs-interaction');
  assert.equal(tracker2.getForegroundTaskActivity()?.waitingCount, 1);

  const activeV2 = listRunningSessions(
    { listActiveSessions: () => [] },
    { summary: true, snapshotVersion: 2 },
    tracker2.getSessionActivityMap,
    undefined,
    tracker2.getPublishableActivityMap,
  ) as { format: string; sessions: Array<Record<string, unknown>> };
  assert.equal(activeV2.format, 'active-sessions-v2');
  assert.equal(activeV2.sessions.length, 1);
  assert.equal(activeV2.sessions[0].sessionId, 's1');
  assert.equal(activeV2.sessions[0].activityPhase, 'needs-interaction');
  assert.equal(activeV2.sessions[0].activityAttention, true);
  assert.equal(activeV2.sessions[0].isTurnRunning, false);

  const localV2 = listRunningSessions(
    { listActiveSessions: () => [] },
    { summary: true, snapshotVersion: 2 },
    () => host2.mergeActivityMap(),
    undefined,
    () => host2.mergePublishableActivityMap(),
  ) as { format: string; sessions: Array<Record<string, unknown>> };
  assert.deepEqual(localV2.sessions.map((row) => [row.sessionId, row.activityPhase, row.activityAttention]), [
    ['s1', 'needs-interaction', true],
  ]);

  host2.noteInputAccepted('s1', `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:first`);
  assert.deepEqual(host2.projection('s1'), { restoredQuestionClientIds: ['card-2'], restoredQuestionBatch: batch });

  clock += 300_000;
  host2.handOffOnShutdown();
  const handoffAfterSecondStop = takeUnreadHandoff(profileDir, 'owner-1', clock);
  assert.equal(handoffAfterSecondStop.awaitingQuestions.length, 1);
  assert.equal(handoffAfterSecondStop.awaitingQuestions[0].questions?.length, 1);
  assert.equal(handoffAfterSecondStop.awaitingQuestions[0].questions?.[0].clientId, 'card-2');
  assert.equal(handoffAfterSecondStop.awaitingQuestions[0].questions?.[0].until, originalUntil);

  const staleDismiss = await service(
    '/api/agent-island/completion-action',
    { sessionId: 's1', action: 'dismiss-restored-questions', token: 'wrong-batch' },
    { trustedNativeClient: true },
  );
  assert.deepEqual(staleDismiss, { status: 200, body: false });
  assert.deepEqual(host2.listAwaiting(), ['s1']);

  const okDismiss = await service(
    '/api/agent-island/completion-action',
    { sessionId: 's1', action: 'dismiss-restored-questions', token: batch },
    { trustedNativeClient: true },
  );
  assert.deepEqual(okDismiss, { status: 200, body: true });
  assert.deepEqual(host2.listAwaiting(), []);
  assert.deepEqual(host2.projection('s1'), { restoredQuestionClientIds: [] });
  assert.equal(emittedActivity.at(-1)?.phase, 'completed');
  assert.equal(emittedActivity.at(-1)?.attention, false);
});

test('Host delivers restored question answer only once across concurrent enqueue/steer and releases claim on pre-acceptance failure', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-single-delivery-'));
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-1' });
  const { sqlite, cleanup: cleanupDb } = setupRestoredDb(t, ['s1'], 'owner-1', { autoCleanup: false });
  const now = 1_700_000_000_000;
  insertAsyncQuestionRow(sqlite, 's1', 'card-1', 'req-1', { status: 'cancelled', createdAt: now - 1_000 });
  insertAsyncQuestionRow(sqlite, 's1', 'card-2', 'req-2', { status: 'cancelled', createdAt: now - 500 });
  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [{
    sessionId: 's1',
    until: now + 3_600_000,
    questions: [
      { clientId: 'card-1', requestId: 'req-1', until: now + 3_600_000 },
      { clientId: 'card-2', requestId: 'req-2', until: now + 3_600_000 },
    ],
  }]);

  const hub = createEventHub();
  const maker = createFakeMaker();
  let queue!: ReturnType<typeof createInputQueue>;
  const restored = createHostRestoredQuestions({
    getMaker: () => maker as any,
    pendingAsyncQuestionPersistId: () => undefined,
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub.publish(event),
    onProjectionChanged: (sid) => queue.publishRestoredQuestions(sid),
    onActivityChanged: () => {},
    now: () => now,
  });

  queue = createInputQueue({
    hub,
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    readSession: async () => ({
      id: 's1',
      agentKind: 'cc',
      model: 'test-model',
      providerId: 'xd',
      workingDir: '/tmp',
      status: 'active',
    }),
    persistMessage: createPersistMessageFn(sqlite),
    restoredQuestions: restored,
  });
  t.after(async () => {
    await queue.dispose();
    restored.dispose();
    cleanupDb();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => restored.projection('s1').restoredQuestionClientIds.length === 2);

  const enqueueUser = createUserInputEnqueue({
    getOwner: getCurrentDbClientSnapshot,
    enqueue: (sid, item, opts) => queue.enqueue(sid, item, undefined, opts),
  });

  await queue.setInteractionLock('s1', 'hold-for-concurrency', true);
  const failedSteer = await queue.steer(
    's1',
    { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:steer-blocked`, text: 'Answer A' },
    undefined,
    { restoredQuestion: true },
  );
  assert.equal(failedSteer, false);

  const firstClientId = `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:phone`;
  const secondClientId = `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:desktop`;
  const [firstResult, secondResult] = await Promise.allSettled([
    enqueueUser('s1', { clientId: firstClientId, text: 'Phone answer' }, { restoredQuestion: true }),
    enqueueUser('s1', { clientId: secondClientId, text: 'Desktop answer' }, { restoredQuestion: true }),
  ]);
  assert.equal(firstResult.status, 'fulfilled');
  assert.equal(secondResult.status, 'rejected');
  assert.match(String(secondResult.reason), new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED));

  await assert.rejects(
    queue.steer('s1', { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:late-steer`, text: 'Late steer' }, undefined, { restoredQuestion: true }),
    new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
  );

  const retrySame = await enqueueUser('s1', { clientId: firstClientId, text: 'Phone answer' }, { restoredQuestion: true }) as { pendingQueue: Array<{ clientId: string }> };
  assert.equal(retrySame.pendingQueue.filter((item) => item.clientId === firstClientId).length, 1);

  await queue.remove('s1', firstClientId);
  const desktopAfterRemove = await enqueueUser('s1', { clientId: secondClientId, text: 'Desktop answer' }, { restoredQuestion: true }) as { pendingQueue: Array<{ clientId: string }> };
  assert.equal(desktopAfterRemove.pendingQueue.some((item) => item.clientId === secondClientId), true);

  await queue.setInteractionLock('s1', 'hold-for-concurrency', false);
  await waitFor(() => (maker.getSession('s1')?.sent.length ?? 0) === 1);
  assert.deepEqual(maker.getSession('s1')?.sent, ['Desktop answer']);
  assert.deepEqual(restored.projection('s1').restoredQuestionClientIds, ['card-2']);

  await assert.rejects(
    enqueueUser('s1', { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:after-commit`, text: 'Duplicate' }, { restoredQuestion: true }),
    new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
  );

  const steeredSecond = await queue.steer(
    's1',
    { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-2:steer-ok`, text: 'Steer answer 2' },
    undefined,
    { restoredQuestion: true },
  );
  assert.equal(steeredSecond, true);
  await waitFor(() => restored.listAwaiting().length === 0);
  assert.deepEqual(restored.projection('s1'), { restoredQuestionClientIds: [] });
  assert.deepEqual(maker.getSession('s1')?.sent, ['Desktop answer', 'steer:Steer answer 2']);
  maker.getSession('s1')?.emit({ type: 'done', data: {} });
});

test('Host never resurfaces answered, withdrawn, rewound, cleared, archived, or deleted questions and does not hand off on logout', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-no-resurface-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const { sqlite } = setupRestoredDb(t, ['s-answered', 's-withdrawn', 's-rewound', 's-cleared', 's-deleted', 's-live']);
  const now = 1_700_000_000_000;

  insertAsyncQuestionRow(sqlite, 's-answered', 'c-ans', 'req-ans', { status: 'cancelled', createdAt: now - 5_000 });
  sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', 'done', ?)")
    .run('u-ans', `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-ans:1`, 's-answered', now - 2_000);
  insertAsyncQuestionRow(sqlite, 's-withdrawn', 'c-wd', 'req-wd', { status: 'cancelled', withdrawalReason: 'superseded', createdAt: now - 5_000 });
  insertAsyncQuestionRow(sqlite, 's-rewound', 'c-rw', 'req-rw', { status: 'cancelled', createdAt: now - 5_000, rewindAt: now - 1_000 });
  insertAsyncQuestionRow(sqlite, 's-cleared', 'c-cl', 'req-cl', { status: 'cancelled', createdAt: now - 5_000 });
  sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(now - 1_000, 's-cleared');
  insertAsyncQuestionRow(sqlite, 's-deleted', 'c-del', 'req-del', { status: 'cancelled', createdAt: now - 5_000 });
  sqlite.prepare("UPDATE sessions SET status = 'deleted' WHERE id = 's-deleted'").run();
  insertAsyncQuestionRow(sqlite, 's-live', 'c-live', 'req-live', { status: 'cancelled', createdAt: now - 5_000 });

  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [
    { sessionId: 's-answered', until: now + 3_600_000, questions: [{ clientId: 'c-ans', requestId: 'req-ans', until: now + 3_600_000 }] },
    { sessionId: 's-withdrawn', until: now + 3_600_000, questions: [{ clientId: 'c-wd', requestId: 'req-wd', until: now + 3_600_000 }] },
    { sessionId: 's-rewound', until: now + 3_600_000, questions: [{ clientId: 'c-rw', requestId: 'req-rw', until: now + 3_600_000 }] },
    { sessionId: 's-cleared', until: now + 3_600_000, questions: [{ clientId: 'c-cl', requestId: 'req-cl', until: now + 3_600_000 }] },
    { sessionId: 's-deleted', until: now + 3_600_000, questions: [{ clientId: 'c-del', requestId: 'req-del', until: now + 3_600_000 }] },
    { sessionId: 's-live', until: now + 3_600_000, questions: [{ clientId: 'c-live', requestId: 'req-live', until: now + 3_600_000 }] },
  ]);

  const hub = createEventHub();
  const restored = createHostRestoredQuestions({
    getMaker: () => ({ listActiveSessions: () => [] }),
    pendingAsyncQuestionPersistId: () => undefined,
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub.publish(event),
    onProjectionChanged: () => {},
    onActivityChanged: () => {},
    now: () => now,
  });
  t.after(() => restored.dispose());
  hub.subscribe(restored.handleEvent);

  restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => restored.listAwaiting().length === 1);
  assert.deepEqual(restored.listAwaiting(), ['s-live']);

  sqlite.prepare("UPDATE messages SET content = ? WHERE client_id = 'c-live'").run(JSON.stringify({
    requestId: 'req-live',
    delivery: 'async',
    status: 'cancelled',
    withdrawalReason: 'withdrawn',
    questions: [{ question: 'Still there?' }],
  }));
  assert.equal(await restored.listCards('s-live', { verify: true }), null);
  assert.deepEqual(restored.listAwaiting(), []);

  insertAsyncQuestionRow(sqlite, 's-live', 'c-live-2', 'req-live-2', { status: 'cancelled', createdAt: now - 1_000 });
  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [
    { sessionId: 's-live', until: now + 3_600_000, questions: [{ clientId: 'c-live-2', requestId: 'req-live-2', until: now + 3_600_000 }] },
  ]);
  restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => restored.listAwaiting().length === 1);
  assert.deepEqual(restored.listAwaiting(), ['s-live']);

  hub.publish({ type: 'session_changed', sessionId: 's-live', patch: { clearedAt: new Date(now).toISOString() } });
  assert.deepEqual(restored.listAwaiting(), []);

  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [
    { sessionId: 's-live', until: now + 3_600_000, questions: [{ clientId: 'c-live-2', requestId: 'req-live-2', until: now + 3_600_000 }] },
  ]);
  restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => restored.listAwaiting().length === 1);
  hub.publish({ type: 'session_changed', sessionId: 's-live', action: 'delete', status: 'deleted' });
  assert.deepEqual(restored.listAwaiting(), []);

  restored.reset();
  restored.handOffOnShutdown();
  assert.deepEqual(takeUnreadHandoff(profileDir, 'owner-1', now).awaitingQuestions, []);
});

test('Host isolates guest and synthetic inputs from clearing and clears on owner input, private IM, blocking, and live async answers', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-owner-clear-'));
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-1' });
  const { sqlite, cleanup: cleanupDb } = setupRestoredDb(t, ['s1', 's-im', 's-blocking', 's-async'], 'owner-1', { autoCleanup: false });
  const now = 1_700_000_000_000;
  for (const [sid, cid, reqId] of [
    ['s1', 'c-1', 'req-1'],
    ['s-im', 'c-im', 'req-im'],
    ['s-blocking', 'c-blk', 'req-blk'],
    ['s-async', 'c-async', 'req-async'],
  ] as const) {
    insertAsyncQuestionRow(sqlite, sid, cid, reqId, { status: 'cancelled', createdAt: now - 5_000 });
  }
  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [
    { sessionId: 's1', until: now + 3_600_000, questions: [{ clientId: 'c-1', requestId: 'req-1', until: now + 3_600_000 }] },
    { sessionId: 's-im', until: now + 3_600_000, questions: [{ clientId: 'c-im', requestId: 'req-im', until: now + 3_600_000 }] },
    { sessionId: 's-blocking', until: now + 3_600_000, questions: [{ clientId: 'c-blk', requestId: 'req-blk', until: now + 3_600_000 }] },
    { sessionId: 's-async', until: now + 3_600_000, questions: [{ clientId: 'c-async', requestId: 'req-async', until: now + 3_600_000 }] },
  ]);

  const hub = createEventHub();
  const maker = createFakeMaker();
  const attachAsyncHooks = async (id: string) => {
    const s = await maker.createSession({ id, agentKind: 'claude-code', model: 'test-model', workingDir: '/tmp' }) as any;
    let interactionListener: ((req: unknown) => Promise<unknown>) | null = null;
    let asyncDispatcher: ((...args: any[]) => Promise<void>) | null = null;
    s.setInteractionListener = (fn: ((req: unknown) => Promise<unknown>) | null) => { interactionListener = fn; };
    s.setAsyncQuestionAnswerDispatcher = (fn: (...args: any[]) => Promise<void>) => { asyncDispatcher = fn; };
    s.triggerInteraction = (req: unknown) => interactionListener!(req);
    s.submitAsyncQuestionAnswer = async (requestId: string, decision: { answers?: Record<string, string> }) => {
      if (!asyncDispatcher) return false;
      const text = JSON.stringify(decision.answers ?? {});
      await asyncDispatcher(text, new AbortController().signal, requestId, text, null);
      return true;
    };
    return s;
  };
  const s1 = await attachAsyncHooks('s1');
  const sAsync = await attachAsyncHooks('s-async');
  const sBlocking = await attachAsyncHooks('s-blocking');

  let queue!: ReturnType<typeof createInputQueue>;
  const restored = createHostRestoredQuestions({
    getMaker: () => maker as any,
    pendingAsyncQuestionPersistId: () => undefined,
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub.publish(event),
    onProjectionChanged: (sid) => queue.publishRestoredQuestions(sid),
    onActivityChanged: () => {},
    now: () => now,
  });

  queue = createInputQueue({
    hub,
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    readSession: async (id: string) => ({
      id,
      agentKind: 'cc',
      model: 'test-model',
      providerId: 'xd',
      workingDir: '/tmp',
      status: 'active',
    }),
    persistMessage: createPersistMessageFn(sqlite),
    restoredQuestions: restored,
  });
  t.after(async () => {
    await queue.dispose();
    restored.dispose();
    cleanupDb();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => restored.listAwaiting().length === 4);

  const enqueueUser = createUserInputEnqueue({
    getOwner: getCurrentDbClientSnapshot,
    enqueue: (sid, item, opts) => queue.enqueue(sid, item, undefined, opts),
  });
  const sharedGuest = {
    sharedTaskId: 'share-1',
    author: { accountId: 'guest-1', displayName: 'Guest', sessionId: 's1' },
    isCurrent: () => true,
    authorize: () => true,
  };
  await assert.rejects(
    () => runDeviceLinkInvokeContext({
      controllerDeviceId: 'guest-peer',
      channel: 'maker:input:enqueue',
      sharedTask: sharedGuest as any,
    }, () => enqueueUser('s1', { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:guest`, text: 'Guest reserved prefix' }, { restoredQuestion: true })),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    async () => runDeviceLinkInvokeContext({
      controllerDeviceId: 'guest-peer',
      channel: 'maker:input:steer',
      sharedTask: sharedGuest as any,
    }, () => queue.steer('s1', { clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:guest-steer`, text: 'Guest reserved steer' } as any, undefined, { restoredQuestion: true })),
    /PERMISSION_DENIED/,
  );
  assert.equal(s1.sent.length, 0);

  await runDeviceLinkInvokeContext({
    controllerDeviceId: 'guest-peer',
    channel: 'maker:input:enqueue',
    sharedTask: sharedGuest as any,
  }, () => enqueueUser('s1', { clientId: 'guest-ordinary-1', text: 'Guest ordinary message' }, {}));
  await waitFor(() => s1.sent.length === 1);
  s1.emit({ type: 'done', data: {} });
  await restored.refresh('s1');
  assert.deepEqual(restored.projection('s1').restoredQuestionClientIds, ['c-1']);

  sqlite.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('legacy-guest-reply', `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-1:legacy-guest`, 's1', 'user', '"guest"',
    JSON.stringify({ sharedTaskAuthor: sharedGuest.author }), now + 10);
  await restored.refresh('s1');
  assert.deepEqual(restored.projection('s1').restoredQuestionClientIds, ['c-1']);

  await enqueueUser('s1', { clientId: 'synth-1', text: `${UI_ACTION_TRIGGER_PREFIX} auto trigger` }, {});
  await waitFor(() => s1.sent.length === 2);
  s1.emit({ type: 'done', data: {} });
  assert.deepEqual(restored.projection('s1').restoredQuestionClientIds, ['c-1']);

  await enqueueUser('s1', { clientId: 'owner-normal-1', text: 'Owner follow-up message' }, {});
  await waitFor(() => restored.projection('s1').restoredQuestionClientIds.length === 0);
  s1.emit({ type: 'done', data: {} });
  assert.deepEqual(restored.projection('s1'), { restoredQuestionClientIds: [] });

  emitRestoredQuestionOwnerInputAccepted('s-im');
  assert.equal(restored.listAwaiting().includes('s-im'), false);

  const broker = createInteractionBroker({ hub });
  broker.attach(sAsync, 's-async');
  broker.attach(sBlocking, 's-blocking');

  void sBlocking.triggerInteraction({ requestId: 'live-blk-1', kind: 'ask_user_question', delivery: 'blocking', questions: [{ question: 'Pick one?' }] });
  const pendingBefore = broker.getPending('live-blk-1');
  const resolvedByOwner = broker.respond('s-blocking', 'live-blk-1', { kind: 'ask_user_question', answers: { q: 'A' } });
  assert.equal(resolvedByOwner, true);
  if (resolvedByOwner && pendingBefore?.request.kind === 'ask_user_question' && pendingBefore.request.delivery !== 'async') {
    restored.noteAcceptedUserInput(pendingBefore.sessionId);
  }
  assert.equal(restored.listAwaiting().includes('s-blocking'), false);

  const asyncController = createHostAsyncQuestionController({
    isCurrent: () => true,
    isBoundaryPending: () => false,
    isProfileHeld: () => false,
    getSession: (id) => maker.getSession(id) as any,
    isExecutionPaused: () => false,
    getProjection: (id) => queue.projection(id),
    steer: (id, item, control) => queue.steer(id, item, control),
    enqueue: (id, item) => queue.enqueue(id, item),
    resume: (id) => queue.resume(id),
    getPending: (reqId) => broker.getPending(reqId),
    settleInteraction: (sid, reqId, decision, replyClientId) =>
      broker.respond(sid, reqId, decision, { replyClientId, allowPersistedAttachments: true, force: true }),
    reconcilePending: () => false,
    reconcileHistory: () => {},
    noteUserAnswer: (sid, cid) => restored.noteUserInput(sid, cid),
  });
  asyncController.bindSession(sAsync);
  void sAsync.triggerInteraction({ requestId: 'live-async-1', kind: 'ask_user_question', delivery: 'async', questions: [{ question: 'Live async?' }] });

  const guestAsyncResult = await runDeviceLinkInvokeContext({
    controllerDeviceId: 'guest-peer',
    channel: 'maker:resolve-interaction',
    sharedTask: {
      sharedTaskId: 'share-async',
      author: { accountId: 'guest-1', displayName: 'Guest', sessionId: 's-async' },
      isCurrent: () => true,
      authorize: () => true,
    } as any,
  }, () => asyncController.respondIfAsyncQuestion({
    sessionId: 's-async',
    requestId: 'live-async-1',
    decision: { kind: 'ask_user_question', answers: { q: 'Guest answer' } },
    trustedLocalRenderer: false,
    remote: true,
  }));
  assert.deepEqual(guestAsyncResult, { accepted: true });
  await waitFor(() => sAsync.sent.length === 1);
  sAsync.emit({ type: 'done', data: {} });
  assert.equal(restored.listAwaiting().includes('s-async'), true);

  void sAsync.triggerInteraction({ requestId: 'live-async-2', kind: 'ask_user_question', delivery: 'async', questions: [{ question: 'Owner live async?' }] });
  const ownerAsyncResult = await asyncController.respondIfAsyncQuestion({
    sessionId: 's-async',
    requestId: 'live-async-2',
    decision: { kind: 'ask_user_question', answers: { q: 'Owner answer' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(ownerAsyncResult, { accepted: true });
  await waitFor(() => sAsync.sent.length === 2);
  await waitFor(() => !restored.listAwaiting().includes('s-async'));
  sAsync.emit({ type: 'done', data: {} });
});

test('Host Device Link exposes restored questions and dismiss to owner mobile while redacting and blocking shared-task guests', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-dl-restored-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'dl-restored-owner' });
  const { sqlite } = setupRestoredDb(t, ['task'], 'dl-restored-owner');
  const now = Date.now();
  insertAsyncQuestionRow(sqlite, 'task', 'card-1', 'req-1', { status: 'cancelled', createdAt: now - 5_000 });
  writeCompletedUnreadHandoff(profile, 'dl-restored-owner', [], [{
    sessionId: 'task',
    until: now + 3_600_000,
    questions: [{ clientId: 'card-1', requestId: 'req-1', until: now + 3_600_000 }],
  }]);

  const taskShare = 'share-restored';
  const taskHostKey = sharedTaskHostPeer(taskShare, 'host');
  const taskGuest = sharedTaskGuestPeer(taskShare, 'member-1', 'guest');
  setSharedTaskDispatchHost({
    activeSharedTaskIds: () => [taskShare],
    detail: () => ({ sharedTaskId: taskShare, sessionId: 'task', status: 'active' }),
    refresh: async () => {},
    peerStatus: (peer: string) => (peer === taskGuest ? 'available' : 'unavailable'),
    capturePeer: (peer: string) => (peer === taskGuest
      ? {
          author: { sharedTaskId: taskShare, sessionId: 'task', accountId: 'guest-acct', displayName: 'Guest' },
          isCurrent: () => true,
          authorize: () => true,
        }
      : null),
  } as any);

  const hub = createEventHub();
  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host: ReturnType<typeof createHostDeviceLink> | undefined;
  let mobile: DeviceLinkClient | undefined;
  let guest: DeviceLinkClient | undefined;

  let refreshedCount = 0;
  const restored = createHostRestoredQuestions({
    getMaker: () => ({ listActiveSessions: () => [] }),
    pendingAsyncQuestionPersistId: () => undefined,
    readClaudeIdleMinutes: () => 30,
    readOwnerStamp: () => ({ dataOwnerId: 'dl-restored-owner', ownerGeneration: 1 }),
    isBoundaryPending: () => false,
    isProfileWriteBlocked: () => false,
    publish: (event) => hub.publish(event),
    onProjectionChanged: (sid) => {
      hub.publish({
        type: 'input_projection',
        sessionId: sid,
        projection: { sessionId: sid, pendingQueue: [], queuePaused: false, ...restored.projection(sid) },
      });
    },
    onActivityChanged: (sid, details) => host?.onRestoredQuestionsChanged(sid, details),
    now: () => now,
  });

  t.after(async () => {
    restored.dispose();
    setSharedTaskDispatchHost(null);
    mobile?.stop();
    guest?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|mobile|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: `synthetic-${id === 'guest' ? 'other' : 'same'}-user`,
            capabilities: [SHARED_TASK_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-1' } : { role: 'host' };
        const sharedTask = frame.sharedTask && { ...frame.sharedTask, source };
        sockets.get(frame.dst)!.send(JSON.stringify({ ...frame, src: id, ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;

  const restoredProxy = {
    ...restored,
    refresh: async (sid: string) => {
      refreshedCount += 1;
      return restored.refresh(sid);
    },
  };

  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async (route: string, body: unknown) => {
      if (route === '/api/input/projection') {
        const sid = String((body as { sessionId?: string }).sessionId ?? '');
        return {
          status: 200,
          body: { sessionId: sid, pendingQueue: [], queuePaused: false, ...restored.projection(sid) },
        };
      }
      if (route === '/api/runtime/sessions') {
        const options = (body as { options?: { summary?: boolean; snapshotVersion?: number } }).options;
        return {
          status: 200,
          body: options?.summary && options?.snapshotVersion === 2
            ? { format: 'active-sessions-v2', sessions: [] }
            : [],
        };
      }
      return { status: 404, body: { message: `unexpected ${route}` } };
    },
    subscribe: (listener: (event: Record<string, unknown>) => void) => hub.subscribe(listener),
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => { throw new Error('unused'); },
    disableShareAvailability: async () => { throw new Error('unused'); },
    restoredQuestions: restoredProxy,
  } as any);

  restored.hydrateForOwner(profile, 'dl-restored-owner');
  await waitFor(() => restored.listAwaiting().length === 1);

  const mobilePushes: Array<{ channel: string; payload: any }> = [];
  const guestPushes: Array<{ channel: string; payload: any }> = [];
  mobile = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-mobile',
    getHello: () => ({ platform: 'ios', deviceName: 'Phone', appVersion: 'test', busy: false, remoteControlEnabled: false, capabilities: [SHARED_TASK_CAPABILITY] }),
    createWebSocket: async (wsUrl, headers) => new WebSocket(wsUrl, { headers }) as any,
  });
  guest = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-guest',
    getHello: () => ({ platform: 'ios', deviceName: 'Guest Phone', appVersion: 'test', busy: false, remoteControlEnabled: false, capabilities: [SHARED_TASK_CAPABILITY] }),
    createWebSocket: async (wsUrl, headers) => new WebSocket(wsUrl, { headers }) as any,
  });
  t.after(mobile.onFrame((frame) => {
    if (frame.kind === 'push' && frame.payload) mobilePushes.push(frame.payload as { channel: string; payload: any });
  }));
  t.after(guest.onFrame((frame) => {
    if (frame.kind === 'push' && frame.payload) guestPushes.push(frame.payload as { channel: string; payload: any });
  }));

  await host.setEnabled(true);
  mobile.start();
  guest.start();
  await waitFor(() => host!.state().status === 'online' && mobile!.getStatus() === 'online' && guest!.getStatus() === 'online');

  await mobile.openLink('host', { controllerName: 'mobile', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  await guest.openLink(taskHostKey, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  assert.equal((await mobile.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions', 'session:task'] }] })).ok, true);
  assert.equal((await guest.invoke(taskHostKey, { channel: 'device-link:subscribe', args: [{ topics: ['session:task'] }] })).ok, true);
  await waitFor(() => mobilePushes.some((p) => p.channel === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task' && p.payload?.phase === 'needs-interaction'));
  const mobileActivity = mobilePushes.find((p) => p.channel === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task');
  assert.equal(mobileActivity?.payload?.isTurnRunning, false);

  const mobileListActive = await mobile.invoke('host', { channel: MAKER_INVOKE.LIST_ACTIVE, args: [{ summary: true, snapshotVersion: 2 }] });
  assert.equal(mobileListActive.ok, true);
  assert.equal((mobileListActive.result as any).sessions.some((s: any) => s.sessionId === 'task' && s.activityPhase === 'needs-interaction' && s.isTurnRunning === false), true);

  const summaryProjection = await mobile.invoke('host', { channel: MAKER_INVOKE.INPUT_GET_PROJECTION, args: ['task', { summary: true }] });
  assert.equal(summaryProjection.ok, true);
  assert.deepEqual(summaryProjection.result, { queuedCount: 0, queuePaused: false });
  assert.equal(refreshedCount, 0);

  const ownerProjection = await mobile.invoke('host', { channel: MAKER_INVOKE.INPUT_GET_PROJECTION, args: ['task'] });
  assert.equal(ownerProjection.ok, true);
  assert.equal(refreshedCount, 1);
  const ownerProjBody = ownerProjection.result as { restoredQuestionClientIds?: string[]; restoredQuestionBatch?: string };
  assert.deepEqual(ownerProjBody.restoredQuestionClientIds, ['card-1']);
  assert.equal(typeof ownerProjBody.restoredQuestionBatch, 'string');

  const guestProjection = await guest.invoke(taskHostKey, { channel: MAKER_INVOKE.INPUT_GET_PROJECTION, args: ['task'] });
  assert.equal(guestProjection.ok, true);
  assert.equal(refreshedCount, 1);
  assert.equal('restoredQuestionClientIds' in (guestProjection.result as Record<string, unknown>), false);
  assert.equal('restoredQuestionBatch' in (guestProjection.result as Record<string, unknown>), false);

  const guestDismiss = await guest.invoke(taskHostKey, {
    channel: 'agent-island:completion-action',
    args: ['task', 'dismiss-restored-questions', ownerProjBody.restoredQuestionBatch],
  });
  assert.equal(guestDismiss.ok, false);
  assert.deepEqual(restored.listAwaiting(), ['task']);

  const mobilePushCountBefore = mobilePushes.length;
  const guestPushCountBefore = guestPushes.length;
  const mobileDismiss = await mobile.invoke('host', {
    channel: 'agent-island:completion-action',
    args: ['task', 'dismiss-restored-questions', ownerProjBody.restoredQuestionBatch],
  });
  assert.equal(mobileDismiss.ok, true);
  assert.equal(mobileDismiss.result, true);
  await waitFor(() => mobilePushes.slice(mobilePushCountBefore).some(
    (p) => p.channel === MAKER_PUSH.INPUT_PROJECTION && Array.isArray(p.payload?.restoredQuestionClientIds) && p.payload.restoredQuestionClientIds.length === 0,
  ));
  await waitFor(() => guestPushes.slice(guestPushCountBefore).some((p) => p.channel === MAKER_PUSH.INPUT_PROJECTION));
  const guestProjectionPush = guestPushes.slice(guestPushCountBefore).find((p) => p.channel === MAKER_PUSH.INPUT_PROJECTION);
  assert.equal('restoredQuestionClientIds' in (guestProjectionPush?.payload ?? {}), false);
  assert.equal('restoredQuestionBatch' in (guestProjectionPush?.payload ?? {}), false);
});

test('Host delivers a restored question follow-up at most once across graceful shutdown, crash restart, and mobile+desktop replies', async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-once-'));
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-1' });
  const { sqlite, cleanup: cleanupDb } = setupRestoredDb(t, ['s-graceful', 's-crash', 's-dual'], 'owner-1', { autoCleanup: false });
  const now = 1_700_000_000_000;
  insertAsyncQuestionRow(sqlite, 's-graceful', 'c-g1', 'req-g1', { status: 'cancelled', createdAt: now - 5_000 });
  insertAsyncQuestionRow(sqlite, 's-graceful', 'c-g2', 'req-g2', { status: 'cancelled', createdAt: now - 4_000 });
  insertAsyncQuestionRow(sqlite, 's-crash', 'c-cr1', 'req-cr1', { status: 'cancelled', createdAt: now - 5_000 });
  insertAsyncQuestionRow(sqlite, 's-dual', 'c-d1', 'req-d1', { status: 'cancelled', createdAt: now - 5_000 });

  const initialAwaiting = [
    {
      sessionId: 's-graceful',
      until: now + 3_600_000,
      questions: [
        { clientId: 'c-g1', requestId: 'req-g1', until: now + 3_600_000 },
        { clientId: 'c-g2', requestId: 'req-g2', until: now + 3_600_000 },
      ],
    },
    {
      sessionId: 's-crash',
      until: now + 3_600_000,
      questions: [{ clientId: 'c-cr1', requestId: 'req-cr1', until: now + 3_600_000 }],
    },
    {
      sessionId: 's-dual',
      until: now + 3_600_000,
      questions: [{ clientId: 'c-d1', requestId: 'req-d1', until: now + 3_600_000 }],
    },
  ];
  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], initialAwaiting);

  const bootRuntime = () => {
    const hub = createEventHub();
    const maker = createFakeMaker();
    let queue!: ReturnType<typeof createInputQueue>;
    const restored = createHostRestoredQuestions({
      getMaker: () => maker as any,
      pendingAsyncQuestionPersistId: () => undefined,
      hasQueuedFollowUp: (sid, reqId) => queue.hasQueuedFollowUp(sid, reqId),
      readClaudeIdleMinutes: () => 30,
      readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      isBoundaryPending: () => false,
      isProfileWriteBlocked: () => false,
      publish: (event) => hub.publish(event),
      onProjectionChanged: (sid) => queue.publishRestoredQuestions(sid),
      onActivityChanged: () => {},
      now: () => now,
    });
    queue = createInputQueue({
      hub,
      getMaker: () => maker,
      getOwner: getCurrentDbClientSnapshot,
      readOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      statDirectory: async () => ({ isDirectory: () => true }),
      admitLocalRoute: async () => {},
      readSession: async (id: string) => ({
        id,
        agentKind: 'cc',
        model: 'test-model',
        providerId: 'xd',
        workingDir: '/tmp',
        status: 'active',
      }),
      persistMessage: createPersistMessageFn(sqlite),
      persistQueueSnapshot: (sid: string, items: Parameters<typeof saveAgentInputQueueSnapshot>[1]) =>
        saveAgentInputQueueSnapshot(sid, items),
      loadQueueSnapshot: (sid: string) => loadAgentInputQueueSnapshotState(sid),
      getPersistedClientIds: (sid: string, ids: string[]) => getPersistedInputClientIds(sid, ids),
      restoredQuestions: restored,
    });
    const enqueueUser = createUserInputEnqueue({
      getOwner: getCurrentDbClientSnapshot,
      enqueue: (sid, item, opts) => queue.enqueue(sid, item, undefined, opts),
    });
    return { hub, maker, queue, restored, enqueueUser };
  };

  let run1: ReturnType<typeof bootRuntime> | null = bootRuntime();
  let run2: ReturnType<typeof bootRuntime> | null = null;
  t.after(async () => {
    await run1?.queue.dispose();
    run1?.restored.dispose();
    await run2?.queue.dispose();
    run2?.restored.dispose();
    cleanupDb();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  run1.restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => run1!.restored.listAwaiting().length === 3);

  await run1.enqueueUser('s-dual', { clientId: 'dual-blocker', text: 'background turn', origin: { kind: 'scheduler' } }, {});
  await waitFor(() => (run1!.maker.getSession('s-dual')?.sent.length ?? 0) === 1);
  const dualSession1 = run1.maker.getSession('s-dual')!;
  await run1.enqueueUser('s-dual', {
    clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-d1:mobile`,
    text: 'Mobile answer',
  }, { restoredQuestion: true });
  await assert.rejects(
    () => run1!.enqueueUser('s-dual', {
      clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-d1:desktop`,
      text: 'Desktop duplicate answer',
    }, { restoredQuestion: true }),
    new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
  );
  await assert.rejects(
    () => run1!.queue.steer('s-dual', {
      clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-d1:desktop-steer`,
      text: 'Desktop duplicate steer',
    } as any, undefined, { restoredQuestion: true }),
    new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
  );
  dualSession1.emit({ type: 'done', data: {} });
  await waitFor(() => dualSession1.sent.length === 2);
  assert.equal(dualSession1.sent[1], 'Mobile answer');
  assert.equal(run1.queue.hasQueuedFollowUp('s-dual', 'req-d1'), true);
  await assert.rejects(
    () => run1!.enqueueUser('s-dual', {
      clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-d1:desktop-during-turn`,
      text: 'Duplicate while active turn running',
    }, {}),
    new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
  );
  dualSession1.emit({ type: 'done', data: {} });
  await waitFor(() => run1!.restored.projection('s-dual').restoredQuestionClientIds.length === 0);
  await waitFor(() => !run1!.queue.hasQueuedFollowUp('s-dual', 'req-d1'));

  await run1.enqueueUser('s-graceful', { clientId: 'g-blocker', text: 'running turn', origin: { kind: 'scheduler' } }, {});
  await waitFor(() => (run1!.maker.getSession('s-graceful')?.sent.length ?? 0) === 1);
  await run1.enqueueUser('s-graceful', {
    clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-g1:phone`,
    text: 'Graceful queued answer',
  }, { restoredQuestion: true });
  assert.equal(run1.queue.projection('s-graceful').pendingQueue.length, 1);

  await run1.enqueueUser('s-crash', { clientId: 'cr-blocker', text: 'running turn', origin: { kind: 'scheduler' } }, {});
  await waitFor(() => (run1!.maker.getSession('s-crash')?.sent.length ?? 0) === 1);
  await run1.enqueueUser('s-crash', {
    clientId: `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-cr1:phone`,
    text: 'Crash queued answer',
  }, { restoredQuestion: true });
  assert.equal(run1.queue.projection('s-crash').pendingQueue.length, 1);

  run1.restored.handOffOnShutdown();
  const handoffAfterGraceful = takeUnreadHandoff(profileDir, 'owner-1', now);
  assert.deepEqual(
    handoffAfterGraceful.awaitingQuestions.find((entry) => entry.sessionId === 's-graceful')?.questions?.map((q) => q.requestId),
    ['req-g2'],
  );
  assert.equal(handoffAfterGraceful.awaitingQuestions.some((entry) => entry.sessionId === 's-crash'), false);

  writeCompletedUnreadHandoff(profileDir, 'owner-1', [], [
    ...handoffAfterGraceful.awaitingQuestions,
    {
      sessionId: 's-crash',
      until: now + 3_600_000,
      questions: [{ clientId: 'c-cr1', requestId: 'req-cr1', until: now + 3_600_000 }],
    },
  ]);

  await run1.queue.dispose();
  run1.restored.dispose();
  run1 = null;

  run2 = bootRuntime();
  run2.restored.hydrateForOwner(profileDir, 'owner-1');
  await waitFor(() => run2!.restored.listAwaiting().length === 1);
  assert.deepEqual(run2.restored.listAwaiting(), ['s-graceful']);
  assert.deepEqual(run2.restored.projection('s-graceful').restoredQuestionClientIds, ['c-g2']);
  assert.deepEqual(run2.restored.projection('s-crash').restoredQuestionClientIds, []);

  for (const [sid, reqId, phoneClientId, dupClientId] of [
    ['s-graceful', 'req-g1', `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-g1:phone`, `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-g1:desktop`],
    ['s-crash', 'req-cr1', `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-cr1:phone`, `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}req-cr1:desktop`],
  ] as const) {
    run2.queue.setInteractionLock(sid, 'pending-queue-panel', true);
    await assert.rejects(
      () => run2!.enqueueUser(sid, { clientId: dupClientId, text: `Duplicate for ${reqId}` }, { restoredQuestion: true }),
      new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
    );
    await assert.rejects(
      () => run2!.enqueueUser(sid, { clientId: `${dupClientId}-history`, text: `Duplicate history for ${reqId}` }, {}),
      new RegExp(RESTORED_QUESTION_ALREADY_ANSWERED),
    );
    await run2.enqueueUser(sid, { clientId: phoneClientId, text: 'Retry original phone answer' }, { restoredQuestion: true });
    run2.queue.setInteractionLock(sid, 'pending-queue-panel', false);
    await run2.queue.resume(sid);
    await waitFor(() => (run2!.maker.getSession(sid)?.sent.length ?? 0) === 1);
    const resumedSession = run2!.maker.getSession(sid) as { sent: string[]; emit: (event: Record<string, unknown>) => void };
    resumedSession.emit({ type: 'done', data: {} });
    await waitFor(() => run2!.queue.projection(sid).pendingQueue.length === 0);
    assert.equal(resumedSession.sent.length, 1);
    assert.match(resumedSession.sent[0], /queued answer/);
  }
});
