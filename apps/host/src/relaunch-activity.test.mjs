import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AuthRefreshBackoff } from '../../desktop/src/main/authRefreshBackoff.js';
import { DeviceShareHost } from '../../desktop/src/main/device-link/deviceShareCore.js';
import { createHostGuestAdoptionCoordinator } from './auth/hostGuestAdoptionCore.ts';
import { createStartupRetry } from './auth/startup-retry.ts';
import { createHostRelaunchActivity, isSettledWithoutAgentGraph } from './relaunch-activity.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';

function makeSources(overrides = {}) {
  return {
    anySessionInTurn: () => false,
    listClaudeBackgroundSessions: () => [],
    anyGhostSessionBusy: () => false,
    anyBackgroundBashRunning: () => false,
    anyCindySlotJobRunning: () => false,
    anyPiSubagentRunning: () => false,
    anySchedulerRunRunning: async () => false,
    ...overrides,
  };
}

test('replacement counts only executing shared commands and keeps local turns and schedules independent', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-shared-activity-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const done = Promise.withResolvers();
  const share = new DeviceShareHost(root, {
    open: async cwd => ({ cwd }),
    run: () => done.promise,
  }, () => true);
  share.update('share', { directories: [root], worktree: 'optional', maxPermissionMode: 'ask' });
  const guest = { shareId: 'share', memberId: 'member', memberVersion: 1, guestSubject: 'user', isCurrent: () => true };
  let local = false;
  let scheduled = false;
  const activity = createHostRelaunchActivity({
    hasSharedExecution: () => share.hasSharedExecution(),
    resolveSources: () => makeSources({
      anySessionInTurn: () => local,
      anySchedulerRunRunning: async () => scheduled,
    }),
    listInTurnSessionIds: () => local ? ['local'] : [],
  });
  const preparing = share.handle(guest, {
    op: 'prepare', shareId: 'share', clientId: randomUUID(), workingDir: root, projectRoot: root,
    useWorktree: false, permissionMode: 'ask',
  });
  assert.deepEqual(await activity.blockingActivity(), { busy: false });
  const { workspaceId } = await preparing;
  const context = share.handle(guest, { op: 'context', workspaceId });
  assert.deepEqual(await activity.blockingActivity(), { busy: false });
  await context;
  const running = share.handle(guest, {
    op: 'execute', workspaceId, requestId: randomUUID(), approved: true, action: { kind: 'shell', command: 'pwd' },
  });
  try {
    assert.equal(share.hasSharedExecution(), true);
    assert.deepEqual(await activity.blockingActivity(), { busy: true });
    assert.deepEqual(await activity.blockingActivity({ excludeTurns: true }), { busy: false });
    assert.deepEqual(await activity.blockingActivity({ silent: true }), { busy: false });
    assert.deepEqual(await activity.status(), { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false });
    local = true;
    scheduled = true;
    assert.deepEqual(await activity.blockingActivity(), { busy: true });
  } finally {
    done.resolve({ text: 'done' });
    await running;
  }
  assert.deepEqual(await activity.blockingActivity(), { busy: true });
  local = false;
  assert.deepEqual(await activity.blockingActivity(), { busy: true });
  scheduled = false;
  const releasing = share.handle(guest, { op: 'release', workspaceId });
  assert.deepEqual(await activity.blockingActivity(), { busy: false });
  assert.deepEqual(await releasing, { released: true });
});

test('replacement rechecks shared execution after the asynchronous scheduler probe', async () => {
  let shared = false;
  const activity = createHostRelaunchActivity({
    hasSharedExecution: () => shared,
    resolveSources: () => makeSources({
      anySchedulerRunRunning: async () => {
        shared = true;
        return false;
      },
    }),
    listInTurnSessionIds: () => [],
  });
  assert.deepEqual(await activity.blockingActivity(), { busy: true });
});

