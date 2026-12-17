import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
const attemptId = '11111111-2222-4333-8444-555555555555';
const attemptSecret = 'secret-token-value-1234567890abcdef1234567890';

type Hop = { method: string; origin: string; path: string; body: unknown };

async function fixture(context: TestContext, { legacy = false, loginRequired = true, orgSlug = null as string | null } = {}) {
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

  async function outboundFetch(input: Parameters<typeof fetch>[0], init?: RequestInit, guard?: () => void): Promise<Response> {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const hop: Hop = { method, origin: url.origin, path: url.pathname, body };
    await state.beforeDispatch?.(hop);
    guard?.();
    sent.push(hop);
    if (url.pathname === `/instance-login/api/attempts/${attemptId}/cancel` && method === 'POST') {
      cancellations.push({ path: url.pathname, secret: String((body as { attemptSecret?: unknown })?.attemptSecret ?? '') });
      for (const notify of cancellationWaiters.splice(0)) notify();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/instance-login/api/manage/instances') {
      await state.afterDispatch?.(hop);
      return Response.json({
        instances: [{
          deviceId,
          instanceId,
          customLabel: 'Cloud Box',
          nameSequence: 1,
          status: {
            deviceId,
            instanceId,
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
        }],
      });
    }
    if (url.pathname === '/instance-login/api/attempts' && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json({
        continueUrl: `/instance-login/#attemptId=${attemptId}&attemptSecret=${attemptSecret}`,
      });
    }
    if (url.origin === authOrigin) {
      await state.afterDispatch?.(hop);
      return Response.json({ ok: true });
    }
    if (url.pathname === `/instance-login/api/attempts/${attemptId}/personal/prepare-code` && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json({ status: 'prepared' });
    }
    if (url.pathname === `/instance-login/api/attempts/${attemptId}/personal/social` && method === 'POST') {
      await state.afterDispatch?.(hop);
      const authorizeUrl = `${authOrigin}/api/auth/social/google/authorize?device_id=${encodeURIComponent(deviceId)}&redirect_uri=${encodeURIComponent(`${authOrigin}/api/auth/desktop/callback`)}`;
      return Response.json({ status: 'pending', authorizeUrl });
    }
    if (url.pathname === `/instance-login/api/attempts/${attemptId}/personal/verify` && method === 'POST') {
      await state.afterDispatch?.(hop);
      return Response.json({ status: 'ready' });
    }
    if (url.pathname === `/instance-login/api/attempts/${attemptId}/status` && method === 'POST') {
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
  const loginWin = f.doc('login-1');
  const foreign = f.doc('foreign-1');

  const opened = await f.core.open(opener, deviceId);
  assert.deepEqual(opened, {
    generation: 1,
    target: { deviceId, name: 'Cloud Box', ordinal: null },
    reused: false,
  });

  const reused = await f.core.open(opener, deviceId);
  assert.deepEqual(reused, { ...opened, reused: true });

  const state = f.core.ready(loginWin, 1);
  assert.deepEqual(state, { generation: 1, target: { deviceId, name: 'Cloud Box', ordinal: null } });
  assert.throws(() => f.core.ready(foreign, 1), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const started = await f.core.start(loginWin, 1);
  assert.equal(started.complete, false);
  assert.equal(started.state.step, 'identifier');

  await assert.rejects(f.core.start(foreign, 1), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  await assert.rejects(f.core.poll(foreign, 1, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const step = await f.core.dispatch(loginWin, 1, started.handle, {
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

  const pendingPoll = await f.core.poll(loginWin, 1, started.handle);
  assert.equal(pendingPoll.completed, false);
  assert.equal(pendingPoll.view.complete, false);

  f.state.pollReady = true;
  const completedPoll = await f.core.poll(loginWin, 1, started.handle);
  assert.equal(completedPoll.completed, true);
  assert.equal(completedPoll.view.complete, true);

  await assert.rejects(f.core.poll(loginWin, 1, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);
  assert.equal(f.cancellations.length, 0);
});

test('refuses non-loginRequired instances with conflict and cancels remote attempt on close, end, or window abort', async t => {
  const f = await fixture(t, { loginRequired: false });
  const opener = f.doc('opener-a');
  await assert.rejects(f.core.open(opener, deviceId), /CLOUD_SETTINGS_CONFLICT/);

  f.state.loginRequired = true;
  const opened = await f.core.open(opener, deviceId);
  const win = f.doc('win-a');
  f.core.ready(win, opened.generation);
  const started = await f.core.start(win, opened.generation);
  await f.core.dispatch(win, opened.generation, started.handle, {
    type: 'request-code',
    kind: 'email',
    identifier: 'user@example.test',
  });
  assert.deepEqual(f.requestedCodes, [{ kind: 'email', identifier: 'user@example.test' }]);

  await f.core.end(win, opened.generation, started.handle);
  assert.equal(f.cancellations.length, 1);
  assert.equal(f.cancellations[0]!.secret, attemptSecret);

  const started2 = await f.core.start(win, opened.generation);
  await f.core.dispatch(win, opened.generation, started2.handle, {
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });
  const secondCancel = f.waitForCancellations(2);
  opener.abort();
  await secondCancel;
  assert.equal(f.cancellations.length, 2);
  await assert.rejects(f.core.poll(win, opened.generation, started2.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);
});

test('hold blocks outbound login writes, hold-only after commit delivers, and owner switch or lease loss revokes session', async t => {
  const f = await fixture(t);
  const opener = f.doc('opener-hold');
  const win = f.doc('win-hold');
  const opened = await f.core.open(opener, deviceId);
  f.core.ready(win, opened.generation);
  const started = await f.core.start(win, opened.generation);

  f.hold();
  const sentBefore = f.sent.length;
  await assert.rejects(
    f.core.dispatch(win, opened.generation, started.handle, {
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
    f.core.dispatch(win, opened.generation, started.handle, {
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
  const step = await f.core.dispatch(win, opened.generation, started.handle, {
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
  await assert.rejects(f.core.poll(win, opened.generation, started.handle), /CLOUD_SETTINGS_SCOPE_CHANGED/);

  const f2 = await fixture(t, { legacy: true });
  const opener2 = f2.doc('opener-legacy');
  const win2 = f2.doc('win-legacy');
  const opened2 = await f2.core.open(opener2, deviceId);
  f2.core.ready(win2, opened2.generation);
  const started2 = await f2.core.start(win2, opened2.generation);
  await f2.core.dispatch(win2, opened2.generation, started2.handle, {
    type: 'request-code',
    kind: 'email',
    identifier: 'legacy@example.test',
  });
  f2.state.afterDispatch = hop => {
    if (hop.method === 'POST' && hop.path.endsWith('/personal/verify')) f2.hold();
  };
  await assert.rejects(
    f2.core.dispatch(win2, opened2.generation, started2.handle, {
      type: 'verify-code',
      kind: 'email',
      identifier: 'legacy@example.test',
      code: '123456',
    }),
    /CLOUD_SETTINGS_SCOPE_CHANGED/,
  );
  f2.releaseLease();
  await assert.rejects(f2.core.open(opener2, deviceId), /CLOUD_SETTINGS_SCOPE_CHANGED/);
});

test('joint Desktop coordinator and Host cloud login core complete social login and reject revoked browser launch', async t => {
  const f = await fixture(t);
  type Sender = { id: number; doc: ReturnType<typeof f.doc> };
  const opener: Sender = { id: 1, doc: f.doc('joint-opener') };
  const loginWin: Sender = { id: 2, doc: f.doc('joint-login') };
  let winState: CloudLoginWindowState = { generation: 0, target: null };
  let completedOpener: Sender | null = null;
  const openedUrls: string[] = [];
  const markedReady: number[] = [];
  const manager: HostCloudLoginWindowManager<Sender> = {
    present(sender, target, generation, check) {
      check();
      winState = { generation, target: { ...target } };
      return loginWin;
    },
    focus() {},
    reset() {
      winState = { generation: winState.generation + 1, target: null };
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
      completedOpener = opener;
      winState = { generation: winState.generation + 1, target: null };
    },
    controller: { markRendererReady(sender) { markedReady.push(sender.id); } },
  };
  const docs = new Map<string, ReturnType<typeof f.doc>>([
    [opener.doc.id, opener.doc],
    [loginWin.doc.id, loginWin.doc],
  ]);
  const resolveDoc = (d: { id: string }) => docs.get(d.id)!;
  const coordinator = createHostCloudLoginWindowCoordinator({
    manager,
    isOpenSender: sender => sender === opener,
    readOwner: () => getActiveDataOwnerPushStamp(),
    boundaryPending: () => f.state.boundary || isAppSessionBoundaryPending(),
    expectedAuthOrigin: () => authOrigin,
    openExternal: async url => { openedUrls.push(url); },
    invokeOpen: (targetDevice, d) => f.core.open(resolveDoc(d), targetDevice),
    invokeReady: async (gen, d) => f.core.ready(resolveDoc(d), gen),
    invokeStart: (gen, d) => f.core.start(resolveDoc(d), gen),
    invokeDispatch: (input, d) => f.core.dispatch(resolveDoc(d), input.generation, input.handle, input.action),
    invokePoll: (input, d) => f.core.poll(resolveDoc(d), input.generation, input.handle),
    invokeEnd: (input, d) => f.core.end(resolveDoc(d), input.generation, input.handle),
    invokeClose: async (gen, d) => f.core.close(resolveDoc(d), gen),
  });

  await coordinator.open(opener, deviceId, opener.doc);
  assert.equal(winState.generation, 1);
  const readyState = await coordinator.ready(loginWin, loginWin.doc);
  assert.equal(readyState.generation, 1);
  assert.deepEqual(markedReady, [loginWin.id]);

  const started = await coordinator.start(loginWin, 1, loginWin.doc);
  const redirected = await coordinator.dispatch(
    loginWin,
    { generation: 1, handle: started.handle, action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' } },
    loginWin.doc,
  );
  assert.equal(redirected.state.step, 'browser-redirect');
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0]!.startsWith(`${authOrigin}/api/auth/social/google/authorize?`));

  f.state.pollReady = true;
  const finished = await coordinator.poll(loginWin, { generation: 1, handle: started.handle }, loginWin.doc);
  assert.equal(finished.complete, true);
  assert.equal(completedOpener, opener);
  assert.equal(winState.target, null);
});
