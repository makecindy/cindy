import assert from 'node:assert/strict';
import vm from 'node:vm';
import test, { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dataOwnerStorageKey } from '../../desktop/src/main/dataOwnerPath.ts';
import {
  readLocalWorkerCreationSelection,
  readWorkerCreationPrefs,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  workerModelSelectionScope,
  writeWorkerCreationPrefs,
} from '../../desktop/src/renderer/state/workerCreationPrefs.ts';
import { buildWebShim } from './web-client-build.mjs';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';
import { createModelImageInputUnsupportedError, isModelImageInputUnsupportedError } from '../../desktop/src/shared/inputError.ts';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.ts';

const source = await buildWebShim(fileURLToPath(new URL('../../web/shim.js', import.meta.url)));
const cleanups = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function browser(respond = () => ({}), script = source, openEvents = (_url, { signal }) => new Promise((_resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
})) {
  const calls = [];
  const listeners = new Map();
  const redirects = [];
  const opened = [];
  const window = { open: (...args) => opened.push(args), crypto: { randomUUID: () => 'test-id' }, addEventListener(name, listener) { listeners.set(name, listener); } };
  const context = vm.createContext({
    window, navigator: { language: 'en', platform: 'test', clipboard: { writeText() {} } },
    document: { createElement: () => ({ dataset: {} }), head: { appendChild() {} } },
    location: { href: 'http://127.0.0.1:1234/#/cc-agent/old', replace(url) { redirects.push(url); } }, console, TextDecoder, TextEncoder, AbortController, URL, URLSearchParams, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      if (url.startsWith('/events')) return openEvents(url, options);
      const body = JSON.parse(options.body);
      calls.push({ url, body, credentials: options.credentials });
      const result = await respond(url, body);
      if (result instanceof Response) return result;
      return { ok: true, text: async () => JSON.stringify(result) };
    },
  });
  vm.runInContext(script, context);
  calls.length = 0;
  const close = () => listeners.get('pagehide')?.({ persisted: false });
  cleanups.push(close);
  return { api: window.electronAPI, window, calls, redirects, opened, focus: () => listeners.get('focus')?.(), close };
}

