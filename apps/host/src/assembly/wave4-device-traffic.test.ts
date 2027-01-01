import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  HOST_WINDOW_KEY_HEADER,
  captureTrafficOpenSigningMessage,
  captureTrafficRetireSigningMessage,
  createHostIpcDocumentPolicy,
  hostIpcFingerprint,
  type CaptureTrafficStreamSpec,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureReporterKey, createTrafficHourStore } from '../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { startHostEventBridge } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import {
  createDesktopHostTrafficBridge,
  DEVICE_TRAFFIC_HOST_CHANNELS,
} from '../../../desktop/src/main/host-window-adapters/deviceTrafficHostBridgeCore.js';
import { HOST_PLUGIN_UI_ALIAS } from '../../../desktop/src/main/host-window-adapters/hostPluginUiWindowCore.js';
import {
  createHostWindowRoles,
  nativeWindowPublicKey,
  type CaptureTrafficWindowInput,
} from '../../../desktop/src/main/hostWindowRoleCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { MCP_APPS_INVOKE } from '../../../desktop/src/shared/mcpApps.js';
import type { ModelPageConnection } from '../../../desktop/src/shared/officialModelPaging.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { DEVICE_TRAFFIC_CHANNELS } from '../agent/wave4/deviceTrafficCore.js';
import { createLocalAgentOwner, type InstalledLocalAgent } from '../agent/wave4/localAgentOwnerCore.js';
import { createHostWindowKeyBinding, createWave4RuntimeOwners, type BatchThreePorts } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import type { PluginNativeUiDocument } from '../plugins/pluginNativeUiCore.js';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext, type HostAssemblySources } from './context.js';
import { createHostReplyScopes } from './manifest.js';
import { pluginUiFamily } from './plugin-ui.js';
import { wave4DeviceTrafficFamily } from './wave4-device-traffic.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';
import { createPluginUiSubscriber } from './wiring/plugins.js';
import { wireWave4DeviceTraffic } from './wiring/wave4-device-traffic.js';

const productionEntries: readonly HostIpcEntry[] = DEVICE_TRAFFIC_CHANNELS.map(channel => {
  const entry = HOST_IPC_ENTRIES.find(item => item.channel === channel);
  assert.ok(entry, `missing production HOST_IPC_ENTRIES registration for ${channel}`);
  return entry;
});

const businessChannel = 'plugin-market:list-sources';
const businessProbeEntry: HostIpcEntry = {
  channel: businessChannel,
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  params: [],
  result: { type: 'boolean' },
};

const routeEntries: readonly HostIpcEntry[] = [...productionEntries, businessProbeEntry];
const pluginUiEntries = HOST_IPC_FAMILIES['plugin-ui']!;
const [pluginUiEntry, pluginViewsEntry] = ['plugin-ui:native-interest', 'plugin-ui:views']
  .map(channel => pluginUiEntries.find(entry => entry.channel === channel)!) as [HostIpcEntry, HostIpcEntry];
const fingerprints = new Map([...routeEntries, ...pluginUiEntries].map(entry => [entry.channel, hostIpcFingerprint(entry)]));

