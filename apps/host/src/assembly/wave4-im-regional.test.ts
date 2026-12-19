import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { DingTalkIM, DingTalkStreamClient } from '@cindy/im';
import type { WechatTransport } from '@cindy/wechat-ilink';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ENTRIES, hostIpcFingerprint, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { writePersonalChannelChoice, readPersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import type { ImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { writeWechatWorkingDir } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { canonicalizeWechatCompatibilityManifestPayload } from '../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import { WechatTaskStore } from '../../../desktop/src/main/im/wechat/taskStore.js';
import type { WechatIM } from '../../../desktop/src/main/im/wechat/WechatIMCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import {
  createRegionalChannelsRuntime,
  REGIONAL_IM_CHANNELS,
  type RegionalChannelsOverrides,
  type RegionalChannelsPorts,
  type RegionalImChannel,
} from '../agent/wave4/regionalChannelsCore.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostFeishuCompanionRoutes } from '../feishu-companion-routes.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostAssemblyContext } from './context.js';
import { hostAssemblySources } from './wiring/index.js';
import { wave4ImRegionalFamily } from './wave4-im-regional.js';

const unused = (): never => assert.fail('unexpected external access');
const BOT_ACTIVE_A = 'bot-regional-a';
const BOT_ACTIVE_B = 'bot-regional-b';
const BOT_INACTIVE = 'bot-regional-inactive';
const WEBHOOK_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture-key-9876';
const DINGTALK_ACCESS_TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken';

interface SimulatedDingStream {
  readonly appKey: string;
  connects: number;
  disconnects: number;
  connected: boolean;
  registered: boolean;
}

interface FixtureOptions {
  useProductionWiring?: boolean;
  delegateRegional?: RegionalChannelsPorts['delegateRegional'];
  version?: string;
  wechatCompatibilityPolicy?: RegionalChannelsOverrides['wechatCompatibilityPolicy'];
  useDefaultWechatTransport?: boolean;
  includeProductionWritableListeners?: boolean;
}

function createFakeDingStream(
  appKey: string,
  streams: SimulatedDingStream[],
  hooks: { failConnect?: () => boolean; beforeConnect?: () => Promise<void> | void },
): DingTalkStreamClient {
  const probe: SimulatedDingStream = { appKey, connects: 0, disconnects: 0, connected: false, registered: false };
  streams.push(probe);
  const client: DingTalkStreamClient = {
    get connected() { return probe.connected; },
    get registered() { return probe.registered; },
    config: { autoReconnect: false },
    registerCallbackListener() { return client; },
    async connect() {
      probe.connects += 1;
      await hooks.beforeConnect?.();
      if (hooks.failConnect?.()) throw new Error('simulated dingtalk connect failure');
      probe.connected = true;
      probe.registered = true;
    },
    async waitForRegistration() {},
    disconnect() {
      probe.disconnects += 1;
      probe.connected = false;
      probe.registered = false;
    },
    async disconnectAndWait() {
      client.disconnect();
    },
    socketCallBackResponse() {},
  };
  return client;
}

function createFakeWechatTransport(stats: { starts: number; stops: number; activePolls: number; failStop?: () => boolean; onPollExit?: () => void }): WechatTransport {
  return {
    async beginAuthorization() { throw new Error('unused'); },
    async waitAuthorization() { throw new Error('unused'); },
    async poll(_cursor: string, signal?: AbortSignal) {
      stats.activePolls += 1;
      try {
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) { reject(signal.reason); return; }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      } finally {
        stats.activePolls -= 1;
        stats.onPollExit?.();
      }
      return { cursor: _cursor, messages: [] };
    },
    async sendMessage() { return { ret: 0 }; },
    async sendTyping() { return { ret: 0 }; },
    async getConfig() { return { ret: 0, typing_ticket: '' }; },
    async getUploadUrl() { throw new Error('unused'); },
    async uploadMedia() { throw new Error('unused'); },
    async downloadMedia() { throw new Error('unused'); },
    async notifyStart() { stats.starts += 1; },
    async notifyStop() {
      if (stats.failStop?.()) throw new Error('simulated wechat notifyStop failure');
      stats.stops += 1;
    },
  } as unknown as WechatTransport;
}

