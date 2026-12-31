import { sessionActionMessagePublisher } from '../assembly/session-actions.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { listInterruptedResumeCandidateRows } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { botProfiles, botSessionLinks, messages, sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { HOST_IPC_DEFAULT_TIMEOUT_MS } from '@cindy/maker-shared/host-ipc-registry';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import {
  createStartupResumeCore, hostStartupResumePorts, listHostInterruptedCandidates, STARTUP_RESUME_SUMMARY_WAIT_MS,
  type StartupResumeDispatcher, type StartupResumeOutcome, type StartupResumeReceipt,
} from './startupResumeCore.js';
import { markSessionTurnStartedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import { imClaimPersistence } from '../message-store.js';
import { createImUserMessagePersistence } from '../../../desktop/src/main/im/messagePersistenceCore.js';
import { goalOwnsAutomaticRecovery } from './goal-runtime.js';
import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  consumeStartupInterruptedResumeMarker, requestStartupInterruptedResumeMarker,
} from '../../../desktop/src/main/maker-host/startupInterruptedResume.js';

const quiet = { info() {} };

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const clients: DbClient[] = [];
  const open = async (ownerId: string) => {
    const opened = await openOwnerDatabase({
      userDataDir: root, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
    clearCurrentDbClient();
    setCurrentDbClient(client, ownerId);
    clients.push(client);
    return client;
  };
  t.after(async () => {
    clearCurrentDbClient();
    for (const client of clients) await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, open };
}

function seed(client: DbClient, id: string, startedAt: number, tool?: string) {
  client.drizzle.insert(sessions).values({
    id, source: 'desktop', status: 'active', title: id, workingDir: '/project',
    activeTurnStartedAt: startedAt, createdAt: 1, updatedAt: 1,
  }).run();
  client.drizzle.insert(messages).values({
    id: `${id}-user`, clientId: `${id}-user`, sessionId: id, role: 'user', content: JSON.stringify('go'), createdAt: startedAt,
  }).run();
  if (tool) {
    client.drizzle.insert(messages).values({
      id: `${id}-tool`, clientId: `${id}-tool`, sessionId: id, role: 'tool_use',
      content: JSON.stringify({ toolName: tool, input: {} }), createdAt: startedAt + 1,
    }).run();
  }
}

async function drain() {
  for (let round = 0; round < 5; round += 1) await new Promise<void>(resolve => setImmediate(resolve));
}

function settledBeforeDrain<T>(result: Promise<T>): Promise<T> {
  return Promise.race([result, drain().then(() => assert.fail('expected startup recovery to settle'))]);
}

async function patchArrives(patches: Array<{ sessionId: string; patch: Record<string, unknown> }>, sessionId: string, patch: Record<string, unknown>) {
  const deadline = Date.now() + 2_000;
  while (!patches.some(event => event.sessionId === sessionId && isDeepStrictEqual(event.patch, patch))) {
    if (Date.now() > deadline) assert.fail(`missing session patch for ${sessionId}: ${JSON.stringify(patch)}`);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
}

async function mainCandidates() {
  return (await listInterruptedResumeCandidateRows(() => false)).map(row => ({
    sessionId: row.sessionId, interruptedAt: row.interruptedAt, activity: row.lastToolUse?.toolName ?? null,
  }));
}

function manualTimers() {
  const due = new Set<{ fn: () => void; delayMs: number }>();
  return {
    setTimer: (fn: () => void, delayMs: number) => {
      const handle = { fn, delayMs };
      due.add(handle);
      return handle;
    },
    clearTimer: (handle: unknown) => { due.delete(handle as { fn: () => void; delayMs: number }); },
    flushStagger() {
      for (const handle of [...due]) {
        if (handle.delayMs >= 60_000 || handle.delayMs === STARTUP_RESUME_SUMMARY_WAIT_MS) continue;
        due.delete(handle);
        handle.fn();
      }
    },
    pending(delayMs: number) {
      return [...due].filter(handle => handle.delayMs === delayMs).length;
    },
    flushSummaryBudget() {
      for (const handle of [...due]) {
        if (handle.delayMs !== STARTUP_RESUME_SUMMARY_WAIT_MS) continue;
        due.delete(handle);
        handle.fn();
      }
    },
    flushDecisionTimeout() {
      for (const handle of [...due]) {
        if (handle.delayMs !== 60_000) continue;
        due.delete(handle);
        handle.fn();
      }
    },
    flushDispatchTimeouts() {
      for (const handle of [...due]) {
        if (handle.delayMs < 120_000) continue;
        due.delete(handle);
        handle.fn();
      }
    },
  };
}

function testDispatcher(store: Map<string, StartupResumeReceipt>) {
  const calls = { receipt: 0, probe: 0, resume: [] as string[], park: [] as string[], models: 0, released: [] as string[] };
  const control = {
    online: true,
    unreadable: new Set<string>(),
    released: true,
    abandons: new Map<string, () => void>(),
    abandonBeforeAcceptance: new Set<string>(),
    ineligible: new Set<string>(),
    goalOwns: async (_sessionId: string) => false,
    onReceipt: (_sessionId: string) => {},
    receiptGates: new Map<string, { reached: PromiseWithResolvers<void>; release: Promise<void> }>(),
    outcomes: new Map<string, StartupResumeOutcome | 'lost-reply'>(),
    probeGate: null as Promise<void> | null,
    resumeGate: null as { entered: PromiseWithResolvers<void>; release: Promise<void> } | null,
  };
  const settle = (sessionId: string, itemId: string, kind: StartupResumeReceipt['kind'], isCurrent: () => boolean) => {
    if (!isCurrent()) return 'superseded' as const;
    const outcome = control.outcomes.get(sessionId) ?? 'accepted';
    if (outcome === 'rejected' || outcome === 'superseded') return outcome;
    if (store.get(sessionId)?.id !== itemId) {
      store.set(sessionId, { kind, id: itemId });
      if (kind === 'queued') calls.models += 1;
    }
    if (outcome === 'lost-reply') throw new Error('reply lost after commit');
    return 'accepted' as const;
  };
  let cancelSession: ((sessionId: string) => void) | undefined;
  const dispatcher: StartupResumeDispatcher = {
    bindSessionCancellation(cancel) { cancelSession = cancel; },
    async receipt(sessionId) {
      calls.receipt += 1;
      if (control.unreadable.has(sessionId)) throw new Error('receipt store unavailable');
      const gate = control.receiptGates.get(sessionId);
      if (gate) {
        gate.reached.resolve();
        await gate.release;
      }
      control.onReceipt(sessionId);
      return store.get(sessionId) ?? null;
    },
    async isEligible(sessionId) { return !control.ineligible.has(sessionId) && !(await control.goalOwns(sessionId)); },
    async isStopped() { return false; },
    async probeConnectivity() {
      calls.probe += 1;
      await control.probeGate;
      return control.online;
    },
    async resume(sessionId, itemId, isCurrent, onAbandoned) {
      calls.resume.push(`${sessionId}:${itemId}`);
      if (onAbandoned) control.abandons.set(sessionId, onAbandoned);
      if (control.abandonBeforeAcceptance.has(sessionId)) {
        onAbandoned?.();
        return 'accepted';
      }
      const gate = control.resumeGate;
      if (gate) {
        control.resumeGate = null;
        gate.entered.resolve();
        await gate.release;
      }
      return settle(sessionId, itemId, 'queued', isCurrent);
    },
    async park(sessionId, itemId, isCurrent) {
      calls.park.push(`${sessionId}:${itemId}`);
      return settle(sessionId, itemId, 'waiting', isCurrent);
    },
    async releaseRestored(sessionId) {
      calls.released.push(sessionId);
      return control.released ? 'released' : 'refused';
    },
  };
  return { dispatcher, calls, control, cancelSession: (id: string) => {
    assert.ok(cancelSession);
    cancelSession(id);
  } };
}

function harness(root: string, store: Map<string, StartupResumeReceipt>) {
  const state = {
    scope: 'owner-a:1', held: false, holdGeneration: 0, declared: true,
    runtimeReady: true, deviceLinked: true,
    companionShadow: (): ((botId: string) => boolean) | null => null,
    waitForCompanionShadow: async (): Promise<((botId: string) => boolean) | null> => null,
    heldSeen: Promise.withResolvers<void>(),
    interruptionGates: new Map<string, { reached: PromiseWithResolvers<void>; release: Promise<void> }>(),
    failDispatchTimer: false,
    unreadableInterruption: new Set<string>(), publishFaults: new Set<string>(),
  };
  const timers = manualTimers();
  const patches: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
  const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const { dispatcher, calls, control, cancelSession } = testDispatcher(store);
  const create = () => {
    const ports = hostStartupResumePorts({
      dispatcher: null,
      profileDir: root,
      version: '9.9.9',
      isHeld: () => {
        if (state.held) state.heldSeen.resolve();
        return state.held;
      },
      holdGeneration: () => state.holdGeneration,
      isDeclared: () => state.declared,
      isReady: () => state.runtimeReady,
      hasDeviceLink: () => state.deviceLinked,
      companionShadow: () => state.companionShadow(),
      waitForCompanionShadow: () => state.waitForCompanionShadow(),
      publish: (event) => {
        if (state.publishFaults.has(event.sessionId)) throw new Error('session patch publish failed');
        patches.push(event);
      },
      log: { info: (message, fields) => { logs.push({ message, fields }); } },
    });
    return createStartupResumeCore({
      ...ports,
      readInterruption: async (sessionId) => {
        if (state.unreadableInterruption.has(sessionId)) throw new Error('interruption row unreadable');
        const gate = state.interruptionGates.get(sessionId);
        if (gate) {
          state.interruptionGates.delete(sessionId);
          gate.reached.resolve();
          await gate.release;
        }
        return ports.readInterruption(sessionId);
      },
      dispatcher,
      scope: () => state.scope,
      setTimer: (fn, delayMs) => {
        if (state.failDispatchTimer && delayMs === 120_000) throw new Error('timer registration failed');
        return timers.setTimer(fn, delayMs);
      },
      clearTimer: timers.clearTimer,
    });
  };
  return { state, timers, patches, logs, calls, control, create, cancelSession };
}

test('a rejected IM claim survives writer loss before or after its message insert', async t => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  const published: Record<string, unknown>[] = [];
  let current = true;
  const publication = sessionActionMessagePublisher({ dataOwnerId: 'owner-a', ownerGeneration: 3 }, () => current, event => published.push(event));
  for (const id of ['saved', 'saving']) {
    seed(client, id, 2_000);
    const clientId = id === 'saved' ? 'saved-user' : 'not-yet-inserted';
    const store = imClaimPersistence(client.drizzle, publication);
    store.claim(id, clientId);
    let startedAt: number | undefined;
    await markSessionTurnStartedDurable(id, () => {}, value => { startedAt = value; }, true);
    assert.equal((await client.queryOne<{at: number | null}>('SELECT active_turn_started_at AS at FROM sessions WHERE id=?', [id]))?.at, null);
    const { default: Database } = await import('better-sqlite3');
    const file = await client.queryOne<{file: string}>("SELECT file FROM pragma_database_list WHERE name='main'");
    const lock = new Database(file!.file);
    if (id === 'saving') lock.exec('BEGIN IMMEDIATE');
    try {
      const start = performance.now();
      store.reject(id, clientId, startedAt, { code: 'missing_auth', message: 'Authentication required' }, true);
      assert.ok(performance.now() - start < 200);
    }
    finally { lock.close(); }
  }
  await client.dispose();
  const reopened = await open('owner-a');
  const claims = imClaimPersistence(reopened.drizzle, publication);
  claims.recover();
  claims.recover();
  const errors = await reopened.query<{ session_id: string; content: string }>("SELECT session_id, content FROM messages WHERE role='error' ORDER BY session_id");
  assert.deepEqual(errors.map(row => JSON.parse(row.content).code), ['missing_auth', 'SESSION_CLOSED']);
  assert.equal(JSON.parse(errors[0].content).message, 'Authentication required');
  const saved = await reopened.queryOne<{id: string}>("SELECT id FROM messages WHERE session_id='saved' AND role='error'");
  assert.deepEqual(published.map(({ messageId, ownerStamp, sessionAction }) => [messageId, ownerStamp, sessionAction]),
    [[saved!.id, { dataOwnerId: 'owner-a', ownerGeneration: 3 }, true]]);
  current = false;
  claims.claim('saved', 'old-owner-input');
  claims.reject('saved', 'old-owner-input', undefined, { code: 'missing_auth', message: 'Authentication required' }, true);
  assert.equal(published.length, 1);
  const unexpected = () => assert.fail('late persistence must not publish a rejected input');
  const persist = createImUserMessagePersistence({ ...claims, createMessage: unexpected,
    patchMessageAgentMeta: unexpected, broadcastMessageAgentMetaUpdate: unexpected, enqueueDurableWrite: unexpected });
  for (const [id, clientId] of [['saved', 'saved-user'], ['saving', 'not-yet-inserted']]) {
    assert.ok(claims.rejected(id, clientId));
    assert.equal(await persist({ sessionId: id, text: 'late', existingClientId: clientId, claimIsNew: true }), null);
  }
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  await core.settled();
  assert.deepEqual(await core.candidates(), []);
  assert.deepEqual(h.calls.resume, []);
  assert.deepEqual(h.patches, []);
});

test('IM claim rows and rejections drop the cached session list count', async t => {
  const { open } = await fixture(t);
  const client = await open('owner-a');
  const id = 'claim-list-count';
  seed(client, id, 2_000);
  const readCount = async () => (await client.queryOne<{ n: number | null }>('SELECT list_message_count AS n FROM sessions WHERE id = ?', [id]))?.n;
  const cache = () => client.exec('UPDATE sessions SET list_message_count = 4 WHERE id = ?', [id]);
  const claims = imClaimPersistence(client.drizzle);

  await cache();
  const dispatch = claims.claim(id, 'user-1');
  assert.equal(await readCount(), null);

  await cache();
  dispatch(3_000);
  assert.equal(await readCount(), null);

  await cache();
  claims.reject(id, 'user-2', undefined, { code: 'missing_auth', message: 'Authentication required' });
  assert.equal(await readCount(), null);
  await client.dispose();
});

test('a claimed IM retry persists an interruptible turn without waiting on the SQLite writer', async t => {
  const { root, open } = await fixture(t);
  const writer = await open('owner-a');
  const id = 'claimed-im-retry';
  seed(writer, id, 2_000);
  const claims = imClaimPersistence(writer.drizzle);
  const dispatch = claims.claim(id, id + '-user');
  let startedAt: number | undefined;
  const admit = () => {};
  let now = 3_000;
  const stamp = t.mock.method(Date, 'now', () => now);
  const readMarker = async () => (await writer.queryOne<{ at: number | null }>(
    'SELECT active_turn_started_at AS at FROM sessions WHERE id = ?', [id],
  ))?.at;
  await markSessionTurnStartedDurable(id, admit, value => { startedAt = value; }, true, true);
  assert.equal(await readMarker(), null);
  dispatch(startedAt);
  assert.equal(await readMarker(), startedAt);

  const { default: Database } = await import('better-sqlite3');
  const file = await writer.queryOne<{ file: string }>("SELECT file FROM pragma_database_list WHERE name = 'main'");
  const timeout = await writer.queryOne<{ timeout: number }>('PRAGMA busy_timeout');
  const blocker = new Database(file!.file, { timeout: 0 });
  blocker.exec('BEGIN IMMEDIATE');
  try {
    const started = performance.now();
    await assert.rejects(markSessionTurnStartedDurable(id, admit, undefined, false, true), { code: 'SQLITE_BUSY' });
    assert.ok(performance.now() - started < 200);
    assert.deepEqual(await writer.queryOne('PRAGMA busy_timeout'), timeout);
    assert.equal(await readMarker(), startedAt);
  } finally {
    blocker.close();
  }
  now = 4_000;
  await markSessionTurnStartedDurable(id, admit, undefined, false, true);
  assert.equal(await readMarker(), 4_000);
  stamp.mock.restore();
  await writer.dispose();
  const reopened = await open('owner-a');
  imClaimPersistence(reopened.drizzle).recover();
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(h.calls.resume, [id + ':' + core.receiptId(id)]);
});

test('production assembly leaves candidates and the summary as on main and dispatches nothing', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'tool-task', 1_000, 'Bash');
  seed(client, 'plain-task', 2_000);
  const published: Record<string, unknown>[] = [];
  const core = createStartupResumeCore(hostStartupResumePorts({
    dispatcher: null, profileDir: root, version: '9.9.9', isHeld: () => false, holdGeneration: () => 0, isDeclared: () => true, companionShadow: () => null,
    isReady: () => true, hasDeviceLink: () => true, waitForCompanionShadow: async () => null,
    publish: event => published.push(event), log: quiet,
  }));
  core.start();
  core.resumeAfterHold();
  await core.settled();

  const expected = await mainCandidates();
  assert.deepEqual(expected.map(row => [row.sessionId, row.activity]).sort(), [['plain-task', null], ['tool-task', 'Bash']]);
  assert.deepEqual(await core.candidates(), expected);
  assert.deepEqual(await core.summary(), { mode: 'disabled', count: 0 });
  assert.equal(core.isAutoContinuePending('tool-task', 1_000), false);
  assert.deepEqual(published, []);
});

