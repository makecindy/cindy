import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath, dataOwnerStorageKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.ts';
import { getCurrentDbClientSnapshot, clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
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
import { createDiscordPlatformFixture } from '../test-support/discord-platform.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { makeProviderBehaviorState, makeToolResponse, makeWelcome, makeBindState, makeProviderBindState, serializeHookMessage, parseHookMessage,
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW } from '@cindy/slack-hook-protocol';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { HOOK_CONTROL_EVENT as changed, HOOK_CONTROL_INVOKE as hook } from '../../../desktop/src/shared/hookControlIpc.ts';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.ts';
import { createHostTelegramRuntime } from '../telegram-runtime.ts';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.ts';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.ts';

const family = 'wave4-im-settings';
const controls = 'hook-controls';
const entries = [...HOST_IPC_FAMILIES[family]!, ...(HOST_IPC_FAMILIES[controls] ?? [])];
const team = { teamId: 'T1' };
const credential = { token: '123456:fixture_token_for_test_only', ownerUserId: '42' };

const enable = { provider: 'telegram', enabled: true };
const assign = { provider: 'telegram', botId: 'bot', expectedBotId: null };
const revoke = { provider: 'telegram', bindingId: 'binding' };

async function until(check: () => boolean) {
  const signal = AbortSignal.timeout(10000);
  // real-wait: The loopback WebSocket frames and manager snapshot have no shared event. Poll their state until the real I/O deadline.
  while (!check()) await delay(10, undefined, { signal });
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-settings-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prev = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prev === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prev;
  });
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
  const login = (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture');
  const layout = hostRuntimeLayout();
  const sqliteVecExtPath = process.env.CINDY_HOST_SQLITE_VEC_PATH ?? layout.sqliteVecPath;
  configureSqliteVecExtPath(sqliteVecExtPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const lease = gate.admission;
  const events = createEventHub();
  const pushes: Record<string, unknown>[] = [];
  t.after(events.subscribe((event: Record<string, unknown>) => pushes.push(event)));
  const owner = getActiveDataOwnerPushStamp();
  const original = getCurrentDbClientSnapshot()!;
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration &&
    getCurrentDbClientSnapshot() === original && getActiveDataOwnerPushStamp().dataOwnerId === owner.dataOwnerId;
  const session = createSessionControlAdmission(lease, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  t.after(session.dispose);
  const assertWritable = () => lease.assertCurrent();
  const profileHoldGeneration = () => generation;
  const taskWriteAdmission = { assertWritable, profileHoldGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending };
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const socket of relay.clients) socket.terminate();
    await new Promise<void>(resolve => relay.close(() => resolve()));
  });
  await once(relay, 'listening');
  const address = relay.address();
  assert.ok(address && typeof address === 'object');
  const url = 'ws://127.0.0.1:' + address.port;
  const frames: string[] = [];
  const remote = { updates: 0, slackError: '', wrongBinding: false, beforeReply(send: () => void) { send(); } };
  relay.on('connection', (socket, req) => {
    socket.on('message', data => {
      const parsed = parseHookMessage(data.toString());
      assert.ok(parsed.ok);
      frames.push(parsed.message.type);
      if (parsed.message.type === 'tool.request' && parsed.message.payload.tool === 'communications.set') {
        const reqId = parsed.message.payload.requestId;
        remote.beforeReply(() => socket.send(serializeHookMessage(makeToolResponse(remote.slackError
          ? { replyTo: reqId, ok: false, error: { code: remote.slackError, message: 'declined' } }
          : { replyTo: reqId, ok: true, result: {} }))));
      }
      if (parsed.message.type === 'provider.behavior.set') {
        const reqPayload = parsed.message.payload;
        remote.beforeReply(() => socket.send(serializeHookMessage(makeProviderBehaviorState({
          replyTo: reqPayload.requestId, provider: 'telegram', bound: true,
          bindingId: remote.wrongBinding ? 'different' : reqPayload.bindingId,
          emojiReactions: reqPayload.emojiReactions ?? 'minimal', replyQuoteGroup: reqPayload.replyQuoteGroup ?? 'off',
          replyQuoteDm: reqPayload.replyQuoteDm ?? 'off',
          groupActivation: reqPayload.groupActivation?.value ? { [reqPayload.groupActivation.chatId]: reqPayload.groupActivation.value } : {},
        }))));
      }
      if (parsed.message.type !== 'hello') return;
      const slack = req.url === '/slack';
      socket.send(serializeHookMessage(makeWelcome({ serverName: 'fixture', features: slack ? ['multi-team', 'slack-communications', 'slack-tools'] : [
        HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW,
      ] })));
      socket.send(serializeHookMessage(slack
        ? makeBindState({ bindings: [{ ...team, teamName: 'team', slackUserId: 'U1', slackUserName: 'user' }] })
        : makeProviderBindState({ ...revoke, provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null,
          principalId: 'user', principalName: 'User', scopeId: 'bot', scopeName: 'testbot', connectUrl: null,
          expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'] })));
    });
  });
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const file = path.join(ownerRoot, 'slack-hook.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, urlOverride: url + '/slack', accounts: {}, workspaces: {} }));
  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,created_at,updated_at) VALUES ('bot','fixture',1,1)").run();
  const discord = await createDiscordPlatformFixture();
  t.after(discord.close);
  const control = {
    probes: 0, async beforeProbe() {}, onReply(_channel: string) {},
  };
  const inputQueue = { profileHoldGeneration, canSettleTurnControls: current };
  const telegram = await createHostTelegramRuntime({
    profileDir: profile, ownerId: 'fixture', ownerRoot, owner: original, credentials, isCurrent: current, assertWritable,
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } }, maker: { listAvailableAgents: () => ['codex'] }, input: inputQueue, publish: events.publish,
    official: {
      notifyTelegramBehavior() { remote.updates++; },
      admission: lease, isCurrent: current, accountFingerprint: dataOwnerStorageKey('fixture'),
      getTelegramUrl: () => url + '/telegram', getAuthToken: async () => 'fixture', refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'fixture', deviceName: 'fixture' }), readHiddenProjects: () => [],
    },
    discordMakeRequest: discord.makeRequest,
    async fetch(input: string, init: RequestInit) {
      const method = new URL(input).pathname.split('/').at(-1);
      if (method === 'getUpdates') return new Promise((_, reject) => {
        const signal = init.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      if (method === 'getMe') { control.probes++; await control.beforeProbe(); }
      return Response.json({ ok: true, result: method === 'getWebhookInfo' ? { url: '' } :
        method === 'getMe' ? { id: 123456, username: 'fixtureBot', is_bot: true } : true });
    },
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => { held = false; await telegram.close(); });
  await telegram.start();
  await until(() => !!telegram.officialInboxScope());
  const instanceId = randomUUID(), token = randomUUID();
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, profileDir: profile, instanceId, admission: () => lease,
    heldReason: () => held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, writer) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, writer),
  });
  const controllers = owners.bindConfirmations(createHostConfirmations({ current }));
  const services = {
    profileDir: profile, runtime: { state: 'ready', owner: 'fixture' }, account: { authenticated: true, realm: 'global' },
    telegram, inputQueue, taskWriteAdmission, sessionControlAdmission: session, admission: lease, eventHub: events,
    captureWave4: owners.capture, assertHostIpcWritable: assertWritable, hostSessionStop: { ipc: {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {}, hostAuxiliaryModels: { ipc: {} }, hostLog: console,
  } as unknown as Parameters<typeof hostAssemblySources>[0] & Parameters<typeof batchTwoSources>[0];
  const second = batchTwoSources(services, { current, credentials } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current, second, im: { official: () => telegram.captureOfficialConnection(session.current()) },
    rotate: async () => assert.fail('unexpected rotation') });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services));
  const assembled = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === family || entry.family === controls), ctx);
  const bindings: typeof assembled[typeof family] = { ...assembled[family], ...assembled[controls] };
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    log: (record: { channel: string; outcome: string }) => {
      if (record.outcome === 'result_mismatch') mismatches.push(record);
      if (record.outcome === 'ok') control.onReply(record.channel);
    } });
  const server = createHostServer({ instanceId, token, ipcRoute: route, events, service: {}, probe: () => ({}),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(...args: Parameters<typeof controllers.connect>) {
      const disconnect = controllers.connect(...args);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) =>
          disconnect.registerDocument(document, owner, deliver),
      });
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.after(() => controllers.close());
  const host = server.address();
  assert.ok(host && typeof host === 'object');
  const base = 'http://127.0.0.1:' + host.port;
  async function post(headers: Record<string, string>, document: string, channel: string, body: object, offline = false, signal?: AbortSignal) {
    const entry = entries.find(e => e.channel === channel);
    const res = await fetch(base + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST', signal,
      headers: { ...headers, ...(offline && { 'x-cindy-model-connection': randomUUID() }), 'content-type': 'application/json',
        'x-cindy-ipc-document': document, ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) },
      body: JSON.stringify({ owner, ...body }) });
    return { status: res.status, ...await res.json() };
  }
  async function open(document: string) {
    const received: string[] = [];
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent(event) { if (event.type === 'plugin_push') received.push(event.channel); } });
    t.after(() => stream.stop());
    await ready.promise;
    const response = await post(headers, document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(response.status, 200);
    const call = (key: string, payload?: unknown, name = document, offline = false, signal?: AbortSignal) =>
      post(headers, name, key, { args: payload === undefined ? [] : [payload], documentTicket: response.result }, offline, signal);
    return { call, received, stop: stream.stop, async run(key: string, payload?: unknown) {
      const reply = await call(key, payload);
      assert.equal(reply.ok, true, key + ' ' + JSON.stringify(reply.error));
      return reply.result;
    }, retire: () => post(headers, document, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: response.result }) };
  }
  const snapshot = () => telegram.captureOfficialConnection(session.current())!.officialSettings().manager.snapshot();
  return { snapshot, remote, ownerRoot, open, file, owners, root, discord, frames, control, pushes, login, bindings, telegram, db: opened.db, release: gate.release,
    hold(value: boolean) { held = value; generation++; } };
}

