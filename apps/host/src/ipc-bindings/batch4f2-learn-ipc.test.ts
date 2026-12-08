import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostSessionControl } from '../agent/session-control.js';
import { startHostEventBridge } from '../../../desktop/src/main/host-delegation.js';
import { deliverHostPluginPush } from '../../../desktop/src/main/hostPluginPushDelivery.js';
import { createLearnPorts } from '../agent/learn-ports.js';
import { captureHostLearnStorage } from '../agent/learn-storage.js';
import { readHostMemorySettings } from '../agent/memory-settings.js';
import { recoverSkillInstalls } from '../../../desktop/src/main/skillhub/installTransaction.js';
import { withLock as withSkillRegistryLock } from '../../../desktop/src/main/skillhub/registry/lock.js';
import { collectLearnProposalFiles } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { LearnController } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { computeProposalFingerprint } from '../../../desktop/src/main/learn-host/stagingValidation.pure.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcPath, matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { Maker } from '@cindy/maker-core';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { LearnEventPayload, LearnRunPublic } from '../../../desktop/src/shared/learnTypes.js';
import { holdError } from '../agent/profile-hold.js';
import { assembleHostFamilies, createHostNativeOwnerEvents, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { invokeHostLearnFromDevice, learnRuntimeFor, type HostLearnAssemblyPorts } from '../assembly/learn.js';
import type { HostLearnRuntimeDeps } from '../agent/learn-runtime.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createEventHub } from '../events.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { createHostMessageStore } from '../message-store.js';

const instanceId = 'learn-ipc-fixture';
const token = 'synthetic-learn-fixture-token';
const quiet = { info() {}, error() {}, warn() {} };
const ownerId = 'fixture-a';
const seedRun = (runId: string, status: LearnRunPublic['status']): LearnRunPublic => ({
  runId, status, sourceKind: 'freetext', dataOwnerId: ownerId,
  input: 'Release workflow', usedSessionEvidence: false, createdAt: 1, updatedAt: Date.now(),
});

async function fixture(context: TestContext, options: { replyChannel?: string; drop?: string } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-learn-ipc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(home);
  fs.mkdirSync(profile);
  t.mock.method(os, 'homedir', () => home);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const raw = opened.db;
  const client = createDbClientForHandle({ db: raw, drizzle: opened.drizzle, dispose: async () => { raw.close(); } });
  t.after(() => client.dispose());
  let owner = { dataOwnerId: ownerId, ownerGeneration: 1, canEnterApp: true };
  let database = { client, clientEpoch: 1, userId: ownerId };
  let held = false;
  let generation = 0;
  let enabled = true;
  let ready = true;
  let creations = 0;
  const fake = createFakeMaker();
  const maker = {
    ...fake,
    on: () => () => {},
    async createSession(opts: Parameters<Maker['createSession']>[0]) {
      creations++;
      raw.prepare(`INSERT INTO sessions(id, status, title, agent_kind, working_dir, created_at, updated_at)
        VALUES (?, 'active', 'Learn fixture', 'cc', ?, 1, 1)`).run(opts.id, opts.workingDir);
      return fake.createSession(opts);
    },
  } as unknown as Maker;
  const events = createEventHub();
  const observed: LearnEventPayload[] = [];
  const states = new Map<LearnRunPublic['status'], ReturnType<typeof Promise.withResolvers<LearnRunPublic>>>();
  const when = (status: LearnRunPublic['status']) => {
    let state = states.get(status);
    if (!state) { state = Promise.withResolvers<LearnRunPublic>(); states.set(status, state); }
    return state;
  };
  const provider = Promise.withResolvers<{ cwd: string }>();
  const acceptTurn = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  let beforeDrain = async () => {};
  const gate = () => { if (held) throw holdError('Desktop is using the profile'); };
  const storageDeps = {
    profileDir: profile, getDatabase: () => database, readOwnerStamp: () => owner,
    profileHoldGeneration: () => generation, assertWritable: gate,
    isOwnerBoundaryPending: () => false, log: quiet, maskPath: (value: string) => value,
  };
  const ports = {
      listProviders: async () => { throw new Error('fixture: use the stored route'); },
      draft: () => undefined, admitPluginEngine: () => assert.fail('unexpected plugin engine'),
      market: () => async () => assert.fail('unexpected network call'),
      pendingHandoff: { peek: async () => null, consume() {} },
      insertMessage: createHostMessageStore({ getOwner: () => database, publish() {}, commitMediaRefs: async () => null }),
      sessionCreated() {}, getAppLocale: () => 'zh-CN',
      recoverInstalls: (stamp: HostIpcOwnerStamp) => {
        assert.ok(stamp.dataOwnerId);
        return recoverSkillInstalls(stamp.dataOwnerId, gate, error => { throw error; });
      },
  };
  const learnPorts: HostLearnAssemblyPorts = {
    getDatabase: storageDeps.getDatabase, readOwnerStamp: storageDeps.readOwnerStamp,
    profileHoldGeneration: storageDeps.profileHoldGeneration, isOwnerBoundaryPending: storageDeps.isOwnerBoundaryPending,
    isReady: () => ready, isEnabled: () => enabled, maker: () => maker,
    listProviders: async () => { throw new Error('fixture: use the stored route'); },
    readGateway: () => null, readOwnerScopeKey: () => owner.dataOwnerId, readDraft: () => null,
    listPluginEngines: () => assert.fail('unexpected plugin engine'), readModelDisableOverrides: () => undefined,
    market: ports.market, pendingHandoff: ports.pendingHandoff, insertMessage: ports.insertMessage,
    recoverInstalls: ports.recoverInstalls, sessions: { emitSessionCreated() {}, notifyPluginSessionCreated() {} },
    inputQueue: {
      async withLearnTurn(id, signal, check, dispatch) {
        const session = fake.getSession(id);
        return dispatch(session, signal, check, () => {}, (_generation, observe) => {
          void acceptTurn.promise.then(() => {
            if (!signal.aborted) observe({ type: 'done', data: {} });
            stop.resolve();
          });
          return { session, generation: _generation, settled: stop.promise, drained: stop.promise };
        }).then(receipt => { provider.resolve({ cwd: session.workDir }); return receipt; });
      },
      async drainLearnTurn() {
        await beforeDrain();
        acceptTurn.resolve();
        await stop.promise;
      },
      learnRevisionActive: () => false,
      learnRevisionSettled: async () => true,
      discardLearnRevision: async (_session, check, discard) => { check(); await discard(); },
      profileRouteStartupSignal: () => new AbortController().signal,
    } satisfies HostLearnRuntimeDeps['input'],
    broadcastWindow(channel, payload, ownerStamp) {
      assert.equal(channel, 'learn:event');
      assert.ok(matchesHostIpcOwnerStamp(ownerStamp, owner));
      observed.push(payload);
      when(payload.run.status).resolve(payload.run);
      if (payload.run.status === 'failed') provider.reject(new Error(payload.run.error));
    },
  };
  const assembly = testAssemblyContext({
    profileDir: profile, get runtime() { return { owner: owner.dataOwnerId }; },
    assertWritable: gate, eventHub: events, learn: learnPorts,
  });
  const learn = learnRuntimeFor(assembly);
  const removals = new Map<string, () => void>();
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (...args: Parameters<typeof rm>) => {
    rm(...args);
    if (typeof args[0] === 'string') {
      removals.get(args[0])?.();
      removals.delete(args[0]);
    }
  });
  void provider.promise.catch(() => {});
  t.after(async () => { acceptTurn.resolve(); await learn.retire(); });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly).learn;
  let beforeReply: (() => Promise<void>) | undefined;
  const proposalRequested = Promise.withResolvers<void>();
  const route = createHostIpcRoute({
    entries: HOST_IPC_FAMILIES.learn, bindings, instanceId, readOwnerStamp: () => owner, assertWritable: gate,
    captureReplyScope: createHostReplyScopes(assembly),
  });
  const routed = { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
    const pending = route.handle(request);
    if (request.channel === 'learn:get-proposal-diff') proposalRequested.resolve();
    const reply = await pending;
    if (request.channel === (options.replyChannel ?? 'learn:list-runs')) await beforeReply?.();
    return reply;
  } };
  const server = createHostServer({
    instanceId, token, probe: () => ({}), isOwnerReady: () => true, webAuth: createWebAuth(), events,
    getAuthState: () => owner, readSessionOwnerStamp: () => owner,
    requiresNativeOwnerEvent: createHostNativeOwnerEvents(),
    ipcRoute: routed,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  let status: number | undefined;
  const proxy = createHostIpcProxy({
    instanceId, token, baseUrl: url, readOwner: () => owner, applyAuthState() {},
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (String(input).includes(hostIpcPath('learn:'))) status = response.status;
      if (options.drop && String(input).endsWith(hostIpcPath(options.drop))) {
        await response.text();
        throw new TypeError('Fixture lost a response after commit');
      }
      return response;
    },
  });
  const invoke = <T = unknown>(name: string, ...args: unknown[]) =>
    proxy.invoke(findHostIpcEntry('learn:' + name)!, args) as Promise<T>;
  const history = ownerScopedPath(profile, ownerId, 'learn', 'runs.json');
  const seed = (...runs: LearnRunPublic[]) => {
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, JSON.stringify({ schemaVersion: 1, runs }));
  };
  const proposal = (runId: string, name: string) => {
    const dir = path.join(path.dirname(history), 'staging', runId, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Release checks.\n---\nVerify the build.\n`);
    return dir;
  };
  return {
    client, server, proposalRequested: proposalRequested.promise,
    whenRemoved(directory: string) {
      assert.ok(fs.existsSync(directory));
      assert.equal(removals.has(directory), false);
      const removed = Promise.withResolvers<void>();
      removals.set(directory, removed.resolve);
      return removed.promise;
    },
    root, home, raw, owner: () => owner, url, eventRuntime: events.replay({}).runtime, learn, observed, when, invoke, seed, proposal, history, fake,
    events, proxy,
    collectProfile: () => {
      const scope = captureHostLearnStorage(storageDeps, owner);
      assert.ok(scope);
      return createLearnPorts(ports, maker, scope, new AbortController().signal, quiet).collectProfile(null);
    },
    invokeFromDevice: (channel: string, args: unknown[], assertAuthorized?: () => void) =>
      invokeHostLearnFromDevice(routed, instanceId, owner, channel, args, assertAuthorized),
    status: () => status, creations: () => creations, provider: provider.promise,
    end: () => acceptTurn.resolve(), detach: () => proxy.invalidate(),
    setDrainGate(check: () => Promise<void>) { beforeDrain = check; },
    hold() { held = true; generation++; return learn.retire(); },
    release() { held = false; return learn.recover(); },
    setReady(value: boolean) { ready = value; },
    disable() { enabled = false; },
    switchOwner(dataOwnerId: string) {
      owner = { dataOwnerId, ownerGeneration: owner.ownerGeneration + 1, canEnterApp: true };
      database = { client, userId: dataOwnerId, clientEpoch: database.clientEpoch + 1 };
      return learn.retire();
    },
    pauseReply() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeReply = () => { entered.resolve(); return release.promise; };
      t.after(() => release.resolve());
      return { reached: entered.promise, release: release.resolve };
    },
  };
}

const list = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.invoke<{ ready: boolean; runs: LearnRunPublic[] }>('list-runs');

test('Learn history is read-only during hold and cold recovery never dispatches interrupted work', async t => {
  const f = await fixture(t);
  f.setReady(false);
  assert.deepEqual(await list(f), { ready: false, runs: [] });
  f.setReady(true);
  await f.hold();
  assert.deepEqual(await list(f), { ready: true, runs: [] });
  assert.equal(fs.existsSync(f.history), false);
  f.seed(seedRun('interrupted', 'distilling'));
  const filesBefore = fs.readdirSync(f.root, { recursive: true }).sort();
  const before = fs.readFileSync(f.history);
  assert.equal((await list(f)).runs[0]?.status, 'distilling');
  await assert.rejects(f.invoke('get-proposal-diff', { runId: 'interrupted' }), /PRECONDITION_FAILED/);
  await assert.rejects(f.invoke('start', { input: 'learn this', sourceKind: 'freetext' }), /PRECONDITION_FAILED/);
  assert.deepEqual(fs.readFileSync(f.history), before);
  assert.deepEqual(fs.readdirSync(f.root, { recursive: true }).sort(), filesBefore);
  assert.deepEqual(f.raw.prepare('SELECT * FROM sessions').all(), []);
  await f.release();
  assert.equal((await list(f)).runs[0]?.status, 'failed');
  assert.equal(f.creations(), 0);
});

test('Learn recovery keeps a running turn’s staging until a failed retirement drains on retry', async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'learn this', sourceKind: 'freetext', originSessionId: origin.id });
  const { cwd } = await f.provider;
  let attempts = 0;
  const second = Promise.withResolvers<void>();
  f.setDrainGate(async () => { if (++attempts === 2) second.resolve(); throw new Error('abort failed'); });
  t.after(() => f.setDrainGate(async () => {}));
  await f.hold();
  assert.equal(attempts, 1);
  await f.release();
  await second.promise;
  await assert.rejects(f.invoke('get-proposal-diff', { runId }), { code: 'PRECONDITION_FAILED' });
  assert.equal((await list(f)).runs[0]?.status, 'distilling');
  assert.ok(fs.existsSync(cwd));

  const drainStarted = Promise.withResolvers<void>();
  const confirmDrain = Promise.withResolvers<void>();
  t.after(() => confirmDrain.resolve());
  f.setDrainGate(() => { drainStarted.resolve(); return confirmDrain.promise; });
  const recovery = f.learn.recover();
  await drainStarted.promise;
  assert.ok(fs.existsSync(cwd));
  assert.equal((await list(f)).runs[0]?.status, 'distilling');
  const swept = f.whenRemoved(cwd);
  confirmDrain.resolve();
  await recovery;
  await swept;
  assert.equal((await list(f)).runs[0]?.status, 'failed');
  assert.equal(fs.existsSync(cwd), false);
  assert.equal(f.creations(), 1);
});

test('Learn cancel returns its durable receipt while turn drain still needs retry', async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'learn this', sourceKind: 'freetext', originSessionId: origin.id });
  const { cwd } = await f.provider;
  f.setDrainGate(async () => { throw new Error('abort failed'); });
  t.after(() => f.setDrainGate(async () => {}));
  assert.deepEqual(await f.invoke('cancel', { runId }), { ok: true });
  assert.equal((await list(f)).runs[0]?.status, 'cancelled');
  assert.ok(fs.existsSync(cwd));

  f.setDrainGate(async () => {});
  const swept = f.whenRemoved(cwd);
  await f.learn.recover();
  await swept;
  assert.equal((await list(f)).runs[0]?.status, 'cancelled');
  assert.equal(fs.existsSync(cwd), false);
});

test('Learn retirement waits for the original revision session to close before sweeping its working copy', async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'learn this', sourceKind: 'freetext', originSessionId: origin.id });
  await f.provider;
  const proposal = f.proposal(runId, 'workflow');
  f.end();
  await f.when('awaiting-review').promise;
  const run = (await list(f)).runs[0];
  assert.ok(run?.sessionId);
  const session = f.fake.getSession(run.sessionId);
  assert.ok(session);
  session.running = true;
  session.generation++;
  session.abort = async () => {};
  const workingCopy = path.join(path.dirname(proposal), 'revision-in-progress');
  fs.renameSync(proposal, workingCopy);

  const closeStarted = Promise.withResolvers<void>();
  const confirmClose = Promise.withResolvers<void>();
  t.after(() => confirmClose.resolve());
  let closeAttempts = 0;
  Object.assign(session, { async close() {
    closeAttempts++;
    if (closeAttempts === 1) throw new Error('close failed');
    closeStarted.resolve();
    await confirmClose.promise;
    session.running = false;
    session.emitStatus('closed');
  } });
  await f.hold();
  const recovery = f.release();
  await closeStarted.promise;
  assert.equal(f.fake.getSession(run.sessionId), session);
  assert.equal((await list(f)).runs[0]?.status, 'awaiting-review');
  assert.ok(fs.existsSync(path.join(workingCopy, 'SKILL.md')));
  const swept = f.whenRemoved(path.dirname(workingCopy));
  confirmClose.resolve();
  await recovery;
  await swept;
  assert.equal(f.fake.getSession(run.sessionId), null);
  assert.equal((await list(f)).runs[0]?.status, 'expired');
  assert.equal(fs.existsSync(workingCopy), false);
});

test('Learn retries a failed old-owner drain during recovery without reopening that owner', async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  await f.invoke('start', { input: 'learn this', sourceKind: 'freetext', originSessionId: origin.id });
  const { cwd } = await f.provider;
  let attempts = 0;
  f.setDrainGate(async () => { attempts++; throw new Error('abort failed'); });
  await f.switchOwner('fixture-b');
  assert.equal(attempts, 1);
  const original = fs.readFileSync(f.history);

  f.setDrainGate(async () => { attempts++; });
  await f.learn.recover();
  assert.equal(f.owner().dataOwnerId, 'fixture-b');
  assert.equal(attempts, 2);
  assert.deepEqual((await list(f)).runs, []);
  assert.deepEqual(fs.readFileSync(f.history), original);
  assert.ok(fs.existsSync(cwd));
  const swept = f.whenRemoved(cwd);
  await f.switchOwner(ownerId);
  await f.learn.recover();
  await swept;
  assert.equal(attempts, 2);
  assert.equal((await list(f)).runs[0]?.status, 'failed');
  assert.equal(fs.existsSync(cwd), false);
});

test('a hung Learn revision close isolates every entry without blocking owner boundaries or accumulating handlers', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'learn this', sourceKind: 'freetext', originSessionId: origin.id });
  await f.provider;
  const proposal = f.proposal(runId, 'workflow');
  f.end();
  await f.when('awaiting-review').promise;
  const run = (await list(f)).runs[0];
  assert.ok(run?.sessionId);
  const session = f.fake.getSession(run.sessionId);
  assert.ok(session);
  await session.send('Continue revision');
  const workingCopy = path.join(path.dirname(proposal), 'revision-in-progress');
  fs.renameSync(proposal, workingCopy);
  const skill = path.join(workingCopy, 'SKILL.md');
  const originalSkill = fs.readFileSync(skill);
  const originalHistory = fs.readFileSync(f.history);

  const retryStarted = Promise.withResolvers<void>();
  const confirmClose = Promise.withResolvers<void>();
  let attempts = 0;
  Object.assign(session, { async close() {
    if (++attempts === 1) throw new Error('close failed');
    retryStarted.resolve();
    await confirmClose.promise;
    session.running = false;
    session.emitStatus('closed');
  } });

  const failures: string[] = [];
  const pending: Promise<unknown>[] = [];
  async function bounded<T>(name: string, work: Promise<T> | undefined) {
    const expired = Symbol(name);
    const timer = new AbortController();
    try {
      const result = await Promise.race([work, delay(2_000, expired, { signal: timer.signal })]);
      if (result === expired) failures.push(name + ' waited for the old close');
      else return result;
    } finally { timer.abort(); }
  }
  async function enter(id: string) {
    await bounded('retire before ' + id, f.learn.retire());
    await bounded('pause before ' + id, f.server.pauseOwnerRequests());
    await bounded('switch to ' + id, f.switchOwner(id));
    f.server.resumeOwnerRequests();
  }
  const preserve = () => {
    assert.equal(session.running, true);
    assert.deepEqual(fs.readFileSync(skill), originalSkill);
    assert.deepEqual(fs.readFileSync(f.history), originalHistory);
  };
  try {
    await enter('fixture-b');
    assert.equal(attempts, 1);
    await bounded('recover B', f.learn.recover());
    await bounded('start A retry', retryStarted.promise);
    assert.deepEqual((await list(f)).runs, []);

    const observed = new Map<Promise<unknown>, number>();
    const originalCatch = Promise.prototype.catch;
    const originalThen = Promise.prototype.then;
    const observe = (promise: Promise<unknown>, caller?: string) => {
      if (caller?.includes('learn-runtime.ts:')) observed.set(promise, (observed.get(promise) ?? 0) + 1);
    };
    try {
      Promise.prototype.catch = function (handler) {
        observe(this, new Error().stack?.split('\n')[2]);
        return originalCatch.call(this, handler);
      };
      Promise.prototype.then = function (fulfilled, rejected) {
        observe(this, new Error().stack?.split('\n')[2]);
        return Reflect.apply(originalThen, this, [fulfilled, rejected]);
      };
      for (let index = 0; index < 16; index++) await bounded('repeat recover B', f.learn.recover());
    } finally {
      Promise.prototype.catch = originalCatch;
      Promise.prototype.then = originalThen;
    }
    const maxHandlers = Math.max(0, ...observed.values());
    if (maxHandlers > 1) failures.push('one hung close received ' + maxHandlers + ' handlers during repeated recovery');
    await enter('fixture-c');
    await bounded('recover C', f.learn.recover());
    assert.deepEqual((await list(f)).runs, []);
    preserve();

    await enter(ownerId);
    const recovery = Promise.resolve(f.learn.recover());
    pending.push(recovery);
    const requests = [
      ['get-proposal-diff', { runId }], ['apply', { runId }], ['discard', { runId }], ['cancel', { runId }],
      ['start', { input: 'another Learn run', sourceKind: 'freetext', originSessionId: origin.id }],
    ] as const;
    const responses = requests.map(([name, args]) => {
      const response = f.invoke(name, args).then(() => 'accepted', error => error.code ?? 'unclassified');
      pending.push(response);
      return bounded(name, response).then(code => {
        if (code !== undefined && code !== 'PRECONDITION_FAILED') failures.push(name + ' returned ' + code);
      });
    });
    await bounded('proposal request reached the server', f.proposalRequested);
    const listed = await bounded('list-runs', list(f));
    assert.equal(listed?.runs[0]?.status, 'awaiting-review');

    const revisionQueue = createInputQueue({
      getMaker: () => f.fake, hub: f.events,
      isLearnRevisionIsolated: (id: string) => f.learn.isRevisionIsolated?.(id) ?? false,
    });
    const revision = Promise.resolve().then(() => revisionQueue.enqueue(session.id, {
      clientId: 'isolated-revision', text: 'Revise the proposal',
    })).then(() => 'accepted', error => error.code ?? 'unclassified');
    const revisionCode = await bounded('revision enqueue', revision);
    if (revisionCode !== 'PRECONDITION_FAILED') failures.push('revision returned ' + revisionCode);

    await Promise.all(responses);
    await bounded('recover reentered A', recovery);
    await bounded('retire reentered A', f.learn.retire());
    const pause = f.server.pauseOwnerRequests();
    pending.push(pause);
    await bounded('pauseOwnerRequests after reentry', pause);
    preserve();
    assert.equal(attempts, 2);
    const swept = f.whenRemoved(path.dirname(workingCopy));
    confirmClose.resolve();
    await Promise.allSettled(pending);
    f.server.resumeOwnerRequests();
    await f.learn.recover();
    await swept;
    assert.equal(f.fake.getSession(run.sessionId), null);
    assert.equal((await list(f)).runs[0]?.status, 'expired');
    assert.equal(fs.existsSync(workingCopy), false);
    await f.learn.recover();
    assert.equal(attempts, 2);
    t.diagnostic('maximum handlers added per promise during 16 recoveries: ' + maxHandlers + '; close attempts: ' + attempts);
    assert.deepEqual(failures, []);
  } finally {
    confirmClose.resolve();
  }
});

test('Learn discard returns its durable receipt when staging cleanup fails afterward', async t => {
  const f = await fixture(t);
  const runId = 'discard-cleanup-retry';
  const staging = path.dirname(f.proposal(runId, runId));
  f.seed({ ...seedRun(runId, 'awaiting-review'), skillName: runId });
  await f.learn.recover();
  let committed = false;
  let refusedCleanup = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === f.history) committed = true;
  });
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file: fs.PathLike, ...args: unknown[]) => {
    if (committed && !refusedCleanup && file === staging) {
      refusedCleanup = true;
      throw new Error('staging check failed');
    }
    return Reflect.apply(lstat, fs, [file, ...args]);
  });

  assert.deepEqual(await f.invoke('discard', { runId }), { ok: true });
  assert.equal((await list(f)).runs[0]?.status, 'discarded');
  assert.ok(refusedCleanup);
  assert.ok(fs.existsSync(staging));
  const swept = f.whenRemoved(staging);
  await f.learn.recover();
  await swept;
});

async function revisionFixture(t: TestContext, seedCompleted = false) {
  const f = await fixture(t);
  if (seedCompleted) f.seed({ ...seedRun('previously-applied', 'applied'), sessionId: 'finished-task' });
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'Learn the release workflow', sourceKind: 'freetext', originSessionId: origin.id });
  await f.provider;
  const working = f.proposal(runId, 'workflow');
  f.end();
  const run = await f.when('awaiting-review').promise;
  const session = f.fake.getSession(run.sessionId);
  assert.ok(session);
  await session.send('Revise the proposal');
  const closeStarted = Promise.withResolvers<void>();
  const closeAllowed = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const finishClose = () => {
    session.running = false;
    session.emitStatus('closed');
    closed.resolve();
  };
  t.after(() => closeAllowed.resolve());
  session.close = async () => {
    closeStarted.resolve();
    await closeAllowed.promise;
    finishClose();
  };
  return { f, runId, working, session, closeStarted, closeAllowed, closed, finishClose };
}

function revisionQueue(f: Awaited<ReturnType<typeof fixture>>, ports: Partial<Parameters<typeof createInputQueue>[0]> = {}) {
  return createInputQueue({
    getMaker: () => f.fake, hub: f.events,
    isLearnRevisionIsolated: (id: string) => f.learn.isRevisionIsolated(id),
    captureLearnRevisionInput: (id: string) => f.learn.captureRevisionInput?.(id),
    readSession: async (id: string) => ({ id, status: 'active', model: 'm', agentKind: 'claude-code', workingDir: f.root }),
    ...ports,
  });
}

test('a public Learn retry restarts a settled retirement without another lifecycle recovery', { timeout: 15_000 }, async t => {
  const { f, runId, session, working, finishClose } = await revisionFixture(t);
  const secondFailed = Promise.withResolvers<void>();
  const thirdStarted = Promise.withResolvers<void>();
  const thirdAllowed = Promise.withResolvers<void>();
  t.after(() => thirdAllowed.resolve());
  const originalDispose = LearnController.prototype.dispose;
  let attempts = 0;
  session.close = async () => {
    if (++attempts <= 2) throw new Error('temporarily unavailable');
    thirdStarted.resolve();
    await thirdAllowed.promise;
    finishClose();
  };
  t.mock.method(LearnController.prototype, 'dispose', async function (
    this: LearnController, options: Parameters<LearnController['dispose']>[0],
  ) {
    try { await originalDispose.call(this, options); }
    catch (error) {
      if (attempts === 2) secondFailed.resolve();
      throw error;
    }
  });
  const file = path.join(working, 'SKILL.md');
  const bytes = fs.readFileSync(file);
  const history = fs.readFileSync(f.history);
  await f.hold();
  await f.release();
  await secondFailed.promise;
  await assert.rejects(f.invoke('get-proposal-diff', { runId }), { code: 'PRECONDITION_FAILED' });
  assert.equal(attempts, 3, 'a request must start one new attempt after two failures');
  await thirdStarted.promise;
  await assert.rejects(f.invoke('get-proposal-diff', { runId }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readFileSync(f.history), history);
  assert.equal(attempts, 3);
  thirdAllowed.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(await f.invoke('get-proposal-diff', { runId }));
  assert.equal(attempts, 3);
});

test('only a revision actually waiting to close blocks input; completed and detached sessions do not', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t, true);
  const runtime = f.learn;
  await f.learn.retire();
  await closeStarted.promise;
  assert.equal(runtime.isRevisionIsolated(session.id), true);
  const queue = revisionQueue(f);
  for (const id of ['finished-task', 'another-task']) {
    queue.orcaCoordinator().setExecutionPaused(id, true);
    await queue.enqueue(id, { clientId: 'ordinary-follow-up', text: 'Continue the ordinary task' });
    assert.equal(queue.projection(id).pendingQueue[0]?.clientId, 'ordinary-follow-up');
  }
  assert.equal(runtime.isRevisionIsolated('finished-task'), false);
  await assert.rejects(queue.enqueue(session.id, { clientId: 'blocked', text: 'Continue revision' }), { code: 'PRECONDITION_FAILED' });
  closeAllowed.resolve();
});

test('a closed revision is removed synchronously from Learn retirement tracking', { timeout: 15_000 }, async t => {
  const { f, session, finishClose } = await revisionFixture(t);
  const ordinaryInput = f.learn.captureRevisionInput?.(session.id);
  finishClose();
  if (ordinaryInput) assert.throws(ordinaryInput, { code: 'PRECONDITION_FAILED' });
  let retirementCloses = 0;
  session.close = async () => { retirementCloses++; };
  await f.learn.retire();
  assert.equal(f.learn.isRevisionIsolated(session.id), false);
  assert.equal(retirementCloses, 0);
});

test('Device Link and the Learn tool share isolation without waiting for the old revision', { timeout: 15_000 }, async t => {
  const { f, runId, session, closeStarted, closeAllowed } = await revisionFixture(t);
  const origin = f.fake.getSession('origin');
  const request = { input: 'Learn again', sourceKind: 'freetext' as const, callerSessionId: origin.id };
  const context = { sessionId: origin.id, sessionInstanceId: origin.instanceId, agentKind: 'claude-code' as const, workingDir: f.root };
  try {
    await f.learn.retire();
    await closeStarted.promise;
    assert.equal((await f.invokeFromDevice('learn:list-runs', []) as { runs: LearnRunPublic[] }).runs[0]?.runId, runId);
    for (const name of ['get-proposal-diff', 'apply', 'discard', 'cancel']) {
      await assert.rejects(f.invokeFromDevice('learn:' + name, [{ runId }]), /PRECONDITION_FAILED/);
    }
    await assert.rejects(f.invokeFromDevice('learn:start', [{ input: 'Learn again', sourceKind: 'freetext' }]), /PRECONDITION_FAILED/);
    const result = await f.learn.tools.authorizeSkillLearning(request, context);
    assert.equal(!result.ok && result.errorCode, 'PRECONDITION_FAILED');
    const queue = revisionQueue(f);
    assert.throws(() => queue.send(session.id, 'Direct revision'), { code: 'PRECONDITION_FAILED' });
  } finally {
    closeAllowed.resolve();
  }
});

for (const sqlite of [false, true]) {
  test('steer rechecks after asynchronous preparation before ' + (sqlite ? 'SQLite' : 'queue persistence'),
    { timeout: 15_000 }, async t => {
      const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
      const reading = Promise.withResolvers<void>();
      const readAllowed = Promise.withResolvers<void>();
      const snapshots: string[] = [];
      if (sqlite) {
        setCurrentDbClient(f.client, ownerId);
        t.after(() => clearCurrentDbClient(f.client));
      }
      const queue = revisionQueue(f, {
        async readSession(id: string) {
          reading.resolve();
          await readAllowed.promise;
          return { id, status: 'active', model: 'm', agentKind: 'claude-code', workingDir: f.root };
        },
        persistQueueSnapshot: sqlite ? saveAgentInputQueueSnapshot : async (_id: string, rows: unknown) => {
          snapshots.push(JSON.stringify(rows));
        },
      });
      const clientId = 'steer-during-retirement';
      const sentBefore = session.sent.length;
      const steering = queue.steer(session.id, { clientId, text: 'Revise after isolation' })
        .then(() => 'accepted', (error: {code?: string}) => error.code);
      try {
        await reading.promise;
        await f.learn.retire();
        await closeStarted.promise;
        assert.equal(f.learn.isRevisionIsolated(session.id), true);
        readAllowed.resolve();
        assert.equal(await steering, 'PRECONDITION_FAILED');
        const rows = f.raw.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id=?').all(session.id);
        assert.doesNotMatch(JSON.stringify({ rows, snapshots, queue: queue.projection(session.id).pendingQueue }), new RegExp(clientId));
        assert.equal(session.sent.length, sentBefore);
      } finally {
        readAllowed.resolve();
        closeAllowed.resolve();
      }
    });
}

test('an isolated revision cannot replace an already durable queued input', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  const queue = revisionQueue(f, { persistQueueSnapshot: saveAgentInputQueueSnapshot });
  queue.orcaCoordinator().setExecutionPaused(session.id, true);
  await queue.enqueue(session.id, { clientId: 'original-revision', text: 'before edit' });
  const payload = () => f.raw.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id=?').get(session.id);
  const before = payload();
  assert.match(JSON.stringify(before), /before edit/);
  try {
    await f.learn.retire();
    await closeStarted.promise;
    await assert.rejects(queue.updateText(session.id, 'original-revision', 'replacement'), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(queue.updateContent(session.id, 'original-revision', { text: 'replacement' }), { code: 'PRECONDITION_FAILED' });
    assert.throws(() => queue.orcaCoordinator().enqueue(session.id, { clientId: 'late-internal-revision', text: 'late' }),
      { code: 'PRECONDITION_FAILED' });
    await assert.rejects(queue.orcaCoordinator().steerControlInput(session.id, { queuedClientId: 'original-revision' },
      { session, turnGeneration: session.getTurnGeneration() }), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(payload(), before);
  } finally {
    closeAllowed.resolve();
  }
});

test('queued revision dispatch rechecks isolation after asynchronous route preparation', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  session.running = false;
  const preparing = Promise.withResolvers<void>();
  const continueDispatch = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<string>();
  const sentBefore = session.sent.length;
  const queue = revisionQueue(f, {
    hub: { publish(event: { type: string; projection?: { error?: unknown } }) {
      if (event.type === 'input_projection' && event.projection?.error) {
        outcome.resolve(JSON.stringify(event.projection.error));
      }
    } },
    async readModelGroupAutoSwitchMode() {
      preparing.resolve();
      await continueDispatch.promise;
      return null;
    },
    async readSession(id: string) {
      if (f.learn.isRevisionIsolated(id)) {
        outcome.resolve('entered the turn executor after isolation');
        throw new Error('fixture refuses any late session restoration');
      }
      return { id, status: 'active', agentKind: 'claude-code', model: 'm', workingDir: f.root };
    },
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
  });
  const clientId = 'queued-revision-at-dispatch';
  try {
    await queue.enqueue(session.id, { clientId, text: 'Revise from the queue' });
    await preparing.promise;
    await f.learn.retire();
    await closeStarted.promise;
    continueDispatch.resolve();
    assert.match(await outcome.promise, /Previous Learn work has not drained/);
    assert.equal(session.sent.length, sentBefore);
    assert.deepEqual(f.raw.prepare('SELECT id FROM messages WHERE client_id=?').all(clientId), []);
  } finally {
    continueDispatch.resolve();
    closeAllowed.resolve();
  }
});

test('old revision is not swept by a different owner after close confirmation', { timeout: 15_000 }, async t => {
  const { f, session, working, closeStarted, closeAllowed, closed } = await revisionFixture(t);
  const renamed = path.join(path.dirname(working), 'unpublished-revision');
  fs.renameSync(working, renamed);
  const file = path.join(renamed, 'SKILL.md');
  const original = fs.readFileSync(file);
  const history = fs.readFileSync(f.history);
  await f.switchOwner('fixture-b');
  await f.learn.recover();
  await closeStarted.promise;
  await f.switchOwner(ownerId);
  await f.learn.recover();
  assert.equal(f.learn.isRevisionIsolated(session.id), true);
  await f.switchOwner('fixture-c');
  await f.learn.recover();
  closeAllowed.resolve();
  await closed.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(f.history), history);
  assert.deepEqual((await list(f)).runs, []);
  const swept = f.whenRemoved(path.dirname(renamed));
  await f.switchOwner(ownerId);
  await f.learn.recover();
  await swept;
  assert.equal((await list(f)).runs[0]?.status, 'expired');
  assert.equal(f.learn.isRevisionIsolated(session.id), false);
});

test('Learn finalizes a list reply against the owner generation after the handler resolves', async t => {
  const f = await fixture(t);
  f.seed(seedRun('private', 'failed'));
  const gate = f.pauseReply();
  const pending = list(f);
  await gate.reached;
  await f.switchOwner('fixture-b');
  await f.switchOwner(ownerId);
  gate.release();
  await assert.rejects(pending, /OWNER_CHANGED|owner_scope_changed/i);
  assert.equal(f.status(), 409);
});

test('Device Link finalizes a Learn list reply after the Host handler resolves', async t => {
  const f = await fixture(t);
  f.seed(seedRun('private', 'failed'));
  const gate = f.pauseReply();
  const pending = f.invokeFromDevice('learn:list-runs', []);
  await gate.reached;
  await f.switchOwner('fixture-b');
  await f.switchOwner(ownerId);
  gate.release();
  await assert.rejects(pending, /owner_scope_changed/i);
});

test('Learn serves review, install and discard through the same runtime and saves diff review silently', async t => {
  const f = await fixture(t);
  const applyDir = f.proposal('apply', 'fixture-apply');
  f.proposal('discard', 'fixture-discard');
  const fingerprint = computeProposalFingerprint((await collectLearnProposalFiles(applyDir)).files);
  f.seed(
    { ...seedRun('apply', 'awaiting-review'), skillName: 'fixture-apply', proposalFingerprint: fingerprint },
    { ...seedRun('discard', 'awaiting-review'), skillName: 'fixture-discard' },
  );
  const diff = await f.invoke<{ changes: { path: string }[] }>('get-proposal-diff', { runId: 'apply' });
  assert.deepEqual(diff.changes.map(value => value.path), ['SKILL.md']);
  assert.equal(f.observed.length, 0);
  const reviewed = (await list(f)).runs.find(run => run.runId === 'apply');
  assert.equal(reviewed?.reviewedProposalFingerprint, fingerprint);
  assert.equal(reviewed?.reviewTargetFingerprint, null);
  const applied = await f.invoke<{ absolutePath: string }>('apply', { runId: 'apply' });
  assert.equal(applied.absolutePath, path.join(f.home, '.agents', 'skills', 'fixture-apply'));
  assert.match(fs.readFileSync(path.join(applied.absolutePath, 'SKILL.md'), 'utf8'), /Release checks/);
  assert.deepEqual(await f.invoke('discard', { runId: 'discard' }), { ok: true });
  assert.deepEqual((await list(f)).runs.map(run => run.status).sort(), ['applied', 'discarded']);
});

test('an accepted Learn run reaches review after proxy detachment without automatically installing', async t => {
  const f = await fixture(t);
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  await assert.rejects(f.invoke('start', { input: 'bad', sourceKind: 'unknown' }), /INVALID_PARAMS/);
  assert.equal(f.creations(), 0);
  const { runId } = await f.invoke<{ runId: string }>('start',
    { input: 'Release workflow', sourceKind: 'freetext', originSessionId: origin.id });
  f.detach();
  await f.provider;
  assert.equal((await list(f)).runs[0]?.status, 'distilling');
  f.proposal(runId, 'workflow');
  f.end();
  assert.equal((await f.when('awaiting-review').promise).runId, runId);
  assert.equal((await list(f)).runs[0]?.status, 'awaiting-review');
  assert.equal(fs.existsSync(path.join(f.home, '.agents', 'skills', 'workflow')), false);
  f.disable();
  await assert.rejects(f.invoke('start', { input: 'Release workflow', sourceKind: 'freetext' }), /PERMISSION_DENIED/);
  assert.equal(f.creations(), 1);
});

test('an attested /learn grant is consumed once and its receipt cannot start a replaced task', async t => {
  const f = await fixture(t);
  const spawn = () => f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const origin = await spawn();
  f.raw.prepare(`INSERT INTO sessions(id, status, title, agent_kind, working_dir, created_at, updated_at)
    VALUES ('origin', 'active', 'Origin', 'cc', ?, 1, 1)`).run(f.root);
  const request = { callerSessionId: origin.id, input: 'release steps', sourceKind: 'freetext' as const };
  const { authorizeSkillLearning, skillLearning } = f.learn.tools;
  const context = { sessionId: origin.id, sessionInstanceId: origin.instanceId, agentKind: 'claude-code', workingDir: f.root };
  assert.equal((await authorizeSkillLearning(request, context)).ok, false);
  const grant = (id: string, sessionInstanceId: string) => f.raw.prepare(
    'INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, id, origin.id, 'user', JSON.stringify({ type: 'text', text: '/learn release steps' }),
    JSON.stringify({ cindyLearnInvocation: { version: 1, sessionInstanceId, resolvedSkillPath: '/fixture/learn/SKILL.md' } }),
    id === 'latest' ? 20 : 10);
  grant('first', origin.instanceId);
  const authorization = await authorizeSkillLearning(request, context);
  assert.equal(authorization.ok, true);
  const duplicate = await authorizeSkillLearning({ ...request }, context);
  assert.equal(!duplicate.ok && duplicate.errorCode, 'USER_REQUEST_REQUIRED');
  const replacement = await spawn();
  assert.equal(authorization.ok && (await skillLearning(request, authorization)).ok, false);
  assert.equal(f.creations(), 0);
  grant('latest', replacement.instanceId);
  const freshRequest = { ...request };
  const fresh = await authorizeSkillLearning(freshRequest, { ...context, sessionInstanceId: replacement.instanceId });
  assert.ok(fresh.ok);
  const started = await skillLearning(freshRequest, fresh);
  assert.ok(started.ok);
  await f.provider;
  await f.invoke('cancel', { runId: started.runId });
  assert.equal(f.creations(), 1);
});

test('Learn Device Link uses the same account routes and native-only replay hides old-owner events', async t => {
  const f = await fixture(t);
  f.seed(seedRun('waiting', 'collecting'));
  await f.learn.recover();
  assert.equal((await list(f)).runs[0]?.status, 'failed');
  assert.deepEqual(await f.invokeFromDevice('learn:list-runs', []), await list(f));
  await f.hold();
  await assert.rejects(f.invokeFromDevice('learn:start', [{ input: 'run', sourceKind: 'freetext' }]), /PRECONDITION_FAILED/);
  async function replay(native: boolean) {
    const stamp = f.owner();
    const response = await fetch(f.url + '/events?protocol=2&since=0&runtime=' + encodeURIComponent(f.eventRuntime), { headers: {
      authorization: 'Bearer ' + token,
      ...(native && {
        'x-cindy-host-instance': instanceId,
        'x-cindy-host-owner': stamp.dataOwnerId,
        'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
      }),
    } });
    const stream = response.body!.getReader();
    const decoder = new TextDecoder();
    let data = '';
    try {
      while (!data.includes('"phase":"ready"')) {
        const chunk = await stream.read();
        assert.equal(chunk.done, false);
        data += decoder.decode(chunk.value, { stream: true });
      }
      return data;
    } finally { await stream.cancel(); }
  }
  assert.match(await replay(true), /"channel":"learn:event"/);
  assert.doesNotMatch(await replay(false), /"channel":"learn:event"|Release workflow/);
  await f.switchOwner('fixture-b');
  await f.switchOwner(ownerId);
  assert.doesNotMatch(await replay(true), /"channel":"learn:event"|Release workflow/);
});

test('Learn evidence honors pending, disabled, and enabled effective Maker Memory', async t => {
  const f = await fixture(t);
  const ownerRoot = path.dirname(path.dirname(f.history));
  const shard = path.join(ownerRoot, 'maker-memory', 'scratch', 'user_release.md');
  fs.mkdirSync(path.dirname(shard), { recursive: true });
  fs.writeFileSync(shard, 'Always check the synthetic release checklist.');
  const settings = path.join(ownerRoot, 'memory-settings.json');
  assert.equal(readHostMemorySettings(ownerRoot, ownerId)?.legacyMigrationPending, true);
  assert.equal((await f.collectProfile()).used, false);
  const setMaker = (maker: boolean) => fs.writeFileSync(settings, JSON.stringify({
    legacyMakerMigrationOwner: path.basename(ownerRoot), maker,
  }));
  setMaker(false);
  assert.equal((await f.collectProfile()).used, false);
  setMaker(true);
  assert.equal((await f.collectProfile()).used, true);
});

test('an unpinned desktop receives native Learn events on initial attachment and reconnect', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  function cycle() {
    return { connected: Promise.withResolvers<void>(), sentinel: Promise.withResolvers<void>(), channels: [] as string[] };
  }
  f.proposal('before-reconnect', 'before-reconnect');
  f.proposal('after-reconnect', 'after-reconnect');
  f.seed(...['before-reconnect', 'after-reconnect'].map(id => ({
    ...seedRun(id, 'awaiting-review'), skillName: id,
  })));
  let current = cycle();
  const stop = startHostEventBridge({
    baseUrl: f.url, token, owner: f.owner, broadcast() {},
    onConnectionState: state => { if (state.status === 'connected') current.connected.resolve(); },
    onPluginPush(channel) {
      current.channels.push(channel);
      if (channel === 'fixture:sentinel') current.sentinel.resolve();
    },
  });
  t.after(stop);
  const publish = async (runId: string) => {
    await current.connected.promise;
    await f.invoke('discard', { runId });
    f.events.publish({ type: 'plugin_push', channel: 'fixture:sentinel', payload: {} });
    await current.sentinel.promise;
    assert.deepEqual(current.channels, ['learn:event', 'fixture:sentinel']);
  };
  await publish('before-reconnect');
  current = cycle();
  stop.reconnect();
  await publish('after-reconnect');
});

test('Learn push follows embedded fan-out for same-owner trusted windows', () => {
  const activeOwner = { dataOwnerId: ownerId, ownerGeneration: 5 };
  const delivered: unknown[] = [];
  const windows = [
    { trusted: true, visible: true, subscribed: true },
    { trusted: true, visible: false, subscribed: false },
    { trusted: false, visible: true, subscribed: true },
  ].map(window => ({
    ...window, webContents: { send: (...args: unknown[]) => delivered.push([window.visible, ...args]) },
  }));
  const push = { channel: 'learn:event', payload: { type: 'state-changed' }, windows,
    isTrusted: (window: typeof windows[number]) => window.trusted, activeOwner, boundaryPending: false };
  assert.equal(deliverHostPluginPush({ ...push, ownerStamp: { ...activeOwner, ownerGeneration: 4 } }), 0);
  assert.equal(deliverHostPluginPush({ ...push, ownerStamp: activeOwner }), 2);
  assert.deepEqual(delivered, [[true, push.channel, push.payload], [false, push.channel, push.payload]]);
});

test('revoked Device Link apply queued behind the review registry lock cannot install', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const skillName = 'revoked-apply';
  const proposal = f.proposal(skillName, skillName);
  const fingerprint = computeProposalFingerprint((await collectLearnProposalFiles(proposal)).files);
  f.seed({ ...seedRun(skillName, 'awaiting-review'), skillName, proposalFingerprint: fingerprint });
  await f.invoke('get-proposal-diff', { runId: skillName });
  const before = fs.readFileSync(f.history);
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocker = withSkillRegistryLock(skillName, async () => { locked.resolve(); await release.promise; });
  t.after(() => release.resolve());
  await locked.promise;
  const prepared = Promise.withResolvers<void>();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to).includes('install-switches')) prepared.resolve();
  });
  let authorized = true;
  const apply = f.invokeFromDevice('learn:apply', [{ runId: skillName }], () => {
    if (!authorized) throwIpcError('PERMISSION_DENIED', 'Fixture device authorization changed');
  });
  const result = assert.rejects(apply, /PERMISSION_DENIED/);
  void result.catch(() => undefined);
  try {
    await Promise.race([prepared.promise, apply]);
    authorized = false;
  } finally {
    release.resolve();
    await blocker;
  }
  await result;
  assert.deepEqual(fs.readFileSync(f.history), before);
  assert.ok(fs.existsSync(path.join(proposal, 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(f.home, '.agents', 'skills', skillName)), false);
});

test('a lost HTTP discard receipt reports RESULT_UNKNOWN and history confirms the write', async t => {
  const f = await fixture(t, { drop: 'learn:discard' });
  f.proposal('lost-discard', 'lost-discard');
  f.seed({ ...seedRun('lost-discard', 'awaiting-review'), skillName: 'lost-discard' });
  await assert.rejects(f.invoke('discard', { runId: 'lost-discard' }), { code: 'RESULT_UNKNOWN' });
  assert.equal((await list(f)).runs[0]?.status, 'discarded');
});

test('closing the caller document after start acceptance reports RESULT_UNKNOWN and the run continues', { timeout: 15_000 }, async t => {
  const f = await fixture(t, { replyChannel: 'learn:start' });
  const origin = await f.fake.createSession({ id: 'origin', agentKind: 'claude-code', workingDir: f.root });
  const document = new AbortController();
  const reply = f.pauseReply();
  const pending = f.proxy.invoke(findHostIpcEntry('learn:start')!, [
    { input: 'Release workflow', sourceKind: 'freetext', originSessionId: origin.id },
  ], { id: 'learn-fixture-document', signal: document.signal });
  const rejected = assert.rejects(pending, { code: 'RESULT_UNKNOWN' });
  void rejected.catch(() => undefined);
  await reply.reached;
  document.abort();
  await rejected;
  reply.release();
  await f.provider;
  const { runs } = await list(f);
  assert.equal(runs.length, 1);
  f.proposal(runs[0].runId, 'workflow');
  f.end();
  assert.equal((await f.when('awaiting-review').promise).runId, runs[0].runId);
  assert.equal(f.creations(), 1);
});

test('a same-owner hold after the durable install keeps the applied receipt', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const skillName = 'hold-after-install';
  const proposal = f.proposal(skillName, skillName);
  const legacy = path.join(f.home, '.claude', 'skills', skillName);
  fs.mkdirSync(legacy, { recursive: true });
  const original = 'Original Claude Skill';
  fs.writeFileSync(path.join(legacy, 'SKILL.md'), original);
  const fingerprint = computeProposalFingerprint((await collectLearnProposalFiles(proposal)).files);
  f.seed({ ...seedRun(skillName, 'awaiting-review'), skillName, proposalFingerprint: fingerprint });
  await f.invoke('get-proposal-diff', { runId: skillName });
  const holdStarted = Promise.withResolvers<void>();
  let heldOnce = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (!heldOnce && String(to).includes('install-switches') && String(to).endsWith('.json')
      && JSON.parse(fs.readFileSync(to, 'utf8')).entry) {
      heldOnce = true;
      queueMicrotask(() => { holdStarted.resolve(); void f.hold(); });
    }
  });
  const result = await f.invoke<{ absolutePath: string; replacedBackupPath?: string }>('apply', { runId: skillName });
  await holdStarted.promise;
  assert.equal(f.status(), 200);
  assert.match(fs.readFileSync(path.join(result.absolutePath, 'SKILL.md'), 'utf8'), /Release checks/);
  assert.equal(result.replacedBackupPath?.startsWith(path.join(path.dirname(f.history), 'backups') + path.sep), true);
  await f.release();
  assert.equal((await list(f)).runs[0]?.status, 'applied');
  assert.equal(fs.readFileSync(path.join(result.replacedBackupPath!, 'SKILL.md'), 'utf8'), original);
});

const queueFixtureItem = (clientId: string, workingDir: string) => ({
  clientId, text: 'before edit', persistedContent: 'before edit', model: 'm', effort: '', permissionMode: 'ask', workingDir,
  createOpts: { agentKind: 'claude-code' as const, model: 'm', workingDir },
  chatMessage: { clientId, role: 'user' as const, content: 'before edit', createdAt: new Date().toISOString() },
});

function queueSnapshotRows(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  return f.raw.prepare('SELECT * FROM agent_input_queue_snapshots WHERE session_id=?').all(id);
}

for (const source of ['session', 'plugin'] as const) {
  test('revision isolation fences session-control edits from ' + source, { timeout: 15_000 }, async t => {
    const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
    setCurrentDbClient(f.client, ownerId);
    t.after(() => clearCurrentDbClient(f.client));
    const queue = revisionQueue(f, { persistQueueSnapshot: saveAgentInputQueueSnapshot });
    const coordinator = queue.orcaCoordinator();
    coordinator.setExecutionPaused(session.id, true);
    await queue.ensureQueueRestored(session.id);
    for (const id of ['target', 'positive']) {
      coordinator.enqueue(session.id, { ...queueFixtureItem(id, f.root), ...(source === 'session'
        ? { origin: { kind: 'session', senderSessionId: 'origin', displayText: 'before edit' } } : {}) });
    }
    await queue.sessionControlCommand(session.id, () => {});
    const control = createHostSessionControl({ input: queue, getMaker: () => f.fake } as unknown as Parameters<typeof createHostSessionControl>[0]);
    const edit = (id: string, message: string) => control.updateQueuedMessage({
      targetSessionId: session.id, queuedMessageId: id, message,
      ...(source === 'plugin' ? { remotePluginCaller: { source: { pluginId: 'fixture' }, assertCurrent() {} } }
        : { callerSessionId: 'origin' }),
    });
    assert.equal((await edit('positive', 'permitted edit')).ok, true);
    const before = queueSnapshotRows(f, session.id);
    assert.match(JSON.stringify(before), /permitted edit/);
    const sentBefore = session.sent.length;
    try {
      await f.learn.retire();
      await closeStarted.promise;
      assert.equal(f.learn.isRevisionIsolated(session.id), true);
      const outcome = edit('target', 'must not persist');
      await assert.rejects(outcome, { code: 'PRECONDITION_FAILED' });
      assert.deepEqual(queueSnapshotRows(f, session.id), before);
      assert.equal(session.sent.length, sentBefore);
    } finally {
      closeAllowed.resolve();
    }
  });
}

test('revision isolation preserves the unsent record across a rejected retry', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  const clientId = 'retained-revision';
  const generation = 'original-unsent-generation';
  await saveAgentInputQueueSnapshot(session.id, [{ ...queueFixtureItem(clientId, f.root), unsentGeneration: generation }]);
  const queue = revisionQueue(f, { loadQueueSnapshot: loadAgentInputQueueSnapshotState, persistQueueSnapshot: saveAgentInputQueueSnapshot });
  queue.orcaCoordinator().setExecutionPaused(session.id, true);
  await queue.ensureQueueRestored(session.id);
  await queue.sessionControlCommand(session.id, () => {});
  const before = queueSnapshotRows(f, session.id);
  assert.match(JSON.stringify(before), /original-unsent-generation/);
  const sentBefore = session.sent.length;
  try {
    await f.learn.retire();
    await closeStarted.promise;
    const attempt = queue.remove(session.id, null, { unsentInput: { action: 'retry', clientId, generation } });
    await assert.rejects(attempt, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(queueSnapshotRows(f, session.id), before);
    assert.equal(queue.projection(session.id).unsentInputs?.[0]?.generation, generation);
    assert.equal(session.sent.length, sentBefore);
  } finally {
    closeAllowed.resolve();
  }
});

test('revision isolation checks the generation when a deferred snapshot reaches SQLite', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  const writing = Promise.withResolvers<void>();
  const resumeWrite = Promise.withResolvers<void>();
  let delayWrite = false;
  const queue = revisionQueue(f, {
    async persistQueueSnapshot(...args: Parameters<typeof saveAgentInputQueueSnapshot>) {
      if (delayWrite) {
        writing.resolve();
        await resumeWrite.promise;
      }
      return saveAgentInputQueueSnapshot(...args);
    },
  });
  queue.orcaCoordinator().setExecutionPaused(session.id, true);
  await queue.enqueue(session.id, queueFixtureItem('target', f.root));
  const before = queueSnapshotRows(f, session.id);
  assert.match(JSON.stringify(before), /before edit/);
  try {
    delayWrite = true;
    const edit = queue.updateText(session.id, 'target', 'delayed edit');
    void edit.catch(() => undefined);
    await writing.promise;
    await f.learn.retire();
    await closeStarted.promise;
    resumeWrite.resolve();
    await assert.rejects(edit, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(queueSnapshotRows(f, session.id), before);
  } finally {
    resumeWrite.resolve();
    closeAllowed.resolve();
  }
});

test('revision isolation drops screened input instead of calling the replacement session', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed, closed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  session.running = false;
  const screening = Promise.withResolvers<void>();
  const continueDispatch = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<string>();
  const createSession = f.fake.createSession.bind(f.fake);
  const plugins = {
    prepareRuntimeTurn() {}, prepareTaskPromptForSend() {}, composeRuntimeContext() {},
    async createSessionWithRuntimePlugins(...args: Parameters<typeof createSession>) {
      const replacement = await createSession(...args);
      const send = replacement.send.bind(replacement);
      replacement.send = async (...sendArgs: Parameters<typeof send>) => {
        outcome.resolve('called replacement Session.send');
        return send(...sendArgs);
      };
      return replacement;
    },
    async screenUserMessage() {
      screening.resolve();
      await continueDispatch.promise;
      return { action: 'allow' as const };
    },
  };
  const queue = revisionQueue(f, {
    hub: { publish(event: { type: string; projection?: { error?: string } }) {
      if (event.type === 'input_projection' && event.projection?.error) outcome.resolve(event.projection.error);
    } },
    admitLocalRoute: async () => {},
    getTaskRuntimePlugins: () => plugins,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
  });
  const clientId = 'screened-old-revision';
  const sentBefore = session.sent.length;
  try {
    await queue.enqueue(session.id, { clientId, text: 'Revise from the queue' });
    await screening.promise;
    await f.learn.retire();
    await closeStarted.promise;
    closeAllowed.resolve();
    await closed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.learn.isRevisionIsolated(session.id), false);
    continueDispatch.resolve();
    assert.match(await outcome.promise, /Learn revision session changed/);
    assert.equal(session.sent.length, sentBefore);
    assert.deepEqual(queue.projection(session.id).pendingQueue, []);
    assert.deepEqual(f.raw.prepare('SELECT id FROM messages WHERE client_id=?').all(clientId), []);
  } finally {
    continueDispatch.resolve();
    closeAllowed.resolve();
  }
});

test('revision isolation covers every exported input queue port', { timeout: 15_000 }, async t => {
  const { f, session, closeStarted, closeAllowed } = await revisionFixture(t);
  setCurrentDbClient(f.client, ownerId);
  t.after(() => clearCurrentDbClient(f.client));
  const id = session.id;
  const first = queueFixtureItem('first', f.root);
  const second = queueFixtureItem('second', f.root);
  const next = queueFixtureItem('next', f.root);
  const generation = 'retained-generation';
  const retained = { ...queueFixtureItem('retained', f.root), unsentGeneration: generation };
  await saveAgentInputQueueSnapshot(id, [first, second, retained]);
  const newQueue = () => revisionQueue(f, {
    loadQueueSnapshot: loadAgentInputQueueSnapshotState, persistQueueSnapshot: saveAgentInputQueueSnapshot,
  });
  type Queue = ReturnType<typeof newQueue>;
  const mutations: Record<string, (queue: Queue) => unknown> = {
    clearError: queue => queue.clearError(id),
    clearSession: queue => queue.clearSession(id),
    enqueue: queue => queue.enqueue(id, next),
    enqueueCompanion: queue => queue.enqueueCompanion(id, next, () => {}),
    enqueueFeishuCard: queue => queue.enqueueFeishuCard(id, next, () => {}),
    enqueueOrca: queue => queue.enqueueOrca(id, next, () => {}, () => {}),
    move: queue => queue.move(id, first.clientId, 1),
    refreshQueuedRoute: queue => queue.refreshQueuedRoute(id, { model: 'another-model' }),
    remove: async queue => {
      for (const action of ['retry', 'delete'] as const) {
        await Promise.resolve().then(() => queue.remove(id, null, { unsentInput: { action, clientId: retained.clientId, generation } }))
          .catch(() => undefined);
      }
      return queue.remove(id, first.clientId, { durableDelivery: true });
    },
    resume: queue => queue.resume(id),
    resumeRestoredQueueForStartup: queue => queue.resumeRestoredQueueForStartup(id),
    retryLastError: queue => queue.retryLastError(id),
    send: queue => queue.send(id, 'must not send', next.createOpts),
    sessionControlCommand: queue => queue.sessionControlCommand(id, () => queue.orcaCoordinator().updateText(id, first.clientId, 'control edit')),
    setEditLock: queue => queue.setEditLock(id, first.clientId, true),
    setExpanded: queue => queue.setExpanded(id, true),
    setHold: queue => queue.setHold(id, first.clientId),
    setInteractionLock: queue => queue.setInteractionLock(id, 'fixture', true),
    setWorktreeProvisioningLock: queue => queue.setWorktreeProvisioningLock(id, true),
    steer: queue => queue.steer(id, next),
    stop: queue => queue.stop(id, { keepQueue: false }),
    stopCompanion: queue => queue.stopCompanion(id, () => {}),
    updateContent: queue => queue.updateContent(id, first.clientId, { text: 'content edit' }),
    updateQueuedWorkingDir: queue => queue.updateQueuedWorkingDir(id, path.join(f.root, 'other')),
    updateText: queue => queue.updateText(id, first.clientId, 'text edit'),
    wakeSession: queue => queue.wakeSession(id, 'fixture'),
  };
  const nonInputPorts = {
    inspection: 'acceptedInputProvenance activeGroupInput activeInputClientIds assertOrcaDispatchAllowed assertRemoteInputControlBoundary canSettleTurnControls contextRecoveryRollover getHistoryToolName getProjection goalInputBlocked groupLaneAdmission hasPendingQueuedWork hasRunningTurns inputDelivery inputStatus isActiveInputAccountScoped isGroupInputLive isHeldForDesktop isLiveTurnRunning isTurnContinuationPending isTurnRecovering isTurnRunning isTurnSettling listRunningTurnSessionIds liveHistory profileHoldGeneration profileHoldReason profileRouteStartupSignal projection readAutoReviewHistory sessionDbAgentKind taskActionInput whenTurnErrorPersisted',
    lifecycle: 'beginStop closeRuntime dispose disposeSession drainHistories drainLearnTurn ensureQueueRestored flushQueueSnapshots holdForDesktop holdKnownTasks learnRevisionActive learnRevisionSettled noteContextRecoveryRebuilt rebuildCompanionContext releaseDesktopHold restoreOrcaReportQueue restoreSession retryTurnSettlement scanIdleRelease settleAndWake startIdleRelease stopGroupInput wireHostSession withTaskInputSuspended',
    executionControl: 'beginHostTurn beginImTurnUnderSendLock cancelUndispatchedHostTurn cancelUsageLimitWait capturePiSkillPreparation compactControl discardLearnRevision discardWorkingDirectoryRecovery dispatchGroup enqueueDurableWrite imBehindDurableWrites noteSilentStopUserSend onSilentStopSettled preparePiSkillRuntime recordRuntimeControlError rememberDirectWorkerInput setCurrentTurnNotification startPorts tagDirectWorkerCreateOpts wakePresetSilentTurnForInteraction withGoalTurn withLearnTurn',
    delegates: 'orcaCoordinator schedulerQueue sendAppMessage',
  };
  const excluded = new Set(Object.values(nonInputPorts).join(' ').split(' '));
  const exported = Object.keys(newQueue()).sort();
  assert.deepEqual(exported.filter(name => !excluded.has(name)), Object.keys(mutations).sort());
  const queues = new Map<string, Queue>();
  for (const name of exported.filter(name => !excluded.has(name))) {
    const queue = newQueue();
    queue.orcaCoordinator().setExecutionPaused(id, true);
    await queue.ensureQueueRestored(id);
    await queue.sessionControlCommand(id, () => {});
    queues.set(name, queue);
  }
  const readPersisted = () => ({ snapshot: queueSnapshotRows(f, id), messages: f.raw.prepare('SELECT * FROM messages WHERE session_id=?').all(id) });
  const sentBefore = session.sent.length;
  let sends = 0;
  const off = f.fake.onSent(() => sends++);
  try {
    await f.learn.retire();
    await closeStarted.promise;
    for (const [name, queue] of queues) {
      await t.test(name, { timeout: 2_000 }, async () => {
        const before = readPersisted();
        const outcome = await Promise.resolve().then(() => mutations[name](queue)).then(() => null, (error: unknown) => error);
        await queue.flushQueueSnapshots(id);
        assert.deepEqual(readPersisted(), before, String(outcome));
        assert.equal(sends, 0);
        assert.equal(session.sent.length, sentBefore);
      });
    }
  } finally {
    off();
    closeAllowed.resolve();
  }
});
