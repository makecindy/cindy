import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { serializeAuthSessionRecord, type AuthMembership } from '@cindy/auth-client';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { setSessionArchiveSyncRequester } from '../../../../desktop/src/main/localDb/sessionArchiveSync.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { acquireSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { iconDigest } from '../../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { closeWave4OwnerSlots, createWave4RuntimeOwners, type Wave4OwnerSources, type BatchTwoPorts } from './runtimeOwners.js';
import { createProductionOwnerPorts, type ProductionOwnerInputs } from './productionOwnerPorts.js';

const edit = 'local-db:messages:updateContent';
const restore = 'local-db:sessions:restore-if-archived';
const lifecycleKeys = ['local-db:sessions:discard-unused', 'local-db:sessions:patch-meta', 'local-db:sessions:project-archive'] as const;
function unexpected(): never { throw new Error('Unexpected operation'); }

let migrated: Buffer | undefined;

async function fixture(context: TestContext, legacy = false) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'o1-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const ownerId = 'record-owner';
  const state = { held: false, generation: 0, connected: true, afterCommit() {} };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const file = ownerDatabasePath(profile, ownerId);
  if (migrated) fs.writeFileSync(file, migrated);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = opened.db;
  migrated ??= raw.serialize();
  const client = createDbClientForHandle(opened);
  const member = client.withMemberDatabase!;
  client.withMemberDatabase = work => {
    const result = member(work);
    state.afterCommit();
    return result;
  };
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); raw.close(); });
  t.after(bindTaskRestoreRetention());
  const insert = raw.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,?,'desktop','project','cc',?,?)");
  for (const id of ['s', 'plain', 'unused', 'archived']) insert.run(id, id, root, root, id === 'archived' ? 'archived' : 'active', Date.now(), Date.now());
  const message = raw.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,agent_kind,created_at) VALUES(?,?,'m','user',?,?,'cc',?)");
  message.run('message-s', 's', JSON.stringify('original'), JSON.stringify({ parentUuid: 'parent-1' }), Date.now());
  message.run('message-plain', 'plain', JSON.stringify('original'), null, Date.now());
  raw.exec("CREATE TABLE test_writes(id TEXT, status TEXT); CREATE TRIGGER test_sessions_writes AFTER UPDATE ON sessions BEGIN INSERT INTO test_writes VALUES(NEW.id, NEW.status); END;");
  const accountDirectory = ownerScopedUserDataPath();
  fs.mkdirSync(accountDirectory, { recursive: true });
  const original = getCurrentDbClientSnapshot()!;
  const owner = getActiveDataOwnerPushStamp();
  const queue = { profileHoldGeneration: () => state.generation };
  const originalLease = legacy ? { ...gate.admission, assertDeliveryCurrent: undefined } : gate.admission;
  const live = { owner, queue, graph: {}, realm: 'global', database: original, originalLease };
  const documents = createRequestDocumentRegistry();
  const owners = createWave4RuntimeOwners({
    instanceId: 'host', profileDir: profile, admission: () => originalLease, ...queue,
    heldReason: () => state.held ? 'held' : null, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false, assertWritable: () => live.originalLease.assertCurrent(),
    maker: () => null, orca: () => null,
    captureDocument: (req, lease) => documents.capture(req, getActiveDataOwnerPushStamp, lease),
  });
  const events: Record<string, unknown>[] = [];
  const publish = (event: Record<string, unknown>) => events.push(event);
  const second: Pick<BatchTwoPorts, 'records' | 'publish' | 'captureDeviceAuthority'> = {
    records: { busy: () => false }, publish,
    captureDeviceAuthority(id, access, authorize) {
      if (id !== 'peer' || access !== 'read') return null;
      const check = () => { authorize(); assert.ok(state.connected); };
      return { check, assertDeliveryCurrent: check };
    },
  };
  const sources: Wave4OwnerSources = { current: () => state.connected, rotate: unexpected,
    im: { official: () => null }, batch: { realm: () => live.realm }, second: second as BatchTwoPorts };
  const start = async () => (await owners.beginStartup())(sources);
  await start();
  t.after(owners.retire);
  let syncs = 0;
  setSessionArchiveSyncRequester(() => { syncs++; });
  t.after(() => setSessionArchiveSyncRequester(null));
  const inputs: ProductionOwnerInputs = {
    ...live, current: () => live, registerWave4OwnerPorts: owners.registerOwnerPorts,
    recordEffects: { publish }, recordRecycle: createHostWorktreeLifecycle(profile).captureRecordRecycle,
    deviceHistoryQuery: owners.capture, onCompensationError: unexpected,
  };
  function request() {
    const controller = new AbortController();
    const checks: Array<() => boolean> = [];
    const req = {
      caller: 'local' as const, owner, signal: controller.signal, callerDocument: 'doc', nativeHostInstance: 'host',
      assertCallerAuthorized: () => controller.signal.throwIfAborted(), registerReplyCheck: check => checks.push(check),
      onReplyFinished: done => t.after(done),
    } satisfies HostIpcHandlerContext;
    documents.bindAuthenticatedRequest(req, { document: 'doc', owner, connection: Symbol(), signal: controller.signal });
    return { req, controller, checks };
  }
  const page = () => owners.capture(request().req)!;
  const apply = (key: string, ...args: unknown[]) => page().operation('records', key)!(args);
  const expected = { workspaceKind: 'project', workingDir: root, remoteHostId: null };
  return { root, profile, owners, inputs, sources, start, state, live, events, page, request, apply, expected, raw, gate,
    syncs: () => syncs, hold() { state.generation++; state.held = true; },
    reinstall: () => setCurrentDbClient(client, ownerId) };
}