test('official settings use the original manager and physical project ledger', async t => {
  const f = await fixture(t);
  const a = await f.open('first'), b = await f.open('second');
  assert.ok((await a.run(hook.GET)).hook);
  await a.run(hook.SET_ENABLED, { enabled: true });
  await until(() => f.snapshot().bindings.some(b => b.teamId === team.teamId));
  await b.run(hook.SET_PROVIDER_ENABLED, enable);
  const project = path.join(f.root, 'project');
  fs.mkdirSync(project);
  await a.run(hook.ADD_PROJECT, { directory: project });
  assert.equal(f.db.prepare('SELECT path FROM recent_workdirs').pluck().get(), normalizeWorkingDirForStorage(project));
  await b.run(hook.SET_PROVIDER_DEFAULT_WORKSPACE, { provider: 'telegram', alias: 'project' });
  await a.run(hook.SET_PROVIDER_COMPANION, assign);
  await a.run(hook.ADD_BINDING);
  await b.run(hook.REBIND_TEAM, team);
  await a.run(hook.REVOKE_TEAM, team);
  await b.run(hook.PROVIDER_BIND_REVOKE, revoke);
  await until(() => f.frames.includes('provider.bind.revoke') && f.frames.includes('bind.revoke'));
  assert.ok(f.frames.includes('bind.start'));
});