function makeUuidV7(): string {
  const time = Date.now().toString(16).padStart(12, '0');
  const random = randomUUID();
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`;
}

async function setupProductionLoopback(
  context: TestContext,
  options: {
    readonly omitCaptureRegistrar?: boolean;
    readonly omitWindowPublicKey?: boolean;
    readonly windowKeyBinding?: ReturnType<typeof createHostWindowKeyBinding>;
    readonly fetchDecorator?: (base: typeof fetch) => typeof fetch;
    readonly pluginUi?: boolean;
  } = {},
) {
  const entries: readonly HostIpcEntry[] = options.pluginUi ? [...routeEntries, ...pluginUiEntries] : routeEntries;
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-device-traffic-prod-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);

  const state = { held: false, holdGeneration: 1, pending: false, businessCalls: 0 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    verifyRetirement: async dir => ({
      profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  t.after(occupancy.release);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'prod-traffic-owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const instanceId = `host-device-traffic-${randomUUID()}`;
  const token = randomUUID();
  const warnings: string[] = [];

  let activeConfirmations: ReturnType<typeof createHostConfirmations> | null = null;
  const wave4 = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission: () => lease,
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => {
      if (state.held) throwIpcError('PRECONDITION_FAILED', 'Profile is held');
      lease.assertCurrent();
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
    heldReason: () => (state.held
      ? { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' } as const
      : null),
    captureDocument: (req, currentLease) => activeConfirmations?.captureDocument(req, getActiveDataOwnerPushStamp, currentLease) ?? null,
    orca: () => null,
    maker: () => null,
  });

  const confirmations = options.omitCaptureRegistrar
    ? wave4.bindConfirmations(createHostConfirmations({ current: () => !state.pending }))
    : createWave4ConfirmationsWiring({
        current: () => !state.pending,
        bindConfirmations: wave4.bindConfirmations,
        registerSessionWindow: wave4.registerSessionWindow,
        groupRooms: {
          profile,
          realm: () => 'global',
          admission: () => lease,
          groupEntry: () => null,
        },
        admission: {
          readOwnerStamp: getActiveDataOwnerPushStamp,
          isOwnerBoundaryPending: () => state.pending,
          profileHoldGeneration: () => state.holdGeneration,
          assertWritable: () => lease.assertCurrent(),
        },
        lease: () => lease,
        readOwnerStamp: getActiveDataOwnerPushStamp,
        log: { info() {}, warn(message) { warnings.push(message); } },
      }).confirmations;
  activeConfirmations = confirmations;

  const finishStartup = await wave4.beginStartup();
  const thirdStub = {
    maintenance: { idleMaintenance: () => false, tidy: {} },
    deviceTraffic: {
      log: { warn(message: string) { warnings.push(message); } },
    },
  } as unknown as BatchThreePorts;
  finishStartup({
    current: () => !state.pending,
    rotate: async () => { throw new Error('unused'); },
    im: { official: () => null } as never,
    third: thirdStub,
  });
  t.after(() => wave4.retire());

  const wired = wireWave4DeviceTraffic({ captureWave4: wave4.capture });
  const assemblyCtx = testAssemblyContext({
    ...wired,
    localDbAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => state.pending,
      profileHoldGeneration: () => state.holdGeneration,
      assertWritable: () => {
        if (state.held) throw new Error('[PRECONDITION_FAILED] Profile is held');
        lease.assertCurrent();
      },
    },
  });
  const pluginUi = {
    current: true,
    documents: [] as PluginNativeUiDocument[],
    frames: [] as Array<{ document: string; streamId: string; epoch: string; updates: unknown[] }>,
    waiters: [] as Array<() => void>,
    senders: new Map<string, Record<string, unknown>>(),
    async frame(count: number) {
      while (pluginUi.frames.length < count) await new Promise<void>(resolve => pluginUi.waiters.push(resolve));
      return pluginUi.frames[count - 1]!;
    },
  };
  const pluginRuntime = {
    current: () => pluginUi.current,
    nativeUi: {
      subscribe(document: PluginNativeUiDocument) {
        pluginUi.documents.push(document);
        return { updates: [] };
      },
    },
  };
  const pluginUiBindings = options.pluginUi
    ? pluginUiFamily.bind(createHostAssemblyContext({
        subscribePluginUi: createPluginUiSubscriber({
          plugins: pluginRuntime,
          targetedConfirmations: confirmations,
          captureDocument: (request: Parameters<typeof confirmations.captureDocument>[0]) =>
            (state.held ? null : confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease)),
        } as never),
      } as never, [pluginUiFamily]))
    : {};
  const bindings = {
    ...wave4DeviceTrafficFamily.bind(assemblyCtx),
    ...pluginUiBindings,
    [businessChannel]: () => {
      state.businessCalls += 1;
      return true;
    },
  };
  const captureReplyScope = createHostReplyScopes(assemblyCtx);
  const route = createHostIpcRoute({
    instanceId,
    entries,
    bindings,
    captureReplyScope,
    assertWritable: () => {
      if (state.held) throwIpcError('PRECONDITION_FAILED', 'Profile is held');
      lease.assertCurrent();
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
  });

  const server = createHostServer({
    instanceId,
    token,
    events: createEventHub(),
    ...(options.omitWindowPublicKey ? {} : options.windowKeyBinding ? {
      nativeWindowPublicKey: options.windowKeyBinding.read,
      bindNativeWindowKey: options.windowKeyBinding.bind,
    } : { nativeWindowPublicKey }),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => true,
    probe: () => ({ pid: process.pid, runtime: { state: 'ready' }, remote: { status: 'offline' } }),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const registerDoc = close.registerDocument;
      return Object.assign(close, {
        registerDocument: (doc: string, deliver: () => boolean) => {
          pluginUi.senders.set(doc, deliver as unknown as Record<string, unknown>);
          return registerDoc(doc, getActiveDataOwnerPushStamp(), deliver);
        },
      });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  const packagedRendererFile = path.resolve(root, 'app/index.html');
  const appUrl = pathToFileURL(packagedRendererFile).href;
  type WindowRoleSource = Parameters<typeof createHostWindowRoles>[0];
  type AppBrowserWindow = NonNullable<ReturnType<WindowRoleSource['main']>>;
  type AppWebContents = Parameters<WindowRoleSource['fromSender']>[0];
  type TrafficInvokeEvent = Parameters<ReturnType<typeof createDesktopHostTrafficBridge>['sample']>[0];
  const appWindows = new Map<AppWebContents, AppBrowserWindow>();
  const trustedAppWindows = new Set<AppBrowserWindow>();
  const secondaryWindows = new Set<AppBrowserWindow>();
  let mainWindow: AppBrowserWindow | null = null;
  const roles = createHostWindowRoles({
    main: () => mainWindow,
    secondary: win => secondaryWindows.has(win),
    shell: candidate => candidate === appUrl,
    fromSender: sender => appWindows.get(sender) ?? null,
    trusted: win => trustedAppWindows.has(win),
  });

  let stream: ModelPageConnection | undefined;
  const ready = Promise.withResolvers<ModelPageConnection>();
  let beforeReconnect: (() => void) | undefined;
  let reconnected = Promise.withResolvers<ModelPageConnection>();
  const stopBridge = startHostEventBridge({
    beforeEvents: async () => { beforeReconnect?.(); },
    baseUrl: url,
    instanceId,
    token,
    owner: () => getActiveDataOwnerPushStamp(),
    broadcast() {},
    onPluginPush() {},
    ...(options.pluginUi ? {
      onPluginUiState(frame: { document: string; streamId: string; epoch: string; updates: unknown[] }) {
        pluginUi.frames.push({ document: frame.document, streamId: frame.streamId, epoch: frame.epoch, updates: frame.updates });
        for (const wake of pluginUi.waiters.splice(0)) wake();
      },
    } : {}),
    onModelConnection(next) {
      stream = next;
      if (next) {
        ready.resolve(next);
        reconnected.resolve(next);
      }
    },
    onWallpaperProgressReady: roles.ready,
    onError() {},
  });
  t.after(() => stopBridge());
  await ready.promise;

  const customFetch = options.fetchDecorator ? options.fetchDecorator(fetch) : fetch;
  const proxy = createHostIpcProxy({
    baseUrl: url,
    token,
    instanceId,
    windows: roles,
    modelConnection: () => stream,
    documentPolicy: createHostIpcDocumentPolicy(entries),
    fetch: customFetch,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    isOwnerBoundaryPending: () => state.pending,
    applyAuthState() {},
  });

  const ipcHandlers = new Map<string, (event: TrafficInvokeEvent, ...args: unknown[]) => unknown>();
  let trackCaptureDoc:
    | ((event: TrafficInvokeEvent, input: CaptureTrafficWindowInput) => { id: string; signal: AbortSignal })
    | undefined;
  let trackAnyDoc:
    | ((sender: TrafficInvokeEvent['sender']) => { id: string; signal: AbortSignal })
    | undefined;
  registerHostIpcProxies({
    entries,
    proxy,
    ...(options.pluginUi ? { aliases: [HOST_PLUGIN_UI_ALIAS] } : {}),
    ipcMain: {
      removeHandler(ch) { ipcHandlers.delete(ch); },
      handle(ch, fn) { ipcHandlers.set(ch, fn); },
    },
    admit: {
      'trusted-app-renderer': () => {},
      'trusted-main-shell-renderer': () => {},
      'trusted-main-window-main-frame': () => {},
    },
    trackWebContents(track) { trackAnyDoc = track; },
    trackCaptureDocument(track) { trackCaptureDoc = track; },
  });

  function createAppWindow(kind: 'main' | 'secondary') {
    let destroyed = false;
    const frameUrl = kind === 'secondary' ? `${appUrl}?secondaryWindow=1` : appUrl;
    const frame = { url: frameUrl, parent: null, detached: false, send() {}, isDestroyed: () => destroyed };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => destroyed,
    }) as unknown as AppWebContents;
    const win = { webContents: sender, isDestroyed: () => destroyed } as unknown as AppBrowserWindow;
    trustedAppWindows.add(win);
    appWindows.set(sender, win);
    if (kind === 'main') {
      roles.replaceMain();
      mainWindow = win;
    } else {
      secondaryWindows.add(win);
    }
    const event = { sender, senderFrame: frame } as unknown as TrafficInvokeEvent;
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      sender.emit('destroyed');
    };
    t.after(destroy);
    return {
      sender,
      frame,
      event,
      destroy,
      invokeChannel(channel: string, args: unknown[] = []) {
        const handler = ipcHandlers.get(channel);
        assert.ok(handler, `missing ipc handler for ${channel}`);
        return handler(event, ...args);
      },
    };
  }

  function createCaptureWindow(mode: 'direct' | 'files') {
    let destroyed = false;
    let retiring = false;
    const captureUrl = `cindy-desktop-capture://capture/index.html?mode=${mode}`;
    const frame = { url: captureUrl, parent: null, detached: false, send() {}, isDestroyed: () => destroyed } as unknown as TrafficInvokeEvent['senderFrame'];
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => destroyed,
    }) as unknown as AppWebContents;
    const event = { sender, senderFrame: frame } as unknown as TrafficInvokeEvent;
    const port = {
      assertSender(candidate: TrafficInvokeEvent) {
        if (destroyed || retiring || candidate.sender !== sender || candidate.senderFrame !== frame) {
          throw new Error('[PERMISSION_DENIED] Invalid desktop capture process');
        }
      },
      retiringSender(candidate: TrafficInvokeEvent) {
        return retiring && !destroyed && candidate.sender === sender && candidate.senderFrame === frame;
      },
    };
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      retiring = false;
      sender.emit('destroyed');
    };
    t.after(destroy);
    return {
      sender,
      frame,
      event,
      port,
      markRetiring() { retiring = true; },
      isDestroyed: () => destroyed,
      destroy,
    };
  }

  let currentNow = Math.floor(Date.now() / 15_000) * 15_000 - 60_000;
  const desktopBridge = createDesktopHostTrafficBridge({
    readOwner: getActiveDataOwnerPushStamp,
    registerCaptureWindow: (event, input) => trackCaptureDoc?.(event, input) ?? null,
    markCaptureRetiring: document => proxy.markCaptureTrafficRetiring!(document),
    awaitCaptureDocumentRetired: documentId => proxy.awaitCaptureTrafficDocumentRetired?.(documentId) ?? Promise.resolve(),
    invoke(channel, frame, document) {
      const entry = entries.find(item => item.channel === channel);
      assert.ok(entry, `missing entry ${channel}`);
      return proxy.invoke(entry, [frame], document) as Promise<void>;
    },
    now: () => currentNow,
    onError(message) { warnings.push(message); },
  });

  async function rawCall(channel: string, documentId: string, ticket: string, args: unknown[]) {
    const res = await fetch(`${url}/api/ipc/${encodeURIComponent(channel)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        [HOST_INSTANCE_HEADER]: instanceId,
        'x-cindy-model-connection': stream!.id,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
        [HOST_IPC_CONTRACT_HEADER]: fingerprints.get(channel)!,
      },
      body: JSON.stringify({ owner: getActiveDataOwnerPushStamp(), args, documentTicket: ticket }),
    });
    return { status: res.status, body: await res.json() as { ok: boolean; error?: { code?: string; message?: string } } };
  }

  async function rawOpenDocument(documentId: string, extra: Record<string, unknown> = {}) {
    const res = await fetch(`${url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        [HOST_INSTANCE_HEADER]: instanceId,
        'x-cindy-model-connection': stream!.id,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
      },
      body: JSON.stringify({ operation: 'open', born: Date.now(), owner: getActiveDataOwnerPushStamp(), ...extra }),
    });
    return { status: res.status, body: await res.json() as { ok?: boolean; result?: string; error?: unknown } };
  }

  return {
    root,
    profile,
    url,
    token,
    instanceId,
    state,
    warnings,
    wave4,
    confirmations,
    pluginUi,
    roles,
    proxy,
    stream: stream!,
    getStream: () => stream!,
    async reconnect() {
      const previous = stream!;
      reconnected = Promise.withResolvers<ModelPageConnection>();
      beforeReconnect = () => proxy.invalidate();
      stopBridge.reconnect();
      const replacement = await reconnected.promise;
      assert.equal(previous.signal.aborted, true);
      assert.notEqual(replacement.id, previous.id);
      assert.equal(replacement.instance, previous.instance);
      assert.deepEqual(replacement.owner, previous.owner);
      assert.equal(replacement.signal.aborted, false);
      return replacement;
    },
    desktopBridge,
    trackAnyDoc: () => trackAnyDoc!,
    trackCaptureDoc: () => trackCaptureDoc!,
    createAppWindow,
    createCaptureWindow,
    rawCall,
    rawOpenDocument,
    advanceNow(ms: number) { currentNow += ms; },
    setNow(ms: number) { currentNow = ms; },
    getNow: () => currentNow,
    readTrafficStore() {
      return createTrafficHourStore(ownerScopedUserDataPath('device-link', 'traffic-v1'), { warn() {} }).read();
    },
  };
}

