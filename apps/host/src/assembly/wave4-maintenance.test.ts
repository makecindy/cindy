import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { realpathSync } from 'node:fs';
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
import { GLOBAL_MEMORY_TIDY_STATE_FILE } from '../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { startIdleWorktreeMaintenance } from '../../../desktop/src/main/mcp-integrations/idleImWorktrees.js';
import {
  beginTurnChangeSet, clearPendingTurnChangeSets, finalizeTurnChangeSet,
  listTurnChangeSets, noteTurnDiffEvent, waitForTurnChangeSetPersistence,
} from '../../../desktop/src/main/turn-change-set/store.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getWorktreeAutoCleanupPolicy } from '../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { worktreeMaintenancePolicyStore } from '../agent/maintenance/worktreeMaintenanceCore.js';
import { createDesktopScanner } from '../agent/profile-coexistence.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import type { DocumentRegistration } from './request-document.js';
import { batchThreeSources, createSessionControlAdmission } from './wiring/services.js';
import { wireWave4Maintenance } from './wiring/wave4-maintenance.js';

const cadence = 'maker:memory:tidy-set-cadence';
const tidyRun = 'maker:memory:tidy-run';
const tidyRunDetail = 'maker:memory:tidy-run-detail';
const tidyRunUndo = 'maker:memory:tidy-run-undo';
const cindyRun = 'maker:memory:cindy-tidy-run';
const cindyEnabled = 'maker:memory:cindy-tidy-set-enabled';
const cindyStatus = 'maker:memory:cindy-tidy-status';
const cindyUndo = 'maker:memory:cindy-tidy-undo';
const status = 'maker:memory:tidy-status';
const statusWithRuns = 'maker:memory:tidy-status:v2';
const statusWithChanges = 'maker:memory:tidy-status:v3';
const policy = 'worktree:get-auto-cleanup-policy';
const setPolicy = 'worktree:set-auto-cleanup-policy';
const apply = 'maker:turn-change-set:apply';
const recycleList = 'worktree-recycle:list';
const recycleControl = 'worktree-recycle:control';
const cleanupIdle = 'worktree:cleanup-idle';
const lastResult = 'local-db:maintenance:last-result';
const migrationStatus = 'local-db:bots:workspace-migration:status';
const migrationCancel = 'local-db:bots:workspace-migration:cancel';
const patch = { enabled: true, idleDays: 7, deleteMergedBranches: false };
const json = async <T = Record<string, unknown>>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8')) as T;

async function seed(db: { prepare(sql: string): { run(...args: unknown[]): unknown } }, work: string) {
  await fs.mkdir(work);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: work, encoding: 'utf8' });
  db.prepare(`INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, project_dir, remote_host_id,
    created_at, updated_at) VALUES ('task', 'fixture', 'desktop', 'active', 'project', ?, ?, NULL, 1, 1)`).run(work, work);
  db.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m1', 'user-1', 'task', 'user', '\"edit\"', 1)").run();
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(work, 'note.txt'), 'old\n');
  git('add', '-A');
  git('commit', '-qm', 'seed');
  await beginTurnChangeSet({ sessionId: 'task', anchorClientId: 'user-1', provider: 'codex', cwd: work });
  await fs.writeFile(path.join(work, 'note.txt'), 'new\n');
  noteTurnDiffEvent('task', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-1', cwd: work, diff: git('diff') } });
  finalizeTurnChangeSet('task', 'turn-1', 'complete');
  await waitForTurnChangeSetPersistence();
  const [summary] = await listTurnChangeSets('task');
  assert.ok(summary);
  assert.equal(summary.isReversible, true);
  return summary.id;
}

interface FixtureState {
  held: boolean;
  generation: number;
  device?: boolean;
  stream?: string;
  dropStream?: string | null;
  legacyClient?: boolean;
  deniedStatus?: number | null;
  stop?: AbortController;
  ticket?: string;
  swap?: boolean;
  swapped?: boolean;
  forge?: boolean;
  forged?: boolean;
  after?: (req: HostIpcHandlerContext) => void | Promise<void>;
}

