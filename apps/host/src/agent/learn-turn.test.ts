import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { LearnController, type LearnControllerDeps } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { LearnRunStore } from '../../../desktop/src/main/learn-host/runStoreCore.js';
import { createLearnStaging } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { LearnRunStatus } from '../../../desktop/src/shared/learnTypes.js';
import { createEventHub } from '../events.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostMessageStore } from '../message-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostLearnTurnDriver } from './learn-turn.js';
import { holdError } from './profile-hold.js';
import { captureHostTaskWriteAdmission } from './provisional-session-commit.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const TASK = 'learn-task';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-learn-turn-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const db = await openOwnerDatabase({
    userDataDir: root, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  setCurrentDbClient(client, 'owner');
  client.drizzle.insert(sessions).values({
    id: TASK, status: 'active', title: 'Learn fixture', agentKind: 'cc', workingDir: root,
    workspaceKind: 'dialogue', createdAt: 1, updatedAt: 1,
  }).run();
  const maker = createFakeMaker();
  const createSession = maker.createSession.bind(maker);
  t.mock.method(maker, 'createSession', async (options: Parameters<typeof createSession>[0]) => {
    const created = await createSession(options);
    return Object.assign(created, { async close() {
      created.running = false;
      created.emitStatus('closed');
    } });
  });
  const dispatch = Promise.withResolvers<void>();
  const beforeCommit = Promise.withResolvers<void>();
  const persist = Promise.withResolvers<void>();
  let endMarker = Promise.withResolvers<void>();
  let releaseEndMarker = Promise.withResolvers<void>();
  let nextEndError: Error | undefined;
  const endFailed = Promise.withResolvers<void>();
  const revisionDrainEntered = Promise.withResolvers<void>();
  const stopEntered = Promise.withResolvers<void>();
  const releaseStop = Promise.withResolvers<void>();
  const beforeVendor = Promise.withResolvers<void>();
  const releaseVendor = Promise.withResolvers<void>();
  t.after(() => {
    persist.resolve();
    releaseEndMarker.resolve();
    releaseStop.resolve();
    releaseVendor.resolve();
  });
  const events = createEventHub();
  const insertMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: events.publish });
  const states = new Map<LearnRunStatus, ReturnType<typeof Promise.withResolvers<void>>>();
  const when = (status: LearnRunStatus) => {
    let state = states.get(status);
    if (!state) {
      state = Promise.withResolvers<void>();
      states.set(status, state);
    }
    return state;
  };
  const row = { id: TASK, agentKind: 'claude-code', status: 'active', model: 'fixture', workingDir: root };
  let session = await maker.createSession(row);
  let swaps = false;
  let blockVendor = false;
  const realSend = session.send.bind(session);
  session.send = (message: string, options: Record<string, unknown> = {}) => realSend(message, {
    ...options, ...blockVendor && {
      resolveAutoReviewUserIntent: async () => { beforeVendor.resolve(); await releaseVendor.promise; },
    },
  });
  const originalAbort = session.abort.bind(session);
  session.abort = async () => {
    stopEntered.resolve();
    await releaseStop.promise;
    await originalAbort();
  };
  const queue = createInputQueue({
    getMaker: () => maker,
    userDataDir: () => root,
    readSession: async () => row,
    hub: events,
    persistMessage: insertMessage,
    getOwner: getCurrentDbClientSnapshot,
    loadQueueSnapshot: async () => [],
    markStarted: async (_id: string, check?: () => void) => { check?.(); },
    markEnded: async (_id: string, _time: number, check?: () => void) => {
      endMarker.resolve();
      await releaseEndMarker.promise;
      check?.();
      if (nextEndError) {
        const error = nextEndError;
        nextEndError = undefined;
        endFailed.resolve();
        throw error;
      }
    },
    sent() {},
  });
  maker.onSent(() => dispatch.resolve());
  let owner = { dataOwnerId: 'owner', ownerGeneration: 0 };
  const check = captureHostTaskWriteAdmission({
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => queue.profileHoldGeneration(),
    assertWritable: () => { const held = queue.profileHoldReason(); if (held) throw holdError(held); },
  }, { owner });
  const driver = createHostLearnTurnDriver({
    withLearnTurn: (...args) => queue.withLearnTurn(...args),
    drainLearnTurn: receipt => queue.drainLearnTurn(receipt),
    learnRevisionActive: (session, event) => queue.learnRevisionActive(session, event),
    learnRevisionSettled: (session, event) => queue.learnRevisionSettled(session, event),
    discardLearnRevision: (session, check, discard) => queue.discardLearnRevision(session, () => {
      check();
      revisionDrainEntered.resolve();
    }, discard),
  }, check);
  const staging = createLearnStaging({
    root: () => root,
    dirForRun: id => path.join(root, id),
    mutations: {
      mkdir: fs.promises.mkdir,
      rename: fs.promises.rename,
      rm: fs.promises.rm,
      writeFile: fs.promises.writeFile,
    },
    log: quiet,
    maskPath: value => value,
  });
  let committed: string | null = null;
  const store = new LearnRunStore({
    async read() { return committed; },
    assertReadable() {},
    update(transform) { committed = JSON.stringify(transform(committed)); },
  });
  let scans = 0;
  let writes = 0;
  const revisionPublished = Promise.withResolvers<void>();
  const deps: LearnControllerDeps = {
    createSession: async () => {
      const expected = session;
      if (swaps) session = await maker.createSession(row);
      return expected;
    },
    isTerminalErrorEvent: event => event.type === 'error',
    search: async () => ({
      hits: [], sessions: {}, nextCursor: null, nextOffset: null, hasMore: false,
      vectorUsed: false, vectorSkipReason: null, poolSize: 0, poolCapped: false,
    }),
    store,
    broadcast: ({ run }) => {
      when(run.status).resolve();
      if (run.status === 'awaiting-review' && scans > 1) revisionPublished.resolve();
    },
    staging: {
      create: staging.createStagingDir, scan: id => { scans++; return staging.scanStaging(id); },
      async cleanup(id) {
        assert.equal(session.running, false, 'staging cleanup must follow provider drain');
        await staging.cleanupStaging(id);
      },
      renameProposalDir: staging.renameProposalDir,
      freezeProposal: staging.freezeProposal, collectProposal: staging.collectProposalFiles,
      unfreezeProposal: staging.unfreezeProposal, dirForRun: staging.stagingDirForRun,
      writeReferenceFiles: staging.writeReferenceFiles,
    },
    applyProposal: async () => { throw Error('Unexpected apply'); },
    computeDiff: async () => [],
    computeTargetFingerprint: staging.computeTargetDirFingerprint,
    resolveInstalledSkillDir: name => path.join(root, 'installed', name),
    async dirExists(dir) { return fs.existsSync(dir); },
    readFileText: async () => null,
    persistUserMessage: async (_id, _content, commit) => {
      beforeCommit.resolve();
      await persist.promise;
      commit?.();
      writes++;
    },
    backfillSessionMeta: async () => {},
    getAppLocale: () => 'en',
    getCurrentDataOwnerId: () => 'owner',
    collectProfile: async () => ({ block: '', used: false }),
    getSessionWorkdir: async () => null,
    getConversationBlock: async () => '',
    getInstalledSkillsIndex: async () => '',
    logger: quiet,
  };
  const controller = new LearnController(deps, {
    tryAcquire: () => null, getOwner: () => null, acquireShared: async () => null,
  }, driver);
  t.after(async () => {
    await controller.dispose();
    await queue.dispose();
    clearCurrentDbClient(client);
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const emit = (type: string, data: unknown = {}, generation = session.generation, instance = session.instanceId) => {
    session.emit({ type, data, sessionTurnGeneration: generation, sessionInstanceId: instance, turnScope: 'foreground' });
  };
  const start = async () => (await controller.startLearn({ sourceKind: 'freetext', input: 'capture release steps' })).runId;
  const whileRunning = (expected: Promise<void>, id: string) => Promise.race([
    expected,
    when('failed').promise.then(() => { throw new Error(store.get(id)?.error); }),
  ]);
  return {
    root, maker, events, session, queue, start, store, controller, emit, when, whileRunning,
    dispatch, beforeCommit, persist, endMarker, releaseEndMarker, stopEntered, releaseStop, revisionPublished,
    deps, endFailed: endFailed.promise, revisionDrainEntered: revisionDrainEntered.promise,
    failNextEnd: () => { nextEndError = new Error('fixture end-marker failure'); },
    scans: () => scans, writes: () => writes,
    swapSession: () => { swaps = true; },
    switchOwner: () => { owner = { dataOwnerId: 'different-owner', ownerGeneration: 1 }; },
    pauseRevisionEnd() {
      endMarker = Promise.withResolvers<void>();
      releaseEndMarker = Promise.withResolvers<void>();
      return { reached: endMarker.promise, release: releaseEndMarker.resolve };
    },
    pauseVendor() { blockVendor = true; return { reached: beforeVendor.promise, release: releaseVendor.resolve }; },
  };
}

test('Learn scans only after the original instance and generation complete durable settlement', async t => {
  const f = await fixture(t);
  f.persist.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const proposal = path.join(f.root, id, 'release-notes');
  fs.mkdirSync(proposal);
  fs.writeFileSync(path.join(proposal, 'SKILL.md'), '---\nname: release-notes\ndescription: Prepare release notes\n---\nReview the changes.\n');
  f.emit('text', { text: 'wrong generation' }, f.session.generation - 1);
  f.emit('text', { text: 'wrong instance' }, f.session.generation, 'replacement');
  f.emit('done', {}, f.session.generation, 'replacement');
  f.emit('text', { text: 'reviewed result' });
  f.emit('done');
  await f.whileRunning(f.endMarker.promise, id);
  assert.equal(f.scans(), 0);
  assert.equal(f.store.get(id)?.status, 'distilling');
  f.releaseEndMarker.resolve();
  await f.whileRunning(f.when('awaiting-review').promise, id);
  assert.equal(f.store.get(id)?.assistantText, 'reviewed result');

  const revised = f.pauseRevisionEnd();
  const initial = f.store.get(id)?.proposalFingerprint;
  await f.queue.send(TASK, 'Revise the checklist', {
    agentKind: 'claude-code', workingDir: f.root, model: 'fixture',
  });
  assert.equal(f.session.sent.at(-1), 'Revise the checklist');
  fs.appendFileSync(path.join(proposal, 'SKILL.md'), 'Review test evidence.\n');
  f.emit('text', { text: 'revision' });
  f.emit('done');
  await revised.reached;
  assert.equal(f.scans(), 1);
  await assert.rejects(f.controller.apply(id), { code: 'LEARN_BUSY' });
  revised.release();
  await f.revisionPublished.promise;
  assert.notEqual(f.store.get(id)?.proposalFingerprint, initial);
});

test('Learn cancellation does not remove staging until its reserved session stops writing', async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const cancelled = f.controller.cancel(id);
  await f.stopEntered.promise;
  await f.when('cancelled').promise;
  assert.ok(fs.existsSync(path.join(f.root, id)));
  f.releaseStop.resolve();
  await cancelled;
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
  assert.equal(f.scans(), 0);
  assert.equal(f.session.aborted, 1);
});

