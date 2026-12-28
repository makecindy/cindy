import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  dataOwnerStorageKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import type { BotImTransportInstance } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { claimIMessageGroup, readBotImConnection, secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { cancelFeishuConnectionRegistration } from '../../../desktop/src/main/im/shared/botImFeishuRegistration.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { setTelegramGroupActivation } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotImConnectionRecord } from '../../../desktop/src/shared/botImConnection.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createCompanionImCleanup } from '../agent/companionImCleanupCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import {
  createPersonalImConnectionsRuntime, PERSONAL_IM_CONNECTION_CHANNELS, type PersonalImConnectionsOverrides,
} from '../agent/wave4/personalImConnectionsCore.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostTelegramRuntime } from '../telegram-runtime.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources, createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.js';

const family = 'wave4-im-pairing';
const entries = HOST_IPC_FAMILIES[family]!;
const fallbackEntry = entries[0]!;
const BOT_ID = 'bot_d8_active';
const INACTIVE_BOT_ID = 'bot_d8_paused';
const TELEGRAM_TOKEN = '123456:AAAAAAAAAAAAAAAAAAAAAAAA';
const DISCORD_TOKEN = 'discord.fixture.token.value';
const FEISHU_APP_ID = 'cli_d8_fixture_app';
const FEISHU_SECRET = 'feishu-fixture-secret';

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < end, check.toString());
    await setImmediate();
  }
}

interface SimulatedTransportHandle {
  readonly record: BotImConnectionRecord;
  readonly check: () => void;
  readonly resources: ReturnType<Awaited<ReturnType<typeof createHostTelegramRuntime>>['captureRegionalResources']>;
  disposed: number;
  strictDisposed: number;
  readonly disposeArgs: Array<boolean | undefined>;
  sessionsDisposed: number;
  activeWork: boolean;
  unregistered: number;
  disconnected: number;
  cleared: number;
  inited: number;
  emitStatus(status: { kind: string; appId?: string; reason?: string }): void;
}

interface TransportDriver {
  failConfigure?: string;
  failIMessageUpdate?: boolean;
  failDispose?: (handle: SimulatedTransportHandle, requireClosed?: boolean) => boolean;
  onDispose?: (handle: SimulatedTransportHandle, requireClosed?: boolean) => Promise<void> | void;
  failDisposeAllSessions?: (handle: SimulatedTransportHandle) => boolean;
  onDisposeAllSessions?: (handle: SimulatedTransportHandle) => Promise<void> | void;
  keepActiveWork?: (handle: SimulatedTransportHandle) => boolean;
  onInit?: (handle: SimulatedTransportHandle) => Promise<void> | void;
  onSaveCredentials?: () => Promise<void> | void;
  onSetConfig?: () => Promise<void> | void;
  onPostForm?: (url: string, form: URLSearchParams) => Promise<{ status: number; body: unknown }>;
  onTransportCreated?: (handle: SimulatedTransportHandle) => void;
  onGroupAuthorization?: (chatId: string) => string | null;
}

