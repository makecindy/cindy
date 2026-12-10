import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  configureProvisionalSessions, forgetProvisionalSession, isProvisionalSession, markProvisionalSession,
} from '../../../desktop/src/main/localDb/provisionalSessions.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import {
  clearClaudeSessionBackgroundActivity, getClaudeSessionBackgroundActivity, noteClaudeSessionTurnState,
  observePluginEngineEvent, resetClaudeBackgroundActivityForTests,
} from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { sendToSessionLocks, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createHostSessionStop } from '../assembly/maker-session-stop.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';

const OWNER = 'session-stop-fixture-owner';
const token = 'fixture-token';
const instanceId = 'session-stop-host';
const ABORT = 'maker:abort-session';
const CLOSE = 'maker:close-session';
const STOP_ALL = 'maker:session-background-tasks:stop';
const DISCARD = 'maker:session:discard-provisional';
const ANY = 'maker:any-session-in-turn';

type Listener = (request: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>;
type FakeSession = {
  id: string; running: boolean; aborted: number; sent: string[]; backgroundTasks: unknown[];
  listener?: Listener; abort(): Promise<void>; closeIfIdle(): Promise<boolean>; isTurnRunning(): boolean;
  emit(event: { type: string; data?: unknown }): void;
};

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('loopback fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function fixture(input: TestContext, hooks: { beforeGoalStop?: (id: string) => Promise<void>; readSession?: (id: string) => Promise<void>; afterClose?: (id: string) => Promise<void> } = {}) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-session-stop-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  const signIn = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  signIn(OWNER);
  t.after(() => signIn(null));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(dbClient, OWNER);
  t.after(async () => { clearCurrentDbClient(dbClient); await dbClient.dispose(); });
  configureProvisionalSessions(profile);
  t.after(() => resetClaudeBackgroundActivityForTests());

  const maker = createFakeMaker();
  const created: string[] = [];
  const createSession = maker.createSession.bind(maker);
  maker.createSession = async (opts: Record<string, unknown>) => {
    const session = await createSession(opts) as unknown as FakeSession;
    created.push(session.id);
    Object.assign(session, {
      setInteractionListener(listener: Listener | null) { session.listener = listener ?? undefined; },
      async closeIfIdle() {
        if (session.isTurnRunning()) return false;
        maker.sessions.delete(session.id);
        return true;
      },
    });
    return session as never;
  };
  let closeFailure: Error | undefined;
  const closeSession = maker.closeSession.bind(maker);
  maker.closeSession = async (id: string) => {
    if (closeFailure) throw closeFailure;
    await closeSession(id);
    await hooks.afterClose?.(id);
  };
  const hub = createEventHub();
  const broker = createInteractionBroker({ hub });
  const goalStops: string[] = [];
  const queue = createInputQueue({
    hub,
    getMaker: () => maker,
    getOwner: activeOwnerScopeKey,
    interactions: broker,
    readSession: async (id: string) => (await hooks.readSession?.(id), { id, source: 'user', status: 'active', agentKind: 'claude-code',
      model: 'fixture-model', providerId: 'xd', workingDir: profile, permissionMode: 'ask', planModeEnabled: false }),
    readAuthorizationHistory: async () => [],
    persistMessage: async () => {},
    sent: () => {},
    admitLocalRoute: async () => {},
    beforeGoalStop: async (id: string) => { goalStops.push(id); await hooks.beforeGoalStop?.(id); },
  });
  const firstOwner = activeOwnerScopeKey();
  t.after(() => queue.dispose().catch((error: unknown) => { if (activeOwnerScopeKey() === firstOwner) throw error; }));

  const { assertWritable } = createHostWriteAdmission(() => (queue.isHeldForDesktop() ? 'desktop owns the profile' : null), () => false);
  const listChanges: string[] = [];
  const forgotten: string[] = [];
  const stop = createHostSessionStop({
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      assertWritable,
    },
    maker: () => maker as never,
    queue: {
      abortSession: (id, assertAuthority) => queue.abortSession(id, assertAuthority),
      hasRunningTurns: () => queue.hasRunningTurns(),
      isTurnRunning: id => queue.isTurnRunning(id),
      isTurnRecovering: id => queue.isTurnRecovering(id),
      isTurnSettling: id => queue.isTurnSettling(id),
      isTurnContinuationPending: id => queue.isTurnContinuationPending(id),
      hasPendingQueuedWork: id => queue.hasPendingQueuedWork(id),
      hasQueuedItems: id => queue.hasQueuedItems(id),
      resetAutoResumeForExplicitStop: id => queue.resetAutoResumeForExplicitStop(id),
      pauseGoalForExplicitStop: id => queue.pauseGoalForExplicitStop(id),
      withTaskInputSuspended: (ids, work, admit) => queue.withTaskInputSuspended(ids, work, admit),
    },
    isProvisional: isProvisionalSession,
    hasPendingInteraction: id => broker.hasPending(id),
    hasBackgroundActivity: getClaudeSessionBackgroundActivity,
    clearBackgroundActivity: clearClaudeSessionBackgroundActivity,
    captureInteractionCleanup: id => broker.captureDetach(id, 'session_closed'),
    captureCurrent: () => {
      const owner = activeOwnerScopeKey();
      return () => {
        assertWritable();
        if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) throw new Error('[NOT_FOUND] Host account changed');
      };
    },
    drafts: {
      emitSessionCreated() {},
      emitSessionListChangedLocally: id => { listChanges.push(id); },
      notifyPluginSessionCreated() {},
    },
    forgetRuntimeIntent: id => { forgotten.push(id); },
  });
  const assembly = testAssemblyContext({
    profileDir: profile, assertWritable, profileHoldGeneration: () => queue.profileHoldGeneration(), sessionStop: stop.ipc,
  });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['maker-session-stop'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['maker-session-stop'], bindings,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable, captureReplyScope: createHostReplyScopes(assembly),
  });
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token, instanceId, events: hub, isOwnerReady: () => true, getAuthState: auth,
    profileHold: () => (queue.isHeldForDesktop() ? 'desktop owns the profile' : null),
    readOwnerStamp: getActiveDataOwnerPushStamp, readSessionOwnerStamp: getActiveDataOwnerPushStamp, ipcRoute: route,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  let view = auth();
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, instanceId,
    readOwner: () => view, applyAuthState: state => { view = state as typeof view; },
  });
  const started = async (id: string) => {
    await queue.enqueue(id, { clientId: `${id}-first`, text: 'first' });
    await until(() => maker.getSession(id)?.isTurnRunning() === true);
    return maker.getSession(id) as unknown as FakeSession;
  };
  const idle = async (id: string) => maker.createSession({ id, agentKind: 'claude-code', workingDir: profile }) as unknown as Promise<FakeSession>;
  const draft = (id: string) => {
    drizzle.insert(schema.sessions).values({ id, createdAt: 1, updatedAt: 1, workingDir: profile }).run();
    markProvisionalSession(id);
  };
  return {
    profile, maker, queue, broker, goalStops, listChanges, forgotten, created, started, idle, draft,
    call: (channel: string, args: unknown[]) => proxy.invoke(findHostIpcEntry(channel)!, args),
    row: (id: string) => drizzle.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.id, id)).get(),
    switchOwner: () => signIn('replacement-owner'),
    failClose: (error: Error) => { closeFailure = error; },
  };
}

