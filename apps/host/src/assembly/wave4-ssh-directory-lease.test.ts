import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ExecOpts, HostConfig } from '@cindy/maker-remote-ssh';
import { Maker } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import {
  createSshRootSelectionCore,
  type SshRootSelectionPorts,
} from '../../../desktop/src/main/host-window-adapters/sshRootSelectionCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostAutoReview } from '../agent/auto-review.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import {
  createSshDirectoryLeaseCore,
  SSH_DIRECTORY_LEASE_CHANNELS,
  SSH_DRAFT_GIT_CHANNEL,
} from '../agent/wave4/sshDirectoryLeaseCore.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostServer } from '../server.mjs';
import { createHostSshPool } from '../ssh/pool.js';
import { createHostSshRuntime } from '../ssh/runtime.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import {
  batchOneSources,
  batchThreeSources,
  createSessionControlAdmission,
} from './wiring/services.js';

const syntheticHostId = 'synthetic-local-posix-host';
const syntheticHostConfig: HostConfig = {
  id: syntheticHostId,
  hostname: 'synthetic.invalid',
  port: 22,
  user: 'synthetic',
  authMethod: 'agent',
  source: 'ssh-config',
  managedByCindy: true,
};

function recordSlowFsProbe(root: string, context: TestContext) {
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  if (!trace) return;
  trace.first.splice(0);
  const probe = path.join(root, '.slow-fs-probe-' + process.pid + '-' + randomUUID());
  fs.mkdirSync(probe);
  fs.rmdirSync(probe);
  assert.ok(trace.first.length > 0 && trace.first.some(ms => ms > 0));
  context.diagnostic('positive fs delay ms=' + trace.first.find(ms => ms > 0));
}

function cleanChildEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    LANG: 'zh_CN.UTF-8',
  };
}

