import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { AgentNetSocket } from '@cindy/agent-net';
import { approveJoin, createJoinRequest, createPrivateNetwork, generateIdentity, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DeviceLinkClient, PROTOCOL_VERSION, PLUGIN_COLLECTION,
  REMOTE_RESOURCE_CHANGED_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION,
  SHARED_TASK_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY, sharedTaskGuestPeer, sharedTaskHostPeer,
} from '@cindy/device-link';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { createHeadlessPluginSandbox } from './chromium-sandbox.ts';
import { createHostPluginWindowOpens } from '../agent/wave4/pluginWindowOpensCore.ts';
import { createHostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.ts';
import { createHostPluginPickDialogs } from '../agent/wave4/pluginPickDialogsCore.ts';
import { createHostPluginWorkspaceRequests } from '../agent/wave4/pluginWorkspaceRequestsCore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { testChromiumExecutable } from '../test-support/hook-plugin-fixture.mjs';
import { mobilePageRelayScript } from '../../../desktop/src/main/cindy-brain/runtime/mobilePageRelay.ts';
import { markGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { hostMediaIngest } from '../media-store.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const clientOptions = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-capabilities'] };
const resource = id => ({ collectionId: PLUGIN_COLLECTION, kind: 'plugin', id });
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XQAAAAASUVORK5CYII=',
  'base64',
);

