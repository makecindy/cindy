import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { AutoRetryOutcome } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import type { AutoResumeInfo } from '../../../../../desktop/src/shared/agentInputQueue.js';
import { createParityServer, PARITY_ENDPOINT } from '../../../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { hostOutbound } from '../../../outbound.mjs';
import { createHostServerApi } from '../../../server-api.js';
import { sharingPolicySource } from '../../../test-support/received-shares.js';
import { createProviderGuestCatalog } from '../providerGuestCatalog.js';
import { getActiveDataOwnerPushStamp, getDataOwnerLifetime, activeOwnerScopeKey, isAppSessionBoundaryPending, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { eq } from 'drizzle-orm';
import { PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, type InvokeResultPayload } from '@cindy/device-link';
import { createAvailabilityPolicy } from '../../../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { sessions } from '../../../../../desktop/src/main/localDb/schema.js';
import { readProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/coolingStore.js';
import { providerGroupFailureSignals } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import type { ProviderGroupTurnErrorHooks } from '../../../../../desktop/src/main/provider-group/service.js';
import { readProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { bindModelGroupSession } from '../../../../../desktop/src/main/model-groups/sessionBindings.js';
import { writeModelGroupsConfig } from '../../../../../desktop/src/main/model-groups/store.js';
import { modelGroupCandidateKey } from '../../../../../desktop/src/shared/modelGroups.js';
import { defaultPool, readAccountBinding, updatePool, writeAccountBindings } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { LOCAL, MINI, MINI_KEY, claude, claudeUsage, minicomputer } from '../../../test-support/provider-group-fixture.js';
import type { HostProviderGroupCommandSources } from '../../../assembly/provider-group-command.js';
import { createHostGroupStorage } from '../../../assembly/provider-group-storage.js';
import { hostProviderGroupScheduling } from '../../../assembly/provider-group-scheduling.js';
import { createHostProviderGroupRuntime } from '../../provider-group-runtime.js';
import { createHostProviderExecutionCheck } from '../../send-preflight.js';
import {
  createProviderExecutionCore, type ExecutionTurn, type ProviderExecutionPorts, type ProviderExecutionSources,
} from './executionCore.js';
import { createProviderGroupHostInputs, type ProviderGroupOwnerInputs, type ProviderGroupOwnerServices } from './hostInputsCore.js';
import { createProviderGroupShareHandoff, type ProviderGroupShareExecutor, type ProviderGroupShareGrant, type ProviderGroupShareTarget } from './shareHandoffCore.js';
import { createHostProviderGroupDeviceDispatch } from '../../../assembly/provider-group-device-dispatch.js';
import { createHostProviderGroupShare } from '../../../assembly/provider-group-share-handoff.js';
import { createHostProviderGroupShareRoute } from '../../../assembly/provider-group-share-route.js';
import type { CanStartShare } from './shareRouteReadyCore.js';
import { createHostShareExecutorOutbound } from '../../../assembly/provider-share-executor-outbound.js';
import { OWNER_DEVICE, SHARE as PEER_SHARE, sharePeers } from '../../../test-support/share-executor-peers.js';
import { outboundPayload } from '../../../test-support/share-guest-outbound-owner.js';
import { createProviderGroupRebalanceEligibility, type ProviderGroupEligibilitySources } from './ownerLoadCore.js';
import { createProviderGroupHostRuntime, createProviderGroupWriterSlot } from './hostRuntimeCore.js';
import { quietFastPolicies } from '../../../test-support/quiet-fast-policies.js';

async function openProfile(ownerId = 'owner-a') {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'pg-execution-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  let held = () => false;
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const setDb = (nextOwner = ownerId) => setCurrentDbClient(db, nextOwner);
  const renewDb = (nextOwner: string) => setCurrentDbClient(createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle }), nextOwner);
  setDb();
  return {
    db, profile, lease, ownerId, setDb, renewDb, release: occupancy.release, watch(check: () => boolean) { held = check; },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await db.dispose();
      opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

const channel = 'maker:send';
const accepted = (result: string) => ({ kind: 'completed' as const, result });
const limited = { kind: 'not-started' as const, error: Object.assign(new Error('quota'), { sdkError: 'rate_limit' }) };

const codex = { id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, remoteInvocationEnabled: true,
  agents: ['codex'], auth: { method: 'oauth', native: 'codex' }, routing: { codex: {} },
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
} as unknown as ReturnType<typeof claude>;

const SHARE = { ...LOCAL, key: 'share:a:anthropic', kind: 'share', agentDeviceId: 'share:a' } as const;
const SHARE_CATALOG = { providers: [{ ...claude('anthropic'), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] };
const SHARE_ROW = { shareId: 'a', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: 'owner-desk', deviceName: 'Owner Desk',
  owner: { displayName: 'Owner', avatarUrl: null, region: 'global' as const }, status: 'active' as const, hostOnline: true, hostCapable: true };
const COMPANION = { role: 'canonical', profileStatus: 'active', hiddenAt: null, shadowed: false };
const DESK = { ...MINI, key: 'device:desk:anthropic-desk', agentDeviceId: 'desk', providerId: 'anthropic-desk' };

function attachGuest(t: TestContext, state: { generation: number; held: boolean; lease: boolean }) {
  const upstream = createParityServer(), policy = sharingPolicySource(), docs = createRequestDocumentRegistry();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, before?: () => void) => {
    before?.();
    return upstream.fetch(url, init);
  });
  const service = createProviderGuestCatalog({
    lifetime: new AbortController().signal, holdGeneration: () => state.generation,
    sessionControl: { profile: host.profile, current: () => state.lease ? host.lease : null },
    captureDocument: docs.capture,
    received: {
      serverApi: createHostServerApi({ token: () => 'fixture', refresh: async () => false,
        invalidate: async () => assert.fail('unexpected invalidation'), locale: () => 'en' }),
      authRealm: () => 'global', ownerPushStamp: getActiveDataOwnerPushStamp, endpoint: () => PARITY_ENDPOINT,
      authorityOwnerKey: activeOwnerScopeKey, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
      shareOwnerKey: activeOwnerScopeKey, isAuthenticated: () => !!getActiveDataOwnerPushStamp().dataOwnerId,
      isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held,
      encryptedSharing: () => policy.encrypted, sharingPolicyGeneration: () => policy.generation,
    },
    invokeShare: async () => assert.fail('unexpected share invocation'), changed: () => assert.fail('unexpected change'),
  });
  t.after(service.close);
  async function openWindow() {
    const doc = new AbortController();
    const ctx = { caller: 'local' as const, callerDocument: 'window', owner: getActiveDataOwnerPushStamp(),
      signal: doc.signal, registerReplyCheck() {}, onReplyFinished() {}, assertCallerAuthorized: () => doc.signal.throwIfAborted() };
    docs.bindAuthenticatedRequest(ctx, { document: ctx.callerDocument, connection: Symbol(), owner: ctx.owner, signal: doc.signal });
    await service['maker:provider-share:received-catalogs']([{ includeCatalog: false }], ctx);
    return doc;
  }
  return { service, policy, openWindow, upstream };
}

const DAY = 24 * 60 * 60_000;
const week = (used: number) => ({ updatedAt: Date.now(), fiveHour: null, sevenDay: { utilization: used, resetsAt: (Date.now() + DAY) / 1000 },
  scoped: [], rateLimitStatus: 'allowed', representativeClaim: null });

interface Sources {
  accountSwitch?: ProviderExecutionSources['accountSwitch'];
  execution?: boolean; relocate?: boolean; unusable?: boolean; localReserve?: boolean; lease?: boolean; shares?: boolean;
  shareExecutor?: 'none' | 'reachable' | 'real';
  routeReady?: false | ((target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null) => boolean);
  authorization?: boolean;
  route?: { canStartShare?: CanStartShare; locates?: boolean };
}

async function fixture(t: TestContext, mixed = false, withGuest = false, sources: Sources = {}) {
  const id = 'turn-' + crypto.randomUUID(), ownerId = 'owner-' + id;
  configureHostOwner({ userDataDir: host.profile, ownerId, mode: 'cloud' });
  host.setDb(ownerId);
  const db = host.db.drizzle;
  const state = {
    subscriptions: 0, held: false, generation: 0, writer: true, peerEpoch: 0, authorized: true, sources: [] as unknown[], active: true, lease: true,
    releases: 0, accounts: 0, failures: 0, successes: 0, usage: 0, ready: true, running: 0,
    beforeReserve: () => {}, reply: () => false as boolean,
    localWeek: null as number | null, miniWeek: null as number | null, beforeMiniUsage: () => {},
    relocations: [] as string[], relocateFails: false, relocateFailures: 0, beforeRelocate: () => {}, afterRelocate: () => {}, queued: new Set<string>(),
    miniOnline: true, miniSeenAgo: 0, miniStale: false, desk: false, boundReserve: undefined as boolean | undefined, paused: false,
    afterBoundReserve: async () => {}, localReserve: undefined as boolean | undefined, localReads: [] as unknown[][],
    relocateError: null as Error | null, source: 'user', deviceRevoked: false, onLinkEpoch: () => {},
    beforeBindingWrite: (): void | Promise<void> => {}, afterBindingWrite: (): void | Promise<void> => {},
    recovery: { lease: {} as object, current: true, candidate: true, armed: [] as (number | null)[], cancelled: [] as number[], next: 100, afterRearm: () => {},
      sent: [] as { token: number; info: AutoResumeInfo }[], outcome: 'resumed' as AutoRetryOutcome | Error },
    sleeps: [] as number[], onSleep: async (_ms: number, _signal: AbortSignal) => {},
    share: { calls: [] as string[], releases: [] as string[], grants: new Map<string, ProviderGroupShareGrant>(), fail: false, reachable: true,
      onHandoff: async () => {} },
    cooling: [] as Promise<void>[], opened: [] as ProviderGroupOwnerInputs[], warnings: [] as string[], commands: [] as HostProviderGroupCommandSources[],
  };
  host.watch(() => state.held);
  t.after(() => {
    host.watch(() => false);
    configureHostOwner({ userDataDir: host.profile, ownerId: host.ownerId, mode: 'cloud' });
    host.setDb();
  });
  const providerId = mixed ? 'openai' : 'anthropic';
  await db.insert(sessions).values({
    id, title: id, workingDir: host.profile, status: 'active', createdAt: 1, updatedAt: 1, providerId,
    agentKind: mixed ? 'codex' : 'cc', model: mixed ? 'gpt-4.1-mini' : 'claude-fable-5-2',
  });
  const writer = createProviderGroupWriterSlot();
  const storage = createHostGroupStorage(writer.policy);
  const writeBinding = storage.bindings.writeProviderGroupBinding;
  storage.bindings.writeProviderGroupBinding = async (...args) => {
    await state.beforeBindingWrite();
    await writeBinding(...args);
    await state.afterBindingWrite();
  };
  const availability = createAvailabilityPolicy(async () => assert.fail('unexpected share'));
  const shared = withGuest ? attachGuest(t, state) : undefined;
  const link = {
    async invokeRemoteWorker(peer: string, name: string, args: unknown[], check?: () => void) {
      check?.();
      if (state.desk && peer === 'desk') {
        if (name === 'maker:provider:list') {
          return { ok: true as const, result: { providers: [{ ...claude(DESK.providerId), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] } };
        }
        if (name === 'maker:usage:claude-subscription') return { ok: true as const, result: { providerId: DESK.providerId, ...week(20) } };
      }
      assert.equal(peer, 'mini');
      if (name === PROVIDER_GROUP_REMOTE_CHANNEL && state.boundReserve !== undefined) {
        await state.afterBoundReserve();
        return { ok: true as const, result: { belowReserve: state.boundReserve } };
      }
      if (mixed && name === 'maker:provider:list') return { ok: true as const, result: { providers: [codex] } };
      if (name === 'maker:usage:claude-subscription' && state.miniWeek !== null) {
        state.beforeMiniUsage();
        return { ok: true as const, result: { providerId: MINI.providerId, ...week(state.miniWeek) } };
      }
      const reply = minicomputer(name, args) as InvokeResultPayload;
      if (!state.miniStale || name !== 'maker:provider:list' || !reply.ok) return reply;
      return { ...reply, result: { ...(reply.result as object), providerContinuity: { stale: true, remainingMs: 60_000 } } };
    },
    async listAccountDevices() {
      const device = (deviceId: string, online: boolean, seenAgo: number) => ({ deviceId, name: deviceId === 'mini' ? 'Mini' : 'Desk', platform: 'darwin', appVersion: '9.9.9',
        lastSeenAt: new Date(Date.now() - seenAgo).toISOString(), online, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false });
      return { devices: [device('mini', state.miniOnline, state.miniSeenAgo), ...(state.desk ? [device('desk', true, 0)] : [])] };
    },
    getRemoteLinkCloseEpoch: () => { state.onLinkEpoch(); return state.peerEpoch; },
    onRemoteLinkClosed: () => () => {}, onRemotePushChannel: () => () => {},
    getSelfDeviceId: () => 'fixture-device', remoteAgentTurnRunningProviders: () => [],
    invokeRemoteAgent: async () => assert.fail('unexpected remote agent call'),
  };
  const services = (): ProviderGroupOwnerServices => ({
    usage: {
      readClaudeSubscription: async () => { state.usage++; return state.localWeek === null ? claudeUsage(10, 15) : week(state.localWeek); },
      readAccount: async () => null,
      readCodexRateLimits: async () => null,
    } as unknown as ProviderGroupOwnerServices['usage'],
    providerConfig: null, fastPolicies: quietFastPolicies, confirmations: null, agentGraph: null,
  });
  let owner = services();
  const inputs = createProviderGroupHostInputs({
    owner: () => owner,
    runtime: {
      listLocalProviders: async () => [mixed ? codex : claude('anthropic')], pluginGroups: null, localDeviceName: () => 'fixture',
      localAppVersion: () => '9.9.9', deviceLinkEndpoint: () => 'https://link.invalid', readSubscriptionPoolUsage: async () => undefined,
    },
    readProviderGroupBinding: sessionId => storage.bindings.readProviderGroupBinding(sessionId),
    readSessionRow: sessionId => readProviderGroupSessionRow(db, sessionId, true),
    readPoolView: async () => ({ accounts: [] }),
    readLocalLoadRoutes: async () => [],
    eligibility: {
      isPaused: () => state.paused, readSession: async () => ({ source: state.source, status: 'active' }) as never, isShared: () => false,
      goal: () => ({ ownsAutomaticRecovery: async () => false }), companionShadow: () => () => false, readCompanion: async () => COMPANION,
      ownsCompanionInput: () => state.source === 'bot', ownsScheduledQuotaInput: () => false,
    },
    ownerKey: activeOwnerScopeKey,
    currentDeviceId: () => 'fixture-device',
    credentials: () => null,
    isQueuedTurnRunning: sessionId => state.queued.has(sessionId),
    captureBroadcastScope: () => () => true,
    publish: () => {},
    tapBroadcast: () => {},
  });
  const ports = {
    assertDeviceAuthorized(peer: string, command: string, sessionId: string, source?: unknown) {
      state.sources.push(source);
      if (!state.authorized || state.deviceRevoked || peer !== 'controller' || command !== channel || sessionId !== id) throw new Error('device revoked');
    },
    isMakerTurnRunning: (_sessionId: string) => false,
    async reserveTarget(...[turn, route, check]: Parameters<ProviderExecutionSources['reserveTarget']>) {
      check();
      state.beforeReserve();
      if (!state.ready) return null;
      return {
        assertCurrent() { if (!state.ready) throw new Error('target lost'); },
        async persistRoute(beforeWrite: () => void) {
          beforeWrite();
          db.update(sessions).set({ providerId: route.providerId, agentDeviceId: route.agentDeviceId }).where(eq(sessions.id, turn.sessionId)).run();
        },
        release() { state.releases++; },
      };
    },
    acquireAccount: (async (pool, model, keys, control, opts, check) => {
      check();
      assert.equal(control, false);
      assert.equal(opts.includeApiKeys, true);
      const key = apiKeyPoolMembers(pool)[0]!;
      const accountId = opts.accountId ?? (opts.exclude.has(key.id) ? 'default' : key.id);
      return {
        accountId, apiConnectionId: accountId === key.id ? key.connectionId : undefined,
        async bind(requested, guard) {
          assert.deepEqual(requested, keys);
          await writeAccountBindings(keys, 'openai', accountId, pool, guard);
        },
        assertDispatchable: selected => assert.equal(selected, model),
        running: value => { state.running += value ? 1 : -1; },
        release: () => { state.accounts++; }, observeFailure() { state.failures++; return true; }, observeSuccess() { state.successes++; },
      };
    }) as ProviderExecutionSources['acquireAccount'],
  };
  const peers = sources.shareExecutor === 'real' ? sharePeers(t, { executorDevice: 'exec-1',
    ...sources.route ? { extraExecutors: ['exec-2'], locates: sources.route.locates !== false } : {} }) : null;
  const sys = peers ? createHostShareExecutorOutbound(peers.deps) : null;
  if (sys) t.after(() => sys.dispose());
  const fake: ProviderGroupShareExecutor = {
    reachable: () => state.share.reachable,
    authorization: (sessionId, memberKey) => sources.authorization === false ? null : state.share.grants.get(sessionId + memberKey) ?? null,
    async handoff(sessionId, target) {
      state.share.calls.push(`${sessionId} ${target.agentDeviceId}`);
      await state.share.onHandoff();
      if (state.share.fail) throw new Error('[REMOTE_AGENT_UNAVAILABLE] the shared computer did not start');
      state.share.grants.set(sessionId + target.memberKey, { shareId: target.shareId, sessionId, memberKey: target.memberKey, executorDeviceId: 'exec-1',
        phase: 'granted', expiresAt: Date.now() + 30 * 60_000, assertCurrent() {} });
    },
    async release(sessionId, target) {
      state.share.releases.push(`${sessionId} ${target.agentDeviceId}`);
      state.share.grants.delete(sessionId + target.memberKey);
    },
  };
  const readTask = (sessionId: string) => db.select().from(sessions).where(eq(sessions.id, sessionId)).get() ?? null;
  const realRoute = peers && sys && sources.route ? createHostProviderGroupShareRoute({
    held: () => state.held, holdGeneration: () => state.generation, executor: () => sys.executor, shareDirectory: () => peers.deps.shareDirectory(),
    ...sources.route.canStartShare ? { canStartShare: sources.route.canStartShare } : {},
  }) : null;
  const realShare = peers && sys ? createHostProviderGroupShare({
    writable: () => peers.share.writable, executor: () => sys.executor, shareDirectory: () => peers.deps.shareDirectory(), readTask, now: peers.deps.now,
    ...sources.routeReady === false ? {} : { routeReady: sources.routeReady ?? (() => true) }, ...realRoute ?? {},
  }) : null;
  const dispatch = realShare ? createHostProviderGroupDeviceDispatch({
    link: () => null, shareAccess: realShare.shareAccess, held: () => state.held, holdGeneration: () => state.generation, storage,
  }) : null;
  const execution: ProviderExecutionSources = {
    assertDeviceAuthorized: (...args) => ports.assertDeviceAuthorized(...args),
    acquireAccount: (...args) => ports.acquireAccount(...args),
    reserveTarget: (...args) => dispatch ? dispatch.reserveTarget(...args) : ports.reserveTarget(...args),
    isMakerTurnRunning: sessionId => ports.isMakerTurnRunning(sessionId),
    async sleep(ms, signal) {
      state.sleeps.push(ms);
      await state.onSleep(ms, signal);
    },
    ...(sources.localReserve === false ? {} : {
      async readBoundSubscriptionBelowReserve(...args) {
        state.localReads.push(args);
        return state.localReserve;
      },
    }),
    ...(realShare ? { shareHandoff: realShare.handoff } : sources.shareExecutor ? {
      shareHandoff: createProviderGroupShareHandoff({
        captureAccess: () => ({ assertCurrent() {} }),
        readTask,
        ...sources.routeReady === false ? {} : { routable: sources.routeReady ?? (() => true) },
        executor: () => sources.shareExecutor === 'reachable' ? fake : null,
      }),
    } : {}),
    ...(sources.accountSwitch ? { accountSwitch: sources.accountSwitch } : {}),
    ...(sources.lease === false ? {} : {
      recoveryLease: {
        leaseRecovery: (sessionId, token) => sessionId === id && token === 7 && state.recovery.current && state.recovery.candidate ? state.recovery.lease : null,
        isLeaseCurrent: (sessionId, lease) => sessionId === id && state.recovery.current && lease === state.recovery.lease,
        rearmContinue(sessionId, lease, resumeAt) {
          if (sessionId !== id || !state.recovery.current || lease !== state.recovery.lease) return null;
          state.recovery.candidate = false;
          state.recovery.armed.push(resumeAt);
          state.recovery.afterRearm();
          return ++state.recovery.next;
        },
        async continueSession(_sessionId, token, info) {
          state.recovery.sent.push({ token, info });
          if (state.recovery.outcome instanceof Error) throw state.recovery.outcome;
          return state.recovery.outcome;
        },
        cancelContinue: (_sessionId, token) => { state.recovery.cancelled.push(token); },
      },
    }),
    ...(sources.relocate === false ? {} : {
      async relocate(sessionId, route, check) {
        state.beforeRelocate();
        check();
        state.relocations.push(`${sessionId} ${route.providerId} ${route.agentDeviceId}`);
        if (state.relocateFails) throw new Error('history copy failed');
        if (state.relocateFailures > 0) {
          state.relocateFailures--;
          throw state.relocateError ?? new Error('history copy failed');
        }
        db.update(sessions).set({ providerId: route.providerId, agentDeviceId: route.agentDeviceId }).where(eq(sessions.id, sessionId)).run();
        state.afterRelocate();
        check();
      },
    }),
  };
  const scheduling = hostProviderGroupScheduling({ subscribe: () => { state.subscriptions++; return () => { state.subscriptions--; }; } }, storage);
  const invalidated = new Set<() => void>();
  const runtime = createProviderGroupHostRuntime({
    profileDir: host.profile,
    scope: {
      readOwnerStamp: getActiveDataOwnerPushStamp, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
      admission: () => (state.lease ? host.lease : null), isHeldForDesktop: () => state.held, profileHoldGeneration: () => state.generation,
      assertWritable: () => { if (!state.writer) throw new Error('writer lost'); },
      deviceLink: () => link as never,
      onInvalidated(listener) { invalidated.add(listener); return () => { invalidated.delete(listener); }; },
    },
    storage,
    writer,
    withAvailabilityPolicyMutation: availability.withAvailabilityPolicyMutation,
    inputs: { generation: inputs.generation, open: opener => { const opened = inputs.open(opener); state.opened.push(opened); return opened; } },
    scheduling: {
      ...scheduling,
      writeCooling(value, check) {
        const write = scheduling.writeCooling(value, check);
        state.cooling.push(write);
        return write;
      },
    },
    ...(sources.execution === false ? {} : { execution }),
    createAccounts: () => ({}) as never,
    share: {
      receivedShares: () => {
        if (sources.shares) return { list: () => [SHARE_ROW, { ...SHARE_ROW, shareId: PEER_SHARE }], accessEpoch: () => 1, state: () => 'confirmed', requests: () => ({ refresh: async () => {} }) };
        const received = shared?.service.receivedShares;
        return received ? {
          list: options => received.list(options), accessEpoch: shareId => received.accessEpoch(shareId), state: () => received.state(),
          requests: () => ({ refresh: async () => {} }),
        } : null;
      },
      shareDirectory: () => sources.shares ? {
        captureShareGuestAccess: () => ({ assertCurrent() {} }) as never,
        readCatalog: async (_shareId, _args, guard) => { guard.assertCurrent(); return { ok: true as const, result: SHARE_CATALOG }; },
      } : null,
      onReceivedChanged: () => () => {},
      shareChanged: () => {},
    },
    cutover: () => ({ remote: {} }) as never,
    createRuntime: deps => createHostProviderGroupRuntime(sources.unusable ? { ...deps, scheduling: Object.assign({}, deps.scheduling) } : deps),
    createCommand(command) {
      state.commands.push(command);
      return { command: async () => null, close: async () => {} };
    },
    warn: code => { state.warnings.push(code); },
  });
  t.after(runtime.dispose);
  async function next() {
    await runtime.drained();
    return runtime.current() ?? assert.fail('the group owner did not open');
  }
  const bundle = await next();
  if (mixed) {
    await updatePool('openai', () => defaultPool());
    await saveApiKeyPoolMembers(providerId, [{ connectionId: 'work-key' }], host.lease.assertCurrent);
  } else {
    await storage.groups.writeProviderGroup(providerId, { members: [LOCAL, shared ? SHARE : MINI], autoSwitch: true });
  }
  const core = bundle.execution!;
  const abort = new AbortController();
  const row = async () => (await readProviderGroupSessionRow(db, id))!;
  const turn: ExecutionTurn = {
    sessionId: id, source: null, phase: 'first', signal: abort.signal, row: await row(),
    assertSessionCurrent() { if (!state.active) throw new Error('session changed'); },
    assertCallerCurrent() { if (!state.authorized) throw new Error('caller revoked'); },
    registerReplyCheck: check => { state.reply = check; },
  };
  const preflight = createHostProviderExecutionCheck({ hostProviderGroups: storage.groups, hostProviderBindings: storage.bindings });
  assert.throws(() => preflight(id, providerId), /UNSUPPORTED_CAPABILITY/);
  function retire() {
    owner = services();
    for (const listener of [...invalidated]) listener();
  }
  return {
    state, turn, core, bundle, runtime, row, ports, execution, storage, writer, id, ownerId, abort, shared, next, retire, peers, sys, dispatch, db,
    binding: () => storage.bindings.readProviderGroupBinding(id),
  };
}

test('one guest keeps local execution and directory consistent through policy changes and last window retirement', async t => {
  const { shared, core, turn, row, storage, binding, state } = await fixture(t, false, true);
  const { service, policy, openWindow, upstream } = shared!;
  const { directory } = core.runtime, shares = service.receivedShares;
  const group = storage.groups.readProviderGroup('anthropic')!;
  async function verify(mode: 'inactive' | 'retained' | 'confirmed') {
    const live = mode === 'confirmed';
    if (binding()) await storage.bindings.writeProviderGroupBinding(turn.sessionId, null, Date.now(), host.lease.assertCurrent);
    assert.equal(binding(), null);
    assert.equal(await core.execute({ ...turn, row: await row() }, async (route, send) => {
      send();
      return accepted(route.memberKey!);
    }), 'local');
    assert.equal(binding()?.memberKey, 'local');
    assert.equal(shares.state(), live ? 'confirmed' : 'unavailable');
    assert.deepEqual(shares.list().map(s => s.shareId), live ? ['a'] : []);
    assert.deepEqual(shares.list({ retainUnavailable: true }).map(s => s.shareId), mode === 'inactive' ? [] : ['a']);
    assert.equal(directory.memberLabel(SHARE), live ? 'Owner' : '');
    const candidates = await directory.listCandidates('anthropic', group);
    assert.deepEqual(candidates.map(c => [c.key, c.label, c.blocked]), [
      [MINI_KEY, 'Mini', undefined], ...(live ? [[SHARE.key, 'Owner', 'member']] : []),
    ]);
    if (!live) {
      const members = await directory.resolveMembers('anthropic', group);
      const shown = members.find(m => m.member.key === SHARE.key);
      assert.deepEqual([shown?.state, shown?.reason], ['offline', undefined], 'an unconfirmed share shows offline, not removed');
      assert.equal(await directory.probe(SHARE.agentDeviceId, SHARE.providerId, { agentKind: 'acp' }),
        mode === 'retained' ? 'offline' : 'unavailable');
    }
  }
  await verify('inactive');
  upstream.reply({ rows: ['a'] });
  service.start();
  await service.refresh();
  await verify('confirmed');
  const epoch = shares.accessEpoch('a');
  policy.set(true);
  await verify('retained');
  assert.ok(shares.accessEpoch('a') > epoch);
  policy.set(false);
  await verify('retained');
  assert.equal(upstream.hits, 1);
  upstream.reply({ rows: ['a'] });
  await service.refresh();
  await verify('confirmed');
  const doc = await openWindow();
  doc.abort();
  assert.equal(service.active(), false);
  await verify('inactive');
  upstream.reply({ rows: ['a'] });
  await openWindow();
  await verify('confirmed');
  assert.equal(upstream.hits, 3);
  state.lease = false;
  assert.throws(() => directory.memberLabel(SHARE));
  state.lease = true;
  configureHostOwner({ userDataDir: host.profile, ownerId: 'other', mode: 'cloud' });
  assert.throws(() => shares.list());
  assert.throws(() => shares.list({ retainUnavailable: true }));
});

test('first launch binds the selected member, continuation stays pinned and completed hold still delivers', async t => {
  const { core, turn, state, binding, row } = await fixture(t);
  assert.equal(await core.execute(turn, async (route, send) => {
    assert.equal(route.memberKey, 'local');
    assert.equal(binding()?.memberKey, route.memberKey);
    send();
    assert.throws(send);
    return accepted('first');
  }), 'first');
  assert.ok(state.usage > 0);
  assert.equal(core.runtime.router.running('anthropic', 'local'), 0);
  assert.equal(await core.execute({ ...turn, row: await row(), phase: 'continue' }, async (route, send) => {
    assert.equal(route.memberKey, 'local');
    send();
    state.held = true; state.generation++;
    return accepted('continued');
  }), 'continued');
  assert.equal(state.reply(), true);
  assert.equal(state.releases, 2);
  state.authorized = false;
  assert.equal(state.reply(), false);
});

test('explicit failed start cools local on disk and retries on the other computer only once', async t => {
  const { core, turn, state, binding, row } = await fixture(t);
  const attempts: string[] = [];
  let stale!: () => void;
  const result = await core.execute({ ...turn, phase: 'retry' }, async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.memberKey === 'local') { stale = send; return limited; }
    assert.throws(stale);
    send();
    return accepted('switched');
  });
  assert.equal(result, 'switched');
  assert.deepEqual(attempts, ['local', MINI_KEY]);
  assert.equal(binding()?.memberKey, MINI_KEY);
  assert.equal((await row()).agentDeviceId, 'mini');
  assert.equal(state.cooling.length, 1);
  await Promise.all(state.cooling);
  assert.ok(readProviderGroupCooling().anthropic?.local);
  assert.ok(fs.statSync(ownerScopedUserDataPath('provider-group-cooling.json')).size > 0);
  assert.equal(state.releases, 2);
});

test('mixed pool switches API key to subscription and pins the native continuation', async t => {
  const { core, turn, state, id } = await fixture(t, true);
  const attempts: string[] = [];
  await core.execute(turn, async (route, send) => {
    assert.equal(state.running, 1);
    assert.equal(readAccountBinding('task:' + id, 'openai')?.accountId, route.accountId);
    attempts.push(route.apiConnectionId ?? route.accountId!);
    if (route.apiConnectionId) return limited;
    send();
    return accepted('ok');
  });
  assert.deepEqual(attempts, ['work-key', 'default']);
  assert.deepEqual([state.accounts, state.running, state.failures, state.successes], [2, 0, 1, 1]);
  host.db.drizzle.update(sessions).set({ sdkSessionId: 'thread' }).where(eq(sessions.id, id)).run();
  await core.execute({ ...turn, phase: 'continue', row: { ...turn.row, sdkSessionId: 'thread' } }, async (route, send) => {
    send(); assert.equal(route.accountId, 'default'); return accepted('continued');
  });
  assert.equal(readAccountBinding('native:thread', 'openai')?.accountId, 'default');
  assert.equal(state.accounts, 3);
});

test('device source preserves authorization, rejects stale callbacks and never grants shared peers', async t => {
  const { core, state, turn } = await fixture(t);
  const device = { controllerDeviceId: 'controller', channel };
  await assert.rejects(core.execute({ ...turn, source: device }, async () => assert.fail()));
  await runDeviceLinkInvokeContext(device, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async (_, send) => { send(); return accepted('reply'); }));
  assert.equal(state.reply(), true);
  state.peerEpoch++;
  assert.equal(state.reply(), false);
  await assert.rejects(runDeviceLinkInvokeContext({ ...device, sharedTask: {} as never }, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async () => assert.fail())));
  await assert.rejects(runDeviceLinkInvokeContext(device, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async (_, send) => {
    state.peerEpoch++; send(); return accepted('invalid');
  })));
});

