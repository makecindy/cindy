import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { serializeAuthSessionRecord, type AuthMembership } from '@cindy/auth-client';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { setSessionArchiveSyncRequester } from '../../../desktop/src/main/localDb/sessionArchiveSync.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { bindTaskRestoreRetention } from '../agent/task-restore.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { iconDigest } from '../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { createRequestDocumentRegistry } from './request-document.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources, type BatchOnePorts, type BatchTwoPorts } from '../agent/wave4/runtimeOwners.js';
import { completeProductionOwnerStartup, startHostProductionOwner } from './production-owner-startup.js';
import { resolveSessionRecordFinalizationPorts } from '../agent/wave4/sessionRecordFinalizationCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { startHostSharedTasks } from './shared-tasks-stage5.js';
import { Session, type AgentSessionHandle, type Capabilities, type Logger } from '@cindy/maker-core';
import { createShadowSavepoint } from '../../../desktop/src/main/git-snapshot/gitSnapshotService.js';
import { prepareSessionRewindWorkspace } from '../../../desktop/src/main/maker-orchestration/sessionRewindWorkspaceCore.js';
import { gitExec } from '../../../desktop/src/main/worktree/gitExec.js';

type Startup = Parameters<typeof completeProductionOwnerStartup>[2];

const edit = 'local-db:messages:updateContent';
const restore = 'local-db:sessions:restore-if-archived';
const lifecycleKeys = ['local-db:sessions:discard-unused', 'local-db:sessions:patch-meta', 'local-db:sessions:project-archive'] as const;
function unexpected(): never { throw new Error('Unexpected operation'); }

let migrated: Buffer | undefined;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'o2-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const ownerId = 'record-owner';
  const state = { held: false, generation: 0, connected: true, deviceOnline: true, deviceWrite: false, afterCommit() {} };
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
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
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
  const originalLease = gate.admission;
  const live = { owner, queue, graph: {}, realm: 'cn', database: original, originalLease };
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
      if (id !== 'peer' || access !== 'read' && !state.deviceWrite) return null;
      const check = () => { authorize(); assert.ok(state.connected && state.deviceOnline); };
      return { check, assertDeliveryCurrent: check };
    },
  };
  const sources: Wave4OwnerSources = { current: () => state.connected, rotate: unexpected,
    im: { official: () => null }, batch: { realm: () => live.realm }, second: second as BatchTwoPorts };
  t.after(owners.retire);
  let syncs = 0;
  setSessionArchiveSyncRequester(() => { syncs++; });
  t.after(() => setSessionArchiveSyncRequester(null));
  const effects: string[] = [];
  const inputs: Startup = {
    ...live, current: () => state.connected ? live : null, registerWave4OwnerPorts: owners.registerOwnerPorts,
    worktrees: createHostWorktreeLifecycle(profile), captureWave4: owners.capture, onCompensationError: unexpected,
    assertWritable: () => originalLease.assertCurrent(),
    finalization: {
      orca: { endTeam: unexpected }, closeRuntime: unexpected,
      markManuallyRenamed: id => effects.push('title:' + id), pinned: id => effects.push('pinned:' + id),
      async drainHistories() { effects.push('drain'); }, async clearAttention(id) { effects.push('attention:' + id); },
      async softDelete(id, check) { check(); effects.push('deleted:' + id); },
    },
  };
  const start = async () => completeProductionOwnerStartup(await owners.beginStartup(), sources, inputs);
  const registration = { document: 'doc', owner, connection: Symbol(), signal: new AbortController().signal };
  function request() {
    const controller = new AbortController();
    const checks: Array<() => boolean> = [];
    const req = {
      caller: 'local' as const, owner, signal: controller.signal, callerDocument: 'doc', nativeHostInstance: 'host',
      assertCallerAuthorized: () => controller.signal.throwIfAborted(), registerReplyCheck: check => checks.push(check),
      onReplyFinished: done => t.after(done),
    } satisfies HostIpcHandlerContext;
    documents.bindAuthenticatedRequest(req, registration);
    return { req, controller, checks };
  }
  const page = () => owners.capture(request().req)!;
  const apply = (key: string, ...args: unknown[]) => page().operation('records', key)!(args);
  const expected = { workspaceKind: 'project', workingDir: root, remoteHostId: null };
  return { root, profile, client, ownerId, effects, owners, inputs, sources, start, state, live, events, page, request, apply, expected, raw, gate,
    syncs: () => syncs, hold() { state.generation++; state.held = true; },
    reinstall: () => setCurrentDbClient(client, ownerId) };
}

