import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createRegionalClientGate } from '../../../desktop/src/main/im/regionalClientHandoff.js';
import { createRegionalOwnership } from '../../../desktop/src/main/im/regionalOwnershipCore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostProfileCoexistenceMonitor, createHostProfileHoldInput } from '../agent/profile-coexistence.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostFeishuCompanionRoutes } from '../feishu-companion-routes.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createImRegionalAssembly, type ImRegionalAssemblyOffer } from './im-regional.js';

const unused = (): never => assert.fail('unexpected external IM access');
const entry: HostIpcEntry = {
  channel: 'fixture:regional-assembly',
  contractVersion: 1,
  documentScope: 'connection',
  nativeOnly: true,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  params: [],
  result: { type: 'boolean' },
};

async function createAssemblyFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-regional-assembly-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, current: true, live: 0, starts: 0, stopped: 0, refuseStop: false, offerClosed: 0 };
  const warnings: string[] = [];
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'assembly-owner' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'assembly-owner',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'assembly-owner');
  let storageClosed = false;
  const closeStorage = () => {
    if (storageClosed) return;
    storageClosed = true;
    clearCurrentDbClient(client);
    opened.db.close();
  };
  t.after(closeStorage);
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const owner = getActiveDataOwnerPushStamp();
  const instanceId = 'host-assembly';
  const rootDir = ownerScopedUserDataPath();
  await mkdir(rootDir, { recursive: true });
  const routes = createHostFeishuCompanionRoutes({
    root: rootDir,
    captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!,
    maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'],
    created: unused,
    patch: unused,
    cardHome: unused,
    canRun: unused,
    ensureCanonical: unused,
    primaryRoute: unused,
    check: unused,
  });
  t.after(bindImRuntimePorts({
    readDefaults: () => IM_DEFAULT_SETTINGS,
    translate: (key: string) => key,
    companionRoutes: routes.personal,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} },
  } as unknown as ImRuntimePorts));
  const current = () => state.current;
  const admission = () => occupancy.admission;
  const holdGeneration = () => state.generation;
  const readOwnerStamp = getActiveDataOwnerPushStamp;
  const assertWritable = occupancy.admission.assertCurrent;
  const docs = createHostConfirmations({ current });
  t.after(docs.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission,
    readOwnerStamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: holdGeneration,
    assertWritable,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease),
  });
  const confirmations = owners.bindConfirmations(docs);
  (await owners.beginStartup())({
    current,
    im: { official: () => null },
    rotate: unused,
    batch: {},
    second: { credentials: disk },
  } as unknown as Wave4OwnerSources);
  t.after(owners.retire);
  const makeOffer = (): ImRegionalAssemblyOffer => ({
    version: 1,
    peerInstance: 'desktop',
    assertReady: assertWritable,
    teammatesDrained: row => row.phase === 'active' && row.target === instanceId,
    pair: {
      attach() {
        assert.equal(state.live, 0);
        state.starts++;
        return async () => {
          if (state.refuseStop) throw Error('stop unconfirmed');
          state.stopped++;
        };
      },
      media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused },
      files: { stage: unused },
      personalChannelChanged: unused,
      stream: unused,
      socket: unused,
      fetch: unused,
      isPackaged: false,
    },
    wechat: {
      host: {
        paths: { feishuMediaDir: rootDir },
        ipc: { handle: unused, throwIpcError: unused, broadcast: () => {} },
        httpPostForm: unused,
      },
      fetch: unused,
      settings: { botActive: unused, changed: unused },
      version: '1.0.0',
      publishExpiry: unused,
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' },
      isCompatibilityDisabled: () => false,
    },
    team: {
      runtime: {
        archiveLanes: unused,
        directDeliveryDirectory: unused,
        clearDirectDeliveries: unused,
        readWechatChannelSettings: unused,
        writeWechatBinding: unused,
        assertWritable,
        onConnectionsChanged: () => {},
        onWechatSettingsChanged: unused,
        updateRoutingIdentity: unused,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      transports: {
        media: () => undefined,
        files: () => undefined,
        reportDeliveryFailure: unused,
        personalFeishuIm: unused,
        fetch: unused,
        socket: unused,
        stream: unused,
      },
      registration: {
        postForm: unused,
        getJson: unused,
        feishuStatus: () => {},
        wecomStatus: () => {},
      },
      personal: {
        channel: { switchReplyTarget: unused, emitChanged: unused },
        get authDeps(): never { return unused(); },
        pluginEngineName: unused,
        telegramContextId: unused,
        feishuRegistration: unused,
      },
      adopt: unused,
    },
    close() { state.offerClosed++; },
  });
  let suppliedOffer: ImRegionalAssemblyOffer | undefined;
  const assembly = createImRegionalAssembly({
    instance: () => instanceId,
    admission,
    realm: () => 'global',
    holdGeneration,
    assertWritable,
    register(stamp, lease, extra) {
      owners.registerOwnerPorts(stamp, lease, extra);
      extra.regional?.bindStartup?.(async term => { term.assertCurrent(); });
    },
    offer: () => suppliedOffer,
    warn: message => { warnings.push(message); },
  });
  t.after(async () => { state.refuseStop = false; await assembly.close(); });
  const startup = {
    credentials: disk,
    current,
    captureDocument: confirmations.captureDocument,
    sendToDocument: confirmations.sendToDocument,
  };
  const route = createHostIpcRoute({
    instanceId,
    readOwnerStamp,
    entries: [entry],
    assertWritable,
    bindings: { [entry.channel]: () => true },
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events: createEventHub(),
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp,
    ipcRoute: route,
    regionalHandover: assembly.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => { stop(); }, stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function connect() {
    const id = randomUUID();
    const document = randomUUID();
    const ready = Promise.withResolvers<void>();
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const post = (api: string, body: object) => fetch(url + '/api/' + api, {
      method: 'POST',
      headers: {
        ...headers,
        'x-cindy-ipc-document': document,
        'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entry),
      },
      body: JSON.stringify({ ...body, owner }),
    });
    const opened = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = (await opened.json()).result;
    const connectionId = createHash('sha256').update(JSON.stringify([id, document, documentTicket])).digest('hex');
    return {
      connectionId,
      async request(operation: string, operationId = 'move', epoch = 2) {
        const response = await post('im/regional-handover', {
          documentTicket,
          operation,
          operationId,
          epoch,
          preflight: true,
          profile,
          realm: 'global',
          peerInstance: 'desktop',
        });
        if (!response.ok) throw Error('control ' + response.status);
        return (await response.json()).result;
      },
    };
  }
  const gate = createRegionalClientGate();
  t.after(async () => {
    if (gate.phase() === 'local') await gate.handover('cleanup', 3);
  });
  return {
    assembly,
    owners,
    opened,
    closeStorage,
    startup,
    state,
    warnings,
    makeOffer,
    setOffer(next: ImRegionalAssemblyOffer | undefined) { suppliedOffer = next; },
    connect,
    gate,
    owner,
    profile,
    instanceId,
    occupancy,
    assertWritable,
  };
}

test('inactive assembly exposes no handover endpoint, rejects captures and keeps hold release safe', async t => {
  const f = await createAssemblyFixture(t);
  const client = await f.connect();
  assert.equal(f.assembly.endpoint(), undefined);
  await assert.rejects(() => client.request('query'), /control 409/);
  assert.throws(() => f.assembly.capture(), /PRECONDITION_FAILED/);
  await assert.rejects(() => f.assembly.whenTeammatesReady(), /PRECONDITION_FAILED/);
  assert.equal(await f.assembly.mayReleaseHold(), true);
  f.assembly.pauseOnHold();
  f.assembly.resumeAfterHold();
  f.assembly.retireInBackground();
  await f.assembly.close();
  f.assembly.start(f.startup);
  assert.equal(f.assembly.endpoint(), undefined);
  assert.deepEqual(f.warnings, []);
});

test('incomplete or stale-startup offer closes once without activating handover', async t => {
  const f = await createAssemblyFixture(t);
  const broken = f.makeOffer();
  f.setOffer({ ...broken, pair: { ...broken.pair, socket: undefined } });
  f.assembly.start(f.startup);
  assert.equal(f.assembly.endpoint(), undefined);
  assert.equal(f.state.offerClosed, 1);
  f.state.current = false;
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  assert.equal(f.assembly.endpoint(), undefined);
  assert.equal(f.state.offerClosed, 2);
});

test('assembly enforces hold drain before release, fresh-epoch recovery, double-start guard and idempotent close', async t => {
  const f = await createAssemblyFixture(t);
  const client = await f.connect();
  await assert.rejects(() => client.request('query'), /control 409/);
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  assert.ok(f.assembly.endpoint());
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  f.gate.enable({
    identity: { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: 'desktop' },
    lifetime: f.occupancy.admission!,
    control: {
      peerInstance: f.instanceId,
      connectionId: client.connectionId,
      assertCurrent: f.assertWritable,
      assertConnectionCurrent: f.assertWritable,
    },
    imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
      platform,
      identity: () => platform,
      async start() { f.state.live++; },
      async close() { f.state.live--; },
    })),
    async quiesce() { f.assertWritable(); },
    serialize: fn => fn(),
  });
  await f.gate.reclaim('boot', 0);
  assert.equal((await f.gate.handover('move', 1)).phase, 'drained');
  assert.equal((await client.request('take')).phase, 'take');
  assert.equal((await client.request('active')).phase, 'active');
  await f.assembly.whenTeammatesReady();
  const originalWechat = f.assembly.capture().wx;
  originalWechat.wechat().scope.assertCurrent();
  assert.equal(f.state.starts, 1);

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  f.assembly.pauseOnHold();
  assert.equal(await f.assembly.mayReleaseHold(), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.warnings.includes('Regional IM drain pending'));
  assert.throws(() => originalWechat.wechat());

  f.state.refuseStop = false;
  assert.equal(await f.assembly.mayReleaseHold(), true);
  assert.equal((await client.request('query')).phase, 'active');
  assert.throws(() => originalWechat.wechat());

  f.state.held = false;
  f.assembly.resumeAfterHold();
  await assert.rejects(() => client.request('take', 'resume', 2));
  assert.equal((await client.request('take', 'resume', 3)).phase, 'take');
  assert.equal((await client.request('active', 'resume', 3)).phase, 'active');
  await f.assembly.whenTeammatesReady();
  assert.equal(f.state.starts, 2);

  f.assembly.retireInBackground();
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 2);
  assert.equal(f.assembly.endpoint(), undefined);
  await assert.rejects(() => client.request('query'), /control 409/);
  assert.throws(() => f.assembly.capture(), /PRECONDITION_FAILED/);
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
});

