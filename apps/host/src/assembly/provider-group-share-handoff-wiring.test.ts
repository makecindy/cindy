import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { MakerDeps } from '@cindy/maker-core';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createParityServer, PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { claude, MINI, minicomputer } from '../test-support/provider-group-fixture.js';
import { manualTimers } from '../test-support/providerGroupManualTimers.js';
import { SHARE, sharePeers } from '../test-support/share-executor-peers.js';
import {
  createHostProviderGroupExecution, type HostProviderGroupExecutionSources,
} from './provider-group-execution.js';
import {
  createHostProviderGroupStore, HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS, hostProviderGroupOwnerExecution, wireHostProviderGroupOwner,
  type HostProviderGroupOwnerServices, type HostProviderGroupOwnerSources, type HostProviderGroupShareExecutionPort,
} from './provider-group-owner.js';
import { createHostProviderGroupShare, type HostProviderGroupShareDeps } from './provider-group-share-handoff.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';
import { quietFastPolicies } from '../test-support/quiet-fast-policies.js';

const MODEL = 'claude-opus';
const SHARE_AGENT_DEVICE_ID = `share:${SHARE}`;
const SHARE_MEMBER_KEY = `share:${SHARE}:anthropic`;
const MINI_MEMBER_KEY = 'device:mini:anthropic';

const SHARE_PROVIDER = {
  ...claude('anthropic'),
  auth: { method: 'oauth', native: 'claude' },
  remoteInvocationEnabled: true,
  models: {
    'claude-code': [{ id: MODEL, name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null }],
  },
};

const SHARE_MEMBER = {
  key: SHARE_MEMBER_KEY,
  kind: 'share' as const,
  agentDeviceId: SHARE_AGENT_DEVICE_ID,
  providerId: 'anthropic',
  limit: 4,
  weight: 1,
  paused: false,
};

const MINI_MEMBER = {
  ...MINI,
  key: MINI_MEMBER_KEY,
  kind: 'device' as const,
  agentDeviceId: 'mini',
  providerId: 'anthropic',
};

let seq = 0;

async function waitFor(predicate: () => boolean, label: string) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`condition not reached: ${label}`);
}

interface JointOptions {
  readonly members: ProviderGroupConfig['members'];
  readonly injectShare?: boolean;
  readonly routeReady?: HostProviderGroupShareDeps['routeReady'];
  readonly executorNull?: boolean;
  readonly directoryNull?: boolean;
  readonly executionGate?: HostProviderGroupOwnerSources['executionGate'];
  readonly initialHeld?: boolean;
  readonly sharePort?: HostProviderGroupShareExecutionPort | null;
  readonly shareExecutionFactory?: () => HostProviderGroupShareExecutionPort | null;
  readonly ignoreCleanupCloseError?: boolean;
}

const retireJointFixture = new WeakMap<TestContext, () => Promise<void>>();

async function createJointFixture(t: TestContext, options: JointOptions) {
  await retireJointFixture.get(t)?.();
  const cleanup = lifoCleanup({
    after(retire: () => Promise<void>) {
      retireJointFixture.set(t, retire);
      t.after(retire);
    },
  });
  const ownerId = `owner-share-wiring-${++seq}`;
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pg-share-wiring-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', ownerId, true);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const drizzleDir = path.resolve(import.meta.dirname, '../../../desktop/drizzle');
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profileDir, 'share-wiring.sqlite');
  const handle = new Database(dbPath);
  loadSqliteVec(handle);
  await runMigrations(handle, dbPath);
  const db = drizzle(handle, { schema });
  const client = createDbClientForHandle({ db: handle, drizzle: db });
  setCurrentDbClient(client, ownerId);
  cleanup.after(() => {
    clearCurrentDbClient(client);
    handle.close();
  });

  const parity = createParityServer();
  parity.reply({ rows: [SHARE] });
  const realBase = readAuthEndpoints('global').deviceLinkApiBaseUrl ?? '';
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    return parity.fetch(realBase && url.startsWith(realBase) ? PARITY_ENDPOINT + url.slice(realBase.length) : url, request);
  });

  const peers = sharePeers(t, { executorDevice: 'exec-1' });
  const outbound = createHostShareExecutorOutbound(peers.deps);
  cleanup.after(() => outbound.dispose());

  const state = {
    held: options.initialHeld ?? false,
    holdGen: 0,
    boundaryPending: false,
    leaseValid: true,
    captureRemoteAccessCalls: [] as string[],
    fastPolicyCalls: [] as { peer: string; op: string }[],
    starterCalls: [] as { sessionId: string; deviceId: string; providerId: string | undefined }[],
    shareExecutionReads: 0,
    executorNull: options.executorNull ?? false,
    directoryNull: options.directoryNull ?? false,
    shareOverride: options.sharePort as HostProviderGroupShareExecutionPort | null | undefined,
  };

  const deviceLink = {
    getSelfDeviceId: () => 'here',
    remoteAgentTurnRunningProviders: () => [] as string[],
    settingsRevocation: {
      epoch: () => 0,
      isControllerRevoked: () => false,
      onChange: () => () => {},
      capture: (target: unknown) => ({ state: 'current' as const, target, epoch: 0 }),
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
    async invokeRemoteWorker(_peer: string, channel: string, args: unknown[] = []) {
      if (channel === 'maker:provider:list') return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
      if (channel === 'provider-group:remote') return { ok: true as const, result: { providers: [SHARE_PROVIDER] } };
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
    getRemoteLinkCloseEpoch: () => 0,
    onRemoteLinkClosed: () => () => {},
    onRemotePushChannel: () => () => {},
    readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
  };

  const confirmations = createHostConfirmations({ current: () => true });
  cleanup.after(() => confirmations.close());
  const profileHolds = createProfileHoldNotifier();
  const lease = {
    profile: profileDir,
    assertCurrent() {
      if (!state.leaseValid) throw new Error('[PERMISSION_DENIED] session lease revoked');
    },
  };
  const clock = manualTimers();
  const store = createHostProviderGroupStore(clock.timers);
  let attachedSources: HostProviderGroupExecutionSources | null = null;
  const originalAttach = store.execution.attach.bind(store.execution);
  store.execution.attach = next => {
    attachedSources = next;
    return originalAttach(next);
  };

  const readTask = (sessionId: string) => db.select().from(schema.sessions).where(eq(schema.sessions.id, sessionId)).get() ?? null;
  const hostShare = createHostProviderGroupShare({
    writable: () => peers.share.writable && !state.held && !state.boundaryPending,
    executor: () => (state.executorNull ? null : outbound.executor),
    shareDirectory: () => (state.directoryNull ? null : peers.deps.shareDirectory()),
    readTask,
    now: peers.deps.now,
    ...(options.routeReady ? { routeReady: options.routeReady } : {}),
  });

  const services: HostProviderGroupOwnerServices = {
    profileDir,
    serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    sessionControlAdmission: { current: () => lease, issue: () => lease, assertCurrent() {} } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => getActiveDataOwnerPushStamp(),
      isOwnerBoundaryPending: () => state.boundaryPending,
      profileHoldGeneration: () => state.holdGen,
      assertWritable() {
        if (state.held || state.boundaryPending) throw new Error('[PERMISSION_DENIED] not writable');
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

  const owner = wireHostProviderGroupOwner(services, store, {
    codexRuntime: () => null,
    fastPolicies: () => quietFastPolicies,
    nativeHistoryLink: () => null,
    deviceLink: () => deviceLink as never,
    isProfileHeld: () => state.held,
    isMakerTurnRunning: () => false,
    isRemoteProviderInvocationAllowed: () => true,
    hostUsageService: () => null,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    executionGate: options.executionGate === undefined ? OPEN_EXECUTION_GATE : options.executionGate,
    executionPrerequisites: { acquireAccount: () => (async () => null) as never, sessionSwitch: () => null },
    ...(options.injectShare === false ? {} : {
      shareExecution: () => {
        state.shareExecutionReads += 1;
        if (options.shareExecutionFactory) return options.shareExecutionFactory();
        return state.shareOverride === undefined ? hostShare : state.shareOverride;
      },
    }),
  });
  cleanup.after(async () => {
    if (options.ignoreCleanupCloseError) {
      await owner.close().catch(() => undefined);
    } else {
      await owner.close();
    }
  });

  if (!options.initialHeld && (options.executionGate === undefined || options.executionGate === OPEN_EXECUTION_GATE || options.executionGate.open())) {
    assert.ok(owner.providerGroup(), 'provider group bundle must open');
    await waitFor(() => owner.providerGroup()?.receivedShareState() === 'confirmed', 'received shares confirmed');
    await store.storage.groups.writeProviderGroup('anthropic', {
      strategy: 'order',
      autoSwitch: true,
      allowFast: false,
      members: options.members,
    });
  }

  const guardedStarter = store.execution.guardStarter(async (input: Parameters<NonNullable<MakerDeps['startDeviceAgentSession']>>[0]) => {
    state.starterCalls.push({
      sessionId: input.options.sessionId ?? '',
      deviceId: input.deviceId,
      providerId: input.options.providerId ?? undefined,
    });
    return {
      id: `remote-${input.options.sessionId}`,
      agentKind: input.agentKind,
      model: input.options.model,
      async send() {},
      async steer() {},
      async abort() {},
      async close() {},
      async setVendorOptions() {},
      async setExtraDirs() {},
      async setWritableDirs() {},
      events: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined, done: true }) }) }),
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
    } as unknown as Awaited<ReturnType<NonNullable<MakerDeps['startDeviceAgentSession']>>>;
  });

  async function seedSession(sessionId: string, overrides: Partial<typeof schema.sessions.$inferInsert> = {}) {
    await db.insert(schema.sessions).values({
      id: sessionId,
      title: sessionId,
      agentKind: 'cc',
      model: MODEL,
      providerId: 'anthropic',
      workingDir: profileDir,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides,
    });
    const row = await readProviderGroupSessionRow(db, sessionId);
    assert.ok(row, `${sessionId}: seeded row must exist`);
    return row;
  }

  async function runTurn(
    sessionId: string,
    phase: 'first' | 'continue',
    hooks: {
      beforeStarter?: () => Promise<void> | void;
    } = {},
  ) {
    if (phase === 'continue') {
      await db.update(schema.sessions).set({ sdkSessionId: `native-${sessionId}` }).where(eq(schema.sessions.id, sessionId));
    }
    const row = await readProviderGroupSessionRow(db, sessionId);
    assert.ok(row, `${sessionId}: row must exist`);
    const claim = store.execution.send.claim(sessionId, row);
    assert.ok(claim, `${sessionId}: execution claim must exist`);
    const captured: { route: { providerId: string; agentDeviceId: string | null; memberKey?: string } | null } = { route: null };
    const result = await store.execution.send.run(claim, {
      sessionId,
      recovery: false,
      check() {},
      async send(route, sendHooks) {
        captured.route = route;
        if (route.agentDeviceId) {
          assert.equal(store.execution.admitsDevice(sessionId, route.agentDeviceId), true);
        }
        await hooks.beforeStarter?.();
        sendHooks.beforeSend();
        if (route.agentDeviceId) {
          await guardedStarter({
            deviceId: route.agentDeviceId,
            agentKind: 'claude-code',
            options: { sessionId, model: MODEL, providerId: route.providerId, workingDir: profileDir },
          } as never);
        }
        sendHooks.reserved();
        return { accepted: true };
      },
    });
    return { result, dispatchedRoute: captured.route };
  }

  return { db, profileDir, owner, store, peers, outbound, state, profileHolds, hostShare, attachedSources: () => attachedSources,
    shareListReads: () => parity.hits, seedSession, runTurn };
}