test('every device authorization of a turn, including the reply check after the invoke scope ends, carries that invoke object', async t => {
  const { core, state, turn } = await fixture(t);
  let invoked: ReturnType<typeof getDeviceLinkInvokeContext> = null;
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel }, () => {
    invoked = getDeviceLinkInvokeContext();
    return core.execute({ ...turn, source: invoked }, async (_, send) => { send(); return accepted('reply'); });
  });
  const during = state.sources.length;
  assert.ok(during > 0);
  assert.equal(state.reply(), true);
  assert.ok(state.sources.length > during);
  assert.ok(invoked && state.sources.every(source => source === invoked));
});

for (const lost of ['hold', 'writer', 'lease', 'session', 'database', 'document', 'target'] as const) {
  test('no binding on revoked ' + lost + ' after routing', async t => {
    const { core, turn, state, binding, abort } = await fixture(t);
    state.beforeReserve = () => {
      if (lost === 'hold') state.generation++;
      if (lost === 'writer') state.writer = false;
      if (lost === 'lease') state.lease = false;
      if (lost === 'session') state.active = false;
      if (lost === 'database') clearCurrentDbClient();
      if (lost === 'document') abort.abort();
      if (lost === 'target') state.ready = false;
    };
    let calls = 0;
    await assert.rejects(core.execute(turn, async () => { calls++; return accepted('bad'); }));
    assert.equal(calls, 0);
    assert.equal(binding(), null);
    assert.equal(state.releases, lost === 'target' ? 0 : 1);
  });
}

test('no second flight, replay on ambiguous failure, or dispatch through a read-only runtime', async t => {
  const { core, turn, state, bundle, runtime, storage, execution } = await fixture(t);
  const ports: ProviderExecutionPorts = {
    ...execution, profileDir: host.profile, admission: () => host.lease, held: () => false, holdGeneration: () => 0, live: () => true,
    assertExclusiveWriter() {}, storage, runtime: bundle.runtime, scheduling: bundle.scheduling, rebalance: bundle.rebalance,
    locator: { resolveImplicitProvider: async () => null, localDeviceId: () => null }, isEligible: async () => true,
  };
  createProviderExecutionCore(ports).close();
  assert.throws(() => createProviderExecutionCore({ ...ports, scheduling: { ...bundle.scheduling } }), /authority/);
  assert.throws(() => createProviderExecutionCore({ ...ports, live: () => false }), /authority/);
  await assert.rejects(core.execute({ ...turn, row: { ...turn.row, model: 'other' } }, async () => assert.fail()));
  await assert.rejects(core.execute(turn, async (_, send) => {
    await assert.rejects(core.execute(turn, async () => assert.fail()), /authority/);
    send();
    throw limited.error;
  }), /quota/);
  assert.equal(state.releases, 1);
  assert.equal(core.runtime.router.coolingUntil('anthropic', 'local'), null);
  assert.equal(state.subscriptions, 1);
  core.close();
  core.close();
  await assert.rejects(core.execute(turn, async () => assert.fail()), /authority/);
  await runtime.dispose();
  assert.equal(state.subscriptions, 0);
});

test('a hold under the actual mutation lock prevents publication even after admission', async t => {
  const { core, turn, state, binding } = await fixture(t);
  const lock = ownerScopedUserDataPath('provider-group-mutation.lock');
  let triggered = false;
  const read = fs.existsSync;
  const watch = () => {
    if (read(lock)) triggered = true;
    return triggered;
  };
  host.watch(watch);
  await assert.rejects(core.execute(turn, async () => assert.fail()));
  assert.ok(triggered);
  assert.equal(state.releases, 1);
  assert.equal(binding(), null);
});

test('old document or lease cannot receive completed mixed results and failure releases the account', async t => {
  const { core, turn, state, abort, next } = await fixture(t, true);
  await assert.rejects(core.execute(turn, async (_, send) => {
    send();
    state.lease = false;
    return accepted('lost');
  }));
  assert.deepEqual([state.accounts, state.running, state.releases], [1, 0, 1]);
  state.lease = true;
  await (await next()).execution!.execute(turn, async (_, send) => {
    send();
    state.held = true;
    return accepted('done');
  });
  assert.equal(state.reply(), true);
  abort.abort();
  assert.equal(state.reply(), false);
});

test('paused mixed member and inconsistent native history fail before send without a leaked reservation', async t => {
  const { id, core, turn, state } = await fixture(t, true);
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key', paused: true }], host.lease.assertCurrent);
  let called = 0;
  const send = async () => { called++; return accepted('bad'); };
  await assert.rejects(core.execute(turn, send), /Mixed pool/);
  assert.equal(state.accounts, 1);
  assert.equal(readAccountBinding('task:' + id, 'openai'), undefined);
  await writeAccountBindings(['task:' + id], 'openai', 'default');
  await writeAccountBindings(['native:thread'], 'openai', apiKeyPoolMembers('openai')[0]!.id);
  host.db.drizzle.update(sessions).set({ sdkSessionId: 'thread' }).where(eq(sessions.id, id)).run();
  await assert.rejects(core.execute({ ...turn, phase: 'continue', row: { ...turn.row, sdkSessionId: 'thread' } }, send), /Mixed pool/);
  assert.equal(readAccountBinding('task:' + id, 'openai')?.accountId, 'default');
  assert.equal(called, 0);
});