async function until(read, ready = Boolean) {
  const deadline = Date.now() + 6_000;
  do {
    const snapshot = await read();
    if (ready(snapshot)) return snapshot;
    await nextTurn();
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for fixture state');
}

function createInProcessSandbox(ports) {
  const partitions = new Map();
  const logic = new Map();
  const disconnected = [];
  const assertNotHeld = () => {
    const held = ports.profileHoldMessage?.();
    if (held) throw new Error(held);
  };
  const assertNotMaintenance = () => {
    if (ports.maintenanceClosed?.()) throw new Error('MAINTENANCE');
  };
  const getPartition = ghost => {
    const owner = ports.ownerKey();
    if (!ports.isCurrent(ghost, owner)) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    const id = installedGhostStoragePart(ghost);
    const key = `${owner}:${id}:${ghost.manifest.version}`;
    let entry = partitions.get(key);
    if (!entry || !entry.current()) {
      const origin = `https://${id}.cindy-ghost.invalid`;
      let retired = false;
      const current = () => !retired && ports.ownerKey() === owner && ports.isCurrent(ghost, owner);
      const handler = ports.pageHandler(ghost, origin, current);
      entry = { id, origin, current, handler, retire: () => { retired = true; } };
      partitions.set(key, entry);
    }
    return entry;
  };
  const adapter = {
    create(ghost) {
      const id = installedGhostStoragePart(ghost);
      let destroyed = false;
      let channels = [];
      let context;
      return {
        async load() {
          const partition = getPartition(ghost);
          const channelFactory = class ScopedBroadcastChannel extends BroadcastChannel {
            constructor(name) {
              super(`${partition.origin}::${name}`);
              channels.push(this);
            }
          };
          context = vm.createContext({
            BroadcastChannel: channelFactory,
            TextEncoder,
            URL,
            console,
            setTimeout,
            clearTimeout,
            cindy: {
              send: payload => ports.send(ghost, payload),
              ping: () => ports.ping ? ports.ping(ghost) : { ok: true },
            },
          });
          context.globalThis = context;
          const entryJs = await fs.readFile(path.join(ghost.dir, ghost.manifest.entry), 'utf8');
          vm.runInContext(entryJs, context);
          logic.set(id, { partition, context });
        },
        destroy() {
          if (destroyed) return;
          destroyed = true;
          for (const ch of channels) ch.close();
          channels = [];
          logic.delete(id);
        },
        onGone() {},
      };
    },
  };
  const realFetchSandbox = createHeadlessPluginSandbox({
    ...ports,
    bridgeSource: '',
  });
  return {
    adapter,
    disconnected,
    acceptGatewayDelivery: () => true,
    deliver: async () => true,
    openPage: async () => { throw new Error('UNUSED'); },
    revokeStale: async () => {
      for (const [k, p] of partitions) {
        if (!p.current()) { p.retire(); partitions.delete(k); }
      }
    },
    inFlightCount: () => 0,
    async invokeMobileRelay(ghost, operation) {
      const id = installedGhostStoragePart(ghost);
      const target = logic.get(id);
      if (!target || !target.partition.current()) {
        if (operation.op === 'disconnect') { disconnected.push({ id, pageId: operation.pageId }); return undefined; }
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      if (operation.op === 'disconnect') disconnected.push({ id, pageId: operation.pageId });
      else { assertNotHeld(); assertNotMaintenance(); }
      return vm.runInContext(mobilePageRelayScript(operation), target.context);
    },
    async fetchMobilePage(ghost, pathname, method, body, offset = 0, expectedRevision) {
      assertNotHeld();
      if (method !== 'GET') assertNotMaintenance();
      const url = new URL(pathname, 'https://plugin.invalid');
      const isFile = /^\/(?:library|media)\/[^/]/.test(url.pathname);
      if (url.origin !== 'https://plugin.invalid' || url.hash || !Number.isSafeInteger(offset) || offset < 0
        || (!isFile && !/^\/(?:kv|app-context|agent-models|media-models|gallery)$/.test(url.pathname))
        || (method !== 'GET' && !(url.pathname === '/kv' && (method === 'PUT' || method === 'POST')))) {
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      const partition = getPartition(ghost);
      const headers = {
        ...(isFile && offset > 0 ? { Range: `bytes=${offset}-` } : {}),
        ...(body !== undefined && method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
      };
      const response = await partition.handler(new Request(`${partition.origin}${url.pathname}${url.search}`, {
        method, headers, ...(body !== undefined && method !== 'GET' ? { body } : {}),
      }));
      const revision = response.headers.get('etag') ?? undefined;
      if (url.pathname.startsWith('/library/') && offset > 0 && (!expectedRevision || revision !== expectedRevision)) {
        await response.body?.cancel();
        throw new Error('PLUGIN_LIBRARY_CHANGED');
      }
      const reader = response.body?.getReader();
      const chunks = [];
      let total = 0;
      if (reader) {
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            const slice = isFile ? part.value.subarray(0, 49_152 - total) : part.value;
            total += slice.length;
            chunks.push(slice);
            if (isFile && total >= 49_152) break;
          }
        } finally { await reader.cancel().catch(() => undefined); }
      }
      let payload = Buffer.concat(chunks);
      if (url.pathname === '/gallery' && response.ok) {
        const parsed = JSON.parse(payload.toString('utf8'));
        const prefix = `${partition.origin}/media/`;
        payload = Buffer.from(JSON.stringify(parsed.map(item =>
          item.src?.startsWith(prefix) ? { ...item, src: `/media/${item.src.slice(prefix.length)}` } : item)), 'utf8');
      }
      const remaining = Number(response.headers.get('content-length'));
      return {
        status: response.status === 206 ? 200 : response.status,
        mime: response.headers.get('content-type') ?? 'application/json',
        base64: payload.toString('base64'),
        ...(revision ? { revision } : {}),
        ...(isFile && remaining > total ? { nextOffset: offset + total } : {}),
      };
    },
    async close() {
      for (const p of partitions.values()) p.retire();
      partitions.clear();
      logic.clear();
      await realFetchSandbox.close();
    },
  };
}

async function seedPlugin(profile, ownerId, { id, mainJs, panelHtml = '<h1>Panel</h1>', readme = '# Hello', extraManifest = {} }) {
  const dir = ownerScopedPath(profile, ownerId, 'cindy-brain', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.0.0', id, name: id, description: `${id} desc`,
    version: '1.0.0', entry: 'main.js',
    panel: { html: 'panel.html' },
    settingsHtml: 'settings.html',
    readme: { en: 'README.md' },
    badge: true,
    notify: true,
    confirm: true,
    pick: true,
    workspace: true,
    schedule: true,
    taskView: { html: 'panel.html', title: 'Alpha View' },
    preview: { hosts: ['example.test'] },
    library: true,
    agent: { tasks: true, observe: true },
    network: { hosts: ['api.example.test'], secrets: [{ key: 'api_key', label: 'API Key', inject: { host: 'api.example.test', header: 'Authorization', format: 'Bearer {{value}}' } }] },
    mobile: { panel: 'panel.html', channels: [`${id}-bus`] },
    ...extraManifest,
  }));
  await fs.writeFile(path.join(dir, 'main.js'), mainJs);
  await fs.writeFile(path.join(dir, 'panel.html'), panelHtml);
  await fs.writeFile(path.join(dir, 'settings.html'), '<h1>Settings</h1>');
  await fs.writeFile(path.join(dir, 'README.md'), readme);
  return dir;
}

