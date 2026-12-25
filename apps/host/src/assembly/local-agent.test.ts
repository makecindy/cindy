import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy } from '@cindy/maker-shared/host-ipc-registry';
import { isAppSessionBoundaryPending, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LOCAL_AGENT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/localAgent.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { localAgentRegistration, relayLocalAgentConfirmations } from '../../../desktop/src/main/local-agent/attachedCore.js';
import { assembleLocalAgent, captureLocalAgentServices } from './local-agent.js';
import type { LocalAgentHostPorts } from '../agent/wave4/localAgentHostCore.js';

import type { Session } from '@cindy/maker-core';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { localAppToolPolicy, takeOverLocalAgentVisibleSession } from '../../../desktop/src/main/local-agent/visibleSessions.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { assertHostTaskExecutionSupported, createHostProviderExecutionCheck, isScheduledDeviceAgentTask } from '../agent/send-preflight.js';
import { createHostMessageStore } from '../message-store.js';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.js';

const [legacyControl, control, list, dev, revoke, preference] = LOCAL_AGENT_IPC;
type Doc = { id: string; signal: AbortSignal };
async function fixture(t: TestContext, packaged = false, visible = false) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-read-')));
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

  const state = {
    active: true, held: false, draining: false, generation: 0, after: undefined as (() => void) | undefined,
    copied: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });

  if (visible) {
    const drizzleDir = path.resolve(import.meta.dirname, '../../../desktop/drizzle');
    const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
    configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
    configureMigrationRuntime({ drizzleDir, isPackaged: false });
    loadSqliteVec(db);
    await runMigrations(db, db.name);
  }
  const secret = randomUUID();
  const file = join(dir, 'local-agent', 'grants.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 2, grants: [{
    id: 'one', client: { name: 'Synthetic', id: 'demo' }, hash: createHash('sha256').update(secret).digest('hex'),
    scope: createHash('sha256').update('cloud:A').digest('hex'),
  }] }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).grants;
  const discovery = join(profile, 'local-agent', 'discovery.json');
  const stop = new AbortController();
  const observed: unknown[] = [];
  const publish = (event: unknown) => { observed.push(event); };
  const store = { getOwner: getCurrentDbClientSnapshot, publish };
  const pending = createHostAgentHandoffPending({ ...store, log: { warn: () => assert.fail() } });
  let live: Session | undefined;
  const accepted = Promise.withResolvers<() => Promise<void>>();
  const output = new EventEmitter();
  const ready = { created: () => {}, window: () => {} };
  const maker: NonNullable<ReturnType<LocalAgentHostPorts['graph']>>['maker'] = {
    getSession: id => live?.id === id ? live : undefined,
    async createSession(options) {
      const { id } = options;
      assert.ok(id && visible && !live);
      const now = Date.now();
      await client.drizzle.insert(schema.sessions).values({
        id, title: 'Visible', agentKind: 'codex', workingDir: root, projectDir: root,
        status: 'active', createdAt: now, updatedAt: now, sdkSessionId: 'native',
      });
      ready.created();
      const session = {
        id, sdkSessionId: 'native', agentKind: 'codex',
        setInteractionListener() {},
        getObservedCurrentTurnTerminal: () => ({ kind: 'none' }),
        beginTurnContinuationWait: () => null,
        onEvent(listener: () => void) {
          output.on('event', listener);
          return () => output.off('event', listener);
        },
        onStatusChange(listener: () => void) {
          output.on('status', listener);
          return () => output.off('status', listener);
        },
        instanceId: randomUUID(), getTurnGeneration: () => 1, isTurnRunning: () => false,
        hasRecyclableProjectResourceDrift: () => false,
        async send(_message: unknown, opts: { beforeProviderStart?(): Promise<void>; onAccepted(): Promise<void> }) {
          await opts.beforeProviderStart?.();
          accepted.resolve(opts.onAccepted);
          return { accepted: true };
        },
        async close() {
          if (live?.id === id) live = undefined;
          output.emit('status', 'closed');
        },
      } as unknown as Session;
      live = session;
      return session;
    },
    listAvailableAgents: () => [], startLocalAgentSession: async () => assert.fail(), recyclePiRuntimeIfResourcesDrifted: async () => assert.fail(),
  };
  const events = createEventHub();
  events.subscribe(publish);
  const insert = createHostMessageStore(store);
  const inputQueue = createInputQueue({
    hub: events, getOwner: getCurrentDbClientSnapshot, getMaker: () => maker, pendingHandoff: pending,
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'codex', workingDir: root }),
    persistMessage: insert, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
  });
  cleanup.push(() => inputQueue.dispose());
  let graph = { maker };
  const current = () => !!getCurrentDbClientSnapshot();
  const deny = (): never => assert.fail('Unrelated owner operation');
  const owners = createWave4RuntimeOwners({
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => inputQueue.profileHoldGeneration() + state.generation,
    assertWritable: lease.assertCurrent, profileDir: profile, instanceId: 'host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: deny,
    captureDocument: (ctx, delivery) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, delivery),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current, onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
      agent.registered(reg, proof);
    },
  }));
  (await owners.beginStartup())({ current, rotate: deny, im: { official: deny } });
  cleanup.push(owners.retire);
  const wired = captureLocalAgentServices({
    get agentGraph() { return graph; },
    sessionControlAdmission: { profile, current: () => lease },
    captureWave4: owners.capture, hostWriteRefusal: () => state.draining ? 'draining' : null,
    eventHub: events, readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    pendingHandoff: pending, inputQueue, insertSessionMessage: insert,
  });
  const ports: LocalAgentHostPorts = {
    ...wired, signal: stop.signal, holdGeneration: () => wired.holdGeneration() + state.generation,
    visible: {
      ...wired.visible,
      window: async (id, route) => { ready.window(); return wired.visible.window(id, route); },
    },
    environment: {
      providers: async () => [],
      remoteModels: async () => visible ? [{
        id: 'test', label: 'Test', engine: 'codex', provider: 'test', model: 'demo',
        images: true, isDefault: true, efforts: [],
      }] : [],
      routing: async () => ({ resolve: async route => route, track: () => () => {} }),
      version: 'test', t: key => { state.copied?.(); return key; }, warn: () => {},
    },
    instance: { info: { kind: 'development', region: 'dev' }, packaged, personalRuntime: false },
  };
  await assert.rejects(assembleLocalAgent({ ...ports, visible: undefined }));
  assert.equal(fs.existsSync(discovery), false);
  const agent = await assembleLocalAgent(ports);
  cleanup.push(agent.close);
  const entries = LOCAL_AGENT_IPC;
  const waiters: (() => void)[] = [];
  const waiting = () => new Promise<void>(resolve => waiters.push(resolve));
  const route = createHostIpcRoute({
    instanceId: 'host', entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: {
      ...agent.bindings,
      [control.channel]: (args, ctx) => {
        const result = agent.bindings[control.channel](args, ctx);
        if ((args[0] as { wait?: boolean }).wait) waiters.shift()?.();
        return result;
      },
      [legacyControl.channel]: (args, ctx) => {
        const result = agent.bindings[legacyControl.channel](args, ctx);
        if ((args[0] as { wait?: boolean }).wait) waiters.shift()?.();
        return result;
      },
    },
  });
  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  const lifetime = new AbortController();
  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey, events: createEventHub(),
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const response = await route.handle(request);
      if (response.body.ok && request.channel === preference.channel) state.after?.();
      return response;
    } },
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: typeof send) => attach(id, owner, publish) });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  cleanup.push(async () => {
    lifetime.abort();
    for (const stream of streams) stream.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    state.held = false;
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
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream,
        onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: () => {},
      onEvent() {},
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    streams.push(sse);
    await ready.promise;
    const docs = new Map<unknown, Doc>();
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: url, token, instanceId: 'host',
      modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),

      documentPolicy: createHostIpcDocumentPolicy(entries),
    });
    const adapter = localAgentRegistration(entries, true);
    assert.equal(adapter.desktop, false);
    assert.equal(adapter.proxy.length, 4);
    assert.equal(adapter.control, control);
    registerHostIpcProxies({
      proxy, entries: adapter.proxy,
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

        control: (command: object) => proxy.invoke(control, [command], docs.get(sender)),
        legacyControl: (command: object) => proxy.invoke(legacyControl, [command], docs.get(sender)),
        relay: (window: Parameters<typeof relayLocalAgentConfirmations>[3]) =>
          relayLocalAgentConfirmations(proxy, control, docs.get(sender)!, window),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    assert.equal(handlers.has(control.channel), false);
    return { main: openWindow('main'), secondary: openWindow('secondary'), disconnect: () => sse.stop() };
  }
  return {
    ...await connect(), inputQueue, output, pending, observed, db, ready, bindings: () => JSON.parse(fs.readFileSync(file, 'utf8')).bindings, accepted: accepted.promise, live: () => live,
    async rpc(method: string, params: Record<string, unknown> = {}) {
      const { port } = JSON.parse(fs.readFileSync(discovery, 'utf8'));
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
        body: JSON.stringify({ version: 1, id: randomUUID() + ':1', method,
          params: { sessionId: 'task', cwd: root, model: 'test', tools: [], access: 'none', ...params } }),
      });
      return response.json();
    },
    discovery, waiting, read, state, stop, agent, replace() { graph = { maker }; },
    profile, restart: () => assembleLocalAgent({ ...ports, signal: new AbortController().signal }),
  };
}