test('settlement keeps a completed answer after target retirement without crediting stale accounts', async t => {
  const { core, turn, state } = await fixture(t, true);
  assert.equal(await core.execute(turn, async (_, send) => {
    send();
    state.ready = false;
    return accepted('finished');
  }), 'finished');
  assert.equal(state.successes, 0);
  assert.equal(state.reply(), true);
  state.lease = false;
  assert.equal(state.reply(), false);
});

async function remoteFirst(t: TestContext) {
  const f = await fixture(t);
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: MINI_KEY },
    Date.now(), host.lease.assertCurrent);
  host.db.drizzle.update(sessions).set({ providerId: MINI.providerId, agentDeviceId: 'mini' }).where(eq(sessions.id, f.id)).run();
  return { ...f, turn: { ...f.turn, phase: 'retry' as const, row: await f.row() } };
}

test('settlement retries an explicit remote refusal on local after the old device disconnected', async t => {
  const { core, turn, state, row, binding } = await remoteFirst(t);
  const attempts: string[] = [];
  const result = await core.execute(turn, async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.agentDeviceId) {
      state.peerEpoch++;
      return limited;
    }
    send();
    return accepted('local');
  });
  assert.deepEqual(attempts, [MINI_KEY, 'local']);
  assert.equal(result, 'local');
  assert.equal(binding()?.memberKey, 'local');
  assert.equal((await row()).agentDeviceId, null);
  assert.equal(state.reply(), true);
  assert.equal(state.releases, 2);
});

async function mixedGroup(t: TestContext, autoSwitch = true) {
  const f = await fixture(t, true);
  await f.storage.groups.writeProviderGroup('openai', {
    members: [{ ...LOCAL, providerId: 'openai' }, { ...MINI, providerId: 'openai', key: 'device:mini:openai' }],
    autoSwitch,
  });
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'openai', memberKey: 'local' },
    Date.now(), host.lease.assertCurrent);
  return f;
}

test('settlement advances to a device after the local mixed pool runs out', async t => {
  const { core, turn, ports, state, binding } = await mixedGroup(t);
  const acquire = ports.acquireAccount;
  const attempts: string[] = [];
  ports.acquireAccount = async (...args) => args[4].exclude.size ? null : acquire(...args);
  const result = await core.execute(turn, async (route, send) => {
    attempts.push(route.memberKey!);
    if (!route.agentDeviceId) return limited;
    send();
    return accepted('other');
  });
  assert.equal(result, 'other');
  assert.deepEqual(attempts, ['local', 'device:mini:openai']);
  assert.equal(binding()?.memberKey, 'device:mini:openai');
  assert.deepEqual([state.accounts, state.running, state.releases], [1, 0, 3]);
});

test('settlement releases a failed running registration without decrementing another task', async t => {
  const { core, turn, ports, state } = await fixture(t, true);
  const acquire = ports.acquireAccount;
  const cause = new Error('running failed');
  ports.acquireAccount = async (...args) => {
    const account = (await acquire(...args))!;
    return { ...account,
      running(on) { if (on) throw cause; account.running(false); },
      release() { account.release(); throw new Error('secondary cleanup failure'); },
    };
  };
  await assert.rejects(core.execute(turn, async () => assert.fail()), error => error === cause);
  assert.deepEqual([state.running, state.accounts, state.releases], [0, 1, 1]);
});

test('settlement keeps the result after a policy change but delivery still requires session and owner authority', async t => {
  const { core, turn, state } = await fixture(t, true);
  assert.equal(await core.execute(turn, async (_, send) => {
    send();
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key', paused: true }], host.lease.assertCurrent);
    return accepted('real');
  }), 'real');
  assert.equal(state.successes, 0);
  assert.equal(state.reply(), true);
  for (const key of ['active', 'writer', 'authorized', 'lease'] as const) {
    state[key] = false;
    assert.equal(state.reply(), false, key);
    state[key] = true;
  }
  host.setDb();
  assert.equal(state.reply(), false);
});

for (const reason of ['unknown', 'completed', 'writer', 'caller', 'owner', 'hold', 'local', 'session'] as const) {
  test('settlement never replays a disconnected turn on ' + reason, async t => {
    const { core, turn, state, binding, id } = await remoteFirst(t);
    let attempts = 0;
    await assert.rejects(core.execute(turn, async (_, send) => {
      attempts++;
      send();
      state.peerEpoch++;
      if (reason === 'unknown') throw limited.error;
      if (reason === 'completed') return accepted('lost');
      if (reason === 'writer') state.writer = false;
      if (reason === 'caller') state.authorized = false;
      if (reason === 'owner') configureHostOwner({ userDataDir: host.profile, ownerId: 'next', mode: 'cloud' });
      if (reason === 'hold') state.generation++;
      if (reason === 'local') state.ready = false;
      if (reason === 'session') host.db.drizzle.update(sessions).set({ model: 'changed' }).where(eq(sessions.id, id)).run();
      return limited;
    }));
    assert.equal(attempts, 1);
    assert.equal(state.reply(), false);
    if (reason !== 'owner') assert.equal(binding()?.memberKey, MINI_KEY);
  });
}

test('settlement skips a depleted local pool once and stops after the last device refuses', async t => {
  const { core, turn, ports, state } = await mixedGroup(t);
  let acquisitions = 0;
  ports.acquireAccount = async () => {
    acquisitions++;
    throw new Error('No subscription account is available');
  };
  const attempted: string[] = [];
  await assert.rejects(core.execute(turn, async route => {
    attempted.push(route.memberKey!);
    return limited;
  }));
  assert.deepEqual(attempted, ['device:mini:openai']);
  assert.deepEqual([acquisitions, state.releases], [1, 2]);
});

for (const reason of ['disabled', 'continuation', 'authority', 'exception'] as const) {
  test('settlement refuses pool fallback on ' + reason, async t => {
    const { core, turn, ports, state, binding } = await mixedGroup(t, reason !== 'disabled');
    let calls = 0;
    ports.acquireAccount = async () => {
      if (reason === 'authority') state.writer = false;
      if (reason === 'exception') throw new Error('account service failed');
      return null;
    };
    await assert.rejects(core.execute({ ...turn, phase: reason === 'continuation' ? 'continue' : 'first' }, async () => {
      calls++;
      return accepted('bad');
    }));
    assert.equal(calls, 0);
    assert.equal(binding()?.memberKey, 'local');
  });
}

test('a binding replaced under the group mutation lock stops publication and preserves the new member', async t => {
  const { core, turn, binding, state } = await fixture(t);
  const lock = ownerScopedUserDataPath('provider-group-mutation.lock');
  const file = ownerScopedUserDataPath('provider-group-bindings.json');
  let replaced = false;
  const replacement = { providerId: 'anthropic', memberKey: MINI_KEY, at: 42 };
  host.watch(() => {
    if (!replaced && fs.existsSync(lock)) {
      replaced = true;
      const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const sessions = { ...previous.sessions, [turn.sessionId]: replacement };
      fs.writeFileSync(file + '.next', JSON.stringify({ ...previous, sessions }), { flag: 'wx' });
      fs.renameSync(file + '.next', file);
    }
    return false;
  });
  let sent = 0;
  await assert.rejects(core.execute(turn, async (_, send) => { send(); sent++; return accepted('stale'); }), /conflict/i);
  assert.equal(replaced, true);
  assert.equal(sent, 0);
  assert.equal(state.releases, 1);
  assert.deepEqual(binding(), replacement);
});

const decisionControl = { assertWritable() {}, async writeAutoRebalance() {}, markCommitted() {} } as never;

async function rebalancing(t: TestContext, sources: Sources = {}) {
  const f = await fixture(t, false, false, sources);
  await f.storage.groups.writeProviderGroup('anthropic', { strategy: 'expiring', members: [LOCAL, MINI], autoSwitch: true });
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  f.state.localWeek = 70;
  f.state.miniWeek = 10;
  const get = (index = 0) => f.state.commands[index]!.rebalance;
  const decide = (clientId: string, index = 0) => get(index).decision(f.id, MINI_KEY, false, clientId, decisionControl);
  const suggested = async () => (await get().suggestion(f.id))?.memberKey ?? null;
  const turnFor = async (extra: Partial<ExecutionTurn> = {}): Promise<ExecutionTurn> => ({ ...f.turn, phase: 'continue', row: await f.row(), ...extra });
  const send = (sent: string[], result: string) => async (route: { memberKey?: string }, beforeSend: () => void) => {
    sent.push(route.memberKey!);
    beforeSend();
    return accepted(result);
  };
  return { ...f, decide, suggested, turnFor, send };
}

test('get and execute read one runtime: the reservation and the running turn show in the get router and clear afterwards', async t => {
  const { core, turn, state, bundle } = await fixture(t);
  assert.deepEqual(state.commands.map(command => command.runtime.router), [core.runtime.router]);
  assert.equal(bundle.runtime, core.runtime);
  const router = bundle.runtime.router;
  const seen: number[] = [];
  state.beforeReserve = () => { seen.push(router.running('anthropic', 'local')); };
  assert.equal(await core.execute(turn, async (_, send) => {
    seen.push(router.running('anthropic', 'local'));
    assert.equal(core.isRunning(turn.sessionId), true);
    send();
    return accepted('shared');
  }), 'shared');
  assert.deepEqual(seen, [1, 1]);
  assert.equal(router.running('anthropic', 'local'), 0);
  assert.equal(core.isRunning(turn.sessionId), false);
});

test('an accepted rebalance moves the conversation to the chosen computer before sending, and a scheduled turn keeps its member', async t => {
  const f = await rebalancing(t);
  assert.equal(await f.suggested(), MINI_KEY);
  assert.equal(await f.decide('scheduled'), true);
  const sent: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor({ clientId: 'scheduled', scheduled: true }), f.send(sent, 'kept')), 'kept');
  assert.deepEqual([sent, f.state.relocations, f.binding()?.memberKey], [['local'], [], 'local']);
  assert.equal(await f.decide('c1'), true);
  assert.equal(await f.core.execute(await f.turnFor({ clientId: 'c1' }), async (route, send) => {
    assert.equal(f.binding()?.memberKey, MINI_KEY);
    return f.send(sent, 'moved')(route, send);
  }), 'moved');
  assert.deepEqual(sent, ['local', MINI_KEY]);
  assert.deepEqual(f.state.relocations, [`${f.id} ${MINI.providerId} mini`]);
  const moved = await f.row();
  assert.deepEqual([f.binding()?.memberKey, moved.providerId, moved.agentDeviceId], [MINI_KEY, MINI.providerId, 'mini']);
  for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  assert.equal(f.state.releases, 2);
});

for (const reason of ['the group stopped spending expiring quota first', 'the prompt cache is still warm'] as const) {
  test(`an accepted rebalance stays put when ${reason} by the time the message is sent`, async t => {
    const f = await rebalancing(t);
    assert.equal(await f.decide('c1'), true);
    if (reason === 'the prompt cache is still warm') host.db.drizzle.update(sessions).set({ lastTurnEndedAt: Date.now() }).where(eq(sessions.id, f.id)).run();
    else await f.storage.groups.writeProviderGroup('anthropic', { strategy: 'weighted', members: [LOCAL, MINI], autoSwitch: true });
    const sent: string[] = [];
    assert.equal(await f.core.execute(await f.turnFor({ clientId: 'c1' }), f.send(sent, 'stayed')), 'stayed');
    assert.deepEqual([sent, f.state.relocations, f.binding()?.memberKey], [['local'], [], 'local']);
  });
}

for (const miss of ['pick', 'relocate'] as const) {
  test(`a rebalance refused at the ${miss} restores the binding, backs off the target and sends on the original member`, async t => {
    const f = await rebalancing(t);
    assert.equal(await f.decide('c1'), true);
    if (miss === 'pick') f.state.miniWeek = 95;
    else f.state.relocateFails = true;
    const sent: string[] = [];
    assert.equal(await f.core.execute(await f.turnFor({ clientId: 'c1' }), f.send(sent, 'stayed')), 'stayed');
    assert.deepEqual(sent, ['local']);
    assert.equal(f.state.relocations.length, miss === 'relocate' ? 1 : 0);
    const row = await f.row();
    assert.deepEqual([f.binding()?.memberKey, row.providerId, row.agentDeviceId], ['local', 'anthropic', null]);
    f.state.miniWeek = 10;
    f.core.runtime.directory.invalidate('mini');
    assert.equal(await f.suggested(), null);
    assert.equal(await f.decide('c2'), true);
    assert.equal(await f.bundle.rebalance.plan(f.id, 'c2', () => false), null);
  });
}

for (const [kind, point] of [['retire', 'move'], ['hold', 'move'], ['retire', 'target'], ['hold', 'target']] as const) {
  test(`an owner ${kind} during the ${point} refuses the turn in flight, frees every reservation and keeps the binding; the next owner starts clean`, async t => {
    const f = await rebalancing(t);
    assert.equal(await f.decide('c1'), true);
    assert.equal(await f.decide('c2'), true);
    const revoke = () => { if (kind === 'hold') f.state.held = true; else f.retire(); };
    if (point === 'move') f.state.beforeMiniUsage = revoke;
    else f.state.beforeReserve = revoke;
    let calls = 0;
    await assert.rejects(f.core.execute(await f.turnFor(point === 'move' ? { clientId: 'c1' } : {}), async () => { calls++; return accepted('bad'); }));
    assert.deepEqual([calls, f.state.relocations, f.binding()?.memberKey, f.state.releases], [0, [], 'local', point === 'target' ? 1 : 0]);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
    await assert.rejects(f.core.execute(await f.turnFor(), async () => assert.fail()), /authority/);
    f.state.beforeMiniUsage = () => {};
    f.state.beforeReserve = () => {};
    f.state.held = false;
    const next = await f.next();
    assert.notEqual(next, f.bundle);
    const sent: string[] = [];
    assert.equal(await next.execution!.execute(await f.turnFor({ clientId: 'c2' }), f.send(sent, 'clean')), 'clean');
    assert.deepEqual([sent, f.state.relocations], [['local'], []]);
    assert.equal(await f.decide('c3', 1), true);
    assert.equal(await next.execution!.execute(await f.turnFor({ clientId: 'c3' }), f.send(sent, 'moved')), 'moved');
    assert.deepEqual([sent, f.state.relocations.length], [['local', MINI_KEY], 1]);
  });
}

for (const [name, sources, moves] of [
  ['no execution source', { execution: false }, false],
  ['no history relocation', { relocate: false }, false],
  ['a runtime that cannot execute', { unusable: true }, false],
  ['both sources', {}, true],
] as const) {
  test(`with ${name} the owner ${moves ? 'moves sessions until it retires' : 'never moves sessions'} and get keeps working`, async t => {
    const f = await rebalancing(t, sources);
    const [opened] = f.state.opened;
    assert.equal(opened!.session.movesSessions(), moves);
    assert.equal(f.bundle.execution !== null, name !== 'no execution source' && name !== 'a runtime that cannot execute');
    assert.deepEqual(f.state.warnings, name === 'a runtime that cannot execute' ? ['PROVIDER_GROUP_EXECUTION_UNAVAILABLE'] : []);
    assert.equal(f.state.commands.length, 1);
    assert.equal(await f.suggested(), moves ? MINI_KEY : null);
    assert.equal(await f.decide('c1'), moves);
    if (!moves) return;
    f.retire();
    assert.equal(opened!.session.movesSessions(), false);
    await f.next();
    assert.equal(f.state.opened.at(-1)!.session.movesSessions(), true);
  });
}

for (const route of ['this computer', 'another computer'] as const) {
  test(`a reply finished on ${route} ${route === 'this computer' ? 'still delivers' : 'is refused delivery'} after a profile hold, and the target, router and account holds are all released`, async t => {
    const f = route === 'this computer' ? await fixture(t, true) : await remoteFirst(t);
    assert.equal(await f.core.execute(f.turn, async (selected, send) => {
      assert.equal(selected.agentDeviceId, route === 'this computer' ? null : 'mini');
      send();
      return accepted('finished');
    }), 'finished');
    assert.equal(f.state.reply(), true);
    f.state.held = true;
    assert.equal(f.state.reply(), route === 'this computer');
    assert.deepEqual([f.state.releases, f.state.accounts, f.state.running], [1, route === 'this computer' ? 1 : 0, 0]);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  });
}

for (const lost of ['an account switch', 'a new database generation', 'a lease change', 'the core closing'] as const) {
  test(`a turn already bound to its member is refused at the next checkpoint after ${lost}, before anything is sent`, async t => {
    const f = await fixture(t);
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
    f.state.beforeReserve = () => {
      if (lost === 'an account switch') configureHostOwner({ userDataDir: host.profile, ownerId: 'next-' + f.id, mode: 'cloud' });
      if (lost === 'a new database generation') host.renewDb(f.ownerId);
      if (lost === 'a lease change') f.state.lease = false;
      if (lost === 'the core closing') f.core.close();
    };
    let calls = 0;
    await assert.rejects(f.core.execute({ ...f.turn, phase: 'continue', row: await f.row() }, async () => { calls++; return accepted('bad'); }));
    configureHostOwner({ userDataDir: host.profile, ownerId: f.ownerId, mode: 'cloud' });
    assert.deepEqual([calls, f.state.releases, f.binding()?.memberKey], [0, 1, 'local']);
    assert.equal(f.core.runtime.router.running('anthropic', 'local'), 0);
  });
}

test('a session left bound to the target when its owner retired mid-move is taken back to the member holding its history by the next owner', async t => {
  const f = await rebalancing(t);
  assert.equal(await f.decide('c1'), true);
  f.state.beforeRelocate = () => f.retire();
  await assert.rejects(f.core.execute(await f.turnFor({ clientId: 'c1' }), async () => assert.fail()));
  const left = await f.row();
  assert.deepEqual([f.binding()?.memberKey, left.providerId, left.agentDeviceId, f.state.relocations], [MINI_KEY, 'anthropic', null, []]);
  f.state.beforeRelocate = () => {};
  const next = await f.next();
  const sent: string[] = [];
  assert.equal(await next.execution!.execute(await f.turnFor(), f.send(sent, 'healed')), 'healed');
  assert.deepEqual([sent, f.binding()?.memberKey, f.state.relocations], [['local'], 'local', []]);
});

