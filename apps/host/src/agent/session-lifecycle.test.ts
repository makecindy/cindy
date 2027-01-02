import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, type BaseAgent, type Session } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { hostSessionRowPorts, makerSessionLifecycleFamily } from '../assembly/maker-session-lifecycle.js';
import { consumeHostReviewerStart, createHostRuntimeSession, createHostSessionUnderLock, type HostRuntimeSessionCreatePorts } from './create-runtime-session.js';
import { reconcilePrivateReview } from './private-review-run.js';
import type { ReviewStartReceipt } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';
import { createHostMessageStore } from '../message-store.js';
import { clearCurrentDbClient, setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { recentWorkdirs, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { ownerScopedUserDataPath, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureSidebarSettingsPlatform, loadSidebarSettingsSnapshot } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { createUserSession } from '../../../desktop/src/main/localDb/ipc/createUserSession.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { buildDialogueWorkspaceDir } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { HostTurnErrorReceipts } from './turn-error-receipts.js';
import { createHostEventPersistence } from './event-persistence.js';
import { createHostMakerLifecycleHooks } from './runtime.js';
import { createHostProviderExecutionCheck } from './send-preflight.js';

async function fixture(t: TestContext) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'host-create-receipt-'));
  const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  configureHostOwner({ userDataDir: profile, ownerId: owner.dataOwnerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: owner.dataOwnerId,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, owner.dataOwnerId);
  t.after(() => { clearCurrentDbClient(db); opened.db.close(); rmSync(profile, { recursive: true, force: true }); });
  setSessionOpeningModelAdmission(async body => body);
  const state = { holds: 0, spawns: 0, notifications: 0, starts: 0, failStart: false,
    beforeInsert() {}, beforeStart() {}, afterStart() {}, afterInsert() {} };
  const controller = new AbortController();
  const caller = { caller: 'local' as const, owner: { ...owner }, signal: controller.signal };
  const live = new Map<string, Session>();
  const maker: Pick<Maker, 'createSession' | 'closeSessionIfCurrent'> = {
    async createSession(opts, _signal, observer) {
      state.starts++;
      state.beforeStart();
      observer?.assertStartCurrent();
      if (state.failStart) throw new Error('engine offline');
      const existing = live.get(opts.id!);
      if (existing) return existing;
      const session = { id: opts.id, agentKind: opts.agentKind, workDir: opts.workingDir, capabilities: {} } as Session;
      live.set(session.id, session);
      observer?.onCreated?.(session);
      state.spawns++;
      state.afterStart();
      return session;
    },
    async closeSessionIfCurrent(session) {
      if (live.get(session.id) === session) live.delete(session.id);
      return 'closed';
    },
  };
  const receipts = new HostTurnErrorReceipts();
  const ports: HostRuntimeSessionCreatePorts = { ...hostSessionRowPorts(), getAgentGraph: () => ({ maker }),
    isPiSelectionInvalid: () => false, assertProviderExecutionSupported() {}, admitLocalRoute: async () => {},
    serverDeps: { async createSession(body, guard) {
      return createUserSession(body, { senderId: 0, userDataDir: profile,
        assertCurrent: guard?.assertCurrent, expectedWorkspaceKind: guard?.expectedWorkspaceKind,
        assertBeforeInsert() { state.beforeInsert(); guard?.beforeInsert(); },
        didInsert() { guard?.didInsert(); state.afterInsert(); },
        notifyPluginSessionCreated() { state.notifications++; },
      });
    } },
  };
  const ctx = testAssemblyContext({ localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.holds, assertWritable() {} },
    runtimeCreatePorts: () => ports, readHostErrorBinding: (id: string, instance: unknown) => receipts.read(live.get(id), instance),
  });
  const bindings = makerSessionLifecycleFamily.bind(ctx);
  const input = { id: 'task', agentKind: 'pi', model: 'fixture-model', workspaceKind: 'dialogue', intentStartedAt: 1700000000000 };
  const create = (extra = {}) => bindings['maker:create-session']([{ ...input, ...extra }], caller);
  const read = (instance?: string) => bindings['maker:persist-turn-error-deferred'](['task', { errorInstanceId: instance }]);
  const resolveKind = (directory: string) => bindings['maker:resolve-session-workspace-kind']([directory]);
  return { profile, state, controller, live, receipts, owner, ports, input, db, create, read, resolveKind };
}

