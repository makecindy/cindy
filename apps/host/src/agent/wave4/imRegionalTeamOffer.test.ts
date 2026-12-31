import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { FeishuIM, WecomIM } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createRegionalClientGate } from '../../../../desktop/src/main/im/regionalClientHandoff.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createEventHub } from '../../events.mjs';
import { listBotImConnections, secretKeyPrefixFor } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from './runtimeOwners.js';
import { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { getScope } from '../../../../../packages/lizi-im/src/feishu/moduleScope.js';
import { createImRegionalTeamOffer } from './imRegionalTeamOffer.js';
import { createImRegionalRuntime, type RegionalOffer } from './imRegionalRuntime.js';
import { serializeTeammateChange } from '../im-teammate-sources.js';
import { connectImportedImBot, importedImBotTarget } from '../../../../desktop/src/main/bot-import/imBotConnectionsCore.js';

const unused = (): never => assert.fail('unexpected external IM access');
const commands = ['list', 'adopt', ...['feishu', 'wecom'].flatMap(kind =>
  [kind + '-registration-begin', kind + '-registration-cancel'])];
const entries: HostIpcEntry[] = commands.map(name => ({ channel: 'botImConnection:' + name,
  contractVersion: 1, documentScope: 'connection', nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
  params: name === 'list' ? [] : [{ type: 'json' }], result: { type: 'json' } }));
const start = { botId: 'bot', service: 'feishu' };

async function fixture(context: TestContext, options?: {
  feishuPoll?: () => Response | Promise<Response>;
  wecomPoll?: () => Response | Promise<Response>;
  onSocketConnect?: () => void;
  onConnectionsChanged?: () => void;
  canSend?: (registration: import('../../assembly/request-document.js').DocumentRegistration, channel: string) => boolean;
}) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'team-offer-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await Promise.all([mkdir(profile, { recursive: true }), mkdir(importSource)]);
  const state = { failTransport: false, held: false, generation: 0, current: true, live: 0, events: [] as string[] };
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
  const polls = { feishu: 0, wecom: 0 }, statuses: string[] = [];
  const waiting = Promise.withResolvers<void>(), scanned = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
  const feishuDone = Promise.withResolvers<void>(), wecomDone = Promise.withResolvers<void>();
  const current = () => state.current, admission = () => occupancy.admission, assertWritable = occupancy.admission.assertCurrent;
  const holdGeneration = () => state.generation, readOwnerStamp = getActiveDataOwnerPushStamp;
  const snapshot = getCurrentDbClientSnapshot()!;
  const ambient = getScope();
  const telegram = await createHostTelegramRuntime({
    profileDir: profile, ownerId: 'fixture', ownerRoot: rootDir, owner: snapshot, credentials: disk,
    isCurrent: () => current() && getCurrentDbClientSnapshot() === snapshot, assertWritable,
    input: { canSettleTurnControls: () => true, profileHoldGeneration: holdGeneration },
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } },
    maker: {}, autoReview: { oneShot: {} }, listProviders: async () => [], readGatewayKey: () => 'test-key',
    feishuCompanions: { captureHome: async () => null, cardHome: unused, canRun: unused, ensureCanonical: unused, primaryRoute: unused },
    pendingHandoff: {}, interactions: {}, publish() {}, sessionCreated() {},
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(() => telegram.close());
  await telegram.start();
  const actions: string[] = [];
  const control = { busy: false, captures: 0, connects: 0, disconnected: 0, beforeDispatch() {} };
  class Socket extends EventEmitter {
    connect() {
      control.connects++;
      queueMicrotask(() => { this.emit('connected'); this.emit('authenticated'); });
      options?.onSocketConnect?.();
    }
    async disconnectAndWait() { control.disconnected++; }
    sendMessage = unused;
  }
  const team = createImRegionalTeamOffer({
    captureRegionalResources(check) { control.captures++; return telegram.captureRegionalResources(check); },
    pluginEngineName: () => 'engine', personalFeishuStatus: unused,
    personalChannelCleared: channel => { actions.push('cleared-' + channel); },
    emitChanged: channel => actions.push('channel-' + channel.channel),
    onConnectionsChanged: () => { actions.push('connections'); options?.onConnectionsChanged?.(); }, onWechatSettingsChanged: () => actions.push('wechat'),
    domesticPersonal(check) {
      return { wecom: { identity: () => 'fixture', isBusy: () => control.busy,
        async stop() { check(); actions.push('stop'); }, async start() { check(); actions.push('start'); },
        async clear() { check(); actions.push('clear'); } } };
    },
    socket() {
      if (!state.failTransport) return new Socket() as never;
      assert.ok(secrets.write('wecom-bot-secret', 'interrupted'));
      throw Error('refused');
    },
    async fetch(url, init, before) {
      assert.equal(init?.redirect, 'error');
      control.beforeDispatch();
      before!();
      if (init?.method === 'POST') {
        if ((init.body as URLSearchParams).get('action') === 'begin')
          return Response.json({ device_code: 'fixture', user_code: 'test', interval: 1 });
        if (options?.feishuPoll) return options.feishuPoll();
        if (++polls.feishu === 1) return Response.json({ error: 'authorization_pending' });
        waiting.resolve();
        await late.promise;
        return Response.json({ error: 'expired_token' });
      }
      if (!String(url).includes('query_result'))
        return Response.json({ data: { scode: 'fixture', auth_url: 'https://work.weixin.qq.com/fixture' } });
      if (options?.wecomPoll) return options.wecomPoll();
      polls.wecom++;
      return Response.json({ data: { status: 'scanned' } });
    },
    feishuStatus(status) {
      statuses.push('feishu-' + status.status);
      if (status.status === 'success' || status.status === 'cancelled' || status.status === 'error') feishuDone.resolve();
    },
    wecomStatus(_owner, status) {
      statuses.push('wecom-' + status.status);
      if (status.status === 'scanned') scanned.resolve();
      if (status.status === 'success' || status.status === 'cancelled' || status.status === 'error') wecomDone.resolve();
    },
  });
  assert.throws(team.personal.telegramContextId);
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
    ...(options?.canSend ? { canSendToDocument: options.canSend } : {}),
    instance: () => instanceId, realm: () => 'global', register: owners.registerOwnerPorts };
  const ready: unknown[] = [];
  const offer: RegionalOffer = {
    teammatesDrained: row => row.phase === 'active' && row.target === instanceId,
    onTeammatesReady: () => { ready.push(owners.importedImBot(() => {}).find('wecom', 'nobody')); },
    version: 1, peerInstance: 'desktop', assertReady: assertWritable,
    pair: { attach() { assert.equal(state.live, 0); return async () => { assert.equal(state.live, 0); }; },
      media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }, files: { stage: unused },
      personalChannelChanged: unused, stream: unused, socket: unused,
      fetch: unused, isPackaged: false },
    wechat: { host: { paths: { feishuMediaDir: rootDir }, ipc: { handle: unused, throwIpcError: unused, broadcast(channel) { state.events.push(channel); } }, httpPostForm: unused },
      fetch: unused, settings: { botActive: unused, changed: unused }, version: '1.0.0', publishExpiry: unused,
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' }, isCompatibilityDisabled: () => false },
    team,
  };
  const center = createImRegionalRuntime(ports, offer)!;
  const route = createHostIpcRoute({ instanceId, readOwnerStamp, entries, assertWritable,
    bindings: Object.fromEntries(entries.map(({ channel }) => [channel,
      ((args, ctx) => owners.capture(ctx)!.operation('im', channel)!(args)) satisfies import('../../ipc-bindings/index.js').HostIpcBinding])) });
  const token = randomUUID();
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp, ipcRoute: route, regionalHandover: () => center.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(() => stop(), stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function connect() {
    const id = randomUUID(), document = randomUUID(), ready = Promise.withResolvers<void>();
    const pushes: Array<{ channel: string; payload: unknown }> = [];
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent(event: Record<string, unknown>) {
        if (event.type === 'plugin_push' && typeof event.channel === 'string') pushes.push({ channel: event.channel, payload: event.payload });
      }, onState(state) { if (state.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const post = (api: string, body: object, item = entries[0]!) => fetch(url + '/api/' + api, { method: 'POST',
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
    return { call, connectionId, document, pushes, stop: stream.stop,
      retire: () => post('ipc/internal%3Adocument-lifetime', { operation: 'retire', ticket: documentTicket }),
      async request(operation: 'take' | 'active', operationId = 'move', epoch = 2) {
        const response = await post('im/regional-handover', { documentTicket, operation, operationId, epoch,
          preflight: true, profile, realm: 'global', peerInstance: 'desktop' });
        assert.ok(response.ok, 'control ' + response.status);
        await response.json();
      } };
  }
  const a = await connect(), b = await connect(), gate = createRegionalClientGate();
  gate.enable({ identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: 'desktop' },
    lifetime: occupancy.admission, control: { peerInstance: instanceId, connectionId: a.connectionId,
      assertCurrent: assertWritable, assertConnectionCurrent: assertWritable }, imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({ platform, identity: () => platform,
      async start() { state.live++; }, async close() { state.live--; } })),
    async quiesce() { assertWritable(); }, serialize: fn => fn() });
  t.after(async () => {
    late.resolve();
    await center.close();
    if (gate.phase() === 'local') await gate.handover('cleanup', 3);
  });
  await gate.reclaim('boot', 0);
  assert.equal(state.live, 3);
  await gate.handover('move', 1);
  await a.request('take');
  await a.request('active');
  await center.whenTeammatesReady();
  assert.equal(control.captures, 1);
  assert.equal(getScope(), ambient);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some((ms: number) => ms > 0));
    context.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
  return { a, b, state, control, team, actions, center, owners, ready, secrets, lose: occupancy.release,
    statuses, polls, waiting, scanned, late, ambient, feishuDone, wecomDone };
}

test('both registrations poll after the HTTP reply and only the initiating document can cancel', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const runs = new Map<string, number>();
  for (const kind of ['wecom', 'feishu']) {
    const { runId, ok } = await f.b.call(kind + '-registration-begin', start);
    assert.ok(ok && Number.isSafeInteger(runId));
    runs.set(kind, runId);
  }
  await Promise.all([f.waiting.promise, f.scanned.promise]);
  assert.deepEqual(f.polls, { wecom: 1, feishu: 2 });
  assert.deepEqual(f.statuses, ['feishu-pending', 'wecom-scanned']);
  for (const [kind, runId] of runs) {
    const cancel = kind + '-registration-cancel';
    await assert.rejects(f.a.call(cancel, { runId }), /403/);
    await assert.rejects(f.a.call(cancel, {}), /403/);
    await assert.rejects(f.a.call(kind + '-registration-begin', start), /403/);
    await f.b.call(cancel, { runId: runId + 1 });
    assert.ok(!f.statuses.includes(kind + '-cancelled'));
    assert.deepEqual(await f.b.call(cancel, { runId }), { ok: true });
    assert.deepEqual(await f.b.call(cancel, {}), { ok: true });
  }
  f.late.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.statuses, ['feishu-pending', 'wecom-scanned', 'wecom-cancelled', 'feishu-cancelled']);
  assert.deepEqual(listBotImConnections(), []);
});