test('createHostRelaunchActivity preserves busy/silent/excludeTurns/summary/status parity with Desktop', async () => {
  const logs = [];
  let inTurn = false;
  let bash = false;
  let piAsync = false;
  let scheduler = false;
  let inTurnIds = [];

  const svc = createHostRelaunchActivity({
    hasSharedExecution: () => false,
    resolveSources: () => makeSources({
      anySessionInTurn: () => inTurn,
      anyBackgroundBashRunning: () => bash,
      anySchedulerRunRunning: async () => scheduler,
    }),
    listInTurnSessionIds: () => inTurnIds,
    describeTurns: async () => ({
      companions: [{ name: 'Alice' }],
      conversation: true,
    }),
    readPiActivityForBanner: async () => piAsync,
    logInfo: (message, fields) => { logs.push({ message, fields }); },
  });

  assert.deepEqual(await svc.blockingActivity(), { busy: false });
  assert.deepEqual(await svc.blockingSummary(), { busy: false, categories: [], companionNames: [] });
  assert.deepEqual(await svc.status(), {
    busy: false,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: false,
  });
  assert.equal(logs.length, 0);

  inTurn = true;
  inTurnIds = ['sess-1', 'sess-2'];
  const manualTurn = await svc.blockingActivity();
  assert.deepEqual(manualTurn, { busy: true });
  assert.equal('reasons' in manualTurn, false, 'internal reasons must never leak to response');
  assert.equal(logs.length, 1);

  assert.deepEqual(await svc.blockingActivity({ silent: true }), { busy: true });
  assert.equal(logs.length, 1, 'silent probe must not log manual relaunch INFO');
  assert.deepEqual(await svc.blockingActivity({ excludeTurns: true }), { busy: false });

  const summary = await svc.blockingSummary();
  assert.deepEqual(summary, {
    busy: true,
    categories: ['companion', 'conversation'],
    companionNames: ['Alice'],
  });

  const status = await svc.status();
  assert.deepEqual(status, {
    busy: true,
    activeTaskCount: 2,
    hasNonResumableBackgroundWork: false,
  });

  inTurn = false;
  inTurnIds = [];
  piAsync = true;
  assert.deepEqual(await svc.blockingActivity({ silent: true }), { busy: true });
  piAsync = false;

  bash = true;
  scheduler = true;
  assert.deepEqual(await svc.blockingActivity({ excludeTurns: true }), { busy: true });
  assert.deepEqual(await svc.status(), {
    busy: true,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: true,
  });
});

test('/api/relaunch/* admits only trusted native clients, works while profile is held, and rejects web cookies & device-link callers', async (t) => {
  const token = 'test-host-relaunch-bearer-0123456789';
  const instanceId = 'inst-relaunch-1';
  let held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile';

  const relaunchActivity = createHostRelaunchActivity({
    hasSharedExecution: () => false,
    resolveSources: () => makeSources({ anyBackgroundBashRunning: () => true }),
    listInTurnSessionIds: () => [],
  });

  const service = createHostService({
    profileHold: () => held,
    relaunchActivity,
  });
  for (const route of ['/api/relaunch/blocking-activity', '/api/relaunch/blocking-summary', '/api/relaunch/status']) {
    await assert.rejects(
      service(route, {}, { caller: 'device:remote-1', trustedNativeClient: false }),
      (err) => err?.code === 'PERMISSION_DENIED',
      `remote device caller must be rejected on ${route}`,
    );
    const okWhileHeld = await service(route, {}, { caller: `local-api:${instanceId}`, trustedNativeClient: true });
    assert.equal(okWhileHeld.status, 200, `trusted native client read ${route} must succeed while held`);
  }

  const server = createHostServer({
    token,
    instanceId,
    profileHold: () => held,
    relaunchActivity,
    webAuth: {
      accepts: (cookieHeader) => typeof cookieHeader === 'string' && cookieHeader.includes('cindy_host_web=valid'),
      caller: () => 'web:test-session',
      pair: () => 'pair',
      exchange: () => 'valid',
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const route of ['/api/relaunch/blocking-activity', '/api/relaunch/blocking-summary', '/api/relaunch/status']) {
    const webRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'cindy_host_web=valid' },
      body: '{}',
    });
    assert.equal(webRes.status, 403, `web cookie must be rejected on ${route}`);

    const unpinnedRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    });
    assert.equal(unpinnedRes.status, 403, `unpinned bearer must be rejected on ${route}`);

    const crossOriginRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cindy-host-instance': instanceId,
        origin: 'http://evil.example',
      },
      body: '{}',
    });
    assert.equal(crossOriginRes.status, 403, `Origin header must be rejected on ${route}`);

    const okRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cindy-host-instance': instanceId,
      },
      body: '{}',
    });
    assert.equal(okRes.status, 200, `trusted native client must succeed on ${route}`);
    const data = await okRes.json();
    assert.equal(data.busy, true);
  }
});