test('web shim preserves PRECONDITION_FAILED MODEL_IMAGE_INPUT_UNSUPPORTED error from /api/input/enqueue and /api/input/steer', async (t) => {
  const rejectImage = async () => throwIpcError('PRECONDITION_FAILED', createModelImageInputUnsupportedError().message);
  const service = createHostService({
    input: {
      enqueue: rejectImage,
      steer: rejectImage,
    },
  });
  const server = createHostServer({
    token: 'test-token',
    service,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const b = browser(async (url, body) => fetch(`http://127.0.0.1:${port}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: JSON.stringify(body),
  }));
  const isExpected = error => Boolean(error) && error.code === 'PRECONDITION_FAILED' && isModelImageInputUnsupportedError(error);
  await assert.rejects(() => b.api.maker.input.enqueue('codex-session', { clientId: 'web-img-1', text: 'look' }), isExpected);
  await assert.rejects(() => b.api.maker.input.steer('codex-session', { clientId: 'web-img-2', text: 'look' }), isExpected);
});

test('browser-only task actions preserve synchronous paths and same-origin navigation', async () => {
  const b = browser();
  assert.equal(b.api.getFilePath({ name: 'test.txt' }), '');
  await b.api.maker.openSessionInNewWindow('task/a');
  assert.deepEqual(b.opened, [['http://127.0.0.1:1234/#/cc-agent/task%2Fa', '_blank', 'noopener,noreferrer']]);
  await assert.rejects(b.api.maker.openSessionInNewWindow('task', 'another-device'), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.opened.length, 1);
});

function observeScopeCall(derive, ownerId) {
  const result = derive(ownerId);
  result?.catch?.(() => {});
  return result;
}

test('browser worker preference scope matches Desktop synchronously without SubtleCrypto or RPC', () => {
  const b = browser();
  const derive = b.api.workerPrefsOwnerScopeKey;
  for (const ownerId of ['浏览器 👩🏻‍💻', 'a'.repeat(256)]) {
    assert.equal(observeScopeCall(derive, ownerId), dataOwnerStorageKey(ownerId));
  }
  for (const ownerId of [null, '', 'a'.repeat(257), { toJSON: () => 'a'.repeat(256) }]) {
    assert.throws(() => observeScopeCall(derive, ownerId), { message: 'Invalid owner id' });
  }
  assert.equal(b.calls.length, 0);
});

test('browser worker preferences migrate old keys and maintain separation on an account switch', () => {
  const b = browser();
  const ownerA = 'fixture-account-a';
  const ownerB = 'fixture-account-b';
  const route = { agent: 'codex', agentDeviceId: null, model: 'fixture-model', effort: 'high', fast: false, providerId: null };
  const legacyModelKey = JSON.stringify([ownerA, 'local']);
  const storage = new Map([['workerCreationPrefs', JSON.stringify({
    modelSelectionByHost: { [legacyModelKey]: route },
    rolesByOwner: {
      [JSON.stringify([ownerA])]: {
        recentRoles: ['Tester'],
        memory: { Tester: { task: 'Old task', modelSelectionByHost: { [legacyModelKey]: route } } },
      },
      [JSON.stringify(['v2', dataOwnerStorageKey(ownerB)])]: {
        recentRoles: ['Reviewer'],
        memory: { Reviewer: { task: 'Other account task' } },
      },
    },
  })]]);
  const previousWindow = globalThis.window;
  globalThis.window = {
    electronAPI: { workerPrefsOwnerScopeKey: ownerId => observeScopeCall(b.api.workerPrefsOwnerScopeKey, ownerId) },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    dispatchEvent() {},
  };
  try {
    const migrated = readWorkerCreationPrefs();
    const role = readWorkerRolePrefs(migrated, ownerA).memory.Tester;
    assert.equal(role?.task, 'Old task');
    assert.deepEqual(role.modelSelectionByHost[workerModelSelectionScope(ownerA, 'local')], route);
    assert.deepEqual(readLocalWorkerCreationSelection(ownerA), route);
    assert.equal(readLocalWorkerCreationSelection(ownerB), null);
    assert.deepEqual(readWorkerRolePrefs(migrated, ownerB).recentRoles, ['Reviewer']);
    assert.ok(!storage.get('workerCreationPrefs').includes(ownerA));

    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(migrated, ownerB, { role: 'Reviewer', task: 'New task' }));
    const saved = readWorkerCreationPrefs();
    assert.equal(readWorkerRolePrefs(saved, ownerB).memory.Reviewer?.task, 'New task');
    assert.deepEqual(readWorkerRolePrefs(saved, ownerA).recentRoles, ['Tester']);
    assert.equal(readWorkerRolePrefs(saved, ownerA).memory.Tester.task, 'Old task');
    assert.equal(b.calls.length, 0);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('the startup check passes when any bundled agent is ready', async () => {
  const b = browser();
  for (const [harness, passed] of [
    [{ 'claude-code': false, codex: false, pi: true }, true],
    [{ 'claude-code': true, codex: true, pi: false }, true],
    [{ 'claude-code': false, codex: false, pi: false }, false],
  ]) {
    b.window.__cindyBoot = { harness };
    assert.equal((await b.api.checkEnvironment()).allPassed, passed, JSON.stringify(harness));
  }
});

test('both auth API shapes use the same Host routes', async () => {
  const b = browser(() => ({ isAuthenticated: true }));
  await b.api.auth.getState();
  await b.api.auth.refresh();
  await b.api.authInitialize();
  await b.api.authRefresh();
  assert.deepEqual(b.calls.map(c => c.url), [
    '/api/auth/state', '/api/auth/refresh', '/api/auth/state', '/api/auth/refresh',
  ]);
  assert.ok(b.calls.every(c => c.credentials === 'same-origin'));
});

test('installation and business confirmations use the authenticated Host routes', async () => {
  const b = browser(() => ({ granted: true, handled: true }));
  await b.api.ghosts.resolveInstallConsent('group-request', true);
  await b.api.ghosts.resolveConfirm('command-request', false);
  assert.deepEqual(b.calls.map(call => ({ url: call.url, body: call.body })), [
    { url: '/api/ghosts/install-consent/resolve', body: { requestId: 'group-request', confirmed: true } },
    { url: '/api/ghosts/confirm/resolve', body: { requestId: 'command-request', confirmed: false } },
  ]);
});

test('browser local entry is unavailable without querying Host auth', async () => {
  const b = browser();
  assert.equal(b.api.hostConnection.client, 'browser');
  await assert.rejects(b.api.authEnterLocal(), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.calls.length, 0);
});

test('browser splash skips the optional Host migration observer and can clean up startup progress', async () => {
  const { api, calls, window } = browser();
  const migration = api.localDb.migration;
  assert.equal(migration.observeHost, undefined);
  const unsubscribe = migration.onStartupProgress(() => {});
  assert.equal(await migration.getStartupProgress(), null);
  unsubscribe();
  assert.equal(calls.length, 0);
  assert.equal(window.__cindyRpcFailures?.length ?? 0, 0);
});

test('initializing auth preserves the actual Host auth verdict', async () => {
  for (const state of [
    { user: { id: 'test-user' }, mode: 'cloud', canEnterApp: true },
    { user: null, mode: 'signed-out', canEnterApp: false },
  ]) {
    const b = browser(() => state);
    assert.deepEqual(JSON.parse(JSON.stringify(await b.api.authInitialize())), state);
  }
});

test('active task queries retain their options object', async () => {
  const b = browser(() => ({ format: 'active-sessions-v2', sessions: [] }));
  const result = await b.api.maker.listActive({ includeRemote: false });
  assert.deepEqual(b.calls[0].body, { options: { includeRemote: false } });
  assert.equal(result.format, 'active-sessions-v2');
});

test('history events reach the browser preload subscribers exactly once', async () => {
  const frames = [
    { seq: 1, type: 'message_deleted', sessionId: 'task', clientId: 'draft', clientIds: ['draft'] },
    { seq: 2, type: 'error_persisted', sessionId: 'task', persistId: 'err' },
    { seq: 3, type: 'subagent_runs_changed', sessionId: 'task' },
    { seq: 4, type: 'task_tags_changed', payload: { tags: [{ id: 'tag', name: 'Review', color: 'blue' }] }, ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } },
    { seq: 5, type: 'input_receipt', sessionId: 'task', inputClientId: 'stopped', clientId: 'stopped', status: 'interrupted' },
    { seq: 6, type: 'text', sessionId: 'task', inputClientId: 'next', data: { text: 'next reply' } },
  ];
  const b = browser(() => ({}), source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  } })));
  const received = [];
  const agentEvents = [];
  b.api.maker.onEvent(event => agentEvents.push(event));
  b.api.localDb.messages.onDeleted(event => received.push(event));
  b.api.localDb.messages.onErrorPersisted(event => received.push(event));
  b.api.localDb.subagentRuns.onChanged(event => received.push(event));
  b.api.localDb.taskTags.onChanged((payload, ownerStamp) => received.push({ payload, ownerStamp }));
  for (let n = 0; n < 40; n++) await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [
    frames[0], { sessionId: 'task', persistId: 'err' }, frames[2],
    { payload: frames[3].payload, ownerStamp: frames[3].ownerStamp },
  ]);
  assert.equal(agentEvents.length, 1);
  assert.equal(agentEvents[0].event.type, 'text');
  assert.equal(agentEvents[0].event.data.text, 'next reply');
  b.close();
});

async function receiveSessionPushes(frames) {
  const b = browser(route => route === '/api/auth/state' ? { dataOwnerId: 'owner', ownerGeneration: 1 } : {}, source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map((frame, index) => `data: ${JSON.stringify({ seq: index + 1, type: 'session_changed', ...frame })}\n\n`).join('')));
  } })));
  const received = [];
  const agentEvents = [];
  b.api.maker.onEvent(event => agentEvents.push(event));
  b.api.localDb.sessionsPush.onCreated((...args) => received.push(['created', ...args]));
  b.api.localDb.sessionsPush.onPatched((...args) => received.push(['patched', ...args]));
  for (let n = 0; n < 40; n++) await Promise.resolve();
  b.close();
  assert.deepEqual(agentEvents, []);
  return received;
}

test('created tasks reach the preload subscribers with the desktop payload', async () => {
  const session = { id: 'with-row', status: 'archived' };
  const received = await receiveSessionPushes([
    { action: 'create', sessionId: 'id-only' },
    { action: 'create', sessionId: 'with-row', session, includeArchived: true },
    { action: 'create', session },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [
    ['created', { sessionId: 'id-only' }],
    ['created', { sessionId: 'with-row', session, includeArchived: true }],
    ['created', { sessionId: 'with-row', session }],
  ]);
  assert.deepEqual(Object.keys(received[0][1]), ['sessionId']);
});

test('task updates and deletions reach the preload subscribers with a usable patch', async () => {
  const received = await receiveSessionPushes([
    { action: 'update', sessionId: 'renamed', patch: { title: 'New title' } },
    { sessionId: 'patch-only', patch: { status: 'archived' }, status: 'archived' },
    { action: 'update', sessionId: 'no-patch' },
    { action: 'update', sessionId: 'status-only', status: 'archived' },
    { sessionId: 'no-change' },
    { action: 'delete', sessionId: 'deleted' },
    { action: 'discard_provisional', sessionId: 'discarded' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [
    ['patched', { sessionId: 'renamed', patch: { title: 'New title' } }],
    ['patched', { sessionId: 'patch-only', patch: { status: 'archived' } }],
    ['patched', { sessionId: 'no-patch', patch: {} }],
    ['patched', { sessionId: 'status-only', patch: { status: 'archived' } }],
    ['patched', { sessionId: 'deleted', patch: { status: 'deleted' } }],
    ['patched', { sessionId: 'discarded', patch: { status: 'deleted' } }],
  ]);
});

test('task changes stamped for another account never reach the current task list', async () => {
  const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const previous = { dataOwnerId: 'previous-owner', ownerGeneration: 1 };
  const received = await receiveSessionPushes([
    { action: 'create', sessionId: 'previous-created', ownerStamp: previous },
    { action: 'update', sessionId: 'previous-updated', patch: { title: 'Old account' }, ownerStamp: previous },
    { action: 'delete', sessionId: 'previous-deleted', ownerStamp: previous },
    { action: 'create', sessionId: 'current-created', ownerStamp },
    { type: 'auth_changed', user: null, dataOwnerId: 'next-owner', ownerGeneration: 2 },
    { action: 'create', sessionId: 'late-created', ownerStamp },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [['created', { sessionId: 'current-created' }]]);
  assert.equal(received[0].length, 2);
});

test('task tags and conversation search reach the Host business service', async () => {
  const requests = [];
  const tags = { tags: [{ id: 'tag', name: 'Review', color: 'blue' }], sessions: [] };
  const search = { query: 'needle', results: [{ sessionId: 'task' }], vectorUsed: false };
  const service = createHostService({
    executeTaskTags: request => { requests.push(request); return tags; },
    searchConversations: request => { requests.push(request); return search; },
  });
  const b = browser(async (route, body) => (await service(route, body)).body);
  const tagRequest = { action: 'get', sessionIds: ['task'] };
  const searchRequest = { query: 'needle', filters: { status: 'active' } };
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.taskTags.execute(tagRequest))), tags);
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.conversations.search(searchRequest))), search);
  assert.deepEqual(requests, [tagRequest, searchRequest]);
});

async function receiveHostNotifications(frames) {
  const b = browser(() => ({}), source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map((frame, index) => `data: ${JSON.stringify({ seq: index + 1, ...frame })}\n\n`).join('')));
  } })));
  const received = [];
  const listen = (name, subscribe) => subscribe((...args) => received.push([name, ...args]));
  listen('providers', b.api.maker.onProvidersChanged);
  listen('buddies', b.api.maker.onBotProfileChanged);
  listen('aliases', b.api.localDb.projectAliases.onChanged);
  listen('recent', b.api.localDb.recentWorkdirs.onChanged);
  listen('checking', b.api.ghosts.onAssistantMessagePending);
  listen('changed', b.api.ghosts.onAssistantMessageRewritten);
  for (let n = 0; n < 60; n++) await Promise.resolve();
  b.close();
  return JSON.parse(JSON.stringify(received));
}

test('Host changes to providers and buddies reach the page once each', async () => {
  const push = (channel, payload) => ({ type: 'plugin_push', channel, payload });
  assert.deepEqual(await receiveHostNotifications([
    push('maker:provider:changed', { providerId: 'provider' }),
    push('maker:bot-profile:changed', { botId: 'buddy', change: 'created' }),
  ]), [
    ['providers', { providerId: 'provider' }],
    ['buddies', { botId: 'buddy', change: 'created' }],
  ]);
});

test('a reply a plugin is checking or has changed reaches the page once each', async () => {
  const push = (channel, payload) => ({ type: 'plugin_push', channel, payload });
  const pending = { sessionId: 'task', clientId: 'reply', pending: true };
  const rewritten = { sessionId: 'task', clientId: 'reply', text: 'Changed.' };
  assert.deepEqual(await receiveHostNotifications([
    push('ghosts:assistant-message-pending', pending),
    push('ghosts:assistant-message-rewritten', rewritten),
  ]), [['checking', pending], ['changed', rewritten]]);
});

test('project changes refresh the recent project list only when the project list itself changed', async () => {
  assert.deepEqual(await receiveHostNotifications([
    { type: 'project_aliases_changed' },
    { type: 'project_aliases_changed', catalogChanged: false },
    { type: 'project_aliases_changed', catalogChanged: true },
  ]), [['aliases'], ['aliases'], ['aliases'], ['recent', {}]]);
});

test('unsupported web actions cannot report a successful save or execution', async () => {
  const b = browser();
  for (const action of [
    () => b.api.maker.schedule.create({ prompt: 'test' }),
    () => b.api.maker.createCustomMcpServer({ name: 'test' }),
    () => b.api.maker.setGoal('test-session', { text: 'test' }),
    () => b.api.localDb.sessionImport.start({}),
    () => b.api.profileUpdate({ name: 'test' }),
    () => b.api.authSwitchAccount('another-account'),
    () => b.api.browserBackend.setKind('chrome'),
    () => b.api.maker.plugins.setEnabled(true),
    () => b.api.maker.android.setAdbPath('/adb'),
    () => b.api.maker.memoryReset(),
    () => b.api.setAutoUpdateSettings({ autoUpdate: true }),
    () => b.api.localDb.maintenance.schedule({}),
    () => b.api.cindyMediaStorage.cleanup(),
    () => b.api.discordBot.setConfig({}),
    () => b.api.maker.piKernel.install(),
    () => b.api.remoteDesktop.enable(),
    () => b.api.agentIsland.setEnabled(true),
  ]) {
    await assert.rejects(action(), { code: 'HOST_CHANNEL_UNSUPPORTED' });
  }
  assert.equal(b.calls.length, 0);
});

test('buddy list and profile reads route through the Host buddy endpoints', async () => {
  const b = browser((url, body) => (url === '/api/bots/list' ? [{ id: 'bot-1', name: 'Mochi' }] : { id: body.botId, name: 'Mochi' }));
  const query = { lastReadAtByBotId: { 'bot-1': 5 }, locale: 'zh-CN' };
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.bots.list(query))), [{ id: 'bot-1', name: 'Mochi' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.bots.get('bot-1'))), { id: 'bot-1', name: 'Mochi' });
  assert.deepEqual(JSON.parse(JSON.stringify(b.calls.map(({ url, body }) => ({ url, body })))), [
    { url: '/api/bots/list', body: query },
    { url: '/api/bots/get', body: { botId: 'bot-1' } },
  ]);
});

test('the model groups API routes through the Host contract endpoints', async () => {
  const b = browser((url) => (url === '/api/model-groups/get' ? { version: 3, routes: [] } : { ok: true, unbound: true }));
  const config = await b.api.modelGroups.get({ includeSourceRoutes: true });
  assert.deepEqual(JSON.parse(JSON.stringify(config)), { version: 3, routes: [] });
  assert.equal(b.calls[0].url, '/api/model-groups/get');
  assert.deepEqual(JSON.parse(JSON.stringify(b.calls[0].body)), { includeSourceRoutes: true });
  const unbound = await b.api.modelGroups.unbindSession({ sessionId: 'task-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(unbound)), { ok: true, unbound: true });
  assert.equal(b.calls[1].url, '/api/model-groups/unbind-session');
});

test('desktop presentation hooks do not reject during the web task lifecycle', async () => {
  const b = browser();
  await assert.doesNotReject(async () => {
    await b.api.agentIsland.setVisibleSession('task-1');
    await b.api.notificationShowSessionEvent({ sessionId: 'task-1', title: 'test', kind: 'done' });
    await b.api.agentIsland.setVisibleSession(null);
  });
  assert.equal(b.calls.length, 0);
});

test('interaction and steer results preserve rejection, matching the preload contract', async () => {
  for (const accepted of [true, false]) {
    const b = browser(url => url.endsWith('/respond') ? { accepted, ok: true } : { ok: accepted });
    const decision = { behavior: 'allow' };
    const answer = await b.api.maker.resolveInteraction('req-1', decision);
    assert.equal(answer.accepted, accepted);
    assert.deepEqual(b.calls[0].body, { requestId: 'req-1', decision });
    assert.equal(await b.api.maker.input.steer('task-1', { text: 'next' }), accepted);
  }
});

test('pricing and history use the Host instead of placeholders or losing pagination', async () => {
  const b = browser(() => ({ source: 'host' }));
  for (const get of [
    () => b.api.maker.usage.getModelPricing(),
    () => b.api.maker.usage.getModelPricingV2(),
    () => b.api.maker.usage.getReferenceModelPricing(),
  ]) assert.equal((await get()).source, 'host');
  assert.deepEqual(b.calls.map(c => c.url), [
    '/api/usage/model-pricing', '/api/usage/model-pricing', '/api/usage/reference-model-pricing',
  ]);
  await b.api.localDb.messages.list('task-1', { before: 'm-2', limit: 20 });
  assert.deepEqual(b.calls.at(-1).body, { sessionId: 'task-1', before: 'm-2', limit: 20 });
  assert.equal((await b.api.maker.listTurnChangeSets('task-1')).source, 'host');
  assert.deepEqual(b.calls.at(-1), {
    url: '/api/turn-change-sets/list', body: { sessionId: 'task-1' }, credentials: 'same-origin',
  });
});

test('a successful auth check cannot turn a signed-out state into a signed-in result', async () => {
  const b = browser(() => ({ ok: true, isAuthenticated: false, authenticated: false }));
  assert.equal(await b.api.authRefresh(), false);
  assert.equal(await b.api.auth.refresh(), false);
});

test('a failed capabilities request can recover without reloading the page', async () => {
  let attempt = 0;
  const b = browser(url => {
    if (url === '/api/ghosts') return [];
    if (++attempt === 1) throw new Error('temporarily disconnected');
    return { agentKind: 'codex', capabilities: { streaming: true } };
  });
  await assert.rejects(b.api.maker.getCapabilities('codex'), /disconnected/);
  const recovered = await b.api.maker.getCapabilities('codex');
  assert.equal(recovered.streaming, true);
  assert.equal(recovered.agentKind, 'codex');
  assert.equal(await b.api.maker.getCapabilities('codex'), recovered);
  assert.equal(attempt, 2);
});

test('the Host serves an executable browser bundle with shared RPC routes', async (t) => {
  const server = createHostServer({
    token: 'test-token',
    webDir: 'unused-by-shim-route',
    shimPath: fileURLToPath(new URL('../../web/shim.js', import.meta.url)),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/shim.js`, {
    headers: { authorization: 'Bearer test-token' },
  });
  assert.equal(response.status, 200);
  const b = browser(() => ({ accepted: false, ok: true }), await response.text());
  assert.equal((await b.api.maker.resolveInteraction('r1', { behavior: 'allow' })).accepted, false);
  assert.equal(b.calls[0].url, '/api/interactions/respond');
});

test('local setting writes and resets invalidate their synchronous snapshots', async () => {
  const b = browser(url => url.includes('/reset') ? { value: 'reset' } : { value: 'saved' });
  for (const [get, write, reset, unwrap] of [
    [() => b.api.layout.getStateSync(), () => b.api.layout.set({}), () => b.api.layout.reset(), x => x.layout],
    [() => b.api.appearanceSettings.getSync(), () => b.api.appearanceSettings.setPatch({}), () => b.api.appearanceSettings.reset(), x => x],
  ]) {
    get(); await write(); assert.equal(unwrap(get()).value, 'saved');
    await reset(); assert.equal(unwrap(get()).value, 'reset');
  }
});

test('an expired browser pairing keeps the page and can reconnect after pairing again', async t => {
  let authorized = false;
  const b = browser(url => {
    if (url === '/api/ghosts') return [];
    if (!authorized) return new Response('pair again', { status: 401 });
    return { dataOwnerId: 'owner', user: { id: 'user' }, isAuthenticated: true };
  }, source, () => {
    if (!authorized) return new Response(null, { status: 401 });
    return new Response(new ReadableStream({ start(controller) {
      for (const phase of ['start', 'ready']) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
          type: 'host_stream', phase, runtime: 'restarted', seq: 0, reason: 'initial',
        }) + '\n\n'));
      }
    } }), { headers: { 'x-cindy-event-protocol': '2' } });
  });
  t.after(b.close);
  const states = [];
  const auth = [];
  b.api.hostConnection.onStateChanged(state => states.push(state));
  b.api.onAuthStateChange(state => auth.push(state));
  for (let n = 0; n < 30; n++) await Promise.resolve();
  assert.equal(states.at(-1).status, 'authorization-required');
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'HTTP_401' });
  assert.deepEqual(b.redirects, []);
  authorized = true;
  b.focus();
  for (let n = 0; n < 60; n++) await Promise.resolve();
  assert.equal(states.at(-1).status, 'connected');
  assert.equal(states.at(-1).recovery, 1);
  assert.equal(auth.at(-1).dataOwnerId, 'owner');
  assert.ok(b.calls.every(c => !c.url.includes('/enqueue')));
  assert.deepEqual(b.redirects, []);
});