test('adoption rolls back the failed transport and publishes exactly one live teammate on retry', async t => {
  const f = await fixture(t);
  const adopt = () => f.a.call('adopt', { channel: 'wecom', botId: 'bot' });
  assert.ok(f.secrets.write('wecom-bot-id', 'fixture'));
  assert.ok(f.secrets.write('wecom-bot-secret', 'original'));
  f.control.busy = true;
  await assert.rejects(adopt);
  assert.deepEqual(f.actions, []);
  f.control.busy = false;
  f.state.failTransport = true;
  await assert.rejects(adopt);
  assert.deepEqual(listBotImConnections(), []);
  assert.deepEqual(f.actions.filter(x => x !== 'connections'), ['stop', 'start']);
  assert.equal(f.secrets.read('wecom-bot-secret'), 'original');
  f.state.failTransport = false;
  const { connection } = await adopt();
  assert.equal(f.secrets.read('wecom-bot-secret'), null);
  assert.equal(f.secrets.read(secretKeyPrefixFor(connection.id) + 'wecom-bot-secret'), 'original');
  assert.equal((await f.b.call('list')).connections[0].status.kind, 'connected');
  assert.equal(f.actions.filter(x => x === 'clear').length, 1);
  await f.a.request('active');
  assert.equal(f.control.captures, 1);
  assert.equal(f.control.connects, 1);
  await f.center.close();
  assert.equal(f.control.disconnected, 1);
});

