import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Session, CodexAgent, REVIEW_LIVE_DELIVERY, type Logger, type AgentSessionHandle } from '@cindy/maker-core';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { readHostAutoContinueInterruption, setSessionInterruptionBootAtForTests } from '../../../desktop/src/main/localDb/sessionInterruptionBoot.js';
import { listInterruptedResumeCandidateRows } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.js';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { startupContinueQueuedItem } from '../../../desktop/src/main/maker-ipc/startupResumeRules.js';
import { loadStartupInterruptedEntry } from '../../../desktop/src/main/maker-ipc/__tests__/startupInterruptedEntry.fixture.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot, awaitAgentInputQueueSnapshotPersistence } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.js';
import { createHostSessionReader } from './companion-assembly.js';
import { createInputQueue } from './input-queue.mjs';
import { deliverLiveReview } from './review-live-delivery.js';

import { StartupInterruptedAutoResumeRunner } from '../../../desktop/src/main/maker-ipc/startupInterruptedAutoResume.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const source = 'ordinary-source';
const owner = 'synthetic-owner';
const findings = 'review finding: original source';
const markers = 'select active_turn_started_at as start, last_turn_ended_at as end from sessions where id=?';

async function readWire() {
  const text = await fs.readFile('wire.jsonl', 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return text.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
    threadId: string; input: { type: string; text?: string }[];
  });
}

type Cleanup = () => Promise<void>;

function trackSnapshotResources(t: TestContext, cwd: string, root: string) {
  const active = new Set<Cleanup>();
  t.after(async () => {
    const errors = [];
    for (const close of [...active].reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Snapshot cleanup failed');
  });
  t.after(() => { process.chdir(cwd); });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const track = (dispose: Cleanup) => {
    t.signal.throwIfAborted();
    let closing: Promise<void> | undefined;
    const close = () => closing ??= Promise.resolve().then(dispose).finally(() => active.delete(close));
    active.add(close);
    return close;
  };
  return { track, signal: t.signal };
}

async function openSource(root: string, track: (dispose: Cleanup) => Cleanup = dispose => dispose) {
  const agent = new CodexAgent({ binaryPath: process.execPath, logger, runtimeConfig: {}, auth: {
    async getState() { return { authenticated: true }; }, async triggerLogin() { return { authenticated: true }; },
    async getAuthEnv() { return { CODEX_HOME: root }; }, async logout() {},
  } });
  const dispose = track(() => agent.dispose());
  const handle = await agent.startSession({ sessionId: source, workingDir: root, model: 'gpt-5.4', resumeSessionId: 'source-thread' });
  const session = new Session({ id: source, agentKind: 'codex', workDir: root, handle, capabilities: agent.capabilities, logger, turnStallMs: 0 });
  return { agent, session, dispose };
}

async function replay(
  { track, signal }: ReturnType<typeof trackSnapshotResources>, copy: string, root: string, session: Session,
  afterBoot?: (db: Database.Database) => Promise<void>, force?: string,
) {
  signal.throwIfAborted();
  const db = new Database(copy);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db), dispose: async () => { db.close(); } });
  const close = track(async () => { clearCurrentDbClient(client); await client.dispose(); });
  setCurrentDbClient(client, owner);
  const dispatched = Promise.withResolvers<void>();
  const coordinator = new AgentInputCoordinator({
    emitProjection() {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => session.sdkSessionId,
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => {}, steerToAgent: async () => {}, abortSession: async () => {},
    onDispatchedUserTurn: async () => dispatched.resolve(),
    async sendToAgent(_id, wire, _opts, send) {
      await send?.persistUserMessage?.onPersisted?.(send.signal);
      send?.onVendorTurnReserved?.(session.getTurnGeneration() + 1);
      const content = typeof wire === 'string' ? wire : wire.content;
      assert.equal(typeof content, 'string');
      await session.send(content as string, { signal, throwOnStartFailure: true });
      return { kind: 'session-dispatch', source: 'restart', dispatched: true };
    },
  });
  try {
    const times = db.prepare(markers).get(source) as { start: number | null; end: number };
    const row = { id: source, source: 'desktop', status: 'active', workingDir: root, model: 'gpt-5.4',
      activeTurnStartedAt: times.start, lastTurnEndedAt: times.end };
    const entry = loadStartupInterruptedEntry({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => owner, sessionTurnActivityTracker: { isSessionInTurn: () => false },
      hasSavedOrActiveUsageLimitWait: () => false, hasSavedOrActiveNetworkRecoveryWait: () => false,
      getSessionRowSnapshot: async () => row, parseOrcaRemoteLead: () => null, isSessionSharedTaskActive: () => false,
      goalOwnsUsageLimitProbe: undefined, randomUUID: () => 'startup', startupContinueQueuedItem, readHostAutoContinueInterruption,
      startupAutoContinuePending: { noteDispatchStarting() {} }, schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
      resumeInterruptedScheduleRun: async () => null, CONTINUE_AFTER_APP_EXIT_PROMPT,
    });
    await coordinator.ensureQueueRestored(source);
    if (force) {
      const item = startupContinueQueuedItem(client.drizzle.select().from(sessions).get() as never, 'forced-input');
      coordinator.setInteractionLock(source, 'before-snapshot', true);
      coordinator.enqueue(source, { ...item, originalSyntheticTrigger: undefined, text: force,
        chatMessage: { ...item.chatMessage, content: force }, persistedContent: force, hostAcceptedAtMs: Date.now(),
        origin: { kind: 'session', senderSessionId: 'reviewer', displayText: force } });
      await awaitAgentInputQueueSnapshotPersistence(source);
      await db.backup(path.join(root, 'forced-image'));
      coordinator.setInteractionLock(source, 'before-snapshot', false);
    }
    const queued = coordinator.resumeRestoredQueueForStartup(source);
    const runner = new StartupInterruptedAutoResumeRunner({
      isAutoResumeEnabled: () => readInterruptedTurnAutoResumeSettingsFrom(root).enabled,
      listCandidates: () => listInterruptedResumeCandidateRows(() => false),
      isEligible: async () => true, isStillEligible: async () => true, isAutoResumeStopped: async () => false,
      probeConnectivity: async () => true, resumeSessionNow: entry.online, parkForNetworkRecovery: entry.offline,
      setTimer: setTimeout, clearTimer: handle => clearTimeout(handle as NodeJS.Timeout), log() {},
    });
    const cancel = () => { runner.cancel(); dispatched.resolve(); };
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const summary = await runner.run();
      await runner.whenDispatchesSettled();
      if (force || queued || summary.count) await dispatched.promise;
    } finally { signal.removeEventListener('abort', cancel); }
    signal.throwIfAborted();
    await awaitAgentInputQueueSnapshotPersistence(source);
    await afterBoot?.(db);
  } finally { await close(); }
}