test('/api/relaunch/* authoritatively returns 200 idle ONLY when cleanly signed-out idle and 409 during startup/pause/logout', async (t) => {
  const token = 'test-host-relaunch-idle-bearer-0123456789';
  const instanceId = 'inst-relaunch-idle-1';
  let ownerReady = false;
  let cleanlySignedOutIdle = false;
  let unavailableReason = null;

  const relaunchActivity = createHostRelaunchActivity({
    hasSharedExecution: () => false,
    resolveSources: () => makeSources(),
    listInTurnSessionIds: () => [],
  });

  let releaseLogout;
  let logoutStartedResolve;
  const logoutStarted = new Promise((resolve) => { logoutStartedResolve = resolve; });

  const server = createHostServer({
    token,
    instanceId,
    relaunchActivity,
    isOwnerReady: () => ownerReady,
    isCleanlySignedOutIdle: () => cleanlySignedOutIdle,
    ownerUnavailableReason: () => unavailableReason,
    logout: async () => {
      logoutStartedResolve();
      await new Promise((resolve) => { releaseLogout = resolve; });
      return { ok: true };
    },
    webAuth: {
      accepts: (cookieHeader) => typeof cookieHeader === 'string' && cookieHeader.includes('cindy_host_web=valid'),
      caller: () => 'web:test-session',
      pair: () => 'pair',
      exchange: () => 'valid',
      clear: () => {},
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const trustedHeaders = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-cindy-host-instance': instanceId,
  };

  const startupRes = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(startupRes.status, 409);
  assert.deepEqual(await startupRes.json(), {
    error: 'owner_runtime_unavailable',
    reason: 'HOST_RUNTIME_TRANSITIONING',
  });

  unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  const errRes = await fetch(`${baseUrl}/api/relaunch/status`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(errRes.status, 409);
  assert.deepEqual(await errRes.json(), {
    error: 'owner_runtime_unavailable',
    reason: 'HOST_DATABASE_LOCKED',
  });
  unavailableReason = null;

  cleanlySignedOutIdle = true;
  const webSignedOut = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'cindy_host_web=valid' },
    body: '{}',
  });
  assert.equal(webSignedOut.status, 403);
  const originSignedOut = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: { ...trustedHeaders, origin: 'http://evil.example' },
    body: '{}',
  });
  assert.equal(originSignedOut.status, 403);

  const idleBlocking = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(idleBlocking.status, 200);
  assert.deepEqual(await idleBlocking.json(), { busy: false });

  const idleSummary = await fetch(`${baseUrl}/api/relaunch/blocking-summary`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(idleSummary.status, 200);
  assert.deepEqual(await idleSummary.json(), { busy: false, categories: [], companionNames: [] });

  const idleStatus = await fetch(`${baseUrl}/api/relaunch/status`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(idleStatus.status, 200);
  assert.deepEqual(await idleStatus.json(), {
    busy: false,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: false,
  });

  const logoutReq = fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  await logoutStarted;
  const duringLogoutRes = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(duringLogoutRes.status, 409);
  releaseLogout();
  const logoutRes = await logoutReq;
  assert.equal(logoutRes.status, 200);

  await server.pauseOwnerRequests();
  const pausedRes = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(pausedRes.status, 409);
});

