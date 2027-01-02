import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import {
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  createHostCloudLoginWindowCoordinator,
  type HostCloudLoginWindowManager,
} from '../../../../desktop/src/main/host-window-adapters/hostCloudLoginWindowCore.js';
import type { CloudLoginWindowState } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import {
  createCloudLoginHostCore,
  type CloudLoginHostAccount,
  type CloudLoginHostDocument,
} from './cloudLoginHostCore.js';

const cloudOrigin = 'https://cloud.invalid';
const authOrigin = 'https://auth.invalid';
const deviceId = 'cloud-login-a';
const instanceId = 'instance-login-a';
const deviceIdB = 'cloud-login-b';
const instanceIdB = 'instance-login-b';
const attemptId = '11111111-2222-4333-8444-555555555555';
const attemptSecret = 'secret-token-value-1234567890abcdef1234567890';

type Hop = { method: string; origin: string; path: string; body: unknown };

async function fixture(
  context: TestContext,
  { legacy = false, loginRequired = true, orgSlug = null as string | null, secondInstance = false } = {},
) {
  const t = lifoCleanup(context);
  const delays = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delays?.first.splice(0);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-login-host-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const endpointPayload = JSON.stringify({
    authApiBaseUrl: authOrigin,
    cloudInstanceApiBaseUrl: cloudOrigin,
  });
  fs.writeFileSync(path.join(root, 'endpoint.json'), endpointPayload);
  fs.writeFileSync(path.join(root, 'endpoint.global.json'), endpointPayload);

  const state = {
    held: false,
    holdGeneration: 0,
    boundary: false,
    loginRequired,
    orgSlug,
    pollReady: false,
    beforeDispatch: undefined as ((hop: Hop) => void | Promise<void>) | undefined,
    afterDispatch: undefined as ((hop: Hop) => void | Promise<void>) | undefined,
    account: { userId: 'owner-a', realm: 'global', deviceId: 'desktop-dev', accessToken: 'tok-a' } as CloudLoginHostAccount | null,
  };

  const occupancy = legacy
    ? await acquireHostAdmission(profile, {
        assertWritable() { if (state.held) throw new Error('HELD'); },
        async verifyRetirement() {},
        async fenceDatabases() {},
      }, true)
    : await admitHostProfile(profile, root, {
        target: profile,
        importSource,
        assertCurrent() {},
        async verifyRetirement(dir) {
          return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
        },
      }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(() => occupancy.release());
  const realLease: AdmissionLease & { assertDeliveryCurrent?(): void } = occupancy.admission;
  let currentLease: (AdmissionLease & { assertDeliveryCurrent?(): void }) | null = realLease;

  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    if (ownerId && state.account) state.account = { ...state.account, userId: ownerId };
  };
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  switchOwner('owner-a');

  const sent: Hop[] = [];
  const cancellations: Array<{ path: string; secret: string }> = [];
  const cancellationWaiters: Array<() => void> = [];
  const waitForCancellations = (count: number): Promise<void> => cancellations.length >= count
    ? Promise.resolve()
    : new Promise<void>(resolve => {
        const check = () => {
          if (cancellations.length >= count) resolve();
          else cancellationWaiters.push(check);
        };
        cancellationWaiters.push(check);
      });
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());

  let attemptSeq = 0;
  let activeAttemptId = attemptId;
  let activeAttemptDeviceId = deviceId;

  async function outboundFetch(input: Parameters<typeof fetch>[0], init?: RequestInit, guard?: () => void): Promise<Response> {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const hop: Hop = { method, origin: url.origin, path: url.pathname, body };
    await state.beforeDispatch?.(hop);
    guard?.();
    sent.push(hop);
    if (/^\/instance-login\/api\/attempts\/[^/]+\/cancel$/u.test(url.pathname) && method === 'POST') {
      cancellations.push({ path: url.pathname, secret: String((body as { attemptSecret?: unknown })?.attemptSecret ?? '') });
      for (const notify of cancellationWaiters.splice(0)) notify();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/instance-login/api/manage/instances') {
      await state.afterDispatch?.(hop);
      const makeEntry = (id: string, instId: string, label: string, seqNum: number) => ({
        deviceId: id,
        instanceId: instId,
        customLabel: label,
        nameSequence: seqNum,
        status: {
          deviceId: id,
          instanceId: instId,
          desiredState: 'running',
          runtimeState: 'running',
          image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64),
          readiness: { ready: !state.loginRequired },
          updateAvailable: false,
          latestReleaseTag: '0.1.108',
          upgrade: { state: 'idle' },
          loginRequired: state.loginRequired,
          ownership: { orgSlug: state.orgSlug },
          observedAtMs: 100,
        },
      });
      return Response.json({
        instances: secondInstance
          ? [makeEntry(deviceId, instanceId, 'Cloud Box', 1), makeEntry(deviceIdB, instanceIdB, 'Cloud Box B', 2)]
          : [makeEntry(deviceId, instanceId, 'Cloud Box', 1)],
      });
    }
    if (url.pathname === '/instance-login/api/attempts' && method === 'POST') {
      await state.afterDispatch?.(hop);
      attemptSeq++;
      activeAttemptId = `${String(attemptSeq).padStart(8, '0')}-2222-4333-8444-555555555555`;
      activeAttemptDeviceId = (body as { instanceId?: unknown })?.instanceId === instanceIdB ? deviceIdB : deviceId;
      return Response.json({
        continueUrl: `/instance-login/#attemptId=${activeAttemptId}&attemptSecret=${attemptSecret}`,
      });
    }
    if (url.origin === authOrigin) {
      await state.afterDispatch?.(hop);
      return Response.json({ ok: true });
    }
    if (url.pathname === `/instance-login/api/attempts/${activeAttemptId}/personal/prepare-code` && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json({ status: 'prepared' });
    }
    if (url.pathname === `/instance-login/api/attempts/${activeAttemptId}/personal/social` && method === 'POST') {
      await state.afterDispatch?.(hop);
      const authorizeUrl = `${authOrigin}/api/auth/social/google/authorize?device_id=${encodeURIComponent(activeAttemptDeviceId)}&redirect_uri=${encodeURIComponent(`${authOrigin}/api/auth/desktop/callback`)}`;
      return Response.json({ status: 'pending', authorizeUrl });
    }
    if (url.pathname === `/instance-login/api/attempts/${activeAttemptId}/personal/verify` && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json({ status: 'ready' });
    }
    if (url.pathname === `/instance-login/api/attempts/${activeAttemptId}/status` && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json(state.pollReady ? { status: 'ready' } : { status: 'pending' });
    }
    throw new Error(`Unexpected outbound hop ${method} ${url.href}`);
  }

  const requestedCodes: Array<{ kind: string; identifier: string }> = [];
  const core = createCloudLoginHostCore({
    profileDir: profile,
    configDir: root,
    lifetime: lifetime.signal,
    admission: () => currentLease,
    owner: () => getActiveDataOwnerPushStamp(),
    boundaryPending: () => state.boundary || isAppSessionBoundaryPending(),
    holdGeneration: () => state.holdGeneration,
    assertWritable() {
      if (state.held) throw new Error('HELD');
    },
    committed: () => state.account,
    outboundFetch,
    createAuthClient: ({ fetch: authFetch }) => ({
      async getProviders() {
        await authFetch(`${authOrigin}/api/auth/providers`, { method: 'GET' }).catch(() => undefined);
        return { region: 'global' as const, attribution: 'email' as const, email: true, phone: false, social: ['google' as const] };
      },
      async discover() {
        return [{ type: 'email_code' as const }];
      },
      async discoverSsoOrg() {
        return { region: 'global' as const, orgName: 'Acme', connections: [] };
      },
      async requestCode(kind, identifier) {
        requestedCodes.push({ kind, identifier });
        await authFetch(`${authOrigin}/api/auth/code`, { method: 'POST', body: JSON.stringify({ kind, identifier }) }).catch(() => undefined);
      },
    }),
  });
  t.after(() => core.dispose());

  function doc(id: string): CloudLoginHostDocument & { abort(): void; revoke(): void } {
    const stamp = getActiveDataOwnerPushStamp();
    const controller = new AbortController();
    let valid = true;
    return {
      id,
      ownerId: stamp.dataOwnerId!,
      ownerGeneration: stamp.ownerGeneration,
      signal: controller.signal,
      assertCurrent() {
        if (!valid || controller.signal.aborted) throw new Error('DOCUMENT_RETIRED');
      },
      abort: () => controller.abort(),
      revoke: () => { valid = false; },
    };
  }

  function checkSlowFs() {
    if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('cloud-login-host positive fs delay ms=' + Math.max(...trace.first));
  }
  checkSlowFs();

  return {
    core,
    state,
    sent,
    cancellations,
    waitForCancellations,
    requestedCodes,
    doc,
    switchOwner,
    releaseLease() {
      currentLease = null;
      occupancy.release();
    },
    hold() {
      state.holdGeneration++;
      state.held = true;
    },
    unhold() {
      state.held = false;
    },
    sessionGeneration: () => getActiveAppSession().generation,
  };
}