function backgroundTool(sessionId: string) {
  noteClaudeSessionTurnState(sessionId, true);
  noteClaudeSessionTurnState(sessionId, false);
  observePluginEngineEvent(sessionId, { type: 'tool_use', data: { toolUseId: `${sessionId}-tool`, toolName: 'Bash', input: {} } } as never);
}

function ask(session: FakeSession, requestId: string, extra: Record<string, unknown> = {}) {
  return session.listener!({ requestId, kind: 'permission', toolName: 'Bash', input: { command: 'ls' }, ...extra },
    new AbortController().signal);
}

test('abort stops the live turn, settles its pending prompt and leaves later prompts and the queue working', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  const pending = ask(live, 'perm-1');
  await until(() => f.broker.hasPending('task'));
  await f.queue.enqueue('task', { clientId: 'task-second', text: 'second' });

  assert.equal(await f.call(ABORT, ['task']), undefined);
  assert.equal(live.aborted, 1);
  assert.deepEqual(f.goalStops, ['task']);
  assert.deepEqual(await pending, { kind: 'permission', behavior: 'deny', reason: 'session_aborted' });
  assert.equal(f.broker.hasPending('task'), false);
  await until(() => live.sent.length === 2);
  assert.deepEqual(live.sent, ['first', 'second']);

  const later = ask(live, 'perm-2');
  await until(() => f.broker.pending('task').some(entry => entry.requestId === 'perm-2'));
  f.broker.respond('task', 'perm-2', { kind: 'permission', behavior: 'allow' });
  assert.deepEqual(await later, { kind: 'permission', behavior: 'allow' });
});