test('personal controls share the Host transports and return only the desktop views', async t => {
  const f = await fixture(t);
  const a = await f.open('first'), b = await f.open('second');
  const saved = await a.run('telegramBot:set-config', credential);
  assert.equal(saved.status.kind, 'connected');
  assert.equal(saved.ownerUserId, '42');
  assert.equal((await b.run('telegramBot:set-online', { online: false })).status.kind, 'offline');
  assert.equal((await a.run('telegramBot:disconnect')).status.kind, 'idle');
  assert.deepEqual(await b.run('feishuBot:clear'), { ok: true });
  const linked = await a.run('discordBot:set-config', { token: f.discord.token, ownerUserId: f.discord.ownerUserId });
  assert.equal(linked.status.kind, 'connected');
  assert.equal(linked.status.appId, f.discord.appId);
  assert.equal(linked.ownerUserId, f.discord.ownerUserId);
  assert.equal(linked.lifecycleAnnouncement, false);
  assert.ok(!('connectionId' in linked));
  const releaseGuild = f.discord.holdNextGuildCreate();
  try {
    const reconnecting = await b.run('discordBot:reconnect');
    assert.equal(reconnecting.status.kind, 'connecting');
    assert.equal(reconnecting.ownerUserId, f.discord.ownerUserId);
    assert.ok(!('connectionId' in reconnecting));
  } finally {
    releaseGuild(undefined);
  }
  const discord = f.telegram.discordRemote()!;
  await until(() => discord.readStatus().status.kind === 'connected');
  assert.equal(discord.readStatus().appId, f.discord.appId);
  assert.deepEqual(await discord.control({ action: 'set-lifecycle-announcement', enabled: true }), { ok: true, lifecycleAnnouncement: true });
  const removed = await b.run('discordBot:disconnect');
  assert.equal(removed.status.kind, 'idle');
  assert.equal(removed.lifecycleAnnouncement, true);
});

