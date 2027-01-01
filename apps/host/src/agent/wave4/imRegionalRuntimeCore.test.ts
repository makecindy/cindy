import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createRegionalClientGate } from '../../../../desktop/src/main/im/regionalClientHandoff.js';
import { createRegionalOwnership } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { captureImAccountGeneration } from '../../../../desktop/src/main/im/accountBoundary.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { WechatTaskStore } from '../../../../desktop/src/main/im/wechat/taskStore.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostFeishuCompanionRoutes } from '../../feishu-companion-routes.js';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createEventHub } from '../../events.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import {
  createImRegionalRuntime,
  type RegionalInputs,
  type RegionalOffer,
  type RegionalTeamInputs,
  type RegionalTerm,
} from './imRegionalRuntimeCore.js';

const unused = (): never => assert.fail('unexpected external IM access');
const entry: HostIpcEntry = { channel: 'fixture:change', contractVersion: 1, documentScope: 'connection',
  nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [], result: { type: 'boolean' } };

async function fixture(context: TestContext, proof = true, boundWechat = false) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-regional-core-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = {
    held: false, generation: 0, current: true, events: [] as string[], live: 0,
    starts: 0, stopped: 0, boots: 0, writes: 0, fail: false, refuseStop: false,
    failTeamStartup: false, teamStarts: 0, teamDrains: 0, wait: Promise.resolve(),
    wechatStarts: 0, wechatPolls: 0, wechatStops: 0,
    onDrainStart: undefined as (() => void) | undefined,
    onStopped: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(targetProfile) {
      return { profile: targetProfile, inventory: 'complete', writerPids: [],
        telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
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
  const owner = getActiveDataOwnerPushStamp(), instanceId = 'host';
  const rootDir = ownerScopedUserDataPath();
  await mkdir(rootDir, { recursive: true });
  if (boundWechat) {
    const data = Buffer.alloc(32, 1);
    const store = new WechatTaskStore(client, data);
    await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: 1 });
    const { secrets } = createOwnerScopedImSecretStore({
      userDataDir: () => profile,
      ownerStorageKey: () => dataOwnerStorageKey('fixture'),
      isAvailable: () => true,
      encrypt: value => disk.encrypt(value),
      decrypt: value => disk.decrypt(value),
    });
    assert.ok(secrets.write('wechat_data_key_v1', data.toString('base64')));
    assert.ok(secrets.write('wechat_credentials_epoch', JSON.stringify({
      bindingEpoch: 'epoch',
      botToken: 'fixture',
      ilinkBotId: 'bot',
      userId: 'user',
      baseUrl: 'https://fixture.weixin.qq.com',
      boundAt: 1,
    })));
    store.destroy();
  }
  const telegram = holdImAccountBoundary(profile, owner);
  t.after(() => { telegram.release(); });
  const registered = new Set<unknown>();
  const routes = createHostFeishuCompanionRoutes({ root: rootDir, captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!, maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'], created: unused, patch: unused,
    cardHome: unused, canRun: unused, ensureCanonical: unused, primaryRoute: unused, check: unused });
  t.after(bindImRuntimePorts({ readDefaults: () => IM_DEFAULT_SETTINGS, translate: (key: string) => key, companionRoutes: routes.personal,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver(handler: unknown) {
      if (state.fail) throw Error('wechat disabled');
      registered.add(handler);
      return () => registered.delete(handler);
    } },
  } as unknown as ImRuntimePorts));
  const current = () => state.current, admission = () => occupancy.admission;
  const holdGeneration = () => state.generation, readOwnerStamp = getActiveDataOwnerPushStamp;
  const assertWritable = occupancy.admission.assertCurrent;
  const confirmations = createHostConfirmations({ current });
  t.after(confirmations.close);
  let regional: RegionalInputs | undefined;
  let boundTerm: RegionalTerm | undefined;
  let drainHook = Promise.resolve();
  const teamTerms: RegionalTerm[] = [];
  const ports = {
    credentials: disk, current, admission, holdGeneration, assertWritable,
    captureDocument: (req: Parameters<typeof confirmations.captureDocument>[0]) =>
      confirmations.captureDocument(req, readOwnerStamp, occupancy.admission!),
    sendToDocument: confirmations.sendToDocument,
    instance: () => instanceId, realm: () => 'global',
    register(stamp: typeof owner, lease: typeof occupancy.admission, extra: { regional?: RegionalInputs }) {
      assert.deepEqual(stamp, owner);
      assert.equal(lease, occupancy.admission);
      assert.ok(extra.regional);
      regional = extra.regional;
      regional.bindStartup?.(async (term: RegionalTerm, input: RegionalTeamInputs) => {
        state.teamStarts++;
        teamTerms.push(term);
        boundTerm = term;
        term.onDrain(async () => {
          state.onDrainStart?.();
          await drainHook;
          state.teamDrains++;
          if (boundTerm === term) boundTerm = undefined;
        });
        input.transports.wechat().scope.assertCurrent();
        if (state.failTeamStartup) throw Error('team startup failed');
        term.assertCurrent();
      });
    },
  };
  const proofs: number[] = [];
  const offer: RegionalOffer = {
    teammatesDrained: proof ? row => {
      assert.equal(row.phase, 'active');
      proofs.push(row.epoch);
      return row.target === instanceId;
    } : undefined,
    version: 1, peerInstance: 'desktop', assertReady: assertWritable,
    pair: { attach() {
      assert.equal(state.live, 0);
      state.starts++;
      return async () => {
        if (state.refuseStop) throw Error('stop unconfirmed');
        await state.wait;
        state.stopped++;
        state.onStopped?.();
      };
    }, media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }, files: { stage: unused },
      personalChannelChanged: unused, stream: unused, socket: unused,
      fetch: unused, isPackaged: false },
    wechat: { host: { paths: { feishuMediaDir: rootDir }, ipc: { handle: unused, throwIpcError: unused, broadcast(channel) { state.events.push(channel); } }, httpPostForm: unused },
      fetch: boundWechat ? async (url, init, check) => {
        check();
        const target = new URL(url);
        assert.equal(target.hostname, 'fixture.weixin.qq.com');
        if (target.pathname.endsWith('/getupdates')) {
          state.wechatPolls++;
          await new Promise<void>(resolve => {
            if (init.signal?.aborted) resolve();
            else init.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          throw init.signal?.reason ?? Error('aborted');
        }
        if (target.pathname.endsWith('/notifystart')) state.wechatStarts++;
        else if (target.pathname.endsWith('/notifystop')) state.wechatStops++;
        else unused();
        return Response.json({ ret: 0 });
      } : unused,
      settings: { botActive: unused, changed: unused }, version: '1.0.0', publishExpiry: unused,
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' }, isCompatibilityDisabled: () => false },
    team: {
      runtime: { archiveLanes: unused, directDeliveryDirectory: unused, clearDirectDeliveries: unused,
        readWechatChannelSettings: unused, writeWechatBinding: unused, assertWritable,
        onConnectionsChanged: () => state.events.push('changed'), onWechatSettingsChanged: unused,
        updateRoutingIdentity: unused,
        log: { info: () => {}, warn: () => {}, error: () => state.events.push('start failed') } },
      transports: { media: () => undefined, files: () => undefined, reportDeliveryFailure: unused,
        personalFeishuIm: unused, fetch: unused, socket: unused, stream: unused },
      registration: {
        postForm: unused, getJson: unused, feishuStatus: unused, wecomStatus: unused,
      },
      personal: { channel: { switchReplyTarget: unused, emitChanged: unused }, get authDeps(): never { return unused(); },
        pluginEngineName: unused, telegramContextId: unused, feishuRegistration: unused }, adopt: unused,
    },
  };
  assert.equal(createImRegionalRuntime(ports), undefined);
  assert.equal(createImRegionalRuntime(ports, { ...offer, pair: { ...offer.pair, socket: undefined } }), undefined);
  assert.equal(state.starts, 0);
  const center = createImRegionalRuntime(ports, offer)!;
  assert.ok(regional);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const route = createHostIpcRoute({ instanceId, readOwnerStamp, entries: [entry], assertWritable,
    bindings: {
      [entry.channel]: async () => {
        const term = regional!.captureTerm!();
        const check = () => term.assertCurrent();
        check();
        entered.resolve();
        await release.promise;
        check();
        state.writes++;
        return true;
      },
    } });
  const token = randomUUID();
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp, ipcRoute: route, regionalHandover: () => center.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(() => { stop(); }, stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function connect() {
    const id = randomUUID(), document = randomUUID(), ready = Promise.withResolvers<void>();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(next) { if (next.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const post = (api: string, body: object, item = entry) => fetch(url + '/api/' + api, { method: 'POST',
      headers: { ...headers, 'x-cindy-ipc-document': document, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(item) }, body: JSON.stringify({ ...body, owner }) });
    const opened = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = (await opened.json()).result;
    const connectionId = createHash('sha256').update(JSON.stringify([id, document, documentTicket])).digest('hex');
    return {
      connectionId, stop: stream.stop, write: () => post('ipc/fixture%3Achange', { args: [], documentTicket }),
      async request(operation: string, operationId = 'move', epoch = 2) {
        const response = await post('im/regional-handover', { documentTicket, operation, operationId, epoch,
          preflight: true, profile, realm: 'global', peerInstance: 'desktop' });
        if (!response.ok) throw Error('control ' + response.status);
        return (await response.json()).result;
      },
    };
  }
  const a = await connect(), b = await connect();
  const gate = createRegionalClientGate();
  const stopping = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>();
  gate.enable({ identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: 'desktop' },
    lifetime: occupancy.admission, control: { peerInstance: instanceId, connectionId: a.connectionId,
      assertCurrent: assertWritable, assertConnectionCurrent: assertWritable }, imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({ platform, identity: () => platform,
      async start() { state.live++; state.boots++; },
      async close() { stopping.resolve(); await stopped.promise; state.live--; } })),
    async quiesce() { assertWritable(); }, serialize: fn => fn() });
  t.after(async () => {
    release.resolve(); stopped.resolve(); state.refuseStop = false;
    await center.close();
    if (gate.phase() === 'local') await gate.handover('cleanup', 3);
  });
  await gate.reclaim('boot', 0);
  assert.equal(state.live, 3);
  state.held = true;
  await assert.rejects(a.request('query'));
  state.held = false;
  assert.equal(await a.request('query'), null);
  const transfer = gate.handover('move', 1);
  await stopping.promise;
  await assert.rejects(a.request('take'));
  assert.equal(state.starts, 0);
  stopped.resolve();
  assert.equal((await transfer).phase, 'drained');
  await assert.rejects(b.request('take'));
  return {
    a, b, gate, center, state, telegram, registered, entered, release, proofs,
    regional: regional!, teamTerms, setDrainHook(next: Promise<void>) { drainHook = next; },
    reclaimHost(operationId: string, expectedEpoch: number) {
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
        connectionId: a.connectionId,
        assertCurrent: assertWritable,
        assertConnectionCurrent: assertWritable,
      };
      const recovered = replacement.recover(control, operationId, expectedEpoch);
      return {
        receipt: recovered.receipt,
        activate: () => replacement.active(control, operationId, recovered.receipt.epoch),
        release: () => replacement.releaseRetired(),
      };
    },
  };
}

test('one native handover survives a lost active reply and drains both windows before release', async t => {
  const f = await fixture(t);
  const { request } = f.a;
  assert.equal((await request('take')).phase, 'take');
  assert.throws(f.center.capture);
  await request('active');
  await f.center.whenTeammatesReady();
  await assert.rejects(f.b.request('prepare', 'foreign', 2));
  assert.equal((await request('query')).phase, 'active');
  assert.equal((await request('take')).phase, 'active');
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.teamStarts, 1);
  const wx = f.center.capture().wx;
  f.telegram.release();
  wx.wechat().scope.assertCurrent();
  assert.notEqual(captureImAccountGeneration(), null);
  const job = f.a.write();
  await Promise.race([f.entered.promise, job.then(async r => assert.fail(await r.text()))]);
  const waitDrain = Promise.withResolvers<void>();
  f.setDrainHook(waitDrain.promise);
  assert.equal((await request('prepare', 'back', 2)).phase, 'prepare');
  assert.throws(() => wx.wechat());
  assert.throws(() => f.regional.captureTerm!());
  await assert.rejects(request('drained', 'back', 3));
  waitDrain.resolve();
  f.release.resolve();
  assert.equal((await job).ok, false);
  assert.equal((await request('drained', 'back', 3)).phase, 'drained');
  assert.equal(f.state.teamDrains, 1);
  f.state.held = true;
  f.state.generation++;
  f.state.held = false;
  assert.equal((await f.b.write()).ok, false);
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.registered.size, 0);
});

