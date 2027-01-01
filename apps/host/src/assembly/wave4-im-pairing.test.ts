import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  dataOwnerStorageKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.js';

import { setImmediate } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import {
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_FEISHU_STORE_MULTI_BIND, HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_PROVIDER_TAPTAP, makeBindState,
  makeWelcome, makeProviderBindState, makeProviderBindUpdate, makeProviderBindSelection, makeProviderPrefsState,
  makeProviderBehaviorState, parseHookMessage, serializeHookMessage,
} from '../../../../packages/slack-hook-protocol/src/index.js';
import { getCurrentDbClientSnapshot, clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.js';
import type { SlackHookView } from '../../../desktop/src/shared/hookControlIpc.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostTelegramRuntime } from '../telegram-runtime.js';

const family = 'wave4-im-pairing';
const entries = HOST_IPC_FAMILIES[family];
const entry = entries[0]!;
const adoptable = 'botImConnection:list-adoptable';
const start = 'maker:hook-control:provider-bind-start';
const cancel = 'maker:hook-control:provider-bind-cancel';
const confirm = 'maker:hook-control:provider-bind-confirm';
const pending = 'maker:hook-control:cancel-pending-bind';
const select = 'maker:hook-control:provider-bind-select';
const groups = 'maker:hook-control:telegram-groups-list';
const bindRequest = [{ provider: 'feishu' }];
const selection = [{ provider: 'feishu', bindingId: 'bound-feishu' }];
const groupRequest = [{ bindingId: 'bound-telegram' }];
const confirmRequest = [{ provider: 'taptap', attemptId: 'taptap-attempt', principalId: '10001' }];

async function until(check: () => boolean) {
  const end = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < end, check.toString());
    await setImmediate();
  }
}

async function openRelay(t: TestContext) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const frames: string[] = [];
  const resume = Promise.withResolvers<void>();
  const gate = { pause: false };
  server.on('connection', (socket, request) => {
    const provider = request.url === '/feishu' ? 'feishu' : request.url === '/taptap' ? 'taptap' : 'telegram';
    const send = (message: Parameters<typeof serializeHookMessage>[0]) => {
      const data = serializeHookMessage(message);
      assert.equal(parseHookMessage(data).ok, true, message.type);
      socket.send(data);
    };
    const clear = {
      provider, replyTo: null, state: 'none', attemptId: null, bindingId: null,
      principalId: null, principalName: null, scopeId: null, scopeName: null, connectUrl: null,
      expiresAt: null, reason: null, remediationUrl: null, actions: [],
    } as const;
    socket.on('message', async data => {
      const parsed = parseHookMessage(data.toString());
      assert.ok(parsed.ok);
      const frame = parsed.message;
      frames.push(frame.type);
      if (provider === 'taptap') {
        const player = { ...clear, scopeId: '9001', principalId: '10001', principalName: 'Player One' };
        if (frame.type === 'hello') {
          send(makeWelcome({ serverName: 'Local', features: [
            HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TAPTAP,
          ] }));
          send(makeProviderBindState({ ...player, state: 'awaiting_confirmation', attemptId: 'taptap-attempt',
            expiresAt: Date.now() + 60000, actions: ['confirm', 'cancel'] }));
        }
        if (frame.type === 'provider.bind.confirm') {
          assert.deepEqual([frame.payload.attemptId, frame.payload.principalId], ['taptap-attempt', '10001']);
          send(makeProviderBindUpdate({ ...player, replyTo: frame.payload.requestId, state: 'confirmed',
            bindingId: 'bound-taptap', actions: ['revoke'] }));
        }
        return;
      }
      if (frame.type === 'hello') {
        if (request.url === '/slack') {
          send(makeWelcome({ serverName: 'Local', features: [HOOK_FEATURE_MULTI_TEAM] }));
          send(makeBindState({ bindings: [{ teamId: 'T1', teamName: 'test', slackUserId: 'U1', slackUserName: 'test' }] }));
          return;
        }
        send(makeWelcome({ serverName: 'Local', features: [
          HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, ...(provider === 'telegram'
            ? [HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_PROVIDER_BEHAVIOR]
            : [HOOK_FEATURE_PROVIDER_FEISHU, HOOK_FEATURE_FEISHU_STORE_MULTI_BIND]),
        ] }));
        if (provider === 'feishu') {
          const row = { ...clear, provider: 'feishu' as const, state: 'confirmed' as const, bindingId: 'bound-feishu', principalId: 'ou_user',
            scopeId: 'cli_f17e000000000001', scopeName: 'fixture', actions: ['select_device' as const, 'revoke' as const] };
          send(makeProviderBindState({ ...row, bindings: [row] }));
        } else {
          send(makeProviderBindState({ ...clear, state: 'confirmed', bindingId: 'bound-telegram', principalId: '845', scopeId: 'fixture-app', scopeName: 'cindy_fixture_bot', actions: ['revoke'] }));
        }
      }
      if (frame.type === 'provider.bind.start') send(makeProviderBindUpdate({
        ...clear, replyTo: frame.payload.requestId, state: 'pending', attemptId: 'current-attempt', scopeId: 'cli_f17e000000000001',
        connectUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_f17e000000000001&redirect_uri=https%3A%2F%2Ffixture.invalid%2Fcallback&state=fixture-state-1234567890', expiresAt: Date.now() + 60000, actions: ['open_connect_url', 'cancel'],
      }));
      if (frame.type === 'provider.bind.select') send(makeProviderBindSelection({
        ...frame.payload, ok: true, workingDevice: { name: 'Local', isCurrent: true },
      }));
      if (frame.type === 'provider.prefs.get') send(makeProviderPrefsState({
        provider, bindingId: frame.payload.bindingId, scopeId: null, bound: true, replyTo: frame.payload.requestId, prefs: [],
      }));
      if (frame.type === 'provider.behavior.get') {
        if (gate.pause) await resume.promise;
        send(makeProviderBehaviorState({
          provider: 'telegram', bindingId: 'bound-telegram', replyTo: frame.payload.requestId, bound: true,
          emojiReactions: 'expressive', replyQuoteDm: 'first', replyQuoteGroup: 'all', groupActivation: { '-42': 'always' },
        }));
      }
    });
  });
  await once(server, 'listening');
  return { url: 'ws://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port,
    count: (type: string) => frames.filter(key => key === type).length, resume, gate };
}