test('only live native documents may enter any IM operation', async t => {
  const f = await fixture(t);
  const a = await f.open('first');
  await f.open('second');
  const before = fs.readFileSync(f.file);
  const cases: [string, unknown?][] = [
    [hook.SHARED_PREFS_GET], [`${hook.SHARED_PREFS_GET}:v2`],
    [hook.SHARED_PREFS_SET, { workspace: 'demo', patch: { effort: 'high' } }],
    [`${hook.SHARED_PREFS_SET}:v2`, { workspace: 'demo', patch: { worktreeMode: 'direct' } }],
    [hook.WORKSPACE_PROVIDER_SOURCE_SET, { workspace: 'demo', channel: 'shared' }],
    [hook.SET_LIFECYCLE_ANNOUNCEMENT, { enabled: false }], [hook.SET_SLACK_COMMUNICATIONS, { ...team, enabled: true }],
    [hook.SET_X_COMPANION, { botId: 'bot', expectedBotId: null }],
    [hook.TELEGRAM_BEHAVIOR_SET, { bindingId: 'binding', patch: { emojiReactions: 'off' } }],
    [hook.TELEGRAM_GROUP_ACTIVATION_SET, { bindingId: 'binding', chatId: '-1', mode: 'always' }],
    [hook.GET], [hook.SET_ENABLED, { enabled: true }], [hook.SET_PROVIDER_ENABLED, enable],
    [hook.SET_PROVIDER_COMPANION, assign], [hook.SET_PROVIDER_DEFAULT_WORKSPACE, { provider: 'telegram', alias: null }],
    [hook.ADD_BINDING], [hook.ADD_PROJECT, { directory: f.root }], [hook.REMOVE_PROJECT, { directory: f.root }], [hook.PROVIDER_BIND_REVOKE, revoke],
    [hook.REBIND_TEAM, team], [hook.REVOKE_TEAM, team],
    ['telegramBot:set-config', credential], ['telegramBot:disconnect'], ['telegramBot:set-online', { online: true }],
    ['discordBot:set-config', { token: f.discord.token, ownerUserId: f.discord.ownerUserId }],
    ['discordBot:disconnect'], ['discordBot:reconnect'], ['feishuBot:clear'],
  ];
  assert.deepEqual(entries.map(e => e.channel).sort(), cases.map(([key]) => key).sort());
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.deepEqual(entry.audience, ['local']);
  }
  assert.equal((await a.call(hook.SET_ENABLED, { enabled: 'false' })).status, 400);
  for (const [key, payload] of cases) {
    assert.equal((await a.call(key, payload, undefined, true)).status, 403, key);
    assert.equal((await a.call(key, payload, 'second')).status, 403, key);
    const actual = f.bindings[key]!;
    f.bindings[key] = (...args) => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: key }, () => actual(...args));
    try { assert.notEqual((await a.call(key, payload)).status, 200, key); }
    finally { f.bindings[key] = actual; }
  }
  f.hold(true);
  for (const [key, payload] of cases) assert.notEqual((await a.call(key, payload)).status, 200, key);
  f.hold(false);
  await a.retire();
  for (const [key, payload] of cases) assert.equal((await a.call(key, payload)).status, 403, key);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(f.control.probes, 0);
  assert.deepEqual(f.frames, []);
});