for (const reason of ['the history sits on a computer outside the group', 'the group released the session'] as const) {
  test(`a binding that disagrees with where the history is stays refused when ${reason}`, async t => {
    const f = await rebalancing(t);
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: MINI_KEY }, Date.now(), host.lease.assertCurrent);
    if (reason === 'the group released the session') await f.storage.bindings.markProviderGroupReleased(f.id, { providerId: 'anthropic' });
    else host.db.drizzle.update(sessions).set({ providerId: 'elsewhere', agentDeviceId: 'desk' }).where(eq(sessions.id, f.id)).run();
    const before = f.binding();
    assert.equal(before?.memberKey, MINI_KEY);
    let calls = 0;
    await assert.rejects(f.core.execute(await f.turnFor(), async () => { calls++; return accepted('bad'); }));
    assert.deepEqual([calls, f.binding()], [0, before]);
  });
}

test('a turn the input queue already counts as running is neither blocked nor kept from moving; only a running Maker turn blocks it', async t => {
  const f = await rebalancing(t);
  f.ports.isMakerTurnRunning = () => true;
  await assert.rejects(f.core.execute(await f.turnFor(), async () => assert.fail()), /authority/);
  f.ports.isMakerTurnRunning = () => false;
  assert.equal(await f.decide('c1'), true);
  f.state.queued.add(f.id);
  assert.equal(await f.suggested(), null);
  const sent: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor({ clientId: 'c1' }), f.send(sent, 'moved')), 'moved');
  assert.deepEqual([sent, f.state.relocations.length, f.binding()?.memberKey], [[MINI_KEY], 1, MINI_KEY]);
});

const turns = () => new Promise<void>(resolve => setImmediate(resolve));

test('an owner change waits for a turn still before its send to be refused and release its holds before the next owner takes the writer', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  f.state.beforeReserve = () => reached.resolve();
  const reserve = f.ports.reserveTarget;
  f.ports.reserveTarget = async (...args) => {
    const target = await reserve(...args);
    await gate.promise;
    return target;
  };
  let calls = 0;
  const running = f.core.execute(f.turn, async () => { calls++; return accepted('bad'); });
  await reached.promise;
  f.retire();
  let drained = false;
  const draining = f.runtime.drained().then(() => { drained = true; });
  for (let i = 0; i < 20; i++) await turns();
  assert.deepEqual([drained, f.writer.policy() === f.bundle.policy, f.runtime.current()], [false, true, null]);
  await assert.rejects(f.storage.groups.writeProviderGroup('anthropic', { members: [LOCAL], autoSwitch: true }));
  gate.resolve();
  await assert.rejects(running, /authority|retired/);
  await draining;
  assert.deepEqual([calls, f.state.releases, f.binding(), f.core.runtime.router.running('anthropic', 'local')], [0, 1, null, 0]);
  f.ports.reserveTarget = reserve;
  const next = await f.next();
  assert.notEqual(next.policy, f.bundle.policy);
  assert.equal(f.writer.policy(), next.policy);
  assert.equal(await next.execution!.execute({ ...f.turn, row: await f.row() }, async (_, send) => { send(); return accepted('next'); }), 'next');
});

test('a turn already handed to the send path does not hold up the owner change, and its late send is refused', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const running = f.core.execute(f.turn, async (_, send) => {
    reached.resolve();
    await gate.promise;
    send();
    return accepted('late');
  });
  await reached.promise;
  f.retire();
  await f.runtime.drained();
  const next = await f.next();
  assert.equal(f.writer.policy(), next.policy);
  gate.resolve();
  await assert.rejects(running, /authority|retired/);
  assert.deepEqual([f.state.releases, f.core.isRunning(f.id)], [1, false]);
});

async function continuing(t: TestContext, group: { members?: readonly object[]; autoSwitch?: boolean; strategy?: string } = {}, sources: Sources = {}, on = MINI_KEY) {
  const f = await fixture(t, false, false, sources);
  await f.storage.groups.writeProviderGroup('anthropic', { members: [LOCAL, MINI], autoSwitch: true, ...group });
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: on }, Date.now(), host.lease.assertCurrent);
  if (on === MINI_KEY) host.db.drizzle.update(sessions).set({ providerId: MINI.providerId, agentDeviceId: 'mini' }).where(eq(sessions.id, f.id)).run();
  f.core.runtime.directory.invalidate('mini');
  const sent: string[] = [];
  const turnFor = async (extra: Partial<ExecutionTurn> = {}): Promise<ExecutionTurn> => ({ ...f.turn, phase: 'continue', row: await f.row(), ...extra });
  const send = (result: string) => async (route: { memberKey?: string }, beforeSend: () => void) => {
    sent.push(route.memberKey!);
    beforeSend();
    return accepted(result);
  };
  const where = async () => {
    const row = await f.row();
    return [f.binding()?.memberKey, row.providerId, row.agentDeviceId];
  };
  const reserve = (reservePercent: number, autoSwitch = true) => {
    const candidate = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-fable-5-2' };
    writeModelGroupsConfig({ routes: [{ id: 'reserve', name: 'Reserve', strategy: 'order', reservePercent,
      ...(autoSwitch ? {} : { autoSwitch: false }), candidates: [candidate] }] });
    assert.equal(bindModelGroupSession(f.id, { type: 'route', id: 'reserve' }, modelGroupCandidateKey(candidate)), true);
  };
  return { ...f, sent, turnFor, send, where, reserve };
}

const ON_MINI = [MINI_KEY, MINI.providerId, 'mini'];
const ON_LOCAL = ['local', 'anthropic', null];
const moved = (id: string) => [`${id} anthropic null`];

for (const reason of ['paused', 'removed'] as const) {
  test(`a continuation whose computer was ${reason} moves its history to another member before sending`, async t => {
    const f = await continuing(t, { members: reason === 'paused' ? [LOCAL, { ...MINI, paused: true }] : [LOCAL] });
    assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
    assert.deepEqual([f.sent, f.state.relocations, await f.where()], [['local'], moved(f.id), ON_LOCAL]);
    assert.equal(f.core.runtime.router.running('anthropic', 'local'), 0);
  });

  for (const refusal of ['automatic switching is off', 'the task may not be moved automatically', 'the move fails'] as const) {
    test(`a continuation whose computer was ${reason} is refused and stays put when ${refusal}`, async t => {
      const f = await continuing(t, {
        members: reason === 'paused' ? [LOCAL, { ...MINI, paused: true }] : [LOCAL], autoSwitch: refusal !== 'automatic switching is off',
      });
      if (refusal === 'the task may not be moved automatically') f.state.paused = true;
      if (refusal === 'the move fails') f.state.relocateFails = true;
      await assert.rejects(f.core.execute(await f.turnFor(), f.send('bad')), new RegExp(`SUBSCRIPTION_ACCOUNT_UNAVAILABLE.*${reason}`));
      assert.deepEqual([f.sent, f.state.relocations.length, await f.where()], [[], refusal === 'the move fails' ? 1 : 0, ON_MINI]);
      assert.equal(f.core.runtime.router.running('anthropic', 'local'), 0);
    });
  }
}

test('a continuation below its smart-routing reserve moves away, and with no member above the reserve or automatic switching off it is refused', async t => {
  const f = await continuing(t);
  f.reserve(30);
  f.state.miniWeek = 80;
  assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
  assert.deepEqual([f.sent, f.state.relocations, await f.where()], [['local'], moved(f.id), ON_LOCAL]);
  for (const blocked of ['no member is above the reserve', 'the route does not switch automatically'] as const) {
    const g = await continuing(t);
    g.reserve(30, blocked !== 'the route does not switch automatically');
    g.state.miniWeek = 80;
    if (blocked === 'no member is above the reserve') g.state.localWeek = 90;
    await assert.rejects(g.core.execute(await g.turnFor(), g.send('bad')), /MODEL_SELECTION_UNAVAILABLE/);
    assert.deepEqual([g.sent, g.state.relocations, await g.where()], [[], [], ON_MINI]);
  }
});

test('the bound computer decides its own reserve: below moves even with spare usage here, not below sends there even when read below here, and no answer leaves the reading here in charge', async t => {
  for (const [answer, used, stays] of [[true, 10, false], [false, 10, true], [false, 80, true], [undefined, 80, false]] as const) {
    const f = await continuing(t);
    f.reserve(30);
    f.state.miniWeek = used;
    f.state.boundReserve = answer;
    assert.equal(await f.core.execute(await f.turnFor(), f.send('sent')), 'sent');
    assert.deepEqual([f.sent, f.state.relocations.length, await f.where()], stays ? [[MINI_KEY], 0, ON_MINI] : [['local'], 1, ON_LOCAL], String(answer));
    assert.deepEqual(f.state.localReads, []);
  }
});

test('this computer answers for its own reserve the same way, and without an answer or a reader the usage read here decides', async t => {
  for (const [answer, used, reader, stays] of [[true, 10, true, false], [false, 80, true, true], [undefined, 80, true, false], [undefined, 80, false, false]] as const) {
    const f = await continuing(t, {}, reader ? {} : { localReserve: false }, 'local');
    f.reserve(30);
    f.state.localWeek = used;
    f.state.miniWeek = 10;
    f.state.localReserve = answer;
    assert.equal(await f.core.execute(await f.turnFor(), f.send('sent')), 'sent');
    assert.deepEqual([f.sent, f.state.relocations.length, await f.where()], stays ? [['local'], 0, ON_LOCAL] : [[MINI_KEY], 1, ON_MINI], String(answer));
    assert.deepEqual(f.state.localReads, reader ? [['anthropic', f.id, 'claude-fable-5-2', 30, null]] : []);
  }
});

for (const lost of ['the binding is replaced', 'the link to that computer closes'] as const) {
  test(`a computer that says it is above its reserve is held to the reserve read here when ${lost} after it answers`, async t => {
    const f = await continuing(t);
    f.reserve(30);
    f.state.miniWeek = 80;
    f.state.boundReserve = false;
    f.state.afterBoundReserve = async () => {
      if (lost === 'the link to that computer closes') f.state.peerEpoch++;
      else await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent, f.binding());
    };
    await assert.rejects(f.core.execute(await f.turnFor(), f.send('bad')), lost === 'the binding is replaced' ? /UNSUPPORTED_CAPABILITY/ : /REMOTE_AGENT_GROUP_UNAVAILABLE/);
    assert.deepEqual([f.sent, f.state.relocations, f.binding()?.memberKey], [[], [], lost === 'the binding is replaced' ? 'local' : MINI_KEY]);
  });
}

for (const elsewhere of ['the history moves to another computer first', 'the computer refuses before sending and another is picked'] as const) {
  test(`a computer's own word on its reserve does not carry over when ${elsewhere}`, async t => {
    const f = await continuing(t);
    f.reserve(30);
    f.state.boundReserve = false;
    f.state.miniWeek = 80;
    const attempts: string[] = [];
    let turn = await f.turnFor();
    if (elsewhere === 'the history moves to another computer first') {
      f.state.miniOnline = false;
      f.state.miniSeenAgo = 10 * 60_000;
      f.state.beforeRelocate = () => { f.state.localWeek = 90; };
    } else {
      f.state.localWeek = 90;
      turn = { ...turn, phase: 'retry' };
    }
    await assert.rejects(f.core.execute(turn, async route => { attempts.push(route.memberKey!); return limited; }), /REMOTE_AGENT_GROUP_UNAVAILABLE/);
    assert.deepEqual([attempts, f.state.relocations.length], elsewhere === 'the history moves to another computer first' ? [[], 1] : [[MINI_KEY], 0]);
  });
}

test('a continuation on a computer out of quota moves before sending, but not while that computer reports a stale catalog', async t => {
  for (const stale of [false, true]) {
    const f = await continuing(t);
    f.state.miniWeek = 100;
    f.state.miniStale = stale;
    const result = f.core.execute(await f.turnFor(), f.send('moved'));
    if (stale) await assert.rejects(result);
    else assert.equal(await result, 'moved');
    assert.deepEqual([f.sent, f.state.relocations.length, await f.where()], stale ? [[], 0, ON_MINI] : [['local'], 1, ON_LOCAL]);
  }
});

test('an offline computer is waited for with bounded backoff before the continuation moves, and a computer that returns keeps it', async t => {
  const f = await continuing(t);
  f.state.miniOnline = false;
  assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
  assert.equal(f.state.sleeps.length, 5);
  assert.ok(f.state.sleeps.every(ms => ms >= 2_000 && ms <= 20_000));
  assert.deepEqual([f.sent, f.state.relocations, await f.where()], [['local'], moved(f.id), ON_LOCAL]);

  const g = await continuing(t);
  g.state.miniOnline = false;
  g.state.onSleep = async () => { g.state.miniOnline = true; };
  assert.equal(await g.core.execute(await g.turnFor(), g.send('kept')), 'kept');
  assert.deepEqual([g.state.sleeps.length, g.sent, g.state.relocations, await g.where()], [1, [MINI_KEY], [], ON_MINI]);
  g.state.miniOnline = false;
  g.state.onSleep = async () => {};
  g.core.runtime.directory.invalidate('mini');
  assert.equal(await g.core.execute(await g.turnFor(), g.send('moved')), 'moved');
  assert.deepEqual([g.state.sleeps.length, g.state.relocations.length, await g.where()], [6, 1, ON_LOCAL]);
});

test('a computer already known to be down is not waited for, and with automatic switching off the continuation is neither held nor moved', async t => {
  const f = await continuing(t);
  f.state.miniOnline = false;
  f.state.miniSeenAgo = 10 * 60_000;
  assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
  assert.deepEqual([f.state.sleeps, f.state.relocations.length, await f.where()], [[], 1, ON_LOCAL]);
  for (const sources of [{ autoSwitch: false }, { relocate: false }] as const) {
    const g = 'relocate' in sources ? await continuing(t, {}, sources) : await continuing(t, sources);
    g.state.miniOnline = false;
    await assert.rejects(g.core.execute(await g.turnFor(), g.send('bad')));
    assert.deepEqual([g.state.sleeps, g.sent, g.state.relocations, await g.where()], [[], [], [], ON_MINI]);
  }
});

test('when the first target cannot take the history the next member is tried, and the binding follows the member that took it', async t => {
  const f = await continuing(t, { members: [LOCAL, MINI, DESK] });
  f.state.desk = true;
  f.state.miniOnline = false;
  f.state.miniSeenAgo = 10 * 60_000;
  f.state.relocateFailures = 1;
  assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
  assert.equal(f.state.relocations.length, 2);
  const [first, second] = f.state.relocations;
  assert.notEqual(first, second);
  const row = await f.row();
  assert.equal(`${f.id} ${row.providerId} ${row.agentDeviceId}`, second);
  assert.deepEqual(f.sent, [f.binding()?.memberKey]);
  assert.notEqual(f.binding()?.memberKey, MINI_KEY);
});

const unreachable = (sentFirst = false) => ({ sentFirst, error: Object.assign(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'), {}) });

test('a continuation refused before sending moves its history to another member and sends there once', async t => {
  const f = await continuing(t);
  const attempts: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor(), async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.agentDeviceId) return limited;
    send();
    return accepted('moved');
  }), 'moved');
  assert.deepEqual([attempts, f.state.relocations, await f.where()], [[MINI_KEY, 'local'], moved(f.id), ON_LOCAL]);
  await Promise.all(f.state.cooling);
  assert.ok(readProviderGroupCooling().anthropic?.[MINI_KEY]);
});

for (const kind of ['already crossed the send point', 'failed in a way that should stay', 'may not be moved automatically', 'cannot move its history'] as const) {
  test(`a continuation that ${kind} is not resent elsewhere`, async t => {
    const f = await continuing(t);
    if (kind === 'may not be moved automatically') f.state.paused = true;
    if (kind === 'cannot move its history') f.state.relocateFails = true;
    const attempts: string[] = [];
    const error = kind === 'failed in a way that should stay' ? Object.assign(new Error('bad request'), { errorStatus: 400 }) : limited.error;
    await assert.rejects(f.core.execute(await f.turnFor(), async (route, send) => {
      attempts.push(route.memberKey!);
      if (kind === 'already crossed the send point') send();
      return { kind: 'not-started', error };
    }), error);
    assert.deepEqual([attempts, f.state.relocations.length, await f.where()], [[MINI_KEY], kind === 'cannot move its history' ? 1 : 0, ON_MINI]);
    assert.equal(f.core.runtime.router.running('anthropic', 'local'), 0);
  });
}

test('a continuation whose computer dropped the connection resends there once it is back, and moves when it stays away', async t => {
  for (const back of [true, false]) {
    const f = await continuing(t);
    const attempts: string[] = [];
    assert.equal(await f.core.execute(await f.turnFor(), async (route, send) => {
      attempts.push(route.memberKey!);
      if (attempts.length === 1) {
        f.state.peerEpoch++;
        if (!back) { f.state.miniOnline = false; f.state.miniSeenAgo = 10 * 60_000; }
        f.core.runtime.directory.invalidate('mini');
        return { kind: 'not-started', error: unreachable().error };
      }
      send();
      return accepted('done');
    }), 'done');
    assert.deepEqual([attempts, f.state.relocations.length, await f.where()],
      back ? [[MINI_KEY, MINI_KEY], 0, ON_MINI] : [[MINI_KEY, 'local'], 1, ON_LOCAL]);
  }
});

const parked = (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));

for (const lost of ['an account switch', 'a profile hold', 'a writer loss', 'the device losing access', 'a group change', 'a binding change'] as const) {
  test(`waiting for a computer to return ends in a refusal after ${lost}, with nothing sent or moved`, async t => {
    const f = await continuing(t);
    f.state.miniOnline = false;
    f.state.onSleep = async () => {
      if (lost === 'an account switch') configureHostOwner({ userDataDir: host.profile, ownerId: 'next-' + f.id, mode: 'cloud' });
      if (lost === 'a profile hold') f.state.held = true;
      if (lost === 'a writer loss') f.state.writer = false;
      if (lost === 'the device losing access') f.state.authorized = false;
      if (lost === 'a group change') await f.storage.groups.writeProviderGroup('anthropic', { members: [LOCAL, MINI, DESK], autoSwitch: true });
      if (lost === 'a binding change') await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
    };
    const device = { controllerDeviceId: 'controller', channel };
    const turn = await f.turnFor();
    const running = lost === 'the device losing access'
      ? runDeviceLinkInvokeContext(device, () => f.core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, f.send('bad')))
      : f.core.execute(turn, f.send('bad'));
    await assert.rejects(running);
    configureHostOwner({ userDataDir: host.profile, ownerId: f.ownerId, mode: 'cloud' });
    assert.deepEqual([f.state.sleeps.length, f.sent, f.state.relocations], [1, [], []]);
    assert.equal(f.binding()?.memberKey, lost === 'a binding change' ? 'local' : MINI_KEY);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  });
}

