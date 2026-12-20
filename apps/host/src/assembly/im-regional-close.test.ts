import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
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
import { generateKeyPairSync } from 'node:crypto';
import { createRegionalWindowAttach } from '../agent/wave4/imRegionalWindowAttachCore.js';
import { createHostWindowKeyBinding } from '../agent/wave4/runtimeOwners.js';
import { createImRegionalAssembly, type ImRegionalAssemblyOffer } from './im-regional.js';
import { createImRegionalMount, type ImRegionalOwnerAttachment } from './im-regional-mount.js';
import { createHostImRegionalProductionLifecycle } from './im-regional-production.js';

const unused = (): never => assert.fail('unexpected external IM access');
const SLOW_FS_MARK = Symbol.for('cindy.testSlowFs');
const entry: HostIpcEntry = {
  channel: 'fixture:regional-assembly-close',
  contractVersion: 1,
  documentScope: 'connection',
  nativeOnly: true,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  params: [],
  result: { type: 'boolean' },
};

async function settle(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(done(), 'regional production lifecycle did not settle');
}

function recordSlowFsProbe(context: TestContext): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const trace = Reflect.get(globalThis, SLOW_FS_MARK) as { seed?: number; first?: number[] } | undefined;
  assert.ok(trace && Array.isArray(trace.first), 'expected slow fs trace');
  const positives = trace.first.filter(ms => ms > 0);
  assert.ok(positives.length > 0, 'expected positive slow fs delay');
  context.diagnostic(`slow-fs seed=${trace.seed ?? 'unknown'} positive=${positives.length}/${trace.first.length} maxMs=${Math.max(...positives)}`);
}

