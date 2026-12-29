import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BlueBubblesIM, DiscordIM } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createRegionalClientGate } from '../../../../desktop/src/main/im/regionalClientHandoff.js';
import { createRegionalOwnership } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { captureImAccountGeneration } from '../../../../desktop/src/main/im/accountBoundary.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostFeishuCompanionRoutes } from '../../feishu-companion-routes.js';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createEventHub } from '../../events.mjs';
import { IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import { getImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import { addBotImConnectionRecord, readBotImConnection, removeBotImConnectionRecord, secretKeyPrefixFor, updateBotImConnectionRecord } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { serializeTeammateChange } from '../im-teammate-sources.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from './runtimeOwners.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import { createImRegionalRuntime, type RegionalOffer } from './imRegionalRuntimeCore.js';

const unused = (): never => assert.fail('unexpected external IM access');
const entry: HostIpcEntry = { channel: 'fixture:change', contractVersion: 1, documentScope: 'connection',
  nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [], result: { type: 'boolean' } };

const commands = ['list', 'list-discord-channels', 'list-groups', 'get-imessage-config', 'update-imessage-config', 'set-discord-channel-access',
  'set-group-activation', 'feishu-registration-begin', 'feishu-registration-cancel', 'wecom-registration-begin', 'wecom-registration-cancel'];
const entries: HostIpcEntry[] = commands.map(name => ({ ...entry, channel: 'botImConnection:' + name,
  params: name === 'list' ? [] : [{ type: 'json' }], result: { type: 'json' } }));

async function fixture(context: TestContext, proof = true) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-runtime-owners-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { pending: false, failTransport: false, held: false, generation: 0, current: true, events: [] as string[], live: 0, starts: 0, stopped: 0, boots: 0, writes: 0, fail: false, refuseStop: false, wait: Promise.resolve(), feishuInterval: 1 };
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
  const owner = getActiveDataOwnerPushStamp(), instanceId = 'host';
  const rootDir = ownerScopedUserDataPath();
  await mkdir(rootDir, { recursive: true });
  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES ('bot','test',1,1,1)").run();
  const secrets = createOwnerScopedImSecretStore({ userDataDir: () => profile, ownerStorageKey: () => dataOwnerStorageKey('fixture'),
    isAvailable: () => true, readOnlyRecovery: true, encrypt: value => disk.encrypt(value), decrypt: value => disk.decrypt(value) }).secrets;
  const polls = { feishu: 0, wecom: 0 };
  const statuses: string[] = [];
  const waiting = Promise.withResolvers<void>(), scanned = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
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
  const docs = createHostConfirmations({ current });
  t.after(docs.close);
  const owners = createWave4RuntimeOwners({ profileDir: profile, instanceId, admission, readOwnerStamp,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: holdGeneration, assertWritable,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease) });
  const confirmations = owners.bindConfirmations(docs);
  (await owners.beginStartup())({ current, im: { official: () => null }, rotate: unused,
    batch: {}, second: { credentials: disk, records: { publish: unused, busy: unused } } } as unknown as Wave4OwnerSources);
  t.after(owners.retire);
  const ports = { credentials: disk, current, admission, holdGeneration, assertWritable,
    captureDocument: confirmations.captureDocument, sendToDocument: confirmations.sendToDocument,
    instance: () => instanceId, realm: () => 'global', register: owners.registerOwnerPorts };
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
      };
    }, media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }, files: { stage: unused },
      personalChannelChanged: unused, stream: unused, socket: unused,
      fetch: unused, isPackaged: false },
    wechat: { host: { paths: { feishuMediaDir: rootDir }, ipc: { handle: unused, throwIpcError: unused, broadcast(channel) { state.events.push(channel); } }, httpPostForm: unused },
      fetch: unused, settings: { botActive: unused, changed: unused }, version: '1.0.0', publishExpiry: unused,
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' }, isCompatibilityDisabled: () => false },
    team: {
      runtime: { archiveLanes: unused, directDeliveryDirectory: unused, clearDirectDeliveries: unused,
        readWechatChannelSettings: unused, writeWechatBinding: unused, assertWritable,
        onConnectionsChanged: () => state.events.push('changed'), onWechatSettingsChanged: unused,
        updateRoutingIdentity: (id, botContextId, check) => updateBotImConnectionRecord(id, { botContextId }, check),
        log: { info: () => {}, warn: () => {}, error: () => state.events.push('start failed') } },
      transports: { media: () => { if (state.failTransport) throw Error('transport refused'); return undefined; }, files: () => undefined, reportDeliveryFailure: unused,
        personalFeishuIm: unused, fetch: unused, socket: unused, stream: unused },
      registration: {
        async postForm(_url, form) {
          if (form.get('action') === 'begin') return { status: 200, body: { device_code: 'fixture', user_code: 'test', interval: state.feishuInterval } };
          polls.feishu++;
          if (state.pending && polls.feishu === 1) return { status: 200, body: { error: 'authorization_pending' } };
          waiting.resolve();
          await late.promise;
          return { status: 200, body: { client_id: 'late', client_secret: 'fixture' } };
        },
        async getJson(url) {
          if (!url.includes('query_result')) return { status: 200, body: { data: { scode: 'fixture', auth_url: 'https://work.weixin.qq.com/fixture' } } };
          polls.wecom++;
          return { status: 200, body: { data: { status: 'scanned' } } };
        },
        feishuStatus(status) { statuses.push('feishu-' + status.status); },
        wecomStatus(_owner, status) {
          statuses.push('wecom-' + status.status);
          if (status.status === 'scanned') scanned.resolve();
        },
      },
      personal: { channel: { switchReplyTarget: unused, emitChanged: unused }, get authDeps(): never { return unused(); },
        pluginEngineName: unused, telegramContextId: unused, feishuRegistration: unused }, adopt: unused,
    },
  };
  assert.equal(createImRegionalRuntime(ports), undefined);
  assert.equal(createImRegionalRuntime(ports, { ...offer, pair: { ...offer.pair, socket: undefined } }), undefined);
  assert.equal(state.starts, 0);
  const center = createImRegionalRuntime(ports, offer)!;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const invoked = new Map<string, PromiseWithResolvers<void>>();
  const invocation = (channel: string) => {
    let pending = invoked.get(channel);
    if (!pending) invoked.set(channel, pending = Promise.withResolvers<void>());
    return pending;
  };
  const route = createHostIpcRoute({ instanceId, readOwnerStamp, entries: [entry, ...entries], assertWritable,
    bindings: { ...Object.fromEntries(entries.map(({ channel }) => [channel, ((args, ctx) => {
      const run = owners.capture(ctx)?.operation('im', channel);
      assert.ok(run);
      const result = run(args);
      if (channel.endsWith('update-imessage-config')) queued.resolve();
      invocation(channel).resolve();
      return result;
    }) satisfies import('../../ipc-bindings/index.js').HostIpcBinding])), [entry.channel]: async (_, ctx) => {
      const view = owners.capture(ctx)!.teammate()!;
      return view.runChange(async check => {
        entered.resolve();
        await release.promise;
        check();
        state.writes++;
        return true;
      });
    } } });
  const token = randomUUID();
  const disconnected = Promise.withResolvers<void>();
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp, ipcRoute: route, regionalHandover: () => center.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(() => { stop(); disconnected.resolve(); }, stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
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
      onEvent() {}, onState(state) { if (state.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const post = (api: string, body: object, item = entry) => fetch(url + '/api/' + api, { method: 'POST',
      headers: { ...headers, 'x-cindy-ipc-document': document, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(item) }, body: JSON.stringify({ ...body, owner }) });
    const opened = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = (await opened.json()).result;
    const connectionId = createHash('sha256').update(JSON.stringify([id, document, documentTicket])).digest('hex');
    const call = async (name: string, arg?: unknown) => {
      const item = entries[commands.indexOf(name)]!;
      const response = await post('ipc/' + encodeURIComponent(item.channel), { documentTicket, args: arg === undefined ? [] : [arg] }, item);
      const body = await response.json();
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    };
    return { call, retire: () => post('ipc/internal%3Adocument-lifetime', { operation: 'retire', ticket: documentTicket }),
      connectionId, stop: stream.stop, write: () => post('ipc/fixture%3Achange', { args: [], documentTicket }),
      async request(operation: string, operationId = 'move', epoch = 2) {
        const response = await post('im/regional-handover', { documentTicket, operation, operationId, epoch,
          preflight: true, profile, realm: 'global', peerInstance: 'desktop' });
        if (!response.ok) throw Error('control ' + response.status);
        return (await response.json()).result;
      } };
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
    late.resolve(); release.resolve(); stopped.resolve(); state.refuseStop = false;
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
  const activate = async () => { await a.request('take'); await a.request('active'); await center.whenTeammatesReady(); };
  return { db: opened.db, transports: offer.team.transports, queued: queued.promise, invoked: (channel: string) => invocation(channel).promise,
    disk, a, b, gate, center, state, telegram, registered, entered, release, activate,
    proofs, disconnected, ledger: path.join(rootDir, 'bot-im-connections.json'),
    statuses, polls, waiting, scanned, late, secrets, lose: occupancy.release,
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
    } };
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
  const wx = f.center.capture().wx;
  f.telegram.release();
  wx.wechat().scope.assertCurrent();
  assert.notEqual(captureImAccountGeneration(), null);
  const job = f.a.write();
  await Promise.race([f.entered.promise, job.then(async r => assert.fail(await r.text()))]);
  assert.equal((await request('prepare', 'back', 2)).phase, 'prepare');
  assert.throws(() => wx.wechat());
  await assert.rejects(request('drained', 'back', 3));
  f.release.resolve();
  assert.equal((await job).ok, false);
  assert.equal((await request('drained', 'back', 3)).phase, 'drained');
  f.state.held = true;
  f.state.generation++;
  f.state.held = false;
  assert.equal((await f.b.write()).ok, false);
  t.diagnostic('callbacks: ' + f.state.writes);
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.stopped, 1);
  assert.equal(f.registered.size, 0);
});