test('the second window queues behind the personal connection and rechecks authority before publication', async t => {
  const f = await fixture(t);
  const a = await f.open('first');
  const key = hook.ADD_PROJECT;
  const real = f.bindings[key]!;
  for (const boundary of ['navigation', 'abort', 'hold', 'success']) {
    const b = await f.open('second' + boundary);
    const directory = path.join(f.root, boundary);
    fs.mkdirSync(directory);
    const entered = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const cancel = new AbortController();
    f.control.beforeProbe = () => { blocked.resolve(); return resume.promise; };
    f.bindings[key] = (args, req) => {
      req.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      const result = real(args, req);
      entered.resolve();
      return result;
    };
    const first = a.call('telegramBot:set-config', credential);
    const before = fs.readFileSync(f.file);
    let second;
    try {
      await Promise.race([blocked.promise, first.then(() => assert.fail('missing connection probe'))]);
      second = b.call(key, { directory }, undefined, false, cancel.signal).catch(error => {
        assert.equal(error.name, 'AbortError');
        return { status: 499 };
      });
      await Promise.race([entered.promise, second.then(() => assert.fail('request did not reach the queue'))]);
      if (boundary === 'navigation') assert.equal((await b.retire()).status, 200);
      if (boundary === 'abort') { cancel.abort(); await aborted.promise; }
      if (boundary === 'hold') { f.hold(true); f.hold(false); }
      assert.deepEqual(fs.readFileSync(f.file), before);
    } finally {
      resume.resolve();
    }
    const receipt = await first;
    if (boundary !== 'hold') assert.equal(receipt.status, 200);
    assert.equal((await second).status === 200, boundary === 'success', boundary);
    await a.run(hook.GET);
    assert.equal(f.db.prepare('SELECT COUNT(*) FROM recent_workdirs WHERE path=?').pluck().get(normalizeWorkingDirForStorage(directory)),
      boundary === 'success' ? 1 : 0, boundary);
    if (boundary !== 'success') assert.deepEqual(fs.readFileSync(f.file), before);
    await a.run('telegramBot:disconnect');
  }
});

for (const change of ['hold', 'lease', 'account', 'generation', 'abort']) {
  test('one committed team revocation survives lost replies and checks ' + change, async t => {
    const f = await fixture(t);
    const a = await f.open('original');
    await a.run(hook.SET_ENABLED, { enabled: true });
    await until(() => f.snapshot().bindings.length === 1);
    const lost = new AbortController();
    let replies = 0;
    f.control.onReply = key => {
      if (key !== hook.REVOKE_TEAM) return;
      replies++;
      if (change === 'abort') lost.abort();
      if (change === 'hold') f.hold(true);
      if (change === 'lease') f.release();
      if (change === 'account') f.login('other');
      if (change === 'generation') { f.login('other'); f.login('fixture'); }
    };
    const pending = a.call(hook.REVOKE_TEAM, team, undefined, false, lost.signal);
    if (change === 'abort') await assert.rejects(pending, { name: 'AbortError' });
    else {
      const receipt = await pending;
      assert.equal(receipt.status, change === 'hold' ? 200 : 409);
      if (change !== 'hold') assert.equal(receipt.result, undefined);
    }
    assert.equal(replies, 1);
    await until(() => f.frames.includes('bind.revoke'));
    if (change === 'hold' || change === 'abort') {
      f.hold(false);
      assert.equal(f.snapshot().bindings.length, 0);
      f.control.onReply = () => {};
      await a.run(hook.REVOKE_TEAM, team);
      await a.run(hook.ADD_BINDING);
      await until(() => f.frames.includes('bind.start'));
    }
    assert.equal(f.frames.filter(frame => frame === 'bind.revoke').length, 1);
  });
}

const projectPrefs = { workspace: 'project', patch: { model: 'local' } };
const route = { channel: 'shared', workspace: 'project', providerId: 'primary' };
const behavior = { bindingId: 'binding', patch: { emojiReactions: 'expressive' } };
const group = { bindingId: 'binding', chatId: '-1001', mode: 'always' };
const communications = { ...team, enabled: true };
type ImFixture = Awaited<ReturnType<typeof fixture>>;
const assertWecomViewContract = (view: Record<string, unknown>, snapshotView: ReturnType<ImFixture['snapshot']>) => {
  const wecom = view.wecom as Record<string, unknown> | undefined;
  assert.ok(wecom && typeof wecom === 'object', 'result.hook.wecom must be present on 346f2439');
  assert.equal(typeof wecom.enabled, 'boolean');
  assert.equal(typeof wecom.url, 'string');
  assert.equal(typeof wecom.status, 'string');
  assert.equal(typeof wecom.available, 'boolean');
  assert.equal(typeof wecom.capabilityPending, 'boolean');
  assert.deepEqual(wecom, snapshotView.wecom);
};
const enableOfficial = async (f: ImFixture, doc: Awaited<ReturnType<ImFixture['open']>>, slack: boolean) => {
  await doc.run(slack ? hook.SET_ENABLED : hook.SET_PROVIDER_ENABLED, slack ? { enabled: true } : enable);
  await until(() => slack ? f.snapshot().bindings.length === 1 : f.snapshot().telegram.binding?.state === 'confirmed');
};

