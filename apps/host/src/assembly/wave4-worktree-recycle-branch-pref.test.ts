import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import nativeFs, { existsSync, lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Maker, createConsoleLogger } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { getClaudeSessionBackgroundActivity } from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createRecoveryArchive } from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { subscribeWorktreeRecycleEvents } from '../../../desktop/src/main/worktree/recycleEvents.js';
import { newRecycleRecord, recycleJournalRoot, writeRecycleRecord } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { formatDirectoryIdentity } from '../../../desktop/src/main/worktree/resourceSafety.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import type { WorktreeRecycleStatus } from '../../../desktop/src/shared/worktreeRecycle.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createDesktopScanner } from '../agent/profile-coexistence.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import type { NewMakerWorktreeBranchPreferenceSnapshot } from '../agent/worktree-branch-preferences.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { batchOneSources, batchThreeSources, createSessionControlAdmission } from './wiring/services.js';
import { wave4MaintenanceAssembly } from './wave4-maintenance.js';
import { wireWave4Maintenance } from './wiring/wave4-maintenance.js';
import { wireWave4SessionTools } from './wiring/wave4-session-tools.js';

const RECYCLE_LIST = 'worktree-recycle:list';
const RECYCLE_CONTROL = 'worktree-recycle:control';
const sentChannel = (channel: string) => (channel.startsWith('worktree-recycle:') ? `${channel}:v2` : channel);
const BRANCH_PREF_APPLY = 'maker:apply-new-maker-worktree-branch-pref';
const BRANCH_PREF_GET = 'maker:get-new-maker-worktree-branch-pref';

interface PublishedEvent {
  type?: string;
  channel?: string;
  payload?: unknown;
  ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number };
}

interface FixtureOptions {
  withCredentials?: boolean;
  suspended?: () => boolean;
}

interface FixtureState {
  held: boolean;
  generation: number;
  device: boolean;
  decryptMode: 'valid' | 'wrong';
  dropStream: string | null;
  deniedStatus: number | null;
  swapChannel: string | null;
  savedTicket: string | null;
  swapped: boolean;
}