test('partial lifecycle denies all three destructive operations but permits edit and restore', async t => {
  const f = await fixture(t);
  await f.start();
  for (const key of lifecycleKeys) await assert.rejects(f.apply(key, 'unused'), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(f.raw.prepare('SELECT * FROM test_writes').all(), []);
  assert.ok(f.raw.prepare("SELECT id FROM sessions WHERE id='unused'").get());
  await f.apply(edit, 's', 'm', 'edited');
  assert.equal(f.raw.prepare("SELECT content FROM messages WHERE session_id='s'").pluck().get(), 'edited');
  const { req, checks, controller } = f.request();
  f.state.afterCommit = f.hold;
  assert.ok(await f.owners.capture(req)!.operation('records', restore)!(['archived', f.expected]));
  assert.ok(f.state.held && checks.length && checks.every(check => check()));
  controller.abort();
  assert.ok(checks.every(check => !check()));
  assert.equal(f.syncs(), 0);
  assert.deepEqual(f.events.map(e => e.type).sort(), ['session_changed', 'session_changed', 'subagent_runs_changed']);
});

test('device history uses the captured peer and expires on disconnect', async t => {
  const f = await fixture(t);
  const handle = await f.start();
  const { req, checks } = f.request();
  const query = () => handle.dispatchHistoryQuery!(req, { tool: 'search_chat_history', args: { query: 'original', context_radius: 1 } });
  await assert.rejects(query);
  const run = (controllerDeviceId: string) => runDeviceLinkInvokeContext({ controllerDeviceId, channel: 'local-db:history:query' }, query);
  await assert.rejects(run('other'));
  assert.match(JSON.stringify(await run('peer')), /original/);
  assert.ok(checks.length && checks.every(check => check()));
  f.state.connected = false;
  assert.ok(checks.every(check => !check()));
  f.state.connected = true;
  await f.start();
  await assert.rejects(run('peer'));
});

test('original shared runtime closes access and finalizes all record operations', async t => {
  const f = await fixture(t);
  const snapshots = [{ sharedTaskId: 'share', sessionId: 's', ownerAccountId: f.ownerId, hostDeviceId: 'device',
    status: 'active', revision: 1, title: 'Shared', guests: [] }];
  const closed: string[] = [];
  const shared = await startHostSharedTasks({
    profile: f.profile, owner: f.ownerId, deviceId: 'device', admission: f.live.originalLease, db: f.client,
    assertOwner() { assert.equal(getCurrentDbClientSnapshot()?.client, f.client); },
    settings: createDeviceLinkSettingsStore({ getUserDataDir: () => f.profile, preserveUnreadable: true, withAvailabilityPolicyMutation: async (_scope, run) => run() }),
    credentials: { encrypt: unexpected, decrypt: unexpected },
    network: { realm: 'global', serverRoot: 'https://fixture.invalid', member: () => null, service: () => null,
      allowLegacy: () => true, encryptedActive: () => false, app: 'cindy', displayName: () => 'Test',
      identityCard: unexpected, createWebSocket: unexpected, fetch: unexpected, async legacyRequest(url) {
        if (url.endsWith('/shared-tasks')) return { sharedTasks: snapshots };
        if (url.endsWith('/share')) return snapshots[0];
        if (url.endsWith('/share/close')) return { sharedTaskId: 'share', status: 'closed' };
        return unexpected();
      } },
    async connect(check) {
      check(f.ownerId, 'device', 'global');
      return { owner: f.ownerId, realm: 'global', generation: () => 1, deviceId: () => 'device', hasCapability: () => true,
        close: async () => {}, scoped: { open: unexpected, session: unexpected, close: unexpected } };
    },
    queue: () => undefined, interaction: () => undefined, revoke: id => closed.push(id), changed() {}, refreshFailed: unexpected,
  });
  try {
    fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
      version: 1, phase: 'stable', ownerId: f.ownerId, transitionId: 'record-test', updatedAt: Date.now(),
    }));
    f.inputs.sharedTasks = shared;
    const active = await f.start();
    const [discard, patch, archive] = lifecycleKeys;
    await f.apply(edit, 's', 'm', 'edited');
    assert.equal(f.raw.prepare("SELECT content FROM messages WHERE session_id='s'").pluck().get(), 'edited');
    assert.ok(await f.apply(restore, 'archived', f.expected));
    assert.equal(f.syncs(), 1);
    await f.apply(discard, 'unused');
    assert.ok(f.effects.includes('deleted:unused'));
    await f.apply(patch, 's', { title: 'new title', status: 'archived' });
    assert.ok(f.effects.includes('title:s'));
    assert.ok(closed.includes('share'));
    assert.equal(f.raw.prepare("SELECT terminal FROM shared_task_events WHERE shared_task_id='share' AND kind='local-close'").pluck().get(), 1);
    const action = { directory: f.root, operation: 'apply', action: 'archiveOnRemoval', sessionId: 'plain' };
    assert.equal(await f.apply(archive, action), 'updated');
    assert.equal(f.raw.prepare("SELECT status FROM sessions WHERE id='plain'").pluck().get(), 'archived');
    const old = f.page().operation('records', patch)!;
    await active.dispose();
    await assert.rejects(old(['s', { title: 'stale' }]));
  } finally { await shared.stop(); }
});