async function fixture(context: TestContext, mode: 'official' | 'slack' | 'taptap' = 'official') {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-pairing-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const state = { held: false, generation: 0, live: true, device: false };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();

  const instanceId = randomUUID();
  const original = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const unused = (): never => assert.fail('Unexpected external operation');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  const owner = getCurrentDbClientSnapshot()!;
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  opened.db.exec("INSERT INTO hook_group_messages(provider,chat_id,chat_name,message_id,author,text,sent_at,created_at) VALUES ('telegram:845','-42','Room','a','User','test',1,1),('telegram:999','-55','Foreign','b','User','private',2,2)");
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const ownerRoot = ownerScopedUserDataPath();
  await fs.promises.mkdir(ownerRoot, { recursive: true });
  const relay = await openRelay(t);
  const settingsFile = path.join(ownerRoot, 'slack-hook.json');
  const fingerprint = dataOwnerStorageKey('owner-a');
  if (mode === 'slack') fs.writeFileSync(settingsFile, JSON.stringify({ version: 2, urlOverride: relay.url + '/slack', accounts: {}, workspaces: {} }));
  const store = createSlackHookStore({ filePath: settingsFile, getAccountFingerprint: () => fingerprint, defaultUrl: () => '', log: { info() {}, warn() {} } });
  if (mode === 'slack') store.setEnabled(true);
  else {
    store.setProviderEnabled('telegram', true);
    store.setProviderEnabled('feishu', true);
    if (mode === 'taptap') store.setProviderEnabled('taptap', true);
  }
  const inputQueue = { profileHoldGeneration: () => state.generation, profileHoldReason: writable.reason,
    canSettleTurnControls: () => true, isTurnRunning: () => false, hasPendingQueuedWork: () => false };
  const isCurrent = () => readSessionOwnerStamp()?.dataOwnerId === 'owner-a' && getCurrentDbClientSnapshot() === owner;
  const maker = { listAvailableAgents: () => ['codex'], getSession: () => undefined };
  const telegram = await createHostTelegramRuntime({
    profileDir: profile, ownerId: 'owner-a', ownerRoot, owner, credentials, maker, input: inputQueue, isCurrent,
    assertWritable: writable.assertWritable, selection: { imSessionControl: {
      registerSwitchedSessionVendorOptionsResolver: () => () => {}, readPendingAgentSwitchRoute: () => undefined,
    } }, autoReview: { oneShot: {} }, listProviders: async () => [], listPluginEngineViews: () => [],
    publish: eventHub.publish, fetch: unused, createMessage: unused, sessionCreated: unused,
    official: { admission: sessionControlAdmission.current(), isCurrent, accountFingerprint: fingerprint,
      getTelegramUrl: () => relay.url + '/telegram', getFeishuUrl: () => relay.url + '/feishu',
      getDiscordUrl: () => '', getTaptapUrl: () => relay.url + '/taptap', getAuthToken: async () => 'fixture', refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'local', deviceName: 'Local' }), readHiddenProjects: () => [],
      createDraft: unused, isBusyForArchive: () => false, touchUserSendInDb: unused },
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => { state.held = false; await telegram.close(); });
  await telegram.start();
  await until(() => !!telegram.officialInboxScope());
  const official = () => telegram.captureOfficialConnection(sessionControlAdmission.current());
  const manager = official()!.officialSettings().manager;
  await until(() => {
    const view = manager.snapshot();
    return mode === 'slack' ? view.bindings.length === 1 : view.feishu.binding?.bindingId === 'bound-feishu'
      && view.telegram.binding?.bindingId === 'bound-telegram'
      && (mode !== 'taptap' || view.taptap.binding?.state === 'awaiting_confirmation');
  });
  const { secrets } = createOwnerScopedImSecretStore({ userDataDir: () => profile, ownerStorageKey: () => fingerprint,
    isAvailable: () => true, readOnlyRecovery: true, encrypt: value => credentials.encrypt(value), decrypt: value => credentials.decrypt(value) });
  assert.ok(secrets.write('telegram-bot-token', 'fixture'));
  assert.ok(secrets.write('telegram-owner-user-id', '845'));
  const services = {
    profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp,
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable, profileHoldGeneration: inputQueue.profileHoldGeneration },
    captureWave4: owners.capture, telegram, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue, profileHolds: createProfileHoldNotifier(), hostLog: { warn: unused }, ownerBoundary: { onStop: unused },
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused }, agentGraph: { maker }, currentGateway: () => null, currentDeviceId: 'local',
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current: isCurrent, credentials, config: {}, appPath: profile, plugins: () => null,
    auxiliary: { assertDispatchAllowed: unused }, members: { getMaker: () => null, getOrca: () => null,
      persistSessionFields: unused, profileHoldReason: writable.reason }, listCompanionDevices: async () => [],
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current: isCurrent, im: { official }, rotate: unused, second });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 23);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = readSessionOwnerStamp();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const handle = () => route.handle(requestSignal
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      const response = await (state.device ? runDeviceLinkInvokeContext({
        controllerDeviceId: 'phone', channel: request.channel,
      }, handle) : handle());
      if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function openWindow() {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object, doc = document, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    for (const item of entries) {
      assert.equal(item.documentScope, 'connection');
      assert.equal(item.nativeOnly, true);
      assert.equal((await post(item.channel, { args: [] })).status, 403, item.channel);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, ticket,
      call: (name: string, args: unknown[] = [], documentTicket = ticket) =>
        post(name, { args, documentTicket }),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    state, openWindow, relay, manager, release: occupancy.release, switchOwner, settingsFile,
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abort() { const controller = new AbortController(); requestSignal = controller.signal; return () => controller.abort(); },
  };
}

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['openWindow']>>;

async function read(response: Response) {
  const data = await response.json();
  assert.equal(response.status, 200, data.error?.code);
  assert.equal(data.ok, true);
  return data.result;
}

async function hook(page: Page, channel: string, args: unknown[] = []): Promise<SlackHookView> {
  return (await read(await page.call(channel, args))).hook;
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /bound-feishu|bound-telegram|Room|ou_user|current-attempt/);
}

