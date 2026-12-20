import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, HOST_IPC_FOCUS_HEADER, HOST_INSTANCE_HEADER, findHostIpcEntry, hostIpcFingerprint, hostIpcPath, matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.ts';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.ts';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostServer } from '../server.mjs';
import { createHostGhostsIpcService, type HostGhostsIpcServiceDeps } from '../plugins/ghosts-ipc-service.ts';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const focus = 'ghosts:session-focused';
const prompts = 'ghosts:ui-prompts';
const models = 'ghosts:models:list';
const ownerId = 'fixture-owner';
type Runtime = NonNullable<ReturnType<HostGhostsIpcServiceDeps['getPlugins']>>;

function latch(t: TestContext) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  return {
    started: started.promise, release: release.resolve,
    async pause() { started.resolve(); await release.promise; },
  };
}

async function fixture(context: TestContext, roster?: () => InstalledGhost[]) {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4b6-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const owner = getActiveDataOwnerPushStamp();
  let generation = 0;
  let held = false;
  const published: string[] = [];
  const statuses: Array<{ status: number; code?: string }> = [];
  let discovery: (() => Promise<void>) | undefined;
  let reply: (() => Promise<void>) | undefined;
  let cancelled = Promise.withResolvers<void>();
  let drained = Promise.withResolvers<void>();
  let pausedFocus: unknown;
  let pauseReport: ((session: unknown, committing: boolean) => Promise<void>) | undefined;
  let pauseResolve: (() => Promise<void>) | undefined;
  let legacyHost = false;
  const receivedFocus: unknown[] = [];
  const assertWritable = () => { if (held) throw holdError('Fixture profile hold'); };

  const client = { drizzle: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      const pause = pauseResolve;
      pauseResolve = undefined;
      await pause?.();
      return [{ orcaRole: null }];
    } }) }) }),
  } } as unknown as DbClient;
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));

  const runtime = {
    ownerId,
    current: () => true,
    assertPluginAvailable() {},
    captureManagementMutation() {
      assertWritable();
      const admitted = generation;
      return () => { if (generation !== admitted) throw holdError('Fixture hold changed'); };
    },
    appContext: () => ({ ok: true, context: { locale: 'en' } }),
    availableGhostsReadOnly: () => roster?.() ?? [{
      enabled: true,
      approval: { state: 'approved', revision: 1, sha256: 'a'.repeat(64) },
      approvedControlPoints: ['will-start-task'],
      manifest: {
        id: 'helper', name: 'Helper', version: '1.2.3', schemaVersion: 3,
        tools: [{ name: 'ping' }],
        subscribe: { hooks: ['will-start-task'] }, models: { types: ['route'] },
        mcpApps: { ui: { resources: [{ uri: 'ui://helper/main', file: 'ui.html' }],
          tools: { ping: { resourceUri: 'ui://helper/main' } } } },
      },
    }],
    readPublishedModels: (id: string) => roster
      ? createGhostKvStore({ getRootDir: () => ownerScopedUserDataPath('ghost-published-models'),
        log: { warn() {} } }).read(id)
      : { models: [{ id: 'owner-model', name: 'Owner model', target: { type: 'route' } }] },
    taskPlugins: {
      async isGhostEligibleSession() { return { outcome: 'eligible' as const }; },
      getGhostSubscriptionGateway: () => ({
        async preparePublish() {
          const pause = discovery;
          discovery = undefined;
          await pause?.();
          return (event: string, value: { sessionId: string }) => {
            assert.equal(event, 'did-session-switched');
            published.push(value.sessionId);
          };
        },
      }),
    },
  } as unknown as Runtime;
  const service = createHostGhostsIpcService({
    getPlugins: () => runtime,
    getMaker: () => null,
    getOwnerId: () => ownerId,
    getProvisionIdentity: () => null,
    getBuiltinGhostsDir: () => path.join(profileDir, 'builtins'),
    getAuxiliaryModelLabel: () => null,
    assertWritable,
    isOwnerCurrent: stamp => matchesHostIpcOwnerStamp(stamp, getActiveDataOwnerPushStamp()),
    isOwnerBoundaryPending: () => false,
    async validateTaskConfig() {},
    publishPush() {},
  });
  t.after(() => service.dispose());
  const assembly = testAssemblyContext({ profileDir, runtime: { owner: ownerId }, getGhostsIpcService: () => service, assertWritable });
  const route = createSkillhubHostIpcRoute({
    instanceId: 'fixture-host', entries: HOST_IPC_FAMILIES.ghosts,
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly).ghosts!,
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    captureReplyScope: createHostReplyScopes(assembly),
  });
  const token = 'fixture-bearer';
  const server = createHostServer({
    token, instanceId: 'fixture-host', isOwnerReady: () => true, probe: () => ({}),
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    ipcRoute: {
      ...route,
      manifest() {
        const manifest = route.manifest();
        return legacyHost ? { ...manifest, focusConfirmation: undefined } : manifest;
      },
      async handle(request: Parameters<typeof route.handle>[0]) {
        const onCancel = () => cancelled.resolve();
        const isFocus = request.channel === focus;
        const session = isFocus ? request.body?.args?.[0] : undefined;
        const paused = isFocus && session === pausedFocus;
        const committing = String(request.headers[HOST_IPC_FOCUS_HEADER] ?? '').includes(':');
        if (isFocus && !committing) receivedFocus.push(session);
        if (paused) request.signal?.addEventListener('abort', onCancel, { once: true });
        try {
          const result = await route.handle(request);
          const pause = reply;
          reply = undefined;
          await pause?.();
          return result;
        } finally {
          request.signal?.removeEventListener('abort', onCancel);
          if (paused) drained.resolve();
        }
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const proxy = createHostIpcProxy({
    token, instanceId: 'fixture-host', baseUrl,
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
    async fetch(input, init) {
      if (decodeURIComponent(String(input)).endsWith('/' + focus)) {
        const header = new Headers(init?.headers).get(HOST_IPC_FOCUS_HEADER);
        await pauseReport?.(JSON.parse(String(init?.body)).args[0], header?.includes(':') === true);
      }
      const response = await fetch(input, init);
      if (String(input).includes('/api/ipc/')) {
        const { error } = await response.clone().json();
        statuses.push({ status: response.status, code: error?.code });
      }
      return response;
    },
  });
  return {
    published, statuses, profileDir, proxy, receivedFocus,
    useLegacyHost() { legacyHost = true; },
    pauseReport(focus: unknown, committing = false) {
      const gate = latch(t);
      pauseReport = (session, isCommit) => session === focus && committing === isCommit ? gate.pause() : Promise.resolve();
      return gate;
    },
    pauseResolve() {
      const gate = latch(t);
      pauseResolve = gate.pause;
      return gate;
    },
    async focusRequest(sessionId: string | null, header: string, document = 'direct-document') {
      const response = await fetch(baseUrl + hostIpcPath(focus), {
        method: 'POST',
        headers: {
          'content-type': 'application/json', authorization: 'Bearer ' + token,
          [HOST_INSTANCE_HEADER]: 'fixture-host',
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(findHostIpcEntry(focus)!),
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
          [HOST_IPC_FOCUS_HEADER]: header,
        },
        body: JSON.stringify({ args: [sessionId], owner }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    },
    invoke(channel: string, args: unknown[] = [], signal = new AbortController().signal) {
      return proxy.invoke(findHostIpcEntry(channel)!, args, { id: 'fixture-document', signal });
    },
    pauseDiscovery(session = 'task') {
      pausedFocus = session;
      const gate = latch(t);
      discovery = gate.pause;
      cancelled = Promise.withResolvers<void>();
      drained = Promise.withResolvers<void>();
      return { ...gate, cancelled: cancelled.promise, drained: drained.promise };
    },
    pauseReply() {
      const gate = latch(t);
      reply = gate.pause;
      return gate;
    },
    hold(value: boolean) { held = value; generation++; },
    switchOwner() { configureHostOwner({ userDataDir: profileDir, ownerId: 'different-fixture-owner' }); },
    refreshOwnerGeneration() { configureHostOwner({ userDataDir: profileDir, ownerId }); },
    replaceDb() { setCurrentDbClient(client, ownerId); },
  };
}

test('focus waits for deduplicated delivery and null allows a later return', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await f.invoke(focus, ['task']);
  assert.deepEqual(f.published, ['task']);
  await f.invoke(focus, ['task']);
  await f.invoke(focus, [null]);
  assert.deepEqual(f.published, ['task']);
  await f.invoke(focus, ['task']);
  assert.deepEqual(f.published, ['task', 'task']);
});

test('closing the document during focus discovery cancels delivery and permits a fresh report', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseDiscovery();
  const controller = new AbortController();
  const result = f.invoke(focus, ['task'], controller.signal).catch(() => undefined);
  await gate.started;
  controller.abort();
  await gate.cancelled;
  gate.release();
  await gate.drained;
  await result;
  assert.deepEqual(f.published, []);
  await f.invoke(focus, ['task']);
  assert.deepEqual(f.published, ['task']);
});

function windowFocus(proxy: ReturnType<typeof createHostIpcProxy>) {
  type RegisterEvent = NonNullable<Parameters<typeof registerHostIpcProxies>[0]['ipcMain']['on']>;
  type Listener = Parameters<RegisterEvent>[1];
  type Event = Parameters<Listener>[0];
  const sender = new EventEmitter() as unknown as Event['sender'];
  let listener!: Listener;
  let request!: { documentId: string; signal: AbortSignal; done: Promise<void> };
  registerHostIpcProxies({
    entries: [findHostIpcEntry(focus)!],
    ipcMain: { handle() {}, removeHandler() {}, on(_channel, handler) { listener = handler; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} },
    proxy: {
      ...proxy,
      captureEvent(entry, args, document) {
        const send = proxy.captureEvent(entry, args, document);
        const done = Promise.withResolvers<void>();
        request = { documentId: document!.id, signal: document!.signal, done: done.promise };
        return async () => { try { await send(); } finally { done.resolve(); } };
      },
    },
  });
  return {
    report(value: string | null) {
      listener({ sender } as Event, value);
      return request;
    },
    destroy() {
      const previous = request;
      (sender as unknown as EventEmitter).emit('destroyed');
      return request !== previous ? request.done : undefined;
    },
  };
}

for (const next of [[null], ['task-b'], ['task-b', null]] as const) {
  test('window declines old focus before Host receives ' + next.map(String).join(' → '), { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const window = windowFocus(f.proxy);
    const gate = f.pauseDiscovery('task-a');
    const a = window.report('task-a');
    await gate.started;
    const final = next.at(-1)!;
    const blocked = f.pauseReport(final);
    const reports = next.map(value => window.report(value));
    gate.release();
    await Promise.all([a.done, blocked.started]);
    assert.deepEqual(f.receivedFocus, ['task-a']);
    assert.deepEqual(f.published, []);
    blocked.release();
    await Promise.all(reports.map(request => request.done));
    assert.deepEqual(f.receivedFocus, ['task-a', final]);
    assert.deepEqual(f.published, final === null ? [] : [final]);
  });
}

test('a later focus waits behind a confirmed focus', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const window = windowFocus(f.proxy);
  const commit = f.pauseReport('task-a', true);
  const a = window.report('task-a');
  await commit.started;
  const b = window.report('task-b');
  commit.release();
  await Promise.all([a.done, b.done]);
  assert.deepEqual(f.published, ['task-a', 'task-b']);
});

test('a destroyed window cannot confirm a prepared focus', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const window = windowFocus(f.proxy);
  const reply = f.pauseReply();
  const a = window.report('task-a');
  await reply.started;
  const reset = window.destroy();
  reply.release();
  await Promise.all([a.done, reset]);
  assert.deepEqual(f.published, []);
  assert.deepEqual(f.receivedFocus, ['task-a', null]);
});

test('a window can release focus during hold without changing another window', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const closing = windowFocus(f.proxy);
  const live = windowFocus(f.proxy);
  const closedFocus = closing.report('task-a');
  await closedFocus.done;
  const liveFocus = live.report('task-b');
  await liveFocus.done;
  f.hold(true);
  const reset = closing.destroy();
  assert.ok(reset);
  await reset;
  assert.deepEqual(f.statuses.at(-1), { status: 200, code: undefined });
  await assert.rejects(f.invoke(focus, [null]), { code: 'PRECONDITION_FAILED' });
  f.hold(false);
  assert.equal(await f.focusRequest('task-a', '2', closedFocus.documentId), undefined);
  assert.equal(await f.focusRequest('task-b', '1', liveFocus.documentId), undefined);
  await live.report('task-b').done;
  assert.deepEqual(f.published, ['task-a', 'task-b', 'task-b']);
  await live.report('task-b').done;
  assert.deepEqual(f.published, ['task-a', 'task-b', 'task-b']);
});

test('legacy desktop reports invalidate an older Host discovery before its HTTP reply', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseDiscovery('task-a');
  const a = f.invoke(focus, ['task-a']);
  await gate.started;
  const newReply = f.pauseReply();
  const latest = f.invoke(focus, [null]);
  await newReply.started;
  gate.release();
  await a;
  assert.deepEqual(f.published, []);
  newReply.release();
  await latest;
});