test('ownership is rechecked before attachment and first capture seals registration', async t => {
  const f = await fixture(t);
  const complete = await f.owners.beginStartup();
  f.hold();
  assert.throws(() => completeProductionOwnerStartup(complete, f.sources, f.inputs));
  assert.equal(f.owners.capture(f.request().req), null);
  f.state.held = false;
  const handle = completeProductionOwnerStartup(complete, f.sources, f.inputs);
  assert.throws(() => f.owners.registerOwnerPorts(f.live.owner, f.live.originalLease, {}));
  const run = f.page().operation('records', edit)!;
  f.reinstall();
  await assert.rejects(run(['s', 'm', 'stale']));
  await handle.dispose();
});

test('icon requests share one owner partition and lose their original binding on restart', async t => {
  const f = await fixture(t);
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const png = Buffer.from('89504e470d0a1a0a121212', 'hex');
  let requests = 0;
  const cached = 'plugin-market:cached-server-icon';
  const payload = [{ sha256: iconDigest(png), variant: 'full', url: 'https://icons.test/icon.png', fetch: true }];
  f.inputs.iconPartition = { credentials, async outbound(url, _, check) {
    check();
    requests++;
    assert.equal(url, payload[0]!.url);
    return { response: new Response(png, { headers: { 'content-type': 'image/png' } }), async release() {} };
  } };
  await f.start();
  const first = f.page();
  const run = first.operation('accountMarket', cached)!;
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
});

test('coordinated deletion settles the original vault synchronously and issues a single receipt', async t => {
  const f = await fixture(t);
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
  const server = 'https://auth.example.invalid';
  fs.writeFileSync(path.join(f.root, 'endpoint.json'), JSON.stringify({ authApiBaseUrl: server }));
  const steps: string[] = [];
  const expiresAt = '2099-01-01T00:00:00.000Z';
  f.inputs.accountDeletionCommit = {
    profileDir: f.profile, configDir: f.root, nativeInstance: 'host', buildRegion: 'cn', store,
    owner() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return { id: dataOwnerId, epoch: ownerGeneration, realm: 'cn', passportId: dataOwnerId && 'passport' };
    },
    admission: () => f.live.originalLease, profileHoldGeneration: f.live.queue.profileHoldGeneration,
    assertWritable: () => f.live.originalLease.assertCurrent(), deviceId: () => 'device',
    accessToken: () => pair.accessToken, withRefreshFlight: (_, run) => run(), logWarn: unexpected,
    suspend() {
      return { async drain(check) { check(); steps.push('drain'); }, detach() { steps.push('detach'); }, restore() { steps.push('restore'); } };
    },
    async authFetch(url) {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, server);
      if (pathname.endsWith('/challenge')) return { ok: true, status: 200, json: async () => ({
        challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt,
      }) };
      assert.ok(pathname.endsWith('/deletion/confirm'));
      steps.push('confirm');
      return { ok: true, status: 200, json: async () => ({ status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt }) };
    },
  };
  const first = f.request().req;
  const next = f.request().req;
  const handle = await f.start();
  const deletion = handle.accountDeletionCommit!;
  const challenge = await deletion.requestChallenge(first) as { value: { challengeId: string } };
  const { receipt } = await deletion.confirm(next, { challengeId: challenge.value.challengeId, code: '123456' });
  assert.deepEqual(steps, ['drain', 'confirm', 'detach']);
  assert.deepEqual(getActiveDataOwnerPushStamp(), { dataOwnerId: null, ownerGeneration: epoch + 1 });
  assert.equal(store.read(AUTH_SESSION_KEY), null);
  receipt!.activate(next)();
  assert.throws(() => receipt!.activate(next));
  await handle.dispose();
  await assert.rejects(deletion.requestChallenge(f.request().req));
});