test('settled non-ready Host without agentGraph allows unlessBusy stop while still checking plugins/Pi and refusing transitions', async (t) => {
  const baseSettled = {
    startupSettled: true,
    shuttingDown: false,
    hasAgentGraph: false,
    ensureRuntimeInFlight: false,
    guestAdoptionBusy: false,
    localRuntimePending: false,
    boundaryPending: false,
    accountSwitchBusy: false,
    loginCommitSealed: false,
    invalidating: false,
    logoutInFlight: false,
    authRefreshInFlight: false,
    startupRetryInFlight: false,
    deletionBusy: false,
  };
  assert.equal(isSettledWithoutAgentGraph(baseSettled), true);

  for (const [label, override] of [
    ['before startup settled', { startupSettled: false }],
    ['shutting down', { shuttingDown: true }],
    ['agentGraph present', { hasAgentGraph: true }],
    ['ensureRuntime opening local/cloud runtime', { ensureRuntimeInFlight: true }],
    ['hostGuestAdoption migration/activation busy', { guestAdoptionBusy: true }],
    ['local runtime pending', { localRuntimePending: true }],
    ['app session boundary pending', { boundaryPending: true }],
    ['account switch in flight', { accountSwitchBusy: true }],
    ['login commit sealed', { loginCommitSealed: true }],
    ['owner invalidating', { invalidating: true }],
    ['logout in flight', { logoutInFlight: true }],
    ['auth refresh in flight', { authRefreshInFlight: true }],
    ['offline startup retry in flight', { startupRetryInFlight: true }],
    ['account deletion busy', { deletionBusy: true }],
  ]) {
    assert.equal(isSettledWithoutAgentGraph({ ...baseSettled, ...override }), false, `expected busy during ${label}`);
  }

  const token = 'test-host-stop-nonready-0123456789abcdef';
  const instanceId = 'inst-nonready-stop-1';
  let state = { ...baseSettled };
  let ghostBusy = false;
  let piBusy = false;
  let unavailableReason = { reason: 'HOST_SIGN_IN_SERVICE_UNREACHABLE' };
  let stopStarts = 0;

  const relaunchActivity = createHostRelaunchActivity({
    hasSharedExecution: () => false,
    resolveSources: () => makeSources({
      anyBackgroundBashRunning: () => !isSettledWithoutAgentGraph(state),
      anyGhostSessionBusy: () => ghostBusy,
      anyPiSubagentRunning: () => piBusy,
    }),
    listInTurnSessionIds: () => [],
  });

  const server = createHostServer({
    token,
    instanceId,
    relaunchActivity,
    isOwnerReady: () => false,
    isCleanlySignedOutIdle: () => false,
    ownerUnavailableReason: () => unavailableReason,
    claimStop: () => ({ status: 'claimed', start() { stopStarts += 1; }, withdraw() {} }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sendStop = () => fetch(`${baseUrl}/control/stop`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
    },
    body: JSON.stringify({ instanceId, upgrade: false, reason: 'user', whenIdle: true, unlessBusy: true }),
  });

  state = { ...baseSettled, startupRetryInFlight: true };
  assert.equal((await sendStop()).status, 409);

  state = { ...baseSettled, ensureRuntimeInFlight: true };
  assert.equal((await sendStop()).status, 409);

  state = { ...baseSettled, guestAdoptionBusy: true };
  assert.equal((await sendStop()).status, 409);

  state = { ...baseSettled };
  ghostBusy = true;
  assert.equal((await sendStop()).status, 409);
  ghostBusy = false;
  piBusy = true;
  assert.equal((await sendStop()).status, 409);
  piBusy = false;

  const offlineStop = await sendStop();
  assert.equal(offlineStop.status, 202);
  assert.deepEqual(await offlineStop.json(), { stopping: true });

  unavailableReason = { reason: 'HOST_SIGN_IN_UNREADABLE' };
  const keychainStop = await sendStop();
  assert.equal(keychainStop.status, 202);
  assert.deepEqual(await keychainStop.json(), { stopping: true });
  assert.ok(stopStarts >= 2);
});

test('hostGuestAdoption coordinator reports isBusy while serialized activation runs', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let ready = false;
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => '/tmp/unused',
    isUnattended: () => false,
    waitForStartup: async () => undefined,
    isOwnerRuntimeReady: () => ready,
    isAwaitingOwner: () => !ready,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => undefined,
    captureWritableGuard: () => () => undefined,
    activateDeferredCloudRuntime: async () => {
      started.resolve();
      await release.promise;
      ready = true;
    },
    adoptIntoEmptyOpenCloudRuntime: async () => undefined,
    createDeps: () => ({
      guestOwnerId: 'local',
      ownerDbPath: (ownerId) => `/tmp/unused/${ownerId}.db`,
      fileExists: (target) => String(target).endsWith('local.db'),
      readRecord: () => null,
      writeRecord: () => undefined,
      readGuestDataOwner: () => ({ status: 'unclaimed' }),
      readDbSummary: () => ({
        tasks: 1, projects: 0, schedules: 0, partners: 0, customProviders: 0,
      }),
      isDbEmpty: () => true,
      isDatabaseAdopted: () => false,
      hasPendingDatabasePublication: () => false,
      isOwnerDbOpen: () => false,
      countMemoryFiles: () => 0,
      copyOwnerFiles: async () => undefined,
      discardCopiedOwnerFiles: async () => undefined,
      forgetCopiedOwnerFiles: async () => undefined,
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => false,
      keepNativeSubscriptionsWithGuest: () => undefined,
      adoptDatabase: async () => ({ status: 'adopted' }),
      recoverDatabasePublication: async () => true,
      now: () => Date.now(),
    }),
  });
  assert.equal(coordinator.isBusy(), false);
  const prepared = await coordinator.prepareCloudOwner('owner-1', () => undefined);
  assert.equal(prepared.kind, 'decision-required');
  const ensured = coordinator.ensureReadyForClient('owner-1', { accept: false });
  await started.promise;
  assert.equal(coordinator.isBusy(), true);
  release.resolve();
  assert.deepEqual(await ensured, { ready: true });
  assert.equal(coordinator.isBusy(), false);
});

