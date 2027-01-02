import { bindImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { createHostFeishuCompanionRoutes } from '../../feishu-companion-routes.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { subscribeHostComposerDraftChanges } from '../composer-drafts.js';
import assert from 'node:assert/strict';
import { createPublicKey, randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { LOCAL_DATA_OWNER_ID, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { hostAssemblySources } from '../../assembly/wiring/index.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createEventHub } from '../../events.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostModelAccess } from '../model-access.js';
import { createHostProviderConfig } from '../provider-config.js';
import { cloudClientOpenSchema } from '../../../../desktop/src/shared/cloudSettingsClient.js';
import { iconDigest } from '../../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { listBotProjectOptions } from '../../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { ACCOUNT_DELETION_RECEIPT_KEY, AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { createHostDocumentRegistry } from '../../ipc/document-lifetime.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { createHostPluginRuntime } from '../../plugins/runtime.js';
import { createHostAuxiliaryModelChain } from '../auxiliary-model-chain.js';
import type { OneShotOptions } from '@cindy/maker-core';
import { geminiAdapter } from '../../../../desktop/src/main/session-import/sources/gemini.js';
import { Scheduler } from '@cindy/maker-scheduler';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { assertScheduleWriteAdmitted, guardDrizzleWriteSession, noteScheduleMutationAccepted } from '../scheduler-call-context.js';
import { createMaintenanceServices } from '../../assembly/maintenance-services.js';
import { batchThreeSources, batchTwoSources, batchOneSources, batchAccount, createSessionControlAdmission } from '../../assembly/wiring/services.js';
import { spawn } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import { createHostGroupEntry } from '../group-entry.js';
import { createHostGroupChatRequest } from '../group-chat-request.js';
import { createHostGroupToolAuthority } from '../group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../group-execution-runtime.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createWave4GroupRoomWindowCapabilities } from '../../assembly/wave4-group-rooms-window.js';
import { once } from 'node:events';
import { announceHostWindowKey } from '../../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../../desktop/src/main/hostWindowRoleCore.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar, createHostWindowKeyBinding, receiveHostWindowKey, settleCloseSteps, type Wave4OwnerSources } from './runtimeOwners.js';
import Database from 'better-sqlite3';
import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';

const entry: HostIpcEntry = { channel: 'fixture:rotate', contractVersion: 1, documentScope: 'connection',
  nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [], result: { type: 'json' } };
const tokenFor = (issuer: string, subject: string) => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ iss: issuer, sub: subject })}.sig`;
};

type RoomMode = 'local' | 'cloud';
async function ownerFixture(context: TestContext, rooms?: RoomMode) {
  const ownerId = rooms === 'local' ? LOCAL_DATA_OWNER_ID : 'fixture';
  const roomPorts = { entry: null as ReturnType<typeof createHostGroupEntry> | null };
  const t = lifoCleanup(context);
  const delayTrace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delayTrace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-runtime-owners-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, current: true, writes: 0, posts: 0, beforeResponse: async () => {}, afterCommit() {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode: rooms });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const config = createHostProviderConfig({ profileDir: profile, ownerId, openExternal: async () => assert.fail(),
    credentials: { ...disk, write(key, value, check) { disk.write(key, value, check); state.writes++; } } });
  t.after(config.close);
  const writer = config.builtinApiKeyWriter(ownerId);
  const model = createHostModelAccess({
    ownerId, region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: () => assert.fail('unscoped writer'), isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.generation, publish: () => state.afterCommit(), onKeyChanged() {},
    async request(_path, method, signal) {
      assert.equal(method, 'POST');
      assert.ok(signal);
      state.posts++;
      await state.beforeResponse();
      return { apiKey: 'fixture-key-' + state.posts, endpoint: 'https://fixture.invalid' };
    },
  });
  t.after(model.close);
  const registered = new Map<string, string>();
  const original = createHostConfirmations({ current: () => state.current,
    onRegistered: createWave4WindowRegistrar((registration, binding) => {
      assert.ok(Object.isFrozen(binding));
      assert.ok(!registered.has(registration.document));
      owners.registerSessionWindow(registration, binding);
      registered.set(registration.document, binding.role);
    }, rooms && createWave4GroupRoomWindowCapabilities({
      profile, admission: () => occupancy.admission, realm: () => 'global', groupEntry: () => roomPorts.entry,
    })),
  });
  t.after(original.close);
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const assembly = hostAssemblySources({ profileDir: profile, admission: occupancy.admission, taskWriteAdmission: authority,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, inputQueue: {}, profileHolds: {},
    hostLog: { warn() {} }, ownerBoundary: {}, interactionBroker: {} } as never);
  const readOwner = getActiveDataOwnerPushStamp;
  const events = createEventHub();
  const calls: string[] = [];
  const services = {
    profileDir: profile, layout: { ...layout, configDir: root }, runtime: { owner: ownerId },
    admission: occupancy.admission, taskWriteAdmission: authority, inputQueue: {}, eventHub: events,
    agentGraph: { maker: { refreshAgentLocalModels: () => assert.fail() } },
    listProviders: async () => { calls.push('list'); return { providers: [] }; },
    get account() { return { authenticated: !!readOwner().dataOwnerId, realm: 'global' }; },
    currentSessionToken: randomUUID(), accountUser: { id: ownerId, passportId: 'passport' }, hostLog: { warn: (msg: string) => context.diagnostic(msg) },
  } as unknown as Parameters<typeof batchOneSources>[0];
  const account = batchAccount(services, disk, () => 'device', { withRefreshFlight: (_, renew) => renew() });
  account.authFetch = async () => assert.fail('unexpected auth request');
  const batch = batchOneSources(services, {
    current: () => state.current, account, config, modelAccess: model, invalidateBot: id => calls.push(id),
    fallback: async () => assert.fail(), observeControl: () => assert.fail(),
    modelGroups: { handlers: { switchOffer: async () => assert.fail() }, projectBinding: () => null },
  });
  const owners = createWave4RuntimeOwners({
    signedOut: async () => account,
    ...authority, profileDir: assembly.profileDir!, instanceId: 'host-a', admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
    maker: () => null, orca: () => null,
  });
  const confirmations = owners.bindConfirmations(original);
  assert.equal(assembly.admission, occupancy.admission);
  assert.equal(assembly.localDbAdmission, authority);
  const input: Wave4OwnerSources = { current: () => state.current,
    rotate: scope => model.rotateForOwner(scope, writer), im: { official: () => null } };
  (await owners.beginStartup())(input);
  t.after(owners.retire);
  const checkDelays = () => {
    if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  };
  checkDelays();
  return { t, roomPorts, owners, registered, input, config, services, state, confirmations, readOwner, root, profile, batch, disk, db: opened.db, calls, lease: occupancy.admission, release: occupancy.release };
}

test('an authenticated stream rotates with its original writer and delivers a committed key across hold', async context => {
  const f = await ownerFixture(context);
  let handlerError: unknown;
  let requests = 0;
  let document: object | undefined;
  const owner = f.readOwner();
  const route = createHostIpcRoute({
    entries: [entry], instanceId: 'host-a', readOwnerStamp: f.readOwner, assertWritable: () => assert.ok(!f.state.held),
    bindings: { [entry.channel]: async (_args, ctx) => {
      assert.equal(ctx.nativeHostInstance, 'host-a');
      const first = f.owners.capture(ctx);
      assert.ok(first);
      assert.equal(first.scope, f.owners.capture(ctx)?.scope);
      if (document) assert.equal(first.scope.document, document);
      document = first.scope.document;
      requests++;
      try { return await first.rotate(); } catch (error) { handlerError = error; throw error; }
    } },
  });
  const token = randomUUID(), connection = randomUUID(), doc = randomUUID();
  const server = createHostServer({ instanceId: 'host-a', token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: f.readOwner, ipcRoute: route, connectController(caller: string, send: () => boolean) {
      const stop = f.confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  f.t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host-a', 'x-cindy-model-connection': connection,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
    method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
      'x-cindy-ipc-contract': hostIpcFingerprint(entry) }, body: JSON.stringify({ ...body, owner }),
  });
  assert.equal((await post(entry.channel, { args: [] })).status, 403);
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({ confirmations: true,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
    onEvent() {}, onState(state) { if (state.status === 'connected') ready.resolve(); } });
  f.t.after(() => stream.stop());
  await ready.promise;
  const lifetime = 'internal:document-lifetime';
  const opened = await post(lifetime, { operation: 'open', born: Date.now() });
  assert.equal(opened.status, 200);
  const ticket = (await opened.json()).result;
  assert.notEqual((await post(entry.channel, { args: [], documentTicket: randomUUID() })).status, 200);
  assert.equal(requests, 0);
  const call = () => post(entry.channel, { args: [], documentTicket: ticket });
  f.state.afterCommit = () => { f.state.held = true; f.state.generation++; };
  const committed = await call();
  assert.ifError(handlerError);
  assert.equal(committed.status, 200, JSON.stringify(await committed.json()));
  assert.equal(f.config.builtinStore.get('xd'), 'fixture-key-1');
  f.state.held = false;
  f.state.generation++;
  f.state.beforeResponse = async () => { f.state.generation++; };
  assert.notEqual((await call()).status, 200);
  assert.equal(f.config.builtinStore.get('xd'), 'fixture-key-1');
  f.state.beforeResponse = async () => { assert.equal((await post(lifetime, { operation: 'retire', ticket })).status, 200); };
  assert.notEqual((await call()).status, 200);
  assert.equal(f.state.writes, 1);
  assert.equal(f.state.posts, 3);
});

test('retirement aborts intake, drains an outstanding operation and rejects stale startup and document identities', async context => {
  const f = await ownerFixture(context);
  const disconnect = f.confirmations.connect('local-api:host-a', () => true);
  f.t.after(disconnect);
  const owner = f.readOwner();
  const handle = disconnect.registerDocument('doc', owner, () => true)!;
  const req: HostIpcHandlerContext = { caller: 'local', callerDocument: 'doc', owner, nativeHostInstance: 'host-a',
    signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
  assert.ok(handle.bindAuthenticatedRequest(req));
  assert.equal(f.owners.capture({ ...req }), null);
  assert.equal(f.owners.capture({ ...req, nativeHostInstance: 'other' }), null);
  const old = f.owners.capture(req)!;
  assert.equal(old.teammate(), null);
  assert.equal(old.official(), null);
  assert.equal(old.operation('cloudSsh', 'missing'), undefined);
  assert.equal(old.captureMedia(), null);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.beforeResponse = () => { entered.resolve(); return release.promise; };
  const result = old.rotate();
  await Promise.race([entered.promise, result.then(() => assert.fail('rotation already finished'))]);
  let drained = false;
  const drain = f.owners.retire().then(() => { drained = true; });
  assert.ok(old.scope.signal.aborted);
  assert.equal(f.owners.capture(req), null);
  assert.equal(drained, false);
  release.resolve();
  await assert.rejects(result);
  await drain;
  assert.equal(f.state.writes, 0);
  const stale = await f.owners.beginStartup(), next = await f.owners.beginStartup();
  stale(f.input);
  assert.equal(f.owners.capture(req), null);
  next(f.input);
  assert.throws(old.scope.assertCurrent);
  assert.equal(f.owners.capture(req), null);
});

test('two registered documents share the teammate queue when transport becomes available and retirement drains it', async context => {
  const f = await ownerFixture(context);
  const owner = f.readOwner();
  const disconnect = f.confirmations.connect('local-api:host-a', () => true);
  f.t.after(disconnect);
  function capture(id: string) {
    const registration = disconnect.registerDocument(id, owner, () => true)!;
    const request: HostIpcHandlerContext = { caller: 'local', callerDocument: id, owner, nativeHostInstance: 'host-a',
      signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
    assert.ok(registration.bindAuthenticatedRequest(request));
    return f.owners.capture(request)!;
  }
  const settings = capture('settings'), pairing = capture('pairing');
  assert.equal(settings.teammate(), null);
  const unexpected = (): never => assert.fail('Unexpected transport, credential or disk access');
  let constructed = 0;
  f.input.im.teammateInputs = () => {
    constructed++;
    return [{
      activeOwnerScopeKey: () => 'fixture', isAppSessionBoundaryPending: () => false,
      captureWriter: () => () => assert.ok(f.state.current), assertWritable: unexpected,
      credentials: { read: unexpected, remove: unexpected }, readBotProfileStatus: unexpected, archiveLanes: unexpected,
      directDeliveryDirectory: unexpected, clearDirectDeliveries: unexpected, readWechatChannelSettings: unexpected,
      writeWechatBinding: unexpected, onConnectionsChanged: unexpected, onWechatSettingsChanged: unexpected,
      updateRoutingIdentity: unexpected, log: { info: unexpected, warn: unexpected, error: unexpected },
    }, { create: unexpected, settingsIdentity: unexpected, listKnownGroups: unexpected, removeWechatCompanionBinding: unexpected },
    { postForm: unexpected, getJson: unexpected, feishuStatus: unexpected, wecomStatus: unexpected }];
  };
  const first = settings.teammate()!, second = pairing.teammate()!;
  assert.equal(constructed, 1);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const sideEffects: string[] = [];
  const waiting = first.runChange(async check => { entered.resolve(); await release.promise; check(); sideEffects.push('settings'); });
  await entered.promise;
  const queued = second.runChange(async check => { check(); sideEffects.push('pairing'); });
  const refused = Promise.all([assert.rejects(waiting), assert.rejects(queued)]);
  let drained = false;
  const closed = f.owners.retire().then(() => { drained = true; });
  try {
    assert.throws(() => second.runChange(async () => sideEffects.push('late')));
    assert.equal(drained, false);
  } finally { release.resolve(); }
  await Promise.all([refused, closed]);
  assert.deepEqual(sideEffects, []);
});

async function connected(context: TestContext) {
  const f = await ownerFixture(context);
  const documents = createHostDocumentRegistry();
  const connect = f.confirmations.connect('local-api:host-a', () => true);
  f.t.after(connect);
  async function start() {
    (await f.owners.beginStartup())({ ...f.input, batch: f.batch });
  }
  function page(id: string, role?: 'main' | 'secondary') {
    const owner = f.readOwner();
    const handle = connect.registerDocument(id, owner, () => true)!;
    const identity = { instance: 'host-a', document: id, owner };
    const ticket = documents.control(identity, 'open', Date.now(), undefined, undefined);
    f.t.after(() => { documents.control(identity, 'retire', null, null, null); });
    const checks: Array<() => boolean> = [];
    const replies: Array<() => void> = [];
    const stream = new AbortController();
    let authorized = true;
    function captureWave4() {
      const req: HostIpcHandlerContext = { caller: 'local', callerDocument: id, owner, nativeHostInstance: 'host-a',
        signal: stream.signal, assertCallerAuthorized() { if (!authorized) throw new Error('window revoked'); },
        registerReplyCheck(check) { checks.push(check); },
        onReplyFinished: close => replies.push(close) };
      Object.freeze(req);
      documents.bind(req, identity, ticket, () => true, false, []);
      assert.ok(handle.bindAuthenticatedRequest(req));
      return f.owners.capture(req)!;
    }
    if (role) f.owners.registerSessionWindow(captureWave4().scope.registration, { role });
    return { captureWave4, disconnect: () => stream.abort(), revoke: () => { authorized = false; },
      navigate: () => documents.control(identity, 'retire', null, null, null), finish: () => replies.splice(0).forEach(close => close()),
      documentValid: () => checks[0]?.(),
      reply: () => { const current = checks.splice(0); return () => current.length > 0 && current.every(check => check()); },
      retire: handle.retire, valid: () => checks.length > 0 && checks.every(check => check()) };
  }
  return { ...f, start, page, disconnect: connect };
}

async function deletion(context: TestContext, duringConfirm?: () => void) {
  const f = await connected(context);
  await writeFile(path.join(f.root, 'endpoint.global.json'), JSON.stringify({ authApiBaseUrl: 'https://auth.invalid' }));
  const membership = { id: 'fixture', passportId: 'passport', kind: 'personal' as const, role: 'owner' as const,
    displayName: 'fixture', email: null, orgId: null, orgName: null };
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  const vault = emptyAuthAccountVault();
  writePassportSessionToVaultCore(vault, { realm: 'global', passportId: 'passport',
    accountRefreshToken: randomUUID(), memberships: [membership] });
  writeResourceSessionToVault(vault, pair, 'global', 'passport', { markActive: true });
  writeAuthAccountVaultToStore(f.disk, vault);
  f.disk.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', pair.refreshToken));
  const challengeId = randomUUID(), expiresAt = '2099-01-01T00:00:00.000Z';
  const pending = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt };
  const sent: string[] = [];
  f.batch.account!.authFetch = async url => {
    const route = new URL(url).pathname;
    sent.push(route);
    if (route.endsWith('/challenge')) return { ok: true, status: 200, json: async () =>
      ({ challengeId, receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt }) };
    assert.ok(route.endsWith('/confirm'));
    duringConfirm?.();
    return { ok: true, status: 200, json: async () => pending };
  };
  await f.start();
  let commits = 0;
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { commitSignedOut() {
    ++commits;
    commitVolatileAppSession('signed-out');
  } });
  f.t.after(onAppSessionInvalidated(() => {
    void f.owners.retire();
    f.confirmations.retireDocuments();
  }));
  const page = f.page('deletion'), other = f.page('other');
  const challenge = await page.captureWave4().operation('accountMarket', 'auth:account-deletion:request-challenge')!([]);
  assert.partialDeepStrictEqual(challenge, { success: true, value: { challengeId } });
  const prior = page.reply();
  assert.ok(prior());
  const confirm = (target = page) => target.captureWave4().operation('accountMarket', 'auth:account-deletion:confirm')!(
    [{ challengeId, code: '123456' }]);
  f.t.after(page.finish);
  return { ...f, page, other, prior, confirm, pending, sent, commits: () => commits };
}

test('batch deletion delivers only its own committed sign-out to the requesting document', async context => {
  const f = await deletion(context);
  assert.partialDeepStrictEqual(await f.confirm(f.other), { success: false });
  assert.equal(f.sent.length, 1);
  assert.equal(f.commits(), 0);
  assert.deepEqual(await f.confirm(), { success: true, value: f.pending });
  assert.equal(f.commits(), 1);
  assert.equal(f.sent.length, 2);
  assert.equal(f.readOwner().dataOwnerId, null);
  assert.ok(!f.disk.read(AUTH_SESSION_KEY));
  assert.ok(f.disk.read(ACCOUNT_DELETION_RECEIPT_KEY));
  assert.equal(f.other.valid(), false);
  assert.equal(f.prior(), false);
  assert.ok(f.page.valid());
  f.page.finish();
  assert.equal(f.page.valid(), false);
});

for (const mode of ['signed-out', 'cloud', 'disconnect'] as const) {
  test('batch deletion rejects external ' + mode + ' during confirmation', async context => {
    const f = await deletion(context, () => {
      if (mode === 'disconnect') f.page.disconnect();
      else commitVolatileAppSession(mode, mode === 'cloud' ? 'successor' : null);
    });
    await assert.rejects(f.confirm());
    assert.equal(f.page.documentValid(), false);
    assert.equal(f.page.valid(), false);
    assert.equal(f.commits(), 0);
    assert.ok(f.disk.read(AUTH_SESSION_KEY));
  });
}

test('batch deletion does not transfer the sign-out receipt to a concurrent confirmation', async context => {
  const f = await deletion(context);
  const [first, second] = await Promise.allSettled([f.confirm(), f.confirm()]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(f.commits(), 1);
  assert.equal(f.sent.length, 2);
  f.page.finish();
});

for (const loss of ['lease', 'document', 'caller', 'abort', 'owner', 'generation', 'stream', 'window'] as const) {
  test('batch deletion rechecks ' + loss + ' after retirement before reply', async context => {
    const f = await deletion(context);
    assert.partialDeepStrictEqual(await f.confirm(), { success: true });
    await f.owners.retire();
    f.state.held = true;
    ++f.state.generation;
    assert.ok(f.page.valid());
    if (loss === 'lease') await f.release();
    if (loss === 'document') f.page.navigate();
    if (loss === 'stream') f.disconnect();
    if (loss === 'window') f.page.retire();
    if (loss === 'caller') f.page.revoke();
    if (loss === 'abort') f.page.disconnect();
    if (loss === 'owner') commitVolatileAppSession('cloud', 'successor');
    if (loss === 'generation') commitVolatileAppSession('signed-out', null, true);
    assert.equal(f.page.valid(), false);
    f.page.finish();
  });
}

test('batch missing model discovery remains unavailable after an undefined override', async context => {
  const f = await connected(context);
  await f.start();
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { discovery: { anthropic: undefined } });
  const refresh = f.page('model').captureWave4().operation('models', 'maker:provider:models-refresh')!;
  await assert.rejects(refresh('anthropic'), /Original Host service unavailable/);
});

test('batch session and wallpaper writes require the original document and a live writer', async context => {
  const f = await connected(context);
  await f.start();
  const a = f.page('a', 'main'), b = f.page('b', 'secondary'), untrusted = f.page('other');
  const write = (page: typeof a) => page.captureWave4().operation('sessionTools', 'maker:apply-new-maker-worktree-branch-pref')!;
  const branch = { baseRepo: f.root, sourceBranch: 'branch-01' };
  await assert.rejects(write(untrusted)(branch), /session window/);
  assert.deepEqual(await a.captureWave4().operation('accountMarket', 'auth:account-deletion:get-status')!([]),
    { success: true, value: null });
  const pending = write(a);
  f.state.held = true;
  f.state.generation++;
  await assert.rejects(pending(branch));
  f.state.held = false;
  await assert.rejects(pending(branch));
  const file = path.join(f.profile, 'new-maker-worktree-branch-preferences.json');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await write(b)(branch);
  assert.match(await readFile(file, 'utf8'), /branch-01/);
  const patch = a.captureWave4().operation('wallpaper', 'companion-wallpapers:set-patch')!;
  await patch(['buddy', { wallpaperId: 'cindy-studio' }]);
  const settings = path.join(f.profile, 'companion-wallpapers.json');
  assert.equal(JSON.parse(await readFile(settings, 'utf8')).entries.buddy.wallpaperId, 'cindy-studio');
  a.retire();
  assert.equal(a.valid(), false);
  assert.ok(b.valid());
  await assert.rejects(patch(['buddy', {}]));
  assert.equal(b.captureWave4().operation('wallpaper', 'delete-media'), undefined);
  await b.captureWave4().operation('wallpaper', 'companion-wallpapers:delete-entry')!(['buddy']);
  await f.owners.retire();
  assert.equal(b.valid(), false);
});

test('batch records use the original SQLite project and models reject a retired account', async context => {
  const f = await connected(context);
  const folder = path.join(f.root, 'project');
  await mkdir(folder);
  f.db.prepare('INSERT INTO recent_workdirs(path,last_used_at) VALUES (?,1)').run(folder);
  f.db.prepare("INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES ('example','test',1,1,1)").run();
  const [project] = await listBotProjectOptions([], [{ path: folder, exists: true }], [], () => [], () => {});
  await f.start();
  const page = f.page('records', 'main');
  const link = page.captureWave4().operation('records', 'local-db:bots:projects:set')!;
  assert.partialDeepStrictEqual(await link(['example', project.id, true]), [{ path: folder, linked: true }]);
  assert.deepEqual(f.calls, ['example']);
  const refresh = () => page.captureWave4().operation('models', 'maker:provider:models-auto-refresh')!;
  await refresh()('providers-open');
  assert.deepEqual(f.calls, ['example', 'list']);
  const stale = refresh();
  f.state.current = false;
  await assert.rejects(stale('providers-open'));
  assert.equal(page.valid(), false);
  assert.deepEqual(f.calls, ['example', 'list']);
});

test('batch icon publication delivers across hold then denies the retired lease', { skip: process.platform === 'win32' }, async context => {
  const f = await connected(context);
  const bytes = Buffer.from('89504e470d0a1a0a121212', 'hex');
  const input = { sha256: iconDigest(bytes), variant: 'full', url: 'https://fixture.invalid/icon', fetch: true };
  const directory = path.join(f.profile, 'slots');
  await mkdir(directory, { mode: 0o700 });
  const slot = { directory, secret: randomBytes(32), writer: { async runExclusive<T>(run: () => T) {
    const value = run();
    f.state.writes++;
    f.state.held = true;
    f.state.generation++;
    return value;
  } } };
  await f.start();
  const stamp = f.readOwner();
  assert.throws(() => f.owners.registerOwnerPorts({ ...stamp, dataOwnerId: 'replaced' }, f.lease, {}));
  f.owners.registerOwnerPorts(stamp, f.lease, { icons: { partition: id => id === 'fixture' ? slot : null,
    guardedFetch: async () => ({ response: new Response(Uint8Array.from(bytes)), finalUrl: input.url, release: async () => {} }) } });
  assert.throws(() => f.owners.registerOwnerPorts(stamp, f.lease, {}));
  const a = f.page('icons');
  const result = await a.captureWave4().operation('accountMarket', 'plugin-market:cached-server-icon')!(input);
  assert.match(String(result), /^data:image\/png/);
  assert.equal(f.state.writes, 1);
  assert.ok(a.valid());
  await f.release();
  assert.equal(a.valid(), false);
});

test('batch anonymous native requests can only read and clear the disk receipt', async context => {
  const f = await ownerFixture(context);
  await f.owners.retire();
  configureHostOwner({ userDataDir: f.profile, ownerId: null });
  const owner = f.readOwner(), life = new AbortController(), checks: Array<() => boolean> = [];
  const registration = { owner, document: 'recovery', connection: Symbol(), signal: life.signal };
  function capture() {
    const req: HostIpcHandlerContext = { caller: 'local', callerDocument: registration.document, owner, nativeHostInstance: 'host-a',
      signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck: check => checks.push(check),
      onReplyFinished: close => context.after(close) };
    assert.equal(f.owners.capture(req), null);
    assert.throws(() => f.owners.bindSignedOutRequest({ ...req, callerDocument: 'other' }, registration));
    f.owners.bindSignedOutRequest(req, registration);
    assert.throws(() => f.owners.bindSignedOutRequest(req, registration));
    return f.owners.capture(req)!;
  }
  const first = capture();
  assert.equal(first.operation('accountMarket', 'auth:contact-change:cancel'), null);
  assert.equal(first.operation('records', 'auth:account-deletion:get-status'), null);
  assert.deepEqual(await first.operation('accountMarket', 'auth:account-deletion:get-status')!([]), { success: true, value: null });
  f.disk.write(ACCOUNT_DELETION_RECEIPT_KEY, JSON.stringify({ version: 1, realm: 'global', receiptToken: 'synthetic' }));
  await capture().operation('accountMarket', 'auth:account-deletion:clear-receipt')!([]);
  assert.equal(f.disk.read(ACCOUNT_DELETION_RECEIPT_KEY), null);
  f.state.held = true;
  assert.ok(checks.every(check => check()));
  life.abort();
  assert.ok(checks.every(check => !check()));
});

test('batch cloud settings survive the opening HTTP reply but never transfer the handle to another window', async context => {
  const f = await connected(context);
  await writeFile(path.join(f.root, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', cloudInstanceApiBaseUrl: 'https://cloud.invalid',
  }));
  const deviceId = 'cloud-a', instanceId = 'instance-a';
  f.batch.cloud = {
    configDir: f.root, committed: () => ({ userId: 'fixture', realm: 'cn', deviceId: 'device', accessToken: 'synthetic' }),
    async outboundFetch(input, init, check) {
      check!();
      assert.equal(new URL(String(input)).origin, 'https://cloud.invalid');
      const method = init?.method ?? 'GET';
      f.calls.push(method);
      if (method === 'GET') return Response.json({ instances: [{ deviceId, instanceId, customLabel: 'A', nameSequence: 1,
        status: { deviceId, instanceId, desiredState: 'stopped', runtimeState: 'stopped',
          image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64),
          readiness: { ready: false }, updateAvailable: false, latestReleaseTag: '0.1.108', upgrade: { state: 'idle' }, observedAtMs: 100 },
      }] });
      return Response.json(method === 'DELETE' ? {} :
        { instanceId, deviceId, sessionId: randomUUID(), runtimeId: randomUUID(), domains: ['memory'], managementV1: true });
    },
  };
  await f.start();
  const a = f.page('first'), b = f.page('other');
  const opened = await a.captureWave4().operation('cloudSsh', 'cloud-settings-client:open')!([{ deviceId }]);
  const { handle } = cloudClientOpenSchema.parse(opened);
  a.finish();
  const close = (page: typeof a) => page.captureWave4().operation('cloudSsh', 'cloud-settings-client:close')!([{ handle }]);
  await assert.rejects(close(b));
  assert.deepEqual(f.calls, ['GET', 'POST']);
  await close(a);
  assert.deepEqual(f.calls, ['GET', 'POST', 'DELETE']);
});

test('batch retirement drains the original operation and rejects the in-flight reply', async context => {
  const f = await connected(context);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.batch.models!.listProviders = async () => {
    entered.resolve();
    await resume.promise;
    return { providers: [] };
  };
  await f.start();
  const a = f.page('active');
  const waiting = a.captureWave4().operation('models', 'maker:provider:models-auto-refresh')!('providers-open');
  await Promise.race([entered.promise, waiting.then(() => assert.fail('provider operation already returned'))]);
  const rejected = assert.rejects(waiting);
  let closed = false;
  const drained = f.owners.retire().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(a.valid(), false);
  const early = closed;
  resume.resolve();
  await Promise.all([drained, rejected]);
  assert.equal(early, false);
  assert.ok(closed);
});

test('batch market uses the original plugin manager and enforces the local icon batch limit', async context => {
  const f = await connected(context);
  const owner = 'fixture', profile = f.profile;
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner, trustedSeedRoots: [] });
  f.t.after(() => manager.disposeNotificationIndex());
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: f.disk, getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  f.t.after(() => runtime.close());
  const session = createSessionControlAdmission(f.lease, f.readOwner, () => () => {})!;
  f.t.after(() => session.dispose());
  await writeFile(path.join(f.root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: 'https://plugins.invalid',
  }));
  f.batch.market = { ...f.batch.market!, plugins: runtime, currentSessionToken: 'synthetic',
    sessionControlAdmission: session, hostWriteRefusal: () => null,
    inputQueue: { profileHoldGeneration: () => f.state.generation, profileHoldReason: () => null } };
  f.batch.plugin = () => runtime;
  await f.start();
  const page = f.page('market');
  const icons = page.captureWave4().operation('accountMarket', 'plugin-market:local-icons')!;
  await assert.rejects(icons([Array(9).fill({})]), { code: 'INVALID_PARAMS' });
  await assert.rejects(page.captureWave4().operation('plugins', 'ghosts:reuse-account')!(['missing', {}]), /credential authority/);
  const lookup = page.captureWave4().operation('accountMarket', 'plugin-market:lookup')!;
  assert.deepEqual(await lookup([[]]), { items: [], customSourceNames: [], organizationAccessError: null,
    unavailableCustomSourceNames: [], unavailableReason: null });
  await f.owners.retire();
  await assert.rejects(lookup([[]]));
});

const preference = 'maker:apply-new-maker-worktree-branch-pref';
const ensureImage = 'appearance-settings:ensure-wallpaper-image';
const lifetime = 'internal:document-lifetime';
const scene = 'cindy-studio';

function launchPair() {
  const parent = Object.assign(new EventEmitter(), {
    connected: true, env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) { parent.emit('packet', packet); },
  });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string, expected = instanceId) {
  const host = launchPair(), desktop = launchPair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', packet => {
    assert.deepEqual(packet, { type: 'cindy-window-ready-v1', instanceId });
    announceHostWindowKey({ instanceId: expected, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop);
  });
  const key = await receiveHostWindowKey(instanceId, host);
  assert.equal(host.listenerCount('message'), 0);
  assert.equal(await receiveHostWindowKey(instanceId, host), undefined);
  return key;
}

test('managed window startup pins only the matching process key once', async () => {
  const id = randomUUID();
  assert.ok((await pairedKey(id))?.equals(nativeWindowPublicKey));
  assert.equal(await pairedKey(id, randomUUID()), undefined);
  const host = launchPair();
  const pending = receiveHostWindowKey(id, host);
  host.emit('message', { type: 'cindy-window-key-v1', instanceId: id, spki: 'a'.repeat(59) });
  assert.equal(await pending, undefined);
  const ordinary = launchPair();
  delete ordinary.env.CINDY_HOST_WINDOW_IPC;
  ordinary.on('packet', () => assert.fail('unsolicited key exchange'));
  assert.equal(await receiveHostWindowKey(id, ordinary), undefined);
});

test('managed window keys stay pinned while unmanaged attachments can announce and keep one key instance', () => {
  const other = generateKeyPairSync('ed25519').publicKey;
  const managed = createHostWindowKeyBinding(nativeWindowPublicKey);
  assert.equal(managed.bind(other), false);
  assert.equal(managed.bind(nativeWindowPublicKey), true);
  assert.equal(managed.read(), nativeWindowPublicKey);
  const attached = createHostWindowKeyBinding();
  assert.equal(attached.read(), undefined);
  assert.equal(attached.bind(other), true);
  assert.equal(attached.read(), other);
  const copy = createPublicKey(other.export({ type: 'spki', format: 'pem' }));
  assert.equal(attached.bind(copy), true);
  assert.equal(attached.read(), other);
  assert.equal(createHostWindowKeyBinding(other).bind(generateKeyPairSync('ed25519').publicKey), false);
});

async function roomKey(instanceId: string) {
  const relay = spawn(process.execPath, ['-e', 'process.on("message", packet => process.send(packet))'],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const parent = Object.assign(relay, { env: { CINDY_HOST_WINDOW_IPC: '1' } }) as unknown as NodeJS.Process;
  try {
    const hello = once(relay, 'message');
    const pending = receiveHostWindowKey(instanceId, parent);
    assert.deepEqual((await hello)[0], { type: 'cindy-window-ready-v1', instanceId });
    parent.env.CINDY_HOST_WINDOW_IPC = '1';
    announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, parent);
    return await pending;
  } finally { relay.disconnect(); }
}

async function managedWindows(context: TestContext, mode?: RoomMode) {
  const f = await ownerFixture(context, mode);
  const rooms = mode && await attachRooms(f, mode);
  const instance = 'host-a', token = randomUUID();
  let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const source = f.batch.wallpaper!.source;
  assert.equal(source.mode, 'host');
  let downloads = 0;
  const bytes = await readFile(new URL('../../../../desktop/src/renderer/assets/wallpapers/cindy-studio.webp', import.meta.url));
  source.cdn = () => 'https://assets.example.invalid';
  source.guardedFetch = async (url, init, check, approval, gate) => {
    await check();
    assert.equal(approval?.targetUrl, url);
    assert.equal(init.credentials, 'omit');
    gate!();
    downloads++;
    entered.resolve();
    await release.promise;
    return { response: new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } }),
      release: async () => undefined };
  };
  (await f.owners.beginStartup())({ ...f.input, batch: f.batch });
  const entries: HostIpcEntry[] = [preference, ensureImage].map(channel => ({
    ...entry, channel, params: [{ type: channel === preference ? 'json' : 'string' }],
  }));
  if (rooms) for (const channel of thirdOperations.chatRooms)
    entries.push({ ...entry, channel, params: [{ type: 'json' }] });
  const bindings = Object.fromEntries(entries.map(({ channel }) => [channel, async (args: readonly unknown[], req: HostIpcHandlerContext) => {
    assert.equal(runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => f.owners.capture(req)), null);
    const access = f.owners.capture(req)!;
    if (rooms && thirdOperations.chatRooms.includes(channel)) {
      const operation = access.operation('chatRooms', channel)!;
      return operation(channel.startsWith('maker:bot-group:') ? args : args[0]);
    }
    const value = await access.operation(channel === preference ? 'sessionTools' : 'wallpaper', channel)!(args);
    return value ?? null;
  }]));
  const ipcRoute = createHostIpcRoute({ entries, bindings, instanceId: instance,
    readOwnerStamp: f.readOwner, assertWritable: () => { assert.ok(!f.state.held); f.lease.assertCurrent(); } });
  const server = createHostServer({ instanceId: instance, token, ipcRoute, events: createEventHub(),
    nativeWindowPublicKey: await (rooms ? roomKey(instance) : pairedKey(instance)), readSessionOwnerStamp: f.readOwner,
    probe: async () => ({ pid: process.pid, runtime: { state: 'ready' } }),
    connectController(caller: string, send: () => boolean) {
      const disconnect = f.confirmations.connect(caller, send), register = disconnect.registerDocument;
      return Object.assign(disconnect, {
        registerDocument: (id: string, deliver: () => boolean) => {
          const stamp = f.readOwner();
          return stamp.dataOwnerId ? register(id, stamp, deliver) : null;
        },
      });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  f.t.after(() => {
    release.resolve();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  function resetGate() {
    entered = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
  }
  async function window(role: 'main' | 'secondary' | 'tool' | 'plugin') {
    const owner = f.readOwner();
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const received: number[] = [];
    const frame = { parent: null, isDestroyed: () => false, url: role === 'plugin' ? 'file:///plugin.html'
      : 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
      send(_channel: string, progress: { loaded: number }) { received.push(progress.loaded); } };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({ main: () => role === 'main' || role === 'plugin' ? win : null,
      fromSender: () => win, secondary: () => role === 'secondary', trusted: candidate => candidate === win,
      shell: address => address === 'file:///index.html' });
    const deliveries = new Map<string, number[]>();
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({ confirmations: true, wallpaperProgress: {
      owner: f.readOwner, connection: () => stream, onReady(port) {
        roles.ready({ ...port, subscribe(document, id, signal, receive) {
          const samples: number[] = [];
          deliveries.set(id, samples);
          return port.subscribe(document, id, signal, value => {
            samples.push(value.loaded);
            receive(value);
          });
        } });
      },
    }, onEvent: event => assert.notEqual(event.type, 'host_wallpaper_progress'), onError: ready.reject,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    onState: state => { if (state.status === 'connected') ready.resolve(); } });
    f.t.after(() => events.stop());
    await ready.promise;
    const born = Date.now(), ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
    const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    const post = async (channel: string, body: object, document = doc.id, connection = stream.id) => {
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'x-cindy-model-connection': connection, 'x-cindy-ipc-document': document, 'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entry) },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    const open = { operation: 'open', born, windowBinding: proof?.metadata };
    let ticket: string;
    return { received, deliveries, open, post, proof, doc, roles, stream, sender, frame, stopStream: () => events.stop(),
      room: (channel: string, payload: unknown) => post(channel, { args: [payload], documentTicket: ticket }),
      async start() {
        const result = await post(lifetime, open);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        ticket = result.body.result;
        return ticket;
      },
      renew: () => post(lifetime, { operation: 'renew', ticket, sent: Date.now() }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      write: () => post(preference, { args: [{ baseRepo: f.root, sourceBranch: 'branch-01' }], documentTicket: ticket }),
      ensure: (downloadId?: string) => post(ensureImage, { args: [scene], documentTicket: ticket, downloadId }),
      subscribe: () => proof!.subscribe(ensureImage, [scene])!.downloadId,
    };
  }
  return { ...f, rooms, instance, token, url, entries, window,
    get entered() { return entered; }, get release() { return release; }, resetGate,
    downloads: () => downloads, size: bytes.length };
}

test('managed windows register once in either order and route concurrent downloads independently', { timeout: 30000 }, async t => {
  const f = await managedWindows(t);
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  assert.equal(f.registered.size, 0);
  const ok = (r: { status: number; body: unknown }) => assert.equal(r.status, 200, JSON.stringify(r.body));
  ok(await a.write());
  const id = b.subscribe(), first = b.ensure(id);
  await Promise.race([f.entered.promise, first.then(r => assert.fail(JSON.stringify(r)))]);
  assert.equal(f.registered.get(a.doc.id), 'main');
  assert.equal(f.registered.get(b.doc.id), 'secondary');
  for (const response of await Promise.all([a.renew(), b.renew(), b.write()])) ok(response);
  const second = a.ensure(a.subscribe()), third = b.ensure(b.subscribe());
  void Promise.allSettled([first, second, third]);
  assert.equal(b.deliveries.size, 2);
  await t.waitFor(() => {
    assert.ok(a.received.length > 0);
    for (const events of b.deliveries.values()) assert.ok(events.length > 0);
  }, { timeout: 5000 });
  assert.notEqual((await b.ensure(id)).status, 200);
  assert.notEqual((await b.ensure()).status, 200);
  ok(await a.retire());
  const count = a.received.length;
  f.release.resolve();
  assert.notEqual((await second).status, 200);
  const results = await Promise.all([first, third]);
  for (const result of results) { ok(result); assert.ok(result.body.result); }
  await t.waitFor(() => {
    for (const events of b.deliveries.values()) assert.equal(events.at(-1), f.size);
  }, { timeout: 5000 });
  assert.equal(a.received.length, count);
  assert.equal(f.downloads(), 1);
  assert.equal(f.registered.size, 2);
  assert.match(await readFile(path.join(f.profile, 'new-maker-worktree-branch-preferences.json'), 'utf8'), /branch-01/);
});

test('managed windows reject altered endorsements, stale documents and non-session pages before writes', { timeout: 30000 }, async t => {
  const f = await managedWindows(t);
  const a = await f.window('main'), b = await f.window('secondary');
  const original = a.open.windowBinding!;
  assert.ok(original);
  const replacement = randomBytes(32).toString('base64url');
  assert.equal((await a.post(lifetime, { ...a.open, nativeWindowPublicKey: replacement,
    windowBinding: { ...original, proof: randomBytes(64).toString('base64url') } })).status, 403);
  for (const change of [{ windowRole: 'secondary' }, { proof: undefined }, { proof: b.open.windowBinding!.proof }]) {
    assert.equal((await a.post(lifetime, { ...a.open, windowBinding: { ...original, ...change } })).status, 403);
  }
  const ticket = await a.start();
  assert.notEqual((await a.post(lifetime, a.open)).status, 200);
  assert.notEqual((await b.post(lifetime, a.open, a.doc.id)).status, 200);
  assert.notEqual((await b.post(preference, { args: [{}], documentTicket: ticket }, a.doc.id)).status, 200);
  assert.notEqual((await a.post(lifetime, { operation: 'renew', ticket: randomUUID(), sent: Date.now() })).status, 200);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.post(lifetime, a.open)).status, 200);
  assert.notEqual((await a.write()).status, 200);
  for (const role of ['tool', 'plugin'] as const) {
    const page = await f.window(role);
    assert.equal(page.proof, undefined);
    await page.start();
    assert.notEqual((await page.write()).status, 200);
    assert.notEqual((await page.ensure(randomUUID())).status, 200);
  }
  assert.equal(f.registered.size, 0);
  assert.equal(f.downloads(), 0);
  await assert.rejects(readFile(path.join(f.profile, 'new-maker-worktree-branch-preferences.json')), { code: 'ENOENT' });
});

test('managed window registration rejects a second connection and preserves existing capabilities', async t => {
  const f = await ownerFixture(t);
  const life = new AbortController();
  const registration = { connection: Symbol(), document: randomUUID(), signal: life.signal, owner: f.readOwner() };
  const send = () => assert.fail('unexpected send');
  const captureRoom = () => assert.fail('unexpected read');
  const openProviderAction = async () => assert.fail('unexpected action');
  type ExtendedBinding = {
    role: 'main' | 'secondary';
    progress?(document: string, event: { loaded: number }, downloadId: string): void;
    send?: typeof send;
    captureRoom?: typeof captureRoom;
    openProviderAction?: typeof openProviderAction;
  };
  const register = createWave4WindowRegistrar<ExtendedBinding>((target, binding) => {
    assert.equal(binding.send, send);
    assert.equal(binding.captureRoom, captureRoom);
    assert.equal(binding.openProviderAction, openProviderAction);
    assert.equal(binding.progress, undefined);
    f.owners.registerSessionWindow(target, binding);
  }, () => ({ send, captureRoom, openProviderAction }));
  const endorsement = { windowRole: 'secondary' as const, connectionGeneration: 1 };
  register(registration, endorsement);
  assert.throws(() => register({ ...registration, connection: Symbol() }, endorsement));
  life.abort();
  assert.throws(() => register(registration, endorsement));
});

test('managed window keeps one registration across bindConfirmations and onRegistered for deletion receipt and progress', { timeout: 30000 }, async t => {
  const f = await managedWindows(t);
  await writeFile(path.join(f.root, 'endpoint.global.json'), JSON.stringify({ authApiBaseUrl: 'https://auth.invalid' }));
  const membership = { id: 'fixture', passportId: 'passport', kind: 'personal' as const, role: 'owner' as const,
    displayName: 'fixture', email: null, orgId: null, orgName: null };
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  const vault = emptyAuthAccountVault();
  writePassportSessionToVaultCore(vault, { realm: 'global', passportId: 'passport',
    accountRefreshToken: randomUUID(), memberships: [membership] });
  writeResourceSessionToVault(vault, pair, 'global', 'passport', { markActive: true });
  writeAuthAccountVaultToStore(f.disk, vault);
  f.disk.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', pair.refreshToken));
  const challengeId = randomUUID(), expiresAt = '2099-01-01T00:00:00.000Z';
  const pending = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt };
  f.batch.account!.authFetch = async url => {
    const route = new URL(url).pathname;
    if (route.endsWith('/challenge')) return { ok: true, status: 200, json: async () =>
      ({ challengeId, receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt }) };
    assert.ok(route.endsWith('/confirm'));
    return { ok: true, status: 200, json: async () => pending };
  };
  let commits = 0;
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { commitSignedOut() {
    ++commits;
    commitVolatileAppSession('signed-out');
  } });
  f.t.after(onAppSessionInvalidated(() => {
    void f.owners.retire();
    f.confirmations.retireDocuments();
  }));
  const secondary = await f.window('secondary');
  await secondary.start();
  const inFlight = secondary.ensure(secondary.subscribe());
  await Promise.race([f.entered.promise, inFlight.then(r => assert.fail(JSON.stringify(r)))]);
  await t.waitFor(() => {
    for (const events of secondary.deliveries.values()) assert.ok(events.length > 0);
  }, { timeout: 5000 });
  const documents = createHostDocumentRegistry();
  const disconnect = f.confirmations.connect('local-api:' + f.instance, () => true);
  f.t.after(disconnect);
  const owner = f.readOwner();
  const docId = randomUUID();
  const progressSent: Array<{ downloadId: string; loaded: number }> = [];
  let bindWindowCalls = 0;
  const deliver = Object.assign(() => true, {
    bindWindow(registration: { signal: AbortSignal }, active: () => boolean) {
      bindWindowCalls++;
      return Object.freeze({
        windowRole: 'main' as const,
        connectionGeneration: 1,
        sendWallpaperProgress(frame: { downloadId: string; progress: { loaded: number } }) {
          if (!active() || registration.signal.aborted) return false;
          progressSent.push({ downloadId: frame.downloadId, loaded: frame.progress.loaded });
          return true;
        },
      });
    },
  });
  const handle = disconnect.registerDocument(docId, owner, deliver)!;
  const identity = { instance: f.instance, document: docId, owner };
  const ticket = documents.control(identity, 'open', Date.now(), undefined, undefined);
  f.t.after(() => { documents.control(identity, 'retire', null, null, null); });
  function makeRequest(downloadId?: string) {
    const checks: Array<() => boolean> = [];
    const replies: Array<() => void> = [];
    const req: HostIpcHandlerContext & { readonly wallpaperDownloadId?: string } = {
      caller: 'local', callerDocument: docId, owner, nativeHostInstance: f.instance,
      ...(downloadId ? { wallpaperDownloadId: downloadId } : {}),
      signal: new AbortController().signal,
      assertCallerAuthorized() {},
      registerReplyCheck(check) { checks.push(check); },
      onReplyFinished(close) { replies.push(close); },
    };
    Object.freeze(req);
    documents.bind(req, identity, ticket, () => true, false, []);
    assert.ok(handle.bindAuthenticatedRequest(req));
    const access = f.owners.capture(req)!;
    return { access, valid: () => checks.length > 0 && checks.every(check => check()), finish: () => replies.splice(0).forEach(close => close()) };
  }
  const writeReq = makeRequest();
  const reg = writeReq.access.scope.registration;
  assert.equal(bindWindowCalls, 1);
  assert.equal(f.registered.get(docId), 'main');
  await writeReq.access.operation('sessionTools', preference)!({ baseRepo: f.root, sourceBranch: 'branch-01' });
  writeReq.finish();
  const dlId = randomUUID();
  const dlReq = makeRequest(dlId);
  assert.equal(dlReq.access.scope.registration, reg);
  assert.equal(bindWindowCalls, 1);
  const dlPromise = dlReq.access.operation('wallpaper', ensureImage)!([scene]);
  await t.waitFor(() => { assert.ok(progressSent.some(item => item.downloadId === dlId)); }, { timeout: 5000 });
  const challengeReq = makeRequest();
  assert.equal(challengeReq.access.scope.registration, reg);
  assert.partialDeepStrictEqual(
    await challengeReq.access.operation('accountMarket', 'auth:account-deletion:request-challenge')!([]),
    { success: true, value: { challengeId } },
  );
  challengeReq.finish();
  const confirmReq = makeRequest();
  assert.equal(confirmReq.access.scope.registration, reg);
  assert.equal(bindWindowCalls, 1);
  assert.deepEqual(
    await confirmReq.access.operation('accountMarket', 'auth:account-deletion:confirm')!([{ challengeId, code: '123456' }]),
    { success: true, value: pending },
  );
  assert.equal(commits, 1);
  assert.equal(reg.signal.aborted, true);
  assert.equal(confirmReq.valid(), true);
  const progressCountAfterSignOut = progressSent.length;
  const secondaryCountAfterSignOut = secondary.received.length;
  f.release.resolve();
  await assert.rejects(dlPromise);
  assert.notEqual((await inFlight).status, 200);
  assert.equal(progressSent.length, progressCountAfterSignOut);
  assert.equal(secondary.received.length, secondaryCountAfterSignOut);
  assert.notEqual((await secondary.write()).status, 200);
  handle.retire();
  assert.equal(confirmReq.valid(), false);
  confirmReq.finish();
  assert.equal(f.registered.size, 2);
});

test('managed window rotation rebuilds binding after connection advance and recovers across hold and owner switch', { timeout: 30000 }, async t => {
  const f = await managedWindows(t);
  const ownerView = () => {
    const stamp = f.readOwner();
    return { ...stamp, canEnterApp: !!stamp.dataOwnerId };
  };
  const win = await f.window('main');
  const proxy = createHostIpcProxy({
    instanceId: f.instance, token: f.token, baseUrl: f.url,
    modelConnection: () => win.stream,
    windows: win.roles,
    documentPolicy: createHostIpcDocumentPolicy(f.entries),
    readOwner: ownerView,
    applyAuthState() {},
  });
  const prefEntry = f.entries.find(e => e.channel === preference)!;
  const imgEntry = f.entries.find(e => e.channel === ensureImage)!;
  const caller = { id: win.doc.id, signal: win.doc.abort.signal };
  const firstDownload = proxy.invoke(imgEntry, [scene], caller);
  await Promise.race([f.entered.promise, firstDownload.then(() => assert.fail('download returned before release'))]);
  await t.waitFor(() => { assert.ok(win.received.length > 0); }, { timeout: 5000 });
  assert.equal(f.registered.get(win.doc.id), 'main');
  assert.equal(f.registered.size, 1);
  f.release.resolve();
  assert.ok(await firstDownload);
  await t.waitFor(() => { assert.equal(win.received.at(-1), f.size); }, { timeout: 5000 });
  const firstDownloads = [...win.deliveries.keys()];
  assert.equal(firstDownloads.length, 1);
  await rm(path.join(f.profile, 'cindy-media'), { recursive: true, force: true });
  f.resetGate();
  proxy.invalidate();
  const secondDownload = proxy.invoke(imgEntry, [scene], caller);
  await Promise.race([f.entered.promise, secondDownload.then(() => assert.fail('second download returned before release'))]);
  await t.waitFor(() => {
    assert.equal(win.deliveries.size, 2);
    const secondId = [...win.deliveries.keys()].find(id => id !== firstDownloads[0])!;
    assert.ok((win.deliveries.get(secondId)?.length ?? 0) > 0);
  }, { timeout: 5000 });
  f.release.resolve();
  assert.ok(await secondDownload);
  const secondId = [...win.deliveries.keys()].find(id => id !== firstDownloads[0])!;
  await t.waitFor(() => { assert.equal(win.deliveries.get(secondId)?.at(-1), f.size); }, { timeout: 5000 });
  assert.equal(f.registered.size, 1);
  assert.equal(f.downloads(), 2);
  f.state.held = true;
  f.state.generation++;
  await assert.rejects(proxy.invoke(prefEntry, [{ baseRepo: f.root, sourceBranch: 'branch-01' }], caller));
  await assert.rejects(readFile(path.join(f.profile, 'new-maker-worktree-branch-preferences.json')), { code: 'ENOENT' });
  f.state.held = false;
  await proxy.invoke(prefEntry, [{ baseRepo: f.root, sourceBranch: 'branch-01' }], caller);
  assert.match(await readFile(path.join(f.profile, 'new-maker-worktree-branch-preferences.json'), 'utf8'), /branch-01/);
  win.doc.abort.abort();
  proxy.retireDocument?.(win.doc.id);
  await assert.rejects(proxy.invoke(prefEntry, [{ baseRepo: f.root, sourceBranch: 'branch-02' }], caller));
  win.stopStream();
  configureHostOwner({ userDataDir: f.profile, ownerId: 'fixture' });
  f.confirmations.retireDocuments();
  f.registered.clear();
  (await f.owners.beginStartup())({ ...f.input, batch: f.batch });
  await rm(path.join(f.profile, 'cindy-media'), { recursive: true, force: true });
  f.resetGate();
  const rotated = await f.window('secondary');
  await rotated.start();
  const rotatedDownload = rotated.ensure(rotated.subscribe());
  await Promise.race([f.entered.promise, rotatedDownload.then(r => assert.fail(JSON.stringify(r)))]);
  await t.waitFor(() => { assert.ok(rotated.received.length > 0); }, { timeout: 5000 });
  assert.equal(f.registered.get(rotated.doc.id), 'secondary');
  f.release.resolve();
  const rotatedResult = await rotatedDownload;
  assert.equal(rotatedResult.status, 200, JSON.stringify(rotatedResult.body));
  assert.ok(rotatedResult.body.result);
  await t.waitFor(() => { assert.equal(rotated.received.at(-1), f.size); }, { timeout: 5000 });
});

const wave4Keys = {
  im: [
    'botImConnection:feishu-registration-begin', 'botImConnection:feishu-registration-cancel', 'botImConnection:list',
    'botImConnection:remove', 'botImConnection:set-discord-channel-access', 'discordBot:disconnect',
    'discordBot:reconnect', 'discordBot:set-config', 'feishuBot:clear',
    'imPersonalChannel:get', 'imPersonalChannel:set-companion', 'imPersonalChannel:set-project',
    'maker:hook-control:add-binding', 'maker:hook-control:add-project', 'maker:hook-control:remove-project', 'maker:hook-control:get',
    'maker:hook-control:provider-bind-revoke', 'maker:hook-control:rebind-team', 'maker:hook-control:revoke-team',
    'maker:hook-control:set-enabled', 'maker:hook-control:set-provider-companion', 'maker:hook-control:set-provider-default-workspace',
    'maker:hook-control:set-provider-enabled', 'telegramBot:disconnect', 'telegramBot:set-config',
    'telegramBot:set-online', 'botImConnection:add', 'botImConnection:adopt',
    'botImConnection:get-imessage-config', 'botImConnection:list-adoptable', 'botImConnection:list-discord-channels',
    'botImConnection:list-groups', 'botImConnection:set-group-activation', 'botImConnection:update-imessage-config', 'botImConnection:wecom-registration-begin',
    'botImConnection:wecom-registration-cancel', 'discordBot:check-session-auth', 'feishuBot:registration-begin',
    'feishuBot:registration-cancel', 'maker:hook-control:cancel-pending-bind', 'maker:hook-control:provider-bind-cancel',
    'maker:hook-control:provider-bind-confirm', 'maker:hook-control:provider-bind-select', 'maker:hook-control:provider-bind-start', 'maker:hook-control:provider-open-action',
    'maker:hook-control:telegram-groups-list', 'telegramBot:check-session-auth', 'telegramBot:list-groups',
  ],
  credentials: [
    'maker:llamacpp:files',
  ],
  records: [
    'maker:composer-draft:list', 'maker:composer-draft:mutate', 'local-db:history:query',
    'local-db:messages:updateContent', 'local-db:sessions:discard-unused', 'local-db:sessions:patch-meta',
    'local-db:sessions:project-archive', 'local-db:sessions:restore-if-archived',
  ],
  plugins: [
    'ghosts:library-overview',
  ],
  workerLifecycle: [
    'maker:set-extra-dirs', 'maker:session:disable-orca', 'maker:worker:dispatch-ui-assignment',
    'maker:schedule:generate-pre-run-hook',
  ],
  sessionHistory: [
    'maker:navigate-session-tree', 'maker:rewind:commit',
  ],
  deviceOps: [
    'cindy-files:open',
    'maker:android:prepare-adb', 'maker:android:set-adb-path', 'maker:android:set-default-device',
    'maker:android:status', 'task-export-directory:reset', 'setup-migration:dismiss',
    'setup-migration:sources', 'setup-migration:first-run-guide', 'setup-migration:preview',
  ],
} as const;

async function secondFixture(t: TestContext) {
  const f = await connected(t);
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const trace: string[] = [];
  const channel = {
    beforeWrite: async () => {}, beforeReply: async () => {}, connected: true,
    async control(data: { action: string }, guard: { assertWritable(): void; assertDelivery(): void }) {
      trace.push('entered:' + data.action);
      await channel.beforeWrite();
      guard.assertWritable();
      trace.push('committed:' + data.action);
      await channel.beforeReply();
      guard.assertDelivery();
      return { action: data.action };
    },
    listAdoptable: async () => ({ bots: [] }),
  };
  const services = { ...f.services, currentDeviceId: 'self', telegram: channel,
    currentGateway: () => null, inputQueue: { hasPendingQueuedWork: () => false, isTurnRunning: () => false },
    agentGraph: { maker: { getSession: () => null } },
  } as unknown as Parameters<typeof batchTwoSources>[0];
  const deny = (): never => assert.fail('unexpected external operation');
  const second = batchTwoSources(services, {
    current: () => f.state.current, credentials: f.disk, config: f.config, appPath: f.profile, plugins: () => null,
    auxiliary: { assertDispatchAllowed: deny } as unknown as Parameters<typeof batchTwoSources>[1]['auxiliary'],
    members: { getMaker: () => null, getOrca: () => null, persistSessionFields: deny, profileHoldReason: () => null },
    listCompanionDevices: async () => [],
  });
  second.android = { ...second.android, getPath: () => f.profile, outboundFetch: deny, async probe(_, args) {
    const stdout = args[0] === 'version' ? 'Android Debug Bridge version 1.0.41' : 'List of devices attached\nphone device transport_id:5\n';
    return { stdout, stdoutBuffer: Buffer.from(stdout), stderr: '', exitCode: 0 };
  } };
  second.captureDeviceAuthority = (id, access, authorize) => {
    if (id !== 'peer' || access !== 'read') return null;
    const check = () => { authorize(); assert.ok(channel.connected); };
    return { check, assertDeliveryCurrent: check };
  };
  second.outbound = deny;
  f.input.second = second;
  await f.start();
  const hold = () => { f.state.generation++; f.state.held = true; };
  return { ...f, second, channel, trace, hold };
}

test('batch two binds only the 74 named operations and preserves the original batch', async t => {
  const f = await secondFixture(t);
  const window = f.page('bindings');
  const access = window.captureWave4();
  const keys = new Set<string>();
  for (const area of Object.keys(wave4Keys) as Array<keyof typeof wave4Keys>) {
    for (const name of wave4Keys[area]) {
      assert.equal(typeof access.operation(area, name), 'function', name);
      assert.ok(!access.operation('wallpaper', name));
      keys.add(name);
    }
  }
  assert.equal(keys.size, 74);
  assert.ok(access.operation('accountMarket', 'auth:account-deletion:confirm'));
  for (const key of ['wechatBot:authorize', 'discordBot:list-channels', 'constructor', 'telegramBot:start'])
    assert.ok(!access.operation('im', key));
  await assert.rejects(access.operation('im', 'botImConnection:adopt')!({}));
  assert.deepEqual(await access.operation('im', 'botImConnection:list-adoptable')!([]), { bots: [] });
  assert.deepEqual(await access.operation('deviceOps', 'setup-migration:sources')!([]), []);
  assert.deepEqual(await access.operation('deviceOps', 'setup-migration:dismiss')!({ kind: 'checklist' }), { lastRun: null });
  await assert.rejects(access.operation('workerLifecycle', 'maker:set-extra-dirs')!([null, []]), /directory list/);
  await assert.rejects(access.operation('workerLifecycle', 'maker:session:disable-orca')!(['task']), /Orca unavailable/);
  await assert.rejects(access.operation('workerLifecycle', 'maker:worker:dispatch-ui-assignment')!([]), /Orca unavailable/);
  await assert.rejects(access.operation('sessionHistory', 'maker:rewind:commit')!([]), /sessionId/);
  await assert.rejects(access.operation('plugins', 'ghosts:library-overview')!(['missing']));
  await assert.rejects(access.operation('credentials', 'maker:llamacpp:files')!(['../invalid']));
  assert.partialDeepStrictEqual(await access.operation('workerLifecycle', 'maker:schedule:generate-pre-run-hook')!(
    { description: 'local', modelAgentDeviceId: 'other' }), { ok: false, reason: 'no_candidate' });
});

test('batch two serializes two windows, checks a waiting writer and keeps a committed receipt across hold', async t => {
  const f = await secondFixture(t);
  const first = f.page('first'), second = f.page('second');
  const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.channel.beforeReply = async () => { sent.resolve(); await release.promise; };
  const update = first.captureWave4().operation('im', 'telegramBot:set-online')!({ online: true });
  await sent.promise;
  const pending = assert.rejects(second.captureWave4().operation('im', 'telegramBot:disconnect')!([]));
  await Promise.resolve();
  f.hold();
  release.resolve();
  assert.deepEqual(await update, { action: 'online' });
  await pending;
  assert.deepEqual(f.trace, ['entered:online', 'committed:online']);
  assert.equal(first.valid(), true);
  first.retire();
  assert.equal(first.valid(), false);
});

test('batch two revokes a retiring writer before draining and does not start another account early', async t => {
  const f = await secondFixture(t);
  const sent = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.channel.beforeWrite = async () => { sent.resolve(); await release.promise; };
  const update = assert.rejects(f.page('writer').captureWave4().operation('im', 'telegramBot:disconnect')!([]));
  await sent.promise;
  const pending = assert.rejects(f.page('pending').captureWave4().operation('im', 'telegramBot:set-online')!({ online: true }));
  let ready = false;
  const starting = f.owners.beginStartup().then(start => { ready = true; start(f.input); });
  await Promise.resolve();
  assert.equal(ready, false);
  release.resolve();
  await Promise.all([update, pending, starting]);
  assert.deepEqual(f.trace, ['entered:remove']);
});

test('batch two binds the ADB discovery to the original document and drafts to the account', async t => {
  const f = await secondFixture(t);
  const a = f.page('A'), b = f.page('B');
  const file = path.join(f.profile, process.platform === 'win32' ? 'adb.exe' : 'adb');
  await writeFile(file, 'controlled', { mode: 0o755 });
  await a.captureWave4().operation('deviceOps', 'maker:android:set-adb-path')!({ adbPathOverride: file });
  assert.partialDeepStrictEqual(await a.captureWave4().operation('deviceOps', 'maker:android:status')!([]),
    { devices: [{ device_serial: 'phone' }] });
  await assert.rejects(b.captureWave4().operation('deviceOps', 'maker:android:set-default-device')!({ defaultDeviceSerial: null }), /Refresh/);
  await a.captureWave4().operation('deviceOps', 'maker:android:set-default-device')!({ defaultDeviceSerial: 'phone' });
  const events: string[] = [];
  f.t.after(subscribeHostComposerDraftChanges(e => events.push(e.op)));
  const edit = { op: 'setText', sessionKey: 'sess-original', text: 'original', baseRevision: 0, updatedAt: Date.now() };
  const change = () => a.captureWave4().operation('records', 'maker:composer-draft:mutate')!(edit);
  await Promise.all([change(), change()]);
  assert.deepEqual(events, ['setText']);
  assert.match(JSON.stringify(await b.captureWave4().operation('records', 'maker:composer-draft:list')!([])), /original/);
  const read = b.captureWave4().operation('records', 'maker:composer-draft:list')!;
  commitVolatileAppSession('cloud', 'successor', true);
  await assert.rejects(read([]));
  assert.equal(b.valid(), false);
});

test('batch two permits only E1 device history and guards member transactions and recycle', async t => {
  const f = await secondFixture(t);
  f.t.after(bindTaskRestoreRetention());
  const effects: string[] = [];
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { effects: {
    invalidateSubagents: id => effects.push('invalidate:' + id), linkedCleanup: () => undefined,
    titleWritten: id => effects.push('title:' + id), async closeShared(id, check) { check(); effects.push('close:' + id); },
    statusChanged(row, status, _preserve, check) { check(); effects.push(row.id + ':' + status); },
    async finish(id, status, _summary, _children, check) { check(); effects.push('finish:' + id + ':' + status); },
    async recycle(id, _resources, disposition, check) { check(); effects.push('recycle:' + id + ':' + disposition); },
  } });
  const insert = f.db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)");
  for (const id of ['s', 'unused', 'archive']) insert.run(id, id, f.root, f.root, Date.now(), Date.now());
  f.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES('m','s','m','user',?,?,?)")
    .run(JSON.stringify('needle'), '{"parentUuid":"p","autoReviewUserText":"private-marker"}', Date.now());
  const local = f.page('local');
  const query = 'local-db:history:query';
  const input = { tool: 'search_chat_history', args: { query: 'needle', context_radius: 1 } };
  await assert.rejects(local.captureWave4().operation('records', query)!(input));
  const checks: (() => boolean)[] = [];
  const req: HostIpcHandlerContext = { caller: 'local', owner: f.readOwner(), signal: new AbortController().signal,
    assertCallerAuthorized: () => assert.ok(f.state.current), registerReplyCheck: check => checks.push(check), onReplyFinished: done => f.t.after(done) };
  assert.equal(runDeviceLinkInvokeContext({ controllerDeviceId: 'other', channel: query }, () => f.owners.capture(req)), null);
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: query }, async () => {
    const access = f.owners.capture(req)!;
    assert.equal(access.operation('records', 'local-db:sessions:patch-meta'), null);
    const result = await access.operation('records', query)!(input);
    assert.match(JSON.stringify(result), /needle/);
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  });
  assert.ok(checks.length && checks.every(check => check()));
  f.channel.connected = false;
  assert.ok(checks.every(check => !check()));
  const apply = (key: string, ...args: unknown[]) => local.captureWave4().operation('records', 'local-db:' + key)!(args);
  await apply('messages:updateContent', 's', 'm', 'changed');
  await apply('sessions:patch-meta', 's', { title: 'updated' });
  await apply('sessions:discard-unused', 'unused');
  assert.equal(await apply('sessions:project-archive', { directory: f.root, action: 'archiveOnRemoval', operation: 'apply', sessionId: 'archive' }), 'updated');
  await apply('sessions:restore-if-archived', 'archive', { workingDir: f.root, workspaceKind: 'project', remoteHostId: null });
  assert.equal(f.db.prepare("SELECT title FROM sessions WHERE id='s'").pluck().get(), 'updated');
  assert.ok(effects.includes('recycle:archive:keep') && effects.includes('archive:active'));
  assert.ok(effects.includes('invalidate:s'));
  f.release();
  assert.equal(local.valid(), false);
});

test('batch two shares one teammate transport across windows without starting personal messaging', async t => {
  const f = await secondFixture(t);
  const unexpected = (): never => assert.fail('no external IM access');
  const routes = createHostFeishuCompanionRoutes({ root: ownerScopedUserDataPath(), captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!, maker: f.services.agentGraph!.maker, created: unexpected, patch: unexpected,
    cardHome: unexpected, canRun: unexpected, ensureCanonical: unexpected, primaryRoute: unexpected, check: unexpected });
  t.after(bindImRuntimePorts({ companionRoutes: routes.personal, translate: (key: string) => key } as unknown as Parameters<typeof bindImRuntimePorts>[0]));
  let built = 0;
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { regional: {
    runtime: {
      archiveLanes: unexpected, directDeliveryDirectory: unexpected, clearDirectDeliveries: unexpected,
      readWechatChannelSettings: unexpected, writeWechatBinding: unexpected, assertWritable: unexpected,
      onConnectionsChanged: unexpected, onWechatSettingsChanged: unexpected, updateRoutingIdentity: unexpected,
      log: { info: unexpected, warn: unexpected, error: unexpected },
    },
    get transports() {
      built++;
      return { media: unexpected, files: unexpected, reportDeliveryFailure: unexpected,
        personalFeishuIm: unexpected, wechat: unexpected, fetch: unexpected, socket: unexpected, stream: unexpected };
    },
    registration: { postForm: unexpected, getJson: unexpected, feishuStatus: unexpected, wecomStatus: unexpected },
    personal: { channel: { switchReplyTarget: unexpected, emitChanged: unexpected },
      get authDeps(): never { return unexpected(); }, pluginEngineName: unexpected, telegramContextId: unexpected, feishuRegistration: unexpected },
    adopt: unexpected,
  } });
  const a = f.page('team'), b = f.page('account');
  const first = a.captureWave4().teammate()!, other = b.captureWave4().teammate()!;
  assert.equal(built, 1);
  assert.ok('start' in first && typeof first.start === 'function');
  assert.ok('start' in other && typeof other.start === 'function');
  await Promise.all([first.start(), other.start()]);
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const running = first.runChange(async write => { entered.resolve(); await gate.promise; write(); });
  await entered.promise;
  const pending = b.captureWave4().operation('im', 'telegramBot:set-online')!({ online: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.trace, []);
  a.retire();
  gate.resolve();
  await assert.rejects(running);
  assert.deepEqual(await pending, { action: 'online' });
  assert.equal(built, 1);
  assert.equal(b.valid(), true);
});

test('batch two restricts provider actions to the original registered screen and rejects stale delivery', async t => {
  const f = await secondFixture(t);
  const manager = {};
  const settings = () => ({ manager });
  const official = { officialSettings: settings } as unknown as NonNullable<ReturnType<typeof f.input.im.official>>;
  f.input.im.official = () => official;
  await f.start();
  const a = f.page('opener'), b = f.page('other');
  const calls: string[] = [];
  f.owners.registerSessionWindow(a.captureWave4().scope.registration, {
    role: 'main', async openProviderAction(check, provider, action) { check(); calls.push(provider + ':' + action); return true; },
  });
  const action = 'maker:hook-control:provider-open-action';
  const payload = { provider: 'feishu', action: 'connect' };
  await assert.rejects(b.captureWave4().operation('im', action)!(payload));
  await assert.rejects(a.captureWave4().operation('im', action)!({ ...payload, action: 'raw' }));
  assert.deepEqual(await a.captureWave4().operation('im', action)!(payload), { ok: true });
  assert.deepEqual(calls, ['feishu:connect']);
  const invoke = a.captureWave4().operation('im', action)!;
  a.retire();
  await assert.rejects(invoke(payload));
  assert.equal(a.valid(), false);
  assert.deepEqual(calls, ['feishu:connect']);
});

test('batch two enforces partial record effects gating and protects core current and busy ports', async t => {
  const f = await secondFixture(t);
  type RegisteredEffects = NonNullable<Parameters<typeof f.owners.registerOwnerPorts>[2]['effects']>;
  const invalidated: string[] = [];
  const partialEffects: RegisteredEffects = {
    invalidateSubagents: id => { invalidated.push(id); },
  };
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, {
    effects: {
      ...partialEffects,
      current: () => null,
      busy: () => assert.fail('runtime extra busy must not override input.records.busy'),
    } as RegisteredEffects,
  });
  const now = Date.now();
  f.db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)")
    .run('partial-s', 'partial-s', f.root, f.root, now, now);
  f.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES('partial-m','partial-s','partial-m','user',?,'{\"parentUuid\":\"p\"}',?)")
    .run(JSON.stringify('before'), now);
  const local = f.page('partial');
  const apply = (key: string, ...args: unknown[]) => local.captureWave4().operation('records', 'local-db:' + key)!(args);
  await apply('messages:updateContent', 'partial-s', 'partial-m', 'after');
  assert.deepEqual(invalidated, ['partial-s']);
  await assert.rejects(apply('sessions:patch-meta', 'partial-s', { title: 'blocked' }), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(apply('sessions:discard-unused', 'partial-s'), { code: 'UNSUPPORTED_CAPABILITY' });

  let busyChecks = 0;
  f.second.records = { ...f.second.records, busy(id) { busyChecks++; return id === 'busy-s'; } };
  await f.start();
  const fullEffects: RegisteredEffects = {
    invalidateSubagents() {},
    linkedCleanup: () => undefined,
    titleWritten() {},
    async closeShared(_id, check) { check(); },
    statusChanged(_row, _status, _preserve, check) { check(); },
    async finish(_id, _status, _summary, _children, check) { check(); },
    async recycle(_id, _resources, _disposition, check) { check(); },
  };
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, {
    effects: {
      ...fullEffects,
      current: () => null,
      busy: () => false,
    } as RegisteredEffects,
  });
  f.db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)")
    .run('busy-s', 'busy-s', f.root, f.root, now, now);
  const full = f.page('full');
  const outcome = await full.captureWave4().operation('records', 'local-db:sessions:project-archive')!([
    { directory: f.root, action: 'archiveOnRemoval', operation: 'apply', sessionId: 'busy-s' },
  ]);
  assert.ok(busyChecks > 0);
  assert.notEqual(outcome, 'updated');
  assert.equal(f.db.prepare("SELECT status FROM sessions WHERE id='busy-s'").pluck().get(), 'active');
});

const thirdOperations = {
  maintenance: ['maker:memory:tidy-set-cadence', 'maker:memory:tidy-status', 'worktree:get-auto-cleanup-policy',
    'worktree:set-auto-cleanup-policy', 'maker:turn-change-set:apply'],
  records: ['cancel', 'list-original', 'open-original', 'relocate', 'scan', 'start', 'status'].map(name => 'local-db:session-import:' + name),
  chatRooms: [
    ...['continue', 'create', 'delete', 'plan-continue', 'plan-dismiss', 'plan-edit', 'plan-retry', 'plan-start',
      'set-members', 'stop', 'update'].map(name => 'maker:bot-group:' + name),
    ...['listThreads', 'previewInvite', 'reactors', 'reactors-page', 'readers', 'thread', 'followThread', 'reply', 'shareToMain']
      .map(name => 'maker:chat-server:' + name),
  ],
  plugins: ['plugin-publisher:start-installed', 'plugin-publisher:resolve-confirm',
    ...['prepare', 'submit', 'cancel-review', 'detail', 'list', 'mark-review-read', 'releases', 'review-updates', 'submission', 'discard']
      .map(name => 'plugin-contributions:' + name)],
  cloudSsh: ['maker:remote-ssh:cc-mgr-dismiss-pending-upgrade'],
  sessionTools: ['maker:help:ask', 'maker:issues:list-mine', 'worktree:checkout', 'worktree:sync-branch',
    ...['pending-imports', 'reconcile', 'remove-schedule', 'upsert-schedule'].map(name => 'maker:project-automation:' + name)],
};

async function thirdFixture(t: TestContext) {
  const f = await connected(t);
  const stamp = () => f.state.generation;
  const refusal = () => f.state.held ? 'held' : null;
  const hold = () => { f.state.held = true; f.state.generation++; };
  let scheduler: Scheduler | null = null;
  const getScheduler = () => scheduler;
  const deny = (): never => assert.fail('unexpected external service');
  const maintenance = createMaintenanceServices({
    current: () => f.lease, assertWritable: () => f.lease.assertCurrent(), holdGeneration: stamp,
    scheduler: { getSchedulerIfInitialized: getScheduler, createFromTemplate: deny },
    receiver: () => null, provisioning: () => null,
  });
  const services = Object.assign(f.services, {
    inputQueue: { profileHoldGeneration: stamp, profileHoldReason: refusal, isTurnRunning: () => false,
      isTurnRecovering: () => false, hasPendingQueuedWork: () => false },
    captureMaintenance: maintenance.capture, hostWriteRefusal: refusal, currentGateway: () => null,
    serverApi: async (route: string, options: { beforeHop(): void; beforeDispatch?(): void }) => {
      options.beforeHop();
      options.beforeDispatch?.();
      f.calls.push(route);
      if (route === '/v1/me') return { actor: { id: self } };
      if (route === '/v1/actors') return [];
      if (route === '/v1/invite-links/preview') return { groupId: room, name: 'Group', inviterName: 'Ann',
        expiresAt: null, reusable: true, joined: false };
      return deny();
    },
  });
  const self = randomUUID(), room = randomUUID();
  const connection = new AbortController();
  const signal = connection.signal;
  type Entry = NonNullable<ReturnType<NonNullable<Wave4OwnerSources['third']>['groupEntry']>>;
  const entry: Entry = {
    captureConnectionLifetime: () => ({ identity: signal, signal, assertCurrent: () => signal.throwIfAborted() }),
    readGroupDetail: async () => deny(),
    isHiddenGroup: () => false, hasChatWorkspace: () => false, upgradedRoom: async () => null,
    firstGroupPage: () => null, watchDepartures: () => () => undefined,
    nativeGroupCommands(grant) {
      return { assertReceipt: grant.checkReceipt, hasReceipt: () => true, async stopRound(id: unknown) {
        grant.check();
        assert.equal(id, room);
        f.calls.push('stop');
        f.state.afterCommit();
        return { ok: true };
      } } as ReturnType<Entry['nativeGroupCommands']>;
    },
  };
  await writeFile(path.join(f.root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', chatApiBaseUrl: 'https://chat.invalid', pluginApiBaseUrl: 'https://plugins.invalid',
  }));
  const third = batchThreeSources(services, {
    current: () => f.state.current, layout: { ...hostRuntimeLayout(), configDir: f.root }, plugins: () => null,
    groupEntry: () => entry, market: { catalog: deny }, refresh: deny, invalidate: deny, sessionCreated: deny,
    background: () => false, getScheduler, codexAuthInjection: () => null,
    idleMaintenance: () => ({ rescan() { f.calls.push('rescan'); f.state.afterCommit(); } }),
  });
  f.input.third = third;
  await f.start();
  const page = f.page('original');
  const other = f.page('second', 'secondary');
  let revision = 0;
  f.owners.registerSessionWindow(page.captureWave4().scope.registration, {
    role: 'main', send: deny,
    async captureRoom(ctx) {
      return { snapshot: undefined, run: execute => execute(), capture(request, id) {
        assert.equal(request, ctx);
        assert.equal(ctx.callerDocument, 'original');
        assert.ok(id === undefined || id === room);
        const before = revision;
        const check = () => assert.equal(revision, before, 'grant retired');
        return { revision: String(before), assertGrantCurrent: check, authority: {
          principal: 'fixture', requestId: randomUUID(), receiptLifetime: signal, assertReadable: check, assertWritable: check,
        } };
      } };
    },
  });
  async function startScheduler() {
    const client = getCurrentDbClientSnapshot()!.client;
    const storage = new DrizzleScheduleStorage(() => guardDrizzleWriteSession(client.drizzle, assertScheduleWriteAdmitted),
      deny, undefined, assertScheduleWriteAdmitted);
    scheduler = new Scheduler({ storage, runner: { fire: deny },
      assertMutationAdmitted: assertScheduleWriteAdmitted, noteMutationCommitted: noteScheduleMutationAccepted });
    await scheduler.start();
    f.t.after(async () => { await f.owners.retire(); await scheduler?.stop(); });
  }
  return { ...f, page, other, third, room, connection, hold, revokeRoom: () => revision++, startScheduler };
}

test('batch three binds fifty-three internal operations to their own areas and refuses stale calls', async t => {
  const f = await thirdFixture(t);
  const names = Object.values(thirdOperations).flat();
  assert.equal(new Set(names).size, 53);
  const bound = [];
  for (const area of Object.keys(thirdOperations) as Array<keyof typeof thirdOperations>) {
    const capture = f.page.captureWave4();
    for (const name of thirdOperations[area]) {
      const fn = capture.operation(area, name);
      assert.ok(fn, name);
      assert.ok(!capture.operation(area === 'plugins' ? 'records' : 'plugins', name));
      bound.push(fn);
    }
  }
  f.hold();
  f.state.held = false;
  for (const fn of bound) await assert.rejects(fn({}), /Original Host runtime unavailable/);
  assert.deepEqual(f.calls, []);
});

test('batch three persists one cleanup policy, delivers across hold and rejects revoked windows', async t => {
  const f = await thirdFixture(t);
  const update = () => f.page.captureWave4().operation('maintenance', 'worktree:set-auto-cleanup-policy')!;
  f.state.afterCommit = f.hold;
  assert.partialDeepStrictEqual(await update()({ idleDays: 7 }), { idleDays: 7 });
  const receipt = f.page.reply();
  assert.equal(receipt(), true);
  await assert.rejects(update()({ idleDays: 30 }));
  f.state.held = false;
  const read = () => f.other.captureWave4().operation('maintenance', 'worktree:get-auto-cleanup-policy')!;
  assert.partialDeepStrictEqual(await read()(undefined), { idleDays: 7 });
  assert.deepEqual(f.calls, ['rescan']);
  f.page.navigate();
  assert.equal(receipt(), false);
  const cadence = f.other.captureWave4().operation('maintenance', 'maker:memory:tidy-set-cadence')!;
  assert.partialDeepStrictEqual(await cadence('monthly'), { cadence: 'monthly' });
  const deliver = f.other.reply();
  assert.equal(deliver(), true);
  await f.release();
  assert.equal(deliver(), false);
});

test('batch three reads imports and pending automations only under the original database and scheduler', async t => {
  const f = await thirdFixture(t);
  const read = () => f.page.captureWave4().operation('records', 'local-db:session-import:status')!;
  assert.ok(await read()(undefined) == null);
  await f.startScheduler();
  const pending = () => f.other.captureWave4().operation('sessionTools', 'maker:project-automation:pending-imports')!;
  assert.deepEqual(await pending()(undefined), []);
  const stale = read();
  const scan = pending();
  f.other.disconnect();
  await assert.rejects(scan(undefined));
  commitVolatileAppSession('cloud', 'other', true);
  await assert.rejects(stale(undefined));
  assert.equal(f.page.valid(), false);
});

test('batch three checks the room on the original connection and keeps a committed stop receipt across hold', async t => {
  const f = await thirdFixture(t);
  const preview = 'maker:chat-server:previewInvite';
  const body = { link: 'T'.repeat(43) };
  await assert.rejects(f.other.captureWave4().operation('chatRooms', preview)!(body));
  assert.deepEqual(f.calls, []);
  const read = () => f.page.captureWave4().operation('chatRooms', preview)!(body);
  assert.partialDeepStrictEqual(await read(), { ok: true, name: 'Group', groupId: f.room });
  const deliver = f.page.reply();
  assert.equal(deliver(), true);
  f.revokeRoom();
  assert.equal(deliver(), false);
  f.state.afterCommit = f.hold;
  const stop = f.page.captureWave4().operation('chatRooms', 'maker:bot-group:stop')!;
  assert.partialDeepStrictEqual(await stop(f.room), { ok: true });
  const receipt = f.page.reply();
  assert.equal(receipt(), true);
  f.connection.abort();
  assert.equal(receipt(), false);
  assert.deepEqual(f.calls, ['/v1/me', '/v1/actors', '/v1/invite-links/preview', 'stop']);
});

test('batch three isolates publisher confirmations and drains the original connection before another startup', async t => {
  const f = await thirdFixture(t);
  const key = 'plugin-publisher:resolve-confirm';
  const answer = { requestId: randomUUID(), confirmed: true };
  await assert.rejects(f.other.captureWave4().operation('plugins', key)!(answer));
  assert.deepEqual(await f.page.captureWave4().operation('plugins', key)!(answer), { handled: false });
  await assert.rejects(f.page.captureWave4().operation('plugins', 'plugin-contributions:discard')!(randomUUID()));
  const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.third.imports.sources = [{ ...geminiAdapter, async list(ctx) {
    entered.resolve();
    await wait.promise;
    return geminiAdapter.list(ctx);
  } }];
  const scan = f.page.captureWave4().operation('records', 'local-db:session-import:scan')!;
  const scanning = scan({ force: true });
  await Promise.race([entered.promise, scanning.then(() => assert.fail('scan skipped'))]);
  const work = assert.rejects(scanning);
  let restarted = false;
  const next = f.owners.beginStartup().then(() => { restarted = true; });
  try { await Promise.resolve(); assert.equal(restarted, false); }
  finally { wait.resolve(); }
  await Promise.all([work, next]);
  assert.equal(restarted, true);
});

test('batch three calls the original help model once per step and rejects a late response after navigation', async t => {
  const f = await thirdFixture(t);
  const { chain } = createHostAuxiliaryModelChain({ userDataDir: f.profile });
  Object.assign(f.services.agentGraph!.maker, {
    listAvailableAgents: () => ['pi'], getAgentAuthState: async () => ({ authenticated: true }),
  });
  Object.assign(f.services.agentGraph!, {
    autoReview: {
      chain, isOneShotRouteDisabled: async () => false,
      oneShot: {
        agentSupportsOneShot: () => true,
        async requestUtilityText(_maker: unknown, _prompt: string, options: OneShotOptions) {
          assert.ok(await options.beforeDispatch?.());
          const text = options.maxTokens === 30 ? 'appearance' : 'answer';
          f.calls.push(text);
          if (text === 'answer') f.state.afterCommit();
          return { ok: true, text };
        },
      },
    },
  });
  const ask = () => f.page.captureWave4().operation('sessionTools', 'maker:help:ask')!({
    messages: [{ role: 'user', content: 'How can I change the theme?' }],
  });
  f.state.afterCommit = f.hold;
  assert.deepEqual(await ask(), { kind: 'ai', answer: 'answer' });
  assert.deepEqual(f.calls, ['appearance', 'answer']);
  assert.ok(f.page.valid());
  f.state.held = false;
  f.state.afterCommit = f.page.navigate;
  await assert.rejects(ask());
  assert.equal(f.page.valid(), false);
});
async function attachRooms(f: Awaited<ReturnType<typeof ownerFixture>>, mode: RoomMode) {
  const self = randomUUID(), groupId = randomUUID(), rootId = randomUUID(), planId = randomUUID();
  const issuer = 'https://auth.invalid';
  const person = { id: self, externalId: `${issuer}#fixture`, kind: 'human', name: 'Human' };
  const bots = ['one', 'two'].map(externalId => ({ id: randomUUID(), kind: 'bot', name: externalId, externalId, homeDeviceId: 'away' }));
  const actors = [person, ...bots];
  const members = actors.map(actor => ({ ...actor, ownerActorId: self, state: 'joined', guestAccess: 'none',
    accessRevision: 1, role: actor === person ? 'owner' : 'member' }));
  const room = { id: groupId, kind: 'group', name: 'Group', state: 'joined', revision: 1, archived: false };
  const plan = { id: planId, creator_id: self, kind: 'work', status: 'proposed', revision: 1, source_message_id: rootId,
    steps: bots.map(({ id }, position) => ({ position, botId: id, status: 'pending' })) };
  const root = { id: rootId, conversationId: groupId, authorId: self, author: person, origin: 'user',
    threadRootId: null as string | null, seq: '1', revision: 1, createdAt: new Date().toISOString(),
    content: [{ type: 'text', text: 'Topic' }] };
  const messages = [root, { ...root, id: randomUUID(), threadRootId: rootId, seq: '14' }];
  const base = '/conversations/' + groupId;
  const writes: Array<Record<string, unknown>> = [];
  const changes: string[] = [];
  const deny = (): never => assert.fail('unexpected external operation');
  const hooks: { before?(): void; after?(): void | Promise<void>; snapshot?(): void | Promise<void> } = {};
  const dispatch = (route: string, body: Record<string, unknown>) => {
    f.calls.push(route);
    if (route === '/me') return { actor: person, deviceId: 'device', capabilities: { companionHome: true,
      workAvailabilityVersion: 1, workNotificationsVersion: 1, independentReplies: 1, groupDiscussionParity: 1,
      groupThreadIndex: 1, messageReaders: 1 } };
    if (route === '/actors') return actors;
    if (route === '/executions/availability') return { items: [] };
    if (route === '/invite-links/preview') return { groupId, name: 'Group', inviterName: 'Ann',
      expiresAt: null, reusable: true, joined: false };
    if (route === base + '/snapshot') return structuredClone({ room, members, messages, cursor: '1',
      reads: [{ thread_key: rootId, read_seq: '11', following: true }] });
    if (route === base + '/members') return members;
    if (route.startsWith(base + '/threads?')) return { threads: [{ replyCount: 1, lastReplySeq: '14',
      lastReplyAt: root.createdAt, following: true, participated: true, unread: { count: 1, mentioned: false, latestSeq: '14' },
      root, latestReply: messages[1], recentResponders: [] }], hasMore: false };
    if (route.startsWith(base + '/messages?')) return messages.slice(1).reverse();
    if (route.endsWith('/readers')) return { messageId: rootId, eligibleCount: 1, readCount: 1, listed: true,
      readers: [{ actorId: self, readAt: root.createdAt }] };
    if (route.includes('/reactions?')) return [{ actor_id: self }];
    if (route.startsWith(base + '/messages/')) return messages.find(m => route === base + '/messages/' + m.id);
    if (route === base + '/executions') return [];
    if (route === base + '/plans/' + planId) {
      assert.equal(body.expectedRevision, plan.revision++);
      return plan;
    }
    if (route.startsWith(base + '/plans')) return [structuredClone(plan)];
    if (route === base + '/read') return { following: body.following, readSeq: body.readSeq };
    if (route === base + '/messages') {
      const id = randomUUID();
      messages.push({ ...root, id, content: body.content as typeof root.content, threadRootId: body.threadRootId ? rootId : null });
      return { id };
    }
    throw Error('Unexpected route ' + route);
  };
  type ServerApi = Parameters<typeof createHostGroupChatRequest>[0]['serverApi'];
  const serverApi: ServerApi = async <T>(url: string, options: Parameters<ServerApi>[1]) => {
    await options.prepareHop?.();
    assert.equal(typeof options.baseUrl, 'string');
    options.beforeHop?.(String(options.baseUrl));
    const route = url.slice(3);
    const mutation = options.method !== 'GET' && route.startsWith('/conversations');
    if (mutation) hooks.before?.();
    options.beforeDispatch?.();
    const body = options.body as Record<string, unknown>;
    const value = dispatch(route, body);
    if (mutation) { writes.push(body); await hooks.after?.(); }
    if (route.endsWith('/snapshot')) await hooks.snapshot?.();
    return value as T;
  };
  let ws: WebSocket;
  const entry = () => f.roomPorts.entry;
  if (mode === 'cloud') {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    f.t.after(async () => {
      entry()?.dispose();
      for (const client of server.clients) client.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const subscribed = Promise.withResolvers<void>();
    server.on('connection', peer => peer.on('message', bytes => {
      const { type } = JSON.parse(bytes.toString());
      if (type === 'auth') peer.send(JSON.stringify({ type: 'ready', actorId: self }));
      if (type === 'subscribe') subscribed.resolve();
    }));
    const endpoint = () => 'http://127.0.0.1:' + address.port;
    const send = createHostGroupChatRequest({ endpoint, serverApi });
    f.roomPorts.entry = createHostGroupEntry({
      translate: key => key,
      endpoint, token: () => tokenFor(issuer, 'fixture'), openSocket: async url => ws = new WebSocket(url),
      changed: id => changes.push(id), profileHeld: () => f.state.held, profileHoldGeneration: () => f.state.generation,
      captureAccess: deny, request: (...args) => send(endpoint(), ...args),
      execution: { deviceId: () => 'device', log: error => subscribed.reject(error),
        bind: scope => bindHostGroupExecutionRuntime(scope, {
          input: { dispatchGroup: deny, isGroupInputLive: deny, stopGroupInput: deny, closeRuntime: deny },
          authority: createHostGroupToolAuthority(key => key), maker: () => null, companionCanClaim: () => false,
          readPrimaryRoute: deny, openDefaults: deny, readLocalActivity: deny, pendingInteraction: deny,
          worktree: createHostWorktreeLifecycle(f.profile), sessionCreated: deny, sessionPatched: deny,
          decidePlan: deny, translate: key => key, log: { warn: deny },
        }),
      },
    });
    entry()!.refreshExecution();
    await subscribed.promise;
    assert.equal(entry()!.executionReady(), true);
  }
  await writeFile(path.join(f.root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', chatApiBaseUrl: 'https://chat.invalid', pluginApiBaseUrl: 'https://plugins.invalid',
  }));
  const refusal = () => f.state.held ? 'held' : null;
  const services = Object.assign(f.services, {
    inputQueue: { profileHoldGeneration: () => f.state.generation, profileHoldReason: refusal,
      isTurnRunning: () => false, isTurnRecovering: () => false },
    captureMaintenance: deny, hostWriteRefusal: refusal, currentGateway: () => null, serverApi,
  });
  f.input.third = batchThreeSources(services, {
    current: () => f.state.current, layout: { ...hostRuntimeLayout(), configDir: f.root }, plugins: () => null,
    groupEntry: entry, market: { catalog: deny }, refresh: deny, invalidate: deny, sessionCreated: deny,
    background: () => false, getScheduler: () => null, codexAuthInjection: () => null, idleMaintenance: () => null,
  });
  f.calls.length = 0;
  return { groupId, rootId, planId, hooks, writes, releaseLease: f.release,
    hold() { f.state.held = true; f.state.generation++; entry()?.stopExecution(); },
    revoke() { ws.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '2',
      changes: [{ type: 'membership.changed', entityId: groupId, data: { actorId: self, state: 'removed' } }] })); },
    async disconnect() { const closed = once(ws, 'close'); ws.terminate(); await closed; },
  };
}

