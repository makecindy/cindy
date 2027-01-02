import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions, messages } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { setSessionRuntimeCleanup } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.ts';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../../desktop/src/main/localDb/archiveBusyGuard.ts';
import { acquireSendToSessionLock, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { createSessionRuntimeCleanup } from '../../../desktop/src/main/maker-ipc/sessionRuntimeProjection.ts';
import { prepareDispatcherReply } from '../../../desktop/src/main/maker-ipc/archivedDispatcherRestoreCore.ts';
import { projectSessionQueueForInspection } from '../../../desktop/src/main/maker-ipc/sessionQueueInspection.ts';
import { tagLocalTaskActionDeliveryGuard } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { IDLE_ARCHIVE_CANDIDATE_SELECT, IDLE_ARCHIVE_GUARD_SQL } from '../../../desktop/src/main/task-management/eligibility.ts';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { CodexAccountReadDeferred } from '../../../desktop/src/main/subscription-accounts/accountServiceError.ts';
import { AgentStartupStoppedError } from '@cindy/maker-core';
import { XdtHelperToolRegistry } from '../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.ts';
import {
  registerArchiveSessionsTool,
  registerUnarchiveSessionsTool,
} from '../../../../packages/lizi-mcps/src/xdt-helper/archive_sessions.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostTaskBusy } from './session-close.ts';
import { createHostSessionUpdate } from './session-update.ts';
import { createHostTaskRestore } from './task-restore.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { readHostSession } from '../session-reads.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for condition');
}

function parseToolPayload(result) {
  const first = result?.content?.[0];
  return JSON.parse(first && first.type === 'text' ? first.text : '{}');
}