test('attached and standalone select a single settings writer and never proxy renderer prompt answers', () => {
  assert.deepEqual(localAgentRegistration([], false), { desktop: true, proxy: [], control: undefined, controls: [] });
  assert.equal(localAgentRegistration(LOCAL_AGENT_IPC.filter(entry => entry !== control), true).control, legacyControl);
  assert.equal(localAgentRegistration(LOCAL_AGENT_IPC, true).control, control);
  assert.throws(() => localAgentRegistration(LOCAL_AGENT_IPC.filter(entry => entry !== list), true));
  assert.throws(() => localAgentRegistration([...LOCAL_AGENT_IPC, control], true));
});

test('signed main and secondary share one grant writer and only the development main can read discovery', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.main.send(list.channel), [{ id: 'one', name: 'Synthetic', clientId: 'demo' }]);
  assert.equal((await f.main.send(dev.channel)).state, 'ready');
  await assert.rejects(f.secondary.send(dev.channel));
  assert.equal(await f.main.send(preference.channel, ['one', true]), true);
  assert.equal(f.read()[0].createVisibleSessions, true);
  assert.deepEqual(await f.secondary.send(list.channel),
    [{ id: 'one', name: 'Synthetic', clientId: 'demo', createVisibleSessions: true }]);
  f.state.held = true;
  f.state.generation++;
  await assert.rejects(f.main.send(preference.channel, ['one', false]));
  assert.equal(f.read()[0].createVisibleSessions, true);
});