test('with the resume switch off a test dispatcher is never consulted', { timeout: 10_000 }, async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'task', 1_000);
  fs.writeFileSync(path.join(root, 'interrupted-turn-auto-resume-settings.json'), JSON.stringify({ enabled: false }));
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await settledBeforeDrain(core.summary()), { mode: 'disabled', count: 0 });
  assert.deepEqual(await core.candidates(), await mainCandidates());
  h.timers.flushStagger();
  await core.settled();

  assert.deepEqual(h.calls, { receipt: 0, probe: 0, resume: [], park: [], models: 0, released: [] });
  assert.deepEqual(h.patches, []);
});

async function updatedWithAutoResumeOff(t: TestContext) {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const marker = path.join(root, 'resume-interrupted-tasks-on-startup.json');
  const setAutoResume = (enabled: boolean) => {
    fs.writeFileSync(path.join(root, 'interrupted-turn-auto-resume-settings.json'), JSON.stringify({ enabled }));
  };
  setAutoResume(false);
  commitVolatileAppSession('cloud', 'owner-a');
  t.after(() => { commitVolatileAppSession('signed-out'); });
  const restart = async (prepare: (h: ReturnType<typeof harness>) => void = () => {}) => {
    const h = harness(root, new Map());
    prepare(h);
    const core = h.create();
    core.start();
    const summary = await settledBeforeDrain(core.summary());
    h.timers.flushStagger();
    await settledBeforeDrain(core.settled());
    core.cancel();
    return { mode: summary.mode, resumed: h.calls.resume.length };
  };
  return { root, open, marker, setAutoResume, restart };
}