test('two native streams share committed preferences, routes, lifecycle and X with one writer', async t => {
  const f = await fixture(t);
  const a = await f.open('one'), b = await f.open('two');
  assert.deepEqual(await a.run(hook.SHARED_PREFS_GET), { prefs: { prefs: [] } });
  await Promise.all([
    a.run(hook.SHARED_PREFS_SET, projectPrefs),
    b.run(hook.SHARED_PREFS_SET, { workspace: 'project', patch: { effort: 'high' } }),
  ]);
  const expected = { prefs: { prefs: [{
    workspace: 'project', teamId: null, model: 'local', effort: 'high', agentKind: null, permissionMode: null,
  }] } };
  assert.deepEqual(await a.run(hook.SHARED_PREFS_GET), expected);
  assert.deepEqual(await b.run(hook.SHARED_PREFS_GET), expected);
  const channel = changed.SHARED_PREFS_CHANGED;
  await until(() => a.received.includes(channel) && b.received.includes(channel));
  assert.equal(f.pushes.filter(push => push.channel === channel).length, 2);
  const first = await a.run(hook.WORKSPACE_PROVIDER_SOURCE_SET, { ...route, agentDeviceId: 'test', modelGroup: ' g ' });
  assert.equal(first.entries[0].modelGroup, 'g');
  const other = { ...route, channel: 'slack', teamId: 'T1' };
  await b.run(hook.WORKSPACE_PROVIDER_SOURCE_SET, other);
  const replaced = await a.run(hook.WORKSPACE_PROVIDER_SOURCE_SET, route);
  assert.deepEqual(replaced.entries, [other, { ...route, teamId: null }]);
  assert.deepEqual((await b.run(hook.WORKSPACE_PROVIDER_SOURCE_SET, { ...route, providerId: null })).entries, [other]);
  const lifecycleRes = await a.run(hook.SET_LIFECYCLE_ANNOUNCEMENT, { enabled: true });
  assert.equal(lifecycleRes.hook.lifecycleAnnouncement, true);
  assertWecomViewContract(lifecycleRes.hook, f.snapshot());
  assert.equal((await b.run(hook.GET)).hook.lifecycleAnnouncement, true);
  const assignX = { expectedBotId: null, botId: 'bot' };
  const xRes = await b.run(hook.SET_X_COMPANION, assignX);
  assert.equal(xRes.hook.x.companionBotId, 'bot');
  assertWecomViewContract(xRes.hook, f.snapshot());
  assert.notEqual((await a.call(hook.SET_X_COMPANION, { ...assignX, botId: null })).status, 200);
  assert.equal((await a.run(hook.GET)).hook.x.companionBotId, 'bot');
  await a.run(hook.SET_X_COMPANION, { expectedBotId: 'bot', botId: null });
  assert.notEqual((await a.call(hook.SET_X_COMPANION, { ...assignX, botId: 'missing' })).status, 200);
});

test('malformed workspace settings fail closed without overwriting, then recover', async t => {
  const f = await fixture(t);
  const a = await f.open('one');
  const file = path.join(f.ownerRoot, 'hook-workspace-prefs.json');
  fs.writeFileSync(file, '{');
  assert.notEqual((await a.call(hook.SHARED_PREFS_GET)).status, 200);
  assert.notEqual((await a.call(hook.SHARED_PREFS_SET, projectPrefs)).status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, '{"version":1,"entries":[]}');
  assert.equal((await a.run(hook.SHARED_PREFS_SET, projectPrefs)).prefs.prefs.length, 1);
  for (const [channel, payload] of [[hook.SHARED_PREFS_SET, { ...projectPrefs, workspace: 'file:bad' }],
    [hook.WORKSPACE_PROVIDER_SOURCE_SET, { ...route, providerId: null, agentDeviceId: 'target' }],
    [hook.WORKSPACE_PROVIDER_SOURCE_SET, { ...route, agentDeviceId: '../escape' }],
    [hook.TELEGRAM_BEHAVIOR_SET, { ...behavior, patch: {} }], [hook.TELEGRAM_GROUP_ACTIVATION_SET, { ...group, chatId: 'bad' }]] as const)
    assert.equal((await a.call(channel, payload)).status, 400, channel);
  assert.equal(f.frames.length, 0);
});

