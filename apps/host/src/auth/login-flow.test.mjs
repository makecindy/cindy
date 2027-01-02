import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { accountVaultKey, AuthApiError, passportVaultKey } from '@cindy/auth-client';
import { configureProjectionBoundaryOwnerCommit } from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import {
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';
import {
  applyLoginCredentialsToVault,
  readAuthAccountVaultFromStore,
  writeAuthAccountVaultToStore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitLoginSessionAndOwner, withHostOwnerCommit } from '../agent/skill-projection-owner.ts';
import { createAccountLeaveGuard } from '../../../desktop/src/main/device-link/accountLeaveCore.ts';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createHostLoginFlow } from './login-flow.ts';
import { runHostLogin } from './login.mjs';

const SENTINELS = {
  email: 'sentinel-contact-8841@example.invalid',
  phone: '+8613800138841',
  verifyCode: 'SENTINEL_OTP_947261',
  ssoCode: 'SENTINEL_SSO_OTP_519304',
  bindCode: 'SENTINEL_BIND_OTP_662918',
  captchaToken: 'SENTINEL_CAPTCHA_TOKEN_X92K',
  accessToken: 'SENTINEL_ACCESS_TOKEN_A77B',
  refreshToken: 'SENTINEL_REFRESH_TOKEN_R88C',
  accountToken: 'SENTINEL_ACCOUNT_TOKEN_T99D',
  accountRefreshToken: 'SENTINEL_ACCOUNT_REFRESH_P11E',
  loginTicket: 'SENTINEL_LOGIN_TICKET_L22F',
  verificationTicket: 'SENTINEL_VERIFY_TICKET_V33G',
  bindTicket: 'SENTINEL_BIND_TICKET_B44H',
  pkceVerifier: 'SENTINEL_PKCE_VERIFIER_K55I',
};

const PROVIDERS = {
  region: 'global',
  emailCode: { enabled: true },
  phoneCode: { enabled: true },
  social: ['google'],
  sso: { enabled: true },
};

function makeMembership(id = 'user-sentinel') {
  return {
    id,
    passportId: 'passport-sentinel',
    kind: 'personal',
    role: 'owner',
    displayName: 'Sentinel User',
    email: 'public-profile@example.invalid',
    avatarUrl: null,
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
  };
}

async function approveInBrowser(authorizeUrl) {
  const authorize = new URL(authorizeUrl);
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('code', 'code-1');
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  return (await fetch(callback, { redirect: 'manual' })).headers.get('location');
}

function assertNoLeaks(payload, logs, { allowContactInField = null } = {}) {
  const sanitized = structuredClone(payload);
  if (allowContactInField === 'verification-code' && sanitized?.state?.step === 'verification-code') {
    sanitized.state.identifier = '<allowed-echo>';
  }
  if (allowContactInField === 'binding' && sanitized?.state?.step === 'binding') {
    sanitized.state.contact = '<allowed-echo>';
  }
  const responseText = JSON.stringify(sanitized);
  const logText = JSON.stringify(logs);
  for (const [name, secret] of Object.entries(SENTINELS)) {
    assert.equal(responseText.includes(secret), false, `sentinel ${name} leaked into response: ${responseText}`);
    assert.equal(logText.includes(secret), false, `sentinel ${name} leaked into Host logs: ${logText}`);
  }
}