async function createFixture(context: TestContext, options: FixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-wave4-im-regional-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });

  const state = {
    held: false,
    generation: 1,
    live: true,
    device: false,
    realm: 'cn' as 'cn' | 'global' | null,
    ownerId: 'owner-a',
    beforeReply: null as null | (() => void | Promise<void>),
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.live),
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: state.ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: state.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle(opened);
  setCurrentDbClient(dbClient, state.ownerId);
  t.after(() => { clearCurrentDbClient(dbClient); opened.db.close(); });
  opened.db.prepare(
    'INSERT INTO bot_profiles(id,display_name,status,current_version,created_at,updated_at) VALUES (?, ?, ?, 1, 1, 1)',
  ).run(BOT_ACTIVE_A, 'Regional Bot A', 'active');
  opened.db.prepare(
    'INSERT INTO bot_profiles(id,display_name,status,current_version,created_at,updated_at) VALUES (?, ?, ?, 1, 1, 1)',
  ).run(BOT_ACTIVE_B, 'Regional Bot B', 'active');
  opened.db.prepare(
    'INSERT INTO bot_profiles(id,display_name,status,current_version,created_at,updated_at) VALUES (?, ?, ?, 1, 1, 1)',
  ).run(BOT_INACTIVE, 'Regional Bot Inactive', 'archived');

  const ownerRoot = ownerScopedUserDataPath();
  await mkdir(ownerRoot, { recursive: true });
  const disk = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const secrets = createOwnerScopedImSecretStore({
    userDataDir: () => profile,
    ownerStorageKey: () => dataOwnerStorageKey(state.ownerId),
    isAvailable: () => true,
    readOnlyRecovery: true,
    encrypt: value => disk.encrypt(value),
    decrypt: value => disk.decrypt(value),
  }).secrets;

  const routes = createHostFeishuCompanionRoutes({
    root: ownerRoot,
    captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!,
    maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'],
    created: unused,
    patch: unused,
    cardHome: unused,
    canRun: unused,
    ensureCanonical: unused,
    primaryRoute: unused,
    check: unused,
  });
  t.after(bindImRuntimePorts({
    readDefaults: () => IM_DEFAULT_SETTINGS,
    translate: (key: string) => key,
    companionRoutes: routes.personal,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} },
  } as unknown as ImRuntimePorts));

  const instanceId = 'host-regional-channels';
  const current = () => state.live;
  const readOwnerStamp = getActiveDataOwnerPushStamp;
  const assertWritable = () => {
    if (!state.live) throwIpcError('PRECONDITION_FAILED', 'Host runtime retired');
    if (state.held) throwIpcError('PRECONDITION_FAILED', 'Held');
    occupancy.admission!.assertCurrent();
  };
  const holdListeners = new Set<() => void>();
  const writableListeners = new Set<() => void>();
  const ownerStopListeners = new Set<() => void>();
  const publishedEvents: Array<{ type: string; channel?: string; payload?: unknown; ownerStamp?: unknown }> = [];
  const rawEvents = createEventHub();
  const eventHub = {
    ...rawEvents,
    publish(event: { type: string; channel?: string; payload?: unknown; ownerStamp?: unknown }) {
      publishedEvents.push(event);
      return rawEvents.publish(event as never);
    },
  };
  const docs = createHostConfirmations({ current });
  t.after(docs.close);

  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission: () => occupancy.admission,
    readOwnerStamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation,
    assertWritable,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease),
  });
  const confirmations = owners.bindConfirmations(docs);
  (await owners.beginStartup())({
    current,
    im: { official: () => null },
    rotate: unused,
    batch: {},
    second: { credentials: disk, records: { publish: unused, busy: unused } },
  } as unknown as Wave4OwnerSources);
  t.after(owners.retire);

  const telegramReadyListeners = new Set<() => void>();
  let telegramResourcesReady = true;
  const telegramRuntime = {
    captureRegionalResources: (guard: () => void) => {
      if (!telegramResourcesReady) throwIpcError('PRECONDITION_FAILED', 'Regional IM runtime retired');
      return {
        media: () => ({ cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }),
        files: () => ({ stage: unused }),
        reportDeliveryFailure: async () => { guard(); },
        authDeps: {} as never,
        personal: {} as never,
      };
    },
    onRegionalResourcesReady: (listener: () => void) => {
      telegramReadyListeners.add(listener);
      return () => { telegramReadyListeners.delete(listener); };
    },
  };

  const dingStreams: SimulatedDingStream[] = [];
  const dingRuntimes: DingTalkIM[] = [];
  const dingOrchestrators: ImOrchestrator[] = [];
  const wechatRuntimes: WechatIM[] = [];
  const wechatOrchestrators: ImOrchestrator[] = [];
  const fetchCalls: Array<{ url: string; body: string }> = [];
  const wechatStats = {
    starts: 0,
    stops: 0,
    activePolls: 0,
    failStop: undefined as undefined | (() => boolean),
    onPollExit: undefined as undefined | (() => void),
  };
  const hooks = {
    failConnect: undefined as undefined | (() => boolean),
    beforeConnect: undefined as undefined | (() => Promise<void> | void),
    failFetch: undefined as undefined | ((url: string) => Response | null),
  };

  const overrides: RegionalChannelsOverrides = {
    stream: ({ appKey }) => createFakeDingStream(appKey, dingStreams, hooks),
    ...(options.useDefaultWechatTransport ? {} : { createWechatTransport: () => createFakeWechatTransport(wechatStats) }),
    ...(options.wechatCompatibilityPolicy ? { wechatCompatibilityPolicy: options.wechatCompatibilityPolicy } : {}),
    async fetch(url, init, beforeDispatch) {
      beforeDispatch();
      const body = typeof init.body === 'string' ? init.body : '';
      fetchCalls.push({ url, body });
      const custom = hooks.failFetch?.(url);
      if (custom) return custom;
      if (url === DINGTALK_ACCESS_TOKEN_URL) {
        return new Response(JSON.stringify({ accessToken: 'fixture-ding-token', expireIn: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === WEBHOOK_URL) {
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      assert.fail(`unexpected simulated fetch URL: ${url}`);
    },
    onDingTalkRuntime: rt => dingRuntimes.push(rt),
    onDingTalkOrchestrator: orch => dingOrchestrators.push(orch),
    onWechatRuntime: rt => wechatRuntimes.push(rt),
    onWechatOrchestrator: orch => wechatOrchestrators.push(orch),
  };

  let customRuntime: ReturnType<typeof createRegionalChannelsRuntime> | undefined;
  let bindings: Record<string, HostIpcBinding>;
  if (options.useProductionWiring) {
    const services = {
      account: { authenticated: true, get realm() { return state.realm; } },
      admission: occupancy.admission,
      captureOwnerCredentials: (_kind: string, authorize: () => void) => { authorize(); return disk; },
      captureWave4: owners.capture,
      eventHub,
      hostLog: { info() {}, warn() {}, error() {} },
      ownerBoundary: { onStop: (fn: () => void) => { ownerStopListeners.add(fn); return () => ownerStopListeners.delete(fn); } },
      profileDir: profile,
      profileHolds: { subscribe: (fn: () => void) => { holdListeners.add(fn); return () => holdListeners.delete(fn); } },
      ...(options.version ? { layout: { ...layout, version: options.version } } : {}),
      ...(options.includeProductionWritableListeners ? { profileWritableListeners: writableListeners } : {}),
      taskWriteAdmission: {
        readOwnerStamp,
        isOwnerBoundaryPending: () => false,
        assertWritable,
        profileHoldGeneration: () => state.generation,
      },
      telegram: telegramRuntime,
      runtime: { get owner() { return state.ownerId; }, state: 'ready' },
      assertWritable,
      profileHoldGeneration: () => state.generation,
      localDbAdmission: {
        readOwnerStamp,
        isOwnerBoundaryPending: () => false,
        assertWritable,
        profileHoldGeneration: () => state.generation,
      },
      profile: {} as never,
      getGhostsIpcService: () => null,
    };
    const sources = hostAssemblySources(new Proxy(services, {
      get(target, prop) { return Reflect.has(target, prop) ? Reflect.get(target, prop) : unused; },
    }) as never);
    const ctx = createHostAssemblyContext(sources, [wave4ImRegionalFamily]);
    bindings = wave4ImRegionalFamily.bind(ctx);
  } else {
    customRuntime = createRegionalChannelsRuntime({
      profileDir: profile,
      version: options.version,
      admission: () => occupancy.admission,
      readOwnerStamp,
      readRealm: () => state.realm,
      isOwnerBoundaryPending: () => false,
      assertWritable,
      holdGeneration: () => state.generation,
      telegram: () => telegramRuntime as never,
      credentials: authorize => { authorize(); return disk; },
      publish: event => eventHub.publish(event),
      captureScope: request => owners.capture(request)?.scope ?? null,
      delegateRegional: options.delegateRegional,
      subscribeHold: fn => { holdListeners.add(fn); return () => holdListeners.delete(fn); },
      subscribeProfileWritable: fn => { writableListeners.add(fn); return () => writableListeners.delete(fn); },
      subscribeOwnerStop: fn => { ownerStopListeners.add(fn); return () => ownerStopListeners.delete(fn); },
      log: { info() {}, warn() {}, error() {} },
    }, overrides);
    t.after(() => customRuntime!.dispose());
    const ctx = createHostAssemblyContext({
      admission: occupancy.admission,
      profileDir: profile,
      profile: {} as never,
      runtime: { get owner() { return state.ownerId; } },
      eventHub,
      assertWritable,
      localDbAdmission: {
        readOwnerStamp,
        isOwnerBoundaryPending: () => false,
        assertWritable,
        profileHoldGeneration: () => state.generation,
      },
      profileHoldGeneration: () => state.generation,
      getGhostsIpcService: () => null,
      captureRegionalImChannel: (request: HostIpcHandlerContext, channel: RegionalImChannel) => customRuntime!.invoke(request, channel),
    } as never, [wave4ImRegionalFamily]);
    bindings = wave4ImRegionalFamily.bind(ctx);
  }

  let abortCurrentRequest: (() => void) | undefined;
  const wrappedBindings: Record<string, HostIpcBinding> = Object.fromEntries(
    Object.entries(bindings).map(([channel, handler]) => [
      channel,
      async (args, req) => {
        const run = async () => {
          const result = await handler(args, req);
          if (state.beforeReply) {
            const hook = state.beforeReply;
            state.beforeReply = null;
            await hook();
          }
          return result;
        };
        if (state.device) {
          return runDeviceLinkInvokeContext({
            controllerDeviceId: 'remote-dev-1',
            channel,
          }, run);
        }
        return run();
      },
    ]),
  );

  const regionalEntries = HOST_IPC_ENTRIES.filter(entry =>
    (REGIONAL_IM_CHANNELS as readonly string[]).includes(entry.channel),
  );
  assert.equal(regionalEntries.length, 13);

  const route = createHostIpcRoute({
    instanceId,
    readOwnerStamp,
    entries: regionalEntries,
    assertWritable,
    bindings: wrappedBindings,
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events: rawEvents,
    isOwnerReady: () => state.live,
    readSessionOwnerStamp: readOwnerStamp,
    ipcRoute: route,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => stop(), stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwnerStamp(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function openWindow() {
    const connId = randomUUID();
    const documentId = randomUUID();
    const ready = Promise.withResolvers<void>();
    const ownerStamp = readOwnerStamp();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connId,
      'x-cindy-host-owner': ownerStamp.dataOwnerId!,
      'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
    };
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;

    const post = (api: string, body: object, channel?: string) => {
      const entry = channel ? regionalEntries.find(e => e.channel === channel) : undefined;
      const ac = new AbortController();
      if (channel) abortCurrentRequest = () => ac.abort();
      return fetch(`${url}/api/${api}`, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          ...headers,
          'x-cindy-ipc-document': documentId,
          'content-type': 'application/json',
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
        },
        body: JSON.stringify({ ...body, owner: readOwnerStamp() }),
      });
    };
    const openedDoc = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    const ticket = (await openedDoc.json()).result as string;

    async function rawPost(channel: RegionalImChannel, body: object) {
      try {
        const res = await post(`ipc/${encodeURIComponent(channel)}`, body, channel);
        return { status: res.status, data: await res.json().catch(() => ({})) };
      } catch {
        return { status: 499, data: { error: { code: 'ABORTED', message: 'aborted' } } };
      }
    }
    async function call(channel: RegionalImChannel, args: unknown[] = [], overrideTicket?: string) {
      return rawPost(channel, { documentTicket: overrideTicket ?? ticket, args });
    }
    async function ok<T = unknown>(channel: RegionalImChannel, args: unknown[] = []): Promise<T> {
      const res = await call(channel, args);
      assert.equal(res.status, 200, `${channel} failed: ${JSON.stringify(res.data)}`);
      return (res.data as { result: T }).result;
    }
    async function fail(channel: RegionalImChannel, args: unknown[] = []) {
      const res = await call(channel, args);
      assert.ok(res.status >= 400, `${channel} unexpectedly succeeded: ${JSON.stringify(res.data)}`);
      return res as { status: number; data: { error: { code: string; message: string } } };
    }
    return {
      ticket,
      rawPost,
      call,
      ok,
      fail,
      retire: () => post('ipc/internal%3Adocument-lifetime', { operation: 'retire', ticket }),
    };
  }

  return {
    root,
    profile,
    ownerRoot,
    db: opened.db,
    dbClient,
    state,
    secrets,
    publishedEvents,
    dingStreams,
    dingRuntimes,
    dingOrchestrators,
    wechatRuntimes,
    wechatOrchestrators,
    wechatStats,
    fetchCalls,
    hooks,
    customRuntime,
    writableListeners,
    openWindow,
    hold(on: boolean) {
      state.held = on;
      state.generation += 1;
      if (on) for (const fn of holdListeners) fn();
    },
    notifyProfileWritable() {
      for (const fn of writableListeners) fn();
    },
    setTelegramResourcesReady(ready: boolean) {
      telegramResourcesReady = ready;
      if (ready) {
        for (const fn of [...telegramReadyListeners]) fn();
      }
    },
    switchOwner(nextOwner: string) {
      state.ownerId = nextOwner;
      configureHostOwner({ userDataDir: profile, ownerId: nextOwner });
      for (const fn of ownerStopListeners) fn();
    },
    release: () => occupancy.release(),
    abort: () => () => abortCurrentRequest?.(),
    beforeReply(fn: () => void | Promise<void>) { state.beforeReply = fn; },
  };
}

test('production wiring mounts all 13 wave4-im-regional channels cleanly over real HTTP', async t => {
  const f = await createFixture(t, { useProductionWiring: true });
  const win = await f.openWindow();
  assert.deepEqual(await win.ok('dingtalkBot:get-state'), {
    status: { kind: 'idle' }, appKey: null, hasSecret: false, ownerUserId: null,
  });
  assert.deepEqual(await win.ok('wechatBot:get-state'), {
    phase: 'disconnected', bound: false, queuedTasks: 0,
  });
  assert.deepEqual(await win.ok('wecomGroupNotification:get-state'), {
    configured: false, enabled: false,
  });
});

test('DingTalk 4 channels persist encrypted credentials, reconnect, clear personal choice, and survive hold readback', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();

  assert.deepEqual(await win.ok('dingtalkBot:get-state'), {
    status: { kind: 'idle' }, appKey: null, hasSecret: false, ownerUserId: null,
  });
  assert.equal((await win.fail('dingtalkBot:reconnect')).data.error.code, 'PRECONDITION_FAILED');

  writePersonalChannelChoice('dingtalk', { companionBotId: BOT_ACTIVE_A }, f.ownerRoot);
  const saved = await win.ok<{ status: { kind: string; appId?: string }; appKey: string; hasSecret: boolean }>(
    'dingtalkBot:save',
    [{ appKey: 'ding-app-key-1', appSecret: 'ding-app-secret-1' }],
  );
  assert.equal(saved.status.kind, 'connected');
  assert.equal(saved.status.appId, 'ding-app-key-1');
  assert.equal(saved.appKey, 'ding-app-key-1');
  assert.equal(saved.hasSecret, true);
  assert.equal(f.dingStreams.length, 1);
  assert.equal(f.dingStreams[0]!.connects, 1);
  assert.equal(f.secrets.read('dingtalk-bot-app-key'), 'ding-app-key-1');
  assert.ok(f.publishedEvents.some(e => e.channel === 'dingtalkBot:status-change'));

  const reconnected = await win.ok<{ status: { kind: string }; appKey: string }>('dingtalkBot:reconnect');
  assert.equal(reconnected.status.kind, 'connected');
  assert.equal(reconnected.appKey, 'ding-app-key-1');
  assert.equal(f.dingStreams.length, 2);

  f.hold(true);
  await setImmediate();
  const heldRead = await win.ok<{ status: { kind: string }; appKey: string | null; hasSecret: boolean }>('dingtalkBot:get-state');
  assert.equal(heldRead.appKey, 'ding-app-key-1');
  assert.equal(heldRead.hasSecret, true);
  assert.equal((await win.fail('dingtalkBot:save', [{ appKey: 'k2', appSecret: 's2' }])).data.error.code, 'PRECONDITION_FAILED');

  f.hold(false);
  const cleared = await win.ok<{ ok: true }>('dingtalkBot:clear');
  assert.deepEqual(cleared, { ok: true });
  assert.equal(f.secrets.read('dingtalk-bot-app-key'), null);
  assert.equal(f.secrets.read('dingtalk-bot-app-secret'), null);
  assert.equal(readPersonalChannelChoice('dingtalk', f.ownerRoot).companionBotId, null);
  assert.deepEqual(await win.ok('dingtalkBot:get-state'), {
    status: { kind: 'idle' }, appKey: null, hasSecret: false, ownerUserId: null,
  });
});

test('WeChat 4 channels enforce companion lock/reassign, working dir reset under post-commit hold, and strict unbind', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();

  assert.deepEqual(await win.ok('wechatBot:get-state'), {
    phase: 'disconnected', bound: false, queuedTasks: 0,
  });
  assert.equal(
    (await win.fail('wechatBot:set-companion', [BOT_INACTIVE])).data.error.code,
    'PRECONDITION_FAILED',
  );

  const boundA = await win.ok<{ version: number; companionBotId?: string; workingDir: string | null; workingDirAvailable: boolean }>(
    'wechatBot:set-companion',
    [BOT_ACTIVE_A],
  );
  assert.equal(boundA.version, 1);
  assert.equal(boundA.companionBotId, BOT_ACTIVE_A);
  assert.equal(boundA.workingDir, null);
  assert.ok(f.publishedEvents.some(e => e.channel === 'wechatBot:channel-settings-changed'));

  const conflict = await win.fail('wechatBot:set-companion', [BOT_ACTIVE_B]);
  assert.equal(conflict.data.error.code, 'PRECONDITION_FAILED');
  assert.match(conflict.data.error.message, /WECHAT_COMPANION_IN_USE/);

  const boundB = await win.ok<{ companionBotId?: string }>('wechatBot:set-companion', [BOT_ACTIVE_B, { allowReassign: true }]);
  assert.equal(boundB.companionBotId, BOT_ACTIVE_B);

  const clearedCompanion = await win.ok<{ companionBotId?: string }>('wechatBot:set-companion', [null]);
  assert.equal(clearedCompanion.companionBotId, undefined);
  assert.equal((await win.ok<{ companionBotId?: string }>('wechatBot:set-companion', [BOT_ACTIVE_B])).companionBotId, BOT_ACTIVE_B);

  writeWechatWorkingDir(f.ownerRoot, f.ownerRoot);
  f.beforeReply(() => { f.state.held = true; f.state.generation += 1; });
  const reset = await win.ok<{ companionBotId?: string; workingDir: string | null }>('wechatBot:reset-working-directory');
  assert.equal(reset.companionBotId, BOT_ACTIVE_B);
  assert.equal(reset.workingDir, null);

  f.hold(false);
  writePersonalChannelChoice('wechat', { companionBotId: BOT_ACTIVE_B }, f.ownerRoot);
  assert.deepEqual(await win.ok('wechatBot:unbind'), { ok: true });
  assert.equal(readPersonalChannelChoice('wechat', f.ownerRoot).companionBotId, null);
  assert.deepEqual(await win.ok('wechatBot:get-state'), {
    phase: 'disconnected', bound: false, queuedTasks: 0,
  });
});

test('WeCom group notification 5 channels validate webhook, atomic save/test/toggle/clear, and read during hold', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();

  assert.deepEqual(await win.ok('wecomGroupNotification:get-state'), { configured: false, enabled: false });
  assert.equal(
    (await win.fail('wecomGroupNotification:save-and-test', ['https://evil.example/hook', 'hello'])).data.error.code,
    'INVALID_PARAMS',
  );
  assert.equal(f.fetchCalls.length, 0);

  const saved = await win.ok<{ configured: boolean; enabled: boolean; maskedKey?: string }>(
    'wecomGroupNotification:save-and-test',
    [WEBHOOK_URL, 'Hello WeCom Group'],
  );
  assert.deepEqual(saved, { configured: true, enabled: true, maskedKey: '••••9876' });
  assert.equal(f.fetchCalls.length, 1);
  assert.equal(f.fetchCalls[0]!.url, WEBHOOK_URL);

  assert.deepEqual(await win.ok('wecomGroupNotification:test', ['Ping check']), { ok: true });
  assert.equal(f.fetchCalls.length, 2);

  const disabled = await win.ok<{ configured: boolean; enabled: boolean; maskedKey?: string }>(
    'wecomGroupNotification:set-enabled',
    [false],
  );
  assert.deepEqual(disabled, { configured: true, enabled: false, maskedKey: '••••9876' });

  f.hold(true);
  assert.deepEqual(await win.ok('wecomGroupNotification:get-state'), {
    configured: true, enabled: false, maskedKey: '••••9876',
  });
  assert.equal((await win.fail('wecomGroupNotification:set-enabled', [true])).data.error.code, 'PRECONDITION_FAILED');

  f.hold(false);
  const cleared = await win.ok<{ configured: boolean; enabled: boolean }>('wecomGroupNotification:clear');
  assert.deepEqual(cleared, { configured: false, enabled: false });
  assert.deepEqual(await win.ok('wecomGroupNotification:get-state'), { configured: false, enabled: false });

  f.state.realm = null;
  assert.equal((await win.fail('wecomGroupNotification:get-state')).data.error.code, 'PRECONDITION_FAILED');
  f.state.realm = 'cn';
});

