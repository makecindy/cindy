import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chromium } from 'playwright-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, HOST_WINDOW_KEY_HEADER, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { announceHostWindowKey, registerHostDelegatedSync } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { HOST_PLUGIN_UI_ALIAS, createHostPluginUiWindowRelay, createHostDraftCheck } from '../../../desktop/src/main/host-window-adapters/hostPluginUiWindowCore.js';
import { createHostWindowRoles, nativeWindowPublicKeySpki } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { isMcpAppHostBusy } from '../../../desktop/src/main/mcp-apps/ipcFailure.js';
import { localAgentRegistration } from '../../../desktop/src/main/local-agent/attachedCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { createGhostPageBridge } from '../../../desktop/src/shared/ghostPageBridge.js';
import { MCP_APPS_INVOKE } from '../../../desktop/src/shared/mcpApps.js';
import { MODEL_CONNECTION_HEADER, type ModelPageConnection } from '../../../desktop/src/shared/officialModelPaging.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWindowKeyBinding, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostWriteAdmission, markProfileHold } from '../agent/profile-hold.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { pluginUiFamily } from './plugin-ui.js';
import { createPluginDraftCheck, createPluginUiAppInvoker, createPluginUiSubscriber } from './wiring/plugins.js';
import type { PluginAppWindow } from '../plugins/pluginWindowAppsCore.js';
import { createHostPluginGateway } from '../plugins/gateway.js';
import { createHostRemotePluginUi } from '../plugins/remotePluginUiCore.js';

const CHANNEL = 'plugin-ui:native-interest';
const APP_CHANNEL = 'plugin-ui:views';
const ACTION_CHANNEL = 'plugin-ui:actions';
const entries = HOST_IPC_FAMILIES['plugin-ui']!;
const lifetime = 'internal:document-lifetime';
const silentLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLog; } };

type Frame = { epoch: string; updates: Array<{ key: string; revision: number; state: Record<string, unknown> }> };
type Reply = { status: number; body: { result?: { updates: Frame['updates'] }; error?: { code?: string; message?: string } } };

function launchPair() {
  const parent = Object.assign(new EventEmitter(), {
    connected: true, env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) { parent.emit('packet', packet); },
  });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string) {
  const host = launchPair();
  const desktop = launchPair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop));
  return receiveHostWindowKey(instanceId, host);
}

function installPageSubstitute(t: TestContext, onDeliver: (message: unknown) => void) {
  const pages: Array<{ send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown> }> = [];
  const waiters: Array<() => void> = [];
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {}, isConnected: () => true, async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {}, browser: () => browser, async close() {},
          async newPage() {
            let loadUrl = '';
            let closed = false;
            let scripts = 0;
            let binding: ((source: unknown, kind: string, payload?: unknown) => Promise<unknown>) | null = null;
            const frame = { url: () => loadUrl };
            const page = {
              on() {}, route() {}, isClosed: () => closed, mainFrame: () => frame,
              async close() { closed = true; },
              async exposeBinding(_name: string, fn: NonNullable<typeof binding>) { binding = fn; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() { if (++scripts === 2) { pages.push(page); for (const wake of waiters.splice(0)) wake(); } },
              async evaluateHandle() {
                return { async evaluate(_deliver: unknown, message: unknown) { onDeliver(message); return true; } };
              },
              send(kind: 'ping' | 'send', payload?: unknown) { return binding!({ page, frame }, kind, payload); },
            };
            return page;
          },
        };
      },
    };
    return browser;
  });
  return {
    count: () => pages.length,
    async page(count = 1) {
      while (pages.length < count) await new Promise<void>(resolve => waiters.push(resolve));
      return pages.at(-1)!;
    },
  };
}