async function createDomain4Fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-d4-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  const repo = path.join(root, 'repo');
  const tree = path.join(root, 'tree');
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(path.join(profile, '.dev-instances'), { recursive: true });
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;

  const git = (...args: string[]) => execFileSync(
    'git',
    ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  git('init', '-q', '-b', 'main', repo);
  git('-C', repo, 'commit', '--allow-empty', '-qm', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'recycle-topic', tree);
  await fs.writeFile(path.join(tree, 'preserved.txt'), 'keep-me\n');

  const state: FixtureState = {
    held: false,
    generation: 0,
    device: false,
    decryptMode: 'valid',
    dropStream: null,
    deniedStatus: null,
    swapChannel: null,
    savedTicket: null,
    swapped: false,
  };
  const toggleHold = () => { state.held = !state.held; state.generation++; };
  const lifetime = new AbortController();
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile,
    importSource: source,
    assertCurrent: () => lifetime.signal.throwIfAborted(),
    verifyRetirement: async profilePath => ({
      profile: profilePath,
      inventory: 'complete',
      writerPids: await createDesktopScanner(profilePath)(),
      telegram: 'unused',
      discord: 'unused',
      feishu: 'unused',
    }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);

  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner-a', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-a',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  opened.db.prepare(
    `INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, worktree_path, project_dir, remote_host_id, created_at, updated_at)
     VALUES ('sess-recycle', 'recycle', 'desktop', 'archived', 'worktree', ?, ?, ?, NULL, 1, 1)`,
  ).run(tree, tree, repo);

  const meta: WorktreeMeta = {
    sessionId: 'sess-recycle',
    path: tree,
    name: 'recycle-topic',
    baseRepo: repo,
    branch: 'recycle-topic',
    sourceBranch: 'main',
    createdAt: new Date(0).toISOString(),
  };
  const record = await newRecycleRecord(meta);
  record.directoryIdentity = formatDirectoryIdentity(lstatSync(tree, { bigint: true }));
  await writeRecycleRecord(record);
  const registryFile = path.join(profile, 'worktrees.json');
  const registryBackup = `${registryFile}.bak`;
  await fs.writeFile(registryBackup, JSON.stringify({ worktrees: { [meta.sessionId]: meta } }));

  const events = createEventHub();
  const published: PublishedEvent[] = [];
  const rawPublish = events.publish.bind(events);
  events.publish = (event: PublishedEvent) => {
    published.push(event);
    return rawPublish(event);
  };

  const holdGeneration = () => state.generation;
  const maker = new Maker({
    agents: {},
    storage: new OwnerSessionStorage({ db: () => client }),
    logger: createConsoleLogger('domain4-fixture'),
  });
  const sessionControlAdmission = createSessionControlAdmission(
    lease,
    () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp()),
    onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: events,
    statDirectory: fs.stat,
    readSession: getSessionRowSnapshotStrict,
    sessionControlAdmission,
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration,
    assertWritable: lease.assertCurrent,
  };
  const heldReason = () => (state.held ? 'held' : null);
  const deny = (): never => assert.fail('Unexpected unrelated service');
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission,
    instanceId: 'host',
    profileDir: profile,
    admission: () => lease,
    heldReason,
    maker: () => maker,
    orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
    },
  }));
  const scheduler = createHostScheduler({ profileHold: heldReason } as Parameters<typeof createHostScheduler>[0]);
  const maintenance = createMaintenanceServices({
    current: sessionControlAdmission.current,
    holdGeneration,
    assertWritable: lease.assertCurrent,
    scheduler,
    receiver: () => null,
    provisioning: () => null,
  });

  const cipherMap = new Map<string, string>();
  const wrongKeyBase64 = randomBytes(32).toString('base64');
  const credentials = options.withCredentials === false ? null : {
    decrypt(encoded: string) {
      if (state.decryptMode === 'wrong') return wrongKeyBase64;
      const value = cipherMap.get(encoded);
      if (!value) throw new Error('unknown encrypted key');
      return value;
    },
  };

  const services = {
    profileDir: profile,
    admission: lease,
    eventHub: events,
    runtime: { owner: 'owner-a' },
    inputQueue: queue,
    agentGraph: { maker },
    layout,
    account: { realm: 'global', authenticated: false },
    sessionControlAdmission,
    hostLog: console,
    hostWriteRefusal: heldReason,
    captureMaintenance: maintenance.capture,
    assertHostIpcWritable: lease.assertCurrent,
    taskWriteAdmission,
    captureWave4: owners.capture,
    captureMakerMemory: () => null,
    orca: null,
    plugins: null,
    companionAssembly: null,
    hostSsh: null,
    accountUser: null,
    currentDeviceId: 'dev-1',
    currentSessionToken: null,
    serverApi: null,
    listProviders: async () => ({ providers: [] }),
    currentGateway: () => null,
  };

  const batch = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0], {
    current,
    account: deny as never,
    modelAccess: deny as never,
    config: deny as never,
    modelGroups: deny as never,
    fallback: deny as never,
    observeControl: deny as never,
    invalidateBot: deny as never,
  });
  const suspendedView = options.suspended
    ? { isRetrySuspended: () => options.suspended!() }
    : null;
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current,
    layout,
    credentials,
    recycleMaintenance: suspendedView ? () => suspendedView : undefined,
    idleMaintenance: () => null,
    plugins: () => null,
    groupEntry: () => null,
    market: { catalog: deny } as never,
    refresh: deny,
    invalidate: deny,
    sessionCreated: deny,
    codexAuthInjection: deny,
    background: getClaudeSessionBackgroundActivity,
    getScheduler: scheduler.getSchedulerIfInitialized,
  });
  (await owners.beginStartup())({ current, batch, third, rotate: deny, im: { official: deny } });

  const families = HOST_FAMILY_ASSEMBLY.filter(
    f => f.family === 'wave4-maintenance' || f.family === 'wave4-session-tools' || f.family === 'new-maker-preferences',
  );
  const sources = {
    ...services,
    assertWritable: lease.assertCurrent,
    localDbAdmission: taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
    ...wireWave4Maintenance(services),
    ...wireWave4SessionTools(services),
  };
  const ctx = createHostAssemblyContext(sources as unknown as Parameters<typeof createHostAssemblyContext>[0], families);
  const assembled = assembleHostFamilies(families, ctx);
  const bindings = {
    ...assembled['wave4-maintenance'],
    ...assembled['wave4-session-tools'],
    ...assembled['new-maker-preferences'],
  };
  const entries = [
    ...HOST_IPC_FAMILIES['wave4-maintenance'],
    ...HOST_IPC_FAMILIES['wave4-session-tools'],
    ...HOST_IPC_FAMILIES['new-maker-preferences'],
  ];
  const reports: Array<{ channel?: string; outcome?: string; detail?: string }> = [];
  const route = createHostIpcRoute({
    instanceId: 'host',
    entries,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: ctx.assertWritable,
    log: (report: { channel?: string; outcome?: string; detail?: string }) => reports.push(report),
    bindings: Object.fromEntries(Object.entries(bindings).map(([channel, invoke]) => [
      channel,
      (args: readonly unknown[], req: HostIpcHandlerContext) => (
        state.device
          ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => invoke(args, req))
          : invoke(args, req)
      ),
    ])),
  });

  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host',
    token,
    nativeWindowPublicKey,
    ipcRoute: route,
    events,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send);
      const attach = off.registerDocument;
      return Object.assign(off, {
        registerDocument: (id: string, publish: () => boolean) => attach(id, getActiveDataOwnerPushStamp(), publish),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  t.after(async () => {
    for (const sse of streams) sse.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    state.held = false;
    await owners.retire();
    await maintenance.retire();
    await queue.dispose();
    sessionControlAdmission.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    await fs.rm(root, { recursive: true, force: true });
    assert.deepEqual(reports.filter(r => r.outcome === 'result_mismatch'), []);
  });

  interface MockFrame { parent: MockFrame | null; isDestroyed(): boolean; url: string }
  interface MockWindow { webContents: EventEmitter & { mainFrame: MockFrame; isDestroyed(): boolean }; kind: string; isDestroyed(): boolean }
  const windows = new Map<unknown, MockWindow>();
  const roles = createHostWindowRoles({
    main: () => ([...windows.values()].find(w => w.kind === 'main') ?? null) as unknown as Electron.BrowserWindow | null,
    fromSender: sender => (windows.get(sender) ?? null) as unknown as Electron.BrowserWindow | null,
    secondary: w => (w as unknown as MockWindow).kind === 'secondary',
    trusted: w => windows.get((w as unknown as MockWindow).webContents) === (w as unknown as MockWindow),
    shell: address => address === 'file:///index.html',
  });
  const owner = getActiveDataOwnerPushStamp();
  const stream = { instance: 'host', owner, id: randomUUID(), signal: lifetime.signal };
  const headers = {
    authorization: 'Bearer ' + token,
    'x-cindy-host-instance': 'host',
    'x-cindy-model-connection': stream.id,
    'x-cindy-host-owner': owner.dataOwnerId!,
    'x-cindy-host-owner-generation': String(owner.ownerGeneration),
  };
  const ready = Promise.withResolvers<void>();
  const sse = startHostEventStream({
    confirmations: true,
    wallpaperProgress: {
      owner: getActiveDataOwnerPushStamp,
      connection: () => stream,
      onReady(port) { roles.ready(port); ready.resolve(); },
    },
    onState: () => {},
    onEvent: () => {},
    onError: ready.reject,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
  });
  streams.push(sse);
  await ready.promise;

  type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, IpcHandler>();
  const proxy = createHostIpcProxy({
    windows: roles,
    baseUrl: url,
    token,
    instanceId: 'host',
    modelConnection: () => stream,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => assert.fail('Unexpected authentication change'),
    fetch: async (target, init) => {
      const targetUrl = String(target);
      if (state.dropStream && targetUrl.endsWith(encodeURIComponent(state.dropStream))) {
        const reqHeaders = new Headers(init?.headers);
        reqHeaders.delete('x-cindy-model-connection');
        const response = await fetch(target, { ...init, headers: reqHeaders });
        state.deniedStatus = response.status;
        return response;
      }
      if (state.swapChannel && typeof init?.body === 'string' && targetUrl.endsWith(encodeURIComponent(state.swapChannel))) {
        const body = JSON.parse(init.body) as { documentTicket?: string };
        if (body.documentTicket) {
          if (!state.savedTicket) {
            state.savedTicket = body.documentTicket;
          } else {
            assert.notEqual(body.documentTicket, state.savedTicket);
            init = { ...init, body: JSON.stringify({ ...body, documentTicket: state.savedTicket }) };
            state.swapped = true;
          }
        }
      }
      return fetch(target, init);
    },
  });
  const eventHandlers = new Map<string, (...args: unknown[]) => void>();
  registerHostIpcProxies({
    proxy,
    entries,
    ipcMain: {
      handle: (key: string, handler: unknown) => { handlers.set(key, handler as IpcHandler); },
      removeHandler: (key: string) => { handlers.delete(key); },
      on: (key: string, handler: (...args: unknown[]) => void) => { eventHandlers.set(key, handler); },
      removeAllListeners: (key: string) => { eventHandlers.delete(key); },
    } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
    admit: {
      'trusted-app-renderer': event => assert.ok(windows.has(event.sender)),
      'trusted-main-shell-renderer': () => assert.fail('Unexpected main-shell sender'),
      'trusted-main-window-main-frame': () => assert.fail('Unexpected main-window sender'),
    },
  });

  function openWindow(kind: 'main' | 'secondary' | 'other') {
    let dead = false;
    const frame: MockFrame = {
      parent: null,
      isDestroyed: () => dead,
      url: 'file:///index.html' + (kind === 'secondary' ? '?secondaryWindow=1' : ''),
    };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => dead });
    const win: MockWindow = { webContents: sender, kind, isDestroyed: () => dead };
    windows.set(sender, win);
    return {
      send: <R = unknown>(channel: string, args: unknown[] = []) =>
        handlers.get(channel)!({ sender, senderFrame: frame }, ...args) as Promise<R>,
      navigate: () => { sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); },
      close: () => { dead = true; sender.emit('destroyed'); windows.delete(sender); },
    };
  }

  async function attachArchive() {
    const key = randomBytes(32);
    const tokenKey = `enc-${randomUUID()}`;
    cipherMap.set(tokenKey, key.toString('base64'));
    record.archive = await createRecoveryArchive(tree, record.id, recycleJournalRoot(), key, tokenKey, randomBytes(12));
    await writeRecycleRecord(record);
    return record.archive;
  }

  const journalFile = path.join(recycleJournalRoot(), `${record.id}.json`);
  const readJournal = async () => JSON.parse(await fs.readFile(journalFile, 'utf8')) as {
    retryPolicy?: { state: string };
    reason?: string;
    discardSubmodules?: string;
  };
  const assertTreeUntouched = async () => {
    assert.equal(existsSync(path.join(tree, '.git')), true);
    assert.equal(await fs.readFile(path.join(tree, 'preserved.txt'), 'utf8'), 'keep-me\n');
  };

  return {
    root,
    profile,
    repo,
    tree,
    meta,
    record,
    db: opened.db,
    state,
    published,
    registryFile,
    registryBackup,
    journalFile,
    toggleHold,
    releaseLease: () => occupancy.release(),
    openWindow,
    attachArchive,
    readJournal,
    assertTreeUntouched,
    switchOwner: () => commitVolatileAppSession('cloud', 'owner-b', true),
  };
}

