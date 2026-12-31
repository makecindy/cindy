import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { DingTalkStreamClient, IMStatus } from '@cindy/im';
import type { WSClient } from '@wecom/aibot-node-sdk';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_ENTRIES,
  findHostIpcEntry,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import type { WechatTransport } from '@cindy/wechat-ilink';
import {
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import {
  createFeishuRegistrationPushDelivery,
  isDocumentScopedImPushChannel,
  type DocumentScopedImPushStream,
} from '../../../desktop/src/main/im/feishuRegistrationPushDelivery.js';
import { createHostWechatAuthorizationDelivery } from '../../../desktop/src/main/im/hostWechatAuthorization.js';
import { createRegionalClientProxy } from '../../../desktop/src/main/im/regionalClientBridge.js';
import { createRegionalClientGate, type RegionalClientPorts } from '../../../desktop/src/main/im/regionalClientHandoff.js';
import { createDesktopRegionalClientCoordinator } from '../../../desktop/src/main/im/regionalClientProduction.js';
import { regionalDesktopId } from '../../../desktop/src/main/im/regionalControlProtocolCore.js';
import { createRegionalTeammateDrain } from '../../../desktop/src/main/im/regionalTeammateDrainCore.js';
import {
  REGIONAL_PUSH_CHANNELS,
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
} from '../../../desktop/src/main/im/regionalPushDelivery.js';
import {
  canonicalizeWechatCompatibilityManifestPayload,
  type WechatCompatibilityManifestPayload,
} from '../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import type { BotImTransportInstance } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { listBotImConnections } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { WechatTaskStore } from '../../../desktop/src/main/im/wechat/taskStore.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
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
import { imColdSettingsFamily } from './im-cold-settings.js';
import { createImRegionalMount } from './im-regional-mount.js';
import { createHostImRegionalProduction } from './im-regional-production.js';
import { startHostProductionOwner } from './production-owner-startup.js';
import { wave4ImPairingFamily } from './wave4-im-pairing.js';
import { wave4ImRegionalFamily } from './wave4-im-regional.js';
import { wave4ImRegionalRegistrationFamily } from './wave4-im-regional-registration.js';
import { wave4ImWindowRegistrationFamily } from './wave4-im-window-registration.js';
import { wireImConnections } from './wiring/im-connections.js';
import { wireWave4ImPairing } from './wiring/wave4-im-pairing.js';
import { wireWave4ImRegional } from './wiring/wave4-im-regional.js';
import { wireWave4ImSettings } from './wiring/wave4-im-settings.js';

const BOT_ID = '0000000000000000000000000001';
const WECOM_GROUP_WEBHOOK_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=prod-fixture-key';
const DING_TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken';
const WECOM_QR_GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate';
const WECOM_QR_QUERY_URL = 'https://work.weixin.qq.com/ai/qc/query_result';
const WECHAT_ILINK_ORIGIN = 'https://ilinkai.weixin.qq.com';
const unused = (): never => assert.fail('unexpected external IM access');

const COMBINED_CHANNELS = new Set<string>([
  ...Object.keys(wave4ImPairingFamily.resultFields),
  ...Object.keys(wave4ImRegionalFamily.resultFields),
  ...Object.keys(wave4ImRegionalRegistrationFamily.resultFields),
  ...Object.keys(wave4ImWindowRegistrationFamily.resultFields),
]);
const PROD_CHANNELS = new Set<string>([...COMBINED_CHANNELS, ...Object.keys(imColdSettingsFamily.resultFields)]);
const PROD_ENTRIES: readonly HostIpcEntry[] = HOST_IPC_ENTRIES.filter(item => PROD_CHANNELS.has(item.channel));
const COMBINED_ENTRIES: readonly HostIpcEntry[] = HOST_IPC_ENTRIES.filter(item =>
  COMBINED_CHANNELS.has(item.channel),
);

interface SlowFsHook {
  seed: number;
  min: number;
  max: number;
  first: number[];
}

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
  assert.ok(predicate(), `waitUntil timed out after ${timeoutMs}ms`);
}

let migratedTemplate: Buffer | undefined;

class CombinedWecomSocket extends EventEmitter {
  isConnected = false;
  private closed = false;
  private counted = false;
  readonly kind: 'standalone-personal' | 'standalone-team' | 'regional-personal' | 'regional-team';
  private readonly track: {
    onOpen: () => void;
    onClose: () => void;
    shouldFailClose: () => boolean;
  };
  constructor(
    kind: 'standalone-personal' | 'standalone-team' | 'regional-personal' | 'regional-team',
    track: { onOpen: () => void; onClose: () => void; shouldFailClose: () => boolean },
  ) {
    super();
    this.kind = kind;
    this.track = track;
  }
  connect() {
    if (this.closed) return;
    queueMicrotask(() => {
      if (this.closed) return;
      this.isConnected = true;
      if (!this.counted) {
        this.counted = true;
        this.track.onOpen();
      }
      this.emit('connected');
      this.emit('authenticated');
    });
  }
  disconnect() {
    this.closed = true;
    this.isConnected = false;
    if (this.counted) {
      this.counted = false;
      this.track.onClose();
    }
  }
  async disconnectAndWait() {
    if (this.track.shouldFailClose()) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    this.disconnect();
  }
  async sendMessage() {}
}