async function rewindTask(f: Awaited<ReturnType<typeof fixture>>) {
  const repo = path.join(f.root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => gitExec(args, repo);
  await git('init');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'commit.gpgsign', 'false');
  const file = path.join(repo, 'note.txt');
  fs.writeFileSync(file, 'before');
  await git('add', '.');
  await git('commit', '-m', 'base');
  const sessionId = 'source', anchor = 'q';
  const { commit } = await createShadowSavepoint(repo, {
    sessionId, label: 'start', meta: { kind: 'turn-start', anchor },
  });
  assert.ok(commit);
  fs.writeFileSync(file, 'edited');
  await createShadowSavepoint(repo, {
    sessionId, label: 'edit', meta: { kind: 'after-edit', anchor, baselineCommit: commit },
  });
  f.raw.prepare("INSERT INTO sessions(id,title,working_dir,agent_kind,sdk_session_id,model,provider_id,created_at,updated_at) VALUES('source','Source',?,'codex','source-native','fixture-model','fixture-provider',1,1)").run(repo);
  f.raw.exec(`INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES
    ('q','q','source','user','"question"',1),('a','reply','source','assistant','"answer"',2)`);
  const calls: string[] = [];
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const native = {
    id: 'source-native', finalDispatchGuard: true, setInteractionResolver() {}, async close() {},
    async commitRewindFiles(_user: string, _prior: string, _options: unknown, dispatch: () => void) {
      assert.equal(fs.readFileSync(file, 'utf8'), 'before');
      dispatch();
      calls.push('native');
      return { sdkSessionId: 'source-native' };
    },
  } as unknown as AgentSessionHandle;
  const session = new Session({ id: 'source', agentKind: 'codex', workDir: repo, handle: native,
    capabilities: { rewind: { supported: true } } as Capabilities, logger, turnStallMs: 0 });
  const maker = { getSession: (id: string) => id === 'source' ? session : undefined };
  const engine: NonNullable<ReturnType<BatchTwoPorts['engine']>> = {
    getMaker: () => maker,
    assertWritable: () => f.live.originalLease.assertCurrent(),
    async drain() { calls.push('drain'); },
    async publish(_, ids, check) { check(); assert.deepEqual(ids, ['q', 'reply']); calls.push('publish'); },
  };
  f.sources.second!.engine = () => engine;
  const handle = await f.start();
  const { revision } = await prepareSessionRewindWorkspace({
    original: session, current: () => session, ownerRoot: ownerScopedUserDataPath(),
    targetMessageClientId: 'q', userMessages: () => [{ clientId: 'q', createdAt: 1 }], assertCurrent: f.live.originalLease.assertCurrent,
  });
  const rewound = () => f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get();
  return { file, calls, session, engine, native, handle, rewound, args: ['source', 'q', { allowFileRestore: true, workspaceRevision: revision }] as unknown[] };
}

test('workspace restoration runs through the registered engine and publishes committed ids once', async t => {
  const f = await fixture(t);
  const { calls, session, rewound, args } = await rewindTask(f);
  try {
    const run = () => f.page().operation('sessionHistory', 'maker:rewind:commit')!(args);
    const result = await run() as { id: string };
    assert.equal(result.id, 'source');
    assert.deepEqual(await run(), result);
    assert.ok(calls.indexOf('drain') >= 0 && calls.indexOf('drain') < calls.indexOf('native'));
    assert.equal(calls.filter(call => call === 'native').length, 1);
    assert.equal(calls.filter(call => call === 'publish').length, 1);
    assert.equal(rewound(), 2);
  } finally { await session.close(); }
});

test('a phone of the same account rewinds once with write access, and a guest, another device or a held profile cannot', async t => {
  const f = await fixture(t);
  const { file, calls, session, handle, rewound, args } = await rewindTask(f);
  const commit = 'maker:rewind:commit';
  const run = (source: object = {}, request = f.request()) => runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer', channel: commit, ...source }, () => handle.dispatchHistoryQuery!(request.req, args));
  try {
    f.state.deviceWrite = false;
    await assert.rejects(run());
    f.state.deviceWrite = true;
    for (const source of [{ controllerDeviceId: 'other' }, { channel: 'maker:navigate-session-tree' },
      { sharedTask: { sharedTaskId: 'share', sessionId: 'source' } }]) await assert.rejects(run(source), JSON.stringify(source));
    const busy = f.request();
    Object.defineProperty(session, 'isTurnRunning', { configurable: true, value: () => true });
    await assert.rejects(run({}, busy), { code: 'SESSION_RUNNING' });
    assert.ok(busy.checks.length && busy.checks.every(check => check()));
    Reflect.deleteProperty(session, 'isTurnRunning');
    const closed = f.request();
    closed.controller.abort();
    await assert.rejects(run({}, closed));
    assert.deepEqual([calls.filter(call => call !== 'drain'), rewound(), fs.readFileSync(file, 'utf8')], [[], 0, 'edited']);
    const request = f.request();
    const result = await run({}, request) as { id: string };
    assert.equal(result.id, 'source');
    assert.ok(request.checks.length && request.checks.every(check => check()));
    assert.deepEqual(await run(), result);
    assert.deepEqual([calls.filter(call => call !== 'drain'), rewound(), fs.readFileSync(file, 'utf8')], [['native', 'publish'], 2, 'before']);
    f.state.connected = false;
    assert.ok(request.checks.some(check => !check()));
    f.state.connected = true;
    f.hold();
    await assert.rejects(run());
  } finally { await session.close(); }
});