test('an imported bot is taken over by its companion in the background and never while writes are held', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.ready, [null]);
  const admitted = { current: true };
  const ports = () => f.owners.importedImBot(() => { if (!admitted.current) throw new Error('import superseded'); });
  const target = (botId: string) => {
    const found = importedImBotTarget(ports(), botId, { format: 'wecom', value: { ownerUserId: 'importer', wecomBotId: 'imported', secret: 'imported-secret' } });
    assert.ok(typeof found === 'object');
    return found;
  };
  assert.equal(await target('missing').preflight(), 'IMPORT_IM_BOT_CONNECT_FAILED');
  const bot = target('bot');
  assert.equal(bot.existing(), undefined);
  assert.equal(await bot.preflight(), undefined);
  f.state.failTransport = true;
  assert.equal(await bot.connect(), 'IMPORT_IM_BOT_CONNECT_FAILED');
  assert.deepEqual(listBotImConnections(), []);
  f.state.failTransport = false;

  const release = Promise.withResolvers<void>();
  const busy = serializeTeammateChange(() => release.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const crowded = bot.connect();
  t.mock.timers.tick(30_000);
  assert.equal(await crowded, 'IMPORT_IM_BOT_CONNECT_FAILED');
  t.mock.timers.reset();
  release.resolve();
  await busy;
  await serializeTeammateChange(async () => {});
  assert.deepEqual(listBotImConnections(), []);
  assert.equal(f.control.connects, 0);

  admitted.current = false;
  assert.equal(await bot.connect(), 'IMPORT_IM_BOT_CONNECT_FAILED');
  assert.throws(ports, /import superseded/);
  assert.deepEqual(listBotImConnections(), []);
  assert.equal(f.control.connects, 0);
  admitted.current = true;

  assert.equal(await bot.connect(), undefined);
  const [connection] = listBotImConnections();
  assert.equal(f.secrets.read(secretKeyPrefixFor(connection!.id) + 'wecom-bot-secret'), 'imported-secret');
  assert.equal(bot.existing(), 'self');
  assert.equal(target('other').existing(), 'other');
  assert.equal(await bot.preflight(), 'IMPORT_IM_BOT_IN_USE');
  assert.equal((await f.b.call('list')).connections[0].status.kind, 'connected');
  assert.equal(await connectImportedImBot(ports(), 'bot', { format: 'wecom', value: {} }), undefined);
  admitted.current = false;
  assert.equal((await f.b.call('list')).connections[0].status.kind, 'connected');
  await f.center.close();
  assert.equal(f.control.disconnected, 1);
  assert.throws(() => f.owners.importedImBot(() => {}));
});