function makeSimulatedTransport(
  record: BotImConnectionRecord,
  check: () => void,
  resources: SimulatedTransportHandle['resources'],
  secrets: ReturnType<typeof createOwnerScopedImSecretStore>['secrets'],
  driver: TransportDriver,
  onCreated: (handle: SimulatedTransportHandle) => void,
): { transport: BotImTransportInstance; handle: SimulatedTransportHandle } {
  const prefix = secretKeyPrefixFor(record.id);
  const listeners = new Set<(status: { kind: string; appId?: string; reason?: string }) => void>();
  let status: { kind: string; appId?: string; reason?: string } = { kind: 'idle' };
  let ownerUserId = '', botUsername: string | null = null, botContextId = record.botContextId ?? '', iMessageOrigin = 'http://192.168.1.2:1234';
  const emit = (next: { kind: string; appId?: string; reason?: string }) => {
    status = next;
    for (const listener of [...listeners]) listener(next);
  };
  const handle: SimulatedTransportHandle = {
    record, check, resources, disposed: 0, strictDisposed: 0, disposeArgs: [], sessionsDisposed: 0, activeWork: false,
    unregistered: 0, disconnected: 0, cleared: 0, inited: 0, emitStatus: emit,
  };
  const orchestrator = {
    turnRunner: { hasActiveWork: () => handle.activeWork, disposeOneSession: async () => undefined },
    disposeAllSessions: async () => {
      await driver.onDisposeAllSessions?.(handle);
      if (driver.failDisposeAllSessions?.(handle)) throw new Error('simulated disposeAllSessions failure');
      handle.sessionsDisposed += 1;
      if (!driver.keepActiveWork?.(handle)) handle.activeWork = false;
    },
    unregister: () => { handle.unregistered += 1; },
  };
  const baseIm = {
    getStatus: () => status,
    onStatusChange: (listener: (next: { kind: string; appId?: string; reason?: string }) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    init: async () => {
      check();
      await driver.onInit?.(handle);
      check();
      handle.inited += 1;
      if (record.channel === 'telegram') {
        ownerUserId = secrets.read(`${prefix}telegram-owner-user-id`) ?? ownerUserId;
        botUsername = 'fixture_tg_bot';
        botContextId = botContextId || '123456';
        emit({ kind: 'connected', appId: botContextId });
      } else if (record.channel === 'discord') {
        ownerUserId = secrets.read(`${prefix}discord-owner-user-id`) ?? ownerUserId;
        botContextId = botContextId || '900000000000000001';
        emit({ kind: 'connected', appId: 'discord_bot_user' });
      } else if (record.channel === 'feishu') {
        ownerUserId = secrets.read(`${prefix}feishu_bot_owner_open_id`) ?? ownerUserId;
        const appId = secrets.read(`${prefix}feishu_bot_app_id`) ?? botContextId ?? FEISHU_APP_ID;
        emit({ kind: 'connected', appId });
      }
    },
    dispose: async (requireClosed?: boolean) => {
      handle.disposeArgs.push(requireClosed);
      await driver.onDispose?.(handle, requireClosed);
      if (driver.failDispose?.(handle, requireClosed)) throw new Error('simulated dispose failure');
      handle.disposed += 1;
      if (requireClosed === true) handle.strictDisposed += 1;
      status = { kind: 'idle' };
    },
    getOwnerUserId: () => ownerUserId,
    getOwnerOpenId: () => ownerUserId || null,
    getConfigState: () => ({ botUsername, ownerUserId: ownerUserId || null, status }),
    get botContextId() { return botContextId; },
    disconnect: async () => { handle.disconnected += 1; status = { kind: 'idle' }; },
    clearCredentials: async (guard?: () => void) => { guard?.(); handle.cleared += 1; status = { kind: 'idle' }; },
    listGuilds: () => [{
      id: '100000000000000001', name: 'Fixture Guild',
      channels: [{ id: '200000000000000001', name: 'general', permissions: { view: true, send: true, readHistory: true, embed: true, attachFiles: true, sendInThreads: true } }],
    }],
    health: () => ({ lastCatchUpAt: 100, lastWebhookAt: 200, uncertainInputs: 0, uncertainSends: 0 }),
    listChats: () => [{ guid: 'iMessage;+;chat-group-1', displayName: 'Team iMessage' }],
    isGroup: (guid: string) => guid.includes(';+;'),
    groupAuthorization: (chatId: string) => driver.onGroupAuthorization?.(chatId) ?? null,
    get connectedOrigin() { return iMessageOrigin; },
    setConfig: async (input: { token?: string; ownerUserId?: string }) => {
      check();
      await driver.onSetConfig?.();
      check();
      if (driver.failConfigure) {
        const failed = { kind: 'error', reason: driver.failConfigure };
        emit(failed);
        return { status: failed, saveErrorStatus: failed };
      }
      ownerUserId = input.ownerUserId ?? '42';
      botUsername = record.channel === 'telegram' ? 'fixture_tg_bot' : null;
      botContextId = record.channel === 'discord' ? '900000000000000001' : '123456';
      if (record.channel === 'telegram') {
        secrets.write(`${prefix}telegram-bot-token`, input.token ?? TELEGRAM_TOKEN);
        secrets.write(`${prefix}telegram-owner-user-id`, ownerUserId);
      } else if (record.channel === 'discord') {
        secrets.write(`${prefix}discord-bot-token`, input.token ?? DISCORD_TOKEN);
        secrets.write(`${prefix}discord-owner-user-id`, ownerUserId);
      }
      emit({ kind: 'connected', appId: record.channel === 'discord' ? 'discord_bot_user' : '123456' });
      return { status, botUsername, ownerUserId };
    },
    saveCredentials: async (input: Record<string, unknown>) => {
      check();
      await driver.onSaveCredentials?.();
      check();
      if (driver.failConfigure) {
        if (record.channel === 'feishu') return { verdict: 'error' };
        throw new Error(driver.failConfigure);
      }
      if (record.channel === 'feishu') {
        const appId = String(input.appId ?? FEISHU_APP_ID);
        ownerUserId = typeof input.ownerOpenId === 'string' ? input.ownerOpenId : 'ou_feishu_owner';
        secrets.write(`${prefix}feishu_bot_app_id`, appId);
        secrets.write(`${prefix}feishu_bot_app_secret`, String(input.appSecret ?? FEISHU_SECRET));
        secrets.write(`${prefix}feishu_bot_service`, String(input.service ?? 'feishu'));
        secrets.write(`${prefix}feishu_bot_owner_open_id`, ownerUserId);
        emit({ kind: 'connected', appId });
        return { verdict: 'connected' };
      }
      if (record.channel === 'imessage') {
        const config = {
          serverUrl: String(input.serverUrl), ownerAddress: String(input.ownerAddress),
          chatGuids: input.chatGuids as string[], listenHost: String(input.listenHost), listenPort: Number(input.listenPort),
        };
        iMessageOrigin = config.serverUrl;
        ownerUserId = config.ownerAddress;
        secrets.write(`${prefix}bluebubbles-origin`, config.serverUrl);
        secrets.write(`${prefix}bluebubbles-config`, JSON.stringify(config));
        secrets.write(`${prefix}bluebubbles-password`, String(input.password ?? 'pw'));
        emit({ kind: 'connected', appId: config.serverUrl });
        return undefined;
      }
      return { verdict: 'connected' };
    },
    updateCredentials: async (input: Record<string, unknown>, guard?: () => void) => {
      guard?.();
      check();
      if (driver.failIMessageUpdate) { status = { kind: 'idle' }; throw new Error('simulated update failure'); }
      const config = {
        serverUrl: String(input.serverUrl), ownerAddress: String(input.ownerAddress),
        chatGuids: input.chatGuids as string[], listenHost: String(input.listenHost), listenPort: Number(input.listenPort),
      };
      iMessageOrigin = config.serverUrl;
      ownerUserId = config.ownerAddress;
      secrets.write(`${prefix}bluebubbles-origin`, config.serverUrl);
      secrets.write(`${prefix}bluebubbles-config`, JSON.stringify(config));
      emit({ kind: 'connected', appId: config.serverUrl });
    },
  };
  const transport = { kind: record.channel, im: baseIm, orchestrator } as unknown as BotImTransportInstance;
  onCreated(handle);
  driver.onTransportCreated?.(handle);
  return { transport, handle };
}

async function createFixture(
  context: TestContext,
  options: {
    useProductionWiring?: boolean;
    driver?: TransportDriver;
    gatewayKey?: string | null;
    providerAuthenticated?: boolean;
    delegateRegional?: (request: unknown, channel: string) => ((payload?: unknown) => Promise<unknown>) | null;
  } = {},
) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-d8-personal-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const projectDir = normalizeWorkingDirForStorage(path.join(root, 'project-alpha'))!;
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  await fs.promises.mkdir(projectDir, { recursive: true });

  const state = {
    held: false, generation: 0, live: true, device: false,
    personalStopCount: 0, personalStartCount: 0, personalClearCount: 0, personalBusy: false,
    gatewayKey: options.gatewayKey ?? null as string | null, providerAuthenticated: options.providerAuthenticated ?? false,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);

  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());

  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const profileHolds = createProfileHoldNotifier();
  const eventHub = createEventHub();
  const publishedEvents: Array<Record<string, unknown>> = [];
  t.after(eventHub.subscribe((event: Record<string, unknown>) => { publishedEvents.push(event); }));

  const instanceId = randomUUID();
  const originalConfirmations = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(originalConfirmations.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable, heldReason: writable.reason,
    profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(originalConfirmations);

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner-a', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  const owner = getCurrentDbClientSnapshot()!;
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });

  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,status,created_at,updated_at) VALUES (?,'D8 Bot','active',1,1),(?,'Paused Bot','paused',1,1)").run(BOT_ID, INACTIVE_BOT_ID);
  opened.db.prepare("INSERT INTO sessions(id,title,source,status,working_dir,project_dir,created_at,updated_at) VALUES ('sess-project','Alpha','desktop','active',?,?,1,1)").run(projectDir, projectDir);
  opened.db.prepare("INSERT INTO hook_group_messages(provider,chat_id,chat_name,message_id,author,text,sent_at,created_at) VALUES ('telegram-personal:123456','-1001','Alpha Group','m1','User','hi',1,1)").run();

  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const ownerRoot = ownerScopedUserDataPath();
  await fs.promises.mkdir(ownerRoot, { recursive: true });
  const fingerprint = dataOwnerStorageKey('owner-a');
  const secretStore = createOwnerScopedImSecretStore({
    userDataDir: () => profile, ownerStorageKey: () => fingerprint, isAvailable: () => true, readOnlyRecovery: true,
    encrypt: value => credentials.encrypt(value), decrypt: value => credentials.decrypt(value),
  });

  const inputQueue = {
    profileHoldGeneration: () => state.generation, profileHoldReason: writable.reason,
    canSettleTurnControls: () => true, isTurnRunning: () => false, hasPendingQueuedWork: () => false,
  };
  const isCurrent = () => readSessionOwnerStamp()?.dataOwnerId === 'owner-a' && getCurrentDbClientSnapshot() === owner;
  const maker = {
    listAvailableAgents: () => ['claude-code', 'codex', 'pi'],
    getSession: () => undefined,
    getAgentAuthState: async () => ({ authenticated: state.providerAuthenticated }),
    getCapabilities: () => ({
      availableModels: [{ id: 'claude-sonnet-4-6', name: 'Sonnet', efforts: ['high'], defaultEffort: 'high' }],
      permissionModes: [{ id: 'default' }, { id: 'auto' }],
      turnPermissionPolicy: { supported: { supported: true } },
    }),
  };
  const fixtureProviders = [{
    id: 'cindy-gateway', name: 'Cindy Gateway', source: 'builtin', connected: true, agents: ['claude-code'],
    auth: { method: 'api-key', native: 'claude-code' },
    routing: { 'claude-code': { upstream: 'https://fixture.invalid', authStrategy: 'gateway-key' } },
    models: {
      'claude-code': [{
        id: 'claude-sonnet-4-6', name: 'Sonnet', group: 'claude', sortOrder: 0, contextWindow: 200_000,
        efforts: ['high'], defaultEffort: 'high', status: 'active', defaultEnabled: true, supportsUltrafastMode: false,
      }],
    },
  }];
  const unused = (): never => assert.fail('Unexpected external operation');

  const telegram = await createHostTelegramRuntime({
    profileDir: profile, ownerId: 'owner-a', ownerRoot, owner, credentials, maker, input: inputQueue, isCurrent,
    assertWritable: writable.assertWritable,
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => undefined, readPendingAgentSwitchRoute: () => undefined } },
    autoReview: { oneShot: {} }, listProviders: async () => fixtureProviders, listPluginEngineViews: () => [],
    readGatewayKey: () => state.gatewayKey, publish: eventHub.publish, createMessage: unused, sessionCreated: unused,
    fetch: async (input: string, init?: RequestInit) => {
      const method = new URL(input).pathname.split('/').at(-1);
      if (method === 'getUpdates') {
        return new Promise((_, reject) => {
          const signal = init?.signal;
          if (!signal || signal.aborted) reject(signal?.reason ?? new Error('aborted'));
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (method === 'getMe') return Response.json({ ok: true, result: { id: 777001, username: 'personal_tg_bot', is_bot: true } });
      return Response.json({ ok: true, result: method === 'getWebhookInfo' ? { url: '' } : true });
    },
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => { state.held = false; await telegram.close(); });
  await telegram.start();

  const rawCaptureRegional = telegram.captureRegionalResources.bind(telegram);
  if (!options.useProductionWiring) {
    telegram.captureRegionalResources = ((checkRound: () => void) => {
      const base = rawCaptureRegional(checkRound);
      const wrap = (identityValue: () => string | null) => ({
        identity: () => { checkRound(); return identityValue(); },
        isBusy: () => { checkRound(); return state.personalBusy; },
        stop: async () => { checkRound(); state.personalStopCount += 1; },
        start: async () => { checkRound(); state.personalStartCount += 1; },
        clear: async () => { checkRound(); state.personalClearCount += 1; },
      });
      return {
        ...base,
        personal: {
          telegram: wrap(() => '@personal_tg_bot'),
          feishu: wrap(() => secretStore.secrets.read('feishu_bot_app_id')),
          discord: wrap(() => '900000000000000099'),
        },
      };
    }) as typeof telegram.captureRegionalResources;
  }

  const liveRuntime = createLiveRuntimePorts({
    lease: () => admission, holdGeneration: () => state.generation, assertWritable: writable.assertWritable,
    device: () => null, memory: () => null, gateway: () => null, pluginRevision: () => null, protection: () => null,
  });
  liveRuntime.beginStartup()({ credentials, current: isCurrent });
  t.after(() => liveRuntime.retire());

  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: writable.assertWritable, profileHoldGeneration: inputQueue.profileHoldGeneration,
  };
  const services = {
    ...liveRuntime.ports, profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp, taskWriteAdmission,
    captureWave4: owners.capture, telegram, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } }, inputQueue, profileHolds,
    hostLog: { info() {}, warn() {}, error() {} }, ownerBoundary: { onStop: () => () => undefined }, generatedImages: { retry: unused },
    interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused }, hostAuxiliaryModels: { ipc: unused },
    agentGraph: { maker }, currentGateway: () => null, currentDeviceId: 'local',
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current: isCurrent, credentials, config: {}, appPath: profile, plugins: () => null, auxiliary: { assertDispatchAllowed: unused },
    members: { getMaker: () => null, getOrca: () => null, persistSessionFields: unused, profileHoldReason: writable.reason }, listCompanionDevices: async () => [],
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current: isCurrent, im: { official: () => null }, rotate: unused, second });
  t.after(owners.retire);

  const driver = options.driver ?? {};
  const transports: SimulatedTransportHandle[] = [];
  let customRuntime: ReturnType<typeof createPersonalImConnectionsRuntime> | undefined;
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  if (!options.useProductionWiring) {
    const overrides: PersonalImConnectionsOverrides = {
      createTransport: (record, check, resources) => makeSimulatedTransport(record, check, resources, secretStore.secrets, driver, h => { transports.push(h); }).transport,
      postForm: (url, form) => driver.onPostForm ? driver.onPostForm(url, form) : Promise.resolve({ status: 200, body: {} }),
      settleMs: 50,
    };
    const buildRuntime = () => {
      const rt = createPersonalImConnectionsRuntime({
        profileDir: profile, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
        isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable, holdGeneration: () => state.generation,
        telegram: () => telegram, credentials: authorize => liveRuntime.ports.captureOwnerCredentials('codec', authorize),
        publish: event => eventHub.publish(event), captureScope: request => owners.capture(request)?.scope ?? null,
        delegateRegional: options.delegateRegional,
        subscribeHold: listener => profileHolds.subscribe(listener), log: { info() {}, warn() {}, error() {} },
      }, overrides);
      t.after(() => rt.dispose());
      return rt;
    };
    customRuntime = buildRuntime();
    (sources as unknown as { capturePersonalImConnection: typeof customRuntime.invoke }).capturePersonalImConnection = (request, channel) => customRuntime!.invoke(request, channel);
    Object.assign(state, { replaceRuntime: () => { customRuntime = buildRuntime(); return customRuntime; } });
  }

  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(item => item.family === family), createHostAssemblyContext(sources))[family]!;
  const token = randomUUID();
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event); },
    entries, bindings, instanceId, assertWritable: writable.assertWritable,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });

  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument: (doc: string, deliver: () => boolean) => {
          const currentOwner = readSessionOwnerStamp();
          return currentOwner && register(doc, currentOwner, deliver);
        },
      });
    },
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const handle = () => route.handle(requestSignal ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
        const response = await (state.device
          ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: request.channel }, handle)
          : handle());
        if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
        const finalize = await response.prepareReply();
        return {
          ...response,
          prepareReply: async () => {
            const perturb = beforeSend;
            beforeSend = undefined;
            await perturb?.();
            return finalize;
          },
        };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function openWindow() {
    const stamp = getActiveDataOwnerPushStamp();
    const connection = randomUUID(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const post = async (name: string, body: object, targetDoc = doc) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST',
      headers: {
        ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: targetDoc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? fallbackEntry),
      },
      body: JSON.stringify({ ...body, owner: stamp }),
    });
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(streamState) { if (streamState.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const openedDoc = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    const ticket = (await openedDoc.json()).result as string;
    return {
      document: doc, ticket, rawPost: post,
      call: (name: string, args: unknown[] = [], documentTicket = ticket) => post(name, { args, documentTicket }),
      async ok<T = unknown>(name: string, args: unknown[] = []): Promise<T> {
        const res = await post(name, { args, documentTicket: ticket });
        const data = await res.json();
        assert.equal(res.status, 200, `${name} failed: ${JSON.stringify(data)}`);
        assert.equal(data.ok, true);
        return data.result as T;
      },
      async fail(name: string, args: unknown[] = [], documentTicket = ticket) {
        const res = await post(name, { args, documentTicket });
        const data = await res.json();
        assert.ok(res.status >= 400, `${name} unexpectedly succeeded: ${JSON.stringify(data)}`);
        return { status: res.status, data };
      },
      async retire() { assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200); },
    };
  }

  return {
    root, profile, ownerRoot, projectDir, state, db: opened.db, secrets: secretStore.secrets, publishedEvents,
    transports, profileHolds, customRuntime, driver, openWindow, release: occupancy.release, switchOwner,
    hold(value: boolean) { state.held = value; state.generation += 1; if (value) profileHolds.notify(); },
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abort() { const controller = new AbortController(); requestSignal = controller.signal; return () => controller.abort(); },
  };
}