test('worktree-recycle:list is strictly read-only, honors suspension and filters stale generations', async t => {
  let suspended = false;
  const f = await createDomain4Fixture(t, { suspended: () => suspended });
  const main = f.openWindow('main');
  const secondary = f.openWindow('secondary');

  const first = await main.send<WorktreeRecycleStatus[]>(RECYCLE_LIST);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0], {
    id: f.record.id,
    generation: f.record.generation,
    name: 'recycle-topic',
    path: f.tree,
    state: 'retrying',
    failures: 0,
    reason: 'pending',
  });
  assert.equal(existsSync(f.registryFile), false);
  assert.equal(existsSync(f.registryBackup), true);

  suspended = true;
  const paused = await secondary.send<WorktreeRecycleStatus[]>(RECYCLE_LIST);
  assert.equal(paused[0]?.state, 'paused');
  assert.equal(paused[0]?.reason, 'failed');

  await fs.writeFile(f.registryBackup, JSON.stringify({
    worktrees: { [f.meta.sessionId]: { ...f.meta, generation: 'newer-generation' } },
  }));
  assert.deepEqual(await main.send<WorktreeRecycleStatus[]>(RECYCLE_LIST), []);
  assert.equal(existsSync(f.registryFile), false);
  await f.assertTreeUntouched();
});