const UPDATED = { version: '9.9.9', ownerId: 'owner-a' };
const RESUMED = { mode: 'resumed', resumed: 1 };
const LEFT_TO_USER = { mode: 'disabled', resumed: 0 };

test('an update continues the task it interrupted once although automatic continuation is off', { timeout: 10_000 }, async (t) => {
  const { root, marker, restart } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED);

  assert.deepEqual(await restart(), RESUMED);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(await restart(), LEFT_TO_USER);
});

test('an update that was cancelled, did not install or happened long ago continues nothing', { timeout: 10_000 }, async (t) => {
  const { root, marker, restart } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED)?.();
  assert.deepEqual(await restart(), LEFT_TO_USER);

  requestStartupInterruptedResumeMarker(root, { ...UPDATED, version: '9.9.10' });
  const logs: Array<{ message: string; fields?: Record<string, unknown> }>[] = [];
  assert.deepEqual(await restart(h => { logs.push(h.logs); }), LEFT_TO_USER);
  assert.deepEqual(logs[0].filter(({ message }) => message.startsWith('update resume skipped')).map(({ fields }) => fields),
    [{ requested: '9.9.10', running: '9.9.9' }]);
  assert.equal(fs.existsSync(marker), false);

  requestStartupInterruptedResumeMarker(root, UPDATED);
  const request = JSON.parse(fs.readFileSync(marker, 'utf8'));
  fs.writeFileSync(marker, JSON.stringify({ ...request, at: request.at - 31 * 60_000 }));
  assert.deepEqual(await restart(), LEFT_TO_USER);
  assert.equal(fs.existsSync(marker), false);
});

