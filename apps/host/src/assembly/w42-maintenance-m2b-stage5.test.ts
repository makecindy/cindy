import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import disk from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Maker, createConsoleLogger } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint, checkHostIpcValue } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, ownerScopedUserDataPath, isAppSessionBoundaryPending, onAppSessionInvalidated, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { companionInstallationId } from '../../../desktop/src/main/companion-cloud/state.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { getClaudeSessionBackgroundActivity } from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { requestWorkspaceMove } from '../../../desktop/src/main/workspace-migration/service.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostCompanionAssembly, holdHostCompanionProfile } from '../agent/companion-assembly.js';
import { createHostCompanionEntry } from '../agent/companion-entry.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createDesktopScanner } from '../agent/profile-coexistence.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { batchThreeSources, createSessionControlAdmission } from './wiring/services.js';
import { wireWave4Maintenance } from './wiring/wave4-maintenance.js';

const cancel = 'local-db:bots:workspace-migration:cancel';
const status = 'local-db:bots:workspace-migration:status';
const buddy = 'bot-local';
const family = 'wave4-maintenance';
const lifetime = 'internal:document-lifetime';
const entries = HOST_IPC_FAMILIES[family];

const transientRemovalCodes = ['EBUSY', 'EPERM', 'ENOTEMPTY'];
const removalAttempts = 10;