async function createFixture(context: TestContext, draft = false) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-ui-native-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const ownerId = 'plugin-ui-owner';
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const db = new Database(path.join(profile, 'plugin-ui.sqlite'));
  db.exec(`CREATE TABLE ghost_cards (call_id TEXT PRIMARY KEY, ghost_id TEXT, session_id TEXT, html TEXT, height INTEGER, v INTEGER, updated_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, orca_role TEXT);`);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  t.after(() => { clearCurrentDbClient(dbClient); db.close(); });

  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  t.after(() => manager.disposeNotificationIndex());
  const archive = (version: string) => writeTestCindyPackage(path.join(root, `ui-${version}.cindy`), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'ui-plugin', name: 'UI Plugin', kind: 'chip', version,
    entry: 'main.js', launch: 'resident', panel: { html: 'panel.html' },
    tools: [{ name: 'apply', description: 'Apply', parameters: { type: 'object' } }],
    mcpApps: {
      ui: { resources: [{ uri: 'ui://view', file: 'ui/view.html' }], tools: {} },
      host: {
        ...(draft ? { capabilities: ['draft'] } : {}),
        views: [{ id: 'body', title: 'Body', resourceUri: 'ui://view', scope: 'task' }, { id: 'page', title: 'Page', resourceUri: 'ui://view' }],
        contributions: [
          ...(draft ? [
            { id: 'plain', title: 'Plain', position: 'composer.header', composerAction: 'append-text', appendText: 'A' },
            { id: 'phrases', title: 'Phrases', position: 'composer.header', composerAction: 'append-text', dynamicItems: true },
          ] : []),
          { id: 'status', title: 'Status', position: 'statusbar', kind: 'status' },
          { id: 'header', title: 'Header', position: 'session.header', kind: 'status' },
          { id: 'body', title: 'Body', position: 'message.body', view: 'body' },
        ],
        settings: [{ id: 'color', title: 'Color', type: 'string', default: 'red' }],
      },
    },
  }, { 'main.js': '', 'panel.html': '<!doctype html><html><body></body></html>', 'ui/view.html': '<p>view</p>' });
  const installed = await manager.install(await archive('1.0.0'), { namespace: 'local', uiCapabilityApproved: true,
    ...(draft ? { approvedDraftAppends: ['["plain","A"]', '["phrases",true]'] } : {}) });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);

  let held = false;
  const admission = createHostWriteAdmission(() => held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP: plugin ui fixture hold' : null, () => false);
  const state = { refused: 0, get held() { return held; }, set held(next) { if (next && !held) markProfileHold(); held = next; } };
  const delivered: unknown[] = [];
  let bridge: ReturnType<typeof createGhostPageBridge> | undefined;
  const pages = installPageSubstitute(context, message => { delivered.push(message); bridge?.deliver(message); });
  const eventHub = createEventHub();
  const published: unknown[][] = [];
  const assertWritable = () => { if (admission.reason()) state.refused += 1; admission.assertWritable(); };
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, log: silentLog, isProfileHeld: () => state.held, assertWritable,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish(event: unknown, payload: unknown) { published.push([event, payload]); eventHub.publish(event as never); },
  } as never);
  t.after(() => runtime.close());
  let page!: Awaited<ReturnType<typeof pages.page>>;
  async function attachPage() {
    const next = pages.count() + 1;
    await runtime.reconcile();
    const current = await pages.page(next);
    page = current;
    bridge = createGhostPageBridge({
      ping: () => current.send('ping') as never,
      send: payload => current.send('send', payload),
    });
  }
  await attachPage();

  const token = randomUUID();
  const hostCalls = { subscribe: 0, hold: undefined as Promise<void> | undefined, app: undefined as Promise<void> | undefined };
  const appCalls: Array<{ window: PluginAppWindow; request: { action: string } }> = [];
  let instanceId = 'plugin-ui-fixture';
  let server!: ReturnType<typeof createHostServer>;
  let port = 0;
  async function boot(nextInstance: string, keyMode: 'paired' | 'header') {
    instanceId = nextInstance;
    const confirmations = createHostConfirmations({ current: () => true, onRegistered() {} });
    const lease = { assertCurrent() { if (admission.reason()) throw new Error('held'); } };
    const services = {
      plugins: runtime,
      get targetedConfirmations() { return admission.reason() ? null : confirmations; },
      hostWriteRefusal: admission.reason,
      pluginGateway: { windowApps: { async invoke(window: PluginAppWindow, request: unknown) {
        window.assertCurrent();
        appCalls.push({ window, request: request as { action: string } });
        const gate = hostCalls.app;
        hostCalls.app = undefined;
        await gate;
        window.assertCurrent();
        return { calls: appCalls.length };
      } } },
      captureDocument: (request: never) => admission.reason() ? null : confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
    };
    const subscribe = createPluginUiSubscriber(services as never);
    const sources = {
      checkPluginDraft: createPluginDraftCheck(services as never),
      invokePluginUiApp: createPluginUiAppInvoker(services as never),
      subscribePluginUi(args: readonly unknown[], request: never, draft: boolean) {
        hostCalls.subscribe += 1;
        const gate = hostCalls.hold;
        hostCalls.hold = undefined;
        return gate ? gate.then(() => subscribe(args, request, draft)) : subscribe(args, request, draft);
      },
    };
    const ipcRoute = createHostIpcRoute({
      entries, instanceId: nextInstance, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
      bindings: pluginUiFamily.bind(createHostAssemblyContext(sources as never)),
    });
    const keys = createHostWindowKeyBinding(keyMode === 'paired' ? await pairedKey(nextInstance) : undefined);
    const current = server = createHostServer({
      token, instanceId: nextInstance, ipcRoute, events: eventHub, isOwnerReady: () => true,
      probe: async () => ({ pid: process.pid, runtime: { state: 'ready' } }),
      nativeWindowPublicKey: keys.read, bindNativeWindowKey: keys.bind, readSessionOwnerStamp: getActiveDataOwnerPushStamp,
      connectController(caller: string, send: (event: unknown) => boolean) {
        const disconnect = confirmations.connect(caller, send as never);
        const register = disconnect.registerDocument;
        return Object.assign(disconnect, {
          registerDocument: (doc: string, deliver: (event: unknown) => boolean) => {
            const stamp = getActiveDataOwnerPushStamp();
            return stamp.dataOwnerId ? register(doc, stamp, deliver as never) : null;
          },
        });
      },
    } as never);
    await new Promise<void>(resolve => current.listen(port, '127.0.0.1', resolve));
    port = (current.address() as AddressInfo).port;
    t.after(() => stopServer(current));
  }
  function stopServer(target: ReturnType<typeof createHostServer>) {
    if (!target.listening) return;
    target.closeAllConnections();
    return new Promise<void>(resolve => target.close(() => resolve()));
  }
  async function restartHost(keyMode: 'paired' | 'header') {
    await stopServer(server);
    await boot(`plugin-ui-restarted-${randomUUID()}`, keyMode);
  }
  await boot(instanceId, 'paired');
  const baseUrl = `http://127.0.0.1:${port}`;

  async function openWindow(role: 'main' | 'secondary', options: { pluginUi?: boolean; unproven?: boolean } = {}) {
    const owner = getActiveDataOwnerPushStamp();
    const stream = { instance: instanceId, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, [MODEL_CONNECTION_HEADER]: stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = { parent: null, isDestroyed: () => false, send() {}, url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}` };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false };
    const roles = createHostWindowRoles({
      main: () => role === 'main' ? win : null, fromSender: () => win, secondary: () => role === 'secondary',
      trusted: (candidate: unknown) => candidate === win, shell: (address: string) => address === 'file:///index.html',
    } as never);
    const received: Frame[] = [];
    let docId = '';
    let documentCurrent = true;
    const relay = createHostPluginUiWindowRelay<typeof win>({
      readStream: () => stream, readOwner: getActiveDataOwnerPushStamp,
      findDocumentWindow: doc => documentCurrent && doc === docId ? win : undefined,
      isTrustedWindow: (candidate): candidate is typeof win => candidate === win,
      isWindowDestroyed: () => false,
      sendToWindow: (_win, channel, payload) => { assert.equal(channel, 'plugin-ui:state'); received.push(payload as Frame); },
    });
    const frames: Array<Record<string, unknown>> = [];
    const pushes: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true, pluginUi: options.pluginUi ?? true,
      wallpaperProgress: { owner: getActiveDataOwnerPushStamp, connection: () => stream, onReady: port => roles.ready(port) },
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent(event) {
        if (event.type === 'plugin_push') pushes.push(event as never);
        if (event.type !== 'plugin_ui_state') return;
        frames.push(event);
        relay(event as never);
      },
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => events.stop());
    await ready.promise;
    const born = Date.now();
    const ts = born.toString(16).padStart(12, '0');
    docId = `${ts.slice(0, 8)}-${ts.slice(8)}-7${randomUUID().slice(15)}`;
    const docAbort = new AbortController();
    roles.capture({ sender, senderFrame: frame } as never, { id: docId, abort: docAbort });
    const proof = roles.open(docId, docAbort.signal, stream as never, { ...owner, canEnterApp: true }, born, () => true);
    async function post(channel: string, body: object, document = docId, extra: Record<string, string> = {}): Promise<Reply> {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { ...headers, [HOST_IPC_CALLER_DOCUMENT_HEADER]: document, 'content-type': 'application/json',
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}), ...extra },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() as Reply['body'] };
    }
    const opened = await post(lifetime, { operation: 'open', born, ...(options.unproven ? {} : { windowBinding: proof?.metadata }) });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as unknown as string;
    return {
      get docId() { return docId; },
      received,
      frames,
      pushes,
      streamId: stream.id,
      app: (action: string, input: Record<string, unknown> = {}, document?: string, sideWindow = false) => post(action === 'plugin-action' ? ACTION_CHANNEL : APP_CHANNEL, { documentTicket: ticket, args: [{
        action, sessionId: 'sess-a', input: { op: action, ...input }, sideWindow,
        environment: { region: 'global', window: { visible: true, focused: true } },
      }] }, document),
      subscribe: (epoch: string, interests: unknown[], document?: string, extra?: Record<string, string>) =>
        post(CHANNEL, { args: [{ epoch, entries: interests }], documentTicket: ticket }, document, extra),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      disconnect: () => events.stop(),
      leaveDocument() { documentCurrent = false; },
    };
  }

  async function openDesktop(options: { pinned?: boolean } = {}) {
    type Sender = EventEmitter & { mainFrame: unknown; isDestroyed(): boolean };
    const windows = (['main', 'secondary'] as const).map(role => {
      const frame = { parent: null, isDestroyed: () => false, send() {}, url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}` };
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false }) as Sender;
      return { role, frame, sender, win: { webContents: sender, isDestroyed: () => false } };
    });
    const roles = createHostWindowRoles({
      main: () => windows[0]!.win, fromSender: (sender: unknown) => windows.find(w => w.sender === sender)?.win ?? null,
      secondary: (win: unknown) => win === windows[1]!.win, trusted: (win: unknown) => windows.some(w => w.win === win),
      shell: (address: string) => address === 'file:///index.html',
    } as never);
    const readOwner = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
    const state = { stream: undefined as (ModelPageConnection & { frames: Array<Record<string, unknown>>; stop(): void }) | undefined };
    async function connect() {
      const abort = new AbortController();
      const owner = getActiveDataOwnerPushStamp();
      const frames: Array<Record<string, unknown>> = [];
      const ready = Promise.withResolvers<void>();
      const next: NonNullable<typeof state.stream> = { instance: instanceId, owner, id: randomUUID(), signal: abort.signal, frames, stop() { abort.abort(); events.stop(); } };
      const events = startHostEventStream({
        confirmations: true, pluginUi: true,
        wallpaperProgress: { owner: getActiveDataOwnerPushStamp, connection: () => next, onReady: port => roles.ready(port) },
        open: (query, signal) => fetch(`${baseUrl}/events${query}`, { signal, headers: {
          authorization: `Bearer ${token}`, 'x-cindy-host-instance': next.instance, [MODEL_CONNECTION_HEADER]: next.id,
          [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki,
          'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
        } }),
        onError: ready.reject,
        onEvent(event) {
          if (event.type !== 'plugin_ui_state') return;
          frames.push(event);
          relay(event as never);
        },
        onState(s) { if (s.status === 'connected') ready.resolve(); },
      });
      t.after(() => events.stop());
      await ready.promise;
      return next;
    }
    async function switchStream(options: { keepOld?: boolean } = {}) {
      const old = state.stream;
      proxy.invalidate();
      const next = await connect();
      state.stream = next;
      if (!options.keepOld) old?.stop();
      return { old, next };
    }
    const proxy = createHostIpcProxy({
      baseUrl, token, ...(options.pinned === false ? {} : { instanceId }), windows: roles, readOwner, applyAuthState() {},
      modelConnection: () => state.stream,
    });
    let track!: (sender: never) => { id: string; signal: AbortSignal };
    const received = windows.map(() => [] as Frame[]);
    const indexOf = (sender: unknown) => windows.findIndex(w => w.sender === sender);
    const relay = createHostPluginUiWindowRelay<(typeof windows)[number]['win']>({
      readStream: () => state.stream, readOwner: getActiveDataOwnerPushStamp,
      findDocumentWindow: doc => windows.find(w => { const d = track(w.sender as never); return !d.signal.aborted && d.id === doc; })?.win,
      isTrustedWindow: (win): win is (typeof windows)[number]['win'] => windows.some(w => w.win === win),
      isWindowDestroyed: () => false,
      sendToWindow: (win, channel, payload) => {
        assert.equal(channel, 'plugin-ui:state');
        received[indexOf(win.webContents)]!.push(payload as Frame);
      },
    });
    const entry = entries.find(item => item.channel === CHANNEL)!;
    type Registration = Parameters<typeof registerHostIpcProxies>[0];
    type Listener = Parameters<Registration['ipcMain']['handle']>[1];
    const handlers = new Map<string, Listener>();
    const trusted = new Set<unknown>(windows.map(w => w.sender));
    const localAgent = localAgentRegistration(HOST_IPC_ENTRIES, true).control!;
    registerHostIpcProxies({
      entries: [entry, localAgent], proxy, aliases: [HOST_PLUGIN_UI_ALIAS], nativeControls: [localAgent],
      ipcMain: { removeHandler: name => { handlers.delete(name); }, handle: (name, fn) => { handlers.set(name, fn); } },
      admit: {
        'trusted-app-renderer': event => { if (!trusted.has(event.sender)) throw new Error('[PERMISSION_DENIED] untrusted renderer'); },
        'trusted-main-shell-renderer': () => assert.fail('unexpected sender'),
        'trusted-main-window-main-frame': () => assert.fail('unexpected sender'),
      },
      trackWebContents(fn) { track = fn as never; for (const w of windows) fn(w.sender as never); },
    });
    assert.equal(handlers.has(localAgent.channel), false);
    assert.equal(handlers.has(MCP_APPS_INVOKE), true);
    state.stream = await connect();
    const renderer = async (index: number, epoch: string, interests: unknown[], sender: unknown = windows[index]!.sender): Promise<unknown> =>
      handlers.get(MCP_APPS_INVOKE)!({ sender, senderFrame: windows[index]!.frame } as never, null, { op: 'native-interest', epoch, entries: interests });
    type SyncEvent = { returnValue: unknown; sender?: Sender };
    let list!: (event: SyncEvent, ...args: unknown[]) => void;
    await registerHostDelegatedSync({
      channel: 'ghosts:list', path: '/api/ghosts', client: { request: async () => ({ ghosts: ['cached'] }) },
      ipcMain: { on: (_channel, listener) => { list = listener; } },
      onRequest: createHostDraftCheck({
        proxy, readOwner, warn: () => {},
        captureTrusted: (event: SyncEvent) => trusted.has(event.sender) ? track(event.sender as never) : undefined,
      }),
    }).ready;
    const sync = (index: number, ...args: unknown[]) => new Promise<unknown>(resolve => {
      list({ sender: windows[index]?.sender, set returnValue(result: unknown) { resolve(result); } }, ...args);
    });
    return {
      windows, state, received, renderer, switchStream, relay, sync,
      document: (index: number) => track(windows[index]!.sender as never),
      navigate(index: number) {
        windows[index]!.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
        windows[index]!.sender.emit('did-navigate');
      },
    };
  }

  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
  };
  async function until(check: () => boolean, label: string) {
    for (let i = 0; i < 200 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(check(), label);
  }

  return {
    id, db, manager, runtime, state, delivered, archive, attachPage, published, profile, ownerId, assertWritable,
    freeze: () => server.freezeOwnerRequests(),
    get bridge() { return bridge!; },
    openWindow, openDesktop, restartHost, settle, until, hostCalls, appCalls,
    raw: (payload: unknown) => page.send('send', payload),
  };
}