async function createIsolatedHostFixture(t, options = {}) {
  t = lifoCleanup(t);
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  });

  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-archive-post-exec-'));
  const profile = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  mkdirSync(profile, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const ownerId = 'owner-archive-repro';
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  setCurrentDbClient(database, ownerId);
  setSessionRouteLockImplementation(withSendToSessionLock);

  const timeline = [];
  const published = [];
  const baseMaker = createFakeMaker();
  const toolProbeCalls = [];
  let createSessionAttempts = 0;
  let readSessionCalls = 0;
  let restoreFnCalls = 0;

  const maker = {
    ...baseMaker,
    async createSession(opts) {
      createSessionAttempts += 1;
      const attempt = createSessionAttempts;
      timeline.push(`engine:create_session:start:${opts.id}:attempt=${attempt}`);
      if (options.onCreateSession) {
        await options.onCreateSession(opts, attempt, timeline);
      }
      const session = await baseMaker.createSession(opts);
      const originalSend = session.send.bind(session);
      session.send = async (text, sendOpts = {}) => {
        const res = await originalSend(text, sendOpts);
        timeline.push(`engine:send:${opts.id}:${sendOpts.persistUserMessage?.clientId ?? 'direct'}`);
        if (options.autoExecuteTool !== false) {
          queueMicrotask(() => {
            if (!session.running || session.closing) return;
            const callId = `probe-tool-${opts.id}-${toolProbeCalls.length + 1}`;
            toolProbeCalls.push({ sessionId: opts.id, callId, text });
            timeline.push(`engine:tool_use:${opts.id}:${callId}`);
            session.emit({
              type: 'tool_use',
              source: 'codex',
              data: { id: callId, name: 'harmless_probe', input: {} },
              sessionTurnGeneration: session.generation,
              sessionInstanceId: session.instanceId,
            });
            timeline.push(`engine:tool_result:${opts.id}:${callId}`);
            session.emit({
              type: 'tool_result',
              source: 'codex',
              data: { tool_use_id: callId, content: 'probe-ok', is_error: false },
              sessionTurnGeneration: session.generation,
              sessionInstanceId: session.instanceId,
            });
            if (options.autoFinishTurn !== false) {
              session.emit({
                type: 'done',
                source: 'codex',
                data: {},
                sessionTurnGeneration: session.generation,
                sessionInstanceId: session.instanceId,
              });
            }
          });
        }
        if (options.beforeSendReturn) await options.beforeSendReturn(opts.id);
        return res;
      };
      return session;
    },
  };

  const taskRestore = createHostTaskRestore({
    getOwner: () => getCurrentDbClientSnapshot(),
    publish: event => published.push(event),
  });
  let restoreCalls = 0;
  const wrappedRestoreForSend = async (sessionId, opts) => {
    restoreFnCalls += 1;
    const before = await database.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (before[0]?.status === 'archived') {
      restoreCalls += 1;
      timeline.push(`restore:archived_for_send:${sessionId}`);
    }
    return taskRestore.restoreArchivedSessionForSend(sessionId, opts);
  };

  let msgSeq = 0;
  const persistMessage = async (sessionId, input) => {
    const now = Date.now();
    const rowId = input.id ?? `msg-${++msgSeq}`;
    const content = typeof input.content === 'string' ? input.content : JSON.stringify(input.content);
    await database.drizzle.insert(messages).values({
      id: rowId,
      sessionId,
      role: input.role,
      content,
      clientId: input.clientId ?? null,
      agentMeta: input.agentMeta ? JSON.stringify(input.agentMeta) : null,
      createdAt: now,
    }).run();
    if (input.role === 'user') {
      timeline.push(`db:user_persisted:${sessionId}:${input.clientId ?? 'none'}`);
    }
    return { id: rowId };
  };

  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: id => {
      readSessionCalls += 1;
      return readHostSession(database.drizzle, id);
    },
    persistMessage,
    restoreArchivedSessionForSend: wrappedRestoreForSend,
    readAuthorizationHistory: async () => [],
    ...(options.persistSnapshots ? {
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadQueueSnapshot: loadAgentInputQueueSnapshotState,
      getPersistedClientIds: getPersistedInputClientIds,
    } : {}),
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: event => published.push(event) },
  });

  const busy = createHostTaskBusy({
    maker: () => maker,
    queue,
    isProvisional: () => false,
    hasPendingInteraction: () => false,
    hasBackgroundActivity: () => false,
  });

  const runtimeCleanup = createSessionRuntimeCleanup({
    cancelDeferredQuietArchive: id => queue.cancelDeferredQuietArchive(id),
    cancelPendingRemoteStart: () => {},
    clearDeferredCredentialSelection: () => {},
    discardWorkingDirectoryRecovery: id => queue.discardWorkingDirectoryRecovery(id),
    onSessionArchived: typeof queue.onSessionArchived === 'function' ? id => queue.onSessionArchived(id) : undefined,
    broadcastSessionRuntimeProjection: async () => {},
    log: quiet,
  });
  setSessionRuntimeCleanup(runtimeCleanup);

  const updateSession = createHostSessionUpdate({
    isBusyForArchive: busy.forArchive,
    persistSessionFields: async () => {},
    publish: event => published.push(event),
    restoreTaskToActive: (id, opts) => taskRestore.restoreTaskToActive(id, opts),
    onPinned: () => {},
    setModel: async () => ({}),
    move: {
      lookupSessionWorktreeBinding: async () => null,
      closeIdleSessionForMove: async () => true,
      broadcastRecentWorkdirsChanged: () => {},
    },
  });

  const registry = new XdtHelperToolRegistry();
  const statusDeps = {
    getSessionContext: () => ({ sessionId: 'caller-lulu' }),
    setSessionsStatus: async ({ sessionIds, status }) => {
      const changed = [];
      for (const id of sessionIds) {
        try {
          const updated = await updateSession(id, { status });
          changed.push({
            sessionId: updated.id,
            title: updated.title ?? null,
            workingDir: updated.workingDir ?? null,
            status: updated.status,
          });
          timeline.push(`${status === 'archived' ? 'archive' : 'unarchive'}:receipt:${id}:ok`);
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'INTERNAL';
          timeline.push(`${status === 'archived' ? 'archive' : 'unarchive'}:receipt:${id}:err:${code}`);
          return {
            ok: false,
            errorCode: code === 'NOT_FOUND' || code === 'PRECONDITION_FAILED' ? code : 'INTERNAL',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { ok: true, changed };
    },
  };
  registerArchiveSessionsTool(registry, statusDeps);
  registerUnarchiveSessionsTool(registry, statusDeps);

  const handoff = createHostSessionHandoff({
    input: queue,
    worktree: {
      detect: async () => ({ isGitRepo: false }),
      listAll: async () => [],
      getForSession: async () => null,
    },
    readProviders: async () => [],
    agents: () => ['codex', 'claude-code'],
    hasCindyAiApiKey: () => false,
    isSelfDeviceId: () => true,
    assertProviderExecutionSupported: () => {},
    broadcastCreated: () => {},
  });

  t.after(async () => {
    setSessionRuntimeCleanup(null);
    setSessionRouteLockImplementation(null);
    await queue.dispose();
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });

  async function seedCodexTask(id, { status = 'active', title = id, createdBySession = null, archivedAt = null } = {}) {
    const now = Date.now();
    await database.drizzle.insert(sessions).values({
      id,
      title,
      source: 'desktop',
      status,
      workingDir: workDir,
      workspaceKind: 'project',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      permissionMode: 'bypassPermissions',
      createdAt: now,
      updatedAt: now,
      archivedAt,
      createdBySession: createdBySession ? JSON.stringify(createdBySession) : null,
    }).run();
  }

  async function readStatus(id) {
    const [row] = await database.drizzle.select({ status: sessions.status, archivedAt: sessions.archivedAt })
      .from(sessions).where(eq(sessions.id, id)).limit(1);
    return row ?? null;
  }

  async function readUserMessages(id) {
    return database.drizzle.select({ id: messages.id, clientId: messages.clientId, content: messages.content })
      .from(messages)
      .where(and(eq(messages.sessionId, id), eq(messages.role, 'user')))
      .all();
  }

  async function archiveViaTool(ids) {
    return parseToolPayload(await registry.call('archive_sessions', { session_ids: ids }));
  }

  async function unarchiveViaTool(ids) {
    return parseToolPayload(await registry.call('unarchive_sessions', { session_ids: ids }));
  }

  return {
    database,
    workDir,
    maker,
    queue,
    busy,
    handoff,
    timeline,
    published,
    toolProbeCalls,
    get restoreCalls() { return restoreCalls; },
    get restoreFnCalls() { return restoreFnCalls; },
    get createSessionAttempts() { return createSessionAttempts; },
    get readSessionCalls() { return readSessionCalls; },
    resetReadSessionCalls() { readSessionCalls = 0; restoreFnCalls = 0; },
    seedCodexTask,
    readStatus,
    readUserMessages,
    archiveViaTool,
    unarchiveViaTool,
    taskRestore,
    updateSession,
    persistMessage,
    wrappedRestoreForSend,
  };
}

test('scheduler restores an archived task under its existing send lock', async t => {
  const f = await createIsolatedHostFixture(t);
  const id = 'scheduled-restore';
  await f.seedCodexTask(id, { status: 'archived', archivedAt: Date.now() });
  const release = await acquireSendToSessionLock(id);
  try {
    setSessionRouteLockImplementation(async () => assert.fail('attempted to reacquire the scheduler send lock'));
    await f.taskRestore.restoreArchivedSessionForSend(id, { routeLockHeld: true });
    assert.deepEqual(await f.readStatus(id), { status: 'active', archivedAt: null });
  } finally {
    release();
  }
});

test('repro A: archived errored Codex task with delayed CODEX_ACCOUNT_READ_RETRY must not unarchive, persist first input, or execute tools after archive succeeds', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts, attempt) {
      if (opts.id === 't61-repro' && attempt === 1) {
        retryAtMs = Date.now() + 400;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });

  await f.seedCodexTask('t61-repro', {
    createdBySession: { kind: 'session', sessionId: 'caller-lulu' },
  });

  const dispatchResult = await f.handoff.send({
    targetSessionId: 't61-repro',
    clientId: 'q-t61-original',
    message: 'Run the T61 investigation',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);
  assert.equal(dispatchResult.queuedMessageId, 'q-t61-original');

  await waitFor(() => f.queue.projection('t61-repro').error != null || f.toolProbeCalls.length > 0, 2000);
  const projBeforeArchive = f.queue.projection('t61-repro');
  assert.ok(
    projBeforeArchive.error?.includes('CODEX_ACCOUNT_READ_RETRY'),
    `Expected CODEX_ACCOUNT_READ_RETRY projection; got=${JSON.stringify(projBeforeArchive)} timeline=${JSON.stringify(f.timeline)}`,
  );
  assert.deepEqual(await f.readUserMessages('t61-repro'), []);
  assert.equal(f.maker.getSession('t61-repro'), null);

  const archiveReceipt = await f.archiveViaTool(['t61-repro']);
  assert.equal(archiveReceipt.ok, true, JSON.stringify(archiveReceipt));
  assert.equal(archiveReceipt.status, 'archived');
  assert.equal((await f.readStatus('t61-repro'))?.status, 'archived');

  // real-wait: allow real Codex retry timer deadline to elapse and assert no replay
  await delay(600);

  const finalStatus = await f.readStatus('t61-repro');
  const persistedUsers = await f.readUserMessages('t61-repro');
  assert.equal(
    finalStatus?.status,
    'archived',
    `Expected archived task to stay archived after retry timer; timeline=${JSON.stringify(f.timeline)}`,
  );
  assert.equal(
    persistedUsers.length,
    0,
    `Expected 0 persisted user inputs after archive; got=${JSON.stringify(persistedUsers)} timeline=${JSON.stringify(f.timeline)}`,
  );
  assert.equal(
    f.toolProbeCalls.length,
    0,
    `Expected 0 tool calls after archive; timeline=${JSON.stringify(f.timeline)}`,
  );
  assert.equal(
    f.restoreCalls,
    0,
    `Expected 0 silent restoreArchivedSessionForSend calls; timeline=${JSON.stringify(f.timeline)}`,
  );
});

test('repro B: archived task whose queued send_to_session input is blocked at pre-lock drain barrier must not start executing once barrier releases', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t);
  await f.seedCodexTask('t-queued-barrier');

  const enteredGuard = Promise.withResolvers();
  const releaseGuard = Promise.withResolvers();
  let guardCalls = 0;

  const dispatchResult = await f.handoff.send({
    targetSessionId: 't-queued-barrier',
    clientId: 'q-barrier-first',
    message: 'Queued first message blocked before lock',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {
      guardCalls += 1;
      if (guardCalls === 2) {
        enteredGuard.resolve();
        await releaseGuard.promise;
      }
    }, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);
  await enteredGuard.promise;

  const archiveReceipt = await f.archiveViaTool(['t-queued-barrier']);
  releaseGuard.resolve();
  // real-wait: verify post-barrier queue stays quiet after archive decision
  await delay(150);

  if (archiveReceipt.ok) {
    assert.equal(
      (await f.readStatus('t-queued-barrier'))?.status,
      'archived',
      `Archive succeeded yet status changed; timeline=${JSON.stringify(f.timeline)}`,
    );
    assert.equal(
      (await f.readUserMessages('t-queued-barrier')).length,
      0,
      `Archive succeeded yet first input persisted; timeline=${JSON.stringify(f.timeline)}`,
    );
    assert.equal(
      f.toolProbeCalls.length,
      0,
      `Archive succeeded yet engine executed tool; timeline=${JSON.stringify(f.timeline)}`,
    );
  } else {
    assert.equal(archiveReceipt.errorCode, 'PRECONDITION_FAILED');
    assert.equal((await f.readStatus('t-queued-barrier'))?.status, 'active');
    await waitFor(() => f.toolProbeCalls.length === 1);
  }
});

