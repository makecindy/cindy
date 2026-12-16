import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, HOST_IPC_MANIFEST_PATH, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { markSessionTurnStartedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createHostGoalRuntime } from '../agent/goal-runtime.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostMessageStore } from '../message-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { sessionsMount } from './sessions-mount.js';
import { sessionControlPorts } from './wiring/sessions.js';
import { createSessionControlAdmission } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['sessions-mount']!;
const id = 'mount-test-session';

async function fixture(t: TestContext, profile: 'adopted' | 'standalone' = 'adopted') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-session-commands-'));
  const state = { owner: { dataOwnerId: 'fixture', ownerGeneration: 1 }, pending: false, valid: true, held: false };
  configureHostOwner({ userDataDir: root, ownerId: state.owner.dataOwnerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: state.owner.dataOwnerId,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const reinstall = () => setCurrentDbClient(client, state.owner.dataOwnerId);
  reinstall();
  client.drizzle.insert(sessions).values({ id, source: 'desktop', status: 'active', agentKind: 'cc',
    model: 'fixture', workingDir: root, createdAt: 1, updatedAt: 1 }).run();
  client.drizzle.insert(sessionGoals).values({ sessionId: id, objective: 'prior', status: 'active',
    agentKind: 'claude-code', startedAt: 1, updatedAt: 1 }).run();
  const maker = createFakeMaker();
  const read = createHostSessionReader(() => false);
  const readStamp = () => state.owner;
  const writer = profile === 'standalone' ? null : {
    profile: root, release() { state.valid = false; },
    assertDeliveryCurrent() { if (!state.valid) throw Error('lease retired'); },
    assertCurrent() { this.assertDeliveryCurrent(); if (state.held) throw Error('held'); },
  };
  const admission = createSessionControlAdmission(writer, () => state.pending ? null : readStamp(), () => () => {});
  const assertWritable = () => { if (state.held) throw Error('held'); };
  const queue = createInputQueue({
    getMaker: () => maker, readSession: read, getOwner: getCurrentDbClientSnapshot, hub: { publish() {} },
    userDataDir: () => root, admitLocalRoute: async () => {}, readAuthorizationHistory: async () => [],
    markStarted: markSessionTurnStartedDurable,
    markEnded: async (sid: string, at: number) => { markSessionTurnEnded(sid, at); await drainSessionActiveTurnWrites(sid); },
    sent() {}, persistMessage: async () => {}, sessionControlAdmission: admission,
  });
  const goal = createHostGoalRuntime({
    input: {
      profileHoldGeneration: queue.profileHoldGeneration, profileHoldReason: queue.profileHoldReason,
      isTurnRunning: queue.isTurnRunning, stop: queue.stop, goalInputBlocked: queue.goalInputBlocked,
      schedulerQueue: queue.schedulerQueue, restoreSession: queue.restoreSession, withGoalTurn: queue.withGoalTurn,
    }, getSession: maker.getSession, getOwner: getCurrentDbClientSnapshot, ownerStamp: readStamp,
    admission, assertStandaloneWrite: writer === null ? assertWritable : undefined,
    isReady: () => !state.pending, logger: { info() {}, warn() {}, error() {} },
    publish() {}, pendingHandoff: { peek: async () => null, consume() {} },
    getDefaults: () => ({ maxTurns: 3, budgetTokens: null, noProgressLimit: 3 }),
    insertMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
  });
  t.after(async () => {
    goal.retire();
    try { await queue.dispose(); } finally {
      admission?.dispose();
      clearCurrentDbClient(client);
      opened.db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  const ports = sessionControlPorts({ admission: writer, sessionControlAdmission: admission, hostGoal: goal });
  const localDbAdmission = { readOwnerStamp: readStamp, isOwnerBoundaryPending: () => state.pending,
    assertWritable, profileHoldGeneration: queue.profileHoldGeneration };
  const ctx = testAssemblyContext({ sessionMount: ports, localDbAdmission, profileDir: root });
  const route = createHostIpcRoute({ ...localDbAdmission, instanceId: 'host', entries,
    bindings: sessionsMount.bind(ctx), captureReplyScope: sessionsMount.replyScope });
  const invoke = (channel: string, args: unknown[], { native = true, document = 'window' } = {}) => {
    const entry = entries.find(entry => entry.channel === channel)!;
    return route.handle({ channel, caller: 'local-api:desktop', trustedNativeClient: native,
      body: { args, owner: { ...state.owner } }, headers: { [HOST_INSTANCE_HEADER]: 'host',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry), ...(document && { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document }) } });
  };
  return { route, invoke, client, root, db: opened.db, state, ports, reinstall, maker, queue };
}

test('mounted goal controls commit to the original database and finalizing a lost reply does not repeat a clear', async t => {
  const f = await fixture(t);
  const call = async (name: string, args: unknown[]) => {
    const reply = await f.invoke('maker:' + name, args);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply;
  };
  const status = () => f.db.prepare('SELECT status FROM session_goals WHERE session_id = ?').pluck().get(id);
  await call('goal:update', [{ sessionId: id, patch: { maxTurns: 7 } }]);
  assert.equal(f.db.prepare('SELECT max_turns FROM session_goals WHERE session_id = ?').pluck().get(id), 7);
  await call('goal:pause', [id]);
  assert.equal(status(), 'paused');
  await f.maker.createSession({ id, agentKind: 'claude-code', model: 'fixture', workingDir: f.root });
  await call('goal:resume', [id]);
  assert.equal(status(), 'active');
  f.db.exec('CREATE TEMP TABLE clears(id TEXT); CREATE TEMP TRIGGER count_clear AFTER DELETE ON session_goals BEGIN INSERT INTO clears VALUES(old.session_id); END');
  const clear = entries.find(entry => entry.channel === 'maker:goal:clear')!;
  let deliveries = 0;
  let deliver: (() => { status: number }) | undefined;
  const proxy = createHostIpcProxy({
    instanceId: 'host', baseUrl: 'http://127.0.0.1', token: 'fixture', applyAuthState() {},
    readOwner: () => ({ ...f.state.owner, canEnterApp: true }),
    async fetch(url, init) {
      const endpoint = new URL(String(url)).pathname;
      if (endpoint === HOST_IPC_MANIFEST_PATH) return Response.json(f.route.manifest());
      assert.equal(endpoint, hostIpcPath(clear.channel));
      deliveries++;
      const reply = await f.route.handle({ channel: clear.channel, caller: 'local-api:desktop', trustedNativeClient: true,
        headers: init?.headers, body: JSON.parse(String(init?.body)), signal: init?.signal });
      assert.equal(reply.status, 200);
      assert.ok('prepareReply' in reply && reply.prepareReply);
      deliver = await reply.prepareReply();
      throw Error('connection lost after SQLite commit');
    },
  });
  await assert.rejects(proxy.invoke(clear, [id], { id: 'window', signal: new AbortController().signal }), { code: 'CONNECTION_FAILED' });
  assert.equal(deliveries, 1);
  assert.equal(status(), undefined);
  assert.deepEqual(f.db.prepare('SELECT id FROM clears').pluck().all(), [id]);
  assert.ok(deliver);
  await f.queue.dispose();
  f.reinstall();
  assert.equal(deliver().status, 409);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM clears').pluck().get(), 1);
});

test('a standalone desktop can pause, resume, edit and clear its own goal without a profile handover', async t => {
  const f = await fixture(t, 'standalone');
  const read = () => f.db.prepare('SELECT objective, status FROM session_goals WHERE session_id = ?').get(id);
  const pause = await f.invoke('maker:goal:pause', [id]);
  assert.equal(pause.status, 200, JSON.stringify(pause.body));
  assert.deepEqual(read(), { objective: 'prior', status: 'paused' });
  await f.maker.createSession({ id, agentKind: 'claude-code', model: 'fixture', workingDir: f.root });
  const resume = await f.invoke('maker:goal:resume', [id]);
  assert.equal(resume.status, 200, JSON.stringify(resume.body));
  assert.deepEqual(read(), { objective: 'prior', status: 'active' });
  const edit = await f.invoke('maker:goal:update', [{ sessionId: id, patch: { objective: 'next' } }]);
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.deepEqual(read(), { objective: 'next', status: 'active' });
  const clear = await f.invoke('maker:goal:clear', [id]);
  assert.equal(clear.status, 200, JSON.stringify(clear.body));
  assert.equal(read(), undefined);
});

test('standalone goal controls reject untrusted callers, profile holds and account changes', async t => {
  const f = await fixture(t, 'standalone');
  for (const auth of [{ native: false }, { document: '' }]) {
    assert.equal((await f.invoke('maker:goal:clear', [id], auth)).body.ok, false);
  }
  f.state.held = true;
  assert.equal((await f.invoke('maker:goal:pause', [id])).body.ok, false);
  f.state.held = false;
  f.state.pending = true;
  assert.equal((await f.invoke('maker:goal:clear', [id])).body.ok, false);
  f.state.pending = false;
  const tx = f.client.tx.bind(f.client);
  for (const invalidate of [() => { f.state.held = true; }, () => { f.state.owner.ownerGeneration++; }, f.reinstall]) {
    let attempts = 0;
    f.client.tx = <R>(...args: Parameters<typeof tx>) => {
      attempts++;
      invalidate();
      return tx<R>(...args);
    };
    const edit = await f.invoke('maker:goal:update', [{ sessionId: id, patch: { objective: 'replacement' } }]);
    assert.equal(attempts, 1);
    assert.equal(edit.body.ok, false);
    f.state.held = false;
  }
  assert.deepEqual(f.db.prepare('SELECT objective, status FROM session_goals WHERE session_id = ?').get(id),
    { objective: 'prior', status: 'active' });
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(id), 0);
});

test('standalone goal controls reject a partial writer and invalidate receipts when the profile changes hands', async t => {
  const f = await fixture(t, 'standalone');
  const reply = await f.invoke('maker:goal:pause', [id]);
  assert.equal(reply.status, 200);
  assert.ok('prepareReply' in reply && reply.prepareReply);
  const deliver = await reply.prepareReply();
  assert.equal(deliver().status, 200);
  f.ports.writer = () => undefined;
  assert.equal(deliver().status, 409);
  assert.equal((await f.invoke('maker:goal:clear', [id])).body.ok, false);
  f.ports.writer = () => null;
  f.ports.admission = () => ({ profile: f.root, current: () => null });
  assert.equal((await f.invoke('maker:goal:clear', [id])).body.ok, false);
  assert.equal(f.db.prepare('SELECT status FROM session_goals WHERE session_id = ?').pluck().get(id), 'paused');
});

test('native session controls require the original document, writer and account before the first effect', async t => {
  const f = await fixture(t);
  for (const auth of [{ native: false }, { document: '' }]) {
    const res = await f.invoke('maker:goal:clear', [id], auth);
    assert.equal(res.body.ok, false);
  }
  const provider = f.ports.admission;
  f.ports.admission = () => undefined;
  assert.equal((await f.invoke('maker:goal:clear', [id])).body.ok, false);
  f.ports.admission = provider;
  f.state.valid = false;
  for (const entry of entries) {
    const args = entry.channel.endsWith(':update') ? [{ sessionId: id, patch: { maxTurns: 7 } }] : [id];
    const res = await f.invoke(entry.channel, args);
    assert.equal(res.body.ok, false, entry.channel);
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM session_goals').pluck().get(), 1);
  assert.equal(f.db.prepare('SELECT status FROM session_goals WHERE session_id = ?').pluck().get(id), 'active');
});

test('an admitted goal edit cannot write the objective or its history across a retired lease, boundary or reopened database', async t => {
  const f = await fixture(t);
  const tx = f.client.tx.bind(f.client);
  let beforeCommit = () => {};
  f.client.tx = <R>(...args: Parameters<typeof tx>) => {
    beforeCommit();
    return tx<R>(...args);
  };
  for (const invalidate of [() => { f.state.valid = false; }, () => { f.state.pending = true; },
    () => { f.state.owner.ownerGeneration++; }, () => { f.state.owner.dataOwnerId = 'other'; }, f.reinstall]) {
    let attempts = 0;
    beforeCommit = () => { attempts++; invalidate(); };
    const res = await f.invoke('maker:goal:update', [{ sessionId: id, patch: { objective: 'replacement' } }]);
    assert.equal(attempts, 1);
    assert.equal(res.body.ok, false);
    assert.equal(f.db.prepare('SELECT objective FROM session_goals WHERE session_id = ?').pluck().get(id), 'prior');
    assert.equal(f.db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(id), 0);
    f.state.valid = true;
    f.state.pending = false;
    f.state.owner.dataOwnerId = 'fixture';
  }
});

test('a committed goal receipt tolerates hold and rejects loss of the original writer', async t => {
  const f = await fixture(t);
  const reply = await f.invoke('maker:goal:clear', [id]);
  assert.equal(reply.status, 200);
  assert.ok('prepareReply' in reply && reply.prepareReply);
  const deliver = await reply.prepareReply();
  f.state.held = true;
  assert.equal(deliver().status, 200);
  f.state.valid = false;
  assert.equal(deliver().status, 409);
});