test('concurrent writes serialize cleanly and hold-drain retires live transports before clean recovery', async t => {
  const f = await createFixture(t);
  const win = await f.openWindow();

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  const slowBefore = slow?.first.length ?? 0;

  const [r1, r2] = await Promise.all([
    win.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }]),
    win.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'discord', token: DISCORD_TOKEN, ownerUserId: '888' }]),
  ]);
  assert.notEqual(r1.connection.id, r2.connection.id);
  assert.equal((await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:list')).connections.length, 2);
  const updateDiscord = (allowMembers: boolean) => win.ok<{ access: { channels: Array<{ allowMembers?: true }> } }>(
    'botImConnection:set-discord-channel-access',
    [{ id: r2.connection.id, access: { channels: [{ guildId: '100000000000000001', channelId: '200000000000000001', allowMembers }] } }],
  );
  assert.equal((await updateDiscord(true)).access.channels[0]?.allowMembers, true);

  const oldTg = f.transports[0]!, oldDc = f.transports[1]!;
  f.hold(true);
  await until(() => oldTg.disposed === 1 && oldDc.disposed === 1);
  assert.throws(() => oldTg.check(), /Personal IM writer retired|IM writer changed|Held/);
  assert.throws(() => oldDc.check(), /Personal IM writer retired|IM writer changed|Held/);

  f.state.held = false;
  f.state.generation += 1;
  assert.equal((await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:list')).connections.length, 2);
  assert.throws(() => oldTg.check(), /Personal IM writer retired|IM writer changed/);
  assert.deepEqual((await updateDiscord(false)).access.channels, [{ guildId: '100000000000000001', channelId: '200000000000000001' }]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow);
    const bizSamples = slow.first.slice(slowBefore).filter(ms => ms > 0);
    assert.ok(bizSamples.length > 0, `expected positive business FS delays after fixture setup (slowBefore=${slowBefore}, total=${slow.first.length})`);
    t.diagnostic(`slow-fs seed=${slow.seed} fixture_ops=${slowBefore} biz_samples=${bizSamples.length} min_ms=${Math.min(...bizSamples)} max_ms=${Math.max(...bizSamples)} samples=${bizSamples.slice(0, 8).join(',')}`);
  }
});

test('production wiring mounts session auth, personal channels, and fail-closed boundaries over real HTTP', async t => {
  const f = await createFixture(t, { useProductionWiring: true, gatewayKey: 'gw-fixture-key', providerAuthenticated: true });
  const win = await f.openWindow();

  const tgAuth = await win.ok<{ ok: boolean; missing: string | null; providerLabel: string | null }>('telegramBot:check-session-auth');
  assert.equal(tgAuth.ok, true);
  assert.equal(tgAuth.missing, null);
  assert.equal(tgAuth.providerLabel, 'Cindy Gateway');

  f.state.gatewayKey = null;
  const dcAuth = await win.ok<{ ok: boolean; missing: string | null }>('discordBot:check-session-auth');
  assert.equal(dcAuth.ok, false);
  assert.equal(dcAuth.missing, 'gateway-key');
  f.state.gatewayKey = 'gw-fixture-key';

  const initial = await win.ok<{ channel: string; projectDir: string | null; companionBotId: string | null; projects: Array<{ dir: string }> }>(
    'imPersonalChannel:get', [{ channel: 'telegram' }],
  );
  assert.equal(initial.channel, 'telegram');
  assert.equal(initial.projectDir, null);
  assert.equal(initial.companionBotId, null);
  assert.ok(initial.projects.some(p => p.dir === f.projectDir));

  const withProject = await win.ok<{ projectDir: string | null }>('imPersonalChannel:set-project', [{ channel: 'telegram', projectDir: f.projectDir }]);
  assert.equal(withProject.projectDir, f.projectDir);
  assert.ok(f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'imPersonalChannel:changed'));
  assert.equal((await win.fail('imPersonalChannel:set-project', [{ channel: 'telegram', projectDir: path.join(f.root, 'missing-dir') }])).data.error.code, 'NOT_FOUND');

  assert.equal((await win.ok<{ companionBotId: string | null }>('imPersonalChannel:set-companion', [{ channel: 'telegram', companionBotId: BOT_ID }])).companionBotId, BOT_ID);
  assert.equal((await win.ok<{ companionBotId: string | null }>('imPersonalChannel:set-companion', [{ channel: 'telegram', companionBotId: null }])).companionBotId, null);
  assert.equal((await win.fail('imPersonalChannel:set-companion', [{ channel: 'wechat', companionBotId: BOT_ID }])).data.error.code, 'INVALID_PARAMS');

  for (const regional of ['wecom', 'dingtalk'] as const) {
    assert.equal((await win.fail('imPersonalChannel:set-companion', [{ channel: regional, companionBotId: BOT_ID }])).data.error.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal((await win.fail('imPersonalChannel:set-project', [{ channel: regional, projectDir: f.projectDir }])).data.error.code, 'UNSUPPORTED_CAPABILITY');
  }

  assert.deepEqual((await win.ok<{ connections: unknown[] }>('botImConnection:list')).connections, []);
  const pluginAdd = await win.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'plugin', pluginId: 'plug-1' }]);
  assert.equal(pluginAdd.data.error.code, 'UNSUPPORTED_CAPABILITY');
  assert.match(pluginAdd.data.error.message, /IM_PLUGIN_BINDING_UNAVAILABLE/);
  assert.equal((await win.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'wecom', wecomBotId: 'wb', secret: 'sec' }])).data.error.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal((await win.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'dingtalk', appKey: 'ak', appSecret: 'as' }])).data.error.code, 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual(await win.ok('botImConnection:feishu-registration-cancel', [null]), { ok: true });
  assert.deepEqual(await win.ok('botImConnection:feishu-registration-cancel', []), { ok: true });
});