async function fixture(t: TestContext) {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-m1-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state: FixtureState = { held: false, generation: 0 };
  const changeHold = () => { state.held = !state.held; state.generation++; };
  const lifetime = new AbortController();
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => lifetime.signal.throwIfAborted(),
    verifyRetirement: async profilePath => ({
      profile: profilePath, inventory: 'complete', writerPids: await createDesktopScanner(profilePath)(),
      telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: () => client }), logger: createConsoleLogger('maintenance') });
  const sessionControlAdmission = createSessionControlAdmission(
    lease, () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, hub: events,
    statDirectory: fs.stat, readSession: getSessionRowSnapshotStrict, sessionControlAdmission,
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const heldReason = () => state.held ? 'held' : null;
  const deny = (): never => assert.fail('Unexpected unrelated service');
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId: 'host', profileDir: profile, admission: () => lease,
    heldReason, maker: () => maker, orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });

  const registered: Array<{ reg: DocumentRegistration; role: 'main' | 'secondary' }> = [];
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
      registered.push({ reg, role: proof.windowRole });
    },
  }));

  const scheduler = createHostScheduler({ profileHold: heldReason } as Parameters<typeof createHostScheduler>[0]);
  const maintenance = createMaintenanceServices({
    current: sessionControlAdmission.current, holdGeneration, assertWritable: lease.assertCurrent, scheduler,
    receiver: () => null, provisioning: () => null,
  });
  const scans: Array<ReturnType<typeof getWorktreeAutoCleanupPolicy>> = [];
  const idle = startIdleWorktreeMaintenance((() => ({
    client, assertCurrent: lease.assertCurrent,
    policy() {
      const result = getWorktreeAutoCleanupPolicy(worktreeMaintenancePolicyStore(profile));
      scans.push(result);
      return result;
    },
  })) as unknown as Parameters<typeof startIdleWorktreeMaintenance>[0]);
  const rescans = t.mock.method(idle, 'rescan');
  const services = {
    profileDir: profile, admission: lease, eventHub: events, runtime: { owner: 'owner' },
    inputQueue: queue, agentGraph: { maker }, layout, account: { realm: 'global' }, sessionControlAdmission,
    hostLog: console, hostWriteRefusal: heldReason, captureMaintenance: maintenance.capture,
    assertHostIpcWritable: lease.assertCurrent, taskWriteAdmission, captureWave4: owners.capture,
    listProviders: async () => ({ providers: [] }), currentGateway: () => null,
  };
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current, layout, idleMaintenance: () => idle, plugins: deny, groupEntry: deny, market: { catalog: deny },
    refresh: deny, invalidate: deny, sessionCreated: deny, codexAuthInjection: deny,
    background: getClaudeSessionBackgroundActivity, getScheduler: scheduler.getSchedulerIfInitialized,
  });
  (await owners.beginStartup())({ current, third, rotate: deny, im: { official: deny } });
  const captures = t.mock.method(services, 'captureWave4');
  const wired = wireWave4Maintenance(services);
  const calls: string[] = [];
  const sources = {
    ...services, assertWritable: lease.assertCurrent, localDbAdmission: taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
    async maintenanceOperation(req: HostIpcHandlerContext, name: string, input: unknown) {
      const value = await wired.maintenanceOperation(req, name, input);
      calls.push(name);
      await state.after?.(req);
      return value;
    },
  };
  const family = 'wave4-maintenance';
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === family);
  const ctx = createHostAssemblyContext(sources as unknown as Parameters<typeof createHostAssemblyContext>[0], families);
  const bindings = assembleHostFamilies(families, ctx)[family];
  const reports: Array<{ outcome?: string }> = [];
  const route = createHostIpcRoute({
    instanceId: 'host', entries: HOST_IPC_FAMILIES[family],
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    log: (report: { outcome?: string }) => reports.push(report),
    bindings: Object.fromEntries(Object.entries(bindings).map(([channel, invoke]) => [channel, (args: readonly unknown[], req: HostIpcHandlerContext) => {
      return state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => invoke(args, req)) : invoke(args, req);
    }])),
  });
  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  const token = randomUUID();
  assert.equal(nativeWindowPublicKey.asymmetricKeyType, 'ed25519');
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey, ipcRoute: route, events, requiresNativeOwnerEvent,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: () => boolean) => attach(id, getActiveDataOwnerPushStamp(), publish) });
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
    idle();
    await maintenance.retire();
    clearPendingTurnChangeSets('task');
    await queue.dispose();
    sessionControlAdmission.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
    assert.deepEqual(reports.filter(r => r.outcome === 'result_mismatch'), []);
  });
  async function connect() {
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
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const received: Array<Record<string, unknown>> = [];
    const arrivals = new EventEmitter();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream,
        onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: connection => { state.stream = connection.status; },
      onEvent: event => {
        assert.notEqual(event.type, 'host_wallpaper_progress');
        received.push(event);
        arrivals.emit('event');
      },
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    streams.push(sse);
    await ready.promise;
    assert.equal(state.stream, 'connected');
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: url, token, instanceId: 'host',
      modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),
      fetch: async (target, init) => {
        const targetUrl = String(target);
        if (state.legacyClient && targetUrl.endsWith('/control/ipc-manifest')) {
          const manifest = await (await fetch(target, init)).json() as { entries: Array<{ channel: string }> };
          return Response.json({
            ...manifest,
            entries: manifest.entries.filter(entry => entry.channel !== statusWithRuns && entry.channel !== statusWithChanges),
          });
        }
        if (state.dropStream && targetUrl.endsWith(encodeURIComponent(state.dropStream))) {
          const reqHeaders = new Headers(init?.headers);
          reqHeaders.delete('x-cindy-model-connection');
          const response = await fetch(target, { ...init, headers: reqHeaders });
          state.deniedStatus = response.status;
          return response;
        }
        if (state.stop && init?.signal) init = { ...init, signal: AbortSignal.any([state.stop.signal, init.signal]) };
        if (typeof init?.body === 'string' && targetUrl.endsWith(encodeURIComponent(policy))) {
          const body = JSON.parse(init.body) as { documentTicket?: string };
          if (body.documentTicket) {
            state.ticket ??= body.documentTicket;
            if (state.swap) {
              assert.ok(body.documentTicket !== state.ticket);
              init = { ...init, body: JSON.stringify({ ...body, documentTicket: state.ticket }) };
              state.swapped = true;
            }
          }
        }
        if (state.forge && typeof init?.body === 'string') {
          const body = JSON.parse(init.body) as { windowBinding?: { windowRole: string } };
          if (body?.windowBinding) {
            body.windowBinding.windowRole = 'secondary';
            state.forged = true;
            init = { ...init, body: JSON.stringify(body) };
          }
        }
        return fetch(target, init);
      },
    });
    registerHostIpcProxies({
      proxy, entries: HOST_IPC_FAMILIES[family],
      ipcMain: {
        handle: (key: string, handler: unknown) => { handlers.set(key, handler as IpcHandler); },
        removeHandler: (key: string) => { handlers.delete(key); },
      } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
      admit: {
        'trusted-app-renderer': event => assert.ok(windows.has(event.sender)),
        'trusted-main-shell-renderer': () => assert.fail('Unexpected main-shell sender'),
        'trusted-main-window-main-frame': () => assert.fail('Unexpected main-window sender'),
      },
    });
    function openWindow(kind: string) {
      let dead = false;
      const isDestroyed = () => dead;
      const frame: MockFrame = {
        parent: null, isDestroyed,
        url: kind === 'plugin' ? 'file:///plugin.html'
          : 'file:///index.html' + (kind === 'secondary' || kind === 'pretender' ? '?secondaryWindow=1' : ''),
      };
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed });
      windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
      return {
        send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
          await handlers.get(key)!({ sender, senderFrame }, ...args) as T,
        async heard(match: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
          for (;;) {
            const hit = received.find(match);
            if (hit) return hit;
            await once(arrivals, 'event');
          }
        },
        child: { ...frame, parent: frame },
        navigate: () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    return openWindow;
  }
  const openWindow = await connect();
  const work = path.join(root, 'project');
  return {
    state, streams, calls, rescans, captures, connect, openWindow, changeHold, scans, registered, occupancy,
    policyFile: path.join(profile, 'worktree-cleanup-policy.json'),
    tidyFile: ownerScopedUserDataPath(GLOBAL_MEMORY_TIDY_STATE_FILE),
    hold: () => { changeHold(); queue.holdForDesktop('held'); },
    seed: () => seed(opened.db, work),
    note: () => fs.readFile(path.join(work, 'note.txt'), 'utf8'),
  };
}

