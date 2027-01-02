import '../boot-settings.ts';
import { createQuotaProxy } from '../../../desktop/src/main/host-window-adapters/providerQuotaProxyCore.ts';
import assert from 'node:assert/strict';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { hostOutbound } from '../outbound.mjs';
import { generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { providerShareReceivedNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { applyHostNewMakerWorktreePref, getHostNewMakerDefaultsByVendor } from '../agent/remote-draft-preferences.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.ts';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { hostAssemblySources } from './wiring/index.ts';
import { createHostModelAccess } from '../agent/model-access.ts';
import { createProviderCatalog } from '../agent/providers.mjs';
import { createWave4RuntimeOwners, createWave4WindowRegistrar } from '../agent/wave4/runtimeOwners.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { CodexAgent } from '../../../../packages/maker-core/src/agents/codex/index.ts';
import { parseCodexAccountIdentity } from '../../../desktop/src/main/maker-host/codex-auth-identity.ts';
import { createCodexLocalModelSink } from '../../../desktop/src/main/maker-host/codexLocalModelSink.ts';
import { beginProviderRouteMutation } from '../../../desktop/src/main/maker-host/provider-route.ts';
import { setProviderDisabled, setProviderHidden } from '../../../desktop/src/main/maker-host/model-disable-store.ts';
import { setPreserveUnreadableSettingsFilesByDefault } from '../../../desktop/src/main/maker-host/override-settings-file.ts';
import { createCustomProvider, getCustomProvider, updateCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { accountOwnerPrefix } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { getActiveCatalog, getBaseOfficialCatalog, setActiveCatalog, setCustomProviderConfigs, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.ts';
import { createHandleSetModel } from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts';
import { createSessionRuntimeFallback } from '../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.ts';
import { batchOneSources, createSessionControlAdmission } from './wiring/services.ts';

const family = 'wave4-model-providers';
const entries = HOST_IPC_FAMILIES[family];
const memory = 'maker:sync-provider-model-memory';
const note = 'provider-share:set-received-note';
const scan = 'maker:provider:import:local-scan';
const edit = 'maker:provider:import:local-edit';
const preview = 'maker:provider:import:preview';
const cancel = 'maker:provider:import:cancel';
const detect = 'maker:provider:detect';
const list = 'maker:provider:models-fetch';
const probe = 'maker:provider:test-connection';
const snapshot = effort => ({ 'pi:*': { effortByModel: { m: effort }, fastByModel: {} } });

const rotate = 'model-access:rotate';
const refresh = 'maker:provider:models-refresh';
const rediscover = 'maker:provider:models-rediscover';
const auto = 'maker:provider:models-auto-refresh';
const apply = 'model-groups:apply-switch-offer';
const sessionId = 'session';
const providerId = 'acp-plugin:test:harness';
const offer = { agentKind: 'acp', model: 'new', providerId, groupName: 'g', crossEngine: false,
  modelName: 'New', sourceName: 'Plugin', fromLabel: 'Old · Plugin', selection: { type: 'route', id: 'g' } };
const usage = 'maker:provider:account-usage';
const bailian = 'maker:provider:bailian-quota-connection';
const qianfan = 'maker:provider:qianfan-quota-connection';
const quotaCommands = [[usage, [{ providerId: 'q' }, { sender: 1 }]],
  [bailian, [{ providerId: 'c', action: 'connect' }, { sender: 1 }]],
  [qianfan, [{ providerId: 'q', action: 'disconnect' }, { sender: 1 }]]];
const commands = [[rotate, []], [refresh, ['xd']], [rediscover, ['xd']], [auto, ['providers-open']],
  [apply, [{ sessionId, offer }]]];

function sessionSwitch(db, control) {
  db.prepare('INSERT INTO sessions(id,created_at,updated_at,status,model,provider_id,agent_kind) VALUES (?,1,1,?,?,?,?)')
    .run(sessionId, 'active', 'old', providerId, 'acp');
  const effective = { agentKind: 'acp', model: 'old', providerId, effort: null, fastMode: false };
  const setModel = createHandleSetModel(() => ({
    agentSwitchPending: {}, maker: { getSession: () => undefined }, canApplyAutomaticRuntimeSelection: () => true,
    captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit() {} }), assertReviewSettingsUnlocked: async () => {},
    agentSwitchDeps: { admitPluginEngineTarget: () => ({ model: offer.model, effort: '' }) },
    persistSessionFields: (id, patch, options) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, applyContextWindowBudget: () => undefined,
      broadcastSessionPatched: () => { control.patches++; },
    }, id, patch, options),
  }));
  return createSessionRuntimeFallback({
    readSessionRuntimeProfiles: async () => ({ effective, control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 } }),
    canApplyAutomaticRuntimeSelection: () => true, readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
    readModelGroupFallbackCandidate: async () => ({ candidate: { ...effective, model: offer.model } }),
    maker: { getSession: () => undefined },
    applySessionRuntimeSelection: (sid, model, pid, sel, opts) => setModel(sid, model, pid, undefined, sel, opts),
    runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
  });
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

let beforeViews;
let afterViews;
let afterListed;

async function fixture(context, codex) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'model-provider-route-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  for (const key of ['XDT_MODELS_PATH', 'XDT_DISABLE_MODELS_FETCH', 'CINDY_HOST_APP_DATA_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    const original = process.env[key];
    process.env[key] = key === 'CINDY_HOST_APP_DATA_DIR' ? root : source;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  process.env.XDT_DISABLE_MODELS_FETCH = '1';
  process.env.XDT_MODELS_PATH = path.join(root, 'catalog.json');
  fs.writeFileSync(process.env.XDT_MODELS_PATH, JSON.stringify(codex ? BUNDLED_CATALOG : getActiveCatalog()));
  if (codex) fs.writeFileSync(path.join(root, 'endpoint.global.json'), JSON.stringify({ authApiBaseUrl: 'https://fixture.invalid' }));
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired);
  let held = false, generation = 0;
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: retired,
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  const login = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const providerConfig = createHostProviderConfig({ profileDir: profile, ownerId: 'fixture', credentials,
    openExternal: () => assert.fail(), isProfileHeld: () => held, profileHoldGeneration: () => generation });
  t.after(() => providerConfig.close());
  const events = createEventHub();
  const pushes = [];
  let onPush;
  t.after(events.subscribe(event => { pushes.push(event); onPush?.(event); }));
  const owner = getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(gate.admission, getActiveDataOwnerPushStamp, onAppSessionInvalidated);
  t.after(sessionControlAdmission.dispose);
  const assertWritable = () => gate.admission.assertCurrent();
  const profileHoldGeneration = () => generation;
  const taskWriteAdmission = { assertWritable, profileHoldGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending };
  const services = { profileDir: profile, runtime: { state: 'ready', owner: 'fixture' }, account: { authenticated: true, realm: 'global' },
    providerConfig, hostWriteRefusal: () => held ? "hold" : null, taskWriteAdmission, sessionControlAdmission, admission: gate.admission, eventHub: events,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration }, hostSessionStop: { ipc: {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
    hostAuxiliaryModels: { ipc: {} }, hostLog: console };
  const token = randomUUID(), instanceId = randomUUID();
  const control = { posts: 0, patches: 0, fetches: 0, catalogs: [], observed: [], async before() {}, after() {} };
  const model = createHostModelAccess({
    ownerId: 'fixture', region: 'global', readKey: () => providerConfig.builtinStore.get('xd'),
    writeKey: () => assert.fail('unscoped writer'), isProfileHeld: () => held, profileHoldGeneration,
    publish: status => control.after('rotate', status), onKeyChanged() {},
    async request(route, method, signal) {
      assert.equal(route, '/api/model-access/credentials/rotate');
      assert.equal(method, 'POST');
      control.posts++;
      await control.before('rotate', signal);
      return { apiKey: 'synthetic-' + control.posts, endpoint: 'https://fixture.invalid' };
    },
  });
  t.after(model.close);
  const writer = providerConfig.builtinApiKeyWriter('fixture');
  const listProviders = createProviderCatalog({
    readProviders: async () => codex?.views ? (await beforeViews?.(), await providerConfig.publicViews(false).finally(() => afterViews?.()))
      : [{ id: 'xd', connected: true, source: 'builtin' }],
    fetchModels: async (gateway, signal) => {
      assert.equal(gateway.credential, providerConfig.builtinStore.get('xd'));
      control.fetches++;
      await control.before('fetch', signal);
      return [{ id: 'model-' + control.fetches }];
    },
    readModels: () => [], readHoldGeneration: profileHoldGeneration, isProfileHeld: () => held,
    applyModels(models) { control.catalogs.push(models); control.after('catalog'); },
  });
  const current = () => {
    const now = getActiveDataOwnerPushStamp();
    return now.ownerGeneration === owner.ownerGeneration && now.dataOwnerId === owner.dataOwnerId;
  };
  const observedList = Object.assign(async options => {
    const result = await listProviders(options);
    afterListed?.();
    return result;
  }, listProviders);
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, profileDir: profile, instanceId, admission: () => gate.admission,
    heldReason: () => held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, lease),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({ current, onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow) }));
  Object.assign(services, { captureWave4: owners.capture, listProviders: observedList, layout: { ...layout, configDir: root },
    agentGraph: { maker: { refreshAgentLocalModels: codex?.refresh ?? (() => assert.fail('unexpected external model request')) } } });
  const batch = batchOneSources(services, {
    current, config: providerConfig, modelAccess: model, fallback: sessionSwitch(opened.db, control),
    ...(codex && { discovery: { openaiMedia: async () => () => false } }),
    observeControl: id => control.observed.push(id),
    modelGroups: { projectBinding: () => null, handlers: { async switchOffer(input, check) {
      assert.equal(input.sessionId, sessionId);
      check();
      await control.before('switch');
      return offer;
    } } },
  });
  (await owners.beginStartup())({ current, batch, im: { official: () => null },
    rotate: scope => model.rotateForOwner(scope, writer) });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services));
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === family), ctx)[family];
  const mismatches = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    log: record => {
      if (record.outcome === 'result_mismatch') mismatches.push(record);
      control.onReply?.(record);
    } });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const base = await listen(t, createHostServer({ instanceId, token, ipcRoute: route, events, nativeWindowPublicKey: publicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller, send) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (document, deliver) => disconnect.registerDocument(document, owner, deliver),
      });
    } }));
  t.after(() => controllers.close());
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
    'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const ready = Promise.withResolvers();
  const connection = { id: headers['x-cindy-model-connection'], instance: instanceId, owner, signal: new AbortController().signal };
  let challenge;
  const stream = startHostEventStream({ confirmations: true, wallpaperProgress: {
    owner: getActiveDataOwnerPushStamp, connection: () => connection,
    onReady: port => { challenge = port.windowChallenge; },
  },
    open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
    onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  async function post(document, channel, body, options = {}) {
    const entry = entries.find(e => e.channel === channel);
    const res = await fetch(base + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST', signal: options.signal,
      headers: { ...headers, ...(options.offline && { 'x-cindy-model-connection': randomUUID() }), 'content-type': 'application/json', 'x-cindy-ipc-document': document,
        ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ owner, ...body }) });
    return { status: res.status, ...await res.json() };
  }
  async function open(document, windowRole) {
    const born = Date.now();
    let windowBinding;
    if (windowRole) {
      assert.ok(challenge);
      const ts = born.toString(16).padStart(12, '0');
      document = ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15);
      const streamId = headers['x-cindy-model-connection'];
      const message = ['cindy-window-open', 1, 2, instanceId, streamId, challenge, 1, document, born,
        owner.dataOwnerId, owner.ownerGeneration, windowRole];
      windowBinding = { version: 1, streamId, connectionGeneration: 1, documentId: document, ownerStamp: owner,
        windowRole, proof: sign(null, Buffer.from(JSON.stringify(message)), privateKey).toString('base64url') };
    }
    const response = await post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born, windowBinding });
    assert.equal(response.status, 200, JSON.stringify(response));
    const call = (channel, args, name = document, options) => post(name, channel, { args, documentTicket: response.result }, options);
    return { call, async run(channel, args) {
      const reply = await call(channel, args);
      assert.equal(reply.ok, true, channel + ' ' + JSON.stringify(reply.error));
      return reply.result;
    }, retire: () => post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: response.result }) };
  }
  const proxyOptions = { baseUrl: base, token, instanceId, readOwner: () => ({ ...owner, canEnterApp: true }),
    applyAuthState() {}, modelConnection: () => connection };
  return { t, proxyOptions, owner, control, providerConfig, release: gate.release, owners, key: () => providerConfig.builtinStore.get('xd'),
    model: () => opened.db.prepare('SELECT model FROM sessions WHERE id=?').pluck().get(sessionId),
    source, login, open, pushes, bindings, hold(value) { held = value; generation++; },
    observe(fn) { onPush = fn; } };
}