test('room wiring runs fourteen cloud operations on two endorsed streams', async t => {
  const f = await managedWindows(t, 'cloud');
  const { groupId, rootId, planId, writes } = f.rooms!;
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  const topic = { groupId, rootId };
  const seen = new Set<string>();
  async function invoke(page: typeof a, name: string, payload: object) {
    const channel = (name.startsWith('plan-') ? 'maker:bot-group:' : 'maker:chat-server:') + name;
    const result = await page.room(channel, payload);
    assert.equal(result.status, 200, name + JSON.stringify(result.body));
    assert.equal(result.body.result.ok, true, name + JSON.stringify(result.body));
    seen.add(channel);
    return result.body.result;
  }
  const [list, preview] = await Promise.all([invoke(a, 'listThreads', { groupId }), invoke(b, 'previewInvite', { link: 'T'.repeat(43) })]);
  assert.equal(list.threads[0].rootId, rootId);
  assert.equal(preview.groupId, groupId);
  await invoke(a, 'readers', { groupId, messageId: rootId });
  await invoke(b, 'reactors', { groupId, messageId: rootId, emoji: '👍' });
  await invoke(b, 'reactors-page', { groupId, messageId: rootId, emoji: '👍' });
  await invoke(a, 'thread', { ...topic, markRead: false });
  assert.equal(writes.length, 0);
  assert.equal((await invoke(b, 'thread', { ...topic, markRead: true })).readBefore, 11);
  assert.equal(writes[0].readSeq, '14');
  await invoke(a, 'thread', { ...topic, markRead: true, before: 20 });
  assert.equal(writes.length, 1);
  await invoke(a, 'followThread', { ...topic, following: true });
  const reply = { ...topic, clientId: randomUUID(), text: 'reply', mentions: { all: false, botIds: [] } };
  const { messageId } = await invoke(b, 'reply', reply);
  assert.ok(messageId);
  assert.equal((await invoke(b, 'reply', reply)).messageId, messageId);
  assert.equal(writes.length, 3);
  await invoke(a, 'shareToMain', { groupId, messageId });
  for (const action of ['start', 'continue', 'retry', 'edit', 'dismiss'])
    await invoke(b, 'plan-' + action, { groupId, planId, ...(action === 'edit' ? { action: 'remove', position: 1 } : {}) });
  assert.deepEqual(writes.slice(4).map(w => w.action), ['start', 'continue', 'retry', 'remove', 'dismiss']);
  assert.equal(seen.size, 14);
  assert.equal(f.registered.get(a.doc.id), 'main');
  assert.equal(f.registered.get(b.doc.id), 'secondary');
  assert.equal(f.registered.size, 2);
});

