import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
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
import { addBotImConnectionRecord, listBotImConnections, secretKeyPrefixFor } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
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
import type { DomesticImSources } from '../im-domestic-sources.js';
import { createImRegionalOffer } from './imRegionalOffer.js';
import { canonicalizeWechatCompatibilityManifestPayload, type WechatCompatibilityManifestPayload } from '../../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import { createImRegionalRuntime, type RegionalOffer } from './imRegionalRuntime.js';

const unused = (): never => assert.fail('unexpected external IM access');
const keys = { wecom: ['wecom-bot-id', 'wecom-bot-secret'], dingtalk: ['dingtalk-bot-app-key', 'dingtalk-bot-app-secret'] };
const commands = ['list', 'adopt', 'get-imessage-config', 'update-imessage-config', ...['feishu', 'wecom'].flatMap(kind =>
  [kind + '-registration-begin', kind + '-registration-cancel'])];
const entries: HostIpcEntry[] = commands.map(name => ({ channel: 'botImConnection:' + name,
  contractVersion: 1, documentScope: 'connection', nativeOnly: true, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
  params: name === 'list' ? [] : [{ type: 'json' }], result: { type: 'json' } }));
async function loopback(t: TestContext) {
  const hooks: { url: string; events: string[] }[] = [];
  const guid = 'iMessage;+;fixture-group';
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const route = req.url!.split('?')[0];
    if (route.endsWith('/webhook') && req.method === 'POST') hooks.push(JSON.parse(body));
    const data = route.endsWith('/webhook') ? hooks : route.includes('/chat/') ? { guid, participants: [{ address: 'owner@example.test' }] }
      : route.endsWith('/server/info') ? { server_version: 'test' } : [];
    res.end(JSON.stringify({ status: 200, data }));
  });
  const bind = async (server: typeof api) => {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return (server.address() as import('node:net').AddressInfo).port;
  };
  const serverUrl = 'http://127.0.0.1:' + await bind(api);
  t.after(() => new Promise<void>(resolve => api.close(() => resolve())));
  const receiver = createServer();
  const listenPort = await bind(receiver);
  await new Promise<void>(resolve => receiver.close(() => resolve()));
  return { serverUrl, ownerAddress: 'owner@example.test', chatGuids: [guid], listenHost: '127.0.0.1', listenPort };
}
const start = { botId: 'bot', service: 'feishu' };