test('provider catalog contracts preserve legacy results and negotiate image discovery across a connected Host document', async t => {
  const f = await fixture(t);
  const legacyWindow = await f.open('legacy-catalog');
  const document = new AbortController();
  t.after(() => document.abort());
  const paths = [];
  const requests = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (address, options, check) => {
    check();
    const url = new URL(address);
    assert.ok(['ordinary.test', 'openrouter.ai'].includes(url.hostname));
    assert.equal(options.method ?? 'GET', 'GET');
    requests.push(url.href);
    if (url.pathname !== (url.hostname === 'ordinary.test' ? '/v1/models' : '/api/v1/models'))
      return Response.json({}, { status: 404 });
    const modality = url.searchParams.get('output_modalities');
    const row = (id, output) => ({ id, architecture: { input_modalities: ['text'], output_modalities: output } });
    if (modality === 'image') return Response.json({ data: [row('mixed', ['text', 'image']), row('art', ['image'])] });
    if (modality === 'speech') return Response.json({ data: [row('voice', ['speech'])] });
    return Response.json({ data: [row('chat', ['text']), row('mixed', ['text'])] });
  });
  for (const version of [1, 2, 3, 4]) {
    const extended = version >= 2;
    const client = createHostIpcProxy({ ...f.proxyOptions, fetch: async (url, init) => {
      const pathname = decodeURIComponent(new URL(url).pathname);
      paths.push(pathname);
      const response = await fetch(url, init);
      if (version === 1 || pathname !== '/control/ipc-manifest') return response;
      const manifest = await response.json();
      manifest.entries = manifest.entries.filter(entry => ![detect, list].some(channel =>
        [3, 4].some(v => v > version && entry.channel === `${channel}:v${v}`)));
      return Response.json(manifest);
    } });
    for (const baseUrl of ['https://ordinary.test/v1', 'https://openrouter.ai/api/v1']) {
      const official = new URL(baseUrl).hostname === 'openrouter.ai';
      for (const channel of [detect, list]) {
        requests.length = paths.length = 0;
        const spec = { baseUrl, agent: 'pi', authMethod: 'apiKey', ...(channel === detect && { requestId: 'probe' }) };
        const args = [spec];
        const result = extended
          ? await client.invoke(entries.find(entry => entry.channel === channel), args, { id: 'catalog-v' + version, signal: document.signal })
          : await legacyWindow.run(channel, args);
        if (extended) assert.ok(paths.includes('/api/ipc/' + channel + ':v' + version), paths.join(', '));
        const catalog = channel === detect ? result.catalog : result;
        assert.equal(catalog.ok, true);
        const expectedComplete = extended ? true : channel === list ? !official : undefined;
        assert.equal(catalog.complete, expectedComplete);
        assert.deepEqual(catalog.models.map(model => model.id), official
          ? extended ? ['chat', 'mixed', 'voice', 'art'] : ['chat', 'mixed', 'voice'] : ['chat', 'mixed']);
        assert.equal(catalog.models[0].openRouterTextOnly, official && extended ? true : undefined);
        assert.equal(catalog.models[1].discoveredMetadata?.mode, official && extended ? 'image_generation' : undefined);
        assert.equal(requests.filter(url => url.endsWith('output_modalities=image')).length, official && extended ? 1 : 0);
      }
    }
  }
});

test('legacy provider channels keep the original failure code while negotiated contracts report the admission rejection', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const legacyWindow = await f.open('legacy-admission');
  const document = new AbortController();
  t.after(() => document.abort());
  const client = createHostIpcProxy({ ...f.proxyOptions, fetch: (url, init) => fetch(url, init) });
  const baseUrl = await listen(f.t, createServer((req, res) => {
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This account only allows Codex official clients' } }));
  }));
  const probeInput = { kind: 'adhoc', requestId: 'probe', spec: { baseUrl, agent: 'pi', authMethod: 'apiKey',
    apiKey: 'synthetic', modelId: 'model', wireProtocol: 'openai-chat' } };
  const legacyResult = await legacyWindow.run(probe, [probeInput]);
  assert.equal(legacyResult.ok, false);
  assert.equal(legacyResult.code, 'UNKNOWN');
  assert.ok(!JSON.stringify(legacyResult).includes('PROVIDER_CLIENT_ADMISSION_REJECTED'));
  const negotiated = await client.invoke(entries.find(entry => entry.channel === probe), [probeInput], { id: 'current-admission', signal: document.signal });
  assert.equal(negotiated.ok, false);
  assert.equal(negotiated.code, 'PROVIDER_CLIENT_ADMISSION_REJECTED');
  assert.equal(negotiated.decision, 'blocked');
  for (const attempt of negotiated.attempts) assert.equal(attempt.code, 'PROVIDER_CLIENT_ADMISSION_REJECTED');
  const catalogInput = { baseUrl, agent: 'pi', authMethod: 'apiKey' };
  for (const channel of [detect, list]) {
    const input = channel === detect ? { ...catalogInput, requestId: 'catalog-admission' } : catalogInput;
    const codeOf = result => (channel === detect ? result.catalog : result).code;
    const legacyCatalog = await legacyWindow.run(channel, [input]);
    assert.equal(codeOf(legacyCatalog), 'UNKNOWN', channel);
    for (const [version, expected] of [[3, 'UNKNOWN'], [4, 'PROVIDER_CLIENT_ADMISSION_REJECTED']]) {
      const entry = entries.find(entry => entry.channel === channel + ':v' + version);
      const result = await client.invoke(entry, [input], { id: 'catalog-admission-' + version, signal: document.signal });
      assert.equal(codeOf(result), expected, channel + ':v' + version);
    }
  }
});

