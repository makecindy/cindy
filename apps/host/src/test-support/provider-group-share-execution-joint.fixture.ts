import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { REMOTE_AGENT_CHANNEL, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, MakerDeps, UserMessage } from '@cindy/maker-core';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1,
  assertRevocationCurrent,
  captureRevocation,
  deviceLinkRevocationKey,
  type DeviceLinkCommittedSettings,
} from '@cindy/maker-shared/device-link-revocation';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  onAppSessionStable,
} from '../../../desktop/src/main/appSessionState.js';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { providerGroupMemberKey, type ProviderGroupConfig, type ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from './cleanup.mjs';
import { claude, MINI, minicomputer } from './provider-group-fixture.js';
import { receivedShare } from './provider-group-share-access.fixture.js';
import { OPEN_EXECUTION_GATE } from './providerGroupExecutionGate.js';
import { manualTimers } from './providerGroupManualTimers.js';
import { OWNER_DEVICE, SHARE, sharePeers } from './share-executor-peers.js';
import type { HostProviderGroupExecutionSources } from '../assembly/provider-group-execution.js';
import {
  createHostProviderGroupStore,
  HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS,
  wireHostProviderGroupOwner,
  type HostProviderGroupOwner,
  type HostProviderGroupOwnerServices,
  type HostProviderGroupOwnerSources,
  type HostProviderGroupShareExecutionPort,
} from '../assembly/provider-group-owner.js';
import {
  createHostProviderGroupShareOutbound,
  type HostProviderGroupShareOutbound,
} from '../assembly/provider-group-share-outbound.js';
import { createHostProviderShareCommand } from '../assembly/provider-share-command.js';
import { quietFastPolicies } from './quiet-fast-policies.js';

export const MODEL = 'claude-opus';
export const EXECUTOR = 'exec-1';
export const SHARE_AGENT_DEVICE_ID = `share:${SHARE}`;
export const SHARE_MEMBER_KEY = providerGroupMemberKey(SHARE_AGENT_DEVICE_ID, 'anthropic');
export const MINI_MEMBER_KEY = providerGroupMemberKey('mini', 'anthropic');

export const SHARE_PROVIDER = {
  ...claude('anthropic'),
  auth: { method: 'oauth', native: 'claude' },
  remoteInvocationEnabled: true,
  models: {
    'claude-code': [{ id: MODEL, name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null }],
  },
};

export const SHARE_MEMBER: ProviderGroupMember = {
  key: SHARE_MEMBER_KEY,
  kind: 'share',
  agentDeviceId: SHARE_AGENT_DEVICE_ID,
  hostDeviceId: OWNER_DEVICE,
  providerId: 'anthropic',
  limit: 4,
  weight: 1,
  paused: false,
};

export const MINI_MEMBER: ProviderGroupMember = {
  ...MINI,
  key: MINI_MEMBER_KEY,
  kind: 'device',
  agentDeviceId: 'mini',
  providerId: 'anthropic',
};

export async function waitFor(read: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  let spins = 0;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    if (spins < 16) {
      spins += 1;
      await new Promise<void>(resolve => setImmediate(resolve));
    } else {
      await new Promise<void>(resolve => setTimeout(resolve, 2));
    }
  }
}

let seq = 0;

