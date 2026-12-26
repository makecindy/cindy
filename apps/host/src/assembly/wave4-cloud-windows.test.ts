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
import {
  createHostCloudLoginWindowCoordinator,
  type HostCloudLoginWindowManager,
} from '../../../desktop/src/main/host-window-adapters/hostCloudLoginWindowCore.js';
import { createLocalModeRequest, type LocalAction } from '../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../desktop/src/shared/cloudLoginWindow.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.ts';
import { createLocalModeCutover } from '../agent/m8/localModeCutover.ts';
import { projectHostAuthState } from '../auth-state.ts';
import { readHostStartupMode } from '../auth/local-mode.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { cloudUpgradeOperationSchema } from '../../../desktop/src/shared/cloudInstanceControl.js';
import { cloudClientOpenSchema } from '../../../desktop/src/shared/cloudSettingsClient.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { createSessionControlAdmission } from './wiring/services.js';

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

const cloudFamily = 'wave4-cloud-windows';
const cloudEntries = HOST_IPC_FAMILIES[cloudFamily];
const cloudOrigin = 'https://cloud.invalid';
const authOrigin = 'https://auth.invalid';
const deviceId = 'cloud-a';
const remoteInstance = 'instance-a';
const deviceIdB = 'cloud-b';
const remoteInstanceB = 'instance-b';
const domain = 'databaseWarning';
const sessionsPath = '/client/instances/' + remoteInstance + '/settings/sessions';
const maintenancePath = '/instances/' + remoteInstance + '/maintenance';
const upgradePath = maintenancePath + '/upgrade';
const policyRevision = 'a'.repeat(64);
const loginAttemptSecret = 'secret-token-value-1234567890abcdef1234567890';
type CloudHop = { method: string; path: string; body: unknown; authorization: string | null };
type CloudHook = (hop: CloudHop) => Response | void | Promise<Response | void>;

function cloudServer() {
  const sent: CloudHop[] = [];
  const cancellations: Array<{ path: string; secret: string }> = [];
  const cancelWaiters: Array<() => void> = [];
  const hooks = { before: undefined as CloudHook | undefined, after: undefined as CloudHook | undefined };
  const views = new Map<string, unknown>();
  let revision = 1;
  let running = false;
  let loginRequired = false;
  let secondLoginInstance = false;
  let pollReady = false;
  let attemptSeq = 0;
  let activeAttemptId = '11111111-2222-4333-8444-555555555555';
  let activeAttemptDeviceId = deviceId;
  let releaseTag = '0.1.109';
  let labelA = 'A';
  const calendar = { timezone: 'UTC', windows: [{ id: 'night', weekdays: [1], startLocal: '02:00', endLocal: '04:00' }] };
  const maintenance = (autoUpdate: boolean) => ({
    instanceId: remoteInstance, revision: policyRevision, defaultsRevision: 1, autoUpdate,
    raw: { policyMode: 'inherit', calendar: null, scheduledTaskPolicy: 'protect', pausedUntilMs: null },
    effective: { calendar, source: 'inherit' }, executionMode: 'scheduled', nextEligibleAtMs: null, serverTimeMs: 1, windows: [],
  });
  const receipt = (operationId: string) => ({ status: 'saved', operationId, domain, saved: true, application: 'applied', revision: 'r' + revision });
  function answer(command: { kind: string; operationId?: string; change?: { operationId: string }; command?: { section: string } }) {
    if (command.kind === 'read') {
      const value = { thresholdGiB: 10, disabled: false };
      return { ok: true, settings: { status: 'ready', domain, revision: 'r' + revision, operationId: randomUUID(),
        customizedKeys: [], isCustomized: false, value, defaults: value } };
    }
    if (command.kind === 'update') { revision++; return { ok: true, receipt: receipt(command.change!.operationId) }; }
    if (command.kind === 'receipt') return { ok: true, receipt: receipt(command.operationId!) };
    if (command.kind === 'manage') return { ok: true, management: { kind: 'page', section: command.command!.section, items: [] } };
    throw new Error('Unexpected settings command');
  }
  async function outboundFetch(input: string | URL | Request, init?: RequestInit, check?: () => void) {
    const url = new URL(String(input));
    assert.ok(url.origin === cloudOrigin || url.origin === authOrigin, url.href);
    if (url.origin === cloudOrigin) assert.equal(init?.redirect, 'error');
    const hop: CloudHop = { method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null,
      authorization: new Headers(init?.headers).get('authorization') };
    await hooks.before?.(hop);
    check?.();
    sent.push(hop);
    const override = await hooks.after?.(hop);
    if (override) return override;
    if (url.origin === authOrigin) {
      if (hop.path === '/api/auth/providers') {
        return Response.json({ region: 'cn', attribution: 'email', email: true, phone: false, social: ['google'] });
      }
      if (hop.path === '/api/auth/code' || hop.path === '/api/auth/email/code') {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    }
    if (/^\/instance-login\/api\/attempts\/[^/]+\/cancel$/u.test(hop.path) && hop.method === 'POST') {
      cancellations.push({ path: hop.path, secret: String((hop.body as { attemptSecret?: unknown })?.attemptSecret ?? '') });
      for (const notify of cancelWaiters.splice(0)) notify();
      return new Response(null, { status: 204 });
    }
    if (hop.path === '/instance-login/api/manage/instances') {
      const makeEntry = (id: string, instId: string, label: string, seqNum: number) => ({
        deviceId: id, instanceId: instId, customLabel: label, nameSequence: seqNum,
        status: { deviceId: id, instanceId: instId,
          desiredState: running ? 'running' : 'stopped', runtimeState: running ? 'running' : 'stopped',
          image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64), readiness: { ready: running && !loginRequired },
          updateAvailable: running, latestReleaseTag: releaseTag, upgrade: { state: 'idle' },
          loginRequired, ownership: { orgSlug: null }, observedAtMs: 100 },
      });
      return Response.json({
        instances: secondLoginInstance
          ? [makeEntry(deviceId, remoteInstance, labelA, 1), makeEntry(deviceIdB, remoteInstanceB, 'B', 2)]
          : [makeEntry(deviceId, remoteInstance, labelA, 1)],
      });
    }
    if (hop.path === '/instance-login/api/attempts' && hop.method === 'POST') {
      attemptSeq++;
      activeAttemptId = `${String(attemptSeq).padStart(8, '0')}-2222-4333-8444-555555555555`;
      activeAttemptDeviceId = (hop.body as { instanceId?: unknown })?.instanceId === remoteInstanceB ? deviceIdB : deviceId;
      return Response.json({
        continueUrl: `/instance-login/#attemptId=${activeAttemptId}&attemptSecret=${loginAttemptSecret}`,
      });
    }
    if (hop.path === `/instance-login/api/attempts/${activeAttemptId}/personal/social` && hop.method === 'POST') {
      const authorizeUrl = `${authOrigin}/api/auth/social/google/authorize?device_id=${encodeURIComponent(activeAttemptDeviceId)}&redirect_uri=${encodeURIComponent(`${authOrigin}/api/auth/desktop/callback`)}`;
      return Response.json({ status: 'pending', authorizeUrl });
    }
    if (hop.path === `/instance-login/api/attempts/${activeAttemptId}/personal/prepare-code` && hop.method === 'POST') {
      return Response.json({ status: 'prepared' });
    }
    if (hop.path === `/instance-login/api/attempts/${activeAttemptId}/personal/verify` && hop.method === 'POST') {
      return Response.json({ status: 'ready' });
    }
    if (hop.path === `/instance-login/api/attempts/${activeAttemptId}/status` && hop.method === 'POST') {
      return Response.json(pollReady ? { status: 'ready' } : { status: 'pending' });
    }
    if (hop.path === '/instance-login/api/manage/instances/wake') return Response.json({});
    if (hop.path === maintenancePath) return Response.json(maintenance(hop.method === 'PATCH' ? false : true));
    if (hop.path === upgradePath) {
      if (hop.method === 'GET') {
        return Response.json({
          instanceId: remoteInstance, latestReleaseTag: releaseTag, updateAvailable: running,
          manualUpgrade: true, operation: null,
        });
      }
      if (hop.method === 'POST') {
        const { requestId } = hop.body as { requestId: string };
        return Response.json({ operation: { operationId: 'upg-' + requestId, phase: 'updating', active: true, updatedAtMs: 200 } });
      }
    }
    if (hop.path === sessionsPath && hop.method === 'POST') return Response.json({ instanceId: remoteInstance, deviceId,
      sessionId: randomUUID(), runtimeId: randomUUID(), domains: [domain, 'personalization'], managementV1: true });
    const session = hop.path.slice(sessionsPath.length);
    if (hop.path.startsWith(sessionsPath + '/') && hop.method === 'DELETE') return new Response(null, { status: 204 });
    if (session.endsWith('/requests') && hop.method === 'POST') {
      const { requestId, command } = hop.body as { requestId: string; command: Parameters<typeof answer>[0] };
      const view = { requestId, status: 'complete', result: answer(command) };
      views.set(requestId, view);
      return Response.json(view);
    }
    const polled = /\/requests\/([^/]+)$/u.exec(session);
    if (polled && hop.method === 'GET') return Response.json(views.get(polled[1]!) ?? { requestId: polled[1], status: 'unknown' });
    throw new Error('Unexpected cloud path ' + hop.method + ' ' + hop.path);
  }
  return { sent, cancellations, hooks, views, outboundFetch,
    setRunning(value: boolean) { running = value; },
    setLoginRequired(value: boolean) { loginRequired = value; },
    setSecondLoginInstance(value: boolean) { secondLoginInstance = value; },
    setPollReady(value: boolean) { pollReady = value; },
    setReleaseTag(tag: string) { releaseTag = tag; },
    setLabel(label: string) { labelA = label; },
    waitForCancellations(count: number): Promise<void> {
      if (cancellations.length >= count) return Promise.resolve();
      return new Promise(resolve => {
        const check = () => {
          if (cancellations.length >= count) resolve();
          else cancelWaiters.push(check);
        };
        cancelWaiters.push(check);
      });
    },
    writes: () => sent.filter(hop => hop.method !== 'GET' && !hop.path.endsWith('/heartbeat')),
    upgrades: () => sent.filter(hop => hop.method === 'POST' && hop.path === upgradePath),
    attempts: () => sent.filter(hop => hop.method === 'POST' && hop.path === '/instance-login/api/attempts'),
    updates: () => sent.filter(hop => hop.path.endsWith('/requests') && (hop.body as { command: { kind: string } }).command.kind === 'update') };
}