test('native provider documents isolate draft tickets, outbound probes and committed note delivery', { timeout: 60000 }, async context => {
  const f = await fixture(context);
  const a = await f.open('first'), b = await f.open('second');
  const requests = [];
  const baseUrl = await listen(f.t, createServer((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'model' }] }));
    }
  }));
  fs.writeFileSync(path.join(f.source, 'settings.json'), JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_MODEL: 'fixture-model',
  } }));
  const found = await a.run(scan, []);
  assert.ok(!JSON.stringify(found).includes('synthetic'));
  const item = found.items.find(entry => entry.source === 'claude-code');
  assert.ok(item, JSON.stringify(found.sources));
  const id = item.importId;
  const changes = { name: 'Edited', endpoints: item.endpoints.map(({ protocol, baseUrl }) => ({ protocol, baseUrl })) };
  for (const [channel, args] of [[edit, [id, changes]], [preview, [id]], [cancel, [id]]]) {
    assert.equal((await b.call(channel, args)).ok, false);
  }
  assert.equal((await a.run(edit, [id, changes])).name, 'Edited');
  assert.equal((await a.run(preview, [id, null])).name, 'Edited');
  assert.deepEqual(await a.run(cancel, [id]), { ok: true });
  assert.equal((await a.call(preview, [id])).ok, false);
  const spec = { baseUrl, agent: 'codex', authMethod: 'apiKey', apiKey: 'synthetic' };
  const detection = { ...spec, requestId: 'detect' };
  const connection = { kind: 'adhoc', spec: { ...spec, modelId: 'model', wireProtocol: 'openai-chat' } };
  assert.equal((await a.run(detect, [detection])).catalog.ok, true);
  const count = requests.length;
  assert.ok(count > 0);
  assert.equal((await a.run(list, [spec])).models[0].id, 'model');
  assert.ok(requests.length > count);
  assert.equal((await a.run(probe, [connection])).ok, true);
  assert.ok(requests.some(url => url.endsWith('/chat/completions')));
  const sent = requests.length;
  const args = [f.owner, 'shared', 'kept'];
  f.observe(event => { if (event.channel === 'provider-share:received-notes-changed') f.hold(true); });
  await a.run(note, args);
  assert.equal((await providerShareReceivedNotes.readStrict()).shared, 'kept');
  assert.equal(f.pushes.length, 1);
  assert.deepEqual(f.pushes[0].ownerStamp, f.owner);
  const cases = [[scan, []], [edit, [id, changes]], [preview, [id]], [cancel, [id]], [probe, [connection]],
    [probe + ':v2', [{ ...connection, savedProviderId: 'fixture' }]], [probe + ':v3', [connection]],
    [list, [spec]], [list + ':v2', [spec]], [list + ':v3', [spec]], [list + ':v4', [spec]],
    [detect, [detection]], [detect + ':v2', [detection]], [detect + ':v3', [detection]], [detect + ':v4', [detection]],
    [memory, [snapshot('low')]], [note, [f.owner, 'shared', 'lost']], ...commands, ...quotaCommands];
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.deepEqual(entry.audience, ['local']);
  }
  assert.deepEqual(cases.map(([name]) => name).sort(), entries.map(e => e.channel).sort());
  assert.deepEqual(entries.filter(e => e.ipcKind === 'event').map(e => e.channel), [memory]);
  for (const [key, input] of cases) {
    assert.equal((await a.call(key, input, undefined, { offline: true })).status, 403, key);
  }
  for (const [key, input] of cases) assert.notEqual((await a.call(key, input)).status, 200, key);
  f.hold(false);
  for (const [key, input] of cases) assert.equal((await a.call(key, input, 'second')).status, 403, key);
  for (const [key, input] of cases) {
    const actual = f.bindings[key];
    f.bindings[key] = (...args) => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: key }, () => actual(...args));
    try { assert.notEqual((await a.call(key, input)).status, 200, key); } finally { f.bindings[key] = actual; }
  }
  assert.equal(f.control.posts, 0);
  assert.equal(f.control.catalogs.length, 0);
  assert.equal(f.model(), 'old');
  assert.equal(requests.length, sent);
  assert.equal((await providerShareReceivedNotes.readStrict()).shared, 'kept');
  assert.equal(f.pushes.length, 1);
  await a.run(memory, [snapshot('high')]);
  const defaults = async () => (await getHostNewMakerDefaultsByVendor()).pi.providerModelMemory;
  assert.deepEqual(await defaults(), snapshot('high'));
  const queued = Promise.withResolvers(), started = Promise.withResolvers(), resume = Promise.withResolvers();
  const openFile = fs.promises.open;
  const spy = context.mock.method(fs.promises, 'open', async (target, ...rest) => {
    if (typeof target === 'string' && path.basename(target).startsWith('host-new-maker-defaults.json.')) {
      started.resolve();
      await resume.promise;
    }
    return openFile(target, ...rest);
  });
  const prior = applyHostNewMakerWorktreePref({ worktreeEnabled: true });
  await started.promise;
  const sync = f.bindings[memory];
  f.bindings[memory] = (...input) => { const result = sync(...input); queued.resolve(); return result; };
  const late = a.call(memory, [snapshot('low')]);
  try {
    await queued.promise;
    assert.equal((await a.retire()).status, 200);
  } finally { resume.resolve(); spy.mock.restore(); }
  await prior;
  assert.notEqual((await late).status, 200);
  assert.deepEqual(await defaults(), snapshot('high'));
  assert.equal(f.pushes.length, 2);
  await b.run(memory, [snapshot('low')]);
  assert.deepEqual(await defaults(), snapshot('low'));
  assert.equal(f.pushes.length, 3);
  f.login('other');
  assert.notEqual((await b.call(note, args)).status, 200);
  assert.equal(f.pushes.length, 3);
});

test('rotation, automatic and manual catalogs, rediscovery and switch use the original writer and settle across hold', async context => {
  const f = await fixture(context);
  const a = await f.open('catalog'), b = await f.open('chat');
  const c = f.control;
  c.after = step => { if (step === 'rotate') f.hold(true); };
  assert.equal((await a.call(rotate, ['invalid'])).status, 400);
  assert.equal((await b.call(auto, ['startup'])).status, 400);
  assert.equal((await b.call(apply, [{ sessionId, offer: { ...offer, model: '' } }])).status, 400);
  const receipt = await a.run(rotate, []);
  assert.equal(receipt.state, 'ok');
  assert.ok(!JSON.stringify(receipt).includes('synthetic'));
  assert.equal(f.key(), 'synthetic-1');
  assert.equal(c.posts, 1);
  f.hold(false);
  c.after = step => { if (step === 'catalog') f.hold(true); };
  assert.deepEqual(await b.run(auto, ['providers-open']), { ok: true });
  assert.deepEqual(c.catalogs, [[{ id: 'model-1' }]]);
  f.hold(false);
  assert.deepEqual(await a.run(refresh, ['xd']), { ok: true, providerId: 'xd' });
  assert.deepEqual(c.catalogs.at(-1), [{ id: 'model-2' }]);
  f.hold(false);
  assert.deepEqual(await b.run(rediscover, ['xd']), { ok: true });
  assert.deepEqual(c.catalogs.at(-1), [{ id: 'model-3' }]);
  f.hold(false);
  assert.equal(c.fetches, 3);
  assert.notEqual((await b.call(refresh, ['anthropic'])).status, 200);
  assert.equal(await a.run(apply, [{ sessionId, offer: { ...offer, model: 'replaced' } }]), 'stale');
  assert.equal(f.model(), 'old');
  c.before = async step => { if (step === 'switch') f.hold(true); };
  assert.notEqual((await a.call(apply, [{ sessionId, offer }])).status, 200);
  assert.equal(f.model(), 'old');
  assert.equal(c.patches, 0);
  f.hold(false);
  c.before = async () => {};
  f.observe(event => { if (event.type === 'session_changed') f.hold(true); });
  assert.equal(await b.run(apply, [{ sessionId, offer }]), 'switched');
  assert.equal(f.model(), 'new');
  assert.equal(c.patches, 1);
  assert.deepEqual(c.observed, [sessionId]);
  assert.equal(f.pushes.filter(event => event.type === 'session_changed').length, 1);
  assert.notEqual((await b.call(rotate, [])).status, 200);
  assert.equal(c.posts, 1);
});

test('in-flight rotation cannot commit through a hold cycle, navigation, aborted HTTP request or lost lease', async context => {
  const f = await fixture(context);
  const a = await f.open('departing'), b = await f.open('live');
  const c = f.control;
  c.before = async () => { f.hold(true); f.hold(false); };
  assert.notEqual((await a.call(rotate, [])).status, 200);
  c.before = async () => { assert.equal((await a.retire()).status, 200); };
  assert.notEqual((await a.call(rotate, [])).status, 200);
  assert.notEqual((await a.call(rotate, [])).status, 200);
  assert.equal(c.posts, 2);
  const controller = new AbortController();
  const aborted = Promise.withResolvers();
  const deadline = AbortSignal.timeout(15000);
  c.before = async (_, signal) => {
    signal.addEventListener('abort', aborted.resolve, { once: true });
    deadline.addEventListener('abort', () => aborted.reject(deadline.reason), { once: true, signal });
    controller.abort();
    await aborted.promise;
  };
  await assert.rejects(b.call(rotate, [], undefined, { signal: controller.signal }), { name: 'AbortError' });
  await aborted.promise;
  assert.equal(c.posts, 3);
  assert.ok(!f.key());
  c.before = async () => f.release();
  assert.notEqual((await b.call(rotate, [])).status, 200);
  assert.equal(c.posts, 4);
  assert.ok(!f.key());
});

test('losing the original runtime at final HTTP delivery suppresses the receipt without replaying the committed rotation', async context => {
  const f = await fixture(context);
  const a = await f.open('account');
  let retired;
  f.control.onReply = event => {
    if (event.channel === rotate && event.outcome === 'ok') retired = f.owners.retire();
  };
  const response = await a.call(rotate, []);
  await retired;
  assert.equal(response.status, 409);
  assert.equal(f.key(), 'synthetic-1');
  assert.equal(f.control.posts, 1);
});

test('switching account during a model request leaves the original projection unchanged', async context => {
  const f = await fixture(context);
  const a = await f.open('original');
  await a.run(rotate, []);
  f.control.before = async stage => { if (stage === 'fetch') f.login('other'); };
  assert.notEqual((await a.call(refresh, ['xd'])).status, 200);
  assert.equal(f.control.fetches, 1);
  assert.deepEqual(f.control.catalogs, []);
});