test('Learn cancellation propagates stop failure even if its terminal history is already durable', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.persist.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const abort = f.session.abort;
  const stopping = Promise.withResolvers<void>();
  const rejectStop = Promise.withResolvers<void>();
  f.session.abort = async () => {
    stopping.resolve();
    await rejectStop.promise;
    throw new Error('fixture interrupt failed');
  };
  const cancel = f.controller.cancel(id);
  const rejected = assert.rejects(cancel, /fixture interrupt failed/);
  await stopping.promise;
  f.emit('error', { isTerminal: true, message: 'watchdog reported an error before interrupt' });
  f.session.running = true;
  f.releaseEndMarker.resolve();
  try {
    await f.endMarker.promise;
    assert.ok(fs.existsSync(path.join(f.root, id)));
    rejectStop.resolve();
    await rejected;
    assert.equal(f.session.running, true);
    assert.ok(fs.existsSync(path.join(f.root, id)));
    assert.equal(f.scans(), 0);
  } finally {
    rejectStop.resolve();
    f.session.abort = abort;
  }
  f.releaseStop.resolve();
  await f.controller.cancel(id);
  assert.equal(f.session.aborted, 1);
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
});

test('Learn preserves the timed-out turn for cancellation when the first stop rejects', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.deps.turnTimeoutMs = 5000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const drainFailed = Promise.withResolvers<void>();
  const broadcast = f.deps.broadcast;
  f.deps.broadcast = event => {
    broadcast(event);
    if (event.run.error === 'Learn turn could not be drained') drainFailed.resolve();
  };
  const abort = f.session.abort;
  let attempts = 0;
  f.session.abort = async () => {
    if (++attempts === 1) throw new Error('fixture first stop failed');
    await abort();
  };
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  t.mock.timers.tick(5000);
  await drainFailed.promise;
  t.mock.timers.reset();
  assert.equal(f.session.running, true);
  assert.equal(f.store.get(id)?.status, 'distilling');
  assert.ok(fs.existsSync(path.join(f.root, id)));
  await f.controller.cancel(id);
  assert.equal(attempts, 2);
  assert.equal(f.store.get(id)?.status, 'cancelled');
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
});

