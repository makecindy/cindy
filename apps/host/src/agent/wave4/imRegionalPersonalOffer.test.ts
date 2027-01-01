import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDefaultDingTalkStreamClient, createDefaultWecomWSClient } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createRegionalClientGate } from '../../../../desktop/src/main/im/regionalClientHandoff.js';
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
import { imChatSource } from '../../../../desktop/src/main/im/shared/chatSources.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from './runtimeOwners.js';
import { createImRegionalRuntime, type RegionalOffer } from './imRegionalRuntime.js';
import { canonicalizeWechatCompatibilityManifestPayload, type WechatCompatibilityManifestPayload } from '../../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import { createImRegionalPersonalOffer, type PersonalOfferPorts } from './imRegionalPersonalOffer.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { WechatTaskStore } from '../../../../desktop/src/main/im/wechat/taskStore.js';

const unused = (): never => assert.fail('unexpected external IM access');
const entry: HostIpcEntry = { channel: 'wechatBot:get-state', contractVersion: 1, documentScope: 'connection',
  nativeOnly: true, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [], result: { type: 'json' } };
const companion: HostIpcEntry = { ...entry, channel: 'wechatBot:set-companion', access: 'write', params: [{ type: 'string' }] };

async function fixture(context: TestContext, bound = false) {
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
  const state = { current: true, held: false, generation: 0, live: 0, starts: 0, stops: 0, polls: 0, requests: 0 };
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
  if (bound) {
    const data = Buffer.alloc(32, 1);
    const store = new WechatTaskStore(client, data);
    await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: 1 });
    const { secrets } = createOwnerScopedImSecretStore({ userDataDir: () => profile,
      ownerStorageKey: () => dataOwnerStorageKey('fixture'), isAvailable: () => true,
      encrypt: v => disk.encrypt(v), decrypt: v => disk.decrypt(v) });
    assert.ok(secrets.write('wechat_data_key_v1', data.toString('base64')));
    assert.ok(secrets.write('wechat_credentials_epoch', JSON.stringify({ bindingEpoch: 'epoch', botToken: 'fixture',
      ilinkBotId: 'bot', userId: 'user', baseUrl: 'https://fixture.weixin.qq.com', boundAt: 1 })));
    store.destroy();
  }
  const registered = new Set<unknown>();
  const routes = createHostFeishuCompanionRoutes({ root: rootDir, captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!, maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'], created: unused, patch: unused,
    cardHome: unused, canRun: unused, ensureCanonical: unused, primaryRoute: unused, check: unused });
  t.after(bindImRuntimePorts({ readDefaults: () => IM_DEFAULT_SETTINGS, translate: (key: string) => key, companionRoutes: routes.personal,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver(handler: unknown) {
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

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Date.now();
  const payload: WechatCompatibilityManifestPayload = { schemaVersion: 1, sequence: 3,
    generatedAt: now, expiresAt: now + 3600000,
    rules: [{ minVersion: '1.0.0', maxVersion: '2.0.0', action: 'disable', reason: 'unsupported' }] };
  const bytes = JSON.stringify({ ...payload, signature: sign(null, Buffer.from(canonicalizeWechatCompatibilityManifestPayload(payload)),
    privateKey).toString('base64') });
  const cache = path.join(profile, 'controlled-config', 'wechat-compatibility-policy.v1.json');
  const manifest = Promise.withResolvers<void>(), disabled = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>();
  const events: { channel: string; value: unknown }[] = [];
  const inputs: PersonalOfferPorts = {
    profile, version: '1.2.3', isPackaged: true, assertCurrent: () => assert.ok(current()),
    policy: { manifestUrl: 'https://policy.example.test/manifest.json', trustedHelpUrlPrefixes: [],
      publicKeySpkiBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') },
    async outboundFetch(url, init, check) {
      check!();
      const target = new URL(String(url));
      if (target.hostname === 'fixture.weixin.qq.com') {
        if (target.pathname.endsWith('/getupdates')) {
          state.polls++;
          const signal = init!.signal!;
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          throw signal.reason;
        }
        if (target.pathname.endsWith('/notifystart')) state.starts++;
        else if (target.pathname.endsWith('/notifystop')) { state.stops++; stopped.resolve(); }
        else unused();
        return Response.json({ ret: 0 });
      }
      if (init?.method === 'POST') return new Response('{"ok":true}');
      assert.equal(url, 'https://policy.example.test/manifest.json');
      state.requests++;
      await manifest.promise;
      return new Response(bytes, { headers: { 'content-type': 'application/json' } });
    },
    publish(origin, channel, value) {
      assert.deepEqual(origin, owner);
      events.push({ channel, value });
      if ((value as { phase?: string }).phase === 'disabled_by_policy') {
        disabled.resolve();
        if (bound) throw Error('state listener unavailable');
      }
    },
    media: check => ({ cacheImage: unused, getCachedImage: unused, resolveMediaUrl(url) { check(); return url; } }),
    files: check => ({ async stage() { check(); return unused(); } }),
    switchReplyTarget: unused,
  };
  const supplied = createImRegionalPersonalOffer(inputs);
  const pairBinding = context.mock.method(supplied.pair, 'bindPair');
  const wechatBinding = context.mock.method(supplied.wechat, 'bindWechat');
  const offer: RegionalOffer = {
    version: 1, peerInstance: 'desktop', assertReady: assertWritable, ...supplied,
    team: {
      runtime: { archiveLanes: unused, directDeliveryDirectory: unused, clearDirectDeliveries: unused,
        readWechatChannelSettings: unused, writeWechatBinding: unused, assertWritable,
        onConnectionsChanged: unused, onWechatSettingsChanged: unused, updateRoutingIdentity: unused,
        log: { info: unused, warn: unused, error: unused } },
      transports: { media: unused, files: unused, reportDeliveryFailure: unused,
        personalFeishuIm: unused, fetch: unused, socket: unused, stream: unused },
      registration: { postForm: unused, getJson: unused, feishuStatus: unused, wecomStatus: unused },
      personal: { channel: { switchReplyTarget: unused, emitChanged: unused }, get authDeps(): never { return unused(); },
        pluginEngineName: unused, telegramContextId: unused, feishuRegistration: unused }, adopt: unused,
    },
  };
  const center = createImRegionalRuntime(ports, offer)!;
  const route = createHostIpcRoute({ instanceId, readOwnerStamp, entries: [entry, companion], assertWritable,
    bindings: {
      [entry.channel]: (args, ctx) => center.capture().wx.invoke(ctx, 'wechatBot:get-state', args),
      [companion.channel]: (args, ctx) => center.capture().wx.invoke(ctx, 'wechatBot:set-companion', args),
    } });
  const token = randomUUID();
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp, ipcRoute: route, regionalHandover: () => center.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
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

    async function invoke(item = entry, args: unknown[] = []) {
      const result = await post('ipc/' + encodeURIComponent(item.channel), { documentTicket, args }, item);
      const body = await result.json();
      if (!result.ok) throw Error(JSON.stringify(body.error));
      return body.result;
    }
    return { invoke, connectionId,
      async request(operation: string, operationId = 'move', epoch = 2) {
        const response = await post('im/regional-handover', { documentTicket, operation, operationId, epoch,
          preflight: true, profile, realm: 'global', peerInstance: 'desktop' });
        if (!response.ok) throw Error('control ' + response.status);
        return (await response.json()).result;
      } };
  }

  const a = await connect();
  const gate = createRegionalClientGate();
  gate.enable({ identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: 'desktop' },
    lifetime: occupancy.admission, control: { peerInstance: instanceId, connectionId: a.connectionId,
      assertCurrent: assertWritable, assertConnectionCurrent: assertWritable }, imStarted: () => true,
    proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
    personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({ platform, identity: () => platform,
      async start() { state.live++; }, async close() { state.live--; } })),
    async quiesce() { assertWritable(); }, serialize: fn => fn() });
  t.after(async () => { manifest.resolve(); await center.close(); });
  await gate.reclaim('boot', 0);
  assert.equal(await a.request('query'), null);
  assert.equal(state.requests, 0);
  assert.equal((await gate.handover('move', 1)).phase, 'drained');
  assert.equal(state.live, 0);
  await a.request('take');
  await a.request('active');
  const wx = wechatBinding.mock.calls[0].result!, pair = pairBinding.mock.calls[0].result!;
  assert.equal(state.requests, 1);
  return { a, state, stopped, center, cache, bytes, events, manifest, disabled, registered, wx, pair, offer, inputs };
}

const rows = [{ id: 'expired', sessionId: 's', rowid: 7, text: 'timeout', createdAt: 1000 }];
const platforms = ['dingtalk', 'wecom', 'wechat'];
const chatPlatforms = ['dingtalk', 'wecom'] as const;

test('personal transports use the SDK factories, original settings and signed policy', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  assert.equal(f.offer.pair.stream, createDefaultDingTalkStreamClient);
  assert.equal(f.offer.pair.socket, createDefaultWecomWSClient);
  for (const platform of platforms) assert.ok(getImOrchestrator(platform));
  const sources = chatPlatforms.map(platform => imChatSource(platform)!);
  for (const source of sources) {
    assert.ok(source);
    assert.equal(source.botId(), null);
    assert.equal(source.connected(), false);
    assert.deepEqual(await source.known!('fixture-bot'), []);
  }
  assert.equal(f.wx.isCompatibilityDisabled(), false);
  const duplicate = createImRegionalPersonalOffer(f.inputs);
  assert.throws(() => duplicate.wechat.bindWechat(f.inputs.assertCurrent, f.inputs.assertCurrent, new AbortController().signal));
  assert.equal(f.state.requests, 1);
  assert.equal((await f.a.invoke()).phase, 'disconnected');
  assert.equal(await f.wx.settings.botActive('missing'), false);
  assert.equal((await f.a.invoke(companion, ['bot'])).companionBotId, 'bot');
  assert.equal(f.events.filter(e => e.channel === 'wechatBot:channel-settings-changed').length, 1);
  await f.pair.personalChannelChanged('wecom');
  assert.equal(f.events.at(-1)?.channel, 'imPersonalChannel:changed');
  assert.equal(f.pair.media?.resolveMediaUrl('asset'), 'asset');
  assert.deepEqual(await f.wx.host.httpPostForm('https://fixture.test', new URLSearchParams()), { status: 200, body: { ok: true } });
  f.wx.publishExpiry(rows);
  assert.deepEqual(f.events.at(-1), { channel: 'local-db:messages:created', value: { sessionId: 's',
    message: { sessionId: 's', id: 'expired', clientId: 'expired', role: 'assistant', rowid: 7, content: 'timeout',
      toolUseId: null, agentMeta: null, createdAt: new Date(1000).toISOString() } } });
  f.manifest.resolve();
  await f.disabled.promise;
  assert.equal(f.wx.isCompatibilityDisabled(), true);
  assert.equal((await f.a.invoke()).phase, 'disabled_by_policy');
  assert.equal(readFileSync(f.cache, 'utf8'), f.bytes);
  await Promise.all([f.center.pause(), f.center.pause()]);
  assert.equal(f.registered.size, 0);
  for (const platform of platforms) assert.equal(getImOrchestrator(platform), undefined);
  for (const platform of chatPlatforms) assert.equal(imChatSource(platform), null);
  f.center.resume();
  await f.a.request('take', 'resume', 3);
  await f.a.request('active', 'resume', 3);
  for (const [index, platform] of chatPlatforms.entries()) {
    const resumed = imChatSource(platform);
    assert.ok(resumed && resumed !== sources[index]);
  }
  assert.equal((await f.a.invoke()).phase, 'disabled_by_policy');
  assert.equal(f.state.requests, 2);
  const count = f.events.length;
  f.wx.publishExpiry(rows);
  assert.equal(f.events.length, count);
  await f.center.close();
  await f.center.close();
  for (const platform of chatPlatforms) assert.equal(imChatSource(platform), null);
});