test('attached Desktop checks each draft append against the subscribed Host document and current install', async t => {
  const f = await createFixture(t, true);
  const gateway = createHostPluginGateway({
    runtime: f.runtime, profileDir: f.profile, ownerId: f.ownerId, version: 'test', assertWritable: f.assertWritable,
    isProfileHeld: () => f.state.held, credentials: { encrypt: (value: string) => value, decrypt: (value: string) => value, read: () => null },
    getSession: () => undefined, restoreSession: async () => { throw new Error('SESSION_NOT_FOUND'); }, cards: {},
  } as never);
  t.after(() => gateway.close());
  await gateway.refresh();
  const desktop = await f.openDesktop();
  const target = { sessionId: 'sess-a' };
  const interests = ['plain', 'phrases'].map(id => ({ id, instanceId: f.id, ...target }));
  const initial = await desktop.renderer(0, '1', interests) as Pick<Frame, 'updates'>;
  assert.deepEqual(initial.updates.map(u => [u.revision, u.state]), [[0, {}]]);
  const approval = f.runtime.getGhostReadOnly(f.id)!.approval;
  assert.equal(approval.state, 'approved');
  const op = 'check-draft-append-v1';
  const plain = { op, ownerStamp: getActiveDataOwnerPushStamp(), instanceId: f.id, ...target,
    approvalRevision: approval.revision, contributionId: 'plain', stateRevision: null };
  const denied = { op, ok: false, reason: 'unavailable' };
  const stale = { op, ok: false, reason: 'stale' };
  assert.deepEqual(await desktop.sync(0), { ghosts: ['cached'] });
  assert.deepEqual(await desktop.sync(0, plain), { op, ok: true, text: 'A' });
  assert.deepEqual(await desktop.sync(1, plain), denied);
  assert.deepEqual(await desktop.sync(-1, plain), denied);
  assert.deepEqual(await desktop.sync(0, plain, plain), { op, ok: false, reason: 'invalid' });
  assert.deepEqual(await desktop.sync(0, { ...plain, sessionId: 'other' }), stale);
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [
    { id: 'plain', target, state: { visible: true } },
  ] }), { ok: true, observed: [true] });
  await f.until(() => desktop.received[0]!.length === 1, 'the static control has published a state');
  const published = { ...plain, stateRevision: desktop.received[0]![0]!.updates[0]!.revision };
  assert.deepEqual(await desktop.sync(0, plain), stale);
  assert.deepEqual(await desktop.sync(0, published), { op, ok: true, text: 'A' });
  const publish = (appendText: string) => f.raw({ type: 'ui-state-update', updates: [
    { id: 'phrases', target, state: { visible: true, items: [{ id: 'item', title: 'Phrase', appendText }] } },
  ] });
  assert.deepEqual(await publish('B'), { ok: true, observed: [true] });
  await f.until(() => desktop.received[0]!.length === 2, 'the subscribed Desktop gets the published phrase');
  const change = desktop.received[0]![1]!.updates[0]!;
  assert.deepEqual(change.state.items, [{ id: 'item', title: 'Phrase', appendText: 'B' }]);
  const dynamic = { ...plain, contributionId: 'phrases', itemId: 'item', stateRevision: change.revision };
  assert.deepEqual(await desktop.sync(0, dynamic), { op, ok: true, text: 'B' });
  const replay = await desktop.renderer(0, '2', interests) as Pick<Frame, 'updates'>;
  assert.deepEqual(replay.updates.find(u => u.revision === change.revision), change);
  const legacy = await f.openWindow('secondary');
  assert.deepEqual((await legacy.subscribe('1', interests)).body.result, { updates: [] });
  await publish('C');
  assert.deepEqual(await desktop.sync(0, dynamic), stale);
  assert.deepEqual(legacy.received, []);
  assert.deepEqual(await desktop.sync(0, published), { op, ok: true, text: 'A' });
  await f.runtime.setEnabled(f.id, false, ghostInstallApprovalToken(approval));
  assert.deepEqual(await desktop.sync(0, published), stale);
  assert.deepEqual(await desktop.sync(0), { ghosts: ['cached'] });
});