test('abort leaves an asynchronous question open, as Desktop main does', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  void live.listener!({ requestId: 'async-q', kind: 'ask_user_question', delivery: 'async', questions: [] },
    new AbortController().signal);
  const pending = ask(live, 'perm-1');
  await until(() => f.broker.pending('task').length === 2);
  assert.equal(await f.call(ABORT, ['task']), undefined);
  await pending;
  assert.deepEqual(f.broker.pending('task').map(entry => entry.requestId), ['async-q']);
});

test('a turn that stays running after abort is reconciled once the live session goes idle', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  live.abort = async () => { live.aborted += 1; };
  await f.queue.enqueue('task', { clientId: 'task-second', text: 'second' });

  assert.equal(await f.call(ABORT, ['task']), undefined);
  assert.equal(live.aborted, 1);
  assert.equal(f.queue.isTurnRunning('task'), true);
  live.running = false;
  await until(() => live.sent.length === 2);
  assert.deepEqual(live.sent, ['first', 'second']);
});

function heldAbort(session: FakeSession) {
  const release = Promise.withResolvers<void>();
  session.abort = async () => {
    session.aborted += 1;
    session.emit({ type: 'done', data: { cancelled: true } });
    await release.promise;
  };
  return release;
}

async function settled() {
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  // real-wait: 迟到的中止若误唤醒队列，重建会话与发送没有可等的事件；留一段真实时间让它们落地再断言
  await new Promise(resolve => setTimeout(resolve, 100));
}

test('a late abort after close neither recreates the task nor sends its queued input', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  void ask(live, 'perm-1');
  await until(() => f.broker.hasPending('task'));
  await f.queue.enqueue('task', { clientId: 'task-second', text: 'second' });
  const release = heldAbort(live);
  const aborting = f.call(ABORT, ['task']);
  await until(() => live.aborted === 1);

  assert.equal(await f.call(CLOSE, ['task']), undefined);
  assert.equal(f.maker.getSession('task'), null);
  release.resolve();
  assert.equal(await aborting, undefined);
  await settled();

  assert.equal(f.maker.getSession('task'), null);
  assert.deepEqual(f.created, ['task']);
  assert.deepEqual(live.sent, ['first']);
  assert.equal(f.queue.hasQueuedItems('task'), true);
});

test('a late abort leaves the prompts of a task reopened under the same id', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  void ask(live, 'perm-old');
  await until(() => f.broker.hasPending('task'));
  const release = heldAbort(live);
  const aborting = f.call(ABORT, ['task']);
  await until(() => live.aborted === 1);
  assert.equal(await f.call(CLOSE, ['task']), undefined);

  const reopened = await f.idle('task');
  f.broker.attach(reopened as never, 'task');
  void ask(reopened, 'perm-new');
  await until(() => f.broker.hasPending('task'));
  release.resolve();
  assert.equal(await aborting, undefined);
  await settled();

  assert.deepEqual(f.broker.pending('task').map(entry => entry.requestId), ['perm-new']);
  assert.deepEqual(reopened.sent, []);
});

test('an abort that loses its owner leaves the next owner\'s prompts and queue alone', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  void ask(live, 'perm-old');
  await until(() => f.broker.hasPending('task'));
  const release = heldAbort(live);
  const aborting = f.call(ABORT, ['task']);
  await until(() => live.aborted === 1);

  f.switchOwner();
  await f.maker.closeSession('task');
  const reopened = await f.idle('task');
  f.broker.attach(reopened as never, 'task');
  void ask(reopened, 'perm-new');
  await until(() => f.broker.pending('task').some(entry => entry.requestId === 'perm-new'));
  release.resolve();
  await assert.rejects(aborting, { code: 'OWNER_CHANGED' });
  await settled();

  assert.deepEqual(f.broker.pending('task').map(entry => entry.requestId), ['perm-new']);
  assert.deepEqual(reopened.sent, []);
});

test('abort refuses bad input, a profile hold and a stale owner before touching the turn', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  for (const args of [[], [42], [null]]) await assert.rejects(f.call(ABORT, args), { code: 'INVALID_PARAMS' });
  f.queue.holdForDesktop('desktop owns the profile');
  await assert.rejects(f.call(ABORT, ['task']), { code: 'PRECONDITION_FAILED' });
  assert.equal(live.aborted, 0);
  assert.deepEqual(f.goalStops, []);
});