test('teammate add, list, Discord channel access, groups, rollback, and remove preserve single-writer invariants', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();
  const ledgerFile = path.join(f.ownerRoot, 'bot-im-connections.json');

  assert.match((await win.fail('botImConnection:add', [{ botId: INACTIVE_BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }])).data.error.message, /BOT_INACTIVE/);

  driver.failConfigure = 'invalid-token';
  assert.equal((await win.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }])).data.error.code, 'PRECONDITION_FAILED');
  assert.equal((await win.ok<{ connections: unknown[] }>('botImConnection:list')).connections.length, 0);
  assert.equal(f.transports[0]!.disposed, 1);
  assert.equal(f.transports[0]!.unregistered, 1);
  driver.failConfigure = undefined;

  const addedTg = await win.ok<{ connection: { id: string; botContextId: string | null }; connections: Array<{ id: string }> }>(
    'botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }],
  );
  assert.equal(addedTg.connection.botContextId, '123456');
  assert.equal(addedTg.connections.length, 1);
  assert.ok(fs.existsSync(ledgerFile));
  assert.match((await win.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }])).data.error.message, /TOKEN_IN_USE/);

  const groups = await win.ok<{ connectionId: string; groups: Array<{ chatId: string; chatName: string | null; activation: string }> }>(
    'botImConnection:list-groups', [{ id: addedTg.connection.id }],
  );
  assert.deepEqual(groups, { connectionId: addedTg.connection.id, groups: [{ chatId: '-1001', chatName: 'Alpha Group', activation: 'mention' }] });

  const addedDiscord = await win.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'discord', token: DISCORD_TOKEN, ownerUserId: '888' }]);
  const channels = await win.ok<{ connectionId: string; online: boolean; guilds: Array<{ id: string }> }>(
    'botImConnection:list-discord-channels', [{ id: addedDiscord.connection.id }],
  );
  assert.equal(channels.online, true);
  assert.equal(channels.guilds[0]?.id, '100000000000000001');

  const updatedAccess = await win.ok<{ access: { channels: Array<{ guildId: string; channelId: string }> } }>(
    'botImConnection:set-discord-channel-access',
    [{ id: addedDiscord.connection.id, access: { channels: [{ guildId: '100000000000000001', channelId: '200000000000000001', allowMembers: true }] } }],
  );
  assert.equal(updatedAccess.access.channels.length, 1);
  assert.equal(updatedAccess.access.channels[0]?.channelId, '200000000000000001');

  const tgHandle = f.transports[1]!;
  assert.doesNotThrow(() => tgHandle.check());
  const removed = await win.ok<{ connections: Array<{ id: string }>; archivedSessionIds: string[] }>('botImConnection:remove', [{ id: addedTg.connection.id }]);
  assert.equal(removed.connections.length, 1);
  assert.deepEqual(removed.archivedSessionIds, []);
  assert.equal(tgHandle.disconnected, 1);
  assert.equal(tgHandle.disposed, 1);
  assert.equal(f.secrets.read(`${secretKeyPrefixFor(addedTg.connection.id)}telegram-bot-token`), null);
  assert.throws(() => tgHandle.check(), /IM_RETIRED/);
});

test('iMessage config updates held listeners, rolls back failed updates, and recovers retired listeners', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();

  const added = await win.ok<{ connection: { id: string; health?: { lastWebhookAt: number | null } } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'imessage', serverUrl: 'http://192.168.1.2:1234', password: 'secret-password',
    ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550100'], listenHost: '127.0.0.1', listenPort: 4321,
  }]);
  assert.equal(added.connection.health?.lastWebhookAt, 200);
  assert.equal((await win.ok<{ groups: Array<{ chatId: string }> }>('botImConnection:list-groups', [{ id: added.connection.id }])).groups[0]?.chatId, 'iMessage;+;chat-group-1');

  const updated = await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:update-imessage-config', [{
    id: added.connection.id,
    config: { serverUrl: 'http://192.168.1.3:1234', ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550101'], listenHost: '127.0.0.1', listenPort: 4322 },
  }]);
  assert.equal(updated.connections.length, 1);

  driver.failIMessageUpdate = true;
  assert.match((await win.fail('botImConnection:update-imessage-config', [{
    id: added.connection.id,
    config: { serverUrl: 'http://192.168.1.4:1234', ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550102'], listenHost: '127.0.0.1', listenPort: 4323 },
  }])).data.error.message, /BLUEBUBBLES_UPDATE_FAILED/);
  assert.equal(f.transports[0]!.inited, 1);
  driver.failIMessageUpdate = false;

  await f.customRuntime!.retire();
  const recovered = await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:update-imessage-config', [{
    id: added.connection.id,
    config: { serverUrl: 'http://192.168.1.5:1234', ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550103'], listenHost: '127.0.0.1', listenPort: 4324 },
  }]);
  assert.equal(recovered.connections.length, 1);
  assert.equal(f.transports.length, 2);
  assert.equal(f.transports[1]!.inited, 1);
});