test('wave4-device-traffic production assembly closes real Ed25519 capture-window loop for all 3 keys with strict isolation and zero test-injected captureReporter', async (context: TestContext) => {
  const f = await setupProductionLoopback(context);

  assert.equal(wave4DeviceTrafficFamily.family, 'wave4-device-traffic');
  assert.deepEqual(wave4DeviceTrafficFamily.ports, { captureDeviceTraffic: 'lazy' });
  assert.deepEqual(wave4DeviceTrafficFamily.replyChannels, DEVICE_TRAFFIC_CHANNELS);
  assert.deepEqual(productionEntries.map(entry => entry.channel), [...DEVICE_TRAFFIC_CHANNELS]);
  const portReads: string[] = [];
  const portProxy = new Proxy({ captureDeviceTraffic: f.wave4.capture } as unknown as HostAssemblySources, {
    get(target, key: string) {
      portReads.push(key);
      return Reflect.get(target, key);
    },
  });
  const portCtx = createHostAssemblyContext(portProxy, [wave4DeviceTrafficFamily]);
  assert.deepEqual(portReads, ['profileDir']);
  assert.equal(portCtx.captureDeviceTraffic, f.wave4.capture);
  assert.equal(portCtx.captureDeviceTraffic, f.wave4.capture);
  assert.deepEqual(portReads, ['profileDir', 'captureDeviceTraffic', 'captureDeviceTraffic']);
  assert.throws(
    () => createHostAssemblyContext({} as HostAssemblySources, [
      wave4DeviceTrafficFamily,
      { family: 'duplicate-traffic', ports: { captureDeviceTraffic: 'lazy' } },
    ]),
    /captureDeviceTraffic is wired twice/,
  );

  const direct = f.createCaptureWindow('direct');
  const files = f.createCaptureWindow('files');
  f.desktopBridge.register(direct.port, direct.event, 'direct-link', 'agent-net-rtc');
  f.desktopBridge.register(files.port, files.event, 'file-peer');

  await f.desktopBridge.sample(direct.event, 'direct-link', 100, 200);
  await f.desktopBridge.sample(direct.event, 'agent-net-rtc', 300, 400);
  await f.desktopBridge.sample(files.event, 'file-peer', 500, 600);
  f.advanceNow(15_000);
  await f.desktopBridge.sample(direct.event, 'direct-link', 140, 260);
  await f.desktopBridge.sample(direct.event, 'agent-net-rtc', 350, 470);
  await f.desktopBridge.sample(files.event, 'file-peer', 560, 690);

  assert.equal(f.confirmations.selectPromptDocument(), null);

  const directDoc = f.trackAnyDoc()(direct.sender);
  const filesDoc = f.trackAnyDoc()(files.sender);

  await assert.rejects(
    f.proxy.invoke(businessProbeEntry, [], directDoc),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(businessProbeEntry, [], filesDoc),
    /PERMISSION_DENIED/,
  );
  assert.equal(f.state.businessCalls, 0);

  const filePeerEntry = productionEntries.find(item => item.channel === 'file-peer:host:traffic')!;
  const directLinkEntry = productionEntries.find(item => item.channel === 'direct-link:host:traffic')!;
  const agentNetEntry = productionEntries.find(item => item.channel === 'agent-net-rtc:host:traffic')!;

  await assert.rejects(
    f.proxy.invoke(filePeerEntry, [{ source: 'spoof', time: f.getNow(), sequence: 1, sent: 1, received: 1 }], directDoc),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(directLinkEntry, [{ source: 'spoof', time: f.getNow(), sequence: 1, sent: 1, received: 1 }], filesDoc),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(agentNetEntry, [{ source: 'spoof', time: f.getNow(), sequence: 1, sent: 1, received: 1 }], filesDoc),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    f.proxy.invoke(directLinkEntry, [{ source: 'premature-final', final: true }], directDoc),
    /PERMISSION_DENIED/,
  );

  const mainWin = f.createAppWindow('main');
  const secondaryWin = f.createAppWindow('secondary');
  assert.equal(await mainWin.invokeChannel(businessChannel), true);
  assert.equal(await secondaryWin.invokeChannel(businessChannel), true);
  assert.equal(f.state.businessCalls, 2);
  assert.equal(f.confirmations.selectPromptDocument()?.registration.document, f.trackAnyDoc()(mainWin.sender).id);

  assert.throws(() => {
    f.trackCaptureDoc()(mainWin.event, {
      role: 'capture-direct',
      streams: [{ transport: 'direct-link', reporter: 'spoof', generation: 1, stream: 's1' }],
      check() {},
      isRetiring: () => false,
    });
  }, /PERMISSION_DENIED/);

  for (const ch of DEVICE_TRAFFIC_HOST_CHANNELS) {
    const entry = productionEntries.find(item => item.channel === ch)!;
    const frame = { source: 'business-spoof', time: f.getNow(), sequence: 1, sent: 10, received: 20 };
    await assert.rejects(f.proxy.invoke(entry, [frame], f.trackAnyDoc()(mainWin.sender)), /PERMISSION_DENIED/);
    await assert.rejects(f.proxy.invoke(entry, [frame], f.trackAnyDoc()(secondaryWin.sender)), /PERMISSION_DENIED/);
  }

  const forgedOpen = await f.rawOpenDocument(makeUuidV7(), {
    windowBinding: {
      version: 1,
      kind: 'capture-traffic',
      windowRole: 'capture-direct',
      streamId: f.stream.id,
      connectionGeneration: 1,
      documentId: makeUuidV7(),
      ownerStamp: getActiveDataOwnerPushStamp(),
      streams: [{ transport: 'direct-link', reporter: 'forged', generation: 1, stream: 's-forged' }],
      proof: 'A'.repeat(86),
    },
  });
  assert.equal(forgedOpen.status, 403);

  const unendorsedId = makeUuidV7();
  const unendorsedOpen = await f.rawOpenDocument(unendorsedId);
  assert.equal(unendorsedOpen.status, 200);
  assert.equal(
    (await f.rawCall('direct-link:host:traffic', unendorsedId, unendorsedOpen.body.result!, [
      { source: 'unendorsed', time: f.getNow(), sequence: 1, sent: 5, received: 5 },
    ])).status,
    403,
  );

  direct.markRetiring();
  const directFinal = f.desktopBridge.takeFinal(direct.sender);
  assert.ok(directFinal);

  f.state.held = true;
  await assert.rejects(
    directFinal.flush({ sent: 170, received: 310, agentNet: { sent: 390, received: 520 } }),
    /PRECONDITION_FAILED/,
  );

  const directReplacement = f.createCaptureWindow('direct');
  assert.throws(
    () => f.desktopBridge.register(directReplacement.port, directReplacement.event, 'direct-link', 'agent-net-rtc'),
    /Previous capture traffic reporter retirement is not confirmed/,
  );

  f.state.held = false;
  await directFinal.flush({ sent: 170, received: 310, agentNet: { sent: 390, received: 520 } });
  direct.destroy();

  files.markRetiring();
  const filesFinal = f.desktopBridge.takeFinal(files.sender);
  assert.ok(filesFinal);
  await filesFinal.flush({ sent: 610, received: 750 });
  files.destroy();

  f.desktopBridge.register(directReplacement.port, directReplacement.event, 'direct-link', 'agent-net-rtc');
  await f.desktopBridge.sample(directReplacement.event, 'direct-link', 10, 20);
  f.advanceNow(15_000);
  await f.desktopBridge.sample(directReplacement.event, 'direct-link', 35, 65);
  directReplacement.markRetiring();
  const replacementFinal = f.desktopBridge.takeFinal(directReplacement.sender)!;
  await replacementFinal.flush({ sent: 40, received: 75, agentNet: { sent: 0, received: 0 } });
  directReplacement.destroy();

  const hours = await f.readTrafficStore();
  const totalDirectSent = hours.reduce((sum, item) => sum + item[1], 0);
  const totalDirectReceived = hours.reduce((sum, item) => sum + item[2], 0);
  const totalAgentNetSent = hours.reduce((sum, item) => sum + item[3], 0);
  const totalAgentNetReceived = hours.reduce((sum, item) => sum + item[4], 0);
  assert.equal(totalDirectSent, 170 + 610 + 40);
  assert.equal(totalDirectReceived, 310 + 750 + 75);
  assert.equal(totalAgentNetSent, 390);
  assert.equal(totalAgentNetReceived, 520);
});