for (const stop of ['the user stops the task', 'the core closes', 'the owner retires'] as const) {
  test(`a wait for a computer to return ends at once when ${stop}, and the owner change is not held up`, { timeout: 30_000 }, async t => {
    const f = await continuing(t);
    f.state.miniOnline = false;
    const reached = Promise.withResolvers<void>();
    f.state.onSleep = async (_ms, signal) => {
      reached.resolve();
      await parked(signal);
    };
    const running = f.core.execute(await f.turnFor(), f.send('bad'));
    await reached.promise;
    if (stop === 'the user stops the task') f.abort.abort();
    if (stop === 'the core closes') await f.core.close();
    if (stop === 'the owner retires') {
      f.retire();
      await f.runtime.drained();
      assert.notEqual(await f.next(), f.bundle);
    }
    await assert.rejects(running);
    assert.deepEqual([f.state.sleeps.length, f.sent, f.state.relocations, await f.where()], [1, [], [], ON_MINI]);
    assert.equal(f.core.isRunning(f.id), false);
  });
}

for (const kind of ['another account', 'another computer', 'a moved history'] as const) {
  test(`a refusal that comes after the send point is never retried on ${kind}: the error passes through and every hold is released`, async t => {
    const f = kind === 'another account' ? await fixture(t, true) : kind === 'another computer' ? await fixture(t) : await continuing(t);
    const attempts: string[] = [];
    await assert.rejects(f.core.execute({ ...f.turn, phase: kind === 'a moved history' ? 'continue' : 'retry', row: await f.row() }, async (route, send) => {
      attempts.push(route.memberKey ?? route.accountId!);
      send();
      return limited;
    }), error => error === limited.error);
    assert.deepEqual([attempts.length, f.state.releases, f.state.running, f.state.relocations, f.core.isRunning(f.id)], [1, 1, 0, [], false]);
    assert.deepEqual([f.state.accounts, f.state.failures], kind === 'another account' ? [1, 1] : [0, 0]);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  });
}

test('a bot task refused before sending is not moved without the recovery token and lease, whatever the reason, and the error passes through', async t => {
  for (const reason of [undefined, 'remote_agent_lost', 'remote_agent_closed']) {
    for (const phase of ['continue', 'retry'] as const) {
      const f = await continuing(t);
      f.state.source = 'bot';
      const error = Object.assign(new Error('quota'), { sdkError: 'rate_limit' }, reason ? { reason } : {});
      const attempts: string[] = [];
      await assert.rejects(f.core.execute(await f.turnFor({ phase }), async route => {
        attempts.push(route.memberKey!);
        return { kind: 'not-started', error };
      }), thrown => thrown === error);
      assert.deepEqual([attempts, f.state.relocations, await f.where()], [[MINI_KEY], [], ON_MINI], `${reason} ${phase}`);
    }
  }
});

test('failure eligibility follows the desktop: a bot task needs both the recovery token and lease and never moves after its route was lost, other tasks need neither', async () => {
  const lease = {};
  const source = { value: 'bot' };
  const sources: ProviderGroupEligibilitySources = {
    ownerKey: () => 'owner', isPaused: () => false, readSession: async () => ({ source: source.value, status: 'active' }), isShared: () => false,
    goal: () => ({ ownsAutomaticRecovery: async () => false }), companionShadow: () => () => false, readCompanion: async () => COMPANION,
    ownsCompanionInput: (_, context) => context.kind === 'failure' && (context.token === 7 || context.lease === lease), ownsScheduledQuotaInput: () => true,
  };
  const eligible = createProviderGroupRebalanceEligibility(sources, () => true);
  const contexts = [
    { kind: 'failure', token: 7, lease }, { kind: 'failure', token: 7, lease, reason: 'remote_agent_lost' },
    { kind: 'failure', token: 7, lease, reason: 'remote_agent_closed' }, { kind: 'failure', token: 7 }, { kind: 'failure', lease }, { kind: 'failure' },
  ] as const;
  assert.deepEqual(await Promise.all(contexts.map(context => eligible('s', context))), [true, false, false, false, false, false]);
  source.value = 'user';
  assert.deepEqual(await Promise.all(contexts.map(context => eligible('s', context))), [true, true, true, true, true, true]);
});

for (const path of ['waiting for the bound computer', 'waiting for a target that dropped mid-move'] as const) {
  test(`a computer that comes back on a new link after ${path} gets the message on that link`, async t => {
    const back = path === 'waiting for the bound computer';
    const f = back ? await continuing(t) : await continuing(t, {}, {}, 'local');
    if (back) f.state.miniOnline = false;
    else {
      f.state.localWeek = 100;
      f.state.relocateFailures = 1;
      f.state.relocateError = unreachable().error;
    }
    f.state.onSleep = async () => {
      f.state.miniOnline = true;
      f.state.peerEpoch++;
    };
    assert.equal(await f.core.execute(await f.turnFor(), f.send('sent')), 'sent');
    assert.deepEqual([f.state.sleeps.length, f.sent, f.state.relocations.length, await f.where()], [1, [MINI_KEY], back ? 0 : 2, ON_MINI]);
  });
}

const LIMIT = providerGroupFailureSignals(limited.error);
const LOST = providerGroupFailureSignals(unreachable().error);

function hooked(accept: { notHandled?: boolean; accountsExhausted?: boolean } = {}) {
  const calls: string[] = [];
  const answer = (name: string, token: number, yes = false) => { calls.push(`${name} ${token}${yes ? ' accepted' : ''}`); return yes; };
  const hooks: ProviderGroupTurnErrorHooks = {
    notHandled: token => answer('notHandled', token, accept.notHandled),
    accountsExhausted: token => answer('accountsExhausted', token, accept.accountsExhausted),
    beforeFallback: () => { calls.push('beforeFallback'); },
    fallback: token => { calls.push(`fallback ${token}`); },
    resumed: () => { calls.push('resumed'); },
    reconnecting: (attempt, max) => { calls.push(`reconnecting ${attempt}/${max}`); },
    switching: () => { calls.push('switching'); },
    continuing: () => { calls.push('continuing'); },
  };
  const ends = () => calls.filter(call => call === 'continuing' || call.startsWith('fallback') || call.endsWith('accepted')).length;
  return { calls, hooks, ends };
}

const DECLINED = ['notHandled 7', 'beforeFallback', 'fallback 7'];
const RECONNECTS = [1, 2, 3, 4, 5].map(attempt => `reconnecting ${attempt}/5`);
const continued = (armed: (number | null)[]) => armed.filter(at => typeof at === 'number').length;

test('a failed turn on a group member moves to another member, sends its message on there once, and a repeat report is handed back', async t => {
  const f = await continuing(t);
  assert.equal(f.core.mayHandleTurnError(f.id, LIMIT), true);
  const first = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, first.hooks);
  assert.deepEqual([first.calls, f.sent, f.state.relocations, await f.where()], [['continuing', 'resumed'], [], moved(f.id), ON_LOCAL]);
  assert.deepEqual(f.state.recovery.sent, [{ token: 101, info: {
    reason: 'usage-limit-reset', attempt: 1, maxAttempts: 1, sessionTotal: 0, agentSwitch: { from: MINI.key, to: 'fixture', cause: 'usage-limit' },
  } }]);
  assert.deepEqual([continued(f.state.recovery.armed), f.state.recovery.cancelled, first.ends()], [1, [], 1]);
  const again = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, again.hooks);
  assert.deepEqual([again.calls, f.state.recovery.armed.length, f.state.relocations.length, again.ends()], [DECLINED, 1, 1, 1]);
  assert.equal(f.state.recovery.sent.length, 1);
});

test('a moved task whose message cannot be sent on withdraws the continuation once and stays on the new member', async t => {
  for (const outcome of ['superseded', 'no-progress', new Error('send failed')] as const) {
    const f = await continuing(t);
    f.state.recovery.outcome = outcome;
    const run = hooked();
    const settled = f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
    await (outcome instanceof Error ? assert.rejects(settled, /send failed/) : settled);
    assert.deepEqual([run.calls, f.state.recovery.sent.length, f.state.recovery.cancelled, await f.where()], [['continuing'], 1, [101], ON_LOCAL]);
  }
  const f = await continuing(t);
  const run = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, { ...run.hooks, continuing() { f.state.paused = true; } });
  assert.deepEqual([run.calls, f.state.recovery.sent, f.state.recovery.cancelled], [[], [], [101]]);
});

test('a failed turn whose task row does not end up where the move put it is handed back without arming a continuation', async t => {
  const f = await continuing(t);
  f.state.afterRelocate = () => {
    host.db.drizzle.update(sessions).set({ providerId: MINI.providerId, agentDeviceId: 'mini' }).where(eq(sessions.id, f.id)).run();
  };
  const run = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
  assert.deepEqual([run.calls, f.sent, continued(f.state.recovery.armed), run.ends()], [['beforeFallback', 'fallback 7'], [], 0, 1]);
});

test('only a switchable failure on a bound group with another member and a recovery lease is a candidate, and every refusal ends once without moving', async t => {
  const stay = { message: 'too long', sdkError: 'max_output_tokens' } as typeof LIMIT;
  const f = await continuing(t);
  assert.deepEqual([stay, { ...LIMIT, reason: 'remote_agent_restarted' }].map(signals => f.core.mayHandleTurnError(f.id, signals)), [false, false]);
  for (const signals of [stay, { ...LIMIT, reason: 'remote_agent_restarted' }]) {
    const run = hooked();
    await f.core.onTurnError(f.id, signals, 7, run.hooks);
    assert.deepEqual([run.calls, run.ends()], [DECLINED, 1]);
  }
  const taken = hooked({ notHandled: true });
  f.state.recovery.candidate = false;
  await f.core.onTurnError(f.id, LIMIT, 7, taken.hooks);
  assert.deepEqual([taken.calls, taken.ends(), f.state.relocations, await f.where()], [['notHandled 7 accepted'], 1, [], ON_MINI]);
  const cases = [
    ['no lease port', () => continuing(t, {}, { lease: false })], ['no relocation', () => continuing(t, {}, { relocate: false })],
    ['automatic switching off', () => continuing(t, { autoSwitch: false })], ['a single member', () => continuing(t, { members: [MINI] })],
  ] as const;
  for (const [name, open] of cases) {
    const g = await open();
    assert.equal(g.core.mayHandleTurnError(g.id, LIMIT), false, name);
    const run = hooked();
    await g.core.onTurnError(g.id, LIMIT, 7, run.hooks);
    const expected = name === 'a single member' ? ['accountsExhausted 7', 'beforeFallback', 'fallback 7'] : DECLINED;
    assert.deepEqual([run.calls, g.state.relocations, g.state.recovery.armed, await g.where()], [expected, [], [], ON_MINI], name);
  }
});

const OVERLOAD = providerGroupFailureSignals({ message: 'API Error: 529 Overloaded', isTerminal: true, sdkError: 'overloaded_error' });
const AUTH = providerGroupFailureSignals({ message: 'Failed to authenticate', isTerminal: true, sdkError: 'authentication_failed' });

async function accountTask(t: TestContext, grouped: 'no group' | 'this computer' | 'accounts only', options: { autoSwitch?: boolean; others?: boolean } = {}) {
  const accounts = { limited: 'first' as string | null, many: true, reads: 0, onRead: async () => {} };
  const f = await fixture(t, false, false, { accountSwitch: {
    multiAccountTurn: () => accounts.many,
    async read() { accounts.reads++; await accounts.onRead(); return accounts.limited; },
  } });
  if (grouped !== 'no group') {
    await f.storage.groups.writeProviderGroup('anthropic', { members: options.others ? [LOCAL, MINI] : [LOCAL], autoSwitch: options.autoSwitch !== false,
      ...(grouped === 'accounts only' ? { localAccountIds: ['default', 'extra'] } : {}) } as never);
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  } else assert.equal(f.binding(), null);
  const fail = async (signals = LIMIT, hooks = hooked()) => {
    f.state.recovery.candidate = true;
    await f.core.onTurnError(f.id, signals, 7, hooks.hooks);
    return hooks;
  };
  return { ...f, accounts, fail };
}

for (const grouped of ['no group', 'this computer', 'accounts only'] as const) {
  for (const [cause, signals] of [['usage limit', LIMIT], ['login failure', AUTH]] as const) {
    test(`a turn stopped by a ${cause} goes on once with another account on the same computer (${grouped})`, async t => {
      const f = await accountTask(t, grouped, { others: grouped === 'this computer' });
      const before = f.binding();
      assert.equal(f.core.mayHandleTurnError(f.id, signals), true);

      const run = await f.fail(signals);

      assert.deepEqual([run.calls, run.ends(), f.state.relocations, f.binding()], [['continuing', 'resumed'], 1, [], before]);
      assert.deepEqual([continued(f.state.recovery.armed), f.state.recovery.sent.length, f.state.recovery.cancelled], [1, 1, []]);
      assert.deepEqual(Object.keys(f.state.recovery.sent[0]!.info).filter(key => key.startsWith('agent')), []);
      assert.equal(f.core.runtime.router.coolingUntil('anthropic', 'local', 'claude-fable-5-2'), null);
    });
  }
}

test('each account is tried once: when the last one is limited too, the task waits for the reset instead of going round again', async t => {
  const f = await accountTask(t, 'no group');
  await f.fail();
  f.accounts.limited = 'second';
  await f.fail();
  assert.equal(f.state.recovery.sent.length, 2);

  f.accounts.limited = 'first';
  const last = await f.fail(LIMIT, hooked({ accountsExhausted: true }));

  assert.deepEqual([last.calls, last.ends(), f.state.recovery.sent.length], [['accountsExhausted 7 accepted'], 1, 2]);
});

test('with no other account able to answer, a usage limit waits for the reset, and an overload or a login failure is reported as before', async t => {
  for (const [signals, expected] of [
    [LIMIT, ['accountsExhausted 7', 'beforeFallback', 'fallback 7']], [OVERLOAD, DECLINED], [AUTH, ['beforeFallback', 'fallback 7']],
  ] as const) {
    const f = await accountTask(t, 'no group');
    f.accounts.limited = null;
    const run = await f.fail(signals);
    assert.deepEqual([run.calls, run.ends(), f.state.recovery.sent, continued(f.state.recovery.armed)], [expected, 1, [], 0]);
  }
});

test('a task on its only account, a dropped connection, and a group with automatic switching off never change accounts', async t => {
  const single = await accountTask(t, 'no group');
  single.accounts.many = false;
  const dropped = await accountTask(t, 'no group');
  const off = await accountTask(t, 'accounts only', { autoSwitch: false });
  for (const [f, signals] of [[single, LIMIT], [dropped, LOST], [off, LIMIT]] as const) {
    assert.equal(f.core.mayHandleTurnError(f.id, signals), false);
    const run = await f.fail(signals);
    assert.deepEqual([run.calls, f.accounts.reads, f.state.recovery.sent], [DECLINED, 0, []]);
  }
});

for (const lost of ['the recovery lease', 'an account switch', 'a profile hold', 'a hold generation', 'the execution core closing', 'a newly joined group'] as const) {
  test(`a turn that loses ${lost} while its accounts are being read sends nothing and ends once`, async t => {
    const f = await accountTask(t, 'no group');
    let closing: Promise<void> | undefined;
    f.accounts.onRead = async () => {
      if (lost === 'the recovery lease') f.state.recovery.current = false;
      if (lost === 'an account switch') configureHostOwner({ userDataDir: host.profile, ownerId: 'next-' + f.id, mode: 'cloud' });
      if (lost === 'a profile hold') f.state.held = true;
      if (lost === 'a hold generation') f.state.generation++;
      if (lost === 'the execution core closing') closing = f.core.close();
      if (lost === 'a newly joined group') await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
    };
    const run = await f.fail();
    await closing;
    assert.deepEqual([f.accounts.reads, run.ends(), f.state.recovery.sent, continued(f.state.recovery.armed)], [1, 1, [], 0]);
  });
}

test('a new task whose first account is refused for quota tries this computer\'s other accounts before another computer', async t => {
  const f = await accountTask(t, 'this computer', { others: true });
  const attempts: string[] = [];
  const answer = await f.core.execute(f.turn, async (route, beforeSend) => {
    attempts.push(route.memberKey!);
    if (attempts.length === 2) f.accounts.limited = null;
    if (attempts.length < 3) return limited;
    beforeSend();
    return accepted('answered');
  });
  assert.deepEqual([answer, attempts], ['answered', ['local', 'local', MINI_KEY]]);
});

for (const crossed of [false, true]) {
  test(`a grouped message refused for quota ${crossed ? 'after it was handed over is not sent again' : 'before it was handed over goes once to another account on the same computer'}`, async t => {
    const f = await accountTask(t, 'this computer', { others: true });
    const attempts: string[] = [], sent: string[] = [];
    const running = f.core.execute({ ...f.turn, phase: 'continue', row: await f.row() }, async (route, beforeSend) => {
      attempts.push(route.memberKey!);
      if (attempts.length === 1 && !crossed) return limited;
      beforeSend();
      sent.push(route.memberKey!);
      return crossed ? limited : accepted('answered');
    });
    if (crossed) await assert.rejects(running, error => error === limited.error);
    else assert.equal(await running, 'answered');
    assert.deepEqual([attempts, sent, f.state.relocations], [crossed ? ['local'] : ['local', 'local'], ['local'], []]);
  });
}

test('a dropped computer is waited for with reconnect progress: one that returns keeps the task, one that stays away hands it to another member', async t => {
  const f = await continuing(t);
  f.state.miniOnline = false;
  f.state.onSleep = async () => { f.state.miniOnline = true; };
  const back = hooked();
  await f.core.onTurnError(f.id, LOST, 7, back.hooks);
  assert.deepEqual([back.calls, f.state.relocations, await f.where(), continued(f.state.recovery.armed)], [['reconnecting 1/5', 'continuing', 'resumed'], [], ON_MINI, 1]);
  assert.deepEqual(f.state.recovery.sent.map(({ info }) => info.agentReconnect), [{ computer: MINI.key }]);

  const g = await continuing(t);
  const reachable = hooked();
  await g.core.onTurnError(g.id, LOST, 7, reachable.hooks);
  assert.deepEqual([reachable.calls, g.state.sleeps, await g.where()], [['reconnecting 1/5', 'continuing', 'resumed'], [], ON_MINI]);

  const h = await continuing(t);
  h.state.miniOnline = false;
  const away = hooked();
  await h.core.onTurnError(h.id, LOST, 7, away.hooks);
  assert.deepEqual([away.calls, h.state.sleeps.length, h.state.relocations, await h.where()], [[...RECONNECTS, 'switching', 'continuing', 'resumed'], 5, moved(h.id), ON_LOCAL]);
  assert.equal(away.ends(), 1);
});