for (const change of ['choosing who replies on a personal bot', 'saving iMessage settings'] as const) {
  test('deleting a companion while ' + change + ' never waits forever for that change', async t => {
    const f = await createFixture(t);
    const win = await f.openWindow();
    const config = { serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550100'],
      listenHost: '127.0.0.1', listenPort: 4321 };
    const { connection } = await win.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'imessage', password: 'secret-password', ...config }]);
    const cleanup = createCompanionImCleanup({ profileDir: f.profile, ownerId: () => 'unused', ownerRoot: () => f.ownerRoot,
      credentials: { encrypt: value => value, decrypt: value => value }, archiveLanes: async () => [], purgeSecrets() {}, log: { warn() {} } });
    let changing!: Promise<Response>;
    await withBotProfileLocks([BOT_ID], async () => {
      changing = change === 'saving iMessage settings'
        ? win.call('botImConnection:update-imessage-config', [{ id: connection.id, config: { ...config, listenPort: 4322 } }])
        : win.call('imPersonalChannel:set-companion', [{ channel: 'telegram', companionBotId: BOT_ID }]);
      // real-wait: give the settings change time to reach the lock this delete is holding
      await new Promise(resolve => setTimeout(resolve, 500));
      await Promise.race([cleanup.cleanupForBot(BOT_ID, () => {}),
        // real-wait: a blocked delete must fail here instead of hanging the whole file
        new Promise((_, reject) => { setTimeout(reject, 5_000, new Error('the delete is stuck behind the settings change')).unref(); })]);
      assert.equal(readBotImConnection(connection.id), null);
    });
    const response = await changing;
    if (change === 'saving iMessage settings') assert.match(JSON.stringify(await response.json()), /CONNECTION_NOT_FOUND/);
    else assert.equal(response.status, 200, 'the companion still exists here, so the choice is saved after the cleanup');
    assert.equal(readBotImConnection(connection.id), null);
  });
}

test('iMessage connections recover their held listener and config updates after session retirement', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();

  const added = await win.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'imessage', serverUrl: 'http://192.168.1.2:1234', password: 'secret-password',
    ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550100'], listenHost: '127.0.0.1', listenPort: 4321,
  }]);
  assert.equal(f.transports.length, 1);

  await f.customRuntime!.retire();
  assert.equal(f.transports[0]!.disposed, 1);
  (f.state as unknown as { replaceRuntime(): unknown }).replaceRuntime();

  const groups = await win.ok<{ connectionId: string; groups: Array<{ chatId: string }> }>('botImConnection:list-groups', [{ id: added.connection.id }]);
  assert.equal(groups.groups[0]?.chatId, 'iMessage;+;chat-group-1');
  assert.equal(f.transports.length, 2);
  assert.equal(f.transports[1]!.inited, 1);

  const updated = await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:update-imessage-config', [{
    id: added.connection.id,
    config: { serverUrl: 'http://192.168.1.3:1234', ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550101'], listenHost: '127.0.0.1', listenPort: 4322 },
  }]);
  assert.equal(updated.connections.length, 1);
  assert.equal(f.transports.length, 2);
});

test('group activation commits only through the live session, reads back the stored mode, refuses a writer lost before commit, and recovers after hold', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();
  const ledgerFile = path.join(f.ownerRoot, 'bot-im-connections.json');
  type Groups = { connectionId: string; groups: Array<{ chatId: string; chatName: string | null; activation: string }> };
  const set = 'botImConnection:set-group-activation';

  const tg = (await win.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }])).connection.id;
  const pushes = () => f.publishedEvents.filter(event => event.type === 'plugin_push' && event.channel === 'botImConnection:changed').length;
  const pushed = pushes();
  assert.deepEqual(await win.ok<Groups>(set, [{ id: tg, chatId: '-1001', mode: 'always' }]),
    { connectionId: tg, groups: [{ chatId: '-1001', chatName: 'Alpha Group', activation: 'always' }] });
  assert.deepEqual(readBotImConnection(tg)?.groupActivation, { '-1001': 'always' });
  assert.equal(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).connections[tg].groupActivation['-1001'], 'always');
  assert.ok(pushes() > pushed);
  assert.equal((await win.ok<Groups>('botImConnection:list-groups', [{ id: tg }])).groups[0]?.activation, 'always');
  assert.equal((await win.ok<Groups>(set, [{ id: tg, chatId: '-1001', mode: 'mention' }])).groups[0]?.activation, 'mention');
  assert.equal(readBotImConnection(tg)?.groupActivation?.['-1001'], undefined);

  assert.equal((await win.fail(set, [{ id: '000000000001', chatId: '-1001', mode: 'always' }])).data.error.code, 'NOT_FOUND');
  assert.equal((await win.fail(set, [{ id: tg, chatId: 'general', mode: 'always' }])).data.error.code, 'INVALID_PARAMS');
  assert.equal((await win.fail(set, [{ id: 'bad', chatId: '-1001', mode: 'always' }])).data.error.code, 'INVALID_PARAMS');

  const im = (await win.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'imessage', serverUrl: 'http://192.168.1.2:1234', password: 'secret-password',
    ownerAddress: 'owner@example.com', chatGuids: ['iMessage;-;+15550100'], listenHost: '127.0.0.1', listenPort: 4321,
  }])).connection.id;
  const chat = 'iMessage;+;chat-group-1', grant = 'a'.repeat(64);
  await claimIMessageGroup(im, chat, BOT_ID, `${grant}.${im}.mention`, 'always', grant, () => undefined, () => undefined);
  const claimed = readBotImConnection(im)!.iMessageGroupRoutes![chat]!;
  driver.onGroupAuthorization = chatId => (chatId === chat ? grant : null);
  assert.deepEqual(await win.ok<Groups>(set, [{ id: im, chatId: chat, mode: 'mention' }]),
    { connectionId: im, groups: [{ chatId: chat, chatName: 'Team iMessage', activation: 'mention' }] });
  const routed = readBotImConnection(im)!;
  assert.equal(routed.iMessageGroupRoutes![chat]!.replyMode, 'mention');
  assert.notEqual(routed.iMessageGroupRoutes![chat]!.revision, claimed.revision);
  assert.equal(routed.groupActivation?.[chat], undefined);

  const before = fs.readFileSync(ledgerFile);
  const locked = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const holder = withCrossProcessLock(`${ledgerFile}.lock`, { label: 'fixture-holder', waitMs: 5_000 }, async () => {
    locked.resolve();
    await unlock.promise;
  });
  await locked.promise;
  driver.onGroupAuthorization = () => { reached.resolve(); return grant; };
  const pending = win.fail(set, [{ id: im, chatId: chat, mode: 'always' }]);
  await reached.promise;
  f.hold(true);
  unlock.resolve();
  await holder;
  assert.equal((await pending).data.error.code, 'PRECONDITION_FAILED');
  assert.deepEqual(fs.readFileSync(ledgerFile), before);
  assert.equal(readBotImConnection(im)!.iMessageGroupRoutes![chat]!.replyMode, 'mention');

  f.state.held = false;
  f.state.generation += 1;
  const recovered = await win.ok<Groups>(set, [{ id: im, chatId: chat, mode: 'always' }]);
  assert.equal(recovered.groups[0]?.activation, 'always');
  assert.equal(readBotImConnection(im)!.iMessageGroupRoutes![chat]!.replyMode, 'always');
  assert.equal(f.transports.length, 4);
  assert.deepEqual(f.transports.slice(2).map(handle => handle.record.channel).sort(), ['imessage', 'telegram']);
  assert.ok(f.transports.slice(2).every(handle => handle.inited === 1));
});

test('personal bot adoption carries activation, rolls back on failure, and separates post-commit delivery from writes', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();

  assert.ok(f.secrets.write('telegram-bot-token', TELEGRAM_TOKEN));
  assert.ok(f.secrets.write('telegram-owner-user-id', '42'));
  setTelegramGroupActivation('-77', 'always');
  await win.ok('imPersonalChannel:set-project', [{ channel: 'telegram', projectDir: f.projectDir }]);
  assert.equal((await win.fail('botImConnection:adopt', [{ botId: BOT_ID, channel: 'wecom' }])).data.error.code, 'UNSUPPORTED_CAPABILITY');

  driver.failConfigure = 'connect-error';
  assert.equal((await win.fail('botImConnection:adopt', [{ botId: BOT_ID, channel: 'telegram' }])).data.error.code, 'PRECONDITION_FAILED');
  assert.equal(f.state.personalStopCount, 1);
  assert.equal(f.state.personalStartCount, 1);
  assert.equal(f.secrets.read('telegram-bot-token'), TELEGRAM_TOKEN);
  assert.equal((await win.ok<{ connections: unknown[] }>('botImConnection:list')).connections.length, 0);
  driver.failConfigure = undefined;

  const adopted = await win.ok<{ connection: { id: string; groupActivation?: Record<string, string> } }>(
    'botImConnection:adopt', [{ botId: BOT_ID, channel: 'telegram' }],
  );
  assert.deepEqual(adopted.connection.groupActivation, { '-77': 'always' });
  assert.equal(f.secrets.read('telegram-bot-token'), null);
  assert.equal(f.state.personalClearCount, 1);
  assert.equal((await win.ok<{ projectDir: string | null }>('imPersonalChannel:get', [{ channel: 'telegram' }])).projectDir, null);

  assert.ok(f.secrets.write('feishu_bot_app_id', FEISHU_APP_ID));
  assert.ok(f.secrets.write('feishu_bot_app_secret', FEISHU_SECRET));
  f.beforeReply(() => { f.state.held = true; f.state.generation += 1; });
  assert.ok((await win.ok<{ connection: { id: string } }>('botImConnection:adopt', [{ botId: BOT_ID, channel: 'feishu' }])).connection.id);
  assert.equal(f.state.held, true);
  assert.throws(() => f.transports.at(-1)!.check(), /IM writer changed/);
});