async function createHostFixture(t, { useRealChromium = false } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-mobile-pages-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const hostIdentity = generateIdentity('mobile-pages-host');
  const { root, bootstrap } = createPrivateNetwork('Mobile pages fixture', hostIdentity);
  const relayUserId = bootstrap.ownerCertificate.subject;
  const ownerId = 'mobile-pages-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const layout = hostRuntimeLayout();
  const openedDb = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const db = createDbClientForHandle({ db: openedDb.db, drizzle: openedDb.drizzle, dispose: async () => { openedDb.db.close(); } });
  setCurrentDbClient(db, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(db); await db.dispose(); });

  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap });
  cleanup.after(() => relay.close());
  const module = await WebAssembly.compile(await fs.readFile(
    new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url),
  ));
  const hostApi = new AgentNetClient(relay.url, hostIdentity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const openSocket = api => AgentNetSocket.open({ client: api, userId: relayUserId, module, udp: false, lanDiscovery: false });
  async function enroll(name) {
    const member = generateIdentity(name);
    const { joinCode } = await hostApi.request('POST', '/join-codes');
    const join = createJoinRequest(member, bootstrap.networkId, joinCode, name, 'fixture-secret');
    await submitJoin(relay.url, join);
    const cert = approveJoin(root, join, 'fixture-secret', relayUserId);
    await hostApi.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate: cert });
    return new AgentNetClient(relay.url, member, cert, bootstrap.rootPublicKey);
  }
  const phoneApi = await enroll('plugin-phone');
  const deskApi = await enroll('plugin-desktop');

  const desktopPrompts = [];
  const docSignal = new AbortController().signal;
  const fakeDoc = {
    registration: { document: 'main-doc', signal: docSignal, owner: getActiveDataOwnerPushStamp() },
    send: (channel, payload) => { desktopPrompts.push({ channel, payload }); return true; },
  };
  const windowOpens = createHostPluginWindowOpens({
    selectMainDocument: () => fakeDoc,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const fakeLease = { profile, assertCurrent() {}, assertDeliveryCurrent() {} };
  const confirmations = createHostPluginWindowPrompts({
    confirmations: {
      captureDocument: () => null,
      confirmDocument: async () => { desktopPrompts.push({ channel: 'confirm-doc' }); return true; },
      sendPromptToDocument: (_doc, channel, payload) => { desktopPrompts.push({ channel, payload }); return true; },
      documentConnectionId: () => 1,
      selectPromptDocument: () => fakeDoc,
      selectMainPromptDocument: () => fakeDoc,
    },
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable: () => {},
    },
    lease: () => fakeLease,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const pickDialogs = createHostPluginPickDialogs({
    selectMainDocument: () => fakeDoc,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    platform: { openDirectory: async () => { desktopPrompts.push({ channel: 'pick-dialog' }); return '/tmp'; } },
  });
  const workspaceRequests = createHostPluginWorkspaceRequests({
    selectMainDocument: () => fakeDoc,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    platform: {
      canOpenPluginWorkspace: () => true,
      openPluginWorkspace: async () => { desktopPrompts.push({ channel: 'workspace-dialog' }); return '/tmp'; },
    },
  });

  const alphaMain = `
    const ch = new BroadcastChannel('mobile-alpha-bus');
    ch.onmessage = async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.action === 'ping') {
        ch.postMessage({ reply: 'pong', count: msg.count, sawMobilePageId: typeof msg.mobilePageId === 'string' });
        return;
      }
      if (msg.action === 'probe-unsupported') {
        const pageId = msg.mobilePageId;
        const probes = [
          ['confirm', { type: 'confirm-request', body: 'ok?', mobilePageId: pageId }],
          ['pick', { type: 'pick-request', mode: 'pick', mobilePageId: pageId }],
          ['workspace', { type: 'workspace-request', mode: 'pick', mobilePageId: pageId }],
          ['schedule', { type: 'schedule-request', name: 'n', prompt: 'p', mobilePageId: pageId }],
          ['task-view', { type: 'task-view-request', kind: 'open', mobilePageId: pageId }],
          ['preview', { type: 'preview-request', url: 'https://example.test/p', mobilePageId: pageId }],
          ['form', { type: 'form-request', title: 'f', fields: [], mobilePageId: pageId }],
          ['model-picker', { type: 'model-picker-request', mobilePageId: pageId }],
          ['observe', { type: 'observe-request', kind: 'open-task', taskId: 't1', mobilePageId: pageId }],
          ['companions', { type: 'companions-request', kind: 'list', mobilePageId: pageId }],
          ['targets', { type: 'targets-request', kind: 'list', mobilePageId: pageId }],
          ['tasks', { type: 'tasks-request', kind: 'capabilities', mobilePageId: pageId }],
          ['host-control-points', { type: 'host-request', kind: 'control-points', mobilePageId: pageId }],
          ['notify', { type: 'notify', text: 'hello', mobilePageId: pageId }],
        ];
        const results = {};
        for (const [name, payload] of probes) {
          try {
            results[name] = await cindy.send(payload);
          } catch (error) {
            results[name] = { ok: false, threw: error instanceof Error ? error.message : String(error) };
          }
        }
        ch.postMessage({ probeResults: results });
      }
    };
  `;
  await seedPlugin(profile, ownerId, {
    id: 'mobile-alpha',
    mainJs: alphaMain,
    panelHtml: '<!doctype html><html><body>Alpha Panel</body></html>',
    readme: '# Alpha Guide',
  });
  await seedPlugin(profile, ownerId, {
    id: 'mobile-beta',
    mainJs: "new BroadcastChannel('mobile-beta-bus');",
    panelHtml: '<!doctype html><html><body>Beta Panel</body></html>',
  });

  const emit = new Set();
  const manager = createHostGhostManager({
    userDataDir: profile, ownerId, log: console,
    onChanged: ghosts => { for (const send of emit) send({ type: 'plugin_push', channel: 'ghosts:changed', payload: { ghosts } }); },
  });
  cleanup.after(() => manager.disposeNotificationIndex());
  await manager.migrateLegacyApprovalsOnce();

  let sandboxInstance;
  let bridgeSource = '';
  let executablePath = null;
  if (useRealChromium) {
    executablePath = testChromiumExecutable();
    const bundled = await build({
      entryPoints: [fileURLToPath(new URL('../../../desktop/src/shared/ghostPageBridge.ts', import.meta.url))],
      write: false, bundle: true, platform: 'browser', format: 'iife', globalName: 'CindyPluginBridge',
    });
    bridgeSource = bundled.outputFiles[0].text;
  }

  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource, nodeWorker: null, libraryWorker: null, executablePath, close: async () => {} },
    createSandbox: useRealChromium
      ? ports => { sandboxInstance = createHeadlessPluginSandbox(ports); return sandboxInstance; }
      : ports => { sandboxInstance = createInProcessSandbox(ports); return sandboxInstance; },
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: async () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    pluginWindowPrompts: Object.assign(confirmations, { windowOpens, pickDialogs, workspaceRequests }),
    publish: (channel, payload, ownerStamp) => {
      for (const send of emit) send({ type: 'plugin_push', channel, payload, ownerStamp });
    },
  });
  cleanup.after(() => runtime.close());

  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1',
    getToken: async () => 'local-test', canRegister: () => true,
    createWebSocket: () => openSocket(hostApi),
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: listener => { emit.add(listener); return () => emit.delete(listener); },
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    remotePlugins: { runtime },
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  async function connectController(api, name, platform) {
    const target = hostIdentity.deviceId;
    let socketForLink;
    const pushes = [];
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://127.0.0.1', getToken: async () => 'local-test',
      getHello: () => ({ deviceName: name, platform, appVersion: 'test', remoteControlEnabled: false, busy: false }),
      createWebSocket: async () => {
        socketForLink = await openSocket(api);
        return socketForLink;
      },
      onEvent: (_from, event) => { pushes.push(event); },
    });
    cleanup.after(() => client.stop());
    client.start();
    await client.waitUntilOnline(4_000);
    await socketForLink.dial(target);
    await client.openLink(target, { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' }, 5_000);
    const invoke = (channel, arg, timeoutMs = 5_000) => client.invoke(target, { channel, args: [arg] }, timeoutMs);
    const action = (actionId, id, input = {}, timeoutMs = 5_000) => invoke(REMOTE_RESOURCE_INVOKE_CHANNEL, {
      collectionId: PLUGIN_COLLECTION, actionId, resourceRef: resource(id), client: clientOptions, input,
    }, timeoutMs);
    return { invoke, action, pushes };
  }

  const phone = await connectController(phoneApi, 'plugin-phone', 'ios');
  const desk = await connectController(deskApi, 'plugin-desktop', 'darwin');
  const ghosts = await manager.listAsync();
  const alpha = ghosts.find(g => g.manifest.id === 'mobile-alpha');
  const beta = ghosts.find(g => g.manifest.id === 'mobile-beta');
  return { profile, ownerId, manager, runtime, host, phone, desk, alpha, beta, desktopPrompts, sandboxInstance };
}

