import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import type { InvokeResultPayload } from '@cindy/device-link';
import { activeOwnerScopeKey, commitVolatileAppSession, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createAvailabilityPolicy } from '../../../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { REMOTE_STARTUP_RESTART_RECOVERY_REASON } from '../../../../../desktop/src/main/maker-ipc/botCandidateRecovery.js';
import { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import { readProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { createProviderGroupStore } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createHostProviderGroupDeviceDispatch } from '../../../assembly/provider-group-device-dispatch.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createFakeMaker } from '../../../test-support/input-queue-maker.mjs';
import { LOCAL, MINI, claude, claudeUsage, minicomputer } from '../../../test-support/provider-group-fixture.js';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createInputQueue } from '../../input-queue.mjs';
import { createHostProviderGroupRuntime } from '../../provider-group-runtime.js';
import { createProviderExecutionCore, type ExecutionRoute, type ExecutionTurn } from './executionCore.js';
import { createProviderGroupSend, isStartupRecoveryRetry, type ProviderGroupExecutor } from './groupSendCore.js';

type Result = { accepted: boolean; reason?: string; outcome?: unknown };
type Settled = { kind: 'completed'; result: Result } | { kind: 'not-started'; error: unknown };

const LOCAL_ROUTE: ExecutionRoute = { providerId: 'local-a', agentDeviceId: null, memberKey: 'local' };
const DEVICE_ROUTE: ExecutionRoute = { providerId: 'mini-a', agentDeviceId: 'mini', memberKey: 'device:mini' };

function scripted(
  routes: ExecutionRoute[],
  seen: { turns: ExecutionTurn[]; settled: Settled[]; beforeSendCalls?: number; completedCalls?: number },
  options: { checkBeforeSend?: () => void } = {},
): ProviderGroupExecutor {
  return {
    async execute(turn, dispatch) {
      seen.turns.push(turn);
      let last: unknown;
      for (const route of routes) {
        let sent = false;
        const settled = await dispatch(route, () => {
          if (sent) throw new Error('[PRECONDITION_FAILED] beforeSend already called');
          turn.assertSessionCurrent();
          turn.assertCallerCurrent();
          options.checkBeforeSend?.();
          sent = true;
          seen.beforeSendCalls = (seen.beforeSendCalls ?? 0) + 1;
        }) as Settled;
        seen.settled.push(settled);
        if (settled.kind === 'completed') {
          if (!sent) throw new Error('[PRECONDITION_FAILED] completed without beforeSend');
          turn.assertSessionCurrent();
          turn.assertCallerCurrent();
          seen.completedCalls = (seen.completedCalls ?? 0) + 1;
          return settled.result as never;
        }
        if (sent) throw settled.error;
        last = settled.error;
      }
      throw last;
    },
  };
}

function subject(executor: ProviderGroupExecutor | null, row: Record<string, unknown> = {}, reserved: string[] = []) {
  return createProviderGroupSend({
    executor: () => executor,
    isGroupSession: (_id, providerId) => providerId !== 'plain',
    readRow: async () => ({ agentKind: 'cc', model: 'm', providerId: 'group', agentDeviceId: null, remoteHostId: null, sdkSessionId: null, ...row }) as never,
    runReserved: (sessionId, fn) => { reserved.push(sessionId); return fn(); },
  });
}

const attempt = (
  send: (route: ExecutionRoute, hooks: { beforeSend(): void; reserved(): void; failedStart(error: unknown): void }) => Promise<Result>,
  recovery = false,
  check: () => void = () => {},
) => ({ sessionId: 's1', recovery, check, send });

test('claims only group sessions with a live executor and no SSH host', () => {
  const executor = scripted([], { turns: [], settled: [] });
  assert.equal(subject(executor).claim('s1', { providerId: 'plain' }), null);
  assert.equal(subject(executor).claim('s1', { providerId: 'group', remoteHostId: 'ssh' }), null);
  assert.equal(subject(null).claim('s1', { providerId: 'group' }), null);
  assert.equal(subject(executor).claim('s1', { providerId: 'group' })?.executor, executor);
});