test('account change retires active assembly and refuses capture or query', async t => {
  const f = await createAssemblyFixture(t);
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  const client = await f.connect();
  f.gate.enable({
    identity: { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: 'desktop' },
    lifetime: f.occupancy.admission!,
    control: {
      peerInstance: f.instanceId,
      connectionId: client.connectionId,
      assertCurrent: f.assertWritable,
      assertConnectionCurrent: f.assertWritable,
    },
    imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
      platform,
      identity: () => platform,
      async start() { f.state.live++; },
      async close() { f.state.live--; },
    })),
    async quiesce() { f.assertWritable(); },
    serialize: fn => fn(),
  });
  await f.gate.reclaim('boot', 0);
  assert.equal((await f.gate.handover('move', 1)).phase, 'drained');
  await client.request('take');
  await client.request('active');
  await f.assembly.whenTeammatesReady();
  commitVolatileAppSession('cloud', 'other-owner', true);
  assert.throws(() => f.assembly.capture());
  await assert.rejects(() => f.assembly.whenTeammatesReady());
  await assert.rejects(() => client.request('query'));
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
  assert.equal(f.state.offerClosed, 1);
});

test('resumeAfterHold failure during hold release emits no unhandled rejection and lets all 18 subsequent recoveries run', async t => {
  const f = await createAssemblyFixture(t);
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  const client = await f.connect();
  f.gate.enable({
    identity: { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: 'desktop' },
    lifetime: f.occupancy.admission!,
    control: {
      peerInstance: f.instanceId,
      connectionId: client.connectionId,
      assertCurrent: f.assertWritable,
      assertConnectionCurrent: f.assertWritable,
    },
    imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
      platform,
      identity: () => platform,
      async start() { f.state.live++; },
      async close() { f.state.live--; },
    })),
    async quiesce() { f.assertWritable(); },
    serialize: fn => fn(),
  });
  await f.gate.reclaim('boot', 0);
  assert.equal((await f.gate.handover('move', 1)).phase, 'drained');
  await client.request('take');
  await client.request('active');
  await f.assembly.whenTeammatesReady();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let desktopPids: number[] = [4242];
  let held = false;
  const recovered: number[] = [];
  const releaseDone = Promise.withResolvers<void>();
  const monitor = createHostProfileCoexistenceMonitor({
    registryDir: f.profile,
    scan: async () => desktopPids,
    watch: () => ({ close() {} }),
    log: { warn() {} },
    message: 'desktop active',
    isCurrent: () => true,
    input: createHostProfileHoldInput({
      queue: {
        isHeldForDesktop: () => held,
        async releaseDesktopHold() {
          held = false;
          f.state.held = false;
          f.state.current = false;
          return true;
        },
      },
      hold() { held = true; f.state.held = true; f.state.generation++; },
      holds: { notify() {} },
      afterHold() { f.assembly.pauseOnHold(); },
      mayRelease: () => f.assembly.mayReleaseHold(),
    }),
    getPlugins: () => null,
    refreshPlugins: () => undefined,
    setState() {},
    onInputReleased() {
      try {
        f.assembly.resumeAfterHold();
        for (let step = 1; step <= 18; step++) recovered.push(step);
      } finally {
        releaseDone.resolve();
      }
    },
  });
  t.after(() => monitor.stop());

  await monitor.scanNow();
  assert.equal(held, true);
  desktopPids = [];
  await monitor.scanNow();
  await monitor.scanNow();
  await releaseDone.promise;
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(unhandled, []);
  assert.equal(recovered.length, 18);
  assert.ok(f.warnings.includes('Regional IM resume skipped'));
  assert.throws(() => f.assembly.capture());
  await assert.rejects(() => client.request('take', 'resume', 3));

  f.state.current = true;
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
});