async function quotaFixture(context) {
  const f = await fixture(context);
  const catalog = getActiveCatalog().providers;
  function provider(id, upstream, catalogPresetId) {
    const row = { id, source: 'user', auth: { method: 'apiKey' },
      routing: { codex: { upstream, catalogPresetId, authStrategy: 'api-key-header' } } };
    catalog.push(row);
    f.t.after(() => catalog.splice(catalog.indexOf(row), 1));
    return row;
  }
  provider('q', 'https://qianfan.baidubce.com/v2/tokenplan/personal');
  provider('c', 'https://coding.dashscope.aliyuncs.com/v1', 'aliyun-bailian-coding');
  provider('b', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'aliyun-bailian-token-plan-cn');
  const mixed = provider('mixed', 'https://qianfan.baidubce.com/v2/tokenplan/personal');
  mixed.routing['claude-code'] = {
    upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    catalogPresetId: 'aliyun-bailian-token-plan-cn', authStrategy: 'api-key-header',
  };
  provider('ds', 'https://api.deepseek.com');
  let key = 'synthetic';
  f.providerConfig.mutationSecrets.writeKey('c', 'codex', key);
  const rotateKey = () => f.providerConfig.mutationSecrets.writeKey('c', 'codex', key += '-next');
  const calls = [];
  const proxy = createQuotaProxy({
    open(plan, id, binding, live) {
      assert.ok(live());
      const read = async () => {
        calls.push('read-' + id);
        return { status: 'ready', snapshot: { kind: plan === 'qianfan' ? 'qianfan-personal-quota' : 'bailian-coding-quota',
          fetchedAt: 1, windows: [], used: 1 }, stale: false };
      };
      return {
        async connect() {
          calls.push('connect-' + id);
          await f.control.before('connect');
          return read();
        },
        read,
        async clear() { calls.push('clear-' + id); return true; },
      };
    },
    changed(plan, id) { calls.push('changed-' + id); },
  });
  async function open(id, sender) {
    const w = await f.open(id, sender === 1 ? 'main' : 'secondary');
    const controller = new AbortController();
    f.t.after(() => controller.abort());
    const origin = { sender, owner: f.owner, signal: controller.signal, check: () => controller.signal.throwIfAborted() };
    return { ...w, abort: () => controller.abort(), quota: (channel, input) => proxy(origin, channel, [input],
      async target => {
        const answer = await w.run(channel, [input, target]);
        await f.control.grant?.(input, target);
        return answer;
      }) };
  }
  return { ...f, calls, change: rotateKey, a: await open('quota-a', 1), b: await open('quota-b', 2) };
}

test('quota document binds real Host grants, local sessions and one-time confirmations to the original window', async t => {
  const { a, b, calls } = await quotaFixture(t);
  const connect = { providerId: 'c', action: 'connect' };
  const pending = await a.quota(bailian, connect);
  const confirmationId = pending.bailianCodingBinding.confirmationId;
  const confirm = { providerId: 'c', action: 'confirm', confirmationId };
  assert.equal((await a.quota(usage, { providerId: 'c' })).bailianCodingBinding.confirmationId, confirmationId);
  await assert.rejects(b.quota(bailian, confirm));
  await assert.rejects(a.quota(bailian, { ...confirm, confirmationId: randomUUID() }));
  assert.equal((await a.quota(bailian, confirm)).bailianCodingBinding.state, 'confirmed');
  await assert.rejects(a.quota(bailian, confirm));
  assert.equal((await b.quota(usage, { providerId: 'c' })).error, 'no-credentials');
  assert.equal((await a.quota(qianfan, { providerId: 'q', action: 'connect' })).status, 'ready');
  assert.equal((await a.quota(usage, { providerId: 'q' })).status, 'ready');
  assert.equal((await a.quota(qianfan, { providerId: 'q', action: 'disconnect' })).error, 'no-credentials');
  assert.equal((await a.quota(bailian, { providerId: 'b', action: 'connect' })).status, 'ready');
  assert.equal(calls.filter(c => c === 'connect-c').length, 1);
  assert.equal(calls.filter(c => c === 'changed-c').length, 2);
  await a.retire();
  await assert.rejects(a.quota(usage, { providerId: 'c' }));
});

test('quota document rejects another registration, sender, action, route or receipt replay', async t => {
  const { a, b, hold, change } = await quotaFixture(t);
  const input = { providerId: 'c', action: 'connect' };
  const target = { sender: 1 };
  const grant = () => a.run(bailian, [input, target]);
  const value = await grant();
  const claim = { ...target, receipt: value.ticket };
  assert.equal(JSON.stringify(value).includes('synthetic'), false);
  assert.equal((await b.call(bailian, [input, claim])).ok, false);
  assert.equal((await a.call(bailian, [input, { ...claim, sender: 2 }])).ok, false);
  assert.equal((await a.call(bailian, [{ ...input, action: 'disconnect' }, claim])).ok, false);
  assert.equal((await a.run(bailian, [input, claim])).kind, 'accepted');
  assert.equal((await a.call(bailian, [input, claim])).ok, false);
  assert.equal((await a.call(qianfan, [input, target])).ok, false);
  assert.equal((await a.call(usage, [input, target])).ok, false);
  const next = await grant();
  change();
  assert.equal((await a.call(bailian, [input, { ...target, receipt: next.ticket }])).ok, false);
  hold(true);
  assert.equal((await a.call(bailian, [input, target])).ok, false);
});

for (const mode of ['hold', 'credentials', 'retire', 'abort', 'release', 'owner', 'disconnect']) {
  test('quota document invalidates late native completion on ' + mode, async t => {
    const f = await quotaFixture(t);
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    f.control.before = () => { started.resolve(); return finish.promise; };
    const input = { providerId: 'c', action: 'connect' };
    const pending = f.a.quota(bailian, input);
    await Promise.race([pending, started.promise]);
    if (mode === 'hold') { f.hold(true); f.hold(false); }
    if (mode === 'credentials') f.change();
    if (mode === 'retire') await f.a.retire();
    if (mode === 'abort') f.a.abort();
    if (mode === 'release') await f.release();
    if (mode === 'owner') { f.login('other'); f.login('fixture'); }
    if (mode === 'disconnect') await f.a.quota(bailian, { ...input, action: 'disconnect' });
    finish.resolve();
    await assert.rejects(pending);
    assert.equal(f.calls.filter(c => c === 'changed-c').length, mode === 'disconnect' ? 1 : 0);
    assert.equal(f.calls.filter(c => c === 'clear-c').length, 1);
  });
}

test('quota document rejects an unsigned document even with the original sender number', async t => {
  const f = await quotaFixture(t);
  const other = await f.open('unsigned');
  assert.equal((await other.call(usage, [{ providerId: 'q' }, { sender: 1 }])).ok, false);
});

test('quota document does not open a late connection after a newer disconnect', async t => {
  const f = await quotaFixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.control.grant = input => {
    if (input.action === 'connect') { started.resolve(); return finish.promise; }
  };
  const pending = f.a.quota(qianfan, { providerId: 'q', action: 'connect' });
  await Promise.race([pending, started.promise]);
  await f.a.quota(qianfan, { providerId: 'q', action: 'disconnect' });
  finish.resolve();
  await assert.rejects(pending);
  assert.deepEqual(f.calls, ['changed-q']);
});

test('quota document reads scoped credentials only through the host transport and fences credential replacement', async t => {
  const f = await quotaFixture(t);
  const change = () => f.providerConfig.mutationSecrets.writeKey('ds', 'codex', randomUUID());
  change();
  let requests = 0;
  t.mock.method(hostOutbound, 'outboundFetch', async (url, options, check) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(options.redirect, 'error');
    check();
    if (++requests === 2) change();
    return Response.json({ is_available: true, balance_infos: [] });
  });
  const input = { providerId: 'ds', agent: 'codex', forceRefresh: true };
  const result = await f.a.quota(usage, input);
  assert.equal(result.snapshot.kind, 'deepseek-balance');
  assert.equal(result.dashboardUrl, 'https://platform.deepseek.com/usage');
  await assert.rejects(f.b.quota(usage, input));
  assert.equal(requests, 2);
  assert.deepEqual(f.calls, []);
});

test('quota document disallows reads while native login is not yet acknowledged and retires an old confirmation', async t => {
  const f = await quotaFixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.control.grant = (input, target) => {
    if (target.receipt && input.action === 'connect') {
      started.resolve();
      return finish.promise;
    }
  };
  const input = { providerId: 'c', action: 'connect' };
  const pending = f.a.quota(bailian, input);
  await Promise.race([pending, started.promise]);
  await assert.rejects(f.a.quota(usage, { providerId: 'c' }));
  finish.resolve();
  const previous = (await pending).bailianCodingBinding.confirmationId;
  const replacement = (await f.a.quota(bailian, input)).bailianCodingBinding.confirmationId;
  await assert.rejects(f.a.quota(bailian, { ...input, action: 'confirm', confirmationId: previous }));
  const confirmed = await f.a.quota(bailian, { ...input, action: 'confirm', confirmationId: replacement });
  assert.equal(confirmed.bailianCodingBinding.state, 'confirmed');
});

for (const cause of ['hold', 'credential', 'owner']) {
  test('quota document checks the original authority at final acceptance on ' + cause, async t => {
    const f = await quotaFixture(t);
    let replies = 0;
    f.control.onReply = event => {
      if (event.channel !== bailian || event.outcome !== 'ok' || ++replies !== 2) return;
      if (cause === 'hold') f.hold(true);
      if (cause === 'credential') f.change();
      if (cause === 'owner') f.login('other');
    };
    const pending = f.a.quota(bailian, { providerId: 'c', action: 'connect' });
    if (cause === 'hold') assert.equal((await pending).bailianCodingBinding.state, 'pending');
    else await assert.rejects(pending);
    assert.equal(replies, 2);
    assert.equal(f.calls.filter(c => c === 'connect-c').length, 1);
    assert.equal(f.calls.filter(c => c === 'changed-c').length, cause === 'hold' ? 1 : 0);
  });
}