test('failed startup keeps the lock until all stops finish and the original peer reclaims once', async t => {
  const f = await fixture(t);
  f.state.fail = true;
  f.state.refuseStop = true;
  await assert.rejects(f.a.request('take'));
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.stopped, 0);
  assert.equal(f.state.teamStarts, 0);
  await assert.rejects(f.gate.reclaim('restore', 2));
  f.state.refuseStop = false;
  await assert.rejects(f.a.request('abort'));
  assert.equal((await f.a.request('abort')).phase, 'abort');
  assert.equal(f.state.stopped, 1);
  await f.gate.reclaim('restore', 2);
  assert.equal(f.state.boots, 6);
  await assert.rejects(f.gate.reclaim('restore', 2));
  f.telegram.assertCurrent();
});

test('hold allows receipt lookup only, resumption needs a new epoch and account change retires both', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();
  f.release.resolve();
  assert.equal((await f.b.write()).ok, true);
  const original = f.center.capture().wx;
  assert.equal(f.state.writes, 1);
  assert.ok(f.state.events.includes('wechatBot:state-changed'));
  f.state.held = true;
  f.state.generation++;
  await f.center.pause();
  assert.equal((await f.a.request('query')).phase, 'active');
  f.telegram.assertCurrent();
  assert.throws(original.wechat);
  assert.throws(() => f.regional.captureTerm!());
  assert.equal(f.state.teamDrains, 1);
  f.state.held = false;
  f.center.resume();
  await assert.rejects(f.b.request('take', 'resume', 3));
  assert.equal((await f.a.request('take', 'resume', 3)).phase, 'take');
  await f.a.request('active', 'resume', 3);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  assert.equal(f.state.teamStarts, 2);
  assert.notEqual(f.teamTerms[0], f.teamTerms[1]);
  commitVolatileAppSession('cloud', 'other', true);
  assert.throws(f.center.capture);
  assert.throws(() => f.regional.captureTerm!());
  await assert.rejects(f.a.request('query'));
  await f.center.close();
  assert.equal(f.state.stopped, 2);
  assert.equal(f.state.teamDrains, 2);
});