async function createCloseFixture(context: TestContext, variant: { window?: boolean; production?: boolean } = {}) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-regional-close-')));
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
  const state = {
    held: false,
    generation: 0,
    current: true,
    live: 0,
    starts: 0,
    stopped: 0,
    stopCalls: 0,
    refuseStop: false,
    stopGate: undefined as Promise<void> | undefined,
    offerClosed: 0,
    registerCalls: 0,
    attachCalls: 0,
  };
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
  configureHostOwner({ userDataDir: profile, ownerId: 'assembly-close-owner' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'assembly-close-owner',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'assembly-close-owner');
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
  const instanceId = 'host-assembly-close';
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
  const startOwners = async () => {
    (await owners.beginStartup())({
      current,
      im: { official: () => null },
      rotate: unused,
      batch: {},
      second: { credentials: disk, records: { publish: unused, busy: unused } },
    } as unknown as Wave4OwnerSources);
  };
  await startOwners();
  t.after(owners.retire);
  const makeOffer = (onClose?: () => void): ImRegionalAssemblyOffer => ({
    version: 1,
    peerInstance: 'desktop',
    assertReady: assertWritable,
    teammatesDrained: row => row.phase === 'active' && row.target === instanceId,
    pair: {
      attach() {
        assert.equal(state.live, 0);
        state.starts++;
        return async () => {
          state.stopCalls++;
          const gate = state.stopGate;
          if (gate) await gate;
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
    close() {
      state.offerClosed++;
      onClose?.();
    },
  });
  let suppliedOffer: ImRegionalAssemblyOffer | undefined;
  const assembly = createImRegionalAssembly({
    instance: () => instanceId,
    admission,
    realm: () => 'global',
    holdGeneration,
    assertWritable,
    register(stamp, lease, extra) {
      state.registerCalls++;
      let bound = false;
      const regional = extra.regional
        ? new Proxy(extra.regional, {
          get(target, prop, receiver) {
            if (prop === 'bindStartup' && target.bindStartup) {
              return (start: Parameters<NonNullable<typeof target.bindStartup>>[0]) => {
                bound = true;
                target.bindStartup!(start);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        })
        : undefined;
      owners.registerOwnerPorts(stamp, lease, regional ? { ...extra, regional } : extra);
      if (!bound) extra.regional?.bindStartup?.(async term => { term.assertCurrent(); });
    },
    offer: () => suppliedOffer,
    warn: message => { warnings.push(message); },
  });
  t.after(async () => {
    state.stopGate = undefined;
    state.refuseStop = false;
    await assembly.close().catch(() => {});
  });
  const startup = {
    credentials: disk,
    current,
    captureDocument: confirmations.captureDocument,
    sendToDocument: confirmations.sendToDocument,
  };
  const windowKey = createHostWindowKeyBinding();
  const windowEvents: string[] = [];
  const mount = createImRegionalMount({
    instance: () => instanceId,
    admission,
    realm: () => 'global',
    holdGeneration,
    assertWritable,
    offer: () => undefined,
    warn: message => { warnings.push(message); },
  });
  let mounted: ImRegionalOwnerAttachment | undefined;
  const windowAttach = createRegionalWindowAttach({
    readKey: windowKey.read,
    current,
    attach() {
      state.attachCalls++;
      windowEvents.push('attach');
      mounted = mount.startForProductionOwner({ ...startup, offer: makeOffer() });
      return mounted;
    },
    async retire() {
      windowEvents.push('drain');
      const target = mounted;
      mounted = undefined;
      await mount.hold.mayRelease();
      if (target) await target.close();
      else await mount.drainCurrent();
      windowEvents.push('drained');
    },
    warn: () => { windowEvents.push('pending'); },
  });
  let reconciled = Promise.resolve();
  const offWindowKey = variant.production
    ? () => {}
    : windowKey.subscribe(() => { reconciled = windowAttach.reconcile(); });
  const ownerStops = new Set<() => void>();
  const production = variant.production
    ? createHostImRegionalProductionLifecycle({
      profileDir: profile,
      version: '1.0.0',
      isPackaged: false,
      eventHub: { publish() {} },
      log: { warn: message => { warnings.push(message); } },
      admission,
      realm: () => 'global',
      holdGeneration,
      assertWritable,
      telegram: () => ({ captureRegionalResources: unused }) as never,
      confirmations: () => confirmations,
      subscribeOwnerStop: listener => { ownerStops.add(listener); return () => { ownerStops.delete(listener); }; },
      offerPatch: () => suppliedOffer ?? {},
    })
    : undefined;
  const productionEndpoint = production?.attachServer(instanceId, windowKey);
  let productionOwner: ImRegionalOwnerAttachment | undefined;
  t.after(async () => {
    state.stopGate = undefined;
    state.refuseStop = false;
    state.current = true;
    await production?.close().catch(() => {});
  });
  windowAttach.regional.bindStartup!(async term => { term.assertCurrent(); });
  t.after(async () => {
    offWindowKey();
    state.stopGate = undefined;
    state.refuseStop = false;
    state.current = true;
    await windowAttach.close();
    await mount.close().catch(() => {});
  });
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
    regionalHandover: productionEndpoint ?? (variant.window ? mount.endpoint : assembly.endpoint),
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
    const openedDoc = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    const documentTicket = (await openedDoc.json()).result;
    const connectionId = createHash('sha256').update(JSON.stringify([id, document, documentTicket])).digest('hex');
    return {
      connectionId,
      stop: () => stream.stop(),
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
  let lastLocalEpoch = 0;
  t.after(async () => {
    if (gate.phase() === 'local') await gate.handover('cleanup', lastLocalEpoch);
  });
  async function reclaimPeer(op: string, expectedEpoch: number) {
    const receipt = await gate.reclaim(op, expectedEpoch);
    lastLocalEpoch = receipt.epoch;
    return receipt;
  }
  let activeConnectionId = '';
  async function activateHandover(offer: ImRegionalAssemblyOffer, through: 'take' | 'active' = 'active') {
    suppliedOffer = offer;
    if (production) {
      if (!productionOwner) {
        productionOwner = production.startOwner({ credentials: disk, current });
        assert.ok(productionOwner?.regional?.bindStartup);
        productionOwner.regional.bindStartup(async term => { term.assertCurrent(); });
      }
      windowKey.bind(generateKeyPairSync('ed25519').publicKey);
      await settle(() => productionEndpoint!() !== undefined);
    } else if (variant.window) {
      windowKey.bind(generateKeyPairSync('ed25519').publicKey);
      await reconciled;
    } else {
      assembly.start(startup);
    }
    const clientConn = await connect();
    activeConnectionId = clientConn.connectionId;
    gate.enable({
      identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: 'desktop' },
      lifetime: occupancy.admission!,
      control: {
        peerInstance: instanceId,
        connectionId: clientConn.connectionId,
        assertCurrent: assertWritable,
        assertConnectionCurrent: assertWritable,
      },
      imStarted: () => true,
      proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
      personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
        platform,
        identity: () => platform,
        async start() { state.live++; },
        async close() { state.live--; },
      })),
      async quiesce() { assertWritable(); },
      serialize: fn => fn(),
    });
    await reclaimPeer('boot', 0);
    assert.equal((await gate.handover('move', 1)).phase, 'drained');
    await clientConn.request('take');
    if (through === 'take') return clientConn;
    await clientConn.request('active');
    if (!production) await (variant.window ? mount : assembly).whenTeammatesReady();
    return clientConn;
  }
  function reclaimHost(operationId: string, expectedEpoch: number) {
    const replacement = createRegionalOwnership('host',
      { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: instanceId },
      { assertCurrent: assertWritable },
      {
        preflight: assertWritable,
        assertDrained() {},
        assertActive() {},
        assertRecovery(last) {
          assert.equal(last?.phase, 'abort');
          assert.equal(last?.epoch, expectedEpoch);
          assert.equal(last?.target, instanceId);
        },
      });
    const control = {
      peerInstance: 'desktop',
      connectionId: activeConnectionId,
      assertCurrent: assertWritable,
      assertConnectionCurrent: assertWritable,
    };
    const recovered = replacement.recover(control, operationId, expectedEpoch);
    return {
      receipt: recovered.receipt,
      activate: () => replacement.active(control, operationId, recovered.receipt.epoch),
      release: () => replacement.releaseRetired(),
    };
  }
  return {
    assembly,
    production: production && {
      lifecycle: production,
      endpoint: productionEndpoint!,
      stopOwner() { for (const listener of [...ownerStops]) listener(); },
    },
    window: { key: windowKey, attach: windowAttach, mount, events: windowEvents, reconciled: () => reconciled },
    owners,
    startOwners,
    startup,
    state,
    warnings,
    makeOffer,
    setOffer(next: ImRegionalAssemblyOffer | undefined) { suppliedOffer = next; },
    activateHandover,
    gate,
    reclaimPeer,
    reclaimHost,
  };
}

test('simultaneous offer.close and center.close failure preserves both errors, retains active without re-registration, retries cleanly and stays idempotent', async t => {
  const f = await createCloseFixture(t);
  const offerError = new Error('offer close boom');
  await f.activateHandover(f.makeOffer(() => { throw offerError; }));
  assert.equal(f.state.registerCalls, 1);

  f.state.refuseStop = true;
  await assert.rejects(() => f.assembly.close(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], offerError);
    assert.match(String(error.errors[1]), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });

  assert.equal(f.state.offerClosed, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);
  let unusedNextOfferClosed = 0;
  assert.throws(() => f.assembly.start({
    ...f.startup,
    offer: f.makeOffer(() => { unusedNextOfferClosed++; }),
  }), /Regional IM still active/);
  assert.equal(f.state.registerCalls, 1);
  assert.equal(unusedNextOfferClosed, 0);
  assert.throws(() => f.assembly.capture());
  f.assembly.resumeAfterHold();
  assert.ok(f.warnings.includes('Regional IM resume skipped'));
  await assert.rejects(() => f.reclaimPeer('peer-blocked-after-double-fail', 2), /Regional IM lease is occupied/);
  assert.throws(() => f.reclaimHost('host-blocked-after-double-fail', 2), /Regional IM lease is occupied/);

  await assert.rejects(() => f.assembly.close(), error => {
    assert.equal(error instanceof AggregateError, false);
    assert.match(String(error), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });
  assert.equal(f.state.offerClosed, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  assert.equal(f.state.registerCalls, 1);

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.assembly.endpoint(), undefined);
  const reclaimed = f.reclaimHost('host-after-retry', 2);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.activate().phase, 'active');
  } finally {
    reclaimed.release();
  }

  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.state.stopCalls, 3);

  await f.owners.retire();
  await f.startOwners();
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  assert.equal(f.state.registerCalls, 2);
  assert.notEqual(f.assembly.endpoint(), undefined);
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
  recordSlowFsProbe(t);
});