test('worktree-recycle:control updates journal, verifies archives, broadcasts worktree:changed and never deletes worktrees', async t => {
  const f = await createDomain4Fixture(t);
  await f.attachArchive();
  const main = f.openWindow('main');
  const opportunities: string[] = [];
  const off = subscribeWorktreeRecycleEvents(event => {
    if (event.opportunity) opportunities.push(event.resourceId);
  });
  t.after(off);

  await main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]);
  const afterKeep = await f.readJournal();
  assert.equal(afterKeep.retryPolicy?.state, 'kept');
  assert.equal(afterKeep.reason, 'user-kept');
  assert.equal(opportunities.length, 0);
  const keepPush = f.published.filter(e => e.type === 'plugin_push' && e.channel === 'worktree:changed');
  assert.equal(keepPush.length, 1);
  assert.deepEqual(keepPush[0]?.payload, { sessionId: '' });
  assert.equal(keepPush[0]?.ownerStamp?.dataOwnerId, 'owner-a');
  await f.assertTreeUntouched();

  f.state.decryptMode = 'wrong';
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'retry' }]));
  assert.equal((await f.readJournal()).retryPolicy?.state, 'kept');
  assert.equal(opportunities.length, 0);
  assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 1);

  f.state.decryptMode = 'valid';
  f.db.exec("UPDATE sessions SET status='running' WHERE id='sess-recycle'");
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'retry' }]));
  assert.equal((await f.readJournal()).retryPolicy?.state, 'kept');
  f.db.exec("UPDATE sessions SET status='archived' WHERE id='sess-recycle'");

  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: 'stale-gen', action: 'retry' }]));
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: 'not-hex', generation: f.record.generation, action: 'retry' }]));

  await main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'retry' }]);
  const afterRetry = await f.readJournal();
  assert.equal(afterRetry.retryPolicy?.state, 'retrying');
  assert.equal(afterRetry.reason, undefined);
  assert.equal(opportunities.length, 1);
  assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 2);
  await f.assertTreeUntouched();

  await fs.rename(f.tree, `${f.tree}.moved`);
  await fs.mkdir(f.tree);
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]));
  assert.equal((await f.readJournal()).retryPolicy?.state, 'retrying');
  await fs.rm(f.tree, { recursive: true, force: true });
  await fs.rename(`${f.tree}.moved`, f.tree);
  await f.assertTreeUntouched();
});