test('regional drain alone never starts or admits teammates without a full drain proof', async t => {
  const f = await fixture(t, false);
  await f.a.request('take');
  assert.equal((await f.a.request('active')).phase, 'active');
  await assert.rejects(f.center.whenTeammatesReady());
  assert.equal(f.state.teamStarts, 0);
  assert.throws(() => f.regional.captureTerm!());
  assert.equal((await f.b.write()).ok, false);
  assert.equal(f.state.writes, 0);
  await f.center.close();
});

test('active starts bound teammate callback once per epoch and pause drains before re-entry', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  assert.equal(f.state.teamStarts, 0);
  assert.deepEqual(f.proofs, []);
  await f.a.request('active');
  await f.center.whenTeammatesReady();
  assert.deepEqual(f.proofs, [2]);
  assert.equal(f.state.teamStarts, 1);
  f.regional.captureTerm!().assertCurrent();
  await f.a.request('active');
  assert.equal(f.state.teamStarts, 1);
  await f.center.pause();
  assert.equal(f.state.teamDrains, 1);
  assert.equal(f.teamTerms[0].signal.aborted, true);
  f.center.resume();
  await f.a.request('take', 'resume', 3);
  await f.a.request('active', 'resume', 3);
  await f.center.whenTeammatesReady();
  assert.deepEqual(f.proofs, [2, 3]);
  assert.equal(f.state.teamStarts, 2);
  assert.equal(f.teamTerms[1].signal.aborted, false);
  await f.center.close();
  assert.equal(f.state.teamDrains, 2);
  assert.equal(f.teamTerms[1].signal.aborted, true);
});