test('wired shareHandoff and shareAccess route shared members cleanly on first and continue turns without ordinary device dispatch or fast-policy binding', async t => {
  const f = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
  });
  const id = 'share-wired-ok';
  await f.seedSession(id);

  assert.equal(
    f.store.execution.groupDeviceMember(id, {
      providerId: 'anthropic',
      agentDeviceId: SHARE_AGENT_DEVICE_ID,
      remoteHostId: null,
      status: 'active',
    }),
    false,
    'shared member must never be admitted as an ordinary same-account groupDeviceMember',
  );

  const first = await f.runTurn(id, 'first');
  assert.deepEqual(first.result, { accepted: true });
  assert.equal(first.dispatchedRoute?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(first.dispatchedRoute?.memberKey, SHARE_MEMBER_KEY);
  assert.deepEqual(f.state.captureRemoteAccessCalls, [], 'shared member must never call ordinary deviceLink.captureRemoteAgentAccess');
  assert.deepEqual(f.state.fastPolicyCalls, [], 'shared member must never bind fast-policy');
  assert.equal(f.state.starterCalls.length, 1);
  assert.equal(f.state.starterCalls[0]?.deviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(f.peers.ledger.allocations.length, 1, 'real share handoff allocated one slot');
  assert.equal(f.peers.ledger.slots.has(id), true, 'share lease stays active after first turn');
  const storedAfterFirst = await readProviderGroupSessionRow(f.db, id);
  assert.equal(storedAfterFirst?.agentDeviceId, SHARE_AGENT_DEVICE_ID, 'route persisted to SQLite');
  assert.equal(
    f.store.execution.groupDeviceMember(id, {
      providerId: 'anthropic',
      agentDeviceId: SHARE_AGENT_DEVICE_ID,
      remoteHostId: null,
      status: 'active',
    }),
    false,
    'bound shared member must still never be admitted as an ordinary same-account groupDeviceMember',
  );

  const second = await f.runTurn(id, 'continue');
  assert.deepEqual(second.result, { accepted: true });
  assert.equal(f.peers.ledger.allocations.length, 1, 'continue turn reuses standing share lease without re-allocating');
  assert.deepEqual(f.state.captureRemoteAccessCalls, [], 'continue turn still never calls ordinary deviceLink.captureRemoteAgentAccess');
  assert.deepEqual(f.state.fastPolicyCalls, [], 'continue turn still never binds fast-policy');
  assert.equal(f.state.starterCalls.length, 2);
});

test('opening another joint fixture retires the previous owner first, so it never reads the share list for the next account', async t => {
  const first = await createJointFixture(t, { members: [SHARE_MEMBER], routeReady: () => true });
  assert.equal(first.shareListReads(), 1);
  const second = await createJointFixture(t, { members: [SHARE_MEMBER], routeReady: () => true });
  assert.equal(first.shareListReads(), 1, 'the previous owner must not read shares after the account changed');
  assert.equal(second.shareListReads(), 1, 'only the current owner reads its share list');
  await second.seedSession('share-second-fixture');
  const turn = await second.runTurn('share-second-fixture', 'first');
  assert.deepEqual(turn.result, { accepted: true });
  assert.equal(second.peers.ledger.allocations.length, 1);
});

test('missing shareExecution, missing route proof, null executor, or missing shareAccess refuse dispatch with zero sends and clean release', async t => {
  const noInject = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    injectShare: false,
  });
  await noInject.seedSession('share-no-inject');
  await assert.rejects(noInject.runTurn('share-no-inject', 'first'), /unavailable|UNSUPPORTED|PERMISSION_DENIED|no|group/i);
  assert.equal(noInject.state.starterCalls.length, 0);
  assert.deepEqual(noInject.state.captureRemoteAccessCalls, []);
  assert.deepEqual(noInject.state.fastPolicyCalls, []);
  assert.equal(noInject.peers.ledger.slots.size, 0);
  assert.equal((await readProviderGroupSessionRow(noInject.db, 'share-no-inject'))?.agentDeviceId, null);

  const postGrantUnroutable = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: (_target, _sessionId, executorDeviceId) => executorDeviceId === null,
  });
  await postGrantUnroutable.seedSession('share-no-route-after-grant');
  await assert.rejects(postGrantUnroutable.runTurn('share-no-route-after-grant', 'first'), /no proven session route/i);
  assert.equal(postGrantUnroutable.state.starterCalls.length, 0, 'zero starter sends when post-grant route proof fails');
  assert.equal(postGrantUnroutable.peers.ledger.allocations.length, 1, 'a share slot was allocated before the route proof failed');
  assert.equal(postGrantUnroutable.peers.ledger.releases.length, 1, 'allocated share slot was explicitly released');
  assert.equal(postGrantUnroutable.peers.ledger.slots.size, 0, 'no leaked share slot');
  assert.deepEqual(postGrantUnroutable.state.captureRemoteAccessCalls, []);
  assert.deepEqual(postGrantUnroutable.state.fastPolicyCalls, []);

  const nullExec = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
    executorNull: true,
  });
  await nullExec.seedSession('share-null-exec');
  await assert.rejects(nullExec.runTurn('share-null-exec', 'first'), /unavailable|PRECONDITION_FAILED|PERMISSION_DENIED/i);
  assert.equal(nullExec.state.starterCalls.length, 0);
  assert.equal(nullExec.peers.ledger.slots.size, 0);

  const nullDir = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
    directoryNull: true,
  });
  await nullDir.seedSession('share-null-dir');
  await assert.rejects(nullDir.runTurn('share-null-dir', 'first'), /unavailable|PRECONDITION_FAILED|PERMISSION_DENIED/i);
  assert.equal(nullDir.state.starterCalls.length, 0);
  assert.equal(nullDir.peers.ledger.slots.size, 0);
});