async function cloudFixture(context: import('node:test').TestContext, { legacy = false } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-cloud-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  await fs.promises.writeFile(path.join(root, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', cloudInstanceApiBaseUrl: cloudOrigin,
  }));
  const state = { held: false, generation: 0, live: true, device: false, active: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const real = occupancy.admission;
  assert.ok(real);
  const admission = legacy ? { profile, release: real.release, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, () => () => {});
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  const instanceId = randomUUID();
  const original = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const cloud = cloudServer();
  const start = async () => (await owners.beginStartup())({
    current: () => state.active, im: { official: () => null }, rotate: () => assert.fail(),
    batch: { realm: () => 'cn', cloud: {
      configDir: root, outboundFetch: cloud.outboundFetch, keepAlive: () => () => {},
      committed() {
        const owner = getActiveAppSession().dataOwnerId;
        return owner ? { userId: owner, realm: 'cn', deviceId: 'device', accessToken: 'synthetic' } : null;
      },
    } },
  });
  await start();
  t.after(owners.retire);
  const unused = () => assert.fail('Unexpected non-cloud service call');
  const services = {
    captureWave4: owners.capture, profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp,
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable, profileHoldGeneration: () => state.generation },
    eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: () => state.generation },
    profileHolds: createProfileHoldNotifier(), hostLog: { warn: unused }, ownerBoundary: { onStop: unused },
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused },
  };
  const assembly = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === cloudFamily);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[cloudFamily];
  assert.equal(cloudEntries.length, 27);
  assert.deepEqual(Object.keys(bindings).sort(), cloudEntries.map(entry => entry.channel).sort());
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries: cloudEntries, bindings, instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = readSessionOwnerStamp();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const handle = () => route.handle(requestSignal
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      const response = await (state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: request.channel }, handle) : handle());
      if (!cloudEntries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function openWindow(probe = false) {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object, doc: string = document, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(cloudEntries.find(item => item.channel === name) ?? cloudEntries[0]!), ...extra },
      body: JSON.stringify({ ...body, owner }),
    });
    if (probe) for (const item of cloudEntries) {
      assert.equal(item.documentScope, 'connection');
      assert.equal(item.nativeOnly, true);
      const probeArgs = item.channel.startsWith('cloud-settings-client:')
        ? [{ deviceId }]
        : item.channel === 'maker:chat-server:status' || item.channel === 'maker:chat-server:ownedBots'
          ? []
          : item.channel === 'maker:companion-avatar:resolve'
            ? [{ avatar: 'https://avatars.invalid/probe.png' }]
            : item.channel === 'maker:chat-server:acceptInvite'
              ? [{ link: 'https://share.invalid/g/team-probe', clientId: randomUUID() }]
              : item.channel === 'maker:chat-server:createInvite'
                ? [{ groupId: randomUUID(), clientId: randomUUID() }]
                : item.channel === 'maker:chat-server:revokeInvite'
                  ? [{ groupId: randomUUID(), link: 'https://share.invalid/g/team-probe', clientId: randomUUID() }]
                  : item.channel === 'maker:chat-server:react'
                    ? [{ groupId: randomUUID(), messageId: randomUUID(), emoji: '👍', present: true }]
                    : item.channel === 'maker:chat-server:manage'
                      ? [{ groupId: randomUUID(), action: { type: 'hide' } }]
                      : [{ groupId: randomUUID() }];
      assert.equal((await post(item.channel, { args: probeArgs })).status, 403, item.channel);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      document, ticket,
      call: (suffix: string, input: unknown, extra: { doc?: string; ticket?: unknown; headers?: Record<string, string> } = {}) =>
        post('cloud-settings-client:' + suffix, { args: [input], documentTicket: extra.ticket ?? ticket }, extra.doc ?? document, extra.headers),
      callChannel: (channel: string, input: unknown, extra: { doc?: string; ticket?: unknown; headers?: Record<string, string> } = {}) =>
        post(channel, { args: [input], documentTicket: extra.ticket ?? ticket }, extra.doc ?? document, extra.headers),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    cloud, state, openWindow, switchOwner, release: occupancy.release, url, token, instanceId,
    async restart() { await owners.retire(); await start(); },
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abortBeforeReply(onAbort: () => void) {
      const controller = new AbortController();
      requestSignal = controller.signal;
      beforeSend = () => { onAbort(); controller.abort(); };
    },
  };
}