test('a target that dropped mid-move is waited for with switching progress and then takes the task', async t => {
  const f = await continuing(t, {}, {}, 'local');
  f.state.relocateFailures = 1;
  f.state.relocateError = unreachable().error;
  const run = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
  assert.deepEqual([run.calls, f.state.relocations.length, await f.where(), continued(f.state.recovery.armed)], [['switching', 'continuing', 'resumed'], 2, ON_MINI, 1]);
});

test('with every other member out the group hands an exhausted quota back to the coordinator, and anything else falls back', async t => {
  for (const [signals, accept, expected] of [
    [LIMIT, true, ['accountsExhausted 7 accepted']],
    [LIMIT, false, ['accountsExhausted 7', 'beforeFallback', 'fallback 7']],
    [LOST, true, ['beforeFallback', 'fallback 7']],
  ] as const) {
    const f = await continuing(t);
    f.core.runtime.router.markCooling('anthropic', 'local', Date.now() + 60_000, 'claude-fable-5-2');
    f.state.miniSeenAgo = 10 * 60_000;
    f.state.miniOnline = false;
    const run = hooked({ accountsExhausted: accept });
    await f.core.onTurnError(f.id, signals, 7, run.hooks);
    assert.deepEqual([run.calls, run.ends(), f.state.relocations, f.state.recovery.armed, await f.where()], [expected, 1, [], [], ON_MINI]);
  }
});

test('a bot task moves on a turn failure only while its recovery token and lease are valid', async t => {
  for (const leased of [true, false]) {
    const f = await continuing(t);
    f.state.source = 'bot';
    f.state.recovery.candidate = leased;
    const run = hooked();
    await f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
    assert.deepEqual([run.calls, f.state.relocations.length, await f.where()], leased ? [['continuing', 'resumed'], 1, ON_LOCAL] : [DECLINED, 0, ON_MINI]);
  }
});

for (const lost of ['the recovery lease', 'an account switch', 'a profile hold', 'a hold generation', 'a binding change', 'the execution core closing'] as const) {
  test(`a turn-failure wait that loses ${lost} neither moves nor continues and falls back once`, async t => {
    const f = await continuing(t);
    f.state.miniOnline = false;
    let closing: Promise<void> | undefined, drainedAfter = -1;
    const run = hooked();
    f.state.onSleep = async () => {
      if (lost === 'the recovery lease') f.state.recovery.current = false;
      if (lost === 'an account switch') configureHostOwner({ userDataDir: host.profile, ownerId: 'next-' + f.id, mode: 'cloud' });
      if (lost === 'a profile hold') f.state.held = true;
      if (lost === 'a hold generation') f.state.generation++;
      if (lost === 'a binding change') await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
      if (lost === 'the execution core closing') closing = f.core.close().then(() => { drainedAfter = run.calls.length; });
    };
    await f.core.onTurnError(f.id, LOST, 7, run.hooks);
    await closing;
    assert.equal(drainedAfter, lost === 'the execution core closing' ? 3 : -1);
    assert.deepEqual([run.calls, run.ends(), f.state.relocations, continued(f.state.recovery.armed)],
      [['reconnecting 1/5', 'beforeFallback', 'fallback 7'], 1, [], 0]);
    if (lost !== 'an account switch') {
      assert.deepEqual(await f.where(), lost === 'a binding change' ? ['local', MINI.providerId, 'mini'] : ON_MINI);
    }
    if (lost === 'the execution core closing') {
      const late = hooked();
      assert.equal(f.core.mayHandleTurnError(f.id, LIMIT), false);
      await f.core.onTurnError(f.id, LIMIT, 7, late.hooks);
      assert.deepEqual([late.calls, f.state.relocations, await f.where()], [DECLINED, [], ON_MINI]);
    }
  });
}

test('a continuation armed after the move is cancelled when the checks fail right after, and the task falls back once on a fresh wait', async t => {
  const f = await continuing(t);
  f.state.recovery.afterRearm = () => { f.state.held = true; };
  const run = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
  assert.deepEqual([run.calls, run.ends(), f.state.recovery.cancelled, f.state.recovery.armed.length], [['beforeFallback', 'fallback 102'], 1, [101], 2]);
  assert.equal(f.state.recovery.armed[1], null);
});

test('authority lost while the reserve is read refuses the turn before it spends the accepted rebalance', async t => {
  const f = await rebalancing(t);
  assert.equal(await f.decide('c1'), true);
  const turn = await f.turnFor({ clientId: 'c1' });
  let armed = true;
  f.state.onLinkEpoch = () => {
    if (!armed) return;
    armed = false;
    queueMicrotask(() => { f.state.authorized = false; });
  };
  let calls = 0;
  await assert.rejects(f.core.execute(turn, async () => { calls++; return accepted('bad'); }), /caller revoked/);
  assert.equal(armed, false);
  assert.deepEqual([calls, f.state.relocations, f.binding()?.memberKey], [0, [], 'local']);
  for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  f.state.authorized = true;
  const sent: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor({ clientId: 'c1' }), f.send(sent, 'moved')), 'moved');
  assert.deepEqual([sent, f.state.relocations.length, f.binding()?.memberKey], [[MINI_KEY], 1, MINI_KEY]);
});

const LOSING = ['before its binding write', 'as its binding write finishes', 'right after its binding write lands', 'while history moves'] as const;
type Losing = typeof LOSING[number];
type LosingState = { deviceRevoked: boolean; beforeRelocate: () => void; beforeBindingWrite: () => void | Promise<void>; afterBindingWrite: () => void | Promise<void> };

function loseAccess(state: LosingState, when: Losing, meanwhile: () => void | Promise<void> = () => {}) {
  const revoke = () => { state.deviceRevoked = true; };
  if (when === 'while history moves') state.beforeRelocate = revoke;
  else if (when === 'before its binding write') state.beforeBindingWrite = () => { state.beforeBindingWrite = () => {}; revoke(); };
  else state.afterBindingWrite = async () => {
    state.afterBindingWrite = () => {};
    await meanwhile();
    revoke();
    if (when === 'as its binding write finishes') throw new Error('device revoked');
  };
}

for (const when of LOSING) test(`a rebalance whose device loses access ${when} keeps or takes back its binding and sends nothing`, async t => {
  const f = await rebalancing(t);
  assert.equal(await f.decide('c1'), true);
  loseAccess(f.state, when);
  const turn = await f.turnFor({ clientId: 'c1' });
  let calls = 0;
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel },
    () => f.core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async () => { calls++; return accepted('bad'); })), /device revoked/);
  const row = await f.row();
  assert.deepEqual([calls, f.state.relocations, f.binding()?.memberKey, row.providerId, row.agentDeviceId], [0, [], 'local', 'anthropic', null]);
  for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  f.state.deviceRevoked = false;
  f.state.beforeRelocate = () => {};
  const sent: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor(), f.send(sent, 'stayed')), 'stayed');
  assert.deepEqual([sent, f.binding()?.memberKey], [['local'], 'local']);
});

for (const reason of ['paused', 'removed'] as const) for (const when of LOSING) {
  test(`a continuation off a ${reason} computer whose device loses access ${when} keeps or takes back its binding and moves on the next authorized turn`, async t => {
    const f = await continuing(t, { members: reason === 'paused' ? [LOCAL, { ...MINI, paused: true }] : [LOCAL] });
    loseAccess(f.state, when);
    const turn = await f.turnFor();
    await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel },
      () => f.core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, f.send('bad'))), /device revoked/);
    assert.deepEqual([f.sent, f.state.relocations, await f.where()], [[], [], ON_MINI]);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
    f.state.deviceRevoked = false;
    f.state.beforeRelocate = () => {};
    assert.equal(await f.core.execute(await f.turnFor(), f.send('moved')), 'moved');
    assert.deepEqual([f.sent, f.state.relocations, await f.where()], [['local'], moved(f.id), ON_LOCAL]);
  });
}

for (const when of LOSING) test(`a turn-failure move whose device loses access ${when} keeps or takes back its binding, arms nothing and ends once`, async t => {
  const f = await continuing(t);
  loseAccess(f.state, when);
  const run = hooked();
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel }, () => f.core.onTurnError(f.id, LIMIT, 7, run.hooks));
  assert.deepEqual([run.calls, run.ends(), f.sent, f.state.relocations, continued(f.state.recovery.armed), await f.where()],
    [['beforeFallback', 'fallback 7'], 1, [], [], 0, ON_MINI]);
});

for (const when of ['as its binding write finishes', 'right after its binding write lands'] as const) {
  test(`a continuation off a removed computer that loses access ${when} leaves a binding written meanwhile in place`, async t => {
    const f = await continuing(t, { members: [LOCAL] });
    const newer = { providerId: 'anthropic', memberKey: DESK.key };
    loseAccess(f.state, when, () => f.storage.bindings.writeProviderGroupBinding(f.id, newer, Date.now(), host.lease.assertCurrent));
    const turn = await f.turnFor();
    await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel },
      () => f.core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, f.send('bad'))), /device revoked/);
    const row = await f.row();
    assert.deepEqual([f.sent, f.state.relocations, f.binding()?.memberKey, row.agentDeviceId], [[], [], DESK.key, 'mini']);
    for (const key of ['local', MINI_KEY]) assert.equal(f.core.runtime.router.running('anthropic', key), 0);
  });
}

test('a continuation off a removed computer whose move loses the race to another writer binding the same member leaves that binding alone', async t => {
  const f = await continuing(t, { members: [LOCAL] });
  const seen: { theirs?: ReturnType<typeof f.binding> } = {};
  f.state.beforeBindingWrite = async () => {
    f.state.beforeBindingWrite = () => {};
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, 1, host.lease.assertCurrent);
    seen.theirs = f.binding();
  };
  await assert.rejects(f.core.execute(await f.turnFor(), f.send('bad')), /Settings conflict/);
  const row = await f.row();
  assert.deepEqual([f.sent, f.state.relocations, seen.theirs?.at, f.binding(), row.agentDeviceId], [[], [], 1, seen.theirs, 'mini']);
});

async function sharedGroup(t: TestContext, members: readonly object[], bind?: string, sources: Sources = {}) {
  const f = await fixture(t, false, false, { ...sources, shares: true });
  await f.storage.groups.writeProviderGroup('anthropic', { strategy: 'order', members, autoSwitch: true });
  if (bind) {
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: bind }, Date.now(), host.lease.assertCurrent);
    if (bind === SHARE.key) host.db.drizzle.update(sessions).set({ providerId: 'anthropic', agentDeviceId: 'share:a' }).where(eq(sessions.id, f.id)).run();
  }
  const routes: string[] = [];
  async function run(turn: ExecutionTurn, first?: () => unknown) {
    const error = await f.core.execute(turn, async (route, send) => {
      routes.push(`${route.memberKey}@${route.agentDeviceId ?? 'here'}`);
      if (routes.length === 1 && first) return first() as never;
      send();
      return accepted(route.memberKey!);
    }).then(() => null, (failure: Error) => failure.message);
    return { error, routes: [...routes], binding: f.binding()?.memberKey ?? null, device: (await f.row()).agentDeviceId, moves: f.state.relocations.length };
  }
  return { ...f, run };
}

for (const port of ['no share handoff port', 'a share handoff without an executor'] as const) {
  test(`with ${port} a shared member is left out before picking: a mixed group runs here, and a lone share, a failover to it and a continuation pinned to it end unavailable without rebinding to it`, async t => {
    const sources = port === 'no share handoff port' ? {} : { shareExecutor: 'none' as const };
    const unavailable = /REMOTE_AGENT_GROUP_UNAVAILABLE/;
    const lone = await sharedGroup(t, [SHARE], undefined, sources);
    const pick = await lone.core.runtime.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-fable-5-2', localTask: true, fresh: true });
    assert.equal(pick.kind === 'member' && pick.member.key, SHARE.key);
    const first = await lone.run(lone.turn);
    assert.match(first.error!, unavailable);
    assert.deepEqual([first.routes, first.binding, first.device, first.moves], [[], null, null, 0]);

    const mixed = await sharedGroup(t, [SHARE, LOCAL], undefined, sources);
    const ran = await mixed.run(mixed.turn);
    assert.deepEqual([ran.error, ran.routes, ran.binding, ran.device, ran.moves], [null, ['local@here'], 'local', null, 0]);

    const failover = await sharedGroup(t, [LOCAL, SHARE], undefined, sources);
    const retried = await failover.run({ ...failover.turn, phase: 'retry' }, () => limited);
    assert.match(retried.error!, unavailable);
    assert.deepEqual([retried.routes, retried.binding, retried.device, retried.moves], [['local@here'], 'local', null, 0]);

    const pinned = await sharedGroup(t, [LOCAL, SHARE], SHARE.key, sources);
    const continued = await pinned.run({ ...pinned.turn, row: await pinned.row(), phase: 'continue' });
    assert.match(continued.error!, unavailable);
    assert.deepEqual([continued.routes, continued.binding, continued.device, continued.moves], [[], SHARE.key, 'share:a', 0]);

    const cooling = await sharedGroup(t, [LOCAL, SHARE], 'local', sources);
    cooling.core.runtime.router.markCooling('anthropic', 'local', Date.now() + 60 * 60_000, 'claude-fable-5-2');
    const moved = await cooling.run({ ...cooling.turn, row: await cooling.row(), phase: 'continue' });
    assert.match(moved.error!, /REMOTE_AGENT_GROUP_COOLING/);
    assert.deepEqual([moved.routes, moved.binding, moved.device, moved.moves], [[], 'local', null, 0]);
  });
}

const SHARE_X = { ...SHARE, key: `share:${PEER_SHARE}:anthropic`, agentDeviceId: `share:${PEER_SHARE}` } as const;
const HANDOFF_NOTES = {
  path: 'executionCore 选中共享成员后经 admit→预约目标→handoff→核对授权→写绑定→落路由→再核授权→分派；租约只在分派完成后保留，其余任何失败都撤回。交接失败按未启动处理：能换人就换，绑定和路由不留在没接上的电脑上。',
  proof: '没有会话路由证明（routeReady）、没有 executor、历史不在属主实际分到的电脑上、或租约拿到后读不到匹配的已授权凭据，一律保留执行层拒绝，不把拿到租约当成交接成功。',
} as const;

test('a shared member whose session route is not proven, or whose lease carries no matching authorization, keeps the execution refusal and releases what it took', async t => {
  assert.ok(HANDOFF_NOTES.path && HANDOFF_NOTES.proof);
  const unproven = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable', routeReady: false });
  const ran = await unproven.run(unproven.turn);
  assert.deepEqual([ran.error, ran.routes, ran.binding, unproven.state.share.calls], [null, ['local@here'], 'local', []]);
  const lone = await sharedGroup(t, [SHARE], undefined, { shareExecutor: 'reachable', routeReady: false });
  assert.match((await lone.run(lone.turn)).error!, /REMOTE_AGENT_GROUP_UNAVAILABLE/);
  const bare = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable', authorization: false });
  const failed = await bare.run(bare.turn);
  assert.match(failed.error!, /no execution authorization/);
  assert.deepEqual([failed.routes, failed.binding, failed.device, bare.state.share.calls.length, bare.state.share.releases.length], [[], null, null, 1, 1]);
});

