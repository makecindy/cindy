import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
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
import { batchOneSources, batchAccount, createSessionControlAdmission } from '../../assembly/wiring/services.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from './runtimeOwners.js';

const entry: HostIpcEntry = { channel: 'fixture:rotate', contractVersion: 1, documentScope: 'connection',
  nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [], result: { type: 'json' } };

async function ownerFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const delayTrace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delayTrace?.first.splice(0);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'host-runtime-owners-')));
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
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const config = createHostProviderConfig({ profileDir: profile, ownerId: 'fixture', openExternal: async () => assert.fail(),
    credentials: { ...disk, write(key, value, check) { disk.write(key, value, check); state.writes++; } } });
  t.after(config.close);
  const writer = config.builtinApiKeyWriter('fixture');
  const model = createHostModelAccess({
    ownerId: 'fixture', region: 'global', readKey: () => config.builtinStore.get('xd'),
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
  const original = createHostConfirmations({ current: () => state.current });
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
    profileDir: profile, layout: { ...layout, configDir: root }, runtime: { owner: 'fixture' },
    admission: occupancy.admission, taskWriteAdmission: authority, inputQueue: {}, eventHub: events,
    agentGraph: { maker: { refreshAgentLocalModels: () => assert.fail() } },
    listProviders: async () => { calls.push('list'); return { providers: [] }; },
    get account() { return { authenticated: !!readOwner().dataOwnerId, realm: 'global' }; },
    currentSessionToken: randomUUID(), accountUser: { id: 'fixture', passportId: 'passport' }, hostLog: { warn: (msg: string) => context.diagnostic(msg) },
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
  return { t, owners, input, config, state, confirmations, readOwner, root, profile, batch, disk, db: opened.db, calls, lease: occupancy.admission, release: occupancy.release };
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