test('new desktop sends a single legacy report to an older Host', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.useLegacyHost();
  const window = windowFocus(f.proxy);
  await window.report('task-a').done;
  await window.destroy();
  assert.deepEqual(f.receivedFocus, ['task-a']);
  assert.deepEqual(f.published, ['task-a']);
});

test('Host rejects a confirmed old generation when it has already accepted a newer focus', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const ticket = await f.focusRequest('task-a', '1');
  assert.equal(typeof ticket, 'string');
  const gate = f.pauseResolve();
  const old = f.focusRequest('task-a', '1:' + ticket);
  await gate.started;
  await f.focusRequest(null, '2');
  gate.release();
  await old;
  assert.deepEqual(f.published, []);
});

test('closing other documents preserves a live document’s confirmation and dedupe', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const ticket = await f.focusRequest('task-a', '1', 'live-document');
  assert.equal(typeof ticket, 'string');
  for (let index = 0; index < 128; index++) {
    const document = 'closed-document-' + index;
    await f.focusRequest('task-b', '1', document);
    await f.focusRequest(null, '2', document);
  }
  await f.focusRequest('task-a', '1:' + ticket, 'live-document');
  assert.deepEqual(f.published, ['task-a']);
  assert.equal(await f.focusRequest('task-a', '2', 'live-document'), undefined);
});