test('Host create retries the committed row after engine failure and reply loss', async t => {
  const f = await fixture(t);
  f.state.failStart = true;
  await assert.rejects(f.create(), /engine offline/);
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 1);
  f.state.failStart = false;
  const first = await f.create();
  assert.deepEqual(await f.create(), first);
  assert.equal(f.state.spawns, 1);
  assert.equal(f.state.notifications, 1);
  const underLock = () => createHostSessionUnderLock(f.ports, f.input, f.input.id, { assertCurrent() {} });
  assert.equal((await withSendToSessionLock(f.input.id, underLock)).row, 'existing');
  await f.db.drizzle.update(sessions).set({ source: 'review' }).where(eq(sessions.id, f.input.id));
  await assert.rejects(f.create(), /different task/);
  assert.equal(f.state.starts, 4);
});

test('Host create reuses the first workspace placement after an engine failure or missing reply', async t => {
  const f = await fixture(t);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'experimental-directory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const request = { workingDir: directory, workspaceKind: undefined };
  f.state.failStart = true;
  await assert.rejects(f.create(request), /engine offline/);
  const [row] = await f.db.drizzle.select().from(sessions);
  assert.equal(row.workspaceKind, 'dialogue');
  f.state.failStart = false;
  const result = await f.create(request);
  assert.deepEqual(await f.create(request), result);
  assert.equal(f.state.spawns, 1);
  assert.equal(f.state.notifications, 1);
  await assert.rejects(f.create({ ...request, workspaceKind: 'project' }), /different task/);
  await assert.rejects(f.create({ ...request, id: 'changed-project', workspaceKind: 'project' }), /membership changed/);
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 1);
});

test('Host create classifies hand-entered paths like the original create and reuses their project row', async t => {
  const f = await fixture(t);
  const home = mkdtempSync(path.join(os.tmpdir(), 'experimental-home-'));
  const root = path.join(home, '已登记项目');
  mkdirSync(root);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await f.db.drizzle.insert(recentWorkdirs).values({ path: root, lastUsedAt: Date.now() });
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeKey];
  process.env[homeKey] = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previousHome;
  });
  const inputs = [
    [`~/${path.basename(root)}`, 'project'],
    [`${root}${path.sep}absent${path.sep}..`, 'project'],
    [`${root}${path.sep}`, 'project'],
    [path.basename(root), 'dialogue'],
  ] as const;
  for (const [index, [workingDir, expected]] of inputs.entries()) {
    const id = `intent-${index}`;
    const legacyId = `legacy-${index}`;
    await f.create({ id: legacyId, workingDir, workspaceKind: undefined, intentStartedAt: undefined });
    const workspaceKind = await f.resolveKind(workingDir);
    assert.equal(workspaceKind, expected, workingDir);
    const request = { id, workingDir, workspaceKind };
    const first = await f.create(request);
    assert.deepEqual(await f.create(request), first);
    const placement = (task: string) => f.db.drizzle.select({ workspaceKind: sessions.workspaceKind,
      projectDir: sessions.projectDir, workingDir: sessions.workingDir }).from(sessions).where(eq(sessions.id, task));
    const legacy = await placement(legacyId);
    assert.equal(legacy[0]?.projectDir, expected === 'project' ? root.split(path.sep).join('/') : null);
    assert.deepEqual(await placement(id), legacy);
  }
  assert.equal(f.state.notifications, inputs.length * 2);
  assert.equal(f.state.spawns, inputs.length * 2);
});