test('failed teammate startup prevents readiness, drains partial startup and lets peer reclaim', async t => {
  const f = await fixture(t);
  f.state.failTeamStartup = true;
  await f.a.request('take');
  await f.a.request('active');
  await assert.rejects(f.center.whenTeammatesReady());
  assert.throws(() => f.regional.captureTerm!());
  await f.a.request('abort');
  assert.equal(f.state.stopped, 1);
  assert.equal(f.state.teamDrains, 1);
  await f.gate.reclaim('restore', 2);
  assert.equal(f.state.live, 3);
});

test('failed pause keeps the original lock owner across premature resume, retries pause to release, and recovers on a fresh epoch without dual writers', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.teamStarts, 1);
  assert.equal(f.state.live, 0);

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  await assert.rejects(f.center.pause());
  assert.equal(f.state.stopped, 0);
  assert.throws(f.center.capture);
  assert.throws(() => f.regional.captureTerm!());
  await assert.rejects(f.gate.reclaim('dual-during-failed-pause', 2));
  assert.equal((await f.a.request('query')).phase, 'active');

  f.state.held = false;
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);
  await assert.rejects(f.a.request('take', 'premature', 3));
  await assert.rejects(f.gate.reclaim('dual-after-premature-resume', 2), /Regional IM lease is occupied/);
  assert.throws(() => f.reclaimHost('dual-host-after-premature-resume', 2), /Regional IM lease is occupied/);
  assert.equal((await f.a.request('query')).phase, 'active');
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.stopped, 0);

  f.state.refuseStop = false;
  const waitRetryDrain = Promise.withResolvers<void>();
  f.setDrainHook(waitRetryDrain.promise);
  const retryPause = f.center.pause();
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);
  await assert.rejects(f.gate.reclaim('dual-during-retry-pause', 2), /Regional IM lease is occupied/);
  waitRetryDrain.resolve();
  await retryPause;
  assert.equal(f.state.stopped, 1);
  assert.ok(f.state.teamDrains >= 1);
  f.telegram.assertCurrent();

  f.center.resume();
  await assert.rejects(f.a.request('take', 'resume', 2));
  await assert.rejects(f.b.request('take', 'resume', 3));
  assert.equal((await f.a.request('take', 'resume', 3)).phase, 'take');
  await f.a.request('active', 'resume', 3);
  await f.center.whenTeammatesReady();
  f.center.resume();
  f.center.capture().wx.wechat().scope.assertCurrent();
  assert.equal(f.state.starts, 2);
  assert.equal(f.state.teamStarts, 2);
  assert.notEqual(f.teamTerms[0], f.teamTerms[1]);
  await assert.rejects(f.gate.reclaim('dual-while-recovered', 3), /Regional IM lease is occupied/);

  f.state.generation++;
  await assert.rejects(f.a.request('prepare', 'stale-generation', 3));

  await f.center.close();
  assert.equal(f.state.stopped, 2);
  const reclaimed = f.reclaimHost('reclaim-after-recovery-close', 3);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.receipt.epoch, 4);
    assert.equal(reclaimed.activate().phase, 'active');
    await assert.rejects(f.gate.reclaim('dual-with-reclaimed-host', 4), /Regional IM lease is occupied/);
  } finally {
    reclaimed.release();
  }
});