test('worktree-recycle:list:v2 names the submodule problem while the original channel keeps its published reasons', async () => {
  const reasons = ['submodule', 'submodule-dirty', 'submodule-unpushed', 'locked'];
  const rows = reasons.map(reason => ({
    id: 'a'.repeat(64), generation: 'g1', name: 'fixture', path: '/fixture', state: 'paused', failures: 1, reason,
  }));
  const bindings = wave4MaintenanceAssembly.bind({
    maintenanceOperation: async () => rows,
  } as unknown as Parameters<typeof wave4MaintenanceAssembly.bind>[0]);
  const read = async (channel: 'worktree-recycle:list' | 'worktree-recycle:list:v2') =>
    (await bindings[channel]([], {} as HostIpcHandlerContext) as WorktreeRecycleStatus[]).map(row => row.reason);
  assert.deepEqual(await read('worktree-recycle:list:v2'), reasons);
  assert.deepEqual(await read('worktree-recycle:list'), ['submodule', 'submodule', 'submodule', 'locked']);
});

test('worktree-recycle:control accepts a delete decision only for a submodule pause', async t => {
  const f = await createDomain4Fixture(t);
  const main = f.openWindow('main');
  const discard = () => main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'discard' }]);
  await assert.rejects(discard());
  await writeRecycleRecord({
    ...f.record, reason: 'submodule-dirty', retryPolicy: { state: 'paused', failures: 1, failedWorkMs: 0 },
  });
  assert.equal((await main.send<WorktreeRecycleStatus[]>(RECYCLE_LIST))[0]?.reason, 'submodule-dirty');
  await discard();
  const resumed = await f.readJournal();
  assert.match(resumed.discardSubmodules ?? '', /^[a-f0-9]{64}$/);
  assert.equal(resumed.retryPolicy?.state, 'retrying');
  await f.assertTreeUntouched();
});

