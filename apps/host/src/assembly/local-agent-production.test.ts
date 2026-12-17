import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { LOCAL_AGENT_CLIENT, type Session } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy } from '@cindy/maker-shared/host-ipc-registry';
import { LOCAL_AGENT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/localAgent.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { localAgentRegistration } from '../../../desktop/src/main/local-agent/attachedCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createLocalAgentOwner } from '../agent/wave4/localAgentOwnerCore.js';
import { localAgentLocalExecution, refuseRemoteLocalAgentRoute } from '../agent/wave4/localAgentHostCore.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostMessageStore } from '../message-store.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import type { HostAssemblyContext } from './context.js';
import { localAgentFamily } from './local-agent.js';
import { assembleHostFamilies } from './manifest.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';
import { wireLocalAgent, type LocalAgentWiringServices } from './wiring/local-agent.js';

const [control, list, dev, revoke, preference] = LOCAL_AGENT_IPC;
type Doc = { id: string; signal: AbortSignal };

async function lockHolder(lock: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { withCrossProcessLock } from '../desktop/src/main/device-link/crossProcessLock.ts';
    await withCrossProcessLock(process.argv[1], { label: 'local-agent-host', waitMs: 0 }, async lock => {
      if (!lock.held) process.exit(3);
      process.stdout.write('locked\\n');
      setInterval(() => {}, 1_000);
      await new Promise(() => {});
    });
  `, lock], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await once(child.stdout!, 'data') as [Buffer];
  assert.equal(String(chunk).trim(), 'locked');
  return child;
}

async function production(t: TestContext, options: { beforeWindows?(lock: string): Promise<void> } = {}) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-prod-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const state = { active: true, draining: false };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => false);
  cleanup.push(() => occupancy.release());
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const secret = randomUUID();
  const file = join(dir, 'local-agent', 'grants.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 2, grants: [{
    id: 'one', client: { name: 'Synthetic', id: 'demo' }, hash: createHash('sha256').update(secret).digest('hex'),
    scope: createHash('sha256').update('cloud:A').digest('hex'),
  }] }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).grants as unknown[];
  const discovery = join(profile, 'local-agent', 'discovery.json');
  const lock = join(profile, 'local-agent', 'host.lock');
  fs.mkdirSync(path.dirname(discovery), { recursive: true });

  const deny = (): never => assert.fail('Unrelated owner operation');
  const maker = {
    getSession: () => undefined, createSession: async () => assert.fail(), listAvailableAgents: () => [],
    startLocalAgentSession: async () => assert.fail(), recyclePiRuntimeIfResourcesDrifted: async () => assert.fail(),
  } as unknown as NonNullable<LocalAgentWiringServices['agentGraph']>['maker'];
  let graph = { maker } as unknown as LocalAgentWiringServices['agentGraph'];
  const events = createEventHub();
  const store = { getOwner: getCurrentDbClientSnapshot, publish: () => {} };
  const pending = createHostAgentHandoffPending({ ...store, log: { warn: () => assert.fail() } });
  const insert = createHostMessageStore(store);
  const inputQueue = createInputQueue({
    hub: events, getOwner: getCurrentDbClientSnapshot, getMaker: () => maker as unknown as Session, pendingHandoff: pending,
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'codex', workingDir: root }),
    persistMessage: insert, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
  });
  cleanup.push(() => inputQueue.dispose());
  const refusal = () => inputQueue.profileHoldReason() ?? (state.draining ? 'draining' : null);
  const current = () => !!getCurrentDbClientSnapshot();
  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: lease.assertCurrent, profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  };
  let confirmations!: ReturnType<typeof createWave4ConfirmationsWiring>['confirmations'];
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'host', admission: () => lease,
    heldReason: refusal, maker: () => null, orca: deny,
    captureDocument: (ctx, delivery) => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, delivery),
  });
  const wiredConfirmations = createWave4ConfirmationsWiring({
    current, bindConfirmations: owners.bindConfirmations, registerSessionWindow: owners.registerSessionWindow,
    groupRooms: { profile, realm: () => resolveHostRegion(), admission: () => lease, groupEntry: () => null },
    admission: authority, lease: () => lease, readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  confirmations = wiredConfirmations.confirmations;
  (await owners.beginStartup())({ current, rotate: deny, im: { official: deny } });
  cleanup.push(owners.retire);
  cleanup.push(() => wiredConfirmations.close());
  const profileHolds = createProfileHoldNotifier();
  const ownerBoundary = createOwnerBoundaryStop({ beginStop() {} });
  const warnings: unknown[] = [];
  const services = {
    get agentGraph() { return graph; },
    sessionControlAdmission: { profile, current: () => lease },
    captureWave4: owners.capture, hostWriteRefusal: refusal, eventHub: events,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, pendingHandoff: pending, inputQueue, insertSessionMessage: insert,
    runtime: { state: 'ready', owner: 'A' }, profileHolds, ownerBoundary,
    hostLog: { warn: (_message: string, meta?: { code?: string }) => warnings.push(meta?.code) },
    currentGateway: () => null,
    providerConfig: { publicViewsReadOnly: () => [] },
    hostProviderGroups: { readProviderGroup: () => null },
    hostProviderBindings: { readProviderGroupBinding: () => null },
    layout: { version: 'test', packaged: false },
  } as unknown as LocalAgentWiringServices;
  const { localAgent } = wireLocalAgent(services);
  cleanup.push(() => localAgent.close());
  const family = assembleHostFamilies([localAgentFamily], { localAgent } as unknown as HostAssemblyContext)['local-agent']!;
  const waiters: (() => void)[] = [];
  const waiting = () => new Promise<void>(resolve => waiters.push(resolve));
  const route = createHostIpcRoute({
    instanceId: 'host', entries: LOCAL_AGENT_IPC, readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: lease.assertCurrent,
    bindings: {
      ...family,
      [control.channel]: (args, ctx) => {
        const result = family[control.channel]!(args, ctx);
        if ((args[0] as { wait?: boolean }).wait) setImmediate(() => waiters.shift()?.());
        return result;
      },
    },
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: Parameters<typeof confirmations.connect>[1]) {
      const off = confirmations.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: typeof send) =>
        attach(id, getActiveDataOwnerPushStamp(), publish) });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const lifetime = new AbortController();
  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  cleanup.push(async () => {
    lifetime.abort();
    for (const stream of streams) stream.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await options.beforeWindows?.(lock);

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
  streams.push(startHostEventStream({
    confirmations: true,
    wallpaperProgress: {
      owner: getActiveDataOwnerPushStamp, connection: () => stream,
      onReady(port) { roles.ready(port); ready.resolve(); },
    },
    onState: () => {}, onEvent() {}, onError: ready.reject,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
  }));
  await ready.promise;
  const docs = new Map<unknown, Doc>();
  type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, IpcHandler>();
  const proxy = createHostIpcProxy({
    windows: roles, baseUrl: url, token, instanceId: 'host',
    modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => assert.fail('Unexpected authentication change'),
    documentPolicy: createHostIpcDocumentPolicy(LOCAL_AGENT_IPC),
  });
  const adapter = localAgentRegistration(LOCAL_AGENT_IPC, true);
  assert.equal(adapter.control, control);
  registerHostIpcProxies({
    proxy, entries: LOCAL_AGENT_IPC, nativeControls: [adapter.control!],
    invoke(event, entry, args, doc) {
      docs.set(event.sender, doc);
      return proxy.invoke(entry, args, doc);
    },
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
  assert.equal(handlers.has(control.channel), false);
  function openWindow(kind: 'main' | 'secondary') {
    const isDestroyed = () => false;
    const frame: MockFrame = { parent: null, isDestroyed,
      url: 'file:///index.html' + (kind === 'secondary' ? '?secondaryWindow=1' : '') };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed });
    windows.set(sender, { webContents: sender, kind, isDestroyed });
    return {
      send: async <T = Record<string, unknown>>(key: string, args: unknown[] = []): Promise<T> =>
        await handlers.get(key)!({ sender, senderFrame: frame }, ...args) as T,
      control: (command: object) => proxy.invoke(control, [command], docs.get(sender)),
    };
  }
  const port = () => JSON.parse(fs.readFileSync(discovery, 'utf8')).port as number;
  return {
    main: openWindow('main'), secondary: openWindow('secondary'), localAgent, inputQueue, profileHolds, ownerBoundary, state,
    discovery, lock, read, waiting, warnings, port, replace() { graph = { maker } as typeof graph; },
  };
}

async function appeared(file: string) {
  const watcher = fs.watch(path.dirname(file));
  try {
    while (!fs.existsSync(file)) await once(watcher, 'change');
  } finally {
    watcher.close();
  }
}

async function lockFree(lock: string) {
  return await withCrossProcessLock(lock, { label: 'local-agent-host', waitMs: 0 }, async held => held.held);
}

test('the production family starts one service from a signed window and serves both windows', async t => {
  const f = await production(t);
  assert.deepEqual(await f.main.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.equal(fs.existsSync(f.discovery), true);
  assert.equal((await f.main.send(dev.channel)).state, 'ready');
  await assert.rejects(f.secondary.send(dev.channel));
  assert.equal(await f.secondary.send(preference.channel, ['one', true]), true);
  assert.equal((f.read()[0] as { createVisibleSessions?: boolean }).createVisibleSessions, true);
  assert.equal(await lockFree(f.lock), false);
  assert.equal(await f.main.control({ wait: true }), true);
  const waiting = f.waiting();
  const prompt = f.main.control({ wait: true });
  await Promise.race([waiting, prompt.then(() => assert.fail())]);
  const operation = f.main.send(revoke.channel, ['one']);
  const { ticket } = await prompt as { ticket: string };
  await assert.rejects(f.secondary.control({ ticket, accepted: true }));
  assert.equal(await f.main.control({ ticket, accepted: true }), true);
  assert.equal(await operation, true);
  assert.deepEqual(f.read(), []);
  assert.deepEqual(f.warnings, []);
});

test('a profile hold drains the service and releases its lock; release restarts it for the same windows', async t => {
  const f = await production(t);
  await f.main.send(list.channel);
  await f.secondary.send(list.channel);
  f.inputQueue.holdForDesktop('desktop');
  f.profileHolds.notify();
  assert.equal(f.localAgent.running(), false);
  await f.localAgent.drained();
  assert.equal(fs.existsSync(f.discovery), false);
  assert.equal(await lockFree(f.lock), true);
  await assert.rejects(f.main.send(list.channel));
  assert.equal(await f.inputQueue.releaseDesktopHold(), true);
  f.profileHolds.notify();
  assert.equal(f.localAgent.running(), true);
  assert.deepEqual(await f.secondary.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.equal((await f.main.send(dev.channel)).state, 'ready');
  assert.equal(fs.existsSync(f.discovery), true);
});

test('an account switch retires the service and a pending revoke never commits', async t => {
  const f = await production(t);
  await f.main.send(list.channel);
  const waiting = f.waiting();
  const prompt = f.main.control({ wait: true });
  await Promise.race([waiting, prompt.then(() => assert.fail())]);
  const operation = f.main.send(revoke.channel, ['one']).then(() => true, () => false);
  const { ticket } = await prompt as { ticket: string };
  assert.ok(ticket);
  commitVolatileAppSession('cloud', 'B', true);
  assert.equal(f.localAgent.running(), false);
  assert.equal(await f.main.control({ ticket, accepted: true }).catch(() => false), false);
  assert.equal(await operation, false);
  await f.localAgent.drained();
  assert.equal(fs.existsSync(f.discovery), false);
  assert.equal(await lockFree(f.lock), true);
  assert.equal(f.read().length, 1);
});

test('Host shutdown or an owner boundary fences the service until the next owner commit', async t => {
  const f = await production(t);
  await f.main.send(list.channel);
  const release = f.ownerBoundary.begin();
  assert.equal(f.localAgent.running(), false);
  await f.localAgent.drained();
  assert.equal(fs.existsSync(f.discovery), false);
  assert.equal(await lockFree(f.lock), true);
  f.profileHolds.notify();
  await assert.rejects(f.main.send(list.channel), /PRECONDITION_FAILED/);
  assert.equal(f.localAgent.running(), false);
  release();
  commitVolatileAppSession('cloud', 'A', true);
  assert.equal(f.localAgent.running(), true);
});

test('a hold cycle that completes between notifications still replaces the service', async t => {
  const f = await production(t);
  await f.main.send(list.channel);
  const before = f.port();
  f.inputQueue.holdForDesktop('desktop');
  assert.equal(await f.inputQueue.releaseDesktopHold(), true);
  assert.deepEqual(await f.main.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.notEqual(f.port(), before);
});

test('a replaced Maker graph stops the old service before the next writer takes the lock', async t => {
  const f = await production(t);
  await f.main.send(list.channel);
  const before = f.port();
  f.replace();
  assert.deepEqual(await f.main.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.notEqual(f.port(), before);
  f.state.draining = true;
  await assert.rejects(f.main.send(list.channel));
  await f.localAgent.drained();
  assert.equal(fs.existsSync(f.discovery), false);
});

test('an exited previous writer hands its lock to the retrying Host service', { timeout: 120_000 }, async t => {
  let holder: ReturnType<typeof spawn> | undefined;
  t.after(() => { holder?.kill('SIGKILL'); });
  const f = await production(t, { async beforeWindows(lock) { holder = await lockHolder(lock); } });
  await assert.rejects(f.main.send(list.channel), /PRECONDITION_FAILED/);
  assert.equal(fs.existsSync(f.discovery), false);
  assert.ok(f.warnings.includes('LOCAL_AGENT_START_FAILED'));
  holder!.kill('SIGKILL');
  await once(holder!, 'exit');
  await appeared(f.discovery);
  assert.deepEqual(await f.secondary.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.equal(await lockFree(f.lock), false);
});

test('Host local applications refuse remote and group execution on every Maker entry', async () => {
  const calls: string[] = [];
  const maker = {
    getSession: () => undefined, listAvailableAgents: () => [], recyclePiRuntimeIfResourcesDrifted: async () => false,
    startLocalAgentSession: async () => { calls.push('start'); return {}; },
    createSession: async () => { calls.push('create'); return {}; },
  } as unknown as Parameters<typeof localAgentLocalExecution>[0];
  const local = localAgentLocalExecution(maker);
  for (const route of [{ agentDeviceId: 'device' }, { groupAssigned: true }, { groupBinding: {} }]) {
    assert.throws(() => refuseRemoteLocalAgentRoute(route as never), /REMOTE_AGENT_UNAVAILABLE/);
    assert.throws(() => local.startLocalAgentSession('codex', { [LOCAL_AGENT_CLIENT]: route } as never),
      /REMOTE_AGENT_UNAVAILABLE/);
    assert.throws(() => local.createSession({ [LOCAL_AGENT_CLIENT]: route } as never), /REMOTE_AGENT_UNAVAILABLE/);
  }
  assert.throws(() => local.createSession({ agentDeviceId: 'share:guest' } as never), /REMOTE_AGENT_UNAVAILABLE/);
  assert.deepEqual(calls, []);
  await local.startLocalAgentSession('codex', { [LOCAL_AGENT_CLIENT]: { url: 'x' } } as never);
  await local.createSession({ id: 'local' } as never);
  assert.deepEqual(calls, ['start', 'create']);
});

test('the owner waits for the retiring service to drain before installing its successor', async () => {
  let key: readonly unknown[] | null = [1];
  const closing = Promise.withResolvers<void>();
  const installs: number[] = [];
  const owner = createLocalAgentOwner({
    generation: () => key,
    async install() {
      const index = installs.push(installs.length);
      return {
        bindings: Object.fromEntries(LOCAL_AGENT_IPC.map(entry => [entry.channel, async () => index])) as never,
        registered() {},
        close: () => index === 1 ? closing.promise : Promise.resolve(),
      };
    },
    subscribe: () => () => {},
    warn: () => assert.fail(),
  });
  assert.equal(await owner.bindings[list.channel as 'local-agent:connections']([], {} as never), 1);
  key = [2];
  const next = owner.bindings[list.channel as 'local-agent:connections']([], {} as never);
  for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
  assert.deepEqual(installs, [0]);
  closing.resolve();
  assert.equal(await next, 2);
  key = null;
  await assert.rejects(async () => owner.bindings[list.channel as 'local-agent:connections']([], {} as never),
    /PRECONDITION_FAILED/);
  await owner.close();
});