test('a subscribed original window receives only its own control state through the Host page bridge and event stream', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const b = await f.openWindow('secondary');
  const statusA = { instanceId: f.id, id: 'status', sessionId: 'sess-a' };
  const statusB = { instanceId: f.id, id: 'status', sessionId: 'sess-b' };
  const header = { instanceId: f.id, id: 'header', sessionId: null };

  assert.deepEqual(await f.bridge.api.ping(), { ok: true, id: f.id }, 'with no subscriber the Host ping reports no consumers');
  assert.deepEqual(await f.bridge.api.ui.updateContribution('status', () => ({ title: 'idle' }), { sessionId: 'sess-a' }),
    { ok: true, observed: false });

  const subA = await a.subscribe('1', [statusA, header]);
  assert.equal(subA.status, 200, JSON.stringify(subA.body));
  assert.deepEqual(subA.body.result, { updates: [] });
  const subB = await b.subscribe('1', [statusB, header]);
  assert.equal(subB.status, 200, JSON.stringify(subB.body));
  await f.until(() => f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-b' }), 'ui-consumers reached the page');
  assert.equal(f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), true);
  assert.equal(f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-c' }), false);

  const pinged = await f.bridge.api.ping() as { nativeUiConsumers?: unknown[] };
  assert.deepEqual(pinged.nativeUiConsumers?.map(entry => JSON.stringify(entry)).sort(),
    [header, statusA, statusB].map(entry => JSON.stringify({ ...entry })).sort(), 'the Host ping carries the live demand');
  const capabilities = await f.raw({ type: 'host-request', kind: 'capabilities' }) as { surfaces?: { nativeUi?: unknown } };
  assert.equal(capabilities.surfaces?.nativeUi, true);

  assert.deepEqual(await f.bridge.api.ui.updateContribution('status', () => ({ title: 'A ready' }), { sessionId: 'sess-a' }),
    { ok: true, observed: true });
  await f.until(() => a.received.length === 1, 'window A received its update');
  await f.settle();
  assert.equal(a.received[0]!.epoch, '1');
  assert.deepEqual(a.received[0]!.updates.map(update => update.state), [{ title: 'A ready' }]);
  assert.equal(b.received.length, 0, 'a different target never reaches the other window');
  assert.equal(b.frames.length, 0, 'the other window stream carries no foreign frame');

  assert.deepEqual(await f.bridge.api.ui.updateContribution('header', () => ({ value: 'shared' })), { ok: true, observed: true });
  await f.until(() => a.received.length === 2 && b.received.length === 1, 'both windows observing the same target receive it');
  assert.deepEqual(b.received[0]!.updates.map(update => update.state), [{ value: 'shared' }]);

  const batch = await f.raw({ type: 'ui-state-update', updates: [
    { id: 'status', target: { sessionId: 'sess-b' }, state: { title: 'B ready' } },
    { id: 'status', target: { sessionId: 'sess-c' }, state: { title: 'nobody' } },
    { id: 'body', state: { title: 'body' } },
  ] });
  assert.deepEqual(batch, { ok: true, observed: [true, false, false] }, 'each batch item reports its own observation');
  await f.until(() => b.received.length === 2, 'window B received its batch item');
  await f.settle();
  assert.equal(a.received.length, 2);

  const resubscribed = await a.subscribe('2', [statusA, header]);
  assert.deepEqual(resubscribed.body.result?.updates.map(update => update.state).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
    [{ title: 'A ready' }, { value: 'shared' }], 'a resubscription replays the retained state for the same authority');
  const stale = await a.subscribe('2', [statusA]);
  assert.notEqual(stale.status, 200);
  assert.match(JSON.stringify(stale.body), /MCP_APP_STALE_INTEREST/);
  const malformed = await a.subscribe('01', [statusA]);
  assert.notEqual(malformed.status, 200);

  const forged = await a.subscribe('3', [statusB], b.docId);
  assert.notEqual(forged.status, 200, 'a request may not claim another window document');
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'B again' }), { sessionId: 'sess-b' });
  await f.until(() => b.received.length === 3, 'window B still receives after the forged attempt');
  await f.settle();
  assert.equal(a.received.some(frame => frame.updates.some(update => update.state.title === 'B again')), false);

  const web = await a.subscribe('4', [statusB], undefined, { origin: 'https://remote.invalid' });
  assert.notEqual(web.status, 200, 'a non-native caller cannot subscribe for a window');

  const dropped = await a.subscribe('5', [header]);
  assert.equal(dropped.status, 200);
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', target: { sessionId: 'sess-a' }, state: { title: 'gone' } }] }),
    { ok: true, observed: [false] }, 'an unsubscribed target is no longer observed');
  await f.settle();
  assert.equal(a.received.some(frame => frame.updates.some(update => update.state.title === 'gone')), false);
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the page learned the narrowed demand');
});

test('undeclared, body-only and disabled contributions are never subscribed or observed', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const sub = await a.subscribe('1', [
    { instanceId: f.id, id: 'missing', sessionId: null },
    { instanceId: f.id, id: 'body', sessionId: null },
    { instanceId: 'other-plugin', id: 'status', sessionId: null },
    { instanceId: f.id, id: 'status', sessionId: null },
  ]);
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  const pinged = await f.bridge.api.ping() as { nativeUiConsumers?: unknown[] };
  assert.deepEqual(pinged.nativeUiConsumers, [{ instanceId: f.id, id: 'status', sessionId: null }]);
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [
    { id: 'missing', state: { title: 'x' } }, { id: 'body', state: { title: 'x' } }, { id: 'status', state: { title: 'ok' } },
  ] }), { ok: true, observed: [false, false, true] });
  await f.until(() => a.received.length === 1, 'only the declared control state arrives');
  await assert.rejects(f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 7 } }] }), /MCP_APP_INVALID_CONTROL_STATE/);

  await f.runtime.setEnabled(f.id, false, ghostInstallApprovalToken(f.runtime.getGhostReadOnly(f.id)!.approval));
  const disabled = await a.subscribe('2', [{ instanceId: f.id, id: 'status', sessionId: null }]);
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body.result, { updates: [] }, 'a disabled plugin replays nothing');
  await f.settle();
  assert.equal(a.received.length, 1, 'nothing reaches the window after the plugin is disabled');
});

test('an install generation, account generation, hold, reload and disconnect each retire the old subscription', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const status = { instanceId: f.id, id: 'status', sessionId: null };
  assert.equal((await a.subscribe('1', [status])).status, 200);
  await f.bridge.api.ping();
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'v1' } }] }), { ok: true, observed: [true] });
  await f.until(() => a.received.length === 1, 'v1 arrives');

  f.state.held = true;
  await assert.rejects(f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'held' } }] }), /HOST_PROFILE_IN_USE_BY_DESKTOP|PLUGIN_PAGE_UNAVAILABLE/);
  const heldSubscribe = await a.subscribe('2', [status]);
  assert.notEqual(heldSubscribe.status, 200, 'no subscription is accepted while the profile is held');
  f.state.held = false;
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'after hold' } }] }), { ok: true, observed: [true] });
  await f.until(() => a.received.length === 2, 'the original subscription survives a released hold');

  const before = ghostInstallApprovalToken(f.runtime.getGhostReadOnly(f.id)!.approval);
  const updated = await f.manager.update(await f.archive('1.0.1'), { namespace: 'local', uiCapabilityApproved: true, expectedInstalledApproval: before } as never);
  assert.ok('ghost' in updated, JSON.stringify(updated));
  assert.notEqual(ghostInstallApprovalToken(f.runtime.getGhostReadOnly(f.id)!.approval), before);
  await assert.rejects(f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'old page' } }] }), /PLUGIN_PAGE_UNAVAILABLE/,
    'the page of the previous install generation cannot publish');
  await f.attachPage();
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'stale generation' } }] }),
    { ok: true, observed: [false] }, 'the previous install generation no longer authorises the window subscription');
  assert.equal((await f.bridge.api.ping() as { nativeUiConsumers?: unknown }).nativeUiConsumers, undefined);
  const regenerated = await a.subscribe('3', [status]);
  assert.equal(regenerated.status, 200);
  assert.deepEqual(regenerated.body.result, { updates: [] }, 'state from the previous generation is not replayed');

  const reloadedOld = a.docId;
  a.leaveDocument();
  await a.retire();
  await f.settle();
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'after reload' } }] }), { ok: true, observed: [false] },
    'a retired document stops observing immediately');
  assert.equal(a.received.some(frame => frame.updates.some(update => update.state.title === 'after reload')), false);
  const late = await a.subscribe('4', [status], reloadedOld);
  assert.notEqual(late.status, 200, 'a late request from the retired document is refused');

  const c = await f.openWindow('main');
  assert.equal((await c.subscribe('1', [status])).status, 200);
  c.disconnect();
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: null }), 'the disconnected document demand is withdrawn');
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'after disconnect' } }] }), { ok: true, observed: [false] },
    'a disconnected stream releases its document subscription');

  const d = await f.openWindow('main');
  assert.equal((await d.subscribe('1', [status])).status, 200, 'a reconnected window subscribes again');
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'reconnected' } }] }), { ok: true, observed: [true] });
  await f.until(() => d.received.length === 1, 'the reconnected window receives');

  commitVolatileAppSession('cloud', 'plugin-ui-owner', true);
  assert.deepEqual(await f.raw({ type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'next generation' } }] }).catch(() => ({ ok: true, observed: [false] })),
    { ok: true, observed: [false] }, 'an account generation change retires the window subscription');
  await f.settle();
  assert.equal(d.received.length, 1);
});

