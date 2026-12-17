import assert from 'node:assert/strict';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { AuthMembership, AuthRegion, LoginOutcome } from '@cindy/auth-client';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import {
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { projectHostAuthState } from '../auth-state.js';
import { createHostLoginFlow } from '../auth/login-flow.js';
import { createEventHub } from '../events.mjs';
import { createD4ProfileOccupancy, startD4WindowIpcServer } from '../test-support/d4-window-fixture.js';
import { accountRestoredNoticeAssembly } from './account-restored-notice.js';
import { wireAccountRestoredNotice } from './wiring/account-restored-notice.js';

const CHANNEL = 'auth:account-deletion:consume-restored-notice';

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
  const state = {
    held: false,
    holdGeneration: 0,
    realm: 'cn' as AuthRegion,
    authenticated: false,
    user: null as { id: string; passportId: string; displayName: string; email: string | null } | null,
    authEvents: [] as Array<{ accountDeletionRestored: boolean; owner: string | null }>,
    failCompleteLogin: false,
  };
  const { t, profile, occupancy, lease } = await createD4ProfileOccupancy(context, 'restored-notice-assembly-', () => state.held);
  const db = new Database(path.join(profile, 'cindy-user-a.db'));
  db.pragma('user_version = 7');
  db.close();
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const events = createEventHub();
  const rawPublish = events.publish.bind(events);
  events.publish = ((event: Record<string, unknown>) => {
    if (event.type === 'auth_changed') {
      state.authEvents.push({
        accountDeletionRestored: Boolean(event.accountDeletionRestored),
        owner: (event.owner as string | null) ?? null,
      });
    }
    return rawPublish(event);
  }) as typeof events.publish;

  const assertWritable = () => {
    if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
  };
  const readOwnerStamp = () => getActiveDataOwnerPushStamp();
  let restoredNotice!: ReturnType<typeof wireAccountRestoredNotice>['accountRestoredNotice'];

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

  const server = await startD4WindowIpcServer({
    t,
    instanceId: 'host-notice-1',
    family: 'account-restored-notice',
    assembly: accountRestoredNoticeAssembly,
    lease,
    profile,
    events,
    isHeld: () => state.held,
    isBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable,
    extraSources: ({ captureDocument }) => {
      const wired = wireAccountRestoredNotice({
        instanceId: 'host-notice-1',
        get account() { return { authenticated: state.authenticated, realm: state.realm }; },
        get accountUser() { return state.user as never; },
        admission: lease,
        captureDocument,
        eventHub: events,
        taskWriteAdmission: {
          readOwnerStamp,
          isOwnerBoundaryPending: isAppSessionBoundaryPending,
          profileHoldGeneration: () => state.holdGeneration,
          assertWritable,
        },
        projectAuthState: projectState,
      });
      restoredNotice = wired.accountRestoredNotice;
      t.after(() => restoredNotice.dispose());
      return wired;
    },
  });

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
      getProviders: async () => ({ region: 'cn', emailCode: { enabled: true }, phoneCode: { enabled: true }, social: [], sso: { enabled: false } } as never),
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
        return { accessToken: nextSelectOutcome.accessToken, refreshToken: nextSelectOutcome.refreshToken, membership: nextSelectOutcome.membership };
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
    restoredNotice: server.assemblyCtx.accountRestoredNotice.loginHook(),
  });
  t.after(() => loginFlow.dispose());

  async function loginByCode(email: string, code: string) {
    await loginFlow.begin();
    const started = await loginFlow.dispatchAction({ type: 'request-code', kind: 'email', identifier: email });
    assert.equal(started.success, true);
    return loginFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: email, code });
  }

  return {
    state,
    occupancy,
    restoredNotice,
    loginFlow,
    loginByCode,
    projectState,
    openWindow: server.openWindow,
    setNextOutcome(outcome: LoginOutcome) { nextOutcome = outcome; },
    setNextSelectOutcome(outcome: LoginOutcome) { nextSelectOutcome = outcome; },
  };
}