test('revoking share authorization or bumping share epoch post-handoff before send refuses dispatch with zero sends and clean release', async t => {
  for (const mode of ['revoke-shared', 'bump-epoch'] as const) {
    const f = await createJointFixture(t, {
      members: [SHARE_MEMBER],
      routeReady: () => true,
    });
    const id = `share-revoke-${mode}`;
    await f.seedSession(id);
    await assert.rejects(
      f.runTurn(id, 'first', {
        beforeStarter() {
          if (mode === 'revoke-shared') f.peers.share.shared = false;
          else f.peers.share.epoch += 1;
        },
      }),
      /share changed/i,
    );
    assert.equal(f.peers.ledger.allocations.length, 1, `${mode}: a share slot was allocated before the revocation`);
    assert.equal(f.state.starterCalls.length, 0, `${mode}: zero sends after share revocation`);
    assert.deepEqual(f.state.captureRemoteAccessCalls, []);
    assert.deepEqual(f.state.fastPolicyCalls, []);
    assert.equal(f.outbound.executor.authorization(id, SHARE_MEMBER_KEY), null, `${mode}: local share lease cleared`);
    if (mode === 'bump-epoch') {
      assert.equal(f.peers.ledger.releases.length, 1, `${mode}: share lease released cleanly on owner`);
      assert.equal(f.peers.ledger.slots.size, 0, `${mode}: zero leaked slots`);
    } else {
      assert.equal(f.peers.ledger.releases.length, 0, `${mode}: revoked share refuses outbound direct-release`);
    }
  }
});

test('owner change or profile hold post-handoff before send refuses share dispatch with zero sends and clean release', async t => {
  const ownerSwitch = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
  });
  await ownerSwitch.seedSession('share-owner-switch');
  await assert.rejects(
    ownerSwitch.runTurn('share-owner-switch', 'first', {
      beforeStarter() {
        commitVolatileAppSession('cloud', 'owner-other-after-handoff', true);
        ownerSwitch.owner.sync();
      },
    }),
    /lost its owner|authority unavailable|PERMISSION_DENIED|PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/i,
  );
  assert.equal(ownerSwitch.state.starterCalls.length, 0, 'owner switch: zero sends');
  assert.deepEqual(ownerSwitch.state.captureRemoteAccessCalls, []);
  assert.deepEqual(ownerSwitch.state.fastPolicyCalls, []);
  assert.equal(ownerSwitch.peers.ledger.allocations.length, 1, 'owner switch: a share slot was allocated');
  assert.equal(ownerSwitch.peers.ledger.releases.length, 1, 'owner switch: share lease released cleanly');
  assert.equal(ownerSwitch.peers.ledger.slots.size, 0, 'owner switch: zero leaked slots');

  const profileHold = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
  });
  await profileHold.seedSession('share-profile-hold');
  await assert.rejects(
    profileHold.runTurn('share-profile-hold', 'first', {
      beforeStarter() {
        profileHold.state.held = true;
        profileHold.state.holdGen += 1;
        profileHold.profileHolds.notify();
      },
    }),
    /lost its owner|authority unavailable|not writable|PERMISSION_DENIED|PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/i,
  );
  assert.equal(profileHold.state.starterCalls.length, 0, 'profile hold: zero sends');
  assert.deepEqual(profileHold.state.captureRemoteAccessCalls, []);
  assert.deepEqual(profileHold.state.fastPolicyCalls, []);
  assert.equal(profileHold.peers.ledger.allocations.length, 1, 'profile hold: a share slot was allocated');
  assert.equal(profileHold.peers.ledger.releases.length, 1, 'profile hold: share lease released cleanly');
  assert.equal(profileHold.peers.ledger.slots.size, 0, 'profile hold: zero leaked slots');
});

test('mixed group falls back from unavailable shared member to ordinary device member with ordinary access and fast-policy intact', async t => {
  const f = await createJointFixture(t, {
    members: [SHARE_MEMBER, MINI_MEMBER],
    routeReady: () => false,
  });
  const id = 'share-fallback-mini';
  await f.seedSession(id);
  const res = await f.runTurn(id, 'first');
  assert.deepEqual(res.result, { accepted: true });
  assert.equal(res.dispatchedRoute?.agentDeviceId, 'mini');
  assert.equal(res.dispatchedRoute?.memberKey, MINI_MEMBER_KEY);
  assert.deepEqual(f.state.captureRemoteAccessCalls, ['mini'], 'ordinary device member still uses captureRemoteAgentAccess');
  assert.ok(f.state.fastPolicyCalls.some(call => call.peer === 'mini'), 'ordinary device member still binds fast-policy');
  assert.equal(f.state.starterCalls.length, 1);
  assert.equal(f.state.starterCalls[0]?.deviceId, 'mini');
  assert.equal(f.peers.ledger.allocations.length, 0, 'unroutable share never allocated a slot');
});

test('closed executionGate never reads shareExecution and leaves execution dormant', async () => {
  let reads = 0;
  const store = { execution: { executionSources: () => assert.fail('closed gate must not build execution sources') } } as never;
  const open = hostProviderGroupOwnerExecution(
    store,
    {
      executionGate: { open: () => false },
      executionPrerequisites: { acquireAccount: () => null, sessionSwitch: () => null },
      isMakerTurnRunning: () => false,
      deviceLink: () => null,
      shareExecution: () => {
        reads += 1;
        return null;
      },
    },
    null,
  );
  assert.equal(open(), undefined);
  assert.equal(reads, 0, 'closed gate must never read shareExecution');
});

test('owner.close aborts an in-flight share handoff via lifetime signal, drains without deadlock, and leaves zero sends or leaked slots', async t => {
  const preWrite = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
  });
  await preWrite.seedSession('share-inflight-before-write');
  let enteredBeforeWrite!: () => void;
  const beforeWriteEntered = new Promise<void>(resolve => { enteredBeforeWrite = resolve; });
  let releaseBeforeWrite!: () => void;
  const beforeWriteBlocked = new Promise<void>(resolve => { releaseBeforeWrite = resolve; });
  preWrite.peers.wire.beforeWrite = async request => {
    if (request.op !== 'allocate') return;
    enteredBeforeWrite();
    await beforeWriteBlocked;
  };
  const preWriteTurn = preWrite.runTurn('share-inflight-before-write', 'first');
  await beforeWriteEntered;
  const preWriteClose = preWrite.owner.close();
  releaseBeforeWrite();
  await assert.rejects(preWriteTurn, /withdrawn|aborted|unavailable|PRECONDITION_FAILED|PERMISSION_DENIED/i);
  await preWriteClose;
  assert.equal(preWrite.peers.ledger.allocations.length, 0, 'aborted pre-write handoff must cancel before writing allocate');
  assert.equal(preWrite.state.starterCalls.length, 0, 'aborted pre-write handoff must never start remote turn');

  const f = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
  });
  const id = 'share-inflight-close';
  await f.seedSession(id);
  let enteredAllocate!: () => void;
  const allocateEntered = new Promise<void>(resolve => { enteredAllocate = resolve; });
  let releaseAllocate!: () => void;
  const allocateBlocked = new Promise<void>(resolve => { releaseAllocate = resolve; });
  f.peers.ledger.allocateHook = async () => {
    enteredAllocate();
    await allocateBlocked;
  };
  const turnPromise = f.runTurn(id, 'first');
  await allocateEntered;
  const closing = f.owner.close();
  releaseAllocate();
  await assert.rejects(turnPromise, /withdrawn|aborted|unavailable|PRECONDITION_FAILED|PERMISSION_DENIED/i);
  await closing;
  assert.equal(f.state.starterCalls.length, 0, 'aborted in-flight handoff must never start remote turn');
  assert.equal(f.outbound.executor.authorization(id, SHARE_MEMBER_KEY), null, 'aborted handoff must leave no local lease');
  assert.equal(f.peers.ledger.slots.size, 0, 'owner close must leave zero leaked share slots');
});