test('single-side offer.close failure rethrows original error verbatim, releases active and remains idempotent', async t => {
  const f = await createCloseFixture(t);
  const offerError = new Error('offer only failure');
  await f.activateHandover(f.makeOffer(() => { throw offerError; }));

  await assert.rejects(() => f.assembly.close(), error => {
    assert.equal(error instanceof AggregateError, false);
    assert.equal(error, offerError);
    return true;
  });

  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.assembly.endpoint(), undefined);
  const reclaimed = f.reclaimHost('host-after-offer-only', 2);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.activate().phase, 'active');
  } finally {
    reclaimed.release();
  }

  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);

  await f.owners.retire();
  await f.startOwners();
  f.setOffer(f.makeOffer());
  f.assembly.start(f.startup);
  assert.equal(f.state.registerCalls, 2);
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
});

test('single-side center.close failure rethrows original error verbatim, keeps active retryable and closes offer once', async t => {
  const f = await createCloseFixture(t);
  await f.activateHandover(f.makeOffer());

  f.state.refuseStop = true;
  await assert.rejects(() => f.assembly.close(), error => {
    assert.equal(error instanceof AggregateError, false);
    assert.match(String(error), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });

  assert.equal(f.state.offerClosed, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  assert.equal(f.state.registerCalls, 1);
  await assert.rejects(() => f.reclaimPeer('peer-blocked-center-only', 2), /Regional IM lease is occupied/);
  assert.throws(() => f.reclaimHost('host-blocked-center-only', 2), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.assembly.endpoint(), undefined);
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopCalls, 2);
});

test('concurrent close and retireInBackground during pending double failure share both errors, keep active and allow immediate retry', async t => {
  const f = await createCloseFixture(t);
  const offerError = new Error('concurrent offer boom');
  await f.activateHandover(f.makeOffer(() => { throw offerError; }));

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const gate = Promise.withResolvers<void>();
  f.state.stopGate = gate.promise;
  f.state.refuseStop = true;

  const firstClose = f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  assert.equal(f.state.registerCalls, 1);

  const secondClose = f.assembly.close();
  f.assembly.retireInBackground();

  gate.resolve();
  const [r1, r2] = await Promise.allSettled([firstClose, secondClose]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(r1.reason, r2.reason);
  assert.ok(r1.reason instanceof AggregateError);
  assert.equal(r1.reason.errors.length, 2);
  assert.equal(r1.reason.errors[0], offerError);
  assert.match(String(r1.reason.errors[1]), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.ok(f.warnings.includes('Regional IM retirement pending'));
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopCalls, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);

  f.state.stopGate = undefined;
  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.state.stopCalls, 2);
  assert.equal(f.assembly.endpoint(), undefined);
});

test('concurrent close during pending offer-only failure shares exact offer error and releases active once', async t => {
  const f = await createCloseFixture(t);
  const offerError = new Error('concurrent offer only');
  await f.activateHandover(f.makeOffer(() => { throw offerError; }));

  const gate = Promise.withResolvers<void>();
  f.state.stopGate = gate.promise;
  const firstClose = f.assembly.close();
  const secondClose = f.assembly.close();
  gate.resolve();

  const [r1, r2] = await Promise.allSettled([firstClose, secondClose]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(r1.reason, offerError);
  assert.equal(r2.reason, offerError);
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.state.stopCalls, 1);
  assert.equal(f.assembly.endpoint(), undefined);

  await f.assembly.close();
  assert.equal(f.state.stopCalls, 1);
});

test('hold drain and fresh-epoch recovery followed by double-close failure still preserves both errors and recovers on retry', async t => {
  const f = await createCloseFixture(t);
  const offerError = '';
  const clientConn = await f.activateHandover(f.makeOffer(() => { throw offerError; }));

  f.state.held = true;
  f.state.generation++;
  f.assembly.pauseOnHold();
  assert.equal(await f.assembly.mayReleaseHold(), true);
  assert.equal(f.state.stopped, 1);

  f.state.held = false;
  f.assembly.resumeAfterHold();
  await clientConn.request('take', 'resume-after-hold', 3);
  await clientConn.request('active', 'resume-after-hold', 3);
  await f.assembly.whenTeammatesReady();

  f.state.refuseStop = true;
  await assert.rejects(() => f.assembly.close(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], '');
    assert.match(String(error.errors[1]), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });
  assert.equal(f.state.offerClosed, 1);
  assert.notEqual(f.assembly.endpoint(), undefined);
  assert.throws(() => f.assembly.start(f.startup), /Regional IM still active/);
  assert.equal(f.state.registerCalls, 1);

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.state.offerClosed, 1);
  assert.equal(f.state.stopped, 2);
  assert.equal(f.assembly.endpoint(), undefined);
  const reclaimed = f.reclaimHost('host-after-hold-retry', 3);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.activate().phase, 'active');
  } finally {
    reclaimed.release();
  }
  recordSlowFsProbe(t);
});