test('failed startup keeps the lock until all stops finish and the original peer reclaims once', async t => {
  const f = await fixture(t);
  f.state.fail = f.state.refuseStop = true;
  await assert.rejects(f.a.request('take'));
  assert.equal(f.state.starts, 1);
  await assert.rejects(f.gate.reclaim('restore', 2));
  f.state.refuseStop = false;
  await assert.rejects(f.a.request('abort'));
  assert.equal((await f.a.request('abort')).phase, 'abort');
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
  f.state.held = false;
  f.center.resume();
  await assert.rejects(f.b.request('take', 'resume', 3));
  assert.equal((await f.a.request('take', 'resume', 3)).phase, 'take');
  await f.a.request('active', 'resume', 3);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  commitVolatileAppSession('cloud', 'other', true);
  assert.throws(f.center.capture);
  await assert.rejects(f.a.request('query'));
  await f.center.close();
  assert.equal(f.state.stopped, 2);
});

test('regional drain alone never starts or admits teammates without a full drain proof', async t => {
  const f = await fixture(t, false);
  const row = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  await f.a.request('take');
  assert.equal((await f.a.request('active')).phase, 'active');
  await assert.rejects(f.center.whenTeammatesReady());
  await assert.rejects(f.a.call('list'));
  assert.equal((await f.b.write()).ok, false);
  assert.ok(!getImOrchestrator('discord#' + row.id));
  assert.equal(f.state.writes, 0);
});

