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
import { makeWelcome, makeBindState, makeProviderBindState, serializeHookMessage, parseHookMessage,
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW } from '@cindy/slack-hook-protocol';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { HOOK_CONTROL_INVOKE as hook } from '../../../desktop/src/shared/hookControlIpc.ts';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.ts';
import { createHostTelegramRuntime } from '../telegram-runtime.ts';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.ts';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.ts';

const family = 'wave4-im-settings';
const entries = HOST_IPC_FAMILIES[family]!;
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
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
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
  relay.on('connection', (socket, req) => {
    socket.on('message', data => {
      const parsed = parseHookMessage(data.toString());
      assert.ok(parsed.ok);
      frames.push(parsed.message.type);
      if (parsed.message.type !== 'hello') return;
      const slack = req.url === '/slack';
      socket.send(serializeHookMessage(makeWelcome({ serverName: 'fixture', features: slack ? ['multi-team'] : [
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
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === family), ctx)[family]!;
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
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({ confirmations: true,
    open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
    onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  async function post(document: string, channel: string, body: object, offline = false, signal?: AbortSignal) {
    const entry = entries.find(e => e.channel === channel);
    const res = await fetch(base + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST', signal,
      headers: { ...headers, ...(offline && { 'x-cindy-model-connection': randomUUID() }), 'content-type': 'application/json',
        'x-cindy-ipc-document': document, ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) },
      body: JSON.stringify({ owner, ...body }) });
    return { status: res.status, ...await res.json() };
  }
  async function open(document: string) {
    const response = await post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(response.status, 200);
    const call = (key: string, payload?: unknown, name = document, offline = false, signal?: AbortSignal) =>
      post(name, key, { args: payload === undefined ? [] : [payload], documentTicket: response.result }, offline, signal);
    return { call, async run(key: string, payload?: unknown) {
      const reply = await call(key, payload);
      assert.equal(reply.ok, true, key + ' ' + JSON.stringify(reply.error));
      return reply.result;
    }, retire: () => post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: response.result }) };
  }
  const snapshot = () => telegram.captureOfficialConnection(session.current())!.officialSettings().manager.snapshot();
  return { snapshot, open, file, owners, root, discord, frames, control, pushes, login, bindings, telegram, db: opened.db, release: gate.release,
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
  assert.equal((await b.run('discordBot:disconnect')).status.kind, 'idle');
});

test('only live native documents may enter any IM operation', async t => {
  const f = await fixture(t);
  const a = await f.open('first');
  await f.open('second');
  const before = fs.readFileSync(f.file);
  const cases: [string, unknown?][] = [
    [hook.GET], [hook.SET_ENABLED, { enabled: true }], [hook.SET_PROVIDER_ENABLED, enable],
    [hook.SET_PROVIDER_COMPANION, assign], [hook.SET_PROVIDER_DEFAULT_WORKSPACE, { provider: 'telegram', alias: null }],
    [hook.ADD_BINDING], [hook.ADD_PROJECT, { directory: f.root }], [hook.PROVIDER_BIND_REVOKE, revoke],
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