async function fixture(context: TestContext, proof = true) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'regional-center-')));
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
  const owner = getActiveDataOwnerPushStamp(), instanceId = randomUUID();
  const rootDir = ownerScopedUserDataPath();
  await mkdir(rootDir, { recursive: true });
  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES ('bot','test',1,1,1)").run();
  const secrets = createOwnerScopedImSecretStore({ userDataDir: () => profile, ownerStorageKey: () => dataOwnerStorageKey('fixture'),
    isAvailable: () => true, readOnlyRecovery: true, encrypt: value => disk.encrypt(value), decrypt: value => disk.decrypt(value) }).secrets;
  const live = { streams: 0, sockets: 0, team: 0, polls: 0 };
  const scanned = Promise.withResolvers<void>(), disabled = Promise.withResolvers<void>();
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
  const { publicKey } = generateKeyPairSync('ed25519');
  const signing = generateKeyPairSync('ed25519');
  const now = Date.now();
  const manifest: WechatCompatibilityManifestPayload = { schemaVersion: 1, sequence: 1,
    generatedAt: now, expiresAt: now + 3600000,
    rules: [{ minVersion: '1.0.0', maxVersion: '2.0.0', action: 'disable', reason: 'unsupported' }] };
  const signature = sign(null, Buffer.from(canonicalizeWechatCompatibilityManifestPayload(manifest)), signing.privateKey);
  const input: Parameters<typeof createImRegionalOffer>[0] = {
    current, profile, version: '1.1.0', isPackaged: false, telegram, instanceId, publicKey,
    policy: { manifestUrl: 'https://policy.example.test/manifest.json', trustedHelpUrlPrefixes: [],
      publicKeySpkiBase64: signing.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
    async outboundFetch(url, init, check) {
      check!();
      assert.equal(init?.redirect, 'error');
      const target = new URL(String(url));
      if (target.hostname === 'policy.example.test') return Response.json({ ...manifest, signature: signature.toString('base64') });
      if (target.hostname === 'api.dingtalk.com') return Response.json({ accessToken: 'fixture' });
      assert.equal(target.hostname, 'work.weixin.qq.com');
      if (target.pathname.endsWith('generate')) return Response.json({ data: { scode: 'test', auth_url: 'https://work.weixin.qq.com/test' } });
      live.polls++;
      return Response.json({ data: { status: 'scanned' } });
    },
    pluginEngineName: () => null,
    publish(stamp, channel, payload) {
      assert.deepEqual(stamp, owner);
      state.events.push(channel);
      const value = payload as { status?: string; phase?: string };
      if (channel === 'botImConnection:wecom-registration-status' && value.status === 'scanned') scanned.resolve();
      if (channel === 'wechatBot:state-changed' && value.phase === 'disabled_by_policy') disabled.resolve();
    },
  };
  assert.equal(createImRegionalOffer({ ...input, publicKey: undefined }), undefined);
  assert.equal(createImRegionalOffer({ ...input, telegram: null }), undefined);
  const original = createImRegionalOffer(input)!;
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  assert.equal(original.peerInstance, 'im-v1:' + createHash('sha256').update(JSON.stringify([instanceId, spki])).digest('hex'));
  assert.ok(!('teammatesDrained' in original));
  const policy = input.policy;
  original.assertReady();
  input.policy = undefined;
  assert.throws(original.assertReady);
  input.policy = policy;
  let controllers: Parameters<DomesticImSources['attach']>[0];
  const bind = original.pair.bindPair;
  original.pair.bindPair = check => {
    const round = bind(check);
    return { ...round, attach(pair) { controllers = pair; return round.attach(pair); } };
  };
  class Socket extends EventEmitter {
    connect() { queueMicrotask(() => { this.emit('connected'); this.emit('authenticated'); }); }
    async disconnectAndWait() { this.emit('disconnected'); }
    async sendMessage() {}
  }
  original.pair.socket = () => { live.sockets++; return new Socket() as never; };
  original.pair.stream = () => ({
    config: { autoReconnect: true }, connected: true, registered: true,
    registerCallbackListener() { return this; }, socketCallBackResponse() {},
    async connect() { live.streams++; }, disconnect() {}, async disconnectAndWait() {},
  });
  original.team.transports.socket = () => {
    if (state.failTransport) throw Error('controlled failure');
    live.team++;
    return new Socket() as never;
  };
  original.team.transports.stream = () => {
    if (state.failTransport) throw Error('controlled failure');
    live.team++;
    return original.pair.stream!({} as never);
  };
  const offer: RegionalOffer = proof ? { ...original,
    teammatesDrained: row => row.phase === 'active' && row.target === instanceId } : original;
  const center = createImRegionalRuntime(ports, offer)!;
  assert.throws(() => createImRegionalRuntime(ports, offer));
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
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(state) { if (state.status === 'connected') ready.resolve(); } });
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
    return { call, connectionId, async request(operation: 'take' | 'active') {
      const response = await post('im/regional-handover', { documentTicket, operation, operationId: 'move', epoch: 2,
        preflight: true, profile, realm: 'global', peerInstance: offer.peerInstance });
      assert.ok(response.ok, 'control ' + response.status);
      await response.json();
    } };
  }
  const a = await connect(), b = await connect(), gate = createRegionalClientGate();
  gate.enable({ identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: offer.peerInstance },
    lifetime: occupancy.admission, control: { peerInstance: instanceId, connectionId: a.connectionId,
      assertCurrent: assertWritable, assertConnectionCurrent: assertWritable }, imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({ platform, identity: () => platform,
      async start() { state.live++; }, async close() { state.live--; } })),
    async quiesce() { assertWritable(); }, serialize: fn => fn() });
  t.after(async () => {
    original.close();
    await center.close();
    if (gate.phase() === 'local') await gate.handover('cleanup', 3);
  });
  await gate.reclaim('boot', 0);
  assert.equal(state.live, 3);
  await gate.handover('move', 1);
  async function activate() {
    await a.request('take');
    assert.equal(state.live, 0);
    await a.request('active');
    if (proof) await center.whenTeammatesReady();
    await disabled.promise;
    assert.equal(getScope(), ambient);
  }
  return { a, b, original, state, center, activate, secrets, live, scanned, controllers: () => controllers };
}

test('managed peer without teammate drain evidence never starts saved connections', { timeout: 15000 }, async t => {
  const f = await fixture(t, false);
  const { id } = await addBotImConnectionRecord({ botId: 'bot', channel: 'wecom' });
  assert.ok(f.secrets.write(secretKeyPrefixFor(id) + 'wecom-bot-id', 'fixture'));
  assert.ok(f.secrets.write(secretKeyPrefixFor(id) + 'wecom-bot-secret', 'synthetic'));
  await f.activate();
  await assert.rejects(f.center.whenTeammatesReady());
  await assert.rejects(f.b.call('list'));
  assert.equal(f.live.team, 0);
});