test('plugin card calls reach the Host only from a current proven window and writes stop during a hold', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const b = await f.openWindow('secondary');
  assert.equal((await a.app('open')).status, 200);
  assert.equal((await a.app('poll')).status, 200);
  assert.equal((await b.app('open')).status, 200);
  const [first, second, other] = f.appCalls;
  assert.equal(first!.window.key, second!.window.key, 'one document is one caller');
  assert.notEqual(first!.window.key, other!.window.key, 'another window is another caller');
  assert.equal((await a.app('message', { message: 'x'.repeat(3 * 1024 * 1024) })).status, 200, 'a large page message fits');
  assert.equal(f.appCalls.length, 4);

  assert.notEqual((await a.app('open', {}, b.docId)).status, 200, 'a window cannot speak for another document');
  const unproven = await f.openWindow('main', { unproven: true });
  assert.notEqual((await unproven.app('open')).status, 200);
  f.state.held = true;
  for (const action of ['open', 'open-resource', 'message', 'teardown', 'resume', 'host-result', 'save-result'])
  {
    const refused = f.state.refused;
    const reply = await a.app(action);
    assert.notEqual(reply.status, 200, action);
    assert.equal(isMcpAppHostBusy(reply.body.error?.message), true, `${action} reports a busy Host`);
    assert.equal(f.state.refused, refused + 1, `${action} is stopped by the write gate`);
  }
  const refused = f.state.refused;
  const waiting = await a.app('poll');
  assert.match(waiting.body.error?.message ?? '', /MCP_APP_HOST_BUSY/, 'an open card is told to wait, not that it is gone');
  assert.equal(f.state.refused, refused, 'a read does not ask for the write right');
  f.state.held = false;
  assert.equal(f.appCalls.length, 4, 'nothing above reached the plugin service');
  assert.equal((await a.app('poll')).status, 200, 'the same card continues after the hold');
  const overtaken = async (action: string, ended: boolean) => {
    const release = Promise.withResolvers<void>();
    f.hostCalls.app = release.promise;
    const count = f.appCalls.length;
    const inFlight = a.app(action);
    await f.until(() => f.appCalls.length === count + 1, `${action} reached the plugin service`);
    f.state.held = true;
    if (ended) f.state.held = false;
    release.resolve();
    const reply = await inFlight;
    f.state.held = false;
    assert.notEqual(reply.status, 200, `${action} overtaken by a hold is not delivered`);
    return { busy: isMcpAppHostBusy(reply.body.error?.message), closes: /MCP_APP_(?!HOST_BUSY)/.test(JSON.stringify(reply.body)) };
  };
  assert.equal((await overtaken('poll', false)).closes, false, 'the desktop asks again instead of closing the card');
  assert.deepEqual(await overtaken('poll', true), { busy: true, closes: false }, 'a hold that has already ended does not close the card');
  assert.equal((await overtaken('message', true)).busy, false, 'a message that already ran is never offered for a retry');
  assert.equal((await a.app('poll')).status, 200);

  const c = await f.openWindow('main');
  assert.equal((await c.app('open')).status, 200);
  await c.retire();
  await f.settle();
  const retired = f.appCalls.at(-1)!.window;
  assert.throws(() => retired.assertCurrent());
  assert.equal(retired.signal.aborted, true);
  assert.notEqual((await c.app('poll')).status, 200, 'a refreshed page cannot use its earlier document');

  const d = await f.openWindow('main');
  assert.equal((await d.app('open')).status, 200);
  const before = f.appCalls.length;
  const live = f.appCalls.at(-1)!.window;
  commitVolatileAppSession('cloud', 'plugin-ui-owner', true);
  assert.notEqual((await d.app('poll')).status, 200, 'an account change refuses the old window');
  assert.throws(() => live.assertCurrent());
  assert.equal(live.send('plugin-ui:action', { kind: 'draft', requestId: 'late' }), false);
  assert.equal(f.appCalls.length, before);
});

test('a detached sidebar window opens plugin pages without gaining any other window right', async t => {
  const f = await createFixture(t);
  const main = await f.openWindow('main');
  const side = await f.openWindow('main', { unproven: true });
  assert.match((await side.app('open')).body.error?.message ?? '', /MCP_APP_VIEW_UNAVAILABLE/, 'an unproven window that is no sidebar stays refused');
  assert.equal(f.appCalls.length, 0);
  assert.equal((await side.app('open', {}, undefined, true)).status, 200);
  assert.equal((await side.app('poll', {}, undefined, true)).status, 200);
  const { window } = f.appCalls[0]!;
  assert.equal(window.send('plugin-ui:action', { kind: 'save-file', requestId: 'save' }), true);
  await f.until(() => side.pushes.length === 1, 'the sidebar window received its own action');
  assert.deepEqual(main.pushes, []);
  const interest = await side.subscribe('1', [{ instanceId: f.id, id: 'status', sessionId: null }]);
  assert.notEqual(interest.status, 200, 'the sidebar window is still no proven window elsewhere');
  assert.notEqual((await side.app('open', {}, main.docId, true)).status, 200, 'it cannot speak for the main window');
  await side.retire();
  await f.settle();
  assert.throws(() => window.assertCurrent());
  assert.equal(window.send('plugin-ui:action', { kind: 'save-file', requestId: 'late' }), false);
  assert.notEqual((await side.app('poll', {}, undefined, true)).status, 200);
  assert.equal(f.appCalls.length, 2);
});

test('a capture stream document stays refused even when it calls itself a sidebar window', async () => {
  const owner = { dataOwnerId: 'capture-owner', ownerGeneration: 1 };
  const confirmations = createHostConfirmations({ current: () => true, onRegistered() {}, onCaptureTrafficRegistered() {} });
  const calls: unknown[] = [];
  const invoke = createPluginUiAppInvoker({
    plugins: { current: () => true }, targetedConfirmations: confirmations, hostWriteRefusal: () => null,
    captureDocument: (request: never) => confirmations.captureDocument(request, () => owner, { assertCurrent() {} }),
    pluginGateway: { windowApps: { async invoke(_window: unknown, request: unknown) { calls.push(request); return {}; } } },
  } as never);
  const connection = confirmations.connect('local', () => true)!;
  const open = async (document: string, capture: boolean) => {
    const send = Object.assign(() => true, capture ? { bindCaptureTrafficWindow: () => ({}) } : {});
    const request = { caller: 'local', nativeHostInstance: 'host', callerDocument: document, owner, signal: new AbortController().signal,
      assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
    assert.equal(connection.registerDocument(document, owner, send as never)!.bindAuthenticatedRequest(request as never), true);
    return invoke([{ action: 'open', sideWindow: true }], request as never);
  };
  await assert.rejects(open('capture-document', true), /MCP_APP_VIEW_UNAVAILABLE/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await open('sidebar-document', false), {});
  assert.equal(calls.length, 1);
});

test('a page action reaches only the window that asked, including a long draft', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const b = await f.openWindow('secondary');
  await a.app('open');
  await b.app('open');
  const { window } = f.appCalls[0]!;
  const text = 'long draft '.repeat(11_000);
  for (let index = 0; index < 4; index += 1)
    assert.equal(window.send('plugin-ui:action', { kind: 'draft', requestId: `request-${index}`, text }), true, 'a slow reader is still a delivery');
  await f.until(() => a.pushes.length === 4, 'the asking window received every action');
  assert.deepEqual({ ...a.pushes[0]!.payload, text: undefined }, { kind: 'draft', requestId: 'request-0', text: undefined,
    document: a.docId, streamId: a.streamId, ownerStamp: getActiveDataOwnerPushStamp() });
  assert.equal(a.pushes[0]!.channel, 'plugin-ui:action');
  assert.equal(a.pushes[0]!.payload.text, text);
  assert.deepEqual(b.pushes, []);
  assert.equal((await a.app('poll')).status, 200, 'the stream stayed connected');
});

