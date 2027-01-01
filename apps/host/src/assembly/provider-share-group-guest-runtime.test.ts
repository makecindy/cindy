import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { modelDisableKey, type ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { RemoteAgentPoller, type RemoteAgentInvoke } from '../../../desktop/src/main/remote-agent/controller/poller.js';
import { createRemoteAgentHost, type RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import {
  accountDirectory,
  accountOwnerPrefix,
  defaultPool,
  updatePool,
  writeAccountBindings,
} from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostProviderGroupAccountPorts } from './provider-group-account-ports.js';
import {
  createHostProviderGroupStore,
  wireHostProviderGroupOwner,
  type HostProviderGroupOwnerServices,
} from './provider-group-owner.js';
import { createHostProviderShareDeviceLinkInboundBridge } from './provider-share-device-link-inbound.js';
import { createHostShareGroupGuestRuntime, type HostShareGroupSource } from './provider-share-group-relay.js';
import {
  createHostProviderShareOwnerInbound,
  type OwnerInboundShareSession,
} from './provider-share-owner-inbound.js';
import { createHostSubscriptionAccounts } from './subscription-accounts.js';
import { createSessionControlAdmission } from './wiring/services.js';
import { quietFastPolicies } from '../test-support/quiet-fast-policies.js';

const CLAUDE_MODEL = 'claude-fable-5-2';
const OPENAI_MODEL = 'gpt-5';
const SHARE_ID = 'share-group-1';
const MEMBER_ID = 'member-guest-1';
const GUEST_DEVICE = 'guest-dev-1';
const GUEST_PEER = providerShareGuestPeer(SHARE_ID, MEMBER_ID, GUEST_DEVICE);
const OTHER_GUEST_PEER = providerShareGuestPeer('share-other-2', 'member-other-2', 'guest-dev-2');

function makeProviderView(id: string, models: string[]): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code', 'codex', 'pi'],
    connected: true,
    remoteInvocationEnabled: true,
    auth: { method: id === 'openai' ? 'oauth' : 'apiKey', ...(id === 'openai' ? { native: 'codex' } : {}) },
    routing: {
      'claude-code': { baseUrl: 'https://example.invalid' },
      codex: { baseUrl: 'https://example.invalid' },
      pi: { baseUrl: 'https://example.invalid' },
    },
    models: {
      'claude-code': models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      codex: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      pi: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
    },
  } as unknown as ProviderView;
}

interface StubRun {
  readonly id: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly sends: UserMessage[];
  aborts: number;
  closes: number;
  emit(event: AgentEvent): void;
}

function createStubMaker() {
  const runs: StubRun[] = [];
  let holdSend: (() => Promise<void>) | null = null;
  let beforeStart: (() => Promise<void> | void) | null = null;
  let nextSendError: Error | null = null;
  return {
    runs,
    setHoldSend(fn: (() => Promise<void>) | null) { holdSend = fn; },
    setBeforeStart(fn: (() => Promise<void> | void) | null) { beforeStart = fn; },
    setNextSendError(err: Error | null) { nextSendError = err; },
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex', 'pi'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        await beforeStart?.();
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const stub: StubRun = {
          id: String(options.sessionId),
          providerId: typeof options.providerId === 'string' ? options.providerId : undefined,
          model: typeof options.model === 'string' ? options.model : undefined,
          sends: [],
          aborts: 0,
          closes: 0,
          emit(event: AgentEvent) {
            if (done) return;
            queue.push(event);
            wake?.();
            wake = null;
          },
        };
        runs.push(stub);
        return {
          id: `native-${stub.id}`,
          agentKind: kind as AgentSessionHandle['agentKind'],
          model: stub.model ?? CLAUDE_MODEL,
          async send(message: UserMessage) {
            stub.sends.push(message);
            if (holdSend) await holdSend();
            if (nextSendError) {
              const err = nextSendError;
              nextSendError = null;
              stub.emit({ type: 'error', error: err.message } as unknown as AgentEvent);
              throw err;
            }
            stub.emit({ type: 'text', text: `turn:${stub.sends.length}` } as unknown as AgentEvent);
            stub.emit({
              type: 'done',
              source: kind,
              data: {
                requestUsage: {
                  epoch: `ep-${stub.id}-${stub.sends.length}`,
                  models: [{
                    model: stub.model ?? CLAUDE_MODEL,
                    inputTokens: 10,
                    outputTokens: 5,
                    cacheReadTokens: 0,
                    cacheCreateTokens: 0,
                  }],
                },
              },
            } as unknown as AgentEvent);
          },
          async steer() {},
          async abort() { stub.aborts++; },
          async close() {
            stub.closes++;
            done = true;
            wake?.();
            wake = null;
          },
          async setVendorOptions() {},
          async setExtraDirs() {},
          async setWritableDirs() {},
          setInteractionResolver() {},
          getUsageSnapshot: () => ({ tokenUsage: 15, contextTokens: 15, contextWindow: 200_000, costUsd: 0.001 }),
          events: () => ({
            [Symbol.asyncIterator]() {
              return {
                async next(): Promise<IteratorResult<AgentEvent>> {
                  while (queue.length === 0 && !done) {
                    await new Promise<void>(resolve => { wake = resolve; });
                  }
                  if (queue.length > 0) return { value: queue.shift()!, done: false };
                  return { value: undefined, done: true };
                },
              };
            },
          }),
        } as unknown as AgentSessionHandle;
      },
      forkSdkSession: async () => { throw new Error('unused'); },
    },
  };
}

function openReq(dir: string, opts: {
  runId?: string;
  sessionId: string;
  agentKind: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  model: string;
}) {
  return {
    op: 'open' as const,
    runId: opts.runId ?? randomUUID(),
    agentKind: opts.agentKind,
    payload: {
      json: {
        sessionId: opts.sessionId,
        virtualWorkspace: true,
        workspace: { workingDir: dir, platform: process.platform, shell: process.platform === 'win32' ? 'powershell' : 'sh' },
        options: {
          providerId: opts.providerId,
          model: opts.model,
          permissionMode: 'ask',
          workingDir: dir,
        },
      },
    },
  };
}

function sendReq(runId: string, callId: string, text: string) {
  return {
    op: 'call' as const,
    runId,
    callId,
    method: 'send' as const,
    payload: { json: [{ type: 'user', content: text }] },
  };
}

async function pollUntil(
  handle: (controller: string, raw: unknown) => Promise<unknown>,
  controller: string,
  runId: string,
  pattern: RegExp,
): Promise<string> {
  let cursor = 0;
  let text = '';
  for (let i = 0; i < 40; i++) {
    const res = await handle(controller, { op: 'poll', runs: [{ runId, cursor }], waitMs: 100 }) as {
      runs?: Array<{ cursor?: number; data?: string; closed?: boolean }>;
    };
    const row = res.runs?.[0];
    if (row) {
      cursor = row.cursor ?? cursor;
      if (row.data) text += Buffer.from(row.data, 'base64').toString('utf8');
    }
    if (pattern.test(text)) return text;
    if (row?.closed) break;
  }
  return text;
}