test('Learn dispose can finish a cancelled turn after its first stop fails', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const abort = f.session.abort;
  f.session.abort = async () => { throw new Error('fixture stop failed'); };
  try {
    await assert.rejects(f.controller.cancel(id), /fixture stop failed/);
    await assert.rejects(f.start(), { code: 'LEARN_BUSY' });
    assert.equal(f.session.running, true);
    assert.ok(fs.existsSync(path.join(f.root, id)));
  } finally {
    f.session.abort = abort;
  }
  await f.controller.dispose();
  assert.equal(f.store.get(id)?.status, 'cancelled');
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
});

test('Learn cancel can drain a reservation after its exact session was closed', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const close = f.maker.closeSession;
  f.maker.closeSession = async sessionId => {
    assert.equal(sessionId, TASK);
    f.session.running = false;
    await close(sessionId);
  };
  await f.queue.disposeSession(TASK, { deleted: true });
  await f.controller.cancel(id);
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
  assert.equal(f.session.aborted, 0);
  assert.equal(f.scans(), 0);
});

test('Learn does not treat the session closing error as proof that provider writes stopped', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  Object.assign(f.session, { hasStartedClosing: () => true });
  const closeEntered = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  t.after(() => releaseClose.resolve());
  Object.assign(f.maker, { closeSessionIfCurrent: async (session: typeof f.session) => {
    assert.equal(session, f.session);
    closeEntered.resolve();
    await releaseClose.promise;
    f.session.emitStatus('closed');
    return 'closed';
  } });
  f.emit('error', { isTerminal: true, reason: 'session_closed_mid_turn' });
  await f.endMarker.promise;
  const cancelling = f.controller.cancel(id);
  try {
    await Promise.race([closeEntered.promise, cancelling.then(() => assert.fail('cancelled before close'))]);
    assert.ok(fs.existsSync(path.join(f.root, id)));
  } finally {
    releaseClose.resolve();
  }
  await cancelling;
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
  assert.equal(f.scans(), 0);
});

