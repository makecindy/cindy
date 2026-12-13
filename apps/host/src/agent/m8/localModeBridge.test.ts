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
import { accountVaultKey, serializeAuthSessionRecord, storedAccountMetadataFromMembership } from '@cindy/auth-client';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { createHostClient, hostLocalModeAuthorizer, type HostClient } from '../../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createLocalModeRequest, type LocalAction } from '../../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { AUTH_ACCOUNT_VAULT_VERSION } from '../../../../desktop/src/main/authRefreshCommit.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { createOwnerBoundaryStop } from '../owner-boundary.ts';
import { projectHostAuthState } from '../../auth-state.ts';
import { hostAccountVaultLock } from '../../auth/refresh.mjs';
import {
  hasLocalModeTransition, isHostOwnerReady, isHostRuntimeLivenessOpen, readHostStartupMode, verifyPersistedCloudOwner,
} from '../../auth/local-mode.ts';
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
    readSessionOwnerStamp,
    isOwnerReady: () => {
      const current = getActiveAppSession();
      const readyOwner = db ? current.dataOwnerId : null;
      return isHostOwnerReady({
        runtimeState: db ? 'ready' : 'uninitialized',
        runtimeOwner: readyOwner,
        activeOwner: readyOwner,
        authenticated: current.mode === 'cloud' && !!session.get(AUTH_SESSION_KEY),
        sessionMode: current.mode,
        boundaryPending: isAppSessionBoundaryPending(),
      });
    },
    providers: async () => ['ok'],
    localMode: cutover.localMode,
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