test('worktree-recycle:control retry fails closed when recovery archive verifier credentials are absent', async t => {
  const f = await createDomain4Fixture(t, { withCredentials: false });
  await f.attachArchive();
  const main = f.openWindow('main');
  const before = await fs.readFile(f.journalFile, 'utf8');
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'retry' }]));
  assert.equal(await fs.readFile(f.journalFile, 'utf8'), before);
  assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 0);
  await f.assertTreeUntouched();
});

test('maker:apply-new-maker-worktree-branch-pref persists revisions, broadcasts push and rejects invalid params', async t => {
  const f = await createDomain4Fixture(t);
  const main = f.openWindow('main');
  const secondary = f.openWindow('secondary');

  assert.equal(await main.send(BRANCH_PREF_GET, [{ baseRepo: f.repo }]), null);

  const first = await main.send<NewMakerWorktreeBranchPreferenceSnapshot>(BRANCH_PREF_APPLY, [{
    baseRepo: f.repo,
    sourceBranch: 'main',
  }]);
  assert.deepEqual(first, { baseRepo: path.resolve(f.repo), sourceBranch: 'main', revision: 1 });

  const readBack = await main.send<NewMakerWorktreeBranchPreferenceSnapshot>(BRANCH_PREF_GET, [{ baseRepo: f.repo }]);
  assert.deepEqual(readBack, first);

  const second = await secondary.send<NewMakerWorktreeBranchPreferenceSnapshot>(BRANCH_PREF_APPLY, [{
    baseRepo: f.repo,
    sourceBranch: '  release/v2  ',
  }]);
  assert.deepEqual(second, { baseRepo: path.resolve(f.repo), sourceBranch: 'release/v2', revision: 2 });

  const pushes = f.published.filter(e => e.type === 'plugin_push' && e.channel === 'maker:new-maker-worktree-branch:changed');
  assert.equal(pushes.length, 2);
  assert.deepEqual(pushes[1]?.payload, second);
  assert.equal(pushes[1]?.ownerStamp?.dataOwnerId, 'owner-a');

  await assert.rejects(main.send(BRANCH_PREF_APPLY, [{ baseRepo: 'relative/path', sourceBranch: 'main' }]));
  await assert.rejects(main.send(BRANCH_PREF_APPLY, [{ baseRepo: f.repo, sourceBranch: '   ' }]));
  await assert.rejects(main.send(BRANCH_PREF_APPLY, [{ baseRepo: `${f.repo}\0bad`, sourceBranch: 'main' }]));
  assert.deepEqual(await main.send(BRANCH_PREF_GET, [{ baseRepo: f.repo }]), second);
  assert.equal(f.published.filter(e => e.channel === 'maker:new-maker-worktree-branch:changed').length, 2);
  await f.assertTreeUntouched();
});