test('close honours preserveWorkspace and leaves the task folder, settling prompts as closed', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.idle('kept');
  f.broker.attach(live as never, 'kept');
  const pending = ask(live, 'perm-close');
  await until(() => f.broker.hasPending('kept'));
  fs.writeFileSync(path.join(f.profile, 'work.txt'), 'keep me');

  assert.equal(await f.call(CLOSE, ['kept', { preserveWorkspace: true }]), undefined);
  assert.equal(f.maker.getSession('kept'), null);
  assert.deepEqual(await pending, { kind: 'permission', behavior: 'deny', reason: 'session_closed' });
  assert.equal(fs.readFileSync(path.join(f.profile, 'work.txt'), 'utf8'), 'keep me');
  await assert.rejects(f.call(CLOSE, ['kept', { preserveWorkspace: 'yes' }]), { code: 'INVALID_PARAMS' });
});

test('close with onlyIfIdle keeps every task Desktop treats as busy and closes an idle one', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.started('running');
  const direct = await f.idle('direct');
  direct.running = true;
  const background = await f.idle('background');
  background.backgroundTasks.push({ taskId: 'bash-1' });
  const prompting = await f.idle('prompting');
  f.broker.attach(prompting as never, 'prompting');
  void ask(prompting, 'perm-idle');
  await until(() => f.broker.hasPending('prompting'));
  await f.idle('queued');
  await f.queue.setInteractionLock('queued', 'fixture', true);
  await f.queue.enqueue('queued', { clientId: 'queued-1', text: 'waiting' });
  await f.queue.flushQueueSnapshots('queued');
  await f.idle('activity');
  backgroundTool('activity');
  assert.equal(getClaudeSessionBackgroundActivity('activity'), true);
  await f.idle('idle');

  for (const id of ['running', 'direct', 'background', 'prompting', 'queued', 'activity']) {
    assert.equal(await f.call(CLOSE, [id, { onlyIfIdle: true }]), undefined);
    assert.ok(f.maker.getSession(id), id);
  }
  assert.equal(await f.call(CLOSE, ['idle', { onlyIfIdle: true }]), undefined);
  assert.equal(f.maker.getSession('idle'), null);
});

test('close rechecks the owner after waiting for the task lock', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.idle('locked');
  const release = Promise.withResolvers<void>();
  const holding = withSendToSessionLock('locked', () => release.promise);
  const holder = sendToSessionLocks.get('locked');
  const closing = f.call(CLOSE, ['locked']);
  await until(() => sendToSessionLocks.get('locked') !== holder);
  f.switchOwner();
  release.resolve();
  await holding;
  await assert.rejects(closing, { code: 'OWNER_CHANGED' });
  assert.ok(f.maker.getSession('locked'));
});

test('stopping all background work closes the task, pauses its goal and clears its activity', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.idle('work');
  f.broker.attach(live as never, 'work');
  const pending = ask(live, 'perm-stop');
  await until(() => f.broker.hasPending('work'));
  live.backgroundTasks.push({ taskId: 'bash-1' });
  backgroundTool('work');
  assert.equal(getClaudeSessionBackgroundActivity('work'), true);

  assert.deepEqual(await f.call(STOP_ALL, ['work']), { ok: true });
  assert.equal(f.maker.getSession('work'), null);
  assert.equal(f.broker.hasPending('work'), false);
  assert.deepEqual(await pending, { kind: 'permission', behavior: 'deny', reason: 'session_closed' });
  assert.deepEqual(f.goalStops, ['work']);
  assert.equal(getClaudeSessionBackgroundActivity('work'), false);
});

test('a failed close keeps the background activity and reports the close error first', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { beforeGoalStop: async () => { throw createIpcError('UNSUPPORTED_CAPABILITY', 'goal pause failed'); } });
  const live = await f.idle('work');
  f.broker.attach(live as never, 'work');
  const pending = ask(live, 'perm-stop-failed');
  await until(() => f.broker.hasPending('work'));
  backgroundTool('work');
  f.failClose(createIpcError('PRECONDITION_FAILED', 'close failed'));

  await assert.rejects(f.call(STOP_ALL, ['work']), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.goalStops, ['work']);
  assert.equal(getClaudeSessionBackgroundActivity('work'), true);
  assert.equal(f.broker.hasPending('work'), true);
  f.broker.detach('work');
  assert.deepEqual(await pending, { kind: 'permission', behavior: 'deny', reason: 'session_closed' });
});