test('Learn cancellation closes the reserved session when interrupt is acknowledged before idle', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const closeEntered = Promise.withResolvers<void>();
  const allowClose = Promise.withResolvers<void>();
  const stopAcknowledged = Promise.withResolvers<void>();
  const unsubscribe = f.events.subscribe((event: { type: string; sessionId?: string }) => {
    if (event.type === 'turn_stopped' && event.sessionId === TASK) stopAcknowledged.resolve();
  });
  let attempts = 0;
  let closing = false;
  Object.assign(f.session, { hasStartedClosing: () => closing });
  f.session.abort = async () => { f.session.aborted++; };
  Object.assign(f.maker, { closeSessionIfCurrent: async (session: typeof f.session) => {
    assert.equal(session, f.session);
    closing = true;
    if (++attempts === 1) throw new Error('fixture close did not confirm exit');
    closeEntered.resolve();
    await allowClose.promise;
    f.session.running = false;
    f.session.emitStatus('closed');
    return 'closed';
  } });
  try {
    const cancelFailed = assert.rejects(f.controller.cancel(id), /fixture close did not confirm exit/);
    await Promise.race([cancelFailed, stopAcknowledged.promise.then(() => {
      assert.fail('early interrupt acknowledgement bypassed the close attempt');
    })]);
    assert.equal(f.session.running, true);
    assert.ok(fs.existsSync(path.join(f.root, id)));
    const cancel = f.controller.cancel(id);
    await Promise.race([closeEntered.promise, cancel.then(() => assert.fail('cancel completed before close'))]);
    assert.equal(f.session.running, true);
    assert.ok(fs.existsSync(path.join(f.root, id)));
    allowClose.resolve();
    await cancel;
  } finally {
    unsubscribe();
    allowClose.resolve();
    if (f.session.running) {
      f.session.running = false;
      f.session.emitStatus('closed');
    }
  }
  assert.equal(attempts, 2);
  assert.equal(f.session.aborted, 1);
  assert.equal(fs.existsSync(path.join(f.root, id)), false);
  assert.equal(f.scans(), 0);
});