test('a reachable shared member is handed off once for a local task and a same-account remote one, keeps its lease after the dispatch and is released on every failure before it', async t => {
  const kept = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  const first = await kept.run(kept.turn);
  assert.deepEqual([first.error, first.routes, first.binding, first.device, kept.state.share.calls, kept.state.share.releases],
    [null, [`${SHARE.key}@share:a`], SHARE.key, 'share:a', [`${kept.id} share:a`], []]);
  const own = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  const device = { controllerDeviceId: 'controller', channel };
  assert.equal(await runDeviceLinkInvokeContext(device, () => own.core.execute({ ...own.turn, source: getDeviceLinkInvokeContext() },
    async (route, send) => { send(); return accepted(route.agentDeviceId!); })), 'share:a');
  assert.deepEqual([own.state.share.calls.length, own.state.share.releases.length], [1, 0]);

  const cold = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  cold.state.ready = false;
  assert.match((await cold.run(cold.turn)).error!, /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([cold.state.share.calls, cold.state.share.releases], [[], []]);

  const broken = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  broken.state.share.fail = true;
  const taken = await broken.run(broken.turn);
  assert.deepEqual([taken.error, taken.routes, taken.binding, taken.device, broken.state.share.calls.length, broken.state.share.releases.length],
    [null, ['local@here'], 'local', null, 1, 1]);
  const alone = await sharedGroup(t, [SHARE], undefined, { shareExecutor: 'reachable' });
  alone.state.share.fail = true;
  const lost = await alone.run(alone.turn);
  assert.match(lost.error!, /REMOTE_AGENT_GROUP_/);
  assert.deepEqual([lost.routes, lost.binding, lost.device, alone.state.share.calls.length, alone.state.share.releases.length], [[], null, null, 1, 1]);

  const refused = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  const bounced = await refused.run(refused.turn, () => limited);
  assert.deepEqual([bounced.error, bounced.routes, bounced.binding, refused.state.share.calls.length, refused.state.share.releases.length],
    [null, [`${SHARE.key}@share:a`, 'local@here'], 'local', 1, 1]);
});

test('a model, engine, hold, group or abort change during the handoff ends the turn with the lease released, the task unbound and nothing dispatched', async t => {
  type Group = Awaited<ReturnType<typeof sharedGroup>>;
  const update = (f: Group, values: object) => { f.db.update(sessions).set(values).where(eq(sessions.id, f.id)).run(); };
  const changes: Record<string, (f: Group) => unknown> = {
    'a changed model': f => update(f, { model: 'claude-opus-5-6' }),
    'a changed engine': f => update(f, { agentKind: 'codex' }),
    'a profile hold': f => { f.state.held = true; },
    'a passed hold': f => { f.state.generation++; },
    'a changed group': f => f.storage.groups.writeProviderGroup('anthropic', { strategy: 'order', members: [LOCAL, SHARE], autoSwitch: true }),
    'an abort': f => { f.abort.abort(new Error('turn stopped')); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
    f.state.share.onHandoff = async () => { await change(f); };
    const result = await f.run(f.turn);
    f.state.held = false;
    assert.ok(result.error, name);
    assert.deepEqual([result.routes, result.binding, result.device, f.state.share.calls.length, f.state.share.releases.length, f.state.share.grants.size],
      [[], null, null, 1, 1, 0], name);
  }
});

test('a shared computer lost during the handoff is released and a mixed group picks a member that can run, and a pinned one leaves through the usual recovery', async t => {
  const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  f.state.share.onHandoff = async () => { f.state.share.reachable = false; };
  const ran = await f.run(f.turn);
  assert.deepEqual([ran.error, ran.routes, ran.binding, ran.device, f.state.share.calls.length, f.state.share.releases.length],
    [null, ['local@here'], 'local', null, 1, 1]);
  const pinned = await sharedGroup(t, [LOCAL, SHARE], SHARE.key, { shareExecutor: 'reachable' });
  pinned.state.share.fail = true;
  const moved = await pinned.run({ ...pinned.turn, row: await pinned.row(), phase: 'continue' });
  assert.deepEqual([moved.error, moved.routes, moved.binding, moved.device, moved.moves, pinned.state.share.calls.length, pinned.state.share.releases.length],
    [null, ['local@here'], 'local', null, 1, 1, 1]);
  const stuck = await sharedGroup(t, [LOCAL, SHARE], SHARE.key, { shareExecutor: 'reachable', relocate: false });
  stuck.state.share.fail = true;
  const kept = await stuck.run({ ...stuck.turn, row: await stuck.row(), phase: 'continue' });
  assert.match(kept.error!, /did not start/);
  assert.deepEqual([kept.routes, kept.binding, kept.device, stuck.state.share.releases.length], [[], SHARE.key, 'share:a', 1]);
});

test('a refused or uncertain dispatch releases the lease: not started after the send, a thrown dispatch and a completion that was never sent', async t => {
  const endings: Record<string, (send: () => void) => unknown> = {
    'not started after the send': send => { send(); return limited; },
    'a thrown dispatch': () => { throw new Error('dispatch lost'); },
    'a completion that was never sent': () => accepted('nothing sent'),
  };
  for (const [name, end] of Object.entries(endings)) {
    const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
    let calls = 0;
    await assert.rejects(f.core.execute(f.turn, async (_route, send) => { calls++; return end(send) as never; }), Error, name);
    assert.deepEqual([calls, f.state.share.calls.length, f.state.share.releases.length, f.state.share.grants.size], [1, 1, 1, 0], name);
  }
  const revoked = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  await assert.rejects(revoked.core.execute(revoked.turn, async (_route, send) => {
    revoked.state.share.grants.clear();
    send();
    return accepted('sent without authorization');
  }), /no execution authorization/);
  assert.equal(revoked.state.share.releases.length, 1);
});

test('a binding that cannot be written after the lease gives the lease back and dispatches nothing, and one that landed without its route is corrected to where the task really is on the next turn', async t => {
  type Group = Awaited<ReturnType<typeof sharedGroup>>;
  const before: Record<string, (f: Group) => unknown> = {
    'the write itself fails': () => { throw new Error('binding store failed'); },
    'the profile is held': f => { f.state.held = true; },
    'the hold already passed': f => { f.state.generation++; },
    'the reserved route is lost': f => { f.state.ready = false; },
    'the turn is stopped': f => { f.abort.abort(new Error('turn stopped')); },
    'the group changed': f => f.storage.groups.writeProviderGroup('anthropic', { strategy: 'order', members: [LOCAL, SHARE], autoSwitch: true }),
  };
  for (const [name, change] of Object.entries(before)) {
    const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
    f.state.beforeBindingWrite = async () => { await change(f); };
    const ran = await f.run(f.turn);
    f.state.held = false;
    assert.ok(ran.error, name);
    assert.deepEqual([ran.routes, ran.binding, ran.device, f.state.share.calls.length, f.state.share.releases, f.state.share.grants.size, f.state.releases],
      [[], null, null, 1, [`${f.id} share:a`], 0, 1], name);
  }
  const landed = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  landed.state.afterBindingWrite = () => { landed.state.afterBindingWrite = () => {}; throw new Error('binding reply lost'); };
  const lost = await landed.run(landed.turn);
  assert.match(lost.error!, /binding reply lost/);
  assert.deepEqual([lost.routes, lost.binding, lost.device, landed.state.share.releases.length, landed.state.share.grants.size], [[], SHARE.key, null, 1, 0]);
  const again = await landed.run(landed.turn);
  assert.deepEqual([again.error, again.routes, again.binding, again.device, landed.state.share.calls.length, landed.state.share.releases.length],
    [null, ['local@here'], 'local', null, 1, 1]);
});

test('guests, scoped controllers and shared tasks are refused before any shared member is picked or handed off', async t => {
  const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  for (const device of [{ controllerDeviceId: providerShareGuestPeer('a', 'member', 'guest-device'), channel },
    { controllerDeviceId: 'controller', channel, sharedTask: {} as never }]) {
    await assert.rejects(runDeviceLinkInvokeContext(device, () => f.core.execute({ ...f.turn, source: getDeviceLinkInvokeContext() }, async () => assert.fail('dispatched'))),
      /UNSUPPORTED_CAPABILITY/);
  }
  assert.deepEqual([f.state.share.calls, f.binding()], [[], null]);
});

test('a session hands off to a shared computer once at a time: the second concurrent turn is refused without a second handoff', async t => {
  const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  const gate = Promise.withResolvers<void>();
  f.state.share.onHandoff = () => gate.promise;
  const first = f.run(f.turn);
  while (!f.state.share.calls.length) await new Promise(resolve => setImmediate(resolve));
  const second = await f.core.execute(f.turn, async () => accepted('twice')).then(() => 'ran twice', (error: Error) => error.message);
  assert.match(second, /UNSUPPORTED_CAPABILITY/);
  gate.resolve();
  assert.equal((await first).error, null);
  assert.deepEqual([f.state.share.calls.length, f.state.share.releases.length], [1, 0]);
});

test('a share that cannot be reached is left out so a mixed group runs a member that can, a first-turn failover hands off once, and a pinned share continues with one handoff', async t => {
  const away = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
  away.state.share.reachable = false;
  const ran = await away.run(away.turn);
  assert.deepEqual([ran.error, ran.routes, ran.binding, away.state.share.calls], [null, ['local@here'], 'local', []]);

  const failover = await sharedGroup(t, [LOCAL, SHARE], undefined, { shareExecutor: 'reachable' });
  const retried = await failover.run({ ...failover.turn, phase: 'retry' }, () => limited);
  assert.deepEqual([retried.error, retried.routes, retried.binding, failover.state.share.calls.length, retried.moves],
    [null, ['local@here', `${SHARE.key}@share:a`], SHARE.key, 1, 0]);

  const pinned = await sharedGroup(t, [LOCAL, SHARE], SHARE.key, { shareExecutor: 'reachable' });
  const continued = await pinned.run({ ...pinned.turn, row: await pinned.row(), phase: 'continue' });
  assert.deepEqual([continued.error, continued.routes, continued.binding, continued.device, continued.moves, pinned.state.share.calls.length],
    [null, [`${SHARE.key}@share:a`], SHARE.key, 'share:a', 0, 1]);
});

test('the real shared task executor hands a local task over once and the conversation runs on the computer the owner granted, through the reserved route and the real outbound', async t => {
  const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
  const peers = f.peers!, sys = f.sys!, dispatch = f.dispatch!;
  assert.equal(await f.core.execute(f.turn, async (route, send) => {
    assert.equal(dispatch.admitsDevice(f.id, route.agentDeviceId), false);
    assert.equal(dispatch.runReserved(f.id, () => dispatch.admitsDevice(f.id, route.agentDeviceId)), true);
    const run = await sys.outbound.start(peers.startFor(PEER_SHARE, f.id, outboundPayload(f.id), route.memberKey));
    send();
    await sys.outbound.send(f.id, [{ type: 'user', content: 'hello shared computer' }], { runId: run.runId });
    return accepted('ran there');
  }), 'ran there');
  const grant = sys.executor.authorization(f.id, SHARE_X.key);
  assert.deepEqual([grant?.phase, grant?.shareId, grant?.sessionId, grant?.memberKey, grant?.executorDeviceId], ['granted', PEER_SHARE, f.id, SHARE_X.key, 'exec-1']);
  const there = peers.machines.get('exec-1')!.state, owner = peers.machines.get(OWNER_DEVICE)!.state;
  assert.deepEqual([there.starts, there.sends.length, owner.starts, peers.ledger.allocations.length, peers.ledger.releases.length, peers.wire.refused], [1, 1, 0, 1, 0, []]);
  assert.deepEqual([f.binding()?.memberKey, (await f.row()).agentDeviceId], [SHARE_X.key, `share:${PEER_SHARE}`]);
  await sys.outbound.close(f.id);
});

test('with the real executor a revoked share, a missing region link, an unproven route or a hold keeps the share out, and a revoke, a refused owner or a failed start after the lease gives it back', async t => {
  const outcomes: unknown[] = [];
  const cases: Record<string, (f: Awaited<ReturnType<typeof sharedGroup>>) => void> = {
    'revoked before': f => { f.peers!.share.shared = false; },
    'no region link': f => { f.peers!.region.sameAvailable = false; },
    'not writable': f => { f.peers!.share.writable = false; },
    'owner refuses': f => { f.peers!.ledger.allocateFails = 9; },
    'revoked during': f => { f.peers!.wire.beforeWrite = async () => { f.peers!.share.shared = false; }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
    change(f);
    const ran = await f.run(f.turn);
    outcomes.push([name, ran.error, ran.routes, ran.binding, ran.device, f.peers!.ledger.slots.size, f.sys!.executor.authorization(f.id, SHARE_X.key)]);
  }
  assert.deepEqual(outcomes, Object.keys(cases).map(name => [name, null, ['local@here'], 'local', null, 0, null]));

  const unproven = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real', routeReady: false });
  assert.deepEqual([(await unproven.run(unproven.turn)).routes, unproven.peers!.ledger.allocations.length], [['local@here'], 0]);

  const bounced = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
  const back = await bounced.run(bounced.turn, () => limited);
  assert.deepEqual([back.error, back.routes, back.binding, back.device], [null, [`${SHARE_X.key}@share:${PEER_SHARE}`, 'local@here'], 'local', null]);
  assert.deepEqual([bounced.peers!.ledger.allocations.length, bounced.peers!.ledger.releases.length, bounced.peers!.ledger.slots.size], [1, 1, 0]);

  const held = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
  held.peers!.ledger.allocateHook = async () => { held.state.held = true; };
  const stopped = await held.run(held.turn);
  held.state.held = false;
  assert.ok(stopped.error);
  assert.deepEqual([stopped.routes, stopped.binding, stopped.device, held.sys!.executor.authorization(held.id, SHARE_X.key), held.peers!.ledger.slots.size], [[], null, null, null, 0]);
});

test('with the real executor a binding write that fails, a hold, a lost writer, a revoke or a lost link after the lease dispatches nothing and leaves no usable authorization', async t => {
  type Group = Awaited<ReturnType<typeof sharedGroup>>;
  const losses: Record<string, { change: (f: Group) => void; slots: number }> = {
    'the write fails': { change: () => { throw new Error('binding store failed'); }, slots: 0 },
    'a hold': { change: f => { f.state.held = true; }, slots: 0 },
    'a hold that takes the writer': { change: f => { f.state.held = true; f.peers!.share.writable = false; }, slots: 1 },
    'a revoked share': { change: f => { f.peers!.share.shared = false; }, slots: 1 },
    'a new share epoch': { change: f => { f.peers!.share.epoch++; }, slots: 0 },
    'a rebuilt executor link': { change: f => { f.peers!.rebuild(f.peers!.peerOf('exec-1', PEER_SHARE)); }, slots: 0 },
  };
  for (const [name, { change, slots }] of Object.entries(losses)) {
    const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
    f.state.beforeBindingWrite = () => {
      assert.equal(f.sys!.executor.authorization(f.id, SHARE_X.key)?.phase, 'granted', name);
      change(f);
    };
    const ran = await f.run(f.turn);
    f.state.held = false;
    assert.ok(ran.error, name);
    assert.deepEqual([ran.routes, f.peers!.ledger.allocations.length, f.peers!.ledger.slots.size, f.sys!.executor.authorization(f.id, SHARE_X.key), f.dispatch!.reserved(f.id)],
      [[], 1, slots, null, null], name);
    assert.deepEqual([...f.peers!.machines.values()].map(machine => machine.state.starts), [0, 0], name);
  }
});

test('with the real executor a revoke between the dispatch and its send stops the send, and nothing starts on the shared computer', async t => {
  const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
  let sent = false;
  await assert.rejects(f.core.execute(f.turn, async (route, send) => {
    assert.equal(route.memberKey, SHARE_X.key);
    f.peers!.share.shared = false;
    await assert.rejects(f.sys!.outbound.start(f.peers!.startFor(PEER_SHARE, f.id, outboundPayload(f.id), route.memberKey)));
    send();
    sent = true;
    return accepted('sent after the revoke');
  }));
  assert.deepEqual([sent, f.sys!.executor.authorization(f.id, SHARE_X.key), f.peers!.machines.get('exec-1')!.state.starts], [false, null, 0]);
});

test('the next turn of a task on a real shared computer continues the open conversation on the same lease, a dead link asks the owner again, and a computer without the proven history is refused and released', async t => {
  const history = { device: 'exec-1' as string | null, asked: [] as (string | null)[] };
  const proof = (_target: ProviderGroupShareTarget, sessionId: string, device: string | null) => {
    assert.ok(sessionId);
    history.asked.push(device);
    return device === null || device === history.device;
  };
  const f = await sharedGroup(t, [SHARE_X], undefined, { shareExecutor: 'real', routeReady: proof });
  const peers = f.peers!, sys = f.sys!;
  const say = async (runId: string, content: string) => sys.outbound.send(f.id, [{ type: 'user', content }], { runId });
  const runId = await f.core.execute(f.turn, async (route, send) => {
    const run = await sys.outbound.start(peers.startFor(PEER_SHARE, f.id, outboundPayload(f.id), route.memberKey));
    send();
    await say(run.runId, 'first');
    return accepted(run.runId);
  });
  assert.equal(await f.core.execute({ ...f.turn, row: await f.row(), phase: 'continue' }, async (_route, send) => {
    send();
    await say(runId, 'second');
    return accepted('same conversation');
  }), 'same conversation');
  const there = peers.machines.get('exec-1')!.state;
  assert.deepEqual([there.starts, there.sends.length, peers.seen.closed, peers.ledger.allocations.length, peers.ledger.releases.length], [1, 2, [], 1, 0]);
  assert.deepEqual([f.binding()?.memberKey, new Set(history.asked)], [SHARE_X.key, new Set([null, 'exec-1'])]);
  await sys.outbound.close(f.id);

  const next = async () => f.run({ ...f.turn, row: await f.row(), phase: 'continue' });
  peers.rebuild(peers.peerOf('exec-1', PEER_SHARE));
  assert.equal((await next()).error, null);
  assert.deepEqual([peers.ledger.allocations.length, sys.executor.authorization(f.id, SHARE_X.key)?.executorDeviceId], [2, 'exec-1']);

  peers.ledger.executorFor = OWNER_DEVICE;
  peers.rebuild(peers.peerOf('exec-1', PEER_SHARE));
  const elsewhere = await next();
  assert.match(elsewhere.error!, /no proven session route or history/);
  assert.deepEqual([elsewhere.routes.length, elsewhere.binding, elsewhere.device, sys.executor.authorization(f.id, SHARE_X.key), peers.ledger.slots.size],
    [1, SHARE_X.key, `share:${PEER_SHARE}`, null, 0]);
});

test('a turn that already ran on the shared computer keeps its lease when the turn is stopped or the controlling device is lost before the receipt', async t => {
  const losses: Record<string, (f: Awaited<ReturnType<typeof sharedGroup>>) => void> = {
    'a stopped turn': f => { f.abort.abort(new Error('turn stopped')); },
    'a lost controlling device': f => { f.state.deviceRevoked = true; },
  };
  for (const [name, lose] of Object.entries(losses)) {
    const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
    await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel },
      () => f.core.execute({ ...f.turn, source: getDeviceLinkInvokeContext() }, async (_route, send) => {
        send();
        lose(f);
        return accepted('already running there');
      })), Error, name);
    assert.deepEqual([f.state.share.calls.length, f.state.share.releases, f.state.share.grants.size], [1, [], 1], name);
  }
});

test('short shared quota and overload failures reach the group router with their distinct causes', async t => {
  for (const cause of ['usage-limit', 'overload'] as const) {
    const f = await sharedGroup(t, [SHARE, LOCAL], undefined, { shareExecutor: 'reachable' });
    const mark = t.mock.method(f.core.runtime.ownerScope().router, 'markCooling');
    const usageResetAt = Date.now() + 90_000;
    const error = cause === 'usage-limit'
      ? Object.assign(new Error('quota'), { sdkError: 'rate_limit', usageResetAt })
      : Object.assign(new Error('currently overloaded'), { errorStatus: 529 });
    const result = await f.run(f.turn, () => ({ kind: 'not-started', error }));
    assert.equal(result.error, null);
    assert.equal(mark.mock.calls.length, 1);
    const [provider, member, until, model, reason] = mark.mock.calls[0]!.arguments;
    assert.deepEqual([provider, member, model, reason], ['anthropic', SHARE.key, 'claude-fable-5-2', cause]);
    if (cause === 'usage-limit') assert.equal(until, usageResetAt);
  }
});

test('a later turn that cannot be sent leaves the standing lease alone, and moving the task off the shared computer gives it back once', async t => {
  const open = async (members: readonly object[] = [SHARE, LOCAL]) => {
    const f = await sharedGroup(t, members, undefined, { shareExecutor: 'reachable' });
    assert.equal((await f.run(f.turn)).error, null);
    const again = async (first?: () => unknown, phase: 'continue' | 'retry' = 'continue') => {
      const attempts: string[] = [];
      const error = await f.core.execute({ ...f.turn, row: await f.row(), phase }, async (route, send) => {
        attempts.push(route.memberKey!);
        if (attempts.length === 1 && first) return first() as never;
        send();
        return accepted(route.memberKey!);
      }).then(() => null, (failure: Error) => failure.message);
      return { error, attempts, binding: f.binding()?.memberKey, calls: f.state.share.calls.length, releases: f.state.share.releases.length };
    };
    return { ...f, again };
  };
  const stopped = await open();
  assert.deepEqual(await stopped.again(() => { throw new Error('dispatch lost'); }),
    { error: 'dispatch lost', attempts: [SHARE.key], binding: SHARE.key, calls: 1, releases: 0 });
  assert.deepEqual(await stopped.again(), { error: null, attempts: [SHARE.key], binding: SHARE.key, calls: 1, releases: 0 });

  const limitedThere = await open();
  assert.deepEqual(await limitedThere.again(() => limited), { error: null, attempts: [SHARE.key, 'local'], binding: 'local', calls: 1, releases: 1 });

  const denial = new Error('[REMOTE_AGENT_INVALID] this shared task is not authorized on this computer');
  const unsent = () => ({ kind: 'not-started', error: denial });
  const moved = await open();
  assert.deepEqual(await moved.again(unsent), { error: null, attempts: [SHARE.key, 'local'], binding: 'local', calls: 1, releases: 1 });
  for (const [members, answer] of [[[SHARE, LOCAL], () => { throw denial; }], [[SHARE], unsent]] as const) {
    const denied = await open(members);
    assert.deepEqual(await denied.again(answer), { error: denial.message, attempts: [SHARE.key], binding: SHARE.key, calls: 1, releases: 1 });
    assert.deepEqual(await denied.again(), { error: null, attempts: [SHARE.key], binding: SHARE.key, calls: 2, releases: 1 });
  }

  const retried = await open();
  assert.deepEqual(await retried.again(() => limited, 'retry'), { error: null, attempts: [SHARE.key, 'local'], binding: 'local', calls: 1, releases: 1 });

  const cooling = await open();
  cooling.core.runtime.router.markCooling('anthropic', SHARE.key, Date.now() + 60 * 60_000, 'claude-fable-5-2');
  assert.deepEqual(await cooling.again(), { error: null, attempts: ['local'], binding: 'local', calls: 1, releases: 1 });

  const failed = await open();
  const run = hooked();
  await failed.core.onTurnError(failed.id, LIMIT, 7, run.hooks);
  assert.deepEqual([run.calls, failed.binding()?.memberKey, failed.state.share.releases.length, failed.state.share.grants.size], [['continuing', 'resumed'], 'local', 1, 0]);
});