test('execution hub shareHandoff fails closed when detached, replaced, missing shareAccess, or swapped, while still allowing release', async () => {
  const released: string[] = [];
  const left: string[] = [];
  const handoffCalls: AbortSignal[] = [];
  const raw = {
    unreachable: () => new Set<string>(),
    admit: () => ({
      kind: 'share' as const,
      shareId: SHARE,
      memberKey: SHARE_MEMBER_KEY,
      agentDeviceId: SHARE_AGENT_DEVICE_ID,
      providerId: 'anthropic',
    }),
    handoff: async (_sessionId: string, _admission: unknown, check: () => void, signal: AbortSignal) => {
      handoffCalls.push(signal);
      check();
      return {
        shareId: SHARE,
        sessionId: 's-hub',
        memberKey: SHARE_MEMBER_KEY,
        executorDeviceId: 'exec-1',
        phase: 'granted' as const,
        expiresAt: Date.now() + 60_000,
        assertCurrent() {},
      };
    },
    authorized: () => ({
      shareId: SHARE,
      sessionId: 's-hub',
      memberKey: SHARE_MEMBER_KEY,
      executorDeviceId: 'exec-1',
      phase: 'granted' as const,
      expiresAt: Date.now() + 60_000,
      assertCurrent() {},
    }),
    release: async (sessionId: string) => { released.push(sessionId); },
    leave: (sessionId: string) => { left.push(sessionId); },
  };
  let activeRaw: typeof raw | null = raw;
  const storage = {
    groups: { readProviderGroup: () => null, listProviderGroups: () => ({}) },
    bindings: { readProviderGroupBinding: () => null, isProviderGroupReleased: () => false },
  } as never;
  const hub = createHostProviderGroupExecution(storage);
  const built = hub.executionSources(
    {
      acquireAccount: () => (async () => null) as never,
      deviceAuthorization: () => () => {},
      shareHandoff: () => activeRaw as never,
    },
    () => false,
  );
  const handoff = built?.shareHandoff;
  assert.ok(handoff);
  const config = { strategy: 'order', autoSwitch: true, allowFast: false, members: [SHARE_MEMBER, MINI_MEMBER] } as unknown as ProviderGroupConfig;
  const dummyContext = { sessionId: 's-hub', controller: null, agentKind: 'claude-code', model: MODEL } as never;
  const dummyPicked = { kind: 'member', member: SHARE_MEMBER } as never;
  const dummyAdmission = raw.admit() as never;

  assert.deepEqual(handoff.unreachable(config, dummyContext), new Set([SHARE_MEMBER_KEY]), 'unattached hub excludes share members');
  assert.deepEqual(handoff.admit(dummyPicked, dummyContext), { kind: 'refused', reason: 'unreachable' }, 'unattached hub refuses admit');
  await assert.rejects(handoff.handoff('s-hub', dummyAdmission, () => {}, new AbortController().signal), /PRECONDITION_FAILED/);
  assert.throws(() => handoff.authorized('s-hub', dummyAdmission), /PRECONDITION_FAILED/);
  assert.equal(handoffCalls.length, 0, 'unattached hub never calls raw handoff');

  const detachNoAccess = hub.attach({
    link: () => null,
    held: () => false,
    holdGeneration: () => 0,
    current: () => null,
  });
  assert.deepEqual(handoff.unreachable(config, dummyContext), new Set([SHARE_MEMBER_KEY]), 'hub without shareAccess excludes share members');
  assert.deepEqual(handoff.admit(dummyPicked, dummyContext), { kind: 'refused', reason: 'unreachable' });
  await assert.rejects(handoff.handoff('s-hub', dummyAdmission, () => {}, new AbortController().signal), /PRECONDITION_FAILED/);
  detachNoAccess();

  const hub2 = createHostProviderGroupExecution(storage);
  const detachFirst = hub2.attach({
    link: () => null,
    shareAccess: () => () => {},
    held: () => false,
    holdGeneration: () => 0,
    current: () => null,
  });
  const built2 = hub2.executionSources(
    {
      acquireAccount: () => (async () => null) as never,
      deviceAuthorization: () => () => {},
      shareHandoff: () => activeRaw as never,
    },
    () => false,
  );
  const handoff2 = built2?.shareHandoff;
  assert.ok(handoff2);
  assert.deepEqual(handoff2.unreachable(config, dummyContext), new Set(), 'attached hub with shareAccess allows share member');
  await handoff2.handoff('s-hub', dummyAdmission, () => {}, new AbortController().signal);
  assert.equal(handoffCalls.length, 1);

  activeRaw = null;
  assert.deepEqual(handoff2.unreachable(config, dummyContext), new Set([SHARE_MEMBER_KEY]), 'withdrawn prerequisite fails closed immediately');
  assert.deepEqual(handoff2.admit(dummyPicked, dummyContext), { kind: 'refused', reason: 'unreachable' });
  await assert.rejects(handoff2.handoff('s-hub', dummyAdmission, () => {}, new AbortController().signal), /PRECONDITION_FAILED/);
  assert.throws(() => handoff2.authorized('s-hub', dummyAdmission), /PRECONDITION_FAILED/);
  activeRaw = raw;

  const detachSecond = hub2.attach({
    link: () => null,
    shareAccess: () => () => {},
    held: () => false,
    holdGeneration: () => 0,
    current: () => null,
  });
  assert.deepEqual(handoff2.unreachable(config, dummyContext), new Set([SHARE_MEMBER_KEY]), 'replaced attachment cannot revive old executionSources');
  await assert.rejects(handoff2.handoff('s-hub', dummyAdmission, () => {}, new AbortController().signal), /PRECONDITION_FAILED/);
  assert.throws(() => handoff2.authorized('s-hub', dummyAdmission), /PRECONDITION_FAILED/);
  await handoff2.release('s-hub', dummyAdmission);
  handoff2.leave('s-hub');
  assert.deepEqual(released, ['s-hub']);
  assert.deepEqual(left, ['s-hub']);
  detachFirst();
  detachSecond();
});

test('owner shareAccess fence rejects closed gate, owner change, hold, hold-release generation bump, boundary, writer release, lease revocation, and shareExecution swap directly', async t => {
  const closedGate = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    routeReady: () => true,
    executionGate: { open: () => false },
  });
  const closedShareAccess = closedGate.attachedSources()?.shareAccess;
  assert.ok(closedShareAccess, 'wireHostProviderGroupOwner attaches shareAccess port');
  assert.equal(closedShareAccess(SHARE), null, 'closed executionGate must fail-closed without returning shareAccess');
  assert.equal(closedGate.state.shareExecutionReads, 0, 'closed executionGate must never read shareExecution via shareAccess');

  const cases = [
    'owner-change',
    'profile-hold',
    'hold-release-gen-bump',
    'boundary-pending',
    'writer-release',
    'lease-revoked',
    'share-execution-null',
    'share-execution-swapped',
  ] as const;

  for (const mode of cases) {
    const f = await createJointFixture(t, {
      members: [SHARE_MEMBER],
      routeReady: () => true,
    });
    const shareAccess = f.attachedSources()?.shareAccess;
    assert.ok(shareAccess, `${mode}: shareAccess attached`);
    const assertCurrent = shareAccess(SHARE);
    assert.ok(assertCurrent, `${mode}: initial shareAccess captured`);
    assertCurrent();

    if (mode === 'owner-change') {
      commitVolatileAppSession('cloud', `owner-switched-${mode}`, true);
    } else if (mode === 'profile-hold') {
      f.state.held = true;
    } else if (mode === 'hold-release-gen-bump') {
      f.state.holdGen += 1;
    } else if (mode === 'boundary-pending') {
      f.state.boundaryPending = true;
    } else if (mode === 'writer-release') {
      const activePolicy = f.store.writer.policy();
      assert.ok(activePolicy);
      f.store.writer.release(activePolicy);
    } else if (mode === 'lease-revoked') {
      f.state.leaseValid = false;
    } else if (mode === 'share-execution-null') {
      f.state.shareOverride = null;
    } else if (mode === 'share-execution-swapped') {
      f.state.shareOverride = {
        handoff: { ...f.hostShare.handoff },
        shareAccess: () => () => {},
      };
    }

    assert.throws(
      () => assertCurrent(),
      mode === 'lease-revoked'
        ? /\[PERMISSION_DENIED\] session lease revoked/
        : /\[PERMISSION_DENIED\] Provider group share access lost its owner/,
      `${mode}: captured shareAccess must fail directly`,
    );
    if (mode === 'lease-revoked') {
      assert.equal(shareAccess(SHARE), null, 'lease-revoked: fresh capture must fail-closed');
    }
  }
});