test('all 13 regional channels enforce native document lifetime, Device Link denial, and held write refusal', async t => {
  const f = await createFixture(t);
  const first = await f.openWindow(), second = await f.openWindow();
  const validArgs: Record<RegionalImChannel, unknown[]> = {
    'dingtalkBot:clear': [],
    'dingtalkBot:get-state': [],
    'dingtalkBot:reconnect': [],
    'dingtalkBot:save': [{ appKey: 'k1', appSecret: 's1' }],
    'wechatBot:get-state': [],
    'wechatBot:reset-working-directory': [],
    'wechatBot:set-companion': [BOT_ACTIVE_A],
    'wechatBot:unbind': [],
    'wecomGroupNotification:clear': [],
    'wecomGroupNotification:get-state': [],
    'wecomGroupNotification:save-and-test': [WEBHOOK_URL, 'hello'],
    'wecomGroupNotification:set-enabled': [true],
    'wecomGroupNotification:test': ['hello'],
  };

  for (const channel of REGIONAL_IM_CHANNELS) {
    assert.equal((await first.rawPost(channel, { args: validArgs[channel] })).status, 403, channel);
    assert.ok((await second.call(channel, validArgs[channel], first.ticket)).status >= 400, channel);
  }
  f.state.device = true;
  for (const channel of REGIONAL_IM_CHANNELS) {
    assert.ok((await first.call(channel, validArgs[channel])).status >= 400, channel);
  }
  f.state.device = false;

  f.hold(true);
  for (const channel of REGIONAL_IM_CHANNELS) {
    if (channel.endsWith(':get-state')) {
      assert.equal((await first.call(channel, validArgs[channel])).status, 200, channel);
    } else {
      assert.equal((await first.fail(channel, validArgs[channel])).data.error.code, 'PRECONDITION_FAILED', channel);
    }
  }
  f.hold(false);
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return'] as const) {
  test('regional channels refuse final reply after losing ' + mode, async t => {
    const sub = await createFixture(t);
    const page = await sub.openWindow();
    const abort = sub.abort();
    let reached = false;
    sub.beforeReply(async () => {
      reached = true;
      if (mode === 'abort') abort();
      if (mode === 'release') sub.release();
      if (mode === 'cutover') sub.state.live = false;
      if (mode === 'retire') await page.retire();
      if (mode === 'switch' || mode === 'return') sub.switchOwner('owner-b');
      if (mode === 'return') sub.switchOwner('owner-a');
    });
    await page.fail('wecomGroupNotification:get-state');
    assert.equal(reached, true, mode);
  });
}

test('strict dispose(true), phased session drain, re-entrancy rejection, unconfirmed close blocking, and regional delegation', async t => {
  let regionalActive = false;
  const delegated: string[] = [];
  const f = await createFixture(t, {
    delegateRegional: (_req, channel) => regionalActive
      ? async () => { delegated.push(channel); return { status: { kind: 'idle' }, appKey: null, hasSecret: false, ownerUserId: null }; }
      : null,
  });
  const winA = await f.openWindow(), winB = await f.openWindow();

  await winA.ok('dingtalkBot:save', [{ appKey: 'ding-strict-1', appSecret: 'ding-secret-1' }]);
  const firstIm = f.dingRuntimes[0]!;
  const firstOrch = f.dingOrchestrators[0]!;
  const disposeArgs: Array<boolean | undefined> = [];
  let unregisterCount = 0;
  let drainCount = 0;
  let failDrain = true;
  let keepActive = false;
  let reentrantError: unknown;
  const disposeEntered = Promise.withResolvers<void>(), disposeRelease = Promise.withResolvers<void>();
  t.after(() => disposeRelease.resolve());

  const origDispose = firstIm.dispose.bind(firstIm);
  firstIm.dispose = (async (strict?: boolean) => {
    disposeArgs.push(strict);
    try { await f.customRuntime!.retire(); } catch (error) { reentrantError = error; }
    disposeEntered.resolve();
    await disposeRelease.promise;
    return origDispose(strict);
  }) as typeof firstIm.dispose;

  const origUnregister = firstOrch.unregister.bind(firstOrch);
  firstOrch.unregister = () => { unregisterCount += 1; return origUnregister(); };

  const origDrain = firstOrch.disposeAllSessions.bind(firstOrch);
  firstOrch.disposeAllSessions = async () => {
    if (failDrain) throw new Error('simulated dingtalk session drain failure');
    drainCount += 1;
    return origDrain();
  };
  firstOrch.turnRunner.hasActiveWork = () => keepActive;

  f.hold(true);
  await disposeEntered.promise;
  assert.deepEqual(disposeArgs, [true]);
  assert.match(String(reentrantError), /IM_TRANSPORT_CLOSE_REENTRANT/);

  f.state.held = false;
  f.state.generation += 1;
  const blockedPromise = winB.fail('dingtalkBot:reconnect');
  await setImmediate();
  assert.equal(f.dingRuntimes.length, 1);

  disposeRelease.resolve();
  const failedDrain = await blockedPromise;
  assert.match(failedDrain.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.deepEqual(disposeArgs, [true]);
  assert.equal(unregisterCount, 1);
  assert.equal(drainCount, 0);
  assert.equal(f.dingRuntimes.length, 1);

  failDrain = false;
  keepActive = true;
  const stillActive = await winB.fail('dingtalkBot:reconnect');
  assert.match(stillActive.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.deepEqual(disposeArgs, [true]);
  assert.equal(unregisterCount, 1);
  assert.equal(f.dingRuntimes.length, 1);

  keepActive = false;
  const [r1, r2] = await Promise.all([
    winA.ok<{ status: { kind: string } }>('dingtalkBot:get-state'),
    winB.ok<{ status: { kind: string } }>('dingtalkBot:get-state'),
  ]);
  assert.equal(r1.status.kind, 'connected');
  assert.equal(r2.status.kind, 'connected');
  assert.equal(f.dingRuntimes.length, 2);
  assert.deepEqual(disposeArgs, [true]);
  assert.equal(unregisterCount, 1);
  assert.ok(drainCount >= 1);

  await winA.retire();
  assert.equal((await winB.ok<{ status: { kind: string } }>('dingtalkBot:get-state')).status.kind, 'connected');
  assert.equal(f.dingRuntimes.length, 2);

  regionalActive = true;
  const secondIm = f.dingRuntimes[1]!;
  let secondStrict = false;
  const origSecondDispose = secondIm.dispose.bind(secondIm);
  secondIm.dispose = (async (strict?: boolean) => {
    if (strict === true) secondStrict = true;
    return origSecondDispose(strict);
  }) as typeof secondIm.dispose;

  const [delegatedResult] = await Promise.all([
    winB.ok<{ appKey: string | null }>('dingtalkBot:get-state'),
    f.customRuntime!.retire(),
  ]);
  assert.equal(delegatedResult.appKey, null);
  assert.deepEqual(delegated, ['dingtalkBot:get-state']);
  assert.equal(secondStrict, true);
  assert.equal(f.dingRuntimes.length, 2);
});

test('WeChat phased close blocks takeover on dispose failure and resumes without double-dispose', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();
  await win.ok('wechatBot:set-companion', [BOT_ACTIVE_A]);
  const firstWechat = f.wechatRuntimes[0]!;
  const firstOrch = f.wechatOrchestrators[0]!;
  let disposeCalls = 0;
  let unregisterCalls = 0;
  let failWechatDispose = true;
  const origDispose = firstWechat.dispose.bind(firstWechat);
  firstWechat.dispose = async () => {
    disposeCalls += 1;
    if (failWechatDispose) throw new Error('simulated wechat dispose failure');
    return origDispose();
  };
  const origUnregister = firstOrch.unregister.bind(firstOrch);
  firstOrch.unregister = () => { unregisterCalls += 1; return origUnregister(); };

  f.hold(true);
  await setImmediate();
  f.state.held = false;
  f.state.generation += 1;
  const blocked = await win.fail('wechatBot:reset-working-directory');
  assert.match(blocked.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.wechatRuntimes.length, 1);

  failWechatDispose = false;
  const reset = await win.ok<{ companionBotId?: string; workingDir: string | null }>('wechatBot:reset-working-directory');
  assert.equal(reset.companionBotId, BOT_ACTIVE_A);
  assert.equal(reset.workingDir, null);
  assert.equal(f.wechatRuntimes.length, 2);
  assert.ok(disposeCalls >= 2);
  assert.equal(unregisterCalls, 1);
});

test('DingTalk save and reconnect stay connected after reply completion while pre-commit abort blocks and hold/owner/lease revocation disconnects', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();

  const saved = await win.ok<{ status: { kind: string; appId?: string }; appKey: string }>(
    'dingtalkBot:save',
    [{ appKey: 'ding-live-key', appSecret: 'ding-live-secret' }],
  );
  assert.equal(saved.status.kind, 'connected');
  await setImmediate();

  assert.equal(f.dingStreams.length, 1);
  assert.equal(f.dingStreams[0]!.connected, true);
  assert.equal(f.dingStreams[0]!.disconnects, 0);
  const stateAfterSave = await win.ok<{ status: { kind: string; appId?: string }; appKey: string; hasSecret: boolean }>('dingtalkBot:get-state');
  assert.equal(stateAfterSave.status.kind, 'connected');
  assert.equal(stateAfterSave.status.appId, 'ding-live-key');
  assert.equal(stateAfterSave.appKey, 'ding-live-key');
  assert.equal(stateAfterSave.hasSecret, true);
  assert.equal(f.dingRuntimes[0]!.presetOwnerUserId('ding-owner-1'), true);

  const reconnected = await win.ok<{ status: { kind: string; appId?: string }; appKey: string }>('dingtalkBot:reconnect');
  assert.equal(reconnected.status.kind, 'connected');
  await setImmediate();

  assert.equal(f.dingStreams.length, 2);
  assert.equal(f.dingStreams[1]!.connected, true);
  assert.equal(f.dingStreams[1]!.disconnects, 0);
  const stateAfterReconnect = await win.ok<{ status: { kind: string; appId?: string }; appKey: string }>('dingtalkBot:get-state');
  assert.equal(stateAfterReconnect.status.kind, 'connected');
  assert.equal(stateAfterReconnect.appKey, 'ding-live-key');

  f.hooks.failConnect = () => true;
  const failedSave = await win.fail('dingtalkBot:save', [{ appKey: 'ding-bad-key', appSecret: 'ding-bad-secret' }]);
  assert.notEqual(failedSave.status, 200);
  f.hooks.failConnect = undefined;
  await setImmediate();
  assert.equal(f.secrets.read('dingtalk-bot-app-key'), 'ding-live-key');

  const reconnectedAfterRollback = await win.ok<{ status: { kind: string } }>('dingtalkBot:reconnect');
  assert.equal(reconnectedAfterRollback.status.kind, 'connected');
  await setImmediate();
  const liveBeforeAbort = f.dingStreams[f.dingStreams.length - 1]!;
  assert.equal(liveBeforeAbort.connected, true);
  assert.equal(liveBeforeAbort.disconnects, 0);

  const winAbort = await f.openWindow();
  const connectEntered = Promise.withResolvers<void>();
  const connectRelease = Promise.withResolvers<void>();
  t.after(() => connectRelease.resolve());
  f.hooks.beforeConnect = async () => {
    connectEntered.resolve();
    await connectRelease.promise;
  };
  const abortedSavePromise = winAbort.fail('dingtalkBot:save', [{ appKey: 'ding-aborted-key', appSecret: 'ding-aborted-secret' }]);
  await connectEntered.promise;
  await winAbort.retire();
  connectRelease.resolve();
  f.hooks.beforeConnect = undefined;
  const abortedSave = await abortedSavePromise;
  assert.notEqual(abortedSave.status, 200);
  assert.equal(f.secrets.read('dingtalk-bot-app-key'), 'ding-live-key');

  const restored = await win.ok<{ status: { kind: string } }>('dingtalkBot:reconnect');
  assert.equal(restored.status.kind, 'connected');
  await setImmediate();
  const liveBeforeHold = f.dingStreams[f.dingStreams.length - 1]!;
  assert.equal(liveBeforeHold.connected, true);

  f.hold(true);
  await setImmediate();
  assert.equal(liveBeforeHold.connected, false);
  assert.ok(liveBeforeHold.disconnects >= 1);
  assert.equal((await win.fail('dingtalkBot:reconnect')).data.error.code, 'PRECONDITION_FAILED');

  f.hold(false);
  const resumed = await win.ok<{ status: { kind: string } }>('dingtalkBot:reconnect');
  assert.equal(resumed.status.kind, 'connected');
  await setImmediate();
  const liveBeforeLeaseLoss = f.dingStreams[f.dingStreams.length - 1]!;
  assert.equal(liveBeforeLeaseLoss.connected, true);

  f.release();
  assert.throws(() => f.dingRuntimes[f.dingRuntimes.length - 1]!.presetOwnerUserId('ding-owner-stale'));
  assert.notEqual((await win.fail('dingtalkBot:reconnect')).status, 200);
});

test('DingTalk cold save aborted pre-commit leaves zero credentials and idle status while owner switch disconnects live stream', async t => {
  const f = await createFixture(t);
  const winAbort = await f.openWindow();
  const connectEntered = Promise.withResolvers<void>();
  const connectRelease = Promise.withResolvers<void>();
  t.after(() => connectRelease.resolve());
  f.hooks.beforeConnect = async () => {
    connectEntered.resolve();
    await connectRelease.promise;
  };
  const abortedCold = winAbort.fail('dingtalkBot:save', [{ appKey: 'cold-abort-key', appSecret: 'cold-abort-secret' }]);
  await connectEntered.promise;
  await winAbort.retire();
  connectRelease.resolve();
  f.hooks.beforeConnect = undefined;
  assert.notEqual((await abortedCold).status, 200);
  assert.equal(f.secrets.read('dingtalk-bot-app-key'), null);

  const win = await f.openWindow();
  const coldState = await win.ok<{ status: { kind: string }; appKey: string | null }>('dingtalkBot:get-state');
  assert.equal(coldState.status.kind, 'idle');
  assert.equal(coldState.appKey, null);

  const saved = await win.ok<{ status: { kind: string } }>('dingtalkBot:save', [{ appKey: 'switch-key', appSecret: 'switch-secret' }]);
  assert.equal(saved.status.kind, 'connected');
  await setImmediate();
  const liveBeforeSwitch = f.dingStreams[f.dingStreams.length - 1]!;
  assert.equal(liveBeforeSwitch.connected, true);

  f.switchOwner('owner-b');
  await setImmediate();
  assert.equal(liveBeforeSwitch.connected, false);
  assert.ok(liveBeforeSwitch.disconnects >= 1);
  assert.notEqual((await win.fail('dingtalkBot:reconnect')).status, 200);
});

test('WeChat set-companion keeps active polling transport alive after reply completion and revokes on hold', async t => {
  const f = await createFixture(t);
  const key = Buffer.alloc(32, 7);
  const taskStore = new WechatTaskStore(f.dbClient, key);
  await taskStore.activateBindingEpoch({ bindingEpoch: 'epoch-live', expectedActiveEpoch: null, now: 1 });
  taskStore.destroy();
  assert.equal(f.secrets.write('wechat_data_key_v1', key.toString('base64')), true);
  assert.equal(
    f.secrets.write('wechat_credentials_epoch-live', JSON.stringify({
      bindingEpoch: 'epoch-live',
      botToken: 'tok-live',
      ilinkBotId: 'bot-live',
      userId: 'user-live',
      baseUrl: 'https://fixture.weixin.qq.com',
      boundAt: 1,
    })),
    true,
  );

  const win = await f.openWindow();
  const initial = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(initial.phase, 'connected');
  assert.equal(initial.bound, true);
  assert.equal(f.wechatStats.starts, 1);
  assert.equal(f.wechatStats.activePolls, 1);

  const bound = await win.ok<{ companionBotId?: string }>('wechatBot:set-companion', [BOT_ACTIVE_A]);
  assert.equal(bound.companionBotId, BOT_ACTIVE_A);
  await setImmediate();

  const afterReply = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(afterReply.phase, 'connected');
  assert.equal(afterReply.bound, true);
  assert.equal(f.wechatStats.starts, 2);
  assert.equal(f.wechatStats.stops, 1);
  assert.equal(f.wechatStats.activePolls, 1);

  const pollExited = Promise.withResolvers<void>();
  f.wechatStats.onPollExit = () => { if (f.wechatStats.activePolls === 0) pollExited.resolve(); };
  f.hold(true);
  await pollExited.promise;
  assert.equal(f.wechatStats.activePolls, 0);
  assert.equal(f.wechatStats.stops, 1);
  assert.equal((await win.fail('wechatBot:set-companion', [BOT_ACTIVE_B, { allowReassign: true }])).data.error.code, 'PRECONDITION_FAILED');
});

function buildSignedWechatManifest(input: {
  privateKey: KeyObject;
  sequence: number;
  now: number;
  minVersion: string;
  maxVersion: string;
}) {
  const payload = {
    schemaVersion: 1 as const,
    sequence: input.sequence,
    generatedAt: input.now - 1_000,
    expiresAt: input.now + 60 * 60 * 1_000,
    rules: [
      {
        minVersion: input.minVersion,
        maxVersion: input.maxVersion,
        action: 'disable' as const,
        reason: 'host-policy-kill',
      },
    ],
  };
  const signature = sign(
    null,
    Buffer.from(canonicalizeWechatCompatibilityManifestPayload(payload), 'utf8'),
    input.privateKey,
  ).toString('base64');
  return JSON.stringify({ ...payload, signature });
}

async function seedBoundWechat(f: Awaited<ReturnType<typeof createFixture>>, epoch = 'epoch-bound') {
  const key = Buffer.alloc(32, 9);
  const taskStore = new WechatTaskStore(f.dbClient, key);
  await taskStore.activateBindingEpoch({ bindingEpoch: epoch, expectedActiveEpoch: null, now: 1 });
  taskStore.destroy();
  assert.equal(f.secrets.write('wechat_data_key_v1', key.toString('base64')), true);
  assert.equal(
    f.secrets.write(`wechat_credentials_${epoch}`, JSON.stringify({
      bindingEpoch: epoch,
      botToken: 'tok-bound',
      ilinkBotId: 'bot-bound',
      userId: 'user-bound',
      baseUrl: 'https://fixture.weixin.qq.com',
      boundAt: 1,
    })),
    true,
  );
}

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await setImmediate();
  }
  assert.fail('condition not satisfied before timeout');
}