test('Host create releases the engine and leaves SDK identity untouched when admission expires during start', async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let closed = 0;
  const agent = { kind: 'pi', capabilities: {},
    async startSession() {
      started.resolve();
      await finish.promise;
      return { id: 'fixture-native', agentKind: 'pi', model: 'fixture-model', async close() { closed++; },
        async *events() {}, setInteractionResolver() {}, isTurnRunning: () => false };
    },
  } as unknown as BaseAgent;
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const maker = new Maker({ agents: { pi: agent }, storage: new OwnerSessionStorage({ db: () => f.db }), logger });
  f.ports.getAgentGraph = () => ({ maker, hasEngine: () => true });
  const creating = f.create();
  await started.promise;
  f.state.holds += 2;
  finish.resolve();
  await assert.rejects(creating, /ownership changed/);
  const rows = await f.db.drizzle.select().from(sessions);
  assert.deepEqual(rows.map(r => [r.id, r.sdkSessionId]), [[f.input.id, null]]);
  assert.equal(closed, 1);
  assert.equal(maker.getSession(f.input.id), undefined);
});

test('Host create checks full hold cycles and account changes at each write boundary', async t => {
  const f = await fixture(t);
  const dir = buildDialogueWorkspaceDir(f.input.id, f.input.intentStartedAt);
  f.state.beforeInsert = () => f.controller.abort(new Error('caller left'));
  await assert.rejects(f.create(), /caller left/);
  assert.equal(existsSync(dir), false);
  assert.equal(f.state.starts, 0);
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 0);
});

test('Host create preserves partial insert ownership and rejects a hold before spawn', async t => {
  const f = await fixture(t);
  const failed = new Error('lost insert reply');
  f.state.afterInsert = () => { throw failed; };
  await assert.rejects(createHostSessionUnderLock(f.ports, f.input, f.input.id, { assertCurrent() {} }),
    (e: Error & { row?: string }) => e.row === 'inserted' && e.cause === failed);
  f.state.beforeStart = () => { f.state.holds += 2; };
  await assert.rejects(f.create(), /ownership changed/);
  assert.equal(f.state.spawns, 0);
  f.state.beforeStart = () => {};
  f.state.afterStart = () => { f.owner.ownerGeneration += 2; };
  await assert.rejects(f.create(), /OWNER_CHANGED/);
  assert.equal(f.live.size, 0);
});

test('Host prepared dialogue inserts once without starting an engine', async t => {
  const f = await fixture(t);
  const result = await f.create({ deferRuntimeStart: true });
  assert.ok('session' in result && result.session?.id === f.input.id);
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.notifications, 1);
});

test('Host deferred error reads only the matching producer after the durable write', async t => {
  const f = await fixture(t);
  await f.create();
  const session = f.live.get('task')!;
  const writing = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  let writes = 0;
  const write = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const history = createHostEventPersistence({ isCurrent: () => true, publish() {}, onPersistenceError(error) { throw error; },
    bindErrorReceipt: (id, instance, persisted) => f.receipts.commit(f.live.get(id), instance, persisted),
    persistMessage: async (...args) => { writes++; writing.resolve(); await allow.promise; return write(...args); },
  });
  const first = f.receipts.observe(session);
  const message = 'same error';
  const a = history.onTurnErrorEvent('task', { message, errorInstanceId: first }, null);
  await writing.promise;
  const second = f.receipts.observe(session);
  assert.equal(f.read(second), null);
  allow.resolve();
  await history.drain();
  assert.equal(f.read(first), null);
  assert.equal(f.read(second), null);
  assert.equal(writes, 1);
  assert.equal(history.onTurnErrorEvent('task', { message, errorInstanceId: second }, null), a);
  assert.equal(f.read(second), null);
  const b = history.onTurnErrorEvent('task', { message, errorInstanceId: second }, { requestId: 'second-turn' });
  await history.drain();
  assert.ok(b && b !== a);
  assert.deepEqual([f.read(second), f.read(second), f.read()], [b, b, null]);
  assert.equal(writes, 2);
  f.live.delete('task');
  assert.equal(f.read(second), null);
});