interface FakeSharePortOptions {
  readonly onHandoff?: (sessionId: string, signal: AbortSignal) => Promise<void> | void;
  readonly onRelease?: (sessionId: string) => Promise<void> | void;
  readonly onLeave?: (sessionId: string) => void;
  readonly onDispose?: () => Promise<void> | void;
  readonly omitDispose?: boolean;
}

function createFakeSharePort(options: FakeSharePortOptions = {}) {
  const events: string[] = [];
  let disposeCalls = 0;
  let handoffCalls = 0;
  let releaseCalls = 0;
  let leaveCalls = 0;
  const handoff: HostProviderGroupShareExecutionPort['handoff'] = {
    unreachable: () => new Set<string>(),
    admit: () => ({
      kind: 'share',
      target: {
        shareId: SHARE,
        memberKey: SHARE_MEMBER_KEY,
        agentDeviceId: SHARE_AGENT_DEVICE_ID,
        providerId: 'anthropic',
      },
      access: {
        shareId: SHARE,
        memberId: 'member-1',
        hostDeviceId: 'exec-1',
        accessEpoch: 1,
        revocation: { stamp: 'stamp-1' },
        assertCurrent() {},
      },
      executor: {
        acquire: async () => ({
          shareId: SHARE,
          sessionId: 's-fake',
          memberKey: SHARE_MEMBER_KEY,
          executorDeviceId: 'exec-1',
          phase: 'granted',
          expiresAt: Date.now() + 60_000,
          assertCurrent() {},
        }),
        authorization: () => null,
        release: async () => {},
        leave() {},
      },
      task: {
        agentKind: 'claude-code',
        model: MODEL,
      },
    } as unknown as ReturnType<HostProviderGroupShareExecutionPort['handoff']['admit']>),
    handoff: async (sessionId, _admission, check, signal) => {
      handoffCalls += 1;
      events.push(`handoff-enter:${sessionId}`);
      check();
      await options.onHandoff?.(sessionId, signal);
      signal.throwIfAborted();
      check();
      events.push(`handoff-done:${sessionId}`);
      return true;
    },
    authorized: sessionId => ({
      shareId: SHARE,
      sessionId,
      memberKey: SHARE_MEMBER_KEY,
      executorDeviceId: 'exec-1',
      phase: 'granted',
      expiresAt: Date.now() + 60_000,
      assertCurrent() {},
    }),
    release: async (sessionId) => {
      releaseCalls += 1;
      events.push(`release-enter:${sessionId}`);
      await options.onRelease?.(sessionId);
      events.push(`release-done:${sessionId}`);
    },
    leave: (sessionId) => {
      leaveCalls += 1;
      events.push(`leave:${sessionId}`);
      options.onLeave?.(sessionId);
    },
  };
  const port: HostProviderGroupShareExecutionPort = {
    handoff,
    shareAccess: () => () => {},
    ...(options.omitDispose ? {} : {
      dispose() {
        disposeCalls += 1;
        events.push('dispose');
        return options.onDispose?.();
      },
    }),
  };
  return {
    port,
    events,
    get disposeCalls() { return disposeCalls; },
    get handoffCalls() { return handoffCalls; },
    get releaseCalls() { return releaseCalls; },
    get leaveCalls() { return leaveCalls; },
  };
}

function createFakeAllocation(calls: string[], options: { readonly throwOnClose?: Error } = {}) {
  const acquire = (async () => null) as never;
  const allocator = { readSubscriptionPoolScheduling: async () => null };
  const cooling = { until: 1 } as never;
  const accounts: NonNullable<HostProviderGroupOwnerSources['accounts']> = {
    accountFacts: factory => {
      calls.push('wrap');
      return owner => {
        const source = factory(owner);
        return {
          ...source,
          close() {
            calls.push('facts close');
            source.close();
          },
        };
      };
    },
    acquireAccount: () => acquire,
    allocator: () => allocator as never,
    memoryCooling: () => cooling,
    close() {
      calls.push('accounts close');
      if (options.throwOnClose) throw options.throwOnClose;
    },
  };
  const accountFacts: NonNullable<HostProviderGroupOwnerSources['accountFacts']> = () => ({
    facts: { snapshot: async () => null },
    onAccountChange: () => () => {},
    invalidate() {},
    rejectCredential() {},
    close() {
      calls.push('base facts close');
    },
  }) as never;
  return {
    accounts,
    accountFacts,
    pool: { legacyCanRun: () => true },
  };
}

function createLightweightHarness(t: TestContext, options: {
  readonly sessionSwitch?: () => Promise<void>;
  readonly throwOnCloseAccounts?: Error;
} = {}) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pg-share-dispose-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  const clock = manualTimers();
  const store = createHostProviderGroupStore(clock.timers);
  const profileHolds = createProfileHoldNotifier();
  const calls: string[] = [];
  const alloc = createFakeAllocation(calls, options.throwOnCloseAccounts ? { throwOnClose: options.throwOnCloseAccounts } : {});
  let attachedSources: HostProviderGroupExecutionSources | null = null;
  let detachCalls = 0;
  let remoteAttachCalls = 0;
  let remoteDetachCalls = 0;
  let scopeListenersActive = 0;
  let profileHoldSubscribes = 0;
  let profileHoldUnsubscribes = 0;
  let releaseGatesActive = 0;
  const hooks = {
    throwOnRemoteAttach: null as Error | null,
    throwOnScopeChanged: null as Error | null,
    throwOnSecondProfileHoldSubscribe: null as Error | null,
  };
  const origExecAttach = store.execution.attach.bind(store.execution);
  store.execution.attach = next => {
    attachedSources = next;
    const rawDetach = origExecAttach(next);
    return () => {
      detachCalls += 1;
      rawDetach();
    };
  };
  const origRemoteAttach = store.remote.attach.bind(store.remote);
  store.remote.attach = next => {
    remoteAttachCalls += 1;
    if (hooks.throwOnRemoteAttach) throw hooks.throwOnRemoteAttach;
    const rawDetach = origRemoteAttach(next);
    return () => {
      remoteDetachCalls += 1;
      return rawDetach();
    };
  };
  const origOnScopeChanged = store.onScopeChanged.bind(store);
  store.onScopeChanged = listener => {
    if (hooks.throwOnScopeChanged) throw hooks.throwOnScopeChanged;
    scopeListenersActive += 1;
    const rawOff = origOnScopeChanged(listener);
    let active = true;
    return () => {
      if (active) {
        active = false;
        scopeListenersActive -= 1;
      }
      rawOff();
    };
  };
  const origSubscribe = profileHolds.subscribe.bind(profileHolds);
  profileHolds.subscribe = listener => {
    if (profileHoldSubscribes === 1 && hooks.throwOnSecondProfileHoldSubscribe) {
      throw hooks.throwOnSecondProfileHoldSubscribe;
    }
    profileHoldSubscribes += 1;
    const rawOff = origSubscribe(listener);
    let active = true;
    return () => {
      if (active) {
        active = false;
        profileHoldUnsubscribes += 1;
      }
      rawOff();
    };
  };
  const origAddReleaseGate = profileHolds.addReleaseGate.bind(profileHolds);
  profileHolds.addReleaseGate = gate => {
    releaseGatesActive += 1;
    const rawOff = origAddReleaseGate(gate);
    let active = true;
    return () => {
      if (active) {
        active = false;
        releaseGatesActive -= 1;
      }
      rawOff();
    };
  };
  const services: HostProviderGroupOwnerServices = {
    profileDir,
    serverApi: {} as never,
    sessionControlAdmission: { current: () => null, issue: () => null, assertCurrent() {} } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable() {},
    },
    profileHolds,
    hostLog: { warn() {}, info() {}, error() {} } as never,
    inputQueue: { isHeldForDesktop: () => false, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
    eventHub: { publish() {}, subscribe: () => () => {} } as never,
    agentGraph: null,
    account: { authenticated: false, realm: null },
    ownerConfirmations: null as never,
    captureOwnerCredentials: () => null,
    listProviders: (async () => ({ providers: [] })) as never,
    currentGateway: () => null as never,
    runtime: { owner: null } as never,
    layout: { version: '1' },
    currentDeviceId: 'here',
    providerConfig: null,
  } as unknown as HostProviderGroupOwnerServices;

  const baseSources = (extra: Partial<HostProviderGroupOwnerSources> = {}): HostProviderGroupOwnerSources => ({
    codexRuntime: () => null,
    fastPolicies: () => quietFastPolicies,
    nativeHistoryLink: () => null,
    deviceLink: () => null,
    isProfileHeld: () => false,
    isMakerTurnRunning: () => false,
    isRemoteProviderInvocationAllowed: () => false,
    hostUsageService: () => null,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    pool: alloc.pool,
    accountFacts: alloc.accountFacts,
    accounts: alloc.accounts,
    executionGate: OPEN_EXECUTION_GATE,
    executionPrerequisites: {
      acquireAccount: () => (async () => null) as never,
      sessionSwitch: () => (options.sessionSwitch ? async () => { await options.sessionSwitch!(); } : null),
    },
    ...extra,
  });

  const relocate = (sessionId: string) => store.execution.executionSources(
    {
      acquireAccount: () => (async () => null) as never,
      deviceAuthorization: () => () => {},
      sessionSwitch: () => (options.sessionSwitch ? async () => { await options.sessionSwitch!(); } : null),
    },
    () => false,
  )!.relocate!(
    sessionId,
    { agentKind: 'claude-code', model: MODEL, providerId: 'anthropic', agentDeviceId: 'dev' },
    () => {},
  );

  return {
    cleanup,
    clock,
    store,
    services,
    calls,
    hooks,
    baseSources,
    relocate,
    stats: () => ({
      attachedSources,
      detachCalls,
      remoteAttachCalls,
      remoteDetachCalls,
      scopeListenersActive,
      profileHoldSubscribes,
      profileHoldUnsubscribes,
      releaseGatesActive,
    }),
  };
}