test('a window stream that did not negotiate plugin UI frames cannot subscribe', async t => {
  const f = await createFixture(t);
  const legacy = await f.openWindow('main', { pluginUi: false });
  const refused = await legacy.subscribe('1', [{ instanceId: f.id, id: 'status', sessionId: null }]);
  assert.notEqual(refused.status, 200, JSON.stringify(refused.body));
  const pinged = await f.bridge.api.ping() as { nativeUiConsumers?: unknown[] };
  assert.equal(pinged.nativeUiConsumers, undefined, 'no demand reaches the page from an unnegotiated window');
  assert.deepEqual(await f.bridge.api.ui.updateContribution('status', () => ({ title: 'x' })), { ok: true, observed: false });
  assert.equal(f.delivered.some(message => (message as { type?: string })?.type === 'ui-consumers'), false);

  const unproven = await f.openWindow('main', { unproven: true });
  const claimed = await unproven.subscribe('1', [{ instanceId: f.id, id: 'status', sessionId: null }]);
  assert.notEqual(claimed.status, 200, 'a document without a proven original window cannot subscribe');
  assert.equal(f.delivered.some(message => (message as { type?: string })?.type === 'ui-consumers'), false);
});

test('through the real Desktop proxy a stream switch sends nothing implicitly and old frames or replies never reach a window', async t => {
  const f = await createFixture(t);
  const d = await f.openDesktop();
  const statusA = { instanceId: f.id, id: 'status', sessionId: 'sess-a' };
  const statusB = { instanceId: f.id, id: 'status', sessionId: 'sess-b' };
  const window = d.received[0]!;

  assert.deepEqual(await d.renderer(0, '2', [statusA]), { updates: [] });
  await f.until(() => f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the proxied interest reached the page');
  await assert.rejects(d.renderer(0, '1', [statusB]), /MCP_APP_STALE_INTEREST|PRECONDITION_FAILED/);
  await assert.rejects(d.renderer(0, 'x', [statusB]), /MCP_APP_INVALID_REQUEST|INVALID_PARAMS/);
  const calls = f.hostCalls.subscribe;
  await assert.rejects(d.renderer(0, '9', [statusB], { forged: true }), /PERMISSION_DENIED/);
  assert.equal(f.hostCalls.subscribe, calls, 'an untrusted sender never reached the Host');
  await f.settle();
  assert.equal(f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-b' }), false);
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'first stream' }), { sessionId: 'sess-a' });
  await f.until(() => window.length === 1, 'the first stream delivered');
  assert.equal(window[0]!.epoch, '2');

  const first = await d.switchStream({ keepOld: true });
  await f.settle();
  assert.equal(f.hostCalls.subscribe, calls, 'the reconnect sent no implicit subscription');
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'old stream only' }), { sessionId: 'sess-a' });
  await f.until(() => first.old!.frames.length === 2, 'the still-open old stream received its frame');
  await f.settle();
  assert.equal(window.length, 1, 'the superseded stream frame never reached the window');
  assert.equal(first.next.frames.length, 0);
  first.old!.stop();
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the ended stream retired its subscription');
  await assert.rejects(d.renderer(0, '3', [statusA]), /PERMISSION_DENIED|window lifetime/,
    'the Host keeps the document bound to the stream that opened it');

  d.navigate(0);
  assert.deepEqual(await d.renderer(0, '1', [statusA]), { updates: [] }, 'the new document subscribes explicitly on the current stream');
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'current stream' }), { sessionId: 'sess-a' });
  await f.until(() => window.length === 2, 'the current stream delivered to the new document');
  assert.deepEqual(window[1]!.updates.map(u => u.state), [{ title: 'current stream' }]);

  const gate = Promise.withResolvers<void>();
  f.hostCalls.hold = gate.promise;
  const inFlight = d.renderer(0, '2', [statusA, statusB]);
  await f.until(() => f.hostCalls.hold === undefined, 'the request reached the Host');
  await d.switchStream();
  gate.resolve();
  await assert.rejects(inFlight, /CONNECTION_CANCELLED|PERMISSION_DENIED|MCP_APP_VIEW_UNAVAILABLE|OWNER_CHANGED/);
  await f.settle();
  assert.equal(f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-b' }), false, 'the late reply of the old stream changed nothing');
  assert.equal(window.length, 2, 'the late reply never reached the window');

  d.navigate(0);
  assert.deepEqual(await d.renderer(0, '1', [statusA]), { updates: [] });
  assert.deepEqual(await d.renderer(0, '2', []), { updates: [] });
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'unsubscribe reached the page');
  const before = f.hostCalls.subscribe;
  await d.switchStream();
  await f.settle();
  assert.equal(f.hostCalls.subscribe, before);
  assert.equal(f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), false, 'a legitimate unsubscribe stays in force');
});

test('through the real Desktop proxy two windows resubscribe only with new documents and an account switch leaves nothing behind', async t => {
  const f = await createFixture(t);
  const d = await f.openDesktop();
  const statusA = { instanceId: f.id, id: 'status', sessionId: 'sess-a' };
  const statusB = { instanceId: f.id, id: 'status', sessionId: 'sess-b' };
  const shared = { instanceId: f.id, id: 'header', sessionId: null };
  await d.renderer(0, '1', [statusA, shared]);
  await d.renderer(1, '1', [statusB, shared]);
  await f.until(() => f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-b' }), 'both windows subscribed');
  await f.bridge.api.ui.updateContribution('header', () => ({ title: 'shared' }), { sessionId: null });
  await f.until(() => d.received.every(list => list.length === 1), 'the same target reached both windows');
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'B only' }), { sessionId: 'sess-b' });
  await f.until(() => d.received[1]!.length === 2, 'a different target reached only window B');
  assert.equal(d.received[0]!.length, 1);

  const calls = f.hostCalls.subscribe;
  await d.switchStream();
  await f.until(() => !f.bridge.api.ui.hasConsumers('header', { sessionId: null }), 'the ended stream retired both subscriptions');
  assert.equal(f.hostCalls.subscribe, calls, 'no window was resubscribed implicitly');
  d.navigate(0);
  d.navigate(1);
  await d.renderer(0, '1', [statusA, shared]);
  await d.renderer(1, '1', [statusB]);
  await f.until(() => f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-b' }), 'both new documents subscribed');
  await f.bridge.api.ui.updateContribution('header', () => ({ title: 'shared again' }), { sessionId: null });
  await f.until(() => d.received[0]!.length === 2, 'window A received the shared target');
  await f.settle();
  assert.equal(d.received[1]!.length, 2, 'window B no longer asked for the shared target');

  const beforeSwitch = d.received.map(list => list.length);
  commitVolatileAppSession('cloud', 'plugin-ui-owner', true);
  await assert.rejects(f.bridge.api.ui.updateContribution('status', () => ({ title: 'stale owner' }), { sessionId: 'sess-b' }),
    /PLUGIN_PAGE_UNAVAILABLE/, 'the page of the previous account generation cannot publish');
  await f.settle();
  assert.deepEqual(d.received.map(list => list.length), beforeSwitch, 'no window received anything after the account switch');
  const switched = f.hostCalls.subscribe;
  await d.switchStream();
  await f.settle();
  assert.equal(f.hostCalls.subscribe, switched, 'nothing from the previous account generation was sent again');
  d.navigate(1);
  await assert.rejects(d.renderer(1, '1', [statusB]), /MCP_APP_VIEW_UNAVAILABLE|PRECONDITION_FAILED/,
    'the runtime of the previous account generation serves no new subscription');
  assert.deepEqual(d.received.map(list => list.length), beforeSwitch);
});

