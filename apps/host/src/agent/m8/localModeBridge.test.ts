import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { createHostClient, hostLocalModeAuthorizer, type HostClient } from '../../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createLocalModeRequest, type LocalAction } from '../../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { createOwnerBoundaryStop } from '../owner-boundary.ts';
import { projectHostAuthState } from '../../auth-state.ts';
import { hostAccountVaultLock } from '../../auth/refresh.mjs';
import { hasLocalModeTransition, readHostStartupMode } from '../../auth/local-mode.ts';
import { createHostConfirmations } from '../../host-confirmations.ts';
import { createEventHub } from '../../events.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { createLocalModeCutover } from './localModeCutover.ts';

const slow = process.env.CINDY_LOCAL_MODE_SLOW_FS === '1';
const lag = () => slow ? delay(1 + Math.floor(Math.random() * 50)) : Promise.resolve();
const cloud = 'fixture-A';
const local = 'local-v1';

test('native local mode tickets bind the original window across signed-out, cloud and local owners', { timeout: 120_000 }, async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-bridge-')));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  if (getActiveAppSession().mode !== 'signed-out') commitVolatileAppSession('signed-out', null, true);
  const instanceId = randomUUID();
  const token = randomUUID();
  const session = new Map<string, string>();
  let db: DatabaseSync | null = null;
  let epoch = 0;
  let hold = 0;
  const boundary = createOwnerBoundaryStop({ beginStop() {} });
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement() { assert.equal(db, null); },
    async fenceDatabases(root) {
      for (const name of fs.readdirSync(root).filter(name => name.endsWith('.db'))) {
        const file = new DatabaseSync(path.join(root, name));
        try { file.exec('BEGIN EXCLUSIVE; ROLLBACK'); } finally { file.close(); }
      }
    },
    assertWritable() {},
  }, true);
  const lease = occupancy.admission!;
  const owner = () => getActiveDataOwnerPushStamp();
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : { ...owner() };
  const state = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    const authenticated = mode === 'cloud' && !!session.get(AUTH_SESSION_KEY);
    return projectHostAuthState({
      mode, owner: dataOwnerId, generation, deviceId: null, account: { authenticated, realm: authenticated ? 'global' : null },
      accountUser: authenticated ? {
        id: cloud, name: 'Fixture', avatar: null, email: null, defaultModel: '', defaultEffort: '',
        membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null, orgSlug: null,
        orgLogoUrl: null, passportId: 'fixture',
      } : null,
    });
  };
  const confirmations = createHostConfirmations({ current: () => true });
  const route = createHostIpcRoute({ instanceId, entries: [], bindings: {}, readOwnerStamp: () => owner(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending() });
  let fault: 'closeRuntime' | 'prepare' | 'retire' | 'publish' | null = null;
  let drainHook: ((check: () => void) => Promise<void>) | undefined;
  let closes = 0;
  let released = Promise.withResolvers<void>();
  function trip(point: NonNullable<typeof fault>) {
    if (fault === point) { fault = null; throw createIpcError('PRECONDITION_FAILED', 'Simulated power loss at ' + point); }
  }
  const ports = {
    instanceId, profile, boundary, admission: () => lease, holdGeneration: () => hold, assertWritable: () => lease.assertCurrent(),
    snapshot: () => {
      const { mode, dataOwnerId, generation } = getActiveAppSession();
      return { mode, owner: dataOwnerId, generation, dbEpoch: epoch };
    },
    async beginHostOwnerHandoff() {
      const release = beginAppSessionBoundary();
      return () => { server.resumeOwnerRequests(); release(); released.resolve(); };
    },
    async drain(check: () => void) {
      check();
      const drained = server.pauseOwnerRequests();
      await drainHook?.(check);
      await drained;
      check();
    },
    async closeRuntime(check: () => void) {
      check();
      await lag();
      trip('closeRuntime');
      db?.close();
      db = null;
      closes++;
    },
    async prepare(target: { mode: string; owner: string | null }, directory: string, check: () => void) {
      check();
      await lag();
      trip('prepare');
      if (!target.owner) return;
      db = new DatabaseSync(ownerDatabasePath(directory, target.owner));
      db.exec('CREATE TABLE IF NOT EXISTS history(owner TEXT)');
      db.prepare('INSERT INTO history VALUES(?)').run(target.owner);
      epoch++;
    },
    verifyCloudOwner(id: string) { assert.equal(id, cloud); assert.ok(session.get(AUTH_SESSION_KEY)); },
    async retireCloudSession(id: string, check: () => void) {
      assert.equal(id, cloud);
      await lag();
      trip('retire');
      await hostAccountVaultLock(profile)(async () => { check(); session.delete(AUTH_SESSION_KEY); });
    },
    confirmNewLocalProfile: () => true,
    publish(target: { mode: 'signed-out' | 'cloud' | 'local'; owner: string | null }) {
      trip('publish');
      commitVolatileAppSession(target.mode, target.owner, true);
      hold++;
    },
    state,
  };
  const cutover = createLocalModeCutover(ports);
  const server = createHostServer({
    instanceId, token, isStartupSettled: () => true, getAuthState: state, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp, isOwnerReady: () => true, localMode: cutover.localMode,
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
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': stamp.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => { try { while (!(await reader.read()).done); } catch {} controller.abort(); })();
    return { id, signal: controller.signal, owner: { ...stamp }, instance: instanceId };
  }
  function desktop(stream?: Awaited<ReturnType<typeof subscribe>>, client: HostClient = createHostClient({ baseUrl, instanceId, token })) {
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId, modelConnection: () => stream as never,
      readOwner: () => ({ ...owner(), canEnterApp: !!owner().dataOwnerId }), applyAuthState() {} });
    const life = new AbortController();
    const window = {
      id: randomUUID(), signal: life.signal,
      assertCurrent() { if (life.signal.aborted) throw createIpcError('PRECONDITION_FAILED', 'Window changed'); },
    };
    const current = () => {
      const { mode, dataOwnerId, generation } = getActiveAppSession();
      return { mode, dataOwnerId, ownerGeneration: generation };
    };
    const authorize = hostLocalModeAuthorizer(client, document => proxy.openLocalModeWindow!(document));
    const invoke = createLocalModeRequest({ client, current, authorize, captureTrustedDocument: () => window });
    return { proxy, window, life, current, authorize, invoke: (action: LocalAction) => invoke({} as never, action) };
  }
  const post = async (action: LocalAction, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(baseUrl + '/api/auth/' + action, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null };
  };
  const status = async (action: LocalAction, body: unknown, headers: Record<string, string> = {}) => (await post(action, body, headers)).status;
  const disk = () => readHostStartupMode(profile, lease);
  function login() {
    session.set(AUTH_SESSION_KEY, randomUUID());
    db?.close();
    db = new DatabaseSync(ownerDatabasePath(profile, cloud));
    db.exec('CREATE TABLE IF NOT EXISTS history(owner TEXT)');
    epoch++;
    commitVolatileAppSession('cloud', cloud, true);
  }
  const source = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return { mode, dataOwnerId, ownerGeneration: generation };
  };

  await t.test('web and malformed callers are refused before any ticket exists', async () => {
    for (const action of ['enter-local', 'exit-local'] as const) {
      assert.equal(await status(action, { window: randomUUID(), source: source() }, { origin: baseUrl }), 403);
      assert.equal(await status(action, { committed: randomUUID(), window: randomUUID() }, { origin: baseUrl }), 403);
      assert.equal(await status(action, { document: randomUUID() }, { cookie: 'session=1' }), 403);
      assert.equal(await status(action, { window: randomUUID(), source: source(), extra: 1 }), 400);
    }
    assert.equal(await status('exit-local', { window: randomUUID(), source: source() }), 403);
    assert.equal(await status('enter-local', { document: randomUUID() }), 403);
    assert.equal(closes, 0);
  });

  await t.test('signed-out enters local through a one-shot ticket with the exact generation', async () => {
    const before = source().ownerGeneration;
    const host = desktop();
    released = Promise.withResolvers();
    const result = await host.invoke('enter-local');
    await released.promise;
    assert.deepEqual([result.mode, result.dataOwnerId, result.ownerGeneration], ['local', local, before + 1]);
    assert.equal(disk(), 'local');
    assert.equal(closes, 1);
    assert.equal(await status('enter-local', { document: host.window.id }), 403);
  });

  await t.test('a live local owner never accepts a signed-out claim without its authenticated document', async () => {
    const forged = { mode: 'signed-out', dataOwnerId: null, ownerGeneration: source().ownerGeneration };
    assert.equal(await status('enter-local', { window: randomUUID(), source: forged }), 403);
    assert.equal(await status('exit-local', { window: randomUUID(), source: source() }), 403);
    const stream = await subscribe();
    assert.equal(await status('exit-local', { window: randomUUID(), source: source(), stream: stream.id }), 403);
    const host = desktop(stream);
    await host.proxy.openLocalModeWindow!(host.window);
    assert.equal(await status('enter-local', { window: host.window.id, source: forged, stream: stream.id }), 409);
    const other = await subscribe();
    assert.equal(await status('exit-local', { window: host.window.id, source: source(), stream: other.id }), 403);
    assert.equal(disk(), 'local');
  });

  await t.test('local exits through the document registry even after the drain closes its stream', async () => {
    const stream = await subscribe();
    const host = desktop(stream);
    const before = source().ownerGeneration;
    let ended = false;
    drainHook = async () => { await delay(0); ended = stream.signal.aborted; };
    try {
      released = Promise.withResolvers();
      const result = await host.invoke('exit-local');
      await released.promise;
      assert.deepEqual([result.mode, result.dataOwnerId, result.ownerGeneration], ['signed-out', null, before + 1]);
    } finally { drainHook = undefined; }
    if (!ended && !stream.signal.aborted) await once(stream.signal, 'abort');
    assert.equal(ended || stream.signal.aborted, true);
    assert.equal(disk(), 'signed-out');
    assert.equal(db, null);
  });

  await t.test('cloud enters local, retires the session and rejects replays, foreign windows and navigation', async () => {
    login();
    let stream = await subscribe();
    const foreign = await subscribe();
    const alien = desktop(foreign);
    await alien.proxy.openLocalModeWindow!(alien.window);
    assert.equal(await status('enter-local', { window: alien.window.id, source: source(), stream: stream.id }), 403);
    assert.equal(await status('enter-local', { window: randomUUID(), source: source(), stream: stream.id }), 403);
    assert.equal(await status('enter-local', { window: alien.window.id, source: { ...source(), mode: 'signed-out', dataOwnerId: null } }), 403);

    const navigated = desktop(stream);
    const ticket = await navigated.authorize(navigated.window, instanceId, 'enter-local', source());
    navigated.proxy.retireDocument!(navigated.window.id);
    for (let i = 0; i < 400 && route.authenticatedDocument(stream.id, navigated.window.id, owner()); i++) await delay(5);
    assert.equal(route.authenticatedDocument(stream.id, navigated.window.id, owner()), null);
    assert.equal(await status('enter-local', { document: ticket.id }), 403);
    assert.equal(await status('enter-local', { document: ticket.id }), 403);

    const recorded = disk();
    const aborted = desktop(stream);
    drainHook = async check => {
      aborted.life.abort();
      for (let i = 0; i < 200; i++) { try { check(); } catch { return; } await delay(5); }
    };
    released = Promise.withResolvers();
    try { await assert.rejects(aborted.invoke('enter-local')); } finally { drainHook = undefined; }
    await released.promise;
    assert.equal(disk(), recorded);
    assert.equal(hasLocalModeTransition(profile), false);
    assert.equal(source().mode, 'cloud');
    assert.ok(session.get(AUTH_SESSION_KEY));
    assert.equal(isAppSessionBoundaryPending(), false);

    stream = await subscribe();
    const lost = { instanceId, async request(route: string, body?: unknown, signal?: AbortSignal) {
      const reply = await createHostClient({ baseUrl, instanceId, token }).request(route, body, signal);
      if ((body as { document?: unknown } | null)?.document !== undefined) throw new TypeError('Lost committed response');
      return reply;
    } };
    const host = desktop(stream, lost);
    const before = source().ownerGeneration;
    const closed = closes;
    released = Promise.withResolvers();
    const result = await host.invoke('enter-local');
    await released.promise;
    assert.deepEqual([result.mode, result.ownerGeneration], ['local', before + 1]);
    assert.equal(closes, closed + 1);
    assert.equal(session.has(AUTH_SESSION_KEY), false);
    assert.equal(disk(), 'local');
  });

  await t.test('a confirmation reads the committed ticket once more without a second switch', async () => {
    const stream = await subscribe();
    const host = desktop(stream);
    await host.proxy.openLocalModeWindow!(host.window);
    const ticket = await host.authorize(host.window, instanceId, 'exit-local', source());
    const generation = source().ownerGeneration;
    assert.equal(await status('exit-local', { committed: ticket.id, window: host.window.id }), 403);
    released = Promise.withResolvers();
    const executed = await post('exit-local', { document: ticket.id });
    await released.promise;
    assert.equal(executed.status, 200);
    const closed = closes;
    for (let i = 0; i < 3; i++) {
      const again = await post('exit-local', { committed: ticket.id, window: host.window.id });
      assert.equal(again.status, 200);
      assert.equal((again.body!.state as { ownerGeneration: number }).ownerGeneration, generation + 1);
    }
    assert.equal(await status('exit-local', { committed: ticket.id, window: randomUUID() }), 403);
    assert.equal(await status('exit-local', { committed: ticket.id, window: host.window.id }, { origin: baseUrl }), 403);
    assert.equal(await status('exit-local', { document: ticket.id }), 403);
    assert.equal(closes, closed);
    assert.equal(source().ownerGeneration, generation + 1);
    assert.equal(disk(), 'signed-out');
  });

  await t.test('power loss at every commit step recovers idempotently, including after a restart', async () => {
    const points = ['closeRuntime', 'prepare', 'retire', 'publish'] as const;
    for (let round = 0; round < 20; round++) {
      const point = points[round % points.length];
      const fromCloud = point === 'retire' || round % 2 === 1;
      if (fromCloud && source().mode === 'signed-out') login();
      const entering = source().mode !== 'local';
      if (!entering && point === 'retire') continue;
      const action: LocalAction = entering ? 'enter-local' : 'exit-local';
      const stream = source().dataOwnerId ? await subscribe() : undefined;
      const host = desktop(stream);
      const from = source();
      fault = point;
      await assert.rejects(host.invoke(action));
      assert.equal(fault, null);
      assert.equal(hasLocalModeTransition(profile), true);
      assert.equal(isAppSessionBoundaryPending(), true);
      assert.throws(() => disk());
      const first = await cutover.recover();
      assert.deepEqual(await cutover.recover(), first);
      assert.deepEqual(await createLocalModeCutover(ports).recover(), first);
      assert.equal(hasLocalModeTransition(profile), false);
      assert.equal(isAppSessionBoundaryPending(), false);
      const rolledForward = point === 'publish' || point === 'retire';
      assert.equal(first.mode, rolledForward ? (entering ? 'local' : 'signed-out') : from.mode);
      assert.equal(first.ownerGeneration, from.ownerGeneration + 1);
      assert.equal(session.has(AUTH_SESSION_KEY), first.mode === 'cloud');
      assert.equal(disk(), first.mode);
    }
  });
});