test('partial lifecycle denies all three destructive operations but permits edit and restore', async t => {
  const f = await fixture(t);
  createProductionOwnerPorts(f.inputs);
  for (const key of lifecycleKeys) await assert.rejects(f.apply(key, 'unused'), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(f.raw.prepare('SELECT * FROM test_writes').all(), []);
  assert.ok(f.raw.prepare("SELECT id FROM sessions WHERE id='unused'").get());
  await f.apply(edit, 's', 'm', 'edited');
  assert.equal(f.raw.prepare("SELECT content FROM messages WHERE session_id='s'").pluck().get(), 'edited');
  assert.ok(await f.apply(restore, 'archived', f.expected));
  assert.equal(f.syncs(), 1);
  assert.deepEqual(f.events.map(e => e.type).sort(), ['session_changed', 'session_changed', 'subagent_runs_changed']);
});

test('device history remains independent of local effects and checks the captured peer on delivery', async t => {
  const f = await fixture(t);
  const handle = createProductionOwnerPorts({ ...f.inputs, recordEffects: undefined });
  await assert.rejects(f.apply(edit, 's', 'm', 'no'), /UNSUPPORTED_CAPABILITY/);
  const { req, checks } = f.request();
  const query = () => handle.dispatchHistoryQuery!(req, { tool: 'search_chat_history', args: { query: 'original', context_radius: 1 } });
  await assert.rejects(query);
  const run = (controllerDeviceId: string) => runDeviceLinkInvokeContext({ controllerDeviceId, channel: 'local-db:history:query' }, query);
  await assert.rejects(run('other'));
  assert.match(JSON.stringify(await run('peer')), /original/);
  assert.ok(checks.length && checks.every(check => check()));
  f.state.connected = false;
  assert.ok(checks.every(check => !check()));
});

test('hold before queued work prevents writes and hold after a commit delivers the one receipt', async t => {
  const f = await fixture(t);
  createProductionOwnerPorts(f.inputs);
  const release = await acquireSendToSessionLock('archived');
  const pending = f.apply(restore, 'archived', f.expected);
  f.hold();
  release();
  await assert.rejects(pending);
  assert.deepEqual(f.raw.prepare('SELECT * FROM test_writes').all(), []);
  f.state.held = false;
  const { req, checks, controller } = f.request();
  f.state.afterCommit = f.hold;
  assert.ok(await f.owners.capture(req)!.operation('records', restore)!(['archived', f.expected]));
  assert.ok(f.state.held && checks.length && checks.every(check => check()));
  assert.deepEqual(f.raw.prepare('SELECT status FROM test_writes').pluck().all(), ['active']);
  controller.abort();
  assert.ok(checks.every(check => !check()));
});

test('first capture seals registration even before an operation is selected', async t => {
  const f = await fixture(t);
  assert.ok(f.page());
  assert.throws(() => createProductionOwnerPorts(f.inputs), /PRECONDITION_FAILED/);
});

test('only one registration matches the original lease, owner and generation', async t => {
  const { inputs, sources } = await fixture(t);
  const { owner, originalLease, registerWave4OwnerPorts: register } = inputs;
  assert.throws(() => register(owner, { ...originalLease }, {}));
  assert.throws(() => register({ ...owner, dataOwnerId: 'other' }, originalLease, {}));
  assert.throws(() => register({ ...owner, ownerGeneration: owner.ownerGeneration + 1 }, originalLease, {}));
  sources.im.teammateInputs = () => null;
  assert.throws(() => register(owner, originalLease, { regional: {} as NonNullable<typeof inputs.regional> }));
  createProductionOwnerPorts(inputs);
  assert.throws(() => createProductionOwnerPorts(inputs), /PRECONDITION_FAILED/);
});

test('original graph, queue, realm, database and account remain pinned across captured requests', async t => {
  const f = await fixture(t);
  createProductionOwnerPorts(f.inputs);
  const scope = f.page().scope;
  for (const change of [{ graph: {} }, { queue: { ...f.live.queue } }, { realm: 'cn' },
    { originalLease: { ...f.live.originalLease } }, { owner: { ...f.live.owner, dataOwnerId: 'other' } },
    { owner: { ...f.live.owner, ownerGeneration: 22 } }]) {
    const previous = { ...f.live };
    Object.assign(f.live, change);
    assert.throws(scope.assertCurrent, /PRECONDITION_FAILED/);
    Object.assign(f.live, previous);
    scope.assertCurrent();
  }
  f.reinstall();
  assert.throws(scope.assertCurrent, /PRECONDITION_FAILED/);
});

test('retirement drains a queued restore, cancels the old scope and cannot close a replacement', async t => {
  const f = await fixture(t);
  const first = createProductionOwnerPorts(f.inputs);
  const window = f.page();
  const unlock = await acquireSendToSessionLock('archived');
  const pending = assert.rejects(window.operation('records', restore)!(['archived', f.expected]));
  await new Promise(resolve => setImmediate(resolve));
  let done = false;
  const drain = first.dispose().then(() => { done = true; });
  try {
    assert.equal(window.scope.signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
  } finally { unlock(); }
  await Promise.all([pending, drain]);
  assert.deepEqual(f.raw.prepare('SELECT * FROM test_writes').all(), []);
  await f.start();
  createProductionOwnerPorts(f.inputs);
  await first.dispose();
  assert.ok(await f.apply(restore, 'archived', f.expected));
  assert.throws(window.scope.assertCurrent);
});

test('the registered rewind object and recycle capture require independent concrete inputs', async t => {
  const f = await fixture(t);
  for (const available of [false, true]) {
    if (available) await f.start();
    const handle = createProductionOwnerPorts({
      ...f.inputs, onCompensationError: available ? unexpected : undefined,
      recordRecycle: available ? f.inputs.recordRecycle : undefined, deviceHistoryQuery: undefined,
      registerWave4OwnerPorts(owner, lease, ports) {
        assert.equal(ports.recordRecycle, available ? f.inputs.recordRecycle : undefined);
        if (available) assert.ok(typeof ports.restoreWorkspace === 'object' && typeof ports.restoreWorkspace.rewind === 'function');
        else assert.equal(ports.restoreWorkspace, undefined);
        assert.equal(ports.effects?.finish, undefined);
        assert.equal(ports.regional, undefined);
        assert.equal(ports.commitSignedOut, undefined);
        return f.owners.registerOwnerPorts(owner, lease, ports);
      },
    });
    assert.equal(handle.accountDeletionCommit, undefined);
    assert.equal(handle.dispatchHistoryQuery, undefined);
  }
});

test('icon requests share one owner partition and lose their original binding on restart', async t => {
  const f = await fixture(t);
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const png = Buffer.from('89504e470d0a1a0a121212', 'hex');
  let requests = 0;
  const cached = 'plugin-market:cached-server-icon';
  const payload = [{ sha256: iconDigest(png), variant: 'full', url: 'https://icons.test/icon.png', fetch: true }];
  let binding: Parameters<ProductionOwnerInputs['registerWave4OwnerPorts']>[2]['iconBinding'];
  createProductionOwnerPorts({
    ...f.inputs, iconPartition: { credentials, async outbound(url, _, check) {
      check();
      requests++;
      assert.equal(url, payload[0]!.url);
      return { response: new Response(png, { headers: { 'content-type': 'image/png' } }), async release() {} };
    } },
    registerWave4OwnerPorts(owner, lease, ports) {
      binding = ports.iconBinding;
      return f.owners.registerOwnerPorts(owner, lease, ports);
    },
  });
  const first = f.page();
  const run = first.operation('accountMarket', cached)!;
  assert.ok(binding);
  const closed = t.mock.method(binding as typeof binding & { close(): void }, 'close');
  if (process.platform === 'win32') {
    await assert.rejects(run(payload));
    assert.equal(requests, 0);
  } else {
    const result = 'data:image/png;base64,' + png.toString('base64');
    assert.equal(await run(payload), result);
    assert.equal(await f.page().operation('accountMarket', cached)!(payload), result);
    assert.equal(requests, 1);
  }
  await f.start();
  await assert.rejects(run(payload));
  assert.equal(closed.mock.callCount(), 1);
});

test('deletion is bound to the original generation and rejects after retirement', async t => {
  const f = await fixture(t);
  f.inputs.realm = f.live.realm = 'cn';
  const { dataOwnerId: id, ownerGeneration: epoch } = f.live.owner;
  const store = await createPreparedLinuxCredentialStore({ userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)) });
  assert.ok(id);
  const membership: AuthMembership = { id, passportId: 'passport', kind: 'personal', role: 'owner',
    displayName: 'test', email: null, orgId: null, orgName: null };
  const vault = emptyAuthAccountVault();
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  writePassportSessionToVaultCore(vault, { realm: 'cn', passportId: 'passport', accountRefreshToken: randomUUID(), memberships: [membership] });
  writeResourceSessionToVault(vault, pair, 'cn', 'passport', { markActive: true });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('cn', pair.refreshToken));
  const { req } = f.request();
  const doc = { owner: req.owner, signal: req.signal, document: 'doc', connection: Symbol() };
  const server = 'https://auth.example.invalid';
  fs.writeFileSync(path.join(f.root, 'endpoint.json'), JSON.stringify({ authApiBaseUrl: server }));
  let calls = 0;
  const challengeId = randomUUID();
  const deletion: NonNullable<ProductionOwnerInputs['accountDeletionCommit']> = {
    profileDir: f.profile, configDir: f.root, nativeInstance: 'host', buildRegion: 'cn', store,
    owner: () => ({ id, epoch, realm: 'cn', passportId: 'passport' }), registeredDocument: ctx => ctx.signal === req.signal ? doc : null,
    admission: () => f.live.originalLease, profileHoldGeneration: f.live.queue.profileHoldGeneration,
    assertWritable: () => f.live.originalLease.assertCurrent(), suspend: unexpected, deviceId: () => 'device',
    accessToken: () => pair.accessToken, withRefreshFlight: (_, run) => run(), logWarn: unexpected,
    async authFetch(url) {
      calls++;
      assert.equal(new URL(url).origin, server);
      return { ok: true, status: 200, json: async () => ({ challengeId, receiptToken: randomUUID(),
        channel: 'sms', maskedTarget: '***', expiresAt: '2099-01-01T00:00:00.000Z' }) };
    },
  };
  assert.throws(() => createProductionOwnerPorts({ ...f.inputs, accountDeletionCommit: {
    ...deletion, owner: () => ({ ...deletion.owner(), epoch: epoch + 1 }),
  } }), /PRECONDITION_FAILED/);
  const handle = createProductionOwnerPorts({ ...f.inputs, accountDeletionCommit: deletion });
  const coordinator = handle.accountDeletionCommit!;
  const original = deletion.admission;
  deletion.admission = () => ({ ...f.live.originalLease });
  await assert.rejects(coordinator.requestChallenge({ ...req }));
  deletion.admission = original;
  const pending = coordinator.requestChallenge(req);
  f.hold();
  f.state.held = false;
  await assert.rejects(pending);
  assert.equal(calls, 0);
  assert.partialDeepStrictEqual(await coordinator.requestChallenge(req), { value: { challengeId } });
  await f.start();
  await assert.rejects(coordinator.requestChallenge(f.request().req), /PRECONDITION_FAILED/);
  assert.equal(calls, 1);
});