test('owner.close disposes fake shareExecution strictly after execution drain completes and only once on repeated close', async t => {
  const releaseEntered = Promise.withResolvers<void>();
  const releaseGate = Promise.withResolvers<void>();
  const fake = createFakeSharePort({
    onRelease: async () => {
      releaseEntered.resolve();
      await releaseGate.promise;
    },
  });
  const f = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    sharePort: fake.port,
  });
  const id = 'fake-dispose-after-drain';
  await f.seedSession(id);

  const sendFailed = new Error('[PRECONDITION_FAILED] synthetic dispatch failure');
  const turnPromise = f.runTurn(id, 'first', {
    beforeStarter: async () => {
      fake.events.push('send-fail');
      throw sendFailed;
    },
  });
  await releaseEntered.promise;
  fake.events.push('close-started');
  const closingFirst = f.owner.close();
  const closingSecond = f.owner.close();
  assert.equal(closingFirst, closingSecond, 'concurrent repeated close returns the same closing promise');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.disposeCalls, 0, 'dispose must not run while execution drain is still awaiting release');

  releaseGate.resolve();
  await assert.rejects(turnPromise, /synthetic dispatch failure/);
  await closingFirst;
  await f.owner.close();
  assert.equal(fake.disposeCalls, 1, 'repeated owner.close disposes shareExecution exactly once');
  const releaseDoneIndex = fake.events.indexOf(`release-done:${id}`);
  const disposeIndex = fake.events.indexOf('dispose');
  assert.ok(releaseDoneIndex >= 0, 'release must complete before dispose');
  assert.ok(disposeIndex > releaseDoneIndex, `dispose must run strictly after drain/release settles: ${JSON.stringify(fake.events)}`);
});

test('closed executionGate never reads shareExecution during runtime or close, and port swap during drain or held-startup snapshots safely', async t => {
  const closedFake = createFakeSharePort();
  const closed = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    executionGate: { open: () => false },
    sharePort: closedFake.port,
  });
  assert.equal(closed.state.shareExecutionReads, 0, 'closed gate must not read shareExecution on startup');
  assert.equal(closed.attachedSources()?.shareAccess?.(SHARE), null, 'closed gate shareAccess must return null');
  assert.equal(closed.state.shareExecutionReads, 0, 'closed gate shareAccess must not read shareExecution');
  await closed.owner.close();
  assert.equal(closed.state.shareExecutionReads, 0, 'closed gate owner.close must not read shareExecution');
  assert.equal(closedFake.disposeCalls, 0, 'closed gate owner.close must not dispose shareExecution');

  const handoffEntered = Promise.withResolvers<void>();
  const handoffGate = Promise.withResolvers<void>();
  const portA = createFakeSharePort({
    onHandoff: async () => {
      handoffEntered.resolve();
      await handoffGate.promise;
    },
  });
  const portB = createFakeSharePort();
  const swapFixture = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    sharePort: portA.port,
  });
  await swapFixture.seedSession('fake-swap-during-drain');
  const swappingTurn = swapFixture.runTurn('fake-swap-during-drain', 'first');
  await handoffEntered.promise;
  const swapClosing = swapFixture.owner.close();
  swapFixture.state.shareOverride = portB.port;
  handoffGate.resolve();
  await assert.rejects(swappingTurn, /withdrawn|aborted|unavailable|PRECONDITION_FAILED|PERMISSION_DENIED/i);
  await swapClosing;
  assert.equal(portA.disposeCalls, 1, 'old port observed before drain must be disposed');
  assert.equal(portB.disposeCalls, 0, 'new port swapped in during async drain must never be disposed');

  const heldPort = createFakeSharePort();
  const heldFixture = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    initialHeld: true,
    executionGate: OPEN_EXECUTION_GATE,
    sharePort: heldPort.port,
  });
  assert.equal(heldFixture.owner.providerGroup(), null, 'held startup keeps bundle unopened');
  assert.equal(heldFixture.state.shareExecutionReads, 0, 'held startup has not read shareExecution yet');
  const heldClosing = heldFixture.owner.close();
  heldFixture.state.shareOverride = null;
  await heldClosing;
  assert.equal(heldPort.disposeCalls, 1, 'held startup close must synchronously snapshot and dispose shareExecution before slot is cleared');

  let gateOpenThrows = false;
  const gatePort = createFakeSharePort();
  const gateFixture = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    executionGate: {
      open: () => {
        if (gateOpenThrows) throw new Error('executionGate exploded on close');
        return true;
      },
    },
    sharePort: gatePort.port,
    ignoreCleanupCloseError: true,
  });
  assert.ok(gateFixture.attachedSources()?.shareAccess?.(SHARE), 'gateFixture observed gatePort before close');
  assert.ok(gateFixture.state.shareExecutionReads >= 1, 'gatePort was read via shareAccess');
  gateOpenThrows = true;
  await assert.rejects(gateFixture.owner.close(), /executionGate exploded on close/);
  assert.equal(gatePort.disposeCalls, 1, 'already-observed port still disposes when executionGate.open throws during close');

  const shared = createFakeSharePort();
  let wrapperReads = 0;
  const dedupFixture = await createJointFixture(t, {
    members: [SHARE_MEMBER],
    shareExecutionFactory: () => {
      wrapperReads += 1;
      return wrapperReads >= 2
        ? {
          handoff: shared.port.handoff,
          shareAccess: shared.port.shareAccess,
          dispose: undefined,
        }
        : {
          handoff: shared.port.handoff,
          shareAccess: shared.port.shareAccess,
          dispose: shared.port.dispose,
        };
    },
  });
  assert.ok(dedupFixture.attachedSources()?.shareAccess?.(SHARE), 'dedupFixture observed projected wrapper');
  await dedupFixture.owner.close();
  assert.ok(wrapperReads >= 2, 'projection getter was read multiple times across runtime and close');
  assert.equal(shared.disposeCalls, 1, 'subsequent dispose: undefined projection must not clobber real dispose and disposes strictly once');
});