test('managed main and secondary each use all five maintenance operations on durable state', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = await f.seed();
  const main = f.openWindow('main'), secondary = (await f.connect())('secondary');
  assert.equal((await main.send<{ customized: boolean }>(policy)).customized, false);
  assert.equal((await secondary.send<{ cadence: string }>(status)).cadence, 'weekly');
  assert.equal((await main.send<{ cadence: string }>(cadence, ['monthly'])).cadence, 'monthly');
  assert.equal((await json<{ cadenceOverride: string }>(f.tidyFile)).cadenceOverride, 'monthly');
  assert.equal((await secondary.send<{ cadence: string }>(status)).cadence, 'monthly');
  const rescanned = Promise.withResolvers<void>();
  const schedule = globalThis.setTimeout;
  const clock = t.mock.method(globalThis, 'setTimeout', ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 21_600_000) rescanned.resolve();
    return schedule(fn, ms, ...args);
  }) as typeof globalThis.setTimeout);
  assert.deepEqual(await main.send(setPolicy, [patch]), { ...patch, customized: true });
  const pending = clock.mock.calls.filter(call => call.arguments[1] === 15_000);
  assert.equal(pending.length, 1);
  clearTimeout(pending[0]!.result as ReturnType<typeof setTimeout>);
  (pending[0]!.arguments[0] as () => void)();
  await rescanned.promise;
  clock.mock.restore();
  assert.deepEqual(f.scans, [{ ...patch, customized: true }, { ...patch, customized: true }]);
  assert.deepEqual((await json<{ overrides: typeof patch }>(f.policyFile)).overrides, patch);
  assert.equal((await secondary.send<{ idleDays: number }>(policy)).idleDays, 7);
  const undo = await main.send<{ changed: boolean; summary: { workspaceState: string } }>(apply, ['task', id, 'undo']);
  assert.equal(undo.changed, true);
  assert.equal(undo.summary.workspaceState, 'undone');
  assert.equal(await f.note(), 'old\n');
  assert.equal((await listTurnChangeSets('task'))[0]?.workspaceState, 'undone');
  assert.equal((await secondary.send<{ changed: boolean }>(apply, ['task', id, 'reapply'])).changed, true);
  assert.equal(await f.note(), 'new\n');
  assert.equal((await listTurnChangeSets('task'))[0]?.workspaceState, 'applied');
  assert.equal((await secondary.send<{ isCustomCadence: boolean }>(cadence, [null])).isCustomCadence, false);
  assert.equal((await main.send<{ cadence: string }>(status)).cadence, 'weekly');
  assert.equal((await secondary.send<{ idleDays: number }>(setPolicy, [{ idleDays: 30 }])).idleDays, 30);
  assert.equal((await main.send<{ idleDays: number }>(policy)).idleDays, 30);
  assert.deepEqual(f.registered.map(r => r.role), ['main', 'secondary']);
});