test('quota document isolates Qianfan and Bailian for different agents of one provider', async t => {
  const f = await quotaFixture(t);
  const target = { sender: 1 };
  const connect = { providerId: 'mixed', action: 'connect' };
  const q = { providerId: 'mixed', agent: 'codex', forceRefresh: true };
  const b = { ...q, agent: 'claude-code' };
  const first = await f.a.run(usage, [q, target]);
  const other = await f.a.run(usage, [b, target]);
  assert.equal(first.plan, 'qianfan');
  assert.equal(other.plan, 'bailian');
  assert.equal(first.binding, other.binding);
  assert.equal(first.generation, other.generation);
  assert.equal((await f.a.call(usage, [b, { ...target, receipt: first.ticket }])).ok, false);
  await assert.rejects(f.a.quota(bailian, connect));
  assert.equal((await f.a.quota(qianfan, connect)).snapshot.kind, 'qianfan-personal-quota');
  const before = [...f.calls];
  const bailianRead = await f.a.quota(usage, b);
  assert.deepEqual(bailianRead, { status: 'unavailable', error: 'no-credentials' });
  assert.deepEqual(f.calls, before);
  assert.equal((await f.a.quota(usage, q)).snapshot.kind, 'qianfan-personal-quota');
  assert.equal((await f.b.quota(usage, q)).error, 'no-credentials');
  f.hold(true);
  f.hold(false);
  assert.equal((await f.a.call(usage, [q, { ...target, receipt: first.ticket }])).ok, false);
  assert.equal((await f.a.quota(usage, q)).error, 'no-credentials');
  await f.a.retire();
  await assert.rejects(f.a.quota(usage, b));
  assert.equal(f.calls.filter(c => c === 'read-mixed').length, 2);
});

async function kimiOAuthQuotaFixture(t, onRefresh) {
  const f = await quotaFixture(t);
  const row = { id: 'kimi-oauth', source: 'user',
    auth: { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } },
    routing: { codex: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } } };
  const catalog = getActiveCatalog().providers;
  catalog.push(row);
  t.after(() => {
    const index = catalog.indexOf(row);
    if (index >= 0) catalog.splice(index, 1);
  });
  const oauth = f.providerConfig.oauth;
  const readCached = oauth.readCachedGenericOAuthAccessToken;
  const refresh = oauth.refreshGenericOAuthIfNeeded;
  let refreshes = 0;
  let refreshed = false;
  oauth.readCachedGenericOAuthAccessToken = () => refreshed ? 'fresh-token' : 'expired-token';
  oauth.refreshGenericOAuthIfNeeded = async (...args) => {
    refreshes++;
    await onRefresh?.(...args);
    refreshed = true;
  };
  t.after(() => {
    oauth.readCachedGenericOAuthAccessToken = readCached;
    oauth.refreshGenericOAuthIfNeeded = refresh;
  });
  return { f, row, catalog, refreshes: () => refreshes };
}

test('quota credential usage refreshes an expiring Kimi OAuth login before reading', async t => {
  const f = await quotaFixture(t);
  const row = { id: 'kimi-oauth', source: 'user',
    auth: { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } },
    routing: { codex: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } } };
  const catalog = getActiveCatalog().providers;
  catalog.push(row);
  t.after(() => catalog.splice(catalog.indexOf(row), 1));
  const oauth = f.providerConfig.oauth;
  const readCached = oauth.readCachedGenericOAuthAccessToken;
  const refresh = oauth.refreshGenericOAuthIfNeeded;
  let refreshed = false;
  oauth.readCachedGenericOAuthAccessToken = () => refreshed ? 'fresh-token' : 'expired-token';
  oauth.refreshGenericOAuthIfNeeded = async () => { refreshed = true; };
  t.after(() => {
    oauth.readCachedGenericOAuthAccessToken = readCached;
    oauth.refreshGenericOAuthIfNeeded = refresh;
  });
  let authorization;
  t.mock.method(hostOutbound, 'outboundFetch', async (_url, options) => {
    authorization = options.headers.Authorization;
    if (authorization === 'Bearer expired-token') return Response.json({ message: 'unauthorized' }, { status: 401 });
    return Response.json({ usages: { limit_5h: { used_ratio: '0.25', reset_time: '2026-10-28T12:00:00Z' } } });
  });
  const result = await f.a.quota(usage, { providerId: 'kimi-oauth', agent: 'codex', forceRefresh: true });
  assert.equal(refreshed, true);
  assert.equal(authorization, 'Bearer fresh-token');
  assert.equal(result.status, 'ready');
  assert.equal(result.snapshot.kind, 'kimi-coding-quota');
});

test('quota credential usage does not refresh Kimi OAuth while provider route mutation is in progress', async t => {
  const { f, refreshes } = await kimiOAuthQuotaFixture(t);
  const release = beginProviderRouteMutation('kimi-oauth');
  t.after(release);
  await assert.rejects(f.a.quota(usage, { providerId: 'kimi-oauth', agent: 'codex', forceRefresh: true }));
  assert.equal(refreshes(), 0);
});

test('quota credential usage rejects a receipt before refreshing Kimi OAuth login', async t => {
  const { f, refreshes } = await kimiOAuthQuotaFixture(t);
  const reply = await f.a.call(usage, [{ providerId: 'kimi-oauth', agent: 'codex' }, { sender: 1, receipt: 'bogus' }]);
  assert.equal(reply.ok, false);
  assert.equal(refreshes(), 0);
});

for (const outcome of ['success', 'failure']) {
  test('quota rejects a completed credential change during Kimi OAuth refresh on ' + outcome, async t => {
    const { f, refreshes } = await kimiOAuthQuotaFixture(t, () => {
      const release = beginProviderRouteMutation('kimi-oauth');
      release.commit();
      release();
      if (outcome === 'failure') throw new Error('refresh failed');
    });
    const fetch = t.mock.method(hostOutbound, 'outboundFetch', async () => Response.json({}));
    await assert.rejects(f.a.quota(usage, { providerId: 'kimi-oauth', agent: 'codex', forceRefresh: true }));
    assert.equal(refreshes(), 1);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

for (const change of ['none', 'provider', 'mutation']) {
  test('quota credential usage rechecks provider and route state after Kimi OAuth refresh failure with ' + change, async t => {
    let release;
    const { f, row, catalog } = await kimiOAuthQuotaFixture(t, () => {
      if (change === 'provider') catalog.splice(catalog.indexOf(row), 1);
      if (change === 'mutation') release = beginProviderRouteMutation('kimi-oauth');
      throw new Error('refresh failed');
    });
    t.after(() => release?.());
    const pending = f.a.quota(usage, { providerId: 'kimi-oauth', agent: 'codex', forceRefresh: true });
    if (change === 'none') {
      const result = await pending;
      assert.equal(result.status, 'unavailable');
      assert.equal(result.error, 'auth');
    } else await assert.rejects(pending);
  });
}

async function codexFixture(t, authenticated = true, views = false) {
  const id = 'openai-12345678';
  const initial = getBaseOfficialCatalog();
  const calls = [];
  const item = model => ({ id: model, model, displayName: model, inputModalities: ['text'], additionalSpeedTiers: ['ultrafast'] });
  const rpc = { list: async () => ({ data: [item('fresh')], nextCursor: null }) };
  const host = {
    ensureStarted: async () => { await rpc.start?.(); return {}; },
    request(method, params, account) {
      assert.equal(method, 'model/list');
      assert.equal(params.includeHidden, false);
      return rpc.list(params, account);
    },
  };
  const agent = Object.assign(Object.create(CodexAgent.prototype), {
    hosts: new Map(), getHost: async (_tier, _mode, options) => ({ ...host, request: (method, params) => host.request(method, params, options?.providerId) }),
    deps: { onCodexLocalModelsListed: createCodexLocalModelSink(() => assert.fail('unguarded write')) },
    async acquireHostOperation(get) {
      const target = await get();
      this.hosts.set(target.key, target.host);
      return { ...target, release() {} };
    },
  });
  const f = await fixture(t, {
    views,
    refresh(kind, options) {
      assert.equal(kind, 'codex');
      assert.equal(options.credentialMode, 'oauth-bearer');
      calls.push(options.providerId);
      return agent.refreshLocalModels(options);
    },
  });
  f.t.after(() => {
    setCustomProviderConfigs([]);
    setDiscoveredCodexModels([], { source: 'list' });
    setActiveCatalog(initial);
  });
  await createCustomProvider({
    id, name: 'Fixture', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: 'old-model', name: 'Old Model' }] } },
  });
  const login = (workspace, account = id) => {
    const home = f.providerConfig.codexAccounts.codexAccountHome(account);
    fs.mkdirSync(home, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ sub: 'subject', email: 'test@example.invalid' })).toString('base64url');
    const auth = JSON.stringify({ tokens: { access_token: 'fixture', id_token: 'e30.' + claims + '.sig', account_id: workspace } });
    const identity = parseCodexAccountIdentity(auth);
    assert.ok(identity);
    fs.writeFileSync(path.join(home, 'auth.json'), auth, { mode: 0o600 });
    fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify(identity), { mode: 0o600 });
  };
  if (authenticated) login('first');
  await f.providerConfig.list({ migrate: false });
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  const pool = () => {
    const account = 'cindy-' + accountOwnerPrefix() + '-' + randomUUID();
    fs.writeFileSync(poolFile, JSON.stringify({ pools: { openai: { accounts: [{ id: account }], legacyCodexAccounts: { [id]: account } } } }));
  };
  const win = await f.open('model-picker');
  const read = async () => (await getCustomProvider(id)).runtimes.codex.models.map(m => m.id);
  const run = () => win.call(rediscover, [id]);
  return { id, f, win, rpc, item, login, calls, poolFile, pool, read, run };
}

test('standalone Codex rediscovery commits all pages to the selected account and the active catalog', async t => {
  const { id, rpc, item, calls, read, run } = await codexFixture(t);
  const pages = [];
  rpc.list = async ({ cursor }) => {
    pages.push(cursor);
    return cursor ? { data: [item('second'), item('first')] }
      : { data: [item('first'), { ...item('hidden'), hidden: true }], nextCursor: 'two' };
  };
  assert.deepEqual((await run()).result, { ok: true });
  assert.deepEqual(calls, [id]);
  assert.deepEqual(pages, [null, 'two']);
  assert.deepEqual(await read(), ['first', 'second']);
  const provider = getActiveCatalog().providers.find(p => p.id === id);
  assert.deepEqual(provider.models.codex.map(m => m.id), ['first', 'second']);
  assert.equal((await getCustomProvider(id)).runtimes.codex.models[0].supportsUltrafastMode, true);
});

test('default Codex uses the builtin sink and preserves the independent list', async t => {
  const { win, calls, read } = await codexFixture(t);
  assert.deepEqual(await win.run(rediscover, ['openai']), { ok: true });
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(await read(), ['old-model']);
  assert.ok(getActiveCatalog().providers.find(p => p.id === 'openai').models.codex.some(m => m.id === 'fresh'));
});