for (const startup of ['managed', 'attached'] as const) {
  test(`wave4-device-traffic ${startup} capture windows prove against the dynamically bound window key and stay apart from ordinary windows`, async (context: TestContext) => {
    const binding = startup === 'managed' ? createHostWindowKeyBinding(nativeWindowPublicKey) : createHostWindowKeyBinding();
    const f = await setupProductionLoopback(context, { windowKeyBinding: binding });
    assert.ok(binding.read()?.equals(nativeWindowPublicKey), 'the event stream did not bind the window key');

    const files = f.createCaptureWindow('files');
    f.desktopBridge.register(files.port, files.event, 'file-peer');
    await f.desktopBridge.sample(files.event, 'file-peer', 100, 200);
    f.advanceNow(15_000);
    await f.desktopBridge.sample(files.event, 'file-peer', 160, 280);

    const filePeerEntry = productionEntries.find(item => item.channel === 'file-peer:host:traffic')!;
    const mainWin = f.createAppWindow('main');
    assert.equal(await mainWin.invokeChannel(businessChannel), true);
    await assert.rejects(f.proxy.invoke(filePeerEntry, [{ source: 'ordinary', time: f.getNow(), sequence: 1, sent: 1, received: 1 }],
      f.trackAnyDoc()(mainWin.sender)), /PERMISSION_DENIED/);
    await assert.rejects(f.proxy.invoke(businessProbeEntry, [], f.trackAnyDoc()(files.sender)), /PERMISSION_DENIED/);

    if (startup === 'managed') {
      const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
      const foreign = await fetch(`${f.url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.token}`,
          [HOST_INSTANCE_HEADER]: f.instanceId,
          [HOST_WINDOW_KEY_HEADER]: otherKey,
          'x-cindy-model-connection': f.getStream().id,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: makeUuidV7(),
        },
        body: JSON.stringify({ operation: 'open', born: Date.now(), owner: getActiveDataOwnerPushStamp() }),
      });
      assert.equal(foreign.status, 403);
      await foreign.body?.cancel();
      assert.ok(binding.read()?.equals(nativeWindowPublicKey), 'a different window key replaced the pinned key');
    }

    await f.desktopBridge.sample(files.event, 'file-peer', 170, 300);
    files.markRetiring();
    await f.desktopBridge.takeFinal(files.sender)!.flush({ sent: 190, received: 330 });
    files.destroy();
    const hours = await f.readTrafficStore();
    assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 190);
    assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 330);
    assert.equal(f.state.businessCalls, 1);
  });
}

test('wave4-device-traffic fails closed when capture registrar or window public key wiring guard is removed, and preserves idempotent retry on lost HTTP reply and conflicting final rejection', async (context: TestContext) => {
  const withoutRegistrar = await setupProductionLoopback(context, { omitCaptureRegistrar: true });
  const capNoReg = withoutRegistrar.createCaptureWindow('files');
  withoutRegistrar.desktopBridge.register(capNoReg.port, capNoReg.event, 'file-peer');
  await assert.rejects(
    withoutRegistrar.desktopBridge.sample(capNoReg.event, 'file-peer', 10, 20),
    /PERMISSION_DENIED/,
  );

  const withoutKey = await setupProductionLoopback(context, { omitWindowPublicKey: true });
  const capNoKey = withoutKey.createCaptureWindow('files');
  withoutKey.desktopBridge.register(capNoKey.port, capNoKey.event, 'file-peer');
  await assert.rejects(
    withoutKey.desktopBridge.sample(capNoKey.event, 'file-peer', 10, 20),
    /PERMISSION_DENIED/,
  );

  let dropNextFinalReply = true;
  const f = await setupProductionLoopback(context, {
    fetchDecorator: base => async (input, init) => {
      const response = await base(input, init);
      const urlText = String(input);
      if (dropNextFinalReply && urlText.includes(encodeURIComponent('file-peer:host:traffic')) && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { args?: Array<{ final?: boolean }> };
        if (parsed.args?.[0]?.final === true) {
          dropNextFinalReply = false;
          throw new Error('Simulated dropped HTTP reply after Host commit');
        }
      }
      return response;
    },
  });

  const files = f.createCaptureWindow('files');
  f.desktopBridge.register(files.port, files.event, 'file-peer');
  await f.desktopBridge.sample(files.event, 'file-peer', 100, 200);
  f.advanceNow(15_000);
  await f.desktopBridge.sample(files.event, 'file-peer', 160, 280);
  files.markRetiring();
  const finalFlush = f.desktopBridge.takeFinal(files.sender)!;

  await assert.rejects(
    finalFlush.flush({ sent: 190, received: 330 }),
    /RESULT_UNKNOWN|dropped HTTP reply/,
  );

  const filesReplacement = f.createCaptureWindow('files');
  assert.throws(
    () => f.desktopBridge.register(filesReplacement.port, filesReplacement.event, 'file-peer'),
    /Previous capture traffic reporter retirement is not confirmed/,
  );

  const filesDoc = f.trackAnyDoc()(files.sender);
  const filePeerEntry = productionEntries.find(item => item.channel === 'file-peer:host:traffic')!;
  await assert.rejects(
    f.proxy.invoke(filePeerEntry, [{ source: 'conflict-empty-final', final: true }], filesDoc),
    /PERMISSION_DENIED/,
  );

  await finalFlush.flush({ sent: 190, received: 330 });
  files.destroy();

  const hours = await f.readTrafficStore();
  assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 190);
  assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 330);
});