test('an update made under one account never continues tasks of another', { timeout: 10_000 }, async (t) => {
  const { root, open, restart } = await updatedWithAutoResumeOff(t);
  seed(await open('owner-b'), 'other-task', 1_000);
  requestStartupInterruptedResumeMarker(root, UPDATED);
  commitVolatileAppSession('cloud', 'owner-b');
  assert.deepEqual(await restart(), LEFT_TO_USER);
  commitVolatileAppSession('cloud', 'owner-a');
  assert.deepEqual(await restart(), LEFT_TO_USER);
});

for (const [away, leave] of [
  ['switching to another account', () => { commitVolatileAppSession('cloud', 'owner-b'); }],
  ['signing out', () => { commitVolatileAppSession('signed-out'); }],
] as const) {
  test(`${away} ends the one continuation of the updated account`, { timeout: 10_000 }, async (t) => {
    const { root } = await updatedWithAutoResumeOff(t);
    requestStartupInterruptedResumeMarker(root, UPDATED);
    const h = harness(root, new Map());
    const core = h.create();
    core.start();
    assert.equal((await settledBeforeDrain(core.summary())).mode, 'resumed');
    core.cancel();
    leave();
    commitVolatileAppSession('cloud', 'owner-a');
    h.state.scope = 'owner-a:3';
    core.start();
    assert.equal((await settledBeforeDrain(core.summary())).mode, 'disabled');
  });
}

test('the update grants one batch even while the same account stays signed in', { timeout: 10_000 }, async (t) => {
  const { root, open } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED);
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.equal((await settledBeforeDrain(core.summary())).mode, 'resumed');
  h.timers.flushStagger();
  await settledBeforeDrain(core.settled());
  assert.equal(h.calls.resume.length, 1);

  h.state.held = true;
  h.state.holdGeneration += 1;
  h.state.held = false;
  core.resumeAfterHold();
  seed(await open('owner-a'), 'later-task', 2_000);
  core.resumeAfterHold();
  core.start();
  assert.equal((await settledBeforeDrain(core.summary())).mode, 'disabled');
  h.timers.flushStagger();
  await settledBeforeDrain(core.settled());
  assert.equal(h.calls.resume.length, 1);
  assert.deepEqual((await core.candidates()).map(row => row.sessionId).sort(), ['later-task', 'task']);
  core.cancel();
});

test('a Host that is signed in only long after the update continues nothing', { timeout: 10_000 }, async (t) => {
  const { root, marker } = await updatedWithAutoResumeOff(t);
  const signIn = async (afterMs: number) => {
    commitVolatileAppSession('signed-out');
    requestStartupInterruptedResumeMarker(root, UPDATED);
    const h = harness(root, new Map());
    const core = h.create();
    core.start();
    assert.equal(fs.existsSync(marker), false);
    const at = Date.now();
    const clock = t.mock.method(Date, 'now', () => at + afterMs);
    commitVolatileAppSession('cloud', 'owner-a');
    core.start();
    const { mode } = await settledBeforeDrain(core.summary());
    core.cancel();
    clock.mock.restore();
    return mode;
  };
  assert.equal(await signIn(60_000), 'resumed');
  assert.equal(await signIn(26 * 60 * 60_000), 'disabled');
});

test('without an account the Host continues tasks although it never gets a device link', { timeout: 10_000 }, async (t) => {
  const { root, setAutoResume, restart } = await updatedWithAutoResumeOff(t);
  commitVolatileAppSession('local');
  const local = (h: ReturnType<typeof harness>) => { h.state.deviceLinked = false; };
  requestStartupInterruptedResumeMarker(root, { ...UPDATED, ownerId: getActiveAppSession().dataOwnerId });
  assert.deepEqual(await restart(local), RESUMED);
  setAutoResume(true);
  assert.deepEqual(await restart(local), RESUMED);
});

test('a signed-in Host waits for its device link before continuing tasks', { timeout: 10_000 }, async (t) => {
  const { root } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED);
  const h = harness(root, new Map());
  h.state.deviceLinked = false;
  const core = h.create();
  core.start();
  await core.settled();
  assert.equal(h.calls.receipt, 0);
  h.state.deviceLinked = true;
  core.start();
  assert.equal((await settledBeforeDrain(core.summary())).mode, 'resumed');
  core.cancel();
});

test('the Host leaves the update marker to a desktop that is not attached or holds the profile', { timeout: 10_000 }, async (t) => {
  const { root, restart } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED);
  assert.deepEqual(await restart(h => { h.state.declared = false; }), LEFT_TO_USER);
  assert.deepEqual(await restart(h => { h.state.held = true; }), LEFT_TO_USER);
  assert.equal(consumeStartupInterruptedResumeMarker(root), true);
  assert.deepEqual(await restart(), LEFT_TO_USER);
});

test('with automatic continuation on the update marker is spent and grants nothing after it is switched off', { timeout: 10_000 }, async (t) => {
  const { root, setAutoResume, restart } = await updatedWithAutoResumeOff(t);
  requestStartupInterruptedResumeMarker(root, UPDATED);
  setAutoResume(true);
  assert.deepEqual(await restart(), RESUMED);
  setAutoResume(false);
  assert.deepEqual(await restart(), LEFT_TO_USER);

  requestStartupInterruptedResumeMarker(root, UPDATED);
  setAutoResume(true);
  const h = harness(root, new Map());
  h.state.runtimeReady = false;
  const core = h.create();
  core.start();
  setAutoResume(false);
  h.state.runtimeReady = true;
  core.start();
  assert.equal((await settledBeforeDrain(core.summary())).mode, 'disabled');
  assert.deepEqual(h.calls.resume, []);
});

test('one batch result drives the summary, the pending marker and the manual candidates', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'accepted-task', 1_000);
  seed(client, 'failed-task', 2_000, 'Edit');
  const h = harness(root, new Map());
  h.control.outcomes.set('failed-task', 'rejected');
  const probe = Promise.withResolvers<void>();
  h.control.probeGate = probe.promise;
  const core = h.create();
  core.start();

  assert.deepEqual(await core.candidates(), []);
  assert.equal(core.isAutoContinuePending('failed-task', 2_000), true);
  probe.resolve();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  h.timers.flushStagger();
  await core.settled();

  assert.deepEqual(await core.candidates(), [{ sessionId: 'failed-task', interruptedAt: 2_001, activity: 'Edit' }]);
  assert.equal(core.isAutoContinuePending('accepted-task', 1_000), true);
  assert.equal(core.isAutoContinuePending('failed-task', 2_000), false);
  await patchArrives(h.patches, 'failed-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(h.calls.models, 1);
  assert.equal(h.calls.resume.length, 2);
  assert.equal(h.calls.resume.find(call => call.startsWith('accepted-task:')), `accepted-task:${core.receiptId('accepted-task')}`);
  assert.deepEqual(h.patches, [{
    type: 'session_changed', sessionId: 'failed-task', patch: { interruptedTurnStartedAt: 2_000, autoContinuePending: false },
  }]);
});