test('Host serves Tier 1 mobile plugin pages with full capability, isolation, unsupported-op, and lifecycle guards', { timeout: 60_000 }, async t => {
  const f = await createHostFixture(t, { useRealChromium: false });
  const alphaId = installedGhostStoragePart(f.alpha);
  const betaId = installedGhostStoragePart(f.beta);

  const listed = await f.phone.invoke(REMOTE_RESOURCE_LIST_CHANNEL, { collectionId: PLUGIN_COLLECTION, client: clientOptions });
  assert.equal(listed.ok, true);
  const alphaItem = listed.result.items.find(i => i.ref.id === alphaId);
  assert.ok(alphaItem.actions.some(a => a.id === 'open:panel'));

  const detail = await f.phone.invoke(REMOTE_RESOURCE_GET_CHANNEL, { ref: resource(alphaId), client: clientOptions });
  assert.equal(detail.ok, true);
  const capBlock = detail.result.blocks.find(b => b.id === 'capabilities');
  assert.equal(capBlock.data.mobile, true);
  assert.equal(capBlock.data.readme, true);
  assert.equal(capBlock.data.tasks, false);

  const readme = await f.phone.action('readme:get', alphaId);
  assert.equal(readme.ok, true);
  assert.equal(readme.result.result.markdown, '# Alpha Guide');

  for (const tier2 of ['settings:open', 'task-settings:get', 'task-settings:set', 'open-interaction']) {
    const blocked = await f.phone.action(tier2, alphaId, {});
    assert.equal(blocked.ok, false, `${tier2} must fail on Tier 1 Host`);
    assert.match(blocked.error?.message ?? '', /^\[UNSUPPORTED_CAPABILITY\]/, `${tier2} must return UNSUPPORTED_CAPABILITY`);
  }

  markGhostUnread(alphaId, '1 new item', 123456);
  const opened = await f.phone.action('open:panel', alphaId);
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const { pageId, entry, channels, files, unreadAt } = opened.result.result;
  assert.equal(entry, 'panel.html');
  assert.deepEqual(channels, ['mobile-alpha-bus']);
  assert.equal(unreadAt, 123456);
  assert.ok(files.some(file => file.path === 'panel.html'));

  const asset = await f.phone.action('asset', alphaId, { pageId, path: 'panel.html', offset: 0 });
  assert.equal(asset.ok, true);
  assert.equal(Buffer.from(asset.result.result.base64, 'base64').toString('utf8'), '<!doctype html><html><body>Alpha Panel</body></html>');

  const seen = await f.phone.action('seen', alphaId, { pageId, seenAt: 123456 });
  assert.equal(seen.ok, true);
  assert.equal(f.runtime.readUnread(alphaId), null);

  const posted = await f.phone.action('post', alphaId, { pageId, channel: 'mobile-alpha-bus', data: { action: 'ping', count: 7 } });
  assert.equal(posted.ok, true);
  const polled = await until(async () => {
    const res = await f.phone.action('poll', alphaId, { pageId, after: 0 });
    return res.ok && res.result.result.events.length ? res.result.result.events : null;
  });
  assert.deepEqual(polled[0].data, { reply: 'pong', count: 7, sawMobilePageId: true });

  const putKv = await f.phone.action('fetch', alphaId, {
    pageId, path: '/kv', method: 'PUT', body: JSON.stringify({ theme: 'warm', count: 3 }),
  });
  assert.equal(putKv.ok, true);
  assert.equal(putKv.result.result.status, 204);
  const getKv = await f.phone.action('fetch', alphaId, { pageId, path: '/kv', method: 'GET' });
  assert.equal(getKv.ok, true);
  assert.deepEqual(JSON.parse(Buffer.from(getKv.result.result.base64, 'base64').toString('utf8')), { theme: 'warm', count: 3 });

  const appCtx = await f.phone.action('fetch', alphaId, { pageId, path: '/app-context', method: 'GET' });
  assert.equal(appCtx.ok, true);
  assert.equal(JSON.parse(Buffer.from(appCtx.result.result.base64, 'base64').toString('utf8')).context.region, 'global');

  const alphaLibDir = ownerScopedPath(f.profile, f.ownerId, 'libraries', alphaId);
  const betaLibDir = ownerScopedPath(f.profile, f.ownerId, 'libraries', betaId);
  await fs.mkdir(alphaLibDir, { recursive: true });
  await fs.mkdir(betaLibDir, { recursive: true });
  const bigContent = Buffer.concat([Buffer.alloc(49_152, 0x41), Buffer.from('TAIL-CHUNK')]);
  await fs.writeFile(path.join(alphaLibDir, 'big.txt'), bigContent);
  await fs.writeFile(path.join(betaLibDir, 'beta-only.txt'), 'secret-beta');

  const chunk1 = await f.phone.action('fetch', alphaId, { pageId, path: '/library/big.txt', method: 'GET', offset: 0 });
  assert.equal(chunk1.ok, true);
  assert.equal(chunk1.result.result.nextOffset, 49_152);
  assert.ok(chunk1.result.result.revision);
  const chunk2 = await f.phone.action('fetch', alphaId, {
    pageId, path: '/library/big.txt', method: 'GET', offset: 49_152, revision: chunk1.result.result.revision,
  });
  assert.equal(chunk2.ok, true);
  assert.equal(Buffer.from(chunk2.result.result.base64, 'base64').toString('utf8'), 'TAIL-CHUNK');
  const staleRev = await f.phone.action('fetch', alphaId, {
    pageId, path: '/library/big.txt', method: 'GET', offset: 49_152, revision: 'wrong-etag',
  });
  assert.equal(staleRev.ok, false);
  const crossLib = await f.phone.action('fetch', alphaId, { pageId, path: '/library/beta-only.txt', method: 'GET', offset: 0 });
  assert.equal(crossLib.ok, true);
  assert.equal(crossLib.result.result.status, 404);

  const alphaMedia = await hostMediaIngest.ingestMedia({
    buffer: PNG_1X1, mimeType: 'image/png', isCache: false,
    refs: [{ refKind: 'ghost-gallery', refId: alphaId, originKind: 'ghost', originId: alphaId, label: 'Alpha Pic' }],
  });
  const betaMedia = await hostMediaIngest.ingestMedia({
    buffer: Buffer.concat([PNG_1X1, Buffer.from('b')]), mimeType: 'image/png', isCache: false,
    refs: [{ refKind: 'ghost-gallery', refId: betaId, originKind: 'ghost', originId: betaId, label: 'Beta Pic' }],
  });
  const gallery = await f.phone.action('fetch', alphaId, { pageId, path: '/gallery', method: 'GET' });
  assert.equal(gallery.ok, true);
  const galleryItems = JSON.parse(Buffer.from(gallery.result.result.base64, 'base64').toString('utf8'));
  assert.deepEqual(galleryItems, [{ src: `/media/${alphaMedia.hash}${alphaMedia.ext}`, caption: 'Alpha Pic' }]);
  const readOwnMedia = await f.phone.action('fetch', alphaId, { pageId, path: `/media/${alphaMedia.hash}${alphaMedia.ext}`, method: 'GET' });
  assert.equal(readOwnMedia.ok, true);
  assert.equal(readOwnMedia.result.result.status, 200);
  const readBetaMedia = await f.phone.action('fetch', alphaId, { pageId, path: `/media/${betaMedia.hash}${betaMedia.ext}`, method: 'GET' });
  assert.equal(readBetaMedia.ok, true);
  assert.equal(readBetaMedia.result.result.status, 404);

  for (const forbidden of ['/secrets', '/secrets/api_key', '/oauth/gh/client', '/connections/c1', '/models', '/harnesses', '/wake']) {
    const res = await f.phone.action('fetch', alphaId, { pageId, path: forbidden, method: 'GET' });
    assert.equal(res.ok, false, `${forbidden} must never be exposed to mobile pages`);
  }

  const probePost = await f.phone.action('post', alphaId, {
    pageId, channel: 'mobile-alpha-bus', data: { action: 'probe-unsupported' },
  });
  assert.equal(probePost.ok, true);
  const probeEvent = await until(async () => {
    const res = await f.phone.action('poll', alphaId, { pageId, after: 1 });
    return res.ok && res.result.result.events.length ? res.result.result.events.at(-1) : null;
  });
  const results = probeEvent.data.probeResults;
  for (const [name, outcome] of Object.entries(results)) {
    assert.notEqual(outcome?.ok, true, `unsupported mobile capability ${name} must fail, got ${JSON.stringify(outcome)}`);
    assert.notEqual(outcome?.confirmed, true, `unsupported mobile capability ${name} must never be treated as approved`);
  }
  assert.equal(f.desktopPrompts.length, 0, `no Desktop prompt may open for mobile page requests, got ${JSON.stringify(f.desktopPrompts)}`);

  const deskBeta = await f.desk.action('open:panel', betaId);
  assert.equal(deskBeta.ok, true);
  const betaPageId = deskBeta.result.result.pageId;
  const betaKv = await f.desk.action('fetch', betaId, { pageId: betaPageId, path: '/kv', method: 'GET' });
  assert.equal(betaKv.ok, true);
  assert.deepEqual(JSON.parse(Buffer.from(betaKv.result.result.base64, 'base64').toString('utf8')), {});

  const foreignController = await f.desk.action('poll', alphaId, { pageId, after: 0 });
  assert.equal(foreignController.ok, false);

  await f.host.revoke('plugin-phone');
  const afterRevoke = await f.phone.action('poll', alphaId, { pageId, after: 0 }).catch(() => ({ ok: false }));
  assert.equal(afterRevoke.ok, false);

  const deskAlpha = await f.desk.action('open:panel', alphaId);
  assert.equal(deskAlpha.ok, true);
  const deskAlphaPageId = deskAlpha.result.result.pageId;
  const disabled = await f.desk.action('disable', alphaId);
  assert.equal(disabled.ok, true);
  assert.equal((await f.desk.action('poll', alphaId, { pageId: deskAlphaPageId, after: 0 })).ok, false);

  const reenabled = await f.desk.action('enable', alphaId);
  assert.equal(reenabled.ok, true);
  const deskBeta2 = await f.desk.action('open:panel', betaId);
  assert.equal(deskBeta2.ok, true);
  const deskBeta2PageId = deskBeta2.result.result.pageId;
  await f.runtime.uninstall(betaId, ghostInstallApprovalToken(f.beta.approval), () => {});
  assert.equal((await f.desk.action('poll', betaId, { pageId: deskBeta2PageId, after: 0 })).ok, false);

  const deskAlpha2 = await f.desk.action('open:panel', alphaId);
  assert.equal(deskAlpha2.ok, true);
  const deskAlpha2PageId = deskAlpha2.result.result.pageId;
  await f.host.stop();
  assert.ok(f.sandboxInstance.disconnected.some(d => d.pageId === deskAlpha2PageId));
  const afterStopKv = await f.desk.action('fetch', alphaId, {
    pageId: deskAlpha2PageId, path: '/kv', method: 'PUT', body: JSON.stringify({ afterStop: true }),
  }, 1_500).catch(() => ({ ok: false }));
  assert.equal(afterStopKv.ok, false);
});

