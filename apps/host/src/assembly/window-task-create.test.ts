import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostClient, registerHostDelegatedIpc, type HostDelegatedIpcDeps } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { recentWorkdirs, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { captureClientWritablePick, recordClientWritablePick } from '../../../desktop/src/main/maker-ipc/clientWritableDirectoryPickCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getForSession, type CreateWorktreeOptions } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import type { HostRuntimeSessionCreatePorts } from '../agent/create-runtime-session.js';
import { createHostTaskCreate, reclaimUnfinishedWindowTasks } from '../agent/taskCreateCore.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wireWorktrees } from './wiring/worktrees.js';

const CREATE = 'local-db:sessions:create';
const CREATE_WINDOW = 'local-db:sessions:create:v2';
const LOCAL = { title: undefined, remoteHostId: undefined, agentDeviceId: undefined };
const CODE = { ...LOCAL, agentKind: 'claude-code', workspaceKind: 'project' };
const ENGINE = { ...LOCAL, agentKind: 'acp', providerId: 'acp-plugin:sample:sample', workspaceKind: 'project' };

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'window-task-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = path.join(root, 'profile'), repo = path.join(root, 'repo'), temp = path.join(root, 'tmp');
  for (const dir of [profile, repo, temp]) fs.mkdirSync(dir);
  const previousEnv = (['TMPDIR', 'TEMP', 'TMP', 'GIT_PROGRESS_DELAY'] as const).map(name => [name, process.env[name]] as const);
  for (const [name] of previousEnv) process.env[name] = name === 'GIT_PROGRESS_DELAY' ? '0' : temp;
  t.after(() => {
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=fixture@example.invalid',
    '-c', 'user.name=Fixture', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'fixture\n');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'initial');

  configureAppDataDir(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'account-a', true);
  const layout = hostRuntimeLayout();
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'account-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'account-a');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  setSessionOpeningModelAdmission(async body => ({ ...body, model: 'fixture-model' }));
  client.drizzle.insert(recentWorkdirs).values({ path: repo, lastUsedAt: 1 }).run();

  const state = { held: false, generation: 0 };
  const admission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => state.generation,
    assertWritable() { if (state.held) throw createIpcError('PRECONDITION_FAILED', 'Desktop is using this profile'); },
  };
  const events = createEventHub();
  const published: string[] = [];
  const createSession = createHostTaskCreate({
    getAgentGraph: () => ({ maker: { listAvailableAgents: () => ['claude-code'] } }) as unknown as
      ReturnType<HostRuntimeSessionCreatePorts['getAgentGraph']>,
    hasStorage: () => true, isOwnerReady: () => true, isPiSelectionInvalid: () => false, userDataDir: profile,
    notifyPluginSessionCreated() {}, publish: event => { published.push(event.sessionId); },
  });
  const attempts: Promise<unknown>[] = [];
  const attempt: typeof createSession = (...args) => {
    const running = createSession(...args);
    attempts.push(running);
    return running;
  };
  const hooks: { created?: (options: CreateWorktreeOptions) => Promise<void> } = {};
  const lifecycle = createHostWorktreeLifecycle(profile);
  const outcomes: { ok: boolean; at: number; error?: unknown; recoverable?: boolean; receipt?: string; cleanupUnconfirmed?: boolean }[] = [];
  const observed = { ...lifecycle, async createWorktree(...args: Parameters<typeof lifecycle.createWorktree>) {
    const result = await lifecycle.createWorktree(...args);
    outcomes.push(result.ok ? { ok: true, at: Date.now() } : {
      ok: false, at: Date.now(), error: result.error, recoverable: result.recoverable === true, receipt: result.meta?.path,
      cleanupUnconfirmed: /cleanup unconfirmed/.test(String(result.error.rawStderr ?? '')),
    });
    await hooks.created?.(args[1]!);
    return result;
  } };
  const writable = new Set<() => void>();
  const { worktreeWrites } = wireWorktrees({
    profileDir: profile, taskWriteAdmission: admission, getWorktreeLifecycle: () => observed, eventHub: events,
    profileWritableListeners: writable, agentGraph: null, hostLog: { warn() {} }, inputQueue: {},
    ownerBoundary: { onStop() {} }, profileHolds: { subscribe() {} },
  } as never);
  const ctx = testAssemblyContext({
    profileDir: profile, assertWritable: admission.assertWritable, localDbAdmission: admission, worktreeWrites,
    runtimeCreatePorts: () => ({ serverDeps: { createSession: attempt } }),
  });
  const instanceId = randomUUID(), token = randomUUID();
  const entries = HOST_IPC_FAMILIES['maker-session-lifecycle'];
  const confirmations = createHostConfirmations({ current: () => true });
  const route = createHostIpcRoute({ instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp,
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx)['maker-session-lifecycle'],
    captureReplyScope: createHostReplyScopes(ctx), assertWritable: admission.assertWritable });
  const server = createHostServer({ instanceId, token, probe: () => ({}), isOwnerReady: () => true, ipcRoute: route,
    webAuth: createWebAuth(), events, createSession, readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => disconnect(), { registerDocument: (id: string, deliver: (event: unknown) => boolean) =>
        disconnect.registerDocument(id, getActiveDataOwnerPushStamp(), deliver as never) });
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function connect() {
    const owner = getActiveDataOwnerPushStamp(), closed = new AbortController(), ready = Promise.withResolvers<void>();
    const stream = { id: randomUUID(), instance: instanceId, owner, signal: closed.signal };
    const progress: { sessionId: string; document: string }[] = [];
    const sse = startHostEventStream({ confirmations: true, onError: ready.reject,
      open: (query, signal) => fetch(baseUrl + '/events' + query, { signal, headers: {
        authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream.id,
        'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) } }),
      onState(next) { if (next.status === 'connected') ready.resolve(); },
      onEvent(event) { if (event.channel === 'worktree:create-progress') progress.push(event.payload); } });
    t.after(() => { closed.abort(); sse.stop(); });
    await ready.promise;
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId, modelConnection: () => stream as never,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {} });
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    type Window = { id: string; signal: AbortSignal };
    registerHostDelegatedIpc({ client: createHostClient({ baseUrl, instanceId, token }), assertTrusted() {},
      createWindowTask: (event, body) =>
        proxy.invoke(findHostIpcEntry(CREATE_WINDOW)!, [body], event.sender as unknown as Window),
      ipcMain: { handle: (channel: string, handler: never) => { handlers.set(channel, handler); },
        removeHandler: (channel: string) => { handlers.delete(channel); } } as unknown as HostDelegatedIpcDeps['ipcMain'] });
    return { progress, window() {
      const life = new AbortController(), document = { id: randomUUID(), signal: life.signal };
      const view = () => ({ document, owner: getActiveDataOwnerPushStamp(), instance: instanceId, boundaryPending: false });
      return { id: document.id, close: () => life.abort(),
        pick: (sessionId: string, dir: string) => recordClientWritablePick(captureClientWritablePick(view(), sessionId), dir, view),
        create: (body: object) => handlers.get(CREATE)!({ sender: document }, body) as Promise<Record<string, unknown>> };
    } };
  }
  const post = async (pathname: string, body: object, headers: Record<string, string> = {}) => {
    const response = await fetch(baseUrl + pathname, { method: 'POST', body: JSON.stringify(body), headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-cindy-host-instance': instanceId, ...headers } });
    return { status: response.status, body: await response.text() };
  };
  const folder = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const rows = () => client.drizzle.select().from(sessions).all();
  const residue = (id: string) => ({
    rows: rows().filter(row => row.id === id).length, registered: getForSession(id),
    trees: git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length - 1,
    directories: fs.existsSync(path.join(repo, '.cindy-worktrees')) ? fs.readdirSync(path.join(repo, '.cindy-worktrees')) : [],
    branches: git('branch', '--format=%(refname:short)').trim(),
  });
  const leaseRoots = [path.join(profile, 'worktree-runtime-leases'), path.join(root, 'app-data', 'Cindy', 'shared-worktree-runtime-leases')];
  fs.mkdirSync(path.join(profile, '.dev-instances'), { recursive: true });
  return { root, repo, leaseRoots, git, db: db.db, state, hooks, outcomes, route, createSession, connect, post, folder, rows, residue, published, attempts,
    reclaim: () => reclaimUnfinishedWindowTasks(worktreeWrites),
    hold() { state.held = true; state.generation++; },
    resume() { state.held = false; for (const listener of writable) listener(); } };
}

const CLEAN = { rows: 0, registered: null, trees: 0, directories: [], branches: 'main' };
const refuseRows = "CREATE TRIGGER refuse BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic'); END";
const reselect = { code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' };

test('a window creates a task with the folders its picker just recorded, and only once', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), id = randomUUID();
  const dirs = [f.folder('notes'), f.folder('assets')];
  const body = { id, ...CODE, workingDir: f.repo, writableDirs: dirs };
  await assert.rejects(page.create(body), reselect);
  await page.pick(id, dirs[0]);
  await assert.rejects(page.create(body), reselect);
  assert.deepEqual(f.rows(), []);
  for (const dir of dirs) await page.pick(id, dir);
  const row = await page.create(body);
  assert.equal(row.id, id);
  assert.deepEqual(row.writableDirs, dirs);
  assert.deepEqual(JSON.parse(f.rows()[0].writableDirs), dirs);
  assert.deepEqual(f.published, [id]);
  await assert.rejects(page.create({ ...body, id: randomUUID() }), reselect);
  assert.equal(f.rows().length, 1);
});

test('folder records of another task, window or account never authorize a creation', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), other = window(), id = randomUUID(), dir = f.folder('notes');
  const body = { id, ...CODE, workingDir: f.repo, writableDirs: [dir] };
  await page.pick(randomUUID(), dir);
  await assert.rejects(page.create(body), reselect);
  await other.pick(id, dir);
  await assert.rejects(page.create(body), reselect);
  await page.pick(id, dir);
  commitVolatileAppSession('cloud', 'account-b', true);
  await assert.rejects(page.create(body), { code: 'CONNECTION_CANCELLED' });
  commitVolatileAppSession('cloud', 'account-a', true);
  const again = await f.connect();
  await assert.rejects(again.window().create(body), reselect);
  assert.deepEqual(f.rows(), []);
});