function initSyntheticGitRepo(root: string, dir: string, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  const env = cleanChildEnv(root);
  const git = (args: string[]) => execFileSync('/usr/bin/git', args, { cwd: dir, env, encoding: 'utf8' });
  git(['init', '-b', branch]);
  git(['config', 'user.name', 'Synthetic Fixture']);
  git(['config', 'user.email', 'synthetic@example.invalid']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  const headSha = git(['rev-parse', '--short=8', 'HEAD']).trim();
  return { git, headSha };
}

class SyntheticRootWindow extends EventEmitter {
  readonly id: number;
  readonly mainFrame: { readonly frameToken: string; detached: boolean };
  private destroyed = false;

  constructor(id: number, frameToken: string) {
    super();
    this.id = id;
    this.mainFrame = { frameToken, detached: false };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroyWindow(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

let cachedOwnerDb: Buffer | undefined;

async function createDraftAssemblyFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-ssh-d6-')));
  recordSlowFsProbe(root, context);
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const repoMain = path.join(root, 'workspace', 'main-repo');
  const repoDetached = path.join(root, 'workspace', 'detached-repo');
  const repoWorktree = path.join(root, 'workspace', 'linked-worktree');
  const repoUnsaved = path.join(root, 'workspace', 'unsaved-repo');
  const nonGitDir = path.join(root, 'workspace', 'plain-dir');
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  for (const dir of [profile, importSource, nonGitDir]) fs.mkdirSync(dir, { recursive: true });
  initSyntheticGitRepo(root, repoMain, 'main');
  const detached = initSyntheticGitRepo(root, repoDetached, 'main');
  detached.git(['checkout', '--detach', 'HEAD']);
  execFileSync('/usr/bin/git', ['worktree', 'add', '-b', 'feat-wt', repoWorktree], {
    cwd: repoMain,
    env: cleanChildEnv(root),
    encoding: 'utf8',
  });
  initSyntheticGitRepo(root, repoUnsaved, 'secret');

  const state = {
    held: false,
    generation: 0,
    live: true,
    device: false,
    active: true,
    ready: true,
    hostKeyEpoch: 1,
    execCalls: 0,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);

  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-d6');

  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());

  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  const instanceId = randomUUID();
  const originalConfirmations = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(originalConfirmations.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission: () => admission,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: writable.assertWritable,
    heldReason: writable.reason,
    profileHoldGeneration: () => state.generation,
    orca: () => null,
    maker: () => maker,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(originalConfirmations);
  const unused = (): never => assert.fail('Unexpected call outside Domain 6');

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  if (cachedOwnerDb) fs.writeFileSync(ownerDatabasePath(profile, 'owner-d6'), cachedOwnerDb, { flag: 'wx' });
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-d6',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const db = opened.db;
  cachedOwnerDb ??= db.serialize();
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-d6');
  const ownerSnapshot = getCurrentDbClientSnapshot()!;
  t.after(() => { clearCurrentDbClient(client); db.close(); });

  const saveProject = (workingDir: string, projectDir: string | null = null) => {
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (id, title, working_dir, project_dir, remote_host_id, workspace_kind, hidden_at, status, created_at, updated_at) ' +
      "VALUES (?, 'synthetic', ?, ?, ?, 'project', NULL, 'active', ?, ?)",
    ).run(randomUUID(), workingDir, projectDir, syntheticHostId, now, now);
  };
  saveProject(repoMain);
  saveProject(repoDetached);
  saveProject(repoWorktree, repoMain);
  saveProject(nonGitDir);

  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const isCurrent = () => state.active && readSessionOwnerStamp()?.dataOwnerId === 'owner-d6' && getCurrentDbClientSnapshot() === ownerSnapshot;
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const holdGeneration = () => state.generation;
  const received: unknown[] = [];
  const log = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() { return log; },
  };
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: () => client }), logger: log });
  const providerConfig = createHostProviderConfig({ profileDir: profile, ownerId: 'owner-d6', credentials, openExternal: unused });
  t.after(providerConfig.close);
  const autoReview = createHostAutoReview({
    userDataDir: profile,
    providerConfig,
    logger: log,
    getMaker: () => maker,
    gateway: { endpoint: 'http://127.0.0.1:1', credential: 'synthetic' } as Parameters<typeof createHostAutoReview>[0]['gateway'],
  });

  const hostSsh = createHostSshRuntime({
    profileDir: profile,
    owner: getActiveDataOwnerPushStamp,
    db: getCurrentDbClientSnapshot,
    logger: log,
    configFiles: { user: path.join(root, 'unused-config'), managed: path.join(root, 'unused-managed') },
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHold: writable.reason,
    holdGeneration,
    requestWindow: unused,
  }, {
    profileDir: profile,
    homeDir: root,
    deviceRecord: path.join(ownerRoot, 'devices'),
    maker: () => maker,
    busy: unused,
    controlDisabled: unused,
    gateway: unused,
    logger: log,
    bundle: { cc: '', pi: '' },
    publish(channel, payload) { received.push({ channel, payload }); },
  });
  t.after(() => hostSsh.close());
  hostSsh.pool.directory.hydrate([syntheticHostConfig], admission.assertCurrent);
  context.mock.method(hostSsh.pool, 'captureActionTarget', async () => () => {});
  const host = hostSsh.pool.get(syntheticHostId)!;
  context.mock.method(host, 'getStatus', () => state.ready ? 'ready' : 'disconnected');
  context.mock.method(host, 'captureReadyHostKey', async () => {
    const epoch = state.hostKeyEpoch;
    return {
      fingerprint: 'synthetic-key-' + epoch,
      assertCurrent: () => assert.equal(state.hostKeyEpoch, epoch),
    };
  });
  context.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    opts.beforeDispatch?.();
    state.execCalls += 1;
    const out = spawnSync('/bin/sh', ['-c', command], {
      cwd: root,
      encoding: 'utf8',
      env: cleanChildEnv(root),
    });
    return {
      stdout: out.stdout,
      stderr: out.stderr,
      exitCode: out.status,
      signal: out.signal,
      truncated: false,
    };
  });

  const services = {
    hostSsh,
    layout,
    profileDir: profile,
    admission,
    sessionControlAdmission,
    readSessionOwnerStamp,
    serverApi: createHostServerApi({ token: () => 'fixture', locale: () => 'en', refresh: unused, invalidate: unused }),
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable,
      profileHoldGeneration: holdGeneration,
    },
    captureWave4: owners.capture,
    eventHub,
    assertHostIpcWritable: writable.assertWritable,
    hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: holdGeneration, profileHoldReason: writable.reason },
    profileHolds: createProfileHoldNotifier(),
    hostLog: log,
    ownerBoundary: createOwnerBoundaryStop({ beginStop: () => { state.active = false; } }),
    generatedImages: { retry: unused },
    interactionBroker: { pending: unused },
    hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused },
    agentGraph: { maker, autoReview },
    currentGateway: () => null,
    account: { realm: 'global' },
    currentSessionToken: 'fixture',
  };

  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current: isCurrent,
    layout: { ...layout, configDir: root },
    plugins: unused,
    groupEntry: () => null,
    market: { catalog: unused },
    refresh: unused,
    invalidate: unused,
    sessionCreated: unused,
    background: unused,
    getScheduler: unused,
    codexAuthInjection: unused,
    idleMaintenance: () => null,
  });
  const { realm, ssh } = batchOneSources(
    services as unknown as Parameters<typeof batchOneSources>[0],
    { current: isCurrent } as Parameters<typeof batchOneSources>[1],
  );
  (await owners.beginStartup())({ current: isCurrent, im: { official: unused }, rotate: unused, third, batch: { realm, ssh } });
  t.after(owners.retire);

  const entries = HOST_IPC_FAMILIES['wave4-ssh'];
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === 'wave4-ssh');
  const bindings = assembleHostFamilies(manifest, assembly)['wave4-ssh'];
  assert.equal(entries.length, 3);
  assert.ok(entries.some(item => item.channel === SSH_DRAFT_GIT_CHANNEL));
  for (const unmounted of SSH_DIRECTORY_LEASE_CHANNELS) {
    assert.equal(entries.some(item => item.channel === unmounted), false);
    assert.equal(unmounted in bindings, false);
  }

  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries,
    bindings,
    instanceId,
    assertWritable: writable.assertWritable,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });

  let beforeSend: (() => void | Promise<void>) | undefined;
  const server = createHostServer({
    instanceId,
    token,
    events: eventHub,
    readSessionOwnerStamp,
    isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument: (doc: string, deliver: () => boolean) => {
          const stamp = readSessionOwnerStamp();
          return stamp && register(doc, stamp, deliver);
        },
      });
    },
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const handle = () => route.handle(request);
        const response = await (state.device ? runDeviceLinkInvokeContext({
          controllerDeviceId: 'phone',
          channel: request.channel,
        }, handle) : handle());
        if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
        const finalize = await response.prepareReply();
        return {
          ...response,
          prepareReply: async () => {
            const perturb = beforeSend;
            beforeSend = undefined;
            await perturb?.();
            return finalize;
          },
        };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function openWindow() {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const post = async (name: string, body: object, doc = document, extra = {}) => fetch(
      url + '/api/ipc/' + encodeURIComponent(name),
      {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? entries[0]!),
          ...extra,
        },
        body: JSON.stringify({ ...body, owner }),
      },
    );
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(s) { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent(event) { received.push(event); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      document,
      ticket,
      call: (name: string, args: unknown[] = [], documentTicket = ticket) =>
        post(name, { args, documentTicket }),
      plugin: (name: string, input: unknown) =>
        post(name, { args: [input], documentTicket: ticket }, document, { origin: 'https://plugin.invalid' }),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }

  return {
    state,
    openWindow,
    repoMain,
    repoDetached,
    repoWorktree,
    repoUnsaved,
    nonGitDir,
    detachedSha: detached.headSha,
    switchOwner,
    client,
    release: occupancy.release,
    hold() { state.held = true; state.generation += 1; },
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
  };
}