async function removeTemporaryRoot(root: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fs.rm(root, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= removalAttempts || !transientRemovalCodes.includes(code)) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * 100));
    }
  }
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = disk.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-ipc-')));
  t.after(() => removeTemporaryRoot(root));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const state = {
    held: false, device: false,
    after: undefined as undefined | (() => void | Promise<void>),
  };
  const cutover = new AbortController();
  t.after(() => cutover.abort());
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => cutover.signal.throwIfAborted(),
    async verifyRetirement(profilePath) {
      return {
        profile: profilePath, inventory: 'complete', writerPids: await createDesktopScanner(profilePath)(),
        telegram: 'unused', discord: 'unused', feishu: 'unused',
      };
    },
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner' });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const maker = new Maker({
    agents: {}, storage: new OwnerSessionStorage({ db: () => client }),
    logger: createConsoleLogger('maintenance'),
  });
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
  const holdGeneration = queue.profileHoldGeneration;
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const heldReason = () => state.held ? 'held' : null;

  const deny = (): never => assert.fail('Unexpected unrelated service');
  const graph = { maker };
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId: 'host', profileDir: profile, admission: () => lease,
    heldReason, maker: () => graph.maker, orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });
  const registered = new Map<string, AbortSignal>();
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
      registered.set(reg.document, reg.signal);
    },
  }));
  const scheduler = createHostScheduler({ profileHold: heldReason } as Parameters<typeof createHostScheduler>[0]);
  const maintenance = createMaintenanceServices({
    current: sessionControlAdmission.current, holdGeneration, assertWritable: lease.assertCurrent,
    scheduler, receiver: () => null, provisioning: () => null,
  });
  const preferences = new Map<string, { key: string; revision: number; value: unknown }>();
  const keyName = 'companion.install.v1';
  preferences.set(keyName, { key: keyName, revision: 1, value: { installationId: companionInstallationId(), deviceId: 'here' } });
  const actor = { kind: 'bot', name: 'Buddy', id: randomUUID(), externalId: buddy, homeDeviceId: 'here' };
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'here', profileHoldGeneration: holdGeneration, profileHeld: queue.isHeldForDesktop,
    async request<T>(route: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (route === '/me') return { actor: { id: 'member' }, deviceId: 'here', capabilities: { companionHome: true } } as T;
      assert.equal(route, '/actors');
      return [actor] as T;
    },
  });
  const companion = createHostCompanionAssembly({
    facts: () => ({
      owner: activeOwnerScopeKey(), realm: 'global', device: 'here', endpoint: 'https://example.invalid',
      snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: true, authenticated: true, authClosed: false,
      graphReady: true, runtimeReady: true, boundaryPending: isAppSessionBoundaryPending(),
    }),
    input: queue, entry,
    async request(_scope: unknown, route: string, signal: AbortSignal, method = 'GET',
      body?: { key: string; expectedRevision: number; value: unknown }, actorId?: string, check?: () => void) {
      signal.throwIfAborted();
      check?.();
      if (method === 'POST') {
        assert.equal(route, '/preferences');
        assert.equal(actorId, actor.id);
        assert.ok(body);
        const revision = preferences.get(body.key)?.revision ?? 0;
        assert.equal(body.expectedRevision, revision);
        preferences.set(body.key, { key: body.key, revision: revision + 1, value: body.value });
        return { revision: revision + 1 };
      }
      assert.equal(method, 'GET');
      if (route.startsWith('/preferences')) {
        const filter = new URL(route, 'https://example.invalid').searchParams.get('key');
        return [...preferences.values()].filter(row => !filter || row.key === filter);
      }
      return [];
    },
    openSocket: deny, token: () => null, refreshToken: deny,
    local: () => ({
      profileDir: profile, readEffectiveBotModelChain: deny, validateTaskModel: deny,
      listMcpServers: deny, projectIo: {}, memory: () => null, remoteControlEnabled: () => false,
    }),
    coordination: { listDevices: async () => [{ id: 'here' }], receiveVersion: () => 0, uploadAvatar: deny },
    supportsProjectAutomation: () => false, changed: () => context.diagnostic('companion changed'),
    accountPreferenceChanged: deny, peerInboxChanged: deny, accountChangesResumed: deny, log: console,
  } as unknown as Parameters<typeof createHostCompanionAssembly>[0]);
  async function ready() {
    companion.refresh();
    await companion.runtime()!.refresh();
    assert.ok(companion.runtime()!.ready());
    const homes = companion.local()!.host.homes;
    assert.equal(homes.homeOf(buddy), 'here');
    return homes;
  }
  function hold() {
    assert.ok(holdHostCompanionProfile({
      isHeldForDesktop: queue.isHeldForDesktop, holdForDesktop: queue.holdForDesktop,
    }, 'held', () => {
      state.held = queue.isHeldForDesktop();
      companion.hold();
      void maintenance.retire();
    }));
    assert.ok(state.held);
  }
  t.after(async () => {
    controllers.close();
    await companion.stop();
    state.held = false;
    await owners.retire();
    await maintenance.retire();
    await queue.dispose();
    sessionControlAdmission.dispose();
    entry.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
  });
  const services = {
    profileDir: profile, admission: lease, eventHub: events, runtime: { owner: 'owner' },
    inputQueue: queue, agentGraph: graph, layout, account: { realm: 'global' }, sessionControlAdmission,
    hostLog: console, hostWriteRefusal: heldReason, captureMaintenance: maintenance.capture,
    assertHostIpcWritable: lease.assertCurrent, taskWriteAdmission, captureWave4: owners.capture,
    get companionAssembly() { return companion; },
  };
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current, layout, idleMaintenance: () => null, plugins: deny, groupEntry: deny, market: { catalog: deny },
    refresh: deny, invalidate: deny, sessionCreated: deny, codexAuthInjection: deny,
    background: getClaudeSessionBackgroundActivity,
    getScheduler: scheduler.getSchedulerIfInitialized,
  });
  (await owners.beginStartup())({ current, third, rotate: deny, im: { official: deny } });
  const wired = wireWave4Maintenance(services);
  const calls: string[] = [];
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === family);
  const ctx = createHostAssemblyContext({
    ...services, ...wired, assertWritable: lease.assertCurrent, localDbAdmission: taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
  } as unknown as Parameters<typeof createHostAssemblyContext>[0], families);
  const bindings = assembleHostFamilies(families, ctx)[family];
  const owner = getActiveDataOwnerPushStamp(), instance = 'host', token = randomUUID();
  const ipcRoute = createHostIpcRoute({
    entries, instanceId: instance, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    bindings: Object.fromEntries(Object.entries(bindings).map(([channel, invoke]) => {
      const dispatch = async (...args: Parameters<typeof invoke>) => {
        const result = await (state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel },
          () => invoke(...args)) : invoke(...args));
        calls.push(channel);
        await state.after?.();
        return result;
      };
      return [channel, dispatch];
    })),
  });
  assert.equal(nativeWindowPublicKey.asymmetricKeyType, 'ed25519');
  const server = createHostServer({
    instanceId: instance, token, ipcRoute, events, nativeWindowPublicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, deliver: () => boolean) => attach(id, owner, deliver) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window(role: 'main' | 'secondary') {
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = {
      parent: null, isDestroyed: () => false,
      url: 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
    };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => role === 'main' ? win : null, fromSender: () => win,
      secondary: () => role === 'secondary', trusted: candidate => candidate === win, shell: address => address === 'file:///index.html',
    });
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream, onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: value => context.diagnostic(role + ' ' + value.status),
      onEvent: event => assert.notEqual(event.type, 'host_wallpaper_progress'),
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    t.after(() => sse.stop());
    await ready.promise;
    const born = Date.now(), ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
    const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    assert.ok(proof);
    const post = async (channel: string, body: object, mode?: string) => {
      const request = new Headers({ ...headers, 'x-cindy-ipc-document': doc.id, 'content-type': 'application/json' });
      const entry = entries.find(e => e.channel === channel);
      if (entry) request.set('x-cindy-ipc-contract', hostIpcFingerprint(entry));
      if (mode === 'no-stream') request.delete('x-cindy-model-connection');
      if (mode === 'web') request.set('origin', 'https://example.invalid');
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: request, body: JSON.stringify({ ...body, owner }),
      });
      const payload = await response.json();
      if (entry && response.ok) assert.equal(checkHostIpcValue(entry.result, payload.result), null);
      return { status: response.status, body: payload };
    };
    const open = await post(lifetime, { operation: 'open', born, windowBinding: proof.metadata });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const ticket = open.body.result;
    return {
      ticket,
      invoke: (channel: string, args: unknown[], mode?: string, documentTicket = ticket) =>
        post(channel, { args, documentTicket }, mode),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      async close() {
        const signal = registered.get(doc.id);
        assert.ok(signal && !signal.aborted);
        const closed = once(signal, 'abort', { signal: AbortSignal.timeout(5000) });
        sse.stop();
        await closed;
      },
    };
  }
  const [a, b] = await Promise.all([window('main'), window('secondary')]);
  return { root, db: opened.db, lease, a, b, calls, companion, ready, state, hold, release: occupancy.release };
}