async function createCombinedRegistrationFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-im-reg-combined-')));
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

  const ownerId = 'combined-reg-owner';
  const instanceId = 'host-reg-combined';
  const state = {
    held: false,
    generation: 1,
    current: true,
    realm: 'cn' as 'cn' | 'global',
    standalonePersonalWecomLive: 0,
    regionalPersonalWecomLive: 0,
    standaloneTeamWecomLive: 0,
    regionalTeamWecomLive: 0,
    standaloneDingLive: 0,
    regionalDingLive: 0,
    standaloneWechatLive: 0,
    regionalWechatLive: 0,
    maxPersonalWecom: 0,
    maxTeamWecom: 0,
    maxDing: 0,
    maxWechat: 0,
    regionalPersonalWecomStarts: 0,
    regionalTeamRegBegins: 0,
    regionalTeamRegCancels: 0,
    standaloneFeishuRegBegins: 0,
    standaloneFeishuRegCancels: 0,
    failStandaloneWecomClose: false,
    failRegionalWecomClose: false,
    wecomTeamPollReady: true,
    wecomQrSeq: 0,
    feishuRunSeq: 0,
    wechatQrSeq: 0,
    wechatPollStep: 0,
    wechatConfirmReady: false,
    timeline: [] as string[],
    warnings: [] as string[],
  };

  function recordConcurrency() {
    state.maxPersonalWecom = Math.max(state.maxPersonalWecom, state.standalonePersonalWecomLive + state.regionalPersonalWecomLive);
    state.maxTeamWecom = Math.max(state.maxTeamWecom, state.standaloneTeamWecomLive + state.regionalTeamWecomLive);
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
  ).run(BOT_ID, 'Combined Reg Bot');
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

  function makeWecomSocket(
    kind: 'standalone-personal' | 'standalone-team' | 'regional-personal' | 'regional-team',
  ): WSClient {
    const socket = new CombinedWecomSocket(kind, {
      onOpen() {
        if (kind === 'standalone-personal') state.standalonePersonalWecomLive += 1;
        else if (kind === 'regional-personal') {
          state.regionalPersonalWecomLive += 1;
          state.regionalPersonalWecomStarts += 1;
        } else if (kind === 'standalone-team') state.standaloneTeamWecomLive += 1;
        else state.regionalTeamWecomLive += 1;
        recordConcurrency();
        state.timeline.push(`${kind}:connect`);
      },
      onClose() {
        if (kind === 'standalone-personal') state.standalonePersonalWecomLive -= 1;
        else if (kind === 'regional-personal') state.regionalPersonalWecomLive -= 1;
        else if (kind === 'standalone-team') state.standaloneTeamWecomLive -= 1;
        else state.regionalTeamWecomLive -= 1;
        state.timeline.push(`${kind}:close`);
      },
      shouldFailClose() {
        if (kind === 'standalone-personal' || kind === 'standalone-team') return state.failStandaloneWecomClose;
        return state.failRegionalWecomClose;
      },
    });
    return socket as unknown as WSClient;
  }

  function makeDingStream(kind: 'standalone' | 'regional'): DingTalkStreamClient {
    let connected = false;
    const client: DingTalkStreamClient = {
      get connected() { return connected; },
      get registered() { return connected; },
      config: { autoReconnect: false },
      registerCallbackListener() { return client; },
      async connect() {
        if (!connected) {
          connected = true;
          if (kind === 'standalone') state.standaloneDingLive += 1;
          else state.regionalDingLive += 1;
          recordConcurrency();
          state.timeline.push(`${kind}:ding:connect`);
        }
      },
      async waitForRegistration() {},
      disconnect() {
        if (connected) {
          connected = false;
          if (kind === 'standalone') state.standaloneDingLive -= 1;
          else state.regionalDingLive -= 1;
          state.timeline.push(`${kind}:ding:disconnect`);
        }
      },
      async disconnectAndWait() { client.disconnect(); },
      socketCallBackResponse() {},
    };
    return client;
  }

  function makeWechatTransport(): WechatTransport {
    return {
      async beginAuthorization() { throw new Error('unused'); },
      async waitAuthorization() { throw new Error('unused'); },
      async poll(_cursor: string, signal?: AbortSignal) {
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) { reject(signal.reason); return; }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { cursor: _cursor, messages: [] };
      },
      async sendMessage() { return { ret: 0 }; },
      async sendTyping() { return { ret: 0 }; },
      async getConfig() { return { ret: 0, typing_ticket: '' }; },
      async getUploadUrl() { throw new Error('unused'); },
      async uploadMedia() { throw new Error('unused'); },
      async downloadMedia() { throw new Error('unused'); },
      async notifyStart() {},
      async notifyStop() {},
    } as unknown as WechatTransport;
  }

  const qrPollMode = new Map<string, 'pending' | 'success'>();
  let wechatConfirmWaiter: (() => void) | undefined;
  async function mockImFetch(input: string, init: RequestInit | undefined, check?: () => void): Promise<Response> {
    check?.();
    const parsed = new URL(input);
    const base = `${parsed.origin}${parsed.pathname}`;
    if (base === DING_TOKEN_URL) {
      return new Response(JSON.stringify({ accessToken: 'tok-combined', expireIn: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (base === WECOM_QR_GENERATE_URL) {
      const seq = ++state.wecomQrSeq;
      const scode = `sc-${seq}`;
      qrPollMode.set(scode, state.wecomTeamPollReady ? 'success' : 'pending');
      return new Response(JSON.stringify({
        data: { scode, auth_url: `https://work.weixin.qq.com/qr/${scode}` },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (base === WECOM_QR_QUERY_URL) {
      const scode = parsed.searchParams.get('scode') ?? '';
      if (qrPollMode.get(scode) === 'success') {
        return new Response(JSON.stringify({
          data: {
            status: 'success',
            bot_info: { botid: `team-wecom-${scode}`, secret: `sec-${scode}` },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ data: { status: 'waiting' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/get_bot_qrcode') {
      const seq = ++state.wechatQrSeq;
      return new Response(JSON.stringify({
        qrcode: `qr-mounted-${seq}`,
        qrcode_img_content: `https://ilinkai.weixin.qq.com/qr/mounted-${seq}`,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/get_qrcode_status') {
      state.wechatPollStep += 1;
      if (state.wechatPollStep === 1) {
        return new Response(JSON.stringify({ status: 'expired' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (!state.wechatConfirmReady) {
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) { reject(init.signal.reason ?? new Error('aborted')); return; }
          const onAbort = () => {
            if (wechatConfirmWaiter === done) wechatConfirmWaiter = undefined;
            reject(init?.signal?.reason ?? new Error('aborted'));
          };
          const done = () => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          wechatConfirmWaiter = done;
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      check?.();
      return new Response(JSON.stringify({
        status: 'confirmed',
        bot_token: 'tok-mounted-wx-1',
        ilink_bot_id: 'bot-mounted-wx-1',
        ilink_user_id: 'usr-mounted-wx-1',
        baseurl: WECHAT_ILINK_ORIGIN,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/msg/notifystart') {
      state.regionalWechatLive += 1;
      recordConcurrency();
      return new Response(JSON.stringify({ ret: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/msg/notifystop') {
      state.regionalWechatLive = Math.max(0, state.regionalWechatLive - 1);
      return new Response(JSON.stringify({ ret: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/getupdates') {
      await new Promise<void>((_resolve, reject) => {
        if (init?.signal?.aborted) { reject(init.signal.reason ?? new Error('aborted')); return; }
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
      });
      return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected simulated fetch URL: ${input}`);
  }

  let activeFeishuRunId: number | null = null;
  let activeFeishuOnStatus: ((payload: unknown) => void) | null = null;
  const makeFeishuRegistration = (check: () => void, onStatus: (payload: unknown) => void) => {
    activeFeishuOnStatus = onStatus;
    return async (channel: 'feishuBot:registration-begin' | 'feishuBot:registration-cancel', payload: unknown) => {
      const data = (payload ?? {}) as { assertWritable?: () => void; runId?: number; service?: string };
      if (channel === 'feishuBot:registration-begin') {
        check();
        data.assertWritable?.();
        const runId = ++state.feishuRunSeq;
        activeFeishuRunId = runId;
        state.standaloneFeishuRegBegins += 1;
        state.timeline.push(`feishu-reg:begin:${runId}`);
        queueMicrotask(() => {
          if (activeFeishuRunId !== runId) return;
          onStatus({
            status: 'pending',
            runId,
            service: data.service ?? 'feishu',
            verificationUrl: `https://open.feishu.cn/qr/${runId}`,
          });
        });
        return { ok: true, runId };
      }
      state.standaloneFeishuRegCancels += 1;
      const targetRunId = typeof data.runId === 'number' ? data.runId : activeFeishuRunId;
      if (activeFeishuRunId === targetRunId) activeFeishuRunId = null;
      state.timeline.push(`feishu-reg:cancel:${targetRunId ?? 'none'}`);
      return { ok: true };
    };
  };

  const regionalWecomStatuses: unknown[] = [];
  const makeOffer = (): ImRegionalAssemblyOffer => ({
    version: 1,
    peerInstance: 'desktop-combined',
    teammatesDrained: () => true,
    assertReady() {},
    pair: {
      attach: () => () => {},
      media: { cacheImage: unused, cacheMedia: unused, getCachedImage: unused, resolveMediaUrl: unused },
      files: { stage: unused },
      personalChannelChanged: () => {},
      stream: () => makeDingStream('regional'),
      socket: () => makeWecomSocket('regional-personal'),
      fetch: (url, init, check) => mockImFetch(String(url), init, check),
      isPackaged: false,
    },
    wechat: {
      version: '1.0.0',
      host: {
        paths: { wecomMediaDir: path.join(ownerRoot, 'wecom-media'), feishuMediaDir: path.join(ownerRoot, 'feishu-media') },
        ipc: { broadcast: () => {}, handle: unused, throwIpcError: (code: string, msg: string) => { throw new Error(`[${code}] ${msg}`); } },
        httpPostForm: unused,
        httpGetJson: unused,
      } as unknown as ImRegionalAssemblyOffer['wechat']['host'],
      fetch: (url, init, check) => mockImFetch(String(url), init, check),
      settings: { botActive: async () => true, changed: () => {} },
      config: {
        baseUrl: 'https://ilinkai.weixin.qq.com',
        transport: () => makeWechatTransport(),
        mediaDir: () => path.join(ownerRoot, 'wechat-media'),
        taskStore: () => new WechatTaskStore(dbClient, Buffer.alloc(32, 1)),
        workingDir: () => ownerRoot,
        readChannelSettings: () => ({ version: 1, workingDir: null, workingDirAvailable: false }),
        persistWorkingDir: () => ({ version: 1, workingDir: null, workingDirAvailable: false }),
        companionBotId: () => null,
        orchestratorConfig: { agentKind: 'claude', defaultModel: 'claude', defaultPermissionMode: 'default', effortOverrides: {} },
        isActiveCompanion: () => false,
      } as unknown as ImRegionalAssemblyOffer['wechat']['config'],
      isCompatibilityDisabled: () => false,
      publishExpiry: () => {},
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
        fetch: (url, init, check) => mockImFetch(String(url), init, check),
        socket: () => makeWecomSocket('regional-team'),
        stream: () => makeDingStream('regional'),
      },
      registration: {
        async getJson(url: string) {
          state.regionalTeamRegBegins += 1;
          const response = await mockImFetch(url, undefined, assertWritable);
          return { status: response.status, body: await response.json() };
        },
        postForm: unused,
        feishuStatus: () => {},
        wecomStatus: (_owner, status) => {
          regionalWecomStatuses.push(status);
          if (status.status === 'cancelled') state.regionalTeamRegCancels += 1;
        },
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
    offer: () => makeOffer(),
    warn: message => state.warnings.push(message),
    subscribeOwnerStop: ownerBoundary.onStop,
  });

  const attachment = mount.startForProductionOwner({
    credentials: disk,
    current,
    captureDocument: confirmations.captureDocument,
    sendToDocument: confirmations.sendToDocument,
    canSendToDocument: confirmations.canSendToDocument,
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
    state.failStandaloneWecomClose = false;
    state.failRegionalWecomClose = false;
    const keepAlive = setInterval(() => {}, 100);
    try {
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
    } finally {
      clearInterval(keepAlive);
    }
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
        feishuRegistration: (onStatus: (payload: unknown) => void) => makeFeishuRegistration(check, onStatus),
      };
    },
  };

  const wiringBase = {
    account: {
      authenticated: true,
      get realm() { return state.realm; },
    },
    get admission() { return occupancy.admission; },
    captureDocument: (req: Parameters<typeof confirmations.captureDocument>[0]) =>
      confirmations.captureDocument(req, readOwnerStamp, admittedLease),
    captureOfficialIm: () => null,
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
    readSessionOwnerStamp: readOwnerStamp,
    sendToDocument: confirmations.sendToDocument,
    sessionControlAdmission: undefined,
    targetedConfirmations: confirmations,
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
      const im = {
        getStatus: () => status,
        getOwnerUserId: () => 'ou_reg_combined',
        getOwnerOpenId: () => 'ou_reg_combined',
        getBotAppId: () => record.id,
        onStatusChange: () => () => {},
        async init() { check(); status = { kind: 'connected', appId: record.id }; },
        async saveCredentials() { check(); status = { kind: 'connected', appId: record.id }; return { verdict: 'connected' as const }; },
        async clearCredentials() { status = { kind: 'idle' }; },
        async dispose(requireClosed?: boolean) {
          if (requireClosed !== true) throw new Error('expected strict dispose(true)');
          status = { kind: 'idle' };
        },
      };
      const orchestrator = {
        turnRunner: { hasActiveWork: () => false },
        async disposeAllSessions() {},
        unregister() {},
      };
      return { kind: 'feishu', im, orchestrator } as unknown as BotImTransportInstance;
    },
  });

  const regionalSources = wireWave4ImRegional(
    wiringBase as never,
    {
      stream: () => makeDingStream('standalone'),
      createWechatTransport: () => makeWechatTransport(),
      fetch: (url, init, check) => mockImFetch(url, init, check),
    },
    {
      socket: opts => makeWecomSocket(
        typeof opts?.botId === 'string' && opts.botId.startsWith('team-wecom-')
          ? 'standalone-team'
          : 'standalone-personal',
      ),
      fetch: (url, init, check) => mockImFetch(url, init, check),
      settleMs: 10,
      onPersonalWecomRuntime() { state.timeline.push('standalone-personal:created'); },
      onTeammateWecomRuntime(id) { state.timeline.push(`standalone-team:created:${id}`); },
    },
  );

  const settingsSources = wireWave4ImSettings(wiringBase as never);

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
    ...settingsSources,
  } as never, [
    wave4ImPairingFamily,
    wave4ImRegionalFamily,
    wave4ImRegionalRegistrationFamily,
    wave4ImWindowRegistrationFamily,
  ]);

  const bindings: Record<string, HostIpcBinding> = {
    ...wave4ImPairingFamily.bind(assemblyCtx),
    ...wave4ImRegionalFamily.bind(assemblyCtx),
    ...wave4ImRegionalRegistrationFamily.bind(assemblyCtx),
    ...wave4ImWindowRegistrationFamily.bind(assemblyCtx),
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
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
    afterHold() { mount.hold.afterHold(); },
    mayRelease() { return mount.hold.mayRelease(); },
  });

  async function openControlWindow() {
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
    return { connectionId, handover, stop: () => stream.stop() };
  }

  async function openDesktopClient() {
    const owner = readOwnerStamp();
    const streamId = randomUUID();
    const streamAbort = new AbortController();
    let currentStream: (DocumentScopedImPushStream & { instance: string; owner: typeof owner }) | undefined = {
      id: streamId,
      signal: streamAbort.signal,
      instance: instanceId,
      owner,
    };
    const ready = Promise.withResolvers<void>();
    const receivedFrames: Array<{ channel: string; payload: unknown; ownerStamp: unknown }> = [];

    const proxy = createHostIpcProxy({
      baseUrl: url,
      token,
      instanceId,
      readOwner: () => {
        const s = readOwnerStamp();
        return { dataOwnerId: s.dataOwnerId, ownerGeneration: s.ownerGeneration, canEnterApp: Boolean(s.dataOwnerId) };
      },
      modelConnection: () => currentStream,
      isOwnerBoundaryPending: () => false,
      applyAuthState: () => {},
    });

    const feishuDelivery = createFeishuRegistrationPushDelivery({
      owner: readOwnerStamp,
      boundaryPending: () => false,
      currentStream: () => currentStream,
    });
    const openedWechatUrls: string[] = [];
    const wechatAuthDelivery = createHostWechatAuthorizationDelivery({
      owner: readOwnerStamp,
      boundaryPending: () => false,
      currentStream: () => currentStream,
      async openExternal(targetUrl) {
        openedWechatUrls.push(targetUrl);
      },
    });
    const docRegistry = new WeakMap<object, { caller: { id: string; signal: AbortSignal }; frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void } }>();

    const sse = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': instanceId,
          'x-cindy-model-connection': streamId,
          'x-cindy-host-owner': owner.dataOwnerId!,
          'x-cindy-host-owner-generation': String(owner.ownerGeneration),
        },
        signal,
      }),
      onError: ready.reject,
      onEvent(event: Record<string, unknown>) {
        if (event.type !== 'plugin_push' || typeof event.channel !== 'string') return;
        receivedFrames.push({ channel: event.channel, payload: event.payload, ownerStamp: event.ownerStamp });
        if (event.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL) {
          wechatAuthDelivery.receive(event.channel, event.payload, event.ownerStamp);
          return;
        }
        if (REGIONAL_PUSH_CHANNELS.has(event.channel)) {
          if (event.channel === 'wechatBot:state-changed') {
            wechatAuthDelivery.observeState(event.payload, event.ownerStamp);
          }
          proxy.receiveRegional?.(event.channel, event.payload, event.ownerStamp);
        } else if (isDocumentScopedImPushChannel(event.channel)) {
          feishuDelivery.receive(event.channel, event.payload, event.ownerStamp);
        }
      },
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    t.after(() => {
      streamAbort.abort();
      currentStream = undefined;
      feishuDelivery.close();
      wechatAuthDelivery.close();
      sse.stop();
    });
    await ready.promise;

    const regionalProxy = createRegionalClientProxy({
      captureDocument: doc => docRegistry.get(doc)?.caller ?? null,
      openWindow: async () => ({ control: { assertCurrent() {} } }),
      isTrusted: doc => docRegistry.has(doc),
      frameOf: doc => docRegistry.get(doc)?.frame ?? null,
      wechatAuthorization: wechatAuthDelivery,
      invokeHost(channel, args, doc) {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry, `missing entry ${channel}`);
        return proxy.invoke(entry, args, doc);
      },
    });

    async function createWindow(label: string) {
      const id = `doc-${label}-${randomUUID()}`;
      const docAbort = new AbortController();
      const delivered: Array<{ channel: string; payload: unknown }> = [];
      const frame = {
        isDestroyed: () => docAbort.signal.aborted,
        detached: false,
        send(channel: string, payload: unknown) {
          delivered.push({ channel, payload });
        },
      };
      const contents = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
      const target = {
        contents,
        frame,
        pageGeneration: () => 1,
        watchGone(retire: () => void) {
          docAbort.signal.addEventListener('abort', retire, { once: true });
          return () => docAbort.signal.removeEventListener('abort', retire);
        },
      };
      const caller = { id, signal: docAbort.signal };
      docRegistry.set(contents, { caller, frame });
      await proxy.openRegional!(caller, target);
      t.after(() => {
        docAbort.abort();
        proxy.retireDocument?.(id);
      });
      const registerFeishu = () => {
        assert.ok(currentStream);
        const reg = feishuDelivery.register(currentStream, id, readOwnerStamp(), target);
        assert.ok(reg);
        return reg;
      };
      async function invoke<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry, `missing entry ${channel}`);
        if (channel === 'feishuBot:registration-begin') registerFeishu();
        if (channel === 'wechatBot:authorize') {
          return await wechatAuthDelivery.invokeAuthorize({ sender: contents, senderFrame: frame }, caller, () => proxy.invoke(entry, args, caller)) as T;
        }
        if (channel === 'wechatBot:cancel-authorization') {
          return await wechatAuthDelivery.invokeCancel({ sender: contents, senderFrame: frame }, caller, () => proxy.invoke(entry, args, caller)) as T;
        }
        return await proxy.invoke(entry, args, caller) as T;
      }
      return {
        id,
        contents,
        delivered,
        invoke,
        retire() {
          docAbort.abort();
          proxy.retireDocument?.(id);
        },
      };
    }

    return { createWindow, receivedFrames, feishuDelivery, wechatAuthDelivery, openedWechatUrls, regionalProxy, proxy };
  }

  const gate = createRegionalClientGate();
  let gateEnabled = false;
  let activeRegionalProxy: ReturnType<typeof createRegionalClientProxy> | undefined;
  t.after(async () => {
    if (gate.phase() === 'local') await gate.handover('cleanup', 99).catch(() => undefined);
  });

  function ensureGate(ctrl: Awaited<ReturnType<typeof openControlWindow>>, proxyOverride?: ReturnType<typeof createRegionalClientProxy>) {
    if (proxyOverride) activeRegionalProxy = proxyOverride;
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
      proxy: activeRegionalProxy ?? { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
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
    ctrl: Awaited<ReturnType<typeof openControlWindow>>,
    operationId: string,
    epoch: number,
    mode: 'handover' | 'direct' = 'handover',
    proxyOverride?: ReturnType<typeof createRegionalClientProxy>,
  ) {
    if (mode === 'handover') {
      ensureGate(ctrl, proxyOverride);
      if (gate.phase() !== 'local') await gate.reclaim(`boot-${operationId}`, epoch - 2);
      assert.equal((await gate.handover(operationId, epoch - 1)).phase, 'drained');
    }
    const takeRes = await ctrl.handover('take', operationId, epoch);
    if (takeRes.status !== 200) return { ok: false as const, takeRes };
    const activeRes = await ctrl.handover('active', operationId, epoch);
    assert.equal(activeRes.status, 200);
    await mount.whenTeammatesReady();
    return { ok: true as const, takeRes, activeRes };
  }

  async function returnToStandalone(
    ctrl: Awaited<ReturnType<typeof openControlWindow>>,
    operationId: string,
    activeEpoch: number,
  ) {
    const prepRes = await ctrl.handover('prepare', operationId, activeEpoch);
    assert.equal(prepRes.status, 200, JSON.stringify(prepRes.data));
    await setImmediate();
    const drainedRes = await ctrl.handover('drained', operationId, activeEpoch + 1);
    return { prepRes, drainedRes };
  }

  async function switchAccountGeneration(nextOwnerId: string) {
    const nextDbPath = ownerDatabasePath(profile, nextOwnerId);
    if (migratedTemplate) fs.writeFileSync(nextDbPath, migratedTemplate);
    configureHostOwner({ userDataDir: profile, ownerId: nextOwnerId });
    const nextOpened = await openOwnerDatabase({
      userDataDir: profile,
      ownerId: nextOwnerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
    });
    const nextClient = createDbClientForHandle(nextOpened);
    setCurrentDbClient(nextClient, nextOwnerId);
    t.after(async () => {
      clearCurrentDbClient(nextClient);
      await nextClient.dispose();
      nextOpened.db.close();
    });
    const nextRoot = ownerScopedUserDataPath();
    await mkdir(nextRoot, { recursive: true });
    return mount.startForProductionOwner({
      credentials: disk,
      current,
      captureDocument: confirmations.captureDocument,
      sendToDocument: confirmations.sendToDocument,
      canSendToDocument: confirmations.canSendToDocument,
    });
  }

  return {
    profile,
    state,
    eventHub,
    mount,
    gate,
    holdControl,
    profileHolds,
    readOwnerStamp,
    openControlWindow,
    openDesktopClient,
    takeToRegional,
    returnToStandalone,
    switchAccountGeneration,
    confirmMountedWechat() {
      state.wechatConfirmReady = true;
      wechatConfirmWaiter?.();
      wechatConfirmWaiter = undefined;
    },
    regionalWecomStatuses,
    getActiveFeishuOnStatus: () => activeFeishuOnStatus,
  };
}

test('combined 52-channel mount yields Desktop writers, hands over WeCom 9 + WeChat 4 + Feishu 2 with single listener and controlled main-process QR', async t => {
  assert.equal(COMBINED_ENTRIES.length, 52);
  const f = await createCombinedRegistrationFixture(t);
  const ctrl = await f.openControlWindow();
  const desktop = await f.openDesktopClient();
  const winA = await desktop.createWindow('A');
  const winB = await desktop.createWindow('B');

  const saved = await winA.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'wc-pre-1', secret: 'wc-sec-1' }]);
  assert.equal(saved.botId, 'wc-pre-1');
  await waitUntil(() => winA.delivered.some(d => d.channel === 'wecomBot:status-changed'));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:status-changed').length, 0);

  f.state.wecomTeamPollReady = false;
  const wcReg = await winA.invoke<{ ok: boolean; runId: number }>('wecomBot:registration-begin', []);
  assert.equal(wcReg.ok, true);
  await assert.rejects(() => winB.invoke('wecomBot:registration-cancel', [{ runId: wcReg.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('wecomBot:registration-cancel', [{ runId: wcReg.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'wecomBot:registration-status' && (d.payload as { status?: string }).status === 'cancelled',
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:registration-status').length, 0);

  const fsReg = await winA.invoke<{ ok: boolean; runId: number }>('feishuBot:registration-begin', [{ service: 'feishu' }]);
  assert.equal(fsReg.ok, true);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'feishuBot:registration-status' && (d.payload as { status?: string }).status === 'pending',
  ));
  await assert.rejects(() => winB.invoke('feishuBot:registration-cancel', [{ runId: fsReg.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('feishuBot:registration-cancel', [{ runId: fsReg.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'feishuBot:registration-status' && (d.payload as { status?: string }).status === 'cancelled',
  ));

  f.state.wecomTeamPollReady = true;
  const teamBegin = await winA.invoke<{ ok: boolean; runId: number }>('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]);
  assert.equal(teamBegin.ok, true);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'botImConnection:wecom-registration-status' && (d.payload as { status?: string }).status === 'success',
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'botImConnection:wecom-registration-status').length, 0);
  assert.equal(listBotImConnections().filter(row => row.channel === 'wecom').length, 1);

  const taken = await f.takeToRegional(ctrl, 'op-reg-1', 2, 'handover', desktop.regionalProxy);
  assert.equal(taken.ok, true);
  assert.equal(f.gate.phase(), 'remote');
  assert.equal(f.gate.admits('wecom'), false);
  assert.throws(() => f.gate.assert('wecom'), /REGIONAL_IM_NOT_HELD/);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);
  assert.equal(f.state.standalonePersonalWecomLive, 0);
  assert.equal(f.state.standaloneTeamWecomLive, 0);
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxTeamWecom, 1);
  assert.equal(f.state.regionalPersonalWecomStarts, 1);

  const mountedAuth = await f.gate.authorization('authorize', winA.contents, () => {
    throw new Error('local Desktop WeChat authorize must yield in remote phase');
  });
  assert.deepEqual(mountedAuth, { started: true });
  await waitUntil(() => desktop.openedWechatUrls.length === 2);
  assert.deepEqual(desktop.openedWechatUrls, [
    'https://ilinkai.weixin.qq.com/qr/mounted-1',
    'https://ilinkai.weixin.qq.com/qr/mounted-2',
  ]);
  assert.equal(winA.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);
  assert.equal(winB.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);

  await assert.rejects(() => winB.invoke('wechatBot:cancel-authorization'), /PERMISSION_DENIED/);
  await assert.rejects(() => winB.invoke('wechatBot:authorize'), /PERMISSION_DENIED/);

  f.confirmMountedWechat();
  await waitUntil(() => f.state.regionalWechatLive === 1 && desktop.wechatAuthDelivery.size() === 0);
  const wxState = await winA.invoke<{ phase: string; bound: boolean }>('wechatBot:get-state');
  assert.equal(wxState.phase, 'connected');
  assert.equal(wxState.bound, true);
  assert.equal(f.state.maxWechat, 1);

  const idleCancel = await f.gate.authorization('cancel', winA.contents, () => {
    throw new Error('local Desktop WeChat cancel must yield in remote phase');
  });
  assert.deepEqual(idleCancel, { ok: true });

  const chosenDir = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'wx-chosen-')));
  t.after(() => rm(chosenDir, { recursive: true, force: true }));
  const chosen = await f.gate.chooseDirectory(winA.contents, async () => chosenDir, () => {
    throw new Error('local Desktop WeChat directory choice must yield in remote phase');
  }) as { canceled: boolean; state?: { workingDir: string | null; workingDirAvailable: boolean } };
  assert.equal(chosen.canceled, false);
  assert.equal(chosen.state?.workingDir, normalizeWorkingDirForStorage(chosenDir));
  assert.equal(chosen.state?.workingDirAvailable, true);
  const reset = await winA.invoke<{ workingDir: string | null }>('wechatBot:reset-working-directory');
  assert.equal(reset.workingDir, null);

  const preCount = winA.delivered.length;
  f.state.wecomTeamPollReady = false;
  const postStatus = await winA.invoke<{ botId: string | null }>('wecomBot:get-status', []);
  assert.equal(postStatus.botId, 'wc-pre-1');
  const postWcReg = await winA.invoke<{ ok: boolean; runId: number }>('wecomBot:registration-begin', []);
  assert.equal(postWcReg.ok, true);
  await assert.rejects(() => winB.invoke('wecomBot:registration-cancel', [{ runId: postWcReg.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('wecomBot:registration-cancel', [{ runId: postWcReg.runId }]);
  await waitUntil(() => winA.delivered.slice(preCount).some(
    d => d.channel === 'wecomBot:registration-status' && (d.payload as { status?: string }).status === 'cancelled',
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:registration-status').length, 0);

  const postFeishuReg = await winA.invoke<{ ok: boolean; runId: number }>('feishuBot:registration-begin', [{ service: 'lark' }]);
  assert.equal(postFeishuReg.ok, true);
  await waitUntil(() => winA.delivered.slice(preCount).some(
    d => d.channel === 'feishuBot:registration-status'
      && (d.payload as { runId?: number; status?: string }).runId === postFeishuReg.runId
      && (d.payload as { status?: string }).status === 'pending',
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'feishuBot:registration-status').length, 0);
  await winA.invoke('feishuBot:registration-cancel', [{ runId: postFeishuReg.runId }]);

  const regionalBeginsBefore = f.state.regionalTeamRegBegins;
  const teamDeliveredBefore = winA.delivered.length;
  const postTeamReg = await winA.invoke<{ ok: boolean; runId: number }>('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]);
  assert.equal(postTeamReg.ok, true);
  assert.ok(f.state.regionalTeamRegBegins > regionalBeginsBefore);
  await winA.invoke('botImConnection:wecom-registration-cancel', [{ runId: postTeamReg.runId }]);
  await waitUntil(() => winA.delivered.slice(teamDeliveredBefore).some(
    d => d.channel === 'botImConnection:wecom-registration-status'
      && (d.payload as { status?: string; runId?: number }).status === 'cancelled'
      && (d.payload as { runId?: number }).runId === postTeamReg.runId,
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'botImConnection:wecom-registration-status').length, 0);

  const leaked = f.eventHub.getEventsSince(0).filter(event => {
    const payload = event as { type?: string; channel?: string };
    return payload.type === 'plugin_push'
      && (payload.channel === 'feishuBot:registration-status'
        || payload.channel === 'wecomBot:registration-status'
        || payload.channel === 'wecomBot:status-changed'
        || payload.channel === 'botImConnection:wecom-registration-status'
        || payload.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL);
  });
  assert.equal(leaked.length, 0);
});

test('strict unconfirmed WeCom close blocks takeover in both directions and gates cross-generation account handover', async t => {
  const f = await createCombinedRegistrationFixture(t);
  const ctrl = await f.openControlWindow();
  const desktop = await f.openDesktopClient();
  const win = await desktop.createWindow('strict');

  await win.invoke('wecomBot:set-config', [{ botId: 'wc-strict-1', secret: 'wc-strict-sec-1' }]);
  await waitUntil(() => f.state.standalonePersonalWecomLive === 1);

  f.state.failStandaloneWecomClose = true;
  const blockedTake = await f.takeToRegional(ctrl, 'op-strict-1', 2);
  assert.equal(blockedTake.ok, false);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);
  assert.equal(f.state.regionalPersonalWecomStarts, 0);
  assert.equal(f.state.maxPersonalWecom, 1);

  f.state.failStandaloneWecomClose = false;
  const retryTake = await f.takeToRegional(ctrl, 'op-strict-2', 4, 'handover');
  assert.equal(retryTake.ok, true, JSON.stringify(retryTake.takeRes.data));
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);
  assert.equal(f.state.standalonePersonalWecomLive, 0);
  assert.equal(f.state.regionalPersonalWecomStarts, 1);
  assert.equal(f.state.maxPersonalWecom, 1);

  f.state.failRegionalWecomClose = true;
  const { drainedRes } = await f.returnToStandalone(ctrl, 'op-strict-back-1', 4);
  assert.notEqual(drainedRes.status, 200);
  await assert.rejects(() => f.mount.drainCurrent(), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  await assert.rejects(
    () => win.invoke('wecomBot:set-config', [{ botId: 'wc-strict-2', secret: 'wc-strict-sec-2' }]),
    /IM_TRANSPORT_CLOSE_UNCONFIRMED|PRECONDITION_FAILED/,
  );
  assert.throws(
    () => f.mount.startForProductionOwner({
      credentials: {} as never,
      current: () => true,
      captureDocument: () => null,
      sendToDocument: () => false,
    }),
    /Regional IM still active/,
  );
  assert.equal(f.state.standalonePersonalWecomLive, 0);
  assert.equal(f.state.maxPersonalWecom, 1);

  f.state.failRegionalWecomClose = false;
  await f.mount.drainCurrent();
  assert.equal(f.state.regionalPersonalWecomLive, 0);
  const gen2 = await f.switchAccountGeneration('combined-reg-owner-gen2');
  assert.ok(gen2.regional);
  assert.equal(f.readOwnerStamp().dataOwnerId, 'combined-reg-owner-gen2');
  await gen2.close();
});

test('hold, resume, regional back-switch, and cross-family DingTalk+WeCom coexistence succeed under slow fs', async t => {
  const f = await createCombinedRegistrationFixture(t);
  const ctrl = await f.openControlWindow();
  const desktop = await f.openDesktopClient();
  const win = await desktop.createWindow('hold');
  const slowHook = readSlowFsHook();
  const startSamples = slowHook ? slowHook.first.length : 0;
  const businessStart = performance.now();

  await win.invoke('dingtalkBot:save', [{ appKey: 'dt-comb-1', appSecret: 'dt-sec-1' }]);
  await win.invoke('wecomBot:set-config', [{ botId: 'wc-hold-1', secret: 'wc-hold-sec-1' }]);
  await waitUntil(() => f.state.standalonePersonalWecomLive === 1 && f.state.standaloneDingLive === 1);

  f.holdControl.holdForDesktop('desktop-coexistence');
  await waitUntil(() => f.state.standalonePersonalWecomLive === 0 && f.state.standaloneDingLive === 0);

  await assert.rejects(() => win.invoke('wecomBot:set-config', [{ botId: 'wc-held', secret: 'wc-held-sec' }]));
  const offline = await win.invoke<{ botId: string | null; status: { kind: string } }>('wecomBot:get-status', []);
  assert.equal(offline.botId, 'wc-hold-1');
  assert.equal(offline.status.kind, 'idle');
  assert.equal(f.state.standalonePersonalWecomLive, 0);

  assert.equal(await f.holdControl.releaseDesktopHold(), true);
  f.mount.hold.afterRelease();
  const resumed = await win.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'wc-hold-2', secret: 'wc-hold-sec-2' }]);
  assert.equal(resumed.botId, 'wc-hold-2');
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxDing, 1);

  const taken = await f.takeToRegional(ctrl, 'op-hold-1', 2);
  assert.equal(taken.ok, true);
  assert.equal(f.state.standalonePersonalWecomLive, 0);
  assert.equal(f.state.standaloneDingLive, 0);

  f.holdControl.holdForDesktop('desktop-coexistence');
  assert.equal(await f.mount.hold.mayRelease(), true);
  assert.equal(await f.holdControl.releaseDesktopHold(), true);
  f.mount.hold.afterRelease();
  const recovered = await f.takeToRegional(ctrl, 'op-hold-recover', 3, 'direct');
  assert.equal(recovered.ok, true);

  const { drainedRes } = await f.returnToStandalone(ctrl, 'op-hold-back-1', 3);
  assert.equal(drainedRes.status, 200, JSON.stringify(drainedRes.data));
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const finalWecom = await win.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'wc-hold-3', secret: 'wc-hold-sec-3' }]);
  const finalDing = await win.invoke<{ appKey: string | null }>('dingtalkBot:save', [{ appKey: 'dt-comb-2', appSecret: 'dt-sec-2' }]);
  assert.equal(finalWecom.botId, 'wc-hold-3');
  assert.equal(finalDing.appKey, 'dt-comb-2');
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxDing, 1);

  const businessElapsedMs = performance.now() - businessStart;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slowHook, 'expected test-slow-fs preload to be installed');
    const sampleCount = slowHook.first.length;
    t.diagnostic(
      `slow-fs business seed=${slowHook.seed} min=${slowHook.min} max=${slowHook.max} sampleCount=${sampleCount} deltaSamples=${sampleCount - startSamples} businessElapsedMs=${businessElapsedMs.toFixed(2)}`,
    );
    assert.ok(sampleCount > 0, 'expected real business fs calls under slow-fs');
    assert.ok(businessElapsedMs >= slowHook.min, `expected positive slow-fs delay >= ${slowHook.min}ms, got ${businessElapsedMs.toFixed(2)}ms`);
  }
});

async function createProductionFactoryFixture(
  context: TestContext,
  options: { withPublicKey?: boolean; seedDesktopLocal?: boolean } = {},
) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-im-prod-factory-')));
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

  const ownerId = 'prod-owner-1';
  const instanceId = `host-prod-${randomUUID().slice(0, 8)}`;
  const windowKeys = generateKeyPairSync('ed25519');
  const policySigning = generateKeyPairSync('ed25519');
  const now = Date.now();
  const policyManifest: WechatCompatibilityManifestPayload = {
    schemaVersion: 1,
    sequence: 1,
    generatedAt: now,
    expiresAt: now + 3_600_000,
    rules: [],
  };
  const policySig = sign(
    null,
    Buffer.from(canonicalizeWechatCompatibilityManifestPayload(policyManifest)),
    policySigning.privateKey,
  ).toString('base64');

  const state = {
    held: false,
    generation: 1,
    current: true,
    realm: 'cn' as 'cn' | 'global',
    desktopPersonalLive: 0,
    desktopTeammateLive: 0,
    failDesktopClose: false,
    regionalPersonalWecomLive: 0,
    regionalTeamWecomLive: 0,
    regionalWechatLive: 0,
    maxPersonalWecom: 0,
    maxTeamWecom: 0,
    maxWechat: 0,
    wecomQrGenerateCalls: 0,
    wecomQrQueryCalls: 0,
    wecomQrSeq: 0,
    wecomTeamMode: 'pending' as 'pending' | 'success',
    wechatQrCalls: 0,
    wechatPollStep: 0,
    wechatConfirmReady: false,
    wechatExpireNext: false,
    wechatFlakyToken: '',
    wechatFlakyPolls: 0,
    wechatFlakyRecoveries: 0,
    wechatPollTokens: new Set<string>(),
    hostSocketConnects: 0,
    warnings: [] as string[],
  };
  const recordMax = () => {
    const personalWecom = state.desktopPersonalLive + state.regionalPersonalWecomLive;
    const teamWecom = state.desktopTeammateLive + state.regionalTeamWecomLive;
    const wechat = state.desktopPersonalLive + state.regionalWechatLive;
    if (personalWecom > state.maxPersonalWecom) state.maxPersonalWecom = personalWecom;
    if (teamWecom > state.maxTeamWecom) state.maxTeamWecom = teamWecom;
    if (wechat > state.maxWechat) state.maxWechat = wechat;
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => {
      if (!state.current) throw new Error('[PRECONDITION_FAILED] Host stopped');
      if (state.held) throw new Error('[PRECONDITION_FAILED] Host profile held');
    },
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);

  const openOwnerDb = async (id: string) => {
    const dbPath = ownerDatabasePath(profile, id);
    if (migratedTemplate && !fs.existsSync(dbPath)) fs.writeFileSync(dbPath, migratedTemplate);
    const opened = await openOwnerDatabase({
      userDataDir: profile,
      ownerId: id,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
    });
    if (!migratedTemplate) migratedTemplate = fs.readFileSync(dbPath);
    const dbClient = createDbClientForHandle(opened);
    setCurrentDbClient(dbClient, id);
    opened.db.prepare(
      'INSERT OR IGNORE INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES (?, ?, 1, 1, 1)',
    ).run(BOT_ID, 'Prod WeCom Teammate');
    t.after(async () => {
      clearCurrentDbClient(dbClient);
      await dbClient.dispose();
      opened.db.close();
    });
    const ownerDir = ownerScopedUserDataPath();
    await mkdir(ownerDir, { recursive: true });
    return { opened, dbClient, ownerDir };
  };

  const primaryDb = await openOwnerDb(ownerId);
  const disk = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });

  const routes = createHostFeishuCompanionRoutes({
    root: primaryDb.ownerDir,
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
  const unbindImPorts = bindImRuntimePorts({
    readDefaults: () => IM_DEFAULT_SETTINGS,
    translate: (key: string) => key,
    companionRoutes: routes.personal,
    listPluginEngineViews: () => [],
    sessionControl: {
      async acquirePendingAgentSwitchForImSend() { return () => {}; },
      registerSwitchedSessionVendorOptionsResolver() { return () => {}; },
    },
  } as unknown as ImRuntimePorts);
  t.after(unbindImPorts);

  const current = () => state.current;
  const admission = () => occupancy.admission;
  const holdGeneration = () => state.generation;
  const readOwnerStamp = getActiveDataOwnerPushStamp;
  const assertWritable = () => {
    if (!state.current || state.held) throwIpcError('PRECONDITION_FAILED', 'Host profile unavailable');
    occupancy.admission!.assertCurrent();
  };
  const admittedLease = {
    profile: occupancy.admission.profile,
    assertCurrent: assertWritable,
    assertDeliveryCurrent: () => {
      if (!state.current) throw new Error('[PRECONDITION_FAILED] Host stopped');
      occupancy.admission!.assertDeliveryCurrent();
    },
  };

  const eventHub = createEventHub();
  const rawConfirmations = createHostConfirmations({ current });
  t.after(rawConfirmations.close);
  const profileHolds = createProfileHoldNotifier();
  const ownerStopListeners = new Set<() => void>();
  const ownerBoundary = {
    onStop(fn: () => void) {
      ownerStopListeners.add(fn);
      return () => ownerStopListeners.delete(fn);
    },
  };

  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId,
    admission,
    readOwnerStamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: holdGeneration,
    assertWritable,
    heldReason: () => (state.held ? 'desktop-coexistence' : null),
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease),
  });
  const confirmations = owners.bindConfirmations(rawConfirmations);

  const qrPollMode = new Map<string, 'pending' | 'success'>();
  const qrPollHits = new Map<string, number>();
  let wechatConfirmWaiter: (() => void) | undefined;
  const groupMessages: string[] = [];
  async function syntheticOutboundFetch(input: string, init: RequestInit | undefined, check?: () => void): Promise<Response> {
    check?.();
    const parsed = new URL(input);
    const base = `${parsed.origin}${parsed.pathname}`;
    if (parsed.hostname === 'policy.prod.test') {
      return Response.json({ ...policyManifest, signature: policySig });
    }
    if (base === DING_TOKEN_URL) {
      return Response.json({ accessToken: 'tok-prod-ding', expireIn: 7200 });
    }
    if (input === WECOM_GROUP_WEBHOOK_URL) {
      groupMessages.push(JSON.parse(String(init?.body)).markdown.content);
      return Response.json({ errcode: 0, errmsg: 'ok' });
    }
    if (base === WECOM_QR_GENERATE_URL) {
      state.wecomQrGenerateCalls += 1;
      const seq = ++state.wecomQrSeq;
      const scode = `sc-prod-${seq}`;
      qrPollMode.set(scode, state.wecomTeamMode);
      qrPollHits.set(scode, 0);
      return Response.json({ data: { scode, auth_url: `https://work.weixin.qq.com/qr/${scode}` } });
    }
    if (base === WECOM_QR_QUERY_URL) {
      state.wecomQrQueryCalls += 1;
      const scode = parsed.searchParams.get('scode') ?? '';
      const hit = (qrPollHits.get(scode) ?? 0) + 1;
      qrPollHits.set(scode, hit);
      if (qrPollMode.get(scode) === 'success') {
        if (hit === 1) return Response.json({ data: { status: 'scanned' } });
        return Response.json({
          data: { status: 'success', bot_info: { botid: `prod-team-${scode}`, secret: `prod-sec-${scode}` } },
        });
      }
      return Response.json({ data: { status: 'waiting' } });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/get_bot_qrcode') {
      state.wechatQrCalls += 1;
      return Response.json({
        qrcode: `qr-prod-${state.wechatQrCalls}`,
        qrcode_img_content: `https://ilinkai.weixin.qq.com/qr/prod-${state.wechatQrCalls}`,
      });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/get_qrcode_status') {
      state.wechatPollStep += 1;
      if (state.wechatPollStep === 1) {
        return Response.json({ status: 'expired' });
      }
      if (!state.wechatConfirmReady) {
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) { reject(init.signal.reason ?? new Error('aborted')); return; }
          const onAbort = () => {
            if (wechatConfirmWaiter === done) wechatConfirmWaiter = undefined;
            reject(init?.signal?.reason ?? new Error('aborted'));
          };
          const done = () => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          wechatConfirmWaiter = done;
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      check?.();
      if (state.wechatExpireNext) {
        state.wechatExpireNext = false;
        return Response.json({ status: 'expired' });
      }
      return Response.json({
        status: 'confirmed',
        bot_token: `tok-prod-wx-${state.wechatQrCalls}`,
        ilink_bot_id: `bot-prod-wx-${state.wechatQrCalls}`,
        ilink_user_id: `usr-prod-wx-${state.wechatQrCalls}`,
        baseurl: WECHAT_ILINK_ORIGIN,
      });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/msg/notifystart') {
      state.regionalWechatLive += 1;
      recordMax();
      return Response.json({ ret: 0 });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/msg/notifystop') {
      state.regionalWechatLive = Math.max(0, state.regionalWechatLive - 1);
      return Response.json({ ret: 0 });
    }
    if (parsed.origin === WECHAT_ILINK_ORIGIN && parsed.pathname === '/ilink/bot/getupdates') {
      const bearer = new Headers(init?.headers).get('authorization') ?? '';
      state.wechatPollTokens.add(bearer);
      if (state.wechatFlakyToken && bearer === `Bearer ${state.wechatFlakyToken}`) {
        state.wechatFlakyPolls += 1;
        if (state.wechatFlakyPolls % 2 === 1) throw new TypeError('fetch failed');
        state.wechatFlakyRecoveries += 1;
        return Response.json({ ret: 0, get_updates_buf: `flaky-${state.wechatFlakyPolls}`, msgs: [] });
      }
      await new Promise<void>((_resolve, reject) => {
        if (init?.signal?.aborted) { reject(init.signal.reason ?? new Error('aborted')); return; }
        init?.signal?.addEventListener('abort', () => reject(init?.signal?.reason ?? new Error('aborted')), { once: true });
      });
      return Response.json({ ret: 0, msgs: [] });
    }
    throw new Error(`Unexpected simulated fetch URL: ${input}`);
  }

  const makeProdSocket = (kind: 'regional-personal' | 'regional-team'): WSClient => new CombinedWecomSocket(kind, {
    onOpen() {
      state.hostSocketConnects += 1;
      if (kind === 'regional-personal') state.regionalPersonalWecomLive += 1;
      else state.regionalTeamWecomLive += 1;
      recordMax();
    },
    onClose() {
      if (kind === 'regional-personal') state.regionalPersonalWecomLive = Math.max(0, state.regionalPersonalWecomLive - 1);
      else state.regionalTeamWecomLive = Math.max(0, state.regionalTeamWecomLive - 1);
    },
    shouldFailClose: () => false,
  }) as unknown as WSClient;

  const makeProdDingStream = (): DingTalkStreamClient => ({
    config: { autoReconnect: true },
    connected: true,
    registered: true,
    registerCallbackListener() { return this; },
    socketCallBackResponse() {},
    async connect() {},
    disconnect() {},
    async disconnectAndWait() {},
  }) as unknown as DingTalkStreamClient;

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
        telegramContextId: () => 'tg-prod-ctx',
        feishuRegistration: () => unused,
      };
    },
  };

  const exposedPublicKey = options.withPublicKey === false ? undefined : windowKeys.publicKey;
  const regionalIm = createHostImRegionalProduction({
    instanceId,
    profileDir: profile,
    version: '1.2.0',
    isPackaged: false,
    outboundFetch: (input, init, check) => syntheticOutboundFetch(String(input), init, check),
    policy: {
      manifestUrl: 'https://policy.prod.test/manifest.json',
      trustedHelpUrlPrefixes: [],
      publicKeySpkiBase64: policySigning.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    },
    eventHub,
    log: { warn: msg => state.warnings.push(msg) },
    admission,
    realm: () => state.realm,
    holdGeneration,
    assertWritable,
    publicKey: () => exposedPublicKey,
    telegram: () => telegramStub as never,
    subscribeOwnerStop: ownerBoundary.onStop,
    offerPatch(base) {
      base.pair.socket = () => makeProdSocket('regional-personal');
      base.pair.stream = () => makeProdDingStream();
      base.team.transports.socket = () => makeProdSocket('regional-team');
      base.team.transports.stream = () => makeProdDingStream();
      return {};
    },
  });

  const graph = {};
  const second: Pick<BatchTwoPorts, 'credentials' | 'records' | 'publish'> = {
    credentials: disk,
    records: { busy: () => false },
    publish: event => eventHub.publish(event as never),
  };
  let activeProductionOwner: ReturnType<typeof startHostProductionOwner> | undefined;

  async function startProductionForCurrentOwner(currentOwnerId: string) {
    const attachment = regionalIm.startOwner({
      credentials: disk,
      current,
      confirmations,
    });
    const wave4Sources: Wave4OwnerSources = {
      current,
      im: { official: () => null },
      rotate: unused,
      batch: { realm: () => state.realm },
      second: second as BatchTwoPorts,
    };
    activeProductionOwner = startHostProductionOwner(await owners.beginStartup(), wave4Sources, {
      ownerId: currentOwnerId,
      accountEpoch: readOwnerStamp().ownerGeneration,
      accountRealm: state.realm,
      fallbackRegion: () => state.realm,
      startupLease: occupancy.admission,
      originalDatabase: getCurrentDbClientSnapshot()!,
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
      regional: attachment?.regional,
    });
    return attachment;
  }

  await startProductionForCurrentOwner(ownerId);

  t.after(async () => {
    state.failDesktopClose = false;
    state.wechatConfirmReady = true;
    wechatConfirmWaiter?.();
    const keepAlive = setInterval(() => {}, 100);
    try {
      for (const stop of ownerStopListeners) stop();
      await regionalIm.close();
      await activeProductionOwner?.dispose();
      await owners.retire();
    } finally {
      clearInterval(keepAlive);
    }
  });

  const wiringBase = {
    account: {
      authenticated: true,
      get realm() { return state.realm; },
    },
    get admission() { return occupancy.admission; },
    captureDocument: (req: Parameters<typeof confirmations.captureDocument>[0]) =>
      confirmations.captureDocument(req, readOwnerStamp, admittedLease),
    captureOfficialIm: () => null,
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
    readSessionOwnerStamp: readOwnerStamp,
    hostWriteRefusal: () => state.held,
    requireRegionalHandover: regionalIm.isAttachedHost,
    sessionControlAdmission: undefined,
    targetedConfirmations: confirmations,
    taskWriteAdmission: {
      readOwnerStamp,
      isOwnerBoundaryPending: () => false,
      assertWritable,
      profileHoldGeneration: holdGeneration,
    },
    telegram: telegramStub,
  };

  const pairingSources = wireWave4ImPairing(wiringBase as never, { settleMs: 20 });
  const regionalSources = wireWave4ImRegional(wiringBase as never, {
    fetch: (url, init, check) => syntheticOutboundFetch(String(url), init, check),
  }, {
    fetch: (url, init, check) => syntheticOutboundFetch(String(url), init, check),
    socket: () => makeProdSocket('regional-personal'),
    settleMs: 10,
  });
  const settingsSources = wireWave4ImSettings(wiringBase as never);
  const connectionSources = wireImConnections(wiringBase as never);

  const assemblyCtx = createHostAssemblyContext({
    admission: occupancy.admission,
    profileDir: profile,
    profile: {} as never,
    runtime: { get owner() { return readOwnerStamp().dataOwnerId; } },
    eventHub,
    assertWritable,
    localDbAdmission: wiringBase.taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
    getGhostsIpcService: () => null,
    ...pairingSources,
    ...regionalSources,
    ...settingsSources,
    ...connectionSources,
  } as never, [
    wave4ImPairingFamily,
    wave4ImRegionalFamily,
    wave4ImRegionalRegistrationFamily,
    wave4ImWindowRegistrationFamily,
    imColdSettingsFamily,
  ]);

  const route = createHostIpcRoute({
    instanceId,
    readOwnerStamp,
    entries: PROD_ENTRIES,
    assertWritable,
    bindings: {
      ...wave4ImPairingFamily.bind(assemblyCtx),
      ...wave4ImRegionalFamily.bind(assemblyCtx),
      ...wave4ImRegionalRegistrationFamily.bind(assemblyCtx),
      ...wave4ImWindowRegistrationFamily.bind(assemblyCtx),
      ...imColdSettingsFamily.bind(assemblyCtx),
    },
  });

  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events: eventHub,
    isOwnerReady: () => state.current,
    readSessionOwnerStamp: readOwnerStamp,
    ipcRoute: route,
    nativeWindowPublicKey: exposedPublicKey,
    regionalHandover: regionalIm.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => stop(), stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwnerStamp(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  const profileWritableListeners = new Set<() => void>();
  const offProdHold = profileHolds.subscribe(() => { regionalIm.hold.afterHold(); });
  const offProdGate = profileHolds.addReleaseGate(() => regionalIm.hold.mayRelease());
  const onProdWritable = () => { regionalIm.hold.afterRelease(); };
  profileWritableListeners.add(onProdWritable);
  t.after(() => {
    offProdHold();
    offProdGate();
    profileWritableListeners.delete(onProdWritable);
  });

  const holdControl = createHostProfileHoldInput({
    queue: {
      isHeldForDesktop: () => state.held,
      async releaseDesktopHold() {
        state.held = false;
        for (const listener of profileWritableListeners) listener();
        return true;
      },
    },
    hold() {
      state.held = true;
      state.generation += 1;
    },
    holds: profileHolds,
    afterHold() {},
    async mayRelease() {
      return true;
    },
  });

  const gate = createRegionalClientGate();
  let desktopTeammateLive = false;
  let desktopPersonalStartedCount = 0;
  let desktopPersonalClosedCount = 0;
  let desktopTeammateClosedCount = 0;
  const desktopTeammates = createRegionalTeammateDrain(
    () => (desktopTeammateLive ? [{ record: { id: 'desktop-tm-1' } } as never] : []),
    async () => {
      if (state.failDesktopClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      desktopTeammateLive = false;
      state.desktopTeammateLive = 0;
      desktopTeammateClosedCount += 1;
    },
  );
  const makeDesktopPersonal = (): RegionalClientPorts['personal'] => (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
    platform,
    identity: () => `desktop-${platform}`,
    async start() {
      desktopPersonalStartedCount += 1;
      if (platform === 'wecom') {
        state.desktopPersonalLive += 1;
        recordMax();
      }
    },
    async close() {
      if (state.failDesktopClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      desktopPersonalClosedCount += 1;
      if (platform === 'wecom') state.desktopPersonalLive = Math.max(0, state.desktopPersonalLive - 1);
    },
  }));
  const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
    const full: RegionalClientPorts = {
      ...ports,
      teammates: {
        ...desktopTeammates,
        async start() {
          if (options.seedDesktopLocal) {
            desktopTeammateLive = true;
            state.desktopTeammateLive = 1;
            recordMax();
          }
        },
      },
      personal: makeDesktopPersonal(),
      imStarted: () => options.seedDesktopLocal === true,
      serialize: op => op(),
      quiesce: async () => {},
    };
    if (gate.enabled()) gate.rebind(full);
    else gate.enable(full);
  };

  let currentStream: (DocumentScopedImPushStream & { instance: string; owner: ReturnType<typeof readOwnerStamp>; stop(): void }) | null = null;
  let sseBarrierResolver: (() => void) | undefined;
  const openedWechatUrls: string[] = [];
  const rawSseEvents: Array<{ type: string; channel?: string; payload?: unknown }> = [];
  const docMap = new WeakMap<object, {
    caller: { id: string; signal: AbortSignal };
    frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void };
    target: {
      contents: { isDestroyed(): boolean };
      frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void };
      pageGeneration(): number;
      watchGone(retire: () => void): () => void;
    };
  }>();

  const ipcProxy = createHostIpcProxy({
    baseUrl: url,
    token,
    instanceId,
    readOwner: () => {
      const s = readOwnerStamp();
      return { dataOwnerId: s.dataOwnerId, ownerGeneration: s.ownerGeneration, canEnterApp: Boolean(s.dataOwnerId) };
    },
    modelConnection: () => currentStream ?? undefined,
    isOwnerBoundaryPending: () => false,
    applyAuthState: () => {},
  });

  const wechatAuthDelivery = createHostWechatAuthorizationDelivery({
    owner: readOwnerStamp,
    boundaryPending: () => false,
    currentStream: () => currentStream ?? undefined,
    async openExternal(targetUrl) {
      openedWechatUrls.push(targetUrl);
    },
  });

  const coordinator = createDesktopRegionalClientCoordinator({
    gate,
    profileDir: () => profile,
    publicKey: windowKeys.publicKey,
    readOwner: () => {
      const s = readOwnerStamp();
      return { dataOwnerId: s.dataOwnerId, ownerGeneration: s.ownerGeneration, canEnterApp: Boolean(s.dataOwnerId) };
    },
    readRealm: () => state.realm,
    isOwnerBoundaryPending: () => false,
    currentStream: () => currentStream,
    captureDocument: sender => docMap.get(sender)?.caller ?? null,
    openWindow: sender => {
      const entry = docMap.get(sender);
      assert.ok(entry, 'missing Desktop window registration');
      return ipcProxy.openRegional!(entry.caller, entry.target);
    },
    isTrusted: sender => docMap.has(sender),
    frameOf: sender => docMap.get(sender)?.frame ?? null,
    wechatAuthorization: wechatAuthDelivery,
    invokeHost(channel, args, doc) {
      const entry = findHostIpcEntry(channel);
      assert.ok(entry, `missing Host IPC entry ${channel}`);
      return ipcProxy.invoke(entry, args, doc);
    },
    receiveRegionalPush: (channel, payload, ownerStamp) => ipcProxy.receiveRegional?.(channel, payload, ownerStamp) === true,
    enableHandoff,
  });

  async function connectStream() {
    const owner = readOwnerStamp();
    const streamId = randomUUID();
    const streamAbort = new AbortController();
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': instanceId,
          'x-cindy-model-connection': streamId,
          'x-cindy-host-owner': owner.dataOwnerId!,
          'x-cindy-host-owner-generation': String(owner.ownerGeneration),
        },
        signal,
      }),
      onError: ready.reject,
      onEvent(event: Record<string, unknown>) {
        rawSseEvents.push({
          type: String(event.type ?? ''),
          channel: typeof event.channel === 'string' ? event.channel : undefined,
          payload: event.payload,
        });
        if (event.type === 'barrier') {
          sseBarrierResolver?.();
          sseBarrierResolver = undefined;
          return;
        }
        if (event.type !== 'plugin_push' || typeof event.channel !== 'string') return;
        if (event.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL) {
          if (coordinator.isRemoteActive()) wechatAuthDelivery.receive(event.channel, event.payload, event.ownerStamp);
          return;
        }
        if (REGIONAL_PUSH_CHANNELS.has(event.channel)) {
          if (coordinator.isRemoteActive()) {
            if (event.channel === 'wechatBot:state-changed') wechatAuthDelivery.observeState(event.payload, event.ownerStamp);
            coordinator.receivePush(event.channel, event.payload, event.ownerStamp);
          }
        }
      },
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    const handle = {
      id: streamId,
      signal: streamAbort.signal,
      instance: instanceId,
      owner,
      stop() {
        streamAbort.abort();
        sse.stop();
        if (currentStream === handle) currentStream = null;
      },
    };
    currentStream = handle;
    t.after(() => handle.stop());
    await ready.promise;
    return handle;
  }

  await connectStream();

  function createWindow(label: string) {
    const id = `prod-doc-${label}-${randomUUID()}`;
    const docAbort = new AbortController();
    const delivered: Array<{ channel: string; payload: unknown }> = [];
    const frame = {
      isDestroyed: () => docAbort.signal.aborted,
      detached: false,
      send(channel: string, payload: unknown) {
        delivered.push({ channel, payload });
      },
    };
    const contents = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
    const caller = { id, signal: docAbort.signal };
    const target = {
      contents,
      frame,
      pageGeneration: () => 1,
      watchGone(retire: () => void) {
        docAbort.signal.addEventListener('abort', retire, { once: true });
        return () => docAbort.signal.removeEventListener('abort', retire);
      },
    };
    docMap.set(contents, { caller, frame, target });
    t.after(() => {
      docAbort.abort();
      ipcProxy.retireDocument?.(id);
    });
    return {
      id,
      contents,
      frame,
      caller,
      delivered,
      invoke<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
        return coordinator.invokeWindowCall({ sender: contents, senderFrame: frame }, channel, args, caller) as Promise<T>;
      },
      async invokeRawBypass<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry);
        return ipcProxy.invoke(entry, args, caller) as Promise<T>;
      },
      retire() {
        docAbort.abort();
        ipcProxy.retireDocument?.(id);
      },
    };
  }

  async function waitBarrier() {
    const p = new Promise<void>(resolve => { sseBarrierResolver = resolve; });
    eventHub.publish({ type: 'barrier' });
    await p;
  }

  async function switchOwner(nextOwnerId: string) {
    await regionalIm.closeOwner();
    await activeProductionOwner?.dispose();
    currentStream?.stop();
    ipcProxy.invalidate();
    configureHostOwner({ userDataDir: profile, ownerId: nextOwnerId });
    await openOwnerDb(nextOwnerId);
    coordinator.onOwnerChanged();
    await startProductionForCurrentOwner(nextOwnerId);
    await connectStream();
  }

  return {
    profile,
    state,
    gate,
    regionalIm,
    coordinator,
    holdControl,
    openedWechatUrls,
    rawSseEvents,
    wechatAuthDelivery,
    enableHandoff,
    async seedDesktopLocalWriters(win: ReturnType<typeof createWindow>) {
      const entry = docMap.get(win.contents);
      assert.ok(entry);
      const link = await ipcProxy.openRegional!(entry.caller, entry.target);
      const owner = readOwnerStamp();
      enableHandoff({
        identity: {
          dataOwnerId: owner.dataOwnerId!,
          ownerGeneration: owner.ownerGeneration,
          realm: state.realm,
          profile,
          instance: regionalDesktopId(instanceId, windowKeys.publicKey),
        },
        lifetime: { assertCurrent() {}, assertDeliveryCurrent() {} },
        control: link.control,
        proxy: coordinator.proxy,
      });
      await gate.reclaim('seed-desktop-local', 0);
    },
    createWindow,
    connectStream,
    disconnectStream() {
      currentStream?.stop();
      coordinator.onConnectionDisconnected();
    },
    waitBarrier,
    switchOwner,
    readOwnerStamp,
    confirmWechat() {
      state.wechatConfirmReady = true;
      wechatConfirmWaiter?.();
      wechatConfirmWaiter = undefined;
    },
    expireWechatQr() {
      state.wechatExpireNext = true;
      wechatConfirmWaiter?.();
      wechatConfirmWaiter = undefined;
    },
    wecomQrPollHits: (scode: string) => qrPollHits.get(scode) ?? 0,
    groupMessages,
    publishWecom: (markdown: string) => assemblyCtx.publishWecomNotification(markdown, () => {}),
    getDesktopCounters: () => ({
      personalStarted: desktopPersonalStartedCount,
      personalClosed: desktopPersonalClosedCount,
      teammateClosed: desktopTeammateClosedCount,
    }),
  };
}