test('a reset rejects late focus despite churn and preserves another document', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const ticket = await f.focusRequest('task-a', '1');
  assert.equal(typeof ticket, 'string');
  const liveTicket = await f.focusRequest('task-b', '1', 'live-document');
  assert.equal(typeof liveTicket, 'string');
  await f.focusRequest(null, '3');
  for (let index = 0; index < 128; index++) {
    await f.focusRequest(null, '1', 'other-document-' + index);
  }
  assert.equal(await f.focusRequest('task-a', '2'), undefined);
  await f.focusRequest('task-a', '1:' + ticket);
  assert.deepEqual(f.published, []);
  await f.focusRequest('task-b', '1:' + liveTicket, 'live-document');
  assert.equal(await f.focusRequest('task-b', '2', 'live-document'), undefined);
  assert.deepEqual(f.published, ['task-b']);
  assert.equal(typeof await f.focusRequest('task-a', '4'), 'string');
});

test('a fresh report of the same focus can confirm while the old discovery is pending', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseDiscovery('task-a');
  const old = f.focusRequest('task-a', '1');
  await gate.started;
  const ticket = await f.focusRequest('task-a', '2');
  assert.equal(typeof ticket, 'string');
  await f.focusRequest('task-a', '2:' + ticket);
  gate.release();
  assert.equal(await old, undefined);
  assert.deepEqual(f.published, ['task-a']);
});