test('after a Host restart nothing is replayed and an explicit subscription works once the proxy has reattached', async t => {
  const f = await createFixture(t);
  const d = await f.openDesktop({ pinned: false });
  const statusA = { instanceId: f.id, id: 'status', sessionId: 'sess-a' };
  assert.deepEqual(await d.renderer(0, '2', [statusA]), { updates: [] });
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'before restart' }), { sessionId: 'sess-a' });
  await f.until(() => d.received[0]!.length === 1, 'the first instance delivered');
  const old = d.state.stream!;

  await f.restartHost('header');
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the stopped instance released its subscription');
  const calls = f.hostCalls.subscribe;
  await d.switchStream();
  await f.settle();
  assert.equal(f.hostCalls.subscribe, calls, 'the reattach sent no implicit subscription');
  assert.equal(d.relay(old.frames[0] as never), false, 'a frame from the stopped instance is dropped');
  assert.deepEqual(d.received[0]!.length, 1);
  await assert.rejects(d.renderer(0, '3', [statusA]), /CONNECTION_FAILED/, 'the first call after a restart only reattaches the proxy');
  const resumed = await d.renderer(0, '3', [statusA]) as { updates: unknown[] };
  assert.ok(Array.isArray(resumed.updates));
  await f.until(() => f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the explicit subscription reached the new instance');
  await f.bridge.api.ui.updateContribution('status', () => ({ title: 'after restart' }), { sessionId: 'sess-a' });
  await f.until(() => d.received[0]!.length === 2, 'the new instance delivered');
  assert.deepEqual(d.received[0]!.at(-1)!.updates.map(u => u.state), [{ title: 'after restart' }]);
  assert.ok(d.received[0]![1]!.updates[0]!.revision > d.received[0]![0]!.updates[0]!.revision);
  assert.notEqual(d.state.stream!.instance, old.instance);
});

test('after a Host restart a pinned Desktop proxy sends nothing implicitly and refuses the new instance', async t => {
  const f = await createFixture(t);
  const d = await f.openDesktop();
  const statusA = { instanceId: f.id, id: 'status', sessionId: 'sess-a' };
  assert.deepEqual(await d.renderer(0, '1', [statusA]), { updates: [] });
  await f.restartHost('paired');
  await f.until(() => !f.bridge.api.ui.hasConsumers('status', { sessionId: 'sess-a' }), 'the stopped instance released its subscription');
  const calls = f.hostCalls.subscribe;
  await d.switchStream();
  await f.settle();
  assert.equal(f.hostCalls.subscribe, calls);
  await assert.rejects(d.renderer(0, '2', [statusA]), /CONNECTION_FAILED|CONNECTION_CANCELLED/);
  assert.equal(f.hostCalls.subscribe, calls, 'the pinned proxy never reached the new instance');
  assert.deepEqual(d.received[0], []);
});

test('a long plugin action uses the same window checks as every other plugin call', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const forged = await f.openWindow('main', { unproven: true });
  assert.equal((await a.app('open')).status, 200);
  assert.equal((await a.app('plugin-action')).status, 200);
  assert.equal(f.appCalls[0]!.window.key, f.appCalls[1]!.window.key);
  assert.equal((await a.app('plugin-action', { input: { text: 'x'.repeat(2 * 1024 * 1024) } })).status, 200);
  assert.notEqual((await forged.app('plugin-action')).status, 200);
  assert.notEqual((await forged.app('plugin-action', {}, a.docId)).status, 200);
  f.state.held = true;
  assert.ok(isMcpAppHostBusy(new Error((await a.app('plugin-action')).body.error?.message)));
  assert.equal(f.appCalls.length, 3);
});

test('signing out voids the window of a running plugin action before it waits for open requests', async t => {
  const f = await createFixture(t);
  const a = await f.openWindow('main');
  const gate = Promise.withResolvers<void>();
  f.hostCalls.app = gate.promise;
  const running = a.app('plugin-action');
  await f.until(() => f.appCalls.length === 1, 'the action reached the plugin service');
  assert.equal(f.appCalls[0]!.window.signal.aborted, false);
  f.freeze();
  assert.equal(f.appCalls[0]!.window.signal.aborted, true);
  gate.resolve();
  assert.notEqual((await running).status, 200);
});

test('settings go through the real gateway to the plugin that declares them and stop during a hold', async t => {
  const f = await createFixture(t);
  const gateway = createHostPluginGateway({
    runtime: f.runtime, profileDir: f.profile, ownerId: f.ownerId, version: 'test', assertWritable: f.assertWritable,
    isProfileHeld: () => f.state.held, credentials: { encrypt: (value: string) => value, decrypt: (value: string) => value, read: () => null },
    getSession: () => undefined, restoreSession: async () => { throw new Error('SESSION_NOT_FOUND'); }, cards: {},
  } as never);
  t.after(() => gateway.close());
  await gateway.refresh();
  const window: PluginAppWindow = { key: {}, signal: new AbortController().signal, assertCurrent() {}, send: () => true };
  const settings = (operation: string, patch?: Record<string, unknown>) => gateway.windowApps.invoke(window, { action: 'plugin-settings', sessionId: null,
    input: { op: 'plugin-settings', instanceId: f.id, operation, patch }, sideWindow: false,
    environment: { region: 'global', window: { visible: true, focused: true } } }) as Promise<{ state?: { value: unknown } }>;
  assert.deepEqual((await settings('get')).state?.value, { color: 'red' });
  f.runtime.kv.write(f.id, { own: 'data' });
  assert.deepEqual((await settings('update', { color: 'blue' })).state?.value, { color: 'blue' });
  assert.deepEqual(f.runtime.kv.read(f.id), { own: 'data', color: 'blue' });
  assert.deepEqual(f.published.filter(([channel]) => channel === 'app-settings:changed').at(-1),
    ['app-settings:changed', { section: `plugins.${f.id}`, ownerStamp: getActiveDataOwnerPushStamp() }]);
  assert.throws(() => f.runtime.kv.write(f.id, { color: 5 }), /Invalid registered setting/);
  f.state.held = true;
  await assert.rejects(settings('update', { color: 'green' }));
  await assert.rejects(settings('reset'));
  f.state.held = false;
  assert.deepEqual(f.runtime.kv.read(f.id), { own: 'data', color: 'blue' });
  assert.deepEqual((await settings('reset')).state?.value, { color: 'red' });
  assert.deepEqual(f.runtime.kv.read(f.id), { own: 'data' });
});