test('failed pause followed by premature resume still lets a later close release the original lease for peer reclaim', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  await assert.rejects(f.center.pause());

  f.state.held = false;
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);
  await assert.rejects(f.gate.reclaim('blocked-before-close', 2), /Regional IM lease is occupied/);
  assert.throws(() => f.reclaimHost('blocked-host-before-close', 2), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  await f.center.close();
  assert.equal(f.state.stopped, 1);
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);

  const reclaimed = f.reclaimHost('reclaim-after-close', 2);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.receipt.epoch, 3);
    assert.equal(reclaimed.activate().phase, 'active');
    await assert.rejects(f.a.request('take', 'after-reclaim', 4));
    await assert.rejects(f.gate.reclaim('dual-after-close-reclaim', 3), /Regional IM lease is occupied/);
  } finally {
    reclaimed.release();
  }
});

async function eventually<T>(attempt: () => Promise<T>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise(resolve => setImmediate(resolve));
    }
  }
}

test('SSE disconnect drains the Host and writes abort so the Desktop reclaims without waiting for close', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();

  const disconnectDrained = Promise.withResolvers<void>();
  f.state.onStopped = disconnectDrained.resolve;
  f.a.stop();
  await disconnectDrained.promise;
  assert.equal(f.state.stopped, 1);

  const peer = await eventually(() => f.gate.reclaim('peer-after-disconnect', 2));
  assert.equal(peer.phase, 'active');
  assert.equal(peer.epoch, 3);
  assert.equal(peer.holder, 'desktop');
  assert.equal(f.gate.phase(), 'local');
  assert.equal(f.state.live, 3);
  await f.gate.retireLocal();
  assert.equal(f.gate.phase(), 'idle');
});

test('after SSE disconnect the Host resumes from its own abort on another connection', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();

  const disconnectDrained = Promise.withResolvers<void>();
  f.state.onStopped = disconnectDrained.resolve;
  f.a.stop();
  await disconnectDrained.promise;

  const resumed = await eventually(() => f.b.request('take', 'resume', 3));
  assert.equal(resumed.phase, 'take');
  assert.equal((await f.b.request('active', 'resume', 3)).phase, 'active');
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  await assert.rejects(f.gate.reclaim('blocked-while-host-serves', 3));
});