test('committed preference is delivered through a hold and suppressed after Maker replacement', async t => {
  const f = await fixture(t);
  f.state.after = () => { f.state.generation++; f.state.held = true; };
  assert.equal(await f.main.send(preference.channel, ['one', true]), true);
  assert.equal(f.read()[0].createVisibleSessions, true);
  f.state.held = false;
  f.state.after = f.replace;
  await assert.rejects(f.main.send(preference.channel, ['one', false]));
  assert.notEqual(f.read()[0].createVisibleSessions, true);
  await assert.rejects(f.main.send(list.channel));
});

test('revoke needs one signature from the requesting document and cannot be replayed', async t => {
  const f = await fixture(t);
  await f.main.send(list.channel);
  await f.secondary.send(list.channel);
  const waiting = f.waiting();
  const prompt = f.main.control({ wait: true });
  await Promise.race([waiting, prompt.then(() => assert.fail())]);
  const operation = f.main.send(revoke.channel, ['one']);
  const result = await prompt as { ticket: string; message: string };
  assert.ok(result.ticket);
  assert.equal(f.read().length, 1);
  const yes = { ticket: result.ticket, accepted: true };
  await assert.rejects(f.secondary.control(yes));
  assert.equal(await f.main.control({ ...yes, ticket: randomUUID() }), false);
  assert.equal(await f.main.control(yes), true);
  assert.equal(await operation, true);
  assert.equal(await f.main.control(yes), false);
  assert.equal(f.read().length, 0);
});