test('wave4-device-traffic real HTTP/SSE render-process-gone revokes capture document authoritatively, retries lost retire confirmation idempotently, and unblocks replacement under same owner and lease', async (context: TestContext) => {
  let failNextRetireBeforeHost = 1;
  let dropNextRetireReplyAfterHost = 1;
  let retireRequests = 0;
  let capturedDocId = '';
  const firstRetireDone = Promise.withResolvers<void>();
  const f = await setupProductionLoopback(context, {
    fetchDecorator: base => async (input, init) => {
      const urlText = String(input);
      if (urlText.includes(encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)) && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { operation?: string };
        if (parsed.operation === 'retire') {
          retireRequests += 1;
          const headers = (init.headers ?? {}) as Record<string, string>;
          capturedDocId = headers[HOST_IPC_CALLER_DOCUMENT_HEADER] ?? capturedDocId;
          if (failNextRetireBeforeHost > 0) {
            failNextRetireBeforeHost -= 1;
            firstRetireDone.resolve();
            throw new Error('Simulated transient network failure before Host retire');
          }
          const response = await base(input, init);
          if (dropNextRetireReplyAfterHost > 0) {
            dropNextRetireReplyAfterHost -= 1;
            throw new Error('Simulated dropped HTTP reply after Host retire');
          }
          return response;
        }
      }
      return base(input, init);
    },
  });

  const direct1 = f.createCaptureWindow('direct');
  f.desktopBridge.register(direct1.port, direct1.event, 'direct-link', 'agent-net-rtc');
  await f.desktopBridge.sample(direct1.event, 'direct-link', 20, 30);

  direct1.sender.emit('render-process-gone');
  direct1.destroy();
  await firstRetireDone.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(retireRequests, 1);

  const direct2 = f.createCaptureWindow('direct');
  assert.throws(
    () => f.desktopBridge.register(direct2.port, direct2.event, 'direct-link', 'agent-net-rtc'),
    /PRECONDITION_FAILED/,
  );

  await assert.rejects(
    f.desktopBridge.drainRevokedTransports(['direct-link', 'agent-net-rtc']),
    /Host connection failed|PRECONDITION_FAILED/,
  );
  assert.equal(retireRequests, 2);

  assert.ok(capturedDocId);
  const forgedRetire = await fetch(`${f.url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${f.token}`,
      [HOST_INSTANCE_HEADER]: f.instanceId,
      'x-cindy-model-connection': f.stream.id,
      'content-type': 'application/json',
      [HOST_IPC_CALLER_DOCUMENT_HEADER]: capturedDocId,
    },
    body: JSON.stringify({ operation: 'retire', ticket: 'wrong-ticket', owner: getActiveDataOwnerPushStamp() }),
  });
  assert.equal(forgedRetire.status, 403);

  await f.desktopBridge.drainRevokedTransports(['direct-link', 'agent-net-rtc']);
  assert.equal(retireRequests, 3);
  assert.equal(f.desktopBridge.hasPendingRevocation(['direct-link', 'agent-net-rtc']), false);

  f.desktopBridge.register(direct2.port, direct2.event, 'direct-link', 'agent-net-rtc');
  for (let i = 1; i <= 3; i += 1) {
    await f.desktopBridge.sample(direct2.event, 'direct-link', 5 * i, 5 * i);
  }
  const hours = await f.readTrafficStore();
  assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 35);
  assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 45);
});

for (const shouldReconnect of [false, true]) {
  test(`wave4-device-traffic preserves live capture windows across same-owner SSE reconnect=${shouldReconnect} without reopening or re-registering`, async (context: TestContext) => {
    const openedDocIds: string[] = [];
    let firstDirectTicket = '';
    const f = await setupProductionLoopback(context, {
      fetchDecorator: base => async (input, init) => {
        const urlText = String(input);
        const response = await base(input, init);
        if (urlText.includes(encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)) && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { operation?: string; windowBinding?: { windowRole?: string } };
          if (parsed.operation === 'open' && parsed.windowBinding?.windowRole) {
            const headers = (init.headers ?? {}) as Record<string, string>;
            const docId = headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
            if (docId) openedDocIds.push(docId);
            if (!firstDirectTicket && parsed.windowBinding.windowRole === 'capture-direct') {
              const cloned = await response.clone().json() as { result?: unknown };
              if (typeof cloned.result === 'string') firstDirectTicket = cloned.result;
            }
          }
        }
        return response;
      },
    });

    const direct = f.createCaptureWindow('direct');
    const files = f.createCaptureWindow('files');
    f.desktopBridge.register(direct.port, direct.event, 'direct-link', 'agent-net-rtc');
    f.desktopBridge.register(files.port, files.event, 'file-peer');

    async function runRound(round: number) {
      await f.desktopBridge.sample(direct.event, 'direct-link', 10 * round, 11 * round);
      await f.desktopBridge.sample(files.event, 'file-peer', 30 * round, 31 * round);
      await f.desktopBridge.sample(direct.event, 'agent-net-rtc', 50 * round, 51 * round);
    }

    await runRound(1);
    f.advanceNow(15_000);
    await runRound(2);

    const oldDocId = openedDocIds[0];
    assert.ok(oldDocId);
    assert.ok(firstDirectTicket);

    if (shouldReconnect) {
      await f.reconnect();
      assert.equal((await f.rawOpenDocument(oldDocId)).status, 403);
      assert.equal(
        (await f.rawCall('direct-link:host:traffic', oldDocId, firstDirectTicket, [
          { source: 'stale', time: f.getNow(), sequence: 99, sent: 999, received: 999 },
        ])).status,
        403,
      );
    }

    assert.equal(direct.isDestroyed(), false);
    assert.equal(files.isDestroyed(), false);

    f.advanceNow(15_000);
    await runRound(3);
    f.advanceNow(15_000);
    await runRound(4);

    const totals = (await f.readTrafficStore()).reduce(
      (acc, row) => [acc[0] + row[1], acc[1] + row[2], acc[2] + row[3], acc[3] + row[4]],
      [0, 0, 0, 0],
    );
    assert.deepEqual(totals, [160, 168, 200, 204]);
    if (shouldReconnect) {
      assert.ok(openedDocIds.length >= 4);
      assert.notEqual(openedDocIds[2], oldDocId);
    }
  });
}