test('full login lifecycle runs open -> ready -> start -> browser dispatch with openExternalUrl -> poll -> complete', async t => {
  const f = await fixture(t);
  const opener = f.doc('opener-1');
  const foreign = f.doc('foreign-1');
  const winId = 'login-win-1';

  const opened = await f.core.open(opener, deviceId, 1);
  assert.deepEqual(opened, {
    generation: 1,
    target: { deviceId, name: 'Cloud Box', ordinal: null },
    reused: false,
  });

  const reused = await f.core.open(opener, deviceId, 2);
  assert.deepEqual(reused, { ...opened, reused: true });

  const state = f.core.ready(opener, 1, winId);
  assert.deepEqual(state, { generation: 1, target: { deviceId, name: 'Cloud Box', ordinal: null } });
  assert.throws(() => f.core.ready(foreign, 1, winId), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  assert.throws(() => f.core.ready(opener, 1, 'other-win'), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const started = await f.core.start(opener, 1, winId);
  assert.equal(started.complete, false);
  assert.equal(started.state.step, 'identifier');

  await assert.rejects(f.core.start(foreign, 1, winId), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(f.core.start(opener, 1, 'other-win'), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(f.core.poll(foreign, 1, winId, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(f.core.poll(opener, 1, 'other-win', started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const step = await f.core.dispatch(opener, 1, winId, started.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });
  assert.equal(step.completed, false);
  assert.equal(step.view.state.step, 'browser-redirect');
  assert.equal(
    step.openExternalUrl,
    `${authOrigin}/api/auth/social/google/authorize?device_id=${encodeURIComponent(deviceId)}&redirect_uri=${encodeURIComponent(`${authOrigin}/api/auth/desktop/callback`)}`,
  );

  const pendingPoll = await f.core.poll(opener, 1, winId, started.handle);
  assert.equal(pendingPoll.completed, false);
  assert.equal(pendingPoll.view.complete, false);

  f.state.pollReady = true;
  const completedPoll = await f.core.poll(opener, 1, winId, started.handle);
  assert.equal(completedPoll.completed, true);
  assert.equal(completedPoll.view.complete, true);

  await assert.rejects(f.core.poll(opener, 1, winId, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  assert.equal(f.cancellations.length, 0);
});

test('refuses non-loginRequired instances, supports reopen directly into start with monotonic generation, and deduplicates cancellation', async t => {
  const f = await fixture(t, { loginRequired: false });
  const opener = f.doc('opener-a');
  const winId = 'win-a';
  await assert.rejects(f.core.open(opener, deviceId, 1), /CLOUD_SETTINGS_CONFLICT/);

  f.state.loginRequired = true;
  const opened = await f.core.open(opener, deviceId, 1);
  f.core.ready(opener, opened.generation, winId);
  const started = await f.core.start(opener, opened.generation, winId);
  await f.core.dispatch(opener, opened.generation, winId, started.handle, {
    type: 'request-code',
    kind: 'email',
    identifier: 'user@example.test',
  });
  assert.deepEqual(f.requestedCodes, [{ kind: 'email', identifier: 'user@example.test' }]);

  await f.core.end(opener, opened.generation, winId, started.handle);
  assert.equal(f.cancellations.length, 1);
  assert.equal(f.cancellations[0]!.secret, attemptSecret);

  f.core.close(opener, opened.generation, winId);
  assert.equal(f.cancellations.length, 1);

  const reopened = await f.core.open(opener, deviceId, 5);
  assert.equal(reopened.generation, 5);
  assert.equal(reopened.reused, false);
  const started2 = await f.core.start(opener, reopened.generation, winId);
  await f.core.dispatch(opener, reopened.generation, winId, started2.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });
  const secondCancel = f.waitForCancellations(2);
  opener.abort();
  await secondCancel;
  assert.equal(f.cancellations.length, 2);
  f.core.close(opener, reopened.generation, winId);
  assert.equal(f.cancellations.length, 2);
  await assert.rejects(f.core.poll(opener, reopened.generation, winId, started2.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);
});

test('hold blocks outbound login writes, hold-only after commit delivers, and owner switch or lease loss revokes session', async t => {
  const f = await fixture(t);
  const opener = f.doc('opener-hold');
  const winId = 'win-hold';
  const opened = await f.core.open(opener, deviceId, 1);
  f.core.ready(opener, opened.generation, winId);
  const started = await f.core.start(opener, opened.generation, winId);

  f.hold();
  const sentBefore = f.sent.length;
  await assert.rejects(
    f.core.dispatch(opener, opened.generation, winId, started.handle, {
      type: 'request-code',
      kind: 'email',
      identifier: 'blocked@example.test',
    }),
    /CLOUD_SETTINGS_SCOPE_CHANGED/,
  );
  assert.equal(f.sent.length, sentBefore);
  f.unhold();

  f.state.beforeDispatch = hop => {
    if (hop.method === 'POST' && hop.path === '/instance-login/api/attempts') f.hold();
  };
  await assert.rejects(
    f.core.dispatch(opener, opened.generation, winId, started.handle, {
      type: 'request-code',
      kind: 'email',
      identifier: 'mid-flight@example.test',
    }),
    /CLOUD_SETTINGS_SCOPE_CHANGED/,
  );
  assert.equal(f.sent.some(hop => hop.path === '/instance-login/api/attempts'), false);
  f.state.beforeDispatch = undefined;
  f.unhold();

  f.state.afterDispatch = hop => {
    if (hop.method === 'POST' && hop.path === '/api/auth/code') f.hold();
  };
  const step = await f.core.dispatch(opener, opened.generation, winId, started.handle, {
    type: 'request-code',
    kind: 'email',
    identifier: 'committed@example.test',
  });
  assert.equal(step.completed, false);
  assert.equal(step.view.state.step, 'verification-code');
  assert.equal(f.state.held, true);
  f.state.afterDispatch = undefined;
  f.unhold();

  f.switchOwner('owner-b');
  await assert.rejects(f.core.poll(opener, opened.generation, winId, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const f2 = await fixture(t, { legacy: true });
  const opener2 = f2.doc('opener-legacy');
  const winId2 = 'win-legacy';
  const opened2 = await f2.core.open(opener2, deviceId, 1);
  f2.core.ready(opener2, opened2.generation, winId2);
  const started2 = await f2.core.start(opener2, opened2.generation, winId2);
  await f2.core.dispatch(opener2, opened2.generation, winId2, started2.handle, {
    type: 'request-code',
    kind: 'email',
    identifier: 'legacy@example.test',
  });
  f2.state.afterDispatch = hop => {
    if (hop.method === 'POST' && hop.path.endsWith('/personal/verify')) f2.hold();
  };
  await assert.rejects(
    f2.core.dispatch(opener2, opened2.generation, winId2, started2.handle, {
      type: 'verify-code',
      kind: 'email',
      identifier: 'legacy@example.test',
      code: '123456',
    }),
    /CLOUD_SETTINGS_SCOPE_CHANGED/,
  );
  f2.releaseLease();
  await assert.rejects(f2.core.open(opener2, deviceId, 1), /CLOUD_SETTINGS_SCOPE_CHANGED/);
});

test('joint Desktop coordinator and Host cloud login core enforce pairing, missing auth origin refusal, close compensation, and reopen', async t => {
  const f = await fixture(t);
  type Sender = { id: number; doc: ReturnType<typeof f.doc> };
  const opener: Sender = { id: 1, doc: f.doc('joint-opener') };
  const loginWin: Sender = { id: 2, doc: f.doc('joint-login') };
  const genericRenderer: Sender = { id: 3, doc: f.doc('joint-generic') };
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let completedCount = 0;
  let expectedOrigin: string | null = authOrigin;
  const openedUrls: string[] = [];
  const markedReady: number[] = [];
  let onRetired: (() => void) | undefined;

  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginWin;
    },
    focus() {},
    reset() {
      const hadTarget = winState.target !== null;
      winState = { generation: winState.generation + 1, target: null };
      if (hadTarget) onRetired?.();
    },
    state: () => winState,
    assertSender(sender) {
      if (sender !== loginWin) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginWin || !winState.target || winState.generation !== generation) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginWin && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginWin || winState.generation !== generation) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady(sender) { markedReady.push(sender.id); } },
  };
  const docs = new Map<string, ReturnType<typeof f.doc>>([
    [opener.doc.id, opener.doc],
    [loginWin.doc.id, loginWin.doc],
    [genericRenderer.doc.id, genericRenderer.doc],
  ]);
  const resolveDoc = (d: { id: string }) => docs.get(d.id)!;
  const coordinator = createHostCloudLoginWindowCoordinator({
    manager,
    isOpenSender: sender => sender === opener,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'global' }),
    boundaryPending: () => f.state.boundary || isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => expectedOrigin,
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen: (input, d) => f.core.open(resolveDoc(d), input.deviceId, input.minGeneration),
    invokeReady: async (input, d) => f.core.ready(resolveDoc(d), input.generation, input.windowId),
    invokeStart: (input, d) => f.core.start(resolveDoc(d), input.generation, input.windowId),
    invokeDispatch: (input, d) => f.core.dispatch(resolveDoc(d), input.generation, input.windowId, input.handle, input.action),
    invokePoll: (input, d) => f.core.poll(resolveDoc(d), input.generation, input.windowId, input.handle),
    invokeEnd: (input, d) => f.core.end(resolveDoc(d), input.generation, input.windowId, input.handle),
    invokeClose: async (input, d) => f.core.close(resolveDoc(d), input.generation, input.windowId),
  });
  onRetired = () => coordinator.onWindowRetired();

  await assert.rejects(coordinator.open(loginWin, deviceId, loginWin.doc), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await coordinator.open(opener, deviceId, opener.doc);
  assert.equal(winState.generation, 1);
  await assert.rejects(coordinator.ready(opener, opener.doc), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(coordinator.ready(genericRenderer, genericRenderer.doc), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const readyState = await coordinator.ready(loginWin, loginWin.doc);
  assert.equal(readyState.generation, 1);
  assert.deepEqual(markedReady, [loginWin.id]);

  const started = await coordinator.start(loginWin, 1, loginWin.doc);
  expectedOrigin = null;
  await assert.rejects(
    coordinator.dispatch(
      loginWin,
      { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
      loginWin.doc,
    ),
    /CLOUD_SETTINGS_INVALID_RESPONSE/,
  );
  assert.equal(openedUrls.length, 0);

  const firstCancel = f.waitForCancellations(1);
  manager.reset();
  await firstCancel;
  assert.equal(f.cancellations.length, 1);
  assert.equal(winState.target, null);
  const closedGen = winState.generation;

  expectedOrigin = authOrigin;
  await coordinator.open(opener, deviceId, opener.doc);
  assert.ok(winState.generation > closedGen);
  const gen2 = winState.generation;
  const started2 = await coordinator.start(loginWin, gen2, loginWin.doc);
  const redirected = await coordinator.dispatch(
    loginWin,
    { generation: gen2, handle: started2.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginWin.doc,
  );
  assert.equal(redirected.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0]!.startsWith(`${authOrigin}/api/auth/social/google/authorize?`));

  f.state.pollReady = true;
  const finished = await coordinator.poll(loginWin, { generation: gen2, handle: started2.handle }, loginWin.doc);
  assert.equal(finished.complete, true);
  assert.equal(completedCount, 1);
  assert.equal(winState.target, null);
  assert.equal(f.cancellations.length, 1);
});

test('cloudLoginHostCore replaces active session on target switch and opener switch while preserving sequence, hold, and revocation guards', async t => {
  const f = await fixture(t, { secondInstance: true });
  const opener1 = f.doc('opener-1');
  const opener2 = f.doc('opener-2');
  const opener3 = f.doc('opener-3');
  const opener4 = f.doc('opener-4');
  const winId = 'login-win-replace';

  const first = await f.core.open(opener1, deviceId, 1);
  assert.equal(first.reused, false);
  assert.equal(first.target.deviceId, deviceId);
  assert.equal(f.core.ready(opener1, first.generation, winId).target?.deviceId, deviceId);
  const started1 = await f.core.start(opener1, first.generation, winId);
  await f.core.dispatch(opener1, first.generation, winId, started1.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });

  const reused = await f.core.open(opener1, deviceId, first.generation + 1);
  assert.equal(reused.reused, true);
  assert.equal(reused.generation, first.generation);
  assert.equal(f.cancellations.length, 0);

  const cancel1 = f.waitForCancellations(1);
  const switchedTarget = await f.core.open(opener1, deviceIdB, first.generation + 1);
  assert.equal(switchedTarget.reused, false);
  assert.equal(switchedTarget.target.deviceId, deviceIdB);
  assert.ok(switchedTarget.generation > first.generation);
  await cancel1;
  assert.equal(f.cancellations.length, 1);
  assert.equal(f.core.ready(opener1, switchedTarget.generation, winId).target?.deviceId, deviceIdB);
  const started2 = await f.core.start(opener1, switchedTarget.generation, winId);
  await f.core.dispatch(opener1, switchedTarget.generation, winId, started2.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });

  f.core.close(opener1, first.generation, winId);
  await f.core.end(opener1, first.generation, winId, started1.handle);
  assert.equal(f.cancellations.length, 1);

  const cancel2 = f.waitForCancellations(2);
  const switchedOpener = await f.core.open(opener2, deviceIdB, switchedTarget.generation + 1);
  assert.equal(switchedOpener.reused, false);
  assert.equal(switchedOpener.target.deviceId, deviceIdB);
  assert.ok(switchedOpener.generation > switchedTarget.generation);
  await cancel2;
  assert.equal(f.cancellations.length, 2);

  opener1.abort();
  f.core.close(opener1, switchedTarget.generation, winId);
  await f.core.end(opener1, switchedTarget.generation, winId, started2.handle);
  assert.equal(f.cancellations.length, 2);
  assert.equal(f.core.ready(opener2, switchedOpener.generation, winId).target?.deviceId, deviceIdB);
  const started3 = await f.core.start(opener2, switchedOpener.generation, winId);
  await f.core.dispatch(opener2, switchedOpener.generation, winId, started3.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });

  let holdFirstGet = true;
  const gateLate = Promise.withResolvers<void>();
  const lateReached = Promise.withResolvers<void>();
  f.state.afterDispatch = async hop => {
    if (hop.path === '/instance-login/api/manage/instances' && holdFirstGet) {
      holdFirstGet = false;
      lateReached.resolve();
      await gateLate.promise;
    }
  };
  const lateOpen = f.core.open(opener2, deviceId, switchedOpener.generation + 1);
  await lateReached.promise;
  const cancel3 = f.waitForCancellations(3);
  const winningOpen = await f.core.open(opener3, deviceId, switchedOpener.generation + 1);
  assert.equal(winningOpen.reused, false);
  assert.ok(winningOpen.generation > switchedOpener.generation);
  await cancel3;
  assert.equal(f.cancellations.length, 3);
  gateLate.resolve();
  await assert.rejects(lateOpen, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  f.state.afterDispatch = undefined;
  assert.equal(f.core.ready(opener3, winningOpen.generation, winId).target?.deviceId, deviceId);
  const started4 = await f.core.start(opener3, winningOpen.generation, winId);
  await f.core.dispatch(opener3, winningOpen.generation, winId, started4.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });

  const gateClose = Promise.withResolvers<void>();
  const closeReached = Promise.withResolvers<void>();
  f.state.afterDispatch = async hop => {
    if (hop.path === '/instance-login/api/manage/instances') {
      closeReached.resolve();
      await gateClose.promise;
    }
  };
  const openDuringClose = f.core.open(opener3, deviceIdB, winningOpen.generation + 1);
  await closeReached.promise;
  const cancel4 = f.waitForCancellations(4);
  f.core.close(opener3, winningOpen.generation, winId);
  await cancel4;
  gateClose.resolve();
  await assert.rejects(openDuringClose, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  f.state.afterDispatch = undefined;

  const fresh = await f.core.open(opener3, deviceId, winningOpen.generation + 1);
  assert.equal(f.core.ready(opener3, fresh.generation, winId).target?.deviceId, deviceId);

  const gateHold = Promise.withResolvers<void>();
  const holdReached = Promise.withResolvers<void>();
  f.state.afterDispatch = async hop => {
    if (hop.path === '/instance-login/api/manage/instances') {
      holdReached.resolve();
      await gateHold.promise;
    }
  };
  const openDuringHold = f.core.open(opener3, deviceIdB, fresh.generation + 1);
  await holdReached.promise;
  f.hold();
  gateHold.resolve();
  await assert.rejects(openDuringHold, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  f.state.afterDispatch = undefined;
  f.state.held = false;
  assert.equal(f.core.ready(opener3, fresh.generation, winId).target?.deviceId, deviceId);

  const gateRevoke = Promise.withResolvers<void>();
  const revokeReached = Promise.withResolvers<void>();
  f.state.afterDispatch = async hop => {
    if (hop.path === '/instance-login/api/manage/instances') {
      revokeReached.resolve();
      await gateRevoke.promise;
    }
  };
  const openDuringRevoke = f.core.open(opener4, deviceIdB, fresh.generation + 1);
  await revokeReached.promise;
  opener4.revoke();
  gateRevoke.resolve();
  await assert.rejects(openDuringRevoke, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  f.state.afterDispatch = undefined;
  assert.equal(f.core.ready(opener3, fresh.generation, winId).target?.deviceId, deviceId);

  const gateSwitch = Promise.withResolvers<void>();
  const switchReached = Promise.withResolvers<void>();
  f.state.afterDispatch = async hop => {
    if (hop.path === '/instance-login/api/manage/instances') {
      switchReached.resolve();
      await gateSwitch.promise;
    }
  };
  const openDuringSwitch = f.core.open(opener3, deviceIdB, fresh.generation + 1);
  await switchReached.promise;
  f.switchOwner('owner-b');
  gateSwitch.resolve();
  await assert.rejects(openDuringSwitch, /CLOUD_SETTINGS_SCOPE_CHANGED/);
  f.state.afterDispatch = undefined;
  assert.equal(f.cancellations.length, 4);
});

test('joint Desktop coordinator and Host core replace target and authorized opener without closing, keeping single cancellation', async t => {
  const f = await fixture(t, { secondInstance: true });
  type Sender = { id: number; doc: ReturnType<typeof f.doc> };
  const opener1: Sender = { id: 1, doc: f.doc('joint-replace-opener-1') };
  const opener2: Sender = { id: 2, doc: f.doc('joint-replace-opener-2') };
  const loginWin: Sender = { id: 3, doc: f.doc('joint-replace-login') };
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let focusCount = 0;
  let completedCount = 0;
  const openedUrls: string[] = [];
  let onRetired: (() => void) | undefined;

  const manager: HostCloudLoginWindowManager<Sender> = {
    present(_sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginWin;
    },
    focus() { focusCount++; },
    reset() {
      const hadTarget = winState.target !== null;
      winState = { generation: winState.generation + 1, target: null };
      if (hadTarget) onRetired?.();
    },
    state: () => winState,
    assertSender(sender) {
      if (sender !== loginWin) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    },
    assertCurrent(sender, generation) {
      if (sender !== loginWin || !winState.target || winState.generation !== generation) {
        throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      }
      return winState.target;
    },
    isSuperseded: (sender, generation) => sender === loginWin && generation < winState.generation,
    complete(sender, generation) {
      if (sender !== loginWin || winState.generation !== generation) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      completedCount++;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady() {} },
  };
  const docs = new Map<string, ReturnType<typeof f.doc>>([
    [opener1.doc.id, opener1.doc],
    [opener2.doc.id, opener2.doc],
    [loginWin.doc.id, loginWin.doc],
  ]);
  const resolveDoc = (d: { id: string }) => docs.get(d.id)!;
  const coordinator = createHostCloudLoginWindowCoordinator({
    manager,
    isOpenSender: sender => sender === opener1 || sender === opener2,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), realm: 'global' }),
    boundaryPending: () => f.state.boundary || isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => authOrigin,
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen: (input, d) => f.core.open(resolveDoc(d), input.deviceId, input.minGeneration),
    invokeReady: async (input, d) => f.core.ready(resolveDoc(d), input.generation, input.windowId),
    invokeStart: (input, d) => f.core.start(resolveDoc(d), input.generation, input.windowId),
    invokeDispatch: (input, d) => f.core.dispatch(resolveDoc(d), input.generation, input.windowId, input.handle, input.action),
    invokePoll: (input, d) => f.core.poll(resolveDoc(d), input.generation, input.windowId, input.handle),
    invokeEnd: (input, d) => f.core.end(resolveDoc(d), input.generation, input.windowId, input.handle),
    invokeClose: async (input, d) => f.core.close(resolveDoc(d), input.generation, input.windowId),
  });
  onRetired = () => coordinator.onWindowRetired();

  await coordinator.open(opener1, deviceId, opener1.doc);
  assert.equal(winState.generation, 1);
  assert.equal((await coordinator.ready(loginWin, loginWin.doc)).target?.deviceId, deviceId);
  const started1 = await coordinator.start(loginWin, 1, loginWin.doc);
  await coordinator.dispatch(
    loginWin,
    { generation: 1, handle: started1.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginWin.doc,
  );

  await coordinator.open(opener1, deviceId, opener1.doc);
  assert.equal(focusCount, 1);
  assert.equal(winState.generation, 1);
  assert.equal(f.cancellations.length, 0);

  const cancel1 = f.waitForCancellations(1);
  await coordinator.open(opener1, deviceIdB, opener1.doc);
  await cancel1;
  assert.equal(f.cancellations.length, 1);
  assert.equal(winState.generation, 2);
  assert.equal(winState.target?.deviceId, deviceIdB);
  assert.equal((await coordinator.ready(loginWin, loginWin.doc)).target?.deviceId, deviceIdB);
  const started2 = await coordinator.start(loginWin, 2, loginWin.doc);
  await coordinator.dispatch(
    loginWin,
    { generation: 2, handle: started2.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginWin.doc,
  );

  await coordinator.close(loginWin, 1, loginWin.doc);
  await coordinator.end(loginWin, { generation: 1, handle: started1.handle }, loginWin.doc);
  assert.equal(winState.generation, 2);
  assert.equal(f.cancellations.length, 1);

  const cancel2 = f.waitForCancellations(2);
  await coordinator.open(opener2, deviceIdB, opener2.doc);
  await cancel2;
  assert.equal(f.cancellations.length, 2);
  assert.equal(winState.generation, 3);
  assert.equal(winState.target?.deviceId, deviceIdB);

  opener1.doc.abort();
  await coordinator.close(loginWin, 2, loginWin.doc);
  await coordinator.end(loginWin, { generation: 2, handle: started2.handle }, loginWin.doc);
  assert.equal(winState.generation, 3);
  assert.equal(f.cancellations.length, 2);

  assert.equal((await coordinator.ready(loginWin, loginWin.doc)).target?.deviceId, deviceIdB);
  const started3 = await coordinator.start(loginWin, 3, loginWin.doc);
  const redirected = await coordinator.dispatch(
    loginWin,
    { generation: 3, handle: started3.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginWin.doc,
  );
  assert.equal(redirected.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 3);
  assert.ok(openedUrls[2]!.includes(`device_id=${encodeURIComponent(deviceIdB)}`));

  f.state.pollReady = true;
  const completed = await coordinator.poll(loginWin, { generation: 3, handle: started3.handle }, loginWin.doc);
  assert.equal(completed.complete, true);
  assert.equal(completedCount, 1);
  assert.equal(winState.target, null);
  assert.equal(f.cancellations.length, 2);
});