test('repro C: archive_sessions during in-flight lazyCreateSession is rejected as busy and lets the active turn finish cleanly', { timeout: 20_000 }, async t => {
  const enteredLazyCreate = Promise.withResolvers();
  const releaseLazyCreate = Promise.withResolvers();
  const f = await createIsolatedHostFixture(t, {
    autoFinishTurn: false,
    async onCreateSession(opts) {
      if (opts.id === 't-inflight-create') {
        enteredLazyCreate.resolve();
        await releaseLazyCreate.promise;
      }
    },
  });
  await f.seedCodexTask('t-inflight-create');

  const dispatchResult = await f.handoff.send({
    targetSessionId: 't-inflight-create',
    clientId: 'q-inflight-first',
    message: 'First input during slow Codex startup',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);

  await enteredLazyCreate.promise;
  const pendingArchive = f.archiveViaTool(['t-inflight-create']);
  await new Promise(resolve => setImmediate(resolve));

  releaseLazyCreate.resolve();
  const archiveReceipt = await pendingArchive;
  assert.equal(archiveReceipt.ok, false);
  assert.equal(archiveReceipt.errorCode, 'PRECONDITION_FAILED');
  assert.ok((archiveReceipt.data?.hint ?? archiveReceipt.error ?? archiveReceipt.message ?? '').includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE));

  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 't-inflight-create'));
  assert.equal((await f.readStatus('t-inflight-create'))?.status, 'active');
  assert.deepEqual((await f.readUserMessages('t-inflight-create')).map(u => u.clientId), ['q-inflight-first']);
});

test('control 1: normal active Codex dispatch persists first input without extra archive status DB reads, executes tool, and archives cleanly after completion', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t);
  await f.seedCodexTask('t-normal-active');
  f.resetReadSessionCalls();

  const dispatchResult = await f.handoff.send({
    targetSessionId: 't-normal-active',
    clientId: 'q-normal-1',
    message: 'Normal active work',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);
  await waitFor(() => f.toolProbeCalls.length === 1);
  await waitFor(() => !f.queue.isTurnRunning('t-normal-active'));
  assert.equal(f.restoreFnCalls, 0);
  assert.equal(f.restoreCalls, 0);

  const users = await f.readUserMessages('t-normal-active');
  assert.equal(users.length, 1);
  assert.equal(users[0].clientId, 'q-normal-1');

  const archiveReceipt = await f.archiveViaTool(['t-normal-active']);
  assert.equal(archiveReceipt.ok, true, JSON.stringify(archiveReceipt));
  assert.equal((await f.readStatus('t-normal-active'))?.status, 'archived');
});

test('control 2: ordinary user input restores archived task, and unarchive_sessions does not auto-run old paused queue before new send_to_session', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t);
  await f.seedCodexTask('t-ordinary-restore', { status: 'archived', archivedAt: Date.now() - 5000 });

  await f.queue.enqueue('t-ordinary-restore', { clientId: 'user-new-1', text: 'User wakes archived task' }, undefined, {});
  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 't-ordinary-restore'));
  assert.equal((await f.readStatus('t-ordinary-restore'))?.status, 'active');
  const restoredUsers = await f.readUserMessages('t-ordinary-restore');
  assert.deepEqual(restoredUsers.map(u => u.clientId), ['user-new-1']);

  await f.seedCodexTask('t-unarchive-manual', { status: 'archived', archivedAt: Date.now() - 5000 });
  const unarchived = await f.unarchiveViaTool(['t-unarchive-manual']);
  assert.equal(unarchived.ok, true);
  assert.equal((await f.readStatus('t-unarchive-manual'))?.status, 'active');
  // real-wait: verify unarchive alone does not trigger spontaneous dispatch
  await delay(80);
  assert.equal((await f.readUserMessages('t-unarchive-manual')).length, 0);

  const newSend = await f.handoff.send({
    targetSessionId: 't-unarchive-manual',
    clientId: 'q-after-unarchive',
    message: 'Fresh send after explicit unarchive',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(newSend.ok, true);
  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 't-unarchive-manual'));
  assert.deepEqual((await f.readUserMessages('t-unarchive-manual')).map(u => u.clientId), ['q-after-unarchive']);
});