test('cancelling during the startup probe restores the interruption once without dispatch', async t => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const h = harness(root, new Map());
  const probe = Promise.withResolvers<void>();
  h.control.probeGate = probe.promise;
  const core = h.create();
  const expected = [{
    type: 'session_changed', sessionId: 'task',
    patch: { interruptedTurnStartedAt: 1_000, autoContinuePending: false },
  }];
  core.start();
  try {
    await drain();
    assert.equal(h.calls.probe, 1);
    assert.equal(core.isAutoContinuePending('task', 1_000), true);
    h.cancelSession('task');
    assert.equal(core.isAutoContinuePending('task', 1_000), false);
    assert.deepEqual(h.patches, expected);

    probe.resolve();
    assert.deepEqual(await core.summary(), { mode: 'none', count: 0 });
    h.timers.flushStagger();
    await core.settled();
    assert.deepEqual(h.patches, expected);
    assert.deepEqual(h.calls.resume, []);
    assert.deepEqual(h.calls.park, []);
    assert.equal(h.calls.models, 0);
  } finally {
    probe.resolve();
    core.cancel();
  }
});

test('a registered network wait counts once across hold release, restart and A→B→A', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-b'), 'other-owner-task', 1_000);
  seed(await open('owner-a'), 'waiting-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>();
  const h = harness(root, store);
  h.control.online = false;
  h.state.held = true;
  h.state.holdGeneration = 1;
  const first = h.create();
  first.start();
  await h.state.heldSeen.promise;

  assert.equal(h.calls.park.length, 0);
  assert.deepEqual(await first.candidates(), []);
  h.state.held = false;
  first.resumeAfterHold();
  assert.deepEqual(await first.summary(), { mode: 'waiting-network', count: 1 });
  const waitId = store.get('waiting-task')?.id;
  assert.deepEqual(h.calls.park, [`waiting-task:${waitId}`]);
  assert.deepEqual(await first.candidates(), []);
  first.cancel();

  await open('owner-a');
  const restarted = h.create();
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), waitId);
  assert.deepEqual(await restarted.candidates(), []);

  h.state.scope = 'owner-b:2';
  await open('owner-b');
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), null);
  assert.notEqual(restarted.receiptId('other-owner-task'), null);
  h.state.scope = 'owner-a:3';
  await open('owner-a');
  restarted.start();
  assert.deepEqual(await restarted.summary(), { mode: 'waiting-network', count: 1 });
  assert.equal(restarted.receiptId('waiting-task'), waitId);
  assert.deepEqual(await restarted.candidates(), []);
  assert.deepEqual(h.calls.park.filter(call => call.startsWith('waiting-task:')), [`waiting-task:${waitId}`]);
  assert.equal(h.calls.models, 0);
});

test('a hold during an online dispatch retries the same item after release', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'held-task', 1_000);
  const h = harness(root, new Map());
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.control.resumeGate = { entered, release: release.promise };
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await entered.promise;
  h.state.held = true;
  h.state.holdGeneration += 1;
  release.resolve();
  await h.state.heldSeen.promise;

  assert.equal(h.calls.resume.length, 1);
  assert.deepEqual(await core.candidates(), []);
  h.state.held = false;
  core.resumeAfterHold();
  await core.settled();

  const itemId = core.receiptId('held-task');
  assert.deepEqual(h.calls.resume, [`held-task:${itemId}`, `held-task:${itemId}`]);
  assert.equal(h.calls.models, 1);
  assert.deepEqual(await core.candidates(), []);
});

test('an unknown dispatch receipt stays covered and pending until the restart reconciles it', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'lost-reply-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>();
  const h = harness(root, store);
  h.control.outcomes.set('lost-reply-task', 'lost-reply');
  const first = h.create();
  first.start();
  await first.summary();
  h.timers.flushStagger();
  await first.settled();

  assert.deepEqual(await first.candidates(), []);
  assert.equal(first.isAutoContinuePending('lost-reply-task', 1_000), true);
  first.cancel();
  seed(await open('owner-a'), 'later-task', 3_000);
  const restarted = h.create();
  restarted.start();

  assert.deepEqual(await restarted.summary(), { mode: 'resumed', count: 2 });
  assert.equal(restarted.receiptId('lost-reply-task'), store.get('lost-reply-task')?.id);
  assert.equal(restarted.isAutoContinuePending('lost-reply-task', 1_000), true);
  assert.deepEqual(await restarted.candidates(), []);
  assert.equal(h.calls.resume.length, 1);
  assert.equal(h.calls.models, 1);
});

test('a database replaced under the same owner scope retires the batch until a new start reconciles it', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'swapped-task', 1_000);
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  const itemId = core.receiptId('swapped-task');
  assert.notEqual(itemId, null);
  assert.deepEqual(await core.candidates(), []);

  await open('owner-a');
  assert.equal(core.receiptId('swapped-task'), null);
  assert.deepEqual(await core.candidates(), await mainCandidates());
  const waiting = core.summary();
  core.resumeAfterHold();
  assert.deepEqual(await waiting, { mode: 'resumed', count: 1 });
  assert.equal(core.receiptId('swapped-task'), itemId);
  assert.equal(core.isAutoContinuePending('swapped-task', 1_000), true);
  assert.deepEqual(await core.candidates(), []);
  assert.equal(h.calls.models, 1);
});

test('an unreadable receipt is counted, marked and hidden, and a recheck that still fails keeps it hidden without dispatching', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'unreadable-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>([['unreadable-task', { kind: 'queued', id: 'queued-1' }]]);
  const h = harness(root, store);
  h.control.unreadable.add('unreadable-task');
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(await core.candidates(), []);
  assert.equal(core.isAutoContinuePending('unreadable-task', 1_000), true);
  assert.equal(core.receiptId('unreadable-task'), null);
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.deepEqual(await core.candidates(), []);
  assert.ok(h.logs.some(entry => entry.message === 'startup resume receipt still unknown'
    && entry.fields?.sessionId === 'unreadable-task' && entry.fields?.failures === 2));
  assert.deepEqual(h.calls.resume, []);
  assert.deepEqual(h.calls.released, []);
  core.cancel();
  h.control.unreadable.clear();
  await open('owner-a');
  const restarted = h.create();
  restarted.start();

  assert.deepEqual(await restarted.summary(), { mode: 'resumed', count: 1 });
  assert.equal(restarted.receiptId('unreadable-task'), 'queued-1');
  assert.equal(restarted.isAutoContinuePending('unreadable-task', 1_000), true);
  assert.deepEqual(await restarted.candidates(), []);
  assert.deepEqual(h.calls.resume, []);
  assert.deepEqual(h.calls.released, ['unreadable-task']);
  assert.equal(h.calls.models, 0);
});