test('a failed creation spends the record and choosing the folder again succeeds', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), id = randomUUID(), dir = f.folder('notes');
  const body = { id, ...CODE, workingDir: f.repo, writableDirs: [dir] };
  f.db.exec(refuseRows);
  await page.pick(id, dir);
  await assert.rejects(page.create(body));
  f.db.exec('DROP TRIGGER refuse');
  await assert.rejects(page.create(body), reselect);
  await page.pick(id, dir);
  fs.rmSync(dir, { recursive: true });
  await assert.rejects(page.create(body), { code: 'WRITABLE_DIRECTORY_UNAVAILABLE' });
  assert.deepEqual(f.rows(), []);
  f.folder('notes');
  await page.pick(id, dir);
  assert.deepEqual((await page.create(body)).writableDirs, [dir]);
});

test('web and phone requests keep refusing folders and plugin worktrees', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), id = randomUUID(), dir = f.folder('notes');
  await page.pick(id, dir);
  const folders = { id, ...CODE, workingDir: f.repo, writableDirs: [dir] };
  const worktree = { id, ...ENGINE, workingDir: f.repo, localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
  for (const body of [folders, worktree]) {
    const direct = await f.post('/api/sessions/create', body);
    assert.ok(direct.status >= 400, direct.body);
    const entry = findHostIpcEntry(CREATE_WINDOW)!;
    const request = { owner: getActiveDataOwnerPushStamp(), args: [body] };
    const headers = { 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'x-cindy-ipc-document': page.id };
    assert.equal((await f.post(hostIpcPath(CREATE_WINDOW), request, headers)).status, 403);
    assert.equal((await f.route.handle({ channel: CREATE_WINDOW, caller: 'device', headers, body: request })).status, 403);
    await assert.rejects(runDeviceLinkInvokeContext({ callerDeviceId: 'phone' } as never, () => f.createSession(body)));
  }
  assert.deepEqual(f.residue(id), CLEAN);
});

