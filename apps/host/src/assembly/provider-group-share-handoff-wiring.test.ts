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
  createHostProviderGroupStore, hostProviderGroupOwnerExecution, wireHostProviderGroupOwner,
  type HostProviderGroupOwnerServices, type HostProviderGroupOwnerSources, type HostProviderGroupShareExecutionPort,
} from './provider-group-owner.js';
import { createHostProviderGroupShare, type HostProviderGroupShareDeps } from './provider-group-share-handoff.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';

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
}

async function createJointFixture(t: TestContext, options: JointOptions) {
  const cleanup = lifoCleanup(t);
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
    held: false,
    holdGen: 0,
    boundaryPending: false,
    leaseValid: true,
    captureRemoteAccessCalls: [] as string[],
    fastPolicyCalls: [] as { peer: string; op: string }[],
    starterCalls: [] as { sessionId: string; deviceId: string; providerId: string | undefined }[],
    shareExecutionReads: 0,
    executorNull: options.executorNull ?? false,
    directoryNull: options.directoryNull ?? false,
    shareOverride: undefined as HostProviderGroupShareExecutionPort | null | undefined,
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
        return state.shareOverride === undefined ? hostShare : state.shareOverride;
      },
    }),
  });
  cleanup.after(async () => {
    await owner.close();
  });

  if (options.executionGate === undefined || options.executionGate === OPEN_EXECUTION_GATE) {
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

  return { db, profileDir, owner, store, peers, outbound, state, profileHolds, hostShare, attachedSources: () => attachedSources, seedSession, runTurn };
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
  await assert.rejects(postGrantUnroutable.runTurn('share-no-route-after-grant', 'first'), /no proven session route|unavailable|PRECONDITION_FAILED/i);
  assert.equal(postGrantUnroutable.state.starterCalls.length, 0, 'zero starter sends when post-grant route proof fails');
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
      /share changed|not shared|unavailable|PERMISSION_DENIED|PRECONDITION_FAILED/i,
    );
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