test('missing Codex login reports unauthorized without listing, a later login can retry', async t => {
  const { run, calls, login, read } = await codexFixture(t, false);
  const response = await run();
  assert.equal(response.status, 200);
  assert.equal(response.result.ok, false);
  assert.equal(response.result.failure.kind, 'unauthorized');
  assert.deepEqual(calls, []);
  assert.deepEqual(await read(), ['old-model']);
  login('first');
  assert.deepEqual((await run()).result, { ok: true });
  assert.deepEqual(await read(), ['fresh']);
});

for (const state of ['pooled', 'unreadable']) {
  test('standalone Codex checks pool membership before listing when ' + state, async t => {
    const { pool, poolFile, run, calls, read } = await codexFixture(t);
    if (state === 'pooled') pool();
    else fs.writeFileSync(poolFile, '{');
    assert.notEqual((await run()).status, 200);
    assert.deepEqual(calls, []);
    assert.deepEqual(await read(), ['old-model']);
  });
}

for (const state of ['pooled', 'replaced login', 'renamed', 'held', 'hold cycle', 'owner', 'retired window']) {
  test('standalone Codex rejects an in-flight change to ' + state, async t => {
    const { id, f, win, login, pool, rpc, item, run, read, calls } = await codexFixture(t);
    let changed = false;
    rpc.list = async () => {
      if (state === 'pooled') pool();
      if (state === 'replaced login') login('second');
      if (state === 'renamed') await updateCustomProvider(id, { ...await getCustomProvider(id), name: 'Changed' });
      if (state === 'held' || state === 'hold cycle') f.hold(true);
      if (state === 'hold cycle') f.hold(false);
      if (state === 'owner') f.login('other');
      if (state === 'retired window') assert.equal((await win.retire()).status, 200);
      changed = true;
      return { data: [item('stale')] };
    };
    const response = await run();
    assert.equal(changed, true);
    assert.notEqual(response.status, 200);
    assert.deepEqual(calls, [id]);
    if (state === 'owner') f.login('fixture');
    if (state === 'renamed') assert.equal((await getCustomProvider(id)).name, 'Changed');
    assert.deepEqual(await read(), ['old-model']);
  });
}

test('standalone Codex drops partial pages on failure and a later retry succeeds', async t => {
  const { rpc, item, run, read } = await codexFixture(t);
  rpc.list = async ({ cursor }) => {
    if (cursor) throw new Error('second page failed');
    return { data: [item('partial')], nextCursor: 'page' };
  };
  assert.notEqual((await run()).status, 200);
  assert.deepEqual(await read(), ['old-model']);
  rpc.list = async () => ({ data: [item('fresh')] });
  assert.deepEqual((await run()).result, { ok: true });
  assert.deepEqual(await read(), ['fresh']);
});

test('newer independent Codex refresh wins even when the first reply arrives last', { timeout: 10000 }, async t => {
  const { rpc, item, read, run } = await codexFixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  rpc.list = async () => {
    if (++count === 1) {
      started.resolve();
      await release.promise;
      return { data: [item('stale')] };
    }
    return { data: [item('latest')] };
  };
  const first = run();
  try {
    await Promise.race([started.promise, first.then(reply => assert.fail('early reply ' + reply.status))]);
    assert.deepEqual((await run()).result, { ok: true });
  } finally {
    release.resolve();
  }
  assert.notEqual((await first).status, 200);
  assert.deepEqual(await read(), ['latest']);
});

for (const trigger of ['model-selector-open', 'providers-open', 'network-restored']) {
  test('automatic refresh on ' + trigger + ' stores models for the connected standalone Codex account', async t => {
    const { id, win, calls, read } = await codexFixture(t, true, true);
    assert.deepEqual(await win.run(auto, [trigger]), { ok: true });
    assert.deepEqual(calls, [id]);
    assert.deepEqual(await read(), ['fresh']);
  });
}

test('standalone Codex automatic refresh shares one cooldown across triggers and windows while manual refresh still queries', async t => {
  const { id, f, win, calls, run } = await codexFixture(t, true, true);
  const other = await f.open('second-picker');
  for (const trigger of ['model-selector-open', 'providers-open', 'network-restored']) {
    await win.run(auto, [trigger]);
    await other.run(auto, [trigger]);
  }
  assert.deepEqual(calls, [id]);
  assert.deepEqual((await run()).result, { ok: true });
  assert.deepEqual(calls, [id, id]);
});

test('a failed standalone Codex automatic refresh waits for cooldown but retries on network recovery', async t => {
  const { id, win, rpc, item, calls, read } = await codexFixture(t, true, true);
  rpc.list = async () => { throw new Error('offline'); };
  assert.deepEqual(await win.run(auto, ['model-selector-open']), { ok: true });
  rpc.list = async () => ({ data: [item('fresh')] });
  await win.run(auto, ['providers-open']);
  assert.deepEqual(calls, [id]);
  assert.deepEqual(await read(), ['old-model']);
  await win.run(auto, ['network-restored']);
  assert.deepEqual(calls, [id, id]);
  assert.deepEqual(await read(), ['fresh']);
});

for (const state of ['pooled', 'signed out']) {
  test('automatic refresh does not query a standalone Codex account that is ' + state, async t => {
    const { win, pool, calls, read } = await codexFixture(t, state !== 'signed out', true);
    if (state === 'pooled') pool();
    assert.deepEqual(await win.run(auto, ['model-selector-open']), { ok: true });
    assert.deepEqual(calls, state === 'pooled' ? [undefined] : [], 'a pooled account is refreshed as part of the main ChatGPT connection');
    assert.deepEqual(await read(), ['old-model']);
  });
}

for (const state of ['replaced login', 'renamed', 'held', 'owner', 'retired window']) {
  test('standalone Codex automatic refresh stores nothing after an in-flight change to ' + state, async t => {
    const { id, f, win, login, rpc, item, read, calls } = await codexFixture(t, true, true);
    rpc.list = async () => {
      if (state === 'replaced login') login('second');
      if (state === 'renamed') await updateCustomProvider(id, { ...await getCustomProvider(id), name: 'Changed' });
      if (state === 'held') f.hold(true);
      if (state === 'owner') f.login('other');
      if (state === 'retired window') assert.equal((await win.retire()).status, 200);
      return { data: [item('stale')] };
    };
    await win.call(auto, ['model-selector-open']);
    assert.deepEqual(calls, [id]);
    if (state === 'owner') f.login('fixture');
    assert.deepEqual(await read(), ['old-model']);
  });
}

for (const first of ['automatic', 'manual']) {
  test('a standalone Codex refresh started during a pending ' + first + ' refresh keeps the manual result', { timeout: 10000 }, async t => {
    const { id, f, win, rpc, item, read, run, calls } = await codexFixture(t, true, true);
    const other = await f.open('second-picker');
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let count = 0;
    rpc.list = async () => {
      if (++count > 1) return { data: [item('latest')] };
      started.resolve();
      await release.promise;
      return { data: [item('first')] };
    };
    const pending = first === 'manual' ? run() : win.call(auto, ['model-selector-open']);
    try {
      await Promise.race([started.promise, pending.then(reply => assert.fail('early reply ' + reply.status))]);
      if (first === 'manual') assert.deepEqual(await other.run(auto, ['model-selector-open']), { ok: true });
      else assert.deepEqual((await run()).result, { ok: true });
    } finally {
      release.resolve();
    }
    assert.deepEqual((await pending).result, { ok: true });
    assert.deepEqual(calls, first === 'manual' ? [id] : [id, id]);
    assert.deepEqual(await read(), [first === 'manual' ? 'first' : 'latest']);
  });
}

async function heldRefresh(t) {
  const f = await codexFixture(t, true, true);
  const other = await f.f.open('second-picker');
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  f.rpc.list = async () => {
    if (++count > 1) return { data: [f.item('latest')] };
    started.resolve();
    return await release.promise ?? { data: [f.item('first')] };
  };
  t.after(() => { beforeViews = afterListed = undefined; release.resolve(); });
  const pending = f.win.call(auto, ['model-selector-open']);
  await Promise.race([started.promise, pending.then(reply => assert.fail('early reply ' + reply.status))]);
  return { ...f, other, pending, release };
}

async function joinPending(f) {
  const listed = Promise.withResolvers();
  afterListed = () => { afterListed = undefined; setImmediate(listed.resolve); };
  const second = f.other.call(auto, ['model-selector-open']);
  await Promise.race([listed.promise, second.then(reply => assert.fail('early reply ' + reply.status))]);
  return { second };
}

function relogin(f) {
  const finish = beginProviderRouteMutation(f.id);
  f.login('second');
  finish.commit();
  finish();
}

test('PLAN two windows share one pending standalone Codex query', { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  const { second } = await joinPending(f);
  f.release.resolve();
  await f.pending;
  assert.equal((await second).status, 200);
  assert.deepEqual(f.calls, [f.id]);
  assert.deepEqual(await f.read(), ['first']);
});

test('PLAN first window result is kept when it finishes while the second is listing', { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  const seen = Promise.withResolvers(), go = Promise.withResolvers();
  beforeViews = async () => { seen.resolve(); await go.promise; };
  const second = f.other.call(auto, ['model-selector-open']);
  await seen.promise;
  f.release.resolve();
  await f.pending;
  go.resolve();
  assert.equal((await second).status, 200);
  assert.deepEqual(await f.read(), ['first']);
  assert.deepEqual(f.calls, [f.id]);
});

for (const when of ['joined', 'listing']) test('PLAN second window queries itself after the first window closes while ' + when, { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  const seen = Promise.withResolvers(), go = Promise.withResolvers();
  if (when === 'listing') beforeViews = async () => { seen.resolve(); await go.promise; };
  const { second } = when === 'joined' ? await joinPending(f)
    : { second: f.other.call(auto, ['model-selector-open']) };
  if (when === 'listing') await seen.promise;
  assert.equal((await f.win.retire()).status, 200);
  f.release.resolve();
  assert.notEqual((await f.pending).status, 200);
  go.resolve();
  assert.equal((await second).status, 200);
  assert.deepEqual(f.calls, [f.id, f.id]);
  assert.deepEqual(await f.read(), ['latest']);
});