test('Host workspace classification preserves the sidebar files for Desktop legacy migration', async t => {
  const f = await fixture(t);
  const root = path.join(f.profile, 'project');
  mkdirSync(root);
  await f.db.drizzle.insert(recentWorkdirs).values({ path: root, lastUsedAt: Date.now() });
  const key = `local:${root.split(path.sep).join('/')}`;
  const contents = Buffer.from(JSON.stringify({ hiddenProjectKeys: [key] }, null, 2) + '\n');
  const legacy = path.join(f.profile, 'sidebar-settings.json');
  const scoped = ownerScopedUserDataPath('sidebar-settings.json');
  writeFileSync(legacy, contents);
  assert.equal(await f.resolveKind(path.join(f.profile, 'unregistered')), 'dialogue');
  const error = await f.resolveKind(root).then(() => null, (reason: Error & { code?: string }) => reason);
  assert.equal(existsSync(scoped), false);
  assert.deepEqual(readFileSync(legacy), contents);
  assert.equal(error?.code, 'PRECONDITION_FAILED');
  let desktop = true;
  configureSidebarSettingsPlatform({
    legacyRoot: () => desktop ? f.profile : null, hasExclusiveSharedLegacyUserDataAccess: () => desktop,
    isLegacyOwnerNamespaceClaimOwnedBy: owner => desktop && owner === f.owner.dataOwnerId,
    isLegacyOwnerNamespaceClaimedByOtherOwner: () => false, broadcast() {}, refreshInputDeviceTaskSlots: async () => {},
  });
  t.after(() => { desktop = false; });
  assert.deepEqual(loadSidebarSettingsSnapshot().hiddenProjectKeys, [key]);
  desktop = false;
  assert.equal(await f.resolveKind(root), 'dialogue');
  assert.deepEqual(readFileSync(scoped), contents);
  assert.deepEqual(readFileSync(legacy), contents);
});

test('Host workspace classification uses empty local sidebar state without creating a file', async t => {
  const f = await fixture(t);
  const local = commitVolatileAppSession('local');
  setCurrentDbClient(f.db, local.dataOwnerId!);
  await f.db.drizzle.insert(recentWorkdirs).values({ path: f.profile, lastUsedAt: Date.now() });
  const scoped = ownerScopedUserDataPath('sidebar-settings.json');
  assert.equal(await f.resolveKind(f.profile), 'project');
  assert.equal(existsSync(scoped), false);
});

test('private reviewer creation distinguishes the four locked row outcomes and public creation rejects review options', async t => {
  const f = await fixture(t);
  const guard = { assertCurrent() {} };
  const review = { parentId: 'source', readPaths: [] };
  const create = (ports: HostRuntimeSessionCreatePorts) => withSendToSessionLock(f.input.id, () =>
    createHostSessionUnderLock(ports, { ...f.input, workingDir: f.profile }, f.input.id, guard, review));
  for (const forged of [{ source: 'review' }, { reviewMode: true }, { reviewReadPaths: [f.profile] }])
    await assert.rejects(f.create(forged), /private review/);
  const fault = new Error('controlled boundary');
  const rejected = (row: string) => (error: Error & { row?: string }) => error.row === row && error.cause === fault;
  await assert.rejects(create({ ...f.ports, readStoredSession: async () => { throw fault; } }), rejected('unknown'));
  await assert.rejects(create({ ...f.ports, admitLocalRoute: async () => { throw fault; } }), rejected('absent'));
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 0);
  f.state.afterInsert = () => { throw fault; };
  await assert.rejects(create(f.ports), rejected('inserted'));
  const before = await f.db.drizzle.select().from(sessions);
  await assert.rejects(create(f.ports), (error: Error & { row?: string }) => error.row === 'existing');
  assert.deepEqual(await f.db.drizzle.select().from(sessions), before);
  assert.equal(f.state.spawns, 0);
});