test('shareExecution dispose sync throw, throwing getter, async reject, and bounded timeout all fail owner.close while downstream resources still close', async t => {
  const syncThrowHarness = createLightweightHarness(t);
  const syncPort = createFakeSharePort({
    onDispose: () => {
      throw new Error('sync dispose boom');
    },
  });
  const syncOwner = wireHostProviderGroupOwner(syncThrowHarness.services, syncThrowHarness.store, syncThrowHarness.baseSources({
    shareExecution: () => syncPort.port,
  }));
  await assert.rejects(syncOwner.close(), /sync dispose boom/);
  assert.deepEqual(syncThrowHarness.calls, ['wrap', 'facts close', 'base facts close', 'accounts close']);

  const getterHarness = createLightweightHarness(t);
  const getterBase = createFakeSharePort({ omitDispose: true });
  const throwingGetterPort: HostProviderGroupShareExecutionPort = {
    handoff: getterBase.port.handoff,
    shareAccess: getterBase.port.shareAccess,
    get dispose(): (() => Promise<void> | void) | undefined {
      throw new Error('dispose getter boom');
    },
  };
  const getterOwner = wireHostProviderGroupOwner(getterHarness.services, getterHarness.store, getterHarness.baseSources({
    shareExecution: () => throwingGetterPort,
  }));
  await assert.rejects(getterOwner.close(), /dispose getter boom/);
  assert.deepEqual(getterHarness.calls, ['wrap', 'facts close', 'base facts close', 'accounts close']);

  const asyncResolveHarness = createLightweightHarness(t);
  const asyncResolvePort = createFakeSharePort({
    onDispose: async () => {
      await Promise.resolve();
    },
  });
  const asyncResolveOwner = wireHostProviderGroupOwner(asyncResolveHarness.services, asyncResolveHarness.store, asyncResolveHarness.baseSources({
    shareExecution: () => asyncResolvePort.port,
  }));
  await asyncResolveOwner.close();
  assert.equal(asyncResolvePort.disposeCalls, 1);
  assert.equal(asyncResolveHarness.clock.pending(), 0, 'async resolve clears bounded dispose timer');

  const asyncRejectHarness = createLightweightHarness(t);
  const asyncPort = createFakeSharePort({
    onDispose: async () => {
      throw new Error('async dispose boom');
    },
  });
  const asyncOwner = wireHostProviderGroupOwner(asyncRejectHarness.services, asyncRejectHarness.store, asyncRejectHarness.baseSources({
    shareExecution: () => asyncPort.port,
  }));
  await assert.rejects(asyncOwner.close(), /async dispose boom/);
  assert.equal(asyncRejectHarness.clock.pending(), 0, 'async reject clears bounded dispose timer');
  assert.deepEqual(asyncRejectHarness.calls, ['wrap', 'facts close', 'base facts close', 'accounts close']);

  const timeoutHarness = createLightweightHarness(t);
  const hung = Promise.withResolvers<void>();
  let disposeEntered = false;
  const timeoutPort = createFakeSharePort({
    onDispose: () => {
      disposeEntered = true;
      return hung.promise;
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  timeoutHarness.cleanup.after(() => {
    process.off('unhandledRejection', onUnhandled);
  });
  const timeoutOwner = wireHostProviderGroupOwner(timeoutHarness.services, timeoutHarness.store, timeoutHarness.baseSources({
    shareExecution: () => timeoutPort.port,
  }));
  const closing = timeoutOwner.close();
  await waitFor(() => disposeEntered && timeoutHarness.clock.pending() > 0, 'dispose timeout timer armed');
  timeoutHarness.clock.fire(HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS);
  await assert.rejects(closing, /\[PRECONDITION_FAILED\] Provider group share execution dispose timed out/);
  assert.equal(timeoutOwner.close(), closing, 'repeated close returns the same failed promise after timeout');
  assert.deepEqual(timeoutHarness.calls, ['wrap', 'facts close', 'base facts close', 'accounts close']);
  hung.reject(new Error('late hung dispose rejection'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, [], 'late rejection after bounded dispose timeout must not trigger unhandledRejection');
});

test('concurrent drained failure and shareExecution dispose failure throw AggregateError containing both errors while still closing downstream resources', async t => {
  const stuckSwitch = Promise.withResolvers<void>();
  const h = createLightweightHarness(t, {
    sessionSwitch: () => stuckSwitch.promise,
    throwOnCloseAccounts: new Error('downstream accounts close failed'),
  });
  h.cleanup.after(() => { stuckSwitch.resolve(); });
  const failPort = createFakeSharePort({
    onDispose: async () => {
      throw new Error('share dispose failed alongside drain');
    },
  });
  const owner = wireHostProviderGroupOwner(h.services, h.store, h.baseSources({
    shareExecution: () => failPort.port,
  }));
  h.cleanup.after(async () => {
    await owner.close().catch(() => undefined);
  });

  const moving = h.relocate('s-agg-1');
  await waitFor(() => h.clock.pending() > 0, 'relocate timeout armed');
  h.clock.fire(120_000);
  await assert.rejects(moving, /did not answer in time/);

  const closing = owner.close();
  await waitFor(() => h.clock.pending() > 0, 'drain wait timer armed');
  h.clock.fire(30_000);
  await assert.rejects(
    closing,
    (error: unknown) => {
      assert.ok(error instanceof AggregateError, `expected AggregateError, got ${String(error)}`);
      assert.equal(error.errors.length, 3, `expected 3 aggregated errors, got ${error.errors.length}`);
      assert.ok(
        error.errors.some(item => /did not return after it was given up/.test(String(item))),
        'AggregateError must include execution drain failure',
      );
      assert.ok(
        error.errors.some(item => /share dispose failed alongside drain/.test(String(item))),
        'AggregateError must include shareExecution dispose failure',
      );
      assert.ok(
        error.errors.some(item => /downstream accounts close failed/.test(String(item))),
        'AggregateError must include isolated downstream close failure without skipping relocator close',
      );
      return true;
    },
  );
  assert.equal(failPort.disposeCalls, 1, 'shareExecution dispose still ran after drain failure');
  assert.deepEqual(h.calls, ['wrap', 'facts close', 'base facts close', 'accounts close'], 'downstream pool and accounts still closed');
  const relocator = h.stats().attachedSources?.relocator;
  assert.ok(relocator);
  await assert.rejects(
    relocator.relocate({
      sessionId: 's-agg-after',
      kind: 'claude-code',
      nativeId: 'native-1',
      workingDir: h.services.profileDir,
      fromDevice: null,
      toDevice: 'mini',
      assertCurrent() {},
    }),
    /Native history relocation closed/,
    'relocator still closed after aggregated drain, dispose, and downstream close failures',
  );
});

test('wireHostProviderGroupOwner rolls back relocator, reshare, pool, accounts, and prior hooks on startup failure without disposing shareExecution', async t => {
  const duringWire = createLightweightHarness(t);
  duringWire.hooks.throwOnSecondProfileHoldSubscribe = new Error('boom: wireProviderGroupServices subscribe failed');
  const duringShare = createFakeSharePort();
  assert.throws(
    () => wireHostProviderGroupOwner(duringWire.services, duringWire.store, duringWire.baseSources({
      shareExecution: () => duringShare.port,
    })),
    /boom: wireProviderGroupServices subscribe failed/,
  );
  const duringStats = duringWire.stats();
  assert.equal(duringStats.detachCalls, 1, 'wireProviderGroupServices throw must detach execution hub');
  assert.equal(duringStats.profileHoldUnsubscribes, duringStats.profileHoldSubscribes, 'wireProviderGroupServices throw must unsubscribe all profileHold listeners');
  assert.equal(duringStats.scopeListenersActive, 0, 'wireProviderGroupServices throw must leave zero reshare scope listeners');
  assert.deepEqual(
    duringWire.calls,
    ['wrap', 'facts close', 'base facts close', 'accounts close'],
    'wireProviderGroupServices throw must close pool before closing caller-supplied accounts',
  );
  assert.equal(duringShare.disposeCalls, 0, 'synchronous startup throw must leave shareExecution disposal to caller');
  assert.ok(duringStats.attachedSources?.relocator, 'relocator was created and attached before wireProviderGroupServices threw');
  await assert.rejects(
    duringStats.attachedSources.relocator.relocate({
      sessionId: 's-rollback-wire',
      kind: 'claude-code',
      nativeId: 'native-1',
      workingDir: duringWire.services.profileDir,
      fromDevice: null,
      toDevice: 'mini',
      assertCurrent() {},
    }),
    /Native history relocation closed/,
    'wireProviderGroupServices throw must close relocator',
  );

  const afterWireRemote = createLightweightHarness(t, { throwOnCloseAccounts: new Error('secondary rollback error') });
  let continuityHoldListeners = 0;
  let groupChangeListeners = 0;
  const origGroupChanged = afterWireRemote.store.storage.groups.onProviderGroupChanged.bind(afterWireRemote.store.storage.groups);
  afterWireRemote.store.storage.groups.onProviderGroupChanged = listener => {
    groupChangeListeners += 1;
    const off = origGroupChanged(listener);
    let active = true;
    return () => {
      if (active) {
        active = false;
        groupChangeListeners -= 1;
      }
      off();
    };
  };
  let observedRemoteShareReads = 0;
  let policyWasBoundBeforeThrow = false;
  afterWireRemote.hooks.throwOnRemoteAttach = new Error('boom: remote attach failed');
  const origRemoteAttachSpy = afterWireRemote.store.remote.attach;
  afterWireRemote.store.remote.attach = next => {
    const openedExecution = afterWireRemote.stats().attachedSources?.current();
    policyWasBoundBeforeThrow = openedExecution !== null && afterWireRemote.store.writer.policy() !== null;
    afterWireRemote.stats().attachedSources?.shareAccess?.(SHARE);
    return origRemoteAttachSpy(next);
  };
  const ownerId = `owner-rollback-open-${++seq}`;
  configureAppDataDir(afterWireRemote.services.profileDir);
  commitVolatileAppSession('cloud', ownerId, true);
  afterWireRemote.cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const rollbackDbClient = { db: {} as never, drizzle: {} as never } as never;
  setCurrentDbClient(rollbackDbClient, ownerId);
  afterWireRemote.cleanup.after(() => clearCurrentDbClient(rollbackDbClient));
  const rollbackConfirmations = createHostConfirmations({ current: () => true });
  afterWireRemote.cleanup.after(() => rollbackConfirmations.close());
  const rollbackLease = { profile: afterWireRemote.services.profileDir, assertCurrent() {} };
  (afterWireRemote.services as { sessionControlAdmission: unknown; ownerConfirmations: unknown }).sessionControlAdmission = {
    current: () => rollbackLease,
    issue: () => rollbackLease,
    assertCurrent() {},
  };
  (afterWireRemote.services as { ownerConfirmations: unknown }).ownerConfirmations = rollbackConfirmations;
  afterWireRemote.services.taskWriteAdmission.readOwnerStamp = () => getActiveDataOwnerPushStamp();
  const afterRemoteShare = createFakeSharePort();
  assert.throws(
    () => wireHostProviderGroupOwner(afterWireRemote.services, afterWireRemote.store, afterWireRemote.baseSources({
      continuityHoldHooks: {
        onBeforeProfileHold: () => {
          continuityHoldListeners += 1;
          let active = true;
          return () => {
            if (active) {
              active = false;
              continuityHoldListeners -= 1;
            }
          };
        },
      },
      shareExecution: () => {
        observedRemoteShareReads += 1;
        return afterRemoteShare.port;
      },
    })),
    /boom: remote attach failed/,
    'rollback secondary error must not mask the original startup failure',
  );
  await waitFor(() => afterWireRemote.stats().releaseGatesActive === 0, 'wired.close clears releaseGate on post-wire startup failure');
  const afterRemoteStats = afterWireRemote.stats();
  assert.equal(policyWasBoundBeforeThrow, true, 'bundle actually opened and bound writer policy before remote.attach threw');
  assert.ok(observedRemoteShareReads >= 1, 'shareExecution was actually observed before remote.attach threw');
  assert.equal(afterRemoteStats.detachCalls, 1, 'post-wire throw must detach execution hub');
  assert.equal(continuityHoldListeners, 0, 'post-wire throw must detach continuity hold hooks');
  assert.equal(groupChangeListeners, 0, 'post-wire throw must unsubscribe storage group-changed listeners');
  assert.equal(afterRemoteStats.profileHoldUnsubscribes, afterRemoteStats.profileHoldSubscribes, 'post-wire throw must clear all profileHold listeners');
  assert.equal(afterRemoteStats.scopeListenersActive, 0, 'post-wire throw must leave zero reshare scope listeners');
  assert.equal(afterWireRemote.store.writer.policy(), null, 'post-wire throw must release previously bound writer policy via wired.close');
  assert.deepEqual(
    afterWireRemote.calls,
    ['wrap', 'facts close', 'base facts close', 'accounts close'],
    'post-wire throw must still close pool and accounts',
  );
  assert.equal(afterRemoteShare.disposeCalls, 0, 'post-wire synchronous startup throw must clear observed map without disposing shareExecution');
  assert.ok(afterRemoteStats.attachedSources?.relocator);
  await assert.rejects(
    afterRemoteStats.attachedSources.relocator.relocate({
      sessionId: 's-rollback-remote',
      kind: 'claude-code',
      nativeId: 'native-1',
      workingDir: afterWireRemote.services.profileDir,
      fromDevice: null,
      toDevice: 'mini',
      assertCurrent() {},
    }),
    /Native history relocation closed/,
    'post-wire remote attach throw must close relocator',
  );

  const afterWireReshare = createLightweightHarness(t);
  afterWireReshare.hooks.throwOnScopeChanged = new Error('boom: reshare start scope failed');
  const afterReshareShare = createFakeSharePort();
  assert.throws(
    () => wireHostProviderGroupOwner(afterWireReshare.services, afterWireReshare.store, afterWireReshare.baseSources({
      shareExecution: () => afterReshareShare.port,
    })),
    /boom: reshare start scope failed/,
  );
  await waitFor(() => afterWireReshare.stats().releaseGatesActive === 0, 'wired.close clears releaseGate on reshare.start failure');
  const afterReshareStats = afterWireReshare.stats();
  assert.equal(afterReshareStats.detachCalls, 1, 'reshare.start throw must detach execution hub');
  assert.equal(afterReshareStats.remoteDetachCalls, 1, 'reshare.start throw must detach remote source');
  assert.equal(afterReshareStats.profileHoldUnsubscribes, afterReshareStats.profileHoldSubscribes, 'reshare.start throw must clear all profileHold listeners');
  assert.equal(afterReshareStats.scopeListenersActive, 0, 'reshare.start throw must leave zero scope listeners');
  assert.deepEqual(
    afterWireReshare.calls,
    ['wrap', 'facts close', 'base facts close', 'accounts close'],
    'reshare.start throw must close pool and accounts',
  );
  assert.equal(afterReshareShare.disposeCalls, 0, 'reshare.start throw must not dispose shareExecution');
  assert.ok(afterReshareStats.attachedSources?.relocator);
  await assert.rejects(
    afterReshareStats.attachedSources.relocator.relocate({
      sessionId: 's-rollback-reshare',
      kind: 'claude-code',
      nativeId: 'native-1',
      workingDir: afterWireReshare.services.profileDir,
      fromDevice: null,
      toDevice: 'mini',
      assertCurrent() {},
    }),
    /Native history relocation closed/,
    'reshare.start throw must close relocator',
  );

  const poolThrowHarness = createLightweightHarness(t);
  const poolCalls: string[] = [];
  const poolAlloc = createFakeAllocation(poolCalls);
  assert.throws(
    () => wireHostProviderGroupOwner(poolThrowHarness.services, poolThrowHarness.store, poolThrowHarness.baseSources({
      accounts: poolAlloc.accounts,
      accountFacts: () => ({
        facts: { snapshot: async () => null },
        onAccountChange: () => {
          throw new Error('boom: accountFacts onAccountChange failed');
        },
        invalidate() {},
        rejectCredential() {},
        close() {
          poolCalls.push('base facts close');
        },
      }) as never,
    })),
    /boom: accountFacts onAccountChange failed/,
  );
  assert.deepEqual(
    poolCalls,
    ['wrap', 'facts close', 'base facts close', 'accounts close'],
    'hostProviderGroupOwnerPool failure closes accountFacts once and closes accounts once without double-close',
  );

  const wrapThrowHarness = createLightweightHarness(t);
  let wrapThrowAccountsClosed = 0;
  assert.throws(
    () => wireHostProviderGroupOwner(wrapThrowHarness.services, wrapThrowHarness.store, wrapThrowHarness.baseSources({
      accounts: {
        accountFacts: () => {
          throw new Error('boom: accounts.accountFacts wrap failed');
        },
        acquireAccount: () => (async () => null) as never,
        allocator: () => ({ readSubscriptionPoolScheduling: async () => null }) as never,
        memoryCooling: () => ({ until: 1 }) as never,
        close() {
          wrapThrowAccountsClosed += 1;
        },
      },
    })),
    /boom: accounts.accountFacts wrap failed/,
  );
  assert.equal(wrapThrowAccountsClosed, 1, 'throw during hostProviderGroupOwnerAccountSources still closes caller-supplied accounts once');
});
