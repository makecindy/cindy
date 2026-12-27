import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { ClaudeCodeAgent, Maker } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { Scheduler } from '@cindy/maker-scheduler';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, getDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import { createHandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createMaintenanceServices, type ReceiverPorts } from './maintenance-services.js';
import { maintenanceScheduleMountFamily, type MaintenanceScheduleMountSources } from './maintenance-schedule-mount.js';
import { createSessionControlAdmission } from './wiring/services.js';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

const TOKEN = 'mount-m3b-token';
const FAMILY = HOST_IPC_FAMILIES['maintenance-schedule-mount'];
type Reply = { ok: boolean; result?: any; error?: { code: string; message: string } };

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const owner = () => {
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  return { dataOwnerId, ownerGeneration };
};

const failedCreation = (sessionId: string, baseRepo: string) => ({ sessionId, baseRepo, sourceBranch: 'main', error: 'clone failed' });

async function fixture(t: TestContext, options: { withoutAdmission?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maint-mount-')));
  roots.push(root);
  const profile = path.join(root, 'profile');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  for (const dir of [profile, home, repo, path.join(root, 'occupied')]) fs.mkdirSync(dir);
  t.mock.method(os, 'homedir', () => home);
  const memory = path.join(home, '.claude', 'projects', 'fixture', 'memory');
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'note.md'), 'retained');

  git(repo, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 'fixture@example.invalid'], ['user.name', 'fixture'], ['commit.gpgsign', 'false']]) {
    git(repo, 'config', key, value);
  }
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'seed');
  const worktree = path.join(root, 'retry-worktree');
  git(repo, 'worktree', 'add', '-q', '-b', 'cindy/retry', worktree, 'main');

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const occupancy = await acquireHostAdmission(path.join(root, 'occupied'), { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  t.after(() => occupancy.release());
  const inner = occupancy.admission!;
  const admission = {
    profile: inner.profile,
    assertDeliveryCurrent: inner.assertCurrent,
    assertCurrent() {
      inner.assertCurrent();
      if (state.held) throw holdError(state.held);
    },
  };
  const control = options.withoutAdmission ? undefined : createSessionControlAdmission(admission,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
  t.after(() => control?.dispose());

  const db = new Database(path.join(profile, 'owner-a.db'));
  for (const table of [schema.schedules, schema.sessions]) {
    const { name, columns } = getTableConfig(table);
    db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  db.prepare('INSERT INTO schedules (id, name, status, webhook_trigger) VALUES (?, ?, ?, ?)').run(
    'task', 'local', 'active', JSON.stringify({ endpointId: 'whk_fixture' }));
  db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir) VALUES (?, ?, ?, ?, ?)').run(
    'retry-task', 'active', 'project', repo, repo);
  db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir) VALUES (?, ?, ?, ?, ?)').run(
    'new-task', 'active', 'project', repo, repo);
  const sql = drizzle(db, { schema });
  const client = createDbClientForHandle({ db, drizzle: sql });
  setCurrentDbClient(client, 'owner-a');
  t.after(() => {
    clearCurrentDbClient(client);
    db.close();
  });

  const state = {
    held: null as string | null, hold: 0,
    onReset: undefined as (() => void) | undefined, onResetDone: undefined as (() => void) | undefined,
    onBind: undefined as (() => void) | undefined, onScheduleRead: undefined as (() => void) | undefined,
  };
  const scheduler = new Scheduler({ storage: new DrizzleScheduleStorage(() => sql, () => {}),
    runner: { fire: () => assert.fail('unexpected schedule run') } });
  const get = scheduler.get.bind(scheduler);
  t.mock.method(scheduler, 'get', async (...args: Parameters<typeof get>) => {
    const probe = state.onScheduleRead;
    state.onScheduleRead = undefined;
    probe?.();
    return get(...args);
  });
  const ownerRoot = path.join(profile, 'owner-a');
  const receiver: ReceiverPorts = { ownerRoot, logger: {}, credentials: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  }, options: { local: true, remote: {
    isSignedIn: () => false, baseUrl: () => '', getAccessToken: async () => null, refreshAccessToken: async () => false,
    fetch: async () => assert.fail('unexpected remote request'), socketOptions: async () => ({}), logger: {},
  } } };

  const provisioningFile = path.join(profile, 'worktree-provisioning.json');
  fs.writeFileSync(provisioningFile, JSON.stringify({ entries: [{
    ownerScopeKey: 'owner-a', sessionId: 'retry-task', baseRepo: repo, workingDir: repo,
    status: 'failed', startedAt: 1, error: 'clone failed',
  }] }));
  const unexpected = () => assert.fail('unexpected provisioning port');
  const provisioning = createHandoffProvisioningService({
    getUserDataDir: () => profile,
    getOwnerScopeKey: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp().dataOwnerId,
    captureOwnerToken: () => getCurrentDbClientSnapshot(),
    isOwnerTokenCurrent: token => token !== null && getCurrentDbClientSnapshot() === token && !isAppSessionBoundaryPending(),
    readSessionLifecycle: async sessionId => {
      const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string } | undefined;
      if (!row) return { state: 'missing' };
      return row.status === 'active' ? { state: 'active', boundWorktreePath: null, localProjectDir: repo } : { state: 'terminal' };
    },
    getRegisteredWorktree: sessionId => sessionId === 'retry-task' ? {
      sessionId, name: 'retry', path: worktree, baseRepo: repo, branch: 'cindy/retry', sourceBranch: 'main', createdAt: '2026-12-13T00:00:00.000Z',
    } : null,
    bindWorktreeToSession: async (sessionId, meta, assertCurrent) => {
      const probe = state.onBind;
      state.onBind = undefined;
      probe?.();
      assertCurrent?.();
      db.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ? AND status = ?').run(meta.path, meta.path, sessionId, 'active');
    },
    setProvisioningLock: () => {}, canReplaceRegisteredWorktree: async () => false,
    createWorktree: unexpected, discardOrphanWorktree: unexpected, isQueueBusy: async () => false,
  });

  const logger = {
    trace() {}, debug() {}, warn() {}, error() {}, fatal() {}, child() { return logger; },
    info(message: string) {
      const probe = message === 'resetMemory ▶' ? state.onReset : message === 'resetMemory ◀' ? state.onResetDone : undefined;
      if (message === 'resetMemory ▶') state.onReset = undefined;
      if (message === 'resetMemory ◀') state.onResetDone = undefined;
      probe?.();
    },
  };
  const maker = new Maker({ logger, agents: { 'claude-code': new ClaudeCodeAgent({ logger, runtimeConfig: {}, binaryPath: process.execPath, auth: {
    getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
    logout: async () => {}, getAuthEnv: async () => ({}),
  } }) }, storage: new OwnerSessionStorage({ db: getDbClient }) });

  const services = createMaintenanceServices({
    scheduler: { getSchedulerIfInitialized: () => scheduler, createFromTemplate: () => assert.fail('unexpected template') },
    current: () => control?.current() ?? null, holdGeneration: () => state.hold,
    assertWritable: () => { if (state.held) throw holdError(state.held); },
    provisioning: () => provisioning, receiver: () => receiver,
  });
  t.after(() => services.retire());
  const retire = () => { void services.retire(); };
  t.after(onAppSessionInvalidated(retire));
  const sources: MaintenanceScheduleMountSources = {
    capture: () => services.capture(), getMaker: () => maker,
  };
  const invoked = new Map<string, number>();
  const bindings = Object.fromEntries(Object.entries(
    maintenanceScheduleMountFamily.bind(testAssemblyContext({ maintenanceScheduleMount: sources })),
  ).map(([channel, bind]) => [channel, (args: readonly unknown[], ctx: any) => {
    invoked.set(channel, (invoked.get(channel) ?? 0) + 1);
    return bind(args, ctx);
  }]));
  const route = createHostIpcRoute({
    instanceId: 'host-m3b', entries: FAMILY, readOwnerStamp: owner, bindings,
    assertWritable: () => { if (state.held) throw holdError(state.held); }, log: () => {},
  });
  const send = async (trustedNativeClient: boolean, channel: string, args: unknown[]) => route.handle({
    channel, caller: 'local-api:host-m3b', trustedNativeClient, body: { args, owner: owner() },
    headers: { 'x-cindy-host-instance': 'host-m3b', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) },
  });
  const call = async (channel: string, ...args: unknown[]): Promise<Reply> => (await send(true, channel, args)).body as Reply;
  const ok = async (channel: string, ...args: unknown[]) => {
    const reply = await call(channel, ...args);
    assert.equal(reply.ok, true, `${channel} ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const sessionRow = (id = 'retry-task') => db.prepare('SELECT working_dir, worktree_path FROM sessions WHERE id = ?').get(id) as { working_dir: string; worktree_path: string | null };
  const secrets = () => fs.existsSync(path.join(ownerRoot, 'schedule-webhooks'))
    ? fs.readdirSync(path.join(ownerRoot, 'schedule-webhooks'), { recursive: true }).map(String).sort() : [];
  const snapshot = () => ({
    memory: fs.existsSync(path.join(memory, 'note.md')),
    provisioning: fs.existsSync(provisioningFile) ? fs.readFileSync(provisioningFile, 'utf8') : null,
    session: sessionRow(), secrets: secrets(),
  });
  return { retire, root, profile, repo, memory, worktree, provisioningFile, occupancy, state, maker, scheduler, route, send, call, ok,
    invoked, sessionRow, secrets, snapshot };
}

test('every channel runs the real scheduler, receiver, Maker and provisioning services for the admitted writer', async t => {
  const f = await fixture(t);
  assert.equal(await f.ok('maker:schedule:webhook-receiver'), 'local');
  const status = await f.ok('maker:schedule:webhook-status', 'task');
  assert.equal(new URL(status.url).hostname, '127.0.0.1');
  assert.equal(status.hasSecret, false);
  assert.equal((await f.ok('maker:schedule:webhook-status', 'task')).url, status.url);
  const generated = await f.ok('maker:schedule:webhook-set-secret', 'task');
  assert.match(generated.secret, /\S{16,}/);
  assert.equal((await f.ok('maker:schedule:webhook-status', 'task')).hasSecret, true);
  assert.deepEqual(await f.ok('maker:schedule:webhook-set-secret', 'task', 'pasted-secret-value-0123456789'), {});
  assert.equal(await f.ok('maker:schedule:webhook-status', 'missing'), null);
  for (const [channel, args] of [['maker:schedule:webhook-account', []], ['maker:schedule:webhook-release', ['whk_fixture']],
    ['maker:schedule:webhook-restore', ['task']], ['maker:schedule:webhook-rotate-url', ['task']]] as const) {
    const reply = await f.call(channel, ...args);
    assert.equal(reply.ok, false, channel);
    assert.match(`${reply.error?.code} ${reply.error?.message}`, /WEBHOOK_ACCOUNT_REQUIRED|WEBHOOK_MANAGEMENT_FAILED|INTERNAL/, channel);
  }

  assert.deepEqual(await f.ok('maker:memory:reset', 'claude-code'), { removedEntries: 1, removedBytes: 8 });
  assert.equal(fs.existsSync(f.memory), false);
  assert.equal((await f.call('maker:memory:reset', 'pi')).error?.code, 'INVALID_PARAMS');

  assert.deepEqual(await f.ok('worktree:provisioning:retry', 'retry-task'), { ok: true });
  assert.deepEqual(f.sessionRow(), { working_dir: f.worktree, worktree_path: f.worktree });
  assert.equal(fs.existsSync(f.provisioningFile), false);
  assert.equal((await f.ok('worktree:provisioning:retry', 'retry-task')).errorCode, 'NOT_FOUND');
});

test('a failed new task is recorded in the profile and can be released without moving the task', async t => {
  const f = await fixture(t);
  const before = f.sessionRow('new-task');
  const recorded = await f.ok('worktree:provisioning:record-failure', failedCreation('new-task', f.repo));
  assert.equal(recorded.ok, true);
  assert.equal(recorded.snapshot.status, 'failed');
  const read = () => fs.existsSync(f.provisioningFile)
    ? JSON.parse(fs.readFileSync(f.provisioningFile, 'utf8')).entries.filter((entry: any) => entry.sessionId === 'new-task') : [];
  assert.deepEqual(read().map((entry: any) => [entry.ownerScopeKey, entry.status, entry.workingDir]), [['owner-a', 'failed', f.repo]]);
  for (const bad of [{}, { ...failedCreation('new-task', f.repo), error: 1 }]) {
    assert.equal((await f.call('worktree:provisioning:record-failure', bad)).ok, false);
  }
  assert.equal((await f.ok('worktree:provisioning:record-failure', failedCreation('missing', f.repo))).ok, false);
  for (let click = 0; click < 2; click++) assert.deepEqual(await f.ok('worktree:provisioning:dismiss', 'new-task'), { ok: true });
  assert.deepEqual(read(), []);
  assert.deepEqual(f.sessionRow('new-task'), before);
  assert.equal(before.worktree_path, null);
});

test('non-native and unadmitted callers are refused before any service runs', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  const calls: Array<[string, unknown[]]> = [
    ['maker:memory:reset', ['claude-code']], ['worktree:provisioning:retry', ['retry-task']],
    ['worktree:provisioning:record-failure', [failedCreation('retry-task', '/repo')]], ['worktree:provisioning:dismiss', ['retry-task']],
    ['maker:schedule:webhook-set-secret', ['task']], ['maker:schedule:webhook-status', ['task']],
    ['maker:schedule:webhook-receiver', []], ['maker:schedule:webhook-account', []],
    ['maker:schedule:webhook-release', ['whk_fixture']], ['maker:schedule:webhook-restore', ['task']],
    ['maker:schedule:webhook-rotate-url', ['task']],
  ];
  calls.push(['maker:schedule:create-from-template', [{ templateId: 'pr-gatekeeper' }]]);
  assert.equal(calls.length, FAMILY.length);
  for (const [channel, args] of calls) assert.equal((await f.send(false, channel, args)).status, 403, channel);
  assert.equal(f.invoked.size, 0);
  assert.deepEqual(f.snapshot(), before);

  const bare = await fixture(t, { withoutAdmission: true });
  const untouched = bare.snapshot();
  for (const [channel, args] of calls) {
    const reply = await bare.call(channel, ...args);
    assert.equal(reply.error?.code, channel === 'maker:schedule:create-from-template' ? 'audience_denied' : 'PRECONDITION_FAILED', channel);
  }
  assert.deepEqual(bare.snapshot(), untouched);
});

const revocations: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void, (f: Awaited<ReturnType<typeof fixture>>) => void]> = [
  ['hold', f => { f.state.held = 'Desktop is switching accounts'; f.retire(); }, f => { f.state.held = null; f.retire(); }],
  ['hold generation', f => { f.state.hold++; f.retire(); }, () => {}],
  ['account switch', f => configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' }),
    f => configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-a' })],
  ['profile release', f => f.occupancy.release(), () => {}],
];

test('a lease revoked between admission and the write leaves memory, provisioning and secrets untouched', async t => {
  const writes: Array<[string, (f: Awaited<ReturnType<typeof fixture>>, revoke: () => void) => Promise<Reply>, ((f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>)?]> = [
    ['memory reset', (f, revoke) => { f.state.onReset = revoke; return f.call('maker:memory:reset', 'claude-code'); }],
    ['provisioning retry', (f, revoke) => { f.state.onBind = revoke; return f.call('worktree:provisioning:retry', 'retry-task'); }],
    ['webhook secret', (f, revoke) => {
      f.state.onScheduleRead = revoke;
      return f.call('maker:schedule:webhook-set-secret', 'task');
    }, f => f.ok('maker:schedule:webhook-status', 'task')],
  ];
  for (const [operation, run, prepare] of writes) {
    const f = await fixture(t);
    for (const [label, revoke, restore] of revocations) {
      await prepare?.(f);
      const before = f.snapshot();
      const reply = await run(f, () => revoke(f));
      assert.equal(reply.ok, false, `${operation} / ${label}`);
      assert.match(`${reply.error?.code} ${reply.error?.message}`, /PRECONDITION_FAILED|HANDOVER_UNVERIFIED|owner_scope_changed|INTERNAL|retired/, `${operation} / ${label}`);
      assert.deepEqual(f.snapshot(), before, `${operation} / ${label}`);
      assert.deepEqual([f.state.onReset, f.state.onBind, f.state.onScheduleRead], [undefined, undefined, undefined], `${operation} / ${label}`);
      restore(f);
    }
  }
});

test('a completed reset is still delivered when only the hold generation moves after the commit', async t => {
  const f = await fixture(t);
  f.state.onResetDone = () => { f.state.hold++; f.retire(); };
  assert.deepEqual(await f.ok('maker:memory:reset', 'claude-code'), { removedEntries: 1, removedBytes: 8 });
  assert.equal(fs.existsSync(f.memory), false);
});

test('active hold preserves a committed reset only for the original session and live profile', async t => {
  for (const stage of ['hold', 'release', 'owner']) {
    const f = await fixture(t);
    f.state.onResetDone = () => {
      f.state.held = 'Desktop is switching accounts';
      f.state.hold++;
      f.retire();
      if (stage === 'release') f.occupancy.release();
      if (stage === 'owner') configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' });
    };
    const reply = await f.call('maker:memory:reset', 'claude-code');
    assert.equal(fs.existsSync(f.memory), false);
    assert.equal(reply.ok, stage === 'hold', stage);
    if (stage === 'hold') assert.deepEqual(reply.result, { removedEntries: 1, removedBytes: 8 });
  }
});

test('a committed reset whose reply is lost reports an unknown result and is never replayed', async t => {
  const f = await fixture(t);
  const server = createHostServer({
    token: TOKEN, instanceId: 'host-m3b', probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    ipcRoute: f.route, getAuthState: () => ({ ...owner(), canEnterApp: true }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const resetPath = hostIpcPath('maker:memory:reset');
  let delivered = 0;
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: TOKEN, instanceId: 'host-m3b',
    readOwner: () => ({ ...owner(), canEnterApp: true }), applyAuthState: () => {},
    fetch: (async (url: string, init: RequestInit) => {
      const response = await fetch(url, init);
      if (new URL(url).pathname !== resetPath) return response;
      await response.text();
      delivered++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    }) as typeof fetch,
  });
  await assert.rejects(proxy.invoke(findHostIpcEntry('maker:memory:reset')!, ['claude-code']), { code: 'RESULT_UNKNOWN' });
  assert.equal(await proxy.invoke(findHostIpcEntry('maker:schedule:webhook-receiver')!, []), 'local');
  assert.equal(delivered, 1);
  assert.equal(f.invoked.get('maker:memory:reset'), 1);
  assert.equal(fs.existsSync(f.memory), false);
});