test('WeChat compatibility policy disables startup polling from signed cache and during live refresh', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeySpkiBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const now = 1_800_000_000_000;
  const manifestJson = buildSignedWechatManifest({
    privateKey,
    sequence: 1,
    now,
    minVersion: '1.0.0',
    maxVersion: '2.0.0',
  });

  const fCached = await createFixture(t, {
    version: '1.5.0',
    wechatCompatibilityPolicy: {
      manifestUrl: null,
      publicKeySpkiBase64,
      trustedHelpUrlPrefixes: [],
      now: () => now,
    },
  });
  await seedBoundWechat(fCached, 'epoch-cached-policy');
  const policyDir = path.join(fCached.profile, 'controlled-config');
  await mkdir(policyDir, { recursive: true });
  await writeFile(path.join(policyDir, 'wechat-compatibility-policy.v1.json'), manifestJson, 'utf8');

  const winCached = await fCached.openWindow();
  const cachedState = await winCached.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(cachedState.phase, 'disabled_by_policy');
  assert.equal(cachedState.bound, true);
  assert.equal(fCached.wechatStats.starts, 0);
  assert.equal(fCached.wechatStats.activePolls, 0);

  fCached.hold(true);
  await setImmediate();
  const offlineDisabled = await winCached.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(offlineDisabled.phase, 'disabled_by_policy');
  assert.equal(offlineDisabled.bound, true);

  const fetchGate = Promise.withResolvers<void>();
  let policyFetchCount = 0;
  const fLive = await createFixture(t, {
    version: '1.5.0',
    wechatCompatibilityPolicy: {
      manifestUrl: 'https://policy.example.com/wechat-compatibility.json',
      publicKeySpkiBase64,
      trustedHelpUrlPrefixes: [],
      now: () => now,
      refreshIntervalMs: 0,
      fetch: async () => {
        policyFetchCount += 1;
        await fetchGate.promise;
        return new Response(manifestJson, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });
  await seedBoundWechat(fLive, 'epoch-live-policy');

  const winLive = await fLive.openWindow();
  const connected = await winLive.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(connected.phase, 'connected');
  assert.equal(fLive.wechatStats.activePolls, 1);
  assert.equal(policyFetchCount, 1);

  fetchGate.resolve();
  await waitUntil(() => fLive.wechatStats.activePolls === 0);
  const disabled = await winLive.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(disabled.phase, 'disabled_by_policy');
  assert.equal(disabled.bound, true);
});

test('hold release automatically recovers active DingTalk and WeChat connections and respects fences', async t => {
  const f = await createFixture(t);
  await seedBoundWechat(f, 'epoch-hold-recover');
  const win = await f.openWindow();
  const saved = await win.ok<{ status: { kind: string } }>('dingtalkBot:save', [{
    appKey: 'ding-auto-key', appSecret: 'ding-auto-secret',
  }]);
  assert.equal(saved.status.kind, 'connected');
  const wxState = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(wxState.phase, 'connected');
  assert.equal(f.wechatStats.activePolls, 1);
  const streamBeforeHold = f.dingStreams[f.dingStreams.length - 1]!;
  assert.equal(streamBeforeHold.connected, true);

  const pollExited = Promise.withResolvers<void>();
  f.wechatStats.onPollExit = () => { if (f.wechatStats.activePolls === 0) pollExited.resolve(); };
  f.hold(true);
  await pollExited.promise;
  assert.equal(streamBeforeHold.connected, false);
  assert.equal(f.wechatStats.activePolls, 0);

  const streamsBeforeResume = f.dingStreams.length;
  f.hold(false);
  f.notifyProfileWritable();
  await waitUntil(() => f.dingStreams.length > streamsBeforeResume
    && f.dingStreams[f.dingStreams.length - 1]!.connected
    && f.wechatStats.activePolls === 1);

  const connectEntered = Promise.withResolvers<void>();
  const connectRelease = Promise.withResolvers<void>();
  t.after(() => connectRelease.resolve());
  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0 && f.dingStreams[f.dingStreams.length - 1]!.connected === false);
  f.hooks.beforeConnect = async () => {
    connectEntered.resolve();
    await connectRelease.promise;
  };
  f.hold(false);
  f.notifyProfileWritable();
  await connectEntered.promise;
  f.hold(true);
  connectRelease.resolve();
  f.hooks.beforeConnect = undefined;
  await setImmediate();
  assert.equal(f.wechatStats.activePolls, 0);

  const streamsBeforeSecondResume = f.dingStreams.length;
  f.hold(false);
  f.notifyProfileWritable();
  await waitUntil(() => f.dingStreams.length > streamsBeforeSecondResume
    && f.dingStreams[f.dingStreams.length - 1]!.connected
    && f.wechatStats.activePolls === 1);

  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0);
  f.secrets.remove('dingtalk-bot-app-key');
  f.secrets.remove('dingtalk-bot-app-secret');
  f.db.prepare('UPDATE wechat_sync_state SET is_active = 0').run();
  const streamsWhileCleared = f.dingStreams.length;
  const pollsWhileUnbound = f.wechatStats.starts;
  const dingRuntimesBefore = f.dingRuntimes.length;
  const wechatRuntimesBefore = f.wechatRuntimes.length;
  f.hold(false);
  f.notifyProfileWritable();
  await waitUntil(() => f.dingRuntimes.length > dingRuntimesBefore && f.wechatRuntimes.length > wechatRuntimesBefore);
  await setImmediate();
  assert.equal(f.dingStreams.length, streamsWhileCleared);
  assert.equal(f.wechatStats.starts, pollsWhileUnbound);
  const idleDing = await win.ok<{ status: { kind: string } }>('dingtalkBot:get-state');
  const unboundWechat = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(idleDing.status.kind, 'idle');
  assert.equal(unboundWechat.phase, 'disconnected');
  assert.equal(unboundWechat.bound, false);
});