test('a private reviewer startup grant matches one local child row once', async t => {
  const f = await fixture(t);
  const graph = f.ports.getAgentGraph()!;
  const row = { source: 'review', parentSessionId: 'source', status: 'active' };
  const createSession: Maker['createSession'] = async (opts, ...rest) => {
    const consume = (facts: Parameters<typeof consumeHostReviewerStart>[2]) => consumeHostReviewerStart(f.input.id, opts, facts);
    assert.throws(() => consumeHostReviewerStart(f.input.id, JSON.parse(JSON.stringify(opts)), row), /UNSUPPORTED_CAPABILITY/);
    for (const change of [{ parentSessionId:'other' }, { status:'archived' }, { remoteHostId:'ssh' }, { agentDeviceId:'device' },
      { orcaRole:'worker' }, { orcaRemoteLead:'lead' }, { botId:'bot' }, { source:'cindy-make' }, { source:'cindy-make-merge' }])
      assert.throws(() => consume({ ...row, ...change }), /UNSUPPORTED_CAPABILITY/);
    assert.equal(consume(row), true);
    assert.throws(() => consume(row), /UNSUPPORTED_CAPABILITY/);
    return graph.maker.createSession(opts, ...rest);
  };
  await createHostSessionUnderLock({ ...f.ports, getAgentGraph: () => ({ maker:{ createSession } }) },
    { ...f.input, workingDir:f.profile }, f.input.id, { assertCurrent() {} }, { parentId:'source', readPaths:[] });
});

test('same-process account retirement requires proof the original instance has drained', async t => {
  const f = await fixture(t);
  await f.create({ deferRuntimeStart: true });
  const key = { ownerScope: f.owner.dataOwnerId, sourceSessionId: f.input.id, operationId: 'original' };
  const old = { instanceId: 'old', processId: process.pid };
  const receipt = await f.db.tx<ReviewStartReceipt>('reviewStart.receipt', { ...key, action: 'reserveNew',
    childId: 'child', owner: old, messageId: 'lease', createdAt: Date.now() });
  let drained = false;
  const ports = { processOwner: { instanceId: 'replacement', processId: process.pid },
    admission: { readOwnerStamp: () => f.owner, profileHoldGeneration: () => 0, assertWritable() {}, isOwnerBoundaryPending: () => false },
    userDataDir: f.profile, runtime: f.ports, currentSession: () => undefined, readResult: async () => '', drain: async () => {}, warn() {},
    isRetiredAndDrained: (id: string) => drained && id === old.instanceId };
  const reconcile = () => reconcilePrivateReview(ports, f.owner, key.sourceSessionId, key.operationId);
  assert.deepEqual(await reconcile(), receipt);
  drained = true;
  const final = await reconcile();
  assert.equal(final?.phase, 'interrupted');
  assert.equal(final?.holderToken, null);
  assert.equal(f.state.spawns, 0);
});