for (const loss of ['hold', 'closed', 'replacement', 'owner', 'retired'] as const) {
  test(`pending original confirmation cannot revoke after ${loss}`, async t => {
    const f = await fixture(t);
    await f.main.send(list.channel);
    const waiting = f.waiting();
    const prompt = f.main.control({ wait: true });
    await Promise.race([waiting, prompt.then(() => assert.fail())]);
    const operation = f.main.send(revoke.channel, ['one']).then(value => value, () => false);
    const { ticket } = await prompt as { ticket: string };
    assert.ok(ticket);
    if (loss === 'hold') f.state.generation++;
    if (loss === 'closed') f.main.close();
    if (loss === 'replacement') f.replace();
    if (loss === 'owner') commitVolatileAppSession('cloud', 'B', true);
    if (loss === 'retired') f.stop.abort();
    const accepted = await f.main.control({ ticket, accepted: true }).catch(() => false);
    assert.equal(accepted, false);
    if (loss === 'replacement') f.stop.abort();
    assert.equal(await operation, false);
    assert.equal(f.read().length, 1);
  });
}

test('a poll that loses write authority after taking a prompt refuses it and frees the next poll', async t => {
  const f = await fixture(t);
  await f.main.send(list.channel);
  const waiting = f.waiting();
  const stale = f.main.control({ wait: true });
  await Promise.race([waiting, stale.then(() => assert.fail())]);
  f.state.copied = () => {
    f.state.copied = undefined;
    queueMicrotask(() => { f.state.active = false; });
  };
  const refused = f.main.send(revoke.channel, ['one']).then(value => value, () => false);
  await assert.rejects(stale);
  f.state.active = true;
  const next = f.waiting();
  const prompt = f.main.control({ wait: true });
  await Promise.race([next, prompt.then(() => assert.fail())]);
  const operation = f.main.send(revoke.channel, ['one']);
  const { ticket } = await prompt as { ticket: string };
  assert.ok(ticket);
  assert.equal(await refused, false);
  assert.equal(f.read().length, 1);
  assert.equal(await f.main.control({ ticket, accepted: true }), true);
  assert.equal(await operation, true);
  assert.equal(f.read().length, 0);
});