test('Learn cannot persist or dispatch a new turn after profile hold starts during preparation', async t => {
  const f = await fixture(t);
  f.releaseEndMarker.resolve();
  const id = await f.start();
  await f.whileRunning(f.beforeCommit.promise, id);
  f.queue.holdForDesktop('desktop owns the profile');
  f.persist.resolve();
  await f.when('failed').promise;
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.session.sent, []);
  assert.equal(f.store.get(id)?.status, 'failed');
});

test('Learn cannot dispatch onto a replacement session for the same task', async t => {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.swapSession();
  const id = await f.start();
  await Promise.race([f.when('failed').promise, f.dispatch.promise]);
  assert.match(f.store.get(id)?.error ?? '', /Learn session was replaced/);
  assert.equal(f.writes(), 0);
});

test('Learn cannot dispatch or append history after switching owners during preparation', async t => {
  const f = await fixture(t);
  f.releaseEndMarker.resolve();
  const id = await f.start();
  await f.whileRunning(f.beforeCommit.promise, id);
  f.switchOwner();
  f.persist.resolve();
  await f.when('failed').promise;
  assert.match(f.store.get(id)?.error ?? '', /Active account changed/);
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.session.sent, []);
});

test('Learn rechecks the profile at the vendor boundary after the user row was committed', async t => {
  const f = await fixture(t);
  const vendor = f.pauseVendor();
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  const id = await f.start();
  await f.whileRunning(vendor.reached, id);
  assert.equal(f.writes(), 1);
  f.queue.holdForDesktop('desktop owns the profile');
  vendor.release();
  await Promise.race([f.when('failed').promise, f.dispatch.promise]);
  assert.deepEqual(f.session.sent, []);
});

async function reviewedFixture(t: TestContext) {
  const f = await fixture(t);
  f.persist.resolve();
  f.releaseEndMarker.resolve();
  f.releaseStop.resolve();
  const id = await f.start();
  await f.whileRunning(f.dispatch.promise, id);
  const proposal = path.join(f.root, id, 'release-notes');
  fs.mkdirSync(proposal);
  fs.writeFileSync(path.join(proposal, 'SKILL.md'), '---\nname: release-notes\ndescription: Prepare release notes\n---\nReview the changes.\n');
  f.emit('done');
  await f.whileRunning(f.when('awaiting-review').promise, id);
  async function revise() {
    await f.queue.send(TASK, 'Revise the proposal', {
      agentKind: 'claude-code', workingDir: f.root, model: 'fixture',
    });
    f.emit('text', { text: 'Revision in progress' });
  }
  return { ...f, id, proposal, revise };
}

test('an idle proposal ignores background and wrong-generation revision activity', async t => {
  const f = await reviewedFixture(t);
  f.session.emit({ type: 'tool_result', data: {}, turnScope: 'background',
    sessionInstanceId: f.session.instanceId, sessionTurnGeneration: f.session.generation });
  f.emit('text', { text: 'stale foreground text' }, f.session.generation - 1);
  await assert.rejects(f.controller.apply(f.id), { code: 'LEARN_BUSY', message: /another learn proposal is applying/ });
});