test('offer without close hook and idle close keep single-error and idempotent semantics', async t => {
  const f = await createCloseFixture(t);
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);

  const baseOffer = f.makeOffer();
  const offerWithoutClose: ImRegionalAssemblyOffer = { ...baseOffer, close: undefined };
  await f.activateHandover(offerWithoutClose);

  f.state.refuseStop = true;
  await assert.rejects(() => f.assembly.close(), error => {
    assert.equal(error instanceof AggregateError, false);
    assert.match(String(error), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    return true;
  });
  assert.notEqual(f.assembly.endpoint(), undefined);

  f.state.refuseStop = false;
  await f.assembly.close();
  assert.equal(f.assembly.endpoint(), undefined);
  await f.assembly.close();
});

test('production window mount retries an unconfirmed drain once for the same or a new window key and never revives after owner change or exit', async t => {
  for (const retry of ['same', 'new'] as const) {
    await t.test(`${retry} key`, async t => {
      const f = await createCloseFixture(t, { window: true });
      await f.activateHandover(f.makeOffer());
      const { key, attach, mount, events } = f.window;
      assert.equal(attach.attached(), true);
      assert.equal(f.state.attachCalls, 1);
      key.bind(key.read()!);
      key.bind(key.read()!);
      await f.window.reconciled();
      assert.equal(f.state.attachCalls, 1, 'healthy same-key announcements must not restart the mount');
      assert.equal(f.state.stopCalls, 0);

      f.state.refuseStop = true;
      const next = generateKeyPairSync('ed25519').publicKey;
      key.bind(next);
      await f.window.reconciled();
      assert.equal(attach.attached(), false);
      assert.equal(f.state.attachCalls, 1, 'no new mount while the old one is not drained');
      assert.ok(mount.endpoint(), 'the undrained mount keeps its single-writer claim');
      assert.throws(() => attach.regional.captureTerm!(), /Regional IM not active/);
      const refused = f.state.stopCalls;
      assert.ok(refused > 0);

      f.state.refuseStop = false;
      const retryKey = retry === 'same' ? next : generateKeyPairSync('ed25519').publicKey;
      key.bind(retryKey);
      key.bind(retryKey);
      key.bind(retryKey);
      await f.window.reconciled();
      assert.ok(f.state.stopCalls > refused, 'the retry must confirm the old drain first');
      assert.equal(f.state.stopped, 1);
      assert.equal(f.state.attachCalls, 2, 'one retry attaches exactly once');
      assert.equal(attach.attached(), true);
      assert.deepEqual(events.slice(-3), ['drain', 'drained', 'attach']);
      key.bind(retryKey);
      await f.window.reconciled();
      assert.equal(f.state.attachCalls, 2);
      assert.equal(f.state.stopped, 1);
    });
  }
  for (const ending of ['owner change', 'exit'] as const) {
    await t.test(`${ending} during drain`, async t => {
      const f = await createCloseFixture(t, { window: true });
      await f.activateHandover(f.makeOffer());
      const { key, attach } = f.window;
      const release = Promise.withResolvers<void>();
      f.state.stopGate = release.promise;
      key.bind(generateKeyPairSync('ed25519').publicKey);
      const draining = f.window.reconciled();
      while (f.state.stopCalls === 0) await new Promise(resolve => setImmediate(resolve));
      if (ending === 'owner change') f.state.current = false;
      const exited = ending === 'exit' ? attach.close() : undefined;
      release.resolve();
      await draining;
      await exited;
      key.bind(generateKeyPairSync('ed25519').publicKey);
      await f.window.reconciled();
      assert.equal(f.state.stopped, 1);
      assert.equal(f.state.attachCalls, 1, `${ending} during drain must not mount again`);
      assert.equal(attach.attached(), false);
      f.state.current = true;
    });
  }
});