test('a separate process cannot take the profile while pairing through the original signed document', async t => {
  const f = await fixture(t);
  await f.main.send(list.channel);
  const waiting = f.waiting();
  const accepted = Promise.withResolvers<void>();
  const relay = f.main.relay({
    current: () => !f.stop.signal.aborted,
    changed: () => accepted.resolve(),
    async confirm(copy, signal, register) {
      assert.equal('ticket' in copy, false);
      assert.equal(copy.title, 'localAgent.connectTitle');
      register(() => !signal.aborted);
      return true;
    },
  });
  const stopped = relay.catch(error => { if (!f.stop.signal.aborted) throw error; });
  await Promise.race([waiting, stopped.then(() => assert.fail())]);
  const child = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { withCrossProcessLock } from '../desktop/src/main/device-link/crossProcessLock.ts';
    const dir = process.argv[1];
    await withCrossProcessLock(join(dir, 'host.lock'), { label: 'local-agent-host', waitMs: 0 },
      async lock => assert.deepEqual(lock, { held: false, reason: 'busy' }));
    const { port } = JSON.parse(readFileSync(join(dir, 'discovery.json'), 'utf8'));
    const url = 'http://127.0.0.1:' + port;
    const rpc = async (method, params) => {
      const response = await fetch(url + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, method, params }) });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const { id, claim } = await rpc('connect/start', { client: { id: 'second', name: 'Synthetic child' } });
    const done = await fetch(url + '/connect/' + id);
    await done.arrayBuffer();
    const grant = await rpc('connect/poll', { id, claim });
    assert.equal(grant.state, 'approved');
    assert.equal(typeof grant.token, 'string');
  `;
  await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', child, join(f.profile, 'local-agent'),
  ], { timeout: 30_000 });
  await Promise.race([accepted.promise, stopped.then(() => assert.fail())]);
  assert.deepEqual(f.read().map((grant: { client: { id: string } }) => grant.client.id), ['demo', 'second']);
  assert.equal((await f.secondary.send<unknown[]>(list.channel)).length, 2);
  f.stop.abort();
  f.main.close();
  await stopped;
  await f.agent.close();
  assert.equal(fs.existsSync(f.discovery), false);
});

test('a packaged instance never returns discovery and a restarted writer reads only published grants', async t => {
  const f = await fixture(t, true);
  assert.equal(await f.main.send(dev.channel), null);
  assert.equal(await f.main.send(preference.channel, ['one', true]), true);
  const original = fs.readFileSync(f.discovery, 'utf8');
  await f.agent.close();
  const next = await f.restart();
  try {
    assert.equal(original === fs.readFileSync(f.discovery, 'utf8'), false);
    await assert.rejects(f.main.send(preference.channel, ['one', false]));
    assert.equal(f.read()[0].createVisibleSessions, true);
  } finally {
    await next.close();
  }
});

for (const outcome of ['refused', 'flushed'] as const) {
  const title = outcome === 'refused'
    ? 'a failed revocation flush quarantines the original process instead of transferring its lock'
    : 'a successful revocation flush stops the original process and releases its lock';
  test(title, async t => {
    const directory = fs.mkdtempSync(join(os.tmpdir(), 'local-drain-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const child = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { join } from 'node:path';
      import { startLocalAgentService } from '../desktop/src/main/local-agent/serviceCore.ts';
      import { withCrossProcessLock } from '../desktop/src/main/device-link/crossProcessLock.ts';
      const [directory, outcome] = process.argv.slice(1);
      const file = join(directory, 'grants.json');
      const stored = JSON.stringify({ version: 2, grants: [{
        id: 'id', client: { id: 'app', name: 'Synthetic' }, hash: '0'.repeat(64), scope: 'test',
      }] });
      fs.writeFileSync(file, stored);
      const service = await startLocalAgentService({
        directory, scope: () => 'test', version: 'test', warn() {},
      }, new AbortController().signal);
      assert.equal(service.connections().length, 1);
      const rename = fs.renameSync;
      let injected = 0;
      if (outcome === 'refused') {
        fs.renameSync = (from, to) => {
          if (String(to) !== file) return rename(from, to);
          injected++;
          throw Object.assign(new Error('injected grant flush failure'), { code: 'EIO' });
        };
      }
      const lock = () => withCrossProcessLock(join(directory, 'host.lock'), { label: 'local-agent-host', waitMs: 0 },
        async held => held);
      if (outcome === 'refused') {
        await assert.rejects(service.revoke('id'));
        await assert.rejects(service.close(), { code: 'GRANT_PERSIST_FAILED' });
        assert.ok(injected >= 2);
        assert.equal(fs.readFileSync(file, 'utf8'), stored);
        assert.deepEqual(await lock(), { held: false, reason: 'busy' });
      } else {
        assert.equal(await service.revoke('id'), true);
        await service.close();
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).grants.length, 0);
        assert.equal((await lock()).held, true);
      }
      process.exit(0);
    `;
    await promisify(execFile)(process.execPath, [
      '--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', child, directory, outcome,
    ], { timeout: 30_000 });
  });
}

async function openVisible(t: TestContext) {
  const f = await fixture(t, false, true);
  assert.equal(await f.main.send(preference.channel, ['one', true]), true);
  const opened = await f.rpc('session/open');
  assert.equal(opened.error, undefined);
  const id = opened.result.cindySessionId;
  assert.ok(id);
  assert.equal(f.live()?.id, id);
  assert.equal(localAppToolPolicy(id), 'client-only');
  assert.deepEqual(f.db.prepare('SELECT permission_mode, provider_id FROM sessions WHERE id = ?').get(id),
    { permission_mode: 'ask', provider_id: 'test' });
  assert.equal((await f.rpc('send', { parts: [{ type: 'text', text: 'task input' }] })).error, undefined);
  return { f, id, publish: await f.accepted };
}

test('the installed Maker owns visible input and hands the same session back once', async t => {
  const { f, id, publish } = await openVisible(t);
  await publish();
  const rows = (role: string) => f.db.prepare('SELECT content FROM messages WHERE session_id = ? AND role = ?').all(id, role);
  assert.equal(rows('user').length, 1);
  await takeOverLocalAgentVisibleSession(id);
  await takeOverLocalAgentVisibleSession(id);
  assert.equal(localAppToolPolicy(id), null);
  assert.equal(f.live(), undefined);
  assert.equal(rows('context_rebuild').length, 1);
  await assert.rejects(publish());
  assert.equal(rows('user').length, 1);
});

test('owner drain blocks late user input while the profile lease is still live', async t => {
  const { f, id, publish } = await openVisible(t);
  f.state.draining = true;
  await assert.rejects(publish());
  assert.deepEqual(f.db.prepare('SELECT id FROM messages').all(), []);
  f.state.draining = false;
  await takeOverLocalAgentVisibleSession(id);
});