test('S5 sentinel test: secrets across code, select-account, sso-verification, binding, browser, and errors never leak to responses or logs', async () => {
  const logs = [];
  let completed = [];
  let openedUrl = '';
  let browserPage = null;
  let verifyCount = 0;

  const client = {
    async getProviders() { return PROVIDERS; },
    async discover() { return [{ type: 'email_code' }]; },
    async discoverSsoOrg() {
      throw new AuthApiError('ORG_NOT_FOUND', 404, `raw upstream ${SENTINELS.loginTicket} ${SENTINELS.captchaToken}`);
    },
    async requestCode(kind, identifier, options) {
      assert.equal(kind, 'email');
      assert.equal(identifier, SENTINELS.email);
      assert.equal(options?.captchaToken, SENTINELS.captchaToken);
    },
    async verifyCode(kind, identifier, code) {
      assert.equal(code, SENTINELS.verifyCode);
      verifyCount += 1;
      if (verifyCount === 1) {
        return {
          status: 'select_account',
          loginTicket: SENTINELS.loginTicket,
          accountToken: SENTINELS.accountToken,
          accountRefreshToken: SENTINELS.accountRefreshToken,
          accounts: [
            {
              membershipId: 'user-sentinel',
              passportId: 'passport-sentinel',
              kind: 'personal',
              role: 'owner',
              displayName: 'Sentinel User',
              email: 'public-profile@example.invalid',
              avatarUrl: null,
              orgId: null,
              orgName: null,
              orgLogoUrl: null,
            },
            {
              membershipId: 'user-sentinel-org',
              passportId: 'passport-sentinel',
              kind: 'enterprise',
              role: 'member',
              displayName: 'Sentinel Org User',
              email: 'public-profile@example.invalid',
              avatarUrl: null,
              orgId: 'org-sentinel',
              orgName: 'Sentinel Corp',
              orgLogoUrl: null,
            },
          ],
        };
      }
      throw new AuthApiError('INVALID_CODE', 400, `server leaked ${SENTINELS.verifyCode} ${SENTINELS.refreshToken}`);
    },
    async exchangeAccountMembership(accountToken, membershipId) {
      assert.equal(accountToken, SENTINELS.accountToken);
      assert.equal(membershipId, 'user-sentinel');
      return {
        accessToken: SENTINELS.accessToken,
        refreshToken: SENTINELS.refreshToken,
        membership: makeMembership('user-sentinel'),
      };
    },
    async selectAccount(loginTicket) {
      assert.equal(loginTicket, SENTINELS.loginTicket);
      return {
        status: 'sso_verification_required',
        verificationTicket: SENTINELS.verificationTicket,
        channel: 'email',
        targetMasked: 's***@example.invalid',
      };
    },
    async requestSsoVerificationCode(ticket) {
      assert.equal(ticket, SENTINELS.verificationTicket);
    },
    async verifySsoVerification(ticket, code) {
      assert.equal(ticket, SENTINELS.verificationTicket);
      assert.equal(code, SENTINELS.ssoCode);
      return {
        status: 'binding_required',
        bindTicket: SENTINELS.bindTicket,
        bindType: 'phone',
        provider: 'google',
      };
    },
    async requestBindingCode(ticket, bindType, contact) {
      assert.equal(ticket, SENTINELS.bindTicket);
      assert.equal(bindType, 'phone');
      assert.equal(contact, SENTINELS.phone);
    },
    async verifyBinding(ticket, bindType, contact, code) {
      assert.equal(ticket, SENTINELS.bindTicket);
      assert.equal(bindType, 'phone');
      assert.equal(contact, SENTINELS.phone);
      assert.equal(code, SENTINELS.bindCode);
      return {
        status: 'ok',
        accessToken: SENTINELS.accessToken,
        refreshToken: SENTINELS.refreshToken,
        accountToken: SENTINELS.accountToken,
        accountRefreshToken: SENTINELS.accountRefreshToken,
        membership: makeMembership('user-sentinel'),
      };
    },
    buildAuthorizeUrl({ redirectUri, codeChallenge, state }) {
      return `https://auth.example.invalid/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${codeChallenge}&state=${state}`;
    },
    async exchangeAuthorizationCode(code, codeVerifier) {
      assert.equal(codeVerifier, SENTINELS.pkceVerifier);
      return {
        status: 'ok',
        accessToken: SENTINELS.accessToken,
        refreshToken: SENTINELS.refreshToken,
        accountToken: SENTINELS.accountToken,
        accountRefreshToken: SENTINELS.accountRefreshToken,
        membership: makeMembership('user-sentinel'),
      };
    },
    async signup() { throw new Error('unused'); },
  };

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => client,
    getEndpoints: () => ({
      authApiBaseUrl: 'https://auth.example.invalid',
    }),
    openBrowser: async (url) => { openedUrl = url; browserPage = approveInBrowser(url); await browserPage; },
    completeLogin: async (input) => { completed.push(input); },
    generatePkce: () => ({ codeVerifier: SENTINELS.pkceVerifier, codeChallenge: 'CHALLENGE_PUB_123' }),
    generateState: () => 'STATE_PUB_123',
    log: (level, message, fields) => logs.push({ level, message, fields }),
  });

  const rBegin = await flow.begin();
  assertNoLeaks(rBegin, logs);

  const rReq = await flow.dispatchAction({
    type: 'request-code',
    kind: 'email',
    identifier: SENTINELS.email,
    captchaToken: SENTINELS.captchaToken,
  });
  assert.equal(rReq.success, true);
  assert.equal(rReq.state?.step, 'verification-code');
  assertNoLeaks(rReq, logs, { allowContactInField: 'verification-code' });

  const rVerify = await flow.dispatchAction({
    type: 'verify-code',
    kind: 'email',
    identifier: SENTINELS.email,
    code: SENTINELS.verifyCode,
  });
  assert.equal(rVerify.success, true);
  assert.equal(rVerify.state?.step, 'account-selection');
  assertNoLeaks(rVerify, logs);

  const rSelect = await flow.dispatchAction({ type: 'select-account', accountId: 'user-sentinel' });
  assert.equal(rSelect.success, true);
  assert.equal(rSelect.state?.step, 'completed');
  assertNoLeaks(rSelect, logs);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].accountRefreshToken, SENTINELS.accountRefreshToken);
  assert.deepEqual(
    completed[0].memberships.map((m) => m.membershipId ?? m.id),
    ['user-sentinel', 'user-sentinel-org'],
  );

  await flow.begin();
  const rErrOrg = await flow.dispatchAction({ type: 'discover-sso-org', org: 'acme' });
  assert.equal(rErrOrg.success, false);
  assertNoLeaks(rErrOrg, logs);

  const rErrCode = await flow.dispatchAction({
    type: 'verify-code',
    kind: 'email',
    identifier: SENTINELS.email,
    code: SENTINELS.verifyCode,
  });
  assert.equal(rErrCode.success, false);
  assertNoLeaks(rErrCode, logs);

  await flow.begin();
  const rBrowser = await flow.dispatchAction({
    type: 'start-browser',
    kind: 'social',
    providerOrConnectionId: 'google',
    label: 'Google',
  });
  assert.equal(rBrowser.success, true);
  assert.equal(rBrowser.state?.step, 'completed');
  assert.equal(openedUrl.includes(SENTINELS.pkceVerifier), false, 'PKCE verifier must never enter authorize URL');
  assert.equal(new URL(openedUrl).searchParams.get('state'), 'STATE_PUB_123');
  assert.equal(await browserPage, 'https://auth.example.invalid/desktop/login-callback?status=ok');
  assertNoLeaks(rBrowser, logs);

  const flow2 = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => ({
      ...client,
      async verifyCode() {
        return {
          status: 'select_account',
          loginTicket: SENTINELS.loginTicket,
          accounts: [
            {
              membershipId: 'user-sentinel',
              passportId: 'passport-sentinel',
              kind: 'personal',
              role: 'owner',
              displayName: 'Sentinel User',
              email: 'public-profile@example.invalid',
              avatarUrl: null,
              orgId: null,
              orgName: null,
              orgLogoUrl: null,
            },
          ],
        };
      },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {},
    log: (level, message, fields) => logs.push({ level, message, fields }),
  });
  await flow2.begin();
  const s1 = await flow2.dispatchAction({ type: 'verify-code', kind: 'email', identifier: SENTINELS.email, code: SENTINELS.verifyCode });
  assertNoLeaks(s1, logs);
  const s2 = await flow2.dispatchAction({ type: 'select-account', accountId: 'user-sentinel' });
  assert.equal(s2.state?.step, 'sso-verification');
  assertNoLeaks(s2, logs);
  const s3 = await flow2.dispatchAction({ type: 'request-sso-verification-code' });
  assertNoLeaks(s3, logs);
  const s4 = await flow2.dispatchAction({ type: 'verify-sso-verification', code: SENTINELS.ssoCode });
  assert.equal(s4.state?.step, 'binding');
  assertNoLeaks(s4, logs);
  const s5 = await flow2.dispatchAction({ type: 'request-binding-code', contact: SENTINELS.phone });
  assertNoLeaks(s5, logs, { allowContactInField: 'binding' });
  const s6 = await flow2.dispatchAction({ type: 'verify-binding', contact: SENTINELS.phone, code: SENTINELS.bindCode });
  assert.equal(s6.state?.step, 'completed');
  assertNoLeaks(s6, logs);
});