let tapdbSdk;
async function loadTapdbSdk() {
  const { build: bundle } = await import('esbuild');
  tapdbSdk ??= (await bundle({
    entryPoints: [fileURLToPath(new URL('../../desktop/src/renderer/vendor/tapdb/tapdb.esm.min.js', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'TapDBLib', platform: 'browser', logLevel: 'silent',
  })).outputFiles[0].text;
}
const COLLECTOR = { cn: 'https://e.tapdb.com/event', global: 'https://e.tapdb.ap-sg.tapapis.com/event' };

function analyticsPage(auth, frames = [], authState = { authenticated: Boolean(auth), realm: auth?.realm ?? 'global' }) {
  const sent = [];
  class FakeXhr {
    open(method, url) { this.url = url; }
    setRequestHeader() {}
    send() { sent.push(['xhr', this.url]); }
  }
  class FakeImage {}
  Object.defineProperty(FakeImage.prototype, 'src', { configurable: true, set(value) { sent.push(['img', value]); }, get() { return ''; } });
  const storage = new Map();
  const timers = [];
  const window = { addEventListener() {}, removeEventListener() {}, crypto: { randomUUID: () => 'test-id' }, __cindyBoot: { auth } };
  const context = vm.createContext({
    window, console, URL, URLSearchParams, TextDecoder, AbortController, JSON, Math, Date, encodeURIComponent, decodeURIComponent,
    XMLHttpRequest: FakeXhr, HTMLImageElement: FakeImage, Image: FakeImage,
    navigator: { language: 'en', languages: ['en', 'en'], userAgent: 'test', platform: 'test', clipboard: { writeText() {} },
      sendBeacon: (url) => { sent.push(['beacon', url]); return true; } },
    document: { referrer: '', title: 't', URL: 'http://127.0.0.1:1234/', cookie: '', addEventListener() {},
      createElement: () => ({ dataset: {} }), getElementsByTagName: () => [], head: { appendChild() {} } },
    location: { href: 'http://127.0.0.1:1234/', protocol: 'http:', host: '127.0.0.1:1234', hostname: '127.0.0.1', pathname: '/', search: '', hash: '', replace() {} },
    screen: { width: 1, height: 1 },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    TextEncoder, ReadableStream, Response,
    fetch: (url) => {
      if (String(url).startsWith('/api/auth/state')) {
        return Promise.resolve({ ok: true, text: async () => JSON.stringify({ ...authState, user: null, dataOwnerId: null }) });
      }
      if (String(url).startsWith('/events')) {
        return Promise.resolve(new Response(new ReadableStream({ start(controller) {
          if (frames.length) controller.enqueue(new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
        } })));
      }
      return new Promise(() => {});
    },
  });
  for (const key of ['XMLHttpRequest', 'HTMLImageElement', 'Image', 'navigator', 'document', 'location', 'localStorage', 'sessionStorage', 'screen']) window[key] = context[key];
  vm.runInContext(source, context);
  vm.runInContext(`${tapdbSdk};globalThis.__tapdb = TapDBLib.default;`, context);
  return { sent, tapdb: context.__tapdb, beacon: (url) => context.navigator.sendBeacon(url), pixel: (url) => { new FakeImage().src = url; } };
}

test('Host web usage statistics leave only for the signed-in account region', async () => {
  await loadTapdbSdk();
  const signedOut = { seq: 1, type: 'auth_changed', authenticated: false, user: null, dataOwnerId: null, realm: 'global' };
  for (const [label, auth, renderer, leaves, frames] of [
    ['same region', { realm: 'global' }, 'global', true],
    ['same region (cn)', { realm: 'cn' }, 'cn', true],
    ['account cn, renderer global', { realm: 'cn' }, 'global', false],
    ['account global, renderer cn', { realm: 'global' }, 'cn', false],
    ['no signed-in account', undefined, 'global', false],
    ['signed out after boot', { realm: 'global' }, 'global', false, [signedOut]],
  ]) {
    const page = analyticsPage(auth, frames);
    for (let n = 0; n < 40; n++) await Promise.resolve();
    page.tapdb.init({ appId: 'fixture-app', serverUrl: COLLECTOR[renderer], send_method: 'ajax', textContent: 'form',
      isInitDeviceLogin: true, autoTrack: { pageShow: false, pageHide: false } });
    page.tapdb.optInTracking();
    page.tapdb.setUser('fixture-member');
    page.tapdb.track('fixture_event');
    page.beacon(COLLECTOR[renderer]);
    page.pixel(COLLECTOR[renderer]);
    const toCollector = page.sent.filter(([, url]) => String(url).startsWith(new URL(COLLECTOR[renderer]).origin));
    if (leaves) {
      assert.ok(toCollector.some(([kind]) => kind === 'xhr'), `${label}: the SDK reports through XHR`);
      assert.ok(toCollector.some(([kind]) => kind === 'beacon') && toCollector.some(([kind]) => kind === 'img'), label);
    } else {
      assert.deepEqual(toCollector, [], `${label}: nothing reaches the other region's collector`);
    }
    page.beacon('https://example.invalid/collect');
    assert.deepEqual(page.sent.at(-1), ['beacon', 'https://example.invalid/collect'], label);
  }
});

test('typed Host errors reach the renderer as [CODE] message; other failures as before', async () => {
  let reply;
  const b = browser(() => reply());
  const answer = (status, body) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const running = '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.';
  reply = answer(409, { error: 'PRECONDITION_FAILED', message: running });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'PRECONDITION_FAILED', message: running });
  reply = answer(409, { error: 'NOT_FOUND', message: 'Source task is unavailable' });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'NOT_FOUND', message: '[NOT_FOUND] Source task is unavailable' });
  reply = answer(409, { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Quit that app, then restart the Host.' });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'PRECONDITION_FAILED',
    message: '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.' });
  for (const [status, body] of [[409, { error: 'owner_runtime_unavailable' }], [500, { error: 'internal_error', message: 'Unexpected error' }],
    [502, 'Bad gateway'], [409, { error: 'PRECONDITION_FAILED' }]]) {
    reply = answer(status, body);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    await assert.rejects(b.api.localDb.sessions.list(), { code: `HTTP_${status}`, message: text });
  }
});