async function pendingMove(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = ownerScopedUserDataPath();
  const source = path.join(owner, 'bots', buddy, 'workspace');
  const file = path.join(source, 'keep.txt');
  const target = path.join(f.root, 'moved', randomUUID());
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(file, 'original');
  const before = await fs.stat(file, { bigint: true });
  f.db.prepare("INSERT INTO bot_profiles(id, display_name, status, created_at, updated_at) VALUES (?, 'Buddy', 'active', 1, 1)").run(buddy);
  await requestWorkspaceMove(owner, buddy, target, f.lease.assertCurrent);
  const dir = path.join(owner, 'workspace-migrations');
  const journal = (await fs.readdir(dir)).find(name => name.endsWith('.json'))!;
  const read = () => JSON.parse(disk.readFileSync(path.join(dir, journal), 'utf8'));
  const pending = read();
  assert.equal(pending.phase, 'pending');
  function verify(phase: 'pending' | 'cancelled') {
    assert.deepEqual(read(), { ...pending, phase });
    assert.ok(!disk.readdirSync(dir).some(name => name.endsWith('.tmp')));
    assert.equal(disk.readFileSync(file, 'utf8'), 'original');
    const after = disk.lstatSync(file, { bigint: true });
    assert.deepEqual([after.dev, after.ino, after.mtimeNs], [before.dev, before.ino, before.mtimeNs]);
    assert.ok(!disk.lstatSync(source).isSymbolicLink() && !disk.existsSync(target));
  }
  return { journal, verify, source, target };
}

test('migration requires local native documents and the requesting window ticket', async t => {
  const f = await fixture(t);
  const move = await pendingMove(f);
  await f.ready();
  for (const channel of [cancel, status]) {
    const entry = entries.find(e => e.channel === channel)!;
    assert.deepEqual(entry.audience, ['local']);
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.access, channel === status ? 'read' : 'write');
    if (channel === cancel) assert.equal(entry.awaitsAcceptedWork, true);
    for (const mode of ['web', 'no-stream']) {
      const response = await f.a.invoke(channel, [buddy], mode);
      assert.equal(response.status, 403, JSON.stringify(response));
    }
    assert.notEqual((await f.b.invoke(channel, [buddy], undefined, f.a.ticket)).status, 200);
    f.state.device = true;
    assert.notEqual((await f.b.invoke(channel, [buddy])).status, 200);
    f.state.device = false;
    for (const id of [' ', 'x'.repeat(201), { botId: buddy }]) {
      assert.ok(checkHostIpcValue(entry.params[0], id));
      assert.notEqual((await f.a.invoke(channel, [id])).status, 200);
    }
  }
  assert.deepEqual(f.calls, []);
  move.verify('pending');
});