for (const boundary of ['hold', 'db', 'owner'] as const) test('focus discovery drops a report across ' + boundary,
  { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const gate = f.pauseDiscovery();
    const result = f.invoke(focus, ['task']).catch((error: { code: string }) => error);
    await gate.started;
    if (boundary === 'hold') { f.hold(true); f.hold(false); }
    if (boundary === 'db') f.replaceDb();
    if (boundary === 'owner') f.switchOwner();
    gate.release();
    await result;
    assert.deepEqual(f.published, []);
    if (boundary === 'owner') assert.deepEqual(f.statuses.at(-1), { status: 409, code: 'owner_scope_changed' });
  });

for (const channel of [prompts, models, focus]) test(channel + ' rechecks current owner immediately before HTTP write',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const gate = f.pauseReply();
    const result = assert.rejects(f.invoke(channel, channel === focus ? [null] : []), { code: 'OWNER_CHANGED' });
    await gate.started;
    f.switchOwner();
    gate.release();
    await result;
    assert.deepEqual(f.statuses.at(-1), { status: 409, code: 'owner_scope_changed' });
  });

test('entering hold after focus delivery preserves the committed acknowledgement', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseReply();
  const outcome = f.invoke(focus, ['task']).then(() => 'ok', (error: { code: string }) => error.code);
  await gate.started;
  assert.deepEqual(f.published, ['task']);
  f.hold(true);
  gate.release();
  assert.equal(await outcome, 'ok');
  assert.equal(f.statuses.at(-1)?.status, 200);
  assert.deepEqual(f.published, ['task']);
});