const follow = 'maker:chat-server:followThread';
test('room wiring refuses a foreign ticket, a missing stream, an altered role and a retired window', async t => {
  const f = await managedWindows(t, 'cloud');
  const { groupId, rootId, writes } = f.rooms!;
  const input = { groupId, rootId, following: true };
  const a = await f.window('main'), b = await f.window('secondary');
  assert.equal((await a.post(lifetime, { ...a.open,
    windowBinding: { ...a.open.windowBinding, windowRole: 'secondary' } })).status, 403);
  const ticket = await a.start();
  await b.start();
  const body = { args: [input], documentTicket: ticket };
  assert.equal((await b.post(follow, body, a.doc.id)).status, 403);
  assert.equal((await a.post(follow, body, a.doc.id, randomUUID())).status, 403);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.room(follow, input)).status, 200);
  assert.equal(writes.length, 0);
  assert.equal((await b.room(follow, input)).status, 200);
  assert.equal(writes.length, 1);
});

test('room wiring holds the thread cursor and refuses dispatch on an intervening raw change', async t => {
  const f = await managedWindows(t, 'cloud');
  const { groupId, rootId, hooks, writes, revoke, hold } = f.rooms!;
  const a = await f.window('main');
  await a.start();
  hooks.snapshot = revoke;
  assert.notEqual((await a.room(follow, { groupId, rootId, following: true })).status, 200);
  assert.deepEqual(f.calls, ['/me', '/conversations/' + groupId + '/snapshot']);
  delete hooks.snapshot;
  hooks.before = revoke;
  assert.notEqual((await a.room(follow, { groupId, rootId, following: true })).status, 200);
  hooks.before = hold;
  assert.notEqual((await a.room('maker:chat-server:thread', { groupId, rootId, markRead: true })).status, 200);
  assert.ok(f.state.held);
  assert.equal(writes.length, 0);
});