test('wave4-device-traffic SSE reconnect preserves exact accounting across pre-disk failure, post-disk lost reply, cross-hour backlog, and retiring settlement', async (context: TestContext) => {
  let failDirectBeforeHost = 0;
  let dropFileReplyAfterHost = 0;
  let dropFinalReplyAfterHost = 0;
  const f = await setupProductionLoopback(context, {
    fetchDecorator: base => async (input, init) => {
      const urlText = String(input);
      if (urlText.includes(encodeURIComponent('direct-link:host:traffic')) && failDirectBeforeHost > 0) {
        failDirectBeforeHost -= 1;
        throw new Error('Simulated failure before Host disk commit');
      }
      const response = await base(input, init);
      if (urlText.includes(encodeURIComponent('file-peer:host:traffic')) && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { args?: Array<{ final?: boolean }> };
        if (parsed.args?.[0]?.final === true && dropFinalReplyAfterHost > 0) {
          dropFinalReplyAfterHost -= 1;
          throw new Error('Simulated lost final HTTP reply after Host disk commit');
        }
        if (parsed.args?.[0]?.final !== true && dropFileReplyAfterHost > 0) {
          dropFileReplyAfterHost -= 1;
          throw new Error('Simulated lost sample HTTP reply after Host disk commit');
        }
      }
      return response;
    },
  });

  const currentHourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const prevHourTime = currentHourStart - 3_600_000 - 30_000;
  const nextHourTime = currentHourStart - 3_600_000 + 30_000;
  const prevHour = Math.floor(prevHourTime / 3_600_000);
  const nextHour = Math.floor(nextHourTime / 3_600_000);
  assert.equal(nextHour, prevHour + 1);
  f.setNow(prevHourTime);

  const direct = f.createCaptureWindow('direct');
  const files = f.createCaptureWindow('files');
  f.desktopBridge.register(direct.port, direct.event, 'direct-link', 'agent-net-rtc');
  f.desktopBridge.register(files.port, files.event, 'file-peer');

  await f.desktopBridge.sample(direct.event, 'direct-link', 40, 42);
  await f.desktopBridge.sample(direct.event, 'agent-net-rtc', 50, 51);
  await f.desktopBridge.sample(files.event, 'file-peer', 30, 31);

  f.advanceNow(15_000);
  failDirectBeforeHost = 1;
  await assert.rejects(
    f.desktopBridge.sample(direct.event, 'direct-link', 80, 84),
    /Simulated failure before Host disk commit|RESULT_UNKNOWN|CONNECTION_FAILED/,
  );

  dropFileReplyAfterHost = 1;
  await assert.rejects(
    f.desktopBridge.sample(files.event, 'file-peer', 60, 62),
    /Simulated lost sample HTTP reply after Host disk commit|RESULT_UNKNOWN/,
  );

  const beforeReconnect = await f.readTrafficStore();
  const sumRows = (rows: typeof beforeReconnect) => rows.reduce(
    (acc, row) => [acc[0] + row[1], acc[1] + row[2], acc[2] + row[3], acc[3] + row[4]],
    [0, 0, 0, 0],
  );
  assert.deepEqual(sumRows(beforeReconnect), [100, 104, 50, 51]);

  f.setNow(nextHourTime);
  await f.reconnect();

  await f.desktopBridge.sample(direct.event, 'direct-link', 105, 111);
  await f.desktopBridge.sample(direct.event, 'agent-net-rtc', 65, 67);
  await f.desktopBridge.sample(files.event, 'file-peer', 80, 84);

  const afterCrossHour = await f.readTrafficStore();
  const prevHourRows = afterCrossHour.filter(row => Math.floor(row[0] / 240) === prevHour);
  const nextHourRows = afterCrossHour.filter(row => Math.floor(row[0] / 240) === nextHour);
  assert.deepEqual(sumRows(prevHourRows), [140, 146, 50, 51]);
  assert.deepEqual(sumRows(nextHourRows), [45, 49, 15, 16]);
  assert.deepEqual(sumRows(afterCrossHour), [185, 195, 65, 67]);

  files.markRetiring();
  const filesFinal = f.desktopBridge.takeFinal(files.sender);
  assert.ok(filesFinal);
  dropFinalReplyAfterHost = 1;
  await assert.rejects(
    filesFinal.flush({ sent: 90, received: 96 }),
    /Simulated lost final HTTP reply after Host disk commit|RESULT_UNKNOWN/,
  );

  await f.reconnect();
  await filesFinal.flush({ sent: 90, received: 96 });
  files.destroy();

  const afterFinal = await f.readTrafficStore();
  assert.deepEqual(sumRows(afterFinal), [195, 207, 65, 67]);

  direct.sender.emit('render-process-gone');
  direct.destroy();
  await f.desktopBridge.drainRevokedTransports(['direct-link', 'agent-net-rtc']);
  const direct2 = f.createCaptureWindow('direct');
  f.desktopBridge.register(direct2.port, direct2.event, 'direct-link', 'agent-net-rtc');
  await f.desktopBridge.sample(direct2.event, 'direct-link', 5, 7);
  const finalTotals = sumRows(await f.readTrafficStore());
  assert.deepEqual(finalTotals, [200, 214, 65, 67]);
});

test('wave4-device-traffic capture-window endorsement and plugin-ui original-window subscription share one Host event stream without crossing authority', async (context: TestContext) => {
  const tickets = new Map<string, string>();
  const f = await setupProductionLoopback(context, {
    pluginUi: true,
    fetchDecorator: base => async (input, init) => {
      const response = await base(input, init);
      if (String(input).includes(encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)) && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { operation?: string };
        const documentId = ((init.headers ?? {}) as Record<string, string>)[HOST_IPC_CALLER_DOCUMENT_HEADER];
        if (parsed.operation === 'open' && documentId) {
          const opened = await response.clone().json() as { result?: unknown };
          if (typeof opened.result === 'string') tickets.set(documentId, opened.result);
        }
      }
      return response;
    },
  });
  const interest = { instanceId: 'ui-plugin', id: 'status', sessionId: null };
  const filePeerEntry = productionEntries.find(item => item.channel === 'file-peer:host:traffic')!;
  const trafficFrame = () => ({ source: 'cross-use', time: f.getNow(), sequence: 1, sent: 1, received: 1 });
  const update = (title: string) => [{ key: 'status', revision: 1, state: { title } }];
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
  };

  const files = f.createCaptureWindow('files');
  f.desktopBridge.register(files.port, files.event, 'file-peer');
  await f.desktopBridge.sample(files.event, 'file-peer', 100, 200);
  const filesDoc = f.trackAnyDoc()(files.sender);

  const mainWin = f.createAppWindow('main');
  const secondaryWin = f.createAppWindow('secondary');
  assert.deepEqual(await mainWin.invokeChannel(MCP_APPS_INVOKE, [null, { op: 'native-interest', epoch: '1', entries: [interest] }]), { updates: [] });
  assert.deepEqual(await secondaryWin.invokeChannel(MCP_APPS_INVOKE, [null, { op: 'native-interest', epoch: '1', entries: [interest] }]), { updates: [] });
  const mainDoc = f.trackAnyDoc()(mainWin.sender);
  const secondaryDoc = f.trackAnyDoc()(secondaryWin.sender);
  assert.equal(f.pluginUi.documents.length, 2);
  assert.equal(typeof f.pluginUi.senders.get(mainDoc.id)?.pluginUi, 'function');
  assert.equal(typeof f.pluginUi.senders.get(secondaryDoc.id)?.pluginUi, 'function');
  assert.equal(typeof f.pluginUi.senders.get(filesDoc.id)?.bindCaptureTrafficWindow, 'function');
  assert.equal(f.pluginUi.senders.get(filesDoc.id)?.pluginUi, undefined, 'a capture window stream sender carries no plugin-ui writer');
  assert.equal(f.pluginUi.senders.get(filesDoc.id)?.bindWindow, undefined);
  const [mainUi, secondaryUi] = f.pluginUi.documents as [PluginNativeUiDocument, PluginNativeUiDocument];
  assert.equal((mainUi.key as { document?: string }).document, mainDoc.id);
  assert.equal((secondaryUi.key as { document?: string }).document, secondaryDoc.id);

  assert.equal(mainUi.send('1', update('main')), true);
  const mainFrame = await f.pluginUi.frame(1);
  assert.equal(mainFrame.document, mainDoc.id);
  assert.equal(mainFrame.streamId, f.getStream().id);
  assert.deepEqual(mainFrame.updates, update('main'));
  assert.equal(secondaryUi.send('1', update('secondary')), true);
  assert.equal((await f.pluginUi.frame(2)).document, secondaryDoc.id);

  f.advanceNow(15_000);
  await f.desktopBridge.sample(files.event, 'file-peer', 160, 280);

  await assert.rejects(f.proxy.invoke(pluginUiEntry, [{ epoch: '2', entries: [interest] }], filesDoc), /PERMISSION_DENIED/);
  const captureTicket = tickets.get(filesDoc.id);
  assert.ok(captureTicket, 'the capture window document opened through the Host route');
  assert.notEqual((await f.rawCall(pluginUiEntry.channel, filesDoc.id, captureTicket, [{ epoch: '2', entries: [interest] }])).status, 200);
  const viewCall = [{ action: 'poll', sessionId: 'task', input: { op: 'poll', viewId: 'view' }, sideWindow: false,
    environment: { region: 'global', window: { visible: true, focused: true } } }];
  await assert.rejects(f.proxy.invoke(pluginViewsEntry, viewCall, filesDoc), /PERMISSION_DENIED/);
  assert.notEqual((await f.rawCall(pluginViewsEntry.channel, filesDoc.id, captureTicket, viewCall)).status, 200, 'a capture window cannot reach plugin cards');
  const mainTicket = tickets.get(mainDoc.id)!;
  assert.notEqual((await f.rawCall(pluginUiEntry.channel, filesDoc.id, mainTicket, [{ epoch: '2', entries: [interest] }])).status, 200);
  assert.equal(f.pluginUi.documents.length, 2, 'a capture window document never reaches the plugin-ui subscriber');

  await assert.rejects(f.proxy.invoke(filePeerEntry, [trafficFrame()], mainDoc), /PERMISSION_DENIED/);
  await assert.rejects(f.proxy.invoke(filePeerEntry, [trafficFrame()], secondaryDoc), /PERMISSION_DENIED/);
  assert.notEqual((await f.rawCall(filePeerEntry.channel, mainDoc.id, mainTicket, [trafficFrame()])).status, 200);
  assert.equal(f.confirmations.selectPromptDocument()?.registration.document, mainDoc.id);

  files.markRetiring();
  await f.desktopBridge.takeFinal(files.sender)!.flush({ sent: 190, received: 330 });
  files.destroy();
  assert.doesNotThrow(() => mainUi.assertCurrent());
  assert.equal(mainUi.send('1', update('after capture close')), true);
  assert.equal((await f.pluginUi.frame(3)).document, mainDoc.id);

  const replacement = f.createCaptureWindow('files');
  f.desktopBridge.register(replacement.port, replacement.event, 'file-peer');
  await f.desktopBridge.sample(replacement.event, 'file-peer', 10, 20);

  const mainClosed = mainUi.signal.aborted ? Promise.resolve() : new Promise<void>(resolve => mainUi.signal.addEventListener('abort', () => resolve(), { once: true }));
  mainWin.destroy();
  await mainClosed;
  assert.equal(mainUi.send('1', update('after main close')), false);
  assert.throws(() => mainUi.assertCurrent(), /MCP_APP_VIEW_UNAVAILABLE/);
  assert.doesNotThrow(() => secondaryUi.assertCurrent());
  f.advanceNow(15_000);
  await f.desktopBridge.sample(replacement.event, 'file-peer', 35, 65);

  f.pluginUi.current = false;
  assert.throws(() => secondaryUi.assertCurrent(), /MCP_APP_VIEW_UNAVAILABLE/);
  await f.desktopBridge.sample(replacement.event, 'file-peer', 38, 70);
  f.pluginUi.current = true;
  assert.equal(secondaryUi.send('1', update('secondary still bound')), true);
  assert.equal((await f.pluginUi.frame(4)).document, secondaryDoc.id);

  replacement.markRetiring();
  await f.desktopBridge.takeFinal(replacement.sender)!.flush({ sent: 40, received: 75 });
  replacement.destroy();
  await settle();
  assert.equal(f.pluginUi.frames.length, 4);
  assert.equal(f.pluginUi.frames.some(frame => frame.document === filesDoc.id), false);
  const hours = await f.readTrafficStore();
  assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 190 + 40);
  assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 330 + 75);
  assert.equal(f.state.businessCalls, 0);
});