for (const moment of ['before any write', 'after restoring files', 'after the native rewind'] as const) {
  test('a phone that disconnects ' + moment + ' leaves the rewind either untouched or finished', async t => {
    const f = await fixture(t);
    const { file, calls, session, engine, native, handle, rewound, args } = await rewindTask(f);
    f.state.deviceWrite = true;
    const run = (request = f.request()) => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'maker:rewind:commit' },
      () => handle.dispatchHistoryQuery!(request.req, args));
    const lost = f.request();
    const disconnect = (at: typeof moment) => {
      if (at !== moment || lost.controller.signal.aborted) return;
      lost.controller.abort();
      f.state.deviceOnline = false;
    };
    const { drain } = engine;
    engine.drain = async (...input) => { await drain(...input); disconnect('before any write'); };
    const send = native.commitRewindFiles!;
    native.commitRewindFiles = async (...input) => {
      disconnect('after restoring files');
      const result = await send(...input);
      disconnect('after the native rewind');
      return result;
    };
    const seen = () => [calls.filter(call => call !== 'drain'), rewound(), fs.readFileSync(file, 'utf8')];
    try {
      await assert.rejects(run(lost));
      f.state.deviceOnline = true;
      assert.deepEqual(seen(), moment === 'before any write' ? [[], 0, 'edited'] : [['native', 'publish'], 2, 'before']);
      assert.equal((await run() as { id: string }).id, 'source');
      assert.deepEqual(seen(), [['native', 'publish'], 2, 'before']);
    } finally { await session.close(); }
  });
}

test('completeProductionOwnerStartup forwards localRooms alongside recordRecycle and recordFinalization', async t => {
  const f = await fixture(t);
  let forwardedLocalRooms: unknown;
  let forwardedRecycle: unknown;
  const localRooms: NonNullable<Parameters<typeof completeProductionOwnerStartup>[2]['localRooms']> = check => {
    check();
    return unexpected();
  };
  const register = f.inputs.registerWave4OwnerPorts;
  f.inputs.localRooms = localRooms;
  f.inputs.registerWave4OwnerPorts = (owner, lease, ports) => {
    forwardedLocalRooms = ports.localRooms;
    forwardedRecycle = ports.recordRecycle;
    return register(owner, lease, ports);
  };
  await f.start();
  assert.equal(forwardedLocalRooms, localRooms);
  assert.equal(forwardedRecycle, f.inputs.worktrees.captureRecordRecycle);
});