test('shortcut changes reach the Host as single operations, never as the page mirror', async () => {
  const combo = { code: 'KeyJ', meta: true, ctrl: false, alt: false, shift: false };
  const boot = { appShortcuts: { overrides: { 'rename-task': { ...combo, alt: true } }, platform: 'darwin' } };
  const b = browser(() => ({ overrides: {}, platform: 'darwin' }), `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  await b.api.appShortcuts.setOverride('toggle-sidebar', combo);
  await b.api.appShortcuts.clearOverride('toggle-sidebar');
  await b.api.appShortcuts.resetAll();
  assert.deepEqual(b.calls.map(call => [call.url, call.body]), [
    ['/api/settings/shortcuts/set', { op: 'set', id: 'toggle-sidebar', combo }],
    ['/api/settings/shortcuts/set', { op: 'clear', id: 'toggle-sidebar' }],
    ['/api/settings/shortcuts/set', { op: 'reset' }],
  ]);
});

test('sidebar changes reach the Host as single operations, never as the page mirror', async () => {
  const saved = { pinnedOrder: ['local:/p'], hiddenProjectKeys: ['local:/a'], hiddenMainViewGhostIds: ['g'] };
  const boot = { auth: { ownerId: 'owner-1' }, sidebar: { pinnedOrder: ['local:/stale'], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] } };
  const b = browser(() => saved, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const stamp = b.api.sidebarSettings.loadSnapshot();
  const mutation = { kind: 'reorder', baseOrder: ['local:/stale'], order: ['local:/p'] };
  assert.deepEqual(Array.from(await b.api.sidebarSettings.mutatePinnedOrder(mutation, stamp)), saved.pinnedOrder);
  assert.equal(await b.api.sidebarSettings.setProjectHidden('/a', true, stamp), true);
  assert.deepEqual(Array.from(await b.api.sidebarSettings.setMainViewHidden('g', true, stamp)), saved.hiddenMainViewGhostIds);
  assert.deepEqual(b.calls.map(call => [call.url, call.body.value]), [
    ['/api/settings/sidebar/set', { op: 'pinnedOrder', mutation, dataOwnerId: 'owner-1' }],
    ['/api/settings/sidebar/set', { op: 'projectHidden', projectKey: '/a', hidden: true, dataOwnerId: 'owner-1' }],
    ['/api/settings/sidebar/set', { op: 'mainViewHidden', ghostId: 'g', hidden: true, dataOwnerId: 'owner-1' }],
  ]);
  assert.deepEqual(Array.from(b.api.sidebarSettings.loadSnapshot().hiddenProjectKeys), saved.hiddenProjectKeys);
});

test('interaction_dismissed events forward string withdrawalReason to browser subscribers without decision', async () => {
  const frames = [
    {
      seq: 1,
      type: 'interaction_dismissed',
      sessionId: 'task',
      requestId: 'ask-1',
      reason: 'question_withdrawn',
      withdrawalReason: '已从日志确认',
      decision: { kind: 'ask_user_question', answers: { q1: 'private-draft' } },
    },
    {
      seq: 2,
      type: 'interaction_dismissed',
      sessionId: 'task',
      requestId: 'ask-empty',
      reason: 'question_withdrawn',
      withdrawalReason: '',
    },
    {
      seq: 3,
      type: 'interaction_dismissed',
      sessionId: 'task',
      requestId: 'ask-nonstring',
      reason: 'question_withdrawn',
      withdrawalReason: 123,
    },
  ];
  const b = browser(() => ({}), source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  } })));
  const dismissed = [];
  const agentEvents = [];
  b.api.maker.onEvent(event => agentEvents.push(event));
  b.api.maker.onInteractionDismissed(payload => dismissed.push(payload));
  for (let n = 0; n < 40; n++) await Promise.resolve();
  b.close();
  assert.deepEqual(agentEvents, []);
  assert.deepEqual(JSON.parse(JSON.stringify(dismissed)), [
    { sessionId: 'task', requestId: 'ask-1', reason: 'question_withdrawn', withdrawalReason: '已从日志确认' },
    { sessionId: 'task', requestId: 'ask-empty', reason: 'question_withdrawn', withdrawalReason: '' },
    { sessionId: 'task', requestId: 'ask-nonstring', reason: 'question_withdrawn' },
  ]);
});

test('synchronous preload reads stay synchronous when the Host has no value for them', () => {
  const b = browser();
  for (const read of [b.api.voiceInput.getHistory, b.api.voiceInput.getHistoryForRefinement]) {
    assert.deepEqual(Array.from(read().slice(0, 1)), []);
  }
  assert.equal(b.api.authGetOrgSplashSync(), null);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

function accountPage(respond, { ownerId = 'owner-a', generation = 1, bootVoice, onAuthState, legacyStream = false } = {}) {
  const signedIn = (id, ownerGeneration) => ({ authenticated: true, isAuthenticated: true, user: { id }, dataOwnerId: id, ownerGeneration, realm: 'global' });
  const boot = { auth: { user: { id: ownerId }, ownerId, realm: 'global' }, sidebar: { pinnedOrder: ['pin-a'], hiddenProjectKeys: ['hidden-a'], hiddenMainViewGhostIds: ['view-a'] }, voiceInput: bootVoice };
  let stream;
  let seq = 0;
  let recovery = 'initial';
  let state = signedIn(ownerId, generation);
  const push = frame => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
  const b = browser((url, body) => {
    if (url === '/api/ghosts') return [];
    if (url === '/api/auth/state') return onAuthState?.() ?? state;
    return respond(url, body);
  }, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`, () => new Response(new ReadableStream({ start(controller) {
    stream = controller;
    if (legacyStream) return;
    for (const phase of ['start', 'ready']) push({ type: 'host_stream', phase, runtime: 'fixture', seq, reason: recovery });
  } }), { headers: legacyStream ? {} : { 'x-cindy-event-protocol': '2' } }));
  cleanups.push(() => { try { stream?.close(); } catch {} });
  const settle = async () => { for (let n = 0; n < 80; n++) await Promise.resolve(); };
  return { ...b, settle,
    sidebar: () => JSON.parse(JSON.stringify(b.api.sidebarSettings.loadSnapshot())),
    commit: (id, ownerGeneration) => {
      state = id ? signedIn(id, ownerGeneration)
        : { authenticated: false, isAuthenticated: false, user: null, dataOwnerId: null, ownerGeneration, realm: 'global' };
    },
    announce: () => push({ seq: ++seq, type: 'auth_changed', ...state }),
    sidebarEvent: value => push({ seq: ++seq, type: 'settings_changed', domain: 'sidebar', value }),
    reconnect: async (reason = 'initial') => {
      recovery = reason;
      if (reason !== null) seq = 0;
      b.api.hostConnection.retry();
      for (let n = 0; n < 5; n++) { await new Promise(resolve => setTimeout(resolve, 0)); await settle(); }
    },
    async switchTo(id, ownerGeneration) {
      this.commit(id, ownerGeneration);
      this.announce();
      await settle();
    } };
}
const sidebarOf = name => ({ pinnedOrder: [`pin-${name}`], hiddenProjectKeys: [`hidden-${name}`], hiddenMainViewGhostIds: [`view-${name}`] });
const snapshotOf = (dataOwnerId, ownerGeneration, value) => ({ dataOwnerId, ownerGeneration, pinnedOrderIsAuthoritative: true, ...value });
const noSidebar = { pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };

test('the page stamps account data with the generation reported by the Host', async () => {
  const page = accountPage(() => null, { generation: 4 });
  const pushed = [];
  page.api.sidebarSettings.onHiddenProjectKeysChanged((keys, stamp) => pushed.push([Array.from(keys), { ...stamp }]));
  page.sidebar();
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 4, sidebarOf('a')));
  assert.deepEqual(pushed, [[['hidden-a'], { dataOwnerId: 'owner-a', ownerGeneration: 4 }]]);
  assert.equal(page.api.maker.claimLegacyModelVisibilityOwner().ownerGeneration, 4);
});