test('delivery checks the actual lease and conservatively handles a legacy lease', async t => {
  const f = await fixture(t, true);
  createProductionOwnerPorts(f.inputs);
  const old = f.page().scope;
  f.hold();
  assert.throws(old.assertCurrent);
  f.state.held = false;
  old.assertCurrent();
  assert.throws(old.assertBeforeCommit);
  f.gate.release();
  assert.throws(old.assertCurrent);
});

test('localRooms passes through production owner registration and authoritative records.busy stays protected', async t => {
  const f = await fixture(t);
  let busyChecks = 0;
  f.sources.second!.records = { ...f.sources.second!.records, busy(id) { busyChecks++; return id === 'busy-id'; } };
  await f.start();
  const localRooms: NonNullable<ProductionOwnerInputs['localRooms']> = check => { check(); return unexpected(); };
  let forwarded: ProductionOwnerInputs['localRooms'];
  createProductionOwnerPorts({
    ...f.inputs,
    localRooms,
    recordLifecycle: {
      linkedCleanup: () => undefined,
      titleWritten() {},
      async closeShared(_id, check) { check(); },
      statusChanged(_row, _status, _preserve, check) { check(); },
      async finish(_id, _status, _summary, _children, check) { check(); },
    },
    registerWave4OwnerPorts(owner, lease, ports) {
      forwarded = ports.localRooms;
      const forged = { ...ports.effects, busy: () => assert.fail('extra busy must not override input.records.busy') } as typeof ports.effects;
      return f.owners.registerOwnerPorts(owner, lease, { ...ports, effects: forged });
    },
  });
  assert.equal(forwarded, localRooms);
  const now = Date.now();
  f.raw.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES('busy-id','busy',?,?,'active','desktop','project','cc',?,?)").run(f.root, f.root, now, now);
  const outcome = await f.apply('local-db:sessions:project-archive', { directory: f.root, action: 'archiveOnRemoval', operation: 'apply', sessionId: 'busy-id' });
  assert.ok(busyChecks > 0);
  assert.notEqual(outcome, 'updated');
  assert.equal(f.raw.prepare("SELECT status FROM sessions WHERE id='busy-id'").pluck().get(), 'active');
});