test('same personal resources, strict dispatch and original term only', async t => {
  const f = await fixture(t);
  const { personal, transports, registration, runtime } = f.team;
  assert.equal(personal.authDeps.readXdGatewayApiKey(), 'test-key');
  assert.equal(personal.telegramContextId(), '');
  assert.throws(() => personal.channel.switchReplyTarget('dingtalk', unused));
  const projected = transports.personalFeishuIm()!;
  assert.deepEqual(Object.keys(projected).sort(), ['getBotAppId', 'getOwnerOpenId', 'getStatus']);
  assert.equal(projected.getBotAppId(), null);
  const register = personal.feishuRegistration()!;
  assert.match(JSON.stringify(await register('feishuBot:registration-begin', { service: 'invalid' })), /INVALID_PAYLOAD/);
  assert.equal(getScope(), f.ambient);
  await personal.channel.switchReplyTarget('telegram', () => f.actions.push('commit'));
  assert.throws(() => transports.media(unused));
  await assert.rejects(transports.files(unused)!.stage({ integration: 'telegram', fileName: 'guarded', buffer: Buffer.alloc(1) }), /unexpected external/);
  await assert.rejects(transports.reportDeliveryFailure('fake', 'test', unused));
  await assert.rejects(registration.getJson('https://invalid.example/ai/qc/generate'));
  f.control.beforeDispatch = () => { f.state.held = true; };
  await assert.rejects(registration.getJson('https://work.weixin.qq.com/ai/qc/generate'));
  f.state.held = false;
  assert.deepEqual(await runtime.archiveLanes('im:telegram:fixture:'), []);
  let checked = 0;
  assert.throws(() => runtime.writeWechatBinding('denied', () => { if (++checked === 2) throw Error('revoked'); }), /revoked/);
  assert.equal(runtime.readWechatChannelSettings().companionBotId ?? null, null);
  const value = runtime.writeWechatBinding('bot', () => runtime.assertWritable(undefined));
  runtime.onWechatSettingsChanged(value);
  assert.equal(runtime.readWechatChannelSettings().companionBotId, 'bot');
  assert.throws(() => runtime.clearDirectDeliveries('/tmp/123456abcdef'));
  await f.center.close();
  assert.throws(projected.getStatus);
  assert.throws(personal.telegramContextId);
  assert.throws(() => runtime.onConnectionsChanged({ connections: [] }));
  assert.notEqual(f.team.registration, registration);
  assert.deepEqual(f.actions, ['commit', 'wechat']);
});

for (const mode of ['hold', 'generation', 'owner', 'lease']) {
  test(mode + ' before commit refuses all writes and notifications', async t => {
    const f = await fixture(t);
    const { runtime, personal, adopt } = f.team;
    const file = ownerScopedUserDataPath('wechat-channel.json');
    if (mode === 'hold') f.state.held = true;
    if (mode === 'generation') f.state.generation++;
    if (mode === 'owner') commitVolatileAppSession('cloud', 'other', true);
    if (mode === 'lease') await f.lose();
    const ready = () => assert.equal(f.control.captures, 1);
    assert.throws(() => runtime.writeWechatBinding('bot', ready));
    assert.throws(() => runtime.onConnectionsChanged({ connections: [] }));
    assert.throws(() => personal.channel.emitChanged({ channel: 'telegram', projectDir: null, companionBotId: null, projects: [] }));
    await assert.rejects(adopt({ channel: 'wecom', botId: 'bot' }, ready, ready));
    assert.equal(existsSync(file), false);
    assert.deepEqual(f.actions, []);
  });
}

