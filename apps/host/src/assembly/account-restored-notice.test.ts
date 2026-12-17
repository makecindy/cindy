import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { AuthMembership, AuthRegion, LoginOutcome } from '@cindy/auth-client';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionCommitted,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostAccountRestoredNotice } from '../agent/wave4/accountRestoredNoticeCore.js';
import { projectHostAuthState } from '../auth-state.js';
import { createHostLoginFlow } from '../auth/login-flow.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { accountRestoredNoticeAssembly } from './account-restored-notice.js';
import { createHostAssemblyContext } from './context.js';
import { createHostReplyScopes } from './manifest.js';
import { wireAccountRestoredNotice } from './wiring/account-restored-notice.js';
import { createSessionControlAdmission } from './wiring/services.js';

const CHANNEL = 'auth:account-deletion:consume-restored-notice';
const ENTRY = HOST_IPC_FAMILIES['account-restored-notice'].find(entry => entry.channel === CHANNEL)!;
const DRIZZLE_DIR = fileURLToPath(new URL('../../../desktop/drizzle/', import.meta.url));

function membership(id: string): AuthMembership {
  return {
    id,
    passportId: `passport-${id}`,
    kind: 'personal',
    role: 'owner',
    displayName: id,
    email: `${id}@example.com`,
    orgId: null,
    orgName: null,
  };
}