test('wave4-device-traffic one confirmations wiring hands ordinary windows to local applications and capture windows to traffic accounting', async (context: TestContext) => {
  const f = await setupProductionLoopback(context);
  const seen: Array<{ document: string; role: string }> = [];
  const localApps = createLocalAgentOwner({
    generation: () => ['wiring'],
    install: async () => ({
      bindings: {} as InstalledLocalAgent['bindings'],
      registered: (registration, proof) => { seen.push({ document: registration.document, role: proof.windowRole }); },
      close: async () => {},
    }),
    subscribe: () => () => {},
    warn: code => assert.fail(code),
  });
  context.after(() => localApps.close());
  localApps.sync();
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
  };

  const files = f.createCaptureWindow('files');
  f.desktopBridge.register(files.port, files.event, 'file-peer');
  await f.desktopBridge.sample(files.event, 'file-peer', 100, 200);
  const filesDoc = f.trackAnyDoc()(files.sender);
  const mainWin = f.createAppWindow('main');
  assert.equal(await mainWin.invokeChannel(businessChannel), true);
  const mainDoc = f.trackAnyDoc()(mainWin.sender);
  await settle();

  const ours = seen.filter(item => item.document === mainDoc.id || item.document === filesDoc.id);
  assert.deepEqual(ours, [{ document: mainDoc.id, role: 'main' }]);

  files.markRetiring();
  await f.desktopBridge.takeFinal(files.sender)!.flush({ sent: 120, received: 240 });
  files.destroy();
  const hours = await f.readTrafficStore();
  assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 120);
  assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 240);
  assert.equal(f.state.businessCalls, 1);
});