test('in-flight login startupRetry blocks unlessBusy stop while waiting between retries allows stop', async (t) => {
  let clock = 0;
  const backoff = new AuthRefreshBackoff(() => clock);
  let retryStarted = Promise.withResolvers();
  let finishRetry = Promise.withResolvers();
  const retry = createStartupRetry({
    start: async () => {
      retryStarted.resolve();
      await finishRetry.promise;
    },
    wanted: () => true,
    busy: () => false,
    readState: () => ({ ok: false }),
    onStateChanged: () => undefined,
    watchNetwork: () => () => undefined,
    backoff,
  });
  t.after(() => retry.stop());

  const relaunchActivity = createHostRelaunchActivity({
    hasSharedExecution: () => false,
    resolveSources: () => makeSources({
      anyBackgroundBashRunning: () => !isSettledWithoutAgentGraph({
        startupSettled: true,
        shuttingDown: false,
        hasAgentGraph: false,
        ensureRuntimeInFlight: false,
        guestAdoptionBusy: false,
        localRuntimePending: false,
        boundaryPending: false,
        accountSwitchBusy: false,
        loginCommitSealed: false,
        invalidating: false,
        logoutInFlight: false,
        authRefreshInFlight: false,
        startupRetryInFlight: retry.isRunning(),
        deletionBusy: false,
      }),
    }),
    isCleanlySignedOutIdle: () => false,
  });

  let stopStarts = 0;
  const token = 'startup-retry-stop-token';
  const instanceId = 'inst-startup-retry';
  const server = createHostServer({
    token,
    instanceId,
    relaunchActivity,
    isOwnerReady: () => false,
    isCleanlySignedOutIdle: () => false,
    ownerUnavailableReason: () => ({ reason: 'HOST_SIGN_IN_SERVICE_UNREACHABLE' }),
    claimStop: () => ({ status: 'claimed', start() { stopStarts += 1; }, withdraw() {} }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const port = server.address().port;
  const sendStop = () => fetch(`http://127.0.0.1:${port}/control/stop`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-cindy-host-instance': instanceId,
    },
    body: JSON.stringify({ instanceId, upgrade: false, reason: 'user', whenIdle: true, unlessBusy: true }),
  });

  retry.arm();
  assert.equal(retry.isRunning(), false);
  const betweenBefore = await sendStop();
  assert.equal(betweenBefore.status, 202);
  assert.deepEqual(await betweenBefore.json(), { stopping: true });

  clock += 10_000;
  retry.nudge();
  await retryStarted.promise;
  assert.equal(retry.isRunning(), true);
  const duringRetry = await sendStop();
  assert.equal(duringRetry.status, 409);
  assert.deepEqual(await duringRetry.json(), { error: 'host_tasks_running' });

  finishRetry.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retry.isRunning(), false);
  const betweenAfter = await sendStop();
  assert.equal(betweenAfter.status, 202);
  assert.deepEqual(await betweenAfter.json(), { stopping: true });
  assert.equal(stopStarts, 2);
});