async function setup(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'restored-notice-assembly-')));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  t.after(() => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
  });

  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'prior');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const db = new Database(path.join(profile, 'cindy-user-a.db'));
  db.pragma('user_version = 7');
  db.close();
  configureAppDataDir(tmp);
  configureUserDataDir(profile);

  const state = {
    held: false,
    holdGeneration: 0,
    live: true,
    realm: 'cn' as AuthRegion,
    authenticated: false,
    user: null as { id: string; passportId: string; displayName: string; email: string | null } | null,
    authEvents: [] as Array<{ accountDeletionRestored: boolean; owner: string | null }>,
    failCompleteLogin: false,
  };

  const occupancy = await admitHostProfile(profile, DRIZZLE_DIR, {
    target: profile,
    importSource,
    assertCurrent() {
      assert.ok(state.live);
    },
    async verifyRetirement(root) {
      return {
        profile: root,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);

  const readOwnerStamp = () => getActiveDataOwnerPushStamp();
  const events = createEventHub();

  const restoredNotice = createHostAccountRestoredNotice({
    instanceId: 'host-notice-1',
    owner() {
      const stamp = readOwnerStamp();
      return {
        id: stamp.dataOwnerId,
        epoch: stamp.ownerGeneration,
        realm: state.realm,
        passportId: state.user?.id === stamp.dataOwnerId ? state.user.passportId : null,
      };
    },
    mode: () => getActiveAppSession().mode,
    admission: () => lease,
    assertWritable() {
      if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
    profileHoldGeneration: () => state.holdGeneration,
    watch: onAppSessionCommitted,
    onStateChange() {
      const projection = projectState();
      state.authEvents.push({
        accountDeletionRestored: projection.accountDeletionRestored,
        owner: projection.owner,
      });
      events.publish({ type: 'auth_changed', ...projection });
    },
  });
  t.after(() => restoredNotice.dispose());
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  function projectState() {
    const session = getActiveAppSession();
    const local = session.mode === 'local';
    return projectHostAuthState({
      account: { authenticated: state.authenticated, realm: state.realm },
      accountUser: state.user as never,
      owner: session.dataOwnerId,
      ...(local ? { mode: 'local' as const } : {}),
      generation: session.generation,
      deviceId: 'dev-notice',
      accountDeletionRestored: restoredNotice.readAuthStateProjection(),
    });
  }

  let nextOutcome: LoginOutcome = {
    status: 'ok',
    accessToken: 'acc-1',
    refreshToken: 'ref-1',
    membership: membership('user-a'),
    accountDeletionRestored: true,
  };
  let nextSelectOutcome: LoginOutcome = {
    status: 'ok',
    accessToken: 'acc-2',
    refreshToken: 'ref-2',
    membership: membership('user-b'),
  };

  const loginFlow = createHostLoginFlow({
    buildRegion: 'cn',
    isProfileHeld: () => state.held,
    createAuthClient: () => ({
      getProviders: async () => ({
        region: 'cn',
        emailCode: { enabled: true },
        phoneCode: { enabled: true },
        social: [],
        sso: { enabled: false },
      } as never),
      discover: async () => [{ type: 'email_code' } as never],
      discoverSsoOrg: async () => ({ region: 'cn', organization: null, connections: [] } as never),
      requestCode: async () => {},
      verifyCode: async () => nextOutcome,
      buildAuthorizeUrl: () => 'http://127.0.0.1:1/authorize',
      exchangeAuthorizationCode: async () => { throw new Error('unused'); },
      pollDesktopAuthorization: async () => { throw new Error('unused'); },
      signup: async () => { throw new Error('unused'); },
      exchangeAccountMembership: async () => {
        if (nextSelectOutcome.status !== 'ok') throw new Error('expected ok');
        return {
          accessToken: nextSelectOutcome.accessToken,
          refreshToken: nextSelectOutcome.refreshToken,
          membership: nextSelectOutcome.membership,
        };
      },
      selectAccount: async () => nextSelectOutcome,
      requestSsoVerificationCode: async () => {},
      verifySsoVerification: async () => { throw new Error('unused'); },
      requestBindingCode: async () => {},
      verifyBinding: async () => { throw new Error('unused'); },
      logout: async () => {},
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'http://127.0.0.1:1' }),
    openBrowser: async () => {},
    completeLogin: async ({ outcome, realm }) => {
      if (state.failCompleteLogin) throw new Error('complete_failed');
      state.realm = realm;
      state.authenticated = true;
      state.user = {
        id: outcome.membership.id,
        passportId: outcome.membership.passportId!,
        displayName: outcome.membership.displayName,
        email: outcome.membership.email ?? null,
      };
      commitVolatileAppSession('cloud', outcome.membership.id, true);
    },
    restoredNotice: restoredNotice.loginHook(),
  });
  t.after(() => loginFlow.dispose());

  const sessionControlAdmission = createSessionControlAdmission(
    lease,
    () => (isAppSessionBoundaryPending() ? null : readOwnerStamp()),
    () => () => {},
  );
  t.after(() => sessionControlAdmission?.dispose());

  const confirmations = createHostConfirmations({ current: () => !isAppSessionBoundaryPending() });
  t.after(() => confirmations.close());

  const captureDocument = (ctx: Parameters<typeof confirmations.captureDocument>[0]) => {
    const activeLease = sessionControlAdmission?.current();
    return activeLease && !state.held
      ? confirmations.captureDocument(ctx, readOwnerStamp, activeLease)
      : null;
  };

  const wired = wireAccountRestoredNotice({
    accountRestoredNotice: restoredNotice,
    captureDocument,
  });

  const assemblyCtx = createHostAssemblyContext({
    admission: lease,
    profileDir: profile,
    profile: {} as never,
    runtime: { get owner() { return readOwnerStamp().dataOwnerId; } },
    eventHub: events,
    assertWritable() {
      if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
    localDbAdmission: {
      readOwnerStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration,
      assertWritable() {
        if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
      },
    },
    profileHoldGeneration: () => state.holdGeneration,
    getGhostsIpcService: () => null,
    consumeAccountRestoredNotice: wired.consumeAccountRestoredNotice,
  } as never, [accountRestoredNoticeAssembly]);

  const replyScopes = createHostReplyScopes(assemblyCtx, [accountRestoredNoticeAssembly], [], {
    'account-restored-notice': HOST_IPC_FAMILIES['account-restored-notice'],
  });

  const route = createHostIpcRoute({
    instanceId: 'host-notice-1',
    entries: HOST_IPC_FAMILIES['account-restored-notice'],
    readOwnerStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable() {
      if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
    captureReplyScope: replyScopes,
    bindings: accountRestoredNoticeAssembly.bind(assemblyCtx),
  });

  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host-notice-1',
    token,
    events,
    ipcRoute: route,
    readSessionOwnerStamp: readOwnerStamp,
    isOwnerReady: () => readOwnerStamp().dataOwnerId !== null,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument(document: string, deliver: () => boolean) {
          return register(document, readOwnerStamp(), deliver);
        },
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow() {
    const streamId = randomUUID();
    const documentId = randomUUID();
    const owner = readOwnerStamp();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': 'host-notice-1',
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(baseUrl + '/events' + query, { headers, signal }),
      onState(status) {
        if (status.status === 'connected') ready.resolve();
      },
      onEvent() {},
      onError: ready.reject,
    });
    t.after(() => stream.stop());
    await ready.promise;

    const opened = await fetch(baseUrl + hostIpcPath(DOCUMENT_LIFETIME_CONTROL), {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
      },
      body: JSON.stringify({ owner, operation: 'open', born: Date.now() }),
    });
    assert.equal(opened.status, 200);
    const { result: documentTicket } = await opened.json() as { result: string };

    async function invokeConsume() {
      const response = await fetch(baseUrl + hostIpcPath(CHANNEL), {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(ENTRY),
        },
        body: JSON.stringify({ args: [], owner: readOwnerStamp(), documentTicket }),
      });
      return {
        status: response.status,
        body: await response.json() as { ok: boolean; result?: boolean; error?: { code: string } },
      };
    }

    return { streamId, documentId, documentTicket, invokeConsume, close: () => stream.stop() };
  }

  return {
    state,
    occupancy,
    restoredNotice,
    loginFlow,
    wired,
    projectState,
    openWindow,
    setNextOutcome(outcome: LoginOutcome) { nextOutcome = outcome; },
    setNextSelectOutcome(outcome: LoginOutcome) { nextSelectOutcome = outcome; },
  };
}

test('login-flow restored flag projects in auth-state and consumes strictly once across concurrent windows over Host HTTP IPC', async t => {
  const f = await setup(t);
  await f.loginFlow.begin();
  const started = await f.loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'user-a@example.com' });
  assert.equal(started.success, true);
  const verified = await f.loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'user-a@example.com', code: '123456' });
  assert.equal(verified.success, true);

  assert.equal(f.projectState().accountDeletionRestored, true);
  assert.equal(f.state.authEvents.at(-1)?.accountDeletionRestored, true);

  const w1 = await f.openWindow();
  const w2 = await f.openWindow();
  const [r1, r2] = await Promise.all([
    w1.invokeConsume(),
    w2.invokeConsume(),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual([r1.body.result, r2.body.result].sort(), [false, true]);
  assert.equal(f.projectState().accountDeletionRestored, false);
  assert.equal(f.state.authEvents.at(-1)?.accountDeletionRestored, false);

  const third = await w1.invokeConsume();
  assert.equal(third.body.ok, true);
  assert.equal(third.body.result, false);
});