test('committed feishu and wecom registrations survive success cleanup in original and detached callbacks, then refuse hold and epoch handover', { timeout: 30000 }, async t => {
  const afterSuccess = Promise.withResolvers<void>();
  const feishuInChain = Promise.withResolvers<string | null>();
  const wecomInChain = Promise.withResolvers<boolean>();
  let feishuIm: FeishuIM | undefined;
  let wecomIm: WecomIM | undefined;
  let scheduledWecom = false;
  t.mock.method(FeishuIM.prototype, 'init', async () => {});
  t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
    feishuIm = this;
    void afterSuccess.promise.then(() => {
      try { feishuInChain.resolve(this.cardBindingGeneration(true)); }
      catch (err) { feishuInChain.reject(err); }
    });
    return { verdict: 'connected' as const };
  });
  const origSetConfig = WecomIM.prototype.setConfig;
  t.mock.method(WecomIM.prototype, 'setConfig', function (this: WecomIM, ...args: Parameters<WecomIM['setConfig']>) {
    wecomIm = this;
    return origSetConfig.apply(this, args);
  });
  let fPolled = false, wPolled = false;
  const f = await fixture(t, {
    feishuPoll: () => {
      if (!fPolled) {
        fPolled = true;
        return Response.json({ client_id: 'cli_reg_ok', client_secret: 'sec_reg_ok', user_info: { open_id: 'ou_reg_ok', tenant_brand: 'feishu' } });
      }
      return Response.json({ error: 'authorization_pending' });
    },
    wecomPoll: () => {
      if (!wPolled) {
        wPolled = true;
        return Response.json({ data: { status: 'success', bot_info: { botid: 'w_reg_ok', secret: 'w_sec_ok' } } });
      }
      return Response.json({ data: { status: 'waiting' } });
    },
    onSocketConnect() {
      const currentWecom = wecomIm;
      if (currentWecom && !scheduledWecom) {
        scheduledWecom = true;
        void afterSuccess.promise.then(() => {
          try { wecomInChain.resolve(currentWecom.presetOwnerUserId('u-in-chain')); }
          catch (err) { wecomInChain.reject(err); }
        });
      }
    },
  });
  t.after(() => { afterSuccess.resolve(); });

  const fRun = await f.b.call('feishu-registration-begin', start);
  const wRun = await f.b.call('wecom-registration-begin', start);
  assert.ok(fRun.ok && wRun.ok);
  await Promise.all([f.feishuDone.promise, f.wecomDone.promise]);
  assert.ok(f.statuses.includes('feishu-success'));
  assert.ok(f.statuses.includes('wecom-success'));
  assert.equal(listBotImConnections().length, 2);
  assert.ok(feishuIm && wecomIm);

  const nextFeishu = await f.a.call('feishu-registration-begin', start);
  const nextWecom = await f.a.call('wecom-registration-begin', start);
  assert.ok(nextFeishu.ok && nextWecom.ok);
  await f.a.call('feishu-registration-cancel', { runId: nextFeishu.runId });
  await f.a.call('wecom-registration-cancel', { runId: nextWecom.runId });

  await f.b.retire();
  f.b.stop();
  afterSuccess.resolve();

  const [inChainGen, inChainWecom] = await Promise.all([feishuInChain.promise, wecomInChain.promise]);
  assert.ok(typeof inChainGen === 'string' && inChainGen.length > 0);
  assert.equal(inChainWecom, true);

  assert.equal(feishuIm.cardBindingGeneration(true), inChainGen);
  assert.equal(wecomIm.presetOwnerUserId('u-detached'), true);

  f.state.held = true;
  f.state.generation++;
  assert.throws(() => feishuIm!.cardBindingGeneration(true));
  assert.throws(() => wecomIm!.presetOwnerUserId('u-held'));

  await f.center.pause();
  f.state.held = false;
  f.center.resume();
  await f.a.request('take', 'next-epoch', 3);
  await f.a.request('active', 'next-epoch', 3);
  await f.center.whenTeammatesReady();
  assert.throws(() => feishuIm!.cardBindingGeneration(true));
  assert.throws(() => wecomIm!.presetOwnerUserId('u-old-epoch'));
});