test('startHostProductionOwner handles missing startup state, encapsulates session teardown, and omits second deletion coordinator', async t => {
  const f = await fixture(t);
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const complete = await f.owners.beginStartup();
  let completed = 0;
  const fallback = startHostProductionOwner(sources => { completed++; complete(sources); }, f.sources, {
    ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: 'cn', fallbackRegion: () => 'global',
    startupLease: null, originalDatabase: f.live.database, originalGraph: f.live.graph,
    readCurrent: () => ({ graph: f.live.graph, lease: f.live.originalLease }),
    queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
    registerWave4OwnerPorts: f.inputs.registerWave4OwnerPorts, captureWave4: f.inputs.captureWave4,
    onCompensationError: unexpected, iconPartition: { credentials, outbound: unexpected },
    orca: { endTeam: unexpected }, drainHistories: async () => {}, closeRuntime: async () => {},
    disposeSession: async () => {}, clearSessionIntent() {}, pinned: () => false, markManuallyRenamed() {},
    acknowledgeSessionRead() {},
  });
  assert.equal(fallback, undefined);
  assert.equal(completed, 1);
  const finalizationGeneration = { owner: f.live.owner, database: f.live.database, originalLease: f.live.originalLease };
  assert.equal(resolveSessionRecordFinalizationPorts(finalizationGeneration), null);

  const snapshots = [{ sharedTaskId: 'share-start', sessionId: 'unused', ownerAccountId: f.ownerId, hostDeviceId: 'device',
    status: 'active', revision: 1, title: 'Shared', guests: [] }];
  const shared = await startHostSharedTasks({
    profile: f.profile, owner: f.ownerId, deviceId: 'device', admission: f.live.originalLease, db: f.client,
    assertOwner() { assert.equal(getCurrentDbClientSnapshot()?.client, f.client); },
    settings: createDeviceLinkSettingsStore({ getUserDataDir: () => f.profile, preserveUnreadable: true, withAvailabilityPolicyMutation: async (_scope, run) => run() }),
    credentials: { encrypt: unexpected, decrypt: unexpected },
    network: { realm: 'global', serverRoot: 'https://fixture.invalid', member: () => null, service: () => null,
      allowLegacy: () => true, encryptedActive: () => false, app: 'cindy', displayName: () => 'Test',
      identityCard: unexpected, createWebSocket: unexpected, fetch: unexpected, async legacyRequest(url) {
        if (url.endsWith('/shared-tasks')) return { sharedTasks: snapshots };
        if (url.endsWith('/share-start')) return snapshots[0];
        if (url.endsWith('/share-start/close')) return { sharedTaskId: 'share-start', status: 'closed' };
        return unexpected();
      } },
    async connect(check) {
      check(f.ownerId, 'device', 'global');
      return { owner: f.ownerId, realm: 'global', generation: () => 1, deviceId: () => 'device', hasCapability: () => true,
        close: async () => {}, scoped: { open: unexpected, session: unexpected, close: unexpected } };
    },
    queue: () => undefined, interaction: () => undefined, revoke() {}, changed() {}, refreshFailed: unexpected,
  });
  try {
    fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
      version: 1, phase: 'stable', ownerId: f.ownerId, transitionId: 'start-test', updatedAt: Date.now(),
    }));
    const steps: string[] = [];
    const localRooms: NonNullable<Parameters<typeof startHostProductionOwner>[2]['localRooms']> = check => {
      check();
      return unexpected();
    };
    let forwardedLocalRooms: unknown;
    const register = f.owners.registerOwnerPorts;
    let generationLive = true;
    const ownerOrca = { endTeam: unexpected };
    const handle = startHostProductionOwner(await f.owners.beginStartup(), f.sources, {
      ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: 'cn', fallbackRegion: () => 'global',
      startupLease: f.live.originalLease, originalDatabase: f.live.database, originalGraph: f.live.graph,
      readCurrent: () => ({ graph: f.live.graph, lease: generationLive ? f.live.originalLease : null }),
      queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
      registerWave4OwnerPorts(owner, lease, ports) {
        forwardedLocalRooms = ports.localRooms;
        return register(owner, lease, ports);
      },
      captureWave4: f.owners.capture, onCompensationError: unexpected,
      iconPartition: { credentials, outbound: unexpected },
      orca: ownerOrca,
      drainHistories: async () => { steps.push('drain'); },
      closeRuntime: async () => { steps.push('close'); },
      disposeSession: async (id, options) => { assert.equal(options.deleted, true); steps.push('dispose:' + id); },
      clearSessionIntent: id => { steps.push('intent:' + id); },
      pinned: id => { steps.push('pinned:' + id); return false; },
      markManuallyRenamed: id => { steps.push('title:' + id); },
      acknowledgeSessionRead: async (id, intent) => { steps.push(`ack:${id}:${intent}`); },
      localRooms, sharedTasks: shared,
    });
    assert.ok(handle);
    assert.equal(handle.accountDeletionCommit, undefined);
    assert.equal(forwardedLocalRooms, localRooms);
    await f.apply('local-db:sessions:discard-unused', 'unused');
    assert.ok(steps.includes('dispose:unused'));
    assert.ok(steps.includes('intent:unused'));
    const history = () => handle.dispatchHistoryQuery!(f.request().req, { tool: 'search_chat_history', args: { query: 'original', context_radius: 1 } });
    assert.match(JSON.stringify(await runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'local-db:history:query' }, history)), /original/);
    const generation = { owner: f.live.owner, database: f.live.database, originalLease: f.live.originalLease };
    const central = resolveSessionRecordFinalizationPorts(generation);
    assert.ok(central);
    assert.deepEqual([central.sharedTasks === shared, central.worktrees === f.inputs.worktrees, central.orca === ownerOrca],
      [true, true, true]);
    assert.equal(resolveSessionRecordFinalizationPorts(generation)?.clearSessionIntent, central.clearSessionIntent);
    for (const other of [
      { ...generation, owner: { ...generation.owner, dataOwnerId: 'other-owner' } },
      { ...generation, owner: { ...generation.owner, ownerGeneration: generation.owner.ownerGeneration + 1 } },
    ]) assert.equal(resolveSessionRecordFinalizationPorts(other), null);
    central.clearSessionIntent!('kept');
    await central.acknowledgeSessionRead!('kept', 'explicit');
    assert.deepEqual(steps.slice(-2), ['intent:kept', 'ack:kept:explicit']);
    generationLive = false;
    assert.equal(resolveSessionRecordFinalizationPorts(generation), null);
    assert.throws(() => central.clearSessionIntent!('retired'), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(Promise.resolve(central.acknowledgeSessionRead!('retired', 'explicit')), { code: 'PRECONDITION_FAILED' });
    assert.equal(steps.some(step => step.includes('retired')), false);
    generationLive = true;
    await handle.dispose();
  } finally { await shared.stop(); }
});