test('Domain 6 wave4-ssh assembly mounts git-context:get-for-ssh-draft end-to-end with synthetic local git ports and fails closed on every boundary', async t => {
  const f = await createDraftAssemblyFixture(t);
  const winA = await f.openWindow();
  const winB = await f.openWindow();

  const readOk = async (res: Response) => {
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    return body.result;
  };
  const expectDenied = async (res: Response) => {
    assert.ok(res.status >= 400, String(res.status));
    assert.equal((await res.json()).result, undefined);
  };

  assert.deepEqual(
    await readOk(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }])),
    { kind: 'branch', branch: 'main', shortSha: null },
  );
  assert.deepEqual(
    await readOk(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoDetached }])),
    { kind: 'detached', branch: null, shortSha: f.detachedSha },
  );
  assert.deepEqual(
    await readOk(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoWorktree }])),
    { kind: 'branch', branch: 'feat-wt', shortSha: null },
  );
  assert.equal(
    await readOk(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.nonGitDir }])),
    null,
  );

  const callsBeforeDenied = f.state.execCalls;
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoUnsaved }]));
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: 'relative/path' }]));
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: 'unknown-host', workingDir: f.repoMain }]));
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }], winB.ticket));
  assert.equal((await winA.plugin(SSH_DRAFT_GIT_CHANNEL, { remoteHostId: syntheticHostId, workingDir: f.repoMain })).status, 403);

  f.state.device = true;
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));
  f.state.device = false;

  f.state.ready = false;
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));
  f.state.ready = true;

  f.hold();
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));
  f.state.held = false;
  assert.equal(f.state.execCalls, callsBeforeDenied);

  f.beforeReply(() => { f.state.hostKeyEpoch += 1; });
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));

  f.beforeReply(async () => { await winA.retire(); });
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));
  await expectDenied(await winA.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));

  f.beforeReply(() => { f.switchOwner('owner-other'); });
  await expectDenied(await winB.call(SSH_DRAFT_GIT_CHANNEL, [{ remoteHostId: syntheticHostId, workingDir: f.repoMain }]));
});