test('Host immediately invalidates open mobile plugin pages on remoteControl off, account switch, and logout', { timeout: 45_000 }, async t => {
  for (const scenario of ['remote-off', 'account-switch', 'logout']) {
    await t.test(scenario, async st => {
      const f = await createHostFixture(st, { useRealChromium: false });
      const alphaId = installedGhostStoragePart(f.alpha);
      const opened = await f.phone.action('open:panel', alphaId);
      assert.equal(opened.ok, true);
      const pageId = opened.result.result.pageId;
      if (scenario === 'remote-off') await f.host.setEnabled(false);
      else if (scenario === 'account-switch') commitVolatileAppSession('cloud', 'other-account-owner', true);
      else commitVolatileAppSession('signed-out', null, true);

      const pollAfter = await f.phone.action('poll', alphaId, { pageId, after: 0 }, 1_500).catch(() => ({ ok: false }));
      assert.equal(pollAfter.ok, false, `${scenario} must invalidate open mobile page`);
      const kvAfter = await f.phone.action('fetch', alphaId, {
        pageId, path: '/kv', method: 'PUT', body: JSON.stringify({ after: scenario }),
      }, 1_500).catch(() => ({ ok: false }));
      assert.equal(kvAfter.ok, false, `${scenario} must block further /kv writes`);
    });
  }
});