test('an owner change during the goal pause stops background work from closing the task', { timeout: 20_000 }, async t => {
  let switchOwner = () => {};
  const f = await fixture(t, { beforeGoalStop: async () => { switchOwner(); } });
  switchOwner = f.switchOwner;
  await f.idle('work');
  await assert.rejects(f.call(STOP_ALL, ['work']), { code: 'OWNER_CHANGED' });
  assert.ok(f.maker.getSession('work'));
});

for (const channel of [CLOSE, STOP_ALL]) {
  test(
    channel + ' leaves a new binding intact when the previous close settles late',
    { timeout: 20_000 },
    async t => {
      const closed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const f = await fixture(t, { afterClose: async () => { closed.resolve(); await reply.promise; } });
      setSessionRouteLockImplementation(withSendToSessionLock);
      t.after(() => setSessionRouteLockImplementation(null));
      const old = await f.idle('work');
      f.broker.attach(old as never, 'work');
      let expireLock: (() => void) | undefined;
      const originalTimer = globalThis.setTimeout;
      const timer = t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === 5 * 60_000 && !expireLock) expireLock = () => callback(...args);
        return originalTimer(callback, delay, ...args);
      }) as typeof setTimeout);

      const closing = f.call(channel, ['work']);
      try {
        await closed.promise;
        assert.ok(expireLock);
        timer.mock.restore();
        expireLock();
        const next = await f.started('work');
        const newPending = ask(next, 'after-budget');
        await until(() => f.broker.pending('work').some(entry => entry.requestId === 'after-budget'));
        reply.resolve();
        await closing;
        assert.deepEqual(f.broker.pending('work').map(entry => entry.requestId), ['after-budget']);
        f.broker.detach('work');
        assert.equal((await newPending).reason, 'session_closed');
      } finally {
        reply.resolve();
        await closing.catch(() => {});
      }
    },
  );
}

test('discard removes an idle draft and its runtime, and keeps a draft whose turn is running', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.draft('draft');
  await f.idle('draft');
  assert.deepEqual(await f.call(DISCARD, ['draft']), { discarded: true, remaining: false });
  assert.equal(f.row('draft'), undefined);
  assert.equal(f.maker.getSession('draft'), null);
  assert.equal(isProvisionalSession('draft'), false);
  assert.deepEqual(f.listChanges, ['draft']);
  assert.deepEqual(f.forgotten, ['draft']);

  f.draft('busy');
  await f.started('busy');
  assert.deepEqual(await f.call(DISCARD, ['busy']), { discarded: false, remaining: true });
  assert.ok(f.row('busy'));
  f.draft('queued');
  await f.idle('queued');
  await f.queue.setInteractionLock('queued', 'fixture', true);
  await f.queue.enqueue('queued', { clientId: 'queued-1', text: 'waiting' });
  await f.queue.flushQueueSnapshots('queued');
  assert.deepEqual(await f.call(DISCARD, ['queued']), { discarded: false, remaining: true });
  assert.ok(f.maker.getSession('queued'));
  assert.deepEqual(await f.call(DISCARD, ['committed']), { discarded: false, remaining: false });
  await assert.rejects(f.call(DISCARD, ['']), { code: 'INVALID_PARAMS' });
});

test('discard keeps a draft that accepts new input while its runtime is closing', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.draft('draft');
  const live = await f.idle('draft');
  await f.queue.setInteractionLock('draft', 'fixture', true);
  const closing = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const closeIfIdle = live.closeIfIdle.bind(live);
  live.closeIfIdle = async () => {
    closing.resolve();
    await proceed.promise;
    return closeIfIdle();
  };
  const discarding = f.call(DISCARD, ['draft']);
  await closing.promise;
  await f.queue.enqueue('draft', { clientId: 'draft-1', text: 'hello' });
  assert.equal(f.queue.hasQueuedItems('draft'), true);
  proceed.resolve();

  assert.deepEqual(await discarding, { discarded: false, remaining: true });
  assert.ok(f.row('draft'));
  assert.equal(isProvisionalSession('draft'), true);
  assert.deepEqual(f.listChanges, []);
  assert.deepEqual(f.forgotten, []);
});