test('the child insert verifies the original token inside its SQLite transaction', async t => {
  const f = await fixture(t);
  await f.create({ deferRuntimeStart: true });
  const key = { ownerScope: f.owner.dataOwnerId, sourceSessionId: f.input.id, operationId: 'reserved' };
  const row = await f.db.tx<ReviewStartReceipt>('reviewStart.receipt', { ...key, action: 'reserveNew',
    owner: { instanceId: 'test', processId: process.pid }, childId: 'child', messageId: 'lease', createdAt: Date.now() });
  await f.db.tx('reviewStart.receipt', { ...key, action: 'createCard', token: row.originalToken, revision: row.revision,
    messageId: 'card', targetKind: 'task', agentKind: 'pi' });
  const insert = () => createUserSession({ id: 'child', workingDir: f.profile, agentKind: 'pi', model: 'fixture',
    workspaceKind: 'project' }, { review: { parentId: f.input.id, operationId: key.operationId, token: row.originalToken },
    userDataDir: f.profile, senderId: 0, notifyPluginSessionCreated() {} });
  await f.db.exec("UPDATE messages SET content='replacement' WHERE id='lease'");
  await assert.rejects(insert(), /reservation changed/);
  assert.deepEqual(await f.db.query("SELECT id FROM sessions WHERE id='child'"), []);
  await f.db.exec("UPDATE messages SET content=? WHERE id='lease'", [row.originalToken]);
  await insert();
  assert.deepEqual(await f.db.query("SELECT source,parent_session_id,permission_mode FROM sessions WHERE id='child'"),
    [{ source: 'review', parent_session_id: f.input.id, permission_mode: 'ask' }]);
});

test('Host create places a task on another computer or a shared model, and keeps that place when the create is repeated', async t => {
  for (const agentDeviceId of ['device-b', 'share:abc']) {
    const f = await fixture(t);
    const events: string[] = [];
    let access = true;
    f.ports.prepareDeviceAgentAccess = async id => {
      events.push('prepare:' + id);
      return () => { events.push('check'); if (!access) throw new Error('[PERMISSION_DENIED] access revoked'); };
    };
    f.ports.admitLocalRoute = async () => { events.push('local-route'); };
    f.ports.assertProviderExecutionSupported = (_id, _provider, _native, device) => { events.push(device ? 'group:' + device : 'local-provider'); };
    const request = { agentKind: 'codex', providerId: 'remote-provider', agentDeviceId, deferRuntimeStart: true };
    access = false;
    await assert.rejects(f.create(request), /access revoked/);
    assert.equal((await f.db.drizzle.select().from(sessions)).length, 0, agentDeviceId);
    access = true;
    events.length = 0;
    await f.create(request);
    const [row] = await f.db.drizzle.select().from(sessions);
    assert.deepEqual([row.agentDeviceId, row.providerId, row.agentKind], [agentDeviceId, 'remote-provider', 'codex']);
    await f.create(request);
    assert.equal((await f.db.drizzle.select().from(sessions)).length, 1);
    assert.deepEqual([...new Set(events)], ['group:' + agentDeviceId, 'prepare:' + agentDeviceId, 'check']);
    await assert.rejects(f.create({ ...request, agentDeviceId: 'device-c' }), /different task/);
  }
});

for (const agentDeviceId of ['device-b', 'share:abc']) {
  test(`a task in a provider group is not created or started on ${agentDeviceId}, and one outside it is`, async t => {
    const f = await fixture(t);
    const bound = new Set(['grouped']);
    const readProviderGroupBinding = (id: string) => bound.has(id) ? { providerId: 'group', memberKey: 'member', at: 1 } : null;
    const prepared: string[] = [];
    f.ports.prepareDeviceAgentAccess = async id => { prepared.push(id); return () => {}; };
    f.ports.assertProviderExecutionSupported = createHostProviderExecutionCheck({
      hostProviderBindings: { readProviderGroupBinding }, hostProviderGroups: { readProviderGroup: () => ({}) },
    });
    const request = { agentKind: 'codex', providerId: 'remote-provider', agentDeviceId, deferRuntimeStart: true };
    await assert.rejects(f.create({ ...request, id: 'grouped' }), /does not yet support provider groups/);
    assert.deepEqual([prepared, (await f.db.drizzle.select().from(sessions)).length], [[], 0]);
    await f.create({ ...request, id: 'ordinary' });
    assert.deepEqual([prepared, (await f.db.drizzle.select().from(sessions)).map(row => row.id)], [[agentDeviceId], ['ordinary']]);

    const starting: string[] = [];
    const reserved = new Set<string>();
    const hooks = (providerGroupDevices?: object) => createHostMakerLifecycleHooks(
      { prepareStartOptions: async (id: string) => { starting.push(id); } } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
      { deviceLink: () => null, readSessionForRun: async (id: string) => ({ id, source: 'desktop', agentDeviceId, status: 'active' }),
        readProviderGroupBinding, providerGroupDevices } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[1]);
    const start = (id: string, owner = hooks()) => owner!.prepareStartOptions!(id,
      { id, agentKind: 'codex', workingDir: f.profile, agentDeviceId } as Parameters<NonNullable<NonNullable<ReturnType<typeof hooks>>['prepareStartOptions']>>[1]);
    await assert.rejects(async () => start('grouped'), /does not yet support provider groups/);
    await start('ordinary');
    const groups = hooks({ admitsDevice: (id: string, device: string) => device === agentDeviceId && reserved.has(id) });
    await assert.rejects(async () => start('grouped', groups), /does not yet support provider groups/);
    reserved.add('grouped');
    await start('grouped', groups);
    assert.deepEqual(starting, ['ordinary', 'grouped']);
  });
}