type CloudWindow = Awaited<ReturnType<Awaited<ReturnType<typeof cloudFixture>>['openWindow']>>;

async function ok(window: CloudWindow, suffix: string, input: unknown) {
  const response = await window.call(suffix, input);
  const body = await response.json();
  assert.equal(response.status, 200, suffix + ' ' + JSON.stringify(body.error));
  assert.equal(body.ok, true);
  return body.result;
}

async function refused(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /synthetic|cloud\.invalid|sessionId|instance-a/);
}

async function issue(window: CloudWindow, handle: string) {
  const [read] = await ok(window, 'read', { handle, domains: [domain] });
  assert.equal(read.settings.domain, domain);
  return { domain, expectedRevision: read.settings.revision, operationId: read.settings.operationId, set: { disabled: true } };
}

const policyChange = { revision: policyRevision, defaultsRevision: 1, autoUpdate: false, policyMode: 'inherit' };

test('the nine cloud settings channels run on the original native window and its handle never moves to another window', async t => {
  const f = await cloudFixture(t);
  const first = await f.openWindow(true);
  const second = await f.openWindow();
  assert.equal(f.cloud.sent.length, 0);
  const opened = cloudClientOpenSchema.parse(await ok(first, 'open', { deviceId }));
  assert.deepEqual([opened.instanceId, opened.deviceId, opened.domains, opened.managementV1, opened.ownerGeneration],
    [remoteInstance, deviceId, [domain], true, getActiveAppSession().generation]);
  const { handle } = opened;
  for (const [suffix, input] of [['read', { handle, domains: [domain] }], ['close', { handle }], ['cancel-authorizations', { handle }]] as const) {
    await refused(await second.call(suffix, input));
    await refused(await second.call(suffix, input, { doc: first.document, ticket: first.ticket }));
    await refused(await second.call(suffix, input, { ticket: first.ticket }));
  }
  await refused(await first.call('read', { handle, domains: [domain] }, { headers: { origin: 'http://127.0.0.1' } }));
  await refused(await first.call('read', { handle, domains: [domain] }, { headers: { cookie: 'browser=1' } }));
  const change = await issue(first, handle);
  const saved = await ok(first, 'save', { handle, change });
  assert.deepEqual(saved.receipt, { status: 'saved', operationId: change.operationId, domain, saved: true, application: 'applied', revision: 'r2' });
  assert.deepEqual((await ok(first, 'receipt', { handle, operationId: change.operationId })).receipt, saved.receipt);
  await refused(await first.call('receipt', { handle, operationId: randomUUID() }));
  await refused(await first.call('save', { handle, change }));
  const page = await ok(first, 'manage', { handle, command: { operation: 'list', section: 'providers' } });
  assert.deepEqual(page.management, { kind: 'page', section: 'providers', items: [] });
  assert.equal(await ok(first, 'cancel-authorizations', { handle }), undefined);
  assert.equal(await ok(first, 'instance-power', { deviceId, action: 'wake' }), undefined);
  assert.equal((await ok(second, 'instance-policy', { deviceId, change: policyChange })).autoUpdate, false);
  const own = cloudClientOpenSchema.parse(await ok(second, 'open', { deviceId }));
  assert.notEqual(own.handle, handle);
  await refused(await first.call('close', { handle: own.handle }));
  assert.equal(await ok(first, 'close', { handle }), undefined);
  await refused(await first.call('read', { handle, domains: [domain] }));
  assert.equal(await ok(second, 'close', { handle: own.handle }), undefined);
  assert.deepEqual(f.cloud.sent.map(hop => hop.method + ' ' + hop.path.replace(/sessions\/[^/]+/u, 'sessions/:id')), [
    'GET /instance-login/api/manage/instances', 'POST ' + sessionsPath,
    'POST ' + sessionsPath + '/:id/requests', 'POST ' + sessionsPath + '/:id/requests', 'POST ' + sessionsPath + '/:id/requests',
    'POST ' + sessionsPath + '/:id/requests',
    'GET /instance-login/api/manage/instances', 'POST /instance-login/api/manage/instances/wake',
    'GET /instance-login/api/manage/instances', 'GET ' + maintenancePath, 'PATCH ' + maintenancePath,
    'GET /instance-login/api/manage/instances', 'POST ' + sessionsPath,
    'DELETE ' + sessionsPath + '/:id', 'DELETE ' + sessionsPath + '/:id',
  ]);
  assert.ok(f.cloud.sent.every(hop => hop.authorization === 'Bearer synthetic'));
  assert.deepEqual((f.cloud.sent[7]!.body as { instanceId: string }), { instanceId: remoteInstance });
  assert.deepEqual(f.cloud.sent[10]!.body, { ...policyChange, scheduledTaskPolicy: 'protect' });
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('a Device Link execution borrowing a registered window reaches no cloud endpoint', async t => {
  const f = await cloudFixture(t);
  const page = await f.openWindow();
  const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
  const prior = f.cloud.sent.length;
  f.state.device = true;
  for (const [suffix, input] of Object.entries({
    open: { deviceId }, read: { handle, domains: [domain] }, save: { handle, change: {} }, receipt: { handle, operationId: randomUUID() },
    manage: { handle, command: { operation: 'list', section: 'providers' } }, 'cancel-authorizations': { handle }, close: { handle },
    'instance-power': { deviceId, action: 'wake' }, 'instance-policy': { deviceId, change: policyChange },
    'instance-upgrade': { deviceId, requestId: randomUUID() },
  })) await refused(await page.call(suffix, input));
  assert.equal(f.cloud.sent.length, prior);
  f.state.device = false;
  assert.equal(await ok(page, 'close', { handle }), undefined);
});

test('a hold before the write sends nothing, and a hold reached at dispatch stops the remote write', async t => {
  const f = await cloudFixture(t);
  const page = await f.openWindow();
  const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
  const change = await issue(page, handle);
  const prior = f.cloud.sent.length;
  f.state.held = true;
  f.state.generation++;
  for (const [suffix, input] of Object.entries({
    open: { deviceId }, read: { handle, domains: [domain] }, save: { handle, change }, receipt: { handle, operationId: change.operationId },
    manage: { handle, command: { operation: 'list', section: 'providers' } }, 'cancel-authorizations': { handle }, close: { handle },
    'instance-power': { deviceId, action: 'wake' }, 'instance-policy': { deviceId, change: policyChange },
    'instance-upgrade': { deviceId, requestId: randomUUID() },
  })) await refused(await page.call(suffix, input));
  assert.equal(f.cloud.sent.length, prior);
  f.state.held = false;
  const next = await issue(page, handle);
  f.cloud.hooks.before = hop => {
    if (hop.path.endsWith('/wake') || (hop.body as { command?: { kind: string } } | null)?.command?.kind === 'update') f.state.generation++;
  };
  await refused(await page.call('save', { handle, change: next }));
  await refused(await page.call('instance-power', { deviceId, action: 'wake' }));
  assert.equal(f.cloud.writes().length, f.cloud.sent.filter(hop => hop.method !== 'GET').length);
  assert.equal(f.cloud.updates().length, 0);
  assert.equal(f.cloud.sent.some(hop => hop.path.endsWith('/wake')), false);
  f.cloud.hooks.before = undefined;
  await refused(await page.call('save', { handle, change: next }));
  assert.equal(f.cloud.updates().length, 0);
  assert.equal((await ok(page, 'save', { handle, change: await issue(page, handle) })).receipt.saved, true);
  assert.equal(f.cloud.updates().length, 1);
});

test('a committed save survives a hold-only change before the reply and a lost reply is never replayed', async t => {
  const f = await cloudFixture(t);
  const page = await f.openWindow();
  const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
  const first = await issue(page, handle);
  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  assert.equal((await ok(page, 'save', { handle, change: first })).receipt.saved, true);
  assert.equal(f.state.held, true);
  await refused(await page.call('read', { handle, domains: [domain] }));
  f.state.held = false;
  const change = await issue(page, handle);
  f.cloud.hooks.after = hop => {
    if (hop.method === 'POST' && (hop.body as { command?: { kind: string } }).command?.kind === 'update') {
      f.cloud.views.delete((hop.body as { requestId: string }).requestId);
      throw new Error('response lost');
    }
  };
  await refused(await page.call('save', { handle, change }));
  f.cloud.hooks.after = undefined;
  assert.equal(f.cloud.updates().length, 2);
  await refused(await page.call('save', { handle, change }));
  assert.equal(f.cloud.updates().length, 2);
  assert.equal((await ok(page, 'receipt', { handle, operationId: change.operationId })).receipt.operationId, change.operationId);
  assert.equal(f.cloud.updates().length, 2);
});

test('legacy admission still withholds a committed save when the strict lease is held at delivery', async t => {
  const f = await cloudFixture(t, { legacy: true });
  const page = await f.openWindow();
  const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
  const change = await issue(page, handle);
  f.beforeReply(() => { f.state.held = true; });
  await refused(await page.call('save', { handle, change }));
  assert.equal(f.cloud.updates().length, 1);
});

for (const mode of ['release', 'switch', 'generation', 'navigation', 'abort'] as const) {
  test('withholds a committed save at HTTP delivery after ' + mode, async t => {
    const f = await cloudFixture(t);
    const page = await f.openWindow();
    const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
    const change = await issue(page, handle);
    let reached = false;
    if (mode === 'abort') f.abortBeforeReply(() => { reached = true; });
    else f.beforeReply(async () => {
      reached = true;
      if (mode === 'release') await f.release();
      if (mode === 'switch' || mode === 'generation') f.switchOwner('owner-b');
      if (mode === 'generation') f.switchOwner('owner-a');
      if (mode === 'navigation') await page.retire();
    });
    await refused(await page.call('save', { handle, change }));
    assert.ok(reached);
    assert.equal(f.cloud.updates().length, 1);
  });
}

for (const mode of ['switch', 'generation', 'navigation', 'release'] as const) {
  test('an open session cannot be used after ' + mode + ' and no request reaches the cloud', async t => {
    const f = await cloudFixture(t);
    const page = await f.openWindow();
    const { handle } = cloudClientOpenSchema.parse(await ok(page, 'open', { deviceId }));
    const prior = f.cloud.sent.length;
    if (mode === 'switch' || mode === 'generation') f.switchOwner('owner-b');
    if (mode === 'generation') f.switchOwner('owner-a');
    if (mode === 'navigation') await page.retire();
    if (mode === 'release') await f.release();
    await refused(await page.call('read', { handle, domains: [domain] }));
    await refused(await page.call('close', { handle }));
    assert.equal(f.cloud.sent.length, prior);
    if (mode === 'release') return;
    if (mode !== 'navigation') {
      const stale = await f.openWindow();
      await refused(await stale.call('open', { deviceId }));
      assert.equal(f.cloud.sent.length, prior);
      await f.restart();
    }
    const next = await f.openWindow();
    await refused(await next.call('read', { handle, domains: [domain] }));
    assert.equal(f.cloud.sent.length, prior);
    const fresh = cloudClientOpenSchema.parse(await ok(next, 'open', { deviceId }));
    assert.equal(fresh.ownerGeneration, getActiveAppSession().generation);
    assert.equal((await ok(next, 'read', { handle: fresh.handle, domains: [domain] })).length, 1);
  });
}

test('instance-upgrade runs over the native window route, blocks unconfirmed replays, and enforces hold and revocation boundaries', async t => {
  const f = await cloudFixture(t);
  f.cloud.setRunning(true);
  const page = await f.openWindow();
  const req1 = randomUUID();
  await refused(await page.call('instance-upgrade', { deviceId, requestId: req1 }, { headers: { origin: 'http://127.0.0.1' } }));
  await refused(await page.call('instance-upgrade', { deviceId, requestId: req1 }, { headers: { cookie: 'browser=1' } }));
  assert.equal(f.cloud.sent.length, 0);

  const started = cloudUpgradeOperationSchema.parse(await ok(page, 'instance-upgrade', { deviceId, requestId: req1 }));
  assert.deepEqual(started, { operationId: 'upg-' + req1, phase: 'updating', active: true, updatedAtMs: 200 });
  assert.equal(f.cloud.upgrades().length, 1);
  assert.deepEqual(f.cloud.sent.map(hop => hop.method + ' ' + hop.path), [
    'GET /instance-login/api/manage/instances',
    'GET ' + upgradePath,
    'POST ' + upgradePath,
  ]);

  f.cloud.hooks.before = hop => {
    if (hop.method === 'POST' && hop.path === upgradePath) f.state.generation++;
  };
  await refused(await page.call('instance-upgrade', { deviceId, requestId: randomUUID() }));
  assert.equal(f.cloud.upgrades().length, 1);
  f.cloud.hooks.before = undefined;

  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  const reqHold = randomUUID();
  const afterHold = cloudUpgradeOperationSchema.parse(await ok(page, 'instance-upgrade', { deviceId, requestId: reqHold }));
  assert.equal(afterHold.operationId, 'upg-' + reqHold);
  assert.equal(f.state.held, true);
  f.state.held = false;

  const reqLost = randomUUID();
  f.cloud.hooks.after = hop => {
    if (hop.method === 'POST' && hop.path === upgradePath) throw new Error('upgrade response lost');
  };
  await refused(await page.call('instance-upgrade', { deviceId, requestId: reqLost }));
  f.cloud.hooks.after = undefined;
  assert.equal(f.cloud.upgrades().length, 3);
  await refused(await page.call('instance-upgrade', { deviceId, requestId: reqLost }));
  await refused(await page.call('instance-upgrade', { deviceId, requestId: randomUUID() }));
  assert.equal(f.cloud.upgrades().length, 3);

  f.cloud.setReleaseTag('0.1.110');
  f.beforeReply(async () => { await page.retire(); });
  await refused(await page.call('instance-upgrade', { deviceId, requestId: randomUUID() }));
  assert.equal(f.cloud.upgrades().length, 4);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('instance-upgrade slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('cloud-login-window runs end-to-end over the real HTTP Host route with opener/login pairing, reopen, hold, close compensation, and auth-origin enforcement', async t => {
  const f = await cloudFixture(t);
  f.cloud.setLoginRequired(true);
  const openerPage = await f.openWindow();
  const foreignPage = await f.openWindow();
  const openedUrls: string[] = [];
  const markedReady: number[] = [];
  let completedCount = 0;
  let focusCount = 0;
  let expectedOrigin: string | null = authOrigin;
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let onRetired: (() => void) | undefined;

  type Sender = { id: number };
  const openerSender: Sender = { id: 1 };
  const loginSender: Sender = { id: 2 };
  const genericSender: Sender = { id: 3 };

  const openerAbort = new AbortController();
  const loginAbort = new AbortController();
  const openerDoc = { id: openerPage.document, signal: openerAbort.signal };
  const loginDoc = { id: 'login-doc-1', signal: loginAbort.signal };

  const invokeRoute = async (channel: string, body: unknown, doc: { id: string; signal: AbortSignal }) => {
    doc.signal.throwIfAborted();
    const res = await openerPage.callChannel(channel, body, { doc: doc.id });
    const parsed = await res.json() as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
    if (res.status !== 200 || parsed.ok !== true) {
      throw createIpcError((parsed.error?.code ?? 'INTERNAL') as never, parsed.error?.message ?? 'Host rejected');
    }
    return parsed.result;
  };

  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginSender;
    },
    focus() { focusCount++; },
    reset() {
      const had = winState.target !== null;
      winState = { generation: winState.generation + 1, target: null };
      if (had) onRetired?.();
    },
    state: () => winState,
    assertSender(sender) {
      if (sender !== loginSender) throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginSender || !winState.target || winState.generation !== generation) {
        throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginSender && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginSender || winState.generation !== generation) {
        throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady(sender) { markedReady.push(sender.id); } },
  };

  const coordinator = createHostCloudLoginWindowCoordinator<Sender>({
    manager,
    isOpenSender: sender => sender === openerSender,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'cn' }),
    boundaryPending: () => isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => expectedOrigin,
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.open, input, doc) as Promise<never>,
    invokeReady: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.ready, input, doc) as Promise<never>,
    invokeStart: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.start, input, doc) as Promise<never>,
    invokeDispatch: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as Promise<never>,
    invokePoll: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.poll, input, doc) as Promise<never>,
    invokeEnd: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.end, input, doc) as Promise<never>,
    invokeClose: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.close, input, doc) as Promise<never>,
  });
  onRetired = () => coordinator.onWindowRetired();

  await refused(await openerPage.callChannel(CLOUD_LOGIN_WINDOW.open, { deviceId }, { headers: { origin: 'http://127.0.0.1' } }));
  await refused(await openerPage.callChannel(CLOUD_LOGIN_WINDOW.open, { deviceId }, { headers: { cookie: 'browser=1' } }));
  f.state.device = true;
  await refused(await openerPage.callChannel(CLOUD_LOGIN_WINDOW.open, { deviceId }));
  f.state.device = false;
  assert.equal(f.cloud.sent.length, 0);

  await assert.rejects(coordinator.open(genericSender, deviceId, openerDoc), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await coordinator.open(openerSender, deviceId, openerDoc);
  assert.equal(winState.generation, 1);

  await coordinator.open(openerSender, deviceId, openerDoc);
  assert.equal(focusCount, 1);
  assert.equal(winState.generation, 1);

  await assert.rejects(coordinator.ready(openerSender, openerDoc), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(coordinator.ready(genericSender, openerDoc), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await refused(await foreignPage.callChannel(CLOUD_LOGIN_WINDOW.ready, { generation: 1, windowId: loginDoc.id }));

  const ready = await coordinator.ready(loginSender, loginDoc);
  assert.equal(ready.generation, 1);
  assert.deepEqual(markedReady, [loginSender.id]);

  const started = await coordinator.start(loginSender, 1, loginDoc);
  assert.equal(started.complete, false);
  await refused(await openerPage.callChannel(CLOUD_LOGIN_WINDOW.poll, { generation: 1, windowId: 'wrong-window', handle: started.handle }));

  f.cloud.hooks.before = hop => {
    if (hop.method === 'POST' && hop.path === '/instance-login/api/attempts') f.state.generation++;
  };
  await assert.rejects(
    coordinator.dispatch(
      loginSender,
      { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
      loginDoc,
    ),
    /CLOUD_SETTINGS_SCOPE_CHANGED|PRECONDITION_FAILED/,
  );
  assert.equal(f.cloud.attempts().length, 0);
  f.cloud.hooks.before = undefined;

  expectedOrigin = null;
  await assert.rejects(
    coordinator.dispatch(
      loginSender,
      { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
      loginDoc,
    ),
    /CLOUD_SETTINGS_INVALID_RESPONSE/,
  );
  assert.equal(openedUrls.length, 0);
  assert.equal(f.cloud.attempts().length, 1);

  const firstCancel = f.cloud.waitForCancellations(1);
  manager.reset();
  await firstCancel;
  assert.equal(f.cloud.cancellations.length, 1);
  const closedGen = winState.generation;

  expectedOrigin = authOrigin;
  await coordinator.open(openerSender, deviceId, openerDoc);
  assert.ok(winState.generation > closedGen);
  const gen2 = winState.generation;
  const started2 = await coordinator.start(loginSender, gen2, loginDoc);
  await coordinator.close(loginSender, 1, loginDoc);
  assert.equal(winState.generation, gen2);
  await coordinator.end(loginSender, { generation: 1, handle: started.handle }, loginDoc);
  assert.equal(f.cloud.cancellations.length, 1);

  const dispatched = await coordinator.dispatch(
    loginSender,
    { generation: gen2, handle: started2.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );
  assert.equal(dispatched.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0]!.startsWith(`${authOrigin}/api/auth/social/google/authorize?`));

  f.cloud.setPollReady(true);
  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  const finished = await coordinator.poll(loginSender, { generation: gen2, handle: started2.handle }, loginDoc);
  assert.equal(finished.complete, true);
  assert.equal(completedCount, 1);
  assert.equal(f.state.held, true);
  assert.equal(f.cloud.cancellations.length, 1);
  f.state.held = false;

  await coordinator.open(openerSender, deviceId, openerDoc);
  const gen3 = winState.generation;
  const started3 = await coordinator.start(loginSender, gen3, loginDoc);
  await coordinator.dispatch(
    loginSender,
    { generation: gen3, handle: started3.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );
  const secondCancel = f.cloud.waitForCancellations(2);
  await openerPage.retire();
  openerAbort.abort();
  await secondCancel;
  assert.equal(f.cloud.cancellations.length, 2);
  assert.equal(winState.target, null);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('cloud-login-window route slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

for (const length of [256, 257, 512, 513]) {
  test(`cloud-login-window open over the real Host route ${length <= 512 ? 'carries' : 'refuses'} a ${length}-character instance name`, async t => {
    const f = await cloudFixture(t);
    f.cloud.setLoginRequired(true);
    const label = 'n'.repeat(length);
    f.cloud.setLabel(label);
    const page = await f.openWindow();
    const response = await page.callChannel(CLOUD_LOGIN_WINDOW.open, { deviceId });
    const body = await response.json() as { ok?: boolean; result?: { target?: { deviceId?: string; name?: string | null } } };
    if (length <= 512) {
      assert.equal(response.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.result?.target?.deviceId, deviceId);
      assert.equal(body.result?.target?.name, label);
    } else {
      assert.notEqual(response.status, 200);
      assert.notEqual(body.ok, true);
      assert.equal(f.cloud.attempts().length, 0);
    }
  });
}

test('cloud-login-window withholds committed delivery under legacy strict lease and revokes on owner switch', async t => {
  const f = await cloudFixture(t, { legacy: true });
  f.cloud.setLoginRequired(true);
  const page = await f.openWindow();
  const opened = await (await page.callChannel(CLOUD_LOGIN_WINDOW.open, { deviceId, minGeneration: 1 })).json() as {
    ok: boolean; result: { generation: number };
  };
  assert.equal(opened.ok, true);
  const gen = opened.result.generation;
  const started = await (await page.callChannel(CLOUD_LOGIN_WINDOW.start, { generation: gen, windowId: 'legacy-win' })).json() as {
    ok: boolean; result: { handle: string };
  };
  assert.equal(started.ok, true);
  f.beforeReply(() => { f.state.held = true; });
  await refused(await page.callChannel(CLOUD_LOGIN_WINDOW.dispatch, {
    generation: gen,
    windowId: 'legacy-win',
    handle: started.result.handle,
    action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' },
  }));
  f.state.held = false;
  f.switchOwner('owner-b');
  await refused(await page.callChannel(CLOUD_LOGIN_WINDOW.poll, {
    generation: gen,
    windowId: 'legacy-win',
    handle: started.result.handle,
  }));
});

test('cloud-login-window replaces active session on target switch and second authorized opener over real HTTP without closing', async t => {
  const f = await cloudFixture(t);
  f.cloud.setLoginRequired(true);
  f.cloud.setSecondLoginInstance(true);
  const openerPage1 = await f.openWindow();
  const openerPage2 = await f.openWindow();
  const pages = new Map<string, typeof openerPage1>([
    [openerPage1.document, openerPage1],
    [openerPage2.document, openerPage2],
  ]);

  type Sender = { id: number };
  const openerSender1: Sender = { id: 1 };
  const openerSender2: Sender = { id: 2 };
  const loginSender: Sender = { id: 3 };

  const openerAbort1 = new AbortController();
  const openerAbort2 = new AbortController();
  const loginAbort = new AbortController();
  const openerDoc1 = { id: openerPage1.document, signal: openerAbort1.signal };
  const openerDoc2 = { id: openerPage2.document, signal: openerAbort2.signal };
  const loginDoc = { id: 'login-doc-replace', signal: loginAbort.signal };

  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let focusCount = 0;
  let completedCount = 0;
  const openedUrls: string[] = [];
  let onRetired: (() => void) | undefined;

  const invokeRoute = async (channel: string, body: unknown, doc: { id: string; signal: AbortSignal }) => {
    doc.signal.throwIfAborted();
    const page = pages.get(doc.id) ?? openerPage1;
    const res = await page.callChannel(channel, body, { doc: doc.id });
    const parsed = await res.json() as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
    if (res.status !== 200 || parsed.ok !== true) {
      throw createIpcError((parsed.error?.code ?? 'INTERNAL') as never, parsed.error?.message ?? 'Host rejected');
    }
    return parsed.result;
  };

  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginSender;
    },
    focus() { focusCount++; },
    reset() {
      const had = winState.target !== null;
      winState = { generation: winState.generation + 1, target: null };
      if (had) onRetired?.();
    },
    state: () => winState,
    assertSender(sender) {
      if (sender !== loginSender) throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginSender || !winState.target || winState.generation !== generation) {
        throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginSender && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginSender || winState.generation !== generation) {
        throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady() {} },
  };

  const coordinator = createHostCloudLoginWindowCoordinator<Sender>({
    manager,
    isOpenSender: sender => sender === openerSender1 || sender === openerSender2,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'cn' }),
    boundaryPending: () => isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => authOrigin,
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.open, input, doc) as Promise<never>,
    invokeReady: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.ready, input, doc) as Promise<never>,
    invokeStart: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.start, input, doc) as Promise<never>,
    invokeDispatch: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as Promise<never>,
    invokePoll: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.poll, input, doc) as Promise<never>,
    invokeEnd: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.end, input, doc) as Promise<never>,
    invokeClose: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.close, input, doc) as Promise<never>,
  });
  onRetired = () => coordinator.onWindowRetired();

  await coordinator.open(openerSender1, deviceId, openerDoc1);
  assert.equal(winState.generation, 1);
  assert.equal((await coordinator.ready(loginSender, loginDoc)).target?.deviceId, deviceId);
  const started1 = await coordinator.start(loginSender, 1, loginDoc);
  await coordinator.dispatch(
    loginSender,
    { generation: 1, handle: started1.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );

  await coordinator.open(openerSender1, deviceId, openerDoc1);
  assert.equal(focusCount, 1);
  assert.equal(winState.generation, 1);
  assert.equal(f.cloud.cancellations.length, 0);

  const cancel1 = f.cloud.waitForCancellations(1);
  await coordinator.open(openerSender1, deviceIdB, openerDoc1);
  await cancel1;
  assert.equal(f.cloud.cancellations.length, 1);
  assert.equal(winState.generation, 2);
  assert.equal(winState.target?.deviceId, deviceIdB);
  assert.equal((await coordinator.ready(loginSender, loginDoc)).target?.deviceId, deviceIdB);
  const started2 = await coordinator.start(loginSender, 2, loginDoc);
  await coordinator.dispatch(
    loginSender,
    { generation: 2, handle: started2.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );

  await coordinator.close(loginSender, 1, loginDoc);
  await coordinator.end(loginSender, { generation: 1, handle: started1.handle }, loginDoc);
  assert.equal(winState.generation, 2);
  assert.equal(f.cloud.cancellations.length, 1);

  const cancel2 = f.cloud.waitForCancellations(2);
  await coordinator.open(openerSender2, deviceIdB, openerDoc2);
  await cancel2;
  assert.equal(f.cloud.cancellations.length, 2);
  assert.equal(winState.generation, 3);
  assert.equal(winState.target?.deviceId, deviceIdB);

  await openerPage1.retire();
  openerAbort1.abort();
  await coordinator.close(loginSender, 2, loginDoc);
  await coordinator.end(loginSender, { generation: 2, handle: started2.handle }, loginDoc);
  assert.equal(winState.generation, 3);
  assert.equal(f.cloud.cancellations.length, 2);

  assert.equal((await coordinator.ready(loginSender, loginDoc)).target?.deviceId, deviceIdB);
  const started3 = await coordinator.start(loginSender, 3, loginDoc);
  const dispatched = await coordinator.dispatch(
    loginSender,
    { generation: 3, handle: started3.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );
  assert.equal(dispatched.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 3);
  assert.ok(openedUrls[2]!.includes(`device_id=${encodeURIComponent(deviceIdB)}`));

  f.cloud.setPollReady(true);
  const finished = await coordinator.poll(loginSender, { generation: 3, handle: started3.handle }, loginDoc);
  assert.equal(finished.complete, true);
  assert.equal(completedCount, 1);
  assert.equal(f.cloud.cancellations.length, 2);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('cloud-login-window replacement route slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('cloud-login-window keeps the later chosen instance when the earlier open reaches the Host last', async t => {
  const f = await cloudFixture(t);
  f.cloud.setLoginRequired(true);
  f.cloud.setSecondLoginInstance(true);
  const page = await f.openWindow();
  type Sender = { id: number };
  const openerSender: Sender = { id: 1 };
  const loginSender: Sender = { id: 2 };
  const openerDoc = { id: page.document, signal: new AbortController().signal };
  const loginDoc = { id: 'login-doc-order', signal: new AbortController().signal };
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let completedCount = 0;
  const openedUrls: string[] = [];
  const invokeRoute = async (channel: string, body: unknown, doc: { id: string; signal: AbortSignal }) => {
    const res = await page.callChannel(channel, body, { doc: doc.id });
    const parsed = await res.json() as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
    if (res.status !== 200 || parsed.ok !== true) {
      throw createIpcError((parsed.error?.code ?? 'INTERNAL') as never, parsed.error?.message ?? 'Host rejected');
    }
    return parsed.result;
  };
  const scopeChanged = () => createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginSender;
    },
    focus() {},
    reset() { winState = { generation: winState.generation + 1, target: null }; },
    state: () => winState,
    assertSender(sender) { if (sender !== loginSender) throw scopeChanged(); },
    assertCurrent(sender, generation) {
      if (sender !== loginSender || !winState.target || winState.generation !== generation) throw scopeChanged();
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginSender && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginSender || winState.generation !== generation) throw scopeChanged();
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady() {} },
  };
  const firstHeld = Promise.withResolvers<void>();
  const delivered: string[] = [];
  let openCalls = 0;
  const coordinator = createHostCloudLoginWindowCoordinator<Sender>({
    manager,
    isOpenSender: sender => sender === openerSender,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'cn' }),
    boundaryPending: () => isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => authOrigin,
    openExternal: async url => { openedUrls.push(url); },
    async invokeOpen(input, doc) {
      const call = ++openCalls;
      if (call === 1) await firstHeld.promise;
      try {
        return await invokeRoute(CLOUD_LOGIN_WINDOW.open, input, doc) as never;
      } finally {
        delivered.push(input.deviceId);
        if (call === 2) firstHeld.resolve();
      }
    },
    invokeReady: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.ready, input, doc) as Promise<never>,
    invokeStart: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.start, input, doc) as Promise<never>,
    invokeDispatch: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as Promise<never>,
    invokePoll: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.poll, input, doc) as Promise<never>,
    invokeEnd: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.end, input, doc) as Promise<never>,
    invokeClose: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.close, input, doc) as Promise<never>,
  });

  const openA = coordinator.open(openerSender, deviceId, openerDoc);
  const openB = coordinator.open(openerSender, deviceIdB, openerDoc);
  if (openCalls < 2) firstHeld.resolve();
  const [a, b] = await Promise.allSettled([openA, openB]);
  assert.equal(a.status, 'rejected');
  assert.match(String((a as PromiseRejectedResult).reason), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  assert.equal(b.status, 'fulfilled');
  assert.deepEqual(delivered, [deviceId, deviceIdB]);
  assert.equal(winState.target?.deviceId, deviceIdB);
  const generation = winState.generation;

  assert.equal((await coordinator.ready(loginSender, loginDoc)).target?.deviceId, deviceIdB);
  const started = await coordinator.start(loginSender, generation, loginDoc);
  const dispatched = await coordinator.dispatch(
    loginSender,
    { generation, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );
  assert.equal(dispatched.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0]!.includes(`device_id=${encodeURIComponent(deviceIdB)}`));
  f.cloud.setPollReady(true);
  const finished = await coordinator.poll(loginSender, { generation, handle: started.handle }, loginDoc);
  assert.equal(finished.complete, true);
  assert.equal(completedCount, 1);
});