test('login-flow restored flag projects in auth-state and consumes strictly once across concurrent windows over Host HTTP IPC', async t => {
  const f = await setup(t);
  const verified = await f.loginByCode('user-a@example.com', '123456');
  assert.equal(verified.success, true);
  assert.equal(f.projectState().accountDeletionRestored, true);
  assert.equal(f.state.authEvents.at(-1)?.accountDeletionRestored, true);

  const w1 = await f.openWindow();
  const w2 = await f.openWindow();
  const [r1, r2] = await Promise.all([w1.invoke<boolean>(CHANNEL, []), w2.invoke<boolean>(CHANNEL, [])]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual([r1.body.result, r2.body.result].sort(), [false, true]);
  assert.equal(f.projectState().accountDeletionRestored, false);
  assert.equal(f.state.authEvents.at(-1)?.accountDeletionRestored, false);

  const third = await w1.invoke<boolean>(CHANNEL, []);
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
      membershipId: mB.id, passportId: mB.passportId, kind: 'personal', role: 'owner',
      displayName: mB.displayName, email: mB.email, avatarUrl: null, orgId: null, orgName: null, orgLogoUrl: null,
    }],
  } as never);
  f.setNextSelectOutcome({ status: 'ok', accessToken: 'acc-b', refreshToken: 'ref-b', membership: mB });

  const pending = await f.loginByCode('user-b@example.com', '654321');
  assert.equal(pending.success, true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  const completed = await f.loginFlow.dispatchAction({ type: 'select-account', accountId: 'user-b' });
  assert.equal(completed.success, true);
  assert.equal(f.projectState().accountDeletionRestored, true);

  const win = await f.openWindow();
  f.state.held = true;
  f.state.holdGeneration++;
  const held = await win.invoke<boolean>(CHANNEL, []);
  assert.equal(held.body.ok, false);
  assert.equal(f.projectState().accountDeletionRestored, true);

  f.state.held = false;
  f.state.holdGeneration++;
  const afterHold = await win.invoke<boolean>(CHANNEL, []);
  assert.equal(afterHold.body.ok, true);
  assert.equal(afterHold.body.result, true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  f.setNextOutcome({ status: 'ok', accessToken: 'acc-c', refreshToken: 'ref-c', membership: membership('user-c'), accountDeletionRestored: true });
  await f.loginByCode('user-c@example.com', '111111');
  assert.equal(f.projectState().accountDeletionRestored, true);

  commitVolatileAppSession('local', 'local', true);
  assert.equal(f.projectState().accountDeletionRestored, false);

  await assert.rejects(
    async () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: CHANNEL },
      () => f.restoredNotice.consume({
        caller: 'local',
        owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal,
      }),
    ),
    /PERMISSION_DENIED/,
  );
});

test('failed completeLogin cancels staged restored notice, dispose suppresses events, and lease release revokes active notice', async t => {
  const f = await setup(t);
  f.state.failCompleteLogin = true;
  f.setNextOutcome({ status: 'ok', accessToken: 'acc-fail', refreshToken: 'ref-fail', membership: membership('user-fail'), accountDeletionRestored: true });
  const failed = await f.loginByCode('user-fail@example.com', '000000');
  assert.equal(failed.success, false);
  assert.equal(f.projectState().accountDeletionRestored, false);

  f.state.failCompleteLogin = false;
  const ok = await f.loginByCode('user-a@example.com', '222222');
  assert.equal(ok.success, true);
  assert.equal(f.projectState().accountDeletionRestored, true);

  const win = await f.openWindow();
  f.occupancy.release();
  assert.equal(f.projectState().accountDeletionRestored, false);
  const dropped = await win.invoke<boolean>(CHANNEL, []);
  assert.equal(dropped.body.ok, false);

  const countBeforeDispose = f.state.authEvents.length;
  f.restoredNotice.dispose();
  commitVolatileAppSession('signed-out', null, true);
  assert.equal(f.state.authEvents.length, countBeforeDispose);
});