test('hold recovery retries automatically when Telegram resources become ready after notifyProfileWritable', async t => {
  const f = await createFixture(t);
  await seedBoundWechat(f, 'epoch-telegram-delayed');
  const win = await f.openWindow();
  await win.ok('dingtalkBot:save', [{ appKey: 'ding-tg-key', appSecret: 'ding-tg-secret' }]);
  await win.ok('wechatBot:get-state');
  assert.equal(f.wechatStats.activePolls, 1);

  f.setTelegramResourcesReady(false);
  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0 && f.dingStreams[f.dingStreams.length - 1]!.connected === false);

  const streamsBefore = f.dingStreams.length;
  f.hold(false);
  f.notifyProfileWritable();
  await setImmediate();
  assert.equal(f.dingStreams.length, streamsBefore);
  assert.equal(f.wechatStats.activePolls, 0);

  f.setTelegramResourcesReady(true);
  await waitUntil(() => f.dingStreams.length > streamsBefore
    && f.dingStreams[f.dingStreams.length - 1]!.connected
    && f.wechatStats.activePolls === 1);

  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0);
  f.hold(false);
  f.notifyProfileWritable();
  await f.customRuntime!.retire();
  await setImmediate();
  assert.equal(f.wechatStats.activePolls, 0);
});

test('failed background WeChat recovery does not trap subsequent get-state in disconnected state', async t => {
  const f = await createFixture(t);
  await seedBoundWechat(f, 'epoch-init-retry');
  const win = await f.openWindow();
  const initial = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(initial.phase, 'connected');
  assert.equal(f.wechatStats.activePolls, 1);

  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0);

  const originalWithMember = f.dbClient.withMemberDatabase;
  let failOnce = true;
  f.dbClient.withMemberDatabase = ((fn: Parameters<NonNullable<typeof originalWithMember>>[0]) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('SQLITE_BUSY');
    }
    return originalWithMember!.call(f.dbClient, fn);
  }) as typeof originalWithMember;

  const wechatRuntimesBefore = f.wechatRuntimes.length;
  f.hold(false);
  f.notifyProfileWritable();
  await waitUntil(() => f.wechatRuntimes.length > wechatRuntimesBefore);
  await setImmediate();

  const recovered = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(recovered.phase, 'connected');
  assert.equal(recovered.bound, true);
  assert.equal(f.wechatStats.activePolls, 1);
});

