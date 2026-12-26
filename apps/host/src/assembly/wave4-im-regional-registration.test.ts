import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { WSClient } from '@wecom/aibot-node-sdk';
import type { IMMessageEvent, WecomIM } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  HOST_IPC_MANIFEST_PATH,
  findHostIpcEntry,
  hostIpcFingerprint,
  hostIpcPath,
  type HostIpcEntry,
  type HostIpcHandlerContext,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import type { WechatAuthorizationEvent, WechatTransport } from '@cindy/wechat-ilink';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import type { DocumentScopedImPushStream } from '../../../desktop/src/main/im/feishuRegistrationPushDelivery.js';
import { createHostWechatAuthorizationDelivery } from '../../../desktop/src/main/im/hostWechatAuthorization.js';
import {
  REGIONAL_PUSH_CHANNELS,
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
} from '../../../desktop/src/main/im/regionalPushDelivery.js';
import { deactivateImAccountBoundary } from '../../../desktop/src/main/im/accountBoundary.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { listBotImConnections } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { writeImChatSettings } from '../../../desktop/src/main/im/shared/chatSettingsStore.js';
import type { ImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostImRegionalProduction } from './im-regional-production.js';
import type { RegionalPushFrame } from '../agent/wave4/imRegionalPush.js';
import {
  createRegionalRegistrationRuntime,
  REGIONAL_REGISTRATION_CHANNELS,
  REGIONAL_REGISTRATION_PUSH_CHANNELS,
  type RegionalRegistrationChannel,
  type RegionalRegistrationOverrides,
  type RegionalRegistrationPorts,
} from '../agent/wave4/regionalRegistrationCore.js';
import { createHostAssemblyContext } from './context.js';
import { createHostNativeOwnerEvents, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wave4ImRegionalFamily } from './wave4-im-regional.js';
import { wave4ImRegionalRegistrationFamily } from './wave4-im-regional-registration.js';
import { createWave4ImRegionalRegistrationWiring } from './wave4-im-regional-registration-wiring.js';
import { wireWave4ImRegional } from './wiring/wave4-im-regional.js';

const FAMILY = 'wave4-im-regional-registration';
const ENTRIES = HOST_IPC_FAMILIES[FAMILY];

class FakeWecomSocket extends EventEmitter {
  isConnected = false;
  readonly options: { botId?: string; secret?: string };
  private readonly state: FakeSocketState;
  constructor(options: { botId?: string; secret?: string }, state: FakeSocketState) {
    super();
    this.options = options;
    this.state = state;
  }
  connect() {
    this.state.connectCalls += 1;
    this.state.sockets.push(this);
    if (this.state.autoConnect) {
      queueMicrotask(() => {
        if (this.state.closedSet.has(this)) return;
        this.isConnected = true;
        this.emit('connected');
        this.emit('authenticated');
      });
    }
  }
  completeConnect() {
    if (this.state.closedSet.has(this)) return;
    this.isConnected = true;
    this.emit('connected');
    this.emit('authenticated');
  }
  disconnect() {
    this.isConnected = false;
    this.state.disconnectCalls += 1;
    this.state.closedSet.add(this);
  }
  async disconnectAndWait() {
    this.disconnect();
    await this.state.closeWait;
    if (this.state.failClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }
  async sendMessage() {
    this.state.sentMessages += 1;
  }
}

interface FakeSocketState {
  connectCalls: number;
  disconnectCalls: number;
  sentMessages: number;
  autoConnect: boolean;
  failClose: boolean;
  closeWait: Promise<void>;
  sockets: FakeWecomSocket[];
  closedSet: WeakSet<FakeWecomSocket>;
}

function createFakeSocketState(): FakeSocketState {
  return {
    connectCalls: 0,
    disconnectCalls: 0,
    sentMessages: 0,
    autoConnect: true,
    failClose: false,
    closeWait: Promise.resolve(),
    sockets: [],
    closedSet: new WeakSet(),
  };
}

function createOwnerDb(root: string, ownerId: string, bots: Array<{ id: string; status: string }>) {
  const dbPath = path.join(root, `owner-${ownerId}.sqlite`);
  const sql = new Database(dbPath);
  sql.exec(`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT 'Bot',
      status TEXT NOT NULL DEFAULT 'active'
    );
  `);
  const insert = sql.prepare('INSERT INTO bot_profiles (id, display_name, status) VALUES (?, ?, ?)');
  for (const bot of bots) insert.run(bot.id, `Bot ${bot.id}`, bot.status);
  const client = createDbClientForHandle({
    db: sql,
    drizzle: drizzle(sql),
    dispose: async () => { sql.close(); },
  });
  return { sql, client };
}

interface SlowFsHook {
  seed: number;
  min: number;
  max: number;
  first: number[];
}

const WECOM_QR_ORIGIN = 'https://work.weixin.qq.com';
const WECOM_QR_GENERATE_PATH = '/ai/qc/generate';
const WECOM_QR_QUERY_PATH = '/ai/qc/query_result';

function readSlowFsHook(): SlowFsHook | null {
  const hook = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as SlowFsHook | undefined;
  if (!hook || !Array.isArray(hook.first)) return null;
  return hook;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) break;
    await setImmediate();
  }
}