test('a recheck that finds no continuation returns the task to the manual list, and one that finds it covers and releases it', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'empty-task', 1_000);
  seed(client, 'queued-task', 2_000);
  const store = new Map<string, StartupResumeReceipt>([['queued-task', { kind: 'queued', id: 'queued-2' }]]);
  const h = harness(root, store);
  h.control.unreadable.add('empty-task');
  h.control.unreadable.add('queued-task');
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(await core.candidates(), []);

  h.control.unreadable.clear();
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.deepEqual((await core.candidates()).map(row => row.sessionId), ['empty-task']);
  assert.equal(core.receiptId('queued-task'), 'queued-2');
  assert.deepEqual(h.calls.released, ['queued-task']);
  assert.deepEqual(h.calls.resume, []);
  assert.deepEqual(h.calls.park, []);
});

test('a queued receipt on restart releases the paused continuation, and a refused release still covers it', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'released-task', 1_000);
  seed(client, 'stale-input-task', 2_000);
  const store = new Map<string, StartupResumeReceipt>([
    ['released-task', { kind: 'queued', id: 'queued-1' }],
    ['stale-input-task', { kind: 'queued', id: 'queued-2' }],
  ]);
  const h = harness(root, store);
  const releases: Record<string, boolean> = { 'released-task': true, 'stale-input-task': false };
  const core = h.create();
  h.control.onReceipt = sessionId => { h.control.released = releases[sessionId]!; };
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(h.calls.released, ['released-task', 'stale-input-task']);
  assert.equal(core.receiptId('stale-input-task'), 'queued-2');
  assert.deepEqual(await core.candidates(), []);
  assert.deepEqual(h.calls.resume, []);
});

test('a declared Host answers the summary from the batch once it starts, within the budget and never as disabled', { timeout: 10_000 }, async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const h = harness(root, new Map());
  h.state.waitForCompanionShadow = () => assert.fail('desktop-only recovery must not wait for companion authority');
  const core = h.create();
  const early = core.summary();
  await drain();
  assert.equal(h.timers.pending(STARTUP_RESUME_SUMMARY_WAIT_MS), 1);
  assert.ok(STARTUP_RESUME_SUMMARY_WAIT_MS < HOST_IPC_DEFAULT_TIMEOUT_MS);
  core.start();
  assert.deepEqual(await settledBeforeDrain(early), { mode: 'resumed', count: 1 });

  const late = harness(root, new Map());
  const idle = late.create();
  const waiting = idle.summary();
  await drain();
  late.timers.flushSummaryBudget();
  assert.deepEqual(await settledBeforeDrain(waiting), { mode: 'none', count: 0 });
  idle.start();
  assert.deepEqual(await settledBeforeDrain(idle.summary()), { mode: 'resumed', count: 1 });
});

test('a started batch with a pending probe answers none when the summary budget expires', { timeout: 10_000 }, async t => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const h = harness(root, new Map());
  const probe = Promise.withResolvers<void>();
  h.control.probeGate = probe.promise;
  const core = h.create();
  core.start();
  try {
    await drain();
    assert.equal(h.calls.probe, 1);
    const waiting = core.summary();
    h.timers.flushSummaryBudget();
    assert.deepEqual(await settledBeforeDrain(waiting), { mode: 'none', count: 0 });
  } finally {
    probe.resolve();
    core.cancel();
  }
});

test('any disabled answer latches the owner scope against a later batch', { timeout: 10_000 }, async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const undeclared = harness(root, new Map());
  undeclared.state.declared = false;
  const first = undeclared.create();
  assert.deepEqual(await settledBeforeDrain(first.summary()), { mode: 'disabled', count: 0 });
  undeclared.state.declared = true;
  first.start();
  await settledBeforeDrain(first.settled());
  assert.deepEqual(await settledBeforeDrain(first.summary()), { mode: 'disabled', count: 0 });
  assert.equal(undeclared.calls.receipt, 0);

  const settings = path.join(root, 'interrupted-turn-auto-resume-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ enabled: false }));
  const switchedOff = harness(root, new Map());
  const second = switchedOff.create();
  assert.deepEqual(await settledBeforeDrain(second.summary()), { mode: 'disabled', count: 0 });
  fs.writeFileSync(settings, JSON.stringify({ enabled: true }));
  second.start();
  await settledBeforeDrain(second.settled());
  assert.deepEqual(await settledBeforeDrain(second.summary()), { mode: 'disabled', count: 0 });
  assert.equal(switchedOff.calls.receipt, 0);
  assert.deepEqual(switchedOff.patches, []);
});

test('turning the switch off mid-batch keeps the batch result for the summary and the manual candidates', { timeout: 10_000 }, async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'task', 1_000);
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await settledBeforeDrain(core.summary()), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  fs.writeFileSync(path.join(root, 'interrupted-turn-auto-resume-settings.json'), JSON.stringify({ enabled: false }));

  assert.deepEqual(await settledBeforeDrain(core.summary()), { mode: 'resumed', count: 1 });
  assert.deepEqual(await core.candidates(), []);
  assert.equal(h.calls.resume.length, 1);
});

test('a continuation the scheduler took but could not queue returns to the manual list without changing the summary', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'abandoned-task', 1_000);
  seed(client, 'sent-task', 2_000);
  const h = harness(root, new Map());
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(await core.candidates(), []);
  assert.equal(core.isAutoContinuePending('abandoned-task', 1_000), true);

  h.control.abandons.get('abandoned-task')!();
  assert.deepEqual((await core.candidates()).map(row => row.sessionId), ['abandoned-task']);
  assert.equal(core.receiptId('abandoned-task'), null);
  await patchArrives(h.patches, 'abandoned-task', { interruptedTurnStartedAt: 1_000, autoContinuePending: false });
  assert.equal(core.isAutoContinuePending('sent-task', 2_000), true);
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });

  core.cancel();
  h.control.abandons.get('sent-task')!();
  assert.deepEqual(h.patches.map(event => event.sessionId), ['abandoned-task']);
});

test('a scheduler abandonment before the acceptance reply does not hide the interrupted task', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'deferred-task', 1_000);
  const h = harness(root, new Map());
  h.control.abandonBeforeAcceptance.add('deferred-task');
  const core = h.create();
  core.start();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  assert.equal(core.receiptId('deferred-task'), null);
  assert.deepEqual((await core.candidates()).map(row => row.sessionId), ['deferred-task']);
  await patchArrives(h.patches, 'deferred-task', { interruptedTurnStartedAt: 1_000, autoContinuePending: false });
});