test('PLAN manual refresh replaces a shared query without a third query', { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  const manual = await f.f.open('third-window');
  const { second } = await joinPending(f);
  assert.deepEqual(await manual.run(rediscover, [f.id]), { ok: true });
  f.release.resolve();
  await f.pending;
  assert.equal((await second).status, 200);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(await f.read(), ['latest']);
});

test('PLAN a shared upstream failure cools both windows down until network recovery', { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  const { second } = await joinPending(f);
  f.release.resolve(Promise.reject(new Error('offline')));
  await f.pending;
  await second;
  await f.other.run(auto, ['providers-open']);
  assert.deepEqual(f.calls, [f.id]);
  await f.other.run(auto, ['network-restored']);
  assert.deepEqual(f.calls, [f.id, f.id]);
  assert.deepEqual(await f.read(), ['latest']);
});

for (const outcome of ['success', 'failure']) test('PLAN a committed login change ends the old cooldown after ' + outcome, async t => {
  const f = await codexFixture(t, true, true);
  f.rpc.list = async () => { if (outcome === 'failure') throw new Error('offline'); return { data: [f.item('account-one')] }; };
  await f.win.run(auto, ['model-selector-open']);
  await f.win.run(auto, ['model-selector-open']);
  assert.equal(f.calls.length, 1);
  relogin(f);
  f.rpc.list = async () => ({ data: [f.item('account-two')] });
  await f.win.run(auto, ['model-selector-open']);
  await f.win.run(auto, ['providers-open']);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(await f.read(), ['account-two']);
});

test('PLAN a login change during a query is not shared with the next window', { timeout: 15000 }, async t => {
  const f = await heldRefresh(t);
  relogin(f);
  assert.deepEqual(await f.other.run(auto, ['model-selector-open']), { ok: true });
  f.release.resolve();
  await f.pending;
  assert.deepEqual(f.calls, [f.id, f.id]);
  assert.deepEqual(await f.read(), ['latest']);
});

test('PLAN an uncommitted login attempt keeps the cooldown', async t => {
  const f = await codexFixture(t, true, true);
  await f.win.run(auto, ['model-selector-open']);
  beginProviderRouteMutation(f.id)();
  await f.win.run(auto, ['model-selector-open']);
  assert.equal(f.calls.length, 1);
});

test('PLAN observe disabled provider and manual refresh', async t => {
  const f = await codexFixture(t, true, true);
  setProviderDisabled(f.id, true);
  t.after(() => setProviderDisabled(f.id, false));
  const view = (await f.f.providerConfig.publicViews(false)).find(p => p.id === f.id);
  await f.win.run(auto, ['model-selector-open']);
  const automatic = f.calls.length;
  const manual = await f.run();
  console.log('RESULT disabled', JSON.stringify({ suspended: view.suspended, connected: view.connected, automatic, manual: manual.status, total: f.calls.length }));
});

async function eligibilityFixture(t) {
  const f = await codexFixture(t, true, true);
  const queries = [];
  f.rpc.list = async ({ cursor }, account) => {
    if (account !== f.id) return { data: [] };
    queries.push(cursor);
    return { data: [f.item('fresh')] };
  };
  t.after(() => { afterViews = undefined; });
  const marker = path.join(f.f.providerConfig.codexAccounts.codexAccountHome(f.id), 'disconnected');
  const states = {
    suspended: [() => setProviderDisabled(f.id, true), () => setProviderDisabled(f.id, false)],
    pooled: [() => f.pool(), () => fs.rmSync(f.poolFile)],
    disconnected: [() => fs.writeFileSync(marker, ''), () => { fs.rmSync(marker); relogin(f); }],
  };
  return { ...f, queries, states, open: () => f.win.run(auto, ['model-selector-open']) };
}

for (const state of ['suspended', 'pooled', 'disconnected']) {
  for (const when of ['before listing', 'while listing', 'after listing', 'while the account host starts']) {
    test('automatic refresh skips a standalone Codex account ' + state + ' ' + when + ' and queries once it is available again', async t => {
      const f = await eligibilityFixture(t);
      const [apply, restore] = f.states[state];
      let applied = 0;
      const once = () => { if (!applied++) apply(); };
      if (when === 'before listing') once();
      else if (when === 'while listing') afterViews = once;
      else if (when === 'after listing') {
        const accounts = f.f.providerConfig.codexAccounts, readState = accounts.codexAccountState;
        t.after(() => { accounts.codexAccountState = readState; });
        afterViews = () => {
          accounts.codexAccountState = (...args) => { once(); return readState(...args); };
        };
      }
      else f.rpc.start = once;
      assert.deepEqual(await f.open(), { ok: true });
      assert.ok(applied);
      assert.equal(f.calls.filter(account => account === f.id).length, when === 'while the account host starts' ? 1 : 0);
      assert.deepEqual(f.queries, []);
      assert.deepEqual(await f.read(), ['old-model']);
      afterViews = undefined;
      restore();
      assert.deepEqual(await f.open(), { ok: true });
      assert.deepEqual(f.queries, [null]);
      assert.deepEqual(await f.read(), ['fresh']);
      await f.open();
      assert.deepEqual(f.queries, [null]);
    });
  }
}

test('disabling a standalone Codex account between pages stops the automatic refresh without storing a partial list', async t => {
  const f = await eligibilityFixture(t);
  f.rpc.list = async ({ cursor }) => {
    f.queries.push(cursor);
    setProviderDisabled(f.id, true);
    return { data: [f.item('partial')], nextCursor: 'two' };
  };
  await f.open();
  assert.deepEqual(f.queries, [null]);
  assert.deepEqual(await f.read(), ['old-model']);
});

test('a suspended standalone Codex account is skipped automatically but still refreshes manually', async t => {
  const f = await eligibilityFixture(t);
  setProviderDisabled(f.id, true);
  await f.open();
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.run()).result, { ok: true });
  assert.deepEqual(f.calls, [f.id]);
  assert.deepEqual(await f.read(), ['fresh']);
});

test('a hidden standalone Codex account still refreshes automatically', async t => {
  const f = await eligibilityFixture(t);
  setProviderHidden(f.id, true);
  await f.open();
  assert.deepEqual(f.queries, [null]);
  assert.deepEqual(await f.read(), ['fresh']);
});

for (const file of ['subscription-accounts.json', 'subscription-account-placement.json', 'model-disable-prefs.json']) {
  test('automatic refresh does not query a standalone Codex account while ' + file + ' is unreadable', async t => {
    setPreserveUnreadableSettingsFilesByDefault(true);
    t.after(() => setPreserveUnreadableSettingsFilesByDefault(false));
    const f = await eligibilityFixture(t);
    fs.writeFileSync(ownerScopedUserDataPath(file), '{');
    await f.win.call(auto, ['model-selector-open']);
    assert.deepEqual(f.queries, []);
    assert.equal(fs.readFileSync(ownerScopedUserDataPath(file), 'utf8'), '{');
    assert.deepEqual(await f.read(), ['old-model']);
  });
}

test('replacing the login and disabling a standalone Codex account before the query waits for re-enable and stores the new account list', async t => {
  const f = await eligibilityFixture(t);
  await f.open();
  assert.deepEqual(f.queries, [null]);
  relogin(f);
  afterViews = () => setProviderDisabled(f.id, true);
  await f.open();
  assert.deepEqual(f.queries, [null]);
  afterViews = undefined;
  setProviderDisabled(f.id, false);
  f.rpc.list = async ({ cursor }) => { f.queries.push(cursor); return { data: [f.item('account-two')] }; };
  await f.open();
  assert.deepEqual(f.queries, [null, null]);
  assert.deepEqual(await f.read(), ['account-two']);
});

test('switching the Cindy account after listing stops a standalone Codex query and leaves its models intact', async t => {
  const f = await eligibilityFixture(t);
  afterViews = () => f.f.login('other');
  await f.win.call(auto, ['model-selector-open']);
  assert.deepEqual(f.queries, []);
  f.f.login('fixture');
  assert.deepEqual(await f.read(), ['old-model']);
});

for (const state of ['suspended', 'pooled']) {
  for (const when of ['before the reply', 'while the result is being saved']) {
    test('automatic refresh discards a sent standalone Codex query when the account is ' + state + ' ' + when, async t => {
      const f = await eligibilityFixture(t);
      const [apply, restore] = f.states[state];
      const accounts = f.f.providerConfig.codexAccounts, readState = accounts.codexAccountState;
      t.after(() => { accounts.codexAccountState = readState; });
      let checks = 0;
      f.rpc.list = async ({ cursor }, account) => {
        if (account !== f.id) return { data: [] };
        f.queries.push(cursor);
        if (f.queries.length > 1) return { data: [f.item('fresh')] };
        if (when === 'before the reply') apply();
        else accounts.codexAccountState = (...args) => { if (++checks === 2) apply(); return readState(...args); };
        return { data: [f.item('stale')] };
      };
      assert.deepEqual(await f.open(), { ok: true });
      assert.deepEqual(f.queries, [null]);
      assert.equal(checks, when === 'before the reply' ? 0 : 2);
      assert.deepEqual(await f.read(), ['old-model']);
      accounts.codexAccountState = readState;
      restore();
      await f.open();
      assert.deepEqual(f.queries, [null, null]);
      assert.deepEqual(await f.read(), ['fresh']);
    });
  }
}