test('an account switch drops the previous sidebar and loads the new account', async () => {
  const page = accountPage(url => url === '/api/profile' ? { sidebar: sidebarOf('b') } : null);
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('a')));
  assert.equal(page.api.maker.claimLegacyModelVisibilityOwner().dataOwnerId, 'owner-a');
  const pushed = [];
  page.api.sidebarSettings.onPinnedOrderChanged((order, stamp) => pushed.push([Array.from(order), { ...stamp }]));
  await page.switchTo('owner-b', 2);
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
  assert.deepEqual(pushed.at(-1), [['pin-b'], { dataOwnerId: 'owner-b', ownerGeneration: 2 }]);
  assert.ok(pushed.every(([order]) => !order.includes('pin-a')));
  const { dataOwnerId, ownerGeneration } = page.api.maker.claimLegacyModelVisibilityOwner();
  assert.deepEqual([dataOwnerId, ownerGeneration], ['owner-b', 2]);
  await page.switchTo(null, 3);
  assert.deepEqual(page.sidebar(), snapshotOf(null, 3, noSidebar));
});

test('an older Host answer without sidebar settings leaves the new account empty', async () => {
  for (const answer of [() => null, () => ({}), () => ({ sidebar: null }), () => new Response('', { status: 404 })]) {
    const page = accountPage(url => url === '/api/profile' ? answer() : null);
    await page.settle();
    await page.switchTo('owner-b', 2);
    assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, noSidebar));
  }
});