test('a task whose goal is active or waiting on a usage limit is left to the user, and other goal states continue once as ordinary tasks', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  const goals = [['active-goal', 'active'], ['usage-goal', 'usageLimited'], ['paused-goal', 'paused']] as const;
  goals.forEach(([sessionId, status], index) => {
    seed(client, sessionId, 1_000 + index);
    client.drizzle.insert(sessionGoals).values({
      sessionId, objective: 'finish the report', status, agentKind: 'claude-code', startedAt: 500, updatedAt: 900,
    }).run();
  });
  const store = new Map<string, StartupResumeReceipt>();
  const h = harness(root, store);
  h.control.goalOwns = sessionId => goalOwnsAutomaticRecovery(() => client.drizzle, sessionId);
  const first = h.create();
  first.start();
  assert.deepEqual(await first.summary(), { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await first.settled();
  assert.deepEqual((await first.candidates()).map(row => row.sessionId).sort(), ['active-goal', 'usage-goal']);
  assert.deepEqual(h.calls.resume.map(call => call.split(':')[0]), ['paused-goal']);
  assert.equal(h.calls.models, 1);
});

test('manual candidates keep bot tasks the user can still continue and drop shadowed companion tasks', async (t) => {
  const { open } = await fixture(t);
  const client = await open('owner-a');
  const seedBot = (id: string, role: typeof botSessionLinks.$inferInsert['role'], status: 'active' | 'paused', startedAt: number) => {
    seed(client, id, startedAt);
    client.drizzle.update(sessions).set({ source: 'bot' }).where(eq(sessions.id, id)).run();
    client.drizzle.insert(botProfiles).values({ id: `bot-${id}`, displayName: id, status, createdAt: 1, updatedAt: 1 }).run();
    client.drizzle.insert(botSessionLinks).values({ id: `link-${id}`, botId: `bot-${id}`, sessionId: id, role, createdAt: 1 }).run();
  };
  seed(client, 'desktop-task', 1_000);
  seedBot('canonical', 'canonical', 'active', 2_000);
  seedBot('canonical-shadowed', 'canonical', 'active', 3_000);
  seedBot('delegation-shadowed', 'delegation', 'active', 4_000);
  seedBot('history', 'history', 'active', 5_000);
  seedBot('paused', 'canonical', 'paused', 6_000);
  const shadowed = new Set(['bot-canonical-shadowed', 'bot-delegation-shadowed']);
  const ids = async (isShadowed: ((botId: string) => boolean) | null) =>
    (await listHostInterruptedCandidates(isShadowed)).map(row => row.sessionId).sort();

  assert.deepEqual(await ids(botId => shadowed.has(botId)), ['canonical', 'delegation-shadowed', 'desktop-task']);
  assert.deepEqual(await ids(null), ['canonical', 'canonical-shadowed', 'delegation-shadowed', 'desktop-task']);
});

test('an early declaration waits for the companion authority before dispatch or persisted release', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  for (const sessionId of ['eligible', 'shadowed', 'unavailable']) {
    const botId = 'bot-' + sessionId;
    seed(client, sessionId, 1_000);
    client.drizzle.update(sessions).set({ source: 'bot' }).where(eq(sessions.id, sessionId)).run();
    client.drizzle.insert(botProfiles).values({ id: botId, displayName: sessionId, status: 'active', createdAt: 1, updatedAt: 1 }).run();
    client.drizzle.insert(botSessionLinks).values({ id: botId, botId, sessionId, role: 'canonical', createdAt: 1 }).run();
  }
  const store = new Map<string, StartupResumeReceipt>([['shadowed', { kind: 'queued', id: 'queued-shadowed' }]]);
  const unavailable = harness(root, store);
  const withoutAuthority = unavailable.create();
  withoutAuthority.start();
  assert.deepEqual(await withoutAuthority.summary(), { mode: 'none', count: 0 });
  assert.deepEqual(unavailable.calls.released, []);
  assert.deepEqual((await withoutAuthority.candidates()).map(row => row.sessionId).sort(), ['eligible', 'shadowed', 'unavailable']);

  const h = harness(root, store);
  const refreshing = Promise.withResolvers<void>();
  const shadow = Promise.withResolvers<(botId: string) => boolean>();
  h.state.runtimeReady = false;
  h.state.waitForCompanionShadow = () => {
    refreshing.resolve();
    return shadow.promise;
  };
  const core = h.create();
  core.start();
  const summary = core.summary();
  assert.equal((await core.candidates()).length, 3);

  h.state.runtimeReady = true;
  core.start();
  await refreshing.promise;
  assert.equal(h.calls.receipt, 0);
  h.state.companionShadow = () => botId => botId !== 'bot-eligible';
  shadow.resolve(h.state.companionShadow()!);
  assert.deepEqual(await summary, { mode: 'resumed', count: 1 });
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(h.calls.resume, ['eligible:' + core.receiptId('eligible')]);
  assert.deepEqual(h.calls.released, []);
  assert.equal(core.receiptId('shadowed'), null);
});

test('a mixed startup batch releases an ordinary receipt once while the companion authority is pending', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'ordinary', 1_000);
  seed(client, 'companion', 2_000);
  client.drizzle.update(sessions).set({ source: 'bot' }).where(eq(sessions.id, 'companion')).run();
  client.drizzle.insert(botProfiles).values({ id: 'bot', displayName: 'companion', status: 'active', createdAt: 1, updatedAt: 1 }).run();
  client.drizzle.insert(botSessionLinks).values({ id: 'link', botId: 'bot', sessionId: 'companion', role: 'canonical', createdAt: 1 }).run();
  const h = harness(root, new Map([
    ['ordinary', { kind: 'queued', id: 'queued-ordinary' }],
    ['companion', { kind: 'queued', id: 'queued-companion' }],
  ]));
  const refreshing = Promise.withResolvers<void>();
  const shadow = Promise.withResolvers<(botId: string) => boolean>();
  h.state.waitForCompanionShadow = () => {
    refreshing.resolve();
    return shadow.promise;
  };
  const core = h.create();
  t.after(() => core.cancel());
  core.start();
  const summary = core.summary();
  await refreshing.promise;
  assert.deepEqual(h.calls.released, ['ordinary']);
  assert.equal(h.calls.receipt, 1);
  h.timers.flushSummaryBudget();
  assert.deepEqual(await summary, { mode: 'resumed', count: 1 });
  h.state.companionShadow = () => () => false;
  shadow.resolve(h.state.companionShadow()!);
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  await core.settled();
  assert.deepEqual(h.calls.released, ['ordinary', 'companion']);
  assert.equal(h.calls.receipt, 2);
  assert.deepEqual(h.calls.resume, []);
  assert.equal(core.isAutoContinuePending('ordinary', 1_000), true);
});