for (const closes of [false, true]) {
  test('two windows sharing a standalone Codex query store nothing once it is disabled' + (closes ? ' and the first window closes' : ''), { timeout: 15000 }, async t => {
    const f = await heldRefresh(t);
    const { second } = await joinPending(f);
    setProviderDisabled(f.id, true);
    if (closes) assert.equal((await f.win.retire()).status, 200);
    f.release.resolve();
    await f.pending;
    assert.equal((await second).status, 200);
    assert.deepEqual(f.calls, [f.id]);
    assert.deepEqual(await f.read(), ['old-model']);
    setProviderDisabled(f.id, false);
    await f.other.run(auto, ['model-selector-open']);
    assert.deepEqual(f.calls, [f.id, f.id]);
    assert.deepEqual(await f.read(), ['latest']);
  });
}

test('disabling a standalone Codex account during a manual refresh keeps the requested result', async t => {
  const f = await eligibilityFixture(t);
  f.rpc.list = async () => { setProviderDisabled(f.id, true); return { data: [f.item('manual')] }; };
  assert.deepEqual((await f.run()).result, { ok: true });
  assert.deepEqual(await f.read(), ['manual']);
});

async function takeoverFixture(t, held = 4) {
  const f = await codexFixture(t, true, true);
  const second = 'openai-87654321';
  await createCustomProvider({
    id: second, name: 'Second', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: 'old-model', name: 'Old Model' }] } },
  });
  f.login('second-account', second);
  await f.f.providerConfig.list({ migrate: false });
  const sent = [];
  let wake = Promise.withResolvers();
  f.rpc.list = (_params, id) => {
    const gate = Promise.withResolvers();
    const query = { id, reply: name => gate.resolve({ data: [f.item(name)] }), fail: () => gate.reject(new Error('offline')) };
    sent.push(query);
    if (sent.length > held) query.reply('later');
    wake.resolve();
    wake = Promise.withResolvers();
    return gate.promise;
  };
  t.after(() => { afterListed = undefined; for (const query of sent) query.reply('cleanup'); });
  const reached = async count => { while (sent.length < count) await wake.promise; };
  const answer = (from, to, name) => { for (const query of sent.slice(from, to)) query.reply(name); };
  const count = id => sent.filter(query => query.id === id).length;
  const models = async id => (await getCustomProvider(id)).runtimes.codex.models.map(m => m.id);
  const other = await f.f.open('second-picker'), third = await f.f.open('third-picker');
  const first = f.win.call(auto, ['model-selector-open']);
  await reached(2);
  const { second: waiting } = await joinPending({ other });
  const takeOver = async () => {
    assert.equal((await f.win.retire()).status, 200);
    answer(0, 2, 'closed-window');
    await reached(4);
    assert.notEqual((await first).status, 200);
    assert.deepEqual([count(f.id), count(second)], [2, 2]);
    assert.deepEqual([await models(f.id), await models(second)], [['old-model'], ['old-model']]);
  };
  return { ...f, second, sent, reached, answer, count, models, other, third, first, waiting, takeOver };
}

for (const outcome of ['success', 'failure']) {
  test('a window taking over two standalone Codex queries shares them and keeps its cooldown after ' + outcome, { timeout: 15000 }, async t => {
    const f = await takeoverFixture(t);
    await f.takeOver();
    const { second: joined } = await joinPending({ other: f.third });
    if (outcome === 'success') f.answer(2, 4, 'taken-over');
    else for (const query of f.sent.slice(2, 4)) query.fail();
    await f.waiting;
    assert.equal((await joined).status, 200);
    assert.deepEqual([f.count(f.id), f.count(f.second)], [2, 2]);
    await f.third.run(auto, ['providers-open']);
    await f.other.run(auto, ['model-selector-open']);
    assert.deepEqual([f.count(f.id), f.count(f.second)], [2, 2]);
    const kept = outcome === 'success' ? ['taken-over'] : ['old-model'];
    assert.deepEqual([await f.models(f.id), await f.models(f.second)], [kept, kept]);
    await f.third.run(auto, ['network-restored']);
    const total = outcome === 'success' ? 2 : 3;
    assert.deepEqual([f.count(f.id), f.count(f.second)], [total, total]);
    if (outcome === 'failure') assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['later'], ['later']]);
  });
}

test('a manual refresh replaces only its own account after another window takes over both', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t, 5);
  await f.takeOver();
  const manual = f.third.call(rediscover, [f.id]);
  await f.reached(5);
  f.answer(2, 4, 'taken-over');
  assert.equal((await f.waiting).status, 200);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['old-model'], ['taken-over']]);
  f.answer(4, 5, 'manual');
  assert.deepEqual((await manual).result, { ok: true });
  assert.deepEqual(await f.models(f.id), ['manual']);
  await f.third.run(auto, ['providers-open']);
  assert.equal(f.count(f.second), 2);
  assert.deepEqual(await f.models(f.second), ['taken-over']);
});

test('a failed manual refresh after a takeover lets the next window query only that account again', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t, 5);
  await f.takeOver();
  const manual = f.third.call(rediscover, [f.id]);
  await f.reached(5);
  f.answer(2, 4, 'taken-over');
  assert.equal((await f.waiting).status, 200);
  f.sent[4].fail();
  assert.notEqual((await manual).status, 200);
  await f.third.run(auto, ['model-selector-open']);
  await f.third.run(auto, ['providers-open']);
  assert.deepEqual([f.count(f.id), f.count(f.second)], [4, 2]);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['later'], ['taken-over']]);
});

test('a manual refresh started before the takeover keeps its account while the other account is taken over', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t);
  const manual = f.third.call(rediscover, [f.id]);
  await f.reached(3);
  assert.equal((await f.win.retire()).status, 200);
  f.answer(0, 2, 'closed-window');
  await f.reached(4);
  assert.deepEqual([f.count(f.id), f.count(f.second)], [2, 2]);
  f.answer(3, 4, 'taken-over');
  assert.equal((await f.waiting).status, 200);
  f.answer(2, 3, 'manual');
  assert.deepEqual((await manual).result, { ok: true });
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['manual'], ['taken-over']]);
  await f.other.run(auto, ['providers-open']);
  assert.equal(f.count(f.second), 2);
});

for (const state of ['suspended', 'pooled', 'replaced login']) {
  test('a taken over standalone Codex query is discarded for an account that is ' + state + ' without affecting the other account', { timeout: 15000 }, async t => {
    const f = await takeoverFixture(t);
    t.after(() => setProviderDisabled(f.id, false));
    await f.takeOver();
    if (state === 'suspended') setProviderDisabled(f.id, true);
    if (state === 'pooled') f.pool();
    if (state === 'replaced login') relogin(f);
    f.answer(2, 4, 'taken-over');
    assert.equal((await f.waiting).status, 200);
    assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['old-model'], ['taken-over']]);
    if (state === 'suspended') setProviderDisabled(f.id, false);
    if (state === 'pooled') fs.rmSync(f.poolFile);
    await f.third.run(auto, ['model-selector-open']);
    await f.third.run(auto, ['providers-open']);
    assert.deepEqual([f.count(f.id), f.count(f.second)], [3, 2]);
    assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['later'], ['taken-over']]);
  });
}

test('a taken over standalone Codex query stores nothing after the Cindy account changes', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t);
  await f.takeOver();
  f.f.login('other');
  f.answer(2, 4, 'taken-over');
  assert.notEqual((await f.waiting).status, 200);
  f.f.login('fixture');
  assert.deepEqual([f.count(f.id), f.count(f.second)], [2, 2]);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['old-model'], ['old-model']]);
});

test('standalone Codex queries pass through two closing windows once each and keep the last cooldown', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t, 6);
  await f.takeOver();
  const { second: last } = await joinPending({ other: f.third });
  assert.equal((await f.other.retire()).status, 200);
  f.answer(2, 4, 'closed-window');
  await f.reached(6);
  assert.notEqual((await f.waiting).status, 200);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['old-model'], ['old-model']]);
  f.answer(4, 6, 'last-window');
  assert.equal((await last).status, 200);
  await f.third.run(auto, ['providers-open']);
  assert.deepEqual([f.count(f.id), f.count(f.second)], [3, 3]);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['last-window'], ['last-window']]);
});

test('closing every window during a standalone Codex takeover stores nothing and a new window queries once', { timeout: 15000 }, async t => {
  const f = await takeoverFixture(t);
  await f.takeOver();
  assert.equal((await f.other.retire()).status, 200);
  f.answer(2, 4, 'closed-window');
  assert.notEqual((await f.waiting).status, 200);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['old-model'], ['old-model']]);
  await f.third.run(auto, ['model-selector-open']);
  await f.third.run(auto, ['providers-open']);
  assert.deepEqual([f.count(f.id), f.count(f.second)], [3, 3]);
  assert.deepEqual([await f.models(f.id), await f.models(f.second)], [['later'], ['later']]);
});

for (const replacement of ['waiting window', 'manual refresh']) {
  test('a closed window network retry of a failed standalone Codex query is continued by the ' + replacement, { timeout: 15000 }, async t => {
    const f = await codexFixture(t, true, true);
    const other = await f.f.open('second-picker'), third = await f.f.open('third-picker');
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => { afterListed = undefined; release.resolve(); });
    f.rpc.list = async () => { throw new Error('offline'); };
    await f.win.run(auto, ['model-selector-open']);
    await other.run(auto, ['model-selector-open']);
    assert.equal(f.calls.length, 1);
    f.rpc.list = async () => {
      if (f.calls.length > 2) return { data: [f.item('latest')] };
      started.resolve();
      await release.promise;
      return { data: [f.item('closed-window')] };
    };
    const retry = f.win.call(auto, ['network-restored']);
    await started.promise;
    const { second: waiting } = await joinPending({ other });
    if (replacement === 'manual refresh') assert.deepEqual(await third.run(rediscover, [f.id]), { ok: true });
    assert.equal((await f.win.retire()).status, 200);
    release.resolve();
    assert.notEqual((await retry).status, 200);
    assert.deepEqual((await waiting).result, { ok: true });
    assert.equal(f.calls.length, 3);
    assert.deepEqual(await f.read(), ['latest']);
    if (replacement === 'waiting window') await other.run(auto, ['model-selector-open']);
    assert.equal(f.calls.length, 3);
  });
}