test('runtime retirement awaits and surfaces binding close failure through createWave4RuntimeOwners', async t => {
  const f = await fixture(t);
  let releaseBinding!: () => void;
  const gate = new Promise<void>(resolve => { releaseBinding = resolve; });
  let bindingClosed = false;
  f.owners.registerOwnerPorts(f.live.owner, f.live.originalLease, {
    binding: {
      assertCurrent() {},
      async close() {
        await gate;
        bindingClosed = true;
        throw new Error('binding-close-failed');
      },
    },
  });
  let settled = false;
  const retiring = f.owners.retire();
  void retiring.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  releaseBinding();
  await assert.rejects(retiring, /binding-close-failed/);
  assert.equal(bindingClosed, true);
  await f.start();
});

test('close awaits all five owner slots and isolates and surfaces failures from each slot', async () => {
  const names = ['binding', 'review', 'im', 'second', 'third'] as const;
  for (const failing of names) {
    for (const mode of ['reject', 'throw'] as const) {
      const started: string[] = [];
      const finished: string[] = [];
      let afterCalled = false;
      let releasePending!: () => void;
      const pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
      const makeStep = (name: typeof names[number]) => () => {
        started.push(name);
        if (name === failing) {
          const failure = new Error('close-failed:' + name + ':' + mode);
          if (mode === 'throw') throw failure;
          return Promise.reject(failure);
        }
        return pendingGate.then(() => { finished.push(name); });
      };
      const slot = {
        binding: { close: makeStep('binding') },
        review: { drain: makeStep('review') },
        im: { close: makeStep('im') },
        second: { close: makeStep('second') },
        third: { close: makeStep('third') },
      };
      let settled = false;
      const closing = closeWave4OwnerSlots(slot, [pendingGate], () => { afterCalled = true; });
      void closing.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(started, [...names]);
      assert.equal(settled, false);
      assert.equal(afterCalled, false);
      releasePending();
      await assert.rejects(closing, new RegExp('close-failed:' + failing + ':' + mode));
      assert.equal(afterCalled, true);
      assert.deepEqual(finished.sort(), names.filter(name => name !== failing).sort());
    }
  }
});
