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
import { assembleLocalAgent } from './local-agent.js';
import type { LocalAgentHostPorts } from '../agent/wave4/localAgentHostCore.js';

const [list, dev, revoke, preference, control] = LOCAL_AGENT_IPC;
type Doc = { id: string; signal: AbortSignal };
async function fixture(t: TestContext, packaged = false) {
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
    active: true, held: false, generation: 0, after: undefined as (() => void) | undefined,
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

  const file = join(dir, 'local-agent', 'grants.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 2, grants: [{
    id: 'one', client: { name: 'Synthetic', id: 'demo' }, hash: '0'.repeat(64),
    scope: createHash('sha256').update('cloud:A').digest('hex'),
  }] }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).grants;
  const discovery = join(profile, 'local-agent', 'discovery.json');
  const stop = new AbortController();
  const maker: NonNullable<ReturnType<LocalAgentHostPorts['graph']>>['maker'] = {
    listAvailableAgents: () => [], startLocalAgentSession: async () => assert.fail(), recyclePiRuntimeIfResourcesDrifted: async () => assert.fail(),
  };
  let graph = { maker };
  const current = () => !!getCurrentDbClientSnapshot();
  const controllers = createHostConfirmations({ current, onRegistered(reg, proof) { agent.registered(reg, proof); } });
  const ports: LocalAgentHostPorts = {
    graph: () => graph, signal: stop.signal, holdGeneration: () => state.generation, admission: () => lease,
    captureDocument: (ctx, delivery) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, delivery),
    visible: { open: async () => assert.fail(), close: async () => assert.fail(), released: () => assert.fail(), persistInput: async () => assert.fail() },
    environment: {
      providers: async () => [], remoteModels: async () => [], routing: async () => assert.fail(),
      version: 'test', t: key => key, warn: () => {},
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
        relay: (window: Parameters<typeof relayLocalAgentConfirmations>[3]) =>
          relayLocalAgentConfirmations(proxy, control, docs.get(sender)!, window),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    assert.equal(handlers.has(control.channel), false);
    return { main: openWindow('main'), secondary: openWindow('secondary'), disconnect: () => sse.stop() };
  }
  return {
    ...await connect(), discovery, waiting, read, state, stop, agent, replace() { graph = { maker }; },
    profile, restart: () => assembleLocalAgent({ ...ports, signal: new AbortController().signal }),
  };
}

test('attached and standalone select a single settings writer and never proxy renderer prompt answers', () => {
  assert.deepEqual(localAgentRegistration([], false), { desktop: true, proxy: [], control: undefined });
  assert.throws(() => localAgentRegistration(LOCAL_AGENT_IPC.slice(1), true));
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

test('a failed revocation flush quarantines the original process instead of transferring its lock', async t => {
  const directory = fs.mkdtempSync(join(os.tmpdir(), 'local-drain-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const child = `
    import assert from 'node:assert/strict';
    import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { startLocalAgentService } from '../desktop/src/main/local-agent/serviceCore.ts';
    import { withCrossProcessLock } from '../desktop/src/main/device-link/crossProcessLock.ts';
    const directory = process.argv[1];
    const file = join(directory, 'grants.json');
    writeFileSync(file, JSON.stringify({ version: 2, grants: [{
      id: 'id', client: { id: 'app', name: 'Synthetic' }, hash: '0'.repeat(64), scope: 'test',
    }] }));
    const service = await startLocalAgentService({
      directory, scope: () => 'test', version: 'test', warn() {},
    }, new AbortController().signal);
    assert.equal(service.connections().length, 1);
    renameSync(file, file + '.prior');
    mkdirSync(file);
    await assert.rejects(service.revoke('id'));
    await assert.rejects(service.close(), { code: 'GRANT_PERSIST_FAILED' });
    await withCrossProcessLock(join(directory, 'host.lock'), { label: 'local-agent-host', waitMs: 0 },
      async lock => assert.deepEqual(lock, { held: false, reason: 'busy' }));
  `;
  await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', child, directory,
  ], { timeout: 30_000 });
});