test('Feishu registration separates post-commit delivery from long-lived callback write authority and rolls back cancel', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const winA = await f.openWindow(), winB = await f.openWindow();
  let pollCount = 0;
  let pollGate: PromiseWithResolvers<{ status: number; body: unknown }> | null = null;
  driver.onPostForm = async (_url, form) => {
    if (form.get('action') === 'begin') {
      return { status: 200, body: { device_code: 'dev-1', user_code: 'CODE-1', verification_uri_complete: 'https://open.feishu.cn/verify', expire_in: 60, interval: 0.01 } };
    }
    pollCount += 1;
    if (pollCount === 1) return { status: 200, body: { error: 'authorization_pending' } };
    if (pollGate) return pollGate.promise;
    return { status: 200, body: { client_id: FEISHU_APP_ID, client_secret: FEISHU_SECRET, user_info: { open_id: 'ou_reg_owner', tenant_brand: 'feishu' } } };
  };

  const began = await winA.ok<{ ok: boolean; runId: number; userCode: string }>('botImConnection:feishu-registration-begin', [{ botId: BOT_ID, service: 'feishu' }]);
  assert.equal(began.ok, true);
  assert.equal(began.userCode, 'CODE-1');
  assert.equal(cancelFeishuConnectionRegistration(began.runId, { owner: 'other-owner', lease: {} }), false);

  await until(() => f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'botImConnection:feishu-registration-status'
    && (e.payload as { status?: string; runId?: number })?.status === 'success' && (e.payload as { runId?: number })?.runId === began.runId));
  assert.ok(f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'botImConnection:feishu-registration-status' && (e.payload as { status?: string })?.status === 'pending'));
  assert.ok(f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'botImConnection:changed'));

  const feishuHandle = f.transports.at(-1)!;
  await winA.retire();
  assert.doesNotThrow(() => feishuHandle.check());
  await setImmediate();
  assert.doesNotThrow(() => feishuHandle.check());
  feishuHandle.emitStatus({ kind: 'connected', appId: FEISHU_APP_ID });

  f.hold(true);
  assert.throws(() => feishuHandle.check(), /Personal IM writer retired|IM writer changed|Held/);
  f.state.held = false;
  f.state.generation += 1;
  assert.throws(() => feishuHandle.check(), /Personal IM writer retired|IM writer changed/);
  await winB.ok('botImConnection:remove', [{ id: feishuHandle.record.id }]);

  const savePause = Promise.withResolvers<void>(), saveEntered = Promise.withResolvers<void>();
  driver.onSaveCredentials = async () => { saveEntered.resolve(); await savePause.promise; };
  pollCount = 1;
  pollGate = Promise.withResolvers();
  const beganCancel = await winB.ok<{ ok: boolean; runId: number }>('botImConnection:feishu-registration-begin', [{ botId: BOT_ID, service: 'feishu' }]);
  pollGate.resolve({ status: 200, body: { client_id: 'cli_cancel_mid', client_secret: 'sec-cancel', user_info: { open_id: 'ou_c', tenant_brand: 'feishu' } } });
  await saveEntered.promise;
  await winB.ok('botImConnection:feishu-registration-cancel', [{ runId: beganCancel.runId }]);
  savePause.resolve();
  driver.onSaveCredentials = undefined;
  const cancelledId = f.transports.at(-1)!.record.id;
  const connectionsFile = path.join(f.ownerRoot, 'bot-im-connections.json');
  await until(() => f.transports.at(-1)!.disposed === 1 && (!fs.existsSync(connectionsFile) || !fs.readFileSync(connectionsFile, 'utf8').includes(cancelledId)));
  assert.equal((await winB.ok<{ connections: unknown[] }>('botImConnection:list')).connections.length, 0);
  assert.equal(f.secrets.read(`${secretKeyPrefixFor(cancelledId)}feishu_bot_app_id`), null);

  pollCount = 1;
  pollGate = Promise.withResolvers();
  const holdAtCommit = await winB.ok<{ ok: boolean; runId: number }>('botImConnection:feishu-registration-begin', [{ botId: BOT_ID, service: 'feishu' }]);
  const transportCountBefore = f.transports.length;
  const origRename = fs.renameSync;
  let bumped = false;
  const renameSpy = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof origRename>) => {
    origRename(...args);
    if (!bumped && String(args[1]).endsWith('bot-im-connections.json') && fs.readFileSync(String(args[1]), 'utf8').includes('cli_hold_commit')) {
      bumped = true;
      f.state.held = true;
      f.state.generation += 1;
    }
  });
  pollGate.resolve({ status: 200, body: { client_id: 'cli_hold_commit', client_secret: 'sec-hold', user_info: { open_id: 'ou_h', tenant_brand: 'feishu' } } });
  await until(() => f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'botImConnection:feishu-registration-status'
    && (e.payload as { status?: string; runId?: number })?.status === 'success' && (e.payload as { runId?: number })?.runId === holdAtCommit.runId));
  renameSpy.mock.restore();
  assert.equal(bumped, true);
  assert.equal(f.transports.length, transportCountBefore + 1);
  assert.throws(() => f.transports.at(-1)!.check(), /IM writer changed|Held/);

  f.state.held = false;
  f.state.generation += 1;
  const winC = await f.openWindow();
  pollCount = 1;
  pollGate = Promise.withResolvers();
  const closedDocRun = await winC.ok<{ ok: boolean; runId: number }>('botImConnection:feishu-registration-begin', [{ botId: BOT_ID, service: 'feishu' }]);
  await winC.retire();
  pollGate.resolve({ status: 200, body: { client_id: 'cli_closed_doc', client_secret: 'sec-closed', user_info: { open_id: 'ou_closed', tenant_brand: 'feishu' } } });
  await setImmediate();
  await setImmediate();
  assert.equal(f.publishedEvents.some(e => e.type === 'plugin_push' && e.channel === 'botImConnection:feishu-registration-status'
    && (e.payload as { status?: string; runId?: number })?.status === 'success' && (e.payload as { runId?: number })?.runId === closedDocRun.runId), false);

  const winD = await f.openWindow();
  pollCount = 1;
  pollGate = Promise.withResolvers();
  const ownerSwitchRun = await winD.ok<{ ok: boolean; runId: number }>('botImConnection:feishu-registration-begin', [{ botId: BOT_ID, service: 'feishu' }]);
  let switched = false;
  const switchSpy = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof origRename>) => {
    origRename(...args);
    if (!switched && String(args[1]).endsWith('bot-im-connections.json') && fs.readFileSync(String(args[1]), 'utf8').includes('cli_owner_switch')) {
      switched = true;
      f.switchOwner('owner-b');
    }
  });
  const eventsBeforeSwitch = f.publishedEvents.length;
  pollGate.resolve({ status: 200, body: { client_id: 'cli_owner_switch', client_secret: 'sec-switch', user_info: { open_id: 'ou_sw', tenant_brand: 'feishu' } } });
  await until(() => switched && f.transports.at(-1)!.disposed === 1);
  switchSpy.mock.restore();
  assert.equal(f.publishedEvents.slice(eventsBeforeSwitch).some(
    e => e.type === 'plugin_push' && ((e.channel === 'botImConnection:feishu-registration-status' && (e.payload as { status?: string; runId?: number })?.status === 'success' && (e.payload as { runId?: number })?.runId === ownerSwitchRun.runId) || e.channel === 'botImConnection:changed'),
  ), false);
  assert.throws(() => f.transports.at(-1)!.check(), /Personal IM owner changed|Personal IM writer retired|Original Host runtime unavailable/);
  assert.equal(f.transports.at(-1)!.disposed, 1);
});