async function createDirectoryLeaseCoreFixture(context: TestContext, withWindowSelector: boolean) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssh-dir-lease-d6-')));
  recordSlowFsProbe(root, context);
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const selectedDir = path.join(root, 'selected-root');
  const outsideDir = path.join(root, 'outside-root');
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  for (const dir of [profile, importSource, selectedDir, outsideDir]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(selectedDir, 'sub'));
  fs.writeFileSync(path.join(selectedDir, 'note.txt'), 'hello');
  fs.symlinkSync(outsideDir, path.join(selectedDir, 'escape-link'));

  const state = {
    held: false,
    generation: 0,
    active: true,
    ready: true,
    hostKeyEpoch: 1,
    loseCreateReceipt: false,
    execLabels: [] as string[],
    pickResult: selectedDir as string | null,
    forgeDevIno: false,
    wrongPurpose: false,
    wrongHostId: false,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() { assert.ok(state.active); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const lease = occupancy.admission;
  if (!lease) throw new Error('Expected host admission lease');
  const admittedLease = lease;

  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner-d6-dir', true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const db = new Database(path.join(ownerDir, 'dir-lease.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner-d6-dir');
  t.after(() => { clearCurrentDbClient(client); db.close(); });

  const unexpected = () => assert.fail('Unexpected SSH network call');
  const pool = createHostSshPool({
    configFiles: { user: path.join(root, 'unused-config'), managed: path.join(root, 'unused-managed') },
    owner: getActiveDataOwnerPushStamp,
    profileDir: profile,
    db: getCurrentDbClientSnapshot,
    isOwnerBoundaryPending: () => false,
    profileHold: () => state.held ? 'Held' : null,
    holdGeneration: () => state.generation,
    logger: { info: unexpected, warn: unexpected, debug: unexpected, error: unexpected },
    requestWindow: unexpected,
  });
  t.after(() => pool.close());
  pool.directory.hydrate([syntheticHostConfig], admittedLease.assertCurrent);
  context.mock.method(pool, 'captureActionTarget', async () => () => {});
  const host = pool.get(syntheticHostId)!;
  context.mock.method(host, 'getStatus', () => state.ready ? 'ready' : 'disconnected');
  context.mock.method(host, 'captureReadyHostKey', async () => {
    const epoch = state.hostKeyEpoch;
    return {
      fingerprint: 'synthetic-dir-key-' + epoch,
      assertCurrent: () => assert.equal(state.hostKeyEpoch, epoch),
    };
  });
  context.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    opts.beforeDispatch?.();
    if (opts.label) state.execLabels.push(opts.label);
    const out = spawnSync('/bin/sh', ['-c', command], {
      cwd: root,
      encoding: 'utf8',
      env: cleanChildEnv(root),
    });
    if (state.loseCreateReceipt && (opts.label === 'ssh-directory-create' || opts.label === 'ssh-directory-verify')) {
      throw new Error('Synthetic lost receipt after create');
    }
    return {
      stdout: out.stdout,
      stderr: out.stderr,
      exitCode: out.status,
      signal: out.signal,
      truncated: false,
    };
  });

  const selectChannel = 'test:ssh-directory-select-root';
  const testEntries: HostIpcEntry[] = [selectChannel, ...SSH_DIRECTORY_LEASE_CHANNELS].map(
    (channel): HostIpcEntry => ({
      channel,
      audience: ['local'],
      nativeOnly: true,
      documentScope: 'connection',
      access: 'write',
      contractVersion: 1,
      sender: 'trusted-app-renderer',
      params: [{ type: 'json' }],
      result: { type: 'json' },
    }),
  );

  const windowsByDoc = new Map<string, {
    win: SyntheticRootWindow;
    selector: ReturnType<typeof createSshRootSelectionCore> | null;
  }>();

  const core = createSshDirectoryLeaseCore({
    admission: () => admittedLease,
    holdGeneration: () => state.generation,
    pool: () => pool,
    selectRoot: withWindowSelector
      ? (registration, id, signal) => {
          const entry = windowsByDoc.get(registration.document);
          if (!entry) return Promise.resolve(null);
          if (!entry.selector) {
            const win = entry.win;
            const liveState = {
              window: win,
              registration,
              owner: getActiveDataOwnerPushStamp(),
              hostId: syntheticHostId,
            };
            const selectionPorts: SshRootSelectionPorts<typeof registration> = {
              current: () => liveState,
              onChange: () => () => {},
              async pick(sender, senderFrame, request) {
                if (state.pickResult === null) return null;
                const reply = {
                  purpose: (state.wrongPurpose ? 'ssh-draft' : request.purpose) as 'ssh-directory',
                  hostId: state.wrongHostId ? 'wrong-host' : request.hostId,
                  requestId: request.requestId,
                  sender,
                  senderFrame,
                  registration,
                  root: state.pickResult,
                };
                if (state.forgeDevIno) Object.assign(reply, { dev: '0', ino: '1' });
                return reply;
              },
            };
            entry.selector = createSshRootSelectionCore(win, registration, syntheticHostId, selectionPorts);
            t.after(() => entry.selector?.retire());
          }
          if (signal.aborted) return Promise.resolve(null);
          return entry.selector.selectRoot(registration, id, registration.signal);
        }
      : undefined,
  });

  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  t.after(controllers.close);
  const token = randomUUID();
  const instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId,
    entries: testEntries,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => {
      if (state.held) throw new Error('Profile held');
      admittedLease.assertCurrent();
    },
    isOwnerBoundaryPending: () => false,
    bindings: Object.fromEntries(testEntries.map(({ channel }) => [
      channel,
      async (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
        const captured = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, {
          assertCurrent: admittedLease.assertDeliveryCurrent,
        });
        assert.ok(captured);
        const scope = { ...captured, assertBeforeCommit: admittedLease.assertCurrent };
        if (channel === selectChannel) {
          return core.selectDirectoryRoot(ctx, scope, String(args[0] ?? syntheticHostId));
        }
        const action = core.bindDirectoryOperation(channel, ctx, scope);
        assert.ok(action);
        return action(args[0]);
      },
    ])),
  });

  const server = createHostServer({
    instanceId,
    token,
    events: createEventHub(),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    ipcRoute: route,
    connectController(caller: string, send: () => boolean) {
      const close = controllers.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument: (doc: string, deliver: () => boolean) => {
          const owner = getActiveDataOwnerPushStamp();
          return owner.dataOwnerId ? register(doc, owner, deliver) : null;
        },
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  let nextWindowId = 100;
  async function openSyntheticWindow() {
    const windowId = ++nextWindowId;
    const win = new SyntheticRootWindow(windowId, 'frame-' + windowId);
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const documentId = randomUUID();
    windowsByDoc.set(documentId, { win, selector: null });
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const post = (channel: string, body: object) => fetch(
      url + '/api/ipc/' + encodeURIComponent(channel),
      {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
          'x-cindy-ipc-contract': hostIpcFingerprint(testEntries.find(item => item.channel === channel) ?? testEntries[0]!),
        },
        body: JSON.stringify({ ...body, owner }),
      },
    );
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(s) { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      win,
      select: (hostId = syntheticHostId) => post(selectChannel, { args: [hostId], documentTicket: ticket }),
      call: (channel: string, payload: unknown) => post(channel, { args: [payload], documentTicket: ticket }),
    };
  }

  const docA = await openSyntheticWindow();
  const docB = await openSyntheticWindow();
  return { root, selectedDir, outsideDir, state, core, docA, docB, occupancy };
}

test('Domain 6 sshDirectoryLeaseCore fails closed without original-window selectRoot port and never auto-selects roots', async t => {
  const f = await createDirectoryLeaseCoreFixture(t, false);
  assert.equal(f.core.hasOriginalWindowRootSelector(), false);
  const sel = await f.docA.select();
  assert.equal(sel.status, 403);
  assert.equal((await sel.json()).error?.code, 'PERMISSION_DENIED');
  for (const ch of SSH_DIRECTORY_LEASE_CHANNELS) {
    const res = await f.docA.call(ch, { id: syntheticHostId, path: f.selectedDir });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error?.code, 'PERMISSION_DENIED');
  }
});

