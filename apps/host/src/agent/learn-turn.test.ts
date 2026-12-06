/*
 * Production Learn controller, exclusive input queue and simulated engine.
 * Tier: Host regression. The engine and durable history stop at explicit latches.
 */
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
  const dispatch = Promise.withResolvers<void>();
  const beforeCommit = Promise.withResolvers<void>();
  const persist = Promise.withResolvers<void>();
  let endMarker = Promise.withResolvers<void>();
  let releaseEndMarker = Promise.withResolvers<void>();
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
    learnRevisionSettled: (session, event) => queue.learnRevisionSettled(session, event),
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
    root, session, queue, start, store, controller, emit, when, whileRunning,
    dispatch, beforeCommit, persist, endMarker, releaseEndMarker, stopEntered, releaseStop, revisionPublished,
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
