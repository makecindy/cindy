import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { DingTalkStreamClient, IMStatus } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ENTRIES, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { WechatTransport } from '@cindy/wechat-ilink';
import {
  dataOwnerStorageKey,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createRegionalClientGate } from '../../../desktop/src/main/im/regionalClientHandoff.js';
import type { BotImTransportInstance } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { WechatTaskStore } from '../../../desktop/src/main/im/wechat/taskStore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotImConnectionRecord } from '../../../desktop/src/shared/botImConnection.js';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostProfileHoldInput } from '../agent/profile-coexistence.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { acquireRegionalImHandoff, isRegionalImHandoffActive } from '../agent/wave4/imAccountBoundaryOwners.js';
import { createWave4RuntimeOwners, type BatchTwoPorts, type Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostFeishuCompanionRoutes } from '../feishu-companion-routes.js';
import { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostAssemblyContext } from './context.js';
import type { ImRegionalAssemblyOffer } from './im-regional.js';
import { createImRegionalMount } from './im-regional-mount.js';
import { startHostProductionOwner } from './production-owner-startup.js';
import { wave4ImPairingFamily } from './wave4-im-pairing.js';
import { wave4ImRegionalFamily } from './wave4-im-regional.js';
import { wireWave4ImPairing } from './wiring/wave4-im-pairing.js';
import { wireWave4ImRegional } from './wiring/wave4-im-regional.js';

const BOT_ID = '0000000000000000000000000001';
const FEISHU_APP_ID = 'cli_combined_feishu';
const FEISHU_SECRET = 'sec_combined_feishu';
const DING_APP_KEY = 'ding-combined-key-1';
const DING_APP_SECRET = 'ding-combined-secret-1';
const unused = (): never => assert.fail('unexpected external IM access');

const COMBINED_CHANNELS = new Set<string>([
  ...Object.keys(wave4ImPairingFamily.resultFields),
  ...Object.keys(wave4ImRegionalFamily.resultFields),
]);
const COMBINED_ENTRIES: readonly HostIpcEntry[] = HOST_IPC_ENTRIES.filter(item =>
  COMBINED_CHANNELS.has(item.channel),
);

let migratedTemplate: Buffer | undefined;

interface SimulatedDingProbe {
  readonly kind: 'standalone' | 'regional';
  readonly appKey: string;
  connects: number;
  disconnects: number;
  connected: boolean;
  registered: boolean;
}

interface CombinedFixtureOptions {
  withOffer?: boolean;
}