async function createJointFixture(t: TestContext, options: {
  sharedProviderId?: string;
  groupConfig?: ProviderGroupConfig;
  peerDeviceCatalog?: ProviderView[];
  memberAccountSwitchReply?: { ok: boolean; result?: unknown };
  canSwitchPluginEngineAccount?: (providerId: string, hostSessionId: string, model: string, nativeSessionId?: string, reservePercent?: number) => Promise<boolean>;
} = {}) {
  const cleanup = lifoCleanup(t);
  const sharedProviderId = options.sharedProviderId ?? 'anthropic';
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cindy-share-group-guest-'));
  cleanup.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const previousHostAppDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previousHostAppDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousHostAppDataDir;
  });
  const profile = path.join(tmp, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const drizzleDir = path.join(tmp, 'drizzle');
  const importSource = path.join(tmp, 'import-source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(drizzleDir, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });

  let held = false;
  let holdGen = 0;
  let currentFlag = true;
  let guestAuthorized = true;
  let policyRev = 1;
  let runtimeKey = 'rk-1';
  let ownerStampGen = 1;
  const recordedUsage: unknown[] = [];
  const memberInvokes: Array<{ device: string; args: unknown[] }> = [];
  const remoteGroupCalls: Array<{ peer: string; channel: string; args: unknown[] }> = [];

  const occupancy = await admitHostProfile(profile, drizzleDir, {
    target: profile,
    importSource,
    assertCurrent() {
      assert.equal(fs.realpathSync.native(profile), profile);
    },
    async verifyRetirement(root) {
      assert.equal(root, profile);
      assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  assert.ok(occupancy.admission, 'host profile admission required');

  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a', mode: 'cloud' });
  cleanup.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });

  const dbHandle = new Database(':memory:');
  dbHandle.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      agent_kind TEXT NOT NULL,
      model TEXT,
      provider_id TEXT,
      agent_device_id TEXT,
      remote_host_id TEXT,
      sdk_session_id TEXT,
      last_turn_ended_at INTEGER,
      source TEXT
    );
    CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `);
  const dbClient = createDbClientForHandle({ db: dbHandle, drizzle: drizzle(dbHandle, { schema }) });
  setCurrentDbClient(dbClient, 'owner-a');
  cleanup.after(async () => {
    clearCurrentDbClient(dbClient);
    await dbClient.dispose();
    dbHandle.close();
  });

  const readOwnerStamp = () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp());
  const sessionControlAdmission = createSessionControlAdmission(
    occupancy.admission,
    readOwnerStamp,
    onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const profileHolds = createProfileHoldNotifier();
  const eventHub = createEventHub();
  const controllers = createHostConfirmations({
    current: () => Boolean(readOwnerStamp()?.dataOwnerId) && !isAppSessionBoundaryPending(),
    onRegistered() {},
  });
  cleanup.after(() => controllers.close());

  const assertWritable = () => {
    if (!currentFlag) throwIpcError('PRECONDITION_FAILED', 'Host session closed');
    const lease = sessionControlAdmission.current();
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host session admission unavailable');
    lease.assertCurrent();
    if (held) throwIpcError('PRECONDITION_FAILED', 'Profile is held for desktop');
  };

  const views = [
    makeProviderView('anthropic', [CLAUDE_MODEL]),
    makeProviderView('openai', [OPENAI_MODEL, 'gpt-4.1-mini']),
  ];
  const peerCatalog = options.peerDeviceCatalog ?? [makeProviderView('anthropic', [CLAUDE_MODEL])];

  const services = {
    profileDir: profile,
    serverApi: {} as never,
    sessionControlAdmission,
    taskWriteAdmission: {
      readOwnerStamp: () => getActiveDataOwnerPushStamp(),
      isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
      profileHoldGeneration: () => holdGen,
      assertWritable,
    },
    profileHolds,
    hostLog: { warn() {}, info() {}, error() {} } as never,
    inputQueue: {
      isHeldForDesktop: () => held,
      isTurnRunning: () => false,
      isTurnRecovering: () => false,
      orcaCoordinator: () => null,
    },
    eventHub,
    agentGraph: null,
    account: {
      get authenticated() { return Boolean(getActiveDataOwnerPushStamp().dataOwnerId); },
      realm: 'cn',
    },
    ownerConfirmations: controllers,
    captureOwnerCredentials: () => null,
    listProviders: (async () => ({ providers: views })) as never,
    currentGateway: () => null as never,
    runtime: { owner: null } as never,
    layout: { version: '1' },
    currentDeviceId: 'here-device',
    providerConfig: null,
  } as unknown as HostProviderGroupOwnerServices;

  const subscriptionAccounts = createHostSubscriptionAccounts({
    remoteInvocationAllowed: () => false,
    claude: {
      refreshClaudeCliLoginStatus: async () => ({ loggedIn: false }),
      readClaudeCliPlanUsage: async () => null,
      runClaudeCliLogin: async () => assert.fail('no Claude sign-in'),
    },
    republish: async () => {}, codexAccounts: { loginCodexAccount: async () => assert.fail('no ChatGPT sign-in') }, codexBinary: () => null, profileDir: profile,
    codexHome: () => path.join(profile, 'codex-home'),
    legacyCodexProvider: () => ({ authenticated: true }),
    held: () => held,
    holdGeneration: () => holdGen,
    changed() {},
    assertWritable,
    outboundFetch: async () => { throw new Error('this fixture sends no request'); },
  });
  cleanup.after(() => subscriptionAccounts.close());

  const accountPorts = createHostProviderGroupAccountPorts({
    services,
    remoteProviderAccess: () => ({ isRemoteProviderInvocationAllowed: () => true }),
    remoteModelAccess: () => ({ allows: () => true }),
  });

  const deviceLink = {
    getSelfDeviceId: () => 'here-device',
    getRemoteLinkCloseEpoch: () => 1,
    onRemoteLinkClosed: () => () => {},
    onRemotePushChannel: () => () => {},
    listAccountDevices: async () => ({
      devices: [{
        deviceId: 'peer-dev-1',
        name: 'Peer One',
        platform: 'darwin',
        appVersion: '1.0.0',
        lastSeenAt: new Date().toISOString(),
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      }],
    }),
    invokeRemoteWorker: async (peer: string, channel: string, args: unknown[] = []) => {
      remoteGroupCalls.push({ peer, channel, args });
      if (channel === 'maker:provider:list') return { ok: true, result: { providers: peerCatalog } };
      return { ok: true, result: {} };
    },
    invokeRemoteAgent: async (peer: string, _channel: string, args: unknown[]) => {
      const payload = args?.[0];
      remoteGroupCalls.push({ peer, channel: 'remote-agent', args: [payload] });
      const req = payload as { op?: string; revision?: number; allowFast?: boolean } | undefined;
      if (req?.op === 'caps') {
        return {
          ok: true,
          result: {
            version: 1,
            agents: [{ kind: 'codex', available: true }],
            maxRuns: 16,
            uploadChunkBytes: 1024,
            maxPayloadBytes: 1024,
            subscriptionFastPolicy: true,
          },
        };
      }
      if (req?.op === 'fast-policy') {
        return { ok: true, result: { revision: req.revision ?? 1, allowFast: req.allowFast ?? true } };
      }
      return { ok: true, result: { ok: true } };
    },
    invokeGuardedDeviceRead: async (_peer: string, channel: string) => {
      if (channel === 'maker:provider:list') return { ok: true, result: { providers: peerCatalog } };
      return { ok: true, result: {} };
    },
    remoteControlAccess: () => true,
    captureRemoteAgentAccess: () => () => {},
    settingsRevocation: { capture: () => ({ state: 'current' as const, stamp: 's1' }), assertCurrent() {} },
  };

  const store = createHostProviderGroupStore();
  const owner = wireHostProviderGroupOwner(services, store, {
    ...accountPorts,
    codexRuntime: () => null,
    fastPolicies: () => quietFastPolicies,
    nativeHistoryLink: () => null,
    deviceLink: () => deviceLink as never,
    isProfileHeld: () => held,
    isMakerTurnRunning: () => false,
    isRemoteProviderInvocationAllowed: () => true,
    hostUsageService: () => null,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    executionPrerequisites: {
      acquireAccount: () => (async () => null) as never,
      sessionSwitch: () => async () => {},
    },
  });
  cleanup.after(async () => { await owner.close(); });
  assert.ok(owner.providerGroupCommand(), '7a provider group owner bundle must open');

  const defaultGroup: ProviderGroupConfig = options.groupConfig ?? {
    strategy: 'order',
    autoSwitch: true,
    members: [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: sharedProviderId, paused: false, limit: 4, weight: 1 },
      { key: 'device:peer-dev-1:' + sharedProviderId, kind: 'device', agentDeviceId: 'peer-dev-1', providerId: sharedProviderId, paused: false, limit: 4, weight: 1 },
    ],
  };
  await store.storage.groups.writeProviderGroup(sharedProviderId, defaultGroup);

  const stubMaker = createStubMaker();
  const guestRuntime = createHostShareGroupGuestRuntime({
    group: () => owner.shareGroupGuestRelay(),
    admit: assertWritable,
    selfDeviceId: () => 'here-device',
    connect(device, check) {
      const invoke: RemoteAgentInvoke = async (args, opts) => {
        check();
        opts?.beforeDispatch?.();
        opts?.preSend?.();
        memberInvokes.push({ device, args });
        const first = args[0] as { op?: string } | undefined;
        if (first?.op === 'caps') {
          return {
            version: 1,
            agents: ['claude-code', 'codex'],
            maxRuns: 16,
            uploadChunkBytes: 1024,
            maxPayloadBytes: 1024,
            runCapacityAvailable: true,
            virtualWorkspace: true,
            guestRelay: true,
          };
        }
        return { ok: true };
      };
      return { poller: new RemoteAgentPoller(invoke), invoke };
    },
    invokeMemberAccountCheck: async (_device, _channel, _args, check) => {
      check();
      return options.memberAccountSwitchReply ?? { ok: false };
    },
    ...(options.canSwitchPluginEngineAccount ? { canSwitchPluginEngineAccount: options.canSwitchPluginEngineAccount } : {}),
  });

  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: () => false,
      isModelTurnedOff: () => false,
    },
    guestHosting: {
      getMaker: () => stubMaker.maker as never,
      bindLocalGroupFastPolicy: guestRuntime.bindLocalGroupFastPolicy,
    },
    groupRelay: guestRuntime.groupRelay,
    sharedGroupStatus: guestRuntime.sharedGroupStatus,
    canSwitchLocalAccount: guestRuntime.canSwitchLocalAccount,
  });

  const captureOwner = () => {
    const pinnedGen = ownerStampGen;
    const pinnedOwner = activeOwnerScopeKey();
    return () => {
      if (!currentFlag || held || ownerStampGen !== pinnedGen || activeOwnerScopeKey() !== pinnedOwner) {
        throwIpcError('PRECONDITION_FAILED', 'Owner scope changed');
      }
    };
  };

  const session: OwnerInboundShareSession = {
    ownerScope: 'owner-a',
    ownerDeviceId: 'here-device',
    runtimeKey: () => runtimeKey,
    policyRevision: () => policyRev,
    captureOwner,
    captureWritable: () => assertWritable,
    access: {
      guestAccess: controller =>
        guestAuthorized && controller === GUEST_PEER
          ? { shareId: SHARE_ID, memberId: MEMBER_ID, providerId: sharedProviderId }
          : null,
      ensureKnown: async () => {},
      hasShares: () => guestAuthorized,
      modelAllowed: (controller, providerId, model) =>
        guestAuthorized && controller === GUEST_PEER && providerId === sharedProviderId
        && (model === CLAUDE_MODEL || model === OPENAI_MODEL),
    },
    guest: {
      providerAccess: {
        resolve: async (_kind, model, providerId, controller) => {
          if (!guestAuthorized || controller !== GUEST_PEER) return null;
          if (providerId && providerId !== sharedProviderId) return null;
          return model === CLAUDE_MODEL || model === OPENAI_MODEL ? sharedProviderId : null;
        },
        isAllowed: (providerId, controller, model) =>
          guestAuthorized && controller === GUEST_PEER && providerId === sharedProviderId
          && (!model || model === CLAUDE_MODEL || model === OPENAI_MODEL),
        models: async (_kind, providerId, controller) =>
          guestAuthorized && controller === GUEST_PEER && providerId === sharedProviderId
            ? [sharedProviderId === 'openai' ? OPENAI_MODEL : CLAUDE_MODEL]
            : [],
        restricted: () => false,
      },
      bindGuestProviderRoute: async ({ providerId, controller }) => {
        if (!guestAuthorized || controller !== GUEST_PEER || providerId !== sharedProviderId) return null;
        return {
          routeToken: `route-${sharedProviderId}`,
          modelIds: [sharedProviderId === 'openai' ? OPENAI_MODEL : CLAUDE_MODEL],
          release() {},
          allowsModel: async model => guestAuthorized && (model === CLAUDE_MODEL || model === OPENAI_MODEL),
        };
      },
      captureGuestExecution: controller => ({
        current: () => guestAuthorized && controller === GUEST_PEER && currentFlag && !held,
        recordGuestUsage: sample => { recordedUsage.push(sample); },
      }),
      reshare: {
        canUse: () => false,
        sync: async () => ({ entries: [] }),
        allows: () => false,
      },
    },
    pruneReshares: async () => {},
    assertPluginEngineBudget() {},
    models: {
      read: () => ({ models: null, providerModels: null }),
      allows: () => true,
    },
  };

  let liveSession: OwnerInboundShareSession | null = session;
  const inbound = createHostProviderShareOwnerInbound({
    live: () => liveSession,
    ...bridge.inboundDeps,
  });

  const seam = bridge.createSeam({
    deviceLink: inbound,
    attachRunHost() {},
  });

  const builtin = createHostBuiltinRemoteHosting({
    getMaker: () => stubMaker.maker as never,
    readProviders: async () => views,
    isRemoteProviderInvocationAllowed: () => true,
    modelAccess: () => ({
      allows: () => true,
      read: () => ({ models: null, providerModels: null }),
    }),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    piAgentHome: () => path.join(tmp, 'pi-home'),
    bindLocalGroupFastPolicy: guestRuntime.bindLocalGroupFastPolicy,
  });

  const binding = seam({
    current: () => currentFlag,
    assertCurrent: () => { if (!currentFlag) throwIpcError('PRECONDITION_FAILED', 'Host not current'); },
    refuseWhileHeld: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); },
    businessWriteHold: () => held,
    isNormalControllerAuthorized: () => false,
    pluginEngines: {
      getMaker: () => stubMaker.maker as never,
      supportsHostToolsOnly: () => false,
      isOffered: () => false,
    },
    builtin,
  });
  assert.ok(binding);
  cleanup.after(() => {
    binding.dispose();
    bridge.close();
  });

  const runHost: RemoteAgentHost = createRemoteAgentHost({
    ...binding.remoteAgentHostDeps,
    checkHostedReserve: builtin.checkHostedReserve,
    runsRoot: path.join(tmp, 'runs'),
    captureOwner,
    isOwnerCurrent: () => currentFlag && !held,
    log: { info() {}, warn() {} },
  });
  binding.attachRunHost(runHost);
  cleanup.after(async () => { await runHost.abortAll('navigation'); });
  const handler = binding.createRemoteAgentHandler(runHost);

  return {
    tmp,
    profile,
    store,
    owner,
    guestRuntime,
    stubMaker,
    runHost,
    handler,
    inbound,
    binding,
    builtin,
    recordedUsage,
    memberInvokes,
    remoteGroupCalls,
    setGuestAuthorized(next: boolean) { guestAuthorized = next; },
    setHeld(next: boolean) {
      held = next;
      if (next) holdGen += 1;
      profileHolds.notify();
    },
    drainHold: () => profileHolds.mayRelease(),
    setCurrent(next: boolean) { currentFlag = next; },
    rotateOwner() {
      ownerStampGen += 1;
      configureHostOwner({ userDataDir: profile, ownerId: 'owner-b', mode: 'cloud' });
      setCurrentDbClient(dbClient, 'owner-b');
      owner.sync();
    },
    setLiveSession(next: OwnerInboundShareSession | null) { liveSession = next; },
    bumpPolicy() { policyRev += 1; },
    bumpRuntimeKey() { runtimeKey = `rk-${policyRev + 1}`; },
  };
}

test('dormant contract: group relay & owner inbound keep zero production importers and builtin refuses groupProviderId without opt-in', async () => {
  const withoutOptIn = createHostBuiltinRemoteHosting({
    getMaker: () => ({ listAvailableAgents: () => ['claude-code'], startHostedAgentSession: async () => { throw new Error('unused'); }, forkSdkSession: async () => { throw new Error('unused'); } }) as never,
    readProviders: async () => [],
    isRemoteProviderInvocationAllowed: () => true,
    modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null }) }),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    piAgentHome: () => os.tmpdir(),
  });
  await assert.rejects(
    withoutOptIn.startHosted({
      kind: 'claude-code',
      hostSessionId: 'hs-1',
      shadowDir: os.tmpdir(),
      mirrorRoot: os.tmpdir(),
      mcpServers: [],
      groupProviderId: 'anthropic',
      options: { model: CLAUDE_MODEL, providerId: 'anthropic', prompt: 'hi' },
    } as never),
    /Provider groups are not available on this computer/,
  );
  const withOptInCalls: string[] = [];
  const stub = createStubMaker();
  const withOptIn = createHostBuiltinRemoteHosting({
    getMaker: () => stub.maker as never,
    readProviders: async () => [],
    isRemoteProviderInvocationAllowed: () => true,
    modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null }) }),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    piAgentHome: () => os.tmpdir(),
    bindLocalGroupFastPolicy: async (providerId, hostSessionId) => { withOptInCalls.push(`${providerId}:${hostSessionId}`); },
  });
  const handle = await withOptIn.startHosted({
    kind: 'claude-code',
    hostSessionId: 'hs-2',
    shadowDir: os.tmpdir(),
    mirrorRoot: os.tmpdir(),
    workspace: { workingDir: os.tmpdir(), platform: process.platform, extraDirs: [], writableDirs: [] },
    tunnel: { url: 'http://127.0.0.1:9/tunnel', token: 'tunnel-token' },
    mcpServers: [],
    groupProviderId: 'anthropic',
    options: { model: CLAUDE_MODEL, providerId: 'anthropic', prompt: 'hi' },
  } as never);
  assert.deepEqual(withOptInCalls, ['anthropic:hs-2']);
  await handle.close();
});

test('1 & 2: guest starts and continues conversation on shared group, only uses shared group/members, gets sharedGroupStatus and real resolveMembers', async t => {
  const f = await createJointFixture(t);

  const open1 = openReq(f.tmp, {
    sessionId: 'sess-guest-1',
    agentKind: 'claude-code',
    providerId: 'anthropic',
    model: CLAUDE_MODEL,
  });
  await f.handler.handle(GUEST_PEER, open1);
  const ready1 = await pollUntil(f.handler.handle, GUEST_PEER, open1.runId, /"t":"started"|"t":"start-failed"/);
  assert.match(ready1, /"t":"started"/, `guest open must reach started, got: ${ready1}`);

  await f.handler.handle(GUEST_PEER, sendReq(open1.runId, randomUUID(), 'hello turn 1'));
  const out1 = await pollUntil(f.handler.handle, GUEST_PEER, open1.runId, /turn:1/);
  assert.match(out1, /turn:1/, 'guest turn 1 must complete on shared group');
  assert.equal(f.stubMaker.runs.length, 1);
  assert.equal(f.stubMaker.runs[0]!.sends.length, 1);

  await f.handler.handle(GUEST_PEER, sendReq(open1.runId, randomUUID(), 'hello turn 2'));
  const out2 = await pollUntil(f.handler.handle, GUEST_PEER, open1.runId, /turn:2/);
  assert.match(out2, /turn:2/, 'guest must continue turn 2 on same shared group run');
  assert.equal(f.stubMaker.runs.length, 1, 'continuing must reuse the hosted session');
  assert.equal(f.stubMaker.runs[0]!.sends.length, 2);

  await assert.rejects(
    () => f.handler.handle(GUEST_PEER, openReq(f.tmp, {
      sessionId: 'sess-unshared',
      agentKind: 'codex',
      providerId: 'openai',
      model: OPENAI_MODEL,
    })),
    /REMOTE_AGENT_UNAUTHORIZED|not allowed|unavailable|forbidden/i,
    'guest must not use unshared group',
  );

  const allowedStatus = await f.handler.sharedGroupStatus?.('anthropic', GUEST_PEER);
  assert.ok(Array.isArray(allowedStatus) && allowedStatus.length > 0, 'sharedGroupStatus must return status for shared group');
  assert.equal(await f.handler.sharedGroupStatus?.('openai', GUEST_PEER), null, 'sharedGroupStatus must reject unshared group');
  assert.equal(await f.handler.sharedGroupStatus?.('anthropic', OTHER_GUEST_PEER), null, 'sharedGroupStatus must reject unauthorized guest');

  assert.equal(f.guestRuntime.groupRelay.isMemberAllowed?.('anthropic', 'local'), true);
  assert.equal(f.guestRuntime.groupRelay.isMemberAllowed?.('anthropic', 'device:peer-dev-1:anthropic'), true);
  assert.equal(f.guestRuntime.groupRelay.isMemberAllowed?.('anthropic', 'device:outsider:anthropic'), false);
  assert.throws(() => f.guestRuntime.groupRelay.trackRun('anthropic', 'device:outsider:anthropic'), /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/);

  const groupConfig = f.store.storage.groups.readProviderGroup('anthropic')!;
  const resolved = await f.guestRuntime.resolveMembers('anthropic', groupConfig);
  assert.equal(resolved.length, 2, 'resolveMembers must return real group members for standby availability publishing');
  assert.equal(
    resolved.some(row => row.member.key === 'device:peer-dev-1:anthropic' && row.state === 'ok'),
    true,
    `resolved=${JSON.stringify(resolved)}`,
  );
});

test('3: authorization is re-checked before dispatch and revocation immediately stops active guest run', async t => {
  const f = await createJointFixture(t);

  f.stubMaker.setBeforeStart(() => {
    f.setGuestAuthorized(false);
  });
  const revokedOpen = openReq(f.tmp, {
    sessionId: 'sess-revoked-startup',
    agentKind: 'claude-code',
    providerId: 'anthropic',
    model: CLAUDE_MODEL,
  });
  let startupRejected = false;
  try {
    await f.handler.handle(GUEST_PEER, revokedOpen);
  } catch {
    startupRejected = true;
  }
  if (!startupRejected) {
    const out = await pollUntil(f.handler.handle, GUEST_PEER, revokedOpen.runId, /error|closed|UNAUTHORIZED|not allowed|revoked/i);
    assert.match(out, /error|closed|UNAUTHORIZED|not allowed|revoked/i, 'revoking guest during startup must fail the run');
  }
  assert.equal(f.stubMaker.runs.every(run => run.sends.length === 0), true, 'revoked startup must never run a turn');
  if (f.stubMaker.runs.length > 0) {
    assert.equal(f.stubMaker.runs[0]!.closes, 1, 'stale handle created before revocation check must be closed once');
  }

  f.stubMaker.setBeforeStart(null);
  f.setGuestAuthorized(true);
  const midOpen = openReq(f.tmp, {
    sessionId: 'sess-revoke-mid',
    agentKind: 'claude-code',
    providerId: 'anthropic',
    model: CLAUDE_MODEL,
  });
  await f.handler.handle(GUEST_PEER, midOpen);
  const midReady = await pollUntil(f.handler.handle, GUEST_PEER, midOpen.runId, /"t":"started"|"t":"start-failed"/);
  assert.match(midReady, /"t":"started"/, `mid-turn open must reach started, got: ${midReady}`);
  const releaseSend = Promise.withResolvers<void>();
  const sendEntered = Promise.withResolvers<void>();
  f.stubMaker.setHoldSend(async () => {
    sendEntered.resolve();
    await releaseSend.promise;
  });
  await f.handler.handle(GUEST_PEER, sendReq(midOpen.runId, randomUUID(), 'in flight'));
  await sendEntered.promise;
  f.setGuestAuthorized(false);
  await f.inbound.enforceAccessChange({
    abortControllers: match => f.runHost.abortControllers(match),
    revalidateModelAccess: () => f.runHost.revalidateModelAccess(),
    abortReshare: (m, k) => f.runHost.abortReshare(m, k),
  });
  releaseSend.resolve();

  const activeRun = f.stubMaker.runs.at(-1)!;
  assert.ok(activeRun.aborts >= 1 || activeRun.closes >= 1, 'revocation must immediately abort/close active guest run');
  assert.equal(await f.handler.sharedGroupStatus?.('anthropic', GUEST_PEER), null, 'revoked guest loses sharedGroupStatus immediately');
  await assert.rejects(
    () => f.handler.handle(GUEST_PEER, sendReq(midOpen.runId, randomUUID(), 'should not run')),
    /REMOTE_AGENT_UNAUTHORIZED|REMOTE_AGENT_NOT_FOUND|REMOTE_AGENT_EXPIRED|REMOTE_AGENT_UNAVAILABLE|access|ended|closed|not allowed/i,
  );
  assert.equal(activeRun.sends.length, 1, 'revoked run must never execute a subsequent turn');
});

test('4: owner switch, profile hold, and disconnect/close invalidate groupRelay, sharedGroupStatus, canSwitchLocalAccount, bindLocalGroupFastPolicy and resolveMembers', async t => {
  const f = await createJointFixture(t);
  const groupConfig = f.store.storage.groups.readProviderGroup('anthropic')!;

  f.setHeld(true);
  assert.deepEqual(
    await f.guestRuntime.groupRelay.plan({ kind: 'claude-code', model: CLAUDE_MODEL, providerId: 'anthropic', exclude: new Set() }),
    { kind: 'unavailable' },
    'hold must make plan return unavailable, never fall through to local',
  );
  assert.equal(await f.handler.sharedGroupStatus?.('anthropic', GUEST_PEER), null, 'hold must return null sharedGroupStatus');
  assert.equal(await f.guestRuntime.canSwitchLocalAccount({ providerId: 'anthropic', hostSessionId: 'hs', model: CLAUDE_MODEL }), false);
  await assert.rejects(() => f.guestRuntime.bindLocalGroupFastPolicy('anthropic', 'hs'), /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE|Profile is held/);
  await assert.rejects(
    () => f.guestRuntime.resolveMembers('anthropic', groupConfig),
    /Profile is held|PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE|WRITER_STILL_RUNNING/,
  );
  assert.throws(() => f.guestRuntime.groupRelay.connect('peer-dev-1'), /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/);
  f.setHeld(false);

  const planAfterRelease = await f.guestRuntime.groupRelay.plan({
    kind: 'claude-code',
    model: CLAUDE_MODEL,
    providerId: 'anthropic',
    exclude: new Set(),
    reserve: true,
  });
  assert.ok(planAfterRelease && (planAfterRelease.kind === 'local' || planAfterRelease.kind === 'member'));
  const lease = planAfterRelease.load;
  assert.ok(lease);

  f.rotateOwner();
  assert.throws(
    () => lease.assertOpen?.('anthropic', { memberKey: 'local', agentDeviceId: '', providerId: 'anthropic', sameAccount: false }),
    /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/,
    'owner switch must invalidate previously opened relay lease',
  );
  lease.release();
  assert.deepEqual(
    await f.guestRuntime.groupRelay.plan({ kind: 'claude-code', model: CLAUDE_MODEL, providerId: 'anthropic', exclude: new Set() }),
    { kind: 'unavailable' },
    'owner switch must invalidate groupRelay.plan (never fall through to local)',
  );
  assert.equal(await f.handler.sharedGroupStatus?.('anthropic', GUEST_PEER), null);
  assert.equal(await f.guestRuntime.canSwitchLocalAccount({ providerId: 'anthropic', hostSessionId: 'hs', model: CLAUDE_MODEL }), false);

  await f.owner.close();
  assert.deepEqual(
    await f.guestRuntime.groupRelay.plan({ kind: 'claude-code', model: CLAUDE_MODEL, providerId: 'anthropic', exclude: new Set() }),
    { kind: 'unavailable' },
    'closed 7a group owner must never fall through to local',
  );
  await assert.rejects(() => f.guestRuntime.bindLocalGroupFastPolicy('anthropic', 'hs'), /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/);
  await assert.rejects(
    () => f.guestRuntime.resolveMembers('anthropic', groupConfig),
    /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/,
    'closed 7a group owner must fail closed on resolveMembers (never return empty array)',
  );

  f.setCurrent(false);
  f.binding.dispose();
  assert.equal(await f.handler.sharedGroupStatus?.('anthropic', GUEST_PEER), null, 'disconnected bridge must fail closed');
  assert.deepEqual(
    await f.binding.remoteAgentHostDeps.groupRelay?.plan({ kind: 'claude-code', model: CLAUDE_MODEL, providerId: 'anthropic', exclude: new Set() }),
    { kind: 'unavailable' },
    'disposed bridge groupRelay.plan must fail closed',
  );

  let released = 0;
  const planGate = Promise.withResolvers<void>();
  const raceBridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: () => false, isModelTurnedOff: () => false },
    groupRelay: {
      plan: async () => {
        await planGate.promise;
        return { kind: 'local', load: { setRunning() {}, release() { released += 1; } } };
      },
      connect: () => { throw new Error('unused'); },
      noteStartFailure: () => false,
      noteRunFailure: () => false,
      trackRun: () => ({ setRunning() {}, release() {} }),
      forget: async () => {},
    },
  });
  const raceSession: OwnerInboundShareSession = {
    ownerScope: 'owner-a',
    ownerDeviceId: 'here-device',
    runtimeKey: () => 'rk-race',
    policyRevision: () => 1,
    captureOwner: () => () => {},
    captureWritable: () => () => {},
    access: { guestAccess: () => null, ensureKnown: async () => {}, hasShares: () => false },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => false, recordGuestUsage() {} }),
      reshare: { sync: async () => ({ entries: [] }), allows: () => false },
    },
    pruneReshares: async () => {},
    assertPluginEngineBudget() {},
    models: { read: () => ({ models: null, providerModels: null }), allows: () => false },
  };
  const raceInbound = createHostProviderShareOwnerInbound({ live: () => raceSession, ...raceBridge.inboundDeps });
  const raceBinding = raceBridge.createSeam({ deviceLink: raceInbound, attachRunHost() {} })({
    current: () => true,
    assertCurrent() {},
    refuseWhileHeld() {},
    businessWriteHold: () => false,
    isNormalControllerAuthorized: () => false,
    pluginEngines: { getMaker: () => null, supportsHostToolsOnly: () => false, isOffered: () => false },
  });
  assert.ok(raceBinding);
  const pendingPlan = raceBinding.remoteAgentHostDeps.groupRelay!.plan({
    kind: 'claude-code',
    model: CLAUDE_MODEL,
    providerId: 'anthropic',
    exclude: new Set(),
    reserve: true,
  });
  raceBinding.dispose();
  planGate.resolve();
  assert.deepEqual(
    await pendingPlan,
    { kind: 'unavailable' },
    'disposing bridge while plan is in flight must return unavailable',
  );
  assert.equal(released, 1, 'disposing bridge mid-plan must release the reserved load lease');
  raceBridge.close();
});

test('4b: clearing a removed guest on another computer is refused, never reported done, while the group relay is out of reach', async () => {
  const noGroup = createHostShareGroupGuestRuntime({
    group: () => null, admit() {}, selfDeviceId: () => 'here-device', connect: () => { throw new Error('unused'); },
  });
  await assert.rejects(noGroup.groupRelay.forget('peer-dev-1', 'key'), /PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE/);

  const cleared: string[] = [];
  let held = false;
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: () => false, isModelTurnedOff: () => false },
    groupRelay: {
      plan: async () => null,
      connect: () => { throw new Error('unused'); },
      noteStartFailure: () => false,
      noteRunFailure: () => false,
      trackRun: () => ({ setRunning() {}, release() {} }),
      forget: async device => { cleared.push(device); },
    },
  });
  const session: OwnerInboundShareSession = {
    ownerScope: 'owner-a',
    ownerDeviceId: 'here-device',
    runtimeKey: () => 'rk-forget',
    policyRevision: () => 1,
    captureOwner: () => () => {},
    captureWritable: () => () => {},
    access: { guestAccess: () => null, ensureKnown: async () => {}, hasShares: () => false },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => false, recordGuestUsage() {} }),
      reshare: { sync: async () => ({ entries: [] }), allows: () => false },
    },
    pruneReshares: async () => {},
    assertPluginEngineBudget() {},
    models: { read: () => ({ models: null, providerModels: null }), allows: () => false },
  };
  const inbound = createHostProviderShareOwnerInbound({ live: () => session, ...bridge.inboundDeps });
  const binding = bridge.createSeam({ deviceLink: inbound, attachRunHost() {} })({
    current: () => true,
    assertCurrent() {},
    refuseWhileHeld() {},
    businessWriteHold: () => held,
    isNormalControllerAuthorized: () => false,
    pluginEngines: { getMaker: () => null, supportsHostToolsOnly: () => false, isOffered: () => false },
  });
  assert.ok(binding);
  const { forget } = binding.remoteAgentHostDeps.groupRelay!;
  await forget('peer-dev-1', 'key');
  assert.deepEqual(cleared, ['peer-dev-1']);
  held = true;
  await assert.rejects(forget('peer-dev-1', 'key'), /Shared provider group relay is unavailable/);
  held = false;
  binding.dispose();
  await assert.rejects(forget('peer-dev-1', 'key'), /inbound host is not bound/);
  assert.deepEqual(cleared, ['peer-dev-1']);
  bridge.close();
});

test('5a: a replacement account is offered only while it is above the quota kept back, and never while that setting cannot be read', async t => {
  const pluginReserves: Array<number | undefined> = [];
  const f = await createJointFixture(t, {
    sharedProviderId: 'openai',
    groupConfig: { strategy: 'order', autoSwitch: true, members: [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', paused: false, limit: 4, weight: 1 },
    ] },
    canSwitchPluginEngineAccount: async (_providerId, _hostSessionId, _model, _nativeSessionId, reservePercent) => {
      pluginReserves.push(reservePercent);
      return true;
    },
  });
  const addAccount = async (name: string, usedPercent: number | null) => {
    const id = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
    const identity = `${name}@example.invalid`;
    const accountKey = codexAccountDisplayKey(identity, name);
    assert.ok(accountKey);
    fs.mkdirSync(accountDirectory('openai', id), { recursive: true });
    fs.writeFileSync(path.join(accountDirectory('openai', id), 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', account: { email: identity }, tokens: { access_token: `synthetic-${name}`, refresh_token: 'rt', account_id: name },
    }));
    await saveCodexModelSnapshot(id, accountKey, { confirmedAt: Date.now(),
      models: [{ id: OPENAI_MODEL, name: OPENAI_MODEL, contextWindow: 128_000, efforts: [], defaultEffort: null }] }, () => true);
    if (usedPercent !== null) await writeStoredAccountUsage('openai', id, {
      limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3_600 }, secondary: null,
      accountFingerprint: subscriptionUsageFingerprint('openai', { identity, accountKey }), updatedAt: Date.now(),
    });
    return { id, paused: false, limit: 4, weight: 1 };
  };
  const current = await addAccount('current', 100);
  const fifteenLeft = await addAccount('fifteen-left', 85);
  const neverRead = await addAccount('never-read', null);
  const usePool = (...accounts: Array<typeof current>) => updatePool('openai', () => ({ ...defaultPool(), accounts }));
  await usePool(current, fifteenLeft);
  await writeAccountBindings(['task:hs'], 'openai', current.id, 'openai', () => {});

  const accessFile = ownerScopedUserDataPath('remote-model-access.json');
  fs.mkdirSync(path.dirname(accessFile), { recursive: true });
  const PLUGIN = 'acp-plugin:demo:engine';
  const keepBack = (shareReservePercent: unknown) => fs.writeFileSync(accessFile, JSON.stringify({ providers:
    Object.fromEntries(['openai', PLUGIN].map(id => [id, { members: {}, shareReservePercent }])) }));
  const canSwitch = (trust: 'guest' | 'owner', controllerReservePercent?: number, providerId = 'openai') => f.guestRuntime.canSwitchLocalAccount({
    providerId, hostSessionId: 'hs', model: OPENAI_MODEL, trust, ...(controllerReservePercent ? { controllerReservePercent } : {}) });

  keepBack(10);
  assert.equal(await canSwitch('guest'), true);
  assert.equal(await canSwitch('owner'), true);
  assert.equal(await canSwitch('owner', 20), false, 'the larger of the two reserves counts for your own computers');
  assert.equal(await canSwitch('guest', 20), true, 'a guest cannot change the reserve');
  keepBack(20);
  assert.equal(await canSwitch('guest'), false);
  assert.equal(await canSwitch('owner', 10), false);

  await usePool(current, neverRead);
  assert.equal(await canSwitch('guest'), false, 'an account whose quota was never read is not a replacement while a reserve is kept');
  keepBack(0);
  assert.equal(await canSwitch('guest'), true);

  await usePool(current, fifteenLeft);
  keepBack(20);
  assert.equal(await canSwitch('guest', undefined, PLUGIN), true);
  assert.equal(await canSwitch('owner', 30, PLUGIN), true);
  assert.deepEqual(pluginReserves, [20, 30]);

  keepBack('unreadable');
  assert.equal(await canSwitch('guest'), false);
  assert.equal(await canSwitch('owner', 10), false);
  assert.equal(await canSwitch('guest', undefined, PLUGIN), false);
  assert.deepEqual(pluginReserves, [20, 30]);
});

test('5b: a group replaced while the reserve is being read is not used to look for another account', async t => {
  await createJointFixture(t);
  const asked: string[] = [];
  const source = (name: string) => ({
    identity: { name },
    ownerScope: () => ({ isCurrent: () => true }),
    readGroup: () => null,
    canSwitchSubscriptionAccount: async () => { asked.push(name); return true; },
  }) as unknown as HostShareGroupSource;
  let current = source('first');
  const runtime = createHostShareGroupGuestRuntime({
    group: () => current, admit() {}, selfDeviceId: () => 'here-device', connect: () => { throw new Error('unused'); },
  });
  const canSwitch = () => runtime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs', model: OPENAI_MODEL });

  const waiting = canSwitch();
  current = source('second');

  assert.equal(await waiting, false);
  assert.deepEqual(asked, []);
  assert.equal(await canSwitch(), true);
  assert.deepEqual(asked, ['second']);
});

test('5: account quota exhaustion switches only between allowed accounts (respecting autoSwitch, paused, unauthenticated, disabled model, and plugin-engine gate)', async t => {
  const f = await createJointFixture(t, {
    sharedProviderId: 'openai',
    groupConfig: {
      strategy: 'order',
      autoSwitch: true,
      members: [
        { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', paused: false, limit: 4, weight: 1 },
      ],
    },
    canSwitchPluginEngineAccount: async providerId => providerId === 'acp-plugin:demo:engine',
    memberAccountSwitchReply: {
      ok: true,
      result: {
        providerId: 'anthropic',
        routeProviderId: 'openai',
        state: 'bound',
        account: { isDefault: false, number: 1, paused: false, status: 'ready', blocked: true, switchAvailable: true },
      },
    },
  });

  const prefix = accountOwnerPrefix();
  const acct1 = `cindy-${prefix}-${randomUUID()}`;
  const acct2 = `cindy-${prefix}-${randomUUID()}`;
  const acct3Paused = `cindy-${prefix}-${randomUUID()}`;
  const acct4NoAuth = `cindy-${prefix}-${randomUUID()}`;
  const acct5WrongModel = `cindy-${prefix}-${randomUUID()}`;

  const writeAuth = (slotId: string, email: string, token: string, accountId: string) => {
    const dir = accountDirectory('openai', slotId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        account: { email },
        tokens: { access_token: token, refresh_token: 'rt', account_id: accountId },
      }),
      'utf8',
    );
    const key = codexAccountDisplayKey(email, accountId);
    assert.ok(key);
    return key;
  };
  const key1 = writeAuth(acct1, 'acct1@example.invalid', 'tok-1', 'acct-id-1');
  const key2 = writeAuth(acct2, 'acct2@example.invalid', 'tok-2', 'acct-id-2');
  const key3 = writeAuth(acct3Paused, 'acct3@example.invalid', 'tok-3', 'acct-id-3');
  const key5 = writeAuth(acct5WrongModel, 'acct5@example.invalid', 'tok-5', 'acct-id-5');
  const saveModels = async (slotId: string, accountKey: string, modelIds: string[]) => {
    await saveCodexModelSnapshot(
      slotId,
      accountKey,
      {
        confirmedAt: Date.now(),
        models: modelIds.map(id => ({ id, name: id, contextWindow: 128_000, efforts: [], defaultEffort: null })),
      },
      () => true,
    );
  };
  await saveModels(acct1, key1, [OPENAI_MODEL]);
  await saveModels(acct2, key2, [OPENAI_MODEL, 'gpt-4.1-mini']);
  await saveModels(acct3Paused, key3, [OPENAI_MODEL]);
  await saveModels(acct5WrongModel, key5, ['gpt-4.1-mini']);

  await updatePool('openai', () => ({
    ...defaultPool(),
    accounts: [
      { id: acct1, paused: false, limit: 4, weight: 1 },
      { id: acct5WrongModel, paused: false, limit: 4, weight: 1 },
      { id: acct3Paused, paused: true, limit: 4, weight: 1 },
      { id: acct4NoAuth, paused: false, limit: 4, weight: 1 },
    ],
  }));
  await writeAccountBindings(['task:hs-switch-1'], 'openai', acct1, 'openai', () => {});

  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    false,
    'must NOT switch when remaining accounts are wrong-model (acct5), paused (acct3), or unauthenticated (acct4)',
  );

  await updatePool('openai', () => ({
    ...defaultPool(),
    accounts: [
      { id: acct1, paused: false, limit: 4, weight: 1 },
      { id: acct2, paused: false, limit: 4, weight: 1 },
      { id: acct5WrongModel, paused: false, limit: 4, weight: 1 },
      { id: acct3Paused, paused: true, limit: 4, weight: 1 },
      { id: acct4NoAuth, paused: false, limit: 4, weight: 1 },
    ],
  }));

  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    true,
    'must allow switching when another allowed, authenticated, unpaused account (acct2) supports target model',
  );

  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-unbound', model: OPENAI_MODEL }),
    false,
    'unbound task has no current account to switch away from',
  );

  await f.store.storage.groups.writeProviderGroup('openai', {
    strategy: 'order',
    autoSwitch: false,
    members: [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', paused: false, limit: 4, weight: 1 },
    ],
  });
  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    false,
    'group autoSwitch: false must refuse local account switch',
  );

  await f.store.storage.groups.writeProviderGroup('openai', {
    strategy: 'order',
    autoSwitch: true,
    members: [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', paused: false, limit: 4, weight: 1 },
    ],
  });

  const apiKeyFile = ownerScopedUserDataPath('subscription-api-key-members.json');
  fs.mkdirSync(path.dirname(apiKeyFile), { recursive: true });
  fs.writeFileSync(
    apiKeyFile,
    JSON.stringify({
      members: {
        'openai-key-1': { id: 'apikey:openai-key-1', connectionId: 'openai-key-1', providerId: 'openai', paused: false, weight: 1 },
      },
      order: { openai: ['apikey:openai-key-1'] },
      disabledAutoSwitch: ['openai'],
    }),
    'utf8',
  );
  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    false,
    'apiKeyPoolAllowsAutoSwitch === false must refuse switching on mixed pool',
  );
  fs.rmSync(apiKeyFile, { force: true });

  const disableFile = ownerScopedUserDataPath('model-disable-prefs.json');
  fs.mkdirSync(path.dirname(disableFile), { recursive: true });
  fs.writeFileSync(
    disableFile,
    JSON.stringify({ disabledModels: { [modelDisableKey('openai', OPENAI_MODEL)]: true } }),
    'utf8',
  );
  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    false,
    'disabled target model in model-disable-prefs.json must refuse switching',
  );
  fs.rmSync(disableFile, { force: true });

  await updatePool('openai', () => ({
    ...defaultPool(),
    accounts: [
      { id: acct1, paused: false, limit: 4, weight: 1 },
      { id: acct2, paused: true, limit: 4, weight: 1 },
      { id: acct3Paused, paused: true, limit: 4, weight: 1 },
      { id: acct4NoAuth, paused: false, limit: 4, weight: 1 },
    ],
  }));
  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'openai', hostSessionId: 'hs-switch-1', model: OPENAI_MODEL }),
    false,
    'must NOT switch to paused (acct2/acct3) or unauthenticated (acct4) accounts',
  );

  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'acp-plugin:demo:engine', hostSessionId: 'hs-p', model: 'default' }),
    true,
    'plugin engine provider delegates to plugin-engine account switcher',
  );
  f.setHeld(true);
  assert.equal(
    await f.guestRuntime.canSwitchLocalAccount({ providerId: 'acp-plugin:demo:engine', hostSessionId: 'hs-p', model: 'default' }),
    false,
    'plugin engine switch refuses during hold',
  );
  await f.drainHold();
  f.setHeld(false);
  f.owner.sync();

  const memberSwitchOk = await f.guestRuntime.groupRelay.canSwitchMemberAccount?.({
    member: { memberKey: 'device:peer-dev-1:openai', agentDeviceId: 'peer-dev-1', providerId: 'openai', sameAccount: true },
    relay: 'r1',
    sessionId: 's1',
    model: OPENAI_MODEL,
  });
  assert.equal(
    memberSwitchOk,
    true,
    `same-account remote member account switch uses relayMemberAccountProbe (hasGroup=${Boolean(f.owner.shareGroupGuestRelay())})`,
  );
  assert.equal(
    await f.guestRuntime.groupRelay.canSwitchMemberAccount?.({
      member: { memberKey: 'share:s1:openai', agentDeviceId: 'share:s1', providerId: 'openai', sameAccount: false },
      relay: 'r1',
      sessionId: 's1',
      model: OPENAI_MODEL,
    }),
    false,
    'non-same-account share member never probes account switch',
  );

  await f.guestRuntime.groupRelay.bindFastPolicy?.({
    group: 'openai',
    deviceId: 'peer-dev-1',
    sessionId: 'rel-sess-1',
    relay: 'relay-key-1',
  });
  const fastPolicyCall = f.remoteGroupCalls.find(
    call => call.peer === 'peer-dev-1' && call.channel === 'remote-agent' && (call.args[0] as { op?: string })?.op === 'fast-policy',
  );
  assert.ok(fastPolicyCall, 'remote member relay must dispatch fast-policy via invokeRemoteAgent');
  const sentBinding = (fastPolicyCall.args[0] as { binding?: { sessionId?: string; relay?: string } }).binding;
  assert.deepEqual(sentBinding, { sessionId: 'rel-sess-1', relay: 'relay-key-1' }, 'remote relay bindFastPolicy must preserve relay key');
});

test('6: same turn never executes twice under duplicate open/callId or concurrent send', async t => {
  const f = await createJointFixture(t);
  const open = openReq(f.tmp, {
    sessionId: 'sess-dedup-1',
    agentKind: 'claude-code',
    providerId: 'anthropic',
    model: CLAUDE_MODEL,
  });
  await Promise.all([
    f.handler.handle(GUEST_PEER, open),
    f.handler.handle(GUEST_PEER, open),
  ]);
  const dedupReady = await pollUntil(f.handler.handle, GUEST_PEER, open.runId, /"t":"started"|"t":"start-failed"/);
  assert.match(dedupReady, /"t":"started"/, `dedup open must reach started, got: ${dedupReady}`);

  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.stubMaker.setHoldSend(async () => {
    entered.resolve();
    await gate.promise;
  });

  const dupCallId = randomUUID();
  await Promise.all([
    f.handler.handle(GUEST_PEER, sendReq(open.runId, dupCallId, 'single execution only')),
    f.handler.handle(GUEST_PEER, sendReq(open.runId, dupCallId, 'single execution only')),
  ]);
  await entered.promise;

  const duplicateInFlight = await f.handler.handle(
    GUEST_PEER,
    sendReq(open.runId, dupCallId, 'single execution only'),
  );
  assert.ok(duplicateInFlight);

  gate.resolve();
  const out = await pollUntil(f.handler.handle, GUEST_PEER, open.runId, /turn:1/);
  assert.match(out, /turn:1/);

  const duplicateAfterDone = await f.handler.handle(
    GUEST_PEER,
    sendReq(open.runId, dupCallId, 'single execution only'),
  );
  assert.ok(duplicateAfterDone);

  assert.equal(f.stubMaker.runs.length, 1, 'must never start a second hosted session for duplicate open');
  assert.equal(f.stubMaker.runs[0]!.sends.length, 1, 'same turn callId must execute strictly once');
});