test('real isOwnerReady allows local business and exit while startup recovery validates persisted cloud credentials', { timeout: 60_000 }, async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-bridge-ready-')));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  if (getActiveAppSession().mode !== 'signed-out') commitVolatileAppSession('signed-out', null, true);
  const instanceId = randomUUID();
  const token = randomUUID();
  const records = new Map<string, string>();
  const store = {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => { records.set(key, value); },
    remove: (key: string) => { records.delete(key); },
  };
  let db: DatabaseSync | null = null;
  let epoch = 0;
  let runtimeState: 'uninitialized' | 'ready' = 'uninitialized';
  let runtimeOwner: string | null = null;
  let activeOwner: string | null = null;
  let authenticated = false;
  let accountUserId: string | null = null;
  let authClosed = false;
  let localRuntimePending = false;
  let startLocalImmediately = false;
  let faultAtClose = false;
  let resolveCalls = 0;
  let resolvedFallbackId: string | null = cloud;
  const activeBoundaries: Array<() => void> = [];
  let boundary = createOwnerBoundaryStop({ beginStop() {} });
  function simulateRestart() {
    while (activeBoundaries.length) activeBoundaries.pop()!();
    db?.close();
    db = null;
    boundary = createOwnerBoundaryStop({ beginStop() {} });
    authenticated = false;
    accountUserId = null;
    activeOwner = null;
    runtimeOwner = null;
    runtimeState = 'uninitialized';
    authClosed = false;
    localRuntimePending = false;
    commitVolatileAppSession('signed-out', null, true);
  }
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement() { assert.equal(db, null); },
    async fenceDatabases() {},
    assertWritable() {},
  }, true);
  const lease = occupancy.admission!;
  const owner = () => getActiveDataOwnerPushStamp();
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : { ...owner() };
  const route = createHostIpcRoute({ instanceId, entries: [], bindings: {}, readOwnerStamp: () => owner(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending() });
  const confirmations = createHostConfirmations({ current: () => true });
  const state = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return projectHostAuthState({
      mode, owner: mode === 'local' ? dataOwnerId : runtimeOwner, generation, deviceId: null,
      account: { authenticated, realm: authenticated ? 'global' : null },
      accountUser: authenticated && accountUserId ? {
        id: accountUserId, name: 'Fixture', avatar: null, email: null, defaultModel: '', defaultEffort: '',
        membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null, orgSlug: null,
        orgLogoUrl: null, passportId: 'fixture',
      } : null,
    });
  };
  function startLocalRuntimeNow() {
    if (getActiveAppSession().mode !== 'local') return;
    db?.close();
    db = new DatabaseSync(ownerDatabasePath(profile, local));
    epoch++;
    activeOwner = local;
    runtimeOwner = local;
    runtimeState = 'ready';
  }
  function createCutover(startupSettled: () => boolean) {
    return createLocalModeCutover({
      instanceId, profile, boundary, admission: () => lease, holdGeneration: () => 0, assertWritable: () => lease.assertCurrent(),
      snapshot: () => {
        const { mode, dataOwnerId, generation } = getActiveAppSession();
        return { mode, owner: dataOwnerId, generation, dbEpoch: epoch };
      },
      async beginHostOwnerHandoff() {
        const release = beginAppSessionBoundary();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          server.resumeOwnerRequests();
          release();
        };
        activeBoundaries.push(finish);
        return () => {
          finish();
          if (localRuntimePending && startLocalImmediately) {
            localRuntimePending = false;
            startLocalRuntimeNow();
          }
        };
      },
      async drain(check) {
        check();
        const drained = server.pauseOwnerRequests();
        await drained;
        check();
      },
      async closeRuntime(check) {
        check();
        authClosed = true;
        if (faultAtClose) {
          faultAtClose = false;
          throw createIpcError('PRECONDITION_FAILED', 'Crash during closeRuntime');
        }
        db?.close();
        db = null;
        activeOwner = null;
        runtimeOwner = null;
        runtimeState = 'uninitialized';
      },
      async prepare(target, directory, check) {
        check();
        if (target.mode !== 'local') return;
        const opened = new DatabaseSync(ownerDatabasePath(directory, local));
        opened.exec('CREATE TABLE IF NOT EXISTS history(owner TEXT)');
        opened.close();
        check();
      },
      async verifyCloudOwner(id, reason) {
        if (authenticated && accountUserId === id && activeOwner === id) return;
        if (reason !== 'recover') throw createIpcError('PRECONDITION_FAILED', 'Signed-in account changed');
        await verifyPersistedCloudOwner(id, {
          readStore: async () => store,
          resolveAccountUser: async (_expected, _realm) => {
            resolveCalls++;
            return resolvedFallbackId ? { id: resolvedFallbackId } : null;
          },
        });
      },
      async retireCloudSession(_id, check) {
        await hostAccountVaultLock(profile)(async () => { check(); store.remove(AUTH_SESSION_KEY); });
      },
      confirmNewLocalProfile: () => true,
      publish(target) {
        commitVolatileAppSession(target.mode, target.owner, true);
        if (target.mode === 'cloud') authClosed = false;
        authenticated = false;
        accountUserId = null;
        localRuntimePending = target.mode === 'local' && startupSettled();
      },
      state,
    });
  }
  let cutover = createCutover(() => true);
  const server = createHostServer({
    instanceId, token, isStartupSettled: () => true, getAuthState: state, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp,
    isOwnerReady: () => isHostOwnerReady({
      runtimeState,
      runtimeOwner,
      activeOwner,
      authenticated,
      sessionMode: getActiveAppSession().mode,
      boundaryPending: isAppSessionBoundaryPending(),
    }),
    providers: async () => ['local-provider'],
    localMode: {
      issue: (...args: Parameters<typeof cutover.localMode.issue>) => cutover.localMode.issue(...args),
      confirm: (...args: Parameters<typeof cutover.localMode.confirm>) => cutover.localMode.confirm(...args),
      captureDocument: (...args: Parameters<typeof cutover.localMode.captureDocument>) => cutover.localMode.captureDocument(...args),
      enterLocal: (...args: Parameters<typeof cutover.localMode.enterLocal>) => cutover.localMode.enterLocal(...args),
      exitLocal: (...args: Parameters<typeof cutover.localMode.exitLocal>) => cutover.localMode.exitLocal(...args),
    },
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
  const headers = () => ({
    authorization: 'Bearer ' + token,
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': owner().dataOwnerId ?? '',
    'x-cindy-host-owner-generation': String(owner().ownerGeneration),
  });
  const readProvidersStatus = async () => {
    const response = await fetch(baseUrl + '/api/providers', {
      method: 'POST',
      headers: { ...headers(), 'content-type': 'application/json' },
      body: '{}',
    });
    await response.arrayBuffer();
    return response.status;
  };
  const openEvents = async () => {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const stamp = owner();
    const response = await fetch(baseUrl + '/events?protocol=2&confirmations=1', {
      signal: controller.signal,
      headers: { ...headers(), 'x-cindy-model-connection': id },
    });
    if (response.status !== 200) {
      await response.arrayBuffer();
      controller.abort();
      return { status: response.status, stream: null };
    }
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => { try { while (!(await reader.read()).done); } catch {} controller.abort(); })();
    return { status: 200, stream: { id, signal: controller.signal, owner: { ...stamp }, instance: instanceId } };
  };
  const invokeWith = (stream?: NonNullable<Awaited<ReturnType<typeof openEvents>>['stream']>) => {
    const client = createHostClient({ baseUrl, instanceId, token });
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId, modelConnection: () => stream as never,
      readOwner: () => ({ ...owner(), canEnterApp: !!owner().dataOwnerId }), applyAuthState() {} });
    const life = new AbortController();
    const window = { id: randomUUID(), signal: life.signal, assertCurrent() {} };
    const current = () => {
      const { mode, dataOwnerId, generation } = getActiveAppSession();
      return { mode, dataOwnerId, ownerGeneration: generation };
    };
    const authorize = hostLocalModeAuthorizer(client, document => proxy.openLocalModeWindow!(document));
    return createLocalModeRequest({ client, current, authorize, captureTrustedDocument: () => window });
  };
  function seedCloudAccount(ownerId: string, refreshToken: string, includeVault: boolean) {
    records.clear();
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', refreshToken));
    if (includeVault) {
      const key = accountVaultKey('global', ownerId);
      store.write(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify({
        version: AUTH_ACCOUNT_VAULT_VERSION,
        activeAccountKey: key,
        resources: {
          [key]: {
            realm: 'global',
            refreshToken,
            lastUsedAt: 1,
            metadata: storedAccountMetadataFromMembership({
              id: ownerId,
              kind: 'personal',
              role: 'owner',
              displayName: 'Fixture',
              email: null,
              avatarUrl: null,
              orgId: null,
              orgName: null,
              orgLogoUrl: null,
            }, 'passport-' + ownerId),
          },
        },
        passports: {},
      }));
    }
  }
  function loginCloud(ownerId: string, refreshToken: string, includeVault: boolean) {
    seedCloudAccount(ownerId, refreshToken, includeVault);
    db?.close();
    db = new DatabaseSync(ownerDatabasePath(profile, ownerId));
    epoch++;
    authenticated = true;
    accountUserId = ownerId;
    activeOwner = ownerId;
    runtimeOwner = ownerId;
    runtimeState = 'ready';
    authClosed = false;
    commitVolatileAppSession('cloud', ownerId, true);
  }

  await t.test('enter-local gates requests until local runtime is ready, then allows /events, /api/providers and exit-local', async () => {
    assert.equal(await readProvidersStatus(), 409);
    assert.equal((await openEvents()).status, 409);
    startLocalImmediately = false;
    const entered = await invokeWith()({} as never, 'enter-local');
    assert.equal(entered.mode, 'local');
    assert.equal(authenticated, false);
    assert.equal(authClosed, true);
    assert.equal(isHostRuntimeLivenessOpen({ localOwner: true, authClosed, shuttingDown: false }), true);
    assert.equal(isHostRuntimeLivenessOpen({ localOwner: false, authClosed, shuttingDown: false }), false);
    assert.equal(isHostRuntimeLivenessOpen({ localOwner: true, authClosed, shuttingDown: true }), false);
    assert.equal(localRuntimePending, true);
    assert.equal(await readProvidersStatus(), 409);
    assert.equal((await openEvents()).status, 409);
    localRuntimePending = false;
    startLocalRuntimeNow();
    assert.equal(await readProvidersStatus(), 200);
    const opened = await openEvents();
    assert.equal(opened.status, 200);
    const exited = await invokeWith(opened.stream!)({} as never, 'exit-local');
    assert.equal(exited.mode, 'signed-out');
    assert.equal(await readProvidersStatus(), 409);
    assert.equal((await openEvents()).status, 409);
  });

  await t.test('restarted startup recovery restores cloud rollback via vault or resolveAccountUser and rejects mismatch', async () => {
    for (const includeVault of [true, false]) {
      loginCloud(cloud, 'refresh-a-' + String(includeVault), includeVault);
      const opened = await openEvents();
      assert.equal(opened.status, 200);
      faultAtClose = true;
      await assert.rejects(invokeWith(opened.stream!)({} as never, 'enter-local'));
      assert.equal(hasLocalModeTransition(profile), true);

      simulateRestart();

      resolveCalls = 0;
      resolvedFallbackId = cloud;
      cutover = createCutover(() => false);
      await cutover.recover();
      assert.equal(getActiveAppSession().mode, 'cloud');
      assert.equal(getActiveAppSession().dataOwnerId, cloud);
      assert.equal(authClosed, false);
      assert.equal(hasLocalModeTransition(profile), false);
      assert.equal(isAppSessionBoundaryPending(), false);
      assert.equal(readHostStartupMode(profile, lease), 'cloud');
      assert.equal(resolveCalls, includeVault ? 0 : 1);
      cutover = createCutover(() => true);
    }

    loginCloud(cloud, 'refresh-mismatch', true);
    const opened = await openEvents();
    assert.equal(opened.status, 200);
    faultAtClose = true;
    await assert.rejects(invokeWith(opened.stream!)({} as never, 'enter-local'));
    assert.equal(hasLocalModeTransition(profile), true);

    simulateRestart();

    seedCloudAccount('fixture-B', 'refresh-other', true);
    cutover = createCutover(() => false);
    await assert.rejects(cutover.recover(), { code: 'PRECONDITION_FAILED' });
    assert.equal(hasLocalModeTransition(profile), true);
    assert.equal(isAppSessionBoundaryPending(), true);

    records.clear();
    await assert.rejects(cutover.recover(), { code: 'PRECONDITION_FAILED' });
    assert.equal(hasLocalModeTransition(profile), true);

    seedCloudAccount(cloud, 'refresh-mismatch', true);
    await cutover.recover();
    assert.equal(getActiveAppSession().mode, 'cloud');
    assert.equal(getActiveAppSession().dataOwnerId, cloud);
    assert.equal(authClosed, false);
    assert.equal(hasLocalModeTransition(profile), false);
    assert.equal(isAppSessionBoundaryPending(), false);
  });
});