for (const mode of ['lease', 'owner'] as const) {
  test('committed feishu and wecom registrations reject delayed callbacks after same-epoch ' + mode + ' revocation', { timeout: 30000 }, async t => {
    let feishuIm: FeishuIM | undefined;
    let wecomIm: WecomIM | undefined;
    t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
      feishuIm = this;
      return { verdict: 'connected' as const };
    });
    const origSetConfig = WecomIM.prototype.setConfig;
    t.mock.method(WecomIM.prototype, 'setConfig', function (this: WecomIM, ...args: Parameters<WecomIM['setConfig']>) {
      wecomIm = this;
      return origSetConfig.apply(this, args);
    });
    const f = await fixture(t, {
      feishuPoll: () => Response.json({ client_id: 'cli_rev_' + mode, client_secret: 'sec_rev_' + mode, user_info: { open_id: 'ou_rev', tenant_brand: 'feishu' } }),
      wecomPoll: () => Response.json({ data: { status: 'success', bot_info: { botid: 'w_rev_' + mode, secret: 'w_sec_' + mode } } }),
    });
    await f.b.call('feishu-registration-begin', start);
    await f.b.call('wecom-registration-begin', start);
    await Promise.all([f.feishuDone.promise, f.wecomDone.promise]);
    assert.ok(feishuIm && wecomIm);
    assert.ok(feishuIm.cardBindingGeneration(true));
    assert.equal(wecomIm.presetOwnerUserId('u-before-' + mode), true);

    if (mode === 'lease') await f.lose();
    else commitVolatileAppSession('cloud', 'other', true);
    assert.throws(() => feishuIm!.cardBindingGeneration(true));
    assert.throws(() => wecomIm!.presetOwnerUserId('u-after-' + mode));
  });
}

for (const kind of ['feishu', 'wecom'] as const) {
  test('cancelled ' + kind + ' registration mid-commit leaves zero live instances or credentials and rejects late callbacks', { timeout: 30000 }, async t => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const rolledBack = Promise.withResolvers<void>();
    let feishuIm: FeishuIM | undefined;
    let wecomIm: WecomIM | undefined;
    let releasing = false;
    t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
      feishuIm = this;
      entered.resolve();
      await resume.promise;
      return { verdict: 'connected' as const };
    });
    const origSetConfig = WecomIM.prototype.setConfig;
    t.mock.method(WecomIM.prototype, 'setConfig', async function (this: WecomIM, ...args: Parameters<WecomIM['setConfig']>) {
      wecomIm = this;
      const res = await origSetConfig.apply(this, args);
      entered.resolve();
      await resume.promise;
      return res;
    });
    const f = await fixture(t, {
      feishuPoll: () => Response.json({ client_id: 'cli_cancel_' + kind, client_secret: 'sec_cancel_' + kind, user_info: { open_id: 'ou_cancel', tenant_brand: 'feishu' } }),
      wecomPoll: () => Response.json({ data: { status: 'success', bot_info: { botid: 'w_cancel_' + kind, secret: 'w_sec_cancel_' + kind } } }),
      onConnectionsChanged() {
        if (releasing && listBotImConnections().length === 0) rolledBack.resolve();
      },
    });
    t.after(() => { resume.resolve(); });

    const run = await f.b.call(kind + '-registration-begin', start);
    await entered.promise;
    const cancelledIds = listBotImConnections().map(row => row.id);
    assert.equal(cancelledIds.length, 1);
    await f.b.call(kind + '-registration-cancel', { runId: run.runId });
    releasing = true;
    resume.resolve();
    await Promise.all([kind === 'feishu' ? f.feishuDone.promise : f.wecomDone.promise, rolledBack.promise]);
    assert.deepEqual(listBotImConnections(), []);
    assert.deepEqual((await f.a.call('list')).connections, []);
    for (const id of cancelledIds) {
      assert.equal(f.secrets.read(secretKeyPrefixFor(id) + 'wecom-bot-secret'), null);
      assert.equal(f.secrets.read(secretKeyPrefixFor(id) + 'feishu_bot_app_secret'), null);
    }
    if (kind === 'feishu') {
      assert.ok(feishuIm);
      assert.throws(() => feishuIm!.cardBindingGeneration(true));
    } else {
      assert.ok(f.control.disconnected >= 1);
      assert.ok(wecomIm);
      assert.throws(() => wecomIm!.presetOwnerUserId('u-cancelled'));
    }
  });
}

for (const mode of ['document', 'generation'] as const) {
  test('mid-commit ' + mode + ' revocation refuses pre-commit writes and blocks unauthorized rollback writes', { timeout: 30000 }, async t => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let feishuIm: FeishuIM | undefined;
    let broadcastCount = 0;
    t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
      feishuIm = this;
      entered.resolve();
      await resume.promise;
      return { verdict: 'connected' as const };
    });
    const f = await fixture(t, {
      feishuPoll: () => Response.json({ client_id: 'cli_rev_mid_' + mode, client_secret: 'sec_rev_mid_' + mode, user_info: { open_id: 'ou_rev_mid', tenant_brand: 'feishu' } }),
      onConnectionsChanged() { broadcastCount++; },
    });
    t.after(() => { resume.resolve(); });

    await f.b.call('feishu-registration-begin', start);
    await entered.promise;
    const beforeIds = listBotImConnections().map(row => row.id);
    assert.equal(beforeIds.length, 1);
    const beforeBroadcast = broadcastCount;
    if (mode === 'document') {
      await f.b.retire();
      f.b.stop();
    } else {
      f.state.generation++;
    }
    assert.ok(feishuIm);
    assert.throws(() => feishuIm!.cardBindingGeneration(true));
    resume.resolve();
    await serializeTeammateChange(async () => {});
    assert.equal(f.statuses.includes('feishu-success'), false);
    assert.deepEqual(listBotImConnections().map(row => row.id), beforeIds);
    assert.equal(broadcastCount, beforeBroadcast);
    assert.throws(() => feishuIm!.cardBindingGeneration(true));
  });
}