test('live review snapshots before the grant and after native receipt add no old startup turns', { timeout: 60_000 }, async t => {
  const cwd = process.cwd();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-snapshot-'));
  const resources = trackSnapshotResources(t, cwd, root);
  const { track } = resources;
  const layout = hostRuntimeLayout();
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  await fs.copyFile(new URL('../test-support/live-review-app-server.ts', import.meta.url), path.join(root, 'fixture.ts'));
  await fs.writeFile(path.join(root, 'app-server'), "import './fixture.ts';\n");
  t.signal.throwIfAborted();
  process.chdir(root);
  const opening = openOwnerDatabase({ userDataDir: root, ownerId: owner, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  track(async () => { (await opening).db.close(); });
  const db = await opening;
  t.signal.throwIfAborted();
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle });
  track(async () => { clearCurrentDbClient(client); await client.dispose(); });
  setCurrentDbClient(client, owner);
  const live = await openSource(root, track);
  client.drizzle.insert(sessions).values({ id: source, status: 'active', title: 'Source', source: 'desktop', agentKind: 'codex',
    sdkSessionId: live.session.sdkSessionId, workingDir: root, workspaceKind: 'dialogue', lastTurnEndedAt: 1, createdAt: 1, updatedAt: 1 }).run();
  db.db.exec(`CREATE TABLE audit_timing(value TEXT);
    CREATE TRIGGER timing AFTER UPDATE OF active_turn_started_at,last_turn_ended_at ON sessions
    BEGIN INSERT INTO audit_timing VALUES ('changed'); END`);
  const queueFor = (sourceSession: Session, store = db.db) => createInputQueue({
    getMaker: () => ({ getSession: () => sourceSession }), userDataDir: () => root,
    readSession: createHostSessionReader(() => false), getOwner: getCurrentDbClientSnapshot, hub: createEventHub(),
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    markStarted: () => store.prepare('UPDATE sessions SET active_turn_started_at=22 WHERE id=?').run(source),
    markEnded: () => store.prepare('UPDATE sessions SET last_turn_ended_at=23 WHERE id=?').run(source),
    sent() {}, persistMessage: async () => {},
  });
  const input = queueFor(live.session);
  const closeInput = track(() => input.dispose());
  type Input = Parameters<typeof deliverLiveReview>[0];
  let drained: Promise<void> | undefined;
  const port: Input = {
    withReviewTurn(target, signal, check, send) {
      const observe: Parameters<Input['withReviewTurn']>[3] = (s, sig, verify, accept, reserve) =>
        send(s, sig, verify, accept, (generation, events) => {
          const reservation = reserve(generation, events);
          drained = reservation.drained;
          return reservation;
        });
      return input.withReviewTurn(target, signal, check, observe);
    },
    readAutoReviewHistory: () => Promise.resolve([]),
  };
  let grant = true;
  let consumes = 0;
  const action = { session: live.session, message: findings, signal: t.signal, assertCurrent() {},
    consume: async () => {
      consumes++;
      if (!grant) return 'unknown' as const;
      grant = false;
      await db.db.backup(path.join(root, 's0'));
      await fs.copyFile('source-history', 's0.history');
      return 'consumed' as const;
    } };
  await db.db.backup(path.join(root, 'baseline'));
  const native = path.join(root, 'source-history');
  await fs.writeFile(native, '');
  assert.equal(await deliverLiveReview(port, action), 'not-sent');
  assert.equal(consumes, 0);
  await input.ensureQueueRestored(source);
  db.db.prepare('UPDATE sessions SET active_turn_started_at=7 WHERE id=?').run(source);
  const openTurn = db.db.prepare(markers).get(source);
  assert.equal(await deliverLiveReview(port, action), 'not-sent');
  assert.deepEqual(db.db.prepare(markers).get(source), openTurn);
  assert.equal(consumes, 0);
  db.db.prepare('UPDATE sessions SET active_turn_started_at=NULL WHERE id=?').run(source);
  db.db.exec('DELETE FROM audit_timing');
  assert.equal(await deliverLiveReview(port, action), 'delivered');
  await db.db.backup(path.join(root, 's1'));
  await fs.copyFile(native, 's1.history');
  assert.equal(await fs.readFile('s0.history', 'utf8'), '');
  assert.match(await fs.readFile('s1.history', 'utf8'), /review finding: original source/);
  assert.equal(consumes, 1);
  assert.equal((await readWire()).length, 1);
  assert.equal((await readWire())[0].threadId, 'source-thread');
  assert.match(JSON.stringify((await readWire())[0].input), /review finding: original source/);
  assert.equal(await deliverLiveReview(port, action), 'not-sent');
  await fs.writeFile('finish-turn', '');
  assert.ok(drained);
  await drained;
  await input.drainHistories();
  assert.equal(input.goalInputBlocked(source), false);
  assert.deepEqual(db.db.prepare('SELECT * FROM audit_timing').all(), []);
  await closeInput();
  setSessionInterruptionBootAtForTests(Date.now() + 100);
  const restored = await openSource(root, track);
  try {
    for (const point of ['s0', 's1']) for (const image of ['baseline', point]) {
      for (const originalMainAlive of [true, false]) {
        const restoredGrant = originalMainAlive ? action.consume : async () => 'never-granted' as const;
        for (let reconnect = 0; reconnect < 2; reconnect++) {
          await fs.copyFile(image, 'restored.db');
          await fs.copyFile(point + '.history', native);
          await replay(resources, 'restored.db', root, restored.session, async store => {
            assert.equal((await readWire()).length, 1, image);
            const probe = queueFor(restored.session, store);
            const closeProbe = track(() => probe.dispose());
            await probe.ensureQueueRestored(source);
            const status = await deliverLiveReview({ ...port, withReviewTurn: (...args) => probe.withReviewTurn(...args) },
              { ...action, session: restored.session, consume: restoredGrant });
            assert.equal(status, originalMainAlive ? 'unknown' : 'not-sent');
            await closeProbe();
            assert.deepEqual(store.prepare('SELECT * FROM audit_timing').all(), []);
          });
          assert.equal((await readWire()).length, 1, image);
        }
      }
    }
    assert.deepEqual(db.db.prepare('SELECT * FROM audit_timing').all(), []);
    setCurrentDbClient(client, owner);
    const before = (await readWire()).length;
    await fs.copyFile('baseline', 'force-live');
    await replay(resources, 'force-live', root, restored.session, undefined, findings);
    assert.equal((await readWire()).length, before + 1);
    await fs.copyFile('forced-image', 'force-restore');
    await replay(resources, 'force-restore', root, restored.session);
    const replayed = (await readWire()).slice(before);
    assert.equal(replayed.length, 2);
    assert.ok(replayed.every(entry => entry.threadId === 'source-thread' && JSON.stringify(entry.input).includes(findings)));
    await fs.copyFile('s0', 'interrupted-source');
    const marked = new Database('interrupted-source');
    marked.prepare('UPDATE sessions SET active_turn_started_at=22 WHERE id=?').run(source);
    marked.close();
    const beforeContinue = (await readWire()).length;
    await replay(resources, 'interrupted-source', root, restored.session);
    const continued = (await readWire()).slice(beforeContinue);
    assert.equal(continued.length, 1);
    assert.equal(continued[0].threadId, 'source-thread');
    assert.ok(continued[0].input.some(part => part.text?.includes(CONTINUE_AFTER_APP_EXIT_PROMPT)));
    await fs.copyFile('baseline', 'unrelated-live');
    await replay(resources, 'unrelated-live', root, restored.session, undefined, 'unrelated pending message');
    await fs.copyFile('forced-image', 'unrelated-restore');
    await replay(resources, 'unrelated-restore', root, restored.session);
    assert.match(JSON.stringify((await readWire()).at(-1)?.input), /unrelated pending message/);
  } finally { await restored.dispose(); }
  setCurrentDbClient(client, owner);
  for (const mode of ['absent', 'late', 'identical', 'locked', 'locked-after-grant', 'locked-before-rpc']) await t.test(mode, async () => {
    const { dispose, session } = await openSource(root, track);
    const queue = queueFor(session);
    const closeQueue = track(() => queue.dispose());
    try {
      await queue.ensureQueueRestored(source);
      if (mode === 'locked-before-rpc') session.setTurnLifecycleObserver({
        beforeProviderStart() {}, onUndispatched() {}, onTerminal() {},
        onDispatching: () => queue.setWorktreeProvisioningLock(source, true),
      });
      const locked = mode.startsWith('locked');
      const message = mode === 'identical' ? '/findings-identical' : 'findings:' + mode;
      const ready = Promise.withResolvers<void>();
      session.onEvent(event => { if (JSON.stringify(event.data)?.includes('ready for steer')) ready.resolve(); });
      const starts = (await readWire()).length;
      let used = 0;
      const result = deliverLiveReview({ withReviewTurn: (...args) => queue.withReviewTurn(...args),
        async readAutoReviewHistory() {
          if (mode === 'locked-after-grant') queue.setWorktreeProvisioningLock(source, true);
          return [];
        },
      }, {
        ...action, session, message, consume: async () => {
          used++;
          if (mode === 'locked') queue.setWorktreeProvisioningLock(source, true);
          return 'consumed';
        },
      });
      if (!locked) {
        await ready.promise;
        await session.steer(mode === 'identical' ? message : 'independent steer text');
      }
      assert.equal(await result, locked ? 'not-sent' : mode === 'late' ? 'delivered' : 'unknown');
      assert.equal(used, 1);
      assert.equal((await readWire()).length - starts, Number(!locked));
      const received = (await fs.readFile(native, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.equal(received.filter(r => r.itemId === 'original' && r.input[0].text === message).length, Number(mode === 'late'));
      if (mode === 'identical') assert.deepEqual(received.at(-1)?.input, (await readWire()).at(-1)?.input);
      if (!locked) assert.equal(received.at(mode === 'late' ? -2 : -1)?.itemId, 'steer');
    } finally { await closeQueue(); await dispose(); }
  });
});

test('review cancellation and grant replies preserve the dispatch boundary and positive receipt', async t => {
  for (const mode of ['cancel-before', 'cancel-after', 'receipt-before-failure', 'lost-grant', 'used-grant', 'never-granted'] as const) {
    await t.test(mode, async () => {
      const stop = new AbortController();
      let dispatched = 0;
      let confirmed = 0;
      const done = Promise.withResolvers<void>();
      const handle = { id: 'thread', agentKind: 'codex', model: 'fixture',
        async send(_message, options) {
          dispatched++;
          if (mode === 'receipt-before-failure') options?.[REVIEW_LIVE_DELIVERY]?.received('one');
          if (mode === 'cancel-after') stop.abort();
          throw new Error('late transport failure');
        },
        async *events() { await done.promise; }, async close() { done.resolve(); },
        async abort() {}, async steer() {}, setInteractionResolver() {},
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      } satisfies AgentSessionHandle;
      const session = new Session({ id: source, agentKind: 'codex', workDir: '.', handle, capabilities: {} as never, logger, turnStallMs: 0 });
      try {
        const status = await deliverLiveReview({ readAutoReviewHistory: async () => [],
          withReviewTurn: (live, signal, check, send) => send(live, signal, check, () => { confirmed++; },
            generation => ({ session: live, generation, settled: Promise.resolve(), drained: Promise.resolve() })),
        }, { session, message: findings, signal: stop.signal, assertCurrent() {},
          async consume() {
            if (mode === 'lost-grant') throw new Error('no answer');
            if (mode === 'used-grant') return 'unknown';
            if (mode === 'never-granted') return 'never-granted';
            return 'consumed';
          },
        ...mode === 'cancel-before' && { assertCurrent() { stop.abort(); stop.signal.throwIfAborted(); } },
        });
        assert.equal(dispatched, Number(mode === 'cancel-after' || mode === 'receipt-before-failure'));
        assert.equal(confirmed, Number(mode === 'receipt-before-failure'));
        assert.equal(status, mode === 'receipt-before-failure' ? 'delivered' :
          mode === 'cancel-before' || mode === 'never-granted' ? 'not-sent' : 'unknown');
      } finally { done.resolve(); await session.close(); }
    });
  }
});

test('unknown receipt keeps live host turn alive for subsequent events while unconsumed grants refuse dispatch', { timeout: 60_000 }, async t => {
  const cwd = process.cwd();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-unknown-alive-'));
  const layout = hostRuntimeLayout();
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  await fs.copyFile(new URL('../test-support/live-review-app-server.ts', import.meta.url), path.join(root, 'fixture.ts'));
  await fs.writeFile(path.join(root, 'app-server'), "import './fixture.ts';\n");
  process.chdir(root);
  const db = await openOwnerDatabase({ userDataDir: root, ownerId: owner, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  setCurrentDbClient(client, owner);
  const live = await openSource(root);
  client.drizzle.insert(sessions).values({ id: source, status: 'active', title: 'Source', source: 'desktop', agentKind: 'codex',
    sdkSessionId: live.session.sdkSessionId, workingDir: root, workspaceKind: 'dialogue', lastTurnEndedAt: 1, createdAt: 1, updatedAt: 1 }).run();
  const persisted: unknown[] = [];
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const queue = createInputQueue({
    getMaker: () => ({ getSession: () => live.session }), userDataDir: () => root,
    readSession: createHostSessionReader(() => false), getOwner: getCurrentDbClientSnapshot, hub: createEventHub(),
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    markStarted() {}, markEnded() {}, sent() {},
    persistMessage: async (...args: Parameters<typeof store>) => {
      persisted.push(args[1]);
      return store(...args);
    },
  });
  t.after(async () => {
    await queue.dispose();
    await live.agent.dispose();
    clearCurrentDbClient(client);
    await client.dispose();
    process.chdir(cwd);
    await fs.rm(root, { recursive: true, force: true });
  });
  await queue.ensureQueueRestored(source);
  let drained: Promise<void> | undefined;
  type Input = Parameters<typeof deliverLiveReview>[0];
  const port: Input = {
    withReviewTurn(target, signal, check, send) {
      const observe: Parameters<Input['withReviewTurn']>[3] = (s, sig, verify, accept, reserve) =>
        send(s, sig, verify, accept, (generation, events) => {
          const reservation = reserve(generation, events);
          drained = reservation.drained;
          return reservation;
        });
      return queue.withReviewTurn(target, signal, check, observe);
    },
    readAutoReviewHistory: () => Promise.resolve([]),
  };
  const unknownGrant = await deliverLiveReview(port, {
    session: live.session, message: '/findings-identical-live', signal: new AbortController().signal,
    assertCurrent() {}, consume: async () => 'unknown',
  });
  assert.equal(unknownGrant, 'unknown');
  assert.equal((await readWire()).length, 0);
  assert.equal(queue.goalInputBlocked(source), false);
  const neverGrant = await deliverLiveReview(port, {
    session: live.session, message: '/findings-identical-live', signal: new AbortController().signal,
    assertCurrent() {}, consume: async () => 'never-granted',
  });
  assert.equal(neverGrant, 'not-sent');
  assert.equal((await readWire()).length, 0);
  assert.equal(queue.goalInputBlocked(source), false);

  const ready = Promise.withResolvers<void>();
  live.session.onEvent(event => { if (JSON.stringify(event.data)?.includes('ready for steer')) ready.resolve(); });
  const delivery = deliverLiveReview(port, {
    session: live.session, message: '/findings-identical-live', signal: new AbortController().signal,
    assertCurrent() {}, consume: async () => 'consumed',
  });
  await ready.promise;
  await live.session.steer('/findings-identical-live');
  assert.equal(await delivery, 'unknown');
  assert.equal((await readWire()).length, 1);
  assert.ok(drained);
  let drainedBeforeEnd = false;
  void drained.then(() => { drainedBeforeEnd = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(drainedBeforeEnd, false);
  assert.equal(queue.goalInputBlocked(source), true);

  await fs.writeFile('finish-identical-live', '');
  await drained;
  await queue.drainHistories();
  assert.equal(queue.goalInputBlocked(source), false);
  const rows = db.db.prepare('SELECT role, content FROM messages WHERE session_id=? ORDER BY rowid').all(source) as { role: string; content: string }[];
  const serialized = JSON.stringify({ persisted, rows });
  assert.match(serialized, /tool-output-after-steer/);
  assert.match(serialized, /assistant-reply-after-steer/);
});

test('buffered userMessage and turnCompleted replayed before turn/start reply confirm delivered', { timeout: 60_000 }, async t => {
  const cwd = process.cwd();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-buffered-'));
  const layout = hostRuntimeLayout();
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  await fs.copyFile(new URL('../test-support/live-review-app-server.ts', import.meta.url), path.join(root, 'fixture.ts'));
  await fs.writeFile(path.join(root, 'app-server'), "import './fixture.ts';\n");
  process.chdir(root);
  const db = await openOwnerDatabase({ userDataDir: root, ownerId: owner, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  setCurrentDbClient(client, owner);
  const live = await openSource(root);
  client.drizzle.insert(sessions).values({ id: source, status: 'active', title: 'Source', source: 'desktop', agentKind: 'codex',
    sdkSessionId: live.session.sdkSessionId, workingDir: root, workspaceKind: 'dialogue', lastTurnEndedAt: 1, createdAt: 1, updatedAt: 1 }).run();
  const queue = createInputQueue({
    getMaker: () => ({ getSession: () => live.session }), userDataDir: () => root,
    readSession: createHostSessionReader(() => false), getOwner: getCurrentDbClientSnapshot, hub: createEventHub(),
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    markStarted() {}, markEnded() {}, sent() {}, persistMessage: async () => {},
  });
  t.after(async () => {
    await queue.dispose();
    await live.agent.dispose();
    clearCurrentDbClient(client);
    await client.dispose();
    process.chdir(cwd);
    await fs.rm(root, { recursive: true, force: true });
  });
  await queue.ensureQueueRestored(source);
  const startFailureSettled = Promise.withResolvers<void>();
  live.session.onEvent(event => {
    if (event.type === 'status' && (event.data as { isRunning?: boolean } | undefined)?.isRunning === false) startFailureSettled.resolve();
  });
  await assert.rejects(() => live.session.send('fail-start-without-id', { throwOnStartFailure: true }));
  await startFailureSettled.promise;
  let drained: Promise<void> | undefined;
  type Input = Parameters<typeof deliverLiveReview>[0];
  const port: Input = {
    withReviewTurn(target, signal, check, send) {
      const observe: Parameters<Input['withReviewTurn']>[3] = (s, sig, verify, accept, reserve) =>
        send(s, sig, verify, accept, (generation, events) => {
          const reservation = reserve(generation, events);
          drained = reservation.drained;
          return reservation;
        });
      return queue.withReviewTurn(target, signal, check, observe);
    },
    readAutoReviewHistory: () => Promise.resolve([]),
  };
  const status = await deliverLiveReview(port, {
    session: live.session, message: 'findings:buffered-before-reply', signal: new AbortController().signal,
    assertCurrent() {}, consume: async () => 'consumed',
  });
  assert.equal(status, 'delivered');
  assert.equal((await readWire()).length, 1);
  assert.ok(drained);
  await drained;
  await queue.drainHistories();
});