test('Host create refuses plugin engines and SSH on a remote target before any task is written', async t => {
  const f = await fixture(t);
  f.ports.prepareDeviceAgentAccess = async () => assert.fail('no access is prepared for an unsupported target');
  await assert.rejects(f.create({ agentKind: 'acp', providerId: 'acp-plugin:sample:sample', agentDeviceId: 'device-b' }), /Remote target unavailable \(device\)/);
  await assert.rejects(f.create({ agentKind: 'codex', remoteHostId: 'ssh' }), /Remote target unavailable \(ssh\)/);
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 0);
  assert.equal(f.state.starts, 0);
});

test('createHostRuntimeSession reports whether the session row was newly inserted or reused and closes only the created runtime', async t => {
  const f = await fixture(t);
  const projectDir = path.join(f.profile, 'proj');
  mkdirSync(projectDir, { recursive: true });
  await f.db.drizzle.insert(recentWorkdirs).values({ path: projectDir, lastUsedAt: Date.now() });
  const outcomes: Array<{ created: boolean; closeCreatedRuntime?: () => Promise<void> }> = [];
  await createHostRuntimeSession(
    f.ports,
    { ...f.input, id: 'same-id-race', workspaceKind: 'project', workingDir: projectDir },
    { assertCurrent() {} },
    true,
    (outcome) => { outcomes.push(outcome); },
  );
  await createHostRuntimeSession(
    f.ports,
    { ...f.input, id: 'same-id-race', workspaceKind: 'project', workingDir: projectDir },
    { assertCurrent() {} },
    true,
    (outcome) => { outcomes.push(outcome); },
  );
  assert.deepEqual(outcomes.map(o => o.created), [true, false]);
  assert.equal(typeof outcomes[0]?.closeCreatedRuntime, 'function');
  assert.equal(outcomes[1]?.closeCreatedRuntime, undefined);
  assert.equal((await f.db.drizzle.select().from(sessions)).length, 1);

  const replacement = { id: 'same-id-race', agentKind: 'pi', workDir: projectDir, capabilities: {} } as Session;
  f.live.set('same-id-race', replacement);
  await outcomes[0]?.closeCreatedRuntime?.();
  assert.equal(f.live.get('same-id-race'), replacement);

  const createdRuntimeOutcomes: Array<{ created: boolean; closeCreatedRuntime?: () => Promise<void> }> = [];
  await createHostRuntimeSession(
    f.ports,
    { ...f.input, id: 'fresh-project-close', workspaceKind: 'project', workingDir: projectDir },
    { assertCurrent() {} },
    true,
    (outcome) => { createdRuntimeOutcomes.push(outcome); },
  );
  assert.equal(f.live.has('fresh-project-close'), true);
  await createdRuntimeOutcomes[0]?.closeCreatedRuntime?.();
  assert.equal(f.live.has('fresh-project-close'), false);
});