test('regionalIm close rejection or sync offer throw still lets teardown close wave4, downstream subsystems and SQLite', async t => {
  const f = await createAssemblyFixture(t);
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  const client = await f.connect();
  f.gate.enable({
    identity: { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: 'desktop' },
    lifetime: f.occupancy.admission!,
    control: {
      peerInstance: f.instanceId,
      connectionId: client.connectionId,
      assertCurrent: f.assertWritable,
      assertConnectionCurrent: f.assertWritable,
    },
    imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
      platform,
      identity: () => platform,
      async start() { f.state.live++; },
      async close() { f.state.live--; },
    })),
    async quiesce() { f.assertWritable(); },
    serialize: fn => fn(),
  });
  await f.gate.reclaim('boot', 0);
  assert.equal((await f.gate.handover('move', 1)).phase, 'drained');
  await client.request('take');
  await client.request('active');
  await f.assembly.whenTeammatesReady();

  f.state.refuseStop = true;
  const closedSubsystems: string[] = [];
  let finalized = false;
  async function runDispose() {
    const errors: unknown[] = [];
    const attempt = async (operation: () => unknown) => {
      try { await operation(); } catch (error) { errors.push(error); }
    };
    try {
      await attempt(() => f.assembly.close());
      await attempt(async () => { await f.owners.retire(); closedSubsystems.push('wave4'); });
      await attempt(() => { closedSubsystems.push('scheduler'); });
      await attempt(() => { closedSubsystems.push('plugins'); });
      await attempt(() => { f.closeStorage(); closedSubsystems.push('sqlite'); });
    } finally {
      finalized = true;
    }
    if (errors.length) throw new AggregateError(errors, 'Owner runtime cleanup failed');
  }

  await assert.rejects(runDispose, error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.match(String(error.errors[0]), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });
  assert.deepEqual(closedSubsystems, ['wave4', 'scheduler', 'plugins', 'sqlite']);
  assert.equal(finalized, true);
  assert.equal(getCurrentDbClientSnapshot(), null);
  assert.throws(() => f.opened.db.prepare('SELECT 1').get());
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  assert.throws(() => f.assembly.capture());
  f.assembly.resumeAfterHold();
  assert.ok(f.warnings.includes('Regional IM resume skipped'));

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
  assert.equal(f.state.stopped, 1);

  const f2 = await createAssemblyFixture(t);
  const throwingOffer = f2.makeOffer();
  f2.setOffer({
    ...throwingOffer,
    close() {
      f2.state.offerClosed++;
      throw Error('offer close boom');
    },
  });
  f2.assembly.start(f2.startup);
  const errors: unknown[] = [];
  const attempt = async (operation: () => unknown) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  let storageClosed = false;
  try {
    await attempt(() => f2.assembly.close());
    await attempt(() => f2.owners.retire());
    await attempt(() => { f2.closeStorage(); storageClosed = true; });
  } finally {
    assert.equal(storageClosed, true);
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /offer close boom/);
  assert.equal(f2.state.offerClosed, 1);
  assert.equal(f2.assembly.endpoint(), undefined);
  assert.throws(() => f2.opened.db.prepare('SELECT 1').get());
});