test('all three channels enforce document ownership, role, Device Link, hold, owner-switch and lease boundaries', async t => {
  const f = await createDomain4Fixture(t);
  const main = f.openWindow('main');
  const secondary = f.openWindow('secondary');
  const other = f.openWindow('other');
  const beforeJournal = await fs.readFile(f.journalFile, 'utf8');

  const cases: Array<[string, unknown[]]> = [
    [RECYCLE_LIST, []],
    [RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]],
    [BRANCH_PREF_APPLY, [{ baseRepo: f.repo, sourceBranch: 'topic' }]],
  ];

  for (const [channel, args] of cases) {
    await assert.rejects(other.send(channel, args), `non-session role should fail for ${channel}`);

    f.state.dropStream = sentChannel(channel);
    f.state.deniedStatus = null;
    await assert.rejects(main.send(channel, args), `missing stream should fail for ${channel}`);
    assert.equal(f.state.deniedStatus, 403, channel);
    f.state.dropStream = null;

    f.state.device = true;
    await assert.rejects(main.send(channel, args), `device link should fail for ${channel}`);
    f.state.device = false;

    f.toggleHold();
    await assert.rejects(main.send(channel, args), `active hold should fail for ${channel}`);
    f.toggleHold();
  }

  f.state.swapChannel = sentChannel(RECYCLE_LIST);
  await main.send(RECYCLE_LIST);
  await assert.rejects(secondary.send(RECYCLE_LIST));
  assert.equal(f.state.swapped, true);
  f.state.swapChannel = null;

  assert.equal(await fs.readFile(f.journalFile, 'utf8'), beforeJournal);
  assert.equal(await main.send(BRANCH_PREF_GET, [{ baseRepo: f.repo }]), null);

  secondary.navigate();
  await assert.rejects(secondary.send(RECYCLE_LIST));
  await assert.rejects(secondary.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]));
  await assert.rejects(secondary.send(BRANCH_PREF_APPLY, [{ baseRepo: f.repo, sourceBranch: 'late' }]));

  f.switchOwner();
  await assert.rejects(main.send(RECYCLE_LIST));
  await assert.rejects(main.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]));
  await assert.rejects(main.send(BRANCH_PREF_APPLY, [{ baseRepo: f.repo, sourceBranch: 'late' }]));
  assert.equal(await fs.readFile(f.journalFile, 'utf8'), beforeJournal);
  await f.assertTreeUntouched();
});

for (const transition of ['hold', 'lease', 'document', 'owner'] as const) {
  test(`worktree-recycle:control post-commit ${transition} preserves single delivery on hold and blocks retirement`, async t => {
    const f = await createDomain4Fixture(t);
    const win = f.openWindow('main');
    const off = subscribeWorktreeRecycleEvents(event => {
      if (event.opportunity) return;
      if (transition === 'hold') f.toggleHold();
      if (transition === 'lease') f.releaseLease();
      if (transition === 'document') win.navigate();
      if (transition === 'owner') f.switchOwner();
    });
    t.after(off);

    const pending = win.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'retry' }]);
    if (transition === 'hold') {
      await pending;
      assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 1);
    } else {
      await assert.rejects(pending);
      assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 0);
    }
    assert.equal((await f.readJournal()).retryPolicy?.state, 'retrying');
    await f.assertTreeUntouched();
  });
}