test('undo and reapply in one window reach the event stream of the other window on the same task', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = await f.seed();
  const main = f.openWindow('main'), secondary = (await f.connect())('secondary');
  const owner = getActiveDataOwnerPushStamp();
  const update = (state: string, afterSequence = 0) => (event: Record<string, unknown>) => {
    const payload = event.payload as { sessionId?: string; summary?: { id?: string; workspaceState?: string } } | undefined;
    return Number(event.seq) > afterSequence && event.type === 'plugin_push' && event.channel === 'maker:turn-change-set:updated'
      && payload?.sessionId === 'task' && payload.summary?.id === id && payload.summary.workspaceState === state;
  };
  assert.equal((await main.send<{ changed: boolean }>(apply, ['task', id, 'undo'])).changed, true);
  const undone = await secondary.heard(update('undone'));
  assert.deepEqual(undone.ownerStamp, owner);
  assert.equal(await f.note(), 'old\n');
  assert.equal((await secondary.send<{ changed: boolean }>(apply, ['task', id, 'reapply'])).changed, true);
  const reapplied = await main.heard(update('applied', Number(undone.seq)));
  assert.deepEqual(reapplied.ownerStamp, owner);
  assert.equal(await f.note(), 'new\n');
});

test('tools, plugin pages, child frames and unendorsed roles cannot change settings', async t => {
  const f = await fixture(t);
  for (const kind of ['tool', 'plugin', 'pretender']) {
    const page = f.openWindow(kind);
    await assert.rejects(page.send(setPolicy, [patch]));
    page.close();
  }
  const a = f.openWindow('main');
  await assert.rejects(a.send(cadence, ['off'], a.child));
  const other = (await f.connect())('main');
  f.state.forge = true;
  await assert.rejects(other.send(setPolicy, [patch]));
  assert.equal(f.state.forged, true);
  assert.deepEqual(f.registered, []);
  assert.deepEqual(f.calls, []);
  await assert.rejects(fs.stat(f.policyFile), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.tidyFile), { code: 'ENOENT' });
});