test('cloud-login-window presents the latest same-instance open once while the superseded open is still closing its Host session', async t => {
  const f = await cloudFixture(t);
  f.cloud.setLoginRequired(true);
  const page = await f.openWindow();
  type Sender = { id: number };
  const openerSender: Sender = { id: 1 };
  const loginSender: Sender = { id: 2 };
  const openerDoc = { id: page.document, signal: new AbortController().signal };
  const loginDoc = { id: 'login-doc-close-race', signal: new AbortController().signal };
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let presentCount = 0;
  let completedCount = 0;
  const openedUrls: string[] = [];
  const invokeRoute = async (channel: string, body: unknown, doc: { id: string; signal: AbortSignal }) => {
    const res = await page.callChannel(channel, body, { doc: doc.id });
    const parsed = await res.json() as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
    if (res.status !== 200 || parsed.ok !== true) {
      throw createIpcError((parsed.error?.code ?? 'INTERNAL') as never, parsed.error?.message ?? 'Host rejected');
    }
    return parsed.result;
  };
  const scopeChanged = () => createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED');
  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      presentCount++;
      winState = { generation, target: { ...target } };
      return loginSender;
    },
    focus() {},
    reset() { winState = { generation: winState.generation + 1, target: null }; },
    state: () => winState,
    assertSender(sender) { if (sender !== loginSender) throw scopeChanged(); },
    assertCurrent(sender, generation) {
      if (sender !== loginSender || !winState.target || winState.generation !== generation) throw scopeChanged();
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginSender && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginSender || winState.generation !== generation) throw scopeChanged();
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady() {} },
  };
  const firstReplyHeld = Promise.withResolvers<void>();
  const firstCloseHeld = Promise.withResolvers<void>();
  const closedGenerations: number[] = [];
  let openCalls = 0;
  let closeCalls = 0;
  const coordinator = createHostCloudLoginWindowCoordinator<Sender>({
    manager,
    isOpenSender: sender => sender === openerSender,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'cn' }),
    boundaryPending: () => isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => authOrigin,
    openExternal: async url => { openedUrls.push(url); },
    async invokeOpen(input, doc) {
      const call = ++openCalls;
      const reply = await invokeRoute(CLOUD_LOGIN_WINDOW.open, input, doc);
      if (call === 1) await firstReplyHeld.promise;
      if (call === 2) firstCloseHeld.resolve();
      return reply as never;
    },
    invokeReady: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.ready, input, doc) as Promise<never>,
    invokeStart: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.start, input, doc) as Promise<never>,
    invokeDispatch: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as Promise<never>,
    invokePoll: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.poll, input, doc) as Promise<never>,
    invokeEnd: (input, doc) => invokeRoute(CLOUD_LOGIN_WINDOW.end, input, doc) as Promise<never>,
    async invokeClose(input, doc) {
      if (++closeCalls === 1) await firstCloseHeld.promise;
      await invokeRoute(CLOUD_LOGIN_WINDOW.close, input, doc);
      closedGenerations.push(input.generation);
    },
  });

  const earlier = coordinator.open(openerSender, deviceId, openerDoc);
  const latest = coordinator.open(openerSender, deviceId, openerDoc);
  firstReplyHeld.resolve();
  await assert.rejects(earlier, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await new Promise<void>(resolve => setImmediate(resolve));
  if (openCalls < 2) firstCloseHeld.resolve();
  await latest;
  assert.equal(presentCount, 1);
  assert.equal(winState.target?.deviceId, deviceId);
  const generation = winState.generation;
  assert.ok(!closedGenerations.includes(generation));

  assert.equal((await coordinator.ready(loginSender, loginDoc)).generation, generation);
  const started = await coordinator.start(loginSender, generation, loginDoc);
  const dispatched = await coordinator.dispatch(
    loginSender,
    { generation, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginDoc,
  );
  assert.equal(dispatched.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0]!.includes(`device_id=${encodeURIComponent(deviceId)}`));
  f.cloud.setPollReady(true);
  const finished = await coordinator.poll(loginSender, { generation, handle: started.handle }, loginDoc);
  assert.equal(finished.complete, true);
  assert.equal(completedCount, 1);
  assert.ok(!closedGenerations.includes(generation));
});