test('a plugin engine task is created inside its own new worktree and its page sees progress', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window, progress } = await f.connect();
  const page = window(), id = randomUUID(), dir = f.folder('notes');
  await page.pick(id, dir);
  const body = { id, ...ENGINE, workingDir: f.repo, writableDirs: [dir], localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
  f.hooks.created = async () => { f.resume(); };
  const row = await page.create(body);
  assert.equal(row.id, id);
  assert.equal(row.worktreePath, row.workingDir);
  assert.notEqual(row.workingDir, f.repo);
  assert.equal(fs.readFileSync(path.join(String(row.workingDir), 'tracked.txt'), 'utf8').trim(), 'fixture');
  const kept = f.residue(id);
  assert.deepEqual([kept.rows, kept.trees, normalizeWorkingDirForStorage(kept.registered?.path)], [1, 1, row.workingDir]);
  await context.waitFor(() => assert.ok(progress.length > 0), { timeout: 5_000 });
  assert.ok(progress.every(event => event.sessionId === id && event.document === page.id));
  await assert.rejects(page.create({ ...body, writableDirs: [] }), { code: 'PRECONDITION_FAILED' });
  await f.reclaim();
  assert.deepEqual(f.residue(id), kept);
});

test('plugin worktrees are refused for unknown repositories, other engines and while the desktop holds the profile', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), id = randomUUID();
  const body = { id, ...ENGINE, workingDir: f.repo, localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
  const unknown = f.folder('unknown');
  execFileSync('git', ['clone', '-q', f.repo, unknown], { stdio: 'pipe' });
  await assert.rejects(page.create({ ...body, workingDir: unknown }));
  assert.deepEqual(fs.readdirSync(unknown).sort(), ['.git', 'tracked.txt']);
  await assert.rejects(page.create({ ...body, agentKind: 'claude-code', providerId: undefined }), { code: 'INVALID_PARAMS' });
  f.hold();
  await assert.rejects(page.create(body), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.residue(id), CLEAN);
});