async function setupHarness(
  t: TestContext,
  options: {
    http?: boolean;
    regionalHandover?: boolean;
    omitRegionalHandover?: boolean;
    useTimers?: boolean;
    bots?: Array<{ id: string; status: string }>;
    fetchHandler?: RegionalRegistrationOverrides['fetch'];
    delegateRegional?: RegionalRegistrationPorts['delegateRegional'];
  } = {},
) {
  if (options.useTimers) t.mock.timers.enable({ apis: ['setTimeout'] });
  deactivateImAccountBoundary();
  const instanceId = randomUUID();
  const token = randomUUID();
  const importRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-reg-root-')));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = importRoot;
  const profileDir = path.join(importRoot, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(importRoot, 'source');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });

  let holdGeneration = 0;
  let held = false;
  let boundaryPending = false;
  let leaseActive = true;
  const occupancy = await admitHostProfile(profileDir, importRoot, {
    target: profileDir,
    importSource,
    assertCurrent: () => {
      if (!leaseActive) throw new Error('[PRECONDITION_FAILED] Lease retired');
      if (held) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => held);
  const realAdmission = occupancy.admission;
  assert.ok(realAdmission, 'expected real profile admission lease');

  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'owner-a', true);
  let owner: HostIpcOwnerStamp = getActiveDataOwnerPushStamp();
  let ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });

  const unbindImPorts = bindImRuntimePorts({
    translate: (k: string) => k,
    companionRoutes: () => ({
      clearBotBindings() {},
      resolveBotByChannel() { return null; },
    }),
    listPluginEngineViews: () => [],
    sessionControl: {
      async acquirePendingAgentSwitchForImSend() { return () => {}; },
      registerSwitchedSessionVendorOptionsResolver() { return () => {}; },
    },
  } as unknown as ImRuntimePorts);
  const dbMap = new Map<string, ReturnType<typeof createOwnerDb>>();
  const primaryDb = createOwnerDb(ownerRoot, 'owner-a', options.bots ?? [
    { id: 'bot-active', status: 'active' },
    { id: 'bot-paused', status: 'archived' },
  ]);
  dbMap.set('owner-a', primaryDb);
  setCurrentDbClient(primaryDb.client, 'owner-a');

  const windowKeys = generateKeyPairSync('ed25519');
  const secretBox = new Map<string, string>();
  const socketState = createFakeSocketState();
  const published: Array<{ channel: string; payload: unknown; ownerStamp: HostIpcOwnerStamp }> = [];
  const documentPushes: RegionalPushFrame[] = [];
  let regionalGateEnabled = options.regionalHandover ?? false;
  const holdListeners = new Set<() => void>();
  const ownerListeners = new Set<() => void>();
  const orchestrators: ImOrchestrator[] = [];
  const personalRuntimes: WecomIM[] = [];
  const mismatches: string[] = [];
  let captureCount = 0;

  const lease = {
    profile: realAdmission.profile,
    release: realAdmission.release,
    assertCurrent() {
      realAdmission.assertCurrent();
      if (!leaseActive) throw new Error('[PRECONDITION_FAILED] Lease retired');
      if (held) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    assertDeliveryCurrent() {
      realAdmission.assertDeliveryCurrent();
      if (!leaseActive) throw new Error('[PRECONDITION_FAILED] Lease retired');
    },
  };

  let confirmationsActive = true;
  const confirmations = createHostConfirmations({ current: () => confirmationsActive });
  const eventHub = createEventHub();

  const defaultFetch: NonNullable<RegionalRegistrationOverrides['fetch']> = async (input, _init, beforeDispatch) => {
    beforeDispatch();
    const url = new URL(input);
    if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
      return Response.json({
        errcode: 0,
        data: { scode: 'scode-1', auth_url: 'https://work.weixin.qq.com/ai/qc/auth?s=1' },
      });
    }
    if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
      return Response.json({
        errcode: 0,
        data: { status: 'success', bot_info: { botid: 'wx-qr-bot', secret: 'wx-qr-secret' } },
      });
    }
    return Response.json({ errcode: 404 }, { status: 404 });
  };

  const makePorts = (): RegionalRegistrationPorts => ({
    profileDir,
    isPackaged: true,
    admission: () => lease as never,
    readOwnerStamp: () => owner,
    readRealm: () => 'cn',
    isOwnerBoundaryPending: () => boundaryPending,
    assertWritable() {
      if (held) throw new Error('[PRECONDITION_FAILED] Profile held');
      if (!leaseActive) throw new Error('[PRECONDITION_FAILED] Lease retired');
    },
    holdGeneration: () => holdGeneration,
    telegram: () => null,
    credentials(authorize) {
      authorize();
      return {
        encrypt(value: string) {
          authorize();
          const key = `enc:${randomUUID()}`;
          secretBox.set(key, value);
          return key;
        },
        decrypt(key: string) {
          authorize();
          const value = secretBox.get(key);
          if (value === undefined) throw new Error('missing cipher');
          return value;
        },
      };
    },
    publish(event) {
      published.push({ channel: event.channel, payload: event.payload, ownerStamp: event.ownerStamp });
      eventHub.publish(event);
    },
    sendToDocument: confirmations.sendToDocument,
    canSendToDocument: confirmations.canSendToDocument,
    captureScope(request) {
      captureCount += 1;
      const docScope = confirmations.captureDocument(request, () => owner, {
        assertCurrent: () => lease.assertDeliveryCurrent(),
      });
      if (!docScope) return null;
      return {
        registration: docScope.registration,
        signal: docScope.signal,
        document: {
          signal: docScope.registration.signal,
          assertCurrent() {
            if (docScope.registration.signal.aborted) {
              throw new Error('[PRECONDITION_FAILED] Document retired');
            }
          },
        },
        assertCurrent: () => docScope.assertCurrent(),
        assertBeforeCommit() {
          docScope.assertCurrent();
          if (held) throw new Error('[PRECONDITION_FAILED] Profile held');
        },
      };
    },
    delegateRegional: options.delegateRegional,
    subscribeHold(listener) {
      holdListeners.add(listener);
      return () => holdListeners.delete(listener);
    },
    subscribeOwnerStop(listener) {
      ownerListeners.add(listener);
      return () => ownerListeners.delete(listener);
    },
    log: { info() {}, warn() {}, error() {} },
  });

  const makeOverrides = (): RegionalRegistrationOverrides => ({
    fetch: options.fetchHandler ?? defaultFetch,
    socket: opts => new FakeWecomSocket(opts, socketState) as unknown as WSClient,
    settleMs: 500,
    onPersonalWecomRuntime(rt) { personalRuntimes.push(rt); },
    onPersonalWecomOrchestrator(orch) { orchestrators.push(orch); },
    onTeammateWecomRuntime(_id, _im, orch) { orchestrators.push(orch); },
  });

  let runtime = createRegionalRegistrationRuntime(makePorts(), makeOverrides());
  const bindings = wave4ImRegionalRegistrationFamily.bind({
    captureRegionalRegistration: (request: HostIpcHandlerContext, channel: RegionalRegistrationChannel) => runtime.invoke(request, channel),
  } as never);

  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries: ENTRIES,
    bindings,
    instanceId,
    assertWritable: () => lease.assertCurrent(),
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => boundaryPending,
  });

  let server: ReturnType<typeof createHostServer> | undefined;
  let serverUrl = '';
  const clientCleanups: Array<() => void> = [];
  const prodCredCodec = {
    encrypt(value: string) {
      const k = `enc:${randomUUID()}`;
      secretBox.set(k, value);
      return k;
    },
    decrypt(key: string) {
      const value = secretBox.get(key);
      if (value === undefined) throw new Error('missing encrypted secret');
      return value;
    },
  };
  const prodTelegramStub = {
    captureRegionalResources(check: () => void) {
      check();
      return {
        media: () => ({ cacheImage: async () => '', cacheMedia: async () => '', getCachedImage: () => null, resolveMediaUrl: async () => '' }),
        files: () => ({ stage: async () => '' }),
        reportDeliveryFailure: () => {},
        personalFeishuIm: () => null,
        personal: {},
        authDeps: {} as never,
        telegramContextId: () => 'tg-reg-test',
        feishuRegistration: () => null,
      };
    },
  };
  const regionalProduction = createHostImRegionalProduction({
    instanceId,
    profileDir,
    version: '1.0.0',
    isPackaged: false,
    outboundFetch: (input, init, beforeDispatch) => (options.fetchHandler ?? defaultFetch)(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      init ?? {},
      beforeDispatch ?? (() => {}),
    ),
    eventHub,
    log: { warn() {} },
    admission: () => lease,
    realm: () => 'cn',
    holdGeneration: () => holdGeneration,
    assertWritable: () => lease.assertCurrent(),
    publicKey: () => windowKeys.publicKey,
    telegram: () => prodTelegramStub as never,
  });
  let regionalOwnerStarted = false;
  function setRegionalHandover(enabled: boolean) {
    if (enabled) {
      if (!regionalOwnerStarted) {
        regionalProduction.startOwner({
          credentials: prodCredCodec,
          current: () => confirmationsActive,
          confirmations,
        });
        regionalOwnerStarted = true;
      }
      return;
    }
    if (regionalOwnerStarted) {
      regionalOwnerStarted = false;
      void regionalProduction.closeOwner();
    }
  }
  if (options.regionalHandover) {
    setRegionalHandover(true);
  }
  if (options.http) {
    server = createHostServer({
      instanceId,
      token,
      events: eventHub,
      readSessionOwnerStamp: () => (boundaryPending ? null : owner),
      isOwnerReady: () => !boundaryPending && Boolean(owner.dataOwnerId),
      requiresNativeOwnerEvent: createHostNativeOwnerEvents(),
      ...(options.omitRegionalHandover ? {} : {
        regionalHandover: () => regionalProduction.endpoint(),
      }),
      connectController(caller: string, send: () => boolean) {
        const close = confirmations.connect(caller, send);
        const register = close.registerDocument;
        return Object.assign(close, {
          registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver),
        });
      },
      ipcRoute: route,
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function openDesktopProxyWindow(
    docId: string,
    opts: { openRegional?: boolean } = {},
  ) {
    assert.ok(server, 'HTTP server not enabled');
    const streamId = randomUUID();
    const capturedOwner = { ...owner };
    const headers = {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': capturedOwner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(capturedOwner.ownerGeneration),
    };
    const streamState: {
      id: string;
      instance: string;
      owner: HostIpcOwnerStamp;
      signal: AbortSignal;
    } = {
      id: streamId,
      instance: instanceId,
      owner: capturedOwner,
      signal: new AbortController().signal,
    };
    const ready = Promise.withResolvers<void>();
    const sseEvents: Array<{ type: string; channel?: string; payload?: unknown; ownerStamp?: unknown }> = [];
    const preloadReceived: Array<{ channel: string; payload: unknown }> = [];
    const page = { generation: 1, destroyed: false, closed: false, detached: false };
    const nav = new AbortController();
    const doc = { id: docId, signal: nav.signal };
    let barrierResolver: (() => void) | undefined;

    const proxy = createHostIpcProxy({
      baseUrl: serverUrl,
      token,
      instanceId,
      documentPolicy: route.documentPolicy,
      modelConnection: () => streamState,
      readOwner: () => ({ ...owner, canEnterApp: true }),
      isOwnerBoundaryPending: () => boundaryPending,
      applyAuthState() {},
      fetch: (url, init) => fetch(url, init),
    });

    const connection = startHostEventStream({
      confirmations: true,
      open(query, signal) {
        streamState.signal = signal;
        return fetch(`${serverUrl}/events${query}`, { headers, signal });
      },
      onState(st) { if (st.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent(event: Record<string, unknown>) {
        sseEvents.push({
          type: String(event.type ?? ''),
          channel: typeof event.channel === 'string' ? event.channel : undefined,
          payload: event.payload,
          ownerStamp: event.ownerStamp,
        });
        if (event.type === 'barrier') {
          barrierResolver?.();
          barrierResolver = undefined;
          return;
        }
        if (event.type !== 'plugin_push' || typeof event.channel !== 'string') return;
        if (REGIONAL_PUSH_CHANNELS.has(event.channel)) {
          if (regionalGateEnabled) proxy.receiveRegional?.(event.channel, event.payload, event.ownerStamp);
        }
      },
    });
    clientCleanups.push(() => {
      proxy.retireDocument?.(docId);
      nav.abort();
      connection.stop();
    });
    await ready.promise;

    const goneListeners = new Set<() => void>();
    const target = {
      pageGeneration: () => page.generation,
      contents: { isDestroyed: () => page.closed },
      frame: {
        isDestroyed: () => page.destroyed,
        get detached() { return page.detached; },
        send(channel: string, payload: unknown) {
          preloadReceived.push({ channel, payload });
        },
      },
      watchGone(fn: () => void) {
        goneListeners.add(fn);
        nav.signal.addEventListener('abort', fn);
        return () => {
          goneListeners.delete(fn);
          nav.signal.removeEventListener('abort', fn);
        };
      },
    };

    if (opts.openRegional !== false) {
      await proxy.openRegional!(doc, target);
    }

    return {
      docId,
      streamId,
      doc,
      page,
      proxy,
      sseEvents,
      preloadReceived,
      async invoke(channel: RegionalRegistrationChannel, args: unknown[] = []) {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry);
        return proxy.invoke(entry, args, doc);
      },
      navigate() {
        page.generation += 1;
        nav.abort();
        for (const fn of goneListeners) fn();
      },
      destroyFrame() {
        page.destroyed = true;
        for (const fn of goneListeners) fn();
      },
      async retire() {
        proxy.retireDocument?.(docId);
        nav.abort();
      },
      disconnect() {
        connection.stop();
      },
      async waitBarrier() {
        const p = new Promise<void>(resolve => { barrierResolver = resolve; });
        eventHub.publish({ type: 'barrier' });
        await p;
      },
    };
  }

  async function openHttpWindow() {
    assert.ok(server, 'HTTP server not enabled');
    const connection = randomUUID();
    const docId = randomUUID();
    const capturedOwner = { ...owner };
    const baseHeaders = {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': capturedOwner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(capturedOwner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${serverUrl}/events${query}`, { headers: baseHeaders, signal }),
      onState(st) { if (st.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    clientCleanups.push(() => stream.stop());
    await ready.promise;
    const openRes = await fetch(`${serverUrl}${hostIpcPath('internal:document-lifetime')}`, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
      },
      body: JSON.stringify({ operation: 'open', born: Date.now(), owner: capturedOwner }),
    });
    assert.equal(openRes.status, 200);
    const ticket = ((await openRes.json()) as { result: string }).result;
    return {
      docId,
      ticket,
      async retire() {
        await fetch(`${serverUrl}${hostIpcPath('internal:document-lifetime')}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId },
          body: JSON.stringify({ operation: 'retire', ticket, owner: capturedOwner }),
        });
      },
      disconnect() { stream.stop(); },
      async call(channel: RegionalRegistrationChannel, args: unknown[] = [], overrideStamp?: HostIpcOwnerStamp, signal?: AbortSignal) {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry);
        const res = await fetch(`${serverUrl}${hostIpcPath(channel)}`, {
          method: 'POST',
          signal,
          headers: {
            ...baseHeaders,
            'content-type': 'application/json',
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
            [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
          },
          body: JSON.stringify({ args, documentTicket: ticket, owner: overrideStamp ?? capturedOwner }),
        });
        const body = await res.json() as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
        return { status: res.status, body };
      },
    };
  }

  function openDirectDocument(docId: string, stamp: HostIpcOwnerStamp = owner) {
    const docEvents: RegionalPushFrame[] = [];
    const deliver = Object.assign(() => true, {
      regional(frame: RegionalPushFrame) {
        docEvents.push(frame);
        documentPushes.push(frame);
        return true;
      },
    });
    const stream = confirmations.connect(docId, () => true);
    const ticket = stream.registerDocument(docId, stamp, deliver)!;
    return {
      docId,
      docEvents,
      retire() { ticket.retire(); },
      disconnect() { stream(); },
      async call(channel: RegionalRegistrationChannel, args: unknown[] = [], overrideStamp?: HostIpcOwnerStamp, signal?: AbortSignal) {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry);
        const replyChecks: Array<() => boolean> = [];
        const replyFinished: Array<() => void> = [];
        const abort = new AbortController();
        const reqSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
        const ctx: HostIpcHandlerContext = {
          owner: overrideStamp ?? owner,
          caller: 'local',
          callerDocument: docId,
          nativeHostInstance: instanceId,
          signal: reqSignal,
          assertCallerAuthorized: () => { if (!confirmationsActive) throw new Error('unauthorized'); },
          registerReplyCheck(fn) { replyChecks.push(fn); },
          onReplyFinished(fn) { replyFinished.push(fn); },
        };
        const bound = ticket.bindAuthenticatedRequest(ctx);
        if (!bound) {
          return { status: 403, body: { ok: false, error: { code: 'PERMISSION_DENIED', message: 'Document retired' } } };
        }
        try {
          const result = await runtime.invoke(ctx, channel)(args);
          const replyAllowed = replyChecks.every(fn => fn());
          for (const fn of replyFinished) fn();
          if (!replyAllowed) {
            return { status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED', message: 'Reply check failed' } } };
          }
          return { status: 200, body: { ok: true, result } };
        } catch (error) {
          for (const fn of replyFinished) fn();
          const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code : 'INTERNAL';
          const message = error instanceof Error ? error.message : String(error);
          return { status: 400, body: { ok: false, error: { code, message } } };
        }
      },
    };
  }

  function triggerHold(nextHeld: boolean) {
    held = nextHeld;
    holdGeneration += 1;
    if (nextHeld) {
      for (const listener of holdListeners) listener();
    }
  }

  function switchOwner(nextOwnerId: string, bots?: Array<{ id: string; status: string }>) {
    for (const listener of ownerListeners) listener();
    commitVolatileAppSession('cloud', nextOwnerId, true);
    owner = getActiveDataOwnerPushStamp();
    ownerRoot = ownerScopedUserDataPath();
    fs.mkdirSync(ownerRoot, { recursive: true });
    let entry = dbMap.get(nextOwnerId);
    if (!entry) {
      entry = createOwnerDb(ownerRoot, nextOwnerId, bots ?? [{ id: 'bot-b', status: 'active' }]);
      dbMap.set(nextOwnerId, entry);
    }
    setCurrentDbClient(entry.client, nextOwnerId);
  }

  async function restartRuntime() {
    await runtime.dispose();
    runtime = createRegionalRegistrationRuntime(makePorts(), makeOverrides());
    return runtime;
  }

  t.after(async () => {
    assert.deepEqual(mismatches, []);
    socketState.failClose = false;
    held = false;
    leaseActive = true;
    confirmationsActive = false;
    while (clientCleanups.length > 0) {
      try { clientCleanups.pop()?.(); } catch {}
    }
    if (options.useTimers) t.mock.timers.reset();
    await setImmediate();
    try { await runtime.dispose(); } catch {}
    try { await regionalProduction.close(); } catch {}
    confirmations.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    for (const entry of dbMap.values()) {
      clearCurrentDbClient(entry.client);
      await entry.client.dispose();
    }
    deactivateImAccountBoundary();
    unbindImPorts();
    occupancy.release();
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    fs.rmSync(importRoot, { recursive: true, force: true });
  });

  return {
    instanceId,
    token,
    serverUrl,
    profileDir,
    get ownerRoot() { return ownerRoot; },
    get owner() { return owner; },
    get runtime() { return runtime; },
    get captureCount() { return captureCount; },
    socketState,
    eventHub,
    published,
    documentPushes,
    orchestrators,
    personalRuntimes,
    secretBox,
    openHttpWindow,
    openDesktopProxyWindow,
    openDirectDocument,
    triggerHold,
    switchOwner,
    restartRuntime,
    setRegionalHandover,
    setRegionalGate(v: boolean) { regionalGateEnabled = v; },
    setLeaseActive(v: boolean) { leaseActive = v; },
    setBoundaryPending(v: boolean) { boundaryPending = v; },
  };
}

test('real HTTP manifest advertises all 12 WeCom and WeChat registration entries with zero Feishu overlap', async t => {
  const h = await setupHarness(t, { http: true });
  const res = await fetch(`${h.serverUrl}${HOST_IPC_MANIFEST_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${h.token}`,
      [HOST_INSTANCE_HEADER]: h.instanceId,
    },
    body: 'null',
  });
  assert.equal(res.status, 200);
  const manifest = await res.json() as { entries: Array<{ channel: string; fingerprint: string }> };
  const byChannel = new Map(manifest.entries.map(item => [item.channel, item.fingerprint]));
  assert.equal(REGIONAL_REGISTRATION_CHANNELS.length, 12);
  for (const channel of REGIONAL_REGISTRATION_CHANNELS) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `entry missing: ${channel}`);
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(byChannel.get(channel), hostIpcFingerprint(entry));
  }
  assert.equal(HOST_IPC_ENTRIES.some(e => e.channel === 'wechatBot:authorize'), true);
  assert.equal(HOST_IPC_ENTRIES.some(e => e.channel === 'wechatBot:cancel-authorization'), true);
  assert.equal(HOST_IPC_ENTRIES.some(e => e.channel === 'wechatBot:set-working-directory'), true);
  assert.equal(ENTRIES.some(e => e.channel.startsWith('feishuBot:')), false);
  assert.ok(HOST_FAMILY_ASSEMBLY.some(f => f.family === FAMILY));
  const nativePush = createHostNativeOwnerEvents();
  for (const ch of REGIONAL_REGISTRATION_PUSH_CHANNELS) {
    assert.equal(nativePush({ type: 'plugin_push', channel: ch }), true);
  }
  const wired = wireWave4ImRegional({
    account: { authenticated: true, realm: 'cn' },
    admission: null,
    captureOwnerCredentials: () => null,
    captureWave4: () => null,
    eventHub: createEventHub(),
    hostLog: { info() {}, warn() {}, error() {} } as never,
    ownerBoundary: { onStop: () => () => undefined } as never,
    profileDir: h.profileDir,
    profileHolds: { subscribe: () => () => undefined } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => h.owner,
      isOwnerBoundaryPending: () => false,
      assertWritable: () => undefined,
      profileHoldGeneration: () => 0,
    },
    telegram: null,
  });
  assert.equal(typeof wired.captureRegionalRegistration, 'function');
  assert.equal(typeof wired.captureRegionalImChannel, 'function');
});

test('real HTTP personal WeCom lifecycle survives onReplyFinished and cleans up personal channel on disconnect', async t => {
  const h = await setupHarness(t, { http: true, regionalHandover: true });
  const win = await h.openHttpWindow();

  const initial = await win.call('wecomBot:get-status');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body.result, {
    status: { kind: 'idle' },
    botId: null,
    ownerUserId: null,
    lifecycleAnnouncement: true,
  });

  writePersonalChannelChoice('wecom', { companionBotId: 'bot-active' }, h.ownerRoot);
  const saved = await win.call('wecomBot:set-config', [{ botId: 'wx-personal-1', secret: 'sec-1' }]);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.result as { botId: string }).botId, 'wx-personal-1');
  await setImmediate();
  assert.equal(h.socketState.connectCalls, 1);
  assert.equal(h.socketState.disconnectCalls, 0);
  assert.equal(h.socketState.sockets[0].isConnected, true);

  const afterReply = await win.call('wecomBot:get-status');
  assert.equal(afterReply.status, 200);
  assert.deepEqual((afterReply.body.result as { status: unknown }).status, { kind: 'connected', appId: 'wx-personal-1' });

  const toggled = await win.call('wecomBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(toggled.status, 200);
  assert.deepEqual(toggled.body.result, { ok: true, lifecycleAnnouncement: false });

  const reconnected = await win.call('wecomBot:reconnect');
  assert.equal(reconnected.status, 200);
  await setImmediate();
  assert.equal(h.socketState.connectCalls, 2);
  assert.equal(h.socketState.sockets[1].isConnected, true);

  const disconnected = await win.call('wecomBot:disconnect');
  assert.equal(disconnected.status, 200);
  assert.deepEqual(disconnected.body.result, {
    status: { kind: 'idle' },
    botId: null,
    ownerUserId: null,
    lifecycleAnnouncement: false,
  });
  assert.equal(readPersonalChannelChoice('wecom', h.ownerRoot).companionBotId, null);
  assert.ok(h.published.some(e => e.channel === 'imPersonalChannel:changed'));
});

test('personal WeCom pre-commit abort cancels uncommitted set-config and writes zero secrets', async t => {
  const h = await setupHarness(t);
  h.socketState.autoConnect = false;
  const win = h.openDirectDocument('win-abort');
  const reqAbort = new AbortController();
  let done = false;
  const pending = win.call('wecomBot:set-config', [{ botId: 'wx-abort', secret: 'sec-abort' }], undefined, reqAbort.signal)
    .finally(() => { done = true; });
  await waitUntil(() => h.socketState.connectCalls > 0 || done);
  assert.equal(h.socketState.connectCalls, 1);
  reqAbort.abort();
  const res = await pending;
  assert.equal(res.body.ok, false);
  await setImmediate();
  assert.equal(h.socketState.disconnectCalls, 1);
  const disk = path.join(h.profileDir, 'safe-storage');
  assert.deepEqual(fs.existsSync(disk) ? fs.readdirSync(disk) : [], []);
});

test('personal WeCom QR registration continues past onReplyFinished, enforces original-window cancel, and keeps bot alive after success', async t => {
  let pollStep = 0;
  const h = await setupHarness(t, {
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({ errcode: 0, data: { scode: 'sc-ok', auth_url: 'https://work.weixin.qq.com/qr/1' } });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        pollStep += 1;
        if (pollStep === 1) return Response.json({ errcode: 0, data: { status: 'scanned' } });
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-qr-live', secret: 'qr-secret-val' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');

  const begin = await winA.call('wecomBot:registration-begin');
  assert.equal(begin.status, 200);
  const beginResult = begin.body.result as { ok: boolean; runId: number; scode: string };
  assert.equal(beginResult.ok, true);
  assert.equal(beginResult.scode, 'sc-ok');

  const wrongWin = await winB.call('wecomBot:registration-cancel', [{ runId: beginResult.runId }]);
  assert.equal(wrongWin.body.ok, false);
  assert.equal(wrongWin.body.error?.code, 'PERMISSION_DENIED');

  const wrongRun = await winA.call('wecomBot:registration-cancel', [{ runId: beginResult.runId + 99 }]);
  assert.equal(wrongRun.body.ok, false);
  assert.equal(wrongRun.body.error?.code, 'PERMISSION_DENIED');

  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'scanned'));
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'success'));

  const regEvents = winA.docEvents.filter(e => e.channel === 'wecomBot:registration-status');
  assert.deepEqual(regEvents.map(e => (e.payload as { status: string }).status), ['scanned', 'success']);
  assert.equal(winB.docEvents.length, 0);
  assert.equal(h.published.some(e => e.channel === 'wecomBot:registration-status'), false);
  assert.equal(JSON.stringify(regEvents).includes('qr-secret-val'), false);
  assert.equal(h.socketState.sockets.at(-1)?.isConnected, true);

  winA.retire();
  await setImmediate();
  assert.equal(h.socketState.disconnectCalls, 0);
  assert.equal(h.socketState.sockets.at(-1)?.isConnected, true);
});

test('personal WeCom QR success hands the socket to the connection lease: status and inbound keep flowing after the originating window closes', async t => {
  const h = await setupHarness(t, { useTimers: true });
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');
  const begin = await winA.call('wecomBot:registration-begin');
  assert.equal((begin.body.result as { ok: boolean }).ok, true);
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'success'));
  assert.ok(winA.docEvents.some(e => (e.payload as { status?: string }).status === 'success'));

  const im = h.personalRuntimes.at(-1)!;
  const socket = h.socketState.sockets.at(-1)!;
  const received: IMMessageEvent[] = [];
  im.onMessage(event => { received.push(event); });
  winA.retire();
  await setImmediate();

  socket.emit('reconnecting');
  assert.equal(im.getConfigState().status.kind, 'connecting');
  socket.emit('authenticated');
  assert.deepEqual(im.getConfigState().status, { kind: 'connected', appId: 'wx-qr-bot' });
  socket.emit('message.text', {
    body: {
      msgid: 'after-qr-1', aibotid: 'wx-qr-bot', chattype: 'single',
      from: { userid: 'owner-u' }, msgtype: 'text', text: { content: 'hello after QR' },
    },
  });
  await waitUntil(() => received.length > 0);
  assert.deepEqual(received.map(event => event.text), ['hello after QR']);

  const status = await winB.call('wecomBot:get-status');
  assert.equal(status.status, 200);
  assert.deepEqual((status.body.result as { status: unknown; botId: string }).status, { kind: 'connected', appId: 'wx-qr-bot' });
  assert.equal(socket.isConnected, true);
  assert.equal(h.socketState.disconnectCalls, 0);
});

test('regional personal WeCom companion member admission follows the selected buddy and group switch', async t => {
  const h = await setupHarness(t);
  writePersonalChannelChoice('wecom', { companionBotId: 'buddy-a' }, h.ownerRoot);
  const win = h.openDirectDocument('win-members');
  const botId = 'wx-companion';
  const saved = await win.call('wecomBot:set-config', [{ botId, secret: 'sec-companion' }]);
  assert.equal(saved.status, 200);
  await waitUntil(() => (h.socketState.sockets.at(-1)?.isConnected ?? false) && h.personalRuntimes.length > 0);
  const im = h.personalRuntimes.at(-1)!;
  assert.equal(im.presetOwnerUserId('owner'), true);
  const socket = h.socketState.sockets.at(-1)!;
  const received: IMMessageEvent[] = [];
  im.onMessage(event => { received.push(event); });
  const chatId = 'wr-regional-companion';
  const settingsKey = (buddy: string) => `companion.${createHash('sha256')
    .update(JSON.stringify([botId, buddy])).digest('hex')}`;
  const sendGroup = async (id: string, sender: string) => {
    socket.emit('message.text', {
      body: {
        msgid: id, aibotid: botId, chattype: 'group', chatid: chatId,
        from: { userid: sender }, msgtype: 'text', text: { content: id },
      },
    });
    for (let i = 0; i < 6; i += 1) await setImmediate();
  };

  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: true }, null, h.ownerRoot);
  await sendGroup('member-a', 'member');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [['member-a', false]]);

  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: false }, null, h.ownerRoot);
  await sendGroup('member-off', 'member');
  assert.equal(received.length, 1);

  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: true }, null, h.ownerRoot);
  writePersonalChannelChoice('wecom', { companionBotId: 'buddy-b' }, h.ownerRoot);
  await sendGroup('member-other-buddy', 'member');
  assert.equal(received.length, 1);

  writeImChatSettings('wecom', settingsKey('buddy-b'), chatId, { members: true }, null, h.ownerRoot);
  await sendGroup('member-b', 'member');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [['member-a', false], ['member-b', false]]);

  writePersonalChannelChoice('wecom', { companionBotId: null }, h.ownerRoot);
  await sendGroup('member-no-buddy', 'member');
  assert.equal(received.length, 2);

  await sendGroup('owner-message', 'owner');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [
    ['member-a', false], ['member-b', false], ['owner-message', true],
  ]);
});

test('personal WeCom QR success refuses a bot a teammate already holds (APP_IN_USE) and leaves only the teammate connected', async t => {
  const h = await setupHarness(t, {
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({ errcode: 0, data: { scode: 'shared-sc', auth_url: 'https://work.weixin.qq.com/qr/shared' } });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-shared', secret: 'shared-sec' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });
  const winA = h.openDirectDocument('win-a');
  const team = await winA.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  assert.equal((team.body.result as { ok: boolean }).ok, true);
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'success'));
  assert.equal(h.runtime.activeTeammateConnectionIds().length, 1);
  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 1);

  const personal = await winA.call('wecomBot:registration-begin');
  assert.equal((personal.body.result as { ok: boolean }).ok, true);
  t.mock.timers.tick(3100);
  const done = (e: RegionalPushFrame) => e.channel === 'wecomBot:registration-status'
    && ['success', 'error'].includes((e.payload as { status: string }).status);
  await waitUntil(() => winA.docEvents.some(done));
  assert.deepEqual(winA.docEvents.filter(done).map(e => (e.payload as { status: string }).status), ['error']);
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 1);
  const status = await winA.call('wecomBot:get-status');
  assert.equal((status.body.result as { botId: string | null }).botId, null);
});

test('personal WeCom QR success and a concurrent set-config commit one at a time on the session queue and keep one consistent bot', async t => {
  const h = await setupHarness(t, { useTimers: true });
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');
  const begin = await winA.call('wecomBot:registration-begin');
  assert.equal((begin.body.result as { ok: boolean }).ok, true);
  h.socketState.autoConnect = false;
  const connectsBefore = h.socketState.connectCalls;
  t.mock.timers.tick(3100);
  await waitUntil(() => h.socketState.connectCalls === connectsBefore + 1);
  assert.equal(h.socketState.connectCalls, connectsBefore + 1);
  const qrSocket = h.socketState.sockets.at(-1)!;
  assert.equal(qrSocket.options.botId, 'wx-qr-bot');

  let manualDone = false;
  const manual = winB.call('wecomBot:set-config', [{ botId: 'wx-manual', secret: 'manual-sec' }]).finally(() => { manualDone = true; });
  await waitUntil(() => h.socketState.connectCalls > connectsBefore + 1, 1500);
  assert.equal(h.socketState.connectCalls, connectsBefore + 1, 'set-config must wait for the QR commit on the session queue');
  assert.equal(manualDone, false);

  qrSocket.completeConnect();
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'success'));
  await waitUntil(() => h.socketState.connectCalls === connectsBefore + 2);
  const manualSocket = h.socketState.sockets.at(-1)!;
  assert.equal(manualSocket.options.botId, 'wx-manual');
  manualSocket.completeConnect();
  const saved = await manual;
  assert.equal(saved.status, 200);
  assert.equal(manualDone, true);

  assert.equal(qrSocket.isConnected, false);
  assert.deepEqual(h.socketState.sockets.filter(s => s.isConnected), [manualSocket]);
  const status = await winB.call('wecomBot:get-status');
  assert.equal((status.body.result as { botId: string | null }).botId, 'wx-manual');
  assert.deepEqual((status.body.result as { status: unknown }).status, { kind: 'connected', appId: 'wx-manual' });
});

test('personal WeCom QR success and a concurrent teammate registration for the same bot commit one at a time: exactly one owner, the other refused', async t => {
  const h = await setupHarness(t, {
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({ errcode: 0, data: { scode: 'race-sc', auth_url: 'https://work.weixin.qq.com/qr/race' } });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-race', secret: 'race-sec' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');
  const personal = await winA.call('wecomBot:registration-begin');
  assert.equal((personal.body.result as { ok: boolean }).ok, true);
  const team = await winB.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  assert.equal((team.body.result as { ok: boolean }).ok, true);
  h.socketState.autoConnect = false;
  const connectsBefore = h.socketState.connectCalls;
  t.mock.timers.tick(3100);
  await waitUntil(() => h.socketState.connectCalls > connectsBefore);
  await waitUntil(() => h.socketState.connectCalls > connectsBefore + 1, 1500);
  assert.equal(h.socketState.connectCalls, connectsBefore + 1, 'only one commit may open a socket for the bot at a time');
  h.socketState.autoConnect = true;
  h.socketState.sockets.at(-1)!.completeConnect();

  const finished = (channel: string) => (e: RegionalPushFrame) => e.channel === channel
    && ['success', 'error'].includes((e.payload as { status: string }).status);
  await waitUntil(() => winA.docEvents.some(finished('wecomBot:registration-status'))
    && winB.docEvents.some(finished('botImConnection:wecom-registration-status')));
  for (let i = 0; i < 10; i += 1) await setImmediate();
  const personalOutcome = (winA.docEvents.filter(finished('wecomBot:registration-status')).at(-1)!.payload as { status: string }).status;
  const teamOutcome = (winB.docEvents.filter(finished('botImConnection:wecom-registration-status')).at(-1)!.payload as { status: string }).status;
  assert.deepEqual([personalOutcome, teamOutcome].sort(), ['error', 'success']);

  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 1);
  const status = await winA.call('wecomBot:get-status');
  const personalBot = (status.body.result as { botId: string | null }).botId;
  const teammateRecords = listBotImConnections().filter(r => r.botContextId === 'wx-race');
  if (personalOutcome === 'success') {
    assert.equal(personalBot, 'wx-race');
    assert.equal(teammateRecords.length, 0);
    assert.equal(h.runtime.activeTeammateConnectionIds().length, 0);
  } else {
    assert.equal(personalBot, null);
    assert.equal(teammateRecords.length, 1);
    assert.equal(h.runtime.activeTeammateConnectionIds().length, 1);
  }
});

test('concurrent WeCom callers during a hold drain share one owner session, and handover then dispose retire every socket', async t => {
  const h = await setupHarness(t);
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');
  const saved = await winA.call('wecomBot:set-config', [{ botId: 'wx-race', secret: 'sec-race' }]);
  assert.equal(saved.status, 200);
  await setImmediate();
  assert.equal(h.personalRuntimes.length, 1);

  const closing = Promise.withResolvers<void>();
  h.socketState.closeWait = closing.promise;
  h.triggerHold(true);
  h.triggerHold(false);
  const first = winA.call('wecomBot:reconnect');
  const second = winB.call('wecomBot:set-lifecycle-announcement', [{ enabled: false }]);
  for (let i = 0; i < 6; i += 1) await setImmediate();
  closing.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  for (let i = 0; i < 4; i += 1) await setImmediate();

  assert.equal(h.personalRuntimes.length, 2);
  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 1);
  await h.runtime.retireForHandoff();
  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 0);
  assert.equal(h.runtime.activeHandleCount(), 0);
  await h.runtime.dispose();
  assert.equal(h.runtime.isRetired(), true);
  assert.equal(h.socketState.sockets.filter(s => s.isConnected).length, 0);
});

for (const mode of ['cancel', 'retire-doc', 'hold', 'owner-switch'] as const) {
  test(`personal WeCom QR registration blocks late credential write and broadcast on ${mode}`, async t => {
    const h = await setupHarness(t, { useTimers: true });
    const winA = h.openDirectDocument('win-a');
    const begin = await winA.call('wecomBot:registration-begin');
    const { runId } = begin.body.result as { runId: number };
    h.socketState.autoConnect = false;

    t.mock.timers.tick(3100);
    await waitUntil(() => h.socketState.connectCalls === 1);
    assert.equal(h.socketState.connectCalls, 1);

    if (mode === 'cancel') {
      const cancelled = await winA.call('wecomBot:registration-cancel', [{ runId }]);
      assert.equal(cancelled.status, 200);
      const again = await winA.call('wecomBot:registration-cancel', [{ runId }]);
      assert.equal(again.body.ok, false);
    } else if (mode === 'retire-doc') {
      winA.retire();
    } else if (mode === 'hold') {
      h.triggerHold(true);
    } else {
      h.switchOwner('owner-b');
    }

    h.socketState.sockets[0].completeConnect();
    if (mode === 'hold' || mode === 'owner-switch') {
      await waitUntil(() => h.runtime.activeHandleCount() === 0);
    }
    for (let i = 0; i < 6; i += 1) await setImmediate();

    const disk = path.join(h.profileDir, 'safe-storage');
    assert.deepEqual(fs.existsSync(disk) ? fs.readdirSync(disk) : [], []);
    const regEvents = winA.docEvents.filter(e => e.channel === 'wecomBot:registration-status');
    assert.deepEqual(
      regEvents.map(e => (e.payload as { status: string }).status),
      mode === 'cancel' ? ['cancelled'] : [],
    );
    assert.equal(h.published.some(e => e.channel === 'wecomBot:registration-status'), false);
  });
}

test('teammate WeCom registration commits real ledger + live transport, survives settings close, and rejects duplicate identity', async t => {
  let pollStep = 0;
  const h = await setupHarness(t, {
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({ errcode: 0, data: { scode: 'team-sc', auth_url: 'https://work.weixin.qq.com/qr/team' } });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        pollStep += 1;
        if (pollStep === 1) return Response.json({ errcode: 0, data: { status: 'scanned' } });
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-team-1', secret: 'team-sec-1' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });
  const winA = h.openDirectDocument('win-a');
  const winB = h.openDirectDocument('win-b');

  const inactive = await winA.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-paused' }]);
  assert.equal(inactive.body.ok, false);
  assert.equal(inactive.body.error?.code, 'PRECONDITION_FAILED');

  const begin = await winA.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  assert.equal(begin.status, 200);
  const { runId } = begin.body.result as { ok: boolean; runId: number };

  const wrongWin = await winB.call('botImConnection:wecom-registration-cancel', [{ runId }]);
  assert.equal(wrongWin.body.ok, false);
  assert.equal(wrongWin.body.error?.code, 'PERMISSION_DENIED');

  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'scanned'));
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.docEvents.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'success'));

  const teamEvents = winA.docEvents.filter(e => e.channel === 'botImConnection:wecom-registration-status');
  assert.deepEqual(teamEvents.map(e => (e.payload as { status: string }).status), ['scanned', 'success'], JSON.stringify(teamEvents));
  assert.equal(winB.docEvents.length, 0);
  assert.equal(h.published.some(e => e.channel === 'botImConnection:wecom-registration-status'), false);
  assert.equal(JSON.stringify(teamEvents).includes('team-sec-1'), false);

  const records = listBotImConnections();
  assert.equal(records.length, 1);
  assert.equal(records[0].channel, 'wecom');
  assert.equal(records[0].botId, 'bot-active');
  assert.equal(records[0].botContextId, 'wx-team-1');
  assert.equal(h.runtime.activeTeammateConnectionIds().length, 1);

  winA.retire();
  await setImmediate();
  assert.equal(h.socketState.sockets[0].isConnected, true);

  const dupPersonal = await winB.call('wecomBot:set-config', [{ botId: 'wx-team-1', secret: 'dup-sec' }]);
  assert.equal(dupPersonal.body.ok, false);
  assert.match(dupPersonal.body.error?.message ?? '', /APP_IN_USE/);
});

test('teammate WeCom registration cancel and document close leave zero persisted records or live transports', async t => {
  const h = await setupHarness(t, { useTimers: true });
  const winA = h.openDirectDocument('win-a');
  const begin = await winA.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  const { runId } = begin.body.result as { runId: number };

  const cancelled = await winA.call('botImConnection:wecom-registration-cancel', [{ runId }]);
  assert.equal(cancelled.status, 200);
  t.mock.timers.tick(3100);
  for (let i = 0; i < 6; i += 1) await setImmediate();

  assert.equal(listBotImConnections().length, 0);
  assert.equal(h.runtime.activeTeammateConnectionIds().length, 0);
  const events = winA.docEvents.filter(e => e.channel === 'botImConnection:wecom-registration-status');
  assert.deepEqual(events.map(e => (e.payload as { status: string }).status), ['cancelled']);
  assert.equal(h.published.some(e => e.channel === 'botImConnection:wecom-registration-status'), false);

  const begin2 = await winA.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  assert.equal(begin2.status, 200);
  winA.retire();
  t.mock.timers.tick(3100);
  for (let i = 0; i < 6; i += 1) await setImmediate();
  assert.equal(listBotImConnections().length, 0);
  assert.equal(h.runtime.activeTeammateConnectionIds().length, 0);
});

test('zero-follow-up-window drain, unconfirmed close blocking/retry, delegation, and Device Link denial', async t => {
  let delegatedCalls = 0;
  const h = await setupHarness(t, {
    http: true,
    regionalHandover: true,
    delegateRegional(_request, channel) {
      if (channel === 'wecomBot:get-status' && delegatedCalls === 0) {
        return async () => {
          delegatedCalls += 1;
          return { status: { kind: 'idle' }, botId: 'delegated', ownerUserId: null, lifecycleAnnouncement: true };
        };
      }
      return null;
    },
  });
  const win = await h.openHttpWindow();

  const delegated = await win.call('wecomBot:get-status');
  assert.equal(delegated.status, 200);
  assert.equal((delegated.body.result as { botId: string }).botId, 'delegated');
  assert.equal(delegatedCalls, 1);
  assert.equal(h.captureCount, 0);

  await runDeviceLinkInvokeContext({ controllerDeviceId: 'remote-dev', channel: 'wecomBot:get-status' }, async () => {
    assert.throws(
      () => h.runtime.invoke({
        caller: 'local', callerDocument: win.docId, owner: h.owner, signal: new AbortController().signal,
        registerReplyCheck: () => undefined, assertCallerAuthorized: () => undefined,
      }, 'wecomBot:get-status'),
      /local window/,
    );
  });

  const saved = await win.call('wecomBot:set-config', [{ botId: 'wx-close-test', secret: 'sec-close' }]);
  assert.equal(saved.status, 200);
  assert.equal(h.runtime.activeHandleCount(), 1);

  h.socketState.failClose = true;
  const failDisconnect = await win.call('wecomBot:disconnect');
  assert.equal(failDisconnect.body.ok, false);
  assert.match(failDisconnect.body.error?.message ?? '', /CLOSE_UNCONFIRMED/);

  const disk = path.join(h.profileDir, 'safe-storage');
  assert.ok(fs.readdirSync(disk).length >= 2);

  h.socketState.failClose = false;
  const okDisconnect = await win.call('wecomBot:disconnect');
  assert.equal(okDisconnect.status, 200);
  assert.equal((okDisconnect.body.result as { botId: string | null }).botId, null);

  const savedAgain = await win.call('wecomBot:set-config', [{ botId: 'wx-handoff-1', secret: 'sec-h1' }]);
  assert.equal(savedAgain.status, 200);
  assert.equal(h.runtime.activeHandleCount(), 1);

  h.socketState.failClose = true;
  await assert.rejects(h.runtime.retireForHandoff(), /CLOSE_UNCONFIRMED/);
  assert.equal(h.runtime.hasUnconfirmedCloses(), true);

  const blocked = await win.call('wecomBot:set-config', [{ botId: 'wx-dual', secret: 'sec-dual' }]);
  assert.equal(blocked.body.ok, false);
  assert.match(blocked.body.error?.message ?? '', /CLOSE_UNCONFIRMED/);

  h.socketState.failClose = false;
  await h.runtime.retireForHandoff();
  assert.equal(h.runtime.hasUnconfirmedCloses(), false);
  assert.equal(h.runtime.isRetired(), true);
  assert.equal(h.runtime.activeHandleCount(), 0);

  const fresh = await win.call('wecomBot:set-config', [{ botId: 'wx-after-retry', secret: 'sec-after' }]);
  assert.equal(fresh.status, 200);
  assert.equal(h.runtime.activeHandleCount(), 1);

  h.triggerHold(true);
  await waitUntil(() => h.runtime.activeHandleCount() === 0);
  assert.equal(h.runtime.activeHandleCount(), 0);
  const writeDuringHold = await win.call('wecomBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(writeDuringHold.body.ok, false);
});

test('cold process recovery, hold resume, and owner switch preserve isolation and real business FS writes', async t => {
  let teamPoll = 0;
  const h = await setupHarness(t, {
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({ errcode: 0, data: { scode: 'cold-sc', auth_url: 'https://work.weixin.qq.com/qr/cold' } });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        teamPoll += 1;
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: `wx-cold-team-${teamPoll}`, secret: 'cold-team-sec' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });
  const win = h.openDirectDocument('win-cold');

  const businessStart = performance.now();
  const saved = await win.call('wecomBot:set-config', [{ botId: 'wx-cold-personal', secret: 'cold-personal-sec' }]);
  assert.equal(saved.status, 200);
  const toggled = await win.call('wecomBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(toggled.status, 200);

  const teamBegin = await win.call('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  assert.equal(teamBegin.status, 200);
  t.mock.timers.tick(3100);
  await waitUntil(() => win.docEvents.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'success'));
  const coldTeamEvents = win.docEvents.filter(e => e.channel === 'botImConnection:wecom-registration-status');
  assert.equal(listBotImConnections().length, 1, JSON.stringify(coldTeamEvents));
  assert.equal(fs.existsSync(path.join(h.ownerRoot, 'bot-im-connections.json')), true);
  assert.ok(fs.readdirSync(path.join(h.profileDir, 'safe-storage')).length >= 4);

  h.triggerHold(true);
  await waitUntil(() => h.runtime.activeHandleCount() === 0);
  assert.equal(h.runtime.activeHandleCount(), 0);
  h.triggerHold(false);

  const resumedStatus = await win.call('wecomBot:get-status');
  assert.equal(resumedStatus.status, 200);
  assert.deepEqual(resumedStatus.body.result, {
    status: { kind: 'connected', appId: 'wx-cold-personal' },
    botId: 'wx-cold-personal',
    ownerUserId: null,
    lifecycleAnnouncement: false,
  });

  await h.restartRuntime();
  const recovered = await win.call('wecomBot:get-status');
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.result, {
    status: { kind: 'connected', appId: 'wx-cold-personal' },
    botId: 'wx-cold-personal',
    ownerUserId: null,
    lifecycleAnnouncement: false,
  });

  const dupAfterRestart = await win.call('wecomBot:set-config', [{ botId: 'wx-cold-team-1', secret: 'dup' }]);
  assert.equal(dupAfterRestart.body.ok, false);
  assert.match(dupAfterRestart.body.error?.message ?? '', /APP_IN_USE/);

  const cleared = await win.call('wecomBot:disconnect');
  assert.equal(cleared.status, 200);
  assert.equal((cleared.body.result as { botId: string | null }).botId, null);
  const businessElapsedMs = performance.now() - businessStart;

  h.switchOwner('owner-b');
  const winB = h.openDirectDocument('win-b');
  const ownerBState = await winB.call('wecomBot:get-status');
  assert.equal(ownerBState.status, 200);
  assert.deepEqual(ownerBState.body.result, {
    status: { kind: 'idle' },
    botId: null,
    ownerUserId: null,
    lifecycleAnnouncement: true,
  });
  const staleWinA = await win.call('wecomBot:get-status');
  assert.equal(staleWinA.body.ok, false);

  const slowHook = readSlowFsHook();
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slowHook, 'expected test-slow-fs preload to be installed');
    assert.ok(Reflect.has(fs.promises.writeFile, Symbol.for('cindy.testSlowFs')));
    assert.ok(slowHook.first.length > 0);
    assert.ok(businessElapsedMs >= slowHook.min, `expected business slow-fs delay >= ${slowHook.min}ms, got ${businessElapsedMs.toFixed(2)}ms`);
    t.diagnostic(`slow-fs business seed=${slowHook.seed} sampleCount=${slowHook.first.length} businessElapsedMs=${businessElapsedMs.toFixed(2)}`);
  }
});

test('Host->SSE->Desktop proxy delivers WeCom registration and status-changed only to originating frame after handover and drops before handover', async t => {
  let personalPoll = 0;
  let teamPoll = 0;
  let failQuery = false;
  let teamMode: 'success' | 'error' = 'success';
  const h = await setupHarness(t, {
    http: true,
    regionalHandover: false,
    useTimers: true,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        return Response.json({
          errcode: 0,
          data: { scode: `sc-${personalPoll}-${teamPoll}`, auth_url: 'https://work.weixin.qq.com/qr/e2e' },
        });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        if (failQuery) return Response.json({ errcode: 500, errmsg: 'simulated qr poll error' }, { status: 500 });
        if (teamMode === 'error') {
          teamPoll += 1;
          return Response.json({ errcode: 500, errmsg: 'simulated team poll error' }, { status: 500 });
        }
        personalPoll += 1;
        if (personalPoll === 1) return Response.json({ errcode: 0, data: { status: 'scanned' } });
        if (personalPoll === 2) {
          return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-sse-personal', secret: 'sse-secret-1' } } });
        }
        teamPoll += 1;
        if (teamPoll === 1) return Response.json({ errcode: 0, data: { status: 'scanned' } });
        return Response.json({ errcode: 0, data: { status: 'success', bot_info: { botid: 'wx-sse-team', secret: 'sse-team-secret' } } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });

  const winA = await h.openDesktopProxyWindow('e2e-win-a');
  const winB = await h.openDesktopProxyWindow('e2e-win-b');

  assert.equal(winA.proxy.receiveRegional!('wecomBot:registration-status', { status: 'cancelled', runId: 1 }, h.owner), false);

  await assert.rejects(
    winA.invoke('wecomBot:registration-begin'),
    /PRECONDITION_FAILED|unavailable|delivery/i,
  );
  await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
  assert.equal(winA.preloadReceived.length, 0);
  assert.equal(winB.preloadReceived.length, 0);

  h.setRegionalHandover(true);
  h.setRegionalGate(true);

  h.eventHub.publish({
    type: 'plugin_push',
    channel: 'wecomBot:registration-status',
    payload: { status: 'pending', runId: 999 },
    ownerStamp: h.owner,
  });
  await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
  assert.equal(winA.preloadReceived.length, 0);
  assert.equal(winB.preloadReceived.length, 0);

  const cancelRun = await winA.invoke('wecomBot:registration-begin') as { ok: boolean; runId: number };
  assert.equal(cancelRun.ok, true);
  await winA.invoke('wecomBot:registration-cancel', [{ runId: cancelRun.runId }]);
  await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
  assert.deepEqual(
    winA.preloadReceived.filter(e => e.channel === 'wecomBot:registration-status').map(e => e.payload),
    [{ status: 'cancelled', runId: cancelRun.runId }],
  );
  assert.equal(winB.preloadReceived.length, 0);

  const okRun = await winA.invoke('wecomBot:registration-begin') as { ok: boolean; runId: number };
  assert.equal(okRun.ok, true);
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'scanned'));
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'success'));
  await winB.waitBarrier();

  const personalStatuses = winA.preloadReceived.filter(e => e.channel === 'wecomBot:registration-status').map(e => (e.payload as { status: string }).status);
  assert.deepEqual(personalStatuses, ['cancelled', 'scanned', 'success']);
  assert.equal(winA.preloadReceived.some(e => e.channel === 'wecomBot:status-changed'), true);
  assert.equal(winB.preloadReceived.length, 0);
  assert.equal(JSON.stringify(winA.preloadReceived).includes('sse-secret-1'), false);
  assert.equal(JSON.stringify(h.eventHub.getEventsSince(0)).includes('wx-sse-personal'), false);

  failQuery = true;
  const errRun = await winA.invoke('wecomBot:registration-begin') as { ok: boolean; runId: number };
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'wecomBot:registration-status' && (e.payload as { status: string }).status === 'error'));
  failQuery = false;
  await winB.waitBarrier();
  assert.equal(winB.preloadReceived.length, 0);

  const teamCancelRun = await winA.invoke('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]) as { ok: boolean; runId: number };
  await winA.invoke('botImConnection:wecom-registration-cancel', [{ runId: teamCancelRun.runId }]);
  await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
  assert.deepEqual(
    winA.preloadReceived.filter(e => e.channel === 'botImConnection:wecom-registration-status').map(e => e.payload),
    [{ status: 'cancelled', runId: teamCancelRun.runId }],
  );
  assert.equal(winB.preloadReceived.length, 0);

  const teamOkRun = await winA.invoke('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]) as { ok: boolean; runId: number };
  assert.equal(teamOkRun.ok, true);
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'scanned'));
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'success'));
  await winB.waitBarrier();
  assert.deepEqual(
    winA.preloadReceived.filter(e => e.channel === 'botImConnection:wecom-registration-status').map(e => (e.payload as { status: string }).status),
    ['cancelled', 'scanned', 'success'],
  );
  assert.equal(winB.preloadReceived.length, 0);

  teamMode = 'error';
  await winA.invoke('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]);
  t.mock.timers.tick(3100);
  await waitUntil(() => winA.preloadReceived.some(e => e.channel === 'botImConnection:wecom-registration-status' && (e.payload as { status: string }).status === 'error'));
  await winB.waitBarrier();
  assert.equal(winB.preloadReceived.length, 0);

  const countBeforeNavigate = winA.preloadReceived.length;
  winA.navigate();
  assert.equal(
    winA.proxy.receiveRegional!('wecomBot:status-changed', {
      document: winA.docId,
      streamId: winA.streamId,
      value: { status: { kind: 'idle' }, botId: null, ownerUserId: null, lifecycleAnnouncement: true },
    }, h.owner),
    false,
  );
  assert.equal(winA.preloadReceived.length, countBeforeNavigate);

  const winC = await h.openDesktopProxyWindow('e2e-win-c');
  await winC.invoke('wecomBot:get-status');
  const prevOwner = { ...h.owner };
  h.switchOwner('owner-b');
  assert.equal(
    winC.proxy.receiveRegional!('wecomBot:status-changed', {
      document: winC.docId,
      streamId: winC.streamId,
      value: { status: { kind: 'idle' }, botId: null, ownerUserId: null, lifecycleAnnouncement: true },
    }, prevOwner),
    false,
  );
  assert.equal(winC.preloadReceived.length, 0);
  winC.disconnect();
  assert.equal(
    winC.proxy.receiveRegional!('wecomBot:registration-status', {
      document: winC.docId,
      streamId: winC.streamId,
      value: { status: 'cancelled', runId: 1 },
    }, h.owner),
    false,
  );
});

test('production createWave4ImRegionalRegistrationWiring wires sendToDocument, delegateRegional, retireForHandoff blocking, and dispose', async t => {
  const h = await setupHarness(t);
  let delegateActive = false;
  let delegatedCalls = 0;
  const sentFrames: RegionalPushFrame[] = [];
  const docA = h.openDirectDocument('wire-doc-a');
  const confirmationsForWiring = createHostConfirmations({ current: () => true });
  t.after(() => confirmationsForWiring.close());
  const streamForWiring = confirmationsForWiring.connect('wire-doc-a', () => true);
  const ticketForWiring = streamForWiring.registerDocument(
    'wire-doc-a',
    h.owner,
    Object.assign(() => true, { regional: (frame: RegionalPushFrame) => { sentFrames.push(frame); return true; } }),
  )!;

  const wiring = createWave4ImRegionalRegistrationWiring({
    account: { authenticated: true, realm: 'cn' },
    admission: {
      profile: h.profileDir,
      assertCurrent() {},
      assertDeliveryCurrent() {},
    } as never,
    captureOwnerCredentials: (_kind, authorize) => {
      authorize();
      return {
        encrypt(v: string) { authorize(); const k = `w:${randomUUID()}`; h.secretBox.set(k, v); return k; },
        decrypt(k: string) { authorize(); const v = h.secretBox.get(k); if (v === undefined) throw new Error('missing'); return v; },
      } as never;
    },
    captureWave4(request) {
      const docScope = confirmationsForWiring.captureDocument(request, () => h.owner, { assertCurrent() {} });
      if (!docScope) return null;
      return {
        scope: {
          registration: docScope.registration,
          signal: docScope.signal,
          document: {
            signal: docScope.registration.signal,
            assertCurrent() { if (docScope.registration.signal.aborted) throw new Error('retired'); },
          },
          assertCurrent: () => docScope.assertCurrent(),
          assertBeforeCommit: () => docScope.assertCurrent(),
        },
      } as never;
    },
    eventHub: h.eventHub,
    hostLog: { info() {}, warn() {}, error() {} } as never,
    ownerBoundary: { onStop: () => () => undefined } as never,
    profileDir: h.profileDir,
    profileHolds: { subscribe: () => () => undefined } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => h.owner,
      isOwnerBoundaryPending: () => false,
      assertWritable: () => undefined,
      profileHoldGeneration: () => 0,
    },
    telegram: null,
    sendToDocument: confirmationsForWiring.sendToDocument,
    delegateRegional: (_req, channel) => delegateActive
      ? async () => { delegatedCalls += 1; return { status: { kind: 'idle' }, botId: `delegated:${channel}`, ownerUserId: null, lifecycleAnnouncement: true }; }
      : null,
  }, {
    socket: opts => new FakeWecomSocket(opts, h.socketState) as unknown as WSClient,
  });
  t.after(async () => {
    h.socketState.failClose = false;
    await wiring.dispose();
  });

  const makeCtx = (): HostIpcHandlerContext => {
    const ctx: HostIpcHandlerContext = {
      owner: h.owner,
      caller: 'local',
      callerDocument: 'wire-doc-a',
      nativeHostInstance: h.instanceId,
      signal: new AbortController().signal,
      assertCallerAuthorized() {},
      registerReplyCheck() {},
      onReplyFinished() {},
    };
    assert.equal(ticketForWiring.bindAuthenticatedRequest(ctx), true);
    return ctx;
  };

  delegateActive = true;
  const delegated = await wiring.sources.captureRegionalRegistration(makeCtx(), 'wecomBot:get-status')([]) as { botId: string };
  assert.equal(delegated.botId, 'delegated:wecomBot:get-status');
  assert.equal(delegatedCalls, 1);
  delegateActive = false;

  const saved = await wiring.sources.captureRegionalRegistration(makeCtx(), 'wecomBot:set-config')([{ botId: 'wx-wire-1', secret: 'sec-w1' }]) as { botId: string };
  assert.equal(saved.botId, 'wx-wire-1');
  assert.ok(sentFrames.some(f => f.channel === 'wecomBot:status-changed' && f.document === 'wire-doc-a'));

  h.socketState.failClose = true;
  await assert.rejects(wiring.retireForHandoff(), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(wiring.runtime()?.hasUnconfirmedCloses(), true);
  await assert.rejects(
    wiring.sources.captureRegionalRegistration(makeCtx(), 'wecomBot:set-config')([{ botId: 'wx-blocked', secret: 'sec-b' }]),
    /CLOSE_UNCONFIRMED/,
  );

  h.socketState.failClose = false;
  await wiring.retireForHandoff();
  assert.equal(wiring.runtime()?.isRetired(), true);
  await wiring.dispose();
  docA.retire();
});

test('no regionalHandover endpoint counterexample: refuses WeCom registration and writes before QR fetch, polling, or socket connect without silent drops', async t => {
  let generateCalls = 0;
  let queryCalls = 0;
  const h = await setupHarness(t, {
    http: true,
    omitRegionalHandover: true,
    regionalHandover: false,
    useTimers: false,
    fetchHandler: async (input, _init, beforeDispatch) => {
      beforeDispatch();
      const url = new URL(input);
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_GENERATE_PATH) {
        generateCalls += 1;
        return Response.json({
          errcode: 0,
          data: { scode: `sc-no-ep-${generateCalls}`, auth_url: 'https://work.weixin.qq.com/qr/no-ep' },
        });
      }
      if (url.origin === WECOM_QR_ORIGIN && url.pathname === WECOM_QR_QUERY_PATH) {
        queryCalls += 1;
        return Response.json({ errcode: 0, data: { status: 'pending' } });
      }
      return Response.json({ errcode: 404 }, { status: 404 });
    },
  });

  const winA = await h.openDesktopProxyWindow('no-ep-win-a', { openRegional: false });
  const winB = await h.openDesktopProxyWindow('no-ep-win-b', { openRegional: false });

  let beginResult: { ok?: boolean; runId?: number } | null = null;
  let beginError: unknown = null;
  try {
    beginResult = await winA.invoke('wecomBot:registration-begin') as { ok?: boolean; runId?: number };
  } catch (error) {
    beginError = error;
  }

  if (beginResult?.ok === true) {
    await winA.invoke('wecomBot:registration-cancel', [{ runId: beginResult.runId }]);
    await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
    winA.disconnect();
    winB.disconnect();
    const originCancels = winA.preloadReceived.filter(
      e => e.channel === 'wecomBot:registration-status' && (e.payload as { status?: string }).status === 'cancelled',
    ).length;
    const siblingCancels = winB.preloadReceived.filter(e => e.channel === 'wecomBot:registration-status').length;
    t.diagnostic(`no-endpoint accepted=${beginResult.ok} origin=${originCancels} sibling=${siblingCancels} generateCalls=${generateCalls} socketConnects=${h.socketState.connectCalls}`);
    assert.equal(originCancels, 1, 'An accepted registration must deliver cancellation to its initiating window');
    assert.fail('Expected wecomBot:registration-begin to refuse before QR fetch when regionalHandover endpoint is absent');
  }

  assert.ok(beginError, 'wecomBot:registration-begin must refuse when originating-window regional push delivery is unavailable');
  assert.match(String(beginError), /PRECONDITION_FAILED|unavailable|delivery/i);
  assert.equal(generateCalls, 0, 'Must refuse before QR generate fetch');
  assert.equal(queryCalls, 0, 'Must refuse before QR polling');
  assert.equal(h.socketState.connectCalls, 0, 'Must refuse before opening WeCom socket');
  assert.equal(h.secretBox.size, 0, 'Must refuse before writing WeCom credentials');

  await assert.rejects(
    winA.invoke('botImConnection:wecom-registration-begin', [{ botId: 'bot-active' }]),
    /PRECONDITION_FAILED|unavailable|delivery/i,
  );
  assert.equal(generateCalls, 0);
  assert.equal(queryCalls, 0);
  assert.equal(h.socketState.connectCalls, 0);
  assert.equal(h.secretBox.size, 0);

  await assert.rejects(
    winA.invoke('wecomBot:set-config', [{ botId: 'wx-no-ep', secret: 'sec-no-ep' }]),
    /PRECONDITION_FAILED|unavailable|delivery/i,
  );
  assert.equal(h.socketState.connectCalls, 0);
  assert.equal(h.secretBox.size, 0);

  const statusBeforeHandover = await winA.invoke('wecomBot:get-status') as { status: { kind: string }; botId: string | null };
  assert.equal(statusBeforeHandover.status.kind, 'idle');
  assert.equal(statusBeforeHandover.botId, null);
  assert.equal(h.socketState.connectCalls, 0, 'wecomBot:get-status must not open WeCom socket when regional delivery is unavailable');

  await Promise.all([winA.waitBarrier(), winB.waitBarrier()]);
  assert.equal(winA.preloadReceived.length, 0);
  assert.equal(winB.preloadReceived.length, 0);
  winA.disconnect();
  winB.disconnect();
});