test('room wiring fails closed for six local commands without a local writer', async t => {
  const f = await managedWindows(t, 'local');
  const a = await f.window('main');
  await a.start();
  const { groupId, writes } = f.rooms!;
  for (const action of ['create', 'update', 'set-members', 'delete', 'continue', 'stop']) {
    const payload = ['create', 'update', 'set-members'].includes(action) ? { groupId, name: 'Group', botIds: ['one', 'two'] } : groupId;
    const refused = await a.room('maker:bot-group:' + action, payload);
    assert.deepEqual([refused.status, refused.body.error?.code], [500, 'INTERNAL']);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(writes.length, 0);
});

for (const change of ['hold', 'room', 'database', 'account', 'lease', 'connection', 'window'] as const)
  test('room wiring checks the committed receipt across ' + change, async t => {
    const f = await managedWindows(t, 'cloud');
    const a = await f.window('main');
    await a.start();
    const { groupId, rootId, hooks, writes, revoke, releaseLease, hold, disconnect } = f.rooms!;
    hooks.after = async () => {
      switch (change) {
        case 'hold': return hold();
        case 'room': return revoke();
        case 'database': return setCurrentDbClient(getCurrentDbClientSnapshot()!.client, 'fixture');
        case 'account': return configureHostOwner({ userDataDir: f.profile, ownerId: 'another' });
        case 'lease': return releaseLease();
        case 'connection': return disconnect();
        case 'window': assert.equal((await a.retire()).status, 200);
      }
    };
    const result = await a.room(follow, { groupId, rootId, following: true });
    assert.equal(writes.length, 1);
    if (change === 'hold') {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.result.ok, true);
    } else {
      assert.notEqual(result.status, 200);
      assert.equal(result.body.result, undefined);
    }
  });