test('all 16 D8 channels enforce native document lifetime, Device Link denial, and held-profile write refusal', async t => {
  const f = await createFixture(t);
  const first = await f.openWindow(), second = await f.openWindow();
  const validArgs: Record<(typeof PERSONAL_IM_CONNECTION_CHANNELS)[number], unknown[]> = {
    'botImConnection:add': [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }],
    'botImConnection:adopt': [{ botId: BOT_ID, channel: 'telegram' }],
    'botImConnection:feishu-registration-begin': [{ botId: BOT_ID, service: 'feishu' }],
    'botImConnection:feishu-registration-cancel': [null],
    'botImConnection:list': [],
    'botImConnection:list-discord-channels': [{ id: '000000000001' }],
    'botImConnection:list-groups': [{ id: '000000000001' }],
    'botImConnection:remove': [{ id: '000000000001' }],
    'botImConnection:set-discord-channel-access': [{ id: '000000000001', access: { channels: [] } }],
    'botImConnection:set-group-activation': [{ id: '000000000001', chatId: '-1001', mode: 'always' }],
    'botImConnection:update-imessage-config': [{
      id: '000000000001',
      config: { serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'a@example.com', chatGuids: ['iMessage;-;+15550100'], listenHost: '127.0.0.1', listenPort: 4321 },
    }],
    'discordBot:check-session-auth': [],
    'imPersonalChannel:get': [{ channel: 'telegram' }],
    'imPersonalChannel:set-companion': [{ channel: 'telegram', companionBotId: BOT_ID }],
    'imPersonalChannel:set-project': [{ channel: 'telegram', projectDir: f.projectDir }],
    'telegramBot:check-session-auth': [],
  };

  for (const channel of PERSONAL_IM_CONNECTION_CHANNELS) {
    assert.equal((await first.rawPost(channel, { args: validArgs[channel] })).status, 403, channel);
    assert.ok((await second.call(channel, validArgs[channel], first.ticket)).status >= 400, channel);
  }
  f.state.device = true;
  for (const channel of PERSONAL_IM_CONNECTION_CHANNELS) {
    assert.ok((await first.call(channel, validArgs[channel])).status >= 400, channel);
  }
  f.state.device = false;

  f.hold(true);
  assert.equal((await first.fail('imPersonalChannel:set-project', [{ channel: 'telegram', projectDir: f.projectDir }])).data.error.code, 'PRECONDITION_FAILED');
  assert.equal((await first.fail('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }])).data.error.code, 'PRECONDITION_FAILED');
  f.state.held = false;
  f.state.generation += 1;
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return'] as const) {
  test('D8 personal IM refuses final reply after losing ' + mode, async t => {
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
    await page.fail('imPersonalChannel:set-project', [{ channel: 'telegram', projectDir: sub.projectDir }]);
    assert.equal(reached, true, mode);
  });
}

test('cold recovery deduplicates across two same-account windows, preserves Discord readback, and blocks takeover on dispose failure', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  t.after(() => { driver.failDispose = undefined; });
  const winA = await f.openWindow(), winB = await f.openWindow();

  const [r1, r2] = await Promise.all([
    winA.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }]),
    winA.ok<{ connection: { id: string } }>('botImConnection:add', [{ botId: BOT_ID, channel: 'discord', token: DISCORD_TOKEN, ownerUserId: '888' }]),
  ]);
  const oldTg = f.transports[0]!, oldDc = f.transports[1]!;

  driver.failDispose = handle => handle.record.id === r2.connection.id;
  f.hold(true);
  await until(() => oldTg.disposed === 1);
  assert.equal(oldDc.disposed, 0);
  assert.throws(() => oldTg.check(), /Personal IM writer retired|IM writer changed|Held/);
  assert.throws(() => oldDc.check(), /Personal IM writer retired|IM writer changed|Held/);

  f.state.held = false;
  f.state.generation += 1;
  const blockedAccess = await winA.fail('botImConnection:set-discord-channel-access', [{
    id: r2.connection.id,
    access: { channels: [{ guildId: '100000000000000001', channelId: '200000000000000001', allowMembers: true }] },
  }]);
  assert.match(blockedAccess.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.transports.length, 2);
  assert.throws(() => oldDc.check(), /Personal IM writer retired|IM writer changed/);

  driver.failDispose = undefined;
  const [setRes, channelsRes, listRes] = await Promise.all([
    winA.ok<{ access: { channels: Array<{ guildId: string; channelId: string; allowMembers?: true }> } }>(
      'botImConnection:set-discord-channel-access',
      [{ id: r2.connection.id, access: { channels: [{ guildId: '100000000000000001', channelId: '200000000000000001', allowMembers: true }] } }],
    ),
    winB.ok<{ connectionId: string; online: boolean; guilds: Array<{ id: string }> }>('botImConnection:list-discord-channels', [{ id: r2.connection.id }]),
    winB.ok<{ connections: Array<{ id: string }> }>('botImConnection:list'),
  ]);
  assert.equal(oldDc.disposed, 1);
  assert.equal(oldDc.unregistered, 1);
  assert.equal(f.transports.length, 4);
  assert.equal(f.transports[2]!.inited, 1);
  assert.equal(f.transports[3]!.inited, 1);
  assert.equal(setRes.access.channels[0]?.allowMembers, true);
  assert.equal(channelsRes.online, true);
  assert.equal(listRes.connections.length, 2);
  assert.throws(() => oldTg.check(), /Personal IM writer retired|IM writer changed/);
  assert.throws(() => oldDc.check(), /Personal IM writer retired|IM writer changed/);

  const readback = await winB.ok<{ online: boolean; access: { channels: Array<{ allowMembers?: true }> } }>(
    'botImConnection:list-discord-channels', [{ id: r2.connection.id }],
  );
  assert.equal(readback.online, true);
  assert.equal(readback.access.channels[0]?.allowMembers, true);
  assert.equal(f.transports.length, 4);

  await f.customRuntime!.retire();
  (f.state as unknown as { replaceRuntime(): unknown }).replaceRuntime();
  const [coldA, coldB] = await Promise.all([
    winA.ok<{ online: boolean; access: { channels: Array<{ allowMembers?: true }> } }>('botImConnection:list-discord-channels', [{ id: r2.connection.id }]),
    winB.ok<{ connections: Array<{ id: string }> }>('botImConnection:list'),
  ]);
  assert.equal(coldA.online, true);
  assert.equal(coldA.access.channels[0]?.allowMembers, true);
  assert.equal(coldB.connections.length, 2);
  assert.equal(f.transports.length, 6);
  assert.equal(f.transports[4]!.inited, 1);
  assert.equal(f.transports[5]!.inited, 1);
});

for (const interruption of ['owner-switch', 'runtime-close'] as const) {
  test('concurrent recovery aborts cleanly during ' + interruption + ' without leaking transports', async t => {
    const driver: TransportDriver = {};
    const f = await createFixture(t, { driver });
    const winA = await f.openWindow(), winB = await f.openWindow();
    const added = await winA.ok<{ connection: { id: string } }>(
      'botImConnection:add', [{ botId: BOT_ID, channel: 'discord', token: DISCORD_TOKEN, ownerUserId: '888' }],
    );
    f.hold(true);
    await until(() => f.transports[0]!.disposed === 1);
    f.state.held = false;
    f.state.generation += 1;

    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    driver.onInit = async () => { entered.resolve(); await resume.promise; };
    const reqA = winA.fail('botImConnection:set-discord-channel-access', [{
      id: added.connection.id,
      access: { channels: [{ guildId: '100000000000000001', channelId: '200000000000000001', allowMembers: true }] },
    }]);
    const reqB = winB.fail('botImConnection:list-discord-channels', [{ id: added.connection.id }]);
    await entered.promise;
    const recoveringHandle = f.transports[1]!;

    let closing: Promise<void> | undefined;
    if (interruption === 'owner-switch') f.switchOwner('owner-b');
    else closing = f.customRuntime!.dispose();
    resume.resolve();
    const [resA, resB] = await Promise.all([reqA, reqB]);
    await closing;
    assert.ok(resA.status >= 400);
    assert.ok(resB.status >= 400);
    await until(() => recoveringHandle.disposed === 1);
    assert.throws(() => recoveringHandle.check(), /Personal IM owner changed|Personal IM writer retired|IM_RETIRED/);
    assert.equal(f.transports.length, 2);
  });
}