test('real production factories: attached Desktop drains local writers before Host takeover, refuses unhanded-over/no-endpoint calls, and delivers WeCom 9 + WeChat 2 only to originating window', async t => {
  const noEndpoint = await createProductionFactoryFixture(t, { withPublicKey: false });
  assert.equal(noEndpoint.gate.isAttachedArmed(), true);
  assert.equal(noEndpoint.regionalIm.endpoint(), undefined);
  const noEpWin = noEndpoint.createWindow('no-ep');
  await assert.rejects(() => noEpWin.invoke('wecomBot:registration-begin'), /PRECONDITION_FAILED|PERMISSION_DENIED/);
  await assert.rejects(() => noEpWin.invoke('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]), /PRECONDITION_FAILED|PERMISSION_DENIED/);
  await assert.rejects(() => noEpWin.invoke('wechatBot:authorize'), /PRECONDITION_FAILED|PERMISSION_DENIED/);
  assert.equal(noEndpoint.state.wecomQrGenerateCalls, 0);
  assert.equal(noEndpoint.state.wechatQrCalls, 0);
  assert.equal(noEndpoint.state.hostSocketConnects, 0);
  assert.equal(noEndpoint.coordinator.isRemoteActive(), false);

  const f = await createProductionFactoryFixture(t, { withPublicKey: true, seedDesktopLocal: true });
  assert.equal(f.gate.isAttachedArmed(), true);
  assert.ok(f.regionalIm.endpoint(), 'Host production mount must expose regionalHandover endpoint');
  const winA = f.createWindow('A');
  const winB = f.createWindow('B');

  await assert.rejects(() => winA.invokeRawBypass('wecomBot:set-config', [{ botId: 'bypass-bot', secret: 'bypass-sec' }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:registration-begin'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wechatBot:authorize'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  assert.equal(f.state.wecomQrGenerateCalls, 0);
  assert.equal(f.state.wechatQrCalls, 0);
  assert.equal(f.state.hostSocketConnects, 0);

  await f.seedDesktopLocalWriters(winA);
  assert.equal(f.gate.phase(), 'local');
  assert.equal(f.state.desktopPersonalLive, 1);
  assert.equal(f.state.desktopTeammateLive, 1);

  f.state.failDesktopClose = true;
  await assert.rejects(
    () => winA.invoke('wecomBot:set-config', [{ botId: 'prod-wc-1', secret: 'prod-wc-sec-1' }]),
    /IM_TRANSPORT_CLOSE_UNCONFIRMED/,
  );
  assert.equal(f.gate.phase(), 'quarantined');
  assert.equal(f.coordinator.isRemoteActive(), false);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);
  assert.equal(f.state.hostSocketConnects, 0);
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxTeamWecom, 1);

  f.state.failDesktopClose = false;
  const saved = await winA.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'prod-wc-1', secret: 'prod-wc-sec-1' }]);
  assert.equal(saved.botId, 'prod-wc-1');
  assert.equal(f.gate.phase(), 'remote');
  assert.equal(f.coordinator.isRemoteActive(), true);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);
  assert.equal(f.state.desktopPersonalLive, 0);
  assert.equal(f.state.desktopTeammateLive, 0);
  assert.equal(f.getDesktopCounters().personalClosed, 3);
  assert.equal(f.getDesktopCounters().teammateClosed, 1);
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxTeamWecom, 1);
  assert.equal(f.state.maxWechat, 1);

  await waitUntil(() => winA.delivered.some(d => d.channel === 'wecomBot:status-changed'));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:status-changed').length, 0);

  const toggled = await winA.invoke<{ lifecycleAnnouncement: boolean }>('wecomBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(toggled.lifecycleAnnouncement, false);

  const reconnected = await winA.invoke<{ botId: string | null }>('wecomBot:reconnect', []);
  assert.equal(reconnected.botId, 'prod-wc-1');

  const statusNow = await winA.invoke<{ botId: string | null; lifecycleAnnouncement: boolean }>('wecomBot:get-status', []);
  assert.equal(statusNow.botId, 'prod-wc-1');
  assert.equal(statusNow.lifecycleAnnouncement, false);

  f.state.wecomTeamMode = 'pending';
  const regBegin = await winA.invoke<{ ok: boolean; runId: number }>('wecomBot:registration-begin', []);
  assert.equal(regBegin.ok, true);
  await assert.rejects(() => winB.invoke('wecomBot:registration-cancel', [{ runId: regBegin.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('wecomBot:registration-cancel', [{ runId: regBegin.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'wecomBot:registration-status'
      && (d.payload as { status?: string; runId?: number }).status === 'cancelled'
      && (d.payload as { runId?: number }).runId === regBegin.runId,
  ));
  await f.waitBarrier();
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:registration-status').length, 0);

  const disconnected = await winA.invoke<{ botId: string | null }>('wecomBot:disconnect', []);
  assert.equal(disconnected.botId, null);

  f.state.wecomTeamMode = 'pending';
  const teamCancel = await winA.invoke<{ ok: boolean; runId: number }>('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]);
  assert.equal(teamCancel.ok, true);
  await assert.rejects(() => winB.invoke('botImConnection:wecom-registration-cancel', [{ runId: teamCancel.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('botImConnection:wecom-registration-cancel', [{ runId: teamCancel.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'botImConnection:wecom-registration-status'
      && (d.payload as { status?: string; runId?: number }).status === 'cancelled'
      && (d.payload as { runId?: number }).runId === teamCancel.runId,
  ));
  await f.waitBarrier();
  assert.equal(winB.delivered.filter(d => d.channel === 'botImConnection:wecom-registration-status').length, 0);

  f.state.wecomTeamMode = 'success';
  const teamSuccess = await winA.invoke<{ ok: boolean; runId: number }>('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]);
  assert.equal(teamSuccess.ok, true);
  const teamSuccessScode = `sc-prod-${f.state.wecomQrSeq}`;
  const teamStatusReached = (status: string) => () => winA.delivered.some(
    d => d.channel === 'botImConnection:wecom-registration-status'
      && (d.payload as { status?: string; runId?: number }).status === status
      && (d.payload as { runId?: number }).runId === teamSuccess.runId,
  );
  await waitUntil(teamStatusReached('scanned'));
  await waitUntil(() => f.wecomQrPollHits(teamSuccessScode) >= 2);
  await waitUntil(() => listBotImConnections().some(row => row.channel === 'wecom'));
  await waitUntil(teamStatusReached('success'));
  await f.waitBarrier();
  const teamStatusesA = winA.delivered
    .filter(d => d.channel === 'botImConnection:wecom-registration-status')
    .map(d => (d.payload as { status?: string }).status);
  assert.deepEqual(teamStatusesA, ['cancelled', 'scanned', 'success']);
  assert.equal(winB.delivered.filter(d => d.channel === 'botImConnection:wecom-registration-status').length, 0);
  assert.equal(listBotImConnections().filter(row => row.channel === 'wecom').length, 1);

  const wxAuth1 = await winA.invoke<{ started: true }>('wechatBot:authorize', []);
  assert.deepEqual(wxAuth1, { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 2);
  assert.deepEqual(f.openedWechatUrls, [
    'https://ilinkai.weixin.qq.com/qr/prod-1',
    'https://ilinkai.weixin.qq.com/qr/prod-2',
  ]);
  assert.equal(winA.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);
  assert.equal(winB.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);
  await assert.rejects(() => winB.invoke('wechatBot:authorize'), /PERMISSION_DENIED/);
  await assert.rejects(() => winB.invoke('wechatBot:cancel-authorization'), /PERMISSION_DENIED/);
  const chosenDir = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'wx-prod-chosen-')));
  t.after(() => rm(chosenDir, { recursive: true, force: true }));
  await assert.rejects(() => winA.invoke('wechatBot:set-working-directory', [chosenDir]), /PERMISSION_DENIED/);
  const chosen = await f.gate.chooseDirectory(winA.contents, async () => chosenDir, () => {
    throw new Error('local Desktop WeChat directory choice must yield in remote phase');
  }) as { canceled: boolean; state?: { workingDir: string | null } };
  assert.equal(chosen.canceled, false);
  assert.equal(chosen.state?.workingDir, normalizeWorkingDirForStorage(chosenDir));

  const deliveredBeforeCancel = winA.delivered.length;
  const wxCancel = await winA.invoke<{ ok: true }>('wechatBot:cancel-authorization', []);
  assert.deepEqual(wxCancel, { ok: true });
  await waitUntil(() => winA.delivered.slice(deliveredBeforeCancel).some(
    d => d.channel === 'wechatBot:state-changed'
      && (d.payload as { phase?: string }).phase === 'disconnected',
  ));
  assert.equal(f.wechatAuthDelivery.size(), 0);

  const wxAuth2 = await winA.invoke<{ started: true }>('wechatBot:authorize', []);
  assert.deepEqual(wxAuth2, { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 3);
  f.confirmWechat();
  await waitUntil(() => f.state.regionalWechatLive === 1 && f.wechatAuthDelivery.size() === 0);
  const wxState = await winA.invoke<{ phase: string; bound: boolean }>('wechatBot:get-state', []);
  assert.equal(wxState.phase, 'connected');
  assert.equal(wxState.bound, true);
  assert.equal(f.state.maxWechat, 1);
  assert.equal(f.state.maxPersonalWecom, 1);
  assert.equal(f.state.maxTeamWecom, 1);
});

test('real production factories: WeChat re-authorization through the Host refreshes the QR and activates while the old binding keeps reconnecting', async t => {
  const f = await createProductionFactoryFixture(t, { withPublicKey: true });
  const winA = f.createWindow('A');
  assert.deepEqual(await winA.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 2);
  f.state.wechatFlakyToken = 'tok-prod-wx-2';
  f.confirmWechat();
  await waitUntil(() => f.state.regionalWechatLive === 1 && f.wechatAuthDelivery.size() === 0);
  assert.equal(f.gate.phase(), 'remote');
  await waitUntil(() => f.state.wechatFlakyRecoveries >= 2, 10_000);

  f.state.wechatConfirmReady = false;
  assert.deepEqual(await winA.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 3);
  const atQr = f.state.wechatFlakyRecoveries;
  await waitUntil(() => f.state.wechatFlakyRecoveries >= atQr + 2, 10_000);
  assert.equal(f.wechatAuthDelivery.size(), 1);
  f.expireWechatQr();
  await waitUntil(() => f.openedWechatUrls.length === 4);
  assert.deepEqual(f.openedWechatUrls.slice(2), [
    'https://ilinkai.weixin.qq.com/qr/prod-3',
    'https://ilinkai.weixin.qq.com/qr/prod-4',
  ]);
  const atRefresh = f.state.wechatFlakyRecoveries;
  await waitUntil(() => f.state.wechatFlakyRecoveries >= atRefresh + 2, 10_000);
  f.confirmWechat();
  await waitUntil(() => f.state.wechatPollTokens.has('Bearer tok-prod-wx-4') && f.wechatAuthDelivery.size() === 0);
  const state = await winA.invoke<{ phase: string; bound: boolean }>('wechatBot:get-state', []);
  assert.equal(state.phase, 'connected');
  assert.equal(state.bound, true);
  assert.equal(f.state.regionalWechatLive, 1);
  assert.equal(f.state.maxWechat, 1);
});

test('real production factories: WeChat cancel after bound re-auth, authorizing-window close, and same-window re-authorize broadcast expected state', async t => {
  const f = await createProductionFactoryFixture(t, { withPublicKey: true });
  const winA = f.createWindow('A');
  const winB = f.createWindow('B');
  await winB.invoke('wechatBot:get-state', []);

  f.state.wechatConfirmReady = false;
  assert.deepEqual(await winA.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 2);
  const beforeReauth = winA.delivered.length;
  assert.deepEqual(await winA.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 3);
  assert.equal(f.wechatAuthDelivery.size(), 1);
  assert.equal(
    winA.delivered.slice(beforeReauth).some(
      d => d.channel === 'wechatBot:state-changed'
        && (d.payload as { phase?: string }).phase === 'disconnected',
    ),
    false,
  );

  const beforeCloseB = winB.delivered.length;
  winA.retire();
  await waitUntil(() => winB.delivered.slice(beforeCloseB).some(
    d => d.channel === 'wechatBot:state-changed'
      && (d.payload as { phase?: string }).phase === 'disconnected',
  ));
  assert.equal(f.wechatAuthDelivery.size(), 0);

  const winC = f.createWindow('C');
  assert.deepEqual(await winC.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 4);
  f.confirmWechat();
  await waitUntil(() => f.state.regionalWechatLive === 1 && f.wechatAuthDelivery.size() === 0);

  f.state.wechatConfirmReady = false;
  assert.deepEqual(await winC.invoke('wechatBot:authorize', []), { started: true });
  await waitUntil(() => f.openedWechatUrls.length === 5);
  const beforeBoundCancel = winC.delivered.length;
  assert.deepEqual(await winC.invoke('wechatBot:cancel-authorization', []), { ok: true });
  await waitUntil(() => winC.delivered.slice(beforeBoundCancel).some(
    d => d.channel === 'wechatBot:state-changed'
      && (d.payload as { phase?: string }).phase === 'connected',
  ));
  assert.equal(f.wechatAuthDelivery.size(), 0);
});

test('real production factories: pure hold + auto-recovery, SSE disconnect fencing, and cross-owner switch succeed under slow fs', async t => {
  const f = await createProductionFactoryFixture(t, { withPublicKey: true, seedDesktopLocal: false });
  const slowHook = readSlowFsHook();
  const startSamples = slowHook ? slowHook.first.length : 0;
  const businessStart = performance.now();

  const winA = f.createWindow('hold-A');
  const saved1 = await winA.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'prod-hold-1', secret: 'prod-hold-sec-1' }]);
  assert.equal(saved1.botId, 'prod-hold-1');
  assert.equal(f.coordinator.activeEpoch(), 2);

  f.holdControl.holdForDesktop('desktop-coexistence');
  assert.equal(await f.regionalIm.hold.mayRelease(), true);
  assert.equal(f.state.regionalPersonalWecomLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);
  await assert.rejects(() => winA.invoke('wecomBot:set-config', [{ botId: 'during-hold', secret: 'sec' }]), /PRECONDITION_FAILED/);
  await assert.rejects(() => winA.invoke('maker:im-chat-settings:set', ['wecom', 'wrDuringHold', { members: true }, null]), /PRECONDITION_FAILED/);

  assert.equal(await f.holdControl.releaseDesktopHold(), true);
  type WecomChatList = { channel: string; connected: boolean; chats: Array<{ chatId: string }> };
  const settingsAfterHold = await winA.invoke<WecomChatList>('maker:im-chat-settings:list', ['wecom', { refresh: false, summary: false }]);
  assert.equal(settingsAfterHold.channel, 'wecom');
  assert.equal(f.coordinator.activeEpoch(), 3);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);
  assert.equal(settingsAfterHold.chats.some(chat => chat.chatId === 'wrDuringHold'), false);
  await winA.invoke('maker:im-chat-settings:set', ['wecom', 'wrAfterHold', { members: true }, null]);
  const settingsReread = await winA.invoke<WecomChatList>('maker:im-chat-settings:list', ['wecom', { refresh: false, summary: false }]);
  assert.ok(settingsReread.chats.some(chat => chat.chatId === 'wrAfterHold'));
  const afterHold = await winA.invoke<{ botId: string | null }>('wecomBot:get-status', []);
  assert.equal(afterHold.botId, 'prod-hold-1');
  assert.equal(f.coordinator.activeEpoch(), 3);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);

  const dingDuring = await winA.invoke<{ status: { kind: string } }>('dingtalkBot:get-state', []);
  assert.ok(dingDuring && typeof dingDuring.status?.kind === 'string');
  const wxDuring = await winA.invoke<{ phase: string }>('wechatBot:get-state', []);
  assert.ok(wxDuring && typeof wxDuring.phase === 'string');

  await assert.rejects(f.publishWecom('not configured'), /WECOM_GROUP_NOTIFICATIONS_DISABLED/);
  await winA.invoke('wecomGroupNotification:save-and-test', [WECOM_GROUP_WEBHOOK_URL, 'saved']);
  await f.publishWecom('while a window holds regional IM');

  f.disconnectStream();
  assert.equal(f.coordinator.isRemoteActive(), false);
  assert.equal(f.coordinator.receivePush('wecomBot:status-changed', {}, f.readOwnerStamp()), false);
  await assert.rejects(() => winA.invoke('wecomBot:set-config', [{ botId: 'disconnected-bot', secret: 'sec' }]), /PRECONDITION_FAILED/);
  await waitUntil(() => isRegionalImHandoffActive(f.profile, f.readOwnerStamp()) === false);
  await f.publishWecom('with no window attached');
  assert.deepEqual(f.groupMessages, ['saved', 'while a window holds regional IM', 'with no window attached']);

  await f.connectStream();
  const afterReconnect = await winA.invoke<{ botId: string | null }>('wecomBot:get-status', []);
  assert.equal(afterReconnect.botId, 'prod-hold-1');
  assert.equal(f.coordinator.activeEpoch(), 4);
  assert.equal(f.coordinator.isRemoteActive(), true);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);

  const handbackReceipt = await f.coordinator.handbackToDesktop(winA.contents, winA.caller);
  assert.equal(handbackReceipt.phase, 'active');
  assert.equal(handbackReceipt.holder, 'desktop');
  assert.equal(handbackReceipt.epoch, 5);
  assert.equal(f.gate.phase(), 'local');
  assert.equal(f.coordinator.isRemoteActive(), false);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);
  await assert.rejects(
    () => winA.invokeRawBypass('wecomBot:set-config', [{ botId: 'while-desktop-owns', secret: 'sec' }]),
    /IM_REGIONAL_HANDOVER_REQUIRED/,
  );

  const reTaken = await winA.invoke<{ botId: string | null }>('wecomBot:get-status', []);
  assert.equal(reTaken.botId, 'prod-hold-1');
  assert.equal(f.gate.phase(), 'remote');
  assert.equal(f.coordinator.activeEpoch(), 6);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);
  assert.equal(f.state.maxPersonalWecom, 1);

  await f.switchOwner('prod-owner-2');
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:get-status', []), /PRECONDITION_FAILED|OWNER_CHANGED|PERMISSION_DENIED/);
  const winOwner2 = f.createWindow('owner2-A');
  const owner2Status = await winOwner2.invoke<{ botId: string | null }>('wecomBot:get-status', []);
  assert.equal(owner2Status.botId, null);
  assert.equal(f.coordinator.activeEpoch(), 2);
  const owner2Saved = await winOwner2.invoke<{ botId: string | null }>('wecomBot:set-config', [{ botId: 'prod-owner2-bot', secret: 'prod-owner2-sec' }]);
  assert.equal(owner2Saved.botId, 'prod-owner2-bot');
  assert.equal(f.state.maxPersonalWecom, 1);

  const businessElapsedMs = performance.now() - businessStart;
  const receiptFiles = fs.readdirSync(f.profile).filter(name => name.startsWith('regional-im-') && name.endsWith('.receipts'));
  const safeStorageDir = path.join(f.profile, 'safe-storage');
  const safeStorageCount = fs.existsSync(safeStorageDir) ? fs.readdirSync(safeStorageDir).length : 0;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slowHook, 'expected test-slow-fs preload to be installed');
    const sampleCount = slowHook.first.length;
    t.diagnostic(
      `slow-fs prod-factory pid=${process.pid} seed=${slowHook.seed} min=${slowHook.min} max=${slowHook.max} sampleCount=${sampleCount} deltaSamples=${sampleCount - startSamples} receipts=${receiptFiles.join(',')} safeStorageFiles=${safeStorageCount} businessElapsedMs=${businessElapsedMs.toFixed(2)}`,
    );
    assert.ok(sampleCount > 0, 'expected real business fs calls under slow-fs');
    assert.ok(businessElapsedMs >= slowHook.min, `expected positive slow-fs delay >= ${slowHook.min}ms, got ${businessElapsedMs.toFixed(2)}ms`);
  }
});