test('a missing teammate transport after active drains the team, writes abort and releases the lease without a peer abort', async t => {
  const f = await fixture(t);
  const row = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  f.state.failTransport = true;
  await f.a.request('take');
  await f.a.request('active');
  await assert.rejects(f.center.whenTeammatesReady(), new RegExp('IM_CONNECTION_START_FAILED discord ' + row.id));
  await assert.rejects(f.a.call('list'));
  assert.ok(f.state.events.includes('start failed'));
  assert.equal(f.state.stopped, 1);
  assert.ok(!getImOrchestrator('discord#' + row.id));
  const released = await f.a.request('query');
  assert.equal(released.phase, 'abort');
  assert.equal(released.holder, 'host');
  await f.gate.reclaim('restore', 2);
  assert.equal(f.state.live, 3);
  assert.equal(f.gate.phase(), 'local');
});

test('failed pause drain preserves the wired session and lease across premature resume until retry pause or close succeeds', async t => {
  const f = await fixture(t);
  const row = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  await f.activate();
  assert.ok(getImOrchestrator('discord#' + row.id));

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  await assert.rejects(f.center.pause());
  assert.equal(f.state.stopped, 0);

  f.state.held = false;
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);
  await assert.rejects(f.a.request('take', 'premature', 3));
  await assert.rejects(f.gate.reclaim('dual-after-premature-resume', 2), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  await f.center.pause();
  assert.equal(f.state.stopped, 1);
  assert.ok(!getImOrchestrator('discord#' + row.id));

  f.center.resume();
  await f.a.request('take', 'resume', 3);
  await f.a.request('active', 'resume', 3);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.starts, 2);
  assert.ok(getImOrchestrator('discord#' + row.id));

  f.state.held = true;
  f.state.generation++;
  f.state.refuseStop = true;
  await assert.rejects(f.center.pause());
  f.state.held = false;
  assert.throws(() => f.center.resume(), /PRECONDITION_FAILED/);
  await assert.rejects(f.gate.reclaim('dual-before-retry-close', 3), /Regional IM lease is occupied/);

  f.state.refuseStop = false;
  await f.center.close();
  assert.equal(f.state.stopped, 2);
  assert.ok(!getImOrchestrator('discord#' + row.id));
  const reclaimed = f.reclaimHost('reclaim-after-wired-close', 3);
  try {
    assert.equal(reclaimed.receipt.phase, 'take');
    assert.equal(reclaimed.receipt.epoch, 4);
    assert.equal(reclaimed.activate().phase, 'active');
  } finally {
    reclaimed.release();
  }
});