test('premature resumeAfterHold after a failed hold drain warns without replacing the original owner and later pause or close releases the lease', async t => {
  const f = await createAssemblyFixture(t);
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  const client = await f.connect();
  f.gate.enable({
    identity: { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: 'desktop' },
    lifetime: f.occupancy.admission!,
    control: {
      peerInstance: f.instanceId,
      connectionId: client.connectionId,
      assertCurrent: f.assertWritable,
      assertConnectionCurrent: f.assertWritable,
    },
    imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
      platform,
      identity: () => platform,
      async start() { f.state.live++; },
      async close() { f.state.live--; },
    })),
    async quiesce() { f.assertWritable(); },
    serialize: fn => fn(),
  });
  await f.gate.reclaim('boot', 0);
  assert.equal((await f.gate.handover('move', 1)).phase, 'drained');
  await client.request('take');
  await client.request('active');
  await f.assembly.whenTeammatesReady();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  assert.equal(await f.assembly.mayReleaseHold(), false);
  assert.equal(f.state.stopped, 0);
  await assert.rejects(() => f.gate.reclaim('dual-during-failed-hold', 2));

  f.state.held = false;
  f.assembly.resumeAfterHold();
  assert.equal(f.warnings.filter(w => w === 'Regional IM resume skipped').length, 1);
  await assert.rejects(() => client.request('take', 'premature', 3));
  await assert.rejects(() => f.gate.reclaim('dual-after-premature-resume', 2), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  assert.equal(await f.assembly.mayReleaseHold(), true);
  assert.equal(f.state.stopped, 1);
  f.assembly.resumeAfterHold();
  await assert.rejects(() => client.request('take', 'resume', 2));
  assert.equal((await client.request('take', 'resume', 3)).phase, 'take');
  assert.equal((await client.request('active', 'resume', 3)).phase, 'active');
  await f.assembly.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  await assert.rejects(() => f.gate.reclaim('dual-while-recovered', 3), /Regional IM lease is occupied/);

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  assert.equal(await f.assembly.mayReleaseHold(), false);
  f.state.held = false;
  f.assembly.resumeAfterHold();
  assert.equal(f.warnings.filter(w => w === 'Regional IM resume skipped').length, 2);
  await assert.rejects(() => f.gate.reclaim('dual-before-final-close', 3), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
  assert.equal(f.state.stopped, 2);

  const replacement = createRegionalOwnership('host',
    { ...f.owner, dataOwnerId: f.owner.dataOwnerId!, profile: f.profile, realm: 'global', instance: f.instanceId },
    { assertCurrent: f.assertWritable },
    {
      preflight: f.assertWritable,
      assertDrained() {},
      assertActive() {},
      assertRecovery(last) {
        assert.equal(last?.phase, 'active');
        assert.equal(last?.epoch, 3);
        assert.equal(last?.target, f.instanceId);
      },
    });
  const control = {
    peerInstance: 'desktop',
    connectionId: client.connectionId,
    assertCurrent: f.assertWritable,
    assertConnectionCurrent: f.assertWritable,
  };
  try {
    const recovered = replacement.recover(control, 'reclaim-after-final-close', 3);
    assert.equal(recovered.receipt.phase, 'take');
    assert.equal(recovered.receipt.epoch, 4);
    assert.equal(replacement.active(control, 'reclaim-after-final-close', 4).phase, 'active');
    await assert.rejects(() => f.gate.reclaim('dual-with-replacement', 4), /Regional IM lease is occupied/);
  } finally {
    replacement.releaseRetired();
  }
  assert.deepEqual(unhandled, []);
});