test('a restored continuation whose interruption ends before its marker is read leaves no lasting pending marker', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 1_000);
  seed(client, 'kept-task', 2_000);
  const store = new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['kept-task', { kind: 'queued', id: 'queued-kept' }],
  ]);
  const h = harness(root, store);
  h.control.onReceipt = (sessionId) => {
    if (sessionId === 'cleared-task') client.drizzle.update(sessions).set({ lastTurnEndedAt: 1_000 }).where(eq(sessions.id, sessionId)).run();
  };
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(core.receiptId('cleared-task'), 'queued-cleared');
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('kept-task', 2_000), true);
  h.timers.flushDispatchTimeouts();
  await patchArrives(h.patches, 'kept-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.equal(core.isAutoContinuePending('kept-task', 2_000), false);
  assert.deepEqual(h.patches, [{ type: 'session_changed', sessionId: 'kept-task', patch: { interruptedTurnStartedAt: 2_000, autoContinuePending: false } }]);
  assert.deepEqual(h.calls.resume, []);
});

test('an unreadable interruption on one restored continuation leaves the others and the manual candidates intact', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'unreadable-marker-task', 1_000);
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const store = new Map<string, StartupResumeReceipt>([
    ['unreadable-marker-task', { kind: 'queued', id: 'queued-unreadable' }],
    ['restored-task', { kind: 'queued', id: 'queued-restored' }],
  ]);
  const h = harness(root, store);
  h.state.unreadableInterruption.add('unreadable-marker-task');
  h.control.ineligible.add('manual-task');
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.receiptId('unreadable-marker-task'), 'queued-unreadable');
  assert.equal(core.isAutoContinuePending('unreadable-marker-task', 1_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), true);
  h.timers.flushStagger();
  await core.settled();
  assert.deepEqual(h.calls.resume, []);
});

test('a failed session patch while restored markers settle still ends the decision', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const h = harness(root, new Map([['restored-task', { kind: 'queued', id: 'queued-restored' }]]));
  h.state.publishFaults.add('manual-task');
  h.control.ineligible.add('manual-task');
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('manual-task', 3_000), true);

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.isAutoContinuePending('manual-task', 3_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), true);
  h.timers.flushDispatchTimeouts();
  await patchArrives(h.patches, 'restored-task', { interruptedTurnStartedAt: 2_000, autoContinuePending: false });
  assert.equal(core.isAutoContinuePending('restored-task', 2_000), false);
});

test('a restored interruption that ends after the decision times out is not marked pending again', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 2_000);
  seed(client, 'slow-task', 1_000);
  const h = harness(root, new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['slow-task', { kind: 'queued', id: 'queued-slow' }],
  ]));
  const slow = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  h.control.receiptGates.set('slow-task', { reached: slow.reached, release: slow.release.promise });
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), true);
  await slow.reached.promise;
  h.timers.flushDecisionTimeout();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), false);
  client.drizzle.update(sessions).set({ lastTurnEndedAt: 2_000 }).where(eq(sessions.id, 'cleared-task')).run();
  slow.release.resolve();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('slow-task', 1_000), true);
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.equal(core.isAutoContinuePending('slow-task', 1_000), false);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'cleared-task').map(event => event.patch), [
    { interruptedTurnStartedAt: 2_000, autoContinuePending: false },
  ]);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'slow-task').map(event => event.patch), [
    { interruptedTurnStartedAt: null, autoContinuePending: true },
    { interruptedTurnStartedAt: 1_000, autoContinuePending: false },
  ]);
  assert.deepEqual(h.calls.resume, []);
});

test('a failed clearing patch for an observed restored interruption is logged instead of escaping', async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'cleared-task', 2_000);
  seed(client, 'restored-task', 1_000);
  const h = harness(root, new Map<string, StartupResumeReceipt>([
    ['cleared-task', { kind: 'queued', id: 'queued-cleared' }],
    ['restored-task', { kind: 'queued', id: 'queued-restored' }],
  ]));
  h.control.onReceipt = (sessionId) => {
    if (sessionId === 'cleared-task') client.drizzle.update(sessions).set({ lastTurnEndedAt: 2_000 }).where(eq(sessions.id, sessionId)).run();
  };
  h.state.publishFaults.add('cleared-task');
  const core = h.create();
  core.start();
  assert.equal(core.isAutoContinuePending('cleared-task', 2_000), true);

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 2 });
  await drain();
  assert.deepEqual(rejections, []);
  assert.equal(core.isAutoContinuePending('cleared-task', 5_000), false);
  assert.equal(core.isAutoContinuePending('restored-task', 1_000), true);
  assert.deepEqual(await core.candidates(), []);
  h.timers.flushDispatchTimeouts();
  await drain();
  assert.equal(core.isAutoContinuePending('restored-task', 1_000), false);
  assert.deepEqual(h.patches.filter(event => event.sessionId === 'restored-task').at(-1)?.patch, { interruptedTurnStartedAt: 1_000, autoContinuePending: false });
  assert.deepEqual(rejections, []);
  assert.deepEqual(h.calls.resume, []);
});

test('a superseded restore that finishes reading late leaves the new batch marker for the same task alone', async (t) => {
  const { root, open } = await fixture(t);
  seed(await open('owner-a'), 'same-task', 1_000);
  const store = new Map<string, StartupResumeReceipt>([['same-task', { kind: 'queued', id: 'queued-old' }]]);
  const h = harness(root, store);
  const stale = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  h.state.interruptionGates.set('same-task', { reached: stale.reached, release: stale.release.promise });
  const core = h.create();
  core.start();
  const staleSummary = core.summary();
  await stale.reached.promise;

  const swapped = await open('owner-a');
  swapped.drizzle.update(sessions).set({ activeTurnStartedAt: 2_000 }).where(eq(sessions.id, 'same-task')).run();
  store.set('same-task', { kind: 'queued', id: 'queued-new' });
  core.resumeAfterHold();
  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.equal(core.receiptId('same-task'), 'queued-new');
  assert.equal(core.isAutoContinuePending('same-task', 2_000), true);
  assert.equal(h.timers.pending(120_000), 1);
  const patchesBefore = h.patches.length;

  stale.release.resolve();
  await staleSummary;
  await drain();
  assert.equal(core.receiptId('same-task'), 'queued-new');
  assert.equal(core.isAutoContinuePending('same-task', 2_000), true);
  assert.equal(h.timers.pending(120_000), 1);
  assert.equal(h.patches.length, patchesBefore);
  assert.deepEqual(h.calls.resume, []);
});

test('an unexpected failure while settling restored markers still returns the summary and the manual candidates', async (t) => {
  const { root, open } = await fixture(t);
  const client = await open('owner-a');
  seed(client, 'restored-task', 2_000);
  seed(client, 'manual-task', 3_000);
  const h = harness(root, new Map([['restored-task', { kind: 'queued', id: 'queued-restored' }]]));
  h.control.ineligible.add('manual-task');
  h.state.failDispatchTimer = true;
  const core = h.create();
  core.start();

  assert.deepEqual(await core.summary(), { mode: 'resumed', count: 1 });
  assert.deepEqual(await core.candidates(), (await mainCandidates()).filter(row => row.sessionId === 'manual-task'));
  assert.equal(core.receiptId('restored-task'), 'queued-restored');
  assert.deepEqual(h.calls.resume, []);
});