test('worktree-recycle:control aborts before journal commit when hold starts mid-flight', async t => {
  const f = await createDomain4Fixture(t);
  const win = f.openWindow('main');
  const before = await fs.readFile(f.journalFile, 'utf8');
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof realOpen>) => {
    const handle = await realOpen(...args);
    if (String(args[0]).endsWith('.tmp') && args[1] === 'wx') f.toggleHold();
    return handle;
  });
  await assert.rejects(win.send(RECYCLE_CONTROL, [{ id: f.record.id, generation: f.record.generation, action: 'keep' }]));
  assert.equal(f.state.held, true);
  assert.equal(await fs.readFile(f.journalFile, 'utf8'), before);
  assert.equal(f.published.filter(e => e.channel === 'worktree:changed').length, 0);
  await f.assertTreeUntouched();
});

for (const transition of ['hold', 'lease', 'owner'] as const) {
  test(`maker:apply-new-maker-worktree-branch-pref post-commit ${transition} delivers only on hold`, async t => {
    const f = await createDomain4Fixture(t);
    const win = f.openWindow('main');
    const prefFile = path.join(f.profile, 'new-maker-worktree-branch-preferences.json');
    assert.equal(existsSync(prefFile), false);
    let transitions = 0;
    const inspect = nativeFs.lstatSync;
    t.mock.method(nativeFs, 'lstatSync', (...args: Parameters<typeof inspect>) => {
      const stat = inspect(...args);
      const name = path.basename(String(args[0]));
      if (stat || !name.startsWith(path.basename(prefFile) + '.') || !name.endsWith('.tmp')) return stat;
      const committed = JSON.parse(nativeFs.readFileSync(prefFile, 'utf8')) as {
        preferences: Record<string, NewMakerWorktreeBranchPreferenceSnapshot>;
      };
      assert.equal(committed.preferences[path.resolve(f.repo)]?.revision, 1);
      assert.equal(committed.preferences[path.resolve(f.repo)]?.sourceBranch, 'post-commit-branch');
      transitions++;
      if (transition === 'hold') f.toggleHold();
      if (transition === 'lease') f.releaseLease();
      if (transition === 'owner') f.switchOwner();
      return stat;
    });
    const pending = win.send<NewMakerWorktreeBranchPreferenceSnapshot>(BRANCH_PREF_APPLY, [{
      baseRepo: f.repo,
      sourceBranch: 'post-commit-branch',
    }]);
    if (transition === 'hold') {
      const result = await pending;
      assert.equal(result.revision, 1);
      assert.equal(result.sourceBranch, 'post-commit-branch');
      assert.equal(f.published.filter(e => e.channel === 'maker:new-maker-worktree-branch:changed').length, 1);
    } else {
      await assert.rejects(pending);
      assert.equal(f.published.filter(e => e.channel === 'maker:new-maker-worktree-branch:changed').length, 0);
    }
    assert.equal(transitions, 1);
    const persisted = JSON.parse(await fs.readFile(prefFile, 'utf8')) as {
      preferences: Record<string, NewMakerWorktreeBranchPreferenceSnapshot>;
    };
    assert.equal(persisted.preferences[path.resolve(f.repo)]?.revision, 1);
    assert.equal(persisted.preferences[path.resolve(f.repo)]?.sourceBranch, 'post-commit-branch');
    await f.assertTreeUntouched();
    if (transition === 'hold' && process.env.CINDY_TEST_SLOW_FS === '1') {
      const proof = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as
        | { seed: number; min: number; max: number; first: number[] }
        | undefined;
      assert.ok(proof);
      assert.equal(proof.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
      const positive = proof.first.filter(ms => ms > 0);
      assert.ok(positive.length > 0);
      t.diagnostic(
        `slow-fs seed=${proof.seed} positive=${positive.length} max-ms=${Math.max(...positive)} delays-ms=${proof.first.join(',')}`,
      );
    }
  });
}