for (const boundary of ['pause', 'owner', 'generation', 'hold', 'lease'] as const) {
  test('late policy and instance callbacks cannot write after ' + boundary, async t => {
    const f = await fixture(t);
    const sources = chatPlatforms.map(platform => imChatSource(platform)!);
    if (boundary === 'pause') await f.center.pause();
    if (boundary === 'owner') commitVolatileAppSession('cloud', 'next', true);
    if (boundary === 'generation') f.state.generation++;
    if (boundary === 'hold') f.state.held = true;
    if (boundary === 'lease') f.state.current = false;
    const count = f.events.length;
    f.manifest.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(existsSync(f.cache), false);
    assert.throws(() => f.pair.media?.resolveMediaUrl('asset'));
    await assert.rejects(f.wx.host.httpPostForm('https://fixture.test', new URLSearchParams()));
    await assert.rejects(f.wx.settings.botActive('bot'));
    for (const source of sources) {
      assert.throws(() => source.botId());
      await assert.rejects(source.known!('bot'));
    }
    f.wx.publishExpiry(rows);
    f.pair.personalChannelChanged('wecom');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.events.length, count);
    f.state.current = true;
    f.state.held = false;
  });
}

test('signed disable stops the live WeChat poll once', { timeout: 15000 }, async t => {
  const f = await fixture(t, true);
  assert.equal((await f.a.invoke()).bound, true);
  assert.deepEqual([f.state.starts, f.state.polls], [1, 1]);
  f.manifest.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(existsSync(f.cache));
  assert.ok(f.events.some(e => (e.value as { phase?: string }).phase === 'disabled_by_policy'));
  await f.stopped.promise;
  assert.equal((await f.a.invoke()).phase, 'disabled_by_policy');
  await f.center.pause();
  assert.equal(f.state.stops, 1);
});