test('regional live reports the exact failed init and retires the original instance', async t => {
  const f = await fixture(t);
  const { id } = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  t.mock.method(DiscordIM.prototype, 'init', async () => { throw Error('sensitive detail'); });
  await assert.rejects(f.activate(), { message: 'IM_CONNECTION_START_FAILED discord ' + id });
  await f.center.close();
  assert.ok(!getImOrchestrator('discord#' + id));
});

test('regional live differentiates missing iMessage config from a missing transport', async t => {
  const f = await fixture(t);
  const add = () => addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const empty = await add();
  await f.activate();
  await assert.rejects(f.b.call('get-imessage-config', empty), /BLUEBUBBLES_CONFIG_MISSING/);
  await assert.rejects(f.a.call('get-imessage-config', await add()), /IM_CONNECTION_NOT_LIVE/);
});

test('regional iMessage settings wait for a companion delete without blocking what that delete still has to do', async t => {
  const f = await fixture(t);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const config = { serverUrl: 'http://127.0.0.1:5678', ownerAddress: 'owner@example.test', chatGuids: ['any;-;owner@example.test'], listenHost: '127.0.0.1', listenPort: 18747 };
  assert.ok(f.secrets.write(secretKeyPrefixFor(im.id) + 'bluebubbles-config', JSON.stringify(config)));
  t.mock.method(BlueBubblesIM.prototype, 'init', async () => {});
  await f.activate();
  let saving!: Promise<void>;
  await withBotProfileLocks(['bot'], async () => {
    saving = assert.rejects(f.a.call('update-imessage-config', { id: im.id, config }), /NOT_FOUND|IM_CONNECTION_CHANGED/);
    await f.queued;
    // real-wait: give the save time to reach the lock this delete is holding
    await new Promise(resolve => setTimeout(resolve, 200));
    await Promise.race([serializeTeammateChange(() => removeBotImConnectionRecord(im.id)),
      // real-wait: a blocked delete must fail here instead of hanging the whole file
      new Promise((_, reject) => { setTimeout(reject, 5_000, new Error('the delete is stuck behind the settings change')).unref(); })]);
  });
  await saving;
  assert.equal(readBotImConnection(im.id), null);
});

test('regional group activation accepts a second toggle queued behind a committing one', async t => {
  const f = await fixture(t);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  await f.activate();
  const locked = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(f.ledger + '.lock', { label: 'fixture-holder', waitMs: 5_000 }, async () => {
    locked.resolve();
    await unlock.promise;
  });
  await locked.promise;
  t.mock.method(BlueBubblesIM.prototype, 'groupAuthorization', () => { reached.resolve(); return null; });
  const first = f.a.call('set-group-activation', { id: im.id, chatId: 'iMessage;+;group-a', mode: 'always' });
  await reached.promise;
  const second = f.b.call('set-group-activation', { id: im.id, chatId: 'iMessage;+;group-b', mode: 'always' });
  unlock.resolve();
  await holder;
  assert.deepEqual(await first, { connectionId: im.id, groups: [] });
  assert.deepEqual(await second, { connectionId: im.id, groups: [] });
  assert.deepEqual(readBotImConnection(im.id)?.groupActivation, { 'iMessage;+;group-a': 'always', 'iMessage;+;group-b': 'always' });
  assert.deepEqual(JSON.parse(await readFile(f.ledger, 'utf8')).connections[im.id].groupActivation,
    { 'iMessage;+;group-a': 'always', 'iMessage;+;group-b': 'always' });
});