test('Host refuses shared-task guest devices from listing or opening mobile plugin pages', { timeout: 30_000 }, async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-mobile-guest-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const ownerId = 'mobile-guest-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const shareId = 'share-mobile-plugin-pages';
  const taskHost = sharedTaskHostPeer(shareId, 'host');
  const taskGuest = sharedTaskGuestPeer(shareId, 'member-guest', 'guest');
  setSharedTaskDispatchHost({
    async refresh() {},
    peerStatus: peer => peer === taskGuest ? 'available' : 'unavailable',
    capturePeer: peer => peer === taskGuest ? {
      isCurrent: () => true,
      authorize: () => true,
      author: { sharedTaskId: shareId, sessionId: 'worker-session', displayName: 'Guest' },
    } : null,
  });
  cleanup.after(() => setSharedTaskDispatchHost(null));

  await seedPlugin(profile, ownerId, {
    id: 'guest-blocked-alpha',
    mainJs: "new BroadcastChannel('guest-blocked-alpha-bus');",
  });
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, log: console });
  cleanup.after(() => manager.disposeNotificationIndex());
  await manager.migrateLegacyApprovalsOnce();
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', nodeWorker: null, libraryWorker: null, executablePath: null, close: async () => {} },
    createSandbox: ports => createInProcessSandbox(ports),
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: async () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish() {},
  });
  cleanup.after(() => runtime.close());
  const alpha = manager.list().find(g => g.manifest.id === 'guest-blocked-alpha');
  assert.ok(alpha);
  await runtime.setEnabled(installedGhostStoragePart(alpha), true);

  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  cleanup.after(async () => { for (const s of wss.clients) s.terminate(); await new Promise(r => wss.close(r)); });
  wss.on('connection', (socket, req) => {
    const id = /^Bearer synthetic-(host|guest)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION, kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION, deviceId: id,
            userId: id === 'guest' ? 'other-user' : ownerId,
            capabilities: [SHARED_TASK_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-guest' } : { role: 'host' };
        const sharedTask = frame.sharedTask && { ...frame.sharedTask, source };
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id, ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => url,
    getToken: async () => 'synthetic-host', canRegister: () => true,
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    pluginManagement: runtime,
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  const guest = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => 'synthetic-guest',
    getHello: () => ({
      deviceName: 'guest', platform: 'ios', appVersion: 'test',
      remoteControlEnabled: false, busy: false, capabilities: [SHARED_TASK_CAPABILITY],
    }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  cleanup.after(() => guest.stop());
  guest.start();
  await guest.waitUntilOnline(4_000);

  const assertPermissionDenied = res => {
    assert.equal(res.ok, false);
    assert.ok(
      res.error?.code === 'PERMISSION_DENIED' || /^\[PERMISSION_DENIED\]/.test(res.error?.message ?? ''),
      `expected PERMISSION_DENIED, got ${JSON.stringify(res.error)}`,
    );
  };
  const alphaId = installedGhostStoragePart(alpha);
  assertPermissionDenied(await guest.invoke(taskHost, { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client: clientOptions }] }));
  assertPermissionDenied(await guest.invoke(taskHost, {
    channel: REMOTE_RESOURCE_LIST_CHANNEL,
    args: [{ collectionId: PLUGIN_COLLECTION, client: clientOptions }],
  }));
  assertPermissionDenied(await guest.invoke(taskHost, {
    channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{ ref: resource(alphaId), client: clientOptions }],
  }));
  assertPermissionDenied(await guest.invoke(taskHost, {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{ collectionId: PLUGIN_COLLECTION, resourceRef: resource(alphaId), actionId: 'open:panel', client: clientOptions, input: {} }],
  }));
});