test('production lifecycle retirement between take and active appends abort so Desktop reclaims, and lost authority never fakes it', async t => {
  const triggers = ['owner stop', 'closeOwner', 'close', 'window key change'] as const;
  for (const trigger of triggers) {
    await t.test(trigger, async t => {
      const f = await createCloseFixture(t, { production: true });
      const p = f.production!;
      await f.activateHandover(f.makeOffer(), 'take');
      assert.equal(f.state.starts, 1);
      const before = p.endpoint();
      assert.ok(before);
      if (trigger === 'owner stop') {
        p.stopOwner();
        await settle(() => f.state.stopped === 1 && p.endpoint() === undefined);
      } else if (trigger === 'closeOwner') {
        await p.lifecycle.closeOwner();
      } else if (trigger === 'close') {
        await p.lifecycle.close();
      } else {
        f.window.key.bind(generateKeyPairSync('ed25519').publicKey);
        await settle(() => f.state.stopped === 1 && p.endpoint() !== before);
      }
      assert.equal(f.state.stopped, 1);
      const reclaimed = await f.reclaimPeer('back-' + trigger.replace(/ /g, '-'), 2);
      assert.equal(reclaimed.phase, 'active');
    });
  }
  await t.test('authority lost before close', async t => {
    const f = await createCloseFixture(t, { production: true });
    const p = f.production!;
    await f.activateHandover(f.makeOffer(), 'take');
    f.state.current = false;
    await p.lifecycle.closeOwner().catch(() => {});
    f.state.current = true;
    assert.equal(f.state.stopped, 1);
    await assert.rejects(() => f.reclaimPeer('back-after-lost-authority', 2), /REGIONAL_IM_NOT_HELD/);
  });
});