test('an engine, model, link or share change while the binding or the route is being written leaves neither of them on the shared computer', async t => {
  type Group = Awaited<ReturnType<typeof sharedGroup>>;
  const changes: Record<string, (f: Group) => void> = {
    'a changed model': f => { f.db.update(sessions).set({ model: 'claude-opus-5-6' }).where(eq(sessions.id, f.id)).run(); },
    'a changed engine': f => { f.db.update(sessions).set({ agentKind: 'codex' }).where(eq(sessions.id, f.id)).run(); },
    'a rebuilt executor link': f => { f.peers!.rebuild(f.peers!.peerOf('exec-1', PEER_SHARE)); },
    'a revoked share': f => { f.peers!.share.shared = false; },
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const when of ['beforeBindingWrite', 'afterBindingWrite'] as const) {
      const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
      f.state[when] = () => { change(f); };
      const ran = await f.run(f.turn);
      assert.ok(ran.error, `${name} ${when}`);
      assert.deepEqual([ran.routes, ran.binding, ran.device, f.sys!.executor.authorization(f.id, SHARE_X.key)],
        [[], when === 'beforeBindingWrite' ? null : SHARE_X.key, null, null], `${name} ${when}`);
    }
  }
});

test('two concurrent turns of one task reach the real owner once and only the first one runs there', async t => {
  const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { shareExecutor: 'real' });
  const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  f.peers!.ledger.allocateHook = async () => { asked.resolve(); await answer.promise; };
  const first = f.run(f.turn);
  await asked.promise;
  await assert.rejects(f.core.execute(f.turn, async () => accepted('twice')), /UNSUPPORTED_CAPABILITY/);
  answer.resolve();
  const ran = await first;
  assert.deepEqual([ran.error, ran.routes, ran.binding], [null, [`${SHARE_X.key}@share:${PEER_SHARE}`], SHARE_X.key]);
  assert.deepEqual([f.peers!.ledger.allocations.length, f.peers!.ledger.releases.length, f.peers!.ledger.slots.size, f.sys!.executor.authorization(f.id, SHARE_X.key)?.phase],
    [1, 0, 1, 'granted']);
});

test('a continuation with history never moves to a reachable shared member, so the next member that can run it takes over and the share is never handed off', async t => {
  const f = await continuing(t, SHARED_FIRST, { shares: true, shareExecutor: 'reachable' });
  f.state.miniWeek = 100;
  const attempts: string[] = [];
  assert.equal(await f.core.execute(await f.turnFor(), async (route, send) => {
    attempts.push(route.memberKey!);
    send();
    return accepted('moved');
  }), 'moved');
  assert.deepEqual([attempts, f.state.share.calls, f.state.share.releases, f.state.relocations, await f.where()], [['local'], [], [], moved(f.id), ON_LOCAL]);
});

const SHARED_FIRST = { members: [SHARE, LOCAL, MINI], strategy: 'order' };

for (const reason of ['is out of quota', 'was paused', 'was removed', 'refused the turn before sending'] as const) {
  test(`a continuation whose computer ${reason} skips a shared member it cannot hand off and moves to a member that can run it`, async t => {
    const members = reason === 'was paused' ? [SHARE, LOCAL, { ...MINI, paused: true }] : reason === 'was removed' ? [SHARE, LOCAL] : SHARED_FIRST.members;
    const f = await continuing(t, { ...SHARED_FIRST, members }, { shares: true });
    if (reason === 'is out of quota') f.state.miniWeek = 100;
    const attempts: string[] = [];
    assert.equal(await f.core.execute(await f.turnFor(), async (route, send) => {
      attempts.push(route.memberKey!);
      if (route.agentDeviceId) return limited;
      send();
      return accepted('moved');
    }), 'moved');
    assert.deepEqual([attempts, f.state.relocations, await f.where()],
      [reason === 'refused the turn before sending' ? [MINI_KEY, 'local'] : ['local'], moved(f.id), ON_LOCAL]);
  });
}

test('a failed turn skips a shared member it cannot hand off and moves to a member that can run it, and with only that share left it is handed back unmoved', async t => {
  const f = await continuing(t, SHARED_FIRST, { shares: true });
  const run = hooked();
  await f.core.onTurnError(f.id, LIMIT, 7, run.hooks);
  assert.deepEqual([run.calls, f.sent, f.state.relocations, await f.where(), continued(f.state.recovery.armed)], [['continuing', 'resumed'], [], moved(f.id), ON_LOCAL, 1]);
  const g = await continuing(t, { members: [SHARE, MINI], strategy: 'order' }, { shares: true });
  const lone = hooked();
  await g.core.onTurnError(g.id, LIMIT, 7, lone.hooks);
  assert.deepEqual([lone.calls, g.state.relocations, g.state.recovery.armed, await g.where()],
    [['accountsExhausted 7', 'beforeFallback', 'fallback 7'], [], [], ON_MINI]);
});

const starts = { route: { canStartShare: () => true }, shareExecutor: 'real' } as const satisfies Sources;
const nativeRow = (id: string, sdkSessionId: string | null, agentDeviceId: string | null = `share:${PEER_SHARE}`) =>
  host.db.drizzle.update(sessions).set({ sdkSessionId, agentDeviceId }).where(eq(sessions.id, id)).run();
async function historied(t: TestContext, sources: Sources = starts, members: readonly object[] = [SHARE_X]) {
  const f = await sharedGroup(t, members, undefined, sources);
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: SHARE_X.key }, Date.now(), host.lease.assertCurrent);
  nativeRow(f.id, 'native-1');
  f.peers!.ledger.locations.set(f.id, 'exec-1');
  const next = async () => f.run({ ...f.turn, row: await f.row(), phase: 'continue' });
  return { ...f, next, grant: () => f.sys!.executor.authorization(f.id, SHARE_X.key), ledger: f.peers!.ledger };
}

test('with the proven route a new task runs on the shared computer, keeps that lease once its native id is stored, and after the lease is lost is located first and goes back to the same computer', async t => {
  const asked: unknown[] = [];
  const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { ...starts, route: { canStartShare: (target, sessionId) => { asked.push([target.agentDeviceId, sessionId]); return true; } } });
  const peers = f.peers!, sys = f.sys!, ledger = peers.ledger;
  const say = (runId: string, content: string) => sys.outbound.send(f.id, [{ type: 'user', content }], { runId });
  const runId = await f.core.execute(f.turn, async (route, send) => {
    const run = await sys.outbound.start(peers.startFor(PEER_SHARE, f.id, outboundPayload(f.id), route.memberKey));
    host.db.drizzle.update(sessions).set({ sdkSessionId: 'native-1' }).where(eq(sessions.id, f.id)).run();
    send();
    await say(run.runId, 'first');
    return accepted(run.runId);
  });
  assert.deepEqual([asked[0], (await f.row()).agentDeviceId, (await f.row()).sdkSessionId], [[`share:${PEER_SHARE}`, f.id], `share:${PEER_SHARE}`, 'native-1']);
  assert.equal(await f.core.execute({ ...f.turn, row: await f.row(), phase: 'continue' }, async (_route, send) => {
    send();
    await say(runId, 'second');
    return accepted('same conversation');
  }), 'same conversation');
  const there = peers.machines.get('exec-1')!.state;
  assert.deepEqual([there.starts, there.sends.length, ledger.allocations.length, ledger.located, ledger.releases.length], [1, 2, 1, [], 0]);
  await sys.outbound.close(f.id);

  ledger.executorFor = 'exec-2';
  peers.rebuild(peers.peerOf('exec-1', PEER_SHARE));
  assert.equal(sys.executor.authorization(f.id, SHARE_X.key), null);
  const back = await f.run({ ...f.turn, row: await f.row(), phase: 'continue' });
  const grant = sys.executor.authorization(f.id, SHARE_X.key);
  assert.deepEqual([back.error, back.routes, ledger.located, ledger.allocations.map(a => a.preferredExecutorDeviceId ?? null), grant?.executorDeviceId, grant?.historyChecked],
    [null, [`${SHARE_X.key}@share:${PEER_SHARE}`], [f.id], [null, 'exec-1'], 'exec-1', true]);
});

test('with the proven route a cleared conversation, and one the shared computer has to start over, keep the lease: the new native id is accepted before the send and on the next turn', async t => {
  const f = await historied(t);
  const store = (sdkSessionId: string | null) => nativeRow(f.id, sdkSessionId);
  const turn = async (starting: () => void) => {
    let sent = false;
    await f.core.execute({ ...f.turn, row: await f.row(), phase: 'continue' }, async (_route, send) => { starting(); send(); sent = true; return accepted('sent'); });
    return sent;
  };
  assert.equal(await turn(() => {}), true);
  const generation = f.grant()?.generation;
  store(null);
  assert.equal(await turn(() => { store('native-2'); }), true);
  assert.equal(await turn(() => { store(null); store('native-3'); }), true);
  assert.equal(await turn(() => {}), true);
  assert.deepEqual([f.grant()?.generation === generation, f.ledger.located.length, f.ledger.allocations.length, f.ledger.releases.length], [true, 1, 1, 0]);
});

test('with the proven route a task whose history the owner cannot look up, or hands to another computer, is refused and nothing is dispatched or left allocated', async t => {
  const cases: [string, Sources, (f: Awaited<ReturnType<typeof historied>>) => void, RegExp, number, number][] = [
    ['another computer', starts, f => { f.ledger.movedTo = 'exec-2'; }, /RECOVERY_history/, 1, 1],
    ['an owner too old to answer', { ...starts, route: { ...starts.route, locates: false } }, () => {}, /RECOVERY_unsupported/, 1, 0],
    ['a link lost while asking', starts, f => { f.ledger.locateHook = async () => { f.peers!.rebuild(f.peers!.peerOf(OWNER_DEVICE, PEER_SHARE)); }; }, /RECOVERY_relay\] \[SHARED_TASK_STAGE_owner/, 1, 0],
  ];
  for (const [name, sources, change, expected, located, allocated] of cases) {
    const f = await historied(t, sources);
    change(f);
    const ran = await f.next();
    assert.match(ran.error!, expected, name);
    assert.deepEqual([ran.routes, ran.binding, ran.device, ran.moves, f.ledger.located.length, f.ledger.allocations.length, f.ledger.slots.size, f.grant()],
      [[], SHARE_X.key, `share:${PEER_SHARE}`, 0, located, allocated, 0, null], name);
  }
});

test('with the proven route an owner that assigns no other computer is where a new task runs and where a task whose history it has nowhere else goes on', async t => {
  for (const [started, located, allocated] of [[false, 0, 1], [true, 1, 0]] as const) {
    const f = started ? await historied(t) : await sharedGroup(t, [SHARE_X, LOCAL], undefined, starts);
    const ledger = f.peers!.ledger;
    ledger.locations.clear();
    ledger.ownerRuns = true;
    const ran = await f.run(started ? { ...f.turn, row: await f.row(), phase: 'continue' } : f.turn);
    assert.deepEqual([ran.error, ran.routes, ran.binding, ran.device], [null, [`${SHARE_X.key}@share:${PEER_SHARE}`], SHARE_X.key, `share:${PEER_SHARE}`]);
    const grant = f.sys!.executor.authorization(f.id, SHARE_X.key);
    assert.deepEqual([grant?.executorDeviceId, grant?.runsOnOwner, grant?.historyChecked], [OWNER_DEVICE, true, true]);
    assert.deepEqual([ledger.located.length, ledger.allocations.length, ledger.slots.size, ledger.releases], [located, allocated, 0, []]);
  }
});

test('with the proven route history that is not on this share, or no starter, keeps the owner unasked, and a mixed group runs a member that can', async t => {
  for (const device of [null, 'mini', 'share:a']) {
    const f = await historied(t);
    nativeRow(f.id, 'native-1', device);
    const ran = await f.next();
    assert.ok(ran.error, String(device));
    assert.deepEqual([ran.routes, f.peers!.wire.connects, f.ledger.located, f.ledger.allocations], [[], [], [], []], String(device));
  }
  for (const canStartShare of [undefined, () => false, () => { throw new Error('the starter is not built'); }] as (CanStartShare | undefined)[]) {
    const f = await sharedGroup(t, [SHARE_X, LOCAL], undefined, { ...starts, route: canStartShare ? { canStartShare } : {} });
    const ran = await f.run(f.turn);
    assert.deepEqual([ran.error, ran.routes, ran.binding, ran.device, f.peers!.wire.connects], [null, ['local@here'], 'local', null, []]);
  }
});

test('with the proven route a hold, another account, a replaced database or a changed task while the owner is being asked stops before the allocation', async t => {
  type Historied = Awaited<ReturnType<typeof historied>>;
  const changes: Record<string, (f: Historied) => void> = {
    'a hold': f => { f.state.held = true; },
    'another account': () => { configureHostOwner({ userDataDir: host.profile, ownerId: 'owner-other', mode: 'cloud' }); host.setDb('owner-other'); },
    'the database of another account': () => { host.setDb('owner-other'); },
    'another native id': f => { nativeRow(f.id, 'native-2'); },
    'a revoked share': f => { f.peers!.share.shared = false; },
    'another share member epoch': f => { f.peers!.share.epoch++; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await historied(t);
    f.ledger.locateHook = async () => { change(f); };
    const ran = await f.next().catch((error: Error) => ({ error: error.message, routes: [] as string[] }));
    f.state.held = false;
    assert.ok(ran.error, name);
    assert.deepEqual([ran.routes, f.ledger.located.length, f.ledger.allocations, f.grant()], [[], 1, [], null], name);
  }
});

test('stale local binding reconcile inside executionCore holds withWriter across dual-file CONFLICT, refuses concurrent rewrite or missing withWriter, and preserves localAccountIds members', async t => {
  const { core, turn, row, storage, binding, db, id, ports, bundle, state } = await fixture(t);
  await storage.groups.writeProviderGroup('other-group', { members: [{ ...LOCAL, providerId: 'other-group' }], autoSwitch: false });
  await storage.bindings.writeProviderGroupBinding(id, { providerId: 'other-group', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  const remotePath = ownerScopedUserDataPath('provider-group-remote-bindings.json');
  const writeRemoteResidue = (providerId: string) => {
    const existing = fs.existsSync(remotePath) ? JSON.parse(fs.readFileSync(remotePath, 'utf8')) : { version: 1, sessions: {} };
    existing.sessions ??= {};
    existing.sessions[id] = { providerId, memberKey: `device:peer-residue:${providerId}`, groupDeviceId: 'peer-residue', at: Date.now() };
    fs.writeFileSync(remotePath, JSON.stringify(existing, null, 2));
  };
  writeRemoteResidue('other-group');

  const dualResult = await core.execute({ ...turn, row: await row() }, async (route, send) => {
    send();
    return accepted(`${route.providerId}:${route.memberKey}`);
  });
  assert.equal(dualResult, 'anthropic:local');
  assert.equal(binding()?.providerId, 'anthropic');
  assert.equal(storage.bindings.listRemoteProviderGroupBindings()[id], undefined);

  await storage.bindings.writeProviderGroupBinding(id, { providerId: 'other-group', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  writeRemoteResidue('other-group');
  let injected = false;
  state.beforeBindingWrite = async () => {
    if (injected) return;
    injected = true;
    const localPath = ownerScopedUserDataPath('provider-group-bindings.json');
    const disk = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    disk.sessions[id] = { providerId: 'fresh-concurrent', memberKey: 'local', at: Date.now() + 5 };
    fs.writeFileSync(localPath, JSON.stringify(disk, null, 2));
  };
  await assert.rejects(
    core.execute({ ...turn, row: await row() }, async (_route, send) => {
      send();
      return accepted('unexpected');
    }),
    /conflict|UNSUPPORTED_CAPABILITY/i,
  );
  state.beforeBindingWrite = () => {};
  assert.equal(binding()?.providerId, 'fresh-concurrent');

  const noWriterCore = createProviderExecutionCore({
    ...ports,
    profileDir: host.profile,
    admission: () => host.lease,
    held: () => state.held,
    holdGeneration: () => state.generation,
    live: () => true,
    assertExclusiveWriter: () => {},
    storage: { groups: storage.groups, bindings: storage.bindings },
    locator: { resolveImplicitProvider: async () => null, localDeviceId: () => null },
    isEligible: async () => true,
    runtime: bundle.runtime,
    scheduling: bundle.scheduling,
    rebalance: bundle.rebalance,
  });
  t.after(() => noWriterCore.close());
  await storage.bindings.writeProviderGroupBinding(id, { providerId: 'other-group', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  await assert.rejects(
    noWriterCore.execute({ ...turn, row: await row() }, async (_route, send) => {
      send();
      return accepted('unexpected');
    }),
    /UNSUPPORTED_CAPABILITY/,
  );
  assert.equal(binding()?.providerId, 'other-group');

  await storage.groups.writeProviderGroup('multi-owner', {
    members: [{ ...LOCAL, providerId: 'multi-owner' }],
    localAccountIds: ['multi-extra'],
    autoSwitch: false,
  });
  await storage.bindings.writeProviderGroupBinding(id, { providerId: 'multi-owner', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  await db.update(sessions).set({ providerId: 'multi-extra' }).where(eq(sessions.id, id));
  await assert.rejects(
    core.execute({ ...turn, row: await row() }, async (_route, send) => {
      send();
      return accepted('unexpected');
    }),
    /UNSUPPORTED_CAPABILITY/,
  );
  assert.equal(binding()?.providerId, 'multi-owner');
});