test('two documents share one active round with a signed policy, live iMessage and bound polling', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const config = await loopback(t);
  const { id } = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const key = secretKeyPrefixFor(id) + 'bluebubbles-config';
  assert.ok(f.secrets.write(key, JSON.stringify({ ...config, listenPort: 18747 })));
  await f.activate();
  assert.equal((await f.b.call('get-imessage-config', { id })).listenPort, 18747);
  await f.a.call('update-imessage-config', { id, config: { ...config, password: 'fixture' } });
  assert.equal(JSON.parse(f.secrets.read(key)!).listenPort, config.listenPort);
  assert.equal((await f.b.call('get-imessage-config', { id })).listenPort, config.listenPort);
  const { runId } = await f.b.call('wecom-registration-begin', start);
  await assert.rejects(f.a.call('wecom-registration-cancel', { runId }), /403/);
  await f.scanned.promise;
  assert.ok(f.live.polls > 0);
  await f.b.call('wecom-registration-cancel', { runId });
  const registration = f.original.team.registration;
  await f.center.pause();
  const events = f.state.events.length;
  assert.throws(() => registration.feishuStatus({ status: 'cancelled', runId }));
  assert.equal(f.state.events.length, events);
  f.original.close();
  f.original.close();
  assert.throws(f.original.assertReady);
  await f.center.close();
});

test('one-shot caller scope and original term control both personal lifecycles', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  for (const key of Object.values(keys).flat()) assert.ok(f.secrets.write(key, 'fixture'));
  await f.activate();
  const { lifecycle } = f.controllers();
  const outcomes = [];
  assert.ok(lifecycle);
  for (const channel of ['wecom', 'dingtalk'] as const) {
    const check = f.original.assertReady;
    await assert.rejects(lifecycle(channel, 'clear', () => { throw Error('withdrawn'); }), /withdrawn/);
    await lifecycle(channel, 'stop', check);
    const restart = await lifecycle(channel, 'start', check).then(() => 'ok', String);
    const clear = await lifecycle(channel, 'clear', check).then(() => 'ok', String);
    const saved = keys[channel].filter(key => f.secrets.read(key) !== null).length;
    t.diagnostic(JSON.stringify({ channel, restart, clear, saved }));
    outcomes.push({ restart, clear, saved });
  }
  assert.deepEqual(outcomes, Array(2).fill({ restart: 'ok', clear: 'ok', saved: 0 }));
  f.state.held = true;
  await assert.rejects(lifecycle('wecom', 'start', f.original.assertReady));
  f.state.held = false;
  f.state.generation++;
  await assert.rejects(lifecycle('dingtalk', 'start', f.original.assertReady));
  await f.center.pause();
  await assert.rejects(lifecycle('wecom', 'start', f.original.assertReady));
});

for (const channel of ['wecom', 'dingtalk'] as const) {
  test(channel + ' restarts the original personal instance on failure and clears only after adoption', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const credentials = keys[channel];
    for (const key of credentials) assert.ok(f.secrets.write(key, 'fixture'));
    const count = () => channel === 'wecom' ? f.live.sockets : f.live.streams;
    await f.activate();
    assert.equal(count(), 1);
    const clear = t.mock.method(f.controllers()[channel], 'clearCredentials');
    const adopt = () => f.a.call('adopt', { channel, botId: 'bot' });
    f.state.failTransport = true;
    await assert.rejects(adopt);
    assert.deepEqual(listBotImConnections(), []);
    assert.equal(count(), 2);
    assert.equal(clear.mock.callCount(), 0);
    assert.deepEqual(credentials.map(k => f.secrets.read(k)), ['fixture', 'fixture']);
    f.state.failTransport = false;
    await adopt();
    assert.equal(clear.mock.callCount(), 1);
    await clear.mock.calls[0].result;
    assert.deepEqual(credentials.map(k => f.secrets.read(k)), [null, null]);
    assert.equal(f.live.team, 1);
    await f.a.request('active');
    assert.equal(f.live.team, 1);
    assert.equal((await f.b.call('list')).connections.length, 1);
    const stale = f.original.team.personal;
    f.state.current = false;
    assert.throws(f.original.assertReady);
    assert.throws(stale.telegramContextId);
    await assert.rejects(f.b.call('list'));
  });
}