for (const kind of ['feishu', 'wecom'] as const) {
  test('regional ' + kind + ' registration delivers broadcast and success when hold advances at final ledger publication without restoring write authority', { timeout: 30000 }, async t => {
    const routeId = kind === 'feishu' ? 'cli_hold_pub' : 'w_hold_final';
    let feishuIm: FeishuIM | undefined;
    let wecomIm: WecomIM | undefined;
    let savedFeishu = false;
    let configuredWecom = false;
    let bumps = 0;
    let broadcasts = 0;
    const origFeishuStatus = FeishuIM.prototype.getStatus;
    t.mock.method(FeishuIM.prototype, 'getStatus', function (this: FeishuIM) {
      if (savedFeishu && this === feishuIm) return { kind: 'connected' as const, appId: routeId };
      return origFeishuStatus.call(this);
    });
    t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
      feishuIm = this;
      savedFeishu = true;
      return { verdict: 'connected' as const };
    });
    const origWecomStatus = WecomIM.prototype.getStatus;
    t.mock.method(WecomIM.prototype, 'getStatus', function (this: WecomIM) {
      const status = origWecomStatus.call(this);
      if (configuredWecom && this === wecomIm && status.kind === 'connected') return { kind: 'connected' as const, appId: routeId };
      return status;
    });
    const origSetConfig = WecomIM.prototype.setConfig;
    t.mock.method(WecomIM.prototype, 'setConfig', async function (this: WecomIM, ...args: Parameters<WecomIM['setConfig']>) {
      wecomIm = this;
      const result = await origSetConfig.apply(this, args);
      configuredWecom = true;
      return result;
    });
    const f = await fixture(t, {
      feishuPoll: () => Response.json({ client_id: routeId, client_secret: 'sec_hold_pub', user_info: { open_id: 'ou_hold_pub', tenant_brand: 'feishu' } }),
      wecomPoll: () => Response.json({ data: { status: 'success', bot_info: { botid: 'w_hold_pub', secret: 'w_sec_hold_pub' } } }),
      onConnectionsChanged() { broadcasts++; },
    });
    const ledger = ownerScopedUserDataPath('bot-im-connections.json');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (to === ledger && (Object.values(JSON.parse(fs.readFileSync(to, 'utf8')).connections) as Array<{ botContextId?: string }>).some(r => r.botContextId === routeId)) {
        bumps++;
        f.state.held = true;
        f.state.generation++;
      }
    });

    const run = await f.b.call(kind + '-registration-begin', start);
    assert.ok(run.ok);
    await (kind === 'feishu' ? f.feishuDone.promise : f.wecomDone.promise);
    assert.equal(bumps, 1);
    assert.ok(broadcasts >= 1);
    assert.ok(f.statuses.includes(kind + '-success'));
    assert.equal(listBotImConnections().length, 1);
    assert.equal(f.control.captures, 1);
    assert.throws(() => f.team.runtime.onConnectionsChanged({ connections: [] }));
    if (kind === 'feishu') {
      assert.ok(feishuIm);
      assert.throws(() => feishuIm!.cardBindingGeneration(true));
    } else {
      assert.ok(wecomIm);
      assert.throws(() => wecomIm!.presetOwnerUserId('u-held-after-commit'));
    }
  });
}

test('regional registration refuses broadcast and success when owner switches at final ledger publication', { timeout: 30000 }, async t => {
  const routeId = 'cli_owner_pub';
  let feishuIm: FeishuIM | undefined;
  let savedFeishu = false;
  let bumps = 0;
  let broadcasts = 0;
  const origFeishuStatus = FeishuIM.prototype.getStatus;
  t.mock.method(FeishuIM.prototype, 'getStatus', function (this: FeishuIM) {
    if (savedFeishu && this === feishuIm) return { kind: 'connected' as const, appId: routeId };
    return origFeishuStatus.call(this);
  });
  t.mock.method(FeishuIM.prototype, 'saveCredentials', async function (this: FeishuIM) {
    feishuIm = this;
    savedFeishu = true;
    return { verdict: 'connected' as const };
  });
  const f = await fixture(t, {
    feishuPoll: () => Response.json({ client_id: routeId, client_secret: 'sec_owner_pub', user_info: { open_id: 'ou_owner_pub', tenant_brand: 'feishu' } }),
    onConnectionsChanged() { broadcasts++; },
  });
  const bumped = Promise.withResolvers<void>();
  const ledger = ownerScopedUserDataPath('bot-im-connections.json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === ledger && (Object.values(JSON.parse(fs.readFileSync(to, 'utf8')).connections) as Array<{ botContextId?: string }>).some(r => r.botContextId === routeId)) {
      bumps++;
      commitVolatileAppSession('cloud', 'other', true);
      bumped.resolve();
    }
  });

  await f.b.call('feishu-registration-begin', start);
  await bumped.promise;
  await serializeTeammateChange(async () => {});
  assert.equal(bumps, 1);
  assert.equal(broadcasts, 0);
  assert.equal(f.statuses.includes('feishu-success'), false);
  assert.equal(f.control.captures, 1);
  assert.ok(feishuIm);
  assert.throws(() => feishuIm!.cardBindingGeneration(true));
});