function eventQueue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(event: AgentEvent) {
      items.push(event);
      wake?.();
      wake = null;
    },
    end() {
      ended = true;
      wake?.();
      wake = null;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (ended) return;
        await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

let templateDbDir: string | null = null;
let templateDbPathPromise: Promise<string> | null = null;

after(() => {
  if (templateDbDir) {
    fs.rmSync(templateDbDir, { recursive: true, force: true });
    templateDbDir = null;
    templateDbPathPromise = null;
  }
});

function ensureMigratedTemplateDb(): Promise<string> {
  if (!templateDbPathPromise) {
    templateDbPathPromise = (async () => {
      const drizzleDir = path.resolve(import.meta.dirname, '../../../desktop/drizzle');
      const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
      configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
      configureMigrationRuntime({ drizzleDir, isPackaged: false });
      const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pg-share-joint-tpl-'));
      templateDbDir = dir;
      const tplPath = path.join(dir, 'template.sqlite');
      const handle = new Database(tplPath);
      try {
        loadSqliteVec(handle);
        await runMigrations(handle, tplPath);
        handle.pragma('wal_checkpoint(TRUNCATE)');
        handle.pragma('journal_mode = DELETE');
      } finally {
        handle.close();
      }
      return tplPath;
    })();
  }
  return templateDbPathPromise;
}

async function openMigratedDb(cleanup: ReturnType<typeof lifoCleanup>, dbPath: string) {
  const tplPath = await ensureMigratedTemplateDb();
  fs.copyFileSync(tplPath, dbPath);
  const handle = new Database(dbPath);
  loadSqliteVec(handle);
  const db = drizzle(handle, { schema });
  const client = createDbClientForHandle({ db: handle, drizzle: db });
  cleanup.after(() => {
    clearCurrentDbClient(client);
    handle.close();
  });
  return { handle, db, client };
}

export interface JointHarnessOptions {
  readonly members: ProviderGroupConfig['members'];
  readonly executionGate?: HostProviderGroupOwnerSources['executionGate'];
  readonly wrapShareExecution?: (outbound: HostProviderGroupShareOutbound) => HostProviderGroupShareExecutionPort;
}

export async function createRealShareExecutionJoint(t: TestContext, options: JointHarnessOptions) {
  const cleanup = lifoCleanup(t);
  const ownerId = `owner-share-joint-${++seq}`;
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pg-share-joint-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const workDir = path.join(profileDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', ownerId, true);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const primaryDb = await openMigratedDb(cleanup, path.join(profileDir, 'primary.sqlite'));
  setCurrentDbClient(primaryDb.client, ownerId);

  const peers = sharePeers(t, { executorDevice: EXECUTOR, locates: true });
  const executorState = peers.machines.get(EXECUTOR)!.state;

  const state = {
    connected: true,
    writable: true,
    held: false,
    holdGen: 0,
    boundaryPending: false,
    leaseValid: true,
    policy: 0,
    closes: 0,
    replyRows: [receivedShare()] as ProviderShareReceived[],
    catalog: { ok: true, result: { providers: [SHARE_PROVIDER] } } as InvokeResultPayload,
    captureRemoteAccessCalls: [] as string[],
    fastPolicyCalls: [] as { peer: string; op: string }[],
    deviceStarterCalls: [] as { deviceId: string; sessionId: string; providerId: string | undefined }[],
    shareExecutionReads: 0,
    accountsClosed: 0,
  };

  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _request: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    if (!url.endsWith('/provider-shares/received')) return Response.json({ shares: [] });
    return Response.json({ shares: state.replyRows });
  });

  const scope = () => ({ ownerId: activeOwnerScopeKey(), profileKey: profileDir });
  const revocationSettings = (): DeviceLinkCommittedSettings => ({
    status: 'ready',
    ...scope(),
    disabledControlDeviceIds: [],
    evidence: {
      format: DEVICE_LINK_REVOCATION_COUNTS_V1,
      counts: { [deviceLinkRevocationKey(['share', SHARE])]: state.closes },
    },
  });

  const boundaries = new Set<() => void>();
  const extraChanges = new Set<() => void>();
  const emitExtraChange = () => {
    for (const listener of [...extraChanges]) listener();
  };

  const shareCommand = createHostProviderShareCommand({
    lifecycle: {
      userDataDir: profileDir,
      connected: () => state.connected,
      onBoundary(listener) {
        boundaries.add(listener);
        const offs = [onAppSessionInvalidated(listener), onAppSessionStable(listener)];
        return () => {
          boundaries.delete(listener);
          for (const off of offs) off();
        };
      },
      onMembershipChange: () => () => {},
      effects: {
        activeControllers: () => [],
        async forgetDirect() { return false; },
        async abortControllers() {},
        async purgeControllers() {},
        async pruneReshares() {},
        async reconcileLinked() {},
        async withWriter(work) { await work(() => {}); },
      },
      lists: {
        serverApi: createHostServerApi({ token: () => 'synthetic-joint-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
        endpoint: () => readAuthEndpoints('global').deviceLinkApiBaseUrl ?? PARITY_ENDPOINT,
        authRealm: () => 'global',
        authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveDataOwnerPushStamp().dataOwnerId]),
        ownerScopeKey: activeOwnerScopeKey,
        ownerLifetime: getDataOwnerLifetime,
        ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => `cloud:${getActiveDataOwnerPushStamp().dataOwnerId}`,
        isAuthenticated: () => true,
        isBoundaryPending: () => state.boundaryPending || isAppSessionBoundaryPending(),
        isProfileHeld: () => state.held,
        encryptedSharing: () => false,
        sharingPolicyGeneration: () => state.policy,
      },
      owned: {
        selfDeviceId: () => 'here',
        remoteControlEnabled: () => true,
        providerRemote: () => true,
        profileHoldGeneration: () => state.holdGen,
      },
      directory: {
        revocation: () => ({
          capture: target => captureRevocation(target, revocationSettings(), scope()),
          assertCurrent: capture => { assertRevocationCurrent(capture, revocationSettings(), scope()); },
        }),
        async read(read) {
          read.assertCurrent();
          return state.catalog;
        },
      },
    },
    authority: { lease: () => ({ profile: profileDir, assertCurrent() {} }), leaseProfile: () => profileDir },
    relay: { online: () => state.connected, onChanged: () => () => {} },
  });
  cleanup.after(() => shareCommand.stop());
  await shareCommand.start();

  const waitShareDirectoryReady = () => waitFor(() => {
    try {
      return shareCommand.group.receivedShares()?.list().some(row => row.shareId === SHARE && row.status === 'active') === true
        && shareCommand.group.shareDirectory() !== null;
    } catch {
      return false;
    }
  }, 'confirmed share directory');
  await waitShareDirectoryReady();

  let remoteLinkCloseEpoch = 0;
  const remoteLinkClosedListeners = new Set<(deviceId: string) => void>();
  const remoteWorkerCalls: { tag: string; peer: string; channel: string; args: unknown[] }[] = [];
  let remoteWorkerHook: ((call: { tag: string; peer: string; channel: string; args: unknown[] }) => Promise<void> | void) | null = null;
  const makeDeviceLink = (tag: string) => ({
    tag,
    getSelfDeviceId: () => 'here',
    remoteAgentTurnRunningProviders: () => [] as string[],
    settingsRevocation: {
      epoch: () => state.closes,
      isControllerRevoked: () => false,
      onChange: () => () => {},
      capture: (target: unknown) => ({ state: 'current' as const, target, epoch: state.closes }),
      assertCurrent() {},
    },
    captureRemoteAgentAccess(peer: string) {
      state.captureRemoteAccessCalls.push(peer);
      return () => {};
    },
    async invokeGuardedDeviceRead() {
      return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
    },
    async invokeRemoteAgent(peer: string, channel: string, [request]: unknown[]) {
      const op = String((request as { op?: unknown })?.op ?? '');
      if (channel === REMOTE_AGENT_CHANNEL) {
        if (op === 'caps') {
          return {
            ok: true as const,
            result: {
              version: 1,
              maxRuns: 1,
              uploadChunkBytes: 1024,
              maxPayloadBytes: 8192,
              subscriptionFastPolicy: true,
              subscriptionFastPolicyCache: true,
            },
          };
        }
        state.fastPolicyCalls.push({ peer, op });
        return {
          ok: true as const,
          result: {
            revision: (request as { revision?: number }).revision ?? 1,
            allowFast: (request as { allowFast?: boolean }).allowFast ?? false,
          },
        };
      }
      return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[] = [], assertRequestCurrent?: () => void) {
      assertRequestCurrent?.();
      const entry = { tag, peer, channel, args };
      remoteWorkerCalls.push(entry);
      if (remoteWorkerHook) await remoteWorkerHook(entry);
      assertRequestCurrent?.();
      if (channel === 'maker:provider:list') return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
      if (channel === 'provider-group:remote') {
        const req = args[0] as { action?: string; command?: { action?: string } } | undefined;
        if (req?.action === 'manage-group' && req.command?.action === 'candidates') {
          return { ok: true as const, result: { result: [], respondedAt: Date.now() } };
        }
        return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
      }
      return minicomputer(channel, args);
    },
    async listAccountDevices() {
      return {
        devices: [{
          deviceId: 'mini',
          name: 'Mini',
          platform: 'darwin',
          appVersion: '9.9.9',
          lastSeenAt: new Date().toISOString(),
          online: true,
          busy: false,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        }],
      };
    },
    getRemoteLinkCloseEpoch: () => remoteLinkCloseEpoch,
    onRemoteLinkClosed: (listener: (deviceId: string) => void) => {
      remoteLinkClosedListeners.add(listener);
      return () => { remoteLinkClosedListeners.delete(listener); };
    },
    onRemotePushChannel: () => () => {},
    readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
  });
  let activeDeviceLink = makeDeviceLink('link-1');
  const rebuildDeviceLink = (tag: string, notifyDeviceId = 'mini') => {
    remoteLinkCloseEpoch += 1;
    activeDeviceLink = makeDeviceLink(tag);
    for (const listener of [...remoteLinkClosedListeners]) listener(notifyDeviceId);
    return activeDeviceLink;
  };

  const confirmations = createHostConfirmations({ current: () => true });
  cleanup.after(() => confirmations.close());
  const profileHolds = createProfileHoldNotifier();
  const makeLease = () => ({
    profile: profileDir,
    assertCurrent() {
      if (!state.leaseValid) throw new Error('[PERMISSION_DENIED] session lease revoked');
    },
  });
  let currentLease = makeLease();
  const clock = manualTimers();
  const store = createHostProviderGroupStore(clock.timers);
  let attachedSources: HostProviderGroupExecutionSources | null = null;
  const originalAttach = store.execution.attach.bind(store.execution);
  store.execution.attach = next => {
    attachedSources = next;
    return originalAttach(next);
  };

  const services: HostProviderGroupOwnerServices = {
    profileDir,
    serverApi: createHostServerApi({ token: () => 'synthetic-joint-owner-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    sessionControlAdmission: {
      current: () => currentLease,
      issue: () => {
        currentLease = makeLease();
        return currentLease;
      },
      assertCurrent() {
        currentLease.assertCurrent();
      },
    } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => getActiveDataOwnerPushStamp(),
      isOwnerBoundaryPending: () => state.boundaryPending,
      profileHoldGeneration: () => state.holdGen,
      assertWritable() {
        if (state.held || state.boundaryPending || !state.writable) throw new Error('[PERMISSION_DENIED] not writable');
      },
    },
    profileHolds,
    hostLog: { warn() {}, info() {}, error() {} } as never,
    inputQueue: {
      isHeldForDesktop: () => state.held,
      isTurnRunning: () => false,
      isTurnRecovering: () => false,
      orcaCoordinator: () => ({
        isExecutionPaused: () => false,
        ownsCompanionProviderGroupInput: () => false,
        scheduledQuotaOrigin: () => null,
      }),
    },
    eventHub: createEventHub(),
    agentGraph: null,
    account: { authenticated: true, realm: 'global' },
    ownerConfirmations: confirmations,
    captureOwnerCredentials: () => null,
    listProviders: (async () => ({ providers: [SHARE_PROVIDER] })) as never,
    currentGateway: () => null as never,
    runtime: { owner: ownerId } as never,
    layout: { version: '9.9.9' },
    currentDeviceId: 'here',
    providerConfig: { readKey: () => null } as never,
  } as unknown as HostProviderGroupOwnerServices;

  const createOutbound = (): HostProviderGroupShareOutbound => {
    const outbound = createHostProviderGroupShareOutbound({
      writable: () => state.writable && peers.share.writable && !state.held && !state.boundaryPending,
      held: () => state.held,
      holdGeneration: () => state.holdGen,
      shareDirectory: shareCommand.group.shareDirectory,
      changes: [
        shareCommand.group.onReceivedChanged,
        ...peers.deps.changes,
        listener => {
          extraChanges.add(listener);
          return () => { extraChanges.delete(listener); };
        },
      ],
      link: peers.deps.link,
      sameRegion: peers.deps.sameRegion,
      setTimer: peers.deps.setTimer,
      now: peers.deps.now,
      monotonic: peers.deps.monotonic,
      deviceStarter: async input => {
        assert.equal(input.deviceId.startsWith('share:'), false, 'shared member must never reach same-account deviceStarter');
        state.deviceStarterCalls.push({
          deviceId: input.deviceId,
          sessionId: input.options.sessionId ?? '',
          providerId: input.options.providerId ?? undefined,
        });
        const ev = eventQueue();
        return {
          id: `device-${input.deviceId}-${state.deviceStarterCalls.length}`,
          agentKind: input.agentKind,
          model: input.options.model,
          async send(message: UserMessage) {
            const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
            ev.push({ type: 'text', source: input.agentKind, data: { text: `mini:${text}`, isFinal: true } } as AgentEvent);
            ev.push({ type: 'done', source: input.agentKind, data: {} } as AgentEvent);
          },
          async steer() {},
          async abort() {},
          async close() { ev.end(); },
          events: () => ev,
          getUsageSnapshot: () => ({ tokenUsage: 1, contextTokens: 1, contextWindow: 1000, costUsd: 0 }),
          setInteractionResolver() {},
        } as AgentSessionHandle;
      },
      readProviderGroupBinding: id => store.storage.bindings.readProviderGroupBinding(id),
      rgPath: () => 'rg',
      mcpProviders: [],
      prepareMcpBridge: async () => null,
      disabledSkillPaths: () => [],
    });
    cleanup.after(() => outbound.dispose().catch(() => undefined));
    return outbound;
  };

  const wireOwnerInstance = (
    outbound: HostProviderGroupShareOutbound,
    wrap?: (instance: HostProviderGroupShareOutbound) => HostProviderGroupShareExecutionPort,
    gate: HostProviderGroupOwnerSources['executionGate'] = options.executionGate === undefined ? OPEN_EXECUTION_GATE : options.executionGate,
    dynamicShareExecution?: () => HostProviderGroupShareExecutionPort | null,
  ): { owner: HostProviderGroupOwner; port: HostProviderGroupShareExecutionPort } => {
    const port = wrap ? wrap(outbound) : outbound;
    const wiredOwner = wireHostProviderGroupOwner(services, store, {
      codexRuntime: () => null,
      fastPolicies: () => quietFastPolicies,
      nativeHistoryLink: () => null,
      deviceLink: () => activeDeviceLink as never,
      isProfileHeld: () => state.held,
      isMakerTurnRunning: () => false,
      isRemoteProviderInvocationAllowed: () => true,
      hostUsageService: () => null,
      withAvailabilityPolicyMutation: async (_providerId, work) => work(),
      executionGate: gate,
      executionPrerequisites: { acquireAccount: () => (async () => null) as never, sessionSwitch: () => null },
      accounts: {
        accountFacts: factory => factory,
        acquireAccount: () => (async () => null) as never,
        allocator: {} as never,
        memoryCooling: {} as never,
        close() {
          state.accountsClosed += 1;
        },
      },
      shareExecution: () => {
        state.shareExecutionReads += 1;
        return dynamicShareExecution ? dynamicShareExecution() : port;
      },
    });
    cleanup.after(async () => {
      await wiredOwner.close().catch(() => undefined);
    });
    return { owner: wiredOwner, port };
  };

  const outbound = createOutbound();
  const { owner } = wireOwnerInstance(outbound, options.wrapShareExecution);

  if (options.executionGate === undefined || options.executionGate === OPEN_EXECUTION_GATE) {
    assert.ok(owner.providerGroup(), 'provider group bundle must open');
    await waitFor(() => owner.providerGroup()?.receivedShareState() === 'confirmed', 'owner received shares confirmed');
    await store.storage.groups.writeProviderGroup('anthropic', {
      strategy: 'order',
      autoSwitch: true,
      allowFast: false,
      members: options.members,
    });
  }

  const seedSession = (sessionId: string, patch: Partial<typeof schema.sessions.$inferInsert> = {}) => {
    const currentDb = getCurrentDbClientSnapshot()!.client.drizzle;
    const now = Date.now();
    currentDb.insert(schema.sessions).values({
      id: sessionId,
      title: sessionId,
      workingDir: workDir,
      agentKind: 'cc',
      model: MODEL,
      providerId: 'anthropic',
      status: 'active',
      workspaceKind: 'project',
      createdAt: now,
      updatedAt: now,
      ...patch,
    }).run();
  };

  const updateSession = (sessionId: string, patch: Partial<typeof schema.sessions.$inferInsert>) => {
    const currentDb = getCurrentDbClientSnapshot()!.client.drizzle;
    currentDb.update(schema.sessions).set(patch).where(eq(schema.sessions.id, sessionId)).run();
  };

  const readSessionRow = (sessionId: string) =>
    readProviderGroupSessionRow(getCurrentDbClientSnapshot()!.client.drizzle, sessionId);

  const runLiveShareTurn = async (
    activeOutbound: HostProviderGroupShareOutbound,
    sessionId: string,
    _phase: 'first' | 'continue',
    promptText: string,
    opts?: {
      readonly keepOpen?: boolean;
      readonly replyText?: string;
      readonly beforeStart?: () => Promise<void>;
      readonly returnNotStarted?: Error;
    },
  ) => {
    const guardedStarter = store.execution.guardStarter(
      activeOutbound.starter.startDeviceAgentSession as unknown as NonNullable<MakerDeps['startDeviceAgentSession']>,
    );
    const initialRow = await readSessionRow(sessionId);
    assert.ok(initialRow, `${sessionId}: seeded session row must exist`);
    const claim = store.execution.send.claim(sessionId, initialRow);
    assert.ok(claim, `${sessionId}: execution claim must exist`);
    let capturedHandle: AgentSessionHandle | null = null;
    let capturedEvents: AgentEvent[] = [];
    let capturedRoute: { providerId: string; agentDeviceId: string | null; memberKey?: string } | null = null;

    const outcome = await store.execution.send.run(claim, {
      sessionId,
      recovery: false,
      check() {},
      async send(route, sendHooks) {
        capturedRoute = { providerId: route.providerId, agentDeviceId: route.agentDeviceId, memberKey: route.memberKey };
        if (route.agentDeviceId) {
          assert.equal(store.execution.admitsDevice(sessionId, route.agentDeviceId), true);
        }
        if (opts?.beforeStart) await opts.beforeStart();
        if (opts?.returnNotStarted) {
          return { accepted: false as const, message: opts.returnNotStarted.message };
        }
        sendHooks.beforeSend();
        if (!route.agentDeviceId) {
          throw new Error('expected remote or shared device route');
        }
        const currentRow = await readSessionRow(sessionId);
        const handle = await guardedStarter({
          deviceId: route.agentDeviceId,
          agentKind: 'claude-code',
          options: {
            sessionId,
            workingDir: workDir,
            model: MODEL,
            providerId: route.providerId,
            ...(currentRow?.sdkSessionId ? { resumeSessionId: currentRow.sdkSessionId } : {}),
          },
        } as never);
        capturedHandle = handle;
        const events: AgentEvent[] = [];
        capturedEvents = events;
        const consuming = (async () => {
          for await (const event of handle.events()) events.push(event);
        })();
        const isShared = route.agentDeviceId.startsWith('share:');
        const sendsBefore = executorState.sends.length;
        const sending = handle.send({ type: 'user', content: promptText });
        sending.catch(() => undefined);
        if (isShared) {
          await waitFor(() => executorState.sends.length > sendsBefore, 'shared send reached executor');
          if (!opts?.keepOpen) {
            const doneBefore = events.filter(e => e.type === 'done').length;
            executorState.emit!({
              type: 'text',
              source: 'claude-code',
              data: { text: opts?.replyText ?? `echo:${promptText}`, isFinal: true },
            } as AgentEvent);
            executorState.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
            await waitFor(() => events.filter(e => e.type === 'done').length > doneBefore, 'shared turn done');
            await sending;
            updateSession(sessionId, { sdkSessionId: handle.id });
            await handle.close({ reason: 'navigation' });
            await consuming;
          }
        } else {
          await waitFor(() => events.some(e => e.type === 'done'), 'mini device turn done');
          await sending;
          updateSession(sessionId, { sdkSessionId: handle.id });
          await handle.close({ reason: 'navigation' });
          await consuming;
        }
        return { accepted: true as const };
      },
    });

    if (!outcome.accepted) {
      throw new Error(outcome.message ?? 'send failed');
    }

    return {
      outcome,
      handle: capturedHandle as AgentSessionHandle | null,
      events: capturedEvents,
      route: capturedRoute as { providerId: string; agentDeviceId: string | null; memberKey?: string } | null,
    };
  };

  const notifyBoundary = () => {
    for (const listener of [...boundaries]) listener();
    emitExtraChange();
  };

  const refreshShares = async (rows: ProviderShareReceived[]) => {
    state.replyRows = rows;
    await shareCommand.group.receivedShares()?.requests().refresh('test');
    owner.sync();
  };

  return {
    cleanup,
    ownerId,
    profileDir,
    workDir,
    primaryDb,
    peers,
    executorState,
    state,
    shareCommand,
    profileHolds,
    clock,
    store,
    outbound,
    owner,
    services,
    attachedSources: () => attachedSources,
    createOutbound,
    wireOwnerInstance,
    seedSession,
    updateSession,
    readSessionRow,
    runLiveShareTurn,
    notifyBoundary,
    refreshShares,
    waitShareDirectoryReady,
    rotateSessionLease: () => {
      currentLease = makeLease();
      owner.sync();
    },
    rebuildDeviceLink,
    remoteWorkerCalls,
    setRemoteWorkerHook: (hook: typeof remoteWorkerHook) => { remoteWorkerHook = hook; },
    registerLocalDocument: (docId: string) => {
      const disconnect = confirmations.connect('local', () => true);
      cleanup.after(disconnect);
      const reg = disconnect.registerDocument(docId, getActiveDataOwnerPushStamp(), () => true);
      assert.ok(reg, `local confirmation document ${docId} registered`);
      return () => {
        const ctx = {
          caller: 'local' as const,
          callerDocument: docId,
          owner: getActiveDataOwnerPushStamp(),
          signal: new AbortController().signal,
          assertCallerAuthorized() {},
          registerReplyCheck() {},
          onReplyFinished() {},
        };
        assert.equal(reg.bindAuthenticatedRequest(ctx as never), true, `bind local request for ${docId}`);
        return ctx;
      };
    },
    openMigratedDb: (name: string) => openMigratedDb(cleanup, path.join(profileDir, name)),
  };
}
