import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_ENTRIES, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { createHostClient, hostLocalModeAuthorizer } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createLocalModeRequest, type LocalAction } from '../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.ts';
import { createLocalModeCutover } from '../agent/m8/localModeCutover.ts';
import { projectHostAuthState } from '../auth-state.ts';
import { readHostStartupMode } from '../auth/local-mode.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';

const nativeChannels = ['auth:enter-local', 'auth:exit-local'] as const;

test('local mode keeps its native loopback and never becomes a generic Host IPC channel', { timeout: 120_000 }, async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-windows-')));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  if (getActiveAppSession().mode !== 'signed-out') commitVolatileAppSession('signed-out', null, true);
  const instanceId = randomUUID();
  const token = randomUUID();
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement() {}, async fenceDatabases() {}, assertWritable() {},
  }, true);
  const lease = occupancy.admission!;
  const owner = () => getActiveDataOwnerPushStamp();
  let switches = 0;
  let hold = 0;
  let epoch = 0;
  let db: DatabaseSync | null = null;
  let released = Promise.withResolvers<void>();
  const state = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return projectHostAuthState({ mode, owner: dataOwnerId, generation, deviceId: null,
      account: { authenticated: false, realm: null }, accountUser: null });
  };
  const route = createHostIpcRoute({ instanceId, entries: HOST_IPC_ENTRIES, bindings: {},
    unsupported: HOST_IPC_ENTRIES.map(entry => entry.channel),
    readOwnerStamp: () => owner(), isOwnerBoundaryPending: () => isAppSessionBoundaryPending() });
  const cutover = createLocalModeCutover({
    instanceId, profile, boundary: createOwnerBoundaryStop({ beginStop() {} }), admission: () => lease,
    holdGeneration: () => hold, assertWritable: () => lease.assertCurrent(),
    snapshot: () => {
      const { mode, dataOwnerId, generation } = getActiveAppSession();
      return { mode, owner: dataOwnerId, generation, dbEpoch: epoch };
    },
    async beginHostOwnerHandoff() { return () => { server.resumeOwnerRequests(); released.resolve(); }; },
    async drain(check: () => void) { check(); await server.pauseOwnerRequests(); check(); },
    async closeRuntime(check: () => void) { check(); db?.close(); db = null; switches++; },
    async prepare(target: { owner: string | null }, directory: string, check: () => void) {
      check();
      if (!target.owner) return;
      db = new DatabaseSync(ownerDatabasePath(directory, target.owner));
      db.exec('CREATE TABLE IF NOT EXISTS history(owner TEXT)');
      epoch++;
    },
    verifyCloudOwner() { throw new Error('No cloud owner in this fixture'); },
    async retireCloudSession() { throw new Error('No cloud owner in this fixture'); },
    confirmNewLocalProfile: () => true,
    publish(target: { mode: 'signed-out' | 'cloud' | 'local'; owner: string | null }) {
      commitVolatileAppSession(target.mode, target.owner, true);
      hold++;
    },
    state,
  });
  const confirmations = createHostConfirmations({ current: () => true });
  const server = createHostServer({
    instanceId, token, isStartupSettled: () => true, getAuthState: state, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: () => isAppSessionBoundaryPending() ? null : { ...owner() },
    isOwnerReady: () => true, localMode: cutover.localMode,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => disconnect(), { registerDocument(document: string, deliver: (event: unknown) => boolean) {
        return disconnect.registerDocument(document, owner(), deliver as never);
      } });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const native = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId };
  const streams: AbortController[] = [];
  t.after(async () => {
    for (const stream of streams) stream.abort();
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db?.close();
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  });

  async function subscribe() {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const stamp = owner();
    const response = await fetch(baseUrl + '/events?protocol=2&confirmations=1', { signal: controller.signal, headers: {
      ...native, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': stamp.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => { try { while (!(await reader.read()).done); } catch {} controller.abort(); })();
    return { id, signal: controller.signal, owner: { ...stamp }, instance: instanceId };
  }
  function desktop(stream?: Awaited<ReturnType<typeof subscribe>>) {
    const client = createHostClient({ baseUrl, instanceId, token });
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId, modelConnection: () => stream as never,
      readOwner: () => ({ ...owner(), canEnterApp: !!owner().dataOwnerId }), applyAuthState() {} });
    const life = new AbortController();
    const window = { id: randomUUID(), signal: life.signal,
      assertCurrent() { if (life.signal.aborted) throw createIpcError('PRECONDITION_FAILED', 'Window changed'); } };
    const current = () => {
      const { mode, dataOwnerId, generation } = getActiveAppSession();
      return { mode, dataOwnerId, ownerGeneration: generation };
    };
    const authorize = hostLocalModeAuthorizer(client, document => proxy.openLocalModeWindow!(document));
    const request = createLocalModeRequest({ client, current, authorize, captureTrustedDocument: () => window });
    return { proxy, window, current, authorize, invoke: (action: LocalAction) => request({} as never, action) };
  }
  const post = async (pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(baseUrl + pathname, { method: 'POST', headers: { ...native, ...headers }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const local = (action: LocalAction, body: unknown, headers?: Record<string, string>) => post('/api/auth/' + action, body, headers);
  const source = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return { mode, dataOwnerId, ownerGeneration: generation };
  };

  await t.test('the Desktop proxy leaves both channels to their native handler and the generic route refuses them', async () => {
    const removed: string[] = [];
    const ipcMain = { removeHandler(channel: string) { removed.push(channel); }, removeAllListeners() {}, handle() {}, on() {} };
    const admit = { 'trusted-app-renderer': () => {}, 'trusted-main-shell-renderer': () => {}, 'trusted-main-window-main-frame': () => {} };
    const claimed = registerHostIpcProxies({ ipcMain, proxy: desktop().proxy, admit, entries: HOST_IPC_ENTRIES });
    assert.ok(claimed.length > 0);
    for (const channel of nativeChannels) {
      assert.equal(claimed.includes(channel), false);
      assert.equal(removed.includes(channel), false);
      const generic = await post(hostIpcPath(channel), { args: [], owner: owner() });
      assert.equal(generic.status, 404);
      assert.match(generic.text, /channel_unknown/);
    }
    assert.equal(source().mode, 'signed-out');
    assert.equal(switches, 0);
  });

  await t.test('signed-out enters local once through its own window ticket and the ticket cannot be replayed', async () => {
    for (const action of nativeChannels.map(channel => channel.slice('auth:'.length) as LocalAction)) {
      assert.equal((await local(action, { window: randomUUID(), source: source() }, { origin: baseUrl })).status, 403);
      assert.equal((await local(action, { document: randomUUID() }, { cookie: 'session=1' })).status, 403);
    }
    assert.equal((await local('exit-local', { window: randomUUID(), source: source() })).status, 403);
    assert.equal((await local('enter-local', { document: randomUUID() })).status, 403);
    assert.equal(switches, 0);

    const host = desktop();
    const before = source().ownerGeneration;
    const ticket = await host.authorize(host.window, instanceId, 'enter-local', source());
    for (const web of [{ origin: baseUrl }, { cookie: 'session=1' }] as Record<string, string>[]) {
      assert.equal((await local('enter-local', { document: ticket.id }, web)).status, 403);
    }
    assert.equal(switches, 0);
    released = Promise.withResolvers();
    const entered = await local('enter-local', { document: ticket.id });
    assert.equal(entered.status, 200, entered.text);
    await released.promise;
    assert.deepEqual([source().mode, source().ownerGeneration, switches], ['local', before + 1, 1]);
    assert.equal(readHostStartupMode(profile, lease), 'local');
    assert.equal((await local('enter-local', { document: ticket.id })).status, 403);
    assert.equal((await local('exit-local', { document: ticket.id })).status, 403);
    assert.equal((await local('exit-local', { committed: ticket.id, window: randomUUID() })).status, 403);
    assert.equal(switches, 1);
  });

  await t.test('a live local owner refuses forged and foreign windows, then exits through the original window', async () => {
    const forged = { mode: 'signed-out', dataOwnerId: null, ownerGeneration: source().ownerGeneration };
    assert.equal((await local('enter-local', { window: randomUUID(), source: forged })).status, 403);
    assert.equal((await local('exit-local', { window: randomUUID(), source: source() })).status, 403);
    const stream = await subscribe();
    const foreign = desktop(await subscribe());
    await foreign.proxy.openLocalModeWindow!(foreign.window);
    assert.equal((await local('exit-local', { window: foreign.window.id, source: source(), stream: stream.id })).status, 403);
    assert.equal((await local('exit-local', { window: randomUUID(), source: source(), stream: stream.id })).status, 403);
    assert.equal(switches, 1);

    const host = desktop(stream);
    const before = source().ownerGeneration;
    released = Promise.withResolvers();
    const result = await host.invoke('exit-local');
    await released.promise;
    assert.deepEqual([result.mode, result.dataOwnerId, result.ownerGeneration], ['signed-out', null, before + 1]);
    assert.equal(readHostStartupMode(profile, lease), 'signed-out');
    assert.equal(switches, 2);
  });
});