test('S4: new begin supersedes earlier transaction with AUTH_FLOW_SUPERSEDED, and cancel is ignored once commit is sealed', async () => {
  let resolveVerify;
  let resolveCommit;
  const verifyStarted = new Promise((r) => { resolveVerify = r; });
  let releaseVerify;
  const verifyGate = new Promise((r) => { releaseVerify = r; });
  let commitStartedResolve;
  const commitStarted = new Promise((r) => { commitStartedResolve = r; });
  const commitGate = new Promise((r) => { resolveCommit = r; });

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      async discover() { return []; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {},
      async verifyCode() {
        resolveVerify();
        await verifyGate;
        return {
          status: 'ok',
          accessToken: 'acc',
          refreshToken: 'ref',
          membership: makeMembership('u1'),
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('unused'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {
      commitStartedResolve();
      await commitGate;
    },
  });

  await flow.begin();
  const inFlight = flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' });
  await verifyStarted;
  await flow.begin();
  releaseVerify();
  const superseded = await inFlight;
  assert.equal(superseded.success, false);
  assert.equal(superseded.code, 'AUTH_FLOW_SUPERSEDED');

  const sealedAction = flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' });
  await commitStarted;
  assert.equal(flow.isCommitSealed(), true);
  flow.cancel();
  assert.equal(flow.isCommitSealed(), true, 'cancel must not unseal an in-progress commit');
  resolveCommit();
  const done = await sealedAction;
  assert.equal(done.success, true);
  assert.equal(done.state?.step, 'completed');
});

test('S3 + ⑥ HTTP auth: rejects web cookie session with 403, rejects mismatched instance, blocks mutations while held', async (t) => {
  const token = 'test-host-bearer-token-0123456789abcdef';
  const instanceId = 'inst-batch1-test';
  let held = false;
  let authCallCount = 0;

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => held,
    createAuthClient: () => {
      authCallCount += 1;
      return {
        async getProviders() { return PROVIDERS; },
        async discover() { return []; },
        async discoverSsoOrg() { throw new Error('unused'); },
        async requestCode() {},
        async verifyCode() { throw new Error('unused'); },
        buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
        async exchangeAuthorizationCode() { throw new Error('unused'); },
        async signup() { throw new Error('unused'); },
        async exchangeAccountMembership() { throw new Error('unused'); },
        async selectAccount() { throw new Error('unused'); },
        async requestSsoVerificationCode() {},
        async verifySsoVerification() { throw new Error('unused'); },
        async requestBindingCode() {},
        async verifyBinding() { throw new Error('unused'); },
      };
    },
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {},
  });

  const serviceDeps = {
    profileHold: () => (held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile' : null),
    authAccounts: {
      list: async () => ({ accounts: [], mutationAllowed: !held }),
      sync: async () => ({ accounts: [], mutationAllowed: !held }),
      switchAccount: async () => ({ ok: true }),
      beginAdd: async () => flow.begin(),
      dispatchLoginAction: async (action) => flow.dispatchAction(action),
      getLoginState: async () => flow.getState(),
      getCaptchaChallengeUrl: () => flow.getCaptchaChallengeUrl(),
      cancelAdd: () => { flow.cancel(); return { ok: true }; },
    },
  };

  const server = createHostServer({
    token,
    instanceId,
    webAuth: {
      accepts: (cookieHeader) => typeof cookieHeader === 'string' && cookieHeader.includes('cindy_host_web=valid'),
      caller: () => 'web:test-session',
      pair: () => 'pair',
      exchange: () => 'valid',
    },
    ...serviceDeps,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const route of [
    '/api/auth/accounts/list',
    '/api/auth/accounts/sync',
    '/api/auth/accounts/switch',
    '/api/auth/accounts/add/begin',
    '/api/auth/accounts/add/action',
    '/api/auth/accounts/add/state',
    '/api/auth/accounts/add/cancel',
    '/api/auth/accounts/add/captcha-url',
  ]) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'cindy_host_web=valid' },
      body: '{}',
    });
    assert.equal(res.status, 403, `web cookie must be rejected on ${route}`);
    assert.deepEqual(await res.json(), { error: 'PERMISSION_DENIED' });
  }

  const noInst = await fetch(`${baseUrl}/api/auth/accounts/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: '{}',
  });
  assert.equal(noInst.status, 403);

  const wrongInst = await fetch(`${baseUrl}/api/auth/accounts/list`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': 'wrong-instance',
    },
    body: '{}',
  });
  assert.equal(wrongInst.status, 409);

  const nativeHeaders = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-cindy-host-instance': instanceId,
  };
  const okList = await fetch(`${baseUrl}/api/auth/accounts/list`, {
    method: 'POST',
    headers: nativeHeaders,
    body: '{}',
  });
  assert.equal(okList.status, 200);
  assert.deepEqual(await okList.json(), { accounts: [], mutationAllowed: true });

  for (const operation of ['begin', 'action', 'state', 'cancel']) {
    let reads = 0;
    const epoch = flow.epoch();
    serviceDeps.authAccounts.loginEpoch = () => {
      if (++reads === 2) flow.cancel();
      return flow.epoch();
    };
    const stale = await fetch(baseUrl + '/api/auth/accounts/add/' + operation, {
      method: 'POST', headers: nativeHeaders, body: '{}',
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: 'AUTH_FLOW_SUPERSEDED' });
    assert.equal(flow.epoch(), epoch + 1);
  }
  delete serviceDeps.authAccounts.loginEpoch;
  held = true;
  authCallCount = 0;
  for (const route of [
    '/api/auth/accounts/add/begin',
    '/api/auth/accounts/add/action',
    '/api/auth/accounts/switch',
    '/api/auth/accounts/sync',
  ]) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: nativeHeaders,
      body: JSON.stringify({ accountKey: '["global","b"]', action: { type: 'discover', email: 'x@y.com' } }),
    });
    assert.equal(res.status, 409, `held profile must block ${route}`);
    assert.deepEqual(await res.json(), { error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  }
  assert.equal(authCallCount, 0, 'held profile must issue zero auth-server calls');

  const invoke = createHostService(serviceDeps);
  const resNoNative = await invoke('/api/auth/accounts/list', {}, {});
  assert.equal(resNoNative.status, 403);
});

test('§3.4 cindy-host login writes saved account and passport into vault atomically, and rolls back vault on owner commit failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-login-vault-'));
  const appDataDir = path.join(dir, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(dir);
  configureAppDataDir(appDataDir);
  configureProjectionBoundaryOwnerCommit(() => false);
  t.after(() => {
    configureProjectionBoundaryOwnerCommit(() => true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const records = new Map();
  const store = {
    read: (k) => records.get(k) ?? null,
    write: (k, v) => { records.set(k, v); },
    remove: (k) => { records.delete(k); },
  };
  const pair = {
    accessToken: 'cli-acc-1',
    refreshToken: 'cli-ref-1',
    accountRefreshToken: 'cli-pass-ref-1',
    membership: makeMembership('cli-owner-1'),
  };

  const makeCliClient = (nextPair) => ({
    async getProviders() { return { social: ['google'] }; },
    buildAuthorizeUrl({ redirectUri, codeChallenge, state }) {
      return `https://auth.example.invalid/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${codeChallenge}&state=${state}`;
    },
    async exchangeAuthorizationCode() { return { status: 'ok', ...nextPair }; },
    async logout() {},
  });

  const persistWithVault = (overrideCommitOwner) => async (record, membership, fullPair) => {
    const runCommit = async (commitOwner) => commitLoginSessionAndOwner({
      userDataDir: dir,
      record,
      previousOwnerId: null,
      nextOwnerId: membership.id,
      store,
      sessionKey: AUTH_SESSION_KEY,
      withVaultLock: (task) => task(),
      writeVault: () => {
        const currentVault = readAuthAccountVaultFromStore(store, { recoverInvalidForExplicitLogin: true });
        const previousRaw = store.read(AUTH_ACCOUNT_VAULT_KEY);
        const previousTombstones = store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
        applyLoginCredentialsToVault(currentVault, {
          pair: fullPair,
          realm: 'global',
          passportId: membership.passportId,
          accountRefreshToken: fullPair.accountRefreshToken,
          memberships: [membership],
          restoreLoggedOutAccount: true,
        });
        writeAuthAccountVaultToStore(store, currentVault);
        return () => {
          if (previousRaw === null) store.remove(AUTH_ACCOUNT_VAULT_KEY);
          else store.write(AUTH_ACCOUNT_VAULT_KEY, previousRaw);
          if (previousTombstones === null) store.remove(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
          else store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousTombstones);
        };
      },
      commitOwner,
    });
    if (overrideCommitOwner) await runCommit(overrideCommitOwner);
    else await withHostOwnerCommit(runCommit);
  };

  await runHostLogin({
    region: 'global',
    packageRegion: 'global',
    client: makeCliClient(pair),
    authApiBaseUrl: 'https://auth.example.invalid',
    store,
    openBrowser: approveInBrowser,
    persistSession: persistWithVault(),
  });

  const vault = readAuthAccountVaultFromStore(store);
  const key = accountVaultKey('global', 'cli-owner-1');
  const pKey = passportVaultKey('global', 'passport-sentinel');
  assert.equal(vault.activeAccountKey, key);
  assert.equal(vault.resources[key]?.refreshToken, 'cli-ref-1');
  assert.equal(vault.passports[pKey]?.accountRefreshToken, 'cli-pass-ref-1');
  assert.ok(store.read(AUTH_SESSION_KEY));

  const snapshotBefore = new Map(records);
  await assert.rejects(
    runHostLogin({
      region: 'global',
      packageRegion: 'global',
      client: makeCliClient({
        accessToken: 'cli-acc-2',
        refreshToken: 'cli-ref-2',
        accountRefreshToken: 'cli-pass-ref-2',
        membership: makeMembership('cli-owner-2'),
      }),
      authApiBaseUrl: 'https://auth.example.invalid',
      store,
      openBrowser: approveInBrowser,
      persistSession: persistWithVault(async () => {
        throw new Error('simulated owner commit failure');
      }),
    }),
  );
  assert.deepEqual([...records.entries()], [...snapshotBefore.entries()]);
});