async function createCombinedFixture(context: TestContext, options: CombinedFixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-im-combined-')));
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

  const ownerId = 'combined-owner';
  const instanceId = 'host-combined';
  const state = {
    held: false,
    generation: 1,
    current: true,
    realm: 'cn' as 'cn' | 'global',
    personalFeishuLive: 0,
    standaloneDingLive: 0,
    standaloneWechatLive: 0,
    regionalControllerLive: 0,
    regionalDingLive: 0,
    regionalWechatLive: 0,
    regionalTeamLive: 0,
    maxFeishu: 0,
    maxDing: 0,
    maxWechat: 0,
    regionalStarts: 0,
    regionalStops: 0,
    teamStarts: 0,
    teamStops: 0,
    failStandaloneDingDisconnect: false,
    failPersonalFeishuDispose: false,
    refuseRegionalStop: false,
    timeline: [] as string[],
    warnings: [] as string[],
  };

  function recordConcurrency() {
    state.maxFeishu = Math.max(state.maxFeishu, state.personalFeishuLive + state.regionalTeamLive);
    state.maxDing = Math.max(state.maxDing, state.standaloneDingLive + state.regionalDingLive);
    state.maxWechat = Math.max(state.maxWechat, state.standaloneWechatLive + state.regionalWechatLive);
  }

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  const admittedLease = occupancy.admission;
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const dbPath = ownerDatabasePath(profile, ownerId);
  if (migratedTemplate) fs.writeFileSync(dbPath, migratedTemplate);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  migratedTemplate ??= opened.db.serialize();
  opened.db.prepare(
    'INSERT OR IGNORE INTO bot_profiles(id, display_name, current_version, created_at, updated_at) VALUES (?, ?, 1, 1, 1)',
  ).run(BOT_ID, 'Combined Bot');
  const dbClient = createDbClientForHandle(opened);
  setCurrentDbClient(dbClient, ownerId);
  t.after(async () => {
    clearCurrentDbClient(dbClient);
    await dbClient.dispose();
    opened.db.close();
  });

  const ownerRoot = ownerScopedUserDataPath();
  await mkdir(ownerRoot, { recursive: true });
  const disk = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });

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
    listPluginEngineViews: () => [],
  } as unknown as ImRuntimePorts));

  const readOwnerStamp = getActiveDataOwnerPushStamp;
  const current = () => state.current;
  const admission = () => admittedLease;
  const holdGeneration = () => state.generation;
  const assertWritable = () => admittedLease.assertCurrent();
  const profileHolds = createProfileHoldNotifier();
  const ownerStopListeners = new Set<() => void>();
  const ownerBoundary = {
    onStop(listener: () => void) {
      ownerStopListeners.add(listener);
      return () => ownerStopListeners.delete(listener);
    },
  };
  const eventHub = createEventHub();
  const docs = createHostConfirmations({ current });
  t.after(docs.close);

  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission,
    readOwnerStamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: holdGeneration,
    assertWritable,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease),
  });
  const confirmations = owners.bindConfirmations(docs);

  const dingProbes: SimulatedDingProbe[] = [];
  const wechatStats = { starts: 0, stops: 0, activePolls: 0 };
  const personalProbes: Array<{ strictDisposed: number; unregistered: number; sessionsDisposed: number }> = [];

  function makeDingStream(kind: 'standalone' | 'regional', appKey: string): DingTalkStreamClient {
    const probe: SimulatedDingProbe = { kind, appKey, connects: 0, disconnects: 0, connected: false, registered: false };
    dingProbes.push(probe);
    const client: DingTalkStreamClient = {
      get connected() { return probe.connected; },
      get registered() { return probe.registered; },
      config: { autoReconnect: false },
      registerCallbackListener() { return client; },
      async connect() {
        probe.connects += 1;
        if (!probe.connected) {
          probe.connected = true;
          probe.registered = true;
          if (kind === 'standalone') state.standaloneDingLive += 1;
          else state.regionalDingLive += 1;
          recordConcurrency();
          state.timeline.push(`${kind}:ding:connect`);
        }
      },
      async waitForRegistration() {},
      disconnect() {
        probe.disconnects += 1;
        if (probe.connected) {
          probe.connected = false;
          probe.registered = false;
          if (kind === 'standalone') state.standaloneDingLive -= 1;
          else state.regionalDingLive -= 1;
          state.timeline.push(`${kind}:ding:disconnect`);
        }
      },
      async disconnectAndWait() {
        if (kind === 'standalone' && state.failStandaloneDingDisconnect) {
          throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        }
        client.disconnect();
      },
      socketCallBackResponse() {},
    };
    return client;
  }

  function makeWechatTransport(): WechatTransport {
    let active = false;
    return {
      async beginAuthorization() { throw new Error('unused'); },
      async waitAuthorization() { throw new Error('unused'); },
      async poll(_cursor: string, signal?: AbortSignal) {
        wechatStats.activePolls += 1;
        if (!active) {
          active = true;
          state.standaloneWechatLive += 1;
          recordConcurrency();
          state.timeline.push('standalone:wechat:poll-start');
        }
        try {
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) { reject(signal.reason); return; }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        } finally {
          wechatStats.activePolls -= 1;
          if (active) {
            active = false;
            state.standaloneWechatLive -= 1;
            state.timeline.push('standalone:wechat:poll-exit');
          }
        }
        return { cursor: _cursor, messages: [] };
      },
      async sendMessage() { return { ret: 0 }; },
      async sendTyping() { return { ret: 0 }; },
      async getConfig() { return { ret: 0, typing_ticket: '' }; },
      async getUploadUrl() { throw new Error('unused'); },
      async uploadMedia() { throw new Error('unused'); },
      async downloadMedia() { throw new Error('unused'); },
      async notifyStart() { wechatStats.starts += 1; },
      async notifyStop() { wechatStats.stops += 1; },
    } as unknown as WechatTransport;
  }

  async function mockDingTalkFetch(url: string, _init: RequestInit | undefined, check?: () => void): Promise<Response> {
    check?.();
    if (url.includes('dingtalk.com')) {
      return new Response(JSON.stringify({ accessToken: 'fixture-ding-token', expireIn: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return unused();
  }

  const regionalTeamConnections: Array<{ id: string }> = [];
  const makeOffer = (): ImRegionalAssemblyOffer => ({
    version: 1,
    peerInstance: 'desktop-combined',
    assertReady: assertWritable,
    teammatesDrained: row => row.phase === 'active' && row.target === instanceId,
    pair: {
      attach() {
        assert.equal(state.standaloneDingLive, 0);
        assert.equal(state.standaloneWechatLive, 0);
        assert.equal(state.personalFeishuLive, 0);
        state.regionalStarts += 1;
        state.regionalControllerLive += 1;
        recordConcurrency();
        state.timeline.push('regional:controllers:attach');
        return async () => {
          if (state.refuseRegionalStop) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
          state.regionalStops += 1;
          state.regionalControllerLive -= 1;
          state.timeline.push('regional:controllers:detach');
        };
      },
      media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused },
      files: { stage: unused },
      personalChannelChanged: () => {},
      stream: opts => makeDingStream('regional', opts.appKey),
      socket: unused,
      fetch: (input, init, check) => mockDingTalkFetch(String(input), init, check),
      isPackaged: false,
    },
    wechat: {
      host: {
        paths: { feishuMediaDir: ownerRoot },
        ipc: { handle: unused, throwIpcError: unused, broadcast: () => {} },
        httpPostForm: unused,
      },
      async fetch(url, init, check) {
        check();
        const target = new URL(url);
        assert.equal(target.hostname, 'fixture.weixin.qq.com');
        if (target.pathname.endsWith('/getupdates')) {
          state.regionalWechatLive += 1;
          recordConcurrency();
          state.timeline.push('regional:wechat:poll-start');
          try {
            await new Promise<void>(resolve => {
              if (init.signal?.aborted) { resolve(); return; }
              init.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
          } finally {
            state.regionalWechatLive -= 1;
            state.timeline.push('regional:wechat:poll-exit');
          }
          throw init.signal?.reason ?? new Error('aborted');
        }
        if (target.pathname.endsWith('/notifystart') || target.pathname.endsWith('/notifystop')) {
          return Response.json({ ret: 0 });
        }
        return unused();
      },
      settings: { botActive: async () => true, changed: () => {} },
      version: '1.0.0',
      publishExpiry: () => {},
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' },
      isCompatibilityDisabled: () => false,
    },
    team: {
      runtime: {
        archiveLanes: async () => [],
        directDeliveryDirectory: id => path.join(ownerRoot, 'direct', id),
        clearDirectDeliveries: () => {},
        readWechatChannelSettings: () => ({ version: 1, workingDir: null, workingDirAvailable: false }),
        writeWechatBinding: () => ({ version: 1, workingDir: null, workingDirAvailable: false }),
        assertWritable,
        onConnectionsChanged: () => {},
        onWechatSettingsChanged: () => {},
        updateRoutingIdentity: async () => null,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      transports: {
        media: () => undefined,
        files: () => undefined,
        reportDeliveryFailure: async () => {},
        personalFeishuIm: () => null,
        fetch: unused,
        socket: unused,
        stream: opts => makeDingStream('regional', opts.appKey),
      },
      registration: {
        getJson: unused,
        postForm: unused,
        feishuStatus: () => {},
        wecomStatus: () => {},
      },
      personal: {
        channel: { switchReplyTarget: unused, emitChanged: () => {} },
        get authDeps(): never { return unused(); },
        pluginEngineName: () => null,
        telegramContextId: () => 'tg-combined',
        feishuRegistration: unused,
      },
      adopt: unused,
    },
  });

  const mount = createImRegionalMount({
    instance: () => instanceId,
    admission,
    realm: () => state.realm,
    holdGeneration,
    assertWritable,
    offer: () => (options.withOffer === false ? undefined : makeOffer()),
    warn: message => state.warnings.push(message),
    subscribeOwnerStop: ownerBoundary.onStop,
  });

  const attachment = mount.startForProductionOwner({
    credentials: disk,
    current,
    captureDocument: confirmations.captureDocument,
    sendToDocument: confirmations.sendToDocument,
  });

  const originalDatabase = getCurrentDbClientSnapshot()!;
  const graph = {};
  const second: Pick<BatchTwoPorts, 'credentials' | 'records' | 'publish'> = {
    credentials: disk,
    records: { busy: () => false },
    publish: event => eventHub.publish(event as never),
  };
  const wave4Sources: Wave4OwnerSources = {
    current,
    im: { official: () => null },
    rotate: unused,
    batch: { realm: () => state.realm },
    second: second as BatchTwoPorts,
  };
  const productionOwner = startHostProductionOwner(await owners.beginStartup(), wave4Sources, {
    ownerId,
    accountEpoch: readOwnerStamp().ownerGeneration,
    accountRealm: state.realm,
    fallbackRegion: () => state.realm,
    startupLease: occupancy.admission,
    originalDatabase,
    originalGraph: graph,
    readCurrent: () => ({ graph, lease: occupancy.admission }),
    queue: { profileHoldGeneration: holdGeneration },
    worktrees: () => createHostWorktreeLifecycle(profile),
    assertWritable,
    registerWave4OwnerPorts: owners.registerOwnerPorts,
    captureWave4: owners.capture,
    onCompensationError: unused,
    iconPartition: { credentials: disk, outbound: unused },
    orca: { endTeam: unused },
    drainHistories: async () => {},
    closeRuntime: async () => {},
    disposeSession: async () => {},
    clearSessionIntent: () => {},
    pinned: () => {},
    markManuallyRenamed: () => {},
    acknowledgeSessionRead: () => {},
    regional: attachment.regional,
  });
  t.after(async () => {
    state.failStandaloneDingDisconnect = false;
    state.failPersonalFeishuDispose = false;
    state.refuseRegionalStop = false;
    for (const stop of ownerStopListeners) stop();
    await mount.close();
    const owner = readOwnerStamp();
    if (owner.dataOwnerId) {
      try {
        const cleanupClaim = await acquireRegionalImHandoff({
          profileDir: profile,
          owner,
          signal: new AbortController().signal,
          drain: async () => {},
        });
        cleanupClaim.release();
      } catch {}
    }
    await productionOwner?.dispose();
    await owners.retire();
  });

  const telegramStub = {
    captureRegionalResources(check: () => void) {
      check();
      return {
        media: () => ({ cacheImage: unused, cacheMedia: unused, getCachedImage: unused, resolveMediaUrl: unused }),
        files: () => ({ stage: unused }),
        reportDeliveryFailure: () => {},
        personalFeishuIm: () => null,
        personal: {},
        authDeps: {} as never,
        telegramContextId: () => null,
        feishuRegistration: unused,
      };
    },
  };

  const wiringBase = {
    account: {
      authenticated: true,
      get realm() { return state.realm; },
    },
    get admission() { return occupancy.admission; },
    captureOwnerCredentials(_kind: string, authorize: () => void) {
      authorize();
      return disk;
    },
    captureWave4: owners.capture,
    eventHub,
    hostLog: { info() {}, warn() {}, error() {} },
    ownerBoundary,
    profileDir: profile,
    profileHolds,
    taskWriteAdmission: {
      readOwnerStamp,
      isOwnerBoundaryPending: () => false,
      assertWritable,
      profileHoldGeneration: holdGeneration,
    },
    telegram: telegramStub,
  };

  const pairingSources = wireWave4ImPairing(wiringBase as never, {
    settleMs: 20,
    createTransport(record: BotImConnectionRecord, check) {
      let status: IMStatus = { kind: 'idle' };
      const listeners = new Set<(next: IMStatus) => void>();
      const probe = { strictDisposed: 0, unregistered: 0, sessionsDisposed: 0 };
      personalProbes.push(probe);
      let connected = false;
      const emit = (next: IMStatus) => {
        status = next;
        for (const fn of listeners) fn(next);
      };
      const im = {
        getStatus: () => status,
        getOwnerUserId: () => 'ou_combined',
        getOwnerOpenId: () => 'ou_combined',
        getBotAppId: () => FEISHU_APP_ID,
        onStatusChange(fn: (next: IMStatus) => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async init() {
          check();
          if (!connected) {
            connected = true;
            state.personalFeishuLive += 1;
            recordConcurrency();
            state.timeline.push(`personal:feishu:init:${record.id}`);
          }
          emit({ kind: 'connected', appId: FEISHU_APP_ID });
        },
        async saveCredentials(input: { appId: string }) {
          check();
          if (!connected) {
            connected = true;
            state.personalFeishuLive += 1;
            recordConcurrency();
            state.timeline.push(`personal:feishu:save:${record.id}`);
          }
          emit({ kind: 'connected', appId: input.appId });
          return { verdict: 'connected' as const };
        },
        async clearCredentials() { emit({ kind: 'idle' }); },
        async dispose(requireClosed?: boolean) {
          if (requireClosed !== true) throw new Error('expected strict dispose(true)');
          if (state.failPersonalFeishuDispose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
          if (connected) {
            connected = false;
            state.personalFeishuLive -= 1;
            probe.strictDisposed += 1;
            state.timeline.push(`personal:feishu:dispose:${record.id}`);
          }
          emit({ kind: 'idle' });
        },
      };
      const orchestrator = {
        turnRunner: { hasActiveWork: () => false },
        async disposeAllSessions() { probe.sessionsDisposed += 1; },
        unregister() { probe.unregistered += 1; },
      };
      return { kind: 'feishu', im, orchestrator } as unknown as BotImTransportInstance;
    },
  });

  const regionalSources = wireWave4ImRegional(wiringBase as never, {
    stream: opts => makeDingStream('standalone', opts.appKey),
    createWechatTransport: () => makeWechatTransport(),
    fetch: (url, init, check) => mockDingTalkFetch(url, init, check),
  });

  const assemblyCtx = createHostAssemblyContext({
    admission: occupancy.admission,
    profileDir: profile,
    profile: {} as never,
    runtime: { owner: ownerId },
    eventHub,
    assertWritable,
    localDbAdmission: wiringBase.taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
    getGhostsIpcService: () => null,
    ...pairingSources,
    ...regionalSources,
  } as never, [wave4ImPairingFamily, wave4ImRegionalFamily]);

  const bindings: Record<string, HostIpcBinding> = {
    ...wave4ImPairingFamily.bind(assemblyCtx),
    ...wave4ImRegionalFamily.bind(assemblyCtx),
  };

  const route = createHostIpcRoute({
    instanceId,
    readOwnerStamp,
    entries: COMBINED_ENTRIES,
    assertWritable,
    bindings,
  });

  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events: eventHub,
    isOwnerReady: () => state.current,
    readSessionOwnerStamp: readOwnerStamp,
    ipcRoute: route,
    regionalHandover: mount.endpoint,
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

  const holdControl = createHostProfileHoldInput({
    queue: {
      isHeldForDesktop: () => state.held,
      async releaseDesktopHold() {
        state.held = false;
        state.generation += 1;
        return true;
      },
    },
    hold() {
      state.held = true;
      state.generation += 1;
    },
    holds: profileHolds,
    afterHold() {
      mount.hold.afterHold();
    },
    mayRelease() {
      return mount.hold.mayRelease();
    },
  });

  async function openWindow() {
    const owner = readOwnerStamp();
    const connId = randomUUID();
    const documentId = randomUUID();
    const ready = Promise.withResolvers<void>();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;

    const post = (api: string, body: object, channel?: string) => {
      const entry = channel ? COMBINED_ENTRIES.find(item => item.channel === channel) : undefined;
      return fetch(`${url}/api/${api}`, {
        method: 'POST',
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
    const connectionId = createHash('sha256').update(JSON.stringify([connId, documentId, ticket])).digest('hex');

    async function rawIpc(channel: string, args: readonly unknown[] = []) {
      const res = await post(`ipc/${encodeURIComponent(channel)}`, { documentTicket: ticket, args }, channel);
      return { status: res.status, data: await res.json().catch(() => ({})) };
    }
    async function ok<T = unknown>(channel: string, args: readonly unknown[] = []): Promise<T> {
      const res = await rawIpc(channel, args);
      assert.equal(res.status, 200, `${channel} failed: ${JSON.stringify(res.data)}`);
      return res.data.result as T;
    }
    async function fail(channel: string, args: readonly unknown[] = []) {
      const res = await rawIpc(channel, args);
      assert.notEqual(res.status, 200, `${channel} unexpectedly succeeded`);
      return res;
    }
    async function handover(operation: string, operationId: string, epoch: number) {
      const res = await post('im/regional-handover', {
        documentTicket: ticket,
        operation,
        operationId,
        epoch,
        preflight: true,
        profile,
        realm: state.realm,
        peerInstance: 'desktop-combined',
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    }
    return {
      connectionId,
      ok,
      fail,
      handover,
      retire: () => post('ipc/internal%3Adocument-lifetime', { operation: 'retire', ticket }),
      stop: () => stream.stop(),
    };
  }

  const gate = createRegionalClientGate();
  let gateEnabled = false;
  t.after(async () => {
    if (gate.phase() === 'local') await gate.handover('cleanup', 99).catch(() => undefined);
  });

  function ensureGate(ctrl: Awaited<ReturnType<typeof openWindow>>) {
    if (gateEnabled) return;
    gateEnabled = true;
    const owner = readOwnerStamp();
    gate.enable({
      identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: state.realm, instance: 'desktop-combined' },
      lifetime: admittedLease,
      control: {
        peerInstance: instanceId,
        connectionId: ctrl.connectionId,
        assertCurrent: assertWritable,
        assertConnectionCurrent: assertWritable,
      },
      imStarted: () => true,
      proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
      personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
        platform,
        identity: () => platform,
        async start() {},
        async close() {},
      })),
      async quiesce() { assertWritable(); },
      serialize: fn => fn(),
    });
  }

  async function takeToRegional(
    ctrl: Awaited<ReturnType<typeof openWindow>>,
    operationId: string,
    epoch: number,
    mode: 'handover' | 'recover' = 'handover',
  ) {
    if (mode === 'handover') {
      ensureGate(ctrl);
      if (gate.phase() !== 'local') await gate.reclaim(`boot-${operationId}`, epoch - 2);
      assert.equal((await gate.handover(operationId, epoch - 1)).phase, 'drained');
    }
    const takeRes = await ctrl.handover('take', operationId, epoch);
    if (takeRes.status !== 200) return takeRes;
    const activeRes = await ctrl.handover('active', operationId, epoch);
    assert.equal(activeRes.status, 200, JSON.stringify(activeRes.data));
    await mount.whenTeammatesReady();
    return activeRes;
  }

  async function seedActiveWechatRow() {
    const dataKey = Buffer.alloc(32, 7);
    const store = new WechatTaskStore(dbClient, dataKey);
    await store.activateBindingEpoch({ bindingEpoch: 'epoch-combined', expectedActiveEpoch: null, now: Date.now() });
    store.destroy();
    const { secrets } = createOwnerScopedImSecretStore({
      userDataDir: () => profile,
      ownerStorageKey: () => dataOwnerStorageKey(ownerId),
      isAvailable: () => true,
      readOnlyRecovery: true,
      encrypt: value => disk.encrypt(value),
      decrypt: value => disk.decrypt(value),
    });
    assert.ok(secrets.write('wechat_data_key_v1', dataKey.toString('base64')));
    assert.ok(secrets.write('wechat_credentials_epoch-combined', JSON.stringify({
      bindingEpoch: 'epoch-combined',
      botToken: 'wx-token-combined',
      ilinkBotId: 'wx-bot-combined',
      userId: 'wx-user-combined',
      baseUrl: 'https://fixture.weixin.qq.com',
      boundAt: Date.now(),
    })));
  }

  return {
    root,
    profile,
    state,
    mount,
    attachment,
    holdControl,
    ownerStopListeners,
    dingProbes,
    wechatStats,
    personalProbes,
    regionalTeamConnections,
    openWindow,
    takeToRegional,
    seedActiveWechatRow,
    readOwnerStamp,
  };
}

test('forward handover drains personal Feishu and standalone DingTalk/WeChat with zero follow-up requests and delegates all three routes live', async t => {
  const f = await createCombinedFixture(t);
  await f.seedActiveWechatRow();

  const winA = await f.openWindow();
  const added = await winA.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID,
    channel: 'feishu',
    appId: FEISHU_APP_ID,
    appSecret: FEISHU_SECRET,
    service: 'feishu',
  }]);
  assert.ok(added.connection.id);
  assert.equal(f.state.personalFeishuLive, 1);

  const savedDing = await winA.ok<{ status: { kind: string; appId?: string }; appKey: string }>(
    'dingtalkBot:save',
    [{ appKey: DING_APP_KEY, appSecret: DING_APP_SECRET }],
  );
  assert.equal(savedDing.status.kind, 'connected');
  assert.equal(savedDing.appKey, DING_APP_KEY);
  await setImmediate();
  assert.equal(f.state.standaloneDingLive, 1);
  assert.equal(f.dingProbes[0]!.connected, true);

  const boundWechat = await winA.ok<{ companionBotId?: string }>('wechatBot:set-companion', [BOT_ID]);
  assert.equal(boundWechat.companionBotId, BOT_ID);
  await setImmediate();
  assert.equal(f.state.standaloneWechatLive, 1);

  await winA.retire();

  const ctrl = await f.openWindow();
  const activeRes = await f.takeToRegional(ctrl, 'op-forward-1', 2);
  assert.equal(activeRes.status, 200);
  assert.equal(f.state.personalFeishuLive, 0);
  assert.equal(f.state.standaloneDingLive, 0);
  assert.equal(f.state.standaloneWechatLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalDingLive, 1);
  assert.equal(f.personalProbes[0]!.strictDisposed, 1);
  assert.equal(f.personalProbes[0]!.unregistered, 1);
  assert.equal(f.personalProbes[0]!.sessionsDisposed, 1);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);

  const attachIdx = f.state.timeline.indexOf('regional:controllers:attach');
  assert.ok(attachIdx > f.state.timeline.findIndex(item => item.startsWith('personal:feishu:dispose:')));
  assert.ok(attachIdx > f.state.timeline.indexOf('standalone:ding:disconnect'));
  assert.ok(attachIdx > f.state.timeline.indexOf('standalone:wechat:poll-exit'));

  const winB = await f.openWindow();
  const delegatedDing = await winB.ok<{ status: { kind: string }; appKey: string | null }>('dingtalkBot:get-state');
  assert.equal(delegatedDing.status.kind, 'connected');
  assert.equal(delegatedDing.appKey, DING_APP_KEY);
  assert.equal(f.dingProbes.filter(p => p.kind === 'standalone').length, 1);

  const delegatedWechat = await winB.ok<{ bound: boolean }>('wechatBot:get-state');
  assert.equal(delegatedWechat.bound, true);
  assert.equal(f.state.standaloneWechatLive, 0);

  const delegatedWecomNotif = await winB.ok<{ configured: boolean; enabled: boolean }>('wecomGroupNotification:get-state');
  assert.equal(delegatedWecomNotif.configured, false);
  assert.equal(delegatedWecomNotif.enabled, false);

  const delegatedList = await winB.ok<{ connections: Array<{ id: string }> }>('botImConnection:list');
  assert.ok(delegatedList.connections.some(row => row.id === added.connection.id));
  assert.equal(f.personalProbes.length, 1);

  assert.equal(f.state.maxFeishu, 1);
  assert.equal(f.state.maxDing, 1);
  assert.equal(f.state.maxWechat, 1);
});

test('strict unconfirmed close blocks handover in both directions without dual listeners and recovers once cleared', async t => {
  const f = await createCombinedFixture(t);

  const win = await f.openWindow();
  await win.ok('botImConnection:add', [{
    botId: BOT_ID,
    channel: 'feishu',
    appId: FEISHU_APP_ID,
    appSecret: FEISHU_SECRET,
    service: 'feishu',
  }]);
  await win.ok('dingtalkBot:save', [{ appKey: DING_APP_KEY, appSecret: DING_APP_SECRET }]);
  await win.ok('wechatBot:set-companion', [BOT_ID]);
  await setImmediate();

  f.state.failStandaloneDingDisconnect = true;
  const ctrl1 = await f.openWindow();
  const blockedForward = await f.takeToRegional(ctrl1, 'op-blocked-fwd', 2);
  assert.notEqual(blockedForward.status, 200);
  assert.equal(f.state.regionalStarts, 0);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalDingLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  f.state.failStandaloneDingDisconnect = false;
  const activeForward = await f.takeToRegional(ctrl1, 'op-retry-fwd', 4, 'handover');
  assert.equal(activeForward.status, 200, JSON.stringify(activeForward.data));
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.standaloneDingLive, 0);

  f.state.refuseRegionalStop = true;
  ctrl1.stop();
  await setImmediate();

  const dingBlocked = await win.fail('dingtalkBot:save', [{ appKey: DING_APP_KEY, appSecret: DING_APP_SECRET }]);
  assert.match(JSON.stringify(dingBlocked.data), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  const wechatBlocked = await win.fail('wechatBot:set-companion', [BOT_ID]);
  assert.match(JSON.stringify(wechatBlocked.data), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  const feishuBlocked = await win.fail('botImConnection:add', [{
    botId: BOT_ID,
    channel: 'feishu',
    appId: 'cli_second_feishu',
    appSecret: 'sec_second_feishu',
    service: 'feishu',
  }]);
  assert.match(JSON.stringify(feishuBlocked.data), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.state.standaloneDingLive, 0);
  assert.equal(f.state.standaloneWechatLive, 0);
  assert.equal(f.state.personalFeishuLive, 0);

  f.state.refuseRegionalStop = false;
  const dingRecovered = await win.ok<{ status: { kind: string } }>('dingtalkBot:save', [{
    appKey: DING_APP_KEY,
    appSecret: DING_APP_SECRET,
  }]);
  assert.equal(dingRecovered.status.kind, 'connected');
  assert.equal(f.state.standaloneDingLive, 1);
  assert.equal(f.state.regionalControllerLive, 0);

  const listRecovered = await win.ok<{ connections: Array<{ status: { kind: string } }> }>('botImConnection:list');
  assert.equal(listRecovered.connections.length, 1);
  assert.equal(listRecovered.connections[0]!.status.kind, 'connected');
  assert.equal(f.state.personalFeishuLive, 1);

  assert.equal(f.state.maxFeishu, 1);
  assert.equal(f.state.maxDing, 1);
  assert.equal(f.state.maxWechat, 0);
});

test('host profile hold gates release until regional drain completes, recovers on fresh epoch, and back-switches cleanly via prepare/drained', async t => {
  const f = await createCombinedFixture(t);
  await f.seedActiveWechatRow();

  const win = await f.openWindow();
  await win.ok('botImConnection:add', [{
    botId: BOT_ID,
    channel: 'feishu',
    appId: FEISHU_APP_ID,
    appSecret: FEISHU_SECRET,
    service: 'feishu',
  }]);
  await win.ok('dingtalkBot:save', [{ appKey: DING_APP_KEY, appSecret: DING_APP_SECRET }]);
  await win.ok('wechatBot:set-companion', [BOT_ID]);

  const ctrl = await f.openWindow();
  assert.equal((await f.takeToRegional(ctrl, 'op-hold-1', 2)).status, 200);
  assert.equal((await win.ok<{ status: { kind: string } }>('dingtalkBot:get-state')).status.kind, 'connected');
  assert.equal((await win.ok<{ bound: boolean }>('wechatBot:get-state')).bound, true);
  assert.equal((await win.ok<{ connections: unknown[] }>('botImConnection:list')).connections.length, 1);

  f.state.refuseRegionalStop = true;
  f.holdControl.holdForDesktop('desktop-coexistence');
  assert.equal(await f.holdControl.releaseDesktopHold(), false);
  assert.equal(f.state.held, true);
  assert.equal((await win.fail('dingtalkBot:save', [{ appKey: DING_APP_KEY, appSecret: DING_APP_SECRET }])).status, 409);
  assert.equal((await win.fail('wechatBot:set-companion', [BOT_ID])).status, 409);

  f.state.refuseRegionalStop = false;
  assert.equal(await f.mount.hold.mayRelease(), true);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalDingLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const heldDingRead = await win.ok<{ status: { kind: string }; appKey: string | null }>('dingtalkBot:get-state');
  assert.equal(heldDingRead.status.kind, 'idle');
  assert.equal(heldDingRead.appKey, DING_APP_KEY);
  const heldWechatRead = await win.ok<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(heldWechatRead.phase, 'disconnected');
  assert.equal(heldWechatRead.bound, true);
  assert.equal(f.state.standaloneDingLive, 0);
  assert.equal(f.state.standaloneWechatLive, 0);

  assert.equal(await f.holdControl.releaseDesktopHold(), true);
  assert.equal(f.state.held, false);
  f.mount.hold.afterRelease();
  assert.equal((await f.takeToRegional(ctrl, 'op-hold-recover', 3, 'recover')).status, 200);
  assert.equal((await win.ok<{ status: { kind: string } }>('dingtalkBot:get-state')).status.kind, 'connected');

  f.state.refuseRegionalStop = true;
  const prepRes = await ctrl.handover('prepare', 'op-back-1', 3);
  assert.equal(prepRes.status, 200, JSON.stringify(prepRes.data));
  await setImmediate();
  const prematureDrained = await ctrl.handover('drained', 'op-back-1', 4);
  assert.notEqual(prematureDrained.status, 200);

  f.state.refuseRegionalStop = false;
  await setImmediate();
  const firstDrainRetry = await ctrl.handover('drained', 'op-back-1', 4);
  const finalDrained = firstDrainRetry.status === 200
    ? firstDrainRetry
    : await (async () => {
      await setImmediate();
      return ctrl.handover('drained', 'op-back-1', 4);
    })();
  assert.equal(finalDrained.status, 200, JSON.stringify(finalDrained.data));
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const dingAfterBack = await win.ok<{ status: { kind: string }; appKey: string | null }>('dingtalkBot:get-state');
  assert.equal(dingAfterBack.status.kind, 'connected');
  assert.equal(dingAfterBack.appKey, DING_APP_KEY);
  assert.equal(f.state.standaloneDingLive, 1);

  const wechatAfterBack = await win.ok<{ bound: boolean }>('wechatBot:get-state');
  assert.equal(wechatAfterBack.bound, true);

  const feishuAfterBack = await win.ok<{ connections: Array<{ status: { kind: string } }> }>('botImConnection:list');
  assert.equal(feishuAfterBack.connections.length, 1);
  assert.equal(feishuAfterBack.connections[0]!.status.kind, 'connected');
  assert.equal(f.state.personalFeishuLive, 1);

  assert.equal(f.state.maxFeishu, 1);
  assert.equal(f.state.maxDing, 1);
  assert.equal(f.state.maxWechat, 1);
});

test('regional mount degrades cleanly without offer while standalone regional channels stay available', async t => {
  const absent = await createCombinedFixture(t, { withOffer: false });
  assert.equal(absent.attachment.regional, undefined);
  assert.equal(absent.mount.endpoint(), undefined);
  assert.equal(await absent.mount.hold.mayRelease(), true);
  const winAbsent = await absent.openWindow();
  assert.equal((await winAbsent.handover('take', 'op-no-offer', 2)).status, 409);
  const saved = await winAbsent.ok<{ status: { kind: string } }>('dingtalkBot:save', [{
    appKey: DING_APP_KEY,
    appSecret: DING_APP_SECRET,
  }]);
  assert.equal(saved.status.kind, 'connected');
});

test('regional mount retires cleanly in background on owner boundary stop and ignores duplicate attachment close', async t => {
  const present = await createCombinedFixture(t, { withOffer: true });
  const ctrl = await present.openWindow();
  const stopTake = await present.takeToRegional(ctrl, 'op-owner-stop', 2);
  assert.equal(stopTake.status, 200, JSON.stringify({ data: stopTake.data, timeline: present.state.timeline }));
  assert.equal(present.state.regionalControllerLive, 1);
  for (const stop of present.ownerStopListeners) stop();
  await present.attachment.close();
  assert.equal(present.state.regionalControllerLive, 0);
  assert.equal(present.mount.endpoint(), undefined);
  await present.attachment.close();
});