test('derives first, continue and retry from the stored native id and the recovery marker', async () => {
  for (const [row, recovery, phase] of [[{}, false, 'first'], [{ sdkSessionId: 'n1' }, false, 'continue'],
    [{ sdkSessionId: 'n1' }, true, 'retry'], [{}, true, 'retry']] as const) {
    const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
    const send = subject(scripted([LOCAL_ROUTE], seen), row);
    await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true }), recovery));
    assert.equal(seen.turns[0]?.phase, phase);
  }
  assert.equal(isStartupRecoveryRetry({ persistUserMessage: { autoResumeInfo: { reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON } } }), true);
  assert.equal(isStartupRecoveryRetry({ persistUserMessage: { autoResume: true } }), false);
});

test('only device routes enter the device reservation', async () => {
  const reserved: string[] = [];
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const local = subject(scripted([LOCAL_ROUTE], seen), {}, reserved);
  await local.run(local.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.deepEqual(reserved, []);
  const device = subject(scripted([DEVICE_ROUTE], seen), {}, reserved);
  await device.run(device.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.deepEqual(reserved, ['s1']);
});

test('an unaccepted result is not started and, when nothing else works, the same result comes back', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL_ROUTE], seen));
  const failed: Result = { accepted: false, reason: 'LAZY_CREATE_FAILED', outcome: { code: 'LAZY_CREATE_FAILED', message: 'quota' } };
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => failed));
  assert.equal(result, failed);
  const error = (seen.settled[0] as { error: Error & { code?: string } }).error;
  assert.equal(error.message, 'quota');
  assert.equal(error.code, 'LAZY_CREATE_FAILED');
});

test('the startup error with its signals is what the executor sees, and the result is still restored', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL_ROUTE], seen));
  const startup = Object.assign(new Error('limited'), { sdkError: 'rate_limit' });
  const failed: Result = { accepted: false, outcome: { message: 'LAZY_CREATE_FAILED: limited' } };
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    hooks.failedStart(startup);
    return failed;
  }));
  assert.equal(result, failed);
  assert.equal((seen.settled[0] as { error: unknown }).error, startup);
});

test('an action-required result keeps its reason so it is not treated as a member to switch away from', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL_ROUTE], seen));
  await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: false, outcome: { message: 'link', actionRequired: { action: 'x' } } })));
  assert.equal(((seen.settled[0] as { error: Error & { reason?: string } }).error).reason, ACP_ACTION_REQUIRED_REASON);
});

test('a throw before the vendor turn is reserved is not started; after reservation it propagates without a retry', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const early = new Error('spawn failed');
  const send = subject(scripted([LOCAL_ROUTE, DEVICE_ROUTE], seen));
  let calls = 0;
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => {
    if (++calls === 1) throw early;
    return { accepted: true };
  }));
  assert.deepEqual(result, { accepted: true });
  assert.equal((seen.settled[0] as { error: unknown }).error, early);
  const late = new Error('stream dropped');
  const once = subject(scripted([LOCAL_ROUTE, DEVICE_ROUTE], { turns: [], settled: [] }));
  calls = 0;
  await assert.rejects(once.run(once.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    calls++;
    hooks.reserved();
    throw late;
  })), error => error === late);
  assert.equal(calls, 1);
});