test('P1 #5 + P2 #7: sealed commit blocks back/cancel-browser, back supersedes in-flight action & revokes superseded ok token, concurrent actions return LOGIN_BUSY, proactive idle TTL clears secrets, raw AuthApiError.code is sanitized', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const revokedTokens = [];
  let releaseVerify;
  let verifyStartedResolve;
  let verifyStarted = new Promise((r) => { verifyStartedResolve = r; });
  let releaseCommit;
  let commitStartedResolve;
  const commitStarted = new Promise((r) => { commitStartedResolve = r; });
  let verifyAttempt = 0;

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    browserAuthTimeoutMs: 40,
    now: () => Date.now(),
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      async discover() { return [{ type: 'email_code' }]; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {
        throw new AuthApiError('raw leaky code with spaces', 502, 'raw upstream body');
      },
      async verifyCode() {
        verifyAttempt += 1;
        const attempt = verifyAttempt;
        verifyStartedResolve();
        await new Promise((r) => { releaseVerify = r; });
        return {
          status: 'ok',
          accessToken: `acc-attempt-${attempt}`,
          refreshToken: `ref-attempt-${attempt}`,
          membership: makeMembership(`u-${attempt}`),
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('unused'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
      async logout(accessToken) { revokedTokens.push(accessToken); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {
      commitStartedResolve();
      await new Promise((r) => { releaseCommit = r; });
    },
  });

  await flow.begin();
  const badCodeRes = await flow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'a@example.invalid' });
  assert.equal(badCodeRes.success, false);
  assert.equal(badCodeRes.code, 'AUTH_REQUEST_FAILED');

  const inFlight1 = flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '111111' });
  await verifyStarted;
  const concurrent = await flow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'b@example.invalid' });
  assert.equal(concurrent.success, false);
  assert.equal(concurrent.code, 'LOGIN_BUSY');

  const backRes = await flow.dispatchAction({ type: 'back' });
  assert.equal(backRes.success, true);
  releaseVerify();
  const superseded1 = await inFlight1;
  assert.equal(superseded1.success, false);
  assert.equal(superseded1.code, 'AUTH_FLOW_SUPERSEDED');
  assert.deepEqual(revokedTokens, ['acc-attempt-1']);

  verifyStarted = new Promise((r) => { verifyStartedResolve = r; });
  const sealedAction = flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '222222' });
  await verifyStarted;
  releaseVerify();
  await commitStarted;
  assert.equal(flow.isCommitSealed(), true);
  assert.equal((await flow.dispatchAction({ type: 'back' })).code, 'LOGIN_BUSY');
  assert.equal((await flow.dispatchAction({ type: 'cancel-browser' })).code, 'LOGIN_BUSY');
  releaseCommit();
  const done = await sealedAction;
  assert.equal(done.success, true);
  assert.equal(done.state?.step, 'completed');

  let fakeNow = Date.now();
  const timerFlow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    browserAuthTimeoutMs: 40,
    now: () => fakeNow,
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      async discover() { return []; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {},
      async verifyCode() {
        return {
          status: 'select_account',
          loginTicket: 'secret-login-ticket-ttl',
          accounts: [{
            membershipId: 'u-ttl',
            passportId: 'p-ttl',
            kind: 'personal',
            role: 'owner',
            displayName: 'TTL User',
            email: 'ttl@example.invalid',
            avatarUrl: null,
            orgId: null,
            orgName: null,
            orgLogoUrl: null,
          }],
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('should not be called after proactive TTL expiry'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {},
  });
  await timerFlow.begin();
  const selectPrompt = await timerFlow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '333333' });
  assert.equal(selectPrompt.state?.step, 'account-selection');
  fakeNow += 50;
  t.mock.timers.tick(50);
  fakeNow -= 50;
  const expiredSelect = await timerFlow.dispatchAction({ type: 'select-account', accountId: 'u-ttl' });
  assert.equal(expiredSelect.success, false);
  assert.equal(expiredSelect.code, 'INVALID_LOGIN_TICKET');

  t.mock.timers.tick(50);
  const afterIdle = await flow.getState();
  assert.equal(afterIdle.success, true);
  assert.equal(afterIdle.state?.step, 'identifier');
  timerFlow.dispose();
  flow.dispose();
});