test('control 3: archived dispatcher restores and receives child task result (#24766) while unrelated send_to_session is rejected with ARCHIVED', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t);
  const archivedAt = Date.now() - 10_000;
  await f.seedCodexTask('dispatcher-parent', { status: 'archived', archivedAt });
  await f.seedCodexTask('child-worker', {
    status: 'active',
    createdBySession: { kind: 'session', sessionId: 'dispatcher-parent' },
  });

  const unrelated = await f.handoff.send({
    targetSessionId: 'dispatcher-parent',
    clientId: 'q-unrelated',
    message: 'Unrelated caller should be rejected',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(unrelated.ok, false);
  assert.equal(unrelated.errorCode, 'ARCHIVED');
  assert.equal((await f.readStatus('dispatcher-parent'))?.status, 'archived');

  const replyPrep = await prepareDispatcherReply(
    {
      senderSessionId: 'child-worker',
      targetSessionId: 'dispatcher-parent',
      answersCurrentDispatch: true,
      senderVerified: true,
    },
    {
      db: () => f.database,
      readTarget: id => f.readStatus(id),
      pendingQuietArchive: () => undefined,
      restoreArchived: id => f.taskRestore.restoreArchivedSessionForSend(id),
      onRestoreFailed: err => { throw err; },
      now: Date.now,
    },
  );
  assert.ok(replyPrep && replyPrep.restored === true);
  assert.equal((await f.readStatus('dispatcher-parent'))?.status, 'active');

  const childReply = await f.handoff.send({
    targetSessionId: 'dispatcher-parent',
    clientId: 'q-child-receipt',
    message: 'Child task completed',
    delivery: 'queue',
    silent: true,
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(childReply.ok, true);
  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 'dispatcher-parent'));
  assert.deepEqual((await f.readUserMessages('dispatcher-parent')).map(u => u.clientId), ['q-child-receipt']);
});