test('two windows use the same official connection but cannot borrow the other document', async t => {
  const f = await fixture(t);
  const first = await f.openWindow();
  const second = await f.openWindow();
  await denied(await second.call(start, bindRequest, first.ticket));
  assert.equal(f.relay.count('provider.bind.start'), 0);
  assert.deepEqual(await read(await first.call(adoptable)), { bots: [{ channel: 'telegram', identity: null }] });
  const selected = await hook(second, select, selection);
  assert.equal(selected.feishu.binding?.workingDevice?.isCurrent, true);
  for (const lane of ['telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'] as const) {
    assert.deepEqual(selected[lane], JSON.parse(JSON.stringify(f.manager.snapshot()[lane])), `${lane} lane crosses the native route intact`);
  }
  assert.equal(f.relay.count('provider.bind.select'), 1);
  await hook(first, start, bindRequest);
  await until(() => f.manager.snapshot().feishu.binding?.attemptId === 'current-attempt');
  assert.equal(f.relay.count('provider.bind.start'), 1);
  await first.retire();
  await denied(await first.call(cancel, bindRequest));
  const view = await hook(second, cancel, bindRequest);
  assert.equal(view.feishu.binding?.reason, 'cancelled');
  await until(() => f.relay.count('provider.bind.cancel') === 1);
});

test('cancels a real outstanding Slack bind without revoking the installed team', async t => {
  const f = await fixture(t, 'slack');
  const page = await f.openWindow();
  assert.equal(f.manager.addBinding(), true);
  assert.equal(f.manager.snapshot().pendingBind?.state, 'pending');
  const view = await hook(page, pending);
  assert.equal(view.pendingBind, null);
  assert.equal(view.bindings[0]?.teamId, 'T1');
  await until(() => f.relay.count('bind.revoke') === 1);
});