test('migration status and cancellation share one journal across two windows', async t => {
  const f = await fixture(t);
  const move = await pendingMove(f);
  await f.ready();
  const initial = await f.a.invoke(status, [buddy]);
  assert.equal(initial.status, 200, JSON.stringify(initial));
  assert.equal(initial.body.result.botId, buddy);
  assert.equal(initial.body.result.phase, 'pending');
  assert.equal(initial.body.result.source, move.source);
  assert.equal(initial.body.result.target, move.target);
  assert.equal(initial.body.result.canSchedule, false);
  move.verify('pending');
  const result = await f.b.invoke(cancel, [buddy]);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.body.result.phase, 'cancelled');
  assert.equal(result.body.result.canSchedule, false);
  assert.deepEqual((await f.a.invoke(status, [buddy])).body.result, result.body.result);
  assert.deepEqual(f.calls, [status, cancel, status]);
  move.verify('cancelled');
});

test('migration refuses unbound, empty, foreign, shadow and deleting homes', async t => {
  const f = await fixture(t);
  const move = await pendingMove(f);
  async function denied() {
    for (const channel of [status, cancel]) {
      const response = await f.a.invoke(channel, [buddy]);
      assert.notEqual(response.status, 200, JSON.stringify(response));
      assert.equal(response.body.result, undefined);
    }
    move.verify('pending');
  }
  await denied();
  const homes = await f.ready();
  const view = homes.snapshot();
  homes.reset();
  await denied();
  homes.update({ ...view, actors: view.actors.map(actor => ({ ...actor, homeDeviceId: 'away' })) });
  await denied();
  homes.update(view);
  homes.setPersistedShadows([buddy]);
  await denied();
  homes.setPersistedShadows([]);
  f.db.prepare("UPDATE bot_profiles SET status='deleting' WHERE id=?").run(buddy);
  await denied();
  assert.deepEqual(f.calls, []);
});

test('migration delivers once across hold and reset immediately after journal publication', async t => {
  const f = await fixture(t);
  const move = await pendingMove(f);
  const homes = await f.ready();
  const rename = disk.promises.rename;
  let writes = 0;
  t.mock.method(disk.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (path.basename(String(args[1])) === move.journal) {
      writes++;
      f.hold();
    }
  });
  const result = await f.a.invoke(cancel, [buddy]);
  assert.equal(writes, 1);
  assert.equal(f.companion.local(), null);
  assert.equal(homes.snapshot().enabled, false);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.body.result.phase, 'cancelled');
  assert.notEqual((await f.b.invoke(cancel, [buddy])).status, 200);
  assert.deepEqual(f.calls, [cancel]);
  move.verify('cancelled');
});

for (const fault of ['home', 'deleting', 'hold']) {
  test('migration rechecks before journal publication on ' + fault, async t => {
    const f = await fixture(t);
    const move = await pendingMove(f);
    const homes = await f.ready();
    const open = disk.promises.open;
    let fired = false;
    t.mock.method(disk.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp') && String(args[0]).includes(move.journal)) {
        fired = true;
        if (fault === 'home') homes.setPersistedShadows([buddy]);
        if (fault === 'deleting') f.db.prepare("UPDATE bot_profiles SET status='deleting' WHERE id=?").run(buddy);
        if (fault === 'hold') f.hold();
      }
      return handle;
    });
    const response = await f.b.invoke(cancel, [buddy]);
    assert.ok(fired);
    assert.notEqual(response.status, 200);
    assert.deepEqual(f.calls, []);
    move.verify('pending');
  });
}

for (const channel of [status, cancel]) {
  for (const fault of ['home', 'database', 'lease', 'owner', 'generation', 'navigation', 'stream']) {
    test(channel + ' withholds result after loss of ' + fault, async t => {
      const f = await fixture(t);
      const move = await pendingMove(f);
      const homes = await f.ready();
      let revoked = false;
      f.state.after = async () => {
        if (fault === 'home') {
          const view = homes.snapshot();
          homes.update({ ...view, actors: view.actors.map(actor => ({ ...actor, homeDeviceId: 'away' })) });
          homes.update(view);
        }
        if (fault === 'database') setCurrentDbClient(getCurrentDbClientSnapshot()!.client, 'owner');
        if (fault === 'lease') f.release();
        if (fault === 'owner') commitVolatileAppSession('cloud', 'other', true);
        if (fault === 'generation') commitVolatileAppSession('cloud', 'owner', true);
        if (fault === 'navigation') assert.equal((await f.a.retire()).status, 200);
        if (fault === 'stream') await f.a.close();
        revoked = true;
      };
      const response = await f.a.invoke(channel, [buddy]);
      assert.ok(revoked);
      assert.deepEqual(f.calls, [channel]);
      assert.notEqual(response.status, 200);
      assert.equal(response.body.result, undefined);
      move.verify(channel === status ? 'pending' : 'cancelled');
    });
  }
}