test('late answers for a previous account never reach the current one', async () => {
  const profiles = [];
  const save = Promise.withResolvers();
  const page = accountPage(url => {
    if (url === '/api/settings/sidebar/set') return save.promise;
    if (url !== '/api/profile') return null;
    const read = Promise.withResolvers();
    profiles.push(read);
    return read.promise;
  });
  await page.settle();
  const pending = page.api.sidebarSettings.setProjectHidden('hidden-a', true);
  const rejected = assert.rejects(pending, /another account/);
  await page.switchTo('owner-b', 2);
  await page.switchTo('owner-c', 3);
  assert.equal(profiles.length, 2);
  profiles[1].resolve({ sidebar: sidebarOf('c') });
  await page.settle();
  profiles[0].resolve({ sidebar: sidebarOf('b') });
  save.resolve(sidebarOf('a'));
  await rejected;
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-c', 3, sidebarOf('c')));
});

const voiceOf = name => ({ settings: { dictionaryEntries: [{ id: name, text: `term-${name}` }] }, history: [{ id: name, text: `said-${name}` }] });
const termsOf = page => Array.from(page.api.voiceInput.getDataSnapshot().settings.dictionaryEntries, entry => entry.text);

test('a sidebar event queued before an account switch never reaches the new account', async () => {
  let raced = false;
  const page = accountPage(url => url === '/api/profile' ? { sidebar: sidebarOf('b') } : null, { onAuthState: () => {
    if (raced) return;
    raced = true;
    page.sidebarEvent(sidebarOf('a'));
    page.commit('owner-b', 2);
    page.announce();
  } });
  const pushed = [];
  page.api.sidebarSettings.onHiddenProjectKeysChanged((keys, stamp) => pushed.push([Array.from(keys), stamp.dataOwnerId]));
  await page.settle();
  await page.settle();
  assert.equal(raced, true);
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
  assert.ok(pushed.length > 0);
  assert.ok(pushed.every(([keys, owner]) => owner !== 'owner-b' || !keys.includes('hidden-a')));
});