test('run history is served only on the extended status contract', async t => {
  const f = await fixture(t);
  const main = f.openWindow('main');
  const recentRuns = [
    { trigger: 'scheduled', startedAt: 3, finishedAt: 4, outcome: 'error', reason: 'timeout' },
    { trigger: 'manual', startedAt: 1, finishedAt: 2, outcome: 'updated' },
  ];
  await fs.mkdir(path.dirname(f.tidyFile), { recursive: true });
  await fs.writeFile(f.tidyFile, JSON.stringify({ version: 1, recentRuns }));
  assert.deepEqual((await main.send<{ recentRuns: unknown }>(statusWithRuns)).recentRuns, recentRuns);
  assert.deepEqual((await main.send<{ recentRuns: unknown }>(status)).recentRuns, recentRuns);
  assert.equal('recentRuns' in await main.send<object>(cadence, ['monthly']), false);
  f.state.legacyClient = true;
  const legacy = (await f.connect())('secondary');
  const legacyStatus = await legacy.send<{ cadence: string }>(status);
  assert.equal(legacyStatus.cadence, 'monthly');
  assert.equal('recentRuns' in legacyStatus, false);
  assert.deepEqual(f.calls, [status, status, cadence, status]);
  assert.deepEqual((await json<{ recentRuns: unknown }>(f.tidyFile)).recentRuns, recentRuns);
});

test('only the original registered document can use its own maintenance ticket', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  await a.send(policy);
  const b = f.openWindow('secondary');
  f.state.swap = true;
  await assert.rejects(b.send(policy));
  assert.equal(f.state.swapped, true);
  f.state.swap = false;
  assert.equal((await b.send<{ customized: boolean }>(policy)).customized, false);
  assert.deepEqual(f.calls, [policy, policy]);
  await assert.rejects(fs.stat(f.policyFile), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.tidyFile), { code: 'ENOENT' });
});