test('Telegram validates the active binding, accepts retries and returns the server group override', async t => {
  const f = await fixture(t);
  const a = await f.open('telegram');
  assert.notEqual((await a.call(hook.TELEGRAM_BEHAVIOR_SET, behavior)).status, 200);
  await enableOfficial(f, a, false);
  f.remote.wrongBinding = true;
  assert.notEqual((await a.call(hook.TELEGRAM_BEHAVIOR_SET, behavior)).status, 200);
  assert.equal(f.remote.updates, 0);
  f.remote.wrongBinding = false;
  assert.equal((await a.run(hook.TELEGRAM_BEHAVIOR_SET, behavior)).behavior.emojiReactions, 'expressive');
  assert.deepEqual((await a.run(hook.TELEGRAM_GROUP_ACTIVATION_SET, group)).behavior.groupActivation, { '-1001': 'always' });
  assert.deepEqual((await a.run(hook.TELEGRAM_GROUP_ACTIVATION_SET, { ...group, mode: 'mention' })).behavior.groupActivation, {});
  assert.equal(f.remote.updates, 3);
  assert.equal(f.frames.filter(key => key === 'provider.behavior.set').length, 4);
  assert.equal(f.pushes.filter(e => e.channel === changed.TELEGRAM_BEHAVIOR_CHANGED).length, 3);
});

test('Slack requires server support and the selected team, preserves failure then permits explicit retry', async t => {
  const f = await fixture(t);
  const a = await f.open('slack');
  assert.notEqual((await a.call(hook.SET_SLACK_COMMUNICATIONS, communications)).status, 200);
  await enableOfficial(f, a, true);
  assert.equal((await a.call(hook.SET_SLACK_COMMUNICATIONS, { ...communications, teamId: 'missing' })).status, 400);
  f.remote.slackError = 'INTERNAL';
  assert.notEqual((await a.call(hook.SET_SLACK_COMMUNICATIONS, communications)).status, 200);
  f.remote.slackError = '';
  const slackCommRes = await a.run(hook.SET_SLACK_COMMUNICATIONS, communications);
  assert.equal(slackCommRes.hook.serverSlackCommunications, true);
  assertWecomViewContract(slackCommRes.hook, f.snapshot());
  f.remote.slackError = 'NO_USER_TOKEN';
  const before = f.frames.filter(key => key === 'bind.start').length;
  await a.run(hook.SET_SLACK_COMMUNICATIONS, communications);
  await until(() => f.frames.filter(key => key === 'bind.start').length > before);
  assert.equal(f.frames.filter(key => key === 'tool.request').length, 3);
});

for (const [key, payload] of [[hook.SET_SLACK_COMMUNICATIONS, communications],
  [hook.TELEGRAM_BEHAVIOR_SET, behavior], [hook.TELEGRAM_GROUP_ACTIVATION_SET, group]] as const) {
  test(key + ' fences late updates after document retirement and a completed hold cycle', async t => {
    const f = await fixture(t);
    const slack = key === hook.SET_SLACK_COMMUNICATIONS;
    const a = await f.open('main');
    await enableOfficial(f, a, slack);
    if (slack) f.remote.slackError = 'NO_USER_TOKEN';
    const before = f.frames.filter(frame => frame === 'bind.start').length;
    for (const boundary of ['document', 'generation']) {
      const b = await f.open(boundary);
      const entered = Promise.withResolvers<() => void>();
      f.remote.beforeReply = entered.resolve;
      const pending = b.call(key, payload);
      const reply = await Promise.race([entered.promise, pending.then(() => assert.fail('no request on the wire'))]);
      if (boundary === 'document') assert.equal((await b.retire()).status, 200);
      else { f.hold(true); f.hold(false); }
      reply();
      assert.notEqual((await pending).status, 200);
      await a.run(hook.GET);
      assert.equal(f.remote.updates, 0);
      assert.equal(f.snapshot().pendingBind, null);
      assert.equal(f.frames.filter(frame => frame === 'bind.start').length, before);
      assert.equal(f.pushes.filter(e => e.channel === changed.TELEGRAM_BEHAVIOR_CHANGED).length, 0);
    }
  });
}