test('SSE disconnect with bound WeChat releases the lock so Desktop can reclaim', async t => {
  const f = await fixture(t, true, true);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();
  assert.deepEqual([f.state.wechatStarts, f.state.wechatPolls, f.state.wechatStops], [1, 1, 0]);

  const disconnectDrained = Promise.withResolvers<void>();
  f.state.onStopped = disconnectDrained.resolve;
  f.a.stop();
  await disconnectDrained.promise;
  assert.equal(f.state.stopped, 1);

  const peer = await eventually(() => f.gate.reclaim('peer-after-wechat-disconnect', 2));
  assert.equal(peer.phase, 'active');
  assert.equal(peer.epoch, 3);
  assert.equal(peer.holder, 'desktop');
  assert.equal(f.gate.phase(), 'local');
  assert.equal(f.state.live, 3);
  assert.equal(f.state.wechatStops, 0);
  await f.gate.retireLocal();
  assert.equal(f.gate.phase(), 'idle');
});

test('SSE disconnect with bound WeChat lets Host resume, preserves normal stop notification, and allows logout close', async t => {
  const f = await fixture(t, true, true);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();
  assert.deepEqual([f.state.wechatStarts, f.state.wechatStops], [1, 0]);

  const firstDisconnect = Promise.withResolvers<void>();
  f.state.onStopped = firstDisconnect.resolve;
  f.a.stop();
  await firstDisconnect.promise;

  const resumed = await eventually(() => f.b.request('take', 'resume', 3));
  assert.equal(resumed.phase, 'take');
  assert.equal((await f.b.request('active', 'resume', 3)).phase, 'active');
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  assert.equal(f.state.wechatStarts, 2);
  assert.equal(f.state.wechatStops, 0);

  f.state.held = true;
  f.state.generation++;
  await f.center.pause();
  assert.equal(f.state.wechatStops, 1);

  f.state.held = false;
  f.center.resume();
  assert.equal((await f.b.request('take', 'resume-after-hold', 4)).phase, 'take');
  assert.equal((await f.b.request('active', 'resume-after-hold', 4)).phase, 'active');
  await f.center.whenTeammatesReady();
  assert.equal(f.state.wechatStarts, 3);

  const secondDisconnect = Promise.withResolvers<void>();
  f.state.onStopped = secondDisconnect.resolve;
  f.b.stop();
  await secondDisconnect.promise;

  commitVolatileAppSession('cloud', 'other', true);
  await f.center.close();
  assert.equal(f.state.stopped, 3);
  assert.equal(f.state.wechatStops, 1);
});

test('concurrent hold during SSE disconnect drain preserves previousConnectionLost for reconnect recovery', async t => {
  const f = await fixture(t);
  await f.a.request('take');
  await f.a.request('active');
  await f.center.whenTeammatesReady();

  const drainStarted = Promise.withResolvers<void>();
  const waitDrain = Promise.withResolvers<void>();
  const disconnectDrained = Promise.withResolvers<void>();
  f.setDrainHook(waitDrain.promise);
  f.state.onDrainStart = drainStarted.resolve;
  f.state.onStopped = disconnectDrained.resolve;

  f.a.stop();
  await drainStarted.promise;
  const paused = f.center.pause();
  waitDrain.resolve();
  await Promise.all([disconnectDrained.promise, paused]);

  f.center.resume();
  const recovered = await f.b.request('take', 'reconnect-after-overlap', 3);
  assert.equal(recovered.phase, 'take');
  assert.equal(recovered.epoch, 3);
  await f.b.request('active', 'reconnect-after-overlap', 3);
  await f.center.whenTeammatesReady();
  await f.center.close();
});

test('SSE disconnect during take startup failure still retires cleanly so Desktop can reclaim', async t => {
  const f = await fixture(t);
  f.state.fail = true;
  const takeRejected = assert.rejects(f.a.request('take'));
  void takeRejected.catch(() => {});
  await eventually(async () => {
    const taken = f.gate.ledgerTail();
    assert.ok(taken?.epoch === 2 && taken.holder === 'host');
  });
  f.a.stop();
  await takeRejected;

  const peer = await eventually(() => f.gate.reclaim('peer-after-take-startup-disconnect', 2));
  assert.equal(peer.phase, 'active');
  assert.equal(peer.epoch, 3);
  assert.equal(peer.holder, 'desktop');
  await f.gate.retireLocal();
  assert.equal(f.gate.phase(), 'idle');
});