test('commitOutcome re-checks flowEpoch after async isProfileHeld and revokes superseded token without sealing commit', async () => {
  const revokedTokens = [];
  let completeLoginCalls = 0;
  let holdCheckStartedResolve;
  const holdCheckStarted = new Promise((r) => { holdCheckStartedResolve = r; });
  let releaseHoldCheck;
  const holdCheckGate = new Promise((r) => { releaseHoldCheck = r; });
  let holdCallCount = 0;

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: async () => {
      holdCallCount += 1;
      if (holdCallCount === 3) {
        holdCheckStartedResolve();
        await holdCheckGate;
      }
      return false;
    },
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      async discover() { return []; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {},
      async verifyCode() {
        return {
          status: 'ok',
          accessToken: 'acc-superseded-during-hold',
          refreshToken: 'ref-superseded-during-hold',
          membership: makeMembership('u-superseded'),
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('unused'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
      async logout(accessToken) { revokedTokens.push(accessToken); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => { completeLoginCalls += 1; },
  });

  await flow.begin();
  const inFlight = flow.dispatchAction({
    type: 'verify-code',
    kind: 'email',
    identifier: 'a@example.invalid',
    code: '123456',
  });
  await holdCheckStarted;
  assert.equal(flow.isCommitSealed(), false);
  const cancelRes = flow.cancel();
  assert.deepEqual(cancelRes, { cancelled: true });
  releaseHoldCheck();

  const res = await inFlight;
  assert.equal(res.success, false);
  assert.equal(res.code, 'AUTH_FLOW_SUPERSEDED');
  assert.equal(completeLoginCalls, 0, 'superseded transaction must not call completeLogin');
  assert.deepEqual(revokedTokens, ['acc-superseded-during-hold'], 'newly issued token must be revoked');
  flow.dispose();
});

test('superseded getState() loadProviders error does not overwrite a newer login flow state', async () => {
  let firstProvidersStartedResolve;
  const firstProvidersStarted = new Promise((r) => { firstProvidersStartedResolve = r; });
  let releaseFirstProviders;
  const firstProvidersGate = new Promise((r) => { releaseFirstProviders = r; });
  let providerCalls = 0;

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => ({
      async getProviders() {
        providerCalls += 1;
        if (providerCalls === 1) {
          firstProvidersStartedResolve();
          await firstProvidersGate;
        }
        return PROVIDERS;
      },
      async discover() { return []; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {},
      async verifyCode() {
        return {
          status: 'select_account',
          loginTicket: 'ticket-active-flow',
          accounts: [{
            membershipId: 'u-active',
            passportId: 'p-active',
            kind: 'personal',
            role: 'owner',
            displayName: 'Active Flow User',
            email: 'active@example.invalid',
            avatarUrl: null,
            orgId: null,
            orgName: null,
            orgLogoUrl: null,
          }],
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('unused'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {},
  });

  const staleGetState = flow.getState();
  await firstProvidersStarted;

  const begun = await flow.begin();
  assert.equal(begun.success, true);
  const selected = await flow.dispatchAction({
    type: 'verify-code',
    kind: 'email',
    identifier: 'active@example.invalid',
    code: '123456',
  });
  assert.equal(selected.state?.step, 'account-selection');

  releaseFirstProviders();
  const staleRes = await staleGetState;
  assert.equal(staleRes.success, false);
  assert.equal(staleRes.code, 'AUTH_FLOW_SUPERSEDED');
  assert.equal(staleRes.state?.step, 'account-selection', 'stale getState must preserve newer flow state');

  const current = await flow.getState();
  assert.equal(current.success, true);
  assert.equal(current.state?.step, 'account-selection');
  flow.dispose();
});

test('concurrent getState() calls in the same epoch coalesce getProviders() and never reset advanced login state', async () => {
  let providersStartedResolve;
  const providersStarted = new Promise((r) => { providersStartedResolve = r; });
  let releaseProviders;
  const providersGate = new Promise((r) => { releaseProviders = r; });
  let providerCalls = 0;

  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => ({
      async getProviders() {
        providerCalls += 1;
        providersStartedResolve();
        await providersGate;
        return PROVIDERS;
      },
      async discover() { return []; },
      async discoverSsoOrg() { throw new Error('unused'); },
      async requestCode() {},
      async verifyCode() {
        return {
          status: 'select_account',
          loginTicket: 'ticket-coalesced',
          accounts: [{
            membershipId: 'u-coal',
            passportId: 'p-coal',
            kind: 'personal',
            role: 'owner',
            displayName: 'Coalesced User',
            email: 'coal@example.invalid',
            avatarUrl: null,
            orgId: null,
            orgName: null,
            orgLogoUrl: null,
          }],
        };
      },
      buildAuthorizeUrl() { return 'https://auth.example.invalid'; },
      async exchangeAuthorizationCode() { throw new Error('unused'); },
      async signup() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
      async selectAccount() { throw new Error('unused'); },
      async requestSsoVerificationCode() {},
      async verifySsoVerification() { throw new Error('unused'); },
      async requestBindingCode() {},
      async verifyBinding() { throw new Error('unused'); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    openBrowser: async () => {},
    completeLogin: async () => {},
  });

  const req1 = flow.getState();
  await providersStarted;
  const req2 = flow.getState();
  releaseProviders();

  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(providerCalls, 1, 'concurrent same-epoch getState calls must share one getProviders request');
  assert.equal(res1.success, true);
  assert.equal(res2.success, true);
  assert.equal(res1.state?.step, 'identifier');
  assert.equal(res2.state?.step, 'identifier');
  flow.dispose();
});

test('both logout routes refuse web and unbound confirmations before any sign-out effect', async t => {
  const token = 'local-test-only';
  const instanceId = 'standalone';
  const effects = [];
  let running = true;
  const leave = createAccountLeaveGuard(() => 'D:1', () => running);
  const source = new AbortController().signal;
  const preview = leave.preview({ leaveAction: 'logout' }, source);
  const proof = { sharedExecutionConfirmed: true, sharedExecutionReceipt: preview.sharedExecutionReceipt };
  const server = createHostServer({
    token, instanceId,
    webAuth: { accepts: () => true, clear: () => effects.push('clear') },
    authorizeLogout: (body, window) => leave.start('logout', body, window),
    beginOwnerBoundaryStop: () => { effects.push('stop'); return () => effects.push('release'); },
    platformClient: () => ({ close: () => effects.push('close') }),
    cancelPendingAuth: () => effects.push('cancel'),
    logout: async () => { effects.push('logout'); return { ok: true }; },
    authAccounts: {
      list: (body, window) => body.leaveAction ? leave.preview(body, window) : { accounts: [], mutationAllowed: true },
      beginAdd: (body, window) => leave.start('add-account', body, window),
      switchAccount: (body, window) => leave.start('switch', body, window, body.accountKey),
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const post = (route, body, cookie = false) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: 'POST', body: JSON.stringify(body),
    headers: cookie ? { cookie: 'cindy_host_web=valid' } : { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId },
  });
  for (const route of ['/api/auth/logout', '/logout']) {
    for (const body of [{}, { sharedExecutionConfirmed: true }, proof]) {
      const response = await post(route, body);
      assert.equal(response.status, 409);
      assert.equal(response.headers.has('set-cookie'), false);
      assert.deepEqual(await response.json(), { error: Object.keys(body).length ? 'AUTH_FLOW_SUPERSEDED' : 'RUNNING_TURNS_CONFIRMATION_REQUIRED' });
    }
  }
  assert.equal((await post('/api/auth/logout', proof, true)).status, 409);
  assert.equal((await post('/api/auth/accounts/list', { leaveAction: 'logout' })).status, 409);
  assert.deepEqual(await (await post('/api/auth/accounts/list', {})).json(), { accounts: [], mutationAllowed: true });
  for (const route of ['/api/auth/accounts/switch', '/api/auth/accounts/add/begin']) {
    const res = await post(route, { accountKey: 'B' });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' });
  }
  assert.deepEqual(effects, []);
  leave.start('logout', proof, source);
  running = false;
  assert.equal((await post('/logout', proof)).status, 409);
  assert.deepEqual(effects, []);
  assert.equal((await post('/api/auth/logout', {})).status, 200);
  assert.deepEqual(effects, ['stop', 'clear', 'close', 'cancel', 'logout', 'release']);
});

test('an add-account approval belongs to one login attempt, never a reopened or failed flow', async () => {
  const commits = [];
  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => false,
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      async verifyCode() { return { status: 'ok', accessToken: 'a', refreshToken: 'r', membership: makeMembership('new') }; },
      async logout() {},
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    completeLogin: async input => {
      commits.push(input.checkSharedExecution);
      if (commits.length === 2) throw Object.assign(new Error('busy'), { code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' });
    },
  });
  const submit = () => flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' });
  const check = () => {};
  await flow.begin(check);
  flow.cancel();
  await flow.begin();
  assert.equal((await submit()).success, true);
  await flow.begin(check);
  assert.equal((await submit()).code, 'RUNNING_TURNS_CONFIRMATION_REQUIRED');
  await submit();
  assert.deepEqual(commits, [undefined, check, undefined]);
  await flow.begin(check);
  await flow.dispatchAction({ type: 'reset' });
  await submit();
  assert.equal(commits.length, 4);
  assert.equal(commits.at(-1), undefined);
  const lateBegin = flow.begin(check);
  flow.cancel();
  assert.equal((await lateBegin).code, 'AUTH_FLOW_SUPERSEDED');
});

test('confirmed login binds every operation to the original document and epoch before any wait', async () => {
  const doc = new AbortController();
  const other = new AbortController().signal;
  let owner = 'D:1';
  let hold;
  let calls = 0;
  let commits = 0;
  let rejectProviders = false;
  let gate;
  const revoked = [];
  const flow = createHostLoginFlow({
    buildRegion: 'global',
    isProfileHeld: () => hold?.promise ?? false,
    createAuthClient: () => ({
      async getProviders() { if (rejectProviders) throw new Error('unavailable'); return PROVIDERS; },
      async verifyCode() {
        calls++;
        if (gate) await gate.promise;
        return { status: 'ok', accessToken: 'issued', refreshToken: 'refresh', membership: makeMembership('new') };
      },
      async logout(token) { revoked.push(token); },
    }),
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    completeLogin: async input => { input.checkSharedExecution(); commits++; },
  });
  const guard = createAccountLeaveGuard(() => owner, () => true, flow.epoch);
  const proof = () => ({ sharedExecutionConfirmed: true,
    sharedExecutionReceipt: guard.preview({ leaveAction: 'add-account' }, doc.signal).sharedExecutionReceipt });
  const begin = () => flow.begin(guard.start('add-account', proof(), doc.signal));
  const verify = { type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' };
  const stale = { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  let cancelled = 0;
  const invoke = createHostService({ authAccounts: {
    dispatchLoginAction: flow.dispatchAction,
    getLoginState: flow.getState,
    cancelAdd: source => flow.cancelForDocument(source, () => { cancelled++; guard.cancelAdd(); }),
  } });
  const send = (route, accountWindow) => invoke('/api/auth/accounts/add/' + route, { action: verify },
    { trustedNativeClient: true, accountWindow });
  rejectProviders = true;
  assert.equal((await begin()).success, false);
  rejectProviders = false;
  assert.equal((await flow.begin()).success, true);
  const beforeBack = proof();
  await flow.dispatchAction({ type: 'back' });
  assert.throws(() => guard.start('add-account', beforeBack, doc.signal), /AUTH_FLOW_SUPERSEDED/);
  assert.equal((await begin()).success, true);
  for (const source of [undefined, other]) {
    assert.deepEqual(await flow.getState(source), stale);
    for (const action of [verify, { type: 'back' }, { type: 'reset' }, { type: 'cancel-browser' }])
      assert.deepEqual(await flow.dispatchAction(action, source), stale);
    assert.equal(flow.acceptsDocument(source), false);
    assert.deepEqual(await send('state', source), { status: 200, body: stale });
    assert.deepEqual(await send('action', source), { status: 200, body: stale });
    assert.deepEqual(await send('cancel', source), { status: 409, body: { error: 'AUTH_FLOW_SUPERSEDED' } });
  }
  assert.equal(calls, 0);
  assert.equal((await flow.getState(doc.signal)).success, true);
  assert.equal(cancelled, 0);
  assert.equal((await send('state', doc.signal)).body.success, true);
  assert.deepEqual(await send('cancel', doc.signal), { status: 200, body: { cancelled: true } });
  assert.equal(cancelled, 1);
  await begin();
  const delayed = hold = Promise.withResolvers();
  const pendingBegin = begin();
  hold = undefined;
  const beforeReset = proof();
  assert.equal((await flow.dispatchAction({ type: 'reset' }, doc.signal)).success, true);
  delayed.resolve(false);
  assert.deepEqual(await pendingBegin, stale);
  assert.throws(() => guard.start('add-account', beforeReset, doc.signal), /AUTH_FLOW_SUPERSEDED/);
  assert.deepEqual(await flow.getState(other), stale);
  const beforeFailure = proof();
  assert.equal((await flow.dispatchAction({ type: 'confirm-signup' }, doc.signal)).success, false);
  assert.throws(() => guard.start('add-account', beforeFailure, doc.signal), /AUTH_FLOW_SUPERSEDED/);
  assert.deepEqual(await flow.getState(other), stale);
  await begin();
  const failed = hold = Promise.withResolvers();
  const failedRead = flow.getState(doc.signal);
  owner = 'D:2';
  failed.reject(new Error('hold failed'));
  assert.deepEqual(await failedRead, stale);
  hold = undefined;
  await begin();
  const waiting = hold = Promise.withResolvers();
  const read = flow.getState(doc.signal);
  const submit = flow.dispatchAction(verify, doc.signal);
  flow.cancel();
  hold = undefined;
  await begin();
  waiting.resolve(false);
  assert.deepEqual(await read, stale);
  assert.deepEqual(await submit, stale);
  assert.equal(calls, 0);
  assert.equal((await flow.dispatchAction(verify, doc.signal)).success, true);
  assert.equal(commits, 1);
  await begin();
  gate = Promise.withResolvers();
  const old = flow.dispatchAction(verify, doc.signal);
  await new Promise(resolve => setImmediate(resolve));
  owner = 'D:3';
  gate.resolve();
  assert.deepEqual(await old, stale);
  assert.deepEqual(revoked, ['issued']);
  assert.equal(commits, 1);
  flow.cancel();
  await begin();
  doc.abort();
  assert.deepEqual(await flow.getState(other), stale);
  assert.equal((await send('cancel', doc.signal)).status, 409);
  assert.equal((await send('cancel', other)).status, 409);
  assert.equal(cancelled, 1);
  assert.deepEqual(await flow.dispatchAction(verify, other), stale);
  assert.equal(flow.cancel().cancelled, true);
  assert.equal((await flow.begin()).success, true);
  flow.dispose();
});

test('superseded provider loads cannot roll back a reset or cancel its replacement on failure', async () => {
  for (const failed of [false, true]) {
    const doc = new AbortController();
    const started = Promise.withResolvers();
    const slow = Promise.withResolvers();
    let first = true;
    const flow = createHostLoginFlow({
      buildRegion: 'global', isProfileHeld: () => false,
      getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
      createAuthClient: () => ({
        async getProviders() {
          if (!first) return PROVIDERS;
          first = false;
          started.resolve();
          return slow.promise;
        },
        async requestCode() {},
      }),
    });
    const old = flow.begin(Object.assign(() => {}, { source: doc.signal }));
    await started.promise;
    assert.equal((await flow.dispatchAction({ type: 'reset' }, doc.signal)).success, true);
    const current = await flow.dispatchAction({ type: 'request-code', kind: 'email', identifier: 'a@example.invalid' }, doc.signal);
    assert.equal(current.state.step, 'verification-code');
    if (failed) slow.reject(new Error('unavailable'));
    else slow.resolve(PROVIDERS);
    assert.deepEqual(await old, { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
    assert.deepEqual(await flow.getState(doc.signal), current);
    assert.equal(flow.acceptsDocument(undefined), false);
    flow.dispose();
  }
});

test('retains the login document check at final commit after reset or failed login', async () => {
  for (const reset of [true, false]) {
    const doc = new AbortController();
    let running = true;
    let committed = false;
    const revoked = [];
    const flow = createHostLoginFlow({
      buildRegion: 'global', isProfileHeld: () => false,
      getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
      createAuthClient: () => ({
        async getProviders() { return PROVIDERS; },
        async verifyCode() { return { status: 'ok', accessToken: 'new', refreshToken: 'r', membership: makeMembership('new') }; },
        async logout(token) { revoked.push(token); },
      }),
      completeLogin: async input => {
        input.checkSharedExecution?.();
        doc.abort();
        input.checkSharedExecution?.();
        committed = true;
      },
    });
    const guard = createAccountLeaveGuard(() => 'D:1', () => running, flow.epoch);
    const ticket = guard.preview({ leaveAction: 'add-account' }, doc.signal);
    await flow.begin(guard.start('add-account', { sharedExecutionConfirmed: true, sharedExecutionReceipt: ticket.sharedExecutionReceipt }, doc.signal));
    assert.equal((await flow.dispatchAction({ type: reset ? 'reset' : 'confirm-signup' }, doc.signal)).success, reset);
    running = false;
    const result = await flow.dispatchAction({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' }, doc.signal);
    assert.deepEqual(result, { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
    assert.equal(committed, false);
    assert.deepEqual(revoked, ['new']);
    flow.dispose();
  }
});

test('aborts a confirmed browser login when the originating document reloads', { timeout: 5000 }, async () => {
  const doc = new AbortController();
  const flow = createHostLoginFlow({
    buildRegion: 'global', isProfileHeld: () => false,
    getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid' }),
    createAuthClient: () => ({
      async getProviders() { return PROVIDERS; },
      buildAuthorizeUrl: () => 'https://auth.example.invalid',
    }),
    openBrowser: async () => { doc.abort(); },
  });
  try {
    await flow.begin(Object.assign(() => {}, { source: doc.signal }));
    const result = await flow.dispatchAction({ type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' }, doc.signal);
    assert.deepEqual(result, { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  } finally { flow.dispose(); }
});