test('existing Host tasks use successful silent handoffs as idle archive activity', { timeout: 20_000 }, async t => {
  const fastTaskId = 'silent-handoff-completed-before-acceptance';
  const acceptance = Promise.withResolvers();
  t.after(() => acceptance.resolve());
  const f = await createIsolatedHostFixture(t, {
    autoFinishTurn: false,
    beforeSendReturn: id => id === fastTaskId ? acceptance.promise : undefined,
  });
  const senderId = 'silent-handoff-sender';
  const cutoff = Date.now() - 1000;
  await f.seedCodexTask(senderId);
  for (const [id, outcome] of [['silent-handoff-failed', 'failed'], ['silent-handoff-completed', 'completed'], [fastTaskId, 'completed']]) {
    await f.seedCodexTask(id);
    await f.database.exec('UPDATE sessions SET last_activity_at = 100 WHERE id = ?', [id]);
    const guard = tagLocalTaskActionDeliveryGuard(
      Object.assign(async () => {}, { onSettled: async () => {} }),
      { senderSessionId: senderId, senderClearedAt: null, senderClearBoundaryMs: null },
    );
    const sent = await f.handoff.send({
      targetSessionId: id, clientId: `${id}-input`, message: 'Check the project status', delivery: 'queue', silent: true,
      origin: { kind: 'session', senderSessionId: senderId, displayText: 'Check the project status' },
      taskActionDeliveryGuard: guard,
    });
    assert.equal(sent.ok, true);
    await waitFor(() => f.toolProbeCalls.some(call => call.sessionId === id));
    const session = f.maker.getSession(id);
    session.emit({ type: 'done', source: 'codex', data: { raw: { status: outcome } },
      sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    const readActivity = () => f.database.queryOne(`${IDLE_ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
    if (id === fastTaskId) {
      assert.equal((await readActivity()).lastActivityAt, 100);
      acceptance.resolve();
      await waitFor(async () => (await readActivity()).lastActivityAt > cutoff);
    }
    await waitFor(() => !f.queue.isTurnRunning(id));
    const row = await readActivity();
    const eligible = await f.database.queryOne(IDLE_ARCHIVE_GUARD_SQL, [id, cutoff, Date.now()]);
    assert.equal((await f.database.queryOne('SELECT last_activity_at FROM sessions WHERE id = ?', [id])).last_activity_at, 100);
    if (outcome === 'completed') {
      assert.ok(row.lastActivityAt > cutoff);
      assert.equal(eligible, undefined);
    } else {
      assert.equal(row.lastActivityAt, 100);
      assert.deepEqual(eligible, { id });
    }
  }
});

test('control 4: archive_sessions rejects an actively running turn with PRECONDITION_FAILED', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t, { autoFinishTurn: false });
  await f.seedCodexTask('t-busy-running');

  const dispatchResult = await f.handoff.send({
    targetSessionId: 't-busy-running',
    clientId: 'q-busy-1',
    message: 'Long running turn',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);
  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 't-busy-running'));

  const archiveReceipt = await f.archiveViaTool(['t-busy-running']);
  assert.equal(archiveReceipt.ok, false);
  assert.equal(archiveReceipt.errorCode, 'PRECONDITION_FAILED');
  assert.ok((archiveReceipt.data?.hint ?? archiveReceipt.error ?? archiveReceipt.message ?? '').includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE));
  assert.equal((await f.readStatus('t-busy-running'))?.status, 'active');
});

async function setupArchivedTaskWithOldRetryMessage(f, sessionId, oldClientId, oldText, getRetryAtMs) {
  await f.seedCodexTask(sessionId, {
    createdBySession: { kind: 'session', sessionId: 'caller-lulu' },
  });
  const dispatchResult = await f.handoff.send({
    targetSessionId: sessionId,
    clientId: oldClientId,
    message: oldText,
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(dispatchResult.ok, true);
  assert.equal(dispatchResult.queuedMessageId, oldClientId);

  await waitFor(() => f.queue.projection(sessionId).error?.includes('CODEX_ACCOUNT_READ_RETRY'));
  const preArchiveProj = f.queue.projection(sessionId);
  assert.deepEqual(preArchiveProj.pendingQueue.map(item => item.clientId), [oldClientId]);
  assert.equal(preArchiveProj.recovery?.kind, 'queue-head');
  assert.equal(preArchiveProj.recovery?.clientId, oldClientId);
  assert.deepEqual(await f.readUserMessages(sessionId), []);
  assert.equal(f.maker.getSession(sessionId), null);

  const archiveReceipt = await f.archiveViaTool([sessionId]);
  assert.equal(archiveReceipt.ok, true, JSON.stringify(archiveReceipt));
  assert.equal(archiveReceipt.status, 'archived');
  assert.equal((await f.readStatus(sessionId))?.status, 'archived');

  const waitPastRetryMs = Math.max(80, getRetryAtMs() - Date.now() + 100);
  // real-wait: wait past real CodexAccountReadDeferred retry deadline
  await delay(waitPastRetryMs);

  const postArchiveProj = f.queue.projection(sessionId);
  return { preArchiveProj, postArchiveProj };
}

test('paused-queue 1: after archive and after unarchive_sessions only, real old queued retry message stays paused and never replays past retry deadline', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts, attempt) {
      if (opts.id === 't-pq-unarchive-only' && attempt === 1) {
        retryAtMs = Date.now() + 120;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });

  const { postArchiveProj } = await setupArchivedTaskWithOldRetryMessage(
    f,
    't-pq-unarchive-only',
    'q-old-only',
    'Old queued retry payload',
    () => retryAtMs,
  );
  assert.deepEqual(postArchiveProj.pendingQueue.map(item => item.clientId), ['q-old-only']);
  assert.equal(postArchiveProj.pendingQueue[0]?.held, true);
  assert.equal(postArchiveProj.queuePaused, false);
  assert.equal((await f.readStatus('t-pq-unarchive-only'))?.status, 'archived');
  assert.deepEqual(await f.readUserMessages('t-pq-unarchive-only'), []);
  assert.equal(f.toolProbeCalls.length, 0);

  const unarchived = await f.unarchiveViaTool(['t-pq-unarchive-only']);
  assert.equal(unarchived.ok, true, JSON.stringify(unarchived));
  assert.equal((await f.readStatus('t-pq-unarchive-only'))?.status, 'active');

  // real-wait: verify held retry item stays quiet after unarchive_sessions
  await delay(160);

  const postUnarchiveProj = f.queue.projection('t-pq-unarchive-only');
  assert.deepEqual(postUnarchiveProj.pendingQueue.map(item => item.clientId), ['q-old-only']);
  assert.equal(postUnarchiveProj.pendingQueue[0]?.held, true);
  assert.equal(postUnarchiveProj.queuePaused, false);
  assert.deepEqual(await f.readUserMessages('t-pq-unarchive-only'), []);
  assert.equal(f.toolProbeCalls.length, 0);
});

test('paused-queue 2: after unarchive_sessions, explicit new send_to_session with a different clientId must execute without replaying old paused message or blocking', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts, attempt) {
      if (opts.id === 't-pq-new-handoff' && attempt === 1) {
        retryAtMs = Date.now() + 120;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });

  await setupArchivedTaskWithOldRetryMessage(
    f,
    't-pq-new-handoff',
    'q-old-handoff',
    'Old archived handoff message',
    () => retryAtMs,
  );

  const unarchived = await f.unarchiveViaTool(['t-pq-new-handoff']);
  assert.equal(unarchived.ok, true);
  assert.equal((await f.readStatus('t-pq-new-handoff'))?.status, 'active');

  const newSend = await f.handoff.send({
    targetSessionId: 't-pq-new-handoff',
    clientId: 'q-new-handoff',
    message: 'Fresh handoff message after unarchive',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(newSend.ok, true, JSON.stringify(newSend));

  await waitFor(() => f.toolProbeCalls.filter(c => c.sessionId === 't-pq-new-handoff').length === 1);
  await waitFor(() => !f.queue.isTurnRunning('t-pq-new-handoff'));

  const proj = f.queue.projection('t-pq-new-handoff');
  const persistedUsers = await f.readUserMessages('t-pq-new-handoff');
  const probeTexts = f.toolProbeCalls.filter(c => c.sessionId === 't-pq-new-handoff').map(c => c.text);
  const diag = JSON.stringify({
    pendingQueueIds: proj.pendingQueue.map(item => item.clientId),
    queuePaused: proj.queuePaused,
    recovery: proj.recovery,
    error: proj.error,
    persistedClientIds: persistedUsers.map(u => u.clientId),
    probeCount: probeTexts.length,
    probeTexts,
    timeline: f.timeline,
  });
  assert.deepEqual(
    persistedUsers.map(u => u.clientId),
    ['q-new-handoff'],
    `Expected only new send_to_session input to persist and execute; diag=${diag}`,
  );
  assert.equal(probeTexts.length, 1, `Expected exactly 1 tool execution for new input; diag=${diag}`);
  assert.deepEqual(proj.pendingQueue.map(item => item.clientId), ['q-old-handoff']);
  assert.equal(proj.pendingQueue[0]?.held, true);
  assert.equal(proj.queuePaused, false);
});

test('paused-queue 3: explicit new ordinary user input with different clientId on archived or unarchived task with old paused retry message must execute only the new input', { timeout: 20_000 }, async t => {
  const retryBySession = new Map();
  const seenFirstAttempt = new Set();
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts) {
      if ((opts.id === 't-pq-user-arch' || opts.id === 't-pq-user-unarch') && !seenFirstAttempt.has(opts.id)) {
        seenFirstAttempt.add(opts.id);
        const at = Date.now() + 120;
        retryBySession.set(opts.id, at);
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(at));
      }
    },
  });

  await setupArchivedTaskWithOldRetryMessage(
    f,
    't-pq-user-arch',
    'q-old-user-arch',
    'Old archived payload before direct user wake',
    () => retryBySession.get('t-pq-user-arch') ?? Date.now(),
  );
  await f.queue.enqueue('t-pq-user-arch', { clientId: 'user-new-arch', text: 'New user message waking archived task' }, undefined, {});
  await waitFor(() => f.toolProbeCalls.filter(c => c.sessionId === 't-pq-user-arch').length === 1);
  await waitFor(() => !f.queue.isTurnRunning('t-pq-user-arch'));

  const archProj = f.queue.projection('t-pq-user-arch');
  const archUsers = await f.readUserMessages('t-pq-user-arch');
  const archProbes = f.toolProbeCalls.filter(c => c.sessionId === 't-pq-user-arch');
  const archDiag = JSON.stringify({
    status: (await f.readStatus('t-pq-user-arch'))?.status,
    pendingQueueIds: archProj.pendingQueue.map(item => item.clientId),
    queuePaused: archProj.queuePaused,
    recovery: archProj.recovery,
    error: archProj.error,
    persistedClientIds: archUsers.map(u => u.clientId),
    probeCount: archProbes.length,
    probeTexts: archProbes.map(p => p.text),
  });

  await setupArchivedTaskWithOldRetryMessage(
    f,
    't-pq-user-unarch',
    'q-old-user-unarch',
    'Old archived payload before unarchive + user input',
    () => retryBySession.get('t-pq-user-unarch') ?? Date.now(),
  );
  const unarchived = await f.unarchiveViaTool(['t-pq-user-unarch']);
  assert.equal(unarchived.ok, true);
  await f.queue.enqueue('t-pq-user-unarch', { clientId: 'user-new-unarch', text: 'New user message after unarchive' }, undefined, {});
  await waitFor(() => f.toolProbeCalls.filter(c => c.sessionId === 't-pq-user-unarch').length === 1);
  await waitFor(() => !f.queue.isTurnRunning('t-pq-user-unarch'));

  const unarchProj = f.queue.projection('t-pq-user-unarch');
  const unarchUsers = await f.readUserMessages('t-pq-user-unarch');
  const unarchProbes = f.toolProbeCalls.filter(c => c.sessionId === 't-pq-user-unarch');
  const unarchDiag = JSON.stringify({
    status: (await f.readStatus('t-pq-user-unarch'))?.status,
    pendingQueueIds: unarchProj.pendingQueue.map(item => item.clientId),
    queuePaused: unarchProj.queuePaused,
    recovery: unarchProj.recovery,
    error: unarchProj.error,
    persistedClientIds: unarchUsers.map(u => u.clientId),
    probeCount: unarchProbes.length,
    probeTexts: unarchProbes.map(p => p.text),
  });

  assert.deepEqual(
    archUsers.map(u => u.clientId),
    ['user-new-arch'],
    `Archived ordinary user input failed; archDiag=${archDiag} unarchDiag=${unarchDiag}`,
  );
  assert.equal(archProbes.length, 1, `Archived ordinary user input probe mismatch; archDiag=${archDiag}`);
  assert.deepEqual(archProj.pendingQueue.map(item => item.clientId), ['q-old-user-arch']);
  assert.equal(archProj.pendingQueue[0]?.held, true);
  assert.equal(archProj.queuePaused, false);
  assert.deepEqual(
    unarchUsers.map(u => u.clientId),
    ['user-new-unarch'],
    `Unarchived ordinary user input failed; unarchDiag=${unarchDiag}`,
  );
  assert.equal(unarchProbes.length, 1, `Unarchived ordinary user input probe mismatch; unarchDiag=${unarchDiag}`);
  assert.deepEqual(unarchProj.pendingQueue.map(item => item.clientId), ['q-old-user-unarch']);
  assert.equal(unarchProj.pendingQueue[0]?.held, true);
  assert.equal(unarchProj.queuePaused, false);
});

test('paused-queue 4: archived dispatcher with old paused retry message receiving child task result (#24766) must deliver child result without replaying old message or blocking', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts, attempt) {
      if (opts.id === 'dispatcher-pq' && attempt === 1) {
        retryAtMs = Date.now() + 120;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });

  await setupArchivedTaskWithOldRetryMessage(
    f,
    'dispatcher-pq',
    'q-old-dispatcher',
    'Old archived dispatcher payload',
    () => retryAtMs,
  );
  await f.seedCodexTask('child-pq', {
    status: 'active',
    createdBySession: { kind: 'session', sessionId: 'dispatcher-pq' },
  });

  const replyPrep = await prepareDispatcherReply(
    {
      senderSessionId: 'child-pq',
      targetSessionId: 'dispatcher-pq',
      answersCurrentDispatch: true,
      senderVerified: true,
    },
    {
      db: () => f.database,
      readTarget: id => f.readStatus(id),
      pendingQuietArchive: () => undefined,
      restoreArchived: id => f.taskRestore.restoreArchivedSessionForSend(id),
      onRestoreFailed: err => { throw err; },
      now: Date.now,
    },
  );
  assert.ok(replyPrep && replyPrep.restored === true);
  assert.equal((await f.readStatus('dispatcher-pq'))?.status, 'active');

  const childReply = await f.handoff.send({
    targetSessionId: 'dispatcher-pq',
    clientId: 'q-child-pq-result',
    message: 'Child task completed cleanly',
    delivery: 'queue',
    silent: true,
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(childReply.ok, true, JSON.stringify(childReply));

  await waitFor(() => f.toolProbeCalls.filter(c => c.sessionId === 'dispatcher-pq').length === 1);
  await waitFor(() => !f.queue.isTurnRunning('dispatcher-pq'));

  const proj = f.queue.projection('dispatcher-pq');
  const persistedUsers = await f.readUserMessages('dispatcher-pq');
  const probes = f.toolProbeCalls.filter(c => c.sessionId === 'dispatcher-pq');
  const diag = JSON.stringify({
    status: (await f.readStatus('dispatcher-pq'))?.status,
    pendingQueueIds: proj.pendingQueue.map(item => item.clientId),
    queuePaused: proj.queuePaused,
    recovery: proj.recovery,
    error: proj.error,
    persistedClientIds: persistedUsers.map(u => u.clientId),
    probeCount: probes.length,
    probeTexts: probes.map(p => p.text),
    timeline: f.timeline,
  });
  assert.deepEqual(
    persistedUsers.map(u => u.clientId),
    ['q-child-pq-result'],
    `Expected child subtask reply to deliver without blocking or replaying old paused item; diag=${diag}`,
  );
  assert.equal(probes.length, 1, `Expected exactly 1 tool execution for child subtask reply; diag=${diag}`);
  assert.deepEqual(proj.pendingQueue.map(item => item.clientId), ['q-old-dispatcher']);
  assert.equal(proj.pendingQueue[0]?.held, true);
  assert.equal(proj.queuePaused, false);
});

test('paused-queue 5: archiving preserves user manual queue pause while holding pre-archive items, and resuming runs only new input', { timeout: 20_000 }, async t => {
  const f = await createIsolatedHostFixture(t, { autoFinishTurn: false });
  await f.seedCodexTask('t-pq-manual-pause');

  await f.queue.enqueue('t-pq-manual-pause', { clientId: 'u-running', text: 'Initial running turn' }, undefined, {});
  await waitFor(() => f.toolProbeCalls.some(c => c.sessionId === 't-pq-manual-pause'));
  await f.queue.enqueue('t-pq-manual-pause', { clientId: 'u-old-paused', text: 'Old queued while running' }, undefined, {});
  await f.queue.stop('t-pq-manual-pause', { keepQueue: true, pauseQueue: true });
  await waitFor(() => !f.queue.isTurnRunning('t-pq-manual-pause'));

  const preArchive = f.queue.projection('t-pq-manual-pause');
  assert.equal(preArchive.queuePaused, true);
  assert.deepEqual(preArchive.pendingQueue.map(item => item.clientId), ['u-old-paused']);
  assert.equal(preArchive.pendingQueue[0]?.held, undefined);

  const archived = await f.archiveViaTool(['t-pq-manual-pause']);
  assert.equal(archived.ok, true, JSON.stringify(archived));
  const postArchive = f.queue.projection('t-pq-manual-pause');
  assert.equal(postArchive.queuePaused, true);
  assert.deepEqual(postArchive.pendingQueue.map(item => item.clientId), ['u-old-paused']);
  assert.equal(postArchive.pendingQueue[0]?.held, true);

  const unarchived = await f.unarchiveViaTool(['t-pq-manual-pause']);
  assert.equal(unarchived.ok, true);
  await f.queue.enqueue('t-pq-manual-pause', { clientId: 'u-new-after-unarchive', text: 'New input after manual pause' }, undefined, {});
  // real-wait: verify manually paused queue does not auto-drain new input
  await delay(120);

  assert.deepEqual((await f.readUserMessages('t-pq-manual-pause')).map(u => u.clientId), ['u-running']);
  assert.equal(f.queue.projection('t-pq-manual-pause').queuePaused, true);

  await f.queue.resume('t-pq-manual-pause');
  await waitFor(async () => (await f.readUserMessages('t-pq-manual-pause')).length === 2);
  // real-wait: verify held old item does not replay after manual resume
  await delay(120);

  const usersAfterResume = await f.readUserMessages('t-pq-manual-pause');
  assert.deepEqual(usersAfterResume.map(u => u.clientId), ['u-running', 'u-new-after-unarchive']);
  const projAfterResume = f.queue.projection('t-pq-manual-pause');
  assert.deepEqual(projAfterResume.pendingQueue.map(item => item.clientId), ['u-old-paused']);
  assert.equal(projAfterResume.pendingQueue[0]?.held, true);
  assert.equal(projAfterResume.queuePaused, false);
});

test('paused-queue 6: multiple old queued messages stay held across archive and immediate unarchive while new input executes once', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    async onCreateSession(opts, attempt) {
      if (opts.id === 't-pq-multi' && attempt === 1) {
        retryAtMs = Date.now() + 150;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });
  await f.seedCodexTask('t-pq-multi', {
    createdBySession: { kind: 'session', sessionId: 'caller-lulu' },
  });

  const first = await f.handoff.send({
    targetSessionId: 't-pq-multi',
    clientId: 'q-multi-old-1',
    message: 'Old message 1',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(first.ok, true);
  await waitFor(() => f.queue.projection('t-pq-multi').error?.includes('CODEX_ACCOUNT_READ_RETRY'));

  const second = await f.handoff.send({
    targetSessionId: 't-pq-multi',
    clientId: 'q-multi-old-2',
    message: 'Old message 2',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(second.ok, true);
  assert.deepEqual(f.queue.projection('t-pq-multi').pendingQueue.map(i => i.clientId), ['q-multi-old-1', 'q-multi-old-2']);

  const archived = await f.archiveViaTool(['t-pq-multi']);
  assert.equal(archived.ok, true);
  const unarchived = await f.unarchiveViaTool(['t-pq-multi']);
  assert.equal(unarchived.ok, true);

  const fresh = await f.handoff.send({
    targetSessionId: 't-pq-multi',
    clientId: 'q-multi-new',
    message: 'New message immediately after unarchive',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(fresh.ok, true);

  await waitFor(() => f.toolProbeCalls.filter(c => c.sessionId === 't-pq-multi').length === 1);
  // real-wait: wait past retry deadline to confirm held items stay unexecuted
  await delay(Math.max(120, retryAtMs - Date.now() + 100));

  assert.deepEqual((await f.readUserMessages('t-pq-multi')).map(u => u.clientId), ['q-multi-new']);
  assert.equal(f.toolProbeCalls.filter(c => c.sessionId === 't-pq-multi').length, 1);
  const proj = f.queue.projection('t-pq-multi');
  assert.deepEqual(proj.pendingQueue.map(i => i.clientId), ['q-multi-old-1', 'q-multi-old-2']);
  assert.deepEqual(proj.pendingQueue.map(i => i.held), [true, true]);
  assert.equal(proj.queuePaused, false);
});

test('paused-queue 7: held items persist in SQLite snapshots across Host restart, stay inspectable and unexecuted, and support local-authorized releaseHold or cancel', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    persistSnapshots: true,
    async onCreateSession(opts, attempt) {
      if (opts.id === 't-pq-restart-local' && attempt === 1) {
        retryAtMs = Date.now() + 120;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });
  await f.seedCodexTask('caller-local-sender', { status: 'active' });
  await f.seedCodexTask('t-pq-restart-local', {
    createdBySession: { kind: 'session', sessionId: 'caller-local-sender' },
  });

  const localGuard = tagLocalTaskActionDeliveryGuard(
    Object.assign(async () => {}, { onSettled: async () => {} }),
    { senderSessionId: 'caller-local-sender', senderClearedAt: null, senderClearBoundaryMs: null },
  );
  const sentLocal = await f.handoff.send({
    targetSessionId: 't-pq-restart-local',
    clientId: 'q-local-auth-old',
    message: 'Local authorized handoff message',
    delivery: 'queue',
    origin: { kind: 'session', senderSessionId: 'caller-local-sender', senderLabel: 'Lulu', displayText: 'Local authorized handoff message' },
    taskActionDeliveryGuard: localGuard,
  });
  assert.equal(sentLocal.ok, true);
  await waitFor(() => f.queue.projection('t-pq-restart-local').error?.includes('CODEX_ACCOUNT_READ_RETRY'));

  const archived = await f.archiveViaTool(['t-pq-restart-local']);
  assert.equal(archived.ok, true);
  // real-wait: wait past retry deadline before persisting snapshot across restart
  await delay(Math.max(80, retryAtMs - Date.now() + 80));

  const savedBeforeRestart = await loadAgentInputQueueSnapshotState('t-pq-restart-local', { repair: false });
  assert.deepEqual(savedBeforeRestart.items.map(i => ({ id: i.clientId, held: i.held })), [
    { id: 'q-local-auth-old', held: true },
  ]);
  assert.equal(Boolean(savedBeforeRestart.queuePausedByUser), false);

  await f.queue.dispose();

  const restartedQueue = createInputQueue({
    getMaker: () => f.maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: id => readHostSession(f.database.drizzle, id),
    persistMessage: f.persistMessage,
    restoreArchivedSessionForSend: f.wrappedRestoreForSend,
    readAuthorizationHistory: async () => [],
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: event => f.published.push(event) },
  });
  t.after(() => restartedQueue.dispose());

  await restartedQueue.ensureQueueRestored('t-pq-restart-local');
  const restoredProj = restartedQueue.projection('t-pq-restart-local');
  const inspected = projectSessionQueueForInspection(restoredProj.pendingQueue, restoredProj.steeringQueueClientIds);
  assert.deepEqual(inspected.map(e => ({ id: e.queuedMessageId, held: e.held })), [
    { id: 'q-local-auth-old', held: true },
  ]);
  // real-wait: verify restored held item stays unexecuted after Host restart
  await delay(100);
  assert.deepEqual(await f.readUserMessages('t-pq-restart-local'), []);

  const unarchived = await f.unarchiveViaTool(['t-pq-restart-local']);
  assert.equal(unarchived.ok, true);
  // real-wait: verify restored held item stays unexecuted after unarchive
  await delay(100);
  assert.deepEqual(await f.readUserMessages('t-pq-restart-local'), []);

  await restartedQueue.enqueue('t-pq-restart-local', { clientId: 'u-after-restart', text: 'New input after restart' }, undefined, {});
  await waitFor(async () => (await f.readUserMessages('t-pq-restart-local')).some(u => u.clientId === 'u-after-restart'));
  await waitFor(() => !restartedQueue.isTurnRunning('t-pq-restart-local'));
  assert.deepEqual((await f.readUserMessages('t-pq-restart-local')).map(u => u.clientId), ['u-after-restart']);
  assert.deepEqual(restartedQueue.projection('t-pq-restart-local').pendingQueue.map(i => ({ id: i.clientId, held: i.held })), [
    { id: 'q-local-auth-old', held: true },
  ]);

  await restartedQueue.setHold('t-pq-restart-local', null, { clientId: 'q-local-auth-old' });
  await waitFor(async () => (await f.readUserMessages('t-pq-restart-local')).some(u => u.clientId === 'q-local-auth-old'));
  assert.deepEqual((await f.readUserMessages('t-pq-restart-local')).map(u => u.clientId), ['u-after-restart', 'q-local-auth-old']);
});

test('paused-queue 8: remote or untagged TASK_ACTION_INPUT_GUARD stays held and inspectable across restart, and fails closed if released without weakening auth', { timeout: 20_000 }, async t => {
  let retryAtMs = 0;
  const f = await createIsolatedHostFixture(t, {
    persistSnapshots: true,
    async onCreateSession(opts, attempt) {
      if (opts.id === 't-pq-restart-remote' && attempt === 1) {
        retryAtMs = Date.now() + 120;
        throw new AgentStartupStoppedError(new CodexAccountReadDeferred(retryAtMs));
      }
    },
  });
  await f.seedCodexTask('t-pq-restart-remote');

  const sentRemote = await f.handoff.send({
    targetSessionId: 't-pq-restart-remote',
    clientId: 'remote-task-action:q-remote-old',
    message: 'Remote cross-device handoff message',
    delivery: 'queue',
    taskActionDeliveryGuard: Object.assign(async () => {}, { onSettled: async () => {} }),
  });
  assert.equal(sentRemote.ok, true);
  await waitFor(() => f.queue.projection('t-pq-restart-remote').error?.includes('CODEX_ACCOUNT_READ_RETRY'));

  const archived = await f.archiveViaTool(['t-pq-restart-remote']);
  assert.equal(archived.ok, true);
  // real-wait: wait past retry deadline before simulating Host restart
  await delay(Math.max(80, retryAtMs - Date.now() + 80));

  const saved = await loadAgentInputQueueSnapshotState('t-pq-restart-remote', { repair: false });
  assert.deepEqual(saved.items.map(i => ({ id: i.clientId, held: i.held })), [
    { id: 'remote-task-action:q-remote-old', held: true },
  ]);

  await f.queue.dispose();

  const restartedQueue = createInputQueue({
    getMaker: () => f.maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: id => readHostSession(f.database.drizzle, id),
    persistMessage: f.persistMessage,
    restoreArchivedSessionForSend: f.wrappedRestoreForSend,
    readAuthorizationHistory: async () => [],
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: event => f.published.push(event) },
  });
  t.after(() => restartedQueue.dispose());

  await restartedQueue.ensureQueueRestored('t-pq-restart-remote');
  const inspected = projectSessionQueueForInspection(
    restartedQueue.projection('t-pq-restart-remote').pendingQueue,
    restartedQueue.projection('t-pq-restart-remote').steeringQueueClientIds,
  );
  assert.deepEqual(inspected.map(e => ({ id: e.queuedMessageId, held: e.held })), [
    { id: 'remote-task-action:q-remote-old', held: true },
  ]);

  const unarchived = await f.unarchiveViaTool(['t-pq-restart-remote']);
  assert.equal(unarchived.ok, true);
  await restartedQueue.setHold('t-pq-restart-remote', null, { clientId: 'remote-task-action:q-remote-old' });
  await restartedQueue.resume('t-pq-restart-remote');
  await waitFor(() => restartedQueue.projection('t-pq-restart-remote').pendingQueue.length === 0);

  assert.deepEqual(await f.readUserMessages('t-pq-restart-remote'), []);
  assert.equal(f.toolProbeCalls.filter(c => c.sessionId === 't-pq-restart-remote').length, 0);
  assert.deepEqual(restartedQueue.projection('t-pq-restart-remote').pendingQueue, []);
});