test('a hold cycle fences an already accepted client before the visible message is stored', async t => {
  const { f, id, publish } = await openVisible(t);
  f.state.generation++;
  await assert.rejects(publish());
  assert.deepEqual(f.db.prepare('SELECT id FROM messages').all(), []);
  await takeOverLocalAgentVisibleSession(id);
});

test('the original Maker cannot publish a session after its graph is replaced during open', async t => {
  const f = await fixture(t, false, true);
  assert.equal(await f.main.send(preference.channel, ['one', true]), true);
  f.ready.created = f.replace;
  assert.ok((await f.rpc('session/open')).error);
  assert.equal(f.live(), undefined);
  assert.deepEqual(f.observed, []);
});

test('closing the installation drains the original visible handle before a successor opens', async t => {
  const { f, id, publish } = await openVisible(t);
  await f.agent.close();
  await assert.rejects(publish());
  assert.equal(localAppToolPolicy(id), null);
  assert.equal(f.live(), undefined);
  assert.deepEqual(f.db.prepare('SELECT role FROM messages').all(), [{ role: 'context_rebuild' }]);
  const next = await f.restart();
  await next.close();
});

test('changing the handoff generation before commit blocks takeover until a fresh close', async t => {
  const { f, id } = await openVisible(t);
  f.ready.window = () => { f.state.generation++; };
  await assert.rejects(takeOverLocalAgentVisibleSession(id));
  assert.equal(localAppToolPolicy(id), 'client-only');
  assert.deepEqual(f.db.prepare('SELECT role FROM messages').all(), []);
  f.ready.window = () => {};
  await takeOverLocalAgentVisibleSession(id);
  assert.equal(localAppToolPolicy(id), null);
  assert.deepEqual(f.db.prepare('SELECT role FROM messages').all(), [{ role: 'context_rebuild' }]);
});

test('confirmed revoke-all invalidates the visible runtime, stored resume and late acceptance together', async t => {
  const { f, id, publish } = await openVisible(t);
  assert.equal(await f.main.control({ wait: true }), true);
  const waiting = f.waiting();
  const decision = f.main.control({ wait: true });
  await Promise.race([waiting, decision.then(() => assert.fail())]);
  assert.equal(Object.keys(f.bindings()).length, 1);
  const operation = f.main.send(revoke.channel, []);
  const { ticket } = await decision as { ticket: string };
  assert.equal(await f.main.control({ ticket, accepted: true }), true);
  assert.equal(await operation, true);
  assert.deepEqual(f.read(), []);
  assert.deepEqual(f.bindings(), {});
  assert.equal(localAppToolPolicy(id), null);
  await assert.rejects(publish());
  assert.deepEqual(f.db.prepare('SELECT role FROM messages').all(), [{ role: 'context_rebuild' }]);
});

test('a visible application dispatch is a real Host turn and announces creation to sessions', async t => {
  const { f, id, publish } = await openVisible(t);
  assert.equal(f.inputQueue.isTurnRunning(id), true);
  assert.ok(f.observed.some(event => typeof event === 'object' && event && 'action' in event &&
    event.action === 'create' && 'sessionId' in event && event.sessionId === id));
  await publish();
  const stamp = { sessionTurnGeneration: 1, sessionInstanceId: f.live()?.instanceId };
  const reply = { type: 'text', data: { text: 'Visible reply', isFinal: true }, agentMeta: { uuid: 'reply' } };
  f.output.emit('event', { ...reply, ...stamp, sessionTurnGeneration: 0 });
  f.output.emit('event', { ...reply, ...stamp });
  f.output.emit('event', { type: 'done', data: {}, ...stamp });
  await t.waitFor(() => assert.equal(f.inputQueue.isTurnRunning(id), false));
  await takeOverLocalAgentVisibleSession(id);
  const rows = f.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'").all(id);
  assert.equal(rows.length, 1);
  assert.match(JSON.stringify(rows), /Visible reply/);
  assert.match(await f.pending.peek(id) ?? '', /Visible reply/);
  assert.equal(f.inputQueue.isTurnRunning(id), false);
});