test('accepted without reserved still satisfies executionCore beforeSend once, repeated reserved never calls beforeSend twice, and beforeSend failure aborts without switching', async () => {
  const seenAccepted = { turns: [] as ExecutionTurn[], settled: [] as Settled[], beforeSendCalls: 0 };
  const sendAccepted = subject(scripted([LOCAL_ROUTE], seenAccepted));
  const acceptedResult = await sendAccepted.run(sendAccepted.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.deepEqual(acceptedResult, { accepted: true });
  assert.equal(seenAccepted.beforeSendCalls, 1);

  const seenRetry = { turns: [] as ExecutionTurn[], settled: [] as Settled[], beforeSendCalls: 0 };
  const sendRetry = subject(scripted([LOCAL_ROUTE], seenRetry));
  const retriedResult = await sendRetry.run(sendRetry.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    hooks.reserved();
    hooks.reserved();
    return { accepted: true };
  }));
  assert.deepEqual(retriedResult, { accepted: true });
  assert.equal(seenRetry.beforeSendCalls, 1);

  const authError = Object.assign(new Error('[PRECONDITION_FAILED] authority lost at beforeSend'), { code: 'PRECONDITION_FAILED' });
  const seenRefused = { turns: [] as ExecutionTurn[], settled: [] as Settled[], beforeSendCalls: 0 };
  const sendRefused = subject(scripted([LOCAL_ROUTE, DEVICE_ROUTE], seenRefused, {
    checkBeforeSend: () => { throw authError; },
  }));
  let attempts = 0;
  let vendorSent = 0;
  await assert.rejects(
    sendRefused.run(sendRefused.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
      attempts++;
      hooks.reserved();
      vendorSent++;
      return { accepted: true };
    })),
    error => error === authError,
  );
  assert.equal(attempts, 1);
  assert.equal(vendorSent, 0);

  const cancelledAfterReserve: Result = { accepted: false, reason: 'cancelled-before-dispatch' };
  const seenCancelled = { turns: [] as ExecutionTurn[], settled: [] as Settled[], beforeSendCalls: 0, completedCalls: 0 };
  const sendCancelled = subject(scripted([LOCAL_ROUTE, DEVICE_ROUTE], seenCancelled));
  let cancelledAttempts = 0;
  const restoredCancelled = await sendCancelled.run(sendCancelled.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    cancelledAttempts++;
    hooks.reserved();
    return cancelledAfterReserve;
  }));
  assert.equal(restoredCancelled, cancelledAfterReserve);
  assert.equal(cancelledAttempts, 1);
  assert.equal(seenCancelled.beforeSendCalls, 1);
  assert.equal(seenCancelled.completedCalls, 0);
  assert.equal(seenCancelled.settled[0]?.kind, 'not-started');
});

test('the executor own refusal is rethrown, not turned into a send result', async () => {
  const refusal = new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
  const send = subject({ async execute() { throw refusal; } });
  await assert.rejects(send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true }))), error => error === refusal);
});

test('reply checks registered by the executor decide whether the reply may be delivered', async () => {
  let allowed = true;
  const send = subject({ async execute(turn, dispatch) {
    turn.registerReplyCheck(() => allowed);
    const settled = await dispatch(LOCAL_ROUTE, () => {});
    return (settled as unknown as { result: never }).result;
  } });
  await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.equal(send.replyAllowed('s1'), true);
  allowed = false;
  assert.equal(send.replyAllowed('s1'), false);
  assert.equal(send.replyAllowed('other'), true);
});