test('Host serves mobile plugin page end-to-end with real headless Chromium sandbox', {
  timeout: 60_000,
  skip: !testChromiumExecutable(),
}, async t => {
  const f = await createHostFixture(t, { useRealChromium: true });
  const alphaId = installedGhostStoragePart(f.alpha);
  const opened = await f.phone.action('open:panel', alphaId);
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const { pageId } = opened.result.result;

  const post = await f.phone.action('post', alphaId, { pageId, channel: 'mobile-alpha-bus', data: { action: 'ping', count: 42 } });
  assert.equal(post.ok, true);
  const events = await until(async () => {
    const res = await f.phone.action('poll', alphaId, { pageId, after: 0 });
    return res.ok && res.result.result.events.length ? res.result.result.events : null;
  });
  assert.deepEqual(events[0].data, { reply: 'pong', count: 42, sawMobilePageId: true });

  const putKv = await f.phone.action('fetch', alphaId, {
    pageId, path: '/kv', method: 'PUT', body: JSON.stringify({ realChromium: true }),
  });
  assert.equal(putKv.ok, true);
  const getKv = await f.phone.action('fetch', alphaId, { pageId, path: '/kv', method: 'GET' });
  assert.equal(getKv.ok, true);
  assert.deepEqual(JSON.parse(Buffer.from(getKv.result.result.base64, 'base64').toString('utf8')), { realChromium: true });

  const probe = await f.phone.action('post', alphaId, { pageId, channel: 'mobile-alpha-bus', data: { action: 'probe-unsupported' } });
  assert.equal(probe.ok, true);
  const probeEvents = await until(async () => {
    const res = await f.phone.action('poll', alphaId, { pageId, after: 1 });
    return res.ok && res.result.result.events.length ? res.result.result.events.at(-1) : null;
  });
  for (const [name, outcome] of Object.entries(probeEvents.data.probeResults)) {
    assert.notEqual(outcome?.ok, true, `real Chromium mobile capability ${name} must fail`);
  }
  assert.equal(f.desktopPrompts.length, 0);
});