test('owner switch and dispose clear pending hold recovery and unsubscribe profileWritableListeners', async t => {
  const f = await createFixture(t);
  await seedBoundWechat(f, 'epoch-owner-clear');
  const win = await f.openWindow();
  await win.ok('dingtalkBot:save', [{ appKey: 'ding-owner-key', appSecret: 'ding-owner-secret' }]);
  await win.ok('wechatBot:get-state');
  assert.equal(f.writableListeners.size, 1);

  f.hold(true);
  await waitUntil(() => f.wechatStats.activePolls === 0);
  const streamsBeforeSwitch = f.dingStreams.length;
  const pollsBeforeSwitch = f.wechatStats.starts;
  f.switchOwner('owner-b');
  f.hold(false);
  f.notifyProfileWritable();
  await setImmediate();
  assert.equal(f.dingStreams.length, streamsBeforeSwitch);
  assert.equal(f.wechatStats.starts, pollsBeforeSwitch);

  await f.customRuntime!.dispose();
  assert.equal(f.writableListeners.size, 0);
});

test('production wiring forwards layout.version and profileWritableListeners when provided', async t => {
  const f = await createFixture(t, {
    useProductionWiring: true,
    version: '2.3.4',
    includeProductionWritableListeners: true,
  });
  const win = await f.openWindow();
  assert.deepEqual(await win.ok('wechatBot:get-state'), {
    phase: 'disconnected', bound: false, queuedTasks: 0,
  });
  assert.equal(f.writableListeners.size, 1);
});