test('wave4-device-traffic allows restarted desktop process with fresh window key to resume at generation 1 and rejects superseded key', async (context: TestContext) => {
  const binding = createHostWindowKeyBinding();
  const f = await setupProductionLoopback(context, { windowKeyBinding: binding });
  const now = f.getNow();
  const owner = getActiveDataOwnerPushStamp();

  async function attachRawDesktop(pair = generateKeyPairSync('ed25519')) {
    const { publicKey, privateKey } = pair;
    const windowKeySpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const streamId = randomUUID();
    const baseHeaders = {
      authorization: `Bearer ${f.token}`,
      [HOST_INSTANCE_HEADER]: f.instanceId,
      [HOST_WINDOW_KEY_HEADER]: windowKeySpki,
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const sse = await fetch(`${f.url}/events?protocol=2&confirmations=1`, { headers: baseHeaders });
    assert.equal(sse.status, 200);
    const challenge = sse.headers.get('x-cindy-window-challenge');
    assert.ok(challenge);
    const reader = sse.body!.getReader();
    const frames: Array<{ phase?: string }> = [];
    const decode = createHostFrameDecoder(frame => frames.push(frame as { phase?: string }));
    while (!frames.some(frame => frame.phase === 'ready')) {
      const part = await reader.read();
      assert.equal(part.done, false);
      decode(part.value);
    }
    context.after(async () => {
      await reader.cancel().catch(() => {});
    });

    async function openCapture(role: 'capture-direct' | 'capture-files', streams: readonly CaptureTrafficStreamSpec[]) {
      const docId = makeUuidV7();
      const born = Date.now();
      const message = captureTrafficOpenSigningMessage({
        instanceId: f.instanceId,
        streamId,
        challenge: challenge!,
        connectionGeneration: 1,
        documentId: docId,
        born,
        owner,
        windowRole: role,
        streams,
      });
      const proof = sign(null, Buffer.from(message), privateKey).toString('base64url');
      const openResp = await fetch(`${f.url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          owner,
          operation: 'open',
          born,
          windowBinding: {
            version: 1,
            kind: 'capture-traffic',
            windowRole: role,
            streamId,
            connectionGeneration: 1,
            documentId: docId,
            ownerStamp: owner,
            streams,
            proof,
          },
        }),
      });
      assert.equal(openResp.status, 200);
      const opened = await openResp.json() as { ok?: boolean; result?: string };
      assert.equal(opened.ok, true);
      assert.ok(opened.result);
      return {
        docId,
        ticket: opened.result,
        async post(channel: string, frame: Record<string, unknown>) {
          const resp = await fetch(`${f.url}/api/ipc/${encodeURIComponent(channel)}`, {
            method: 'POST',
            headers: {
              ...baseHeaders,
              [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
              [HOST_IPC_CONTRACT_HEADER]: fingerprints.get(channel)!,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ owner, documentTicket: opened.result, args: [frame] }),
          });
          return { status: resp.status, body: await resp.json() };
        },
        async markRetiring() {
          const retireMsg = captureTrafficRetireSigningMessage({
            instanceId: f.instanceId,
            streamId,
            challenge: challenge!,
            connectionGeneration: 1,
            documentId: docId,
            ticket: opened.result!,
            owner,
            windowRole: role,
          });
          const retireProof = sign(null, Buffer.from(retireMsg), privateKey).toString('base64url');
          const resp = await fetch(`${f.url}/api/ipc/${encodeURIComponent(DOCUMENT_LIFETIME_CONTROL)}`, {
            method: 'POST',
            headers: {
              ...baseHeaders,
              [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              owner,
              operation: 'mark-retiring',
              ticket: opened.result,
              captureRetireProof: {
                version: 1,
                kind: 'capture-traffic-retire',
                windowRole: role,
                streamId,
                connectionGeneration: 1,
                documentId: docId,
                ownerStamp: owner,
                proof: retireProof,
              },
            }),
          });
          assert.equal(resp.status, 200);
        },
      };
    }

    return { pair, openCapture, close: () => reader.cancel() };
  }

  const desktop1 = await attachRawDesktop();
  const d1Direct1Streams: CaptureTrafficStreamSpec[] = [
    { transport: 'direct-link', reporter: `capture-direct:${randomUUID()}`, generation: 1, stream: randomUUID() },
    { transport: 'agent-net-rtc', reporter: `capture-direct:${randomUUID()}`, generation: 1, stream: randomUUID() },
  ];
  const d1Direct1 = await desktop1.openCapture('capture-direct', d1Direct1Streams);
  const d1Direct1Source = captureReporterKey({ owner: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration, ...d1Direct1Streams[0]! });
  assert.equal((await d1Direct1.post('direct-link:host:traffic', { source: d1Direct1Source, time: now, sequence: 1, sent: 100, received: 110 })).status, 200);
  await d1Direct1.markRetiring();
  assert.equal((await d1Direct1.post('direct-link:host:traffic', { source: d1Direct1Source, time: now, sequence: 1, sent: 100, received: 110, final: true })).status, 200);

  const d1Direct2Streams: CaptureTrafficStreamSpec[] = [
    { transport: 'direct-link', reporter: `capture-direct:${randomUUID()}`, generation: 2, stream: randomUUID() },
    { transport: 'agent-net-rtc', reporter: `capture-direct:${randomUUID()}`, generation: 2, stream: randomUUID() },
  ];
  const d1Direct2 = await desktop1.openCapture('capture-direct', d1Direct2Streams);
  const d1Direct2Source = captureReporterKey({ owner: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration, ...d1Direct2Streams[0]! });
  assert.equal((await d1Direct2.post('direct-link:host:traffic', { source: d1Direct2Source, time: now, sequence: 1, sent: 200, received: 220 })).status, 200);
  await d1Direct2.markRetiring();
  assert.equal((await d1Direct2.post('direct-link:host:traffic', { source: d1Direct2Source, time: now, sequence: 1, sent: 200, received: 220, final: true })).status, 200);

  const d1FilesStreams: CaptureTrafficStreamSpec[] = [
    { transport: 'file-peer', reporter: `capture-files:${randomUUID()}`, generation: 1, stream: randomUUID() },
  ];
  const d1Files = await desktop1.openCapture('capture-files', d1FilesStreams);
  const d1FilesSource = captureReporterKey({ owner: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration, ...d1FilesStreams[0]! });
  assert.equal((await d1Files.post('file-peer:host:traffic', { source: d1FilesSource, time: now, sequence: 1, sent: 50, received: 60 })).status, 200);
  assert.equal((await d1Files.post('file-peer:host:traffic', { source: d1FilesSource, time: now, sequence: 2, sent: 65, received: 75 })).status, 200);

  await desktop1.close();
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));

  const desktop2 = await attachRawDesktop();
  const d2DirectStreams: CaptureTrafficStreamSpec[] = [
    { transport: 'direct-link', reporter: `capture-direct:${randomUUID()}`, generation: 1, stream: randomUUID() },
    { transport: 'agent-net-rtc', reporter: `capture-direct:${randomUUID()}`, generation: 1, stream: randomUUID() },
  ];
  const d2Direct = await desktop2.openCapture('capture-direct', d2DirectStreams);
  const d2DirectSource = captureReporterKey({
    owner: owner.dataOwnerId!,
    ownerGeneration: owner.ownerGeneration,
    ...d2DirectStreams[0]!,
  });
  const d2Sample = await d2Direct.post('direct-link:host:traffic', {
    source: d2DirectSource, time: now, sequence: 1, sent: 40, received: 44,
  });
  assert.equal(d2Sample.status, 200, JSON.stringify(d2Sample));
  await d2Direct.markRetiring();
  const d2Final = await d2Direct.post('direct-link:host:traffic', {
    source: d2DirectSource, time: now, sequence: 1, sent: 40, received: 44, final: true,
  });
  assert.equal(d2Final.status, 200, JSON.stringify(d2Final));

  const d2FilesStreams: CaptureTrafficStreamSpec[] = [
    { transport: 'file-peer', reporter: `capture-files:${randomUUID()}`, generation: 1, stream: randomUUID() },
  ];
  const d2Files = await desktop2.openCapture('capture-files', d2FilesStreams);
  const d2FilesSource = captureReporterKey({
    owner: owner.dataOwnerId!,
    ownerGeneration: owner.ownerGeneration,
    ...d2FilesStreams[0]!,
  });
  const d2FileSample = await d2Files.post('file-peer:host:traffic', {
    source: d2FilesSource, time: now, sequence: 1, sent: 15, received: 17,
  });
  assert.equal(d2FileSample.status, 200, JSON.stringify(d2FileSample));
  await d2Files.markRetiring();
  const d2FileFinal = await d2Files.post('file-peer:host:traffic', {
    source: d2FilesSource, time: now, sequence: 1, sent: 15, received: 17, final: true,
  });
  assert.equal(d2FileFinal.status, 200, JSON.stringify(d2FileFinal));
  await desktop2.close();
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));

  const desktop1Return = await attachRawDesktop(desktop1.pair);
  const d1ReturnStreams: CaptureTrafficStreamSpec[] = [
    { transport: 'direct-link', reporter: `capture-direct:${randomUUID()}`, generation: 3, stream: randomUUID() },
    { transport: 'agent-net-rtc', reporter: `capture-direct:${randomUUID()}`, generation: 3, stream: randomUUID() },
  ];
  const d1Return = await desktop1Return.openCapture('capture-direct', d1ReturnStreams);
  const d1ReturnSource = captureReporterKey({ owner: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration, ...d1ReturnStreams[0]! });
  const d1ReturnResp = await d1Return.post('direct-link:host:traffic', { source: d1ReturnSource, time: now, sequence: 1, sent: 90, received: 99 });
  assert.equal(d1ReturnResp.status, 403, JSON.stringify(d1ReturnResp));
  await desktop1Return.close();
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));

  const desktop2Reconnect = await attachRawDesktop(desktop2.pair);
  const d2Direct2Streams: CaptureTrafficStreamSpec[] = [
    { transport: 'direct-link', reporter: `capture-direct:${randomUUID()}`, generation: 2, stream: randomUUID() },
    { transport: 'agent-net-rtc', reporter: `capture-direct:${randomUUID()}`, generation: 2, stream: randomUUID() },
  ];
  const d2Direct2 = await desktop2Reconnect.openCapture('capture-direct', d2Direct2Streams);
  const d2Direct2Source = captureReporterKey({
    owner: owner.dataOwnerId!,
    ownerGeneration: owner.ownerGeneration,
    ...d2Direct2Streams[0]!,
  });
  const d2Sample2 = await d2Direct2.post('direct-link:host:traffic', {
    source: d2Direct2Source, time: now, sequence: 1, sent: 12, received: 13,
  });
  assert.equal(d2Sample2.status, 200, JSON.stringify(d2Sample2));
  await d2Direct2.markRetiring();
  const d2Final2 = await d2Direct2.post('direct-link:host:traffic', {
    source: d2Direct2Source, time: now, sequence: 1, sent: 12, received: 13, final: true,
  });
  assert.equal(d2Final2.status, 200, JSON.stringify(d2Final2));

  await desktop2Reconnect.close();

  const hours = await f.readTrafficStore();
  assert.equal(hours.reduce((sum, item) => sum + item[1], 0), 100 + 200 + 65 + 40 + 15 + 12);
  assert.equal(hours.reduce((sum, item) => sum + item[2], 0), 110 + 220 + 75 + 44 + 17 + 13);
});