test('through the real gateway a hold stops the clock of a question the window has already answered', async t => {
  const f = await createFixture(t);
  let generation = 0;
  const gateway = createHostPluginGateway({
    runtime: f.runtime, profileDir: f.profile, ownerId: f.ownerId, version: 'test', assertWritable: f.assertWritable,
    isProfileHeld: () => f.state.held, profileHoldGeneration: () => generation,
    credentials: { encrypt: (value: string) => value, decrypt: (value: string) => value, read: () => null },
    getSession: () => undefined, restoreSession: async () => { throw new Error('SESSION_NOT_FOUND'); }, cards: {},
  } as never);
  t.after(() => gateway.close());
  await gateway.refresh();
  const sent: Array<{ requestId: string }> = [];
  const window: PluginAppWindow = { key: {}, signal: new AbortController().signal, assertCurrent() {},
    send(_channel, payload) { sent.push(payload as { requestId: string }); return true; } };
  const call = (input: { op: string } & Record<string, unknown>) => gateway.windowApps.invoke(window, { action: input.op, sessionId: null, input,
    sideWindow: false, environment: { region: 'global', window: { visible: true, focused: true } } });
  const { viewId } = await call({ op: 'open-resource', openId: 'open-page', source: { instanceId: f.id, viewId: 'page' } }) as { viewId: string };
  const message = (body: Record<string, unknown>) => call({ op: 'message', viewId, message: { jsonrpc: '2.0', ...body } });
  await message({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {} } });
  await message({ method: 'ui/notifications/initialized' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pass = (count: number) => { for (let second = 0; second < count; second += 1) t.mock.timers.tick(1_000); };
  const ask = async (id: number) => {
    await message({ id, method: 'tools/call', params: { name: 'cindy.ui.open', arguments: { viewId: 'page' } } });
    while (sent.length < id - 1) await new Promise(resolve => setImmediate(resolve));
  };
  const answer = async (id: number) => {
    await call({ op: 'host-result', requestId: sent.at(-1)!.requestId, result: { opened: id } });
    for (let after = 0; ;) {
      const events = await call({ op: 'poll', viewId, after }) as Array<{ seq: number; message?: { id?: number; method?: string } }>;
      const reply = events.find(event => event.message?.id === id && event.message.method === undefined);
      if (reply) return JSON.stringify(reply.message);
      after = events.at(-1)?.seq ?? after;
    }
  };
  await ask(2);
  f.state.held = true;
  pass(5 * 60);
  f.state.held = false;
  assert.match(await answer(2), /opened/, 'a long hold');
  await ask(3);
  pass(29);
  generation += 1;
  pass(3);
  assert.match(await answer(3), /opened/, 'a hold between two checks');
  t.mock.timers.reset();
});

test('through the real gateway viewer-side remote open-resource runs plugin tools with remote deviceId, never restores a same-id local session, and invalidates on disconnect or account change', async t => {
  const f = await createFixture(t);
  const remoteArchive = await writeTestCindyPackage(path.join(f.profile, 'remote-viewer.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'remote-viewer',
    name: 'Remote Viewer',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    launch: 'resident',
    sessionContext: true,
    agent: { hostTools: ['history'] },
    tools: [{ name: 'inspect', description: 'Inspect remote task', parameters: { type: 'object' } }],
    mcpApps: {
      ui: {
        resources: [{ uri: 'ui://remote-view', file: 'ui/view.html' }],
        tools: { inspect: { resourceUri: 'ui://remote-view' } },
      },
      host: {
        views: [{ id: 'remote-pop', title: 'Remote Pop', resourceUri: 'ui://remote-view', scope: 'task' }],
        contributions: [
          { id: 'remote-btn', title: 'Remote', position: 'statusbar', kind: 'button', view: 'remote-pop', presentation: 'popover', remoteSessions: true },
        ],
      },
    },
  }, { 'main.js': '', 'ui/view.html': '<p>remote-viewer</p>' });
  const installed = await f.manager.install(remoteArchive, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const viewerId = installedGhostStoragePart(installed.ghost);
  await f.runtime.reconcile();

  const sharedSessionId = 'same-id-as-local-session';
  f.db.prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)').run(sharedSessionId, 'active', 'desktop');

  let restoreCalls = 0;
  let targetAvailable = true;
  let closeEpoch = 1;
  let remoteLinkCurrent = true;
  const toolRequests: Array<{ ghostId: string; tool: string; sessionId?: string; injectedContext?: { session_id?: string | null; device_id?: string; workdir?: string | null; workdir_is_local?: boolean } }> = [];
  const origCallGhostTool = f.runtime.dispatcher.callGhostTool.bind(f.runtime.dispatcher);
  f.runtime.dispatcher.callGhostTool = async (request) => {
    if (request.ghostId === viewerId) {
      const injectedContext = (request.args as { session_context?: { session_id?: string | null; device_id?: string; workdir?: string | null; workdir_is_local?: boolean } } | undefined)?.session_context;
      toolRequests.push({
        ghostId: request.ghostId,
        tool: request.tool,
        sessionId: request.sessionId,
        injectedContext,
      });
      return { ok: true, result: { inspected: request.sessionId, deviceId: injectedContext?.device_id } };
    }
    return origCallGhostTool(request);
  };

  const remoteLink = {
    isRemotePluginTargetAvailable: (deviceId: string) => targetAvailable && deviceId === 'device-b',
    getRemoteLinkCloseEpoch: () => closeEpoch,
    invokeRemoteWorker: async (_peer: string, _channel: string, [sessionId]: unknown[], assertRequestCurrent?: () => void) => {
      assertRequestCurrent?.();
      return { ok: true, result: { id: sessionId, status: 'active', remoteHostId: null } };
    },
  };
  const remotePluginUi = createHostRemotePluginUi({
    link: () => remoteLink,
    canUseDeviceLink: () => remoteLinkCurrent,
    isCurrent: () => remoteLinkCurrent && f.runtime.current(),
  });

  const gateway = createHostPluginGateway({
    runtime: f.runtime,
    profileDir: f.profile,
    ownerId: f.ownerId,
    version: 'test',
    assertWritable: f.assertWritable,
    isProfileHeld: () => f.state.held,
    credentials: { encrypt: (value: string) => value, decrypt: (value: string) => value, read: () => null },
    getSession: () => undefined,
    restoreSession: async () => {
      restoreCalls += 1;
      throw new Error('LOCAL_SESSION_MUST_NOT_BE_RESTORED');
    },
    remotePluginUi,
    cards: {},
  } as never);
  t.after(() => gateway.close());
  await gateway.refresh();

  const window: PluginAppWindow = { key: {}, signal: new AbortController().signal, assertCurrent() {}, send: () => true };
  const call = (input: { op: string } & Record<string, unknown>) => gateway.windowApps.invoke(window, {
    action: input.op,
    sessionId: sharedSessionId,
    input,
    sideWindow: false,
    environment: { region: 'global', window: { visible: true, focused: true } },
  });

  const { viewId } = await call({
    op: 'open-resource',
    openId: 'remote-gw-1',
    source: { instanceId: viewerId, viewId: 'remote-pop' },
    deviceId: 'device-b',
  }) as { viewId: string };
  assert.ok(viewId);
  assert.equal(restoreCalls, 0);

  const message = (body: Record<string, unknown>) => call({ op: 'message', viewId, message: { jsonrpc: '2.0', ...body } });
  const waitReply = async (id: number) => {
    for (let after = 0; ;) {
      const events = await call({ op: 'poll', viewId, after }) as Array<{ seq: number; message?: { id?: number; method?: string; result?: unknown; error?: unknown } }>;
      const reply = events.find(event => event.message?.id === id && event.message.method === undefined);
      if (reply) return reply.message!;
      after = events.at(-1)?.seq ?? after;
    }
  };
  await message({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {} } });
  await message({ method: 'ui/notifications/initialized' });
  await message({ id: 2, method: 'tools/call', params: { name: 'inspect', arguments: {} } });
  const toolReply = await waitReply(2);
  assert.equal(restoreCalls, 0);
  assert.equal(toolRequests.length, 1);
  assert.equal(toolRequests[0]!.sessionId, sharedSessionId);
  assert.equal(toolRequests[0]!.injectedContext?.session_id, sharedSessionId);
  assert.equal(toolRequests[0]!.injectedContext?.device_id, 'device-b');
  assert.equal(toolRequests[0]!.injectedContext?.workdir_is_local, false);
  assert.match(JSON.stringify(toolReply), /same-id-as-local-session/);

  await assert.rejects(call({ op: 'plugin-action', instanceId: viewerId, id: 'remote-btn', deviceId: 'device-b' }), /MCP_APP_REMOTE_DEVICE_UNSUPPORTED/);

  targetAvailable = false;
  closeEpoch += 1;
  await message({ id: 3, method: 'tools/call', params: { name: 'inspect', arguments: {} } });
  await assert.rejects(waitReply(3), /MCP_APP_SESSION_UNAVAILABLE/);
  assert.equal(toolRequests.length, 1);

  targetAvailable = true;
  const second = await call({
    op: 'open-resource',
    openId: 'remote-gw-2',
    source: { instanceId: viewerId, viewId: 'remote-pop' },
    deviceId: 'device-b',
  }) as { viewId: string };
  await call({ op: 'message', viewId: second.viewId, message: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {} } } });
  await call({ op: 'message', viewId: second.viewId, message: { jsonrpc: '2.0', method: 'ui/notifications/initialized' } });

  commitVolatileAppSession('cloud', 'different-owner', true);
  remoteLinkCurrent = false;
  await assert.rejects(
    call({ op: 'message', viewId: second.viewId, message: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect', arguments: {} } } }),
    /PLUGIN_OWNER_CHANGED/,
  );
  assert.equal(toolRequests.length, 1);
  assert.equal(restoreCalls, 0);
});