test('maintenance contracts enforce native-only local rules and reject missing streams, device requests and a held writer', async t => {
  const f = await fixture(t);
  const id = await f.seed();
  const a = f.openWindow('main');
  const commands: Array<[string, unknown[]]> = [
    [cindyEnabled, [true]], [cindyUndo, [randomUUID()]], [cindyRun, []], [cindyStatus, []],
    [cadence, ['off']], [tidyRun, []], [tidyRunDetail, ['tidy-1-abc']], [tidyRunUndo, ['tidy-1-abc']],
    [setPolicy, [patch]], [apply, ['task', id, 'undo']], [policy, []], [status, []],
    [recycleList, []], [recycleControl, [{ id: 'a'.repeat(64), generation: 'gen-1', action: 'keep' }]],
  ];
  const entries = HOST_IPC_FAMILIES['wave4-maintenance'];
  const allChannels = [
    cindyRun, cindyUndo, cindyEnabled, cindyStatus,
    cadence, tidyRun, tidyRunDetail, tidyRunUndo, status, statusWithRuns, statusWithChanges, policy, setPolicy, apply,
    recycleList, recycleControl, cleanupIdle, lastResult, migrationStatus, migrationCancel,
  ].sort();
  const writeChannels = new Set([cindyRun, cindyUndo, cindyEnabled, cadence, tidyRun, tidyRunUndo, setPolicy, apply, recycleControl, cleanupIdle, migrationCancel]);
  assert.deepEqual(entries.map(e => e.channel), allChannels);
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.deepEqual(entry.audience, ['local']);
    const write = writeChannels.has(entry.channel);
    assert.equal(entry.access, write ? 'write' : 'read');
    if (write) assert.equal(entry.awaitsAcceptedWork, true);
  }
  await a.send(status);
  for (const [key, args] of commands) {
    f.state.dropStream = key === status ? statusWithChanges : key;
    f.state.deniedStatus = null;
    await assert.rejects(a.send(key, args), key);
    assert.equal(f.state.deniedStatus, 403, key);
    f.state.dropStream = null;
    const before = f.captures.mock.callCount();
    f.state.device = true;
    await assert.rejects(a.send(key, args), key);
    assert.equal(f.captures.mock.callCount(), before, key);
    f.state.device = false;
    f.changeHold();
    await assert.rejects(a.send(key, args), key);
    f.changeHold();
  }
  await assert.rejects(a.send(setPolicy, [{ idleDays: 8 }]));
  await assert.rejects(a.send(apply, ['task', id, 'delete']));
  assert.deepEqual(f.calls, [status]);
  assert.deepEqual(f.scans, []);
  assert.equal(f.rescans.mock.callCount(), 0);
  assert.equal(await f.note(), 'new\n');
  assert.equal((await listTurnChangeSets('task'))[0]?.workspaceState, 'applied');
  await assert.rejects(fs.stat(f.policyFile), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.tidyFile), { code: 'ENOENT' });
});

for (const key of [setPolicy, cadence, apply, tidyRun]) {
  test('same-account hold after commit delivers once for ' + key, async t => {
    const f = await fixture(t);
    const w = f.openWindow('secondary');
    const args = key === apply ? ['task', await f.seed(), 'undo'] : key === tidyRun ? [] : [key === cadence ? 'off' : patch];
    f.state.after = f.hold;
    const result = await w.send<Record<string, unknown>>(key, args);
    assert.equal(f.state.held, true);
    assert.deepEqual(f.calls, [key]);
    if (key === setPolicy) {
      assert.equal(f.rescans.mock.callCount(), 1);
      assert.deepEqual(result, { ...patch, customized: true });
      assert.deepEqual((await json<{ overrides: typeof patch }>(f.policyFile)).overrides, patch);
    } else if (key === cadence) {
      assert.equal(result.cadence, 'off');
      assert.equal((await json<{ cadenceOverride: string }>(f.tidyFile)).cadenceOverride, 'off');
    } else if (key === tidyRun) {
      assert.equal(result.outcome, 'skipped');
      assert.deepEqual(result.touchedBots, []);
      assert.equal(typeof result.summary, 'string');
      assert.ok((await json<{ baselineAt: number }>(f.tidyFile)).baselineAt > 0);
    } else {
      assert.equal(result.changed, true);
      assert.equal(await f.note(), 'old\n');
      assert.equal((await listTurnChangeSets('task'))[0]?.workspaceState, 'undone');
    }
  });
}