test('regional WeCom teammate registration refuses before QR fetch when the initiating window cannot receive its status', { timeout: 30000 }, async t => {
  const asked: string[] = [];
  const f = await fixture(t, {
    canSend(_registration, channel) {
      asked.push(channel);
      return channel !== 'botImConnection:wecom-registration-status';
    },
  });
  await assert.rejects(f.b.call('wecom-registration-begin', start), /PRECONDITION_FAILED/);
  assert.deepEqual(asked, ['botImConnection:wecom-registration-status']);
  assert.equal(f.polls.wecom, 0);
  assert.equal(f.control.connects, 0);
  assert.deepEqual(f.statuses, []);
  assert.deepEqual(listBotImConnections(), []);
  assert.deepEqual([...f.a.pushes, ...f.b.pushes].filter(p => p.channel === 'botImConnection:wecom-registration-status'), []);
});

test('regional adoption delivers broadcast and returns the committed connection when hold advances at final ledger publication', { timeout: 30000 }, async t => {
  const routeId = 'fixture_hold_pub';
  let broadcasts = 0, broadcastsAtHold = -1, bumps = 0;
  let wecomIm: WecomIM | undefined;
  let configuredWecom = false;
  const origWecomStatus = WecomIM.prototype.getStatus;
  t.mock.method(WecomIM.prototype, 'getStatus', function (this: WecomIM) {
    const status = origWecomStatus.call(this);
    if (configuredWecom && this === wecomIm && status.kind === 'connected') return { kind: 'connected' as const, appId: routeId };
    return status;
  });
  const origSetConfig = WecomIM.prototype.setConfig;
  t.mock.method(WecomIM.prototype, 'setConfig', async function (this: WecomIM, ...args: Parameters<WecomIM['setConfig']>) {
    wecomIm = this;
    const result = await origSetConfig.apply(this, args);
    configuredWecom = true;
    return result;
  });
  const f = await fixture(t, { onConnectionsChanged() { broadcasts++; } });
  assert.ok(f.secrets.write('wecom-bot-id', 'fixture'));
  assert.ok(f.secrets.write('wecom-bot-secret', 'original'));
  const ledger = ownerScopedUserDataPath('bot-im-connections.json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === ledger && (Object.values(JSON.parse(fs.readFileSync(to, 'utf8')).connections) as Array<{ botContextId?: string }>)
      .some(row => row.botContextId === routeId)) {
      bumps++;
      f.state.held = true;
      f.state.generation++;
      broadcastsAtHold = broadcasts;
    }
  });
  const result = await f.a.call('adopt', { channel: 'wecom', botId: 'bot' }) as {
    connection: { id: string }; connections: unknown[];
  };
  assert.equal(bumps, 1);
  assert.ok(result.connection.id);
  assert.equal(result.connections.length, 1);
  assert.equal(listBotImConnections().length, 1);
  assert.ok(broadcasts > broadcastsAtHold, 'committed broadcast must be delivered after hold advanced');
  assert.equal(f.state.held, true);
  assert.throws(() => f.team.runtime.onConnectionsChanged({ connections: [] }));
});

test('regional WeCom teammate registration status reaches only the initiating window', { timeout: 30000 }, async t => {
  const f = await fixture(t, { canSend: () => true });
  const { runId, ok } = await f.b.call('wecom-registration-begin', start);
  assert.ok(ok && Number.isSafeInteger(runId));
  await f.scanned.promise;
  const deadline = Date.now() + 5000;
  const delivered = () => f.b.pushes.filter(p => p.channel === 'botImConnection:wecom-registration-status');
  while (delivered().length === 0 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered().map(p => p.payload), [{ document: f.b.document, streamId: (delivered()[0]!.payload as { streamId: string }).streamId,
    value: { status: 'scanned', runId } }]);
  assert.deepEqual(f.a.pushes.filter(p => p.channel === 'botImConnection:wecom-registration-status'), []);
  assert.deepEqual(await f.b.call('wecom-registration-cancel', { runId }), { ok: true });
  f.late.resolve();
});