for (const revoke of ['hold', 'switch'] as const) {
  test('committed captureRegionalResources media and files use account generation after window close and fail on ' + revoke, async t => {
    const f = await createFixture(t);
    const winA = await f.openWindow();
    await winA.ok('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }]);
    const handle = f.transports[0]!;

    await winA.retire();
    await setImmediate();
    const media = handle.resources.media(handle.check);
    assert.equal(await media.getCachedImage('telegram', 'missing-after-close'), null);
    const files = handle.resources.files(handle.check);
    const staged = await files.stage({ integration: 'telegram', buffer: Buffer.from('ok'), fileName: 'after-close.txt' });
    assert.ok(fs.existsSync(staged.absPath));
    await staged.discard();

    if (revoke === 'hold') f.hold(true);
    else f.switchOwner('owner-b');
    await until(() => handle.disposed === 1);
    const revokedRe = /Account changed|Regional IM runtime retired|Personal IM writer retired|IM writer changed|Held|Personal IM owner changed/;
    await assert.rejects(() => media.getCachedImage('telegram', 'after-revoke'), revokedRe);
    await assert.rejects(
      () => files.stage({ integration: 'telegram', buffer: Buffer.from('no'), fileName: 'after-revoke.txt' }),
      revokedRe,
    );
    assert.throws(() => handle.resources.media(handle.check), revokedRe);
    assert.throws(() => handle.resources.files(handle.check), revokedRe);
  });
}

test('regional teammate delegation drains local transports and avoids parallel listeners', async t => {
  let regionalActive = false;
  const delegatedCalls: string[] = [];
  const f = await createFixture(t, {
    delegateRegional: (_request, channel) => regionalActive
      ? async () => { delegatedCalls.push(channel); return { connections: [] }; }
      : null,
  });
  const win = await f.openWindow();
  await win.ok('botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }]);
  const localTg = f.transports[0]!;
  assert.equal(f.transports.length, 1);

  regionalActive = true;
  const list = await win.ok<{ connections: unknown[] }>('botImConnection:list');
  assert.deepEqual(list, { connections: [] });
  assert.deepEqual(delegatedCalls, ['botImConnection:list']);
  assert.equal(localTg.disposed, 1);
  assert.throws(() => localTg.check(), /Personal IM owner changed|Personal IM writer retired|IM_RETIRED/);
  assert.equal(f.transports.length, 1);
});

test('strict dispose(true) and phased orchestrator session drain block takeover on failure, delay, and re-entrancy', async t => {
  const driver: TransportDriver = {};
  let regionalActive = false;
  const delegated: string[] = [];
  const f = await createFixture(t, {
    driver,
    delegateRegional: (_request, channel) => regionalActive
      ? async () => { delegated.push(channel); return { connections: [] }; }
      : null,
  });
  t.after(() => {
    driver.failDispose = undefined;
    driver.onDispose = undefined;
    driver.failDisposeAllSessions = undefined;
    driver.onDisposeAllSessions = undefined;
    driver.keepActiveWork = undefined;
  });
  const win = await f.openWindow();

  driver.failConfigure = 'connect-error';
  await win.fail('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  const rolledBack = f.transports[0]!;
  assert.deepEqual(rolledBack.disposeArgs, [true]);
  assert.equal(rolledBack.strictDisposed, 1);
  assert.equal(rolledBack.sessionsDisposed, 1);
  assert.equal(rolledBack.unregistered, 1);
  driver.failConfigure = undefined;

  const added = await win.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  const first = f.transports[1]!;
  first.activeWork = true;

  const disposeEntered = Promise.withResolvers<void>(), disposeRelease = Promise.withResolvers<void>();
  t.after(() => disposeRelease.resolve());
  let reentrantError: unknown;
  driver.onDispose = async (handle, requireClosed) => {
    if (handle !== first) return;
    assert.equal(requireClosed, true);
    try { await f.customRuntime!.retire(); } catch (error) { reentrantError = error; }
    disposeEntered.resolve();
    await disposeRelease.promise;
  };
  driver.failDisposeAllSessions = handle => handle === first;

  f.hold(true);
  await disposeEntered.promise;
  assert.match(String(reentrantError), /IM_TRANSPORT_CLOSE_REENTRANT/);

  f.state.held = false;
  f.state.generation += 1;
  const recoveringWhileDelayed = win.fail('botImConnection:list');
  await setImmediate();
  assert.equal(f.transports.length, 2);

  first.emitStatus({ kind: 'connected', appId: 'late-app-id' });
  disposeRelease.resolve();
  const failedSessionDrain = await recoveringWhileDelayed;
  assert.match(failedSessionDrain.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(first.strictDisposed, 1);
  assert.equal(first.unregistered, 1);
  assert.equal(first.sessionsDisposed, 0);
  assert.equal(f.transports.length, 2);

  driver.onDispose = undefined;
  driver.failDisposeAllSessions = undefined;
  driver.keepActiveWork = handle => handle === first;
  const stillActive = await win.fail('botImConnection:list');
  assert.match(stillActive.data.error.message, /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(first.strictDisposed, 1);
  assert.equal(first.unregistered, 1);
  assert.equal(f.transports.length, 2);

  driver.keepActiveWork = undefined;
  const recovered = await win.ok<{ connections: Array<{ id: string }> }>('botImConnection:list');
  assert.equal(recovered.connections.length, 1);
  assert.equal(recovered.connections[0]?.id, added.connection.id);
  assert.equal(first.strictDisposed, 1);
  assert.equal(first.unregistered, 1);
  assert.ok(first.sessionsDisposed >= 1);
  assert.equal(first.activeWork, false);
  assert.equal(f.transports.length, 3);
  const second = f.transports[2]!;
  assert.equal(second.inited, 1);

  await win.retire();
  const winB = await f.openWindow();
  assert.equal((await winB.ok<{ connections: Array<{ id: string }> }>('botImConnection:list')).connections.length, 1);
  assert.equal(f.transports.length, 3);

  second.activeWork = true;
  let reentrantDrainError: unknown;
  const drainEntered = Promise.withResolvers<void>(), drainRelease = Promise.withResolvers<void>();
  t.after(() => drainRelease.resolve());
  driver.onDisposeAllSessions = async handle => {
    if (handle !== second) return;
    try { await f.customRuntime!.retire(); } catch (error) { reentrantDrainError = error; }
    drainEntered.resolve();
    await drainRelease.promise;
  };
  regionalActive = true;
  const regionalCall = winB.ok<{ connections: unknown[] }>('botImConnection:list');
  await drainEntered.promise;
  assert.match(String(reentrantDrainError), /IM_TRANSPORT_CLOSE_REENTRANT/);
  assert.deepEqual(delegated, []);
  assert.equal(second.strictDisposed, 1);
  assert.equal(second.unregistered, 1);
  const dupRetire = f.customRuntime!.retire();
  drainRelease.resolve();
  assert.deepEqual(await regionalCall, { connections: [] });
  await dupRetire;
  await f.customRuntime!.retire();
  assert.deepEqual(delegated, ['botImConnection:list']);
  assert.equal(second.strictDisposed, 1);
  assert.equal(second.unregistered, 1);
  assert.equal(second.sessionsDisposed, 1);
  assert.equal(second.activeWork, false);
  assert.equal(f.transports.length, 3);
});

test('retiring the requesting document after removal commits must close the exact listener', async t => {
  const driver: TransportDriver = {};
  const f = await createFixture(t, { driver });
  const win = await f.openWindow();
  const survivor = await f.openWindow();
  const added = await win.ok<{ connection: { id: string } }>(
    'botImConnection:add', [{ botId: BOT_ID, channel: 'telegram', token: TELEGRAM_TOKEN, ownerUserId: '42' }],
  );
  const handle = f.transports[0]!;
  const { readBotImConnection } = await import('../../../desktop/src/main/im/shared/botImConnectionStore.js');
  const id = added.connection.id;
  assert.ok(readBotImConnection(id));
  let didRetire = false;
  let removedAtDrain = false;
  driver.onDisposeAllSessions = async current => {
    if (current !== handle || didRetire) return;
    removedAtDrain = readBotImConnection(id) === null;
    await win.retire();
    didRetire = true;
  };
  const result = await win.call('botImConnection:remove', [{ id }]);
  await result.text();
  driver.onDisposeAllSessions = undefined;
  assert.ok(didRetire && removedAtDrain);
  assert.ok(result.status >= 400);
  assert.equal(readBotImConnection(id), null);
  const list = await survivor.ok<{ connections: Array<{ id: string }> }>('botImConnection:list');
  assert.equal(list.connections.some(item => item.id === id), false);
  assert.deepEqual({ strictDisposed: handle.strictDisposed, unregistered: handle.unregistered },
    { strictDisposed: 1, unregistered: 1 });
  assert.throws(() => handle.check());
});