test('production lifecycle retirement after SSE disconnect between take and active still appends abort, and lost authority never fakes it', async t => {
  const triggers = ['owner stop', 'closeOwner', 'close', 'window key change'] as const;
  for (const trigger of triggers) {
    await t.test(trigger, async t => {
      const f = await createCloseFixture(t, { production: true });
      const p = f.production!;
      const conn = await f.activateHandover(f.makeOffer(), 'take');
      assert.equal(f.state.starts, 1);
      const before = p.endpoint();
      assert.ok(before);
      conn.stop();
      await settle(() => f.state.stopped === 1);
      await assert.rejects(() => f.reclaimPeer('blocked-before-' + trigger.replace(/ /g, '-'), 2));
      if (trigger === 'owner stop') {
        p.stopOwner();
        await settle(() => p.endpoint() === undefined);
      } else if (trigger === 'closeOwner') {
        await p.lifecycle.closeOwner();
      } else if (trigger === 'close') {
        await p.lifecycle.close();
      } else {
        f.window.key.bind(generateKeyPairSync('ed25519').publicKey);
        await settle(() => p.endpoint() !== before);
      }
      const reclaimed = await f.reclaimPeer('back-disconnect-' + trigger.replace(/ /g, '-'), 2);
      assert.equal(reclaimed.phase, 'active');
    });
  }
  await t.test('authority lost after disconnect before close', async t => {
    const f = await createCloseFixture(t, { production: true });
    const p = f.production!;
    const conn = await f.activateHandover(f.makeOffer(), 'take');
    conn.stop();
    await settle(() => f.state.stopped === 1);
    f.state.current = false;
    await p.lifecycle.closeOwner().catch(() => {});
    f.state.current = true;
    await assert.rejects(() => f.reclaimPeer('back-disconnect-lost-authority', 2), /REGIONAL_IM_NOT_HELD/);
  });
});