test('discard keeps the revision and staging when the provider cannot stop', async t => {
  const f = await reviewedFixture(t);
  await f.revise();
  const abort = f.session.abort;
  f.session.abort = async () => { throw new Error('fixture stop failed'); };
  try {
    await assert.rejects(f.controller.discard(f.id), /fixture stop failed/);
    assert.equal(f.session.running, true);
    assert.equal(fs.existsSync(f.proposal), true);
    assert.equal(f.store.get(f.id)?.status, 'awaiting-review');
  } finally {
    f.session.abort = abort;
    f.emit('done');
  }
});

test('discard does not delete staging before the matching revision ends durably', async t => {
  const f = await reviewedFixture(t);
  await f.revise();
  const revision = f.pauseRevisionEnd();
  t.after(() => revision.release());
  f.emit('done');
  await revision.reached;
  const cleanup = f.deps.staging.cleanup;
  const cleanupEntered = Promise.withResolvers<void>();
  f.deps.staging.cleanup = id => {
    cleanupEntered.resolve();
    return cleanup(id);
  };
  const discarding = f.controller.discard(f.id);
  try {
    await Promise.race([
      f.revisionDrainEntered, discarding, cleanupEntered.promise.then(() => assert.fail('cleanup before settlement')),
    ]);
    assert.equal(fs.existsSync(f.proposal), true);
    assert.equal(f.store.get(f.id)?.status, 'awaiting-review');
  } finally {
    revision.release();
    await discarding;
  }
  assert.equal(f.store.get(f.id)?.status, 'discarded');
  assert.equal(fs.existsSync(f.proposal), false);
});

test('discard waits for a provider terminal after an acknowledged abort', async t => {
  const f = await reviewedFixture(t);
  await f.revise();
  const acknowledged = Promise.withResolvers<void>();
  const abort = f.session.abort;
  f.session.abort = async () => { acknowledged.resolve(); };
  const discarding = f.controller.discard(f.id);
  try {
    await Promise.race([acknowledged.promise, discarding]);
    assert.equal(f.session.running, true);
    assert.equal(fs.existsSync(f.proposal), true);
  } finally {
    f.session.abort = abort;
    f.emit('done');
    await discarding;
  }
  assert.equal(f.store.get(f.id)?.status, 'discarded');
  assert.equal(fs.existsSync(f.proposal), false);
});

test('retrying the end marker refreshes the same revision and releases review', async t => {
  const f = await reviewedFixture(t);
  await f.revise();
  const previous = f.store.get(f.id)?.proposalFingerprint;
  fs.appendFileSync(path.join(f.proposal, 'SKILL.md'), 'Updated proposal.\n');
  f.failNextEnd();
  f.emit('done');
  await f.endFailed;
  await assert.rejects(f.controller.apply(f.id), /revision turn is still running/);
  await f.queue.resume(TASK);
  await f.revisionPublished.promise;
  assert.notEqual(f.store.get(f.id)?.proposalFingerprint, previous);
  await assert.rejects(f.controller.apply(f.id), { code: 'LEARN_BUSY', message: /another learn proposal is applying/ });
});

test('collecting cancellation drains reference writes before staging cleanup', async t => {
  const f = await fixture(t);
  const enteringWrite = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const order: string[] = [];
  f.deps.fetchHubSkill = async () => ({
    name: 'Fixture', description: 'Fixture reference', content: 'Example',
    files: [{ path: 'example.txt', content: 'Reference' }],
  });
  const write = f.deps.staging.writeReferenceFiles;
  const cleanup = f.deps.staging.cleanup;
  f.deps.staging.writeReferenceFiles = async (...args) => {
    enteringWrite.resolve();
    await release.promise;
    const result = await write(...args);
    order.push('write');
    return result;
  };
  f.deps.staging.cleanup = async id => {
    order.push('cleanup');
    await cleanup(id);
  };
  const { runId } = await f.controller.startLearn({ sourceKind: 'hub', hubSlug: 'fixture', input: 'Review' });
  await enteringWrite.promise;
  const cancelling = f.controller.cancel(runId);
  try { await f.when('cancelled').promise; }
  finally { release.resolve(); }
  await cancelling;
  assert.deepEqual(order, ['write', 'cleanup']);
  assert.equal(fs.existsSync(path.join(f.root, runId)), false);
});
