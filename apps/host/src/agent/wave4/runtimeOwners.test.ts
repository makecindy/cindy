import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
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
  const confirmations = createHostConfirmations({ current: () => state.current });
  t.after(confirmations.close);
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const assembly = hostAssemblySources({ profileDir: profile, admission: occupancy.admission, taskWriteAdmission: authority,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, inputQueue: {}, profileHolds: {},
    hostLog: { warn() {} }, ownerBoundary: {}, interactionBroker: {} } as never);
  const readOwner = getActiveDataOwnerPushStamp;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: assembly.profileDir!, instanceId: 'host-a', admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
    maker: () => null, orca: () => null,
  });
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
  return { t, owners, input, config, state, confirmations, readOwner };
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
