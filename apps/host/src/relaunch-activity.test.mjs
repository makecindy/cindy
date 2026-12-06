/*
 * Test value (Host Stage 4 Batch 1B: update-relaunch:blocking-activity / blocking-summary / status)
 * - Production entries:
 *   1. `createHostRelaunchActivity` (`apps/host/src/relaunch-activity.ts`)
 *   2. `createHostService` (`apps/host/src/service.mjs`) + `createHostServer` (`apps/host/src/server.mjs`)
 * - Rules:
 *   - Access boundary: `/api/relaunch/*` admits ONLY trusted native loopback clients (Bearer + matching
 *     `x-cindy-host-instance`, no Origin) and rejects Web cookies and remote `device:*` callers with
 *     403 `PERMISSION_DENIED`. Pure reads remain allowed while `profileHold()` is active.
 *   - Privacy & parity: `blocking-activity` returns `{ busy: boolean }` (never internal `reasons` or
 *     session IDs); `silent: true` suppresses INFO log and uses async `readPiActivityForBanner`;
 *     `excludeTurns: true` ignores turns while keeping background work; `blocking-summary` reuses
 *     Desktop's `summarizeRelaunchActivity`; `status` reuses `evaluateRelaunchActivityStatus`.
 * - Tier: unit + loopback HTTP integration (no real credentials, GUI, or timers).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createHostRelaunchActivity } from './relaunch-activity.ts';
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

test('createHostRelaunchActivity preserves busy/silent/excludeTurns/summary/status parity with Desktop', async () => {
  const logs = [];
  let inTurn = false;
  let bash = false;
  let piAsync = false;
  let scheduler = false;
  let inTurnIds = [];

  const svc = createHostRelaunchActivity({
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

  // 1. Completely idle
  assert.deepEqual(await svc.blockingActivity(), { busy: false });
  assert.deepEqual(await svc.blockingSummary(), { busy: false, categories: [], companionNames: [] });
  assert.deepEqual(await svc.status(), {
    busy: false,
    activeTaskCount: 0,
    hasNonResumableBackgroundWork: false,
  });
  assert.equal(logs.length, 0);

  // 2. Running turn only: blockingActivity logs on manual check, silent suppresses log, excludeTurns reports idle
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

  // 3. Silent banner probe honors async Pi activity
  inTurn = false;
  inTurnIds = [];
  piAsync = true;
  assert.deepEqual(await svc.blockingActivity({ silent: true }), { busy: true });
  piAsync = false;

  // 4. Background work (Bash / scheduler) blocks both normal and excludeTurns probes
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
    resolveSources: () => makeSources({ anyBackgroundBashRunning: () => true }),
    listInTurnSessionIds: () => [],
  });

  // Direct service-level check for remote Device Link caller (caller: 'device:remote', no trustedNativeClient)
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

  // Real loopback HTTP check for web cookie, unpinned header, and trusted native client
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
    // 1. Web cookie rejected with 403
    const webRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'cindy_host_web=valid' },
      body: '{}',
    });
    assert.equal(webRes.status, 403, `web cookie must be rejected on ${route}`);

    // 2. Bearer without matching x-cindy-host-instance rejected (403)
    const unpinnedRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    });
    assert.equal(unpinnedRes.status, 403, `unpinned bearer must be rejected on ${route}`);

    // 2b. Valid Bearer + matching instanceId WITH browser Origin header rejected (403)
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

    // 3. Trusted native client (Bearer + matching instanceId, no Origin) succeeds even while held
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

  // 1. Host cold-starting / transitioning (not ready, not cleanly signed-out idle) -> 409 fail-closed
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

  // 2. Host startup failed -> 409 with classified reason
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

  // 3. Cleanly signed-out idle -> 200 idle for trusted native client, 403 for web cookie / Origin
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

  // 4. Logout in flight -> 409 fail-closed even if cleanlySignedOutIdle is true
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

  // 5. Owner requests paused -> 409 fail-closed even if cleanlySignedOutIdle is true
  await server.pauseOwnerRequests();
  const pausedRes = await fetch(`${baseUrl}/api/relaunch/blocking-activity`, {
    method: 'POST',
    headers: trustedHeaders,
    body: '{}',
  });
  assert.equal(pausedRes.status, 409);
});