test('closing batch three runs every step once and drains the rest when one throws or rejects', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const traffic = new Promise<void>(resolve => { release = resolve; });
  const first = new Error('maintenance retire failed');
  let settled = false;
  const closing = settleCloseSteps([
    () => { calls.push('maintenance'); throw first; },
    () => { calls.push('publisher'); throw new Error('publisher retire failed'); },
    () => { calls.push('project'); },
    async () => { calls.push('imports'); throw new Error('imports drain failed'); },
    async () => { calls.push('plugin'); },
    () => { calls.push('traffic'); return traffic; },
  ]).finally(() => { settled = true; });
  assert.deepEqual(calls, ['maintenance', 'publisher', 'project', 'imports', 'plugin', 'traffic']);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  release();
  await assert.rejects(closing, error => error === first);
  assert.deepEqual(calls, ['maintenance', 'publisher', 'project', 'imports', 'plugin', 'traffic']);
});

async function runSharedTaskRetirementScenario(t: TestContext, bindRegional: boolean) {
  const f = await secondFixture(t);
  const unexpected = (): never => assert.fail('unexpected external access');
  const routes = createHostFeishuCompanionRoutes({
    root: ownerScopedUserDataPath(), captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!, maker: f.services.agentGraph!.maker, created: unexpected, patch: unexpected,
    cardHome: unexpected, canRun: unexpected, ensureCanonical: unexpected, primaryRoute: unexpected, check: unexpected,
  });
  t.after(bindImRuntimePorts({
    companionRoutes: routes.personal, translate: (key: string) => key,
  } as unknown as Parameters<typeof bindImRuntimePorts>[0]));
  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile, preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  const counters = { binds: 0, unbinds: 0, closes: 0, drainRegistrations: 0, linkEpoch: 1 };
  const crossAccount = {
    getConnectionEpoch: () => counters.linkEpoch,
    getStatus: () => 'online',
    getSelfDeviceId: () => 'host-self',
    hasServerCapability: (cap: string) => cap === SHARED_TASK_CAPABILITY,
  };
  const transport = {
    links: { crossAccountConnection: () => crossAccount, closeLink() {} } as never,
    dispatch: {
      captureInboundController: () => () => true,
      purgeRevokedController() {},
      forgetControllerInvokeState() {},
    },
    settings,
    getHello: () => ({
      platform: process.platform, deviceName: 'Host', appVersion: '1.0.0',
      remoteControlEnabled: true, remoteDesktopEnabled: false, busy: false,
      capabilities: [SHARED_TASK_CAPABILITY],
    }),
    deviceId: () => 'host-self',
    generation: () => counters.linkEpoch,
    hasCapability: (cap: string) => cap === SHARED_TASK_CAPABILITY,
    isOnline: () => true,
    closeConnection() { counters.closes++; },
    assertCurrent() { if (!f.state.current) throw new Error('Host account changed'); },
    bindSharedTaskHandler: () => {
      counters.binds++;
      return () => { counters.unbinds++; };
    },
  };
  f.second.taskSharing = {
    sharedTasks: {
      deviceId: () => 'host-self',
      realm: () => 'global',
      credentials: () => ({
        encrypt: value => `enc:${Buffer.from(value, 'utf8').toString('base64url')}`,
        decrypt: value => Buffer.from(value.slice(4), 'base64url').toString('utf8'),
      }),
      network: {
        selection: () => ({
          subject: f.readOwner().dataOwnerId,
          realm: 'global',
          app: 'cindy',
          serverRoot: 'https://fixture.invalid',
          authApiBaseUrl: 'https://auth.invalid',
          encryptedActive: false,
          allowLegacy: true,
          service: null,
        }),
        displayName: () => 'Fixture',
        member: unexpected,
        serverApi: (async (route: string, opts: { method?: string; beforeDispatch?: () => void }) => {
          opts.beforeDispatch?.();
          if (route === '/api/device-link/shared-tasks' && (!opts.method || opts.method === 'GET')) {
            return { sharedTasks: [] };
          }
          return unexpected();
        }) as never,
        outboundFetch: unexpected,
        openSocket: unexpected,
      },
      transport: () => transport,
      queue: () => undefined,
      interaction: () => undefined,
      changed() {},
      refreshFailed: unexpected,
    },
  };
  const lockFile = path.join(f.profile, 'device-link-ownership-fixture.lock.db');
  const isAccountLockFree = () => {
    const probe = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
    if (!probe.tryAcquire()) return false;
    probe.release();
    return true;
  };
  const termLife = new AbortController();
  const term = {
    signal: termLife.signal,
    assertCurrent() { termLife.signal.throwIfAborted(); },
    assertDeliveryCurrent() { termLife.signal.throwIfAborted(); },
    onDrain() { counters.drainRegistrations++; },
  };
  const regional = {
    ...(bindRegional ? { captureTerm: () => term } : {}),
    runtime: {
      archiveLanes: unexpected, directDeliveryDirectory: unexpected, clearDirectDeliveries: unexpected,
      readWechatChannelSettings: unexpected, writeWechatBinding: unexpected, assertWritable: unexpected,
      onConnectionsChanged: unexpected, onWechatSettingsChanged: unexpected, updateRoutingIdentity: unexpected,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    transports: {
      media: unexpected, files: unexpected, reportDeliveryFailure: unexpected,
      personalFeishuIm: unexpected, wechat: unexpected, fetch: unexpected, socket: unexpected, stream: unexpected,
    },
    registration: { postForm: unexpected, getJson: unexpected, feishuStatus: unexpected, wecomStatus: unexpected },
    personal: {
      channel: { switchReplyTarget: unexpected, emitChanged: unexpected },
      get authDeps(): never { return unexpected(); },
      pluginEngineName: unexpected, telegramContextId: unexpected, feishuRegistration: unexpected,
    },
    adopt: unexpected,
  };
  f.owners.registerOwnerPorts(f.readOwner(), f.lease, { regional });
  const firstWindow = f.page('sharing-first');
  const teammate = firstWindow.captureWave4().teammate();
  assert.ok(teammate);
  assert.ok('start' in teammate && typeof teammate.start === 'function');
  await teammate.start();
  assert.equal(counters.drainRegistrations, bindRegional ? 1 : 0);

  const initialList = await firstWindow.captureWave4().operation('taskSharing', 'shared-task:account')!({ action: 'list' });
  assert.deepEqual(initialList, []);
  assert.equal(counters.binds, 1);
  assert.equal(counters.closes, 0);
  assert.equal(counters.unbinds, 0);
  assert.equal(isAccountLockFree(), false);

  const enteredQueue = Promise.withResolvers<void>();
  const releaseQueue = Promise.withResolvers<void>();
  f.channel.beforeWrite = async () => { enteredQueue.resolve(); await releaseQueue.promise; };
  const queuedOp = assert.rejects(firstWindow.captureWave4().operation('im', 'telegramBot:set-online')!({ online: true }));
  await enteredQueue.promise;
  let retired = false;
  const retiring = f.owners.retire().then(() => { retired = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(retired, false);
  } finally {
    f.channel.beforeWrite = async () => {};
    releaseQueue.resolve();
  }
  await Promise.all([queuedOp, retiring]);
  assert.equal(retired, true);
  assert.equal(counters.closes, 1);
  assert.equal(counters.unbinds, 1);
  assert.equal(isAccountLockFree(), true);

  configureHostOwner({ userDataDir: f.profile, ownerId: 'fixture' });
  await f.start();
  const reloginWindow = f.page('sharing-relogin');
  const reloginList = await reloginWindow.captureWave4().operation('taskSharing', 'shared-task:account')!({ action: 'list' });
  assert.deepEqual(reloginList, []);
  assert.equal(counters.binds, 2);
  assert.equal(isAccountLockFree(), false);

  await f.owners.retire();
  assert.equal(counters.closes, 2);
  assert.equal(counters.unbinds, 2);
  assert.equal(isAccountLockFree(), true);
}

test('batch two closes shared tasks and releases the account lock on retirement when regional IM is bound', async t => {
  await runSharedTaskRetirementScenario(t, true);
});

test('batch two closes shared tasks and releases the account lock on retirement without regional IM binding', async t => {
  await runSharedTaskRetirementScenario(t, false);
});