test('select_account carries accountDeletionRestored into final account commit, hold preserves pending notice, and account switch clears it', async t => {
  const f = await setup(t);
  const mB = membership('user-b');
  f.setNextOutcome({
    status: 'select_account',
    loginTicket: 'ticket-1',
    accountToken: 'acct-tok',
    accountRefreshToken: 'acct-ref',
    accountDeletionRestored: true,
    accounts: [{
      membershipId: mB.id,
      passportId: mB.passportId,
      kind: 'personal',
      role: 'owner',
      displayName: mB.displayName,
      email: mB.email,
      avatarUrl: null,
      orgId: null,
      orgName: null,
      orgLogoUrl: null,
    }],
  } as never);
  f.setNextSelectOutcome({
    status: 'ok',
    accessToken: 'acc-b',
    refreshToken: 'ref-b',
    membership: mB,
  });

  await f.loginFlow.begin();
  await f.loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'user-b@example.com' });
  const pending = await f.loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'user-b@example.com', code: '654321' });
  assert.equal(pending.success, true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  const completed = await f.loginFlow.dispatchAction({ type: 'select-account', accountId: 'user-b' });
  assert.equal(completed.success, true);
  assert.equal(f.projectState().accountDeletionRestored, true);

  const win = await f.openWindow();
  f.state.held = true;
  f.state.holdGeneration++;
  const held = await win.invokeConsume();
  assert.equal(held.body.ok, false);
  assert.equal(f.projectState().accountDeletionRestored, true);

  f.state.held = false;
  f.state.holdGeneration++;
  const afterHold = await win.invokeConsume();
  assert.equal(afterHold.body.ok, true);
  assert.equal(afterHold.body.result, true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  f.setNextOutcome({
    status: 'ok',
    accessToken: 'acc-c',
    refreshToken: 'ref-c',
    membership: membership('user-c'),
    accountDeletionRestored: true,
  });
  await f.loginFlow.begin();
  await f.loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'user-c@example.com' });
  await f.loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'user-c@example.com', code: '111111' });
  assert.equal(f.projectState().accountDeletionRestored, true);

  commitVolatileAppSession('local', 'local', true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  await assert.rejects(
    async () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: CHANNEL },
      () => f.wired.consumeAccountRestoredNotice({
        caller: 'local',
        owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal,
      }),
    ),
    /PERMISSION_DENIED/,
  );
});

test('failed completeLogin cancels staged restored notice and lease release revokes active notice', async t => {
  const f = await setup(t);
  f.state.failCompleteLogin = true;
  f.setNextOutcome({
    status: 'ok',
    accessToken: 'acc-fail',
    refreshToken: 'ref-fail',
    membership: membership('user-fail'),
    accountDeletionRestored: true,
  });
  await f.loginFlow.begin();
  await f.loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'user-fail@example.com' });
  const failed = await f.loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'user-fail@example.com', code: '000000' });
  assert.equal(failed.success, false);
  assert.equal(f.projectState().accountDeletionRestored, false);

  f.state.failCompleteLogin = false;
  await f.loginFlow.begin();
  await f.loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'user-a@example.com' });
  const ok = await f.loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'user-a@example.com', code: '222222' });
  assert.equal(ok.success, true);
  assert.equal(f.projectState().accountDeletionRestored, true);

  const win = await f.openWindow();
  f.occupancy.release();
  assert.equal(f.projectState().accountDeletionRestored, false);
  const dropped = await win.invokeConsume();
  assert.equal(dropped.body.ok, false);
});