test('the production execution guard rejects grouped providers and existing group assignments', () => {
  const check = createHostProviderExecutionCheck({
    hostProviderGroups: { readProviderGroup: id => id === 'group' ? { members: [] } : null },
    hostProviderBindings: { readProviderGroupBinding: id => id === 'assigned' ? { providerId: 'group' } : null },
  });
  assert.throws(() => check('new', 'group'), /UNSUPPORTED_CAPABILITY/);
  assert.throws(() => check('assigned', 'member'), /UNSUPPORTED_CAPABILITY/);
});

test('the current Host task gate cannot substitute a scheduled device for a visible application', () => {
  for (const agentDeviceId of ['device', 'share:guest']) {
    const task = { agentDeviceId, source: null };
    assert.equal(isScheduledDeviceAgentTask(task), false);
    assert.throws(() => assertHostTaskExecutionSupported(task, false, false, isScheduledDeviceAgentTask(task)),
      /remote execution/);
  }
});

test('v2 confirmation control delivers tertiaryText and relays once and deny decisions without persisting grants', async t => {
  const f = await fixture(t);
  await f.main.send(list.channel);
  const { port } = JSON.parse(fs.readFileSync(f.discovery, 'utf8')) as { port: number };
  const anonRpc = async (method: string, params: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json() as { result: Record<string, unknown> }).result;
  };
  const waitingOnce = f.waiting();
  const oncePrompt = f.main.control({ wait: true }) as Promise<Record<string, unknown>>;
  await Promise.race([waitingOnce, oncePrompt.then(() => assert.fail())]);
  const onceStart = await anonRpc('connect/start', { client: { id: 'host-once', name: 'Host Once' } });
  const promptPayload = await oncePrompt;
  assert.equal(promptPayload.tertiaryText, 'localAgent.allowOnce');
  assert.equal(await f.main.control({ ticket: promptPayload.ticket, decision: 'once' }), true);
  await (await fetch(`http://127.0.0.1:${port}/connect/${onceStart.id}`)).arrayBuffer();
  const onceGrant = await anonRpc('connect/poll', { id: onceStart.id, claim: onceStart.claim });
  assert.equal(onceGrant.state, 'approved');
  assert.equal(typeof onceGrant.token, 'string');
  assert.deepEqual(f.read().map((grant: { client: { id: string } }) => grant.client.id), ['demo']);
  assert.equal((await f.main.send<unknown[]>(list.channel)).length, 1);

  const waitingDeny = f.waiting();
  const denyPrompt = f.main.control({ wait: true }) as Promise<Record<string, unknown>>;
  await Promise.race([waitingDeny, denyPrompt.then(() => assert.fail())]);
  const denyStart = await anonRpc('connect/start', { client: { id: 'host-deny', name: 'Host Deny' } });
  const denyPayload = await denyPrompt;
  assert.equal(await f.main.control({ ticket: denyPayload.ticket, decision: 'deny' }), true);
  await (await fetch(`http://127.0.0.1:${port}/connect/${denyStart.id}`)).arrayBuffer();
  const denyResult = await anonRpc('connect/poll', { id: denyStart.id, claim: denyStart.claim });
  assert.equal(denyResult.state, 'denied');
});

test('v1 confirmation control strips tertiaryText and rejects structured decision payloads', async t => {
  const f = await fixture(t);
  await f.main.send(list.channel);
  const { port } = JSON.parse(fs.readFileSync(f.discovery, 'utf8')) as { port: number };
  const anonRpc = async (method: string, params: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json() as { result: Record<string, unknown> }).result;
  };
  const waiting = f.waiting();
  const legacyPrompt = f.main.legacyControl({ wait: true }) as Promise<Record<string, unknown>>;
  await Promise.race([waiting, legacyPrompt.then(() => assert.fail())]);
  const start = await anonRpc('connect/start', { client: { id: 'host-v1', name: 'Host V1' } });
  const payload = await legacyPrompt;
  assert.equal('tertiaryText' in payload, false);
  await assert.rejects(f.main.legacyControl({ ticket: payload.ticket, decision: 'once' }));
  assert.equal(await f.main.legacyControl({ ticket: payload.ticket, accepted: false }), true);
  await (await fetch(`http://127.0.0.1:${port}/connect/${start.id}`)).arrayBuffer();
  const result = await anonRpc('connect/poll', { id: start.id, claim: start.claim });
  assert.equal(result.state, 'denied');
});