test('a claim for another session is refused', async () => {
  const send = subject(scripted([LOCAL_ROUTE], { turns: [], settled: [] }));
  const claim = send.claim('s2', { providerId: 'group' })!;
  await assert.rejects(send.run(claim, attempt(async () => ({ accepted: true }))), /UNSUPPORTED_CAPABILITY/);
});

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function openRealExecutionFixture(
  t: TestContext,
  members: readonly (typeof LOCAL | typeof MINI)[],
  options: { localUsage?: object; miniUsage?: object } = {},
) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'pg-group-send-real-exec-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = path.join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(dir, 'source');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  fs.mkdirSync(workDir);
  const layout = hostRuntimeLayout();
  const vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  const state = { held: false, generation: 0, authorized: true, epoch: 0 };
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile,
    importSource: source,
    assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  configureAppDataDir(dir);
  const ownerId = 'owner-' + crypto.randomUUID();
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, ownerId);
  const id = 'sess-' + crypto.randomUUID();
  await db.drizzle.insert(sessions).values({
    id,
    title: id,
    workingDir: workDir,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    providerId: 'anthropic',
    agentKind: 'cc',
    model: 'claude-fable-5-2',
  });
  const groups = createProviderGroupStore(createAvailabilityPolicy(async () => assert.fail('unexpected share')));
  const storage = { groups, bindings: createProviderGroupBindings(groups) };
  await storage.groups.writeProviderGroup('anthropic', { strategy: 'expiring', members: [...members], autoSwitch: true });

  const link = {
    captureRemoteAgentAccess(peer: string) {
      const check = () => {
        if (!state.authorized || peer !== 'mini') throw new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked');
      };
      return Object.assign(check, { assertDeliveryCurrent: check });
    },
    async invokeRemoteAgent() {
      return { ok: true as const, result: null };
    },
  };
  const worker = {
    async invokeRemoteWorker(peer: string, name: string, args: unknown[], check?: () => void) {
      check?.();
      if (peer === 'mini' && name === 'maker:usage:claude-subscription' && options.miniUsage) {
        return { ok: true as const, result: { providerId: MINI.providerId, ...options.miniUsage } };
      }
      return minicomputer(name, args) as InvokeResultPayload;
    },
    async listAccountDevices() {
      return {
        devices: [{
          deviceId: 'mini', name: 'mini', platform: 'darwin', appVersion: '9.9.9',
          lastSeenAt: new Date().toISOString(), online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
        }],
      };
    },
    getRemoteLinkCloseEpoch: () => state.epoch,
    onRemoteLinkClosed: () => () => {},
    onRemotePushChannel: () => () => {},
  };
  const deviceDispatch = createHostProviderGroupDeviceDispatch({
    link: () => link,
    held: () => state.held,
    holdGeneration: () => state.generation,
    storage,
    routeChanged: () => {},
  });
  const scheduling = {
    readSubscriptionPoolScheduling: async () => null,
    readSubscriptionPoolModelAvailability: async () => null,
    onSubscriptionAccountsChanged: () => () => {},
    prepareGroup: async () => {},
    writeCooling() {},
  };
  const runtime = createHostProviderGroupRuntime({
    groups: storage.groups,
    listBindings: storage.bindings.listProviderGroupBindings,
    scheduling,
    pluginGroups: null,
    ownerKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    deviceLink: () => worker,
    listLocalProviders: async () => [claude('anthropic')],
    localDeviceName: () => 'fixture',
    localAppVersion: () => '9.9.9',
    deviceLinkEndpoint: () => 'https://link.invalid',
    readSubscriptionPoolUsage: async () => undefined,
    usage: {
      localLoad: async () => new Map(),
      claude: async () => (options.localUsage ?? claudeUsage(10, 15)) as ReturnType<typeof claudeUsage>,
      codex: async () => null,
      codexRateLimits: async () => null,
    },
  });
  const live = () => !state.held && !isAppSessionBoundaryPending();
  const execution = createProviderExecutionCore({
    profileDir: profile,
    admission: () => lease,
    held: () => state.held,
    holdGeneration: () => state.generation,
    assertExclusiveWriter() {},
    live,
    assertDeviceAuthorized: () => { if (!state.authorized) throw new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'); },
    isMakerTurnRunning: () => false,
    isEligible: async () => true,
    storage,
    scheduling,
    locator: { resolveImplicitProvider: async () => null },
    rebalance: { plan: async () => null, failed() {} },
    runtime,
    reserveTarget: deviceDispatch.reserveTarget,
    async acquireAccount() { return assert.fail('no mixed pool'); },
  });
  const reservedRuns: string[] = [];
  const providerGroupSend = createProviderGroupSend({
    executor: () => execution,
    isGroupSession: (sessionId, providerId) => Boolean(storage.bindings.readProviderGroupBinding(sessionId)) || providerId === 'anthropic',
    readRow: async sessionId => (await readProviderGroupSessionRow(db.drizzle, sessionId))!,
    runReserved: (sessionId, fn) => {
      reservedRuns.push(sessionId);
      return deviceDispatch.runReserved(sessionId, fn);
    },
  });
  t.after(async () => {
    execution.close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    commitVolatileAppSession('signed-out', null, true);
    clearCurrentDbClient();
    await db.dispose();
    opened.db.close();
    occupancy.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const readSession = async (sessionId: string) => {
    const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
    return row;
  };
  return { id, workDir, state, storage, deviceDispatch, execution, providerGroupSend, reservedRuns, readSession };
}

test('real executionCore + input-queue: local->device failover, device->local failover, post-reservation no-retry, onUndispatchedRetry double reservation, beforeSend refusal, and post-reservation beginStop', async t => {
  const f1 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker1 = createFakeMaker();
  const baseCreate1 = maker1.createSession.bind(maker1);
  const attempts1: Array<{ providerId: string; agentDeviceId: string | null }> = [];
  maker1.createSession = async opts => {
    attempts1.push({ providerId: opts.providerId, agentDeviceId: opts.agentDeviceId ?? null });
    if (!opts.agentDeviceId) {
      throw Object.assign(new Error('local rate limited before reservation'), { sdkError: 'rate_limit' });
    }
    return baseCreate1(opts);
  };
  const queue1 = createInputQueue({
    getMaker: () => maker1,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f1.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f1.providerGroupSend,
    admitsGroupDevice: (sessionId: string, deviceId: string) => f1.deviceDispatch.admitsDevice(sessionId, deviceId),
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue1.dispose());
  await queue1.enqueue(f1.id, { clientId: 'c-l2d', text: 'fail over to mini' });
  await waitUntil(() => Boolean(maker1.getSession(f1.id)?.sent.length) || Boolean(queue1.projection(f1.id).error), 'local->device failover');
  assert.equal(queue1.projection(f1.id).error ?? null, null);
  assert.deepEqual(attempts1, [
    { providerId: 'anthropic', agentDeviceId: null },
    { providerId: MINI.providerId, agentDeviceId: 'mini' },
  ]);
  assert.deepEqual(f1.reservedRuns, [f1.id]);
  assert.equal(maker1.getSession(f1.id)?.sent.length, 1);

  const f2 = await openRealExecutionFixture(t, [MINI, LOCAL], {
    localUsage: claudeUsage(60, 70),
    miniUsage: claudeUsage(5, 10),
  });
  const maker2 = createFakeMaker();
  const baseCreate2 = maker2.createSession.bind(maker2);
  const attempts2: Array<{ providerId: string; agentDeviceId: string | null }> = [];
  maker2.createSession = async opts => {
    attempts2.push({ providerId: opts.providerId, agentDeviceId: opts.agentDeviceId ?? null });
    if (opts.agentDeviceId === 'mini') {
      throw Object.assign(new Error('mini rate limited before reservation'), { sdkError: 'rate_limit' });
    }
    return baseCreate2(opts);
  };
  const queue2 = createInputQueue({
    getMaker: () => maker2,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f2.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f2.providerGroupSend,
    admitsGroupDevice: (sessionId: string, deviceId: string) => f2.deviceDispatch.admitsDevice(sessionId, deviceId),
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue2.dispose());
  await queue2.enqueue(f2.id, { clientId: 'c-d2l', text: 'fail over to local' });
  await waitUntil(() => Boolean(maker2.getSession(f2.id)?.sent.length) || Boolean(queue2.projection(f2.id).error), 'device->local failover');
  assert.equal(queue2.projection(f2.id).error ?? null, null);
  assert.deepEqual(attempts2, [
    { providerId: MINI.providerId, agentDeviceId: 'mini' },
    { providerId: 'anthropic', agentDeviceId: null },
  ]);
  assert.deepEqual(f2.reservedRuns, [f2.id]);
  assert.equal(maker2.getSession(f2.id)?.sent.length, 1);

  const f3 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker3 = createFakeMaker();
  const baseCreate3 = maker3.createSession.bind(maker3);
  const attempts3: string[] = [];
  maker3.createSession = async opts => {
    attempts3.push(opts.providerId);
    const session = await baseCreate3(opts);
    session.send = async (_text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
      sendOpts.onTurnReserved?.(1);
      throw Object.assign(new Error('post-reservation failure'), { sdkError: 'rate_limit' });
    };
    return session;
  };
  const queue3 = createInputQueue({
    getMaker: () => maker3,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f3.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f3.providerGroupSend,
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue3.dispose());
  await queue3.enqueue(f3.id, { clientId: 'c-post-res', text: 'no switch after reservation' });
  await waitUntil(() => Boolean(queue3.projection(f3.id).error), 'post-reservation failure');
  assert.deepEqual(attempts3, ['anthropic']);
  assert.match(String(queue3.projection(f3.id).error), /post-reservation failure/);

  const f4 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker4 = createFakeMaker();
  const baseCreate4 = maker4.createSession.bind(maker4);
  let vendorCalls4 = 0;
  maker4.createSession = async opts => {
    const session = await baseCreate4(opts);
    const origSend = session.send.bind(session);
    session.send = async (text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
      sendOpts.onTurnReserved?.(1);
      sendOpts.onTurnReserved?.(2);
      vendorCalls4++;
      return origSend(text, sendOpts);
    };
    return session;
  };
  const queue4 = createInputQueue({
    getMaker: () => maker4,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f4.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f4.providerGroupSend,
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue4.dispose());
  await queue4.enqueue(f4.id, { clientId: 'c-retry-res', text: 'double reservation after retry' });
  await waitUntil(() => Boolean(maker4.getSession(f4.id)?.sent.length) || Boolean(queue4.projection(f4.id).error), 'double reservation');
  assert.equal(queue4.projection(f4.id).error ?? null, null);
  assert.equal(vendorCalls4, 1);

  const f5 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker5 = createFakeMaker();
  const baseCreate5 = maker5.createSession.bind(maker5);
  const attempts5: string[] = [];
  let sentAfterBeforeSend5 = 0;
  maker5.createSession = async opts => {
    attempts5.push(opts.providerId);
    const session = await baseCreate5(opts);
    session.send = async (_text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
      f5.state.held = true;
      sendOpts.onTurnReserved?.(1);
      sentAfterBeforeSend5++;
      return { accepted: true };
    };
    return session;
  };
  const queue5 = createInputQueue({
    getMaker: () => maker5,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f5.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f5.providerGroupSend,
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue5.dispose());
  await queue5.enqueue(f5.id, { clientId: 'c-beforesend-throw', text: 'held right at beforeSend' });
  await waitUntil(() => Boolean(queue5.projection(f5.id).error), 'beforeSend throw');
  assert.deepEqual(attempts5, ['anthropic']);
  assert.equal(sentAfterBeforeSend5, 0);
  assert.match(String(queue5.projection(f5.id).error), /UNSUPPORTED_CAPABILITY|PRECONDITION_FAILED|Desktop is using/);

  const f6 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker6 = createFakeMaker();
  const baseCreate6 = maker6.createSession.bind(maker6);
  const reservedBarrier6 = Promise.withResolvers<void>();
  const finishSend6 = Promise.withResolvers<void>();
  maker6.createSession = async opts => {
    const session = await baseCreate6(opts);
    const origSend = session.send.bind(session);
    session.send = async (text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
      sendOpts.onTurnReserved?.(1);
      reservedBarrier6.resolve();
      await finishSend6.promise;
      return origSend(text, { ...sendOpts, onTurnReserved: undefined });
    };
    return session;
  };
  const queue6 = createInputQueue({
    getMaker: () => maker6,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f6.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f6.providerGroupSend,
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue6.dispose());
  await queue6.enqueue(f6.id, { clientId: 'c-beginstop-after-res', text: 'already reserved before beginStop' });
  await reservedBarrier6.promise;
  queue6.beginStop();
  finishSend6.resolve();
  await waitUntil(() => Boolean(maker6.getSession(f6.id)?.sent.length) || Boolean(queue6.projection(f6.id).error), 'post-reservation beginStop');
  assert.equal(queue6.projection(f6.id).error ?? null, null);
  assert.equal(maker6.getSession(f6.id)?.sent.length, 1);
  assert.equal(queue6.hasRunningTurns(), true);
  assert.equal(f6.providerGroupSend.replyAllowed(f6.id), true);
  await queue6.dispose();
  assert.equal(queue6.hasRunningTurns(), false);
  assert.equal(f6.providerGroupSend.replyAllowed(f6.id), false);

  const f7 = await openRealExecutionFixture(t, [LOCAL, MINI], {
    localUsage: claudeUsage(5, 10),
    miniUsage: claudeUsage(20, 30),
  });
  const maker7 = createFakeMaker();
  const baseCreate7 = maker7.createSession.bind(maker7);
  const attempts7: string[] = [];
  let finished7 = false;
  maker7.createSession = async opts => {
    attempts7.push(opts.providerId);
    const session = await baseCreate7(opts);
    session.send = async (_text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
      sendOpts.onTurnReserved?.(1);
      finished7 = true;
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    };
    return session;
  };
  const queue7 = createInputQueue({
    getMaker: () => maker7,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: f7.readSession,
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    admitLocalRoute: async () => {},
    providerGroupSend: f7.providerGroupSend,
    assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
  });
  t.after(() => queue7.dispose());
  await queue7.enqueue(f7.id, { clientId: 'c-reserved-unaccepted', text: 'cancelled after reserve' });
  await waitUntil(() => finished7 && !queue7.hasRunningTurns(), 'reserved then unaccepted');
  assert.deepEqual(attempts7, ['anthropic']);
  assert.equal(maker7.getSession(f7.id)?.sent.length, 0);

  for (const stopOnRetry of [false, true]) {
    const f8 = await openRealExecutionFixture(t, [MINI], { miniUsage: claudeUsage(5, 10) });
    const maker8 = createFakeMaker();
    const baseCreate8 = maker8.createSession.bind(maker8);
    let sessionNo = 0;
    let retryObserved = 0;
    let secondSent = 0;
    let queue8Ref: ReturnType<typeof createInputQueue> | null = null;
    maker8.createSession = async opts => {
      const n = ++sessionNo;
      const session = await baseCreate8(opts);
      Object.assign(session, { agentDeviceId: opts.agentDeviceId, sdkSessionId: null });
      const origSend = session.send.bind(session);
      session.send = async (text: unknown, sendOpts: { onTurnReserved?: (g: number) => void } = {}) => {
        if (n === 1) {
          sendOpts.onTurnReserved?.(1);
          throw Object.assign(new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] rebuild remote'), { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' });
        }
        sendOpts.onTurnReserved?.(2);
        secondSent++;
        return origSend(text, { ...sendOpts, onTurnReserved: undefined });
      };
      return session;
    };
    const baseCloseIfCurrent8 = maker8.closeSessionIfCurrent.bind(maker8);
    maker8.closeSessionIfCurrent = async (session, reason, opts) => {
      retryObserved++;
      if (stopOnRetry) queue8Ref?.beginStop();
      return baseCloseIfCurrent8(session, reason, opts);
    };
    const queue8 = createInputQueue({
      getMaker: () => maker8,
      hub: { publish() {} },
      sent() {},
      statDirectory: async () => ({ isDirectory: () => true }),
      readSession: f8.readSession,
      persistMessage: async () => {},
      readAuthorizationHistory: async () => [],
      admitLocalRoute: async () => {},
      providerGroupSend: f8.providerGroupSend,
      admitsGroupDevice: (sessionId: string, deviceId: string) => f8.deviceDispatch.admitsDevice(sessionId, deviceId),
      assertProviderExecutionSupported: () => { throw new Error('[UNSUPPORTED_CAPABILITY] group must use providerGroupSend'); },
    });
    queue8Ref = queue8;
    t.after(() => queue8.dispose());
    await queue8.enqueue(f8.id, { clientId: `c-undispatched-retry-${stopOnRetry}`, text: 'retry remote' });
    await waitUntil(
      () => (stopOnRetry ? Boolean(queue8.projection(f8.id).error) : secondSent === 1) || Boolean(queue8.projection(f8.id).error),
      `real onUndispatchedRetry stopOnRetry=${stopOnRetry}`,
    );
    assert.equal(retryObserved, 1);
    if (stopOnRetry) {
      assert.equal(secondSent, 0);
      assert.match(String(queue8.projection(f8.id).error), /The service is stopping/);
    } else {
      assert.equal(queue8.projection(f8.id).error ?? null, null);
      assert.equal(secondSent, 1);
    }
  }
});