test('sidebar changes for the same account all arrive through a fresh read', async () => {
  let stored = sidebarOf('one');
  const reads = [];
  const page = accountPage(url => {
    if (url !== '/api/profile') return null;
    const read = Promise.withResolvers();
    reads.push({ finish: () => read.resolve({ sidebar: answer }) });
    const answer = stored;
    return read.promise;
  });
  await page.settle();
  const views = [];
  page.api.sidebarSettings.onHiddenMainViewGhostIdsChanged(ids => views.push(Array.from(ids)));
  page.sidebarEvent(sidebarOf('untrusted'));
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('a')));
  stored = sidebarOf('two');
  page.sidebarEvent(sidebarOf('untrusted'));
  await page.settle();
  assert.equal(reads.length, 1);
  reads[0].finish();
  await page.settle();
  assert.equal(reads.length, 2);
  reads[1].finish();
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('two')));
  assert.deepEqual(views, [['view-two']]);
});

test('a local save is not overwritten by a sidebar read that started before it', async () => {
  const reads = [];
  const page = accountPage(url => {
    if (url === '/api/settings/sidebar/set') return sidebarOf('saved');
    if (url !== '/api/profile') return null;
    const read = Promise.withResolvers();
    reads.push(read);
    return read.promise;
  });
  await page.settle();
  page.sidebarEvent(sidebarOf('untrusted'));
  await page.settle();
  await page.api.sidebarSettings.setProjectHidden('hidden-saved', true);
  reads[0].resolve({ sidebar: sidebarOf('old') });
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('saved')));
  reads[1].resolve({ sidebar: sidebarOf('saved') });
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('saved')));
});

test('account data is adopted only while the Host still reports the same generation', async () => {
  let next = null;
  const page = accountPage(url => {
    if (url !== '/api/profile') return null;
    if (next) page.commit(...next);
    return { sidebar: sidebarOf('later'), voiceInput: voiceOf('later') };
  });
  await page.settle();
  for (const later of [['owner-b', 2], ['owner-a', 3]]) {
    next = later;
    page.sidebarEvent(sidebarOf('untrusted'));
    await page.settle();
    assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('a')));
  }
  next = null;
  page.announce();
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 3, sidebarOf('later')));
});

test('an account switch clears the voice dictionary at once and loads the new one', async () => {
  const read = Promise.withResolvers();
  const page = accountPage(url => url === '/api/profile' ? read.promise : null, { bootVoice: voiceOf('a') });
  await page.settle();
  assert.deepEqual(termsOf(page), ['term-a']);
  const seen = [];
  const pushed = [];
  page.api.onAuthStateChange(state => {
    if (state.dataOwnerId === 'owner-b') assert.throws(() => termsOf(page), /not loaded/);
    seen.push(state.dataOwnerId);
  });
  page.api.voiceInput.onDataChanged(value => pushed.push(JSON.parse(JSON.stringify(value))));
  await page.switchTo('owner-b', 2);
  assert.deepEqual(seen, ['owner-b']);
  assert.throws(() => termsOf(page), /not loaded/);
  read.resolve({ sidebar: sidebarOf('b'), voiceInput: voiceOf('b') });
  await page.settle();
  assert.deepEqual(termsOf(page), ['term-b']);
  assert.deepEqual(pushed, [{ settings: voiceOf('b').settings, history: [] }]);
  await page.switchTo(null, 3);
  assert.throws(() => termsOf(page), /not loaded/);
});

test('a failed or stuck account read recovers on the next connection', async () => {
  for (const broken of [() => new Response('{"error":"owner_runtime_unavailable"}', { status: 409 }), () => new Promise(() => {})]) {
    let failing = true;
    const page = accountPage(url => {
      if (url !== '/api/profile') return null;
      return failing ? broken() : { sidebar: sidebarOf('b'), voiceInput: voiceOf('b') };
    }, { bootVoice: voiceOf('a') });
    await page.settle();
    await page.switchTo('owner-b', 2);
    assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, noSidebar));
    failing = false;
    await page.reconnect();
    assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
    assert.deepEqual(termsOf(page), ['term-b']);
  }
});

const failuresOf = page => JSON.parse(JSON.stringify(page.window.__cindyRpcFailures ?? []));

test('a failed account read is registered with a fixed stage and an allowlisted code only', async () => {
  const secret = 'private-detail';
  const broken = [
    [() => new Response(`${secret} /fixtures/${secret} http://${secret}.test`, { status: 500 }), 'HTTP_500'],
    [() => new Response(`{"error":"owner_runtime_unavailable","message":"${secret}"}`, { status: 409 }), 'HTTP_409'],
    [() => new Response(`{"error":"owner_runtime_unavailable","reason":"HOST_PROFILE_IN_USE_BY_DESKTOP","message":"${secret}"}`, { status: 409 }), 'PRECONDITION_FAILED'],
    [() => new Response(`{"error":"PRIVATE_DETAIL","message":"${secret}"}`, { status: 500 }), 'REQUEST_FAILED'],
    [() => new Response(secret), 'INVALID_JSON'],
    [() => { throw new TypeError(`fetch ${secret} failed`); }, 'REQUEST_FAILED'],
    [() => { throw Object.assign(new Error(secret), { name: secret, code: `HTTP_500 ${secret}` }); }, 'REQUEST_FAILED'],
    [() => { throw Object.assign(new Error(secret), { code: ['HTTP_500'] }); }, 'REQUEST_FAILED'],
    [() => { throw Object.assign(new Error(secret), { code: { detail: secret, toString: () => 'HTTP_500' } }); }, 'REQUEST_FAILED'],
  ];
  for (const stage of ['profile', 'confirm']) {
    for (const [answer, code] of broken) {
      let failing = false;
      const page = accountPage(url => {
        if (url !== '/api/profile') return null;
        return failing && stage === 'profile' ? answer() : { sidebar: sidebarOf('b') };
      }, { onAuthState: () => failing && stage === 'confirm' ? answer() : undefined });
      await page.settle();
      failing = true;
      await page.switchTo('owner-b', 2);
      assert.deepEqual(failuresOf(page), [{ path: `ownerData.${stage}`, error: code }]);
      assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, noSidebar));
      assert.equal(page.window.__cindyErrors.length, 0);
      assert.equal(page.window.__cindyBoot.auth.ownerId, 'owner-b');
      failing = false;
      page.sidebarEvent(null);
      await page.settle();
      assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
    }
  }
});