for (const change of ['hold', 'account', 'generation', 'lease']) {
  test('one preference commit delivers only to the original owner across ' + change, async t => {
    const f = await fixture(t);
    const a = await f.open('original');
    let replies = 0;
    f.control.onReply = key => {
      if (key !== hook.SHARED_PREFS_SET) return;
      replies++;
      if (change === 'hold') f.hold(true);
      if (change === 'lease') f.release();
      if (change === 'account' || change === 'generation') f.login('other');
      if (change === 'generation') f.login('fixture');
    };
    const result = await a.call(hook.SHARED_PREFS_SET, projectPrefs);
    assert.equal(result.status, change === 'hold' ? 200 : 409);
    assert.equal(replies, 1);
    assert.equal(f.pushes.filter(e => e.channel === changed.SHARED_PREFS_CHANGED).length, 1);
    if (change === 'hold') assert.equal(result.result.prefs.prefs[0].model, 'local');
    else assert.equal(result.result, undefined);
  });
}

test('a retired window cannot publish queued preferences behind another window’s Slack request', async t => {
  const f = await fixture(t);
  const a = await f.open('holder'), b = await f.open('queued');
  await enableOfficial(f, a, true);
  const waiting = Promise.withResolvers<() => void>(), entered = Promise.withResolvers<void>();
  f.remote.beforeReply = waiting.resolve;
  const first = a.call(hook.SET_SLACK_COMMUNICATIONS, communications);
  const reply = await Promise.race([waiting.promise, first.then(() => assert.fail('Slack was not contacted'))]);
  const key = hook.SHARED_PREFS_SET;
  const original = f.bindings[key]!;
  f.bindings[key] = (args, req) => {
    const result = original(args, req);
    entered.resolve();
    return result;
  };
  const queued = b.call(key, projectPrefs);
  try {
    await Promise.race([entered.promise, queued.then(() => assert.fail('not queued'))]);
    assert.equal((await b.retire()).status, 200);
  } finally {
    reply();
    f.bindings[key] = original;
  }
  assert.equal((await first).status, 200);
  assert.notEqual((await queued).status, 200);
  assert.deepEqual(await a.run(hook.SHARED_PREFS_GET), { prefs: { prefs: [] } });
  assert.equal(f.pushes.filter(e => e.channel === changed.SHARED_PREFS_CHANGED).length, 0);
  assert.equal((await a.run(key, projectPrefs)).prefs.prefs[0].model, 'local');
});

test('shared prefs v2 persists worktreeMode while v1 strips it and rejects v2 fields', async t => {
  const f = await fixture(t);
  const a = await f.open('v2');
  const getV2 = `${hook.SHARED_PREFS_GET}:v2`;
  const setV2 = `${hook.SHARED_PREFS_SET}:v2`;

  assert.equal((await a.call(hook.SHARED_PREFS_SET, { workspace: 'p4repo', patch: { worktreeMode: 'direct' } })).status, 400);
  assert.equal((await a.call(setV2, { workspace: 'p4repo', patch: { worktreeMode: 'bogus' } })).status, 400);

  const savedDirect = await a.run(setV2, { workspace: 'p4repo', patch: { worktreeMode: 'direct' } });
  assert.deepEqual(savedDirect, {
    prefs: {
      prefs: [{
        workspace: 'p4repo', teamId: null, model: null, effort: null, agentKind: null, permissionMode: null,
        worktreeMode: 'direct',
      }],
    },
  });
  assert.deepEqual(await a.run(getV2), savedDirect);
  assert.deepEqual(await a.run(hook.SHARED_PREFS_GET), { prefs: { prefs: [] } });

  await a.run(setV2, { workspace: 'p4repo', patch: { model: 'claude-opus-4-6' } });
  assert.deepEqual(await a.run(hook.SHARED_PREFS_GET), {
    prefs: {
      prefs: [{
        workspace: 'p4repo', teamId: null, model: 'claude-opus-4-6', effort: null, agentKind: null, permissionMode: null,
      }],
    },
  });
  assert.deepEqual(await a.run(getV2), {
    prefs: {
      prefs: [{
        workspace: 'p4repo', teamId: null, model: 'claude-opus-4-6', effort: null, agentKind: null, permissionMode: null,
        worktreeMode: 'direct',
      }],
    },
  });
});