test('held prompt and model reads preserve the unreadable preference file', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const file = ownerScopedUserDataPath('plugin-ui-prompts.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"fixture":');
  f.hold(true);
  assert.deepEqual(await f.invoke(prompts), [{ id: 'helper', name: 'Helper', version: '1.2.3' }]);
  const picker = await f.invoke(models) as Array<{ id: string }>;
  assert.deepEqual(picker.map(model => model.id), ['owner-model']);
  await assert.rejects(f.invoke(focus, ['task']), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"fixture":');
  assert.deepEqual(f.published, []);
});


test('owner generation change after the handler still rejects a prompt reply', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseReply();
  const result = assert.rejects(f.invoke(prompts), { code: 'OWNER_CHANGED' });
  await gate.started;
  f.refreshOwnerGeneration();
  gate.release();
  await result;
  assert.deepEqual(f.statuses.at(-1), { status: 409, code: 'owner_scope_changed' });
});

test('a cold read preserves an installed approved plugin and its projections', { timeout: 10_000 }, async t => {
  let readRoster: () => InstalledGhost[];
  const f = await fixture(t, () => readRoster());
  const installer = createHostGhostManager({ userDataDir: f.profileDir, ownerId });
  t.after(() => installer.disposeNotificationIndex());
  const archive = await writeTestCindyPackage(path.join(f.profileDir, 'helper.cindy'), {
    schemaVersion: 3, id: 'helper', name: 'Helper', version: '1.2.3', kind: 'chip', entry: 'main.js',
    minCindyVersion: '0.1.122-beta', tools: [{ name: 'ping', description: 'Ping' }],
    subscribe: { hooks: ['will-start-task'] }, models: { types: ['route'] },
    mcpApps: { ui: { resources: [{ uri: 'ui://helper/main', file: 'ui.html' }],
      tools: { ping: { resourceUri: 'ui://helper/main' } } } },
  }, { 'main.js': '// fixture', 'ui.html': '<p>Fixture</p>' });
  const installed = await installer.install(archive, { namespace: null, approvedControlPoints: ['will-start-task'] });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  assert.equal(installed.ghost.approval.state, 'approved');
  assert.equal(installed.ghost.enabled, true);
  const id = installedGhostStoragePart(installed.ghost);
  const modelStore = createGhostKvStore({
    getRootDir: () => ownerScopedUserDataPath('ghost-published-models'), log: { warn() {} },
  });
  modelStore.write(id, { models: [{ id: 'owner-model', name: 'Owner model', target: { type: 'route' } }] });

  const cold = createHostGhostManager({ userDataDir: f.profileDir, ownerId });
  t.after(() => cold.disposeNotificationIndex());
  readRoster = () => cold.listReadOnly();
  const snapshot = () => Object.fromEntries(fs.readdirSync(f.profileDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(f.profileDir, file), fs.readFileSync(file)];
    }));
  const before = snapshot();
  assert.deepEqual(await f.invoke(prompts), [{ id, name: 'Helper', version: '1.2.3' }]);
  assert.deepEqual((await f.invoke(models) as Array<{ id: string }>).map(model => model.id), ['owner-model']);
  const [reopened] = readRoster();
  assert.equal(reopened?.enabled, true);
  assert.deepEqual(reopened?.approval, installed.ghost.approval);
  assert.deepEqual(snapshot(), before);
});