test('repeated account read failures are registered once until the read recovers or the account changes', async () => {
  let status = 500;
  let reads = 0;
  const page = accountPage(url => {
    if (url !== '/api/profile') return null;
    reads++;
    return status === 200 ? { sidebar: sidebarOf('b') } : new Response('', { status });
  });
  await page.settle();
  const failWith = async (next, times) => {
    status = next;
    for (let n = 0; n < times; n++) { page.sidebarEvent(null); await page.settle(); }
  };
  const codes = () => failuresOf(page).map(entry => entry.error);
  await page.switchTo('owner-b', 2);
  await failWith(500, 5);
  assert.equal(reads, 6);
  assert.deepEqual(codes(), ['HTTP_500']);
  await failWith(503, 3);
  await failWith(500, 3);
  assert.deepEqual(codes(), ['HTTP_500', 'HTTP_503']);
  await failWith(200, 1);
  await failWith(500, 2);
  assert.deepEqual(codes(), ['HTTP_500', 'HTTP_503', 'HTTP_500']);
  await page.switchTo('owner-c', 3);
  await failWith(500, 2);
  assert.deepEqual(codes(), ['HTTP_500', 'HTTP_503', 'HTTP_500', 'HTTP_500']);
});

test('a late failure for a previous account is dropped without touching the current one', async () => {
  for (const stage of ['profile', 'confirm']) {
    const late = Promise.withResolvers();
    let held = false;
    let switched = false;
    const hold = () => { held = true; return late.promise; };
    const page = accountPage(url => {
      if (url !== '/api/profile') return null;
      return stage === 'profile' && !held ? hold() : { sidebar: sidebarOf('c') };
    }, { onAuthState: () => switched && stage === 'confirm' && !held ? hold() : undefined });
    await page.settle();
    switched = true;
    await page.switchTo('owner-b', 2);
    assert.equal(held, true);
    await page.switchTo('owner-c', 3);
    late.resolve(new Response('private-detail', { status: 500 }));
    await page.settle();
    assert.deepEqual(failuresOf(page), []);
    assert.deepEqual(page.sidebar(), snapshotOf('owner-c', 3, sidebarOf('c')));
  }
});

test('repeated failures to apply account data are registered once until one is applied', async () => {
  const unusable = { ...sidebarOf('b'), pinnedOrder: { length: Number.MAX_SAFE_INTEGER } };
  let sidebar = unusable;
  let reads = 0;
  const page = accountPage(url => {
    if (url !== '/api/profile') return null;
    reads++;
    return { sidebar };
  });
  await page.settle();
  const readAgain = async (next, times) => {
    sidebar = next;
    for (let n = 0; n < times; n++) { page.sidebarEvent(null); await page.settle(); }
  };
  const applyFailure = { path: 'ownerData.apply', error: 'REQUEST_FAILED' };
  await page.switchTo('owner-b', 2);
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, noSidebar));
  await readAgain(unusable, 4);
  assert.equal(reads, 5);
  assert.deepEqual(failuresOf(page), [applyFailure]);
  sidebar = sidebarOf('b');
  page.announce();
  await page.settle();
  assert.equal(reads, 6);
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
  await readAgain({ ...sidebarOf('malformed'), hiddenMainViewGhostIds: 'not-an-array' }, 2);
  assert.deepEqual(failuresOf(page), [applyFailure, applyFailure]);
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
});

test('a reconnect that lost Host events reads the same account again', async () => {
  for (const reason of ['history-lost', 'restarted', 'invalid-cursor', 'initial']) {
    let reads = 0;
    const page = accountPage(url => {
      if (url !== '/api/profile') return null;
      reads++;
      return { sidebar: sidebarOf('new') };
    });
    await page.settle();
    assert.equal(reads, 0);
    await page.reconnect(reason);
    assert.equal(reads, 1, reason);
    assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('new')));
    await page.reconnect(null);
    assert.equal(reads, 1, reason);
  }
});

test('reconnects without a known loss or a confirmed account read nothing', async () => {
  for (const [options, prepare, reason] of [
    [{}, () => {}, null],
    [{ legacyStream: true }, () => {}, 'initial'],
    [{}, page => page.commit(null, 1), 'restarted'],
    [{ generation: undefined, onAuthState: () => ({ authenticated: true, user: { id: 'owner-a' }, dataOwnerId: 'owner-a', realm: 'global' }) }, () => {}, 'restarted'],
  ]) {
    let reads = 0;
    const page = accountPage(url => {
      if (url === '/api/profile') reads++;
      return url === '/api/profile' ? { sidebar: sidebarOf('new') } : null;
    }, options);
    await page.settle();
    prepare(page);
    for (let n = 0; n < 3; n++) await page.reconnect(reason);
    assert.equal(page.window.__cindyBoot.auth.ownerId === null, reason === 'restarted' && !options.onAuthState);
    assert.equal(reads, 0);
  }
});

test('a recovery read yields to a newer account and to newer events', async () => {
  const reads = [];
  const page = accountPage(url => {
    if (url !== '/api/profile') return null;
    const read = Promise.withResolvers();
    reads.push(read);
    return read.promise;
  });
  await page.settle();
  await page.reconnect('restarted');
  assert.equal(reads.length, 1);
  page.sidebarEvent(null);
  await page.settle();
  reads[0].resolve({ sidebar: sidebarOf('early') });
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('a')));
  assert.equal(reads.length, 2);
  reads[1].resolve({ sidebar: sidebarOf('current') });
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-a', 1, sidebarOf('current')));
  await page.reconnect('history-lost');
  assert.equal(reads.length, 3);
  page.commit('owner-b', 2);
  await page.reconnect('history-lost');
  assert.equal(reads.length, 4);
  reads[3].resolve({ sidebar: sidebarOf('b') });
  await page.settle();
  reads[2].resolve({ sidebar: sidebarOf('late') });
  await page.settle();
  assert.deepEqual(page.sidebar(), snapshotOf('owner-b', 2, sidebarOf('b')));
  assert.equal(reads.length, 4);
});