test('discard turns away input still on its way in, so nothing is accepted for the deleted draft', { timeout: 20_000 }, async t => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = true;
  const f = await fixture(t, { readSession: async () => {
    if (!hold) return;
    hold = false;
    reading.resolve();
    await release.promise;
  } });
  f.draft('draft');
  const sending = f.queue.enqueue('draft', { clientId: 'draft-late', text: 'late' });
  void sending.catch(() => {});
  await reading.promise;

  assert.deepEqual(await f.call(DISCARD, ['draft']), { discarded: true, remaining: false });
  release.resolve();
  await assert.rejects(sending, /cancelled before acceptance/);
  await settled();
  assert.equal(f.queue.hasQueuedItems('draft'), false);
  assert.deepEqual(f.created, []);
});

test('a late abort leaves a prompt raised by the next turn of the same task', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  await f.queue.enqueue('task', { clientId: 'task-second', text: 'second' });
  const release = heldAbort(live);
  const aborting = f.call(ABORT, ['task']);
  await until(() => live.aborted === 1);
  await until(() => live.sent.length === 2);
  void ask(live, 'perm-turn2');
  await until(() => f.broker.hasPending('task'));

  release.resolve();
  assert.equal(await aborting, undefined);
  await settled();
  assert.deepEqual(f.broker.pending('task').map(entry => entry.requestId), ['perm-turn2']);
});

test('a late abort after an owner change leaves that task\'s prompts and queue alone', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const live = await f.started('task');
  let answered = false;
  void ask(live, 'perm-old').then(() => { answered = true; });
  await until(() => f.broker.hasPending('task'));
  const release = heldAbort(live);
  const aborting = f.call(ABORT, ['task']);
  await until(() => live.aborted === 1);

  f.switchOwner();
  release.resolve();
  await assert.rejects(aborting, { code: 'OWNER_CHANGED' });
  await settled();
  assert.equal(answered, false);
  assert.deepEqual(f.created, ['task']);
});

test('discard that keeps a busy draft leaves input still on its way in alone', { timeout: 20_000 }, async t => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const f = await fixture(t, { readSession: async () => {
    if (!hold) return;
    hold = false;
    reading.resolve();
    await release.promise;
  } });
  f.draft('draft');
  const live = await f.idle('draft');
  await f.queue.setInteractionLock('draft', 'fixture', true);
  const closing = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const closeIfIdle = live.closeIfIdle.bind(live);
  live.closeIfIdle = async () => {
    closing.resolve();
    await proceed.promise;
    return closeIfIdle();
  };
  const discarding = f.call(DISCARD, ['draft']);
  await closing.promise;
  await f.queue.enqueue('draft', { clientId: 'draft-1', text: 'hello' });
  hold = true;
  const second = f.queue.enqueue('draft', { clientId: 'draft-2', text: 'world' });
  void second.catch(() => {});
  await reading.promise;
  proceed.resolve();

  assert.deepEqual(await discarding, { discarded: false, remaining: true });
  release.resolve();
  await second;
  assert.ok(f.row('draft'));
});

test('discard that waited for the task lock leaves a draft committed meanwhile and its runtime alone', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.draft('draft');
  await f.idle('draft');
  const release = Promise.withResolvers<void>();
  const holding = withSendToSessionLock('draft', () => release.promise);
  const holder = sendToSessionLocks.get('draft');
  const discarding = f.call(DISCARD, ['draft']);
  await until(() => sendToSessionLocks.get('draft') !== holder);
  forgetProvisionalSession('draft');
  release.resolve();
  await holding;

  assert.deepEqual(await discarding, { discarded: false, remaining: false });
  assert.ok(f.row('draft'));
  assert.ok(f.maker.getSession('draft'));
});

test('discard rechecks the owner after waiting for the task lock', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.draft('draft');
  await f.idle('draft');
  const release = Promise.withResolvers<void>();
  const holding = withSendToSessionLock('draft', () => release.promise);
  const holder = sendToSessionLocks.get('draft');
  const discarding = f.call(DISCARD, ['draft']);
  await until(() => sendToSessionLocks.get('draft') !== holder);
  f.switchOwner();
  release.resolve();
  await holding;
  await assert.rejects(discarding, { code: 'OWNER_CHANGED' });
  assert.ok(f.row('draft'));
  assert.ok(f.maker.getSession('draft'));
});

test('any-session-in-turn follows running turns and stays readable during a profile hold', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  assert.equal(await f.call(ANY, []), false);
  await f.started('task');
  assert.equal(await f.call(ANY, []), true);
  f.queue.holdForDesktop('desktop owns the profile');
  assert.equal(await f.call(ANY, []), true);
});