test('Domain 6 sshDirectoryLeaseCore enforces original-window selection, physical (dev, ino) lease, no escape, revocation and lost-receipt safety', async t => {
  const f = await createDirectoryLeaseCoreFixture(t, true);
  assert.equal(f.core.hasOriginalWindowRootSelector(), true);

  for (const ch of SSH_DIRECTORY_LEASE_CHANNELS) {
    const res = await f.docA.call(ch, { id: syntheticHostId, path: f.selectedDir });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error?.code, 'PERMISSION_DENIED');
  }

  f.state.pickResult = null;
  assert.equal((await f.docA.select()).status, 403);

  f.state.pickResult = f.selectedDir;
  f.state.forgeDevIno = true;
  assert.equal((await f.docA.select()).status, 403);
  f.state.forgeDevIno = false;

  f.state.wrongPurpose = true;
  assert.equal((await f.docA.select()).status, 403);
  f.state.wrongPurpose = false;

  f.state.wrongHostId = true;
  assert.equal((await f.docA.select()).status, 403);
  f.state.wrongHostId = false;

  const grantRes = await f.docA.select();
  assert.equal(grantRes.status, 200);
  assert.deepEqual((await grantRes.json()).result, { resolvedPath: f.selectedDir });

  assert.equal(
    (await f.docB.call('maker:remote-ssh:stat-remote-path', { id: syntheticHostId, path: f.selectedDir })).status,
    403,
  );

  const statDirRes = await f.docA.call('maker:remote-ssh:stat-remote-path', {
    id: syntheticHostId,
    path: path.join(f.selectedDir, 'sub'),
  });
  assert.equal(statDirRes.status, 200);
  assert.deepEqual((await statDirRes.json()).result, { resolvedPath: path.join(f.selectedDir, 'sub'), kind: 'dir' });

  const statFileRes = await f.docA.call('maker:remote-ssh:stat-remote-path', {
    id: syntheticHostId,
    path: path.join(f.selectedDir, 'note.txt'),
  });
  assert.equal(statFileRes.status, 200);
  assert.deepEqual((await statFileRes.json()).result, { resolvedPath: path.join(f.selectedDir, 'note.txt'), kind: 'file' });

  const statMissingRes = await f.docA.call('maker:remote-ssh:stat-remote-path', {
    id: syntheticHostId,
    path: path.join(f.selectedDir, 'absent'),
  });
  assert.equal(statMissingRes.status, 200);
  assert.deepEqual((await statMissingRes.json()).result, { resolvedPath: path.join(f.selectedDir, 'absent'), kind: 'missing' });

  const listRes = await f.docA.call('maker:remote-ssh:list-remote-dir', {
    id: syntheticHostId,
    path: f.selectedDir,
  });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()).result as { resolvedPath: string; entries: Array<{ name: string; kind: string }> };
  assert.equal(listed.resolvedPath, f.selectedDir);
  assert.deepEqual(
    listed.entries.map(item => [item.name, item.kind]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    [['escape-link', 'symlink'], ['sub', 'dir']],
  );

  const createdPath = path.join(f.selectedDir, 'nested', 'leaf');
  const createRes = await f.docA.call('maker:remote-ssh:mkdir-p-remote', {
    id: syntheticHostId,
    path: createdPath,
  });
  assert.equal(createRes.status, 200);
  assert.deepEqual((await createRes.json()).result, { resolvedPath: createdPath });
  assert.equal(fs.lstatSync(createdPath).isDirectory(), true);

  for (const escaped of [
    f.outsideDir,
    path.join(f.selectedDir, '..', 'outside-root', 'pwn'),
    path.join(f.selectedDir, 'escape-link', 'pwn'),
  ]) {
    const res = await f.docA.call('maker:remote-ssh:mkdir-p-remote', { id: syntheticHostId, path: escaped });
    assert.ok(res.status >= 400, escaped);
  }
  assert.equal(fs.existsSync(path.join(f.outsideDir, 'pwn')), false);

  const symlinkStatRes = await f.docA.call('maker:remote-ssh:stat-remote-path', {
    id: syntheticHostId,
    path: path.join(f.selectedDir, 'escape-link'),
  });
  assert.ok(symlinkStatRes.status >= 400);

  const lostDir = path.join(f.selectedDir, 'lost-receipt-dir');
  f.state.execLabels.length = 0;
  f.state.loseCreateReceipt = true;
  const lostRes = await f.docA.call('maker:remote-ssh:mkdir-p-remote', { id: syntheticHostId, path: lostDir });
  assert.ok(lostRes.status >= 400);
  assert.equal((await lostRes.json()).error?.code, 'RESULT_UNKNOWN');
  f.state.loseCreateReceipt = false;
  assert.equal(fs.lstatSync(lostDir).isDirectory(), true);
  assert.deepEqual(f.state.execLabels, ['ssh-directory-create', 'ssh-directory-verify']);
  f.state.execLabels.length = 0;
  const retryRes = await f.docA.call('maker:remote-ssh:mkdir-p-remote', { id: syntheticHostId, path: lostDir });
  assert.equal(retryRes.status, 200);
  assert.deepEqual((await retryRes.json()).result, { resolvedPath: lostDir });
  assert.deepEqual(f.state.execLabels, ['ssh-directory-verify']);

  f.state.held = true;
  f.state.generation += 1;
  assert.ok((await f.docA.call('maker:remote-ssh:stat-remote-path', { id: syntheticHostId, path: f.selectedDir })).status >= 400);
  f.state.held = false;

  const swapped = path.join(f.root, 'swapped-root');
  fs.mkdirSync(swapped);
  const displaced = path.join(f.root, 'old-root');
  fs.renameSync(f.selectedDir, displaced);
  fs.renameSync(swapped, f.selectedDir);
  const swappedRes = await f.docA.call('maker:remote-ssh:stat-remote-path', { id: syntheticHostId, path: f.selectedDir });
  assert.ok(swappedRes.status >= 400);
  fs.renameSync(f.selectedDir, swapped);
  fs.renameSync(displaced, f.selectedDir);

  f.docA.win.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, 'https://other.invalid');
  const navRes = await f.docA.call('maker:remote-ssh:stat-remote-path', { id: syntheticHostId, path: f.selectedDir });
  assert.equal(navRes.status, 403);
  assert.equal((await navRes.json()).error?.code, 'PERMISSION_DENIED');

  const grantBRes = await f.docB.select();
  assert.equal(grantBRes.status, 200);
  f.docB.win.emit('render-process-gone');
  const goneRes = await f.docB.call('maker:remote-ssh:list-remote-dir', { id: syntheticHostId, path: f.selectedDir });
  assert.equal(goneRes.status, 403);
  assert.equal((await goneRes.json()).error?.code, 'PERMISSION_DENIED');
});