test('confirms a TapTap link only for the attempt and player shown on this computer', async t => {
  const f = await fixture(t, 'taptap');
  const first = await f.openWindow();
  const second = await f.openWindow();
  await denied(await second.call(confirm, confirmRequest, first.ticket));
  await denied(await second.call(confirm, [{ ...confirmRequest[0], attemptId: 'other-attempt' }]));
  await denied(await second.call(confirm, [{ ...confirmRequest[0], principalId: '10002' }]));
  await denied(await second.call(confirm, [{ ...confirmRequest[0], provider: 'dingtalk' }]));
  await denied(await second.call(confirm, [{ provider: 'taptap', attemptId: 'taptap-attempt' }]));
  assert.equal(f.relay.count('provider.bind.confirm'), 0);
  assert.equal(f.manager.snapshot().taptap.binding?.state, 'awaiting_confirmation');
  await hook(second, confirm, confirmRequest);
  await until(() => f.manager.snapshot().taptap.binding?.state === 'confirmed');
  assert.equal(f.relay.count('provider.bind.confirm'), 1);
  const { bindingId, principalId, scopeId } = f.manager.snapshot().taptap.binding!;
  assert.deepEqual({ bindingId, principalId, scopeId }, { bindingId: 'bound-taptap', principalId: '10001', scopeId: '9001' });
  await denied(await second.call(confirm, confirmRequest));
  assert.equal(f.relay.count('provider.bind.confirm'), 1);
});

test('only the confirmed Telegram principal contributes groups from SQLite', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  f.beforeReply(() => { f.state.held = true; f.state.generation++; });
  assert.deepEqual(await read(await page.call(groups, groupRequest)), {
    groups: [{ chatId: '-42', chatName: 'Room', activation: 'always' }],
  });
  assert.ok(f.state.held);
  f.state.held = false;
  await denied(await page.call(groups, [{ bindingId: 'another' }]));
});

test('Device Link cannot use the six native operations even on a registered connection', async t => {
  const f = await fixture(t);
  const w = await f.openWindow();
  f.state.device = true;
  for (const [name, args] of Object.entries({
    [adoptable]: [], [groups]: groupRequest, [pending]: [], [start]: bindRequest, [select]: selection, [cancel]: bindRequest,
  })) await denied(await w.call(name, args));
  assert.equal(f.relay.count('provider.bind.start'), 0);
  assert.equal(f.relay.count('provider.bind.select'), 0);
});

test('a held profile refuses writes while a completed selection survives a new hold', async t => {
  const f = await fixture(t);
  const w = await f.openWindow();
  const hold = () => { f.state.held = true; f.state.generation++; };
  hold();
  const before = fs.readFileSync(f.settingsFile);
  await denied(await w.call(select, selection));
  await denied(await w.call(start, bindRequest));
  assert.equal(f.relay.count('provider.bind.select'), 0);
  assert.equal(f.relay.count('provider.bind.start'), 0);
  assert.deepEqual(fs.readFileSync(f.settingsFile), before);
  f.state.held = false;
  f.beforeReply(hold);
  const view = await hook(w, select, selection);
  assert.ok(f.state.held);
  assert.equal(view.feishu.binding?.workingDevice?.isCurrent, true);
  assert.equal(f.relay.count('provider.bind.select'), 1);
});

test('a late behavior response cannot expose groups after navigation', async t => {
  const f = await fixture(t);
  const w = await f.openWindow();
  const calls = f.relay.count('provider.behavior.get');
  f.relay.gate.pause = true;
  const call = w.call(groups, groupRequest);
  await until(() => f.relay.count('provider.behavior.get') > calls);
  await w.retire();
  const before = fs.readFileSync(f.settingsFile);
  f.relay.resume.resolve();
  await denied(await call);
  assert.deepEqual(fs.readFileSync(f.settingsFile), before);
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return'] as const) {
  test('losing ' + mode + ' at final delivery never replays the completed selection', async t => {
    const f = await fixture(t);
    const page = await f.openWindow();
    const abort = f.abort();
    let reached = false;
    f.beforeReply(async () => {
      reached = true;
      if (mode === 'abort') abort();
      if (mode === 'release') f.release();
      if (mode === 'cutover') f.state.live = false;
      if (mode === 'retire') await page.retire();
      if (mode === 'switch' || mode === 'return') f.switchOwner('owner-b');
      if (mode === 'return') f.switchOwner('owner-a');
    });
    await denied(await page.call(select, selection));
    assert.ok(reached);
    assert.equal(f.relay.count('provider.bind.select'), 1);
  });
}