test('regional group activation writes only through the live team, reads back the stored mode and refuses a grant lost before commit', async t => {
  const f = await fixture(t);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const discord = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  await f.activate();
  const chat = 'iMessage;+;regional-group';
  assert.deepEqual(await f.b.call('set-group-activation', { id: im.id, chatId: chat, mode: 'always' }), { connectionId: im.id, groups: [] });
  assert.equal(readBotImConnection(im.id)?.groupActivation?.[chat], 'always');
  assert.equal(JSON.parse(await readFile(f.ledger, 'utf8')).connections[im.id].groupActivation[chat], 'always');
  assert.deepEqual(await f.a.call('set-group-activation', { id: discord.id, chatId: '-100123', mode: 'always' }), { connectionId: discord.id, groups: [] });
  assert.equal(readBotImConnection(discord.id)?.groupActivation?.['-100123'], 'always');

  await assert.rejects(f.a.call('set-group-activation', { id: '000000000001', chatId: chat, mode: 'always' }), /NOT_FOUND/);
  await assert.rejects(f.a.call('set-group-activation', { id: im.id, chatId: 'general', mode: 'always' }), /INVALID_PARAMS/);
  const late = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  await assert.rejects(f.a.call('set-group-activation', { id: late.id, chatId: chat, mode: 'always' }), /IM_CONNECTION_NOT_LIVE/);
  assert.equal(readBotImConnection(late.id)?.groupActivation, undefined);

  const before = await readFile(f.ledger);
  const locked = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(f.ledger + '.lock', { label: 'fixture-holder', waitMs: 5_000 }, async () => {
    locked.resolve();
    await unlock.promise;
  });
  await locked.promise;
  t.mock.method(BlueBubblesIM.prototype, 'groupAuthorization', () => { reached.resolve(); return null; });
  const pending = f.a.call('set-group-activation', { id: im.id, chatId: chat, mode: 'mention' })
    .then(result => assert.fail('committed after the grant was lost: ' + JSON.stringify(result)), (error: Error) => error);
  await reached.promise;
  f.state.held = true;
  f.state.generation++;
  unlock.resolve();
  await holder;
  assert.match((await pending).message, /^409 .*PRECONDITION_FAILED/);
  f.state.held = false;
  assert.deepEqual(await readFile(f.ledger), before);
  assert.equal(readBotImConnection(im.id)?.groupActivation?.[chat], 'always');
});

test('regional reads queued behind a committing group activation use the committed record', async t => {
  const f = await fixture(t);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  await f.activate();
  assert.ok(f.secrets.write(secretKeyPrefixFor(im.id) + 'bluebubbles-config', JSON.stringify({
    serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'owner@example.com',
    chatGuids: ['iMessage;-;+15550100'], listenHost: '127.0.0.1', listenPort: 4321,
  })));
  const locked = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(f.ledger + '.lock', { label: 'fixture-holder', waitMs: 5_000 }, async () => {
    locked.resolve();
    await unlock.promise;
  });
  await locked.promise;
  t.mock.method(BlueBubblesIM.prototype, 'groupAuthorization', () => { reached.resolve(); return null; });
  const toggle = f.a.call('set-group-activation', { id: im.id, chatId: 'iMessage;+;group-a', mode: 'always' });
  await reached.promise;
  const read = f.b.call('get-imessage-config', { id: im.id });
  await f.invoked('botImConnection:get-imessage-config');
  unlock.resolve();
  await holder;
  assert.deepEqual(await toggle, { connectionId: im.id, groups: [] });
  assert.equal((await read).listenPort, 4321);
  assert.equal(readBotImConnection(im.id)?.groupActivation?.['iMessage;+;group-a'], 'always');
});