test('maker:memory:tidy-run executes over HTTP with durable baseline readback and refuses held writes', async t => {
  const f = await fixture(t);
  const main = f.openWindow('main');
  const secondary = (await f.connect())('secondary');
  f.changeHold();
  await assert.rejects(main.send(tidyRun));
  await assert.rejects(fs.stat(f.tidyFile), { code: 'ENOENT' });
  f.changeHold();
  const runResult = await main.send<{ outcome: string; summary: string; touchedBots: string[] }>(tidyRun);
  assert.equal(runResult.outcome, 'skipped');
  assert.deepEqual(runResult.touchedBots, []);
  const persisted = await json<{ baselineAt: number }>(f.tidyFile);
  assert.ok(persisted.baselineAt > 0);
  const afterStatus = await secondary.send<{ running: boolean; cadence: string }>(status);
  assert.equal(afterStatus.running, false);
  assert.equal(afterStatus.cadence, 'weekly');
});

test('maker:memory:tidy-status:v3, tidy-run-detail, and tidy-run-undo expose change metadata over HTTP while v2 strips it', async t => {
  const f = await fixture(t);
  const main = f.openWindow('main');
  const runId = 'tidy-100-http';
  const v3Runs = [{
    id: runId, trigger: 'manual', startedAt: 100, finishedAt: 200, outcome: 'updated',
    changeStatus: 'recorded', changedFileCount: 1, undoableFileCount: 1,
  }];
  await fs.mkdir(path.dirname(f.tidyFile), { recursive: true });
  await fs.writeFile(f.tidyFile, JSON.stringify({ version: 1, recentRuns: v3Runs }));

  const v3Result = await main.send<{ recentRuns: unknown }>(statusWithChanges);
  assert.deepEqual(v3Result.recentRuns, v3Runs);
  const v2Result = await main.send<{ recentRuns: unknown }>(statusWithRuns);
  assert.deepEqual(v2Result.recentRuns, [{ trigger: 'manual', startedAt: 100, finishedAt: 200, outcome: 'updated' }]);
  assert.equal(await main.send<unknown>(tidyRunDetail, [runId]), null);
  const undoMissing = await main.send<{ status: string }>(tidyRunUndo, [runId]);
  assert.equal(undoMissing.status, 'not-found');
});

test('memory tidying is on by default, and both windows share the saved switch over HTTP', async t => {
  const f = await fixture(t);
  const main = f.openWindow('main');
  const secondary = f.openWindow('secondary');
  const empty = { enabled: true, running: false, lastRunAt: null, failure: null, changes: [] };
  assert.deepEqual(await main.send<unknown>(cindyStatus), empty);
  assert.deepEqual(await main.send<unknown>(cindyEnabled, [false]), { ...empty, enabled: false });
  assert.deepEqual(await secondary.send<unknown>(cindyStatus), { ...empty, enabled: false });
  assert.deepEqual(await secondary.send<unknown>(cindyUndo, [randomUUID()]),
    { outcome: 'not-found', status: { ...empty, enabled: false } });
});

for (const fault of ['owner', 'generation', 'release', 'navigation', 'stream', 'abort']) {
  test('committed policy cannot be replayed or delivered after ' + fault, async t => {
    const f = await fixture(t);
    const a = f.openWindow('main');
    const completed = Promise.withResolvers<void>();
    const stop = new AbortController();
    f.state.stop = stop;
    f.state.after = async req => {
      if (fault === 'owner' || fault === 'generation') commitVolatileAppSession('cloud', fault === 'owner' ? 'next' : 'owner', true);
      if (fault === 'release') f.occupancy.release();
      if (fault === 'navigation' || fault === 'stream') {
        const retired = once(f.registered[0]!.reg.signal, 'abort');
        if (fault === 'navigation') a.navigate();
        else f.streams[0]!.stop();
        await retired;
      }
      if (fault === 'abort') {
        const cancelled = once(req.signal, 'abort');
        stop.abort();
        await cancelled;
      }
      completed.resolve();
    };
    await assert.rejects(a.send(setPolicy, [patch]));
    await completed.promise;
    assert.deepEqual(f.calls, [setPolicy]);
    assert.equal(f.rescans.mock.callCount(), 1);
    assert.deepEqual((await json<{ overrides: typeof patch }>(f.policyFile)).overrides, patch);
  });
}