function slowCheckout(f: Awaited<ReturnType<typeof fixture>>, marker: string, then: string) {
  const wait = path.join(f.root, 'wait.cjs');
  fs.writeFileSync(wait, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, ''); ${then}`);
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), 'tracked.txt filter=slow\n');
  f.git('add', '.gitattributes');
  f.git('commit', '-qm', 'slow checkout');
  f.git('config', 'filter.slow.clean', 'cat');
  f.git('config', 'filter.slow.smudge', `"${process.execPath}" "${wait}"`);
}

for (const failure of ['a missing branch', 'a refused row', 'a page closed after checkout', 'a page closed during checkout'] as const) {
  test('a plugin worktree creation stopped by ' + failure + ' leaves no task, checkout or registration', { timeout: 60_000 }, async context => {
    const f = await fixture(context);
    const { window } = await f.connect();
    const page = window(), id = randomUUID();
    const body = { id, ...ENGINE, workingDir: f.repo, localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
    const trees: number[] = [];
    let closedAt = 0;
    f.hooks.created = async options => {
      trees.push(f.residue(id).trees);
      if (failure !== 'a page closed after checkout') return;
      page.close();
      if (!options.signal!.aborted) await once(options.signal!, 'abort');
    };
    if (failure === 'a missing branch') body.localPluginWorktree.sourceBranch = 'absent';
    if (failure === 'a refused row') f.db.exec(refuseRows);
    const marker = path.join(f.root, 'checking-out');
    if (failure === 'a page closed during checkout') slowCheckout(f, marker, 'setTimeout(() => {}, 20_000);');
    const refused = assert.rejects(page.create(body));
    if (failure === 'a page closed during checkout') {
      await context.waitFor(() => assert.ok(fs.existsSync(marker)), { timeout: 15_000 });
      closedAt = Date.now();
      page.close();
    }
    await refused;
    assert.equal(f.attempts.length, 1);
    await assert.rejects(f.attempts[0]);
    const left = { closedAt, outcomes: f.outcomes, ...f.residue(id), list: f.git('worktree', 'list', '--porcelain') };
    const [outcome] = f.outcomes;
    const unconfirmed = failure === 'a page closed during checkout' && outcome?.ok === false
      && outcome.recoverable === true && outcome.cleanupUnconfirmed === true;
    if (unconfirmed) {
      assert.deepEqual(trees, [1], JSON.stringify(left));
      assert.equal(left.rows, 0, JSON.stringify(left));
      assert.ok(outcome.receipt && normalizeWorkingDirForStorage(left.registered?.path) === normalizeWorkingDirForStorage(outcome.receipt), JSON.stringify(left));
      assert.ok(left.registered?.recoveryKey?.startsWith('window-task-'), JSON.stringify(left));
    } else {
      assert.deepEqual(trees, [failure === 'a refused row' || failure === 'a page closed after checkout' ? 1 : 0], JSON.stringify(left));
      assert.deepEqual(f.residue(id), CLEAN);
    }
    assert.deepEqual(f.published, []);
  });
}

test('a plugin worktree kept by an unconfirmed checkout cleanup is reclaimed once the holder of its checkout lease is gone', {
  timeout: 60_000, skip: process.platform === 'win32' && 'the unconfirmed cleanup is injected through the POSIX process group check',
}, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const page = window(), id = randomUUID();
  const body = { id, ...ENGINE, workingDir: f.repo, localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
  const marker = path.join(f.root, 'checking-out');
  slowCheckout(f, marker, 'setTimeout(() => {}, 20_000);');
  const kill = process.kill.bind(process);
  const groupAlive = context.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0 && pid < 0) return true;
    return kill(pid, signal);
  });
  const refused = assert.rejects(page.create(body));
  await context.waitFor(() => assert.ok(fs.existsSync(marker)), { timeout: 15_000 });
  page.close();
  await refused;
  await assert.rejects(f.attempts[0]);
  groupAlive.mock.restore();
  const [outcome] = f.outcomes;
  assert.ok(outcome?.ok === false && outcome.recoverable === true && outcome.cleanupUnconfirmed === true, JSON.stringify(f.outcomes));
  const leases = () => f.leaseRoots.flatMap(dir => fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => path.join(dir, name)) : []);
  const kept = f.residue(id);
  assert.deepEqual([kept.rows, kept.trees, kept.registered?.sessionId], [0, 1, id]);
  assert.equal(leases().length, 1, 'the unconfirmed checkout keeps its lease');

  await f.reclaim();
  assert.deepEqual(f.residue(id), kept);
  assert.equal(leases().length, 1);

  const gone = spawnSync(process.execPath, ['-e', '0']);
  assert.equal(gone.status, 0);
  const holder = gone.pid;
  for (const file of leases()) {
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...lease, pid: holder, childPid: undefined, childPids: undefined }));
    const old = new Date(Date.now() - 61 * 60_000);
    fs.utimesSync(file, old, old);
  }
  await f.reclaim();
  assert.deepEqual(f.residue(id), CLEAN);
  assert.deepEqual(f.published, []);
});

test('reclaiming leaves plugin worktrees of creations that are still running', { timeout: 60_000 }, async context => {
  const f = await fixture(context);
  const { window } = await f.connect();
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let reclaimed: Promise<void> | undefined;
  f.hooks.created = async () => {
    if (reclaimed) {
      finish.resolve();
      await reclaimed;
    } else {
      reclaimed = f.reclaim();
      started.resolve();
      await finish.promise;
    }
  };
  const create = (name: string) => window().create({ id: randomUUID(), ...ENGINE, workingDir: f.repo, localPluginWorktree: { name, sourceBranch: 'main' } });
  const first = create('first-tree');
  await started.promise;
  const rows = await Promise.all([first, create('second-tree')]);
  assert.equal(f.rows().length, 2);
  for (const row of rows) assert.ok(fs.existsSync(path.join(String(row.workingDir), 'tracked.txt')));
});

for (const change of ['the desktop takes the profile', 'the account changes'] as const) for (const moment of ['during', 'after'] as const) {
  test(`a plugin worktree left behind when ${change} ${moment} checkout is reclaimed once writing resumes`, { timeout: 60_000 }, async context => {
    const f = await fixture(context);
    const { window } = await f.connect();
    const id = randomUUID(), marker = path.join(f.root, 'checking-out'), go = path.join(f.root, 'go');
    const body = { id, ...ENGINE, workingDir: f.repo, localPluginWorktree: { name: 'plugin-tree', sourceBranch: 'main' } };
    const interrupt = () => { if (change === 'the account changes') commitVolatileAppSession('cloud', 'account-b', true); else f.hold(); };
    const resume = () => { if (change === 'the account changes') commitVolatileAppSession('cloud', 'account-a', true); else f.resume(); };
    if (moment === 'during') slowCheckout(f, marker, `const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(timer); process.stdin.pipe(process.stdout); }
    }, 20);`);
    else f.hooks.created = async () => { interrupt(); };
    const refused = assert.rejects(window().create(body));
    if (moment === 'during') {
      await context.waitFor(() => assert.ok(fs.existsSync(marker)), { timeout: 15_000 });
      interrupt();
      resume();
      fs.writeFileSync(go, '');
    }
    await refused;
    await assert.rejects(f.attempts[0]);
    if (moment === 'after') {
      const left = f.residue(id);
      assert.deepEqual([left.rows, left.trees, left.registered?.sessionId], [0, 1, id]);
      await f.reclaim();
      assert.deepEqual(f.residue(id), left);
      resume();
    }
    await context.waitFor(() => assert.deepEqual(f.residue(id), CLEAN), { timeout: 15_000, interval: 100 });
    f.hooks.created = undefined;
    const row = await (await f.connect()).window().create(body);
    assert.equal(row.id, id);
    assert.equal(normalizeWorkingDirForStorage(f.residue(id).registered?.path), row.workingDir);
  });
}