test('startHostProductionOwner coexists with D3 single-path deletion without dual state or swallowed receipt', async t => {
  const f = await fixture(t);
  const { dataOwnerId: id, ownerGeneration: epoch } = f.live.owner;
  assert.ok(id);
  const store = await createPreparedLinuxCredentialStore({ userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const membership: AuthMembership = { id, passportId: 'passport', kind: 'personal', role: 'owner',
    displayName: 'test', email: null, orgId: null, orgName: null };
  const vault = emptyAuthAccountVault();
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  writePassportSessionToVaultCore(vault, { realm: 'cn', passportId: 'passport', accountRefreshToken: randomUUID(), memberships: [membership] });
  writeResourceSessionToVault(vault, pair, 'cn', 'passport', { markActive: true });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('cn', pair.refreshToken));
  const server = 'https://auth.example.invalid';
  fs.writeFileSync(path.join(f.root, 'endpoint.json'), JSON.stringify({ authApiBaseUrl: server }));
  const expiresAt = '2099-01-01T00:00:00.000Z';
  const steps: string[] = [];
  let detaching = false;
  let ownersRef: ReturnType<typeof createWave4RuntimeOwners> | undefined;
  let confirmationsRef: ReturnType<typeof createHostConfirmations> | undefined;
  const owners = createWave4RuntimeOwners({
    instanceId: 'host', profileDir: f.profile, admission: () => f.live.originalLease,
    profileHoldGeneration: f.live.queue.profileHoldGeneration,
    heldReason: () => f.state.held ? 'held' : null, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false, assertWritable: () => f.live.originalLease.assertCurrent(),
    maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmationsRef?.captureDocument(req, getActiveDataOwnerPushStamp, lease) ?? null,
  });
  ownersRef = owners;
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current: () => f.state.connected,
    onRegistered(registration, endorsement) {
      owners.registerSessionWindow(registration, { role: endorsement.windowRole });
    },
  }));
  confirmationsRef = confirmations;
  t.after(owners.retire);
  let productionOwner: ReturnType<typeof startHostProductionOwner>;
  t.after(onAppSessionInvalidated(() => {
    productionOwner = undefined;
    void ownersRef?.retire();
    if (!detaching) confirmations.retireDocuments();
  }));
  const account: NonNullable<BatchOnePorts['account']> = {
    configDir: f.root, buildRegion: 'cn', deviceId: () => 'device', store,
    owner() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return { id: dataOwnerId, epoch: ownerGeneration, realm: 'cn', passportId: dataOwnerId && 'passport' };
    },
    accessToken: () => pair.accessToken, withRefreshFlight: (_, run) => run(), logWarn: unexpected,
    deletion: {
      store, busy: () => false,
      async handoff() { steps.push('handoff'); },
      suspend() {
        steps.push('suspend');
        return {
          async drain(check) { check(); steps.push('drain'); },
          detach() { detaching = true; steps.push('detach'); queueMicrotask(() => { detaching = false; }); },
          restore() { detaching = false; steps.push('restore'); },
          committed() { detaching = false; steps.push('committed'); },
          finished() { steps.push('finished'); },
        };
      },
    },
    async authFetch(url) {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, server);
      if (pathname.endsWith('/challenge')) return { ok: true, status: 200, json: async () => ({
        challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt,
      }) };
      assert.ok(pathname.endsWith('/deletion/confirm'));
      steps.push('confirm');
      return { ok: true, status: 200, json: async () => ({ status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt }) };
    },
  };
  const d3Sources: Wave4OwnerSources = {
    ...f.sources,
    batch: { realm: () => 'cn', account },
  };
  assert.throws(() => completeProductionOwnerStartup(() => {}, d3Sources, {
    ...f.inputs,
    registerWave4OwnerPorts: owners.registerOwnerPorts,
    captureWave4: owners.capture,
    accountDeletionCommit: {
      ...account, profileDir: f.profile, nativeInstance: 'host',
      admission: () => f.live.originalLease, profileHoldGeneration: f.live.queue.profileHoldGeneration,
      assertWritable: () => f.live.originalLease.assertCurrent(),
      suspend: () => ({ async drain() {}, detach() {}, restore() {} }),
    },
  }), /Production owner runtime unavailable/);

  productionOwner = startHostProductionOwner(await owners.beginStartup(), d3Sources, {
    ownerId: id, accountEpoch: epoch, accountRealm: 'cn', fallbackRegion: () => 'global',
    startupLease: f.live.originalLease, originalDatabase: f.live.database, originalGraph: f.live.graph,
    readCurrent: () => ({ graph: f.live.graph, lease: f.live.originalLease }),
    queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
    registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
    onCompensationError: unexpected, iconPartition: { credentials: store, outbound: unexpected },
    orca: { endTeam: unexpected }, drainHistories: async () => {}, closeRuntime: async () => {},
    disposeSession: async () => {}, clearSessionIntent() {}, pinned: () => false, markManuallyRenamed() {},
    acknowledgeSessionRead() {},
  });
  assert.ok(productionOwner);
  assert.equal(productionOwner.accountDeletionCommit, undefined);
  const historyBefore = productionOwner.dispatchHistoryQuery!;

  const stream = confirmations.connect('local', () => true);
  t.after(stream);
  const docStreamController = new AbortController();
  const docRegistry = createHostDocumentRegistry();
  const docIdentity = {
    instance: 'host', document: 'doc-d3', owner: f.live.owner,
    stream: { id: 'stream-d3', signal: docStreamController.signal },
  };
  const ticket = docRegistry.control(docIdentity, 'open', Date.now(), undefined, undefined);
  t.after(() => { docStreamController.abort(); });
  const docHandle = stream.registerDocument('doc-d3', f.live.owner, Object.assign(() => true, {
    bindWindow: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
  }));
  assert.ok(docHandle);
  let excludedSelf = false;
  const makeReq = (withReply = false) => {
    const controller = new AbortController();
    const checks: Array<() => boolean> = [];
    const finishes: Array<() => void> = [];
    const req = {
      caller: 'local' as const, owner: f.live.owner, signal: controller.signal, callerDocument: 'doc-d3', nativeHostInstance: 'host',
      assertCallerAuthorized: () => controller.signal.throwIfAborted(),
      registerReplyCheck: check => checks.push(check),
      onReplyFinished: done => finishes.push(done),
    } satisfies HostIpcHandlerContext;
    Object.freeze(req);
    const settlement = docRegistry.bind(
      req, docIdentity, ticket, () => true, false, [], undefined,
      withReply ? {
        connected: () => !docStreamController.signal.aborted,
        next: () => {
          const stamp = getActiveDataOwnerPushStamp();
          return stamp.dataOwnerId === null && stamp.ownerGeneration === epoch + 1;
        },
        excludeSelf() { excludedSelf = true; },
      } : undefined,
    );
    assert.equal(docHandle.bindAuthenticatedRequest(req), true);
    return { req, checks, settlement, finish: () => finishes.splice(0).forEach(done => done()) };
  };

  const challengeReq = makeReq(false);
  const challenge = await owners.capture(challengeReq.req)!.operation('accountMarket', 'auth:account-deletion:request-challenge')!([]) as {
    success: boolean; value: { challengeId: string };
  };
  assert.equal(challenge.success, true);
  challengeReq.finish();

  const confirmReq = makeReq(true);
  assert.ok(confirmReq.settlement);
  const confirmed = await owners.capture(confirmReq.req)!.operation('accountMarket', 'auth:account-deletion:confirm')!([
    { challengeId: challenge.value.challengeId, code: '123456' },
  ]) as { success: boolean; value: { status: string } };
  assert.equal(confirmed.success, true);
  assert.equal(confirmed.value.status, 'pending');
  assert.equal(excludedSelf, true);
  assert.deepEqual(steps, ['suspend', 'drain', 'handoff', 'confirm', 'detach', 'committed']);
  assert.deepEqual(getActiveDataOwnerPushStamp(), { dataOwnerId: null, ownerGeneration: epoch + 1 });
  assert.equal(productionOwner, undefined);
  assert.ok(confirmReq.checks.length > 0 && confirmReq.checks.every(check => check()));
  assert.equal(confirmReq.settlement.current(confirmed), true);
  confirmReq.settlement.consume();
  assert.equal(confirmReq.settlement.current(confirmed), false);
  await assert.rejects(runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer', channel: 'local-db:history:query' },
    () => historyBefore(confirmReq.req, { tool: 'search_chat_history', args: { query: 'original', context_radius: 1 } }),
  ));
  confirmReq.finish();
  assert.deepEqual(steps, ['suspend', 'drain', 'handoff', 'confirm', 'detach', 'committed', 'finished']);
  assert.ok(confirmReq.checks.every(check => !check()));
});
